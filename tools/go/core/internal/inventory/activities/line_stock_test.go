package activities

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
)

// A confirmed expense line made stock or asset (#9291): inventory.InvoiceLineKind with
// kind stock or asset and an item receives or adopts the line's stock as the confirm's line
// would, with the line as its provenance and its allocated cost as the stock's cost.

func makeStock(f *fixture, invoiceID, lineID string, body map[string]any) map[string]any {
	f.t.Helper()
	return f.call("inventory.InvoiceLineKind", 200, p("invoice_id", invoiceID, "line_id", lineID), body)
}

// warrantyReceipt is the issue's receipt: a confirmed $117 invoice of a $60 nozzle stock
// line and a $40 expense line, "2 Year Protection Plan", with $7 of tax and $10 of
// shipping on the receipt. It gives the plan's item (term_months 24) and the invoice.
func warrantyReceipt(f *fixture) (plan string, invoice map[string]any) {
	f.t.Helper()
	sid := supplier(f, "Micro Center")
	nozzle := item(f, "nozzle", "0.4 hardened")
	plan = id(f.call("inventory.ItemCreate", 201, nil, map[string]any{"kind_id": "service_plan", "name": "2 Year Protection",
		"steps": map[string]any{"receive": map[string]any{"params": map[string]any{"term_months": 24}}}}))
	d := draft(f, invoiceBody(sid, "lines", []any{
		map[string]any{"description": "Nozzle", "quantity": 1, "unit_price": "60", "item_id": nozzle},
		map[string]any{"description": "2 Year Protection Plan", "quantity": 1, "unit_price": "40", "kind": "expense"},
	}))
	return plan, confirmInvoice(f, id(d))
}

// spendByKind is the purchasing metrics' spend by item kind, "kind total lines" each.
func spendByKind(f *fixture) string {
	f.t.Helper()
	out := []string{}
	for _, r := range listOf(metrics(f, wholeYear), "spend_by_kind") {
		out = append(out, fmt.Sprintf("%v %s %v", r["kind_id"], r["total"], r["lines"]))
	}
	return strings.Join(out, "; ")
}

// The issue's case: a warranty received by hand (a manual term, origin manual, no invoice
// line) is adopted by the expense line made stock. The unit takes the line as its
// provenance and the line's allocated cost, so its cost sits once; the line leaves the
// expense lines (no item) in spend by kind; no other line's allocation changes.
func TestAnExpenseLineMadeStockAdoptsAManualTerm(t *testing.T) {
	f := newFixture(t)
	plan, invoice := warrantyReceipt(f)
	lines := linesOf(invoice)
	expense := lines[1]
	covered := id(f.call("inventory.ReceiveUnits", 201, p("item_id", item(f, "nozzle", "Printer")), map[string]any{"count": 1})["units"].([]any)[0].(map[string]any))
	term := id(f.call("inventory.ReceiveTerm", 201, p("item_id", plan), map[string]any{"starts_at": "2026-11-01T00:00:00Z",
		"cost_minor": "5349", "covers": []string{"unit:" + covered}})["units"].([]any)[0].(map[string]any))
	if u := unitOf(f, term); u["origin"] != "manual" || u["invoice_line_id"] != nil || u["cost_minor"] != "5349" {
		t.Fatalf("%v", u)
	}
	if got := spendByKind(f); got != "nozzle 70.2000 1; <nil> 46.8000 1" {
		t.Fatalf("spend by kind before %s", got)
	}
	before := stockCounts(f)

	got := makeStock(f, id(invoice), id(expense), map[string]any{"kind": "stock", "item_id": plan, "adopt_ids": []any{term}})

	after := linesOf(got)
	same(t, field(after, "kind"), "stock", "stock")
	same(t, field(after, "allocated_cost"), field(lines, "allocated_cost")...)
	l := after[1]
	if l["item_id"] != plan || l["offer_id"] == nil || fmt.Sprint(l["adopt_ids"]) != fmt.Sprintf("[%s]", term) {
		t.Fatalf("%v", l)
	}
	if made := madeOf(l); len(made) != 1 || made[0]["id"] != term {
		t.Fatalf("made %v", made)
	}
	// $46.80 allocated is 4680 cents: the unit's own cost goes, the line's comes.
	if u := unitOf(f, term); u["invoice_line_id"] != id(expense) || u["cost_minor"] != "4680" || u["cost_unknown"] != false {
		t.Fatalf("%v", u)
	}
	// Nothing new is received: an offer and its price point only.
	want := strings.NewReplacer("supplier_offers=1", "supplier_offers=2", "offer_price_points=1", "offer_price_points=2").
		Replace(before)
	if stockCounts(f) != want {
		t.Fatalf("%s\nwant %s", stockCounts(f), want)
	}
	if got := spendByKind(f); got != "nozzle 70.2000 1; service_plan 46.8000 1" {
		t.Fatalf("spend by kind after %s", got)
	}
	if spend := listOf(metrics(f, wholeYear), "spend"); spend[0]["total"] != "117.0000" {
		t.Fatalf("spend %v", spend)
	}
}

