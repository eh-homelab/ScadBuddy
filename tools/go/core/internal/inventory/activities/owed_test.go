package activities

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"go.temporal.io/sdk/testsuite"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// Owed units, a line's back-order (#8778 Ruling D7, plan Task 2): Review Focus 5, by name.

func receiveOwed(f *fixture, invoiceID, lineID string, status int, body map[string]any) map[string]any {
	f.t.Helper()
	return f.call("inventory.InvoiceReceiveOwed", status, p("invoice_id", invoiceID, "line_id", lineID), body)
}

// owedTools is a confirmed invoice of one line of 3 tools at 10.00, no tax, no shipping:
// 1 came and 2 are owed.
func owedTools(f *fixture) (invoice, line map[string]any) {
	f.t.Helper()
	tool := item(f, "tool", "Drill bit")
	d := untaxed(f, supplier(f, "Acme"), map[string]any{"description": "Drill bit", "quantity": 3, "unit_price": "10",
		"item_id": tool, "received_units": "1", "owed_units": "2"})
	done := confirmInvoice(f, id(d))
	return done, linesOf(done)[0]
}

// madeCosts is the cost in minor units of each unit the line's made names.
func madeCosts(f *fixture, l map[string]any) []any {
	f.t.Helper()
	out := []any{}
	for _, m := range madeOf(l) {
		out = append(out, unitOf(f, id(m))["cost_minor"])
	}
	return out
}

// Billed 3, 1 came, 2 owed, 30.00 allocated: each unit costs 10.00, and the one unit that
// came is made at 10.00, not 30.00.
func TestAnOwedLineCostsEachUnitOverReceivedAndOwed(t *testing.T) {
	f := newFixture(t)
	_, l := owedTools(f)
	if l["allocated_cost"] != "30.0000" || l["unit_cost"] != "10.0000" || l["owed_units"] != "2" ||
		l["received_units"] != "1" || l["short_units"] != "0" || l["free_units"] != "0" {
		t.Fatalf("%v", l)
	}
	same(t, madeCosts(f, l), "1000")
}

// K3 ruling 4 holds for a line that owes nothing: 2 of 3 came, so 30.00 is spread over 2.
func TestAShortLineStillSpreadsOverWhatCame(t *testing.T) {
	f := newFixture(t)
	tool := item(f, "tool", "Drill bit")
	d := untaxed(f, supplier(f, "Acme"), map[string]any{"description": "Drill bit", "quantity": 3, "unit_price": "10",
		"item_id": tool, "received_units": "2"})
	l := linesOf(confirmInvoice(f, id(d)))[0]
	if l["unit_cost"] != "15.0000" || l["owed_units"] != "0" || l["short_units"] != "1" {
		t.Fatalf("%v", l)
	}
	same(t, madeCosts(f, l), "1500", "1500")
}

// received_units 0 is refused unless the line owes units; with owed units it is taken,
// and the confirm makes nothing for it.
func TestReceivedZeroNeedsOwed(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	tool := item(f, "tool", "Drill bit")
	body := func(owed string) map[string]any {
		return invoiceBody(sid, "subtotal", "30", "shipping", "0", "tax", "0", "total", "30", "lines", []any{
			map[string]any{"description": "Drill bit", "quantity": 3, "unit_price": "10", "item_id": tool,
				"received_units": "0", "owed_units": owed}})
	}
	f.refused("inventory.InvoiceCreate", 422, "bad_input", nil, body("0"))
	d := draft(f, body("3"))
	l := linesOf(d)[0]
	if l["received_units"] != "0" || l["owed_units"] != "3" || l["unit_cost"] != "10.0000" || l["short_units"] != "0" {
		t.Fatalf("%v", l)
	}
	if made := madeOf(linesOf(confirmInvoice(f, id(d)))[0]); len(made) != 0 {
		t.Fatalf("%v", made)
	}
}

