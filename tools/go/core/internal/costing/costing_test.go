package costing

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

type fixture struct {
	t    *testing.T
	pool *pgxpool.Pool
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	return &fixture{t: t, pool: testdb.New(t)}
}

// spoolType makes a spool type with the cost given (nil: none) and gives its id.
func (f *fixture) spoolType(cost any) string {
	f.t.Helper()
	var id string
	if err := f.pool.QueryRow(context.Background(),
		`WITH m AS (INSERT INTO filament_materials (name) VALUES ('PLA ' || gen_random_uuid()) RETURNING id)
		INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, colour_name, cost_per_kg)
		SELECT 'T' || gen_random_uuid(), id, '#FF0000FF', 1000, 'Red', $1::numeric FROM m RETURNING id::text`,
		cost).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

// spool makes a spool of the type given with the cost and grams given (nil: none).
func (f *fixture) spool(typeID string, cost, grams any) string {
	f.t.Helper()
	var id string
	if err := f.pool.QueryRow(context.Background(),
		`INSERT INTO filament_spools (type_id, cost_per_kg, grams_left)
		VALUES ($1::uuid, $2::numeric, $3::double precision) RETURNING id::text`,
		typeID, cost, grams).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

func (f *fixture) setting(name, value string) {
	f.t.Helper()
	if _, err := f.pool.Exec(context.Background(),
		`INSERT INTO settings (name, value) VALUES ($1, $2::jsonb)`, name, value); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) cost(q Query) Answer {
	f.t.Helper()
	return f.costWith(usd, q)
}

var usd = Defaults{Shop: "USD"}

func (f *fixture) costWith(d Defaults, q Query) Answer {
	f.t.Helper()
	answers, err := Costs(context.Background(), f.pool, d, []Query{q})
	if err != nil {
		f.t.Fatal(err)
	}
	if len(answers) != 1 {
		f.t.Fatalf("answers = %d, want 1", len(answers))
	}
	return answers[0]
}

func want(t *testing.T, a Answer, cost, source string, priced int) {
	t.Helper()
	if a.CostPerKg == nil || *a.CostPerKg != cost {
		got := "nil"
		if a.CostPerKg != nil {
			got = *a.CostPerKg
		}
		t.Errorf("CostPerKg = %s, want %s", got, cost)
	}
	if a.Source != source {
		t.Errorf("Source = %q, want %q", a.Source, source)
	}
	if a.Priced != priced {
		t.Errorf("Priced = %d, want %d", a.Priced, priced)
	}
	if a.Currency != "USD" {
		t.Errorf("Currency = %q, want USD", a.Currency)
	}
}

func wantNil(t *testing.T, a Answer) {
	t.Helper()
	if a.CostPerKg != nil {
		t.Errorf("CostPerKg = %s, want nil", *a.CostPerKg)
	}
	if a.Priced != 0 {
		t.Errorf("Priced = %d, want 0", a.Priced)
	}
	if a.Source != SourceNone {
		t.Errorf("Source = %q, want none", a.Source)
	}
}

func TestAverageWeightsByGramsLeft(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType(nil)
	a := f.cost(Query{SpoolIDs: []string{f.spool(typ, "20", 800), f.spool(typ, "10", 200)}, Method: Average})
	want(t, a, "18.0000", "spools", 2)
	if a.Method != Average {
		t.Errorf("Method = %q, want average", a.Method)
	}
}

func TestEveryWeightZeroIsThePlainMean(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType(nil)
	a := f.cost(Query{SpoolIDs: []string{f.spool(typ, "20", 0), f.spool(typ, "10", nil)}, Method: Average})
	want(t, a, "15.0000", "spools", 2)
}

func TestAFreeSpoolFallsBackToItsType(t *testing.T) {
	f := newFixture(t)
	a := f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType("16.99"), "0", 1000)}})
	want(t, a, "16.9900", "type", 1)
}

