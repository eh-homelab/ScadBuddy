package usecost

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

// spool makes a spool whose type costs typeCost and which costs cost itself (nil: none),
// and gives its number.
func spool(t *testing.T, pool *pgxpool.Pool, typeCost, cost any) int64 {
	t.Helper()
	var n int64
	if err := pool.QueryRow(t.Context(),
		`WITH m AS (INSERT INTO filament_materials (name) VALUES ('PLA ' || gen_random_uuid()) RETURNING id),
		k AS (INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, colour_name, cost_per_kg)
			SELECT 'T' || gen_random_uuid(), id, '#FF0000FF', 1000, 'Red', $1::numeric FROM m RETURNING id)
		INSERT INTO filament_spools (type_id, cost_per_kg) SELECT id, $2::numeric FROM k RETURNING number`,
		typeCost, cost).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func post(t *testing.T, pool *pgxpool.Pool, body string) (int, Result, string) {
	t.Helper()
	route := PublicAreas(pool, nil)[Area][0]
	mux := http.NewServeMux()
	mux.Handle(route.Pattern, route.Handler)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, path, strings.NewReader(body)))
	var out Result
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("%s: %v", rec.Body, err)
		}
	}
	return rec.Code, out, rec.Body.String()
}

func text(s *string) string {
	if s == nil {
		return "<nil>"
	}
	return *s
}

func TestEachUseIsPricedAtItsSpoolsCostAndTheTotalSumsThem(t *testing.T) {
	pool := testdb.New(t)
	own := spool(t, pool, "20", "25")
	typed := spool(t, pool, "30", nil)
	body := `{"uses": [{"spool": ` + itoa(own) + `, "grams": 40}, {"spool": ` + itoa(typed) + `, "grams": "10.5"}]}`
	code, out, raw := post(t, pool, body)
	if code != http.StatusOK {
		t.Fatalf("%d %s", code, raw)
	}
	if out.Currency != "USD" || text(out.Total) != "1.3150" || out.Unpriced != 0 {
		t.Fatalf("got %+v", out)
	}
	if got := out.Uses[0]; text(got.Cost) != "1.0000" || got.Source != "spool" || got.Grams != "40" {
		t.Fatalf("first use %+v", got)
	}
	if got := out.Uses[1]; text(got.Cost) != "0.3150" || got.Source != "type" || text(got.CostPerKg) != "30.0000" {
		t.Fatalf("second use %+v", got)
	}
}

func TestAMissingOrUnpricedSpoolIsCountedAndLeftOutOfTheTotal(t *testing.T) {
	pool := testdb.New(t)
	priced := spool(t, pool, "20", nil)
	bare := spool(t, pool, nil, nil)
	body := `{"uses": [{"spool": ` + itoa(priced) + `, "grams": 50}, {"spool": ` + itoa(bare) +
		`, "grams": 5}, {"spool": 999999, "grams": 5}]}`
	code, out, raw := post(t, pool, body)
	if code != http.StatusOK {
		t.Fatalf("%d %s", code, raw)
	}
	if text(out.Total) != "1.0000" || out.Unpriced != 2 {
		t.Fatalf("got %+v", out)
	}
	if out.Uses[1].Source != "none" || out.Uses[1].Cost != nil || out.Uses[2].Source != SourceMissing {
		t.Fatalf("uses %+v", out.Uses)
	}
}

func TestNoSpoolFoundStillAnswersTheShopsCurrencyAndNoTotal(t *testing.T) {
	pool := testdb.New(t)
	if _, err := pool.Exec(t.Context(), `INSERT INTO settings (name, value) VALUES ('orders_currency', '"EUR"')`); err != nil {
		t.Fatal(err)
	}
	code, out, raw := post(t, pool, `{"uses": [{"spool": 999999, "grams": 5}]}`)
	if code != http.StatusOK || out.Currency != "EUR" || out.MinorExponent != 2 || out.Total != nil || out.Unpriced != 1 {
		t.Fatalf("%d %+v %s", code, out, raw)
	}
}

func TestASpoolNamedTwiceIsPricedForEachUse(t *testing.T) {
	pool := testdb.New(t)
	n := spool(t, pool, nil, "20")
	body := `{"uses": [{"spool": ` + itoa(n) + `, "grams": 10}, {"spool": ` + itoa(n) + `, "grams": 30}]}`
	code, out, raw := post(t, pool, body)
	if code != http.StatusOK {
		t.Fatalf("%d %s", code, raw)
	}
	if text(out.Uses[0].Cost) != "0.2000" || text(out.Uses[1].Cost) != "0.6000" || text(out.Total) != "0.8000" {
		t.Fatalf("got %+v", out)
	}
}

func TestABadBodyIsA422(t *testing.T) {
	pool := testdb.New(t)
	for _, body := range []string{
		``,
		`{"uses": []}`,
		`{"uses": [{"spool": 0, "grams": 1}]}`,
		`{"uses": [{"spool": 1, "grams": -1}]}`,
		`{"uses": [{"spool": 1, "grams": 1e3}]}`,
		`{"uses": [{"spool": 1, "grams": 1, "extra": 1}]}`,
		`{"uses": [{"spool": "1", "grams": 1}]}`,
		`{"uses": [{"spool": 1, "grams": null}]}`,
		`{"uses": [{"spool": 1}]}`,
		`{"uses": [` + strings.TrimSuffix(strings.Repeat(`{"spool": 1, "grams": 1},`, UsesMax+1), ",") + `]}`,
	} {
		if code, _, raw := post(t, pool, body); code != http.StatusUnprocessableEntity {
			t.Errorf("%q: %d %s", body, code, raw)
		}
	}
}

func itoa(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}