// Received and owed together are at most the billed units.
func TestReceivedAndOwedMayNotPassBilled(t *testing.T) {
	f := newFixture(t)
	f.refused("inventory.InvoiceCreate", 422, "bad_input", nil, invoiceBody(supplier(f, "Acme"),
		"subtotal", "30", "shipping", "0", "tax", "0", "total", "30", "lines", []any{
			map[string]any{"description": "Drill bit", "quantity": 3, "unit_price": "10", "received_units": "2", "owed_units": "2"}}))
}

func TestShortUnitsIsBilledLessReceivedAndOwed(t *testing.T) {
	f := newFixture(t)
	d := draft(f, invoiceBody(supplier(f, "Acme"), "subtotal", "50", "shipping", "0", "tax", "0", "total", "50", "lines", []any{
		map[string]any{"description": "Drill bit", "quantity": 5, "unit_price": "10", "received_units": "2", "owed_units": "1"}}))
	if l := linesOf(d)[0]; l["short_units"] != "2" || l["free_units"] != "0" || l["billed_units"] != "5" {
		t.Fatalf("%v", l)
	}
}

// The owed units come later at the line's unit cost: the line then owes none and has
// received all 3, and the answer's made holds only the 2 units this receive made.
func TestReceiveOwedTakesTheLinesUnitCost(t *testing.T) {
	f := newFixture(t)
	invoice, l := owedTools(f)
	got := receiveOwed(f, id(invoice), id(l), 200, map[string]any{"units": "2", "received_at": "2026-11-20"})
	if got["id"] != id(l) || got["owed_units"] != "0" || got["received_units"] != "3" || got["unit_cost"] != "10.0000" ||
		got["short_units"] != "0" {
		t.Fatalf("%v", got)
	}
	same(t, madeCosts(f, got), "1000", "1000")
	all := linesOf(f.read("/invoices/"+id(invoice), 200))[0]
	same(t, madeCosts(f, all), "1000", "1000", "1000")
}

func TestAReceiveOfMoreThanOwedIsRefused(t *testing.T) {
	f := newFixture(t)
	invoice, l := owedTools(f)
	got := f.refused("inventory.InvoiceReceiveOwed", 409, "more_than_owed", p("invoice_id", id(invoice), "line_id", id(l)),
		map[string]any{"units": "3"})
	if got["owed_units"] != "2" {
		t.Fatalf("%v", got)
	}
	f.refused("inventory.InvoiceReceiveOwed", 404, "invoice_line_not_found", p("invoice_id", id(invoice), "line_id", noID),
		map[string]any{"units": "1"})
	f.refused("inventory.InvoiceReceiveOwed", 404, "invoice_not_found", p("invoice_id", noID, "line_id", id(l)),
		map[string]any{"units": "1"})
	f.refused("inventory.InvoiceReceiveOwed", 422, "bad_input", p("invoice_id", id(invoice), "line_id", id(l)),
		map[string]any{"units": "0"})
}

// #11018: a received_at past store.ReceivedAhead is refused where it is entered, on the
// line's save and on an owed receive, not later by the confirm.
func TestAReceivedDayTooFarAheadIsRefusedWhereItIsEntered(t *testing.T) {
	f := newFixture(t)
	ahead := time.Now().UTC().Add(store.ReceivedAhead + 48*time.Hour).Format(time.DateOnly)
	tool := item(f, "tool", "Hex key")
	body := invoiceBody(supplier(f, "Hexes Ltd"), "lines", []any{map[string]any{"description": "Hex key", "quantity": 1,
		"unit_price": "100", "item_id": tool, "received_at": ahead}})
	got := f.refused("inventory.InvoiceCreate", 422, "bad_input", nil, body)
	if !strings.Contains(fmt.Sprint(got), "received_at") {
		t.Fatalf("%v", got)
	}

	invoice, l := owedTools(f)
	got = f.refused("inventory.InvoiceReceiveOwed", 422, "bad_input", p("invoice_id", id(invoice), "line_id", id(l)),
		map[string]any{"units": "1", "received_at": ahead})
	if !strings.Contains(fmt.Sprint(got), "received_at") {
		t.Fatalf("%v", got)
	}
	tomorrow := time.Now().UTC().Add(24 * time.Hour).Format(time.DateOnly)
	receiveOwed(f, id(invoice), id(l), 200, map[string]any{"units": "1", "received_at": tomorrow})
}

