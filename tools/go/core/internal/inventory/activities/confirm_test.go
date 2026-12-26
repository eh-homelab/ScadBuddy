package activities

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/flow"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
)

// One confirm for every invoice line (#9006, plan Task 8): the Review Focus tests 1-3, the
// owner's parity test, the proof's mixed invoice, and the ports of
// tests/filament/test_invoice_confirm.py, by name.

func confirmInvoice(f *fixture, invoiceID string) map[string]any {
	f.t.Helper()
	return f.call("inventory.InvoiceConfirm", 200, p("invoice_id", invoiceID), nil)
}

func confirmRefused(f *fixture, invoiceID string, status int, code string) map[string]any {
	f.t.Helper()
	return f.refused("inventory.InvoiceConfirm", status, code, p("invoice_id", invoiceID), nil)
}

// oneLine is test_invoice_confirm.py Shop.one: one line of two at 20, 40 plus 2.80 tax.
// kv sets or (with nil) removes a field of the line.
func oneLine(f *fixture, sid string, kv ...any) map[string]any {
	f.t.Helper()
	l := map[string]any{"description": "A00-B01", "quantity": 2, "unit_price": "20", "line_subtotal": "40"}
	for i := 0; i+1 < len(kv); i += 2 {
		if kv[i+1] == nil {
			delete(l, kv[i].(string))
			continue
		}
		l[kv[i].(string)] = kv[i+1]
	}
	return draft(f, invoiceBody(sid, "subtotal", "40", "shipping", "0", "tax", "2.80", "total", "42.80", "lines", []any{l}))
}

// untaxed is a draft of lines with no tax and no shipping, each {description, quantity,
// unit_price, ...}: its subtotal and total are the lines' subtotals.
func untaxed(f *fixture, sid string, lines ...map[string]any) map[string]any {
	f.t.Helper()
	total := 0.0
	out := []any{}
	for _, l := range lines {
		var price float64
		fmt.Sscan(str(l["unit_price"]), &price)
		total += price * float64(l["quantity"].(int))
		out = append(out, l)
	}
	sum := fmt.Sprintf("%.2f", total)
	return draft(f, invoiceBody(sid, "subtotal", sum, "shipping", "0", "tax", "0", "total", sum, "lines", out))
}

func count(f *fixture, table string) int {
	f.t.Helper()
	return countRows(f.t, f, "SELECT count(*) FROM "+table)
}

// stockCounts is every row a confirm makes, by table.
func stockCounts(f *fixture) string {
	f.t.Helper()
	out := ""
	for _, table := range []string{"stock_lots", "stock_units", "stock_moves", "filament_spools", "filament_spool_events",
		"supplier_offers", "offer_price_points", "items", "relations"} {
		out += fmt.Sprintf("%s=%d ", table, count(f, table))
	}
	return out
}

func statusOf(f *fixture, invoiceID string) string {
	f.t.Helper()
	return str(f.read("/invoices/"+invoiceID, 200)["status"])
}

// nothingWasMade is Shop.nothing_was_made: the invoice is a draft, with spools spools and
// no price point.
func nothingWasMade(f *fixture, invoiceID string, spools int) {
	f.t.Helper()
	if got := statusOf(f, invoiceID); got != "draft" {
		f.t.Fatalf("status %s", got)
	}
	if n, points := count(f, "filament_spools"), count(f, "offer_price_points"); n != spools || points != 0 {
		f.t.Fatalf("%d spools, %d price points", n, points)
	}
}

// spoolRows is Shop.spool_rows: the spools of the invoice's lines, by number.
func spoolRows(f *fixture, invoiceID string) []map[string]any {
	f.t.Helper()
	return jsonRows(f, `SELECT jsonb_build_object('id', s.id::text, 'cost_per_kg', s.cost_per_kg::text, 'grams_left', s.grams_left,
		'invoice_line_id', s.invoice_line_id::text, 'type_id', s.type_id::text, 'archived', s.archived_at IS NOT NULL)
		FROM filament_spools s JOIN invoice_lines l ON l.id = s.invoice_line_id WHERE l.invoice_id = $1::uuid ORDER BY s.number`,
		invoiceID)
}

func pla(f *fixture) string {
	f.t.Helper()
	var material string
	if err := f.pool.QueryRow(context.Background(), `SELECT id::text FROM filament_materials WHERE name = 'PLA'`).Scan(&material); err != nil {
		f.t.Fatal(err)
	}
	return material
}

func spoolOf(f *fixture, spool string) map[string]any {
	f.t.Helper()
	rows := jsonRows(f, `SELECT jsonb_build_object('type_id', type_id::text, 'cost_per_kg', cost_per_kg::text,
		'invoice_line_id', invoice_line_id::text, 'archived', archived_at IS NOT NULL, 'unit_id', unit_id::text)
		FROM filament_spools WHERE id = $1::uuid`, spool)
	if len(rows) != 1 {
		f.t.Fatalf("spool %s: %v", spool, rows)
	}
	return rows[0]
}

func unitOf(f *fixture, unit string) map[string]any {
	f.t.Helper()
	rows := jsonRows(f, `SELECT jsonb_build_object('cost_minor', trim_scale(cost_minor)::text, 'cost_unknown', cost_unknown,
		'origin', origin, 'invoice_line_id', invoice_line_id::text, 'item_id', item_id::text)
		FROM stock_units WHERE id = $1::uuid`, unit)
	if len(rows) != 1 {
		f.t.Fatalf("unit %s: %v", unit, rows)
	}
	return rows[0]
}

func events(f *fixture, spool, kind string) []map[string]any {
	f.t.Helper()
	return jsonRows(f, `SELECT jsonb_build_object('actor', actor, 'ref_kind', ref_kind, 'ref_id', ref_id, 'data', data)
		FROM filament_spool_events WHERE spool_id = $1::uuid AND kind = $2 ORDER BY seq`, spool, kind)
}

func madeOf(l map[string]any) []map[string]any { return listOf(l, "made") }

func termItem(f *fixture, name string, months int) string {
	f.t.Helper()
	return id(f.call("inventory.ItemCreate", 201, nil, map[string]any{"kind_id": "service_plan", "name": name,
		"steps": map[string]any{"receive": map[string]any{"params": map[string]any{"term_months": months}}}}))
}

