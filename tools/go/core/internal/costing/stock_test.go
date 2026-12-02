package costing

import (
	"context"
	"errors"
	"math/big"
	"testing"
)

func TestAmountAndUnitCostRoundATieAwayFromZero(t *testing.T) {
	cases := []struct{ got, want string }{
		{Text(Amount(rat("1"), rat("0.0000005"))), "0.000001"},
		{Text(Amount(rat("-1"), rat("0.0000005"))), "-0.000001"},
		{Text(Amount(rat("3"), rat("1.5"))), "4.5"},
		{Text(UnitCost(rat("0.0000025"), rat("1"))), "0.000003"},
		{Text(UnitCost(rat("10"), rat("3"))), "3.333333"},
		{Text(UnitCost(rat("20"), rat("3"))), "6.666667"},
		{Text(Minor(rat("1.25"), 2)), "125"},
		{Text(Minor(rat("1.25"), 0)), "1.25"},
	}
	for i, c := range cases {
		if c.got != c.want {
			t.Errorf("case %d = %s, want %s", i, c.got, c.want)
		}
	}
}

func TestLineUnitCostRoundsATieToEven(t *testing.T) {
	// 0.00025 and 0.00035 are 5th-place ties: half to even gives 0.0002 and 0.0004.
	if got := LineUnitCost(rat("0.0005"), rat("2")); got != "0.0002" {
		t.Errorf("LineUnitCost = %s, want 0.0002", got)
	}
	if got := LineUnitCost(rat("0.0007"), rat("2")); got != "0.0004" {
		t.Errorf("LineUnitCost = %s, want 0.0004", got)
	}
	if got := LineUnitCost(rat("25"), rat("3")); got != "8.3333" {
		t.Errorf("LineUnitCost = %s, want 8.3333", got)
	}
	// In minor units at 6 places, half away from zero: 2500 / 3 and 1 / 2000000 (JPY).
	if got := Text(LineUnitCostMinor(rat("25"), rat("3"), 2)); got != "833.333333" {
		t.Errorf("LineUnitCostMinor = %s, want 833.333333", got)
	}
	if got := Text(LineUnitCostMinor(rat("1"), rat("2000000"), 0)); got != "0.000001" {
		t.Errorf("LineUnitCostMinor = %s, want 0.000001", got)
	}
}

func TestTakeCostKeepsTheKnownShare(t *testing.T) {
	unit, unknown := TakeCost([]Taken{
		{Qty: rat("2"), UnitCost: rat("10")},
		{Qty: rat("1"), UnitCost: rat("99"), Unknown: true},
	}, rat("3"))
	if Text(unit) != "6.666667" || !unknown {
		t.Errorf("TakeCost = %s %v, want 6.666667 true", Text(unit), unknown)
	}
	unit, unknown = TakeCost([]Taken{{Qty: rat("0.5"), UnitCost: rat("0.000001")}}, rat("0.5"))
	// Amount(0.5, 0.000001) is a tie at 6 places: 0.000001; over 0.5 it is 0.000002.
	if Text(unit) != "0.000002" || unknown {
		t.Errorf("TakeCost = %s %v, want 0.000002 false", Text(unit), unknown)
	}
}

func TestPartsCostSumsKnownMovesAndFlagsAnOpenUnknownUse(t *testing.T) {
	parts := PartsCost([]Move{
		{OrderItemID: "a", Amount: rat("-30"), Open: true},
		{OrderItemID: "a", Amount: rat("-5"), Unknown: true, Open: true},
		{OrderItemID: "b", Amount: rat("-7"), Unknown: true},
		{OrderItemID: "b", Amount: rat("7"), Unknown: true},
		{OrderItemID: "c", Amount: rat("-4")},
		{OrderItemID: "c", Amount: rat("4")},
	})
	a, b, c := parts["a"], parts["b"], parts["c"]
	if Text(a.Cost) != "30" || !a.Unknown || !a.Open {
		t.Errorf("a = %s %v %v, want 30 true true", Text(a.Cost), a.Unknown, a.Open)
	}
	if Text(b.Cost) != "0" || b.Unknown || b.Open {
		t.Errorf("b = %s %v %v, want 0 false false", Text(b.Cost), b.Unknown, b.Open)
	}
	if Text(c.Cost) != "0" || c.Unknown || c.Open {
		t.Errorf("c = %s %v %v, want 0 false false", Text(c.Cost), c.Unknown, c.Open)
	}
}

