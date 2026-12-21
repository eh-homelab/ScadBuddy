package activities

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/costing"
)

// A personal invoice line (#9290): a private purchase on a business receipt. It counts in
// the invoice's total, takes no shipping, makes nothing, and is out of spend, the metrics
// and the supplier stats. A confirmed expense line becomes personal through
// inventory.InvoiceLineKind, and back.

func personalLine(description, price string) map[string]any {
	return map[string]any{"description": description, "quantity": 1, "unit_price": price, "kind": "personal"}
}

func lineKind(f *fixture, invoiceID, lineID, kind string) map[string]any {
	f.t.Helper()
	return f.call("inventory.InvoiceLineKind", 200, p("invoice_id", invoiceID, "line_id", lineID), map[string]any{"kind": kind})
}

// shopWithPersonal is a draft of a $60 bolt line and a $40 personal line, with $7 of tax
// on the receipt and $10 of shipping: $117 in all.
func shopWithPersonal(f *fixture) (sid, bolt string, invoice map[string]any) {
	f.t.Helper()
	sid = supplier(f, "Micro Center")
	bolt = item(f, "hardware", "M3 bolt")
	invoice = draft(f, invoiceBody(sid, "lines", []any{
		map[string]any{"description": "M3 bolts", "quantity": 1, "unit_price": "60", "item_id": bolt},
		personalLine("Crazy Aaron putty", "40"),
	}))
	return sid, bolt, invoice
}

// The personal line keeps the tax it is charged and takes no shipping: the bolt line holds
// all $10 of it, and the invoice still reconciles.
func TestAPersonalLineTakesNoShipping(t *testing.T) {
	f := newFixture(t)
	_, _, invoice := shopWithPersonal(f)
	lines := linesOf(invoice)
	same(t, field(lines, "kind"), "stock", "personal")
	same(t, field(lines, "line_tax"), "4.2000", "2.8000")
	same(t, field(lines, "line_total"), "64.2000", "42.8000")
	same(t, field(lines, "allocated_cost"), "74.2000", "42.8000")
	if invoice["reconciles"] != true {
		t.Fatalf("%v", invoice)
	}
}

// When every line is personal they share the shipping, so the lines still hold it all.
func TestAllPersonalLinesShareTheShipping(t *testing.T) {
	f := newFixture(t)
	invoice := draft(f, invoiceBody(supplier(f, "Acme"), "lines", []any{personalLine("Putty", "40"), personalLine("Cable", "60")}))
	same(t, field(linesOf(invoice), "allocated_cost"), "46.8000", "70.2000")
}

// A personal line names no item, adopts nothing and owes nothing.
func TestAPersonalLineNamesNoItem(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	bolt := item(f, "hardware", "M3 bolt")
	for _, extra := range []map[string]any{
		{"item_id": bolt},
		{"proposed_item": map[string]any{"kind": "hardware", "name": "M4 bolt"}},
		{"adopt_ids": []any{noID}},
		{"received_units": "0", "owed_units": "1"},
	} {
		l := personalLine("Putty", "40")
		for k, v := range extra {
			l[k] = v
		}
		got := f.refused("inventory.InvoiceCreate", 422, "bad_input", nil,
			invoiceBody(sid, "lines", []any{l}, "subtotal", "40", "tax", "0", "shipping", "0", "total", "40"))
		if !strings.Contains(str(got["detail"]), "personal") {
			t.Fatalf("%v: %v", extra, got)
		}
	}
}

// The confirm makes nothing of a personal line: no offer, no price point and no stock.
func TestAConfirmMakesNothingOfAPersonalLine(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	invoice := draft(f, invoiceBody(sid, "lines", []any{personalLine("Putty", "40")},
		"subtotal", "40", "tax", "0", "shipping", "0", "total", "40"))
	before := stockCounts(f)
	got := confirmInvoice(f, id(invoice))
	if got["status"] != "confirmed" || stockCounts(f) != before {
		t.Fatalf("%v\n%s\n%s", got, before, stockCounts(f))
	}
	l := linesOf(got)[0]
	if l["item_id"] != nil || l["offer_id"] != nil || len(madeOf(l)) != 0 {
		t.Fatalf("%v", l)
	}
}

