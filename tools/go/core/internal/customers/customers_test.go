package customers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

type app struct {
	t    *testing.T
	pool *pgxpool.Pool
	mux  *http.ServeMux
}

func newApp(t *testing.T) *app {
	pool := testdb.New(t)
	mux := http.NewServeMux()
	for _, p := range (&Customers{Pool: pool}).Public() {
		h := p.Handler
		mux.Handle(p.Pattern, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			caller := auth.Caller{Kind: auth.KindPerson, Principal: "user:test#shop", SessionKind: "login"}
			h.ServeHTTP(w, r.WithContext(auth.WithCaller(r.Context(), caller)))
		}))
	}
	return &app{t: t, pool: pool, mux: mux}
}

func (a *app) exec(sql string, args ...any) {
	a.t.Helper()
	if _, err := a.pool.Exec(context.Background(), sql, args...); err != nil {
		a.t.Fatal(err)
	}
}

func (a *app) one(sql string, args ...any) string {
	a.t.Helper()
	var out string
	if err := a.pool.QueryRow(context.Background(), sql, args...).Scan(&out); err != nil {
		a.t.Fatal(err)
	}
	return out
}

func (a *app) customer(name string, emails ...string) string {
	a.t.Helper()
	id := a.one(`INSERT INTO customers (display_name) VALUES ($1) RETURNING id`, name)
	for i, e := range emails {
		a.exec(`INSERT INTO customer_contacts (customer_id, kind, value, "primary", position)
			VALUES ($1, 'email', $2, $3, $4)`, id, e, i == 0, i)
	}
	return id
}

var numbers int

func (a *app) order(customer string) string {
	a.t.Helper()
	numbers++
	return a.one(`INSERT INTO orders (number, customer_id, currency, created_by)
		VALUES ($1, $2, 'USD', '{"kind":"browser"}') RETURNING id`, "ORD-T-"+time.Now().Format("150405.000000")+string(rune('a'+numbers%26)), customer)
}

func (a *app) call(method, path, body string) (int, map[string]any) {
	a.t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	a.mux.ServeHTTP(w, r)
	out := map[string]any{}
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out
}

func (a *app) merge(into, from string) (int, map[string]any) {
	return a.call("POST", "/api/v1/customers/"+into+"/merge", `{"from_customer_id":"`+from+`"}`)
}

// The prod case of #8701: the shop typed the email on one customer, and an anonymous
// storefront order made a second customer with the same email.
func TestDuplicatesListTheCustomersThatShareAnEmail(t *testing.T) {
	a := newApp(t)
	kept := a.customer("Go-live test", "elan+golive@example.com")
	made := a.customer("Go-live test", " Elan+GoLive@example.com ")
	other := a.customer("Someone else", "other@example.com")
	gone := a.customer("Archived", "elan+golive@example.com")
	a.exec(`UPDATE customers SET archived_at = now() WHERE id = $1`, gone)
	a.order(made)

	status, out := a.call("GET", "/api/v1/customers/"+kept+"/duplicates", "")
	if status != 200 {
		t.Fatalf("status %d %v", status, out)
	}
	list := out["duplicates"].([]any)
	if len(list) != 1 {
		t.Fatalf("want one duplicate, got %v", list)
	}
	d := list[0].(map[string]any)
	if d["id"] != made || d["orders"] != float64(1) || d["shared_emails"].([]any)[0] != "elan+golive@example.com" {
		t.Fatalf("duplicate %v", d)
	}
	if _, out := a.call("GET", "/api/v1/customers/"+other+"/duplicates", ""); len(out["duplicates"].([]any)) != 0 {
		t.Fatalf("a customer with no shared email has duplicates: %v", out)
	}
	if status, _ := a.call("GET", "/api/v1/customers/00000000-0000-4000-8000-000000000000/duplicates", ""); status != 404 {
		t.Fatalf("an unknown customer is %d", status)
	}
}