func TestASpoolWithNoCostTakesItsTypes(t *testing.T) {
	f := newFixture(t)
	a := f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType("12.5"), nil, 1000)}})
	want(t, a, "12.5000", "type", 1)
}

func TestASpoolsOwnCostIsTheSpoolSource(t *testing.T) {
	f := newFixture(t)
	a := f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType("12.5"), "21", 1000)}})
	want(t, a, "21.0000", "spool", 1)
}

func TestATypeCostOfZeroIsMissing(t *testing.T) {
	f := newFixture(t)
	f.setting(SettingDefaultCost, `"18"`)
	a := f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType("0"), "0", 1000)}})
	want(t, a, "18.0000", "default", 1)
}

func TestNoSpoolOrTypeCostIsTheSetting(t *testing.T) {
	f := newFixture(t)
	f.setting(SettingDefaultCost, `"18"`)
	a := f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType(nil), "0", 1000)}})
	want(t, a, "18.0000", "default", 1)
}

func TestTheDefaultSettingMayBeAJSONNumber(t *testing.T) {
	f := newFixture(t)
	f.setting(SettingDefaultCost, `18.5`)
	a := f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType(nil), nil, 1000)}})
	want(t, a, "18.5000", "default", 1)
}

func TestADefaultSettingOfZeroIsNoDefault(t *testing.T) {
	f := newFixture(t)
	f.setting(SettingDefaultCost, `"0"`)
	wantNil(t, f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType(nil), nil, 1000)}}))
}

func TestNothingAtAllIsNil(t *testing.T) {
	f := newFixture(t)
	wantNil(t, f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType(nil), "0", 1000)}}))
}

func TestANullDefaultSettingIsNoDefault(t *testing.T) {
	f := newFixture(t)
	f.setting(SettingDefaultCost, `null`)
	wantNil(t, f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType(nil), nil, 1000)}}))
}

func TestAGroupAveragesEachSpoolsFallback(t *testing.T) {
	f := newFixture(t)
	free := f.spool(f.spoolType("16.99"), "0", 1000)
	paid := f.spool(f.spoolType(nil), "20.00", 1000)
	a := f.cost(Query{SpoolIDs: []string{free, paid}, Method: Average})
	want(t, a, "18.4950", "spools", 2)
}

func TestAGroupCountsOnlyPricedSpools(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType(nil)
	a := f.cost(Query{SpoolIDs: []string{f.spool(typ, "20", 500), f.spool(typ, nil, 500)}, Method: Average})
	want(t, a, "20.0000", "spool", 1)
}

func TestArchivedSpoolsAreLeftOut(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType(nil)
	kept := f.spool(typ, "20", 500)
	archived := f.spool(typ, "10", 500)
	if _, err := f.pool.Exec(context.Background(),
		`UPDATE filament_spools SET archived_at = now() WHERE id = $1::uuid`, archived); err != nil {
		t.Fatal(err)
	}
	a := f.cost(Query{SpoolIDs: []string{kept, archived}, Method: Average})
	want(t, a, "20.0000", "spool", 1)
}

func TestNewestIsTheHighestNumberedSpool(t *testing.T) {
	f := newFixture(t)
	older := f.spool(f.spoolType(nil), "20", 1000)
	newer := f.spool(f.spoolType("16.99"), "0", 10)
	a := f.cost(Query{SpoolIDs: []string{newer, older}, Method: Newest})
	want(t, a, "16.9900", "spools", 2)
	if a.Method != Newest {
		t.Errorf("Method = %q, want newest", a.Method)
	}
}

func TestNewestSkipsASpoolWithNoValue(t *testing.T) {
	f := newFixture(t)
	older := f.spool(f.spoolType(nil), "20", 1000)
	newer := f.spool(f.spoolType(nil), nil, 10)
	a := f.cost(Query{SpoolIDs: []string{older, newer}, Method: Newest})
	want(t, a, "20.0000", "spool", 1)
}

