package activities

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/costing"
)

// The purchasing activities and reads of K3 (#9006, plan Task 3): ports of
// tests/filament/test_suppliers.py and tests/inventory/test_offers.py, for items of every
// kind.

func supplier(f *fixture, name string) string {
	f.t.Helper()
	return id(f.call("inventory.SupplierCreate", 201, nil, map[string]any{"name": name}))
}

// spoolType makes a spool type and its filament item, which has the type's id (the K3
// migration's rule), and gives the item's id.
func spoolType(f *fixture, code, colour string, labelG int) string {
	f.t.Helper()
	ctx := context.Background()
	var typeID string
	if err := f.pool.QueryRow(ctx, `WITH m AS (INSERT INTO filament_materials (name) VALUES ('PLA ' || $1) RETURNING id)
		INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, colour_name)
		SELECT $1, id, '#FF0000FF', $3, $2 FROM m RETURNING id::text`, code, colour, labelG).Scan(&typeID); err != nil {
		f.t.Fatal(err)
	}
	for _, sql := range []string{
		`INSERT INTO items (id, kind_id, name) SELECT id, 'filament', code FROM filament_spool_types
			WHERE id = $1::uuid AND item_id IS NULL`,
		`UPDATE filament_spool_types SET item_id = id WHERE id = $1::uuid AND item_id IS NULL`,
	} {
		if _, err := f.pool.Exec(ctx, sql, typeID); err != nil {
			f.t.Fatal(err)
		}
	}
	return typeID
}

func offer(f *fixture, supplierID, itemID, sku string, extra ...any) map[string]any {
	f.t.Helper()
	body := map[string]any{"supplier_id": supplierID, "item_id": itemID, "sku": sku}
	for i := 0; i+1 < len(extra); i += 2 {
		body[extra[i].(string)] = extra[i+1]
	}
	return f.call("inventory.OfferCreate", 201, nil, body)
}

func price(f *fixture, offerID, amount, on string) map[string]any {
	f.t.Helper()
	return f.call("inventory.PriceAdd", 201, p("offer_id", offerID), map[string]any{"price": amount, "on_date": on})
}

func listOf(m map[string]any, key string) []map[string]any {
	var out []map[string]any
	for _, v := range m[key].([]any) {
		out = append(out, v.(map[string]any))
	}
	return out
}

func TestASupplierRoundTrips(t *testing.T) {
	f := newFixture(t)
	made := f.call("inventory.SupplierCreate", 201, nil, map[string]any{"name": "  Bambu Lab ", "website": "https://bambulab.com"})
	sid := id(made)
	if made["name"] != "Bambu Lab" || made["product_count"] != float64(0) {
		t.Fatalf("%v", made)
	}
	f.refused("inventory.SupplierCreate", 409, "supplier_exists", nil, map[string]any{"name": "BAMBU LAB"})
	f.refused("inventory.SupplierCreate", 422, "bad_input", nil, map[string]any{"name": "X", "website": "javascript:alert(1)"})
	f.refused("inventory.SupplierUpdate", 422, "bad_input", p("supplier_id", sid), map[string]any{"name": nil})

	changed := f.call("inventory.SupplierUpdate", 200, p("supplier_id", sid), map[string]any{"note": "fast", "website": nil})
	if changed["note"] != "fast" || changed["website"] != nil {
		t.Fatalf("%v", changed)
	}
	// An archive takes the supplier out of the Bambuddy sync, in its transaction.
	ctx := context.Background()
	for _, table := range []string{"filament_bb_creates", "filament_bb_push_errors"} {
		sql := `INSERT INTO ` + table + ` (kind, sb_id) VALUES ('supplier', $1::uuid)`
		if table == "filament_bb_push_errors" {
			sql = `INSERT INTO ` + table + ` (kind, sb_id, error) VALUES ('supplier', $1::uuid, 'internal')`
		}
		if _, err := f.pool.Exec(ctx, sql, sid); err != nil {
			t.Fatal(err)
		}
	}
	f.call("inventory.SupplierUpdate", 200, p("supplier_id", sid), map[string]any{"archived": true})
	if n := countRows(t, f, `SELECT (SELECT count(*) FROM filament_bb_creates) + (SELECT count(*) FROM filament_bb_push_errors)`); n != 0 {
		t.Fatalf("%d sync rows stay", n)
	}
	if got := f.read("/suppliers", 200); len(listOf(got, "suppliers")) != 0 {
		t.Fatalf("%v", got)
	}
	all := f.read("/suppliers?archived=true", 200)
	if len(listOf(all, "suppliers")) != 1 {
		t.Fatalf("%v", all)
	}
	// Its name is free while it is archived; a restore onto a taken name is refused.
	supplier(f, "Bambu Lab")
	f.refused("inventory.SupplierUpdate", 409, "supplier_exists", p("supplier_id", sid), map[string]any{"archived": false})
	f.keep("SupplierList", mustJSON(t, all))
	f.keep("Supplier", mustJSON(t, f.read("/suppliers/"+sid, 200)))
	f.read("/suppliers/0b7f6a4e-5d3c-4b2a-9e1f-123456789abc", 404)
	f.read("/suppliers/nope", 422)
}

