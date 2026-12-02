package activities

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

// The shopping list for every item (#9006, plan Task 12): ports of
// tests/filament/test_shopping.py, and the item low_stock auto-add.

const noShoppingID = "00000000-0000-4000-8000-000000000001"

func shop(f *fixture, body map[string]any) map[string]any {
	f.t.Helper()
	return f.call("inventory.ShoppingAdd", 201, nil, body)
}

func shopText(f *fixture, text string, extra ...any) string {
	f.t.Helper()
	body := map[string]any{"text": text}
	for i := 0; i+1 < len(extra); i += 2 {
		body[extra[i].(string)] = extra[i+1]
	}
	return id(shop(f, body))
}

func shopping(f *fixture, query string) []map[string]any {
	f.t.Helper()
	got := f.read("/shopping-list"+query, 200)
	f.keep("ShoppingList", mustJSON(f.t, got))
	return listOf(got, "items")
}

// namedType is a spool type with a brand and a subtype, PLA Basic by Bambu Lab in Misty
// Blue, and gives its item's id (spoolType's rule).
func namedType(f *fixture) string {
	f.t.Helper()
	typeID := spoolType(f, "PLA-MB", "Misty Blue", 1000)
	ctx := context.Background()
	for _, sql := range []string{
		`INSERT INTO filament_brands (name) SELECT 'Bambu Lab' WHERE NOT EXISTS (SELECT 1 FROM filament_brands WHERE name = 'Bambu Lab')`,
		`INSERT INTO filament_subtypes (name) SELECT 'Basic' WHERE NOT EXISTS (SELECT 1 FROM filament_subtypes WHERE name = 'Basic')`,
	} {
		if _, err := f.pool.Exec(ctx, sql); err != nil {
			f.t.Fatal(err)
		}
	}
	if _, err := f.pool.Exec(ctx, `UPDATE filament_spool_types
		SET brand_id = (SELECT id FROM filament_brands WHERE name = 'Bambu Lab' ORDER BY id LIMIT 1),
		    subtype_id = (SELECT id FROM filament_subtypes WHERE name = 'Basic' ORDER BY id LIMIT 1)
		WHERE id = $1::uuid`, typeID); err != nil {
		f.t.Fatal(err)
	}
	return typeID
}

func TestAFilamentRowReadsItsText(t *testing.T) {
	f := newFixture(t)
	item := namedType(f)
	row := shop(f, map[string]any{"item_id": item})
	if row["text"] != "PLA PLA-MB" || row["brand"] != "Bambu Lab" || row["subtype"] != "Basic" ||
		row["colour_name"] != "Misty Blue" || row["type_id"] != item || row["item_id"] != item ||
		row["kind_id"] != "filament" || row["status"] != "pending" || row["quantity_packs"] != float64(1) {
		t.Fatalf("%v", row)
	}
	given := shop(f, map[string]any{"item_id": item, "colour_name": "Other"})
	if given["colour_name"] != "Other" || given["brand"] != "Bambu Lab" {
		t.Fatalf("%v", given)
	}
	// The text stays when the type is archived, and an archived type is still added.
	if _, err := f.pool.Exec(context.Background(), `UPDATE filament_spool_types SET archived_at = now() WHERE id = $1::uuid`, item); err != nil {
		t.Fatal(err)
	}
	again := shop(f, map[string]any{"item_id": item})
	if again["text"] != "PLA PLA-MB" || again["type_id"] != item {
		t.Fatalf("%v", again)
	}
	for _, r := range shopping(f, "") {
		if r["text"] != "PLA PLA-MB" || r["brand"] != "Bambu Lab" {
			t.Fatalf("%v", r)
		}
	}
}