// -- reads -----------------------------------------------------------------------------

func (f *fixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.pool.Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) id(sql string, args ...any) string {
	f.t.Helper()
	var id string
	if err := f.pool.QueryRow(context.Background(), sql, args...).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

// item makes an item of a kind that tracks by tracking (lot, unit or filament).
func (f *fixture) item(tracking string) string {
	f.t.Helper()
	return f.id(`INSERT INTO items (kind_id, name) SELECT id, 'Item ' || gen_random_uuid() FROM item_kinds
		WHERE tracking = $1 ORDER BY number LIMIT 1 RETURNING id::text`, tracking)
}

func (f *fixture) lot(item, onHand, cost string, unknown bool) string {
	f.t.Helper()
	return f.id(`INSERT INTO stock_lots (item_id, received_qty, on_hand, unit_cost_minor, cost_unknown, origin, created_by)
		VALUES ($1::uuid, greatest($2::numeric, 1), $2::numeric, $3::numeric, $4, 'manual', '{}') RETURNING id::text`,
		item, onHand, cost, unknown)
}

func (f *fixture) unit(item, status, cost string, unknown bool) {
	f.t.Helper()
	f.exec(`INSERT INTO stock_units (item_id, status, cost_minor, cost_unknown, origin, created_by)
		VALUES ($1::uuid, $2, $3::numeric, $4, 'manual', '{}')`, item, status, cost, unknown)
}

func TestStockValuesOfLotUnitAndFilamentItems(t *testing.T) {
	f := newFixture(t)
	lots := f.item("lot")
	f.lot(lots, "3", "1.5", false)
	f.lot(lots, "0.5", "0.000001", false) // Amount: 0.0000005 rounds to 0.000001
	f.lot(lots, "0", "99", true)          // no stock: neither its value nor its unknown cost counts
	f.lot(lots, "-2", "7", false)         // below 0: left out
	foreign := f.item("lot")
	f.lot(foreign, "2", "0", true)
	f.lot(foreign, "1", "4", false)
	units := f.item("unit")
	f.unit(units, "in_stock", "12.5", false)
	f.unit(units, "in_stock", "0.25", false)
	f.unit(units, "sold", "100", true)
	spool := f.item("filament")
	bare := f.item("lot")
	values, err := StockValues(context.Background(), f.pool, []string{lots, foreign, units, spool, bare,
		"00000000-0000-0000-0000-000000000000"})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]Value{
		lots:    {ValueMinor: "4.500001"},
		foreign: {ValueMinor: "4", Unknown: true},
		units:   {ValueMinor: "12.75"},
		spool:   {ValueMinor: "0"},
		bare:    {ValueMinor: "0"},
	}
	if len(values) != len(want) {
		t.Errorf("values = %v, want %v", values, want)
	}
	for id, w := range want {
		if values[id] != w {
			t.Errorf("value of %s = %+v, want %+v", id, values[id], w)
		}
	}
	if _, err := StockValues(context.Background(), f.pool, []string{"nope"}); !errors.Is(err, ErrBadItemID) {
		t.Errorf("err = %v, want ErrBadItemID", err)
	}
}

func (f *fixture) invoiceLine(currency, allocated string, quantity int, pack string, received any) string {
	f.t.Helper()
	supplier := f.id(`INSERT INTO suppliers (name) VALUES ('S ' || gen_random_uuid()) RETURNING id::text`)
	invoice := f.id(`INSERT INTO invoices (supplier_id, invoice_date, currency, subtotal, total)
		VALUES ($1::uuid, '2026-12-01', $2, $3::numeric, $3::numeric) RETURNING id::text`, supplier, currency, allocated)
	return f.id(`INSERT INTO invoice_lines (invoice_id, position, description, quantity, unit_price, line_subtotal,
		line_tax, line_total, allocated_cost, pack_size, received_units)
		VALUES ($1::uuid, 1, 'Line', $2, $3::numeric, $3::numeric, 0, $3::numeric, $3::numeric, $4::numeric, $5::numeric)
		RETURNING id::text`, invoice, quantity, allocated, pack, received)
}