func TestTheMethodDefaultsToTheSetting(t *testing.T) {
	f := newFixture(t)
	f.setting(SettingMethod, `"newest"`)
	typ := f.spoolType(nil)
	a := f.cost(Query{SpoolIDs: []string{f.spool(typ, "20", 1000), f.spool(typ, "10", 10)}})
	want(t, a, "10.0000", "spools", 2)
	if a.Method != Newest {
		t.Errorf("Method = %q, want newest", a.Method)
	}
}

func TestNoMethodSettingIsAverage(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType(nil)
	a := f.cost(Query{SpoolIDs: []string{f.spool(typ, "20", 500), f.spool(typ, "10", 500)}})
	want(t, a, "15.0000", "spools", 2)
	if a.Method != Average {
		t.Errorf("Method = %q, want average", a.Method)
	}
}

func TestRoundsOnceHalfEven(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType(nil)
	// (12.3456 + 12.3457) / 2 = 12.34565, a tie that rounds to the even 12.3456.
	a := f.cost(Query{SpoolIDs: []string{f.spool(typ, "12.3456", 1), f.spool(typ, "12.3457", 1)}, Method: Average})
	want(t, a, "12.3456", "spools", 2)
	// (12.3457 + 12.3458) / 2 = 12.34575, a tie that rounds to the even 12.3458.
	b := f.cost(Query{SpoolIDs: []string{f.spool(typ, "12.3457", 1), f.spool(typ, "12.3458", 1)}, Method: Average})
	want(t, b, "12.3458", "spools", 2)
}