// With nothing to adopt, the line's item's receive step receives it: an asset line of 2
// bolts is one lot of 2 at the line's unit cost, on the day it names, with the line as its
// provenance; the line takes that day.
func TestAnExpenseLineMadeAssetReceivesItsStock(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	bolt := item(f, "hardware", "M3 bolt")
	d := untaxed(f, sid, map[string]any{"description": "M3 bolts", "quantity": 2, "unit_price": "5", "kind": "expense"})
	invoice := confirmInvoice(f, id(d))
	line := linesOf(invoice)[0]
	got := makeStock(f, id(invoice), id(line), map[string]any{"kind": "asset", "item_id": bolt, "received_at": "2026-11-20"})
	l := linesOf(got)[0]
	if l["kind"] != "asset" || l["item_id"] != bolt || l["received_at"] != "2026-11-20" || l["allocated_cost"] != "10.0000" {
		t.Fatalf("%v", l)
	}
	made := madeOf(l)
	if len(made) != 1 {
		t.Fatalf("made %v", made)
	}
	lots := jsonRows(f, `SELECT jsonb_build_object('qty', trim_scale(received_qty)::text, 'cost', trim_scale(unit_cost_minor)::text,
		'origin', origin, 'line', invoice_line_id::text, 'day', (received_at AT TIME ZONE 'UTC')::date::text)
		FROM stock_lots WHERE item_id = $1::uuid`, bolt)
	if len(lots) != 1 || fmt.Sprint(lots[0]) != fmt.Sprintf("map[cost:500 day:2026-11-20 line:%s origin:invoice_line qty:2]", id(line)) {
		t.Fatalf("%v", lots)
	}
	if prices := listOf(metrics(f, wholeYear), "prices"); len(prices) != 1 || fmt.Sprint(field(listOf(prices[0], "points"), "price_per_unit")) != "[5.0000]" {
		t.Fatalf("prices %v", prices)
	}
}

// The same key and body answer the first change again and receive nothing more; the key
// with another body is 422 idempotency-key-reused.
func TestAnExpenseLineMadeStockRepeatsByItsKey(t *testing.T) {
	f := newFixture(t)
	plan, invoice := warrantyReceipt(f)
	params := p("invoice_id", id(invoice), "line_id", id(linesOf(invoice)[1]))
	body := map[string]any{"kind": "stock", "item_id": plan}
	key := newKey()
	first, err := f.tryKey("inventory.InvoiceLineKind", key, params, body)
	if err != nil || first.Status != 200 {
		t.Fatalf("%v %d %s", err, first.Status, first.Body)
	}
	counts := stockCounts(f)
	again, err := f.tryKey("inventory.InvoiceLineKind", key, params, body)
	if err != nil || again.Status != 200 || string(again.Body) != string(first.Body) || stockCounts(f) != counts {
		t.Fatalf("%v %d %s\n%s", err, again.Status, again.Body, stockCounts(f))
	}
	other, err := f.tryKey("inventory.InvoiceLineKind", key, params, map[string]any{"kind": "asset", "item_id": plan})
	if err != nil {
		t.Fatal(err)
	}
	var problem map[string]any
	if err := json.Unmarshal(other.Body, &problem); err != nil || other.Status != 422 ||
		problem["type"] != "https://scadbuddy.dev/problems/crud/idempotency-key-reused" {
		t.Fatalf("%d %s", other.Status, other.Body)
	}
	if n := countRows(t, f, `SELECT count(*) FROM stock_units WHERE item_id = '`+plan+`'`); n != 1 {
		t.Fatalf("%d terms", n)
	}
}

