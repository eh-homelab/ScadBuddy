package activities

import (
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/flow"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/handlers"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// filament.receive (#9006, plan Task 7): units, then one spool per unit, in one
// transaction; and the parity of its spool and event rows with Python's confirm.

// within runs fn in a write transaction as the browser actor, and fails on a refusal.
func within(f *fixture, fn func(ctx context.Context, tx pgx.Tx) error) {
	f.t.Helper()
	if err := store.Tx(context.Background(), f.pool, store.Actor(browser), func(tx pgx.Tx) error {
		return fn(context.Background(), tx)
	}); err != nil {
		f.t.Fatal(err)
	}
}

// receiveOnLine receives count units of the filament item on the line, at the line's
// allocated cost over count each, through the flow, as the confirm will.
func receiveOnLine(f *fixture, ctx context.Context, tx pgx.Tx, itemID, invoiceID string, l map[string]any, count int) []wire.Unit {
	f.t.Helper()
	allocated, _ := new(big.Rat).SetString(str(l["allocated_cost"]))
	minor := new(big.Rat).Quo(new(big.Rat).Mul(allocated, big.NewRat(100, 1)), big.NewRat(int64(l["quantity"].(float64)), 1))
	cost := wire.Decimal(minor.FloatString(6))
	out, err := flow.New(f.pool).Receive(ctx, tx, itemID, handlers.ReceiveIn{By: json.RawMessage(browser), Shop: "USD",
		Units: &wire.ReceiveUnits{Count: count, CostMinor: &cost, Line: &wire.LineRef{InvoiceID: invoiceID, LineID: id(l)}}})
	if err != nil {
		f.t.Fatal(err)
	}
	return out.Units
}

func TestASpoolLineMakesUnitsAndSpools(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	invoice := draft(f, invoiceBody(supplier(f, "Shop"), "subtotal", "40", "shipping", "0", "tax", "2.80", "total", "42.80",
		"lines", []any{map[string]any{"description": "PLA white", "quantity": 2, "unit_price": "20", "item_id": typeID}}))
	l := linesOf(invoice)[0]
	var units []wire.Unit
	within(f, func(ctx context.Context, tx pgx.Tx) error {
		units = receiveOnLine(f, ctx, tx, typeID, id(invoice), l, 2)
		return nil
	})
	if len(units) != 2 {
		t.Fatalf("%v", units)
	}
	rows, err := f.pool.Query(context.Background(), `SELECT s.unit_id::text, s.type_id::text, s.cost_per_kg::text, s.grams_left,
		s.invoice_line_id::text, u.origin, u.invoice_line_id::text, e.kind, e.ref_kind, e.ref_id, e.actor
		FROM filament_spools s JOIN stock_units u ON u.id = s.unit_id JOIN filament_spool_events e ON e.spool_id = s.id
		ORDER BY s.number`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	n := 0
	for rows.Next() {
		var unit, typ, cost, line, origin, unitLine, kind, refKind, refID, actor string
		var grams float64
		if err := rows.Scan(&unit, &typ, &cost, &grams, &line, &origin, &unitLine, &kind, &refKind, &refID, &actor); err != nil {
			t.Fatal(err)
		}
		if unit != units[n].ID || typ != typeID || cost != "21.4000" || grams != 1000 || line != id(l) || origin != "invoice_line" ||
			unitLine != id(l) || kind != "created" || refKind != "invoice_line" || refID != id(l) || actor != "invoice:"+id(invoice) {
			t.Fatalf("spool %d: %s %s %s %v %s %s %s %s %s %s %s", n, unit, typ, cost, grams, line, origin, unitLine, kind,
				refKind, refID, actor)
		}
		n++
	}
	if n != 2 {
		t.Fatalf("%d spools", n)
	}
}

// A person's units of a filament item, received by hand, get their spools too, named by
// the person and costed by the unit.
func TestFilamentUnitsReceivedByHandGetSpools(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 500)
	got := f.call("inventory.ReceiveUnits", 201, p("item_id", typeID), map[string]any{"count": 1, "cost_minor": "1000"})
	var cost, actor string
	var refKind *string
	if err := f.pool.QueryRow(context.Background(), `SELECT s.cost_per_kg::text, e.actor, e.ref_kind FROM filament_spools s
		JOIN filament_spool_events e ON e.spool_id = s.id WHERE s.unit_id = $1::uuid`,
		listOf(got, "units")[0]["id"]).Scan(&cost, &actor, &refKind); err != nil {
		t.Fatal(err)
	}
	if cost != "20.0000" || actor != "p1" || refKind != nil {
		t.Fatalf("%s %s %v", cost, actor, refKind)
	}
}

// goldenRow is test_invoice_confirm.py _row: a row as to_jsonb writes it, without the ids,
// numbers, times and K3 columns, and with each known id as its label.
func goldenRow(row map[string]any, labels map[string]string) map[string]any {
	blanked := map[string]bool{"id": true, "seq": true, "number": true, "created_at": true, "updated_at": true,
		"unit_id": true, "item_id": true}
	var label func(v any) any
	label = func(v any) any {
		switch v := v.(type) {
		case map[string]any:
			out := map[string]any{}
			for k, x := range v {
				out[k] = label(x)
			}
			return out
		case []any:
			out := []any{}
			for _, x := range v {
				out = append(out, label(x))
			}
			return out
		case string:
			if l, ok := labels[v]; ok {
				return l
			}
		}
		return v
	}
	out := map[string]any{}
	for k, v := range row {
		if blanked[k] {
			continue
		}
		if (k == "at" || strings.HasSuffix(k, "_at")) && v != nil {
			v = "<time>"
		}
		out[k] = label(v)
	}
	return out
}

func jsonRows(f *fixture, sql string, args ...any) []map[string]any {
	f.t.Helper()
	rows, err := f.pool.Query(context.Background(), sql, args...)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rows.Close()
	var out []map[string]any
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			f.t.Fatal(err)
		}
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil {
			f.t.Fatal(err)
		}
		out = append(out, m)
	}
	return out
}

