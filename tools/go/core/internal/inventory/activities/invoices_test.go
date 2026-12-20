package activities

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// The invoice writes and reads of K3 (#9006, plan Task 5): ports of
// tests/filament/test_invoices.py and test_invoices_race.py, by name, for lines of every
// kind.

const noID = "0b7f6a4e-5d3c-4b2a-9e1f-123456789abc"

// line is test_invoices.py _line: a line of subtotal, with its tax when tax is not "".
func line(subtotal, tax string, quantity int) map[string]any {
	var price float64
	fmt.Sscan(subtotal, &price)
	out := map[string]any{"description": "PLA white", "quantity": quantity,
		"unit_price": fmt.Sprint(price / float64(quantity)), "line_subtotal": subtotal}
	if tax != "" {
		out["line_tax"] = tax
	}
	return out
}

// invoiceBody is test_invoices.py _body: subtotal 100, shipping 10, tax 7, total 117, two
// lines of 40 and 60, unless kv names another value.
func invoiceBody(sid string, kv ...any) map[string]any {
	b := map[string]any{"supplier_id": sid, "invoice_date": "2026-11-01", "currency": "USD", "subtotal": "100",
		"shipping": "10.00", "tax": "7.00", "total": "117.00",
		"lines": []any{line("40", "", 1), line("60", "", 1)}}
	for i := 0; i+1 < len(kv); i += 2 {
		b[kv[i].(string)] = kv[i+1]
	}
	return b
}

func draft(f *fixture, body map[string]any) map[string]any {
	f.t.Helper()
	return f.call("inventory.InvoiceCreate", 201, nil, body)
}

func linesOf(m map[string]any) []map[string]any { return listOf(m, "lines") }

func field(lines []map[string]any, key string) []any {
	out := []any{}
	for _, l := range lines {
		out = append(out, l[key])
	}
	return out
}