func TestAFilamentItemTakesAnOffer(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Bambu Lab")
	item := spoolType(f, "PLA-RED", "Red", 1000)
	made := offer(f, sid, item, "10101", "url", "https://store.bambulab.com/pla", "pack_size", "2")
	if made["type_id"] != item || made["item_id"] != item || made["pack_size"] != "2" || made["latest_price"] != nil {
		t.Fatalf("%v", made)
	}
	pp := price(f, id(made), "50.00", "2026-11-20")
	if pp["price"] != "50" || pp["price_per_unit"] != "25" || pp["price_per_kg"] != "25" || pp["source"] != "manual" ||
		pp["currency"] != "USD" || pp["on_date"] != "2026-11-20" {
		t.Fatalf("%v", pp)
	}
	got := f.read("/offers/"+id(made), 200)
	if got["latest_price"].(map[string]any)["id"] != id(pp) {
		t.Fatalf("%v", got)
	}
	f.keep("Offer", mustJSON(t, got))
	f.keep("OfferList", mustJSON(t, f.read("/items/"+item+"/offers", 200)))
	f.keep("PriceList", mustJSON(t, f.read("/offers/"+id(made)+"/prices", 200)))
	f.keep("ItemPriceList", mustJSON(t, f.read("/items/"+item+"/prices", 200)))
	if got := f.read("/suppliers/"+sid, 200); got["product_count"] != float64(1) {
		t.Fatalf("%v", got)
	}
	f.read("/items/0b7f6a4e-5d3c-4b2a-9e1f-123456789abc/offers", 404)
	f.read("/offers/0b7f6a4e-5d3c-4b2a-9e1f-123456789abc/prices", 404)
}

func TestAnOfferSkuMayCoverSeveralItems(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "McMaster")
	a, b := item(f, "hardware", "M3 bolt"), item(f, "hardware", "M3 nut")
	offer(f, sid, a, "KIT-1")
	offer(f, sid, b, "kit-1")
	f.refused("inventory.OfferCreate", 409, "offer_exists", nil, map[string]any{"supplier_id": sid, "item_id": a, "sku": "Kit-1"})
	if got := f.read("/suppliers/"+sid+"/offers", 200); len(listOf(got, "offers")) != 2 {
		t.Fatalf("%v", got)
	}
	// An edit keeps the rule; a blank url or note clears it.
	second := offer(f, sid, b, "NUT-1")
	f.refused("inventory.OfferUpdate", 409, "offer_exists", p("offer_id", id(second)), map[string]any{"sku": "KIT-1"})
	f.call("inventory.OfferUpdate", 200, p("offer_id", id(second)), map[string]any{"url": "https://x.example/a", "note": "n"})
	cleared := f.call("inventory.OfferUpdate", 200, p("offer_id", id(second)), map[string]any{"url": " ", "note": nil, "pack_size": nil})
	if cleared["url"] != nil || cleared["note"] != nil || cleared["pack_size"] != "1" {
		t.Fatalf("%v", cleared)
	}
	f.refused("inventory.OfferUpdate", 404, "offer_not_found", p("offer_id", "0b7f6a4e-5d3c-4b2a-9e1f-123456789abc"), map[string]any{})
}