func TestMergeMovesEverythingAndArchivesTheOther(t *testing.T) {
	a := newApp(t)
	kept := a.customer("Go-live test", "elan+golive@example.com")
	a.exec(`INSERT INTO customer_addresses (customer_id, recipient, default_shipping, position)
		VALUES ($1, 'Kept', true, 0)`, kept)
	made := a.customer("Go-live test", "ELAN+golive@example.com", "second@example.com")
	a.exec(`UPDATE customers SET tags = '{vip}', notes = 'from the storefront' WHERE id = $1`, made)
	address := a.one(`INSERT INTO customer_addresses (customer_id, recipient, default_shipping, default_billing, position)
		VALUES ($1, 'Made', true, true, 0) RETURNING id`, made)
	order := a.order(made)
	a.exec(`UPDATE orders SET shipping_address_id = $1 WHERE id = $2`, address, order)
	account := a.one(`INSERT INTO storefront_accounts (email, customer_id) VALUES ('second@example.com', $1) RETURNING id`, made)

	status, out := a.merge(kept, made)
	if status != 200 {
		t.Fatalf("status %d %v", status, out)
	}
	if out["already_merged"] != false || out["orders_moved"] != float64(1) || out["contacts_moved"] != float64(1) ||
		out["contacts_dropped"] != float64(1) || out["addresses_moved"] != float64(1) || out["accounts_moved"] != float64(1) {
		t.Fatalf("answer %v", out)
	}
	if got := a.one(`SELECT customer_id || ' ' || coalesce(shipping_address_id, '') FROM orders WHERE id = $1`, order); got != kept+" "+address {
		t.Fatalf("order %s", got)
	}
	if got := a.one(`SELECT customer_id FROM storefront_accounts WHERE id = $1`, account); got != kept {
		t.Fatalf("account on %s", got)
	}
	if got := a.one(`SELECT string_agg(value || ':' || "primary", ',' ORDER BY position) FROM customer_contacts WHERE customer_id = $1`, kept); got != "elan+golive@example.com:true,second@example.com:false" {
		t.Fatalf("contacts %s", got)
	}
	if got := a.one(`SELECT string_agg(recipient || ':' || default_shipping || ':' || default_billing, ',' ORDER BY position) FROM customer_addresses WHERE customer_id = $1`, kept); got != "Kept:true:false,Made:false:true" {
		t.Fatalf("addresses %s", got)
	}
	if got := a.one(`SELECT array_to_string(tags, ',') || '|' || notes FROM customers WHERE id = $1`, kept); got != "vip|from the storefront" {
		t.Fatalf("kept %s", got)
	}
	if got := a.one(`SELECT (archived_at IS NOT NULL) || ' ' || merged_into FROM customers WHERE id = $1`, made); got != "true "+kept {
		t.Fatalf("merged %s", got)
	}
	if got := a.one(`SELECT kind || ' ' || (detail->>'merged_from') || ' ' || (by->>'principal') FROM order_events WHERE order_id = $1`, order); got != "order.customer_set "+made+" user:test#shop" {
		t.Fatalf("event %s", got)
	}
	if got := a.one(`SELECT count(*)::text FROM events WHERE kind = 'order.changed' AND payload->>'order_id' = $1`, order); got != "1" {
		t.Fatalf("order.changed %s", got)
	}

	// Sent again after a lost reply: the same customer, nothing changed.
	status, out = a.merge(kept, made)
	if status != 200 || out["already_merged"] != true || out["orders_moved"] != float64(0) {
		t.Fatalf("again: %d %v", status, out)
	}
	if got := a.one(`SELECT count(*)::text FROM order_events WHERE order_id = $1`, order); got != "1" {
		t.Fatalf("again wrote %s events", got)
	}
	// The other way round, the merged customer is archived.
	if status, out := a.merge(made, kept); status != 409 || out["reason"] != "customer_archived" {
		t.Fatalf("reverse: %d %v", status, out)
	}
}

func TestMergeRefusals(t *testing.T) {
	a := newApp(t)
	one := a.customer("One", "one@example.com")
	if status, out := a.merge(one, one); status != 422 || out["reason"] != "merge_into_itself" {
		t.Fatalf("itself: %d %v", status, out)
	}
	if status, _ := a.merge(one, "00000000-0000-4000-8000-000000000000"); status != 404 {
		t.Fatalf("unknown: %d", status)
	}
	if status, _ := a.call("POST", "/api/v1/customers/"+one+"/merge", `{"from_customer_id":1}`); status != 422 {
		t.Fatalf("bad body: %d", status)
	}
}

// Two merges of one pair at once, each way round: one runs, the other finds its customer
// archived. Neither deadlocks.
func TestTwoMergesOfOnePairAtOnce(t *testing.T) {
	a := newApp(t)
	for range 10 {
		x := a.customer("X", "same@example.com")
		y := a.customer("Y", "same@example.com")
		a.order(x)
		a.order(y)
		var wg sync.WaitGroup
		statuses := make([]int, 2)
		for i, pair := range [][2]string{{x, y}, {y, x}} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				statuses[i], _ = a.merge(pair[0], pair[1])
			}()
		}
		wg.Wait()
		if !(statuses[0] == 200 && statuses[1] == 409 || statuses[0] == 409 && statuses[1] == 200) {
			t.Fatalf("statuses %v", statuses)
		}
		if got := a.one(`SELECT count(DISTINCT customer_id)::text FROM orders WHERE customer_id IN ($1, $2)`, x, y); got != "1" {
			t.Fatalf("orders on %s customers", got)
		}
	}
}

