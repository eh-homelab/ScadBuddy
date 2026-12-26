package activities

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
)

// The amend of a confirmed invoice and the back-fill's review (#9006, plan Task 10;
// spec §6.7 "Amending a confirmed invoice"): Review Focus 4, by name.

func amend(f *fixture, invoiceID string, body map[string]any) map[string]any {
	f.t.Helper()
	return f.call("inventory.InvoiceAmend", 200, p("invoice_id", invoiceID), body)
}

// microCenter is the Micro Center case of §6.7, cut down: $171.12 of filament confirmed on
// its own (two spools at 79.96, 11.20 tax), and the item of the H2C that the amend adds.
func microCenter(f *fixture) (invoiceID, h2c string) {
	f.t.Helper()
	sid := supplier(f, "Micro Center")
	white := spoolType(f, "PLA-WHT", "White", 1000)
	h2c = item(f, "tool", "Bambu H2C")
	invoice := draft(f, invoiceBody(sid, "subtotal", "159.92", "tax", "11.20", "shipping", "0", "total", "171.12",
		"note", "Not filament: the H2C and its plan are in the receipt",
		"lines", []any{map[string]any{"description": "PLA Basic white", "quantity": 2, "unit_price": "79.96", "item_id": white}}))
	confirmInvoice(f, id(invoice))
	return id(invoice), h2c
}

func h2cLine(h2c string) map[string]any {
	return map[string]any{"description": "Bambu H2C", "quantity": 1, "unit_price": "4000", "item_id": h2c}
}

// costPerKgs is the cost per kg of each spool of the invoice, by number.
func costPerKgs(f *fixture, invoiceID string) []any {
	f.t.Helper()
	out := []any{}
	for _, s := range spoolRows(f, invoiceID) {
		out = append(out, s["cost_per_kg"])
	}
	return out
}

// Adding a $4,000 H2C line with the full header does not move the filament line's
// allocated cost or its spools' cost per kg: only the tax and shipping that no line holds
// are spread, over the new line, and the new line receives its unit.
func TestAnAmendLeavesConfirmedLinesAlone(t *testing.T) {
	f := newFixture(t)
	invoice, h2c := microCenter(f)
	before := costPerKgs(f, invoice)
	same(t, before, "85.5600", "85.5600")
	got := amend(f, invoice, map[string]any{"subtotal": "4159.92", "tax": "291.20", "shipping": "25", "total": "4476.12",
		"lines": []any{h2cLine(h2c)}})
	lines := linesOf(got)
	same(t, field(lines, "allocated_cost"), "171.1200", "4305.0000")
	same(t, field(lines, "line_tax"), "11.2000", "280.0000")
	if got["status"] != "confirmed" || got["total"] != "4476.1200" || got["reconciles"] != true {
		t.Fatalf("%v", got)
	}
	if fmt.Sprint(got["changed"]) != "[]" {
		t.Fatalf("changed %v", got["changed"])
	}
	allocations := listOf(got, "allocations")
	if len(allocations) != 2 || allocations[0]["old"] != "171.1200" || allocations[0]["new"] != "171.1200" ||
		allocations[1]["old"] != nil || allocations[1]["new"] != "4305.0000" {
		t.Fatalf("%v", allocations)
	}
	same(t, costPerKgs(f, invoice), before...)
	made := madeOf(lines[1])
	if len(made) != 1 || unitOf(f, id(made[0]))["cost_minor"] != "430500" {
		t.Fatalf("%v", made)
	}
	if lines[1]["offer_id"] == nil {
		t.Fatalf("the new line has no offer: %v", lines[1])
	}
}