func TestAnArchivedSupplierRefusesAnOffer(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Shop")
	bolt := item(f, "hardware", "M3 bolt")
	made := offer(f, sid, bolt, "B-1")
	archived := f.call("inventory.OfferArchive", 200, p("offer_id", id(made)), nil)
	if archived["archived_at"] == nil {
		t.Fatalf("%v", archived)
	}
	// Its SKU is free again.
	offer(f, sid, bolt, "B-1")
	f.refused("inventory.OfferRestore", 409, "offer_exists", p("offer_id", id(made)), nil)

	other := offer(f, sid, bolt, "B-2")
	f.call("inventory.OfferArchive", 200, p("offer_id", id(other)), nil)
	f.call("inventory.SupplierUpdate", 200, p("supplier_id", sid), map[string]any{"archived": true})
	f.refused("inventory.OfferCreate", 409, "supplier_archived", nil, map[string]any{"supplier_id": sid, "item_id": bolt, "sku": "B-3"})
	f.refused("inventory.OfferRestore", 409, "supplier_archived", p("offer_id", id(other)), nil)
	f.call("inventory.SupplierUpdate", 200, p("supplier_id", sid), map[string]any{"archived": false})
	restored := f.call("inventory.OfferRestore", 200, p("offer_id", id(other)), nil)
	if restored["archived_at"] != nil {
		t.Fatalf("%v", restored)
	}
	// An unknown supplier and an archived item are 404.
	f.refused("inventory.OfferCreate", 404, "supplier_not_found", nil,
		map[string]any{"supplier_id": "0b7f6a4e-5d3c-4b2a-9e1f-123456789abc", "item_id": bolt, "sku": "B-4"})
	f.call("inventory.ItemArchive", 200, p("item_id", bolt), nil)
	f.refused("inventory.OfferCreate", 404, "item_not_found", nil, map[string]any{"supplier_id": sid, "item_id": bolt, "sku": "B-4"})
}

// An edit that names archived archives or restores in the same write as its fields, with
// OfferArchive's and OfferRestore's rules (R-K3-16).
func TestAnOfferUpdateArchivesInTheSameWrite(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Shop")
	bolt := item(f, "hardware", "M3 bolt")
	made := offer(f, sid, bolt, "B-1")
	archived := f.call("inventory.OfferUpdate", 200, p("offer_id", id(made)), map[string]any{"note": "gone", "archived": true})
	if archived["archived_at"] == nil || archived["note"] != "gone" {
		t.Fatalf("%v", archived)
	}
	// Its SKU is free again, so a restore that keeps it is refused and changes nothing.
	offer(f, sid, bolt, "B-1")
	f.refused("inventory.OfferUpdate", 409, "offer_exists", p("offer_id", id(made)), map[string]any{"note": "back", "archived": false})
	if got := f.read("/offers/"+id(made), 200); got["archived_at"] == nil || got["note"] != "gone" {
		t.Fatalf("%v", got)
	}
}