// link names the entity (kind:ref) on the line, as Task 11's links will.
func link(f *fixture, lineID, kind, ref string) {
	f.t.Helper()
	ctx := context.Background()
	if err := store.Tx(ctx, f.pool, store.Actor(browser), func(tx pgx.Tx) error {
		entity, err := store.EnsureEntity(ctx, tx, kind, ref)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO invoice_line_links (line_id, entity_id, created_by) VALUES ($1::uuid, $2, '{}')`,
			lineID, entity)
		return err
	}); err != nil {
		f.t.Fatal(err)
	}
}

// -- Review Focus 1-3 --------------------------------------------------------------------

// A confirm run twice with one key replays its answer; a second confirm with another key
// answers the confirmed invoice; neither writes a second row.
func TestAConfirmRunTwiceMakesStockOnce(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	white := spoolType(f, "PLA-WHT", "White", 1000)
	ream := item(f, "general_consumable", "A4 ream")
	tool := item(f, "tool", "Label printer")
	invoice := untaxed(f, sid,
		map[string]any{"description": "PLA white", "quantity": 2, "unit_price": "20", "item_id": white},
		map[string]any{"description": "Copy paper", "quantity": 5, "unit_price": "4", "item_id": ream, "pack_size": "500"},
		map[string]any{"description": "Label printer", "quantity": 1, "unit_price": "120", "item_id": tool})
	key := newKey()
	first, err := f.tryKey("inventory.InvoiceConfirm", key, p("invoice_id", id(invoice)), nil)
	if err != nil || first.Status != 200 {
		t.Fatalf("%v %d %s", err, first.Status, first.Body)
	}
	after := stockCounts(f)
	again, err := f.tryKey("inventory.InvoiceConfirm", key, p("invoice_id", id(invoice)), nil)
	if err != nil || again.Status != 200 || string(again.Body) != string(first.Body) {
		t.Fatalf("the same key replays: %v %d %s", err, again.Status, again.Body)
	}
	other := confirmInvoice(f, id(invoice))
	if other["status"] != "confirmed" || fmt.Sprint(other["new_type_ids"]) != "[]" {
		t.Fatalf("%v", other)
	}
	if got := stockCounts(f); got != after {
		t.Fatalf("a second confirm wrote rows:\n%s\n%s", after, got)
	}
	if after != "stock_lots=1 stock_units=3 stock_moves=4 filament_spools=2 filament_spool_events=2 supplier_offers=3 "+
		"offer_price_points=3 items=3 relations=0 " {
		t.Fatalf("%s", after)
	}
}

// A mixed invoice whose unit line names an archived item: nothing is written, the invoice
// stays a draft, and the refusal names the line's position.
func TestOneBadLineConfirmsNothing(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	white := spoolType(f, "PLA-WHT", "White", 1000)
	ream := item(f, "general_consumable", "A4 ream")
	tool := item(f, "tool", "Label printer")
	plan := termItem(f, "Care plan", 24)
	invoice := untaxed(f, sid,
		map[string]any{"description": "PLA white", "quantity": 2, "unit_price": "20", "item_id": white},
		map[string]any{"description": "Copy paper", "quantity": 5, "unit_price": "4", "item_id": ream, "pack_size": "500"},
		map[string]any{"description": "Label printer", "quantity": 1, "unit_price": "120", "item_id": tool},
		map[string]any{"description": "Care plan", "quantity": 1, "unit_price": "30", "item_id": plan},
		map[string]any{"description": "Repair", "quantity": 1, "unit_price": "15", "kind": "expense"})
	f.call("inventory.ItemArchive", 200, p("item_id", tool), nil)
	before := stockCounts(f)
	got := confirmRefused(f, id(invoice), 409, "invoice_line_refused")
	if got["position"] != float64(3) {
		t.Fatalf("%v", got)
	}
	if statusOf(f, id(invoice)) != "draft" || stockCounts(f) != before {
		t.Fatalf("%s\n%s", before, stockCounts(f))
	}
}

// #9277: a line with its own received_at receives its units, spools included, and its lot
// on that day; a line with none is received when the confirm runs.
func TestALineIsReceivedOnItsDate(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	tool := item(f, "tool", "Scraper")
	white := spoolType(f, "PLA-WHT", "White", 1000)
	paper := item(f, "general_consumable", "A4 ream")
	invoice := untaxed(f, sid,
		map[string]any{"description": "Scraper", "quantity": 2, "unit_price": "5", "item_id": tool, "received_at": "2026-10-15"},
		map[string]any{"description": "PLA white", "quantity": 1, "unit_price": "20", "item_id": white, "received_at": "2026-10-16"},
		map[string]any{"description": "Paper", "quantity": 1, "unit_price": "4", "item_id": paper, "received_at": "2026-10-17"},
		map[string]any{"description": "Scraper", "quantity": 1, "unit_price": "5", "item_id": tool})
	lines := linesOf(confirmInvoice(f, id(invoice)))
	same(t, receivedOn(f, id(lines[0])), "2026-10-15", "2026-10-15")
	same(t, receivedOn(f, id(lines[1])), "2026-10-16")
	same(t, receivedOn(f, id(lines[2])), "2026-10-17")
	var today string
	if err := f.pool.QueryRow(context.Background(), `SELECT (now() AT TIME ZONE 'UTC')::date::text`).Scan(&today); err != nil {
		t.Fatal(err)
	}
	same(t, receivedOn(f, id(lines[3])), today)
}

// 10 billed and 11 received: each unit costs allocated_cost / 11, and the line shows one
// free unit; 10 billed and 9 received costs allocated_cost / 9; a filament line spreads the
// same rule over its spools' grams.
func TestReceivedApartFromBilled(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	tool := item(f, "tool", "Scraper")
	ream := item(f, "general_consumable", "A4 ream")
	white := spoolType(f, "PLA-WHT", "White", 1000)
	invoice := untaxed(f, sid,
		map[string]any{"description": "Scraper", "quantity": 10, "unit_price": "1", "item_id": tool, "received_units": "11"},
		map[string]any{"description": "Paper", "quantity": 10, "unit_price": "1", "item_id": ream, "received_units": "9"},
		map[string]any{"description": "PLA", "quantity": 2, "unit_price": "20", "item_id": white, "received_units": "3"})
	done := linesOf(confirmInvoice(f, id(invoice)))
	if done[0]["free_units"] != "1" || done[0]["unit_cost"] != "0.9091" || done[1]["short_units"] != "1" {
		t.Fatalf("%v", done)
	}
	units := madeOf(done[0])
	if len(units) != 11 {
		t.Fatalf("%d units", len(units))
	}
	for _, u := range units {
		if got := unitOf(f, id(u)); got["cost_minor"] != "90.909091" || got["origin"] != "invoice_line" ||
			got["invoice_line_id"] != id(done[0]) {
			t.Fatalf("%v", got)
		}
	}
	lots := madeOf(done[1])
	var qty, cost, origin string
	if err := f.pool.QueryRow(context.Background(), `SELECT trim_scale(received_qty)::text, trim_scale(unit_cost_minor)::text,
		origin FROM stock_lots WHERE id = $1::uuid`, id(lots[0])).Scan(&qty, &cost, &origin); err != nil {
		t.Fatal(err)
	}
	if len(lots) != 1 || qty != "9" || cost != "111.111111" || origin != "invoice_line" {
		t.Fatalf("%v %s %s %s", lots, qty, cost, origin)
	}
	spools := spoolRows(f, id(invoice))
	if len(spools) != 3 || spools[0]["cost_per_kg"] != "13.3333" {
		t.Fatalf("%v", spools)
	}
}

// #9009: a line adopts at most what it received, not what it bills. One billed and two
// received adopts two units, which take the line's cost over two and are not received again;
// the CHECK refuses a third. Two billed and one received cannot adopt two.
func TestALineAdoptsWhatItReceived(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	scraper := item(f, "tool", "Scraper")
	f.call("inventory.ReceiveUnits", 201, p("item_id", scraper), map[string]any{"count": 2})
	units := []string{}
	for _, u := range jsonRows(f, `SELECT jsonb_build_object('id', id::text) FROM stock_units WHERE item_id = $1::uuid
		ORDER BY id`, scraper) {
		units = append(units, str(u["id"]))
	}
	if len(units) != 2 {
		t.Fatalf("%v", units)
	}
	short := untaxed(f, sid, map[string]any{"description": "Scraper", "quantity": 2, "unit_price": "1", "item_id": scraper})
	f.refused("inventory.InvoiceLinesReplace", 422, "bad_input", p("invoice_id", id(short)), map[string]any{"lines": []any{
		map[string]any{"description": "Scraper", "quantity": 2, "unit_price": "1", "item_id": scraper, "received_units": "1",
			"adopt_ids": units}}})
	invoice := untaxed(f, sid, map[string]any{"description": "Scraper", "quantity": 1, "unit_price": "1", "item_id": scraper,
		"received_units": "2", "adopt_ids": units})
	lineID := id(linesOf(invoice)[0])
	_, err := f.pool.Exec(context.Background(), `UPDATE invoice_lines SET adopt_ids = adopt_ids || gen_random_uuid()
		WHERE id = $1::uuid`, lineID)
	if pgErr := (*pgconn.PgError)(nil); !errors.As(err, &pgErr) || pgErr.ConstraintName != "invoice_lines_adopt_ids" {
		t.Fatalf("%v", err)
	}
	l := linesOf(confirmInvoice(f, id(invoice)))[0]
	if made := madeOf(l); len(made) != 2 || count(f, "stock_units") != 2 {
		t.Fatalf("%v", l)
	}
	for _, u := range units {
		if got := unitOf(f, u); got["cost_minor"] != "50" || got["invoice_line_id"] != lineID {
			t.Fatalf("%v", got)
		}
	}
}

// -- the owner's parity test (#7068) ----------------------------------------------------

// One table of steps, run on a filament item and on a hardware item, gives the same shape
// of answer: create a draft, set its lines, read the candidates, adopt one, confirm, read
// the price sheet, read the line's made rows.
func TestTheSameInvoiceFlowForFilamentAndHardware(t *testing.T) {
	cases := []struct {
		name  string
		setup func(f *fixture) (itemID string)
	}{
		{"filament", func(f *fixture) string {
			white := spoolType(f, "PLA-WHT", "White", 1000)
			unitSpool(f, white, "", false)
			return white
		}},
		{"hardware", func(f *fixture) string {
			scraper := item(f, "tool", "Scraper")
			f.call("inventory.ReceiveUnits", 201, p("item_id", scraper), map[string]any{"count": 1})
			return scraper
		}},
	}
	shapes := map[string]string{}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFixture(t)
			sid := supplier(f, "Acme")
			itemID := c.setup(f)
			steps := []string{}
			invoice := untaxed(f, sid, map[string]any{"description": "Thing", "sku": "T-1", "quantity": 2, "unit_price": "20",
				"item_id": itemID})
			steps = append(steps, fmt.Sprintf("draft %s %d", invoice["status"], len(linesOf(invoice))))
			lines := f.call("inventory.InvoiceLinesReplace", 200, p("invoice_id", id(invoice)), map[string]any{"lines": []any{
				map[string]any{"description": "Thing", "sku": "T-1", "quantity": 2, "unit_price": "20", "item_id": itemID}}})
			steps = append(steps, fmt.Sprintf("lines %d", len(linesOf(lines))))
			adopt := adoptOf(candidatesOf(f, id(invoice))[0])
			steps = append(steps, fmt.Sprintf("candidates %d", len(adopt)))
			pick := str(adopt[0]["unit_id"])
			f.call("inventory.InvoiceLinesReplace", 200, p("invoice_id", id(invoice)), map[string]any{"lines": []any{
				map[string]any{"description": "Thing", "sku": "T-1", "quantity": 2, "unit_price": "20", "item_id": itemID,
					"adopt_ids": []string{pick}}}})
			steps = append(steps, "adopted")
			done := confirmInvoice(f, id(invoice))
			l := linesOf(done)[0]
			steps = append(steps, fmt.Sprintf("confirm %s %s %s", done["status"], l["unit_cost"], fmt.Sprint(l["offer_id"] != nil)))
			sheet := listOf(f.read("/suppliers/"+sid+"/price-sheet", 200), "rows")
			newest := sheet[0]["newest"].(map[string]any)
			steps = append(steps, fmt.Sprintf("sheet %d %s %s", len(sheet), newest["price"], newest["source"]))
			made := madeOf(linesOf(f.read("/invoices/"+id(invoice), 200))[0])
			kinds := ""
			adopted := false
			for _, m := range made {
				kinds += str(m["kind"]) + " "
				adopted = adopted || id(m) == pick
				if got := unitOf(f, id(m)); got["cost_minor"] != "2000" || got["invoice_line_id"] != id(l) {
					t.Fatalf("%v", got)
				}
			}
			steps = append(steps, fmt.Sprintf("made %s%v", kinds, adopted))
			shapes[c.name] = fmt.Sprint(steps)
		})
	}
	want := "[draft draft 1 lines 1 candidates 1 adopted confirm confirmed 20.0000 true sheet 1 20 invoice made unit unit true]"
	for name, got := range shapes {
		if got != want {
			t.Errorf("%s:\ngot  %s\nwant %s", name, got, want)
		}
	}
}

// -- the proof's §5.1 invoice -----------------------------------------------------------

// docs/inventory-model/README.md §5.1: two spools, a box of 5 reams of 500 sheets, a pack of
// 50 NTAG stickers, a label printer, and its 24-month plan that covers it, in one
// transaction.
func TestAMixedInvoiceIsOneTransaction(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	white := spoolType(f, "PLA-WHT", "White", 1000)
	sheets := item(f, "general_consumable", "A4 sheet")
	ntag := item(f, "general_consumable", "NTAG215 sticker")
	printer := item(f, "tool", "Label printer")
	plan := termItem(f, "Label printer care", 24)
	invoice := untaxed(f, sid,
		map[string]any{"description": "PLA white", "quantity": 2, "unit_price": "20", "item_id": white},
		map[string]any{"description": "Copy paper", "quantity": 5, "unit_price": "4", "item_id": sheets, "pack_size": "500"},
		map[string]any{"description": "NTAG", "quantity": 1, "unit_price": "12", "item_id": ntag, "pack_size": "50"},
		map[string]any{"description": "Label printer", "quantity": 1, "unit_price": "120", "item_id": printer},
		map[string]any{"description": "Care plan", "quantity": 1, "unit_price": "30", "item_id": plan, "received_at": "2026-11-25"})
	lines := linesOf(invoice)
	link(f, id(lines[4]), "item", printer)
	done := linesOf(confirmInvoice(f, id(invoice)))
	var shape []string
	for _, l := range done {
		made := madeOf(l)
		spools := 0
		for _, m := range made {
			if m["spool_id"] != nil {
				spools++
			}
		}
		shape = append(shape, fmt.Sprintf("%v:%d %s/%d", l["position"], len(made), str(made[0]["kind"]), spools))
	}
	if got := fmt.Sprint(shape); got != "[1:2 unit/2 2:1 lot/0 3:1 lot/0 4:1 unit/0 5:1 unit/0]" {
		t.Fatalf("%s", got)
	}
	var qty []string
	for _, l := range done[1:3] {
		var q string
		if err := f.pool.QueryRow(context.Background(), `SELECT trim_scale(received_qty)::text FROM stock_lots WHERE id = $1::uuid`,
			id(madeOf(l)[0])).Scan(&q); err != nil {
			t.Fatal(err)
		}
		qty = append(qty, q)
	}
	if fmt.Sprint(qty) != "[2500 50]" {
		t.Fatalf("%v", qty)
	}
	term := id(madeOf(done[4])[0])
	var starts, ends string
	if err := f.pool.QueryRow(context.Background(), `SELECT to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
		to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') FROM stock_units WHERE id = $1::uuid`, term).Scan(&starts, &ends); err != nil {
		t.Fatal(err)
	}
	if starts != "2026-11-25" || ends != "2028-11-25" {
		t.Fatalf("%s %s", starts, ends)
	}
	if n := countRows(t, f, `SELECT count(*) FROM relations r JOIN entities a ON a.id = r.from_entity
		JOIN entities b ON b.id = r.to_entity WHERE r.type_id = 'covers' AND a.kind = 'unit' AND a.ref = '`+term+`'
		AND b.kind = 'item' AND b.ref = '`+printer+`'`); n != 1 {
		t.Fatalf("%d covers relations", n)
	}
	if n := count(f, "offer_price_points"); n != 5 {
		t.Fatalf("%d price points", n)
	}
}

// An expense line makes no stock and writes no consumer row in this layer; with no item it
// has no offer and no price point.
func TestAnExpenseLineMakesNoStock(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	invoice := untaxed(f, sid, map[string]any{"description": "Repair", "quantity": 1, "unit_price": "15", "kind": "expense"})
	before := stockCounts(f)
	done := confirmInvoice(f, id(invoice))
	if done["status"] != "confirmed" || len(madeOf(linesOf(done)[0])) != 0 || stockCounts(f) != before {
		t.Fatalf("%v\n%s\n%s", done, before, stockCounts(f))
	}
}

// -- tests/filament/test_invoice_confirm.py ---------------------------------------------

func TestConfirmMakesSpoolsWithCostAndLink(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	invoice := oneLine(f, sid, "item_id", typeID)
	done := confirmInvoice(f, id(invoice))
	if done["status"] != "confirmed" || done["confirmed_at"] == nil {
		t.Fatalf("%v", done)
	}
	l := linesOf(done)[0]
	spools := spoolRows(f, id(invoice))
	if len(spools) != 2 {
		t.Fatalf("%v", spools)
	}
	for _, s := range spools {
		if s["cost_per_kg"] != "21.4000" || s["grams_left"] != float64(1000) || s["invoice_line_id"] != id(l) || s["type_id"] != typeID {
			t.Fatalf("%v", s)
		}
		created := events(f, id(s), "created")
		if len(created) != 1 || created[0]["actor"] != "invoice:"+id(invoice) {
			t.Fatalf("%v", created)
		}
	}
	got := map[string]bool{}
	for _, m := range madeOf(l) {
		got[str(m["spool_id"])] = true
	}
	if !got[id(spools[0])] || !got[id(spools[1])] {
		t.Fatalf("%v", madeOf(l))
	}
	points := jsonRows(f, `SELECT jsonb_build_object('price', price::text, 'currency', currency, 'source', source,
		'on_date', on_date::text, 'invoice_line_id', invoice_line_id::text, 'offer_id', offer_id::text) FROM offer_price_points`)
	if len(points) != 1 || points[0]["price"] != "21.4000" || points[0]["currency"] != "USD" || points[0]["source"] != "invoice" ||
		points[0]["on_date"] != "2026-11-01" || points[0]["invoice_line_id"] != id(l) || points[0]["offer_id"] != l["offer_id"] {
		t.Fatalf("%v", points)
	}
	if l["item_id"] != typeID {
		t.Fatalf("%v", l)
	}
}

func TestConfirmTwiceCreatesNothingMore(t *testing.T) {
	f := newFixture(t)
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", spoolType(f, "PLA-WHT", "White", 1000))
	confirmInvoice(f, id(invoice))
	spools, points := count(f, "filament_spools"), count(f, "offer_price_points")
	if again := confirmInvoice(f, id(invoice)); again["status"] != "confirmed" {
		t.Fatalf("%v", again)
	}
	if count(f, "filament_spools") != spools || count(f, "offer_price_points") != points {
		t.Fatal("a second confirm made rows")
	}
}

// Two confirms at once: the second waits on the invoice row, then answers the confirmed
// invoice. One set of spools and one price point.
func TestTwoConfirmsAtOnceMakeOneSet(t *testing.T) {
	f := newFixture(t)
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", spoolType(f, "PLA-WHT", "White", 1000), "quantity", 3,
		"unit_price", "13.3333")
	c := store.Confirmer{Items: New(f.pool, "USD").Items, Receive: flow.New(f.pool).Receive}
	var wg sync.WaitGroup
	news := make([]int, 2)
	errs := make([]error, 2)
	for i := range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs[i] = store.Tx(context.Background(), f.pool, store.Actor(browser), func(tx pgx.Tx) error {
				done, made, err := c.Confirm(context.Background(), tx, id(invoice), "USD", nil, store.Actor(browser))
				if made {
					news[i] = 1
				}
				_ = done
				return err
			})
		}()
	}
	wg.Wait()
	if errs[0] != nil || errs[1] != nil || news[0]+news[1] != 1 {
		t.Fatalf("%v %v", errs, news)
	}
	if count(f, "filament_spools") != 3 || count(f, "offer_price_points") != 1 {
		t.Fatalf("%d spools", count(f, "filament_spools"))
	}
}

