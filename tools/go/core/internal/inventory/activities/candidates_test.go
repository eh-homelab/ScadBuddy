package activities

import (
	"context"
	"fmt"
	"testing"
)

// What an invoice line could be, and what stock it could adopt (#9006, plan Task 6): ports
// of tests/filament/test_invoice_candidates.py, by name, for lines of every kind.

func candidatesOf(f *fixture, invoiceID string) []map[string]any {
	f.t.Helper()
	got := f.read("/invoices/"+invoiceID+"/candidates", 200)
	return listOf(got, "candidates")
}

func adoptOf(c map[string]any) []map[string]any { return listOf(c, "adopt") }

func itemsOf(c map[string]any) []map[string]any { return listOf(c, "items") }

func exec(f *fixture, sql string, args ...any) {
	f.t.Helper()
	if _, err := f.pool.Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatalf("%s: %v", sql, err)
	}
}

// costed gives the spool its own cost, and its unit a known cost.
func costed(f *fixture, spool string) {
	f.t.Helper()
	exec(f, `UPDATE filament_spools SET cost_per_kg = 21.5 WHERE id = $1::uuid`, spool)
	exec(f, `UPDATE stock_units SET cost_unknown = false, cost_minor = 2150
		WHERE id = (SELECT unit_id FROM filament_spools WHERE id = $1::uuid)`, spool)
}

func spoolsOf(adopt []map[string]any) []any {
	out := []any{}
	for _, a := range adopt {
		out = append(out, fmt.Sprintf("%v/%v/%v", a["spool_id"], a["costed"], a["archived"]))
	}
	return out
}

func TestCandidatesSplitUncostedAndCosted(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Bambu Lab")
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	bare := unitSpool(f, typeID, "", false)
	priced := unitSpool(f, typeID, "", false)
	costed(f, priced)
	gone := unitSpool(f, typeID, "", true)
	unitSpool(f, spoolType(f, "PLA-BLK", "Black", 1000), "", false)
	invoice := draft(f, invoiceBody(sid, "lines", []any{map[string]any{"description": "PLA white", "quantity": 1,
		"unit_price": "40", "item_id": typeID}}))
	cs := candidatesOf(f, id(invoice))
	if len(cs) != 1 || cs[0]["position"] != linesOf(invoice)[0]["position"] {
		t.Fatalf("%v", cs)
	}
	// Uncosted first; an archived spool was still bought (#6707), so it is listed, marked.
	same(t, spoolsOf(adoptOf(cs[0])), bare+"/false/false", gone+"/false/true", priced+"/true/false")
	for _, a := range adoptOf(cs[0]) {
		if a["item_id"] != typeID || a["unit_id"] == nil || a["lot_id"] != nil {
			t.Fatalf("%v", a)
		}
	}
	f.keep("Candidates", mustJSON(t, f.read("/invoices/"+id(invoice)+"/candidates", 200)))
}

func TestAMissingInvoiceHasNoCandidatesAnswer(t *testing.T) {
	f := newFixture(t)
	f.read("/invoices/"+noID+"/candidates", 404)
	f.read("/invoices/nope/candidates", 422)
}

// test_a_proposed_type_matches_by_material_and_rgba: Go matches no spool type by material
// and colour. A line that proposes an item finds the items its description names.
func TestAProposedItemFindsItsItemByName(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Shop")
	bolt := item(f, "hardware", "M3 bolt")
	item(f, "hardware", "M3 bolts kit")
	invoice := draft(f, invoiceBody(sid, "lines", []any{map[string]any{"description": "Socket head M3 BOLT, 50 pack",
		"quantity": 1, "unit_price": "40", "proposed_item": map[string]any{"kind": "hardware", "name": "Socket M3 bolt"}}}))
	got := itemsOf(candidatesOf(f, id(invoice))[0])
	if len(got) != 1 || got[0]["item_id"] != bolt || got[0]["by"] != "name" || got[0]["offer_id"] != nil {
		t.Fatalf("%v", got)
	}
}

func TestALineWithNoItemHasNoCandidates(t *testing.T) {
	f := newFixture(t)
	unitSpool(f, spoolType(f, "PLA-WHT", "White", 1000), "", false)
	invoice := draft(f, invoiceBody(supplier(f, "Shop"), "lines", []any{map[string]any{"description": "a gift card",
		"quantity": 1, "unit_price": "40"}}))
	c := candidatesOf(f, id(invoice))[0]
	if len(itemsOf(c)) != 0 || len(adoptOf(c)) != 0 {
		t.Fatalf("%v", c)
	}
}

func TestATypeCostDoesNotMakeASpoolCosted(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-PRICED", "White", 1000)
	exec(f, `UPDATE filament_spool_types SET cost_per_kg = 19 WHERE id = $1::uuid`, typeID)
	bare := unitSpool(f, typeID, "", false)
	invoice := draft(f, invoiceBody(supplier(f, "Shop"), "lines", []any{map[string]any{"description": "PLA white",
		"quantity": 1, "unit_price": "40", "item_id": typeID}}))
	same(t, spoolsOf(adoptOf(candidatesOf(f, id(invoice))[0])), bare+"/false/false")
}

