package store

import (
	"context"
	"fmt"
	"math/big"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// A lot broken down into its contents (#9288): the kit bought on one line becomes its parts.

func breakDown(t *testing.T, pool *pgxpool.Pool, lotID string, in wire.BreakDownInput) (wire.BreakDown, error) {
	t.Helper()
	return inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.BreakDown, error) {
		return BreakDown(ctx, tx, lotID, in, []byte(browser))
	})
}

// kitLot is a lot of qty kits at cost each, received on an earlier day.
func kitLot(t *testing.T, pool *pgxpool.Pool, itemID string, qty, cost string) string {
	t.Helper()
	var id string
	if err := pool.QueryRow(context.Background(), `INSERT INTO stock_lots (item_id, received_qty, on_hand,
		unit_cost_minor, cost_unknown, origin, received_at, created_by)
		VALUES ($1, $2::numeric, $2::numeric, $3::numeric, false, 'manual', '2026-12-01T06:00:00Z', $4) RETURNING id::text`,
		itemID, qty, cost, browser).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestAKitLotBreaksDownIntoLotsOfItsContents(t *testing.T) {
	pool, s := testdb.New(t), itemStore()
	kit := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "Laser kit"}))
	wood := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "Basswood"}))
	acrylic := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "Acrylic"}))
	lot := kitLot(t, pool, kit.ID, "1", "10773")

	got := must(breakDown(t, pool, lot, wire.BreakDownInput{Note: "opened", Contents: []wire.BreakDownContent{
		{ItemID: wood.ID, Qty: "30"}, {ItemID: acrylic.ID, Qty: "19"},
	}}))

	if got.Source.OnHand != "0" || len(got.Lots) != 2 || len(got.Moves) != 3 {
		t.Fatalf("%+v", got)
	}
	if m := got.Moves[0]; m.Kind != "break_down" || m.Qty != "-1" || m.AmountMinor != "-10773" {
		t.Fatalf("source move %+v", m)
	}
	// 10773 over 49 pieces, each piece weighs the same.
	for i, want := range [][2]string{{"30", "219.857143"}, {"19", "219.857143"}} {
		l := got.Lots[i]
		if l.Origin != "break_down" || deref(l.SourceLotID) != lot || l.OnHand != want[0] || l.UnitCostMinor != want[1] ||
			l.InvoiceLineID != nil || l.ReceivedAt.UTC().Format("2006-01-02") != "2026-12-01" || l.Note != "opened" {
			t.Fatalf("lot %d %+v", i, l)
		}
		if m := got.Moves[i+1]; m.Kind != "break_down" || m.Qty != want[0] || deref(m.LotID) != l.ID {
			t.Fatalf("move %d %+v", i, m)
		}
	}
	if on := getItem(t, pool, s, wood.ID).OnHand; on != "30" {
		t.Fatalf("basswood on hand %s", on)
	}
}

func TestCostSharesWeighTheContentsAndPartOfALotBreaksDown(t *testing.T) {
	pool, s := testdb.New(t), itemStore()
	kit := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "Kit"}))
	a := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "A"}))
	b := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "B"}))
	lot := kitLot(t, pool, kit.ID, "4", "100")

	got := must(breakDown(t, pool, lot, wire.BreakDownInput{Qty: dec("2"), Contents: []wire.BreakDownContent{
		{ItemID: a.ID, Qty: "2", CostShare: dec("3")}, {ItemID: b.ID, Qty: "5", CostShare: dec("1")},
	}}))
	if got.Source.OnHand != "2" {
		t.Fatalf("source %+v", got.Source)
	}
	// 200 given up: A takes 150 over 2, B 50 over 5.
	if got.Lots[0].UnitCostMinor != "75" || got.Lots[1].UnitCostMinor != "10" {
		t.Fatalf("%s %s", got.Lots[0].UnitCostMinor, got.Lots[1].UnitCostMinor)
	}
}

func TestTheBreakDownMovesNetToZero(t *testing.T) {
	pool, s := testdb.New(t), itemStore()
	kit := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "Kit"}))
	var contents []wire.BreakDownContent
	for _, name := range []string{"A", "B", "C"} {
		it := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: name}))
		contents = append(contents, wire.BreakDownContent{ItemID: it.ID, Qty: "1"})
	}
	lot := kitLot(t, pool, kit.ID, "1", "100")

	got := must(breakDown(t, pool, lot, wire.BreakDownInput{Contents: contents}))
	// 100 in three equal shares: the first takes what the others' rounding leaves (#11239).
	for i, want := range []string{"33.333334", "33.333333", "33.333333"} {
		if got.Lots[i].UnitCostMinor != want {
			t.Fatalf("lot %d cost %s, want %s", i, got.Lots[i].UnitCostMinor, want)
		}
	}
	netsToZero(t, got)
}