func TestAnOfferUpdateRestoresInTheSameWrite(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Shop")
	bolt := item(f, "hardware", "M3 bolt")
	made := offer(f, sid, bolt, "B-1")
	f.call("inventory.OfferArchive", 200, p("offer_id", id(made)), nil)
	offer(f, sid, bolt, "B-1")
	// A new SKU and the restore together: the restore meets no clash.
	restored := f.call("inventory.OfferUpdate", 200, p("offer_id", id(made)), map[string]any{"sku": "B-2", "archived": false})
	if restored["archived_at"] != nil || restored["sku"] != "B-2" {
		t.Fatalf("%v", restored)
	}
	f.call("inventory.OfferUpdate", 200, p("offer_id", id(made)), map[string]any{"archived": true})
	f.call("inventory.SupplierUpdate", 200, p("supplier_id", sid), map[string]any{"archived": true})
	before := f.read("/offers/"+id(made), 200)
	f.refused("inventory.OfferUpdate", 409, "supplier_archived", p("offer_id", id(made)), map[string]any{"note": "n", "archived": false})
	// The field change goes with the refused restore: nothing of the call is written.
	f.refused("inventory.OfferUpdate", 409, "supplier_archived", p("offer_id", id(made)), map[string]any{"sku": "B-3", "archived": false})
	after := f.read("/offers/"+id(made), 200)
	if after["sku"] != "B-2" || after["archived_at"] == nil || after["note"] != before["note"] {
		t.Fatalf("a refused restore wrote its fields: before %v, after %v", before, after)
	}
}

func TestThePriceSheetComparesNewestWithPrevious(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Bambu Lab")
	red := offer(f, sid, spoolType(f, "PLA-RED", "Red", 1000), "R")
	price(f, id(red), "20.00", "2026-11-01")
	price(f, id(red), "18.00", "2026-11-20")
	// One point: no previous and no change. An archived offer is left out.
	blue := offer(f, sid, spoolType(f, "PLA-BLUE", "Blue", 1000), "B")
	price(f, id(blue), "21", "2026-11-01")
	gone := offer(f, sid, spoolType(f, "PLA-GREY", "Grey", 1000), "G")
	f.call("inventory.OfferArchive", 200, p("offer_id", id(gone)), nil)

	sheet := f.read("/suppliers/"+sid+"/price-sheet", 200)
	rows := listOf(sheet, "rows")
	if len(rows) != 2 || rows[0]["type_code"] != "PLA-BLUE" || rows[1]["type_code"] != "PLA-RED" {
		t.Fatalf("%v", sheet)
	}
	if rows[0]["change_pct"] != nil || rows[0]["previous"] != nil || rows[0]["type_label"] != "Blue" {
		t.Fatalf("%v", rows[0])
	}
	if rows[1]["change_pct"] != "-10.0" || rows[1]["newest"].(map[string]any)["price"] != "18" ||
		rows[1]["previous"].(map[string]any)["price"] != "20" {
		t.Fatalf("%v", rows[1])
	}
	f.keep("PriceSheet", mustJSON(t, sheet))
}

func TestAFilamentRowShowsPricePerKg(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Bambu Lab")
	half := offer(f, sid, spoolType(f, "PLA-SMALL", "Red", 500), "S", "pack_size", "4")
	pp := price(f, id(half), "39.99", "2026-11-20")
	// 39.99 / 4 packs / 0.5 kg, at four places.
	if pp["price_per_kg"] != "19.995" || pp["price_per_unit"] != "9.9975" {
		t.Fatalf("%v", pp)
	}
}

func TestAHardwareRowShowsPricePerEach(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "McMaster")
	bolts := offer(f, sid, item(f, "hardware", "M3 bolt"), "M3-100", "pack_size", "100")
	price(f, id(bolts), "7", "2026-11-01")
	price(f, id(bolts), "8.40", "2026-11-20")
	rows := listOf(f.read("/suppliers/"+sid+"/price-sheet", 200), "rows")
	newest := rows[0]["newest"].(map[string]any)
	if rows[0]["type_code"] != nil || rows[0]["type_label"] != "M3 bolt" || newest["price_per_unit"] != "0.084" ||
		newest["price_per_kg"] != nil || rows[0]["change_pct"] != "20.0" {
		t.Fatalf("%v", rows[0])
	}
}

