package store

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// The moves of a configured kind (#7925). The activities' TestStockIsReturnedAndReplaced
// goes through a lot's and a unit's return and replacement; these name each refusal of an in
// move and of a kind's item kinds, and what a replacement takes from the stock it replaces.

const nobody = "0b7f6a4e-5d3c-4b2a-9e1f-123456789abc"

// place is a new location's id.
func place(t *testing.T, pool *pgxpool.Pool) string {
	t.Helper()
	var id string
	if err := pool.QueryRow(context.Background(), `WITH k AS (INSERT INTO filament_location_kinds (name)
		VALUES ('Test shelf ' || gen_random_uuid()) RETURNING id)
		INSERT INTO filament_locations (name, kind_id) SELECT 'Shelf ' || gen_random_uuid(), id FROM k RETURNING id::text`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func unitItem(t *testing.T, pool *pgxpool.Pool, name string) wire.Item {
	t.Helper()
	return must(createItem(t, pool, itemStore(), wire.ItemInput{KindID: "nozzle", Name: name}))
}

func receivedLot(t *testing.T, pool *pgxpool.Pool, item wire.Item, in wire.ReceiveLot) wire.Lot {
	t.Helper()
	return must(inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.Lot, error) {
		return Stock{}.ReceiveLot(ctx, tx, item, in, "USD", Actor(browser))
	}))
}

func receivedUnits(t *testing.T, pool *pgxpool.Pool, item wire.Item, in wire.ReceiveUnits) []wire.Unit {
	t.Helper()
	return must(inTx(t, pool, func(ctx context.Context, tx pgx.Tx) ([]wire.Unit, error) {
		return Stock{}.ReceiveUnits(ctx, tx, item, in, Actor(browser))
	}))
}

// lotReturned and unitReturned send stock back to its supplier: out moves of the configured kind returned.
func lotReturned(t *testing.T, pool *pgxpool.Pool, lot, qty string) {
	t.Helper()
	must(inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.MoveOutResult, error) {
		return RecordLotMove(ctx, tx, lot, wire.MoveOut{Kind: "returned", Qty: dec(qty)}, Actor(browser))
	}))
}

func unitReturned(t *testing.T, pool *pgxpool.Pool, unit string) {
	t.Helper()
	must(inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.MoveOutResult, error) {
		return RecordUnitMove(ctx, tx, unit, wire.MoveOut{Kind: "returned"}, Actor(browser))
	}))
}

// replaced is an in move of the configured kind replaced on item.
func replaced(t *testing.T, pool *pgxpool.Pool, item wire.Item, in wire.MoveIn) (wire.MoveInResult, error) {
	t.Helper()
	in.Kind = "replaced"
	return inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.MoveInResult, error) {
		return RecordInMove(ctx, tx, item.ID, in, Actor(browser))
	})
}

func createMoveKind(t *testing.T, pool *pgxpool.Pool, in wire.MoveKindInput) (wire.MoveKind, error) {
	t.Helper()
	return inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.MoveKind, error) { return CreateMoveKind(ctx, tx, in) })
}

type refusedMove struct {
	name   string
	in     wire.MoveIn
	status int
	code   string
	detail string // a part of the refusal's detail
}

func wantRefusedMoves(t *testing.T, pool *pgxpool.Pool, item wire.Item, cases []refusedMove) {
	t.Helper()
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := replaced(t, pool, item, tc.in)
			if got := refusal(t, err, tc.status, tc.code); !strings.Contains(got.Detail, tc.detail) {
				t.Errorf("%q does not say %q", got.Detail, tc.detail)
			}
		})
	}
}