func TestALineFillsAnExistingCostlessSpool(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	typeless := looseSpool(f, pla(f), "#FFFFFFFF")
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", typeID, "quantity", 3, "unit_price", "13.3333",
		"adopt_ids", []string{typeless})
	done := confirmInvoice(f, id(invoice))
	if rows := spoolRows(f, id(invoice)); len(rows) != 3 {
		t.Fatalf("%v", rows)
	}
	filled := spoolOf(f, typeless)
	if filled["type_id"] != typeID || filled["cost_per_kg"] != "14.2667" || len(madeOf(linesOf(done)[0])) != 3 {
		t.Fatalf("%v", filled)
	}
	// The spool's first type gave it an opening unit: the line bought it.
	if u := unitOf(f, str(filled["unit_id"])); u["origin"] != "invoice_line" || u["invoice_line_id"] != id(linesOf(done)[0]) ||
		u["cost_minor"] != "1426.666667" || u["cost_unknown"] != false {
		t.Fatalf("%v", u)
	}
}

func TestACreatedOrUpdatedSpoolsEventCarriesTheInvoiceLineRef(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	old := looseSpool(f, pla(f), "#FFFFFFFF")
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", typeID, "adopt_ids", []string{old})
	l := linesOf(confirmInvoice(f, id(invoice)))[0]
	for _, s := range spoolRows(f, id(invoice)) {
		n := 0
		for _, kind := range []string{"created", "edited"} {
			for _, e := range events(f, id(s), kind) {
				if e["actor"] == "invoice:"+id(invoice) {
					n++
					if e["ref_kind"] != "invoice_line" || e["ref_id"] != id(l) {
						t.Fatalf("%v", e)
					}
				}
			}
		}
		if n != 1 {
			t.Fatalf("%s: %d events", id(s), n)
		}
	}
}

