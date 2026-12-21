package store

import (
	"context"
	"math/big"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/costing"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// The purchasing metrics and the cost per unit of K3 (#9006, plan Task 13; they replace
// filament/metrics_store.py purchasing and filament/cost_calc.py). The prices per unit and
// per kg are costing.PerUnit and costing.PerKg, as scanPrice derives them, so a metric and a
// price point agree.

// PurchasingMetrics is, from since to until (both included, YYYY-MM-DD):
//   - each item's price per unit at each supplier, one series per currency and pack_uom,
//     by item name, supplier name, currency and unit, each series oldest first;
//   - the confirmed invoices' totals per supplier, month and currency;
//   - their lines' allocated cost per supplier, month, currency and item kind.
//
// Archived suppliers and offers are kept: their prices were paid. A personal line (#9290)
// is left out: its allocated cost is taken off its invoice's total, it is in no kind's
// spend, and a price point of its line is in no series.
func PurchasingMetrics(ctx context.Context, q Querier, since, until string) (wire.PurchasingMetrics, error) {
	out := wire.PurchasingMetrics{Prices: []wire.PriceSeries{}}
	type key struct{ item, supplier, currency, uom string }
	series := map[key]int{}
	rows, err := q.Query(ctx, `SELECT pp.price::text, pp.currency, to_char(pp.on_date, 'YYYY-MM-DD'),
		to_char(pp.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), o.pack_size::text,
		o.pack_uom, i.id::text, i.name, i.kind_id, t.id::text, t.code, t.label_weight_g, o.supplier_id::text, s.name
		FROM offer_price_points pp
		JOIN supplier_offers o ON o.id = pp.offer_id
		JOIN items i ON i.id = o.item_id
		LEFT JOIN filament_spool_types t ON t.item_id = o.item_id
		JOIN suppliers s ON s.id = o.supplier_id
		LEFT JOIN invoice_lines il ON il.id = pp.invoice_line_id
		WHERE pp.on_date BETWEEN $1::date AND $2::date AND il.kind IS DISTINCT FROM 'personal'
		ORDER BY upper(i.name), i.id, upper(s.name), o.supplier_id, pp.currency, o.pack_uom,
			`+costing.OldestFirst, since, until)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var price, pack string
		var labelG *int64
		var s wire.PriceSeries
		var p wire.PricePerUnit
		if err := rows.Scan(&price, &s.Currency, &p.OnDate, &p.CreatedAt, &pack, &s.PackUOM, &s.ItemID, &s.ItemName, &s.KindID,
			&s.TypeID, &s.TypeLabel, &labelG, &s.SupplierID, &s.SupplierName); err != nil {
			return out, err
		}
		p.PricePerUnit = costing.PerUnit(numeric(price), numeric(pack))
		p.PricePerUnitRounded = costing.PerUnitRounded(numeric(price), numeric(pack))
		if labelG != nil {
			kg := costing.PerKg(numeric(price), numeric(pack), *labelG)
			p.PricePerKg = &kg
			p.PricePerKgRounded = costing.PerKgRounded(numeric(price), numeric(pack), *labelG)
		}
		k := key{s.ItemID, s.SupplierID, s.Currency, s.PackUOM}
		at, ok := series[k]
		if !ok {
			at = len(out.Prices)
			series[k] = at
			s.Points = []wire.PricePerUnit{}
			out.Prices = append(out.Prices, s)
		}
		out.Prices[at].Points = append(out.Prices[at].Points, p)
	}
	if err := rows.Err(); err != nil {
		return out, err
	}
	if out.Spend, err = collect(ctx, q, func(row pgx.Row) (wire.SpendRow, error) {
		var r wire.SpendRow
		return r, row.Scan(&r.SupplierID, &r.SupplierName, &r.Month, &r.Currency, &r.Total, &r.Invoices)
	}, `SELECT i.supplier_id::text, s.name, to_char(date_trunc('month', i.invoice_date), 'YYYY-MM-DD') AS month,
		i.currency, sum(i.total - coalesce((SELECT sum(l.allocated_cost) FROM invoice_lines l
			WHERE l.invoice_id = i.id AND l.kind = 'personal'), 0))::numeric(14,4)::text, count(*)::int
		FROM invoices i JOIN suppliers s ON s.id = i.supplier_id
		WHERE i.status = 'confirmed' AND i.invoice_date BETWEEN $1::date AND $2::date
		GROUP BY i.supplier_id, s.name, month, i.currency
		ORDER BY month, upper(s.name), i.supplier_id, i.currency`, since, until); err != nil {
		return out, err
	}
	out.SpendByKind, err = collect(ctx, q, func(row pgx.Row) (wire.KindSpendRow, error) {
		var r wire.KindSpendRow
		return r, row.Scan(&r.SupplierID, &r.SupplierName, &r.Month, &r.Currency, &r.KindID, &r.Total, &r.Lines)
	}, `SELECT i.supplier_id::text, s.name, to_char(date_trunc('month', i.invoice_date), 'YYYY-MM-DD') AS month,
		i.currency, it.kind_id, sum(l.allocated_cost)::numeric(14,4)::text, count(*)::int
		FROM invoice_lines l
		JOIN invoices i ON i.id = l.invoice_id
		JOIN suppliers s ON s.id = i.supplier_id
		LEFT JOIN items it ON it.id = l.item_id
		WHERE i.status = 'confirmed' AND i.invoice_date BETWEEN $1::date AND $2::date AND l.kind <> 'personal'
		GROUP BY i.supplier_id, s.name, month, i.currency, it.kind_id
		ORDER BY month, upper(s.name), i.supplier_id, i.currency, it.kind_id NULLS LAST`, since, until)
	return out, err
}

