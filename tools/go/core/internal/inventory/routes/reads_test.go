package routes

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/handlers"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

type anyone struct{}

func (anyone) Resolve(context.Context, string) *auth.Service {
	return &auth.Service{Caller: "inventory", Scopes: []string{"crud.inventory"}}
}

type closed struct{}

func (closed) Closed(context.Context, string, string) (store.Closure, error) {
	return store.Closure{State: store.Failed, Detail: "activity timed out"}, nil
}

func (closed) Find(context.Context, string) (store.Closure, bool, error) {
	return store.Closure{}, false, nil
}

// found is a Temporal whose Find answers c for every id, or err when err is not nil.
type found struct {
	c   store.Closure
	err error
}

func (found) Closed(context.Context, string, string) (store.Closure, error) {
	return store.Closure{State: store.Open}, nil
}

func (f found) Find(context.Context, string) (store.Closure, bool, error) {
	if f.err != nil {
		return store.Closure{}, false, f.err
	}
	return f.c, true, nil
}

func get(t *testing.T, pool *pgxpool.Pool, path string) (int, map[string]any) {
	t.Helper()
	return getWith(t, pool, closed{}, path)
}

// getWith is get with temporal as the routes' Temporal.
func getWith(t *testing.T, pool *pgxpool.Pool, temporal store.Temporal, path string) (int, map[string]any) {
	t.Helper()
	router := &crud.Router{Resolver: anyone{}, Next: http.NotFoundHandler()}
	router.Add("inventory", Reads(pool, temporal)...)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", crud.Prefix+"inventory"+path, nil))
	var out map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	if w.Header().Get("X-ScadBuddy-Crud") != "1" {
		t.Fatalf("GET %s: no CRUD header", path)
	}
	return w.Code, out
}

// loc is the first issue's loc of a 422, joined by dots.
func loc(t *testing.T, body map[string]any) string {
	t.Helper()
	issues, _ := body["errors"].([]any)
	if len(issues) == 0 {
		t.Fatalf("no errors: %v", body)
	}
	var parts []string
	for _, p := range issues[0].(map[string]any)["loc"].([]any) {
		parts = append(parts, p.(string))
	}
	return strings.Join(parts, ".")
}

func TestAQueryOrAPathOutOfShapeIsA422WithItsLoc(t *testing.T) {
	pool := testdb.New(t)
	nul := "%00"
	for path, want := range map[string]string{
		"/items?limit=0":                       "query.limit",
		"/items?limit=5001":                    "query.limit",
		"/items?kind=Bad-Kind":                 "query.kind",
		"/items?q=a" + nul:                     "query.q",
		"/items?compatible=" + nul:             "query.compatible",
		"/items?q=" + strings.Repeat("x", 201): "query.q",
		"/items?low=maybe":                     "query.low",
		"/kinds?archived=maybe":                "query.archived",
		"/kinds/Bad":                           "path.kind_id",
		"/kinds/Bad/schema":                    "path.kind_id",
		"/items/nope":                          "path.item_id",
		"/items/nope/lots":                     "path.item_id",
		"/items/nope/units":                    "path.item_id",
		"/lots/nope":                           "path.lot_id",
		"/units/nope":                          "path.unit_id",
		"/moves?item_id=nope":                  "query.item_id",
		"/moves?limit=1001":                    "query.limit",
		"/moves?order_item_id=" + nul:          "query.order_item_id",
		"/operations/one":                      "query.id",
		"/invoice-lines/invoices":              "query.ids",
		"/invoice-lines/invoices?ids=nope":     "query.ids.0",
		"/invoice-lines/invoices?" + strings.Repeat("ids=0b7f6a4e-5d3c-4b2a-9e1f-123456789abc&", LineInvoicesMax+1): "query.ids",
		"/newest-prices?item_id=nope": "query.item_id.0",
		"/newest-prices?currency=usd": "query.currency",
		"/newest-prices?" + strings.Repeat("item_id=0b7f6a4e-5d3c-4b2a-9e1f-123456789abc&", NewestPricesMax+1): "query.item_id",
		"/items/0b7f6a4e-5d3c-4b2a-9e1f-123456789abc/estimate":                                                 "query.qty",
		"/items/0b7f6a4e-5d3c-4b2a-9e1f-123456789abc/units?status=lost":                                        "query.status",
	} {
		status, body := get(t, pool, path)
		if status != 422 {
			t.Errorf("%s: %d %v", path, status, body)
			continue
		}
		if got := loc(t, body); got != want {
			t.Errorf("%s: loc %s, want %s", path, got, want)
		}
	}
}