func TestAnswersKeepTheQueriesOrder(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType(nil)
	first := f.spool(typ, "11", 1000)
	second := f.spool(typ, "22", 1000)
	answers, err := Costs(context.Background(), f.pool, usd, []Query{
		{SpoolIDs: []string{second}}, {SpoolIDs: []string{first}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(answers) != 2 {
		t.Fatalf("answers = %d, want 2", len(answers))
	}
	want(t, answers[0], "22.0000", "spool", 1)
	want(t, answers[1], "11.0000", "spool", 1)
}

func TestAnUnknownSpoolIsIgnored(t *testing.T) {
	f := newFixture(t)
	known := f.spool(f.spoolType(nil), "11", 1000)
	a := f.cost(Query{SpoolIDs: []string{known, "00000000-0000-0000-0000-000000000000"}})
	want(t, a, "11.0000", "spool", 1)
}

// noReads is a Querier that fails the test on any read.
type noReads struct{ t *testing.T }

func (n noReads) Query(context.Context, string, ...any) (pgx.Rows, error) {
	n.t.Fatal("Costs read the database")
	return nil, nil
}

func (n noReads) QueryRow(context.Context, string, ...any) pgx.Row {
	n.t.Fatal("Costs read the database")
	return nil
}

func TestABadSpoolIDFailsBeforeAnyRead(t *testing.T) {
	good := "00000000-0000-0000-0000-000000000001"
	_, err := Costs(context.Background(), noReads{t}, usd, []Query{
		{SpoolIDs: []string{good}}, {SpoolIDs: []string{good, "not-a-uuid"}},
	})
	if !errors.Is(err, ErrBadSpoolID) {
		t.Fatalf("err = %v, want ErrBadSpoolID", err)
	}
	if !strings.Contains(err.Error(), "query 1") || !strings.Contains(err.Error(), `"not-a-uuid"`) {
		t.Errorf("err = %v, want the query index and the id", err)
	}
}

func TestAnIDIsReadAsPydanticReadsAUUID(t *testing.T) {
	f := newFixture(t)
	id := f.spool(f.spoolType(nil), "11", 1000)
	a := f.cost(Query{SpoolIDs: []string{id, strings.ToUpper(strings.ReplaceAll(id, "-", ""))}})
	want(t, a, "11.0000", "spool", 1)
}

func TestNoRowTakesTheEnvironmentsDefault(t *testing.T) {
	f := newFixture(t)
	a := f.costWith(Defaults{Shop: "USD", DefaultCostPerKg: "17.5"},
		Query{SpoolIDs: []string{f.spool(f.spoolType(nil), nil, 1000)}})
	want(t, a, "17.5000", "default", 1)
}

func TestANullRowClearsTheEnvironmentsDefault(t *testing.T) {
	f := newFixture(t)
	f.setting(SettingDefaultCost, `null`)
	wantNil(t, f.costWith(Defaults{Shop: "USD", DefaultCostPerKg: "17.5"},
		Query{SpoolIDs: []string{f.spool(f.spoolType(nil), nil, 1000)}}))
}

func TestARowBeatsTheEnvironmentsDefault(t *testing.T) {
	f := newFixture(t)
	f.setting(SettingDefaultCost, `"18"`)
	a := f.costWith(Defaults{Shop: "USD", DefaultCostPerKg: "17.5"},
		Query{SpoolIDs: []string{f.spool(f.spoolType(nil), nil, 1000)}})
	want(t, a, "18.0000", "default", 1)
}

func TestABadEnvironmentDefaultIsAnError(t *testing.T) {
	f := newFixture(t)
	id := f.spool(f.spoolType(nil), "11", 1000)
	if _, err := Costs(context.Background(), f.pool, Defaults{Shop: "USD", DefaultCostPerKg: "lots"},
		[]Query{{SpoolIDs: []string{id}}}); err == nil {
		t.Fatal("no error for a default cost that is not a decimal")
	}
}

func TestAQueryWithNoSpoolsIsAnError(t *testing.T) {
	f := newFixture(t)
	if _, err := Costs(context.Background(), f.pool, usd, []Query{{}}); err == nil {
		t.Fatal("no error for a query with no spools")
	}
}

func TestABadDefaultRowIsIgnoredForTheEnvironmentsDefault(t *testing.T) {
	f := newFixture(t)
	f.setting(SettingDefaultCost, `"lots"`)
	a := f.costWith(Defaults{Shop: "USD", DefaultCostPerKg: "17.5"},
		Query{SpoolIDs: []string{f.spool(f.spoolType(nil), nil, 1000)}})
	want(t, a, "17.5000", "default", 1)
}

func TestABadDefaultRowWithNoEnvironmentDefaultIsNoDefault(t *testing.T) {
	f := newFixture(t)
	f.setting(SettingDefaultCost, `{"a": 1}`)
	wantNil(t, f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType(nil), nil, 1000)}}))
}

func TestABadMethodRowIsAverage(t *testing.T) {
	for _, row := range []string{`"median"`, `5`} {
		f := newFixture(t)
		f.setting(SettingMethod, row)
		t1 := f.spoolType(nil)
		a := f.cost(Query{SpoolIDs: []string{f.spool(t1, "10", 1000), f.spool(t1, "20", 1000)}})
		if a.Method != Average {
			t.Errorf("row %s: Method = %q, want average", row, a.Method)
		}
		want(t, a, "15.0000", "spools", 2)
	}
}

func TestAnUnknownMethodIsAnError(t *testing.T) {
	f := newFixture(t)
	id := f.spool(f.spoolType(nil), "11", 1000)
	if _, err := Costs(context.Background(), f.pool, usd, []Query{{SpoolIDs: []string{id}, Method: "median"}}); err == nil {
		t.Fatal("no error for an unknown method")
	}
}

func TestValidateDefaultCost(t *testing.T) {
	for _, ok := range []string{"", " ", "0", "19.5", " 22.25 "} {
		if err := ValidateDefaultCost(ok); err != nil {
			t.Errorf("%q: %v", ok, err)
		}
	}
	// Only a plain decimal of 0 or more, as pydantic's ge=0 refuses a negative.
	for _, bad := range []string{"abc", "12,5", "1e", "-3", "-0.5", "1/2", "1e3", "+5", ".5", "5."} {
		if err := ValidateDefaultCost(bad); err == nil {
			t.Errorf("%q: no error", bad)
		}
	}
}