// An uncosted spool in adopt_ids takes the line's unit cost and the line, and is not
// received again.
func TestReceiveOwedAdoptsAnUncostedSpool(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	d := untaxed(f, supplier(f, "Acme"), map[string]any{"description": "PLA white", "quantity": 3, "unit_price": "10",
		"item_id": typeID, "received_units": "1", "owed_units": "2"})
	l := linesOf(confirmInvoice(f, id(d)))[0]
	spool := unitSpool(f, typeID, "", false)
	got := receiveOwed(f, id(d), id(l), 200, map[string]any{"units": "1", "adopt_ids": []any{spool}})
	if s := spoolOf(f, spool); s["cost_per_kg"] != "10.0000" || s["invoice_line_id"] != id(l) {
		t.Fatalf("%v", s)
	}
	made := madeOf(got)
	if len(made) != 1 || made[0]["spool_id"] != spool || got["owed_units"] != "1" || got["received_units"] != "2" {
		t.Fatalf("%v", got)
	}
	if fmt.Sprint(got["adopt_ids"]) != fmt.Sprintf("[%s]", spool) {
		t.Fatalf("adopt_ids %v", got["adopt_ids"])
	}
	if n := len(spoolRows(f, id(d))); n != 2 {
		t.Fatalf("%d spools on the invoice", n)
	}
}

// #9879: a line stored with received_units 0 adopts a spool of its owed units. The CHECK
// invoice_lines_adopt_ids (cardinality(adopt_ids) <= received_units) holds because the adopt
// and the increase of received_units are one UPDATE: the row holds both.
func TestReceiveOwedAdoptsOnALineThatReceivedNothing(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	d := untaxed(f, supplier(f, "Acme"), map[string]any{"description": "PLA white", "quantity": 2, "unit_price": "10",
		"item_id": typeID, "received_units": "0", "owed_units": "2"})
	l := linesOf(confirmInvoice(f, id(d)))[0]
	if l["received_units"] != "0" || l["owed_units"] != "2" {
		t.Fatalf("%v", l)
	}
	spool := unitSpool(f, typeID, "", false)
	got := receiveOwed(f, id(d), id(l), 200, map[string]any{"units": "1", "adopt_ids": []any{spool}})
	if got["received_units"] != "1" || got["owed_units"] != "1" || fmt.Sprint(got["adopt_ids"]) != fmt.Sprintf("[%s]", spool) {
		t.Fatalf("%v", got)
	}
	var one bool
	var adopted []string
	if err := f.pool.QueryRow(context.Background(), `SELECT received_units = 1, adopt_ids::text[] FROM invoice_lines
		WHERE id = $1::uuid`, id(l)).Scan(&one, &adopted); err != nil {
		t.Fatal(err)
	}
	if !one || len(adopted) != 1 || adopted[0] != spool {
		t.Fatalf("received_units is 1: %v, adopt_ids %v", one, adopted)
	}
}

// The same key and body answer the first receive again and receive nothing more; the key
// with another body is 422 idempotency-key-reused.
func TestReceiveOwedRepeatsByItsKey(t *testing.T) {
	f := newFixture(t)
	invoice, l := owedTools(f)
	params := p("invoice_id", id(invoice), "line_id", id(l))
	key := newKey()
	first, err := f.tryKey("inventory.InvoiceReceiveOwed", key, params, map[string]any{"units": "1"})
	if err != nil || first.Status != 200 {
		t.Fatalf("%v %d %s", err, first.Status, first.Body)
	}
	again, err := f.tryKey("inventory.InvoiceReceiveOwed", key, params, map[string]any{"units": "1"})
	if err != nil || again.Status != 200 || string(again.Body) != string(first.Body) {
		t.Fatalf("%v %d %s", err, again.Status, again.Body)
	}
	other, err := f.tryKey("inventory.InvoiceReceiveOwed", key, params, map[string]any{"units": "2"})
	if err != nil {
		t.Fatal(err)
	}
	var problem map[string]any
	if err := json.Unmarshal(other.Body, &problem); err != nil || other.Status != 422 ||
		problem["type"] != "https://scadbuddy.dev/problems/crud/idempotency-key-reused" {
		t.Fatalf("%d %s", other.Status, other.Body)
	}
	if got := linesOf(f.read("/invoices/"+id(invoice), 200))[0]; got["owed_units"] != "1" || len(madeOf(got)) != 2 {
		t.Fatalf("%v", got)
	}
}