// TestTheGoSpoolMatchesThePythonSpool: the fixture of test_invoice_confirm.py
// test_write_go_spool_golden (a line of a spool type that adopts an untyped spool and
// receives two, and a line that proposes a new type), written through filament.receive,
// AdoptSpool and CreateSpoolType, gives the spool, event, type and brand rows that Python's
// confirm wrote (store/testdata/confirm_spools.json).
func TestTheGoSpoolMatchesThePythonSpool(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	st := store.Stock{}
	var material string
	if err := f.pool.QueryRow(ctx, `SELECT id::text FROM filament_materials WHERE name = 'PLA'`).Scan(&material); err != nil {
		t.Fatal(err)
	}
	var white string
	within(f, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		white, err = st.CreateSpoolType(ctx, tx, json.RawMessage(`{"code": "PLA-WHT", "material_id": "`+material+
			`", "rgba": "#FFFFFF", "label_weight_g": 1000}`), store.Actor(browser))
		return err
	})
	var loose string
	if err := f.pool.QueryRow(ctx, `WITH s AS (INSERT INTO filament_spools (material_id) VALUES ($1::uuid) RETURNING id)
		INSERT INTO filament_spool_events (spool_id, kind, actor) SELECT id, 'created', 'ann' FROM s RETURNING spool_id::text`,
		material).Scan(&loose); err != nil {
		t.Fatal(err)
	}
	proposed := map[string]any{"code": "PLA-NEW", "material_name": "PLA", "brand_name": "Golden Brand", "rgba": "#112233FF",
		"colour_name": "Navy", "label_weight_g": 750}
	invoice := draft(f, invoiceBody(supplier(f, "Acme"), "subtotal", "40", "shipping", "0", "tax", "2.80", "total", "42.80",
		"lines", []any{
			map[string]any{"description": "PLA white", "quantity": 3, "unit_price": "10", "line_subtotal": "30",
				"item_id": white, "adopt_ids": []string{loose}},
			map[string]any{"description": "PLA navy", "quantity": 1, "unit_price": "10",
				"proposed_item": map[string]any{"kind": "filament", "spool_type": proposed}},
		}))
	invoiceID, lines := id(invoice), linesOf(invoice)
	within(f, func(ctx context.Context, tx pgx.Tx) error {
		first := lines[0]
		allocated, _ := new(big.Rat).SetString(str(first["allocated_cost"]))
		unitCost := new(big.Rat).Quo(allocated, big.NewRat(3, 1))
		perKg := handlers.UnitCostPerKg(wire.Unit{CostMinor: new(big.Rat).Mul(unitCost, big.NewRat(100, 1)).FloatString(6)}, "USD", 1000)
		ref := wire.SpoolRef{Kind: "invoice_line", ID: id(first), Actor: "invoice:" + invoiceID}
		if err := st.AdoptSpool(ctx, tx, loose, id(first), white, *perKg, ref, store.Actor(browser)); err != nil {
			return err
		}
		receiveOnLine(f, ctx, tx, white, invoiceID, first, 2)
		body, _ := json.Marshal(proposed)
		navy, err := st.CreateSpoolType(ctx, tx, body, store.Actor(browser))
		if err != nil {
			return err
		}
		receiveOnLine(f, ctx, tx, navy, invoiceID, lines[1], 1)
		return nil
	})

	labels := map[string]string{"invoice:" + invoiceID: "invoice:<invoice>", invoiceID: "<invoice>"}
	for _, l := range lines {
		labels[id(l)] = "<line " + str(jsonText(l["position"])) + ">"
	}
	for _, c := range []struct{ table, kind, key string }{
		{"filament_spool_types", "spool_type", "code"}, {"filament_materials", "material", "name"}, {"filament_brands", "brand", "name"},
	} {
		for _, r := range jsonRows(f, `SELECT jsonb_build_object('id', id::text, 'key', `+c.key+`) FROM `+c.table) {
			labels[str(r["id"])] = "<" + c.kind + " " + str(r["key"]) + ">"
		}
	}
	spools := jsonRows(f, `SELECT to_jsonb(s) FROM filament_spools s JOIN invoice_lines l ON l.id = s.invoice_line_id
		WHERE l.invoice_id = $1::uuid ORDER BY s.number`, invoiceID)
	var spoolIDs []string
	for n, s := range spools {
		labels[str(s["id"])] = "<spool " + str(jsonText(float64(n+1))) + ">"
		spoolIDs = append(spoolIDs, str(s["id"]))
	}
	events := jsonRows(f, `SELECT to_jsonb(e) FROM filament_spool_events e JOIN filament_spools s ON s.id = e.spool_id
		WHERE e.ref_kind = 'invoice_line' AND s.id = ANY($1::uuid[]) ORDER BY s.number, e.seq`, spoolIDs)
	types := jsonRows(f, `SELECT to_jsonb(t) FROM filament_spool_types t WHERE code = 'PLA-NEW'`)
	brands := jsonRows(f, `SELECT to_jsonb(b) FROM filament_brands b WHERE name = 'Golden Brand'`)
	got := map[string]any{}
	for name, rows := range map[string][]map[string]any{"spools": spools, "events": events, "spool_types": types, "brands": brands} {
		out := []any{}
		for _, r := range rows {
			out = append(out, goldenRow(r, labels))
		}
		got[name] = out
	}
	raw, err := os.ReadFile(filepath.Join("..", "store", "testdata", "confirm_spools.json"))
	if err != nil {
		t.Fatal(err)
	}
	var want map[string]any
	if err := json.Unmarshal(raw, &want); err != nil {
		t.Fatal(err)
	}
	gotJSON, _ := json.Marshal(got)
	var gotBack map[string]any
	_ = json.Unmarshal(gotJSON, &gotBack)
	if !reflect.DeepEqual(gotBack, want) {
		for _, name := range sortedNames(want) {
			if !reflect.DeepEqual(gotBack[name], want[name]) {
				g, _ := json.MarshalIndent(gotBack[name], "", " ")
				w, _ := json.MarshalIndent(want[name], "", " ")
				t.Errorf("%s:\ngot  %s\nwant %s", name, g, w)
			}
		}
	}
}