// "Re-spread over all lines" re-allocates every line, gives each changed lot, unit and
// spool its new cost, and lists them for "Re-cost past uses".
func TestReSpreadReportsWhatChanged(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	white := spoolType(f, "PLA-WHT", "White", 1000)
	ream := item(f, "general_consumable", "A4 ream")
	h2c := item(f, "tool", "Bambu H2C")
	invoice := untaxed(f, sid,
		map[string]any{"description": "PLA white", "quantity": 2, "unit_price": "79.96", "item_id": white},
		map[string]any{"description": "Copy paper", "quantity": 5, "unit_price": "4", "item_id": ream, "pack_size": "500"})
	confirmInvoice(f, id(invoice))
	key := newKey()
	answer, err := f.tryKey("inventory.InvoiceAmend", key, p("invoice_id", id(invoice)), map[string]any{
		"subtotal": "4179.92", "tax": "0", "shipping": "100", "total": "4279.92", "lines": []any{h2cLine(h2c)}, "respread": true})
	if err != nil || answer.Status != 200 {
		t.Fatalf("%v %d %s", err, answer.Status, answer.Body)
	}
	got := f.read("/invoices/"+id(invoice), 200)
	same(t, field(linesOf(got), "allocated_cost"), "163.7459", "20.4785", "4095.6956")
	same(t, costPerKgs(f, id(invoice)), "81.8730", "81.8730")
	var body map[string]any
	if err := json.Unmarshal(answer.Body, &body); err != nil {
		t.Fatal(err)
	}
	kinds := map[string]int{}
	for _, c := range listOf(body, "changed") {
		kinds[str(c["kind"])]++
		switch c["kind"] {
		case "lot":
			if c["old_unit_cost"] != "0.8" || c["new_unit_cost"] != "0.81914" {
				t.Fatalf("%v", c)
			}
		case "unit":
			if c["old_unit_cost"] != "7996" || c["new_unit_cost"] != "8187.295" {
				t.Fatalf("%v", c)
			}
		case "spool":
			if c["old_unit_cost"] != "79.9600" || c["new_unit_cost"] != "81.8730" {
				t.Fatalf("%v", c)
			}
		}
	}
	if fmt.Sprint(kinds) != "map[lot:1 spool:2 unit:2]" {
		t.Fatalf("%v", body["changed"])
	}
	for _, s := range spoolRows(f, id(invoice)) {
		edited := events(f, id(s), "edited")
		if len(edited) != 1 || edited[0]["ref_kind"] != "invoice_amend" || edited[0]["ref_id"] != key {
			t.Fatalf("%v", edited)
		}
	}
	var points []string
	for _, r := range jsonRows(f, `SELECT jsonb_build_object('price', price::text) FROM offer_price_points ORDER BY price`) {
		points = append(points, str(r["price"]))
	}
	if !slices.Equal(points, []string{"4.0000", "79.9600", "4000.0000"}) {
		t.Fatalf("a re-spread keeps the price points of the prices paid: %v", points)
	}
}

// A spool whose cost_per_kg was rounded half up holds 10.7001 for a 2 kg spool at
// 21.4001 (10.70005 per kg), where half to even gives 10.7000. That is still the cost the
// line gave, not a person's own, so a re-spread changes it.
func TestARespreadRecostsASpoolStoredHalfUp(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	white := spoolType(f, "PLA-WHT", "White", 2000)
	ream := item(f, "general_consumable", "A4 ream")
	invoice := draft(f, invoiceBody(sid, "subtotal", "21.4001", "shipping", "0", "tax", "0", "total", "21.4001",
		"lines", []any{map[string]any{"description": "PLA white", "quantity": 1, "unit_price": "21.4001", "item_id": white}}))
	confirmInvoice(f, id(invoice))
	same(t, costPerKgs(f, id(invoice)), "10.7000")
	if _, err := f.pool.Exec(context.Background(), `UPDATE filament_spools SET cost_per_kg = 10.7001
		WHERE invoice_line_id IN (SELECT id FROM invoice_lines WHERE invoice_id = $1::uuid)`, id(invoice)); err != nil {
		t.Fatal(err)
	}
	got := amend(f, id(invoice), map[string]any{"subtotal": "41.4001", "tax": "0", "shipping": "10", "total": "51.4001",
		"lines":    []any{map[string]any{"description": "Copy paper", "quantity": 5, "unit_price": "4", "item_id": ream, "pack_size": "500"}},
		"respread": true})
	var spool map[string]any
	for _, c := range listOf(got, "changed") {
		if c["kind"] == "spool" {
			spool = c
		}
	}
	if spool == nil || spool["old_unit_cost"] != "10.7001" {
		t.Fatalf("the spool was not re-costed: %v", got["changed"])
	}
	same(t, costPerKgs(f, id(invoice)), spool["new_unit_cost"])
}