func TestNewestPricesAnswersEachItemsNewestOfferPrice(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	var item, offer, point string
	if err := pool.QueryRow(ctx, `INSERT INTO items (kind_id, name) VALUES ('filament', 'I') RETURNING id::text`).Scan(&item); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `WITH s AS (INSERT INTO suppliers (name) VALUES ('S') RETURNING id)
		INSERT INTO supplier_offers (supplier_id, item_id, sku, pack_size) SELECT id, $1::uuid, 'SKU', 4 FROM s
		RETURNING id::text`, item).Scan(&offer); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `INSERT INTO offer_price_points (offer_id, price, currency, on_date, source)
		VALUES ($1::uuid, 10, 'USD', '2026-11-02', 'manual') RETURNING id::text`, offer).Scan(&point); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/newest-prices", "/newest-prices?currency=USD&item_id=" + item} {
		status, body := get(t, pool, path)
		prices, _ := body["prices"].([]any)
		if status != 200 || len(prices) != 1 {
			t.Fatalf("%s: %d %v", path, status, body)
		}
		got := prices[0].(map[string]any)
		if got["item_id"] != item || got["offer_id"] != offer || got["id"] != point || got["price_per_unit"] != "2.5000" {
			t.Errorf("%s: %v", path, got)
		}
	}
	if status, body := get(t, pool, "/newest-prices?currency=EUR"); status != 200 || len(body["prices"].([]any)) != 0 {
		t.Errorf("EUR: %d %v", status, body)
	}
}

func TestAMissingEntityIsItsProblem(t *testing.T) {
	pool := testdb.New(t)
	missing := "0B7F6A4E5D3C4B2A9E1F123456789ABC" // any case, no hyphens: Python's UUID reads it
	for path, code := range map[string]string{
		"/items/" + missing:                     "item_not_found",
		"/items/" + missing + "/lots":           "item_not_found",
		"/items/" + missing + "/units":          "item_not_found",
		"/items/" + missing + "/estimate?qty=1": "item_not_found",
		"/lots/" + missing:                      "lot_not_found",
		"/units/" + missing:                     "unit_not_found",
		"/kinds/nope_kind":                      "kind_not_found",
		"/kinds/nope_kind/schema":               "kind_not_found",
		"/operations/one?id=browser::k":         "operation_not_found",
	} {
		status, body := get(t, pool, path)
		if status != 404 || body["code"] != code || body["type"] != "https://scadbuddy.dev/problems/inventory/"+code {
			t.Errorf("%s: %d %v", path, status, body)
		}
	}
	_, body := get(t, pool, "/lots/"+missing)
	if body["detail"] != "no lot '0b7f6a4e-5d3c-4b2a-9e1f-123456789abc'" {
		t.Errorf("%v", body["detail"])
	}
	if status, body := get(t, pool, "/moves?item_id="+missing); status != 200 || len(body["moves"].([]any)) != 0 {
		t.Errorf("%d %v", status, body)
	}
}

