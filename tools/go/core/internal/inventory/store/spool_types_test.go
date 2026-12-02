package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// TestLinkPriceBookKeepsAManualCost: a type's cost moves into its price book row only when
// the row's cost is the import's; a cost set by hand stays, and the type still names the row.
func TestLinkPriceBookKeepsAManualCost(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	row := func(colour, source string) string {
		t.Helper()
		var id string
		if err := pool.QueryRow(ctx, `INSERT INTO filaments (material, brand, colour, cost_per_kg, cost_source)
			VALUES ('Linktest', NULL, $1, 30, $2) RETURNING id::text`, colour, source).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	var material string
	if err := pool.QueryRow(ctx, `INSERT INTO filament_materials (name) VALUES ('Linktest') RETURNING id::text`).
		Scan(&material); err != nil {
		t.Fatal(err)
	}
	spoolType := func(code, rgba string) string {
		t.Helper()
		var id string
		if err := pool.QueryRow(ctx, `INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, cost_per_kg)
			VALUES ($1, $2::uuid, $3, 1000, 22.25) RETURNING id::text`, code, material, rgba).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	link := func(typeID string) {
		t.Helper()
		if err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error { return linkPriceBook(ctx, tx, typeID) }); err != nil {
			t.Fatal(err)
		}
	}
	cost := func(id string) string {
		t.Helper()
		var c string
		if err := pool.QueryRow(ctx, `SELECT cost_per_kg::text FROM filaments WHERE id = $1`, id).Scan(&c); err != nil {
			t.Fatal(err)
		}
		return c
	}
	linked := func(typeID string) string {
		t.Helper()
		var id string
		if err := pool.QueryRow(ctx, `SELECT filament_id FROM filament_spool_types WHERE id = $1::uuid`,
			typeID).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}

	manual := row("#000000", "manual")
	black := spoolType("PLA-BLK", "#000000FF")
	link(black)
	if got := cost(manual); got != "30.0000" {
		t.Errorf("a manual row's cost = %s, want 30.0000", got)
	}
	if got := linked(black); got != manual {
		t.Errorf("the type names %s, want the manual row %s", got, manual)
	}

	imported := row("#FFFFFF", "import")
	white := spoolType("PLA-WHT", "#FFFFFFFF")
	link(white)
	if got := cost(imported); got != "22.2500" {
		t.Errorf("an import row's cost = %s, want 22.2500", got)
	}
}

// TestABambuFilaIDIsTakenAndNotStored: a proposed type's bambu_fila_id is taken (the
// presets step reads it from the invoice line), and the type it makes is the type that
// the same body makes without it.
func TestABambuFilaIDIsTakenAndNotStored(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	made := func(code, extra string) string {
		t.Helper()
		var id string
		body := `{"code": "` + code + `", "material_name": "PLA", "rgba": "#00AE42", "label_weight_g": 1000` + extra + `}`
		if err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			var err error
			id, err = Stock{}.CreateSpoolType(ctx, tx, json.RawMessage(body), Actor(`{"kind": "browser"}`))
			return err
		}); err != nil {
			t.Fatal(err)
		}
		var row string
		if err := pool.QueryRow(ctx, `SELECT (to_jsonb(t) - 'id' - 'number' - 'item_id' - 'code' - 'filament_id'
			- 'created_at' - 'updated_at')::text FROM filament_spool_types t WHERE id = $1::uuid`, id).Scan(&row); err != nil {
			t.Fatal(err)
		}
		return row
	}
	with := made("PLA-FILA", `, "bambu_fila_id": "GFA06"`)
	without := made("PLA-PLAIN", "")
	if with != without {
		t.Errorf("the type with bambu_fila_id = %s, want %s", with, without)
	}
}

// TestABadFilaIDIsRefused: a bambu_fila_id that is not a Bambu filament id is refused
// before anything is written, 409 spool_type_refused.
func TestABadFilaIDIsRefused(t *testing.T) {
	for _, fila := range []string{`"x;drop"`, `"gfa00"`, `"GF"`, `"GFA0000000"`, `7`} {
		body := `{"code": "PLA-X", "material_name": "PLA", "rgba": "#00AE42", "label_weight_g": 1000, "bambu_fila_id": ` +
			fila + `}`
		_, err := Stock{}.CreateSpoolType(context.Background(), nil, json.RawMessage(body), Actor(`{"kind": "browser"}`))
		var refused *Refused
		if !errors.As(err, &refused) || refused.Status != 409 || refused.Code != "spool_type_refused" ||
			!strings.Contains(refused.Detail, "bambu_fila_id is a Bambu filament id") {
			t.Errorf("bambu_fila_id %s: err = %v, want 409 spool_type_refused for the id", fila, err)
		}
	}
}