// An amend whose header does not reconcile with the lines is refused, and nothing is
// written; so is an amend of a draft.
func TestAnAmendThatDoesNotReconcileIsRefused(t *testing.T) {
	f := newFixture(t)
	invoice, h2c := microCenter(f)
	before := stockCounts(f)
	got := f.refused("inventory.InvoiceAmend", 409, "invoice_not_reconciled", p("invoice_id", invoice), map[string]any{
		"subtotal": "4159.92", "tax": "291.20", "shipping": "25", "total": "4477.12", "lines": []any{h2cLine(h2c)}})
	if got["difference"] != "1.0000" {
		t.Fatalf("%v", got)
	}
	// Shipping that no new line can hold does not reconcile either.
	f.refused("inventory.InvoiceAmend", 409, "invoice_not_reconciled", p("invoice_id", invoice), map[string]any{
		"subtotal": "159.92", "tax": "11.20", "shipping": "5", "total": "176.12"})
	if after := stockCounts(f); after != before {
		t.Fatalf("%s\n%s", before, after)
	}
	read := f.read("/invoices/"+invoice, 200)
	if read["total"] != "171.1200" || len(linesOf(read)) != 1 {
		t.Fatalf("%v", read)
	}
	other := draft(f, invoiceBody(supplier(f, "Acme")))
	f.refused("inventory.InvoiceAmend", 409, "invoice_not_confirmed", p("invoice_id", id(other)), map[string]any{
		"subtotal": "100", "tax": "7", "shipping": "10", "total": "117"})
	f.refused("inventory.InvoiceAmend", 404, "invoice_not_found", p("invoice_id", noID), map[string]any{
		"subtotal": "1", "tax": "0", "shipping": "0", "total": "1"})
}

// #9175: a respread updates every line. A confirmed line that adopts more than it received
// refuses that update, and the answer names the line, not invoice_out_of_range.
func TestARespreadNamesALineThatAdoptsMoreThanItReceived(t *testing.T) {
	f := newFixture(t)
	invoice, _ := microCenter(f)
	line := id(linesOf(f.read("/invoices/"+invoice, 200))[0])
	overAdopt(f, line)
	got := f.refused("inventory.InvoiceAmend", 409, "invoice_line_over_adopted", p("invoice_id", invoice), map[string]any{
		"subtotal": "159.92", "tax": "11.20", "shipping": "0", "total": "171.12", "respread": true})
	if got["line_id"] != line || !strings.Contains(str(got["detail"]), line) {
		t.Fatalf("%v", got)
	}
}

// The back-fill's review lists the confirmed invoices whose header subtotal or tax is off
// the lines by more than the tolerance, or whose note starts "Not filament:". A draft and
// a confirmed invoice that matches its lines are not listed; an amend takes one off.
func TestTheReviewListsTheNotFilamentInvoices(t *testing.T) {
	f := newFixture(t)
	noted, h2c := microCenter(f)
	sid := supplier(f, "Acme")
	white := spoolType(f, "PLA-BLK", "Black", 1000)
	fine := untaxed(f, sid, map[string]any{"description": "PLA", "quantity": 1, "unit_price": "20", "item_id": white})
	confirmInvoice(f, id(fine))
	off := untaxed(f, sid, map[string]any{"description": "PLA", "quantity": 1, "unit_price": "20", "item_id": white})
	confirmInvoice(f, id(off))
	exec(f, `UPDATE invoices SET subtotal = 520, total = 520, note = 'the rest is a laser' WHERE id = $1::uuid`, id(off))
	draft(f, invoiceBody(sid, "note", "Not filament: still a draft"))
	review := func() []string {
		ids := []string{}
		for _, i := range listOf(f.read("/invoices/review", 200), "invoices") {
			ids = append(ids, id(i))
		}
		slices.Sort(ids)
		return ids
	}
	want := []string{noted, id(off)}
	slices.Sort(want)
	if got := review(); !slices.Equal(got, want) {
		t.Fatalf("review %v, want %v", got, want)
	}
	amend(f, noted, map[string]any{"subtotal": "4159.92", "tax": "291.20", "shipping": "25", "total": "4476.12",
		"lines": []any{h2cLine(h2c)}})
	exec(f, `UPDATE invoices SET note = 'Amended with the H2C' WHERE id = $1::uuid`, noted)
	if got := review(); !slices.Equal(got, []string{id(off)}) {
		t.Fatalf("after the amend %v", got)
	}
}