func TestConfirmWritesEditedOnExistingSpools(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	old := looseSpool(f, pla(f), "#FFFFFFFF")
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", typeID, "adopt_ids", []string{old})
	l := linesOf(confirmInvoice(f, id(invoice)))[0]
	edited := events(f, old, "edited")
	if len(edited) != 1 || edited[0]["ref_kind"] != "invoice_line" {
		t.Fatalf("%v", edited)
	}
	changes := edited[0]["data"].(map[string]any)["changes"].(map[string]any)
	if fmt.Sprint(changes["invoice_line_id"]) != fmt.Sprint([]any{nil, id(l)}) ||
		fmt.Sprint(changes["type_id"]) != fmt.Sprint([]any{nil, typeID}) ||
		fmt.Sprint(changes["cost_per_kg"]) != fmt.Sprint([]any{nil, "21.4000"}) {
		t.Fatalf("%v", changes)
	}
}

func TestADuplicateProposedTypeIsA409LineError(t *testing.T) {
	f := newFixture(t)
	spoolType(f, "PLA-WHT", "White", 1000)
	invoice := oneLine(f, supplier(f, "Acme"), "proposed_item", proposedType("PLA-WHT", "material_name", "PLA"))
	got := confirmRefused(f, id(invoice), 409, "spool_type_refused")
	if got["position"] != float64(1) {
		t.Fatalf("%v", got)
	}
	nothingWasMade(f, id(invoice), 0)
}

func TestAMissingCatalogRowInAProposedTypeIsALineError(t *testing.T) {
	f := newFixture(t)
	invoice := oneLine(f, supplier(f, "Acme"), "proposed_item", proposedType("X", "material_id", pla(f), "brand_id", noID))
	if got := confirmRefused(f, id(invoice), 409, "spool_type_refused"); got["position"] != float64(1) {
		t.Fatalf("%v", got)
	}
	nothingWasMade(f, id(invoice), 0)
}

func TestALineWithNoItemIsALineError(t *testing.T) {
	f := newFixture(t)
	invoice := oneLine(f, supplier(f, "Acme"))
	if got := confirmRefused(f, id(invoice), 409, "invoice_line_refused"); got["position"] != float64(1) ||
		got["detail"] != "line 1: it names no item and proposes none" {
		t.Fatalf("%v", got)
	}
	nothingWasMade(f, id(invoice), 0)
}

// R-6700-1 and R-6700-2: a spool with its own cost and no invoice line is filled; its cost
// is the line's, and one `edited` event by the person records the old and new cost.
func TestALineFillsACostedSpoolAndReplacesItsCost(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	spool := unitSpool(f, typeID, "", false)
	exec(f, `UPDATE filament_spools SET cost_per_kg = 9 WHERE id = $1::uuid`, spool)
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", typeID, "quantity", 1, "unit_price", "40", "adopt_ids", []string{spool})
	l := linesOf(confirmInvoice(f, id(invoice)))[0]
	if got := spoolOf(f, spool); got["cost_per_kg"] != "42.8000" {
		t.Fatalf("%v", got)
	}
	if rows := spoolRows(f, id(invoice)); len(rows) != 1 || id(rows[0]) != spool {
		t.Fatalf("%v", rows)
	}
	edited := events(f, spool, "edited")
	changes := edited[0]["data"].(map[string]any)["changes"]
	if len(edited) != 1 || edited[0]["actor"] != "p1" || edited[0]["ref_id"] != id(l) ||
		fmt.Sprint(changes) != fmt.Sprint(map[string]any{"cost_per_kg": []any{"9.0000", "42.8000"}, "invoice_line_id": []any{nil, id(l)}}) {
		t.Fatalf("%v", edited)
	}
}

func TestACostedSpoolOfALineThatIsRefusedKeepsItsCost(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	spool := unitSpool(f, typeID, "", false)
	exec(f, `UPDATE filament_spools SET cost_per_kg = 9 WHERE id = $1::uuid`, spool)
	invoice := draft(f, invoiceBody(supplier(f, "Acme"), "subtotal", "40", "shipping", "0", "tax", "2.80", "total", "42.80",
		"lines", []any{
			map[string]any{"description": "one", "quantity": 1, "unit_price": "20", "item_id": typeID, "adopt_ids": []string{spool}},
			map[string]any{"description": "two", "quantity": 1, "unit_price": "20"},
		}))
	if got := confirmRefused(f, id(invoice), 409, "invoice_line_refused"); got["position"] != float64(2) {
		t.Fatalf("%v", got)
	}
	nothingWasMade(f, id(invoice), 1)
	if got := spoolOf(f, spool); got["cost_per_kg"] != "9.0000" || got["invoice_line_id"] != nil {
		t.Fatalf("%v", got)
	}
}