// A personal line takes no links, on a draft or a confirmed invoice; clearing them is a
// no-op.
func TestAPersonalLineTakesNoLinks(t *testing.T) {
	f := newFixture(t)
	_, bolt, invoice := shopWithPersonal(f)
	personal := id(linesOf(invoice)[1])
	f.refused("inventory.LineLinkSet", 409, "line_personal", p("line_id", personal),
		map[string]any{"links": []any{to("item:" + bolt)}})
	setLinks(f, personal)
}

// A personal line is out of spend, spend by kind, the price series and the supplier stats;
// the invoice total still counts it.
func TestAPersonalLineIsOutOfTheMetrics(t *testing.T) {
	f := newFixture(t)
	_, _, invoice := shopWithPersonal(f)
	got := confirmInvoice(f, id(invoice))
	if got["total"] != "117.0000" || got["reconciles"] != true {
		t.Fatalf("%v", got)
	}
	m := metrics(f, wholeYear)
	spend := listOf(m, "spend")
	if len(spend) != 1 || spend[0]["total"] != "74.2000" || spend[0]["invoices"] != float64(1) {
		t.Fatalf("spend %v", spend)
	}
	byKind := []string{}
	for _, r := range listOf(m, "spend_by_kind") {
		byKind = append(byKind, fmt.Sprintf("%v %s %v", r["kind_id"], r["total"], r["lines"]))
	}
	if strings.Join(byKind, "; ") != "hardware 74.2000 1" {
		t.Fatalf("spend by kind %v", byKind)
	}
	stats := listOf(f.read("/suppliers/stats", 200), "stats")
	if len(stats) != 1 || stats[0]["spend"] != "74.2" {
		t.Fatalf("stats %v", stats)
	}
}

// confirmedExpense is a confirmed $117 receipt of a $60 bolt line and a $40 expense line
// that names the bolt too, so the confirm gives it an offer and a price point.
func confirmedExpense(f *fixture) (bolt string, invoice map[string]any) {
	f.t.Helper()
	sid := supplier(f, "Acme")
	bolt = item(f, "hardware", "M3 bolt")
	invoice = draft(f, invoiceBody(sid, "lines", []any{
		map[string]any{"description": "M3 bolts", "quantity": 1, "unit_price": "60", "item_id": bolt},
		map[string]any{"description": "SFP+ adapter", "quantity": 1, "unit_price": "40", "kind": "expense", "item_id": bolt,
			"sku": "SFP-RJ45"},
	}))
	return bolt, confirmInvoice(f, id(invoice))
}

// A confirmed expense line becomes personal and back. Its amounts, its item and every other
// line stay as they were; the metrics leave it out while it is personal.
func TestAConfirmedExpenseLineBecomesPersonalAndBack(t *testing.T) {
	f := newFixture(t)
	_, invoice := confirmedExpense(f)
	lines := linesOf(invoice)
	expense := id(lines[1])
	if prices := listOf(metrics(f, wholeYear), "prices"); len(prices) != 1 || len(listOf(prices[0], "points")) != 2 {
		t.Fatalf("prices before %v", prices)
	}
	stock := stockCounts(f)

	got := lineKind(f, id(invoice), expense, "personal")
	after := linesOf(got)
	same(t, field(after, "kind"), "stock", "personal")
	same(t, field(after, "allocated_cost"), field(lines, "allocated_cost")...)
	if after[1]["item_id"] != lines[1]["item_id"] || after[1]["offer_id"] != lines[1]["offer_id"] || stockCounts(f) != stock {
		t.Fatalf("%v\n%s", after[1], stockCounts(f))
	}
	m := metrics(f, wholeYear)
	if spend := listOf(m, "spend"); spend[0]["total"] != fmt.Sprint(lines[0]["allocated_cost"]) {
		t.Fatalf("spend %v", spend)
	}
	if prices := listOf(m, "prices"); len(prices) != 1 || fmt.Sprint(field(listOf(prices[0], "points"), "price_per_unit")) != "[64.2000]" {
		t.Fatalf("the personal line's price point is in %v", prices)
	}

	back := lineKind(f, id(invoice), expense, "expense")
	same(t, field(linesOf(back), "kind"), "stock", "expense")
	if spend := listOf(metrics(f, wholeYear), "spend"); spend[0]["total"] != "117.0000" {
		t.Fatalf("spend %v", spend)
	}
}