// -- $0 lines an amend adds or changes (#9301) ---------------------------------------------

// giftAmend is the amend of the Micro Center invoice that adds a free spool of the gift
// type and a free ream, with zero the values of its $0 lines.
func giftAmend(gift, ream string, zero ...map[string]any) map[string]any {
	return map[string]any{"subtotal": "159.92", "tax": "11.20", "shipping": "0", "total": "171.12",
		"lines": []any{
			map[string]any{"description": "PLA gold sample", "quantity": 1, "unit_price": "0", "item_id": gift},
			map[string]any{"description": "Free paper", "quantity": 1, "unit_price": "0", "item_id": ream, "pack_size": "500"}},
		"zero_cost": zero}
}

// A $0 line an amend adds needs its values as a confirm's does: without them 409
// zero_cost_line_needs_value names it, and nothing is written. An entry for a confirmed line
// the amend does not change is 422 bad_input.
func TestAnAmendedZeroCostLineNeedsItsValues(t *testing.T) {
	f := newFixture(t)
	invoice, _ := microCenter(f)
	gift := spoolType(f, "PLA-GLD", "Gold", 500)
	ream := item(f, "general_consumable", "A4 ream")
	before := stockCounts(f)
	got := f.refused("inventory.InvoiceAmend", 409, "zero_cost_line_needs_value", p("invoice_id", invoice),
		giftAmend(gift, ream))
	if fmt.Sprint(got["positions"]) != "[2 3]" || fmt.Sprint(got["type_cost_positions"]) != "[2]" {
		t.Fatalf("%v", got)
	}
	got = f.refused("inventory.InvoiceAmend", 422, "bad_input", p("invoice_id", invoice),
		giftAmend(gift, ream, zeroCost(1, 100, ""), zeroCost(2, 1250, "25"), zeroCost(3, 499, "")))
	if fmt.Sprint(got["positions"]) != "[1]" {
		t.Fatalf("%v", got)
	}
	if after := stockCounts(f); after != before {
		t.Fatalf("%s\n%s", before, after)
	}
	if read := f.read("/invoices/"+invoice, 200); len(linesOf(read)) != 1 {
		t.Fatalf("%v", read)
	}
}

// With its values an added $0 line's price point is the offer value, its type takes the cost
// per kg and names the price book row of its identity, and its stock keeps cost 0. No price
// book row is written.
func TestAnAmendedZeroCostLineTakesItsValues(t *testing.T) {
	f := newFixture(t)
	invoice, _ := microCenter(f)
	gift := spoolType(f, "PLA-GLD", "Gold", 500)
	book := bookRow(f, "PLA PLA-GLD", "#FF0000")
	ream := item(f, "general_consumable", "A4 ream")
	lines := linesOf(amend(f, invoice, giftAmend(gift, ream, zeroCost(2, 1250, "25.5"), zeroCost(3, 499, ""))))
	if len(lines) != 3 {
		t.Fatalf("%v", lines)
	}
	for i, want := range []string{"12.5000", "4.9900"} {
		if pt := pricePoint(f, lines[i+1]); pt["price"] != want || pt["source"] != "invoice" {
			t.Fatalf("line %d: %v", i+2, pt)
		}
	}
	if cost, linked := typeCost(f, gift); cost != "25.5000" || linked != book {
		t.Fatalf("type %s, book %s", cost, linked)
	}
	if n := count(f, "filaments"); n != 1 {
		t.Fatalf("%d price book rows", n)
	}
	if got := costPerKgs(f, invoice); len(got) != 3 || got[2] != "0.0000" {
		t.Fatalf("%v", got)
	}
}