func TestAnyItemOrOfferIsARow(t *testing.T) {
	f := newFixture(t)
	bolt := id(f.call("inventory.ItemCreate", 201, nil, map[string]any{"kind_id": "hardware", "name": "M3 bolt", "manufacturer": "Bossard"}))
	row := shop(f, map[string]any{"item_id": bolt, "quantity_packs": 3})
	if row["text"] != "M3 bolt" || row["brand"] != "Bossard" || row["type_id"] != nil || row["item_name"] != "M3 bolt" ||
		row["kind_id"] != "hardware" || row["quantity_packs"] != float64(3) {
		t.Fatalf("%v", row)
	}
	o := offer(f, supplier(f, "Acme"), bolt, "M3-100", "pack_size", "100")
	byOffer := shop(f, map[string]any{"offer_id": id(o)})
	if byOffer["item_id"] != bolt || byOffer["offer_id"] != id(o) || byOffer["text"] != "M3 bolt" {
		t.Fatalf("%v", byOffer)
	}
	other := item(f, "hardware", "M4 bolt")
	f.refused("inventory.ShoppingAdd", 422, "bad_shopping_ref", nil, map[string]any{"item_id": other, "offer_id": id(o)})
	f.refused("inventory.ShoppingAdd", 422, "bad_shopping_ref", nil, map[string]any{"item_id": noShoppingID})
	f.refused("inventory.ShoppingAdd", 422, "bad_shopping_ref", nil, map[string]any{"offer_id": noShoppingID})
	f.refused("inventory.ShoppingAdd", 422, "bad_input", nil, map[string]any{"quantity_packs": 1})
	f.refused("inventory.ShoppingAdd", 422, "bad_input", nil, map[string]any{"text": "PETG", "quantity_packs": 1001})
	f.refused("inventory.ShoppingAdd", 422, "bad_input", nil, map[string]any{"text": strings.Repeat("x", 129)})
	// A free text row names no item.
	free := shop(f, map[string]any{"text": "PETG", "brand": "Polymaker"})
	if free["item_id"] != nil || free["text"] != "PETG" || free["brand"] != "Polymaker" {
		t.Fatalf("%v", free)
	}
	// An offer change keeps to the row's item.
	f.refused("inventory.ShoppingUpdate", 422, "bad_shopping_ref", p("shopping_id", id(row)),
		map[string]any{"offer_id": id(offer(f, supplier(f, "Other"), other, "M4"))})
	if got := f.call("inventory.ShoppingUpdate", 200, p("shopping_id", id(row)), map[string]any{"offer_id": id(o)}); got["offer_id"] != id(o) {
		t.Fatalf("%v", got)
	}
}

func TestMarkingPurchasedStampsTheTimeAndPendingClearsIt(t *testing.T) {
	f := newFixture(t)
	row := shopText(f, "PETG")
	bought := f.call("inventory.ShoppingUpdate", 200, p("shopping_id", row), map[string]any{"status": "purchased"})
	if bought["status"] != "purchased" || bought["purchased_at"] == nil {
		t.Fatalf("%v", bought)
	}
	again := f.call("inventory.ShoppingUpdate", 200, p("shopping_id", row), map[string]any{"status": "purchased", "note": "x"})
	if again["purchased_at"] != bought["purchased_at"] || again["note"] != "x" {
		t.Fatalf("%v", again)
	}
	back := f.call("inventory.ShoppingUpdate", 200, p("shopping_id", row), map[string]any{"status": "pending"})
	if back["status"] != "pending" || back["purchased_at"] != nil || !(str(back["updated_at"]) > str(back["created_at"])) {
		t.Fatalf("%v", back)
	}
	f.refused("inventory.ShoppingUpdate", 404, "shopping_item_not_found", p("shopping_id", noShoppingID), map[string]any{"note": "n"})
	f.refused("inventory.ShoppingUpdate", 422, "bad_input", p("shopping_id", row), map[string]any{"status": "lost"})
	f.refused("inventory.ShoppingUpdate", 422, "bad_input", p("shopping_id", row), map[string]any{"quantity_packs": nil})
}

func TestAPatchChangesOnlyWhatItSends(t *testing.T) {
	f := newFixture(t)
	row := shopText(f, "PETG", "quantity_packs", 2, "note", "keep")
	changed := f.call("inventory.ShoppingUpdate", 200, p("shopping_id", row), map[string]any{"quantity_packs": 5})
	if changed["quantity_packs"] != float64(5) || changed["note"] != "keep" {
		t.Fatalf("%v", changed)
	}
	if cleared := f.call("inventory.ShoppingUpdate", 200, p("shopping_id", row), map[string]any{"note": nil}); cleared["note"] != nil {
		t.Fatalf("%v", cleared)
	}
}

func TestPendingListsFirstThenNewest(t *testing.T) {
	f := newFixture(t)
	first := shopText(f, "A")
	second := shopText(f, "B")
	third := shopText(f, "C")
	f.call("inventory.ShoppingUpdate", 200, p("shopping_id", third), map[string]any{"status": "purchased"})
	var ids []string
	for _, r := range shopping(f, "") {
		ids = append(ids, id(r))
	}
	if strings.Join(ids, ",") != strings.Join([]string{second, first, third}, ",") {
		t.Fatalf("%v", ids)
	}
	if got := shopping(f, "?status=purchased"); len(got) != 1 || id(got[0]) != third {
		t.Fatalf("%v", got)
	}
	f.read("/shopping-list?status=lost", 422)
}

