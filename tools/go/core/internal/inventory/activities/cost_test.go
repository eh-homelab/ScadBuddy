package activities

import (
	"context"
	"errors"
	"testing"

	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/testsuite"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/costing"
)

func (f *fixture) costSpool(cost string) string {
	f.t.Helper()
	var id string
	if err := f.pool.QueryRow(context.Background(),
		`WITH m AS (INSERT INTO filament_materials (name) VALUES ('PLA ' || gen_random_uuid()) RETURNING id),
		t AS (INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, colour_name)
			SELECT 'T' || gen_random_uuid(), id, '#FF0000FF', 1000, 'Red' FROM m RETURNING id)
		INSERT INTO filament_spools (type_id, cost_per_kg, grams_left) SELECT id, $1::numeric, 500 FROM t RETURNING id::text`,
		cost).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

func (f *fixture) runCost(in CostInput) (CostOutput, error) {
	f.t.Helper()
	value, err := f.env.ExecuteActivity("inventory.Cost", in)
	if err != nil {
		return CostOutput{}, err
	}
	var out CostOutput
	if err := value.Get(&out); err != nil {
		f.t.Fatal(err)
	}
	return out, nil
}

func TestCostAnswersEachQuery(t *testing.T) {
	f := newFixture(t)
	a, b := f.costSpool("20"), f.costSpool("30")
	out, err := f.runCost(CostInput{Queries: []costing.Query{{SpoolIDs: []string{a}}, {SpoolIDs: []string{b}}}})
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Answers) != 2 || out.Answers[0].CostPerKg == nil || *out.Answers[0].CostPerKg != "20.0000" ||
		out.Answers[1].CostPerKg == nil || *out.Answers[1].CostPerKg != "30.0000" || out.Answers[0].Currency != "USD" {
		t.Fatalf("answers %+v", out.Answers)
	}
}

func TestCostTakesTheEnvironmentsMethod(t *testing.T) {
	f := newFixture(t)
	acts := New(f.pool, "USD")
	acts.SpoolCostMethod = "newest"
	f.env = (&testsuite.WorkflowTestSuite{}).NewTestActivityEnvironment()
	Register(f.env, acts)
	older, newer := f.costSpool("20"), f.costSpool("30")
	out, err := f.runCost(CostInput{Queries: []costing.Query{{SpoolIDs: []string{older, newer}}}})
	if err != nil {
		t.Fatal(err)
	}
	if a := out.Answers[0]; a.Method != costing.Newest || a.CostPerKg == nil || *a.CostPerKg != "30.0000" {
		t.Fatalf("answer %+v", a)
	}
}