func TestNoMethodRowTakesTheEnvironmentsMethod(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType(nil)
	a := f.costWith(Defaults{Shop: "USD", Method: "newest"},
		Query{SpoolIDs: []string{f.spool(typ, "20", 1000), f.spool(typ, "10", 10)}})
	if a.Method != Newest {
		t.Errorf("Method = %q, want newest", a.Method)
	}
	want(t, a, "10.0000", "spools", 2)
}

func TestAMethodRowBeatsTheEnvironmentsMethod(t *testing.T) {
	f := newFixture(t)
	f.setting(SettingMethod, `"average"`)
	typ := f.spoolType(nil)
	a := f.costWith(Defaults{Shop: "USD", Method: "newest"},
		Query{SpoolIDs: []string{f.spool(typ, "20", 500), f.spool(typ, "10", 500)}})
	if a.Method != Average {
		t.Errorf("Method = %q, want average", a.Method)
	}
}

func TestABadMethodRowTakesTheEnvironmentsMethod(t *testing.T) {
	for _, row := range []string{`"median"`, `5`, `null`} {
		f := newFixture(t)
		f.setting(SettingMethod, row)
		typ := f.spoolType(nil)
		a := f.costWith(Defaults{Shop: "USD", Method: "newest"},
			Query{SpoolIDs: []string{f.spool(typ, "20", 1000), f.spool(typ, "10", 10)}})
		if a.Method != Newest {
			t.Errorf("row %s: Method = %q, want newest", row, a.Method)
		}
	}
}

func TestABadEnvironmentMethodIsAnError(t *testing.T) {
	f := newFixture(t)
	id := f.spool(f.spoolType(nil), "11", 1000)
	if _, err := Costs(context.Background(), f.pool, Defaults{Shop: "USD", Method: "median"},
		[]Query{{SpoolIDs: []string{id}}}); err == nil {
		t.Fatal("no error for an environment method that is neither average nor newest")
	}
}

func TestAKeepWithinTheToleranceAnswersKeep(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType(nil)
	ids := []string{f.spool(typ, "20", 800.5), f.spool(typ, "10", 199.5)}
	// The computed cost is 18.0050.
	for _, keep := range []string{"18.0000", "18.0149", "18.00", "17.9951"} {
		k := keep
		a := f.cost(Query{SpoolIDs: ids, Method: Average, Keep: &k})
		want(t, a, keep, "spools", 2)
	}
}

func TestAKeepAtOrPastTheToleranceMoves(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType(nil)
	ids := []string{f.spool(typ, "20", 800.5), f.spool(typ, "10", 199.5)}
	for _, keep := range []string{"17.9950", "18.0150", "20"} {
		k := keep
		a := f.cost(Query{SpoolIDs: ids, Method: Average, Keep: &k})
		want(t, a, "18.0050", "spools", 2)
	}
}

func TestNoKeepAnswersTheComputedCost(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType(nil)
	a := f.cost(Query{SpoolIDs: []string{f.spool(typ, "20", 800.5), f.spool(typ, "10", 199.5)}, Method: Average})
	want(t, a, "18.0050", "spools", 2)
}

func TestAKeepWithNoCostIsNil(t *testing.T) {
	f := newFixture(t)
	k := "18"
	wantNil(t, f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType(nil), nil, 1000)}, Keep: &k}))
}

func TestABadKeepIsAnError(t *testing.T) {
	f := newFixture(t)
	id := f.spool(f.spoolType(nil), "11", 1000)
	for _, keep := range []string{"-1", "1/2", "abc"} {
		k := keep
		if _, err := Costs(context.Background(), f.pool, usd, []Query{{SpoolIDs: []string{id}, Keep: &k}}); !errors.Is(err, ErrBadKeep) {
			t.Errorf("keep %q: %v, want ErrBadKeep", keep, err)
		}
	}
}