func TestLineCostsSpreadTheAllocatedCostOverTheUnitsReceived(t *testing.T) {
	f := newFixture(t)
	billed := f.invoiceLine("USD", "25", 1, "3", nil)
	received := f.invoiceLine("USD", "25", 1, "3", "4")
	yen := f.invoiceLine("JPY", "1000", 3, "1", nil)
	tie := f.invoiceLine("USD", "0.0005", 2, "1", nil)
	costs, err := LineCosts(context.Background(), f.pool, []string{billed, received,
		"00000000-0000-0000-0000-000000000000", yen, tie})
	if err != nil {
		t.Fatal(err)
	}
	want := []*LineCost{
		{LineID: billed, UnitCost: "8.3333", UnitCostMinor: "833.333333", Currency: "USD"},
		{LineID: received, UnitCost: "6.2500", UnitCostMinor: "625", Currency: "USD"},
		nil,
		{LineID: yen, UnitCost: "333.3333", UnitCostMinor: "333.333333", Currency: "JPY"},
		{LineID: tie, UnitCost: "0.0002", UnitCostMinor: "0.025", Currency: "USD"},
	}
	for i, w := range want {
		got := costs[i]
		if (got == nil) != (w == nil) || (got != nil && *got != *w) {
			t.Errorf("line %d = %+v, want %+v", i, got, w)
		}
	}
	if _, err := LineCosts(context.Background(), f.pool, []string{"nope"}); !errors.Is(err, ErrBadLineID) {
		t.Errorf("err = %v, want ErrBadLineID", err)
	}
}

func (f *fixture) move(item, lot, kind, qty, cost string, unknown bool, orderItem string, reverses *string) string {
	f.t.Helper()
	return f.id(`INSERT INTO stock_moves (item_id, lot_id, kind, qty, unit_cost_minor, amount_minor, cost_unknown,
		order_id, order_item_id, reverses_move_id, actor)
		VALUES ($1::uuid, $2::uuid, $3, $4::numeric, $5::numeric, round($4::numeric * $5::numeric, 6), $6, 'o1', $7,
		$8::uuid, '{}') RETURNING id::text`, item, lot, kind, qty, cost, unknown, orderItem, reverses)
}

func TestMovedAnswersEachOrderItemsParts(t *testing.T) {
	f := newFixture(t)
	item := f.item("lot")
	lot := f.lot(item, "10", "1.5", false)
	unknownLot := f.lot(item, "10", "0", true)
	priced := "11111111-1111-1111-1111-111111111111"
	open := "22222222-2222-2222-2222-222222222222"
	back := "33333333-3333-3333-3333-333333333333"
	none := "44444444-4444-4444-4444-444444444444"
	f.move(item, lot, "use", "-3", "1.5", false, priced, nil)
	f.move(item, unknownLot, "use", "-1", "0", true, open, nil)
	f.move(item, lot, "use", "-1", "1.5", false, open, nil)
	given := f.move(item, unknownLot, "use", "-2", "0", true, back, nil)
	f.move(item, unknownLot, "return", "2", "0", true, back, &given)
	f.setting(SettingCurrency, `"EUR"`)
	moved, err := Moved(context.Background(), f.pool, "USD", []string{priced, open, back, none})
	if err != nil {
		t.Fatal(err)
	}
	want := []MovedParts{
		{OrderItemID: priced, CostMinor: "4.5", Whole: "5", Open: true, Currency: "EUR"},
		{OrderItemID: open, CostMinor: "1.5", Whole: "2", Unknown: true, Open: true, Currency: "EUR"},
		{OrderItemID: back, CostMinor: "0", Whole: "0", Currency: "EUR"},
		{OrderItemID: none, CostMinor: "0", Whole: "0", Currency: "EUR"},
	}
	for i, w := range want {
		if moved[i] != w {
			t.Errorf("moved %d = %+v, want %+v", i, moved[i], w)
		}
	}
	if _, err := Moved(context.Background(), f.pool, "USD", []string{"oi1"}); !errors.Is(err, ErrBadOrderItemID) {
		t.Errorf("err = %v, want ErrBadOrderItemID", err)
	}
}