// #6707 R-6707-12: a spent spool was still bought. The line sets its cost and its invoice
// line only: it stays archived and takes no type it did not have.
func TestALineFillsAnArchivedSpoolAndLeavesItArchived(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	spent := looseSpool(f, pla(f), "#FFFFFFFF")
	exec(f, `UPDATE filament_spools SET archived_at = now() WHERE id = $1::uuid`, spent)
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", typeID, "quantity", 1, "unit_price", "40", "adopt_ids", []string{spent})
	confirmInvoice(f, id(invoice))
	got := spoolOf(f, spent)
	if got["archived"] != true || got["type_id"] != nil || got["cost_per_kg"] != "42.8000" {
		t.Fatalf("%v", got)
	}
	if rows := spoolRows(f, id(invoice)); len(rows) != 1 || id(rows[0]) != spent {
		t.Fatalf("%v", rows)
	}
}

// R-6707-15: two spools with no type on one line. The open one takes the line's type; the
// archived one takes its cost and line only, and stays untyped.
func TestAnUntypedArchivedSpoolStaysUntypedWhereAnOpenOneTakesTheType(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	spent := looseSpool(f, pla(f), "#FFFFFFFF")
	exec(f, `UPDATE filament_spools SET archived_at = now() WHERE id = $1::uuid`, spent)
	live := looseSpool(f, pla(f), "#FFFFFFFF")
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", typeID, "adopt_ids", []string{spent, live})
	confirmInvoice(f, id(invoice))
	a, b := spoolOf(f, spent), spoolOf(f, live)
	if a["type_id"] != nil || a["archived"] != true || b["type_id"] != typeID || b["archived"] != false ||
		a["cost_per_kg"] != "21.4000" || b["cost_per_kg"] != "21.4000" {
		t.Fatalf("%v %v", a, b)
	}
}

func TestASpoolThatIsInvoicedOrOfAnotherTypeIsRefused(t *testing.T) {
	for _, kind := range []string{"invoiced", "other_type"} {
		t.Run(kind, func(t *testing.T) {
			f := newFixture(t)
			sid := supplier(f, "Acme")
			typeID := spoolType(f, "PLA-WHT", "White", 1000)
			var spool string
			if kind == "other_type" {
				spool = unitSpool(f, spoolType(f, "PLA-BLK", "Black", 1000), "", false)
			} else {
				spool = looseSpool(f, pla(f), "#FFFFFFFF")
			}
			invoice := oneLine(f, sid, "item_id", typeID, "quantity", 1, "unit_price", "40", "adopt_ids", []string{spool})
			if kind == "invoiced" {
				first := oneLine(f, sid, "item_id", typeID, "quantity", 1, "unit_price", "40")
				exec(f, `UPDATE filament_spools SET invoice_line_id = $2::uuid WHERE id = $1::uuid`, spool, id(linesOf(first)[0]))
			}
			got := confirmRefused(f, id(invoice), 409, "spool_refused")
			if got["position"] != float64(1) {
				t.Fatalf("%v", got)
			}
			if statusOf(f, id(invoice)) != "draft" {
				t.Fatal("confirmed")
			}
		})
	}
}

func TestAForeignCurrencyIsRefusedAndStaysADraft(t *testing.T) {
	f := newFixture(t)
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", spoolType(f, "PLA-WHT", "White", 1000))
	f.call("inventory.InvoiceUpdate", 200, p("invoice_id", id(invoice)), map[string]any{"currency": "EUR"})
	confirmRefused(f, id(invoice), 409, "invoice_currency")
	nothingWasMade(f, id(invoice), 0)
}

func TestATotalOffByMoreThanFiveCentsIsRefused(t *testing.T) {
	f := newFixture(t)
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", spoolType(f, "PLA-WHT", "White", 1000))
	f.call("inventory.InvoiceUpdate", 200, p("invoice_id", id(invoice)), map[string]any{"total": "42.86"})
	if got := confirmRefused(f, id(invoice), 409, "invoice_not_reconciled"); got["difference"] != "0.0600" {
		t.Fatalf("%v", got)
	}
	nothingWasMade(f, id(invoice), 0)
}

func TestATotalOffByFourCentsConfirms(t *testing.T) {
	f := newFixture(t)
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", spoolType(f, "PLA-WHT", "White", 1000))
	f.call("inventory.InvoiceUpdate", 200, p("invoice_id", id(invoice)), map[string]any{"total": "42.84"})
	if got := confirmInvoice(f, id(invoice)); got["status"] != "confirmed" {
		t.Fatalf("%v", got)
	}
}

func TestAnEmptyInvoiceIsRefused(t *testing.T) {
	f := newFixture(t)
	invoice := draft(f, invoiceBody(supplier(f, "Acme"), "subtotal", "0", "tax", "2.80", "shipping", "0", "total", "2.80",
		"lines", []any{}))
	confirmRefused(f, id(invoice), 409, "invoice_no_lines")
	nothingWasMade(f, id(invoice), 0)
}

func TestAnArchivedSupplierIsRefused(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	invoice := oneLine(f, sid, "item_id", spoolType(f, "PLA-WHT", "White", 1000))
	exec(f, `UPDATE suppliers SET archived_at = now() WHERE id = $1::uuid`, sid)
	confirmRefused(f, id(invoice), 409, "invoice_supplier_archived")
	nothingWasMade(f, id(invoice), 0)
}

func TestAMissingInvoiceIsNotFound(t *testing.T) {
	f := newFixture(t)
	confirmRefused(f, noID, 404, "invoice_not_found")
}

func TestANewTypeAndOfferAreMadeAtConfirm(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	invoice := oneLine(f, sid, "proposed_item", proposedType("NEW-1", "material_name", "PLA"))
	l := linesOf(confirmInvoice(f, id(invoice)))[0]
	var code string
	if err := f.pool.QueryRow(context.Background(), `SELECT code FROM filament_spool_types WHERE id = $1::uuid`,
		str(l["item_id"])).Scan(&code); err != nil || code != "NEW-1" {
		t.Fatalf("%s %v", code, err)
	}
	o := f.read("/offers/"+str(l["offer_id"]), 200)
	if o["sku"] != "A00-B01" || o["item_id"] != l["item_id"] || o["supplier_id"] != sid {
		t.Fatalf("%v", o)
	}
}

func TestConfirmNamesTheTypesItMade(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	kept := spoolType(f, "PLA-WHT", "White", 1000)
	made := oneLine(f, sid, "proposed_item", proposedType("NEW-1", "material_name", "PLA"))
	done := confirmInvoice(f, id(made))
	if fmt.Sprint(done["new_type_ids"]) != fmt.Sprint([]any{linesOf(done)[0]["item_id"]}) {
		t.Fatalf("%v", done["new_type_ids"])
	}
	if again := confirmInvoice(f, id(made)); fmt.Sprint(again["new_type_ids"]) != "[]" {
		t.Fatalf("%v", again["new_type_ids"])
	}
	other := confirmInvoice(f, id(oneLine(f, sid, "item_id", kept, "description", "B00")))
	if fmt.Sprint(other["new_type_ids"]) != "[]" {
		t.Fatalf("%v", other["new_type_ids"])
	}
}

// test_a_sku_that_names_another_type_is_refused: an offer is per item (a SKU may cover
// several items, TestAnOfferSkuMayCoverSeveralItems), so a SKU that another item's offer
// has gets an offer of this item.
func TestASkuOfAnotherItemMakesItsOwnOffer(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	white, black := spoolType(f, "PLA-WHT", "White", 1000), spoolType(f, "PLA-BLK", "Black", 1000)
	first := linesOf(confirmInvoice(f, id(oneLine(f, sid, "item_id", white, "sku", "A00-B01"))))[0]
	second := linesOf(confirmInvoice(f, id(oneLine(f, sid, "item_id", black, "sku", "A00-B01"))))[0]
	if first["offer_id"] == second["offer_id"] || count(f, "supplier_offers") != 2 {
		t.Fatalf("%v %v", first["offer_id"], second["offer_id"])
	}
}

func TestTheOfferIsFoundBySkuCaseInsensitively(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	first := linesOf(confirmInvoice(f, id(oneLine(f, sid, "item_id", typeID, "sku", "A00-B01"))))[0]
	second := linesOf(confirmInvoice(f, id(oneLine(f, sid, "item_id", typeID, "sku", "a00-b01"))))[0]
	if count(f, "supplier_offers") != 1 || count(f, "offer_price_points") != 2 || first["offer_id"] != second["offer_id"] {
		t.Fatalf("%v %v", first, second)
	}
}