func TestTheCurrencyIsTheSetting(t *testing.T) {
	f := newFixture(t)
	id := f.spool(f.spoolType(nil), "11", 1000)
	f.setting(SettingCurrency, `"EUR"`)
	if a := f.cost(Query{SpoolIDs: []string{id}}); a.Currency != "EUR" {
		t.Errorf("Currency = %q, want EUR", a.Currency)
	}
}

func TestACurrencyRowThatIsNoStringTakesTheShop(t *testing.T) {
	for _, row := range []string{`null`, `""`, `5`} {
		f := newFixture(t)
		id := f.spool(f.spoolType(nil), "11", 1000)
		f.setting(SettingCurrency, row)
		answers, err := Costs(context.Background(), f.pool, Defaults{Shop: "CAD"}, []Query{{SpoolIDs: []string{id}}})
		if err != nil {
			t.Fatal(err)
		}
		if answers[0].Currency != "CAD" {
			t.Errorf("row %s: Currency = %q, want CAD", row, answers[0].Currency)
		}
	}
}

func TestNoShopIsUSD(t *testing.T) {
	f := newFixture(t)
	id := f.spool(f.spoolType(nil), "11", 1000)
	answers, err := Costs(context.Background(), f.pool, Defaults{}, []Query{{SpoolIDs: []string{id}}})
	if err != nil {
		t.Fatal(err)
	}
	if answers[0].Currency != "USD" {
		t.Errorf("Currency = %q, want USD", answers[0].Currency)
	}
}

func TestValidateMethod(t *testing.T) {
	for _, ok := range []string{"", "average", "newest"} {
		if err := ValidateMethod(ok); err != nil {
			t.Errorf("%q: %v", ok, err)
		}
	}
	// Pydantic reads a Literal by its exact spelling.
	for _, bad := range []string{"Average", " newest", "median"} {
		if err := ValidateMethod(bad); err == nil {
			t.Errorf("%q: no error", bad)
		}
	}
}

func grams(text string) *string { return &text }

func wantCost(t *testing.T, a Answer, cost string) {
	t.Helper()
	if a.Cost == nil || *a.Cost != cost {
		got := "nil"
		if a.Cost != nil {
			got = *a.Cost
		}
		t.Errorf("Cost = %s, want %s", got, cost)
	}
}

func TestAUseIsItsGramsAtTheSpoolsOwnCost(t *testing.T) {
	f := newFixture(t)
	a := f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType("30"), "20", 800)}, Grams: grams("12.5")})
	want(t, a, "20.0000", "spool", 1)
	wantCost(t, a, "0.2500")
}

func TestAUseFallsBackToItsTypesCost(t *testing.T) {
	f := newFixture(t)
	a := f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType("30"), nil, 800)}, Grams: grams("10")})
	want(t, a, "30.0000", "type", 1)
	wantCost(t, a, "0.3000")
}

func TestAUseFallsBackToTheDefaultCost(t *testing.T) {
	f := newFixture(t)
	f.setting(SettingDefaultCost, `"25"`)
	a := f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType(nil), nil, 800)}, Grams: grams("4")})
	want(t, a, "25.0000", "default", 1)
	wantCost(t, a, "0.1000")
}

func TestAUseWithNoCostHasNoCost(t *testing.T) {
	f := newFixture(t)
	a := f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType(nil), nil, 800)}, Grams: grams("4")})
	wantNil(t, a)
	if a.Cost != nil {
		t.Errorf("Cost = %s, want nil", *a.Cost)
	}
}