func TestReceiveOwedOnADraftIsRefused(t *testing.T) {
	f := newFixture(t)
	d := untaxed(f, supplier(f, "Acme"), map[string]any{"description": "Drill bit", "quantity": 3, "unit_price": "10",
		"received_units": "1", "owed_units": "2"})
	f.refused("inventory.InvoiceReceiveOwed", 409, "invoice_not_confirmed", p("invoice_id", id(d), "line_id", id(linesOf(d)[0])),
		map[string]any{"units": "1"})
}

// A re-spread re-costs the owed line's stock over received plus owed: 33.00 over 3 units
// is 11.00 each, not 33.00 on the one unit that came.
func TestARespreadKeepsTheOwedDenominator(t *testing.T) {
	f := newFixture(t)
	invoice, l := owedTools(f)
	got := amend(f, id(invoice), map[string]any{"subtotal": "30", "tax": "0", "shipping": "3", "total": "33", "respread": true})
	after := linesOf(got)[0]
	if after["allocated_cost"] != "33.0000" || after["unit_cost"] != "11.0000" {
		t.Fatalf("%v", after)
	}
	same(t, madeCosts(f, l), "1100")
	received := receiveOwed(f, id(invoice), id(l), 200, map[string]any{"units": "2"})
	same(t, madeCosts(f, received), "1100", "1100")
}

// A core that starts before the API has applied store.OwedMigration (no owed_units column)
// reads and writes every line that owes nothing, answers owed_units "0", refuses a line that
// owes with 503 owed_units_unavailable, and a receive of owed units with more_than_owed.
func TestOwedUnitsBeforeTheirMigration(t *testing.T) {
	pool, rest := testdb.Migrated(t, store.OwedMigration)
	env := (&testsuite.WorkflowTestSuite{}).NewTestActivityEnvironment()
	Register(env, New(pool, "USD"))
	f := &fixture{t: t, pool: pool, env: env, answers: map[string]json.RawMessage{}}
	tool := item(f, "tool", "Drill bit")
	sid := supplier(f, "Acme")
	d := untaxed(f, sid, map[string]any{"description": "Drill bit", "quantity": 3, "unit_price": "10", "item_id": tool,
		"received_units": "2"})
	l := linesOf(d)[0]
	if l["owed_units"] != "0" || l["unit_cost"] != "15.0000" {
		t.Fatalf("%v", l)
	}
	owing := invoiceBody(sid, "subtotal", "30", "shipping", "0", "tax", "0", "total", "30", "lines", []any{
		map[string]any{"description": "Drill bit", "quantity": 3, "unit_price": "10", "item_id": tool,
			"received_units": "1", "owed_units": "2"}})
	f.refused("inventory.InvoiceCreate", 503, "owed_units_unavailable", nil, owing)
	done := confirmInvoice(f, id(d))
	got := f.refused("inventory.InvoiceReceiveOwed", 409, "more_than_owed", p("invoice_id", id(done), "line_id", id(l)),
		map[string]any{"units": "1"})
	if got["owed_units"] != "0" {
		t.Fatalf("%v", got)
	}
	rest()
	if l := linesOf(draft(f, owing))[0]; l["owed_units"] != "2" {
		t.Fatalf("%v", l)
	}
}
