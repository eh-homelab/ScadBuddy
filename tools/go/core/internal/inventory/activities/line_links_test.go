package activities

import (
	"context"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"
)

// An invoice line's links and the consumer rows they write (#9006, plan Task 11; spec §6.7
// "Links after confirm"): Review Focus 5, by name.

func setLinks(f *fixture, lineID string, links ...map[string]any) map[string]any {
	f.t.Helper()
	if links == nil {
		links = []map[string]any{}
	}
	return f.call("inventory.LineLinkSet", 200, p("line_id", lineID), map[string]any{"links": links})
}

func to(entity string, share ...string) map[string]any {
	l := map[string]any{"entity": entity}
	if len(share) > 0 {
		l["share"] = share[0]
	}
	return l
}

func printer(f *fixture, serial string) string {
	f.t.Helper()
	var id string
	if err := f.pool.QueryRow(context.Background(), `INSERT INTO printers (id, serial, name) VALUES (md5($1)::uuid, $1, $1)
		RETURNING id::text`, serial).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

// order makes an order of status in USD with one item, and gives both ids.
func order(f *fixture, id, status string) (string, string) {
	f.t.Helper()
	exec(f, `INSERT INTO customers (id, display_name) VALUES ('c1', 'Ada') ON CONFLICT DO NOTHING`)
	exec(f, `INSERT INTO orders (id, number, customer_id, status, currency, created_by)
		VALUES ($1, 'SB-'||$1, 'c1', $2, 'USD', '{"kind":"browser"}')`, id, status)
	exec(f, `INSERT INTO order_items (id, order_id, position, quantity, title, status, kind)
		VALUES ($1, $2, 0, 1, 'Box', 'quoted', 'custom')`, id+"-1", id)
	return id, id + "-1"
}

// expenseLine is a confirmed invoice of one expense line of 10.00, and its line's id.
func expenseLine(f *fixture, description string) string {
	f.t.Helper()
	invoice := untaxed(f, supplier(f, "Acme"),
		map[string]any{"description": description, "quantity": 1, "unit_price": "10", "kind": "expense"})
	return id(linesOf(confirmInvoice(f, id(invoice)))[0])
}

// maintenance is each maintenance event by printer: its task, consumables and source.
func maintenance(f *fixture) map[string]string {
	f.t.Helper()
	out := map[string]string{}
	for _, r := range jsonRows(f, `SELECT jsonb_build_object('printer', printer::text, 'task', task,
		'consumables', consumables::text, 'source', source, 'performed_at', performed_at::date::text)
		FROM printer_maintenance_events`) {
		out[str(r["printer"])] = fmt.Sprintf("%s %s %s %s", r["task"], r["consumables"], r["source"], r["performed_at"])
	}
	return out
}

// costEntries is each order cost entry: its order, item, kind, amount and source.
func costEntries(f *fixture) []string {
	f.t.Helper()
	out := []string{}
	for _, r := range jsonRows(f, `SELECT jsonb_build_object('e', order_id || ' ' || coalesce(order_item_id, '-') || ' ' ||
		kind || ' ' || amount_minor || ' ' || source) FROM order_cost_entries ORDER BY created_at, id`) {
		out = append(out, str(r["e"]))
	}
	return out
}

// Moving an expense line's link from printer A to printer B deletes A's maintenance row and
// writes B's, in one write; the link names the row it wrote.
func TestALinkMoveReplacesTheConsumerRow(t *testing.T) {
	f := newFixture(t)
	a, b := printer(f, "A"), printer(f, "B")
	line := expenseLine(f, "Hotend repair")
	got := setLinks(f, line, to("printer:"+a))
	links := listOf(got, "links")
	if len(links) != 1 || links[0]["entity"] != "printer:"+a || links[0]["maintenance_event_id"] == nil {
		t.Fatalf("%v", got)
	}
	want := "Hotend repair 10.0000 invoice_line:" + line + " 2026-11-01"
	if m := maintenance(f); len(m) != 1 || m[a] != want {
		t.Fatalf("%v", m)
	}
	setLinks(f, line, to("printer:"+b))
	if m := maintenance(f); len(m) != 1 || m[b] != want {
		t.Fatalf("after the move %v", m)
	}
	read := listOf(f.read("/invoice-lines/"+line+"/links", 200), "links")
	if len(read) != 1 || read[0]["entity"] != "printer:"+b {
		t.Fatalf("%v", read)
	}
	// The line's invoice, in one read, holds the line.
	held := f.read("/invoice-lines/"+line+"/invoice", 200)
	if lines := listOf(held, "lines"); len(lines) != 1 || lines[0]["id"] != line {
		t.Fatalf("%v", held)
	}
	if missing := f.read("/invoice-lines/00000000-0000-4000-8000-0000000000ff/invoice", 404); missing["code"] != "invoice_line_not_found" {
		t.Fatalf("%v", missing)
	}
	bought := listOf(f.read("/entities/"+url.PathEscape("printer:"+b)+"/invoice-lines", 200), "lines")
	if len(bought) != 1 || bought[0]["line_id"] != line || bought[0]["description"] != "Hotend repair" {
		t.Fatalf("%v", bought)
	}
	if none := listOf(f.read("/entities/"+url.PathEscape("printer:"+a)+"/invoice-lines", 200), "lines"); len(none) != 0 {
		t.Fatalf("%v", none)
	}
	// A unit that is a printer reaches its printer; an order item writes an order cost entry.
	unit := id(listOf(f.call("inventory.ReceiveUnits", 201, p("item_id", item(f, "tool", "H2C")), map[string]any{"count": 1}), "units")[0])
	exec(f, `UPDATE stock_units SET printer_id = $2::uuid WHERE id = $1::uuid`, unit, a)
	o, oi := order(f, "o1", "accepted")
	setLinks(f, line, to("unit:"+unit), to("order_item:"+oi))
	if m := maintenance(f); len(m) != 1 || m[a] != "Hotend repair 5.0000 invoice_line:"+line+" 2026-11-01" {
		t.Fatalf("%v", m)
	}
	if e := costEntries(f); len(e) != 1 || e[0] != fmt.Sprintf("%s %s material 500 invoice_line:%s", o, oi, line) {
		t.Fatalf("%v", e)
	}
	setLinks(f, line)
	if m, e := maintenance(f), costEntries(f); len(m) != 0 || len(e) != 0 {
		t.Fatalf("%v %v", m, e)
	}
}

// Links on a stock or asset line are references: no consumer row. Links on a draft's
// expense line wait for its confirm, which writes them.
func TestAStockLineLinkWritesNoConsumer(t *testing.T) {
	f := newFixture(t)
	a := printer(f, "A")
	invoice := untaxed(f, supplier(f, "Acme"),
		map[string]any{"description": "Scraper", "quantity": 1, "unit_price": "10", "item_id": item(f, "tool", "Scraper")},
		map[string]any{"description": "Belt service", "quantity": 1, "unit_price": "10", "kind": "expense"})
	lines := linesOf(confirmInvoice(f, id(invoice)))
	got := listOf(setLinks(f, id(lines[0]), to("printer:"+a)), "links")
	if len(got) != 1 || got[0]["maintenance_event_id"] != nil || len(maintenance(f)) != 0 {
		t.Fatalf("%v %v", got, maintenance(f))
	}
	pending := untaxed(f, supplier(f, "Other"),
		map[string]any{"description": "Nozzle swap", "quantity": 1, "unit_price": "10", "kind": "expense"})
	setLinks(f, id(linesOf(pending)[0]), to("printer:"+a))
	if len(maintenance(f)) != 0 {
		t.Fatalf("a draft's link wrote %v", maintenance(f))
	}
	confirmInvoice(f, id(pending))
	if m := maintenance(f); m[a] != "Nozzle swap 10.0000 invoice_line:"+id(linesOf(pending)[0])+" 2026-11-01" {
		t.Fatalf("%v", m)
	}
}

// Shares default to equal, by the largest remainder at four places; given shares weigh the
// line's cost.
func TestSharesSplitTheLine(t *testing.T) {
	f := newFixture(t)
	a, b, c := printer(f, "A"), printer(f, "B"), printer(f, "C")
	line := expenseLine(f, "Enclosure fan")
	shares := func() string {
		m := map[string]string{}
		for _, r := range jsonRows(f, `SELECT jsonb_build_object('p', printer::text, 'c', consumables::text)
			FROM printer_maintenance_events`) {
			m[str(r["p"])] = str(r["c"])
		}
		return fmt.Sprint(m[a], " ", m[b], " ", m[c])
	}
	setLinks(f, line, to("printer:"+a), to("printer:"+b), to("printer:"+c))
	if got := shares(); got != "3.3334 3.3333 3.3333" {
		t.Fatalf("%s", got)
	}
	setLinks(f, line, to("printer:"+a, "1"), to("printer:"+b, "1"), to("printer:"+c, "2"))
	if got := shares(); got != "2.5000 2.5000 5.0000" {
		t.Fatalf("%s", got)
	}
	f.refused("inventory.LineLinkSet", 422, "bad_input", p("line_id", line), map[string]any{"links": []any{
		to("printer:"+a, "1"), to("printer:" + b)}})
	f.refused("inventory.LineLinkSet", 422, "bad_input", p("line_id", line), map[string]any{"links": []any{
		to("printer:" + a), to("printer:" + a)}})
	f.refused("inventory.LineLinkSet", 404, "invoice_line_not_found", p("line_id", noID), map[string]any{"links": []any{}})
}

// A closed order's cost entry is still replaced, and its activity log says so.
func TestAClosedOrdersEntryIsReplacedAndLogged(t *testing.T) {
	f := newFixture(t)
	o, oi := order(f, "o9", "closed")
	line := expenseLine(f, "Magnets for the order")
	setLinks(f, line, to("order:"+o))
	if e := costEntries(f); len(e) != 1 || e[0] != fmt.Sprintf("%s - material 1000 invoice_line:%s", o, line) {
		t.Fatalf("%v", e)
	}
	setLinks(f, line, to("order_item:"+oi))
	if e := costEntries(f); len(e) != 1 || e[0] != fmt.Sprintf("%s %s material 1000 invoice_line:%s", o, oi, line) {
		t.Fatalf("%v", e)
	}
	logged := jsonRows(f, `SELECT jsonb_build_object('kind', kind, 'detail', detail) FROM order_events
		WHERE order_id = $1 ORDER BY id`, o)
	if len(logged) != 2 {
		t.Fatalf("%v", logged)
	}
	for i, wantBefore := range []any{nil, float64(1000)} {
		d := logged[i]["detail"].(map[string]any)
		if logged[i]["kind"] != "cost_entry.replaced" || d["before_minor"] != wantBefore || d["source"] != "invoice_line:"+line {
			t.Fatalf("%v", logged[i])
		}
	}
	// An open order's change is not logged.
	open, _ := order(f, "o10", "accepted")
	setLinks(f, line, to("order:"+open))
	if n := countRows(t, f, `SELECT count(*) FROM order_events WHERE order_id = 'o10'`); n != 0 {
		t.Fatalf("%d", n)
	}
	// Two links that reach one order or one printer are refused.
	f.refused("inventory.LineLinkSet", 422, "link_consumer_twice", p("line_id", line), map[string]any{"links": []any{
		to("order:" + o), to("order_item:" + oi)}})
}

// A link outlives the order or printer it names (the entity stays for the link): the
// confirm writes no consumer row for it and answers, not a 500.
func TestALinkToADeletedOrderOrPrinterIsNoTarget(t *testing.T) {
	f := newFixture(t)
	a := printer(f, "Gone")
	o, oi := order(f, "o5", "accepted")
	pending := untaxed(f, supplier(f, "Acme"),
		map[string]any{"description": "Hotend", "quantity": 1, "unit_price": "10", "kind": "expense"},
		map[string]any{"description": "Magnets", "quantity": 1, "unit_price": "10", "kind": "expense"})
	lines := linesOf(pending)
	setLinks(f, id(lines[0]), to("printer:"+a))
	setLinks(f, id(lines[1]), to("order:"+o))
	exec(f, `DELETE FROM order_items WHERE id = $1`, oi)
	exec(f, `DELETE FROM orders WHERE id = $1`, o)
	exec(f, `DELETE FROM printers WHERE id = $1::uuid`, a)
	confirmInvoice(f, id(pending))
	if m, e := maintenance(f), costEntries(f); len(m) != 0 || len(e) != 0 {
		t.Fatalf("%v %v", m, e)
	}
}

// A link change takes the orders' locks first, as Python's purchase record does: while a
// purchase write holds the order, the link change waits and has deleted nothing, so the
// purchase can still name the line's entry; the change then finishes and tells the order.
func TestALinkChangeWaitsForTheOrdersLock(t *testing.T) {
	f := newFixture(t)
	o, oi := order(f, "o7", "accepted")
	line := expenseLine(f, "Magnets")
	setLinks(f, line, to("order:"+o))
	var entry string
	if err := f.pool.QueryRow(context.Background(), `SELECT id FROM order_cost_entries WHERE order_id = $1`, o).
		Scan(&entry); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	holder, err := f.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = holder.Rollback(ctx) }()
	if _, err := holder.Exec(ctx, `SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, o); err != nil {
		t.Fatal(err)
	}
	type result struct {
		status int
		err    error
	}
	done := make(chan result, 1)
	go func() {
		answer, err := f.try("inventory.LineLinkSet", p("line_id", line), map[string]any{"links": []any{to("order_item:" + oi)}})
		done <- result{answer.Status, err}
	}()
	time.Sleep(time.Second)
	if _, err := holder.Exec(ctx, `SET LOCAL lock_timeout = '3s'`); err != nil {
		t.Fatal(err)
	}
	if _, err := holder.Exec(ctx, `UPDATE order_cost_entries SET amount_minor = amount_minor WHERE id = $1`, entry); err != nil {
		t.Fatalf("the link change touched the order's entry before its lock: %v", err)
	}
	if err := holder.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if r := <-done; r.err != nil || r.status != 200 {
		t.Fatalf("%+v", r)
	}
	if e := costEntries(f); len(e) != 1 || e[0] != fmt.Sprintf("%s %s material 1000 invoice_line:%s", o, oi, line) {
		t.Fatalf("%v", e)
	}
	var told int
	if err := f.pool.QueryRow(ctx, `SELECT count(*) FROM events WHERE kind = 'order.changed' AND payload->>'order_id' = $1`, o).
		Scan(&told); err != nil || told < 2 {
		t.Fatalf("order.changed events %d %v", told, err)
	}
}

// A storefront cart not yet submitted takes no cost from a line, as Python's cost entry
// refuses it (check_submitted).
func TestALinkToAStorefrontCartIsRefused(t *testing.T) {
	f := newFixture(t)
	o, _ := order(f, "o8", "draft")
	exec(f, `UPDATE orders SET source = 'storefront', submitted_at = NULL WHERE id = $1`, o)
	line := expenseLine(f, "Magnets")
	f.refused("inventory.LineLinkSet", 409, "link_order_not_submitted", p("line_id", line),
		map[string]any{"links": []any{to("order:" + o)}})
}

// A purchase recorded from a line names the line's entry on its order. When the line's link
// moves to another order, that purchase names no entry; when it moves back, the new entry.
func TestARecordedPurchaseFollowsItsLinesEntry(t *testing.T) {
	f := newFixture(t)
	a, ai := order(f, "oa", "accepted")
	b, _ := order(f, "ob", "accepted")
	line := expenseLine(f, "Magnets")
	setLinks(f, line, to("order:"+a))
	entryOf := func(order string) string {
		var id string
		if err := f.pool.QueryRow(context.Background(), `SELECT id FROM order_cost_entries WHERE order_id = $1`, order).
			Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	exec(f, `INSERT INTO order_item_sources (id, order_id, item_id, position, kind, purpose, url, link_type, status,
		invoice_line_id, cost_entry_id) VALUES ('s1', $1, $2, 0, 'link', 'purchase', 'https://shop.test/m', 'manual',
		'recorded', $3::uuid, $4)`, a, ai, line, entryOf(a))
	named := func() *string {
		var id *string
		if err := f.pool.QueryRow(context.Background(), `SELECT cost_entry_id FROM order_item_sources WHERE id = 's1'`).
			Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	setLinks(f, line, to("order:"+b))
	if got := named(); got != nil {
		t.Fatalf("the purchase still names %s", *got)
	}
	setLinks(f, line, to("order:"+a))
	if got, want := named(), entryOf(a); got == nil || *got != want {
		t.Fatalf("%v, want %s", got, want)
	}
}

// An amend that re-spreads the shipping over the lines writes an expense line's consumer rows
// again at its new cost.
func TestARespreadRewritesAnExpenseLinesConsumers(t *testing.T) {
	f := newFixture(t)
	a := printer(f, "A")
	line := expenseLine(f, "Hotend repair")
	invoice := str(jsonRows(f, `SELECT jsonb_build_object('id', invoice_id::text) FROM invoice_lines WHERE id = $1::uuid`, line)[0]["id"])
	setLinks(f, line, to("printer:"+a))
	f.call("inventory.InvoiceAmend", 200, p("invoice_id", invoice), map[string]any{
		"subtotal": "10", "tax": "0", "shipping": "10", "total": "20", "lines": []any{}, "respread": true})
	if m := maintenance(f); m[a] != "Hotend repair 20.0000 invoice_line:"+line+" 2026-11-01" {
		t.Fatalf("%v", m)
	}
}

// A link change does not wait for a purchase record's foreign-key lock on its line (FOR KEY
// SHARE): it locks the line FOR NO KEY UPDATE, so the two take no locks in opposite orders.
func TestALinkChangeDoesNotWaitForTheLinesKeyShare(t *testing.T) {
	f := newFixture(t)
	a := printer(f, "A")
	line := expenseLine(f, "Hotend repair")
	ctx := context.Background()
	holder, err := f.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = holder.Rollback(ctx) }()
	if _, err := holder.Exec(ctx, `SELECT 1 FROM invoice_lines WHERE id = $1::uuid FOR KEY SHARE`, line); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		answer, err := f.try("inventory.LineLinkSet", p("line_id", line), map[string]any{"links": []any{to("printer:" + a)}})
		if err == nil && answer.Status != 200 {
			err = fmt.Errorf("%d %s", answer.Status, answer.Body)
		}
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the link change waited for the line's key share")
	}
}

// The batch read (#9222) answers each line's invoice in the order asked, a null invoice for
// a line that no invoice holds, and one entry for an id asked twice. Each invoice is the one
// the single read answers.
func TestTheBatchReadAnswersEachLinesInvoice(t *testing.T) {
	f := newFixture(t)
	first := untaxed(f, supplier(f, "Acme"),
		map[string]any{"description": "Nozzle", "quantity": 1, "unit_price": "10", "kind": "expense"},
		map[string]any{"description": "Plate", "quantity": 1, "unit_price": "20", "kind": "expense"})
	second := untaxed(f, supplier(f, "Bolt"),
		map[string]any{"description": "Belt", "quantity": 1, "unit_price": "5", "kind": "expense"})
	a, b := id(linesOf(first)[0]), id(linesOf(first)[1])
	c := id(linesOf(second)[0])
	gone := "00000000-0000-4000-8000-0000000000ff"
	got := listOf(f.read("/invoice-lines/invoices?ids="+c+"&ids="+gone+"&ids="+a+"&ids="+strings.ToUpper(b)+"&ids="+c, 200), "lines")
	want := []struct{ line, invoice string }{{c, id(second)}, {gone, ""}, {a, id(first)}, {b, id(first)}}
	if len(got) != len(want) {
		t.Fatalf("%v", got)
	}
	for i, w := range want {
		if got[i]["line_id"] != w.line {
			t.Fatalf("entry %d: %v, want line %s", i, got[i], w.line)
		}
		if w.invoice == "" {
			if got[i]["invoice"] != nil {
				t.Fatalf("entry %d: %v, want no invoice", i, got[i])
			}
			continue
		}
		invoice, _ := got[i]["invoice"].(map[string]any)
		single := f.read("/invoice-lines/"+w.line+"/invoice", 200)
		if id(invoice) != w.invoice || fmt.Sprint(invoice) != fmt.Sprint(single) {
			t.Fatalf("entry %d: %v, want the single read's %v", i, invoice, single)
		}
	}
}

// A refused link change changes nothing: an order in another currency than the invoice, or a bad
// share, leaves the line's links and the cost its order holds, though the write drops them first.
func TestARefusedLinkChangeKeepsTheOrdersCost(t *testing.T) {
	f := newFixture(t)
	usd, _ := order(f, "o1", "accepted")
	eur, _ := order(f, "o2", "accepted")
	exec(f, `UPDATE orders SET currency = 'EUR' WHERE id = $1`, eur)
	line := expenseLine(f, "Magnets")
	setLinks(f, line, to("order:"+usd))
	before := costEntries(f)
	if len(before) != 1 || !strings.HasPrefix(before[0], "o1 ") || !strings.Contains(before[0], " 1000 ") {
		t.Fatalf("%v", before)
	}
	many := []any{}
	for i := range 101 {
		many = append(many, to("printer:"+printer(f, fmt.Sprint("P", i))))
	}
	for _, c := range []struct {
		what, code string
		status     int
		links      []any
	}{
		{"another currency", "link_currency", 409, []any{to("order:" + eur)}},
		{"one good and one in another currency", "link_currency", 409, []any{to("order:" + usd), to("order:" + eur)}},
		{"a share of none", "bad_input", 422, []any{to("order:"+usd, "0")}},
		{"a share below zero", "bad_input", 422, []any{to("order:"+usd, "-1")}},
		{"a share of 7 places", "bad_input", 422, []any{to("order:"+usd, "0.0000001")}},
		{"too many links", "bad_input", 422, many},
	} {
		t.Run(c.what, func(t *testing.T) {
			f.refused("inventory.LineLinkSet", c.status, c.code, p("line_id", line), map[string]any{"links": c.links})
			if now := costEntries(f); !slices.Equal(now, before) {
				t.Errorf("the entries were %v and are %v", before, now)
			}
			if links := listOf(f.read("/invoice-lines/"+line+"/links", 200), "links"); len(links) != 1 || links[0]["entity"] != "order:"+usd {
				t.Errorf("links %v", links)
			}
		})
	}
}