func TestAnOperationIsReadByItsQueryID(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	op := store.Operation{ID: "browser:p1:k", Kind: "inventory.Take", Subject: "item:x", Attempt: 1}
	if err := store.StartOperation(ctx, pool, op); err != nil {
		t.Fatal(err)
	}
	status, body := get(t, pool, "/operations/one?id=browser:p1:k")
	if status != 200 || body["id"] != "browser:p1:k" || body["status"] != "running" || body["kind"] != "inventory.Take" {
		t.Fatalf("%d %v", status, body)
	}
	// Past a minute, the route asks Temporal, which says the activity closed.
	if _, err := pool.Exec(ctx, `UPDATE inventory_operations SET updated_at = now() - interval '2 minutes'`); err != nil {
		t.Fatal(err)
	}
	_, body = get(t, pool, "/operations/one?id=browser:p1:k")
	e, _ := body["error"].(map[string]any)
	if body["status"] != "failed" || e == nil || e["extensions"].(map[string]any)["code"] != "inventory_activity_failed" {
		t.Fatalf("%v", body)
	}
}

// An operation with no row yet is read from Temporal (#9259), and a Temporal out of reach is
// 503 inventory_unavailable, so the client keeps following it (#9306).
func TestAnOperationWithNoRowIsReadFromTemporal(t *testing.T) {
	pool := testdb.New(t)
	scheduled := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	open := found{c: store.Closure{State: store.Open, Kind: "inventory.InvoiceCreate", Scheduled: scheduled}}
	status, body := getWith(t, pool, open, "/operations/one?id=browser::slow")
	if status != 200 || body["id"] != "browser::slow" || body["status"] != "running" ||
		body["kind"] != "inventory.InvoiceCreate" || body["error"] != nil || body["result"] != nil {
		t.Fatalf("%d %v", status, body)
	}
	created, _ := body["created_at"].(string)
	if at, err := time.Parse(time.RFC3339Nano, created); err != nil || !at.Equal(scheduled) {
		t.Fatalf("created_at %q %v", created, err)
	}

	status, body = getWith(t, pool, found{err: errors.New("deadline exceeded")}, "/operations/one?id=browser::slow")
	if status != 503 || body["code"] != "inventory_unavailable" ||
		body["type"] != "https://scadbuddy.dev/problems/inventory/inventory_unavailable" {
		t.Fatalf("%d %v", status, body)
	}
}

func TestAnEstimateRefusesABadQuantity(t *testing.T) {
	pool := testdb.New(t)
	for _, qty := range []string{"x", "1e3", "-1", "0"} {
		status, body := get(t, pool, "/items/0b7f6a4e-5d3c-4b2a-9e1f-123456789abc/estimate?qty="+qty)
		if status == 200 {
			t.Errorf("%s: %v", qty, body)
		}
	}
	if status, body := get(t, pool, "/items/0b7f6a4e-5d3c-4b2a-9e1f-123456789abc/estimate?qty=x"); status != 422 || body["code"] != "bad_quantity" {
		t.Errorf("%d %v", status, body)
	}
}

// codeLiteral finds a refusal's code and status in the inventory's sources.
var codeLiteral = regexp.MustCompile(`Status: *(\d+), *Code: *"([a-z_]+)"|Refused\((\d+), *"([a-z_]+)"`)

func TestEveryCodeTheInventoryAnswersIsListedWithItsStatus(t *testing.T) {
	files, err := filepath.Glob("../*/*.go")
	if err != nil {
		t.Fatal(err)
	}
	seen := 0
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range codeLiteral.FindAllStringSubmatch(string(src), -1) {
			status, code := m[1], m[2]
			if code == "" {
				status, code = m[3], m[4]
			}
			want, ok := Codes[code]
			if !ok || strconv.Itoa(want) != status {
				t.Errorf("%s: %s %s is not in Codes with that status (%d)", f, status, code, want)
			}
			seen++
		}
	}
	if seen < 20 {
		t.Fatalf("found only %d codes: the pattern no longer matches the sources", seen)
	}
}