// test_a_line_fills_a_costed_spool_and_replaces_its_cost: the `edited` event of a spool
// whose own cost the line replaces names the person (#6700, R-6700-2); a spool of another
// type, or on an invoice line, is refused.
func TestAnAdoptedSpoolWithItsOwnCostNamesThePerson(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	invoice := draft(f, invoiceBody(supplier(f, "Shop"), "lines", []any{map[string]any{"description": "PLA", "quantity": 1,
		"unit_price": "40", "item_id": typeID}}))
	lineID := id(linesOf(invoice)[0])
	own := unitSpool(f, typeID, "", false)
	exec(f, `UPDATE filament_spools SET cost_per_kg = 30 WHERE id = $1::uuid`, own)
	other := unitSpool(f, spoolType(f, "PLA-BLK", "Black", 1000), "", false)
	linked := unitSpool(f, typeID, lineID, false)
	ref := wire.SpoolRef{Kind: "invoice_line", ID: lineID, Actor: "invoice:" + id(invoice)}
	st := store.Stock{}
	within(f, func(ctx context.Context, tx pgx.Tx) error {
		return st.AdoptSpool(ctx, tx, own, lineID, typeID, "21.4", ref, store.Actor(browser))
	})
	var actor, changes string
	if err := f.pool.QueryRow(context.Background(), `SELECT actor, data->>'changes' FROM filament_spool_events
		WHERE spool_id = $1::uuid AND kind = 'edited'`, own).Scan(&actor, &changes); err != nil {
		t.Fatal(err)
	}
	if actor != "p1" || !strings.Contains(changes, `"cost_per_kg": ["30.0000", "21.4000"]`) || strings.Contains(changes, "type_id") {
		t.Fatalf("%s %s", actor, changes)
	}
	for _, spool := range []string{other, linked, noID} {
		err := store.Tx(context.Background(), f.pool, store.Actor(browser), func(tx pgx.Tx) error {
			return st.AdoptSpool(context.Background(), tx, spool, lineID, typeID, "21.4", ref, store.Actor(browser))
		})
		var refused *store.Refused
		if !errors.As(err, &refused) || refused.Code != "spool_refused" {
			t.Fatalf("%s: %v", spool, err)
		}
	}
}