func same(t *testing.T, got []any, want ...any) {
	t.Helper()
	if fmt.Sprintf("%v", got) != fmt.Sprintf("%v", want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

// confirm marks the invoice confirmed, as test_invoices.py _confirm does: Task 8 brings the
// confirm itself.
func confirm(f *fixture, invoiceID string) {
	f.t.Helper()
	if _, err := f.pool.Exec(context.Background(),
		`UPDATE invoices SET status = 'confirmed', confirmed_at = now() WHERE id = $1::uuid`, invoiceID); err != nil {
		f.t.Fatal(err)
	}
}

func invoices(f *fixture, query string) []string {
	f.t.Helper()
	var out []string
	for _, i := range listOf(f.read("/invoices"+query, 200), "invoices") {
		out = append(out, id(i))
	}
	return out
}

func TestADraftAllocatesShippingAndReceiptTax(t *testing.T) {
	f := newFixture(t)
	invoice := draft(f, invoiceBody(supplier(f, "Acme")))
	lines := linesOf(invoice)
	same(t, field(lines, "tax_basis"), "receipt-wide 7.0%", "receipt-wide 7.0%")
	same(t, field(lines, "line_tax"), "2.8000", "4.2000")
	same(t, field(lines, "line_total"), "42.8000", "64.2000")
	same(t, field(lines, "allocated_cost"), "46.8000", "70.2000")
	same(t, field(lines, "unit_cost"), "46.8000", "70.2000")
	same(t, field(lines, "billed_units"), "1", "1")
	if invoice["line_count"] != float64(2) || invoice["difference"] != "0.0000" || invoice["reconciles"] != true {
		t.Fatalf("%v", invoice)
	}
	f.keep("Invoice", mustJSON(t, f.read("/invoices/"+id(invoice), 200)))
}

func TestLineTaxGivenOnEveryLineIsKept(t *testing.T) {
	f := newFixture(t)
	invoice := draft(f, invoiceBody(supplier(f, "Acme"), "lines", []any{line("40", "3", 1), line("60", "5", 1)}))
	same(t, field(linesOf(invoice), "tax_basis"), "line", "line")
	same(t, field(linesOf(invoice), "line_tax"), "3.0000", "5.0000")
	changed := f.call("inventory.InvoiceUpdate", 200, p("invoice_id", id(invoice)), map[string]any{"shipping": "20"})
	same(t, field(linesOf(changed), "line_tax"), "3.0000", "5.0000")
	// 128 in all: shipping 20 by value, the last 0.0001 to the largest remainder.
	same(t, field(linesOf(changed), "allocated_cost"), "50.9630", "77.0370")
}

func TestMixedLineTaxRollsBack(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	mixed := []any{line("40", "3", 1), line("60", "", 1)}
	f.refused("inventory.InvoiceCreate", 422, "mixed_line_tax", nil, invoiceBody(sid, "lines", mixed, "number", "M"))
	if got := invoices(f, ""); len(got) != 0 {
		t.Fatalf("%v", got)
	}
	invoice := draft(f, invoiceBody(sid))
	f.refused("inventory.InvoiceLinesReplace", 422, "mixed_line_tax", p("invoice_id", id(invoice)), map[string]any{"lines": mixed})
	kept := f.read("/invoices/"+id(invoice), 200)
	if linesOf(kept)[0]["tax_basis"] != "receipt-wide 7.0%" {
		t.Fatalf("%v", kept)
	}
}

func TestAMissingLineSubtotalIsQuantityTimesPrice(t *testing.T) {
	f := newFixture(t)
	l := map[string]any{"description": "x", "quantity": 3, "unit_price": "12.5"}
	invoice := draft(f, invoiceBody(supplier(f, "Acme"), "lines", []any{l}, "tax", "0"))
	if got := linesOf(invoice)[0]; got["line_subtotal"] != "37.5000" || got["tax_basis"] != "none" {
		t.Fatalf("%v", got)
	}
}

func TestTheDraftReportsItsDifference(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	near := draft(f, invoiceBody(sid, "total", "117.04", "number", "A"))
	if near["difference"] != "0.0400" || near["reconciles"] != true {
		t.Fatalf("%v", near)
	}
	far := draft(f, invoiceBody(sid, "total", "118.00", "number", "B"))
	if far["difference"] != "1.0000" || far["reconciles"] != false {
		t.Fatalf("%v", far)
	}
}

func TestADuplicateNumberIsRefused(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	first := draft(f, invoiceBody(sid, "number", "INV-1"))
	refused := f.refused("inventory.InvoiceCreate", 409, "invoice_exists", nil, invoiceBody(sid, "number", "inv-1", "import_run_id", "other"))
	if refused["existing_invoice_id"] != id(first) {
		t.Fatalf("%v", refused)
	}
	if got := invoices(f, ""); len(got) != 1 {
		t.Fatalf("%v", got)
	}
	other := draft(f, invoiceBody(supplier(f, "Other"), "number", "INV-1"))
	if id(other) == id(first) {
		t.Fatal("one invoice for two suppliers")
	}
}

func TestANumberEditOntoATakenNumberIsRefused(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	first := draft(f, invoiceBody(sid, "number", "INV-1"))
	numberless := draft(f, invoiceBody(sid))
	refused := f.refused("inventory.InvoiceUpdate", 409, "invoice_exists", p("invoice_id", id(numberless)), map[string]any{"number": "INV-1"})
	if refused["existing_invoice_id"] != id(first) {
		t.Fatalf("%v", refused)
	}
	f.call("inventory.InvoiceUpdate", 200, p("invoice_id", id(first)), map[string]any{"number": "INV-1"})
}

func TestASecondImportRunIDReturnsTheFirst(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	first := draft(f, invoiceBody(sid, "import_run_id", "run-1"))
	again := f.call("inventory.InvoiceCreate", 200, nil, invoiceBody(sid, "import_run_id", "run-1", "lines", []any{line("1", "", 1)}))
	if id(again) != id(first) || again["line_count"] != float64(2) {
		t.Fatalf("%v", again)
	}
}

func TestAMissingSupplierIsARefError(t *testing.T) {
	f := newFixture(t)
	f.refused("inventory.InvoiceCreate", 422, "bad_invoice_ref", nil, invoiceBody(noID))
}

func TestEditingLinesRecomputes(t *testing.T) {
	f := newFixture(t)
	invoice := draft(f, invoiceBody(supplier(f, "Acme")))
	edited := f.call("inventory.InvoiceLinesReplace", 200, p("invoice_id", id(invoice)),
		map[string]any{"lines": []any{line("40", "", 1), line("120", "", 2)}})
	lines := linesOf(edited)
	same(t, field(lines, "quantity"), 1, 2)
	// 160 subtotal, tax 7 spread, shipping 10: lines plus shipping.
	same(t, field(lines, "allocated_cost"), "44.2500", "132.7500")
	same(t, field(lines, "unit_cost"), "44.2500", "66.3750")
	f.refused("inventory.InvoiceLinesReplace", 404, "invoice_not_found", p("invoice_id", noID), map[string]any{"lines": []any{}})
}

func TestAHeaderEditRecomputes(t *testing.T) {
	f := newFixture(t)
	invoice := draft(f, invoiceBody(supplier(f, "Acme")))
	changed := f.call("inventory.InvoiceUpdate", 200, p("invoice_id", id(invoice)), map[string]any{"tax": "10", "shipping": "0"})
	same(t, field(linesOf(changed), "tax_basis"), "receipt-wide 10.0%", "receipt-wide 10.0%")
	same(t, field(linesOf(changed), "allocated_cost"), "44.0000", "66.0000")
	f.refused("inventory.InvoiceUpdate", 422, "bad_input", p("invoice_id", id(invoice)), map[string]any{"total": nil})
	f.refused("inventory.InvoiceUpdate", 404, "invoice_not_found", p("invoice_id", noID), map[string]any{"note": "x"})
}

func TestADraftDeletesAndAConfirmedOneDoesNot(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	gone := draft(f, invoiceBody(sid, "number", "G"))
	if _, err := f.pool.Exec(context.Background(),
		`INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES ('k', 'filament_invoice', $1)`, id(gone)); err != nil {
		t.Fatal(err)
	}
	f.call("inventory.InvoiceDelete", 200, p("invoice_id", id(gone)), nil)
	f.refused("inventory.InvoiceDelete", 404, "invoice_not_found", p("invoice_id", id(gone)), nil)
	f.read("/invoices/"+id(gone), 404)
	if n := countRows(t, f, `SELECT count(*) FROM blob_refs WHERE holder_id = '`+id(gone)+`'`); n != 0 {
		t.Fatalf("%d holds stay", n)
	}

	kept := draft(f, invoiceBody(sid, "number", "K"))
	confirm(f, id(kept))
	f.refused("inventory.InvoiceDelete", 409, "invoice_confirmed", p("invoice_id", id(kept)), nil)
	f.refused("inventory.InvoiceLinesReplace", 409, "invoice_confirmed", p("invoice_id", id(kept)), map[string]any{"lines": []any{line("1", "", 1)}})
}

func TestAConfirmedInvoiceTakesOnlyANote(t *testing.T) {
	f := newFixture(t)
	kept := draft(f, invoiceBody(supplier(f, "Acme"), "number", "K"))
	confirm(f, id(kept))
	f.refused("inventory.InvoiceUpdate", 409, "invoice_confirmed", p("invoice_id", id(kept)), map[string]any{"shipping": "1"})
	noted := f.call("inventory.InvoiceUpdate", 200, p("invoice_id", id(kept)), map[string]any{"note": "paid"})
	if noted["note"] != "paid" || noted["shipping"] != "10.0000" || noted["status"] != "confirmed" {
		t.Fatalf("%v", noted)
	}
}

func TestTheExponentComesFromTheCurrency(t *testing.T) {
	f := newFixture(t)
	if jpy := draft(f, invoiceBody(supplier(f, "A"), "currency", "JPY")); jpy["minor_exponent"] != float64(0) {
		t.Fatalf("%v", jpy)
	}
	if usd := draft(f, invoiceBody(supplier(f, "B"))); usd["minor_exponent"] != float64(2) {
		t.Fatalf("%v", usd)
	}
}

func TestTheListIsNewestFirstAndFilters(t *testing.T) {
	f := newFixture(t)
	one, two := supplier(f, "One"), supplier(f, "Two")
	old := draft(f, invoiceBody(one, "number", "O"))
	newer := draft(f, invoiceBody(two, "number", "N", "invoice_date", "2026-12-01"))
	same(t, []any{strings.Join(invoices(f, ""), ",")}, id(newer)+","+id(old))
	same(t, []any{strings.Join(invoices(f, "?supplier_id="+one), ",")}, id(old))
	confirm(f, id(old))
	same(t, []any{strings.Join(invoices(f, "?status=confirmed"), ",")}, id(old))
	f.keep("InvoiceList", mustJSON(t, f.read("/invoices", 200)))
	f.read("/invoices?status=paid", 422)
	f.read("/invoices?supplier_id=nope", 422)
}

func TestAHeaderOnlyDraftHasNoLines(t *testing.T) {
	f := newFixture(t)
	invoice := draft(f, invoiceBody(supplier(f, "Acme"), "lines", []any{}))
	if len(linesOf(invoice)) != 0 || invoice["line_count"] != float64(0) || invoice["difference"] != "107.0000" {
		t.Fatalf("%v", invoice)
	}
	if got := mustJSON(t, f.read("/invoices/"+id(invoice), 200)); string(got) != string(mustJSON(t, invoice)) {
		t.Fatalf("%s\n%s", got, mustJSON(t, invoice))
	}
}

func TestSetFileOnAMissingInvoiceIsNotFoundAndHoldsNothing(t *testing.T) {
	f := newFixture(t)
	f.refused("inventory.InvoiceSetFile", 404, "invoice_not_found", p("invoice_id", noID),
		map[string]any{"key": "attachment-x", "name": "a.pdf", "media_type": "application/pdf", "size": 1})
	if n := countRows(t, f, `SELECT count(*) FROM blob_refs WHERE holder_kind = 'filament_invoice'`); n != 0 {
		t.Fatalf("%d holds", n)
	}
}

// test_file_key_is_none_until_a_file_is_set: Go has no file_key read; the invoice's file is
// null until a file is set, and a second file replaces the first file's hold.
func TestTheFileIsNullUntilAFileIsSet(t *testing.T) {
	f := newFixture(t)
	invoice := draft(f, invoiceBody(supplier(f, "Acme")))
	if invoice["file"] != nil {
		t.Fatalf("%v", invoice)
	}
	file := map[string]any{"key": "attachment-x", "name": "a.pdf", "media_type": "application/pdf", "size": 7}
	made := f.call("inventory.InvoiceSetFile", 200, p("invoice_id", id(invoice)), file)
	if fmt.Sprint(made) != "map[media_type:application/pdf name:a.pdf size:7]" {
		t.Fatalf("%v", made)
	}
	confirm(f, id(invoice))
	file["key"] = "attachment-y"
	f.call("inventory.InvoiceSetFile", 200, p("invoice_id", id(invoice)), file)
	if n := countRows(t, f, `SELECT count(*) FROM blob_refs WHERE holder_kind = 'filament_invoice' AND key = 'attachment-y'
		AND holder_id = '`+id(invoice)+`' AND (SELECT count(*) FROM blob_refs) = 1`); n != 1 {
		t.Fatal("the second file does not hold alone")
	}
	if got := f.read("/invoices/"+id(invoice), 200)["file"]; fmt.Sprint(got) != fmt.Sprint(made) {
		t.Fatalf("%v", got)
	}
	f.refused("inventory.InvoiceSetFile", 422, "bad_input", p("invoice_id", id(invoice)), map[string]any{"key": "", "name": "a", "media_type": "x", "size": 1})
}

func TestADraftMovesToAnotherSupplier(t *testing.T) {
	f := newFixture(t)
	one, two := supplier(f, "One"), supplier(f, "Two")
	d := draft(f, invoiceBody(one, "number", "A-1"))
	moved := f.call("inventory.InvoiceUpdate", 200, p("invoice_id", id(d)), map[string]any{"supplier_id": two})
	if moved["supplier_id"] != two || moved["number"] != "A-1" {
		t.Fatalf("%v", moved)
	}
	same(t, []any{strings.Join(invoices(f, "?supplier_id="+two), ",")}, id(d))
	if got := invoices(f, "?supplier_id="+one); len(got) != 0 {
		t.Fatalf("%v", got)
	}
}

// overAdopt gives the line more adopted rows than it received, as the CHECK
// invoice_lines_adopt_ids once allowed, and puts the CHECK back NOT VALID, as the
// migration does when such a row is there.
func overAdopt(f *fixture, lineID string) {
	f.t.Helper()
	exec(f, `ALTER TABLE invoice_lines DROP CONSTRAINT invoice_lines_adopt_ids`)
	exec(f, `UPDATE invoice_lines SET adopt_ids = ARRAY(SELECT gen_random_uuid()
		FROM generate_series(0, coalesce(received_units, quantity * pack_size)::int)) WHERE id = $1::uuid`, lineID)
	exec(f, `ALTER TABLE invoice_lines ADD CONSTRAINT invoice_lines_adopt_ids
		CHECK (cardinality(adopt_ids) <= coalesce(received_units, quantity * pack_size)) NOT VALID`)
}

// #9175: a move to another supplier drops every line's offer. A line that adopts more
// than it received refuses that update, and the answer names the line.
func TestAMoveNamesALineThatAdoptsMoreThanItReceived(t *testing.T) {
	f := newFixture(t)
	one, two := supplier(f, "One"), supplier(f, "Two")
	d := draft(f, invoiceBody(one))
	line := id(linesOf(d)[1])
	overAdopt(f, line)
	got := f.refused("inventory.InvoiceUpdate", 409, "invoice_line_over_adopted", p("invoice_id", id(d)),
		map[string]any{"supplier_id": two})
	if got["line_id"] != line || !strings.Contains(str(got["detail"]), line) {
		t.Fatalf("%v", got)
	}
	if moved := f.read("/invoices/"+id(d), 200); moved["supplier_id"] != one {
		t.Fatalf("%v", moved)
	}
}

func TestAMoveNamesAMissingOrArchivedSupplierAsARefError(t *testing.T) {
	f := newFixture(t)
	one, two := supplier(f, "One"), supplier(f, "Two")
	d := draft(f, invoiceBody(one))
	f.refused("inventory.InvoiceUpdate", 422, "bad_invoice_ref", p("invoice_id", id(d)), map[string]any{"supplier_id": noID})
	f.call("inventory.SupplierUpdate", 200, p("supplier_id", two), map[string]any{"archived": true})
	f.refused("inventory.InvoiceUpdate", 422, "bad_invoice_ref", p("invoice_id", id(d)), map[string]any{"supplier_id": two})
	if got := f.read("/invoices/"+id(d), 200); got["supplier_id"] != one {
		t.Fatalf("%v", got)
	}
}

func TestAConfirmedInvoiceKeepsItsSupplier(t *testing.T) {
	f := newFixture(t)
	one, two := supplier(f, "One"), supplier(f, "Two")
	kept := draft(f, invoiceBody(one, "number", "K"))
	confirm(f, id(kept))
	f.refused("inventory.InvoiceUpdate", 409, "invoice_confirmed", p("invoice_id", id(kept)), map[string]any{"supplier_id": two})
}

func TestAMoveOntoASupplierThatHasTheNumberIsRefused(t *testing.T) {
	f := newFixture(t)
	one, two := supplier(f, "One"), supplier(f, "Two")
	first := draft(f, invoiceBody(two, "number", "SAME"))
	d := draft(f, invoiceBody(one, "number", "same"))
	refused := f.refused("inventory.InvoiceUpdate", 409, "invoice_exists", p("invoice_id", id(d)), map[string]any{"supplier_id": two})
	if refused["existing_invoice_id"] != id(first) {
		t.Fatalf("%v", refused)
	}
	if got := f.read("/invoices/"+id(d), 200); got["supplier_id"] != one {
		t.Fatalf("%v", got)
	}
}

// test_a_move_drops_the_lines_product_of_the_old_supplier: the lines' offers are the old
// supplier's, so a move drops them (confirm finds an offer by SKU).
func TestASupplierChangeDropsTheLinesOffers(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Shop")
	item := spoolType(f, "PLA-WHT", "White", 1000)
	made := offer(f, sid, item, "S1", "pack_size", "2")
	d := draft(f, invoiceBody(sid, "lines", []any{map[string]any{"description": "PLA", "quantity": 1, "unit_price": "40",
		"offer_id": id(made)}}))
	l := linesOf(d)[0]
	// The offer names the line's item and its pack size.
	if l["offer_id"] != id(made) || l["item_id"] != item || l["pack_size"] != "2" || l["billed_units"] != "2" {
		t.Fatalf("%v", l)
	}
	moved := f.call("inventory.InvoiceUpdate", 200, p("invoice_id", id(d)), map[string]any{"supplier_id": supplier(f, "Other")})
	if l := linesOf(moved)[0]; l["offer_id"] != nil || l["item_id"] != item {
		t.Fatalf("%v", l)
	}
	// An offer of another supplier, or of another item, is refused.
	other := offer(f, supplier(f, "Third"), item, "T1")
	f.refused("inventory.InvoiceLinesReplace", 422, "bad_invoice_ref", p("invoice_id", id(d)),
		map[string]any{"lines": []any{map[string]any{"description": "PLA", "quantity": 1, "unit_price": "40", "offer_id": id(other)}}})
	f.refused("inventory.InvoiceLinesReplace", 422, "bad_invoice_ref", p("invoice_id", id(d)),
		map[string]any{"lines": []any{map[string]any{"description": "PLA", "quantity": 1, "unit_price": "40", "item_id": noID}}})
}

// test_the_list_counts_each_invoices_spools: the spools the lines made are counted, and
// each line lists what it made (Task 8 makes them; here they are written by hand).
func TestTheListCountsEachInvoicesSpools(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Shop")
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	l := map[string]any{"description": "PLA", "quantity": 3, "unit_price": "10", "item_id": typeID}
	done := draft(f, invoiceBody(sid, "lines", []any{l}, "subtotal", "30", "tax", "0", "total", "30", "shipping", "0", "number", "C"))
	waiting := draft(f, invoiceBody(sid, "lines", []any{l}, "subtotal", "30", "tax", "0", "total", "30", "shipping", "0", "number", "D"))
	lineID := id(linesOf(done)[0])
	ctx := context.Background()
	var spools []string
	for range 3 {
		spools = append(spools, unitSpool(f, typeID, lineID, false))
	}
	var lot string
	if err := f.pool.QueryRow(ctx, `INSERT INTO stock_lots (item_id, received_qty, on_hand, unit_cost_minor, origin,
		invoice_line_id, created_by) VALUES ($1::uuid, 1, 1, 0, 'invoice_line', $2::uuid, '{}') RETURNING id::text`,
		item(f, "hardware", "Bolt"), lineID).Scan(&lot); err != nil {
		t.Fatal(err)
	}
	confirm(f, id(done))
	counts := map[string]any{}
	for _, i := range listOf(f.read("/invoices", 200), "invoices") {
		counts[id(i)] = i["spool_count"]
	}
	if counts[id(done)] != float64(3) || counts[id(waiting)] != float64(0) {
		t.Fatalf("%v", counts)
	}
	detail := f.read("/invoices/"+id(done), 200)
	made := linesOf(detail)[0]["made"].([]any)
	if detail["spool_count"] != float64(3) || len(made) != 4 {
		t.Fatalf("%v", detail)
	}
	got := map[string]int{}
	for _, m := range made {
		m := m.(map[string]any)
		got[str(m["kind"])+":"+fmt.Sprint(m["spool_id"] != nil)]++
	}
	if got["unit:true"] != 3 || got["lot:false"] != 1 {
		t.Fatalf("%v", made)
	}
	f.keep("InvoiceMade", mustJSON(t, detail))
}

// test_a_check_the_validator_missed_is_a_ref_error_not_a_500: Go checks what pydantic
// checked, so more adopted units than the line receives is 422 bad_input; a line total
// past what the money columns hold is 422 invoice_out_of_range, not a failure.
func TestACheckTheValidatorMissedIsARefErrorNotA500(t *testing.T) {
	f := newFixture(t)
	d := draft(f, invoiceBody(supplier(f, "One")))
	f.refused("inventory.InvoiceLinesReplace", 422, "bad_input", p("invoice_id", id(d)), map[string]any{"lines": []any{
		map[string]any{"description": "x", "quantity": 1, "unit_price": "1", "adopt_ids": []string{noID, noID}}}})
	f.refused("inventory.InvoiceLinesReplace", 422, "bad_input", p("invoice_id", id(d)), map[string]any{"lines": []any{
		map[string]any{"description": "x", "quantity": 1, "unit_price": "100000000"}}})
	f.refused("inventory.InvoiceLinesReplace", 422, "bad_input", p("invoice_id", id(d)), map[string]any{"lines": []any{
		map[string]any{"description": "x", "quantity": 1, "unit_price": "1.00001"}}})
	// Each line's own total fits, but the tax spread onto one line takes it past the column.
	f.call("inventory.InvoiceUpdate", 200, p("invoice_id", id(d)), map[string]any{"tax": "99999999"})
	f.refused("inventory.InvoiceLinesReplace", 422, "invoice_out_of_range", p("invoice_id", id(d)), map[string]any{"lines": []any{
		map[string]any{"description": "x", "quantity": 1, "unit_price": "99999999"}}})
	if got := f.read("/invoices/"+id(d), 200); len(linesOf(got)) != 2 {
		t.Fatalf("%v", got)
	}
}

// A hardware line counts what it bills in the offer's packs: 2 packs of 50 is 100 units.
// Received apart from billed (ruling 4): 110 received is 10 free, 90 is 10 short, and the
// unit cost spreads the line's cost over what came.
func TestALineOfAnyKindIsStored(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "McMaster")
	bolt := item(f, "hardware", "M3 bolt")
	l := map[string]any{"description": "M3 bolts, 50", "sku": "M3-50", "quantity": 2, "unit_price": "5", "kind": "stock",
		"item_id": bolt, "pack_size": "50", "colour_code": "BLK", "received_at": "2026-11-03"}
	d := draft(f, invoiceBody(sid, "lines", []any{l}, "subtotal", "10", "tax", "0", "shipping", "0", "total", "10"))
	got := linesOf(d)[0]
	if got["kind"] != "stock" || got["item_id"] != bolt || got["pack_size"] != "50" || got["billed_units"] != "100" ||
		got["received_units"] != nil || got["free_units"] != "0" || got["short_units"] != "0" || got["unit_cost"] != "0.1000" ||
		got["colour_code"] != "BLK" || got["received_at"] != "2026-11-03" || fmt.Sprint(got["adopt_ids"]) != "[]" ||
		fmt.Sprint(got["made"]) != "[]" || fmt.Sprint(got["links"]) != "[]" || got["proposed_item"] != nil {
		t.Fatalf("%v", got)
	}
	l["received_units"] = "110"
	more := linesOf(f.call("inventory.InvoiceLinesReplace", 200, p("invoice_id", id(d)), map[string]any{"lines": []any{l}}))[0]
	if more["received_units"] != "110" || more["free_units"] != "10" || more["short_units"] != "0" || more["unit_cost"] != "0.0909" {
		t.Fatalf("%v", more)
	}
	l["received_units"] = "90"
	fewer := linesOf(f.call("inventory.InvoiceLinesReplace", 200, p("invoice_id", id(d)), map[string]any{"lines": []any{l}}))[0]
	if fewer["free_units"] != "0" || fewer["short_units"] != "10" || fewer["unit_cost"] != "0.1111" {
		t.Fatalf("%v", fewer)
	}
	// An expense line names no item; an asset line is a kind too; another kind is refused.
	expense := map[string]any{"description": "Nozzle service", "quantity": 1, "unit_price": "10", "kind": "expense"}
	if got := linesOf(f.call("inventory.InvoiceLinesReplace", 200, p("invoice_id", id(d)), map[string]any{"lines": []any{expense}}))[0]; got["kind"] != "expense" || got["item_id"] != nil {
		t.Fatalf("%v", got)
	}
	expense["kind"] = "gift"
	f.refused("inventory.InvoiceLinesReplace", 422, "bad_input", p("invoice_id", id(d)), map[string]any{"lines": []any{expense}})
	f.keep("InvoiceLinesReplace", mustJSON(t, d))
}

// A proposed item carries what its kind needs: a filament one its spool type, any other one
// its name; it names an item kind that exists, and no line both names and proposes an item.
func TestAProposedItemNeedsItsKindsFields(t *testing.T) {
	f := newFixture(t)
	d := draft(f, invoiceBody(supplier(f, "Shop"), "lines", []any{}))
	replace := func(proposed any, extra ...any) (int, map[string]any) {
		l := map[string]any{"description": "x", "quantity": 1, "unit_price": "1", "proposed_item": proposed}
		for i := 0; i+1 < len(extra); i += 2 {
			l[extra[i].(string)] = extra[i+1]
		}
		answer, err := f.try("inventory.InvoiceLinesReplace", p("invoice_id", id(d)), map[string]any{"lines": []any{l}})
		if err != nil {
			t.Fatal(err)
		}
		var out map[string]any
		_ = json.Unmarshal(answer.Body, &out)
		return answer.Status, out
	}
	for _, bad := range []any{
		map[string]any{"kind": "filament", "name": "PLA white"},
		map[string]any{"kind": "filament", "spool_type": map[string]any{"code": "PLA-NEW", "rgba": "#FFFFFFFF", "label_weight_g": 1000,
			"properties": "x"}},
		map[string]any{"kind": "filament", "spool_type": map[string]any{"code": "PLA-NEW", "rgba": "#FFFFFFFF", "label_weight_g": 1000,
			"properties": map[string]any{"Colour Code": "13205"}}},
		map[string]any{"kind": "filament", "spool_type": map[string]any{"code": "PLA-NEW", "rgba": "#FFFFFFFF", "label_weight_g": 1000,
			"properties": map[string]any{"colour_code": map[string]any{"x": 1}}}},
		map[string]any{"kind": "hardware"},
		map[string]any{"kind": "hardware", "name": "Bolt", "spool_type": map[string]any{"code": "X"}},
		map[string]any{"kind": "no-such-kind", "name": "Bolt"},
		map[string]any{"name": "Bolt"},
	} {
		if status, out := replace(bad); status != 422 || out["code"] != "bad_proposed_item" {
			t.Fatalf("%v: %d %v", bad, status, out)
		}
	}
	if status, out := replace(map[string]any{"kind": "hardware", "name": "Bolt"}, "item_id", item(f, "hardware", "Nut")); status != 422 || out["code"] != "bad_input" {
		t.Fatalf("%d %v", status, out)
	}
	// A proposed spool type's properties are an object of property values (Ruling D2).
	spool := map[string]any{"kind": "filament", "spool_type": map[string]any{"code": "PLA-NEW", "rgba": "#FFFFFFFF", "label_weight_g": 1000,
		"properties": map[string]any{"colour_code": "13205"}}}
	if status, out := replace(spool); status != 200 || fmt.Sprint(linesOf(out)[0]["proposed_item"]) != fmt.Sprint(spool) {
		t.Fatalf("%d %v", status, out)
	}
	bolt := map[string]any{"kind": "hardware", "name": "M3 bolt", "manufacturer": "Acme", "properties": map[string]any{"mpn": "B-3"},
		"offer": map[string]any{"sku": "B-3", "pack_size": "100"}}
	if status, out := replace(bolt); status != 200 || fmt.Sprint(linesOf(out)[0]["proposed_item"]) != fmt.Sprint(bolt) {
		t.Fatalf("%d %v", status, out)
	}
}

func TestAnInvoiceWriteRunTwiceWritesOnce(t *testing.T) {
	f := newFixture(t)
	body := invoiceBody(supplier(f, "Acme"), "number", "INV-1")
	key := newKey()
	first, err := f.tryKey("inventory.InvoiceCreate", key, nil, body)
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.tryKey("inventory.InvoiceCreate", key, nil, body)
	if err != nil {
		t.Fatal(err)
	}
	if first.Status != 201 || string(first.Body) != string(second.Body) {
		t.Fatalf("%d %s\n%s", first.Status, first.Body, second.Body)
	}
	if n := countRows(t, f, `SELECT count(*) FROM invoices`); n != 1 {
		t.Fatalf("%d invoices", n)
	}
}

// -- test_invoices_race.py --------------------------------------------------------------

// both runs the two creates at once, each with a key of its own, and gives their answers.
func both(f *fixture, bodies ...map[string]any) []map[string]any {
	f.t.Helper()
	a := New(f.pool, "USD")
	out := make([]map[string]any, len(bodies))
	statuses := make([]int, len(bodies))
	var wg sync.WaitGroup
	for i, b := range bodies {
		wg.Add(1)
		go func() {
			defer wg.Done()
			raw, _ := json.Marshal(b)
			answer, err := a.InvoiceCreate(context.Background(), Input{Key: newKey(), Actor: json.RawMessage(browser), Body: raw})
			if err != nil {
				f.t.Error(err)
				return
			}
			statuses[i] = answer.Status
			_ = json.Unmarshal(answer.Body, &out[i])
		}()
	}
	wg.Wait()
	for i := range out {
		if out[i] == nil {
			out[i] = map[string]any{}
		}
		out[i]["_status"] = statuses[i]
	}
	return out
}

func raceBody(sid, number, run string) map[string]any {
	b := map[string]any{"supplier_id": sid, "invoice_date": "2026-11-01", "currency": "USD", "subtotal": "10", "total": "10",
		"import_run_id": run}
	if number != "" {
		b["number"] = number
	}
	return b
}

func statuses(out []map[string]any) string {
	var s []string
	for _, o := range out {
		s = append(s, fmt.Sprint(o["_status"]))
	}
	if s[0] > s[1] {
		s[0], s[1] = s[1], s[0]
	}
	return strings.Join(s, ",")
}

func TestTwoCreatesWithOneRunIDMakeOneInvoice(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	for range 5 {
		out := both(f, raceBody(sid, "", "run-1"), raceBody(sid, "", "run-1"))
		if statuses(out) != "200,200" && statuses(out) != "200,201" || id(out[0]) != id(out[1]) {
			t.Fatalf("%v", out)
		}
	}
	if n := countRows(t, f, `SELECT count(*) FROM invoices`); n != 1 {
		t.Fatalf("%d invoices", n)
	}
}

func TestTwoCreatesWithOneNumberMakeOneInvoice(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	out := both(f, raceBody(sid, "INV-1", "run-a"), raceBody(sid, "INV-1", "run-b"))
	if statuses(out) != "201,409" {
		t.Fatalf("%v", out)
	}
	made, refused := out[0], out[1]
	if refused["_status"] != 409 {
		made, refused = refused, made
	}
	if refused["code"] != "invoice_exists" || refused["existing_invoice_id"] != id(made) {
		t.Fatalf("%v", out)
	}
	if n := countRows(t, f, `SELECT count(*) FROM invoices`); n != 1 {
		t.Fatalf("%d invoices", n)
	}
}

func TestARetryWithTheSameRunIDAndNumberReturnsTheFirst(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	out := both(f, raceBody(sid, "INV-1", "run-1"), raceBody(sid, "INV-1", "run-1"))
	if statuses(out) != "200,201" || id(out[0]) != id(out[1]) {
		t.Fatalf("%v", out)
	}
	if n := countRows(t, f, `SELECT count(*) FROM invoices`); n != 1 {
		t.Fatalf("%d invoices", n)
	}
}

// unitSpool makes a unit of the type's item, received on lineID (none when it is ""), and
// its spool, and gives the spool's id. A trigger of the K3 migration may make the unit
// with the spool; else the test makes it.
func unitSpool(f *fixture, typeID, lineID string, archived bool) string {
	f.t.Helper()
	ctx := context.Background()
	var line *string
	if lineID != "" {
		line = &lineID
	}
	var spool string
	var unit *string
	if err := f.pool.QueryRow(ctx, `INSERT INTO filament_spools (type_id, invoice_line_id, archived_at)
		VALUES ($1::uuid, $2::uuid, CASE WHEN $3 THEN now() END) RETURNING id::text, unit_id::text`, typeID, line, archived).
		Scan(&spool, &unit); err != nil {
		f.t.Fatal(err)
	}
	if unit == nil {
		var made string
		if err := f.pool.QueryRow(ctx, `INSERT INTO stock_units (item_id, cost_minor, cost_unknown, origin, invoice_line_id, created_by)
			SELECT item_id, 0, true, CASE WHEN $2::uuid IS NULL THEN 'opening' ELSE 'invoice_line' END, $2::uuid, '{}'
			FROM filament_spool_types WHERE id = $1::uuid RETURNING id::text`, typeID, line).Scan(&made); err != nil {
			f.t.Fatal(err)
		}
		if _, err := f.pool.Exec(ctx, `UPDATE filament_spools SET unit_id = $2::uuid WHERE id = $1::uuid`, spool, made); err != nil {
			f.t.Fatal(err)
		}
	} else if _, err := f.pool.Exec(ctx, `UPDATE stock_units SET invoice_line_id = $2::uuid,
		origin = CASE WHEN $2::uuid IS NULL THEN origin ELSE 'invoice_line' END WHERE id = $1::uuid`, *unit, line); err != nil {
		f.t.Fatal(err)
	}
	return spool
}

func TestTheInvoiceAnswersMatchTheirGoldenFiles(t *testing.T) {
	all := map[string]json.RawMessage{}
	for _, test := range []func(*testing.T){
		TestADraftAllocatesShippingAndReceiptTax, TestTheListIsNewestFirstAndFilters, TestADraftDeletesAndAConfirmedOneDoesNot,
		TestTheFileIsNullUntilAFileIsSet, TestALineOfAnyKindIsStored, TestHeaderEditsAreRecorded, TestTheListCountsEachInvoicesSpools,
		TestCandidatesSplitUncostedAndCosted, TestConfirmMakesSpoolsWithCostAndLink, TestAnAmendLeavesConfirmedLinesAlone,
		TestALinkMoveReplacesTheConsumerRow,
	} {
		for k, v := range golden(t, test).answers {
			if _, ok := all[k]; !ok {
				all[k] = v
			}
		}
	}
	want := []string{"Invoice", "InvoiceList", "InvoiceMade", "Candidates"}
	for _, n := range invoiceNames {
		want = append(want, strings.TrimPrefix(n, "inventory."))
	}
	matchGolden(t, filepath.Join("testdata", "answers", "purchasing"), want, all)
}

// TestHeaderEditsAreRecorded records InvoiceUpdate's answer for the golden test.
func TestHeaderEditsAreRecorded(t *testing.T) {
	f := newFixture(t)
	d := draft(f, invoiceBody(supplier(f, "Acme"), "number", "INV-9", "import_run_id", "run-9"))
	f.refused("inventory.InvoiceUpdate", 409, "import_run_changed", p("invoice_id", id(d)), map[string]any{"note": "x", "if_import_run_id": "run-8"})
	got := f.call("inventory.InvoiceUpdate", 200, p("invoice_id", id(d)), map[string]any{"note": "claimed", "if_import_run_id": "run-9", "import_run_id": nil})
	if got["note"] != "claimed" || got["import_run_id"] != nil {
		t.Fatalf("%v", got)
	}
	f.call("inventory.InvoiceUpdate", 200, p("invoice_id", id(d)), map[string]any{"if_import_run_id": nil, "import_run_id": "run-10"})
	other := draft(f, invoiceBody(supplier(f, "Other")))
	f.refused("inventory.InvoiceUpdate", 409, "import_run_changed", p("invoice_id", id(other)), map[string]any{"import_run_id": "run-10"})
}

// pages reads path a page of one at a time from the start, by after, and gives the ids in
// the order read with each page's total.
func pages(f *fixture, path, list string) ([]string, []any) {
	f.t.Helper()
	sep := "?"
	if strings.Contains(path, "?") {
		sep = "&"
	}
	var ids []string
	var totals []any
	after := ""
	for range 10 {
		q := path + sep + "limit=1"
		if after != "" {
			q += "&after=" + after
		}
		got := f.read(q, 200)
		totals = append(totals, got["total"])
		rows := listOf(got, list)
		if len(rows) == 0 {
			return ids, totals
		}
		after = id(rows[0])
		ids = append(ids, after)
	}
	f.t.Fatalf("%s: more pages than rows", path)
	return nil, nil
}

func TestTheInvoiceListPagesInItsOwnOrder(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	a := draft(f, invoiceBody(sid, "number", "A", "invoice_date", "2026-11-02"))
	b := draft(f, invoiceBody(sid, "number", "B"))
	c := draft(f, invoiceBody(sid, "number", "C"))
	d := draft(f, invoiceBody(supplier(f, "Other"), "number", "D", "invoice_date", "2026-12-01"))
	// b and c tie on the date and the creation time, so the id orders them.
	if _, err := f.pool.Exec(context.Background(),
		`UPDATE invoices SET created_at = '2026-11-01T00:00:00Z' WHERE id IN ($1::uuid, $2::uuid)`, id(b), id(c)); err != nil {
		t.Fatal(err)
	}
	whole := invoices(f, "")
	if len(whole) != 4 || whole[0] != id(d) || whole[1] != id(a) {
		t.Fatalf("%v", whole)
	}
	got, totals := pages(f, "/invoices", "invoices")
	same(t, []any{strings.Join(got, ",")}, strings.Join(whole, ","))
	same(t, totals, float64(4), float64(4), float64(4), float64(4), float64(4))
	got, totals = pages(f, "/invoices?supplier_id="+sid, "invoices")
	same(t, []any{strings.Join(got, ",")}, strings.Join(whole[1:], ","))
	same(t, totals, float64(3), float64(3), float64(3), float64(3))
	if all := f.read("/invoices", 200); all["total"] != float64(4) || len(listOf(all, "invoices")) != 4 {
		t.Fatalf("%v", all)
	}
	if got := f.read("/invoices?after="+noID, 409); got["code"] != "cursor_stale" {
		t.Fatalf("%v", got)
	}
	f.read("/invoices?after=nope", 422)
	f.read("/invoices?limit=0", 422)
	f.read("/invoices?limit=501", 422)
}