// CostQuery is GET /cost-per-unit's query, as received: money is a decimal string.
type CostQuery struct {
	Price, Tax, Shipping, Quantity, PackSize, UOM, Currency string
}

// costLimit is numeric(12,4)'s bound: a cost per unit must be under it.
var costLimit = moneyLimit

var plainDecimal = regexp.MustCompile(`^[0-9]+(\.[0-9]+)?$`)

func places(s string) int {
	if dot := strings.IndexByte(s, '.'); dot >= 0 {
		return len(s) - dot - 1
	}
	return 0
}

// costMoney is a price, tax or shipping: 0 or more, below 10^8, with at most four places.
func costMoney(name, s string) (*big.Rat, string, error) {
	if s == "" {
		s = "0"
	}
	if !plainDecimal.MatchString(s) || places(s) > 4 {
		return nil, "", badInput("%s is a decimal of 0 or more with at most four places: %q", name, s)
	}
	r := numeric(s)
	if r.Cmp(moneyLimit) >= 0 {
		return nil, "", badInput("%s is below 100000000: %s", name, s)
	}
	return r, r.FloatString(places(s)), nil
}

// CostPerUnit works out what price, tax and shipping for quantity packs of pack_size units
// of uom come to per unit (per kg for uom "g"), as costing.PerUnit rounds a price: four
// places, half to even. cost_per_unit takes all three (what an invoice line gives its stock), and
// price_per_unit leaves shipping out (a price point's basis). total keeps the most places of
// its inputs. It writes nothing: cost_too_high at 10^8 or more, else bad_input.
func CostPerUnit(in CostQuery) (wire.CostPerUnit, error) {
	var out wire.CostPerUnit
	price, priceText, err := costMoney("price", in.Price)
	if err != nil {
		return out, err
	}
	if in.Price == "" {
		return out, badInput("price is required")
	}
	tax, taxText, err := costMoney("tax", in.Tax)
	if err != nil {
		return out, err
	}
	shipping, shippingText, err := costMoney("shipping", in.Shipping)
	if err != nil {
		return out, err
	}
	quantity := 1
	if in.Quantity != "" {
		if quantity, err = strconv.Atoi(in.Quantity); err != nil || quantity < 1 || quantity > 1000 {
			return out, badInput("quantity is a whole number from 1 to 1000: %q", in.Quantity)
		}
	}
	if !plainDecimal.MatchString(in.PackSize) || places(in.PackSize) > 6 || numeric(in.PackSize).Sign() <= 0 ||
		numeric(in.PackSize).Cmp(limit) >= 0 {
		return out, badInput("pack_size is a decimal above 0 with at most six places: %q", in.PackSize)
	}
	pack := numeric(in.PackSize)
	uom := strings.TrimSpace(in.UOM)
	if in.UOM == "" {
		uom = "each"
	}
	if uom == "" || utf8.RuneCountInString(uom) > packUOMMax {
		return out, badInput("uom is 1 to %d characters", packUOMMax)
	}
	if !currencyText.MatchString(in.Currency) {
		return out, badInput("a currency is three capital letters: %q", in.Currency)
	}
	per, units := uom, new(big.Rat).Mul(big.NewRat(int64(quantity), 1), pack)
	if uom == "g" {
		per, units = "kg", units.Quo(units, big.NewRat(1000, 1))
	}
	total := new(big.Rat).Add(new(big.Rat).Add(price, tax), shipping)
	cost := numeric(costing.PerUnit(total, units))
	if cost.Cmp(costLimit) >= 0 {
		return out, &Refused{Status: 422, Code: "cost_too_high", Detail: "the cost per unit is more than a cost can hold (10^8)"}
	}
	most := max(places(priceText), places(taxText), places(shippingText))
	return wire.CostPerUnit{
		Currency: in.Currency, Price: priceText, Tax: taxText, Shipping: shippingText, Quantity: quantity,
		PackSize: pack.FloatString(places(in.PackSize)), UOM: uom, Per: per, Total: total.FloatString(most),
		CostPerUnit:  cost.FloatString(4),
		PricePerUnit: costing.PerUnit(new(big.Rat).Add(price, tax), units),
	}, nil
}