// test_a_spool_linked_to_an_invoice_line_is_costed: Go does not list it. Stock that an
// invoice line received, this one or another, is not adoptable (plan Task 6).
func TestStockOnAnotherLineIsNotAdoptable(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Shop")
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	invoice := draft(f, invoiceBody(sid, "lines", []any{map[string]any{"description": "PLA white", "quantity": 1,
		"unit_price": "40", "item_id": typeID}}))
	unitSpool(f, typeID, id(linesOf(invoice)[0]), false)
	other := draft(f, invoiceBody(sid, "number", "O", "lines", []any{map[string]any{"description": "PLA", "quantity": 1,
		"unit_price": "40", "item_id": typeID}}))
	unitSpool(f, typeID, id(linesOf(other)[0]), false)
	ream := item(f, "general_consumable", "A4 ream")
	f.call("inventory.ReceiveLot", 201, p("item_id", ream), map[string]any{"qty": "5", "unit_cost_minor": "500"})
	exec(f, `UPDATE stock_lots SET origin = 'invoice_line', invoice_line_id = $1::uuid`, id(linesOf(other)[0]))
	bought := draft(f, invoiceBody(sid, "number", "R", "lines", []any{map[string]any{"description": "Paper", "quantity": 1,
		"unit_price": "4", "item_id": ream}}))
	if got := adoptOf(candidatesOf(f, id(invoice))[0]); len(got) != 0 {
		t.Fatalf("%v", got)
	}
	if got := adoptOf(candidatesOf(f, id(bought))[0]); len(got) != 0 {
		t.Fatalf("%v", got)
	}
}

func TestAHardwareLineFindsItsItemBySku(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "McMaster")
	bolt := item(f, "hardware", "M3 bolt")
	o := offer(f, sid, bolt, "91290A115")
	// Another supplier's offer with the SKU is not this supplier's.
	offer(f, supplier(f, "Other"), item(f, "hardware", "M3 nut"), "91290A115")
	invoice := draft(f, invoiceBody(sid, "lines", []any{map[string]any{"description": "Socket head screw", "sku": " 91290a115 ",
		"quantity": 1, "unit_price": "9"}}))
	got := itemsOf(candidatesOf(f, id(invoice))[0])
	if len(got) != 1 || got[0]["item_id"] != bolt || got[0]["offer_id"] != id(o) || got[0]["by"] != "sku" {
		t.Fatalf("%v", got)
	}
}

func TestAnMpnMatchesWhenTheSkuDoesNot(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "DigiKey")
	chip := id(f.call("inventory.ItemCreate", 201, nil, map[string]any{"kind_id": "hardware", "name": "Driver chip",
		"properties": map[string]any{"mpn": "TMC2209-LA"}}))
	o := offer(f, sid, chip, "296-TMC2209")
	invoice := draft(f, invoiceBody(sid, "lines", []any{map[string]any{"description": "Stepper driver", "sku": "tmc2209-la",
		"quantity": 2, "unit_price": "3"}}))
	got := itemsOf(candidatesOf(f, id(invoice))[0])
	if len(got) != 1 || got[0]["item_id"] != chip || got[0]["by"] != "mpn" || got[0]["offer_id"] != id(o) {
		t.Fatalf("%v", got)
	}
}

// A line's colour_code matches the items whose colour_code property is that code, in any
// case.
func TestAColourCodeMatchesTheItemsColourCode(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Bambu Lab")
	tag := id(f.call("inventory.ItemCreate", 201, nil, map[string]any{"kind_id": "hardware", "name": "Basic red tag",
		"properties": map[string]any{"colour_code": "10200"}}))
	invoice := draft(f, invoiceBody(sid, "lines", []any{map[string]any{"description": "PLA Basic", "colour_code": "10200",
		"quantity": 1, "unit_price": "3"}}))
	got := itemsOf(candidatesOf(f, id(invoice))[0])
	if len(got) != 1 || got[0]["item_id"] != tag || got[0]["by"] != "colour" {
		t.Fatalf("%v", got)
	}
}

// Reams received by hand (no invoice line) are a lot the line can adopt, and stock of a
// matched item is listed as the line's item's is.
func TestReamsReceivedByHandAreAdoptable(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Office")
	ream := item(f, "general_consumable", "A4 ream")
	offer(f, sid, ream, "A4-500")
	lot := f.call("inventory.ReceiveLot", 201, p("item_id", ream), map[string]any{"qty": "5", "unit_cost_minor": "400"})
	invoice := draft(f, invoiceBody(sid, "lines", []any{map[string]any{"description": "Copy paper", "sku": "A4-500",
		"quantity": 5, "unit_price": "4"}}))
	got := adoptOf(candidatesOf(f, id(invoice))[0])
	lotID := id(lot)
	if len(got) != 1 || got[0]["lot_id"] != lotID || got[0]["item_id"] != ream || got[0]["unit_id"] != nil ||
		got[0]["spool_id"] != nil || got[0]["archived"] != false {
		t.Fatalf("%v (lot %v)", got, lot)
	}
}
