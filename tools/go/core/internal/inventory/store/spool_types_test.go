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

// TestAProposedTypesPropertiesAreCheckedAtThePut: a proposed spool type's properties are an
// object whose keys and values ApplyProperties would take, so a line write refuses what the
// confirm would refuse (checkProposed).
func TestAProposedTypesPropertiesAreCheckedAtThePut(t *testing.T) {
	for raw, ok := range map[string]bool{
		`{"colour_code": "13205"}`: true, `{"n": 1, "f": false, "l": ["a"], "gone": null}`: true,
		`"x"`: false, `[1]`: false, `{"Colour Code": "1"}`: false, `{"c": {"x": 1}}`: false, `{"c": [1]}`: false,
	} {
		if problem := typePropertiesProblem(json.RawMessage(raw)); (problem == "") != ok {
			t.Errorf("%s: %q", raw, problem)
		}
	}
}