func TestAnInMoveOfALotItemIsRefused(t *testing.T) {
	pool := testdb.New(t)
	bolt, nut := stockItem(t, pool, "M3 bolt"), stockItem(t, pool, "M3 nut")
	lot := receivedLot(t, pool, bolt, wire.ReceiveLot{Qty: "10"})
	lotReturned(t, pool, lot.ID, "3")
	others := receivedLot(t, pool, nut, wire.ReceiveLot{Qty: "10"})
	lotReturned(t, pool, others.ID, "3")

	wantRefusedMoves(t, pool, bolt, []refusedMove{
		{"a count", wire.MoveIn{Qty: dec("1"), Count: ptr(1)}, 422, "bad_input", "takes qty and replaces_lot_id"},
		{"units replaced", wire.MoveIn{Qty: dec("1"), ReplacesUnitIDs: []string{nobody}}, 422, "bad_input", "takes qty and replaces_lot_id"},
		{"no qty", wire.MoveIn{ReplacesLotID: &lot.ID}, 422, "bad_input", "needs qty"},
		{"a qty that is no number", wire.MoveIn{Qty: dec("1/2")}, 422, "bad_quantity", "1/2"},
		{"a qty of 0", wire.MoveIn{Qty: dec("0")}, 422, "bad_quantity", ": 0"},
		{"half a bolt", wire.MoveIn{Qty: dec("0.5")}, 422, "bad_quantity", "1/2"},
		{"a lot id that is no uuid", wire.MoveIn{Qty: dec("1"), ReplacesLotID: ptr("L-1")}, 404, "lot_not_found", "l-1"},
		{"a lot nobody has", wire.MoveIn{Qty: dec("1"), ReplacesLotID: ptr(nobody)}, 404, "lot_not_found", nobody},
		{"another item's lot", wire.MoveIn{Qty: dec("1"), ReplacesLotID: &others.ID}, 422, "bad_input", "another item's: " + others.ID},
		{"more than left", wire.MoveIn{Qty: dec("4"), ReplacesLotID: &lot.ID}, 409, "not_replaceable", "3 of the lot left"},
		{"a cost below 0", wire.MoveIn{Qty: dec("1"), UnitCostMinor: dec("-1")}, 422, "bad_quantity", "-1"},
		{"a place that is no uuid", wire.MoveIn{Qty: dec("1"), LocationID: ptr("shelf")}, 422, "bad_input", "location_id"},
		{"a place nobody has", wire.MoveIn{Qty: dec("1"), LocationID: ptr(nobody)}, 404, "location_not_found", nobody},
	})
	if n := lotCount(t, pool, bolt); n != 1 {
		t.Errorf("%d lots of the bolt after the refusals, want the one received", n)
	}
	// None of them used up what may be replaced.
	must(replaced(t, pool, bolt, wire.MoveIn{Qty: dec("3"), ReplacesLotID: &lot.ID}))
}

func TestAnInMoveOfAUnitItemIsRefused(t *testing.T) {
	pool := testdb.New(t)
	brass, steel := unitItem(t, pool, "0.4 brass"), unitItem(t, pool, "0.4 steel")
	unit := receivedUnits(t, pool, brass, wire.ReceiveUnits{Count: 1})[0]
	unitReturned(t, pool, unit.ID)
	others := receivedUnits(t, pool, steel, wire.ReceiveUnits{Count: 1})[0]
	unitReturned(t, pool, others.ID)
	many := make([]string, 101)
	for i := range many {
		many[i] = nobody
	}

	wantRefusedMoves(t, pool, brass, []refusedMove{
		{"a qty", wire.MoveIn{Qty: dec("1")}, 422, "bad_input", "takes count or replaces_unit_ids"},
		{"a lot replaced", wire.MoveIn{ReplacesLotID: ptr(nobody)}, 422, "bad_input", "takes count or replaces_unit_ids"},
		{"a count beside units replaced", wire.MoveIn{Count: ptr(1), ReplacesUnitIDs: []string{unit.ID}}, 422, "bad_input", "not both"},
		{"no unit named", wire.MoveIn{ReplacesUnitIDs: []string{}}, 422, "bad_input", "names 1 to 100 units"},
		{"too many units named", wire.MoveIn{ReplacesUnitIDs: many}, 422, "bad_input", "names 1 to 100 units"},
		{"a unit id that is no uuid", wire.MoveIn{ReplacesUnitIDs: []string{unit.ID, "U-1"}}, 404, "unit_not_found", "U-1"},
		{"a unit nobody has", wire.MoveIn{ReplacesUnitIDs: []string{unit.ID, nobody}}, 404, "unit_not_found", nobody},
		{"another item's unit", wire.MoveIn{ReplacesUnitIDs: []string{others.ID}}, 422, "bad_input", "another item's: " + others.ID},
		{"a count of 0", wire.MoveIn{Count: ptr(0)}, 422, "bad_input", "count is 1 to 100, not 0"},
		{"a count past 100", wire.MoveIn{Count: ptr(101)}, 422, "bad_input", "count is 1 to 100, not 101"},
		{"a place nobody has", wire.MoveIn{LocationID: ptr(nobody)}, 404, "location_not_found", nobody},
	})
	// A refusal at the second unit left no replacement of the first.
	must(replaced(t, pool, brass, wire.MoveIn{ReplacesUnitIDs: []string{unit.ID}}))
}