func TestAUsesCostRoundsOnceHalfEven(t *testing.T) {
	f := newFixture(t)
	id := f.spool(f.spoolType(nil), "1", 800)
	// 0.05 g at 1 a kg is 0.00005: half, to the even 0.0000; 0.15 g is 0.00015, to 0.0002.
	wantCost(t, f.cost(Query{SpoolIDs: []string{id}, Grams: grams("0.05")}), "0.0000")
	wantCost(t, f.cost(Query{SpoolIDs: []string{id}, Grams: grams("0.15")}), "0.0002")
}

func TestAUsesCostIsFromTheUnroundedCostPerKg(t *testing.T) {
	f := newFixture(t)
	// The default cost has more than 4 places: 25.00005 shows as 25.0000 (half to even),
	// but 3000 g cost 75.00015, to the even 75.0002, not 3 × 25.0000.
	f.setting(SettingDefaultCost, `"25.00005"`)
	a := f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType(nil), nil, 800)}, Grams: grams("3000")})
	want(t, a, "25.0000", "default", 1)
	wantCost(t, a, "75.0002")
}

func TestAnArchivedSpoolsUseIsPriced(t *testing.T) {
	f := newFixture(t)
	id := f.spool(f.spoolType(nil), "20", 0)
	if _, err := f.pool.Exec(context.Background(),
		`UPDATE filament_spools SET archived_at = now() WHERE id = $1::uuid`, id); err != nil {
		t.Fatal(err)
	}
	wantCost(t, f.cost(Query{SpoolIDs: []string{id}, Grams: grams("50")}), "1.0000")
	wantNil(t, f.cost(Query{SpoolIDs: []string{id}}))
}

func TestNoGramsHasNoCost(t *testing.T) {
	f := newFixture(t)
	if a := f.cost(Query{SpoolIDs: []string{f.spool(f.spoolType(nil), "20", 800)}}); a.Cost != nil {
		t.Errorf("Cost = %s, want nil", *a.Cost)
	}
}

func TestAUseQueryOfMoreThanOneSpoolIsAnError(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType(nil)
	q := Query{SpoolIDs: []string{f.spool(typ, "20", 800), f.spool(typ, "10", 800)}, Grams: grams("1")}
	if _, err := Costs(context.Background(), f.pool, usd, []Query{q}); !errors.Is(err, ErrUseQuery) {
		t.Fatalf("err = %v, want ErrUseQuery", err)
	}
}

func TestAUseQueryWithKeepIsAnError(t *testing.T) {
	f := newFixture(t)
	k := "20"
	q := Query{SpoolIDs: []string{f.spool(f.spoolType(nil), "20", 800)}, Grams: grams("1"), Keep: &k}
	if _, err := Costs(context.Background(), f.pool, usd, []Query{q}); !errors.Is(err, ErrUseQuery) {
		t.Fatalf("err = %v, want ErrUseQuery", err)
	}
}

func TestBadGramsAreAnError(t *testing.T) {
	f := newFixture(t)
	id := f.spool(f.spoolType(nil), "20", 800)
	for _, g := range []string{"-1", "1/2", "1e3", "abc", ""} {
		q := Query{SpoolIDs: []string{id}, Grams: grams(g)}
		if _, err := Costs(context.Background(), f.pool, usd, []Query{q}); !errors.Is(err, ErrBadGrams) {
			t.Errorf("grams %q: %v, want ErrBadGrams", g, err)
		}
	}
}

func TestATypeQueryIsItsTypesCost(t *testing.T) {
	f := newFixture(t)
	want(t, f.cost(Query{TypeIDs: []string{f.spoolType("16.99")}}), "16.9900", SourceType, 1)
}

func TestATypeQueryAveragesItsTypesPlainly(t *testing.T) {
	f := newFixture(t)
	a := f.cost(Query{TypeIDs: []string{f.spoolType("20"), f.spoolType("10"), f.spoolType(nil)}, Method: Average})
	want(t, a, "15.0000", SourceType, 2)
}

