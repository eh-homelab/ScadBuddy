package activities

import (
	"fmt"
	"strings"
	"testing"
)

// proposedBolt is a proposed hardware item with a property and its offer.
func proposedBolt(name string) map[string]any {
	return map[string]any{"kind": "hardware", "name": name, "manufacturer": "Acme", "properties": map[string]any{"mpn": "B-3"},
		"offer": map[string]any{"sku": "B-3", "url": "https://shop.example/b-3", "pack_size": "100", "pack_uom": "box", "note": "zinc"}}
}

// A confirm makes the item a line proposes with the values the person saw, and two lines that
// propose one item, in any case, receive into it: its stock and its price are not split over
// two items.
func TestTwoLinesProposingOneNewItemShareIt(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Bolt Depot")
	invoice := untaxed(f, sid,
		map[string]any{"description": "bolts", "quantity": 2, "unit_price": "10", "pack_size": "100", "proposed_item": proposedBolt("M3 bolt")},
		map[string]any{"description": "more", "quantity": 1, "unit_price": "12", "pack_size": "100", "proposed_item": proposedBolt("m3 BOLT")})
	items := count(f, "items")

	lines := linesOf(confirmInvoice(f, id(invoice)))

	made := str(lines[0]["item_id"])
	if made == "" || lines[1]["item_id"] != made || lines[0]["offer_id"] != lines[1]["offer_id"] || count(f, "items") != items+1 {
		t.Fatalf("the lines are %v", lines)
	}
	got := f.read("/items/"+made, 200)
	if got["name"] != "M3 bolt" || got["manufacturer"] != "Acme" || got["on_hand"] != "300" {
		t.Errorf("the item is %v", got)
	}
	if props := jsonRows(f, `SELECT jsonb_object_agg(p.key, p.value) FROM entity_properties p JOIN entities e ON e.id = p.entity_id
		WHERE e.kind = 'item' AND e.ref = $1`, made); fmt.Sprint(props) != "[map[mpn:B-3]]" {
		t.Errorf("the item's properties are %v", props)
	}
	o := f.read("/offers/"+str(lines[0]["offer_id"]), 200)
	if o["sku"] != "B-3" || o["url"] != "https://shop.example/b-3" || o["pack_size"] != "100" || o["pack_uom"] != "box" || o["note"] != "zinc" {
		t.Errorf("the offer is %v", o)
	}
	// 20 over 200 bolts and 12 over 100: each lot keeps its own cost, in minor units a bolt.
	costs := jsonRows(f, `SELECT jsonb_build_object('qty', trim_scale(received_qty)::text, 'cost', trim_scale(unit_cost_minor)::text)
		FROM stock_lots WHERE item_id = $1::uuid ORDER BY received_qty DESC`, made)
	if fmt.Sprint(costs) != "[map[cost:10 qty:200] map[cost:12 qty:100]]" {
		t.Errorf("the lots are %v", costs)
	}
}

// Two drafts can name one lot. The first confirm takes it; the second is refused by the
// line's position and books nothing, so one lot is not paid for twice.
func TestAConfirmRefusesALotThatAnotherInvoiceTook(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Bolt Depot")
	bolt := item(f, "hardware", "Bolt")
	drafted := func(lot string) string {
		return id(untaxed(f, sid, map[string]any{"description": "B-3", "quantity": 1, "unit_price": "5", "item_id": bolt,
			"adopt_ids": []any{lot}}))
	}
	taken := id(f.call("inventory.ReceiveLot", 201, p("item_id", bolt), map[string]any{"qty": "1"}))
	first, second := drafted(taken), drafted(taken)
	confirmInvoice(f, first)
	before := stockCounts(f)
	out := confirmRefused(f, second, 409, "invoice_line_refused")
	if out["position"] != float64(1) || !strings.HasSuffix(str(out["detail"]), "line 1: it adopts "+taken+", which an invoice line has") {
		t.Errorf("stock that another invoice took: %v", out)
	}

	if after := stockCounts(f); after != before || statusOf(f, second) != "draft" {
		t.Errorf("a refused confirm left %s, was %s", after, before)
	}
}