// A replacement lot keeps the cost, its currency and the place of the lot it replaces; a cost
// or a place that the move gives comes first.
func TestAReplacementLotTakesTheReplacedLotsCostAndPlace(t *testing.T) {
	pool := testdb.New(t)
	bolt := stockItem(t, pool, "M3 bolt")
	shelf, bin := place(t, pool), place(t, pool)
	foreign := receivedLot(t, pool, bolt, wire.ReceiveLot{Qty: "10", UnitCostMinor: dec("12.5"), Currency: ptr("EUR"), LocationID: &shelf})
	lotReturned(t, pool, foreign.ID, "4")

	kept := must(replaced(t, pool, bolt, wire.MoveIn{Qty: dec("3"), ReplacesLotID: ptr(strings.ToUpper(foreign.ID))}))
	if l := kept.Lot; l.UnitCostMinor != "0" || !l.CostUnknown || deref(l.CostCurrency) != "EUR" || deref(l.ForeignUnitCostMinor) != "12.5" ||
		deref(l.LocationID) != shelf || l.OnHand != "3" || l.Origin != "move" {
		t.Errorf("the replacement of a lot with a foreign cost: %+v", l)
	}
	if m := kept.Moves[0]; deref(m.ReplacesLotID) != foreign.ID || m.Qty != "3" || !m.CostUnknown {
		t.Errorf("its move: %+v", m)
	}

	given := must(replaced(t, pool, bolt, wire.MoveIn{Qty: dec("1"), ReplacesLotID: &foreign.ID, UnitCostMinor: dec("7"), LocationID: &bin}))
	if l := given.Lot; l.UnitCostMinor != "7" || l.CostUnknown || l.CostCurrency != nil || l.ForeignUnitCostMinor != nil || deref(l.LocationID) != bin {
		t.Errorf("the replacement with a cost and a place of its own: %+v", l)
	}
	// The 4 that left are replaced now: 3 and 1.
	_, err := replaced(t, pool, bolt, wire.MoveIn{Qty: dec("1"), ReplacesLotID: &foreign.ID})
	refusal(t, err, 409, "not_replaceable")

	// With no lot replaced and no cost, the cost is unknown.
	if l := must(replaced(t, pool, bolt, wire.MoveIn{Qty: dec("2")})).Lot; !l.CostUnknown || l.UnitCostMinor != "0" || l.LocationID != nil {
		t.Errorf("a lot that replaces none: %+v", l)
	}
}

// Each unit that comes in takes the name, cost and place of the one it replaces, in the
// order named; a cost or a place that the move gives is every new unit's.
func TestReplacementUnitsTakeWhatTheReplacedOnesHad(t *testing.T) {
	pool := testdb.New(t)
	brass := unitItem(t, pool, "0.4 brass")
	shelf, bin := place(t, pool), place(t, pool)
	dear := receivedUnits(t, pool, brass, wire.ReceiveUnits{Count: 2, Name: "Dear", CostMinor: dec("1800"), LocationID: &shelf})
	free := receivedUnits(t, pool, brass, wire.ReceiveUnits{Count: 2, Name: "Free"})
	for _, u := range append(dear, free...) {
		unitReturned(t, pool, u.ID)
	}

	got := must(replaced(t, pool, brass, wire.MoveIn{ReplacesUnitIDs: []string{free[0].ID, dear[0].ID}}))
	if len(got.Units) != 2 || len(got.Moves) != 2 {
		t.Fatalf("%d units and %d moves, want 2 and 2", len(got.Units), len(got.Moves))
	}
	if u := got.Units[0]; u.Name != "Free" || !u.CostUnknown || u.LocationID != nil || deref(got.Moves[0].ReplacesUnitID) != free[0].ID {
		t.Errorf("the first replacement: %+v", u)
	}
	if u := got.Units[1]; u.Name != "Dear" || u.CostMinor != "1800" || u.CostUnknown || deref(u.LocationID) != shelf || deref(got.Moves[1].ReplacesUnitID) != dear[0].ID {
		t.Errorf("the second replacement: %+v", u)
	}

	got = must(replaced(t, pool, brass, wire.MoveIn{ReplacesUnitIDs: []string{free[1].ID, dear[1].ID}, UnitCostMinor: dec("5"), LocationID: &bin}))
	for i, u := range got.Units {
		if u.CostMinor != "5" || u.CostUnknown || deref(u.LocationID) != bin || got.Moves[i].UnitCostMinor != "5" {
			t.Errorf("a replacement with a cost and a place of its own: %+v", u)
		}
	}

	got = must(replaced(t, pool, brass, wire.MoveIn{Count: ptr(3)}))
	if len(got.Units) != 3 || !got.Units[2].CostUnknown || got.Moves[2].ReplacesUnitID != nil {
		t.Errorf("3 units that replace none: %+v", got)
	}
	// With no count, one.
	if got = must(replaced(t, pool, brass, wire.MoveIn{})); len(got.Units) != 1 {
		t.Errorf("%d units with no count, want 1", len(got.Units))
	}
}