func TestPartsCostsSumEachPartsEstimate(t *testing.T) {
	f := newFixture(t)
	hook := "11111111-1111-1111-1111-111111111111"
	ring := "22222222-2222-2222-2222-222222222222"
	asked := map[string]string{}
	estimate := func(_ context.Context, item string, qty *big.Rat) (*big.Rat, bool, error) {
		asked[item] = Text(qty)
		if item == hook {
			return rat("1.333333"), false, nil
		}
		return rat("2.5"), true, nil
	}
	answers, err := PartsCosts(context.Background(), f.pool, "USD", []PartsQuery{
		{Parts: []PartUse{{ItemID: hook, PerUnit: 3}, {ItemID: ring, PerUnit: 1}}, Quantity: 2, Currency: "USD"},
		{Parts: []PartUse{{ItemID: hook, PerUnit: 1}}, Quantity: 1, Currency: "EUR"},
		{Parts: []PartUse{}, Quantity: 1, Currency: "EUR"},
	}, estimate)
	if err != nil {
		t.Fatal(err)
	}
	want := []PartsAnswer{{UnitCostMinor: "6.499999", Unknown: true}, {UnitCostMinor: "0", Unknown: true},
		{UnitCostMinor: "0"}}
	for i, w := range want {
		if answers[i] != w {
			t.Errorf("answer %d = %+v, want %+v", i, answers[i], w)
		}
	}
	if asked[hook] != "6" || asked[ring] != "2" {
		t.Errorf("asked = %v, want hook 6 and ring 2", asked)
	}
	refused := errors.New("bad_quantity")
	_, err = PartsCosts(context.Background(), f.pool, "USD", []PartsQuery{{Parts: []PartUse{{ItemID: hook, PerUnit: 1}},
		Quantity: 1, Currency: "USD"}}, func(context.Context, string, *big.Rat) (*big.Rat, bool, error) {
		return nil, false, refused
	})
	if !errors.Is(err, refused) {
		t.Errorf("err = %v, want the estimate's", err)
	}
	if _, err := PartsCosts(context.Background(), f.pool, "USD", []PartsQuery{{Parts: []PartUse{{ItemID: "nope", PerUnit: 1}},
		Quantity: 1, Currency: "USD"}}, estimate); !errors.Is(err, ErrBadItemID) {
		t.Errorf("err = %v, want ErrBadItemID", err)
	}
}

// TestTheSpoolRuleCostSQLKeepsItsTable pins filament_spool_rule_cost, the one cost
// arithmetic SQL keeps (the package doc says why): the spool's own cost_per_kg times its
// label grams (else its type's) over 1000, in the shop's minor units, rounded to 6 places,
// half away from zero. A null cost is unknown; a cost of 0 is a known 0.
func TestTheSpoolRuleCostSQLKeepsItsTable(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType(nil) // label 1000 g
	cases := []struct {
		currency string
		cost     any
		label    any
		want     *string
	}{
		{"USD", "20", nil, ptr("2000")},           // the type's label
		{"USD", "19.9999", 750, ptr("1499.9925")}, // the spool's own label
		{"JPY", "0.0025", 1, ptr("0.000003")},     // a 6th-place tie: away from zero
		{"JPY", "2500", nil, ptr("2500")},
		{"KWD", "20", 750, ptr("15000")},
		{"USD", nil, nil, nil},
		{"USD", "0", nil, ptr("0")},
	}
	for i, c := range cases {
		f.exec(`INSERT INTO settings (name, value) VALUES ($1, to_jsonb($2::text))
			ON CONFLICT (name) DO UPDATE SET value = excluded.value`, SettingCurrency, c.currency)
		spool := f.spool(typ, c.cost, nil)
		f.exec(`UPDATE filament_spools SET label_weight_g = $2 WHERE id = $1::uuid`, spool, c.label)
		var got *string
		if err := f.pool.QueryRow(context.Background(), `SELECT trim_scale(filament_spool_rule_cost(s))::text
			FROM filament_spools s WHERE s.id = $1::uuid`, spool).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if (got == nil) != (c.want == nil) || (got != nil && *got != *c.want) {
			t.Errorf("case %d = %v, want %v", i, deref(got), deref(c.want))
		}
	}
}

func ptr(s string) *string { return &s }

func deref(s *string) string {
	if s == nil {
		return "null"
	}
	return *s
}