func TestAnInvoicePriceCannotBeDeleted(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Shop")
	made := offer(f, sid, item(f, "hardware", "M3 bolt"), "B-1")
	ctx := context.Background()
	var line string
	if err := f.pool.QueryRow(ctx, `WITH i AS (INSERT INTO invoices (supplier_id, invoice_date, currency, subtotal, total)
		VALUES ($1::uuid, '2026-11-01', 'USD', 5, 5) RETURNING id)
		INSERT INTO invoice_lines (invoice_id, position, description, quantity, unit_price, line_subtotal, line_tax,
		line_total, allocated_cost) SELECT id, 0, 'bolts', 1, 5, 5, 0, 5, 5 FROM i RETURNING id::text`, sid).Scan(&line); err != nil {
		t.Fatal(err)
	}
	var fromInvoice string
	if err := f.pool.QueryRow(ctx, `INSERT INTO offer_price_points (offer_id, price, currency, on_date, source, invoice_line_id)
		VALUES ($1::uuid, 5, 'USD', '2026-11-01', 'invoice', $2::uuid) RETURNING id::text`, id(made), line).Scan(&fromInvoice); err != nil {
		t.Fatal(err)
	}
	f.refused("inventory.PriceDelete", 409, "price_from_invoice", p("price_id", fromInvoice), nil)
	listed := listOf(f.read("/offers/"+id(made)+"/prices", 200), "prices")
	if len(listed) != 1 || listed[0]["invoice_line_id"] != line || listed[0]["invoice_id"] == nil {
		t.Fatalf("%v", listed)
	}
	manual := price(f, id(made), "4.5", "2026-11-02")
	gone := f.call("inventory.PriceDelete", 200, p("price_id", id(manual)), nil)
	if id(gone) != id(manual) {
		t.Fatalf("%v", gone)
	}
	f.refused("inventory.PriceDelete", 404, "price_not_found", p("price_id", id(manual)), nil)
	f.refused("inventory.PriceAdd", 404, "offer_not_found", p("offer_id", "0b7f6a4e-5d3c-4b2a-9e1f-123456789abc"), map[string]any{"price": "1"})
	f.refused("inventory.PriceAdd", 422, "bad_input", p("offer_id", id(made)), map[string]any{"price": "1.00001"})
	f.refused("inventory.PriceAdd", 422, "bad_input", p("offer_id", id(made)), map[string]any{"price": "1", "currency": "usd"})
	// Another currency is kept as sent.
	if got := f.call("inventory.PriceAdd", 201, p("offer_id", id(made)), map[string]any{"price": "1", "currency": "EUR"}); got["currency"] != "EUR" {
		t.Fatalf("%v", got)
	}
}