// The kind change answers a line of that kind already with the invoice and no write; the
// same key and body answer the first change again, the key with another body is 422
// idempotency-key-reused.
func TestALineKindChangeRepeatsByItsKey(t *testing.T) {
	f := newFixture(t)
	_, invoice := confirmedExpense(f)
	params := p("invoice_id", id(invoice), "line_id", id(linesOf(invoice)[1]))
	key := newKey()
	first, err := f.tryKey("inventory.InvoiceLineKind", key, params, map[string]any{"kind": "personal"})
	if err != nil || first.Status != 200 {
		t.Fatalf("%v %d %s", err, first.Status, first.Body)
	}
	again, err := f.tryKey("inventory.InvoiceLineKind", key, params, map[string]any{"kind": "personal"})
	if err != nil || again.Status != 200 || string(again.Body) != string(first.Body) {
		t.Fatalf("%v %d %s", err, again.Status, again.Body)
	}
	other, err := f.tryKey("inventory.InvoiceLineKind", key, params, map[string]any{"kind": "expense"})
	if err != nil {
		t.Fatal(err)
	}
	var problem map[string]any
	if err := json.Unmarshal(other.Body, &problem); err != nil || other.Status != 422 ||
		problem["type"] != "https://scadbuddy.dev/problems/crud/idempotency-key-reused" {
		t.Fatalf("%d %s", other.Status, other.Body)
	}
	if got := lineKind(f, id(invoice), id(linesOf(invoice)[1]), "personal"); linesOf(got)[1]["kind"] != "personal" {
		t.Fatalf("%v", linesOf(got)[1])
	}
}

// Only a confirmed expense line with no links becomes personal: a stock line made stock, a
// linked line keeps its links, and a draft's lines take their kind in their own edit.
func TestALineKindChangeRefuses(t *testing.T) {
	f := newFixture(t)
	bolt, invoice := confirmedExpense(f)
	lines := linesOf(invoice)
	inv, stockLine, expense := id(invoice), id(lines[0]), id(lines[1])
	body := map[string]any{"kind": "personal"}

	got := f.refused("inventory.InvoiceLineKind", 409, "line_made_stock", p("invoice_id", inv, "line_id", stockLine), body)
	if got["kind"] != "stock" {
		t.Fatalf("%v", got)
	}
	setLinks(f, expense, to("item:"+bolt))
	got = f.refused("inventory.InvoiceLineKind", 409, "line_linked", p("invoice_id", inv, "line_id", expense), body)
	if got["links"] != float64(1) {
		t.Fatalf("%v", got)
	}
	setLinks(f, expense)
	f.refused("inventory.InvoiceLineKind", 422, "bad_input", p("invoice_id", inv, "line_id", expense), map[string]any{"kind": "stock"})
	f.refused("inventory.InvoiceLineKind", 404, "invoice_line_not_found", p("invoice_id", inv, "line_id", noID), body)
	f.refused("inventory.InvoiceLineKind", 404, "invoice_not_found", p("invoice_id", noID, "line_id", expense), body)

	d := draft(f, invoiceBody(supplier(f, "Micro Center"), "lines", []any{line("60", "", 1), personalLine("Putty", "40")}))
	f.refused("inventory.InvoiceLineKind", 409, "invoice_not_confirmed",
		p("invoice_id", id(d), "line_id", id(linesOf(d)[1])), map[string]any{"kind": "expense"})
	// A line of another invoice is not this invoice's.
	f.refused("inventory.InvoiceLineKind", 404, "invoice_line_not_found", p("invoice_id", inv, "line_id", id(linesOf(d)[0])), body)
}

// A personal line has no candidates.
func TestAPersonalLineHasNoCandidates(t *testing.T) {
	f := newFixture(t)
	sid, bolt, _ := shopWithPersonal(f)
	offer(f, sid, bolt, "PUTTY-1")
	// Its SKU names the bolt's offer and its description the bolt: a business line's
	// candidates would hold the bolt.
	line := personalLine("M3 bolt putty", "40")
	line["sku"] = "PUTTY-1"
	invoice := draft(f, invoiceBody(sid, "lines", []any{line},
		"subtotal", "40", "tax", "0", "shipping", "0", "total", "40"))
	c := candidatesOf(f, id(invoice))
	if len(c) != 1 || len(itemsOf(c[0])) != 0 || len(adoptOf(c[0])) != 0 {
		t.Fatalf("%v", c)
	}
}