// Each refusal leaves the line an expense line and makes nothing.
func TestAnExpenseLineMadeStockRefuses(t *testing.T) {
	f := newFixture(t)
	plan, invoice := warrantyReceipt(f)
	lines := linesOf(invoice)
	inv, stockLine, expense := id(invoice), id(lines[0]), id(lines[1])
	at := func(line string) map[string]string { return p("invoice_id", inv, "line_id", line) }
	stock := map[string]any{"kind": "stock", "item_id": plan}
	labour := item(f, "labour", "Assembly hour")
	archived := item(f, "service_plan", "Old plan")
	f.call("inventory.ItemArchive", 200, p("item_id", archived), nil)
	before := stockCounts(f)

	got := f.refused("inventory.InvoiceLineKind", 409, "line_not_expense", at(stockLine), stock)
	if got["kind"] != "stock" {
		t.Fatalf("%v", got)
	}
	// A stock line back to expense is still line_made_stock.
	f.refused("inventory.InvoiceLineKind", 409, "line_made_stock", at(stockLine), map[string]any{"kind": "expense"})
	setLinks(f, expense, to("item:"+plan))
	if got := f.refused("inventory.InvoiceLineKind", 409, "line_linked", at(expense), stock); got["links"] != float64(1) {
		t.Fatalf("%v", got)
	}
	setLinks(f, expense)
	lineKind(f, inv, expense, "personal")
	f.refused("inventory.InvoiceLineKind", 409, "line_not_expense", at(expense), stock)
	lineKind(f, inv, expense, "expense")

	ahead := time.Now().UTC().Add(store.ReceivedAhead + 48*time.Hour).Format(time.DateOnly)
	for _, body := range []map[string]any{
		{"kind": "stock"},
		{"kind": "asset", "item_id": "not-a-uuid"},
		{"kind": "stock", "item_id": plan, "received_at": ahead},
		{"kind": "stock", "item_id": plan, "adopt_ids": []any{"x"}},
		{"kind": "personal", "item_id": plan},
		{"kind": "expense", "received_at": "2026-11-20"},
	} {
		f.refused("inventory.InvoiceLineKind", 422, "bad_input", at(expense), body)
	}
	// The confirm's own refusals: an item that is gone or archived, one with no receive
	// step, and an adopted row that another line has.
	f.refused("inventory.InvoiceLineKind", 409, "invoice_line_refused", at(expense), map[string]any{"kind": "stock", "item_id": noID})
	f.refused("inventory.InvoiceLineKind", 409, "step_not_applicable", at(expense), map[string]any{"kind": "stock", "item_id": labour})
	f.refused("inventory.InvoiceLineKind", 409, "invoice_line_refused", at(expense), map[string]any{"kind": "stock", "item_id": archived})
	nozzleUnit := id(madeOf(lines[0])[0])
	f.refused("inventory.InvoiceLineKind", 409, "invoice_line_refused", at(expense),
		map[string]any{"kind": "stock", "item_id": plan, "adopt_ids": []any{nozzleUnit}})

	d := draft(f, invoiceBody(supplier(f, "Acme Two"), "lines", []any{line("60", "", 1),
		map[string]any{"description": "Plan", "quantity": 1, "unit_price": "40", "kind": "expense"}}))
	f.refused("inventory.InvoiceLineKind", 409, "invoice_not_confirmed", p("invoice_id", id(d), "line_id", id(linesOf(d)[1])), stock)
	f.refused("inventory.InvoiceLineKind", 404, "invoice_line_not_found", at(noID), stock)

	if l := linesOf(f.read("/invoices/"+inv, 200))[1]; l["kind"] != "expense" || l["item_id"] != nil || stockCounts(f) != before {
		t.Fatalf("%v\n%s\n%s", l, before, stockCounts(f))
	}
}

// An expense line that names an item keeps it: another item is bad_input, and its own
// item takes no second price point.
func TestAnExpenseLineWithAnItemKeepsIt(t *testing.T) {
	f := newFixture(t)
	bolt, invoice := confirmedExpense(f)
	expense := id(linesOf(invoice)[1])
	params := p("invoice_id", id(invoice), "line_id", expense)
	f.refused("inventory.InvoiceLineKind", 422, "bad_input", params, map[string]any{"kind": "stock", "item_id": item(f, "hardware", "M4 bolt")})
	points := count(f, "offer_price_points")
	got := linesOf(makeStock(f, id(invoice), expense, map[string]any{"kind": "stock", "item_id": bolt}))[1]
	if got["kind"] != "stock" || got["offer_id"] != linesOf(invoice)[1]["offer_id"] || count(f, "offer_price_points") != points ||
		len(madeOf(got)) != 1 {
		t.Fatalf("%v", got)
	}
}