func TestCostRefusesBadInputWithoutRetry(t *testing.T) {
	f := newFixture(t)
	bad, some := "-1", "1"
	for name, in := range map[string]CostInput{
		"no queries": {},
		"no ids":     {Queries: []costing.Query{{}}},
		"bad id":     {Queries: []costing.Query{{SpoolIDs: []string{"nope"}}}},
		"bad method": {Queries: []costing.Query{{SpoolIDs: []string{"6f1d1c0e-5b7a-4a52-9c1e-0d3c7a9b2e11"}, Method: "bogus"}}},
		"bad grams":  {Queries: []costing.Query{{SpoolIDs: []string{"6f1d1c0e-5b7a-4a52-9c1e-0d3c7a9b2e11"}, Grams: &bad}}},
		"two spools of a use": {Queries: []costing.Query{{SpoolIDs: []string{"6f1d1c0e-5b7a-4a52-9c1e-0d3c7a9b2e11",
			"7f1d1c0e-5b7a-4a52-9c1e-0d3c7a9b2e11"}, Grams: &some}}},
		"keep with grams": {Queries: []costing.Query{{SpoolIDs: []string{"6f1d1c0e-5b7a-4a52-9c1e-0d3c7a9b2e11"}, Grams: &some,
			Keep: &some}}},
		"type query with spools": {Queries: []costing.Query{{SpoolIDs: []string{"6f1d1c0e-5b7a-4a52-9c1e-0d3c7a9b2e11"},
			TypeIDs: []string{"7f1d1c0e-5b7a-4a52-9c1e-0d3c7a9b2e11"}}}},
		"bad type id":              {Queries: []costing.Query{{TypeIDs: []string{"nope"}}}},
		"no queries and no offers": {Queries: []costing.Query{}, Offers: []string{}},
		"bad offer id":             {Offers: []string{"nope"}},
		"bad offer id beside a query": {Queries: []costing.Query{{SpoolIDs: []string{"6f1d1c0e-5b7a-4a52-9c1e-0d3c7a9b2e11"}}},
			Offers: []string{"nope"}},
	} {
		_, err := f.runCost(in)
		var app *temporal.ApplicationError
		if !errors.As(err, &app) || app.Type() != "invalid_input" || !app.NonRetryable() {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestCostAnswersOffersAlone(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Bambu Lab")
	priced := id(offer(f, sid, spoolType(f, "PLA-COST", "Red", 1000), "P", "pack_size", "2"))
	bare := id(offer(f, sid, spoolType(f, "PLA-BARE", "Blue", 1000), "B"))
	price(f, priced, "21.4001", "2026-11-02")
	out, err := f.runCost(CostInput{Offers: []string{priced, bare}})
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Answers) != 0 || len(out.Prices) != 2 || out.Prices[1] != nil {
		t.Fatalf("%+v", out)
	}
	if p := out.Prices[0]; p == nil || p.OfferID != priced || p.Currency != "USD" || p.PricePerKg == nil ||
		*p.PricePerKg != "10.7000" || p.PricePerUnit != "10.7000" {
		t.Fatalf("%+v", p)
	}
}

func TestCostAnswersQueriesAndOffersTogether(t *testing.T) {
	f := newFixture(t)
	o := id(offer(f, supplier(f, "Shop"), spoolType(f, "PLA-BOTH", "Red", 1000), "O"))
	out, err := f.runCost(CostInput{Queries: []costing.Query{{SpoolIDs: []string{f.costSpool("20")}}}, Offers: []string{o}})
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Answers) != 1 || len(out.Prices) != 1 || out.Prices[0] != nil {
		t.Fatalf("%+v", out)
	}
}

func TestCostAnswersAUsesCost(t *testing.T) {
	f := newFixture(t)
	grams := "250"
	out, err := f.runCost(CostInput{Queries: []costing.Query{{SpoolIDs: []string{f.costSpool("20")}, Grams: &grams}}})
	if err != nil {
		t.Fatal(err)
	}
	if a := out.Answers[0]; a.Cost == nil || *a.Cost != "5.0000" {
		t.Fatalf("answer %+v", a)
	}
}

func (f *fixture) costID(sql string, args ...any) string {
	f.t.Helper()
	var id string
	if err := f.pool.QueryRow(context.Background(), sql, args...).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

// costLotItem is an item counted in lots with one lot of qty at cost (nil: unknown).
func (f *fixture) costLotItem(qty string, cost any) string {
	f.t.Helper()
	item := f.costID(`INSERT INTO items (kind_id, name) SELECT id, 'Item ' || gen_random_uuid() FROM item_kinds
		WHERE tracking = 'lot' ORDER BY number LIMIT 1 RETURNING id::text`)
	f.costID(`INSERT INTO stock_lots (item_id, received_qty, on_hand, unit_cost_minor, cost_unknown, origin, created_by)
		VALUES ($1::uuid, $2::numeric, $2::numeric, coalesce($3::numeric, 0), $3::numeric IS NULL, 'manual', '{}')
		RETURNING id::text`, item, qty, cost)
	return item
}

func TestCostAnswersLinesAlone(t *testing.T) {
	f := newFixture(t)
	supplier := f.costID(`INSERT INTO suppliers (name) VALUES ('S ' || gen_random_uuid()) RETURNING id::text`)
	invoice := f.costID(`INSERT INTO invoices (supplier_id, invoice_date, currency, subtotal, total)
		VALUES ($1::uuid, '2026-12-01', 'USD', 25, 25) RETURNING id::text`, supplier)
	line := f.costID(`INSERT INTO invoice_lines (invoice_id, position, description, quantity, unit_price, line_subtotal,
		line_tax, line_total, allocated_cost, pack_size) VALUES ($1::uuid, 1, 'Line', 1, 25, 25, 0, 25, 25, 3)
		RETURNING id::text`, invoice)
	out, err := f.runCost(CostInput{Lines: []string{line, "6f1d1c0e-5b7a-4a52-9c1e-0d3c7a9b2e11"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Answers) != 0 || len(out.LineCosts) != 2 || out.LineCosts[1] != nil {
		t.Fatalf("%+v", out)
	}
	if c := out.LineCosts[0]; c == nil || c.UnitCost != "8.3333" || c.UnitCostMinor != "833.333333" || c.Currency != "USD" {
		t.Fatalf("%+v", c)
	}
}

func TestCostAnswersOrderItemsAlone(t *testing.T) {
	f := newFixture(t)
	oi := "6f1d1c0e-5b7a-4a52-9c1e-0d3c7a9b2e11"
	out, err := f.runCost(CostInput{OrderItems: []string{oi}})
	if err != nil {
		t.Fatal(err)
	}
	want := costing.MovedParts{OrderItemID: oi, CostMinor: "0", Whole: "0", Currency: "USD"}
	if len(out.Moved) != 1 || out.Moved[0] != want {
		t.Fatalf("%+v", out)
	}
}

func TestCostAnswersPartsAndAForeignCurrency(t *testing.T) {
	f := newFixture(t)
	hook, bare := f.costLotItem("10", "1.5"), f.costLotItem("10", nil)
	out, err := f.runCost(CostInput{Parts: []costing.PartsQuery{
		{Parts: []costing.PartUse{{ItemID: hook, PerUnit: 2}, {ItemID: bare, PerUnit: 1}}, Quantity: 3, Currency: "USD"},
		{Parts: []costing.PartUse{{ItemID: hook, PerUnit: 2}}, Quantity: 3, Currency: "EUR"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	want := []costing.PartsAnswer{{UnitCostMinor: "3", Unknown: true}, {UnitCostMinor: "0", Unknown: true}}
	if len(out.Parts) != 2 || out.Parts[0] != want[0] || out.Parts[1] != want[1] {
		t.Fatalf("%+v", out.Parts)
	}
}

func TestCostRefusesAPartsBadQuantityWithoutRetry(t *testing.T) {
	f := newFixture(t)
	hook := f.costLotItem("10", "1.5")
	_, err := f.runCost(CostInput{Parts: []costing.PartsQuery{
		{Parts: []costing.PartUse{{ItemID: hook, PerUnit: 1}}, Quantity: 0, Currency: "USD"},
	}})
	var app *temporal.ApplicationError
	if !errors.As(err, &app) || app.Type() != "bad_quantity" || !app.NonRetryable() {
		t.Fatalf("%v", err)
	}
}

func TestCostRefusesBadStockIDsWithoutRetry(t *testing.T) {
	f := newFixture(t)
	for name, in := range map[string]CostInput{
		"bad line id":       {Lines: []string{"nope"}},
		"bad order item id": {OrderItems: []string{"oi1"}},
		"bad part item id": {Parts: []costing.PartsQuery{{Parts: []costing.PartUse{{ItemID: "nope", PerUnit: 1}},
			Quantity: 1, Currency: "USD"}}},
		"all empty": {Queries: []costing.Query{}, Offers: []string{}, Lines: []string{}, OrderItems: []string{},
			Parts: []costing.PartsQuery{}},
	} {
		_, err := f.runCost(in)
		var app *temporal.ApplicationError
		if !errors.As(err, &app) || app.Type() != "invalid_input" || !app.NonRetryable() {
			t.Errorf("%s: %v", name, err)
		}
	}
}