// netsToZero fails unless the break down's moves add up to 0.
func netsToZero(t *testing.T, got wire.BreakDown) {
	t.Helper()
	sum := new(big.Rat)
	for _, m := range got.Moves {
		v, ok := new(big.Rat).SetString(m.AmountMinor)
		if !ok {
			t.Fatalf("amount %q", m.AmountMinor)
		}
		sum.Add(sum, v)
	}
	if sum.Sign() != 0 {
		t.Fatalf("the moves net to %s", sum.FloatString(6))
	}
}

func TestTheRestTakerIsTheContentOfLeastQuantityWithAShare(t *testing.T) {
	pool, s := testdb.New(t), itemStore()
	kit := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "Kit"}))
	item := func(name string) string {
		return must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: name})).ID
	}
	costs := func(got wire.BreakDown) []string {
		var out []string
		for _, l := range got.Lots {
			out = append(out, l.UnitCostMinor)
		}
		return out
	}
	a, b, c := item("A"), item("B"), item("C")

	// The least quantity is not first: B, of 1, takes what A's and C's rounding leaves.
	got := must(breakDown(t, pool, kitLot(t, pool, kit.ID, "1", "100"), wire.BreakDownInput{Contents: []wire.BreakDownContent{
		{ItemID: a, Qty: "3"}, {ItemID: b, Qty: "1"}, {ItemID: c, Qty: "2"},
	}}))
	if want := []string{"16.666667", "16.666665", "16.666667"}; fmt.Sprint(costs(got)) != fmt.Sprint(want) {
		t.Fatalf("costs %v, want %v", costs(got), want)
	}
	netsToZero(t, got)

	// A content whose share is 0 takes no rest, though it is first and of least quantity.
	got = must(breakDown(t, pool, kitLot(t, pool, kit.ID, "1", "100"), wire.BreakDownInput{Contents: []wire.BreakDownContent{
		{ItemID: a, Qty: "1", CostShare: dec("0")}, {ItemID: b, Qty: "1", CostShare: dec("1")}, {ItemID: c, Qty: "3", CostShare: dec("1")},
	}}))
	if want := []string{"0", "49.999999", "16.666667"}; fmt.Sprint(costs(got)) != fmt.Sprint(want) {
		t.Fatalf("costs %v, want %v", costs(got), want)
	}
	netsToZero(t, got)
}

func TestATinyCostOverManyContentsStillNetsToZero(t *testing.T) {
	pool, s := testdb.New(t), itemStore()
	kit := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "Kit"}))
	var contents []wire.BreakDownContent
	for _, name := range []string{"A", "B", "C", "D"} {
		it := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: name}))
		contents = append(contents, wire.BreakDownContent{ItemID: it.ID, Qty: "1"})
	}
	// 0.000002 in four shares of 0.0000005, each rounded up to 0.000001: the last of the others
	// gets what is left, 0, and so does the rest taker.
	got := must(breakDown(t, pool, kitLot(t, pool, kit.ID, "1", "0.000002"), wire.BreakDownInput{Contents: contents}))
	for i, want := range []string{"0", "0.000001", "0.000001", "0"} {
		if got.Lots[i].UnitCostMinor != want {
			t.Fatalf("lot %d cost %s, want %s", i, got.Lots[i].UnitCostMinor, want)
		}
	}
	netsToZero(t, got)
}

