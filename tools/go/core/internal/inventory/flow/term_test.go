package flow

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/handlers"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/model"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// receive.service_term (design §4.6, #9006 K3 Task 1): a term service's instance, a unit
// with starts_at and ends_at, and the covers relations to what it covers.

// termItem is an item of the seeded term kind service_plan whose receive has term_months.
func termItem(t *testing.T, pool *pgxpool.Pool, months int) string {
	t.Helper()
	items := &store.Items{Cat: handlers.Builtin()}
	return out(run(t, pool, func(ctx context.Context, tx pgx.Tx) (string, error) {
		it, err := items.Create(ctx, tx, wire.ItemInput{KindID: "service_plan", Name: "Printer care plan",
			Steps: model.Steps{"receive": {Params: map[string]any{"term_months": months}}}}, store.Actor(by))
		return it.ID, err
	})).ok(t)
}

func receiveTerm(f *Flow, t *testing.T, item string, in wire.ReceiveTerm) ([]wire.Unit, *store.Refused) {
	t.Helper()
	out, refused := run(t, f.Pool, func(ctx context.Context, tx pgx.Tx) (handlers.ReceiveOut, error) {
		return f.Receive(ctx, tx, item, handlers.ReceiveIn{Term: &in, By: store.Actor(by), Shop: "USD"})
	})
	return out.Units, refused
}

func TestATermStartsAndEndsByItsMonths(t *testing.T) {
	f, pool := setup(t)
	plan := termItem(t, pool, 24)
	starts := time.Date(2026, 11, 25, 0, 0, 0, 0, time.UTC)

	units := out(receiveTerm(f, t, plan, wire.ReceiveTerm{StartsAt: starts, CostMinor: ptr(wire.Decimal("9900")),
		Name: "H2C care"})).ok(t)

	if len(units) != 1 {
		t.Fatalf("%d units", len(units))
	}
	u := units[0]
	eq(t, []string{u.Status, u.CostMinor, u.Name, u.Origin}, []string{"in_stock", "9900", "H2C care", "manual"})
	if u.StartsAt == nil || !u.StartsAt.Equal(starts) {
		t.Fatalf("starts_at %v", u.StartsAt)
	}
	if want := time.Date(2028, 11, 25, 0, 0, 0, 0, time.UTC); u.EndsAt == nil || !u.EndsAt.Equal(want) {
		t.Fatalf("ends_at %v, want %v", u.EndsAt, want)
	}
	ms := moves(t, pool, store.MoveFilter{ItemID: plan})
	if len(ms) != 1 || ms[0].Kind != "receive" || ms[0].Qty != "1" || ms[0].UnitID == nil || *ms[0].UnitID != u.ID {
		t.Fatalf("%+v", ms)
	}
}

func TestATermCoversWhatItNames(t *testing.T) {
	f, pool := setup(t)
	plan := termItem(t, pool, 12)
	nozzle := newItem(t, pool, "nozzle", "0.4 hardened")
	printer := out(receiveUnits(f, t, nozzle, wire.ReceiveUnits{Count: 1})).ok(t)[0]

	// The printer twice: its second relation meets the open first one, and the insert's
	// ON CONFLICT ... DO NOTHING keeps one.
	units := out(receiveTerm(f, t, plan, wire.ReceiveTerm{StartsAt: *day(25),
		Covers: []string{"unit:" + printer.ID, "item:" + nozzle, "unit:" + printer.ID}})).ok(t)

	from := entityID(t, pool, "unit", units[0].ID)
	for _, to := range []string{entityID(t, pool, "unit", printer.ID), entityID(t, pool, "item", nozzle)} {
		if n := countRows(t, pool, `SELECT count(*) FROM relations WHERE type_id = 'covers' AND ended_at IS NULL
			AND from_entity = '`+from+`' AND to_entity = '`+to+`'`); n != 1 {
			t.Fatalf("%d covers relations to %s", n, to)
		}
	}
	if n := countRows(t, pool, "SELECT count(*) FROM relations"); n != 2 {
		t.Fatalf("%d relations", n)
	}
}

func TestCoversRefusesAThingItsRuleRefuses(t *testing.T) {
	f, pool := setup(t)
	plan := termItem(t, pool, 12)
	var supplier string
	if err := pool.QueryRow(bg, `INSERT INTO filament_suppliers (name) VALUES ('Shop') RETURNING id::text`).Scan(&supplier); err != nil {
		t.Fatal(err)
	}

	_, refused := receiveTerm(f, t, plan, wire.ReceiveTerm{StartsAt: *day(25), Covers: []string{"supplier:" + supplier}})

	wantRefused(t, refused, 422, "relation_target_refused")
	for _, table := range []string{"stock_units", "stock_moves", "relations", "entities"} {
		if n := countRows(t, pool, "SELECT count(*) FROM "+table); n != 0 {
			t.Fatalf("%s has %d rows", table, n)
		}
	}
	// A target the rule allows that does not exist is the entities' 404.
	_, refused = receiveTerm(f, t, plan, wire.ReceiveTerm{StartsAt: *day(25),
		Covers: []string{"unit:0b7f6a4e-5d3c-4b2a-9e1f-123456789abc"}})
	wantRefused(t, refused, 404, "entity_not_found")
}

func TestATermOnAPhysicalItemIsRefused(t *testing.T) {
	f, pool := setup(t)
	nozzle := newItem(t, pool, "nozzle", "0.4")

	// A unit item's receive is receive.units, which takes units, not a term.
	_, refused := receiveTerm(f, t, nozzle, wire.ReceiveTerm{StartsAt: *day(25)})
	wantRefused(t, refused, 409, "wrong_counting")
	// A term item takes neither lots nor units.
	plan := termItem(t, pool, 12)
	_, refused = receiveUnits(f, t, plan, wire.ReceiveUnits{Count: 1})
	wantRefused(t, refused, 409, "wrong_counting")
	if n := countRows(t, pool, "SELECT count(*) FROM stock_units"); n != 0 {
		t.Fatalf("%d units", n)
	}
}

func TestATermNeedsItsMonthsAndItsStart(t *testing.T) {
	f, pool := setup(t)
	items := &store.Items{Cat: handlers.Builtin()}
	bare := out(run(t, pool, func(ctx context.Context, tx pgx.Tx) (string, error) {
		it, err := items.Create(ctx, tx, wire.ItemInput{KindID: "warranty", Name: "Bare warranty"}, store.Actor(by))
		return it.ID, err
	})).ok(t)

	_, refused := receiveTerm(f, t, bare, wire.ReceiveTerm{StartsAt: *day(25)})
	wantRefused(t, refused, 409, "step_incomplete")

	_, refused = receiveTerm(f, t, termItem(t, pool, 12), wire.ReceiveTerm{})
	wantRefused(t, refused, 422, "bad_input")
}