// Stats count every kind: the spend is the confirmed lines' allocated_cost, each kind's
// units are counted, and the grams are the filament spools' only.
func TestStatsCountEveryKind(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Shop")
	supplier(f, "Drafts only")
	bolt := item(f, "hardware", "M3 bolt")
	typeID := spoolType(f, "PLA-RED", "Red", 1000)
	ctx := context.Background()
	exec := func(sql string, args ...any) string {
		t.Helper()
		var out string
		if err := f.pool.QueryRow(ctx, sql, args...).Scan(&out); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
		return out
	}
	invoice := exec(`INSERT INTO invoices (supplier_id, invoice_date, currency, subtotal, total, status)
		VALUES ($1::uuid, '2026-11-01', 'USD', 42.5, 42.5, 'confirmed') RETURNING id::text`, sid)
	lineSQL := `INSERT INTO invoice_lines (invoice_id, position, description, quantity, unit_price, line_subtotal,
		line_tax, line_total, allocated_cost) VALUES ($1::uuid, $2, 'x', 1, $3, $3, 0, $3, $3) RETURNING id::text`
	spools := exec(lineSQL, invoice, 0, "30")
	bolts := exec(lineSQL, invoice, 1, "12.5")
	for range 2 {
		exec(`INSERT INTO stock_units (item_id, cost_minor, origin, invoice_line_id, created_by)
			VALUES ($1::uuid, 625, 'invoice_line', $2::uuid, '{}') RETURNING id::text`, bolt, bolts)
	}
	spool := exec(`INSERT INTO filament_spools (type_id, grams_left, invoice_line_id) VALUES ($1::uuid, 800, $2::uuid)
		RETURNING id::text`, typeID, spools)
	exec(`INSERT INTO filament_spool_events (spool_id, kind, delta_g, ref_kind, ref_id, data)
		VALUES ($1::uuid, 'print_ended', -50, 'print_run', 'run/sub/0', '{}') RETURNING id::text`, spool)

	got := f.read("/suppliers/stats", 200)
	stats := listOf(got, "stats")
	if len(stats) != 1 {
		t.Fatalf("%v", got)
	}
	s := stats[0]
	if s["supplier_id"] != sid || s["spend"] != "42.5" || s["spool_count"] != float64(1) || s["remaining_g"] != float64(800) ||
		s["consumed_g"] != float64(50) || s["archived"] != false {
		t.Fatalf("%v", s)
	}
	if !strings.Contains(fmt.Sprint(s["received"]), "map[kind_id:hardware qty:2]") {
		t.Fatalf("received %v", s["received"])
	}
	f.keep("SupplierStatsList", mustJSON(t, got))
}

func TestAnOfferWriteRunTwiceWritesOnce(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Shop")
	bolt := item(f, "hardware", "M3 bolt")
	key := newKey()
	body := map[string]any{"supplier_id": sid, "item_id": bolt, "sku": "B-1"}
	first, err := f.tryKey("inventory.OfferCreate", key, nil, body)
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.tryKey("inventory.OfferCreate", key, nil, body)
	if err != nil {
		t.Fatal(err)
	}
	if first.Status != 201 || !bytes.Equal(first.Body, second.Body) {
		t.Fatalf("%d %s\n%s", first.Status, first.Body, second.Body)
	}
	if n := countRows(t, f, `SELECT count(*) FROM supplier_offers`); n != 1 {
		t.Fatalf("%d offers", n)
	}
}

func TestSupplierLinkBambuddy(t *testing.T) {
	f := newFixture(t)
	link := func(bb int, name string) map[string]any {
		return f.call("inventory.SupplierLinkBambuddy", 200, nil, map[string]any{"bb_id": bb, "name": name,
			"values": map[string]any{"website": "https://shop.example", "customer_number": nil, "note": nil}})
	}
	made := link(7, "Shop")
	if made["how"] != "made" {
		t.Fatalf("%v", made)
	}
	if got := link(7, "Renamed"); got["how"] != "found" || got["supplier_id"] != made["supplier_id"] {
		t.Fatalf("%v", got)
	}
	own := supplier(f, "Mine")
	if got := link(8, "MINE"); got["how"] != "linked" || got["supplier_id"] != own {
		t.Fatalf("%v", got)
	}
	// Another unarchived supplier holds the name: no link and no supplier.
	f.refused("inventory.SupplierLinkBambuddy", 409, "supplier_exists", nil, map[string]any{"bb_id": 9, "name": "shop"})
	if got := f.read("/suppliers/"+str(made["supplier_id"]), 200); got["website"] != "https://shop.example" {
		t.Fatalf("%v", got)
	}
}