// A proposed spool type with a code a type has is refused; one with a
// new brand makes the brand, and the type's item mirrors its rgba and diameter_mm.
func TestAProposedSpoolTypeIsMadeWithItsItem(t *testing.T) {
	f := newFixture(t)
	st := store.Stock{}
	create := func(body string) (string, error) {
		var typeID string
		err := store.Tx(context.Background(), f.pool, store.Actor(browser), func(tx pgx.Tx) error {
			var err error
			typeID, err = st.CreateSpoolType(context.Background(), tx, json.RawMessage(body), store.Actor(browser))
			return err
		})
		return typeID, err
	}
	typeID, err := create(`{"code": " PLA-X ", "material_name": "PLA", "brand_name": "New Brand", "rgba": "00ff0080",
		"colour_name": "Green", "label_weight_g": 1000}`)
	if err != nil {
		t.Fatal(err)
	}
	item := f.read("/items/"+typeID, 200)
	var props string
	if err := f.pool.QueryRow(context.Background(), `SELECT jsonb_object_agg(p.key, p.value)::text FROM entity_properties p
		JOIN entities e ON e.id = p.entity_id WHERE e.kind = 'item' AND e.ref = $1`, typeID).Scan(&props); err != nil {
		t.Fatal(err)
	}
	if item["name"] != "PLA-X Green" || item["manufacturer"] != "New Brand" || item["kind_id"] != "filament" ||
		props != `{"rgba": "#00FF0080", "diameter_mm": 1.75}` || len(item["missing_properties"].([]any)) != 0 {
		t.Fatalf("%v %s", item, props)
	}
	for _, body := range []string{
		`{"code": "PLA-X", "material_name": "PLA", "rgba": "#00FF00", "label_weight_g": 1000}`,
		`{"code": "PLA-Z", "rgba": "#00FF00", "label_weight_g": 1000}`,
		`{"code": "PLA-Z", "material_name": "PLA", "rgba": "#00FF00", "label_weight_g": 1000, "nozzle_temp_min": 230,
			"nozzle_temp_max": 200}`,
	} {
		_, err := create(body)
		var refused *store.Refused
		if !errors.As(err, &refused) || refused.Code != "spool_type_refused" {
			t.Fatalf("%s: %v", body, err)
		}
	}
}