func TestARefusalIsTheProblemDocumentWithItsMembers(t *testing.T) {
	err := problemOf(&store.Refused{Status: 422, Code: "steps_invalid", Detail: "bad",
		Problems: []store.StepProblem{{Step: "consume", Handler: "consume.lot_fifo", Reason: "unknown_handler"}},
		Fields:   map[string]any{"owner": "item:x"}})
	w := httptest.NewRecorder()
	router := &crud.Router{Resolver: anyone{}, Next: http.NotFoundHandler()}
	router.Add("inventory", crud.Route{Method: "GET", Path: "/x", Handle: func(*http.Request, crud.Params) (any, error) { return nil, err }})
	router.ServeHTTP(w, httptest.NewRequest("GET", crud.Prefix+"inventory/x", nil))
	if w.Code != 422 || w.Header().Get("Content-Type") != "application/problem+json" {
		t.Fatalf("%d %s", w.Code, w.Header())
	}
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	problems, _ := body["problems"].([]any)
	if body["code"] != "steps_invalid" || body["owner"] != "item:x" || len(problems) != 1 ||
		body["type"] != "https://scadbuddy.dev/problems/inventory/steps_invalid" {
		t.Fatalf("%s", w.Body)
	}
	if !strings.HasPrefix(w.Body.String(), `{"type":`) {
		t.Fatalf("%s", w.Body)
	}
}

// The two property codes of an item save keep the entities' type (R-K1-33), as the spool
// routes answer them.
func TestPropertyCodesKeepTheEntitiesType(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	kinds, items := &store.Kinds{Cat: handlers.Builtin()}, &store.Items{Cat: handlers.Builtin()}
	by := store.Actor(`{"kind":"browser","principal":null,"session":null,"run_id":null}`)
	if err := store.Tx(ctx, pool, by, func(tx pgx.Tx) error {
		_, err := kinds.Create(ctx, tx, wire.KindInput{ID: "strict", Name: "Strict", ParentID: ptrTo("hardware"),
			AttributeSchema: json.RawMessage(`{"type": "object", "properties": {"mpn": {"type": "string"}}, "required": ["mpn"]}`)}, by)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	for code, props := range map[string]wire.PropertyPatch{
		"missing_required_properties": nil,
		"bad_property_value":          {"mpn": json.RawMessage(`5`)},
	} {
		err := store.Tx(ctx, pool, by, func(tx pgx.Tx) error {
			_, err := items.Create(ctx, tx, wire.ItemInput{KindID: "strict", Name: "X", Properties: props}, by)
			return err
		})
		var p *httpx.Problem
		if !errors.As(problemOf(err), &p) {
			t.Fatalf("%s: %v", code, err)
		}
		if p.Status != 422 || Codes[code] != 422 || p.Type != "https://scadbuddy.dev/problems/entities/"+code {
			t.Errorf("%s: %d %s (Codes %d)", code, p.Status, p.Type, Codes[code])
		}
	}
}

func ptrTo[T any](v T) *T { return &v }

func TestAnInvoiceFileReadsItsKey(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	var id string
	if err := pool.QueryRow(ctx, `WITH s AS (INSERT INTO suppliers (name) VALUES ('Shop') RETURNING id)
		INSERT INTO invoices (supplier_id, invoice_date, currency, subtotal, total)
		SELECT id, '2026-11-01', 'USD', 1, 1 FROM s RETURNING id::text`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if code, body := get(t, pool, "/invoices/"+id+"/file"); code != 404 || body["code"] != "invoice_file_not_found" {
		t.Fatalf("no file: %d %v", code, body)
	}
	if _, err := pool.Exec(ctx, `UPDATE invoices SET file_key = 'attachment-ab', file_name = 'a.pdf',
		file_media_type = 'application/pdf', file_size = 7 WHERE id = $1::uuid`, id); err != nil {
		t.Fatal(err)
	}
	code, body := get(t, pool, "/invoices/"+id+"/file")
	want := map[string]any{"key": "attachment-ab", "name": "a.pdf", "media_type": "application/pdf", "size": float64(7)}
	if code != 200 || len(body) != len(want) {
		t.Fatalf("file: %d %v", code, body)
	}
	for k, v := range want {
		if body[k] != v {
			t.Fatalf("file %s: %v, want %v", k, body[k], v)
		}
	}
	if code, body := get(t, pool, "/invoices/00000000-0000-4000-8000-000000000001/file"); code != 404 || body["code"] != "invoice_not_found" {
		t.Fatalf("no invoice: %d %v", code, body)
	}
}
