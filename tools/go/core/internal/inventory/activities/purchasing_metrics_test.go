package activities

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

// The purchasing metrics and the cost per unit of K3 (#9006, plan Task 13): ports of the
// purchasing cases of tests/filament/test_metrics_store.py, of tests/filament/test_cost_calc.py
// and of the cost-per-kg cases of tests/api/test_filament_metrics.py, for every item.

const wholeYear = "?since=2026-01-01&until=2026-12-31"

func metrics(f *fixture, query string) map[string]any {
	f.t.Helper()
	got := f.read("/metrics/purchasing"+query, 200)
	f.keep("PurchasingMetrics", mustJSON(f.t, got))
	return got
}

func TestPricePerUnitSeries(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	pla := spoolType(f, "PLA-WHT", "White", 1000)
	spools := offer(f, sid, pla, "S1", "pack_size", "2")
	price(f, id(spools), "40.0000", "2026-11-02")
	bolt := item(f, "hardware", "M3 bolt")
	bolts := offer(f, sid, bolt, "M3-100", "pack_size", "100")
	price(f, id(bolts), "5", "2026-11-03")
	price(f, id(bolts), "6", "2026-11-04")

	series := listOf(metrics(f, wholeYear), "prices")
	if len(series) != 2 {
		t.Fatalf("%v", series)
	}
	// By item name: M3 bolt before PLA-WHT.
	b, s := series[0], series[1]
	if b["item_id"] != bolt || b["kind_id"] != "hardware" || b["type_id"] != nil || b["supplier_name"] != "Acme" ||
		b["currency"] != "USD" || b["pack_uom"] != "each" {
		t.Fatalf("%v", b)
	}
	if got := fmt.Sprint(field(listOf(b, "points"), "price_per_unit")); got != "[0.0500 0.0600]" {
		t.Fatalf("%s", got)
	}
	points := listOf(s, "points")
	if s["type_id"] != pla || s["type_label"] != "PLA-WHT" || len(points) != 1 || points[0]["on_date"] != "2026-11-02" ||
		points[0]["price_per_unit"] != "20.0000" || points[0]["price_per_kg"] != "20.0000" {
		t.Fatalf("%v", s)
	}
	if outside := metrics(f, "?since=2026-01-01&until=2026-11-01"); len(listOf(outside, "prices")) != 0 {
		t.Fatalf("%v", outside)
	}
	f.read("/metrics/purchasing?since=2026-11-02&until=2026-11-01", 422)
	f.read("/metrics/purchasing?since=x&until=2026-11-01", 422)
}

func TestPriceSeriesSplitByCurrency(t *testing.T) {
	f := newFixture(t)
	o := offer(f, supplier(f, "Acme"), spoolType(f, "PLA-WHT", "White", 1000), "S1")
	for _, currency := range []string{"USD", "CAD"} {
		f.call("inventory.PriceAdd", 201, p("offer_id", id(o)), map[string]any{"price": "20", "currency": currency, "on_date": "2026-11-02"})
	}
	series := listOf(metrics(f, wholeYear), "prices")
	if got := fmt.Sprint(field(series, "currency")); got != "[CAD USD]" {
		t.Fatalf("%s", got)
	}
}

func TestAPriceSeriesRoundsHalfToEven(t *testing.T) {
	f := newFixture(t)
	o := offer(f, supplier(f, "Acme"), spoolType(f, "PLA-TWIN", "White", 1000), "S1", "pack_size", "2")
	price(f, id(o), "21.4001", "2026-11-02")
	// 21.4001 / 2 packs / 1 kg is 10.70005.
	points := listOf(listOf(metrics(f, wholeYear), "prices")[0], "points")
	if points[0]["price_per_unit"] != "10.7000" || points[0]["price_per_kg"] != "10.7000" {
		t.Fatalf("%v", points)
	}
}

func TestSpendKeepsEachCurrency(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "Acme")
	confirm(f, id(draft(f, invoiceBody(sid, "number", "R-1"))))
	confirm(f, id(draft(f, invoiceBody(sid, "number", "R-2", "currency", "CAD", "lines", []any{line("50", "", 1)},
		"subtotal", "50", "tax", "0", "shipping", "0", "total", "50.00"))))
	draft(f, invoiceBody(sid, "number", "R-3"))
	spend := listOf(metrics(f, wholeYear), "spend")
	got := []string{}
	for _, r := range spend {
		got = append(got, fmt.Sprintf("%s %s %v %s %s", r["currency"], r["total"], r["invoices"], r["month"], r["supplier_name"]))
	}
	if strings.Join(got, "; ") != "CAD 50.0000 1 2026-11-01 Acme; USD 117.0000 1 2026-11-01 Acme" {
		t.Fatalf("%v", got)
	}
}