// types.py _link_book: a proposed type names the price book row of its identity (material,
// subtype and brand names, #RRGGBB and alpha, case aside) in filament_id, else none, with or
// without a cost. It writes no price book row and leaves the row it names as it was.
func TestAProposedTypeLinksItsPriceBookRow(t *testing.T) {
	f := newFixture(t)
	st := store.Stock{}
	ctx := context.Background()
	var book string
	if err := f.pool.QueryRow(ctx, `INSERT INTO filaments (material, brand, colour_name, colour, cost_per_kg, cost_source)
		VALUES ('pla', 'BOLD', 'Ink', '#000000', 30, 'import') RETURNING id`).Scan(&book); err != nil {
		t.Fatal(err)
	}
	create := func(body string) (*string, *string) {
		var typeID string
		within(f, func(ctx context.Context, tx pgx.Tx) error {
			var err error
			typeID, err = st.CreateSpoolType(ctx, tx, json.RawMessage(body), store.Actor(browser))
			return err
		})
		var linked, cost *string
		if err := f.pool.QueryRow(ctx, `SELECT filament_id, cost_per_kg::text FROM filament_spool_types WHERE id = $1::uuid`,
			typeID).Scan(&linked, &cost); err != nil {
			t.Fatal(err)
		}
		return linked, cost
	}
	linked, cost := create(`{"code": "PLA-BLK", "material_name": "PLA", "brand_name": "Bold", "rgba": "#000000",
		"colour_name": "Black", "label_weight_g": 1000, "cost_per_kg": "22.25"}`)
	if linked == nil || *linked != book || cost == nil || *cost != "22.2500" {
		t.Fatalf("filament_id %v, cost %v", linked, cost)
	}
	if linked, _ := create(`{"code": "PLA-BLK2", "material_name": "PLA", "brand_name": "bold", "rgba": "#000000ff",
		"label_weight_g": 1000}`); linked == nil || *linked != book {
		t.Fatalf("a type with no cost links its row too: %v", linked)
	}
	if linked, _ := create(`{"code": "PLA-CLR", "material_name": "PLA", "brand_name": "Bold", "rgba": "#00000080",
		"label_weight_g": 1000, "cost_per_kg": "22.25"}`); linked != nil {
		t.Fatalf("another alpha is another identity: %v", linked)
	}
	if linked, _ := create(`{"code": "PLA-PLN", "material_name": "PLA", "rgba": "#123456", "label_weight_g": 1000,
		"cost_per_kg": "18"}`); linked != nil {
		t.Fatalf("a type with no row links none: %v", linked)
	}
	rows := jsonRows(f, `SELECT jsonb_build_object('cost', cost_per_kg::text, 'touched', updated_at > created_at)
		FROM filaments`)
	if len(rows) != 1 || rows[0]["cost"] != "30.0000" || rows[0]["touched"] != false {
		t.Fatalf("%v", rows)
	}
}

func jsonText(v any) any {
	b, _ := json.Marshal(v)
	return string(b)
}