// A confirmed line that a respread brings to $0 needs its values too; with them its price
// point takes the offer value and its type the cost per kg.
func TestARespreadThatZeroesALineNeedsItsValues(t *testing.T) {
	f := newFixture(t)
	white := spoolType(f, "PLA-WHT", "White", 1000)
	gift := spoolType(f, "PLA-GLD", "Gold", 500)
	invoice := untaxed(f, supplier(f, "Acme"),
		map[string]any{"description": "PLA white", "quantity": 2, "unit_price": "20", "item_id": white},
		map[string]any{"description": "PLA gold", "quantity": 1, "unit_price": "5", "item_id": gift})
	confirmInvoice(f, id(invoice))
	// The gold spool was a gift after all: its line's subtotal is 0 and the header's 40.
	exec(f, `UPDATE invoice_lines SET unit_price = 0, line_subtotal = 0 WHERE invoice_id = $1::uuid AND position = 2`, id(invoice))
	body := map[string]any{"subtotal": "40", "tax": "0", "shipping": "0", "total": "40", "respread": true}
	got := f.refused("inventory.InvoiceAmend", 409, "zero_cost_line_needs_value", p("invoice_id", id(invoice)), body)
	if fmt.Sprint(got["positions"]) != "[2]" || fmt.Sprint(got["type_cost_positions"]) != "[2]" {
		t.Fatalf("%v", got)
	}
	body["zero_cost"] = []any{zeroCost(2, 1250, "25")}
	lines := linesOf(amend(f, id(invoice), body))
	if pt := pricePoint(f, lines[1]); pt["price"] != "12.5000" {
		t.Fatalf("%v", pt)
	}
	if cost, _ := typeCost(f, gift); cost != "25.0000" {
		t.Fatalf("type %s", cost)
	}
}

// #9435: a confirmed line with no offer has no price point to write, so a respread that
// brings it to $0 asks for no values, and values given for it are 422 bad_input.
func TestARespreadThatZeroesALineWithNoOfferNeedsNoValues(t *testing.T) {
	f := newFixture(t)
	white := spoolType(f, "PLA-WHT", "White", 1000)
	gift := spoolType(f, "PLA-GLD", "Gold", 500)
	invoice := untaxed(f, supplier(f, "Acme"),
		map[string]any{"description": "PLA white", "quantity": 2, "unit_price": "20", "item_id": white},
		map[string]any{"description": "PLA gold", "quantity": 1, "unit_price": "5", "item_id": gift})
	confirmInvoice(f, id(invoice))
	was, _ := typeCost(f, gift)
	exec(f, `UPDATE invoice_lines SET unit_price = 0, line_subtotal = 0, offer_id = NULL
		WHERE invoice_id = $1::uuid AND position = 2`, id(invoice))
	body := map[string]any{"subtotal": "40", "tax": "0", "shipping": "0", "total": "40", "respread": true,
		"zero_cost": []any{zeroCost(2, 1250, "25")}}
	got := f.refused("inventory.InvoiceAmend", 422, "bad_input", p("invoice_id", id(invoice)), body)
	if fmt.Sprint(got["positions"]) != "[2]" {
		t.Fatalf("%v", got)
	}
	delete(body, "zero_cost")
	if lines := linesOf(amend(f, id(invoice), body)); len(lines) != 2 {
		t.Fatalf("%v", lines)
	}
	if cost, _ := typeCost(f, gift); cost != was {
		t.Fatalf("type %s", cost)
	}
}

// receivedOn is the day (UTC) each unit and lot of the line was received, units first.
func receivedOn(f *fixture, lineID string) []any {
	f.t.Helper()
	out := []any{}
	for _, r := range jsonRows(f, `SELECT jsonb_build_object('day', (received_at AT TIME ZONE 'UTC')::date::text) FROM (
		SELECT received_at, 1 AS o, id FROM stock_units WHERE invoice_line_id = $1::uuid
		UNION ALL SELECT received_at, 2, id FROM stock_lots WHERE invoice_line_id = $1::uuid) s ORDER BY o, id`, lineID) {
		out = append(out, r["day"])
	}
	return out
}

// #9277: a line an amend adds is received on the invoice's date, as the line then says,
// unless it gives its own date; its units and its lot are received on that day.
func TestAnAmendReceivesOnTheInvoicesDate(t *testing.T) {
	f := newFixture(t)
	invoice, h2c := microCenter(f)
	ream := item(f, "general_consumable", "A4 ream")
	got := amend(f, invoice, map[string]any{"subtotal": "4179.92", "tax": "11.20", "shipping": "0", "total": "4191.12",
		"lines": []any{h2cLine(h2c), map[string]any{"description": "Copy paper", "quantity": 5, "unit_price": "4",
			"item_id": ream, "received_at": "2026-11-20"}}})
	lines := linesOf(got)
	same(t, field(lines, "received_at"), nil, "2026-11-01", "2026-11-20")
	same(t, receivedOn(f, id(lines[1])), "2026-11-01")
	same(t, receivedOn(f, id(lines[2])), "2026-11-20")
}

