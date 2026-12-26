package store

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

var ledgerStart = time.Date(2026, 11, 14, 12, 0, 0, 0, time.UTC)

// anEvent is a ledger event at a minute; the test gives it its seq by its place in the list.
func anEvent(minute int, kind, source string, set func(*ledgerEvent)) ledgerEvent {
	e := ledgerEvent{at: ledgerStart.Add(time.Duration(minute) * time.Minute), kind: kind, data: map[string]any{}}
	if source != "" {
		e.source = &source
	}
	if set != nil {
		set(&e)
	}
	return e
}

func weighed(minute int, source string, grams float64) ledgerEvent {
	return anEvent(minute, "weighed", source, func(e *ledgerEvent) { e.gramsAfter = &grams })
}

func amsReading(minute int, pct float64, printing bool) ledgerEvent {
	return anEvent(minute, "ams_reading", "ams_remain", func(e *ledgerEvent) {
		e.data["remain_pct"], e.data["printing"] = pct, printing
	})
}

// ownPlate is a plate ScadBuddy booked: its start's estimate, or its end's actual.
func ownPlate(minute int, kind string, delta float64, ref string) ledgerEvent {
	source := printActual
	if kind == printStarted {
		source = printEstimate
	}
	return anEvent(minute, kind, source, func(e *ledgerEvent) {
		e.delta, e.refKind, e.refID = &delta, ptrTo(printRun), &ref
	})
}

// bbPlate is Bambuddy's usage row of a job, and bbState its record of the spool's weight.
func bbPlate(minute int, delta float64, job string) ledgerEvent {
	return anEvent(minute, printEnded, printActual, func(e *ledgerEvent) {
		e.delta, e.refKind, e.refID, e.data["job"] = &delta, ptrTo(bbUsage), ptrTo("usage-"+job), job
	})
}

func bbState(minute int, grams float64) ledgerEvent {
	return anEvent(minute, "synced_from_bb", "bb", func(e *ledgerEvent) {
		e.gramsAfter, e.refKind = &grams, ptrTo("bb_spool")
	})
}