func sortedNames(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// A back-dated receive books the spool's `created` event on the day the unit came.
func TestABackDatedReceiveBooksTheSpoolsCreatedEventOnThatDay(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	invoice := draft(f, invoiceBody(supplier(f, "Shop"), "subtotal", "20", "shipping", "0", "tax", "0", "total", "20",
		"lines", []any{map[string]any{"description": "PLA white", "quantity": 1, "unit_price": "20", "item_id": typeID}}))
	l := linesOf(invoice)[0]
	day := time.Date(2026, 11, 3, 0, 0, 0, 0, time.UTC)
	cost := wire.Decimal("2000")
	var unit wire.Unit
	within(f, func(ctx context.Context, tx pgx.Tx) error {
		out, err := flow.New(f.pool).Receive(ctx, tx, typeID, handlers.ReceiveIn{By: json.RawMessage(browser), Shop: "USD",
			Units: &wire.ReceiveUnits{Count: 1, CostMinor: &cost, ReceivedAt: &day,
				Line: &wire.LineRef{InvoiceID: id(invoice), LineID: id(l)}}})
		if err == nil {
			unit = out.Units[0]
		}
		return err
	})
	var at time.Time
	if err := f.pool.QueryRow(context.Background(), `SELECT e.at FROM filament_spool_events e
		JOIN filament_spools s ON s.id = e.spool_id WHERE s.unit_id = $1::uuid AND e.kind = 'created'`, unit.ID).Scan(&at); err != nil {
		t.Fatal(err)
	}
	if !at.Equal(day) {
		t.Fatalf("created event at %v, want %v", at, day)
	}
}

// #9900: a received_at later than the insert, within store.ReceivedAhead, books the created
// event at the insert's time, never in the future (store/spools.go, the created event's
// least(..., clock_timestamp())).
func TestAFutureReceiveBooksTheSpoolsCreatedEventNoLaterThanNow(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-BLK", "Black", 1000)
	invoice := draft(f, invoiceBody(supplier(f, "Shop"), "subtotal", "20", "shipping", "0", "tax", "0", "total", "20",
		"lines", []any{map[string]any{"description": "PLA black", "quantity": 1, "unit_price": "20", "item_id": typeID}}))
	l := linesOf(invoice)[0]
	future := time.Now().UTC().Add(store.ReceivedAhead / 2)
	cost := wire.Decimal("2000")
	var unit wire.Unit
	within(f, func(ctx context.Context, tx pgx.Tx) error {
		out, err := flow.New(f.pool).Receive(ctx, tx, typeID, handlers.ReceiveIn{By: json.RawMessage(browser), Shop: "USD",
			Units: &wire.ReceiveUnits{Count: 1, CostMinor: &cost, ReceivedAt: &future,
				Line: &wire.LineRef{InvoiceID: id(invoice), LineID: id(l)}}})
		if err == nil {
			unit = out.Units[0]
		}
		return err
	})
	var at, now time.Time
	if err := f.pool.QueryRow(context.Background(), `SELECT e.at, now() FROM filament_spool_events e
		JOIN filament_spools s ON s.id = e.spool_id WHERE s.unit_id = $1::uuid AND e.kind = 'created'`, unit.ID).Scan(&at, &now); err != nil {
		t.Fatal(err)
	}
	if at.After(now) || at.Equal(future) {
		t.Fatalf("created event at %v, want no later than %v (received_at %v)", at, now, future)
	}
}

// receiveSpool receives one unit of a new spool type on day through the flow: the unit.
func receiveSpool(f *fixture, code string, day time.Time) wire.Unit {
	f.t.Helper()
	typeID := spoolType(f, code, code, 1000)
	cost := wire.Decimal("2000")
	var unit wire.Unit
	within(f, func(ctx context.Context, tx pgx.Tx) error {
		out, err := flow.New(f.pool).Receive(ctx, tx, typeID, handlers.ReceiveIn{By: json.RawMessage(browser), Shop: "USD",
			Units: &wire.ReceiveUnits{Count: 1, CostMinor: &cost, ReceivedAt: &day}})
		if err == nil {
			unit = out.Units[0]
		}
		return err
	})
	return unit
}

// editReceivedAt sets the unit's received_at through the flow: its error.
func editReceivedAt(f *fixture, unitID string, at time.Time) error {
	f.t.Helper()
	return store.Tx(context.Background(), f.pool, store.Actor(browser), func(tx pgx.Tx) error {
		_, err := flow.New(f.pool).UnitUpdate(context.Background(), tx, unitID, wire.UnitPatch{ReceivedAt: &at},
			store.Actor(browser))
		return err
	})
}

func createdAt(f *fixture, unitID string) time.Time {
	f.t.Helper()
	var at time.Time
	if err := f.pool.QueryRow(context.Background(), `SELECT e.at FROM filament_spool_events e
		JOIN filament_spools s ON s.id = e.spool_id WHERE s.unit_id = $1::uuid AND e.kind = 'created'`, unitID).Scan(&at); err != nil {
		f.t.Fatal(err)
	}
	return at
}

func wantBadInput(t *testing.T, err error) {
	t.Helper()
	var refused *store.Refused
	if !errors.As(err, &refused) || refused.Code != "bad_input" {
		t.Fatalf("got %v, want bad_input", err)
	}
}

// #10948: an edited received date moves the spool's created event with the unit's receive
// move, never past now, and is refused once it would fall after another of the spool's events.
func TestAnEditedReceivedDateMovesTheSpoolsCreatedEvent(t *testing.T) {
	f := newFixture(t)
	day := time.Date(2026, 11, 3, 0, 0, 0, 0, time.UTC)
	unit := receiveSpool(f, "PLA-GRN", day)

	earlier := day.AddDate(0, 0, -5)
	if err := editReceivedAt(f, unit.ID, earlier); err != nil {
		t.Fatal(err)
	}
	if at := createdAt(f, unit.ID); !at.Equal(earlier) {
		t.Fatalf("created event at %v, want %v", at, earlier)
	}

	ahead := time.Now().Add(store.ReceivedAhead / 2)
	if err := editReceivedAt(f, unit.ID, ahead); err != nil {
		t.Fatal(err)
	}
	if at := createdAt(f, unit.ID); at.After(time.Now()) {
		t.Fatalf("an edit to %v put the created event in the future, at %v", ahead, at)
	}
	if err := editReceivedAt(f, unit.ID, earlier); err != nil {
		t.Fatal(err)
	}

	weighed := day.AddDate(0, 0, 1)
	if _, err := f.pool.Exec(context.Background(), `INSERT INTO filament_spool_events (spool_id, at, kind, data)
		SELECT id, $2, 'edited', '{}'::jsonb FROM filament_spools WHERE unit_id = $1::uuid`, unit.ID, weighed); err != nil {
		t.Fatal(err)
	}
	wantBadInput(t, editReceivedAt(f, unit.ID, weighed.AddDate(0, 0, 1)))
	if at := createdAt(f, unit.ID); !at.Equal(earlier) {
		t.Fatalf("the refused edit moved the created event to %v", at)
	}
}

// #10948: a received_at more than store.ReceivedAhead after now is refused at receive and
// at edit.
func TestAReceivedDateTooFarAheadIsRefused(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-RED", "Red", 1000)
	ahead := time.Now().Add(store.ReceivedAhead + time.Hour)
	err := store.Tx(context.Background(), f.pool, store.Actor(browser), func(tx pgx.Tx) error {
		_, err := flow.New(f.pool).Receive(context.Background(), tx, typeID, handlers.ReceiveIn{
			By: json.RawMessage(browser), Shop: "USD", Units: &wire.ReceiveUnits{Count: 1, ReceivedAt: &ahead}})
		return err
	})
	wantBadInput(t, err)

	unit := receiveSpool(f, "PLA-YLW", time.Date(2026, 11, 3, 0, 0, 0, 0, time.UTC))
	wantBadInput(t, editReceivedAt(f, unit.ID, ahead))

	// #11018: a lot's receive is refused alike (checkReceiveLot).
	bolt := item(f, "hardware", "M3 bolt")
	f.refused("inventory.ReceiveLot", 422, "bad_input", p("item_id", bolt),
		map[string]any{"qty": "1", "received_at": ahead.UTC().Format(time.RFC3339)})
}