func TestThePurchasingAnswersMatchTheirGoldenFiles(t *testing.T) {
	all := map[string]json.RawMessage{}
	for _, test := range []func(*testing.T){
		TestASupplierRoundTrips, TestAFilamentItemTakesAnOffer, TestAnOfferSkuMayCoverSeveralItems,
		TestAnArchivedSupplierRefusesAnOffer, TestThePriceSheetComparesNewestWithPrevious,
		TestAnInvoicePriceCannotBeDeleted, TestStatsCountEveryKind, TestSupplierLinkBambuddy,
	} {
		for k, v := range golden(t, test).answers {
			if _, ok := all[k]; !ok {
				all[k] = v
			}
		}
	}
	want := []string{"Supplier", "SupplierList", "SupplierStatsList", "Offer", "OfferList", "PriceList", "ItemPriceList", "PriceSheet"}
	for _, n := range purchasingNames {
		want = append(want, strings.TrimPrefix(n, "inventory."))
	}
	// A directory of their own: the Python models that read them come with the forwarders
	// (layer 5 of #9006), and backend/tests/inventory/test_go_answers.py reads the files
	// of testdata/answers only.
	matchGolden(t, filepath.Join("testdata", "answers", "purchasing"), want, all)
}

// pointAt adds a manual price point written at the time given.
func pointAt(f *fixture, offerID, amount, on, at string) {
	f.t.Helper()
	if _, err := f.pool.Exec(context.Background(), `INSERT INTO offer_price_points (offer_id, price, currency, on_date, source, created_at)
		VALUES ($1::uuid, $2::numeric, 'USD', $3::date, 'manual', $4::timestamptz)`, offerID, amount, on, at); err != nil {
		f.t.Fatal(err)
	}
}

func TestAnOffersLatestPriceIsCostingsNewest(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Bambu Lab")
	o := id(offer(f, sid, spoolType(f, "PLA-TIE", "Red", 1000), "T"))
	for _, amount := range []string{"20", "21", "22"} {
		pointAt(f, o, amount, "2026-11-02", "2026-11-02T10:00:00Z")
	}
	newest, err := costing.NewestPrices(context.Background(), f.pool, []string{o})
	if err != nil || newest[0] == nil {
		t.Fatalf("%v %v", newest, err)
	}
	if latest := f.read("/offers/"+o, 200)["latest_price"].(map[string]any); latest["id"] != newest[0].ID {
		t.Fatalf("latest %v, costing %+v", latest, newest[0])
	}
	if first := listOf(f.read("/offers/"+o+"/prices", 200), "prices")[0]; first["id"] != newest[0].ID {
		t.Fatalf("prices start %v, costing %+v", first, newest[0])
	}
}

func TestAPricePerKgRoundsHalfToEven(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Bambu Lab")
	twin := offer(f, sid, spoolType(f, "PLA-TWIN", "Red", 1000), "T", "pack_size", "2")
	// 21.4001 / 2 packs / 1 kg is 10.70005: half to even is 10.7000.
	if pp := price(f, id(twin), "21.4001", "2026-11-20"); pp["price_per_kg"] != "10.7" || pp["price_per_unit"] != "10.7" {
		t.Fatalf("%v", pp)
	}
}

func TestTheOfferListsPageBySku(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "McMaster")
	a, b := item(f, "hardware", "M3 bolt"), item(f, "hardware", "M3 nut")
	// One SKU covers both items, so the item's name orders them.
	kitNut, kitBolt := offer(f, sid, b, "KIT-1"), offer(f, sid, a, "kit-1")
	first := offer(f, sid, a, "A-1")
	want := strings.Join([]string{id(first), id(kitBolt), id(kitNut)}, ",")
	got, totals := pages(f, "/suppliers/"+sid+"/offers", "offers")
	same(t, []any{strings.Join(got, ",")}, want)
	same(t, totals, float64(3), float64(3), float64(3), float64(3))
	got, _ = pages(f, "/items/"+a+"/offers", "offers")
	same(t, []any{strings.Join(got, ",")}, id(first)+","+id(kitBolt))
	if all := f.read("/suppliers/"+sid+"/offers", 200); all["total"] != float64(3) || len(listOf(all, "offers")) != 3 {
		t.Fatalf("%v", all)
	}
	if got := f.read("/items/"+a+"/offers?after="+noID, 409); got["code"] != "cursor_stale" {
		t.Fatalf("%v", got)
	}
	f.read("/suppliers/"+sid+"/offers?limit=0", 422)
}