// The grams left on a spool are its newest reading less what was printed after it, each plate
// counted once. The rule is a port of backend/scadbuddy/filament/ledger.py grams_left, and these
// cases are in its test (backend/tests/filament/test_ledger.py) with the same grams, so that a
// receive in Go and an edit in Python give one spool one weight.
func TestGramsLeft(t *testing.T) {
	noGrams := func(e ledgerEvent) ledgerEvent { e.delta = nil; return e }
	for _, c := range []struct {
		name    string
		events  []ledgerEvent
		locked  bool
		noLabel bool
		want    float64
		unknown bool
	}{
		{name: "no event", unknown: true},
		{name: "a use with no reading", events: []ledgerEvent{ownPlate(1, printEnded, -5, "r")}, unknown: true},
		{name: "a use after a weighing", events: []ledgerEvent{weighed(1, "scale", 800), ownPlate(2, printEnded, -50, "r")}, want: 750},
		{name: "a use before the weighing is in it", events: []ledgerEvent{ownPlate(1, printEnded, -50, "r"), weighed(2, "scale", 800)}, want: 800},
		{name: "never below zero", events: []ledgerEvent{weighed(0, "scale", 3), ownPlate(1, printEnded, -5, "r")}, want: 0},

		// The AMS's percent of the label weight.
		{name: "an AMS reading", events: []ledgerEvent{amsReading(1, 90, false)}, want: 900},
		{name: "an AMS reading with no label weight", events: []ledgerEvent{amsReading(1, 90, false)}, noLabel: true, unknown: true},
		{name: "an AMS reading after a weighing", events: []ledgerEvent{weighed(1, "scale", 800), amsReading(2, 70, false)}, want: 700},
		{name: "an AMS reading on a locked weight", events: []ledgerEvent{weighed(1, "scale", 800), ownPlate(2, printEnded, -50, "r"), amsReading(3, 70, false)}, locked: true, want: 750},
		{name: "an AMS reading older than a person's", events: []ledgerEvent{amsReading(1, 90, false), weighed(2, "person", 600)}, want: 600},
		{name: "an AMS reading during a plate", events: []ledgerEvent{weighed(0, "scale", 800), ownPlate(1, printStarted, -40, "r/J/0"), amsReading(2, 74, true)}, want: 760},
		{name: "the same reading with the printer idle", events: []ledgerEvent{weighed(0, "scale", 800), ownPlate(1, printStarted, -40, "r/J/0"), amsReading(2, 74, false)}, want: 740},

		// An estimate stands until its plate ends.
		{name: "an estimate", events: []ledgerEvent{weighed(1, "scale", 500), ownPlate(2, printStarted, -40, "r1")}, want: 460},
		{name: "an actual takes the estimate's place", events: []ledgerEvent{weighed(1, "scale", 500), ownPlate(2, printStarted, -40, "r1"), ownPlate(3, printEnded, -35, "r1")}, want: 465},
		{name: "an end with no grams drops the estimate", events: []ledgerEvent{weighed(1, "scale", 500), ownPlate(2, printStarted, -40, "r1"), noGrams(ownPlate(3, printEnded, 0, "r1"))}, want: 500},
		{name: "another plate's end leaves the estimate", events: []ledgerEvent{weighed(1, "scale", 500), ownPlate(2, printStarted, -40, "r1"), ownPlate(3, printEnded, -35, "r2")}, want: 425},

		// At one instant a use comes before a reading, and readings keep their booked order.
		{name: "a reading at a plate's end holds that plate", events: []ledgerEvent{weighed(0, "scale", 800), amsReading(1, 70, false), ownPlate(1, printEnded, -50, "r/J/0")}, want: 700},
		{name: "two readings of one time", events: []ledgerEvent{weighed(1, "scale", 800), weighed(1, "scale", 500)}, want: 500},

		// A plate that both ScadBuddy and Bambuddy booked counts once, by Bambuddy's grams.
		{name: "a plate booked by both", events: []ledgerEvent{weighed(0, "scale", 800), ownPlate(1, printStarted, -40, "r/J/0"), bbPlate(2, -41, "J"), ownPlate(3, printEnded, -38, "r/J/0")}, want: 759},
		{name: "two plates, one booked by both", events: []ledgerEvent{weighed(0, "scale", 800), ownPlate(1, printEnded, -38, "r/J/0"), bbPlate(2, -41, "J"), ownPlate(3, printEnded, -10, "r/K/0")}, want: 749},
		{name: "a failed plate takes Bambuddy's partial grams", events: []ledgerEvent{weighed(0, "scale", 600), ownPlate(1, printEnded, 0, "r/J/0"), bbPlate(2, -23.4, "J")}, want: 576.6},
		{name: "one spool in two slots is one Bambuddy row", events: []ledgerEvent{weighed(0, "scale", 300), ownPlate(1, printEnded, -10, "r/J/0"), ownPlate(1, printEnded, -15, "r/J/1"), bbPlate(2, -26, "J")}, want: 274},

		// Each anchor is compared in its own clock: Bambuddy's with its usage row's time, any
		// other with ScadBuddy's time of the plate.
		{name: "Bambuddy's weight holds its own usage row", events: []ledgerEvent{ownPlate(5, printEnded, -38, "r/J/0"), bbPlate(10, -41, "J"), bbState(10, 500)}, want: 500},
		{name: "Bambuddy's weight booked before the usage row of its time", events: []ledgerEvent{ownPlate(5, printEnded, -38, "r/J/0"), bbState(10, 500), bbPlate(10, -41, "J")}, want: 500},
		{name: "Bambuddy's weight holds a plate that ends later by ScadBuddy's clock", events: []ledgerEvent{bbPlate(2, -41, "J"), bbState(2, 500), ownPlate(5, printEnded, -38, "r/J/0")}, want: 500},
		{name: "Bambuddy's row after its weight", events: []ledgerEvent{ownPlate(1, printEnded, -38, "r/J/0"), bbState(2, 500), bbPlate(3, -41, "J")}, want: 459},
		{name: "an AMS reading after ScadBuddy's end holds a later Bambuddy row", events: []ledgerEvent{ownPlate(5, printEnded, -38, "r/J/0"), amsReading(6, 50, false), bbPlate(9, -41, "J")}, want: 500},
		{name: "an AMS reading before ScadBuddy's end does not", events: []ledgerEvent{ownPlate(0, printStarted, -40, "r/J/0"), bbPlate(1, -23.4, "J"), amsReading(2, 60, false), ownPlate(3, printEnded, 0, "r/J/0")}, want: 576.6},
	} {
		t.Run(c.name, func(t *testing.T) {
			grams := int64(1000)
			label := &grams
			if c.noLabel {
				label = nil
			}
			for i := range c.events {
				c.events[i].seq = int64(i + 1)
			}
			// The rule orders the events itself, so the order they are read in changes nothing.
			backwards := make([]ledgerEvent, 0, len(c.events))
			for i := len(c.events) - 1; i >= 0; i-- {
				backwards = append(backwards, c.events[i])
			}
			for _, events := range [][]ledgerEvent{c.events, backwards} {
				got := gramsLeft(events, c.locked, label)
				switch {
				case c.unknown && got != nil:
					t.Errorf("grams left %v, want unknown", *got)
				case !c.unknown && got == nil:
					t.Errorf("grams left unknown, want %v", c.want)
				case !c.unknown && math.Abs(*got-c.want) > 1e-9:
					t.Errorf("grams left %v, want %v", *got, c.want)
				}
			}
		})
	}
}