func TestAMoveKindsItemKindsAreChecked(t *testing.T) {
	pool := testdb.New(t)
	kind := func(id string, ids []string) wire.MoveKindInput {
		return wire.MoveKindInput{ID: id, Label: "Found", Effect: "in", KindIDs: ids}
	}
	many := make([]string, kindIDsMax+1)
	for i := range many {
		many[i] = "hardware"
	}
	for _, tc := range []struct {
		name   string
		ids    []string
		status int
		code   string
		detail string
	}{
		{"none", []string{}, 422, "bad_input", "names 1 to 50 item kinds"},
		{"too many", many, 422, "bad_input", "names 1 to 50 item kinds"},
		{"one twice", []string{"hardware", "nozzle", "hardware"}, 422, "bad_input", "names each kind once: hardware"},
		{"one nobody has", []string{"hardware", "no_such_kind"}, 404, "kind_not_found", "no_such_kind"},
	} {
		_, err := createMoveKind(t, pool, kind("found", tc.ids))
		if got := refusal(t, err, tc.status, tc.code); !strings.Contains(got.Detail, tc.detail) {
			t.Errorf("%s: %q does not say %q", tc.name, got.Detail, tc.detail)
		}
	}

	// A kind of move for nozzles alone, then for every kind again.
	made := must(createMoveKind(t, pool, kind("found", []string{"nozzle"})))
	if len(made.KindIDs) != 1 || made.KindIDs[0] != "nozzle" {
		t.Fatalf("kind_ids %v, want nozzle", made.KindIDs)
	}
	bolt, brass := stockItem(t, pool, "M3 bolt"), unitItem(t, pool, "0.4 brass")
	found := func(item wire.Item, in wire.MoveIn) error {
		in.Kind = "found"
		_, err := inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.MoveInResult, error) {
			return RecordInMove(ctx, tx, item.ID, in, Actor(browser))
		})
		return err
	}
	if err := found(brass, wire.MoveIn{}); err != nil {
		t.Errorf("a nozzle found: %v", err)
	}
	refusal(t, found(bolt, wire.MoveIn{Qty: dec("1")}), 409, "move_kind_not_applicable")

	patch := func(raw string) error {
		var p wire.MoveKindPatch
		if err := json.Unmarshal([]byte(raw), &p); err != nil {
			t.Fatal(err)
		}
		_, err := inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.MoveKind, error) {
			return UpdateMoveKind(ctx, tx, "found", p)
		})
		return err
	}
	refusal(t, patch(`{"kind_ids": ["no_such_kind"]}`), 404, "kind_not_found")
	refusal(t, found(bolt, wire.MoveIn{Qty: dec("1")}), 409, "move_kind_not_applicable")
	if err := patch(`{"kind_ids": null}`); err != nil {
		t.Fatal(err)
	}
	if err := found(bolt, wire.MoveIn{Qty: dec("1")}); err != nil {
		t.Errorf("a bolt found once the kind is for every item kind: %v", err)
	}
}