func TestABreakDownIsRefused(t *testing.T) {
	pool, s := testdb.New(t), itemStore()
	kit := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "Kit"}))
	part := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "Part"}))
	nozzle := must(createItem(t, pool, s, wire.ItemInput{KindID: "nozzle", Name: "0.4 nozzle"}))
	other := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "Other part"}))
	lot := kitLot(t, pool, kit.ID, "2", "50")
	one := func(id string, qty wire.Decimal) []wire.BreakDownContent {
		return []wire.BreakDownContent{{ItemID: id, Qty: qty}}
	}

	_, err := breakDown(t, pool, "6a0c3c9e-8f4e-4c39-9d3a-3c3f3f3f3f3f", wire.BreakDownInput{Contents: one(part.ID, "1")})
	refusal(t, err, 404, "lot_not_found")
	_, err = breakDown(t, pool, lot, wire.BreakDownInput{})
	refusal(t, err, 422, "bad_input")
	_, err = breakDown(t, pool, lot, wire.BreakDownInput{Contents: one(kit.ID, "1")})
	refusal(t, err, 422, "bad_input")
	_, err = breakDown(t, pool, lot, wire.BreakDownInput{Contents: []wire.BreakDownContent{{ItemID: part.ID, Qty: "1"}, {ItemID: part.ID, Qty: "2"}}})
	refusal(t, err, 422, "bad_input")
	_, err = breakDown(t, pool, lot, wire.BreakDownInput{Contents: one(nozzle.ID, "1")})
	refusal(t, err, 409, "wrong_counting")
	_, err = breakDown(t, pool, lot, wire.BreakDownInput{Qty: dec("3"), Contents: one(part.ID, "1")})
	refusal(t, err, 422, "bad_quantity")
	_, err = breakDown(t, pool, lot, wire.BreakDownInput{Contents: one(part.ID, "1.5")})
	refusal(t, err, 422, "bad_quantity")
	_, err = breakDown(t, pool, lot, wire.BreakDownInput{Contents: []wire.BreakDownContent{{ItemID: part.ID, Qty: "1", CostShare: dec("0")}}})
	refusal(t, err, 422, "bad_input")
	// A share on some contents only (#11239).
	_, err = breakDown(t, pool, lot, wire.BreakDownInput{Contents: []wire.BreakDownContent{
		{ItemID: part.ID, Qty: "1", CostShare: dec("2")}, {ItemID: other.ID, Qty: "1"},
	}})
	refusal(t, err, 422, "bad_input")

	must(breakDown(t, pool, lot, wire.BreakDownInput{Contents: one(part.ID, "8")}))
	_, err = breakDown(t, pool, lot, wire.BreakDownInput{Contents: one(part.ID, "1")})
	refusal(t, err, 409, "lot_empty")
}

// A lot bought in another currency gives up its foreign cost as it gives up its own: shared by
// the same weights, so no cent of either is made or lost, and the contents keep the currency.
func TestAForeignLotsContentsShareItsForeignCost(t *testing.T) {
	pool, s := testdb.New(t), itemStore()
	kit := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "Kit"}))
	var contents []wire.BreakDownContent
	for _, c := range [][3]string{{"A", "3", "1"}, {"B", "7", "2"}, {"C", "1", "1"}} {
		it := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: c[0]}))
		contents = append(contents, wire.BreakDownContent{ItemID: it.ID, Qty: wire.Decimal(c[1]), CostShare: dec(c[2])})
	}
	lot := kitLot(t, pool, kit.ID, "2", "1000")
	if _, err := pool.Exec(context.Background(), `UPDATE stock_lots SET cost_currency = 'EUR', foreign_unit_cost_minor = 901
		WHERE id = $1`, lot); err != nil {
		t.Fatal(err)
	}
	got := must(breakDown(t, pool, lot, wire.BreakDownInput{Qty: dec("1"), Contents: contents}))
	netsToZero(t, got)
	sum := new(big.Rat)
	for i, l := range got.Lots {
		var currency, foreign string
		if err := pool.QueryRow(context.Background(), `SELECT cost_currency, (foreign_unit_cost_minor * received_qty)::text
			FROM stock_lots WHERE id = $1`, l.ID).Scan(&currency, &foreign); err != nil || currency != "EUR" {
			t.Fatalf("lot %d: %q %v", i, currency, err)
		}
		sum.Add(sum, rat(foreign))
	}
	// The one kit given up cost 901, and C, one piece, takes what the others' rounding leaves.
	if sum.Cmp(rat("901")) != 0 {
		t.Errorf("the contents' foreign costs add up to %s", sum.FloatString(6))
	}
	var left, kept string
	if err := pool.QueryRow(context.Background(), `SELECT on_hand::text, foreign_unit_cost_minor::text FROM stock_lots WHERE id = $1`,
		lot).Scan(&left, &kept); err != nil || rat(left).Cmp(rat("1")) != 0 || rat(kept).Cmp(rat("901")) != 0 {
		t.Errorf("the lot keeps %s at %s, %v", left, kept, err)
	}
}

// Contents of an unknown cost are of unknown cost: the kit's 0 is no price.
func TestTheContentsOfAnUnknownCostAreUnknown(t *testing.T) {
	pool, s := testdb.New(t), itemStore()
	kit := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "Kit"}))
	part := must(createItem(t, pool, s, wire.ItemInput{KindID: "general_consumable", Name: "Part"}))
	lot := kitLot(t, pool, kit.ID, "1", "0")
	if _, err := pool.Exec(context.Background(), `UPDATE stock_lots SET cost_unknown = true WHERE id = $1`, lot); err != nil {
		t.Fatal(err)
	}
	got := must(breakDown(t, pool, lot, wire.BreakDownInput{Contents: []wire.BreakDownContent{{ItemID: part.ID, Qty: "4"}}}))
	if !got.Lots[0].CostUnknown || !got.Moves[0].CostUnknown || !got.Moves[1].CostUnknown {
		t.Fatalf("%+v", got)
	}
}