// test_a_product_with_a_pack_size_prices_a_pack: an offer of packs of 4, two packs billed
// (quantity counts packs, ruling 4): the price point is one pack's, and 8 spools come.
func TestAnOfferWithAPackSizePricesAPack(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	o := offer(f, sid, typeID, "PACK4", "pack_size", "4")
	invoice := oneLine(f, sid, "item_id", typeID, "sku", "PACK4", "offer_id", id(o))
	l := linesOf(confirmInvoice(f, id(invoice)))[0]
	prices := listOf(f.read("/offers/"+id(o)+"/prices", 200), "prices")
	if len(prices) != 1 || prices[0]["price"] != "21.4" || l["offer_id"] != id(o) || len(madeOf(l)) != 8 {
		t.Fatalf("%v %v", prices, l)
	}
}

// The line has no received_units, so it receives what it bills, and it may adopt no more.
func TestALineMayNotFillMoreSpoolsThanItReceives(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	var spools []string
	for range 3 {
		spools = append(spools, looseSpool(f, pla(f), "#FFFFFFFF"))
	}
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", typeID, "adopt_ids", spools[:2])
	// The table's check stops a longer list at write time; set it under the check.
	exec(f, `ALTER TABLE invoice_lines DROP CONSTRAINT invoice_lines_adopt_ids`)
	exec(f, `UPDATE invoice_lines SET adopt_ids = $1::uuid[]`, spools)
	got := confirmRefused(f, id(invoice), 409, "invoice_line_refused")
	if got["position"] != float64(1) {
		t.Fatalf("%v", got)
	}
	nothingWasMade(f, id(invoice), 3)
}

// #9175: a line that adopts more rows than it received passes no write, so a row written
// under the CHECK is refused by the confirm itself. The line bills two and receives one.
func TestTheConfirmRefusesALineThatAdoptsMoreThanItReceives(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	spools := []string{looseSpool(f, pla(f), "#FFFFFFFF"), looseSpool(f, pla(f), "#FFFFFFFF")}
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", typeID, "received_units", "1", "adopt_ids", spools[:1])
	exec(f, `ALTER TABLE invoice_lines DROP CONSTRAINT invoice_lines_adopt_ids`)
	exec(f, `UPDATE invoice_lines SET adopt_ids = $1::uuid[]`, spools)
	got := confirmRefused(f, id(invoice), 409, "invoice_line_refused")
	if got["position"] != float64(1) || !strings.Contains(str(got["detail"]), "it adopts 2 rows but receives 1") {
		t.Fatalf("%v", got)
	}
	nothingWasMade(f, id(invoice), 2)
}

func TestALineMayNotNameASpoolTwice(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	spool := looseSpool(f, pla(f), "#FFFFFFFF")
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", typeID, "adopt_ids", []string{spool, spool})
	got := confirmRefused(f, id(invoice), 409, "invoice_line_refused")
	if got["position"] != float64(1) {
		t.Fatalf("%v", got)
	}
	nothingWasMade(f, id(invoice), 1)
}

func TestACostTooLargeForASpoolIsA409NotA500(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "TINY", "Tiny", 1)
	invoice := draft(f, invoiceBody(supplier(f, "Acme"), "subtotal", "100000", "shipping", "0", "tax", "0", "total", "100000",
		"lines", []any{map[string]any{"description": "x", "quantity": 1, "unit_price": "100000", "item_id": typeID}}))
	if got := confirmRefused(f, id(invoice), 409, "spool_refused"); got["position"] != float64(1) {
		t.Fatalf("%v", got)
	}
	nothingWasMade(f, id(invoice), 0)
}

func TestAnArchivedNamedOfferIsRefused(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	o := offer(f, sid, typeID, "OLD")
	invoice := oneLine(f, sid, "item_id", typeID, "offer_id", id(o))
	f.call("inventory.OfferArchive", 200, p("offer_id", id(o)), nil)
	if got := confirmRefused(f, id(invoice), 409, "invoice_line_refused"); got["position"] != float64(1) {
		t.Fatalf("%v", got)
	}
	nothingWasMade(f, id(invoice), 0)
}

func TestALongDescriptionWithNoSkuIsRefused(t *testing.T) {
	f := newFixture(t)
	long := ""
	for range 129 {
		long += "W"
	}
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", spoolType(f, "PLA-WHT", "White", 1000), "description", long)
	got := confirmRefused(f, id(invoice), 409, "invoice_line_refused")
	if got["position"] != float64(1) {
		t.Fatalf("%v", got)
	}
	nothingWasMade(f, id(invoice), 0)
}

func TestTwoLinesProposingOneNewTypeShareIt(t *testing.T) {
	f := newFixture(t)
	body := proposedType("SHARED", "material_name", "PLA")
	invoice := draft(f, invoiceBody(supplier(f, "Acme"), "subtotal", "40", "shipping", "0", "tax", "0", "total", "40.00",
		"lines", []any{
			map[string]any{"description": "sku-a", "quantity": 1, "unit_price": "20", "proposed_item": body},
			map[string]any{"description": "sku-b", "quantity": 1, "unit_price": "20", "proposed_item": body},
		}))
	done := confirmInvoice(f, id(invoice))
	lines := linesOf(done)
	if lines[0]["item_id"] != lines[1]["item_id"] || countRows(t, f, `SELECT count(*) FROM filament_spool_types
		WHERE code = 'SHARED'`) != 1 || fmt.Sprint(done["new_type_ids"]) != fmt.Sprint([]any{lines[0]["item_id"]}) {
		t.Fatalf("%v", done)
	}
}

func TestTwoLinesOnOneOfferMakeTwoPricePoints(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	invoice := draft(f, invoiceBody(supplier(f, "Acme"), "subtotal", "50", "shipping", "0", "tax", "0", "total", "50.00",
		"lines", []any{
			map[string]any{"description": "x", "sku": "SAME", "quantity": 1, "unit_price": "20", "item_id": typeID},
			map[string]any{"description": "x", "sku": "SAME", "quantity": 1, "unit_price": "30", "item_id": typeID},
		}))
	lines := linesOf(confirmInvoice(f, id(invoice)))
	if count(f, "supplier_offers") != 1 || lines[0]["offer_id"] != lines[1]["offer_id"] || count(f, "offer_price_points") != 2 ||
		len(spoolRows(f, id(invoice))) != 2 {
		t.Fatalf("%v", lines)
	}
}

func TestAClaimedSpoolsOwnLabelWeightSetsItsCostPerKg(t *testing.T) {
	f := newFixture(t)
	typeID := spoolType(f, "PLA-WHT", "White", 1000)
	spool := looseSpool(f, pla(f), "#FFFFFFFF")
	exec(f, `UPDATE filament_spools SET label_weight_g = 500 WHERE id = $1::uuid`, spool)
	invoice := oneLine(f, supplier(f, "Acme"), "item_id", typeID, "adopt_ids", []string{spool})
	confirmInvoice(f, id(invoice))
	if got := spoolOf(f, spool); got["cost_per_kg"] != "42.8000" {
		t.Fatalf("%v", got)
	}
	for _, r := range spoolRows(f, id(invoice)) {
		if id(r) != spool && r["cost_per_kg"] != "21.4000" {
			t.Fatalf("%v", r)
		}
	}
}

