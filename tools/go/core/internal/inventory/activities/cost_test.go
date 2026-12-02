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