func TestATypeQueryNewestIsTheHighestNumberedType(t *testing.T) {
	f := newFixture(t)
	older, newer := f.spoolType("20"), f.spoolType("10")
	a := f.cost(Query{TypeIDs: []string{newer, older}, Method: Newest})
	want(t, a, "10.0000", SourceType, 2)
}

func TestATypeCostOfZeroFallsToTheDefault(t *testing.T) {
	f := newFixture(t)
	f.setting(SettingDefaultCost, `"18"`)
	want(t, f.cost(Query{TypeIDs: []string{f.spoolType("0"), f.spoolType(nil)}}), "18.0000", SourceDefault, 0)
}

func TestATypeQueryWithNoCostAndNoDefaultIsNil(t *testing.T) {
	f := newFixture(t)
	wantNil(t, f.cost(Query{TypeIDs: []string{f.spoolType(nil)}}))
}

func TestAnArchivedTypeIsLeftOut(t *testing.T) {
	f := newFixture(t)
	gone := f.spoolType("30")
	if _, err := f.pool.Exec(context.Background(),
		`UPDATE filament_spool_types SET archived_at = now() WHERE id = $1`, gone); err != nil {
		t.Fatal(err)
	}
	want(t, f.cost(Query{TypeIDs: []string{gone, f.spoolType("10")}}), "10.0000", SourceType, 1)
}

func TestATypeQueryKeepsWithinTheTolerance(t *testing.T) {
	f := newFixture(t)
	id := f.spoolType("20")
	k := "20.0049"
	want(t, f.cost(Query{TypeIDs: []string{id}, Keep: &k}), "20.0049", SourceType, 1)
	far := "19"
	want(t, f.cost(Query{TypeIDs: []string{id}, Keep: &far}), "20.0000", SourceType, 1)
}

func TestATypeQueryRoundsOnceHalfEven(t *testing.T) {
	f := newFixture(t)
	a := f.cost(Query{TypeIDs: []string{f.spoolType("10.00005"), f.spoolType("10.0000")}, Method: Average})
	want(t, a, "10.0000", SourceType, 2)
}

func TestATypeQueryRefusesSpoolsAndGrams(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType("20")
	cases := map[string]Query{
		"spools and types": {SpoolIDs: []string{f.spool(typ, "20", 800)}, TypeIDs: []string{typ}},
		"grams":            {TypeIDs: []string{typ}, Grams: grams("1")},
	}
	for name, q := range cases {
		if _, err := Costs(context.Background(), f.pool, usd, []Query{q}); !errors.Is(err, ErrTypeQuery) {
			t.Errorf("%s: err = %v, want ErrTypeQuery", name, err)
		}
	}
}

func TestABadTypeIDFailsBeforeAnyRead(t *testing.T) {
	f := newFixture(t)
	if _, err := Costs(context.Background(), f.pool, usd, []Query{{TypeIDs: []string{"nope"}}}); !errors.Is(err, ErrBadTypeID) {
		t.Fatalf("err = %v, want ErrBadTypeID", err)
	}
}

func TestAQueryNamingNeitherSpoolsNorTypesIsErrNoSpools(t *testing.T) {
	f := newFixture(t)
	if _, err := Costs(context.Background(), f.pool, usd, []Query{{TypeIDs: []string{}}}); !errors.Is(err, ErrNoSpools) {
		t.Fatalf("err = %v, want ErrNoSpools", err)
	}
}

func TestSpoolAndTypeQueriesAnswerInOneCall(t *testing.T) {
	f := newFixture(t)
	typ := f.spoolType("12")
	answers, err := Costs(context.Background(), f.pool, usd, []Query{
		{SpoolIDs: []string{f.spool(typ, "20", 800)}},
		{TypeIDs: []string{typ}},
	})
	if err != nil {
		t.Fatal(err)
	}
	want(t, answers[0], "20.0000", SourceSpool, 1)
	want(t, answers[1], "12.0000", SourceType, 1)
}