// An adopted lot or unit takes the line's unit cost and its invoice line and is not
// received again; stock of another item is refused.
func TestAdoptedLotsAndUnitsTakeTheLinesCost(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Office")
	ream := item(f, "general_consumable", "A4 ream")
	tool := item(f, "tool", "Scraper")
	lot := f.call("inventory.ReceiveLot", 201, p("item_id", ream), map[string]any{"qty": "5"})
	unit := listOf(f.call("inventory.ReceiveUnits", 201, p("item_id", tool), map[string]any{"count": 1}), "units")[0]
	invoice := untaxed(f, sid,
		map[string]any{"description": "Paper", "quantity": 5, "unit_price": "4", "item_id": ream, "adopt_ids": []string{id(lot)}},
		map[string]any{"description": "Scraper", "quantity": 2, "unit_price": "3", "item_id": tool, "adopt_ids": []string{id(unit)}})
	done := linesOf(confirmInvoice(f, id(invoice)))
	if made := madeOf(done[0]); len(made) != 1 || id(made[0]) != id(lot) {
		t.Fatalf("a lot that covers the line is not received again: %v", made)
	}
	var cost, line string
	if err := f.pool.QueryRow(context.Background(), `SELECT trim_scale(unit_cost_minor)::text, invoice_line_id::text
		FROM stock_lots WHERE id = $1::uuid`, id(lot)).Scan(&cost, &line); err != nil {
		t.Fatal(err)
	}
	if cost != "400" || line != id(done[0]) {
		t.Fatalf("%s %s", cost, line)
	}
	if made := madeOf(done[1]); len(made) != 2 {
		t.Fatalf("%v", made)
	}
	if got := unitOf(f, id(unit)); got["cost_minor"] != "300" || got["invoice_line_id"] != id(done[1]) || got["origin"] != "manual" {
		t.Fatalf("%v", got)
	}

	other := item(f, "tool", "Brush")
	stray := listOf(f.call("inventory.ReceiveUnits", 201, p("item_id", other), map[string]any{"count": 1}), "units")[0]
	wrong := untaxed(f, sid, map[string]any{"description": "Scraper", "quantity": 1, "unit_price": "3", "item_id": tool,
		"adopt_ids": []string{id(stray)}})
	if got := confirmRefused(f, id(wrong), 409, "invoice_line_refused"); got["position"] != float64(1) {
		t.Fatalf("%v", got)
	}
}

// A proposed item of a kind that is not filament is made at confirm, with its offer.
func TestAProposedItemIsMadeWithItsOffer(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	invoice := untaxed(f, sid, map[string]any{"description": "M3 screws", "quantity": 1, "unit_price": "5", "pack_size": "100",
		"proposed_item": map[string]any{"kind": "hardware", "name": "M3x8 screw", "offer": map[string]any{"sku": "M3-8",
			"pack_size": "100"}}})
	l := linesOf(confirmInvoice(f, id(invoice)))[0]
	got := f.read("/items/"+str(l["item_id"]), 200)
	o := f.read("/offers/"+str(l["offer_id"]), 200)
	if got["name"] != "M3x8 screw" || got["kind_id"] != "hardware" || o["sku"] != "M3-8" || o["pack_size"] != "100" {
		t.Fatalf("%v %v", got, o)
	}
	var qty string
	if err := f.pool.QueryRow(context.Background(), `SELECT trim_scale(received_qty)::text FROM stock_lots WHERE id = $1::uuid`,
		id(madeOf(l)[0])).Scan(&qty); err != nil || qty != "100" {
		t.Fatalf("%s %v", qty, err)
	}
}

// -- $0 lines (#9301) ----------------------------------------------------------------------

func zeroCost(position, minor int, perKg string) map[string]any {
	out := map[string]any{"position": position, "offer_value_minor": minor}
	if perKg != "" {
		out["type_cost_per_kg"] = perKg
	}
	return out
}

func zeroBody(zero ...map[string]any) map[string]any {
	return map[string]any{"zero_cost": zero}
}

// pricePoint is the one price point of the line.
func pricePoint(f *fixture, line map[string]any) map[string]any {
	f.t.Helper()
	rows := jsonRows(f, `SELECT jsonb_build_object('price', price::text, 'source', source) FROM offer_price_points
		WHERE invoice_line_id = $1::uuid`, id(line))
	if len(rows) != 1 {
		f.t.Fatalf("%v", rows)
	}
	return rows[0]
}

// typeCost is the type's cost per kg and the price book row it names (filament_id), "<nil>"
// for none.
func typeCost(f *fixture, typeID string) (string, string) {
	f.t.Helper()
	var cost, book *string
	if err := f.pool.QueryRow(context.Background(), `SELECT cost_per_kg::text, filament_id FROM filament_spool_types
		WHERE id = $1::uuid`, typeID).Scan(&cost, &book); err != nil {
		f.t.Fatal(err)
	}
	text := func(s *string) string {
		if s == nil {
			return "<nil>"
		}
		return *s
	}
	return text(cost), text(book)
}