// An amend's new personal line takes none of the shipping the confirmed lines do not hold:
// the amend's other new line takes it all.
func TestAnAmendsPersonalLineTakesNoShipping(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	bolt := item(f, "hardware", "M3 bolt")
	nut := item(f, "hardware", "M3 nut")
	invoice := untaxed(f, sid, map[string]any{"description": "M3 bolts", "quantity": 1, "unit_price": "60", "item_id": bolt})
	confirmInvoice(f, id(invoice))
	got := amend(f, id(invoice), map[string]any{"subtotal": "140", "tax": "0", "shipping": "10", "total": "150",
		"lines": []any{
			map[string]any{"description": "M3 nuts", "quantity": 1, "unit_price": "40", "item_id": nut},
			personalLine("Putty", "40"),
		}})
	same(t, field(linesOf(got), "allocated_cost"), "60.0000", "50.0000", "40.0000")
}

// An amend whose new lines are all personal has no new line to take the shipping the
// confirmed lines do not hold, and a personal line takes none while the invoice has a
// business line: 409 invoice_personal_shipping, and nothing changes. A respread puts that
// shipping on the confirmed business line.
func TestAnAmendOfOnlyPersonalLinesPutsNoShippingOnThem(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	bolt := item(f, "hardware", "M3 bolt")
	invoice := untaxed(f, sid, map[string]any{"description": "M3 bolts", "quantity": 1, "unit_price": "60", "item_id": bolt})
	confirmInvoice(f, id(invoice))
	body := map[string]any{"subtotal": "100", "tax": "0", "shipping": "10", "total": "110",
		"lines": []any{personalLine("Putty", "40")}}
	got := f.refused("inventory.InvoiceAmend", 409, "invoice_personal_shipping", p("invoice_id", id(invoice)), body)
	if got["shipping"] != "10.0000" {
		t.Fatalf("%v", got)
	}
	read := f.read("/invoices/"+id(invoice), 200)
	if read["total"] != "60.0000" || len(linesOf(read)) != 1 {
		t.Fatalf("%v", read)
	}
	body["respread"] = true
	got = amend(f, id(invoice), body)
	same(t, field(linesOf(got), "allocated_cost"), "70.0000", "40.0000")
}

// A line marked personal sets no price of its offer: the offer's newest price, its price
// history, the item's price history, the supplier's price sheet and costing's newest price
// all skip the line's invoice price point, and take it again once the line is an expense again.
func TestAPersonalLineSetsNoOfferPrice(t *testing.T) {
	f := newFixture(t)
	bolt, invoice := confirmedExpense(f)
	expense := linesOf(invoice)[1]
	o := str(expense["offer_id"])
	manual := id(price(f, o, "35", "2026-10-01"))
	invoicePoint := func() string {
		f.t.Helper()
		var pp string
		if err := f.pool.QueryRow(context.Background(), `SELECT id::text FROM offer_price_points WHERE invoice_line_id = $1::uuid`,
			id(expense)).Scan(&pp); err != nil {
			f.t.Fatal(err)
		}
		return pp
	}()
	check := func(newest string, history ...any) {
		f.t.Helper()
		if latest := f.read("/offers/"+o, 200)["latest_price"].(map[string]any); latest["id"] != newest {
			f.t.Fatalf("latest %v, want %s", latest, newest)
		}
		same(f.t, field(listOf(f.read("/offers/"+o+"/prices", 200), "prices"), "id"), history...)
		itemPoints := []any{}
		for _, pp := range listOf(f.read("/items/"+bolt+"/prices", 200), "prices") {
			if pp["offer_id"] == o {
				itemPoints = append(itemPoints, pp["id"])
			}
		}
		same(f.t, itemPoints, history...)
		sheet := []any{}
		for _, r := range listOf(f.read("/suppliers/"+str(invoice["supplier_id"])+"/price-sheet", 200), "rows") {
			if offer, _ := r["offer"].(map[string]any); offer["id"] == o {
				sheet = append(sheet, r["newest"].(map[string]any)["id"])
			}
		}
		same(f.t, sheet, newest)
		got, err := costing.NewestPrices(context.Background(), f.pool, []string{o})
		if err != nil || got[0] == nil || got[0].ID != newest {
			f.t.Fatalf("costing %+v %v, want %s", got[0], err, newest)
		}
	}
	check(invoicePoint, invoicePoint, manual)
	lineKind(f, id(invoice), id(expense), "personal")
	check(manual, manual)
	lineKind(f, id(invoice), id(expense), "expense")
	check(invoicePoint, invoicePoint, manual)
}