// adoptedLine is an invoice line of a new supplier's invoice, which a spool can take.
func adoptedLine(t *testing.T, pool *pgxpool.Pool) string {
	t.Helper()
	ctx := context.Background()
	var supplier string
	if err := pool.QueryRow(ctx, `INSERT INTO suppliers (name) VALUES ('Shop ' || gen_random_uuid()) RETURNING id::text`).
		Scan(&supplier); err != nil {
		t.Fatal(err)
	}
	var line string
	if err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		_, d, err := CreateInvoice(ctx, tx, wire.InvoiceInput{SupplierID: supplier, InvoiceDate: "2026-11-20", Currency: "USD",
			Subtotal: "20", Total: "20", Lines: []wire.InvoiceLineInput{{Description: "PLA", Quantity: 1, UnitPrice: "20"}}})
		if err == nil {
			line = d.Lines[0].ID
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return line
}

func spoolType(t *testing.T, pool *pgxpool.Pool, code, extra string) string {
	t.Helper()
	ctx := context.Background()
	var id string
	if err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		var err error
		id, err = Stock{}.CreateSpoolType(ctx, tx, json.RawMessage(`{"code": "`+code+`", "material_name": "PLA", "rgba": "#00AE42",
			"label_weight_g": 1000`+extra+`}`), Actor(browser))
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return id
}

// looseSpool is a spool with a material and no type.
func looseSpool(t *testing.T, pool *pgxpool.Pool) string {
	t.Helper()
	var id string
	if err := pool.QueryRow(context.Background(), `INSERT INTO filament_spools (material_id)
		SELECT id FROM filament_materials ORDER BY sort_order, id LIMIT 1 RETURNING id::text`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func adopt(pool *pgxpool.Pool, spool, line, typeID string, cost wire.Decimal, by string) error {
	ctx := context.Background()
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		return Stock{}.AdoptSpool(ctx, tx, spool, line, typeID, cost, wire.SpoolRef{Kind: "invoice", ID: line, Actor: "invoice"}, Actor(by))
	})
}

// A spool that gets its first type from an invoice line takes the type's label weight, so its
// AMS percent becomes grams, less what was printed since; its other figures are read from its
// history again, and the presets a migration gave it go, its own stay.
func TestAnAdoptedSpoolsWeightIsReadFromItsHistoryAgain(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	spool, line, typeID := looseSpool(t, pool), adoptedLine(t, pool), spoolType(t, pool, "PLA-ADOPT", "")
	if _, err := pool.Exec(ctx, `INSERT INTO filament_spool_events (spool_id, at, kind, source, grams_after, delta_g, ref_kind, ref_id, data)
		VALUES ($1, '2026-11-01T00:00:00Z', 'weighed', 'scale', 950, NULL, NULL, NULL, '{"drift_g": -4.5}'),
		($1, '2026-11-02T00:00:00Z', 'dried', NULL, NULL, NULL, NULL, NULL, '{"temp_c": 55, "hours": 8.5}'),
		($1, '2026-11-03T00:00:00Z', 'ams_reading', 'ams_remain', NULL, NULL, NULL, NULL, '{"remain_pct": 60}'),
		($1, '2026-11-04T00:00:00Z', 'print_ended', 'print_actual', NULL, -25, 'print_run', 'r/J/0', '{}')`, spool); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO filament_spool_presets (spool_id, printer_model, nozzle_diameter, slicer_filament, migrated)
		VALUES ($1, 'H2D', '0.4', 'migrated-one', true), ($1, 'X1C', '0.4', 'own-one', false)`, spool); err != nil {
		t.Fatal(err)
	}

	if err := adopt(pool, spool, line, typeID, "20.5", browser); err != nil {
		t.Fatal(err)
	}

	var row string
	if err := pool.QueryRow(ctx, `SELECT concat_ws(' ', grams_left, last_weighed_g, last_drift_g, last_dried_temp_c, last_dried_hours,
		to_char(last_weighed_at AT TIME ZONE 'UTC', 'DD'), to_char(last_dried_at AT TIME ZONE 'UTC', 'DD'),
		to_char(last_used_at AT TIME ZONE 'UTC', 'DD'), cost_per_kg::float8, type_id = $2, invoice_line_id = $3)
		FROM filament_spools WHERE id = $1`, spool, typeID, line).Scan(&row); err != nil {
		t.Fatal(err)
	}
	if want := "575 950 -4.5 55 8.50 01 02 04 20.5 t t"; row != want {
		t.Errorf("the spool is %q, want %q", row, want)
	}
	var left string
	if err := pool.QueryRow(ctx, `SELECT string_agg(slicer_filament, ',') FROM filament_spool_presets WHERE spool_id = $1`,
		spool).Scan(&left); err != nil || left != "own-one" {
		t.Errorf("presets %q, %v; want its own", left, err)
	}
	var actor string
	var before *float64
	var changes map[string][]any
	if err := pool.QueryRow(ctx, `SELECT actor, grams_before, data->'changes' FROM filament_spool_events
		WHERE spool_id = $1 AND kind = 'edited'`, spool).Scan(&actor, &before, &changes); err != nil {
		t.Fatal(err)
	}
	if actor != "invoice" || before != nil {
		t.Errorf("the edit is by %q with %v g before; want the invoice, and none known", actor, before)
	}
	if c := changes["type_id"]; len(c) != 2 || c[0] != nil || c[1] != typeID {
		t.Errorf("type change %v", c)
	}
	if c := changes["invoice_line_id"]; len(c) != 2 || c[0] != nil || c[1] != line {
		t.Errorf("line change %v", c)
	}
	c := changes["presets"]
	if len(c) != 2 {
		t.Fatalf("presets change %v", c)
	}
	if was, now := c[0].([]any), c[1].([]any); len(was) != 2 || len(now) != 1 || now[0].(map[string]any)["slicer_filament"] != "own-one" {
		t.Errorf("presets change from %v to %v", was, now)
	}
}

// A line's cost takes the place of a spool's own at the person's word, so the edit names the
// person, and an agent's call names the agent beside it.
func TestAnAdoptedSpoolsOwnCostIsReplacedByAPerson(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	typeID := spoolType(t, pool, "PLA-OWN", "")
	var spool string
	if err := pool.QueryRow(ctx, `INSERT INTO filament_spools (type_id, cost_per_kg) VALUES ($1, 30) RETURNING id::text`, typeID).
		Scan(&spool); err != nil {
		t.Fatal(err)
	}
	by := `{"kind": "agent", "principal": "user:x#ana", "session": "s1", "run_id": null}`
	if err := adopt(pool, spool, adoptedLine(t, pool), typeID, "20.5", by); err != nil {
		t.Fatal(err)
	}
	var actor string
	var data struct {
		Author  map[string]string `json:"author"`
		Changes map[string][]any  `json:"changes"`
	}
	if err := pool.QueryRow(ctx, `SELECT actor, data FROM filament_spool_events WHERE spool_id = $1 AND kind = 'edited'`, spool).
		Scan(&actor, &data); err != nil {
		t.Fatal(err)
	}
	if actor != "user:x#ana" {
		t.Errorf("the edit is by %q", actor)
	}
	if len(data.Author) != 2 || data.Author["principal"] != "user:x#ana" || data.Author["session"] != "s1" {
		t.Errorf("author %v, want the agent's principal and session", data.Author)
	}
	if c := data.Changes["cost_per_kg"]; len(c) != 2 || c[0] != "30.0000" || !strings.HasPrefix(c[1].(string), "20.5") {
		t.Errorf("cost change %v", c)
	}
	if c, ok := data.Changes["type_id"]; ok {
		t.Errorf("a type that stays is a change: %v", c)
	}
}

// A spool that cannot take the line is refused, and keeps its row and its history.
func TestASpoolThatCannotBeAdoptedIsRefused(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	line, typeID, other := adoptedLine(t, pool), spoolType(t, pool, "PLA-A", `, "nozzle_temp_min": 210`), spoolType(t, pool, "PLA-B", "")
	taken := looseSpool(t, pool)
	if err := adopt(pool, taken, line, typeID, "20", browser); err != nil {
		t.Fatal(err)
	}
	next := adoptedLine(t, pool)
	typed, loose, cold := looseSpool(t, pool), looseSpool(t, pool), looseSpool(t, pool)
	if _, err := pool.Exec(ctx, `UPDATE filament_spools SET type_id = CASE WHEN id = $1 THEN $2::uuid END,
		nozzle_temp_max = CASE WHEN id = $3 THEN 200 END WHERE id IN ($1, $3)`, typed, other, cold); err != nil {
		t.Fatal(err)
	}
	state := func() (s string) {
		if err := pool.QueryRow(ctx, `SELECT (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM filament_spools s)::text
			|| (SELECT count(*) FROM filament_spool_events)`).Scan(&s); err != nil {
			t.Fatal(err)
		}
		return s
	}
	before := state()
	for _, c := range []struct {
		name, spool, detail string
		cost                wire.Decimal
	}{
		{"no such spool", "00000000-0000-0000-0000-000000000001", "does not exist", "20"},
		{"a spool an invoice line has", taken, "already belongs to an invoice line", "20"},
		{"a spool of another type", typed, "has another spool type", "20"},
		{"a cost past the column", loose, "cannot be written", "1000000000"},
		{"a cost below zero", loose, "cannot be written", "-1"},
		{"temperatures that cross the type's", cold, "nozzle_temp_min is above nozzle_temp_max", "20"},
	} {
		err := adopt(pool, c.spool, next, typeID, c.cost, browser)
		var refused *Refused
		if !errors.As(err, &refused) || refused.Status != 409 || refused.Code != "spool_refused" || !strings.Contains(refused.Detail, c.detail) {
			t.Errorf("%s: %v, want 409 spool_refused with %q", c.name, err, c.detail)
		}
	}
	if state() != before {
		t.Error("a refused adoption changed a spool")
	}
}

// An archived spool keeps its type (#6707): it takes the line and the cost alone.
func TestAnArchivedSpoolKeepsItsType(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	typeID, spool := spoolType(t, pool, "PLA-ARCHIVED", ""), looseSpool(t, pool)
	if _, err := pool.Exec(ctx, `UPDATE filament_spools SET archived_at = now() WHERE id = $1`, spool); err != nil {
		t.Fatal(err)
	}
	line := adoptedLine(t, pool)
	if err := adopt(pool, spool, line, typeID, "20", browser); err != nil {
		t.Fatal(err)
	}
	var typed, onLine bool
	if err := pool.QueryRow(ctx, `SELECT type_id IS NOT NULL, invoice_line_id = $2 FROM filament_spools WHERE id = $1`, spool, line).
		Scan(&typed, &onLine); err != nil || typed || !onLine {
		t.Errorf("typed %v, on the line %v, %v; want the line alone", typed, onLine, err)
	}
}