func TestRemoveAndClear(t *testing.T) {
	f := newFixture(t)
	row := shopText(f, "PETG")
	f.call("inventory.ShoppingRemove", 200, p("shopping_id", row), nil)
	f.refused("inventory.ShoppingRemove", 404, "shopping_item_not_found", p("shopping_id", row), nil)
	bought := shopText(f, "A")
	shopText(f, "B")
	shopText(f, "C")
	f.call("inventory.ShoppingUpdate", 200, p("shopping_id", bought), map[string]any{"status": "purchased"})
	if got := f.call("inventory.ShoppingClear", 200, nil, map[string]any{"purchased_only": true}); got["removed"] != float64(1) {
		t.Fatalf("%v", got)
	}
	// A kind's clear leaves the rows of other kinds' items.
	shop(f, map[string]any{"item_id": spoolType(f, "PLA-RED", "Red", 1000)})
	bolt := shop(f, map[string]any{"item_id": item(f, "hardware", "M3 bolt")})
	if got := f.call("inventory.ShoppingClear", 200, nil, map[string]any{"kind_id": "filament"}); got["removed"] != float64(3) {
		t.Fatalf("%v", got)
	}
	if got := shopping(f, ""); len(got) != 1 || id(got[0]) != id(bolt) {
		t.Fatalf("%v", got)
	}
	if got := f.call("inventory.ShoppingClear", 200, nil, map[string]any{}); got["removed"] != float64(1) {
		t.Fatalf("%v", got)
	}
	if got := shopping(f, ""); len(got) != 0 {
		t.Fatalf("%v", got)
	}
}

// spool_types_only clears what the filament list shows: free text and the rows of an item
// with a spool type, not a filament item that has none.
func TestASpoolTypeClearKeepsAFilamentItemWithNoType(t *testing.T) {
	f := newFixture(t)
	shopText(f, "A")
	shop(f, map[string]any{"item_id": spoolType(f, "PLA-RED", "Red", 1000)})
	looseItem := id(f.call("inventory.ItemCreate", 201, nil, map[string]any{"kind_id": "filament", "name": "Loose filament",
		"properties": map[string]any{"rgba": "FF0000FF", "diameter_mm": 1.75}}))
	loose := shop(f, map[string]any{"item_id": looseItem})
	if got := f.call("inventory.ShoppingClear", 200, nil, map[string]any{"spool_types_only": true}); got["removed"] != float64(2) {
		t.Fatalf("%v", got)
	}
	if got := shopping(f, ""); len(got) != 1 || id(got[0]) != id(loose) {
		t.Fatalf("%v", got)
	}
}

// spool_types_only on an add, a change and a removal keeps the filament forwarder to the rows
// its list shows: an item with no spool type is refused, and its row is not found.
func TestSpoolTypesOnlyWritesKeepToTheFilamentRows(t *testing.T) {
	f := newFixture(t)
	bolt := item(f, "hardware", "M3 bolt")
	f.refused("inventory.ShoppingAdd", 422, "bad_shopping_ref", nil, map[string]any{"item_id": bolt, "spool_types_only": true})
	// An add by offer resolves the offer's item first, and that item is checked too.
	boltOffer := offer(f, supplier(f, "Bolts"), bolt, "M3")
	f.refused("inventory.ShoppingAdd", 422, "bad_shopping_ref", nil,
		map[string]any{"offer_id": id(boltOffer), "spool_types_only": true})
	if got := shopping(f, ""); len(got) != 0 {
		t.Fatalf("%v", got)
	}
	typed := shop(f, map[string]any{"item_id": spoolType(f, "PLA-RED", "Red", 1000), "spool_types_only": true})
	free := shop(f, map[string]any{"text": "PETG", "spool_types_only": true})
	hidden := shop(f, map[string]any{"item_id": bolt})
	only := map[string]any{"spool_types_only": true}
	f.refused("inventory.ShoppingUpdate", 404, "shopping_item_not_found", p("shopping_id", id(hidden)),
		map[string]any{"note": "n", "spool_types_only": true})
	f.refused("inventory.ShoppingRemove", 404, "shopping_item_not_found", p("shopping_id", id(hidden)), only)
	for _, row := range []map[string]any{typed, free} {
		if got := f.call("inventory.ShoppingUpdate", 200, p("shopping_id", id(row)),
			map[string]any{"note": "n", "spool_types_only": true}); got["note"] != "n" {
			t.Fatalf("%v", got)
		}
		f.call("inventory.ShoppingRemove", 200, p("shopping_id", id(row)), only)
	}
	// Without it, the hidden row is any other row.
	f.call("inventory.ShoppingUpdate", 200, p("shopping_id", id(hidden)), map[string]any{"note": "n"})
	f.call("inventory.ShoppingRemove", 200, p("shopping_id", id(hidden)), nil)
}

// lowBolt is a lot item with shopping_auto_add, low_stock 5, and 10 on hand.
func lowBolt(f *fixture) string {
	f.t.Helper()
	bolt := id(f.call("inventory.ItemCreate", 201, nil, map[string]any{"kind_id": "hardware", "name": "M3 bolt",
		"low_stock": "5", "shopping_auto_add": true}))
	f.call("inventory.ReceiveLot", 201, p("item_id", bolt), map[string]any{"qty": "10", "unit_cost_minor": "5"})
	return bolt
}