// An order made while a merge runs (a back-office create_order holds the customer FOR
// SHARE) is moved too: the merge waits for it.
func TestAnOrderMadeDuringTheMergeIsMoved(t *testing.T) {
	a := newApp(t)
	ctx := context.Background()
	kept := a.customer("Kept", "same@example.com")
	made := a.customer("Made", "same@example.com")
	tx, err := a.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `SELECT id FROM customers WHERE id = $1 FOR SHARE`, made); err != nil {
		t.Fatal(err)
	}
	done := make(chan int)
	go func() {
		status, _ := a.merge(kept, made)
		done <- status
	}()
	time.Sleep(200 * time.Millisecond)
	var order string
	if err := tx.QueryRow(ctx, `INSERT INTO orders (number, customer_id, currency, created_by)
		VALUES ('ORD-RACE', $1, 'USD', '{"kind":"browser"}') RETURNING id`, made).Scan(&order); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if status := <-done; status != 200 {
		t.Fatalf("merge %d", status)
	}
	if got := a.one(`SELECT customer_id FROM orders WHERE id = $1`, order); got != kept {
		t.Fatalf("the order stayed on %s", got)
	}
}

// A storefront cart (no submitted_at) moved by a merge is told as a cart, as
// lifecycle.py _told tells it from the order's unsubmitted.
func TestMergeTellsAMovedCartAsACart(t *testing.T) {
	a := newApp(t)
	kept := a.customer("Kept", "cart@example.com")
	made := a.customer("Made", "cart@example.com")
	order := a.order(made)
	cart := a.one(`INSERT INTO orders (customer_id, currency, created_by, source)
		VALUES ($1, 'USD', '{"kind":"browser"}', 'storefront') RETURNING id`, made)
	submitted := a.one(`INSERT INTO orders (number, customer_id, currency, created_by, source, submitted_at)
		VALUES ('ORD-T-SUBMITTED', $1, 'USD', '{"kind":"browser"}', 'storefront', now()) RETURNING id`, made)

	if status, out := a.merge(kept, made); status != 200 || out["orders_moved"] != float64(3) {
		t.Fatalf("merge %d %v", status, out)
	}
	for id, want := range map[string]string{order: "false", cart: "true", submitted: "false"} {
		if got := a.one(`SELECT string_agg(payload->>'cart', ',') FROM events
			WHERE kind = 'order.changed' AND payload->>'order_id' = $1`, id); got != want {
			t.Fatalf("order %s told cart=%s, want %s", id, got, want)
		}
	}
}

// Each customer has a primary email, a primary phone and a default shipping address:
// the kept customer's stay primary and default, and the moved ones lose the flags.
func TestMergeKeepsTheKeptCustomersPrimariesAndDefaults(t *testing.T) {
	a := newApp(t)
	kept := a.customer("Kept", "kept@example.com")
	a.exec(`INSERT INTO customer_contacts (customer_id, kind, value, "primary", position)
		VALUES ($1, 'phone', '555-0100', true, 1)`, kept)
	a.exec(`INSERT INTO customer_addresses (customer_id, recipient, default_shipping, position)
		VALUES ($1, 'Kept', true, 0)`, kept)
	made := a.customer("Made", "made@example.com")
	a.exec(`INSERT INTO customer_contacts (customer_id, kind, value, "primary", position)
		VALUES ($1, 'phone', '555-0199', true, 1)`, made)
	a.exec(`INSERT INTO customer_addresses (customer_id, recipient, default_shipping, position)
		VALUES ($1, 'Made', true, 0)`, made)

	status, out := a.merge(kept, made)
	if status != 200 || out["contacts_moved"] != float64(2) || out["contacts_dropped"] != float64(0) ||
		out["addresses_moved"] != float64(1) {
		t.Fatalf("merge %d %v", status, out)
	}
	if got := a.one(`SELECT string_agg(kind || ':' || value || ':' || "primary", ',' ORDER BY position)
		FROM customer_contacts WHERE customer_id = $1`, kept); got != "email:kept@example.com:true,phone:555-0100:true,email:made@example.com:false,phone:555-0199:false" {
		t.Fatalf("contacts %s", got)
	}
	if got := a.one(`SELECT string_agg(recipient || ':' || default_shipping, ',' ORDER BY position)
		FROM customer_addresses WHERE customer_id = $1`, kept); got != "Kept:true,Made:false" {
		t.Fatalf("addresses %s", got)
	}
}