// #9277: an amend's new line adopts stock that is on hand (the candidates of its lines): the
// units take the line and its cost, and no new unit is received.
func TestAnAmendedLineAdoptsItsCandidates(t *testing.T) {
	f := newFixture(t)
	invoice, _ := microCenter(f)
	hotend := item(f, "tool", "H2C hotend")
	units := listOf(f.call("inventory.ReceiveUnits", 201, p("item_id", hotend), map[string]any{"count": 2}), "units")
	line := map[string]any{"description": "H2C hotend", "quantity": 2, "unit_price": "50", "item_id": hotend}
	cs := listOf(f.post("/invoices/"+invoice+"/candidates", map[string]any{"lines": []any{line}}, 200), "candidates")
	if len(cs) != 1 || cs[0]["position"] != float64(2) {
		t.Fatalf("%v", cs)
	}
	adopt := []any{}
	for _, a := range adoptOf(cs[0]) {
		adopt = append(adopt, a["unit_id"])
	}
	same(t, adopt, id(units[0]), id(units[1]))
	line["adopt_ids"] = adopt
	got := amend(f, invoice, map[string]any{"subtotal": "259.92", "tax": "11.20", "shipping": "0", "total": "271.12",
		"lines": []any{line}})
	added := linesOf(got)[1]
	for _, u := range units {
		if row := unitOf(f, id(u)); row["invoice_line_id"] != id(added) || row["cost_minor"] != "5000" {
			t.Fatalf("%v", row)
		}
	}
	if n := len(jsonRows(f, `SELECT jsonb_build_object('id', id) FROM stock_units WHERE item_id = $1::uuid`, hotend)); n != 2 {
		t.Fatalf("%d units of the hotend", n)
	}
}

// An amend that adds a line meets the confirm's refusals for the supplier and the currency, and
// a refused one leaves the header, the lines and the stock as they were. An amend that adds no
// line receives nothing, so it still corrects such an invoice.
func TestAnAmendThatAddsALineMeetsTheConfirmsRefusals(t *testing.T) {
	f := newFixture(t)
	invoice, h2c := microCenter(f)
	header := func() string {
		return fmt.Sprint(jsonRows(f, `SELECT jsonb_build_object('s', subtotal, 't', tax, 'n', total, 'l',
			(SELECT jsonb_agg(l.id || ' ' || l.allocated_cost) FROM invoice_lines l WHERE l.invoice_id = i.id)) FROM invoices i`))
	}
	before, stock := header(), stockCounts(f)
	body := map[string]any{"subtotal": "4159.92", "tax": "291.20", "shipping": "25", "total": "4476.12", "lines": []any{h2cLine(h2c)}}
	unchanged := func(what string) {
		t.Helper()
		if now := header(); now != before {
			t.Errorf("%s changed the invoice from %s to %s", what, before, now)
		}
		if now := stockCounts(f); now != stock {
			t.Errorf("%s changed the stock from %s to %s", what, stock, now)
		}
	}
	exec(f, `UPDATE suppliers SET archived_at = now()`)
	f.refused("inventory.InvoiceAmend", 409, "invoice_supplier_archived", p("invoice_id", invoice), body)
	unchanged("an archived supplier's amend")
	exec(f, `UPDATE suppliers SET archived_at = NULL`)
	exec(f, `UPDATE invoices SET currency = 'EUR'`)
	got := f.refused("inventory.InvoiceAmend", 409, "invoice_currency", p("invoice_id", invoice), body)
	if got["currency"] != "EUR" || got["shop"] != "USD" {
		t.Errorf("%v", got)
	}
	unchanged("another currency's amend")
	exec(f, `UPDATE invoices SET currency = 'USD'`)
	exec(f, `UPDATE suppliers SET archived_at = now()`)
	amend(f, invoice, map[string]any{"subtotal": "159.92", "tax": "11.20", "shipping": "0", "total": "171.10", "lines": []any{}})
	exec(f, `UPDATE suppliers SET archived_at = NULL`)
	if got := amend(f, invoice, body); len(linesOf(got)) != 2 {
		t.Fatalf("%v", got)
	}
}