func pendingOf(t *testing.T, f *fixture, itemID string) int {
	t.Helper()
	var n int
	if err := f.pool.QueryRow(context.Background(), `SELECT count(*) FROM shopping_items
		WHERE item_id = $1::uuid AND status = 'pending'`, itemID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestLowStockAddsOneRow(t *testing.T) {
	f := newFixture(t)
	bolt := lowBolt(f)
	if got := f.read("/items/"+bolt, 200); got["shopping_auto_add"] != true {
		t.Fatalf("%v", got)
	}
	f.call("inventory.Take", 200, p("item_id", bolt), map[string]any{"qty": "4"})
	if n := pendingOf(t, f, bolt); n != 0 {
		t.Fatalf("%d rows above low stock", n)
	}
	f.call("inventory.Take", 200, p("item_id", bolt), map[string]any{"qty": "1"})
	rows := shopping(f, "")
	if len(rows) != 1 || rows[0]["item_id"] != bolt || rows[0]["text"] != "M3 bolt" ||
		!strings.Contains(str(rows[0]["note"]), "5 each left") {
		t.Fatalf("%v", rows)
	}
	// A count to the low stock level adds one too, once the row is bought.
	f.call("inventory.ShoppingUpdate", 200, p("shopping_id", id(rows[0])), map[string]any{"status": "purchased"})
	f.call("inventory.Count", 200, p("item_id", bolt), map[string]any{"on_hand": "3", "note": "stocktake"})
	if n := pendingOf(t, f, bolt); n != 1 {
		t.Fatalf("%d rows after a count", n)
	}
}

func TestAPendingRowIsNotAddedTwice(t *testing.T) {
	f := newFixture(t)
	bolt := lowBolt(f)
	shop(f, map[string]any{"item_id": bolt})
	f.call("inventory.Take", 200, p("item_id", bolt), map[string]any{"qty": "6"})
	f.call("inventory.Take", 200, p("item_id", bolt), map[string]any{"qty": "1"})
	if n := pendingOf(t, f, bolt); n != 1 {
		t.Fatalf("%d pending rows", n)
	}
}

func TestTheAutoAddIsPerItem(t *testing.T) {
	f := newFixture(t)
	// Off by default: no row.
	off := id(f.call("inventory.ItemCreate", 201, nil, map[string]any{"kind_id": "hardware", "name": "M5 bolt", "low_stock": "5"}))
	f.call("inventory.ReceiveLot", 201, p("item_id", off), map[string]any{"qty": "6", "unit_cost_minor": "5"})
	f.call("inventory.Take", 200, p("item_id", off), map[string]any{"qty": "6"})
	if n := pendingOf(t, f, off); n != 0 {
		t.Fatalf("%d rows with the toggle off", n)
	}
	// Turned on through the item's save, the next use adds it.
	if got := f.call("inventory.ItemUpdate", 200, p("item_id", off), map[string]any{"shopping_auto_add": true}); got["shopping_auto_add"] != true {
		t.Fatalf("%v", got)
	}
	f.call("inventory.ReceiveLot", 201, p("item_id", off), map[string]any{"qty": "6", "unit_cost_minor": "5"})
	f.call("inventory.Take", 200, p("item_id", off), map[string]any{"qty": "2"})
	if n := pendingOf(t, f, off); n != 1 {
		t.Fatalf("%d rows with the toggle on", n)
	}
	// A unit leaves stock by its retire step.
	nozzle := id(f.call("inventory.ItemCreate", 201, nil, map[string]any{"kind_id": "nozzle", "name": "0.4 hardened",
		"low_stock": "1", "shopping_auto_add": true}))
	units := f.call("inventory.ReceiveUnits", 201, p("item_id", nozzle), map[string]any{"count": 2, "cost_minor": "1500"})["units"].([]any)
	f.call("inventory.UnitStatus", 200, p("unit_id", id(units[0].(map[string]any))), map[string]any{"status": "scrapped"})
	if n := pendingOf(t, f, nozzle); n != 1 {
		t.Fatalf("%d rows for the nozzle", n)
	}
}

func TestTheShoppingAnswersMatchTheirGoldenFiles(t *testing.T) {
	all := map[string]json.RawMessage{}
	for _, test := range []func(*testing.T){
		TestAFilamentRowReadsItsText, TestMarkingPurchasedStampsTheTimeAndPendingClearsIt, TestRemoveAndClear,
	} {
		for k, v := range golden(t, test).answers {
			if _, ok := all[k]; !ok {
				all[k] = v
			}
		}
	}
	want := []string{"ShoppingList"}
	for _, n := range shoppingNames {
		want = append(want, strings.TrimPrefix(n, "inventory."))
	}
	matchGolden(t, filepath.Join("testdata", "answers", "purchasing"), want, all)
}