// bookRow inserts a price book row of the identity (material, colour; no subtype or brand,
// opaque) at cost 30 and answers its id.
func bookRow(f *fixture, material, colour string) string {
	f.t.Helper()
	var id string
	if err := f.pool.QueryRow(context.Background(), `INSERT INTO filaments (material, colour, cost_per_kg, cost_source)
		VALUES ($1, $2, 30, 'import') RETURNING id`, material, colour).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

// giftInvoice is a bought spool line, a free spool of another type, a free ream of paper
// and a free proposed spool type.
func giftInvoice(f *fixture) (invoice map[string]any, white, gift string) {
	f.t.Helper()
	sid := supplier(f, "Acme")
	white = spoolType(f, "PLA-WHT", "White", 1000)
	gift = spoolType(f, "PLA-GLD", "Gold", 500)
	ream := item(f, "general_consumable", "A4 ream")
	invoice = untaxed(f, sid,
		map[string]any{"description": "PLA white", "quantity": 2, "unit_price": "20", "item_id": white},
		map[string]any{"description": "PLA gold sample", "quantity": 1, "unit_price": "0", "item_id": gift},
		map[string]any{"description": "Free paper", "quantity": 1, "unit_price": "0", "item_id": ream, "pack_size": "500"},
		map[string]any{"description": "New sample", "quantity": 1, "unit_price": "0",
			"proposed_item": proposedType("NEWGIFT", "material_name", "PLA")})
	return invoice, white, gift
}

// Without its values a $0 line is 409 zero_cost_line_needs_value, naming each such line and
// the filament ones that need a type cost, and nothing is written.
func TestAZeroCostLineNeedsItsValues(t *testing.T) {
	f := newFixture(t)
	invoice, _, _ := giftInvoice(f)
	before := stockCounts(f)
	got := confirmRefused(f, id(invoice), 409, "zero_cost_line_needs_value")
	if fmt.Sprint(got["positions"]) != "[2 3 4]" || fmt.Sprint(got["type_cost_positions"]) != "[2 4]" {
		t.Fatalf("%v", got)
	}
	// An entry with no type cost for a filament line still misses it.
	got = f.refused("inventory.InvoiceConfirm", 409, "zero_cost_line_needs_value", p("invoice_id", id(invoice)),
		zeroBody(zeroCost(2, 1250, ""), zeroCost(3, 499, "")))
	if fmt.Sprint(got["positions"]) != "[2 4]" {
		t.Fatalf("%v", got)
	}
	if statusOf(f, id(invoice)) != "draft" || stockCounts(f) != before {
		t.Fatalf("%s\n%s", before, stockCounts(f))
	}
}

// With its values a $0 line's price point is the offer value, its type takes the person's
// cost per kg and names the price book row of its identity, else none, and its stock keeps
// cost 0. Go writes no price book row: the price book import prices it. The bought line
// confirms as before.
func TestAZeroCostLineConfirmsWithItsValues(t *testing.T) {
	f := newFixture(t)
	invoice, white, gift := giftInvoice(f)
	book := bookRow(f, "pla pla-gld", "#ff0000")
	done := linesOf(f.call("inventory.InvoiceConfirm", 200, p("invoice_id", id(invoice)),
		zeroBody(zeroCost(2, 1250, "25.5"), zeroCost(3, 499, ""), zeroCost(4, 2000, "20"))))
	want := []string{"20.0000", "12.5000", "4.9900", "20.0000"}
	for i, l := range done {
		if pt := pricePoint(f, l); pt["price"] != want[i] || pt["source"] != "invoice" {
			t.Fatalf("line %d: %v", i+1, pt)
		}
		if i > 0 && l["line_total"] != "0.0000" {
			t.Fatalf("line %d: %v", i+1, l)
		}
	}
	if cost, linked := typeCost(f, gift); cost != "25.5000" || linked != book {
		t.Fatalf("type %s, book %s", cost, linked)
	}
	if cost, linked := typeCost(f, str(done[3]["item_id"])); cost != "20.0000" || linked != "<nil>" {
		t.Fatalf("new type %s, book %s", cost, linked)
	}
	if rows := jsonRows(f, `SELECT jsonb_build_object('cost', cost_per_kg::text, 'touched', updated_at > created_at)
		FROM filaments`); len(rows) != 1 || rows[0]["cost"] != "30.0000" || rows[0]["touched"] != false {
		t.Fatalf("%v", rows)
	}
	if cost, _ := typeCost(f, white); cost != "<nil>" {
		t.Fatalf("a bought line's type took a cost: %s", cost)
	}
	spools := spoolRows(f, id(invoice))
	if len(spools) != 4 || spools[0]["cost_per_kg"] != "20.0000" || spools[2]["type_id"] != gift ||
		spools[2]["cost_per_kg"] != "0.0000" || spools[3]["cost_per_kg"] != "0.0000" {
		t.Fatalf("%v", spools)
	}
	var lotCost string
	if err := f.pool.QueryRow(context.Background(), `SELECT trim_scale(unit_cost_minor)::text FROM stock_lots
		WHERE invoice_line_id = $1::uuid`, id(done[2])).Scan(&lotCost); err != nil || lotCost != "0" {
		t.Fatalf("%s %v", lotCost, err)
	}
}

// A spool of the $0 line's type that takes its cost from the type gets one edited event
// for the type's new cost, by the person who confirmed; a spool with its own cost gets none.
func TestAZeroCostLineTypeCostReachesInheritingSpools(t *testing.T) {
	f := newFixture(t)
	gift := spoolType(f, "PLA-GLD", "Gold", 500)
	var inherits, own string
	ctx := context.Background()
	if err := f.pool.QueryRow(ctx, `INSERT INTO filament_spools (type_id) VALUES ($1::uuid) RETURNING id::text`, gift).
		Scan(&inherits); err != nil {
		t.Fatal(err)
	}
	if err := f.pool.QueryRow(ctx, `INSERT INTO filament_spools (type_id, cost_per_kg) VALUES ($1::uuid, 30) RETURNING id::text`,
		gift).Scan(&own); err != nil {
		t.Fatal(err)
	}
	invoice := untaxed(f, supplier(f, "Acme"),
		map[string]any{"description": "PLA gold sample", "quantity": 1, "unit_price": "0", "item_id": gift})
	f.call("inventory.InvoiceConfirm", 200, p("invoice_id", id(invoice)), zeroBody(zeroCost(1, 1250, "25")))
	got := events(f, inherits, "edited")
	if len(got) != 1 || got[0]["actor"] != "p1" ||
		fmt.Sprint(got[0]["data"]) != "map[changes:map[cost_per_kg:[<nil> 25.0000]] type_id:"+gift+"]" {
		t.Fatalf("%v", got)
	}
	if got := events(f, own, "edited"); len(got) != 0 {
		t.Fatalf("%v", got)
	}
}

// An entry for a line that is not $0, a second entry for one line, a value out of bounds,
// or a type cost for a line that is not filament is 422 bad_input naming the positions,
// and nothing is written.
func TestAZeroCostEntryMustFitItsLine(t *testing.T) {
	f := newFixture(t)
	invoice, _, _ := giftInvoice(f)
	ok2, ok3, ok4 := zeroCost(2, 1250, "25"), zeroCost(3, 100, ""), zeroCost(4, 100, "20")
	for _, tc := range []struct {
		positions string
		zero      []map[string]any
	}{
		{"[1]", []map[string]any{zeroCost(1, 100, "20"), ok2, ok3, ok4}},
		{"[2]", []map[string]any{ok2, ok2, ok3, ok4}},
		{"[5]", []map[string]any{zeroCost(5, 100, ""), ok2, ok3, ok4}},
		{"[3]", []map[string]any{ok2, zeroCost(3, 100, "20"), ok4}},
		{"[2]", []map[string]any{zeroCost(2, 0, "25"), ok3, ok4}},
		{"[2]", []map[string]any{zeroCost(2, 100, "0"), ok3, ok4}},
		{"[2]", []map[string]any{zeroCost(2, 100, "1.23456"), ok3, ok4}},
		{"[2]", []map[string]any{zeroCost(2, 100, "-3"), ok3, ok4}},
	} {
		got := f.refused("inventory.InvoiceConfirm", 422, "bad_input", p("invoice_id", id(invoice)), zeroBody(tc.zero...))
		if fmt.Sprint(got["positions"]) != tc.positions {
			t.Errorf("%v: %v", tc.zero, got)
		}
	}
	nothingWasMade(f, id(invoice), 0)
}

// A confirm with its values replays with its key, and the confirmed invoice answers itself
// to a confirm with no values.
func TestAZeroCostConfirmReplays(t *testing.T) {
	f := newFixture(t)
	gift := spoolType(f, "PLA-GLD", "Gold", 500)
	invoice := untaxed(f, supplier(f, "Acme"),
		map[string]any{"description": "PLA gold sample", "quantity": 1, "unit_price": "0", "item_id": gift})
	body := zeroBody(zeroCost(1, 1250, "25"))
	key := newKey()
	first, err := f.tryKey("inventory.InvoiceConfirm", key, p("invoice_id", id(invoice)), body)
	if err != nil || first.Status != 200 {
		t.Fatalf("%v %d %s", err, first.Status, first.Body)
	}
	after := stockCounts(f)
	again, err := f.tryKey("inventory.InvoiceConfirm", key, p("invoice_id", id(invoice)), body)
	if err != nil || again.Status != 200 || string(again.Body) != string(first.Body) {
		t.Fatalf("%v %d %s", err, again.Status, again.Body)
	}
	if got := confirmInvoice(f, id(invoice)); got["status"] != "confirmed" || stockCounts(f) != after {
		t.Fatalf("%v\n%s\n%s", got, after, stockCounts(f))
	}
}

// Two $0 lines of one type that give it different costs per kg are 422 bad_input naming
// both; the same cost twice is one write, with one edited event per inheriting spool.
func TestZeroCostLinesOfOneTypeAgreeOnItsCost(t *testing.T) {
	f := newFixture(t)
	gift := spoolType(f, "PLA-GLD", "Gold", 500)
	var inherits string
	if err := f.pool.QueryRow(context.Background(), `INSERT INTO filament_spools (type_id) VALUES ($1::uuid) RETURNING id::text`,
		gift).Scan(&inherits); err != nil {
		t.Fatal(err)
	}
	invoice := untaxed(f, supplier(f, "Acme"),
		map[string]any{"description": "PLA white", "quantity": 1, "unit_price": "20", "item_id": spoolType(f, "PLA-WHT", "White", 1000)},
		map[string]any{"description": "PLA gold sample", "quantity": 1, "unit_price": "0", "item_id": gift},
		map[string]any{"description": "PLA gold sample again", "quantity": 1, "unit_price": "0", "item_id": gift})
	got := f.refused("inventory.InvoiceConfirm", 422, "bad_input", p("invoice_id", id(invoice)),
		zeroBody(zeroCost(2, 1250, "25"), zeroCost(3, 1250, "26")))
	if fmt.Sprint(got["positions"]) != "[2 3]" {
		t.Fatalf("%v", got)
	}
	nothingWasMade(f, id(invoice), 1)
	f.call("inventory.InvoiceConfirm", 200, p("invoice_id", id(invoice)),
		zeroBody(zeroCost(2, 1250, "25"), zeroCost(3, 1000, "25.0")))
	if cost, _ := typeCost(f, gift); cost != "25.0000" {
		t.Fatalf("type %s", cost)
	}
	if got := events(f, inherits, "edited"); len(got) != 1 {
		t.Fatalf("%v", got)
	}
}

// Two $0 lines that propose one new spool type (the same code, in any case) with different
// costs per kg are 422 bad_input naming both; the same cost twice makes one type with it.
func TestZeroCostLinesOfOneProposedTypeAgreeOnItsCost(t *testing.T) {
	f := newFixture(t)
	invoice := untaxed(f, supplier(f, "Acme"),
		map[string]any{"description": "New sample", "quantity": 1, "unit_price": "0",
			"proposed_item": proposedType("NEWGIFT", "material_name", "PLA")},
		map[string]any{"description": "New sample again", "quantity": 1, "unit_price": "0",
			"proposed_item": proposedType("newgift", "material_name", "PLA")})
	got := f.refused("inventory.InvoiceConfirm", 422, "bad_input", p("invoice_id", id(invoice)),
		zeroBody(zeroCost(1, 1250, "25"), zeroCost(2, 1250, "26")))
	if fmt.Sprint(got["positions"]) != "[1 2]" {
		t.Fatalf("%v", got)
	}
	nothingWasMade(f, id(invoice), 0)
	done := linesOf(f.call("inventory.InvoiceConfirm", 200, p("invoice_id", id(invoice)),
		zeroBody(zeroCost(1, 1250, "25"), zeroCost(2, 1000, "25.0"))))
	if cost, _ := typeCost(f, str(done[0]["item_id"])); cost != "25.0000" || done[0]["item_id"] != done[1]["item_id"] {
		t.Fatalf("type %s, %v", cost, done)
	}
}