func TestSpendGroupsByKind(t *testing.T) {
	f := newFixture(t)
	sid := supplier(f, "McMaster")
	bolt := item(f, "hardware", "M3 bolt")
	pla := spoolType(f, "PLA-WHT", "White", 1000)
	lines := []any{
		map[string]any{"description": "M3 bolts", "quantity": 1, "unit_price": "30", "kind": "stock", "item_id": bolt},
		map[string]any{"description": "M3 nuts", "quantity": 1, "unit_price": "10", "kind": "stock", "item_id": bolt},
		map[string]any{"description": "PLA white", "quantity": 1, "unit_price": "50", "kind": "stock", "item_id": pla},
		map[string]any{"description": "Nozzle service", "quantity": 1, "unit_price": "10", "kind": "expense"},
	}
	confirm(f, id(draft(f, invoiceBody(sid, "lines", lines, "subtotal", "100", "tax", "0", "shipping", "0", "total", "100"))))
	price(f, id(offer(f, sid, bolt, "M3-100", "pack_size", "100")), "5", "2026-11-03")
	rows := listOf(metrics(f, wholeYear), "spend_by_kind")
	got := []string{}
	for _, r := range rows {
		got = append(got, fmt.Sprintf("%v %s %v", r["kind_id"], r["total"], r["lines"]))
	}
	if strings.Join(got, "; ") != "filament 50.0000 1; hardware 40.0000 2; <nil> 10.0000 1" {
		t.Fatalf("%v", got)
	}
}

func cost(f *fixture, query string, status int) map[string]any {
	f.t.Helper()
	got := f.read("/cost-per-unit?currency=USD&"+query, status)
	if status == 200 {
		f.keep("CostPerUnit", mustJSON(f.t, got))
	}
	return got
}

func TestOneSpoolOfAKiloCostsItsPrice(t *testing.T) {
	f := newFixture(t)
	got := cost(f, "price=19.99&pack_size=1000&uom=g", 200)
	if got["cost_per_unit"] != "19.9900" || got["price_per_unit"] != "19.9900" || got["total"] != "19.99" ||
		got["per"] != "kg" || got["currency"] != "USD" || got["tax"] != "0" || got["quantity"] != float64(1) {
		t.Fatalf("%v", got)
	}
}

func TestTaxAndShippingGoIntoTheCostAndOnlyTaxIntoThePrice(t *testing.T) {
	f := newFixture(t)
	got := cost(f, "price=40&tax=3.20&shipping=5&quantity=2&pack_size=750&uom=g", 200)
	// 48.20 / 2 / 0.75 and 43.20 / 2 / 0.75.
	if got["total"] != "48.20" || got["cost_per_unit"] != "32.1333" || got["price_per_unit"] != "28.8000" ||
		got["price"] != "40" || got["tax"] != "3.20" || got["shipping"] != "5" || got["pack_size"] != "750" {
		t.Fatalf("%v", got)
	}
}

func TestACostPerUnitOfAnyUnit(t *testing.T) {
	f := newFixture(t)
	got := cost(f, "price=12&quantity=2&pack_size=100", 200)
	if got["per"] != "each" || got["uom"] != "each" || got["cost_per_unit"] != "0.0600" {
		t.Fatalf("%v", got)
	}
	if got := cost(f, "price=10&pack_size=2.5&uom=m", 200); got["per"] != "m" || got["cost_per_unit"] != "4.0000" {
		t.Fatalf("%v", got)
	}
}

func TestCostRoundsHalfToEvenToFourPlaces(t *testing.T) {
	f := newFixture(t)
	if got := cost(f, "price=1&pack_size=3000&uom=g", 200); got["cost_per_unit"] != "0.3333" {
		t.Fatalf("%v", got)
	}
	if got := cost(f, "price=2&pack_size=3000&uom=g", 200); got["cost_per_unit"] != "0.6667" {
		t.Fatalf("%v", got)
	}
	// 21.4001 for 2 kg is 10.70005, a tie at the fifth place.
	if got := cost(f, "price=21.4001&quantity=2&pack_size=1000&uom=g", 200); got["cost_per_unit"] != "10.7000" ||
		got["price_per_unit"] != "10.7000" {
		t.Fatalf("%v", got)
	}
}

func TestACostPastTheColumnIsRefused(t *testing.T) {
	f := newFixture(t)
	if got := cost(f, "price=99999999.9999&pack_size=1&uom=g", 422); got["code"] != "cost_too_high" {
		t.Fatalf("%v", got)
	}
	for _, q := range []string{"price=-1&pack_size=1", "price=1.00001&pack_size=1", "price=1&tax=-0.01&pack_size=1",
		"price=1e13&pack_size=1", "price=1&quantity=0&pack_size=1", "price=1&quantity=1001&pack_size=1",
		"price=1&pack_size=0", "price=1", "pack_size=1"} {
		cost(f, q, 422)
	}
	f.read("/cost-per-unit?price=1&pack_size=1", 422)
}

func TestTheMetricsAnswersMatchTheirGoldenFiles(t *testing.T) {
	all := map[string]json.RawMessage{}
	for _, test := range []func(*testing.T){TestSpendGroupsByKind, TestPricePerUnitSeries, TestTaxAndShippingGoIntoTheCostAndOnlyTaxIntoThePrice} {
		for k, v := range golden(t, test).answers {
			if _, ok := all[k]; !ok {
				all[k] = v
			}
		}
	}
	matchGolden(t, filepath.Join("testdata", "answers", "purchasing"), []string{"PurchasingMetrics", "CostPerUnit"}, all)
}
