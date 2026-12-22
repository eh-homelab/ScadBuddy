package store

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/costing"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// Price points (#9006 K3, plan Task 3; filament/suppliers.py and inventory/offers.py): the
// price of one pack of an offer, with tax, in any ISO currency. A person's price is manual;
// an invoice's names its line and goes with its invoice. The prices per unit and per kg are
// derived on read, so a change to a pack size or a label weight reads into every point.

// moneyLimit is numeric(12,4)'s bound: a price is below it.
var moneyLimit = new(big.Rat).SetInt64(100_000_000)

func priceNotFound(id string) error {
	return &Refused{Status: 404, Code: "price_not_found", Detail: fmt.Sprintf("no price point '%s'", id)}
}

const priceColumns = `pp.id::text, pp.offer_id::text, pp.price::text, pp.currency, to_char(pp.on_date, 'YYYY-MM-DD'),
    pp.source, pp.invoice_line_id::text, il.invoice_id::text, pp.created_at, o.pack_size::text, t.label_weight_g`

const priceFrom = ` FROM offer_price_points pp
JOIN supplier_offers o ON o.id = pp.offer_id
LEFT JOIN filament_spool_types t ON t.item_id = o.item_id
LEFT JOIN invoice_lines il ON il.id = pp.invoice_line_id`

// priceOrder is costing's newest-first order.
const priceOrder = " ORDER BY " + costing.NewestFirst

// scanPrice reads priceColumns, then extra, and derives the prices per unit and per kg
// (costing.PerUnit and costing.PerKg).
func scanPrice(row pgx.Row, extra ...any) (wire.PricePoint, error) {
	var p wire.PricePoint
	var price, pack string
	var labelG *int64
	dest := append([]any{&p.ID, &p.OfferID, &price, &p.Currency, &p.OnDate, &p.Source, &p.InvoiceLineID,
		&p.InvoiceID, &p.CreatedAt, &pack, &labelG}, extra...)
	if err := row.Scan(dest...); err != nil {
		return p, err
	}
	paid, size := numeric(price), numeric(pack)
	p.Price = text(paid)
	p.PricePerUnit = text(numeric(costing.PerUnit(paid, size)))
	p.PricePerUnitRounded = costing.PerUnitRounded(paid, size)
	if labelG != nil {
		kg := text(numeric(costing.PerKg(paid, size, *labelG)))
		p.PricePerKg = &kg
		p.PricePerKgRounded = costing.PerKgRounded(paid, size, *labelG)
	}
	return p, nil
}

func scanPricePoint(row pgx.Row) (wire.PricePoint, error) { return scanPrice(row) }

func pricePoint(ctx context.Context, q Querier, id string) (wire.PricePoint, error) {
	p, err := scanPrice(q.QueryRow(ctx, `SELECT `+priceColumns+priceFrom+` WHERE pp.id = $1::uuid`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return p, priceNotFound(id)
	}
	return p, err
}

// OfferPrices is the offer's price points, newest first, but a personal line's
// (costing.NotPersonal): offer_not_found.
func OfferPrices(ctx context.Context, q Querier, offerID string) ([]wire.PricePoint, error) {
	if _, err := OfferGet(ctx, q, offerID); err != nil {
		return nil, err
	}
	return collect(ctx, q, scanPricePoint, `SELECT `+priceColumns+priceFrom+` WHERE pp.offer_id = $1::uuid AND `+costing.NotPersonal+priceOrder, offerID)
}

// ItemPrices is every price point of the item's offers, newest first, with the supplier
// and SKU (filament/suppliers.py type_prices). Points of archived offers and suppliers
// stay, marked, so the history stays true; a personal line's point is left out
// (costing.NotPersonal): item_not_found.
func ItemPrices(ctx context.Context, q Querier, itemID string) ([]wire.ItemPricePoint, error) {
	if err := itemThere(ctx, q, itemID); err != nil {
		return nil, err
	}
	return collect(ctx, q, func(row pgx.Row) (wire.ItemPricePoint, error) {
		var p wire.ItemPricePoint
		var err error
		p.PricePoint, err = scanPrice(row, &p.SupplierID, &p.SupplierName, &p.SKU, &p.SupplierArchived, &p.OfferArchived)
		return p, err
	}, `SELECT `+priceColumns+`, o.supplier_id::text, s.name, o.sku, s.archived_at IS NOT NULL, o.archived_at IS NOT NULL`+
		priceFrom+` JOIN suppliers s ON s.id = o.supplier_id WHERE o.item_id = $1::uuid AND `+costing.NotPersonal+priceOrder, itemID)
}

// AddPrice adds a manual price point to the offer, archived or not: offer_not_found. With
// no currency it is shop's; with no on_date, today in UTC.
func AddPrice(ctx context.Context, tx pgx.Tx, offerID string, in wire.PriceInput, shop string) (wire.PricePoint, error) {
	price, ok := new(big.Rat).SetString(string(in.Price))
	if !ok || strings.ContainsAny(string(in.Price), "/eE") || price.Sign() < 0 || price.Cmp(moneyLimit) >= 0 ||
		price.Cmp(numeric(price.FloatString(4))) != 0 {
		return wire.PricePoint{}, badInput("a price is 0 or more, below 100000000, with at most four places: %s", in.Price)
	}
	currency := shop
	if in.Currency != nil {
		currency = *in.Currency
	}
	if !currencyText.MatchString(currency) {
		return wire.PricePoint{}, badInput("a currency is three capital letters: %q", currency)
	}
	on := time.Now().UTC().Format(time.DateOnly)
	if in.OnDate != nil {
		d, err := time.Parse(time.DateOnly, *in.OnDate)
		if err != nil {
			return wire.PricePoint{}, badInput("on_date is a date, YYYY-MM-DD: %q", *in.OnDate)
		}
		on = d.Format(time.DateOnly)
	}
	if !uuidText.MatchString(offerID) {
		return wire.PricePoint{}, offerNotFound(offerID)
	}
	var one int
	err := tx.QueryRow(ctx, `SELECT 1 FROM supplier_offers WHERE id = $1::uuid FOR SHARE`, offerID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.PricePoint{}, offerNotFound(offerID)
	}
	if err != nil {
		return wire.PricePoint{}, err
	}
	var id string
	if err := tx.QueryRow(ctx, `INSERT INTO offer_price_points (offer_id, price, currency, on_date, source)
		VALUES ($1::uuid, $2::numeric, $3, $4::date, 'manual') RETURNING id::text`,
		offerID, price.FloatString(4), currency, on).Scan(&id); err != nil {
		return wire.PricePoint{}, err
	}
	return pricePoint(ctx, tx, id)
}

// DeletePrice deletes a manual price point and gives it: price_not_found, or
// price_from_invoice for one an invoice made (it goes with its invoice).
func DeletePrice(ctx context.Context, tx pgx.Tx, id string) (wire.PricePoint, error) {
	if !uuidText.MatchString(id) {
		return wire.PricePoint{}, priceNotFound(id)
	}
	var source string
	err := tx.QueryRow(ctx, `SELECT source FROM offer_price_points WHERE id = $1::uuid FOR UPDATE`, id).Scan(&source)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.PricePoint{}, priceNotFound(id)
	}
	if err != nil {
		return wire.PricePoint{}, err
	}
	if source == "invoice" {
		return wire.PricePoint{}, &Refused{Status: 409, Code: "price_from_invoice",
			Detail: "a price from an invoice goes with its invoice, not alone: " + id}
	}
	p, err := pricePoint(ctx, tx, id)
	if err != nil {
		return p, err
	}
	_, err = tx.Exec(ctx, `DELETE FROM offer_price_points WHERE id = $1::uuid AND source = 'manual'`, id)
	return p, err
}

// PriceSheet is one row per unarchived offer of the supplier, by spool type code (else
// item name), then SKU, with the newest and previous price points and the change between
// them (filament/suppliers.py price_sheet), with no personal line's point
// (costing.NotPersonal): supplier_not_found.
func PriceSheet(ctx context.Context, q Querier, supplierID string) ([]wire.PriceSheetRow, error) {
	if _, err := SupplierGet(ctx, q, supplierID); err != nil {
		return nil, err
	}
	rows, err := collect(ctx, q, func(row pgx.Row) (wire.PriceSheetRow, error) {
		var r wire.PriceSheetRow
		var err error
		r.Offer, err = scanOffer(row, &r.TypeCode, &r.TypeLabel)
		r.ItemName = r.Offer.ItemName
		return r, err
	}, `SELECT `+offerColumns+`, t.code, coalesce(t.colour_name, t.code, i.name)`+offerFrom+
		` WHERE o.supplier_id = $1::uuid AND o.archived_at IS NULL
		ORDER BY upper(coalesce(t.code, i.name)), upper(o.sku), o.id`, supplierID)
	if err != nil {
		return nil, err
	}
	points, err := collect(ctx, q, scanPricePoint, `SELECT `+priceColumns+priceFrom+
		` WHERE o.supplier_id = $1::uuid AND o.archived_at IS NULL AND `+costing.NotPersonal+priceOrder, supplierID)
	if err != nil {
		return nil, err
	}
	by := map[string][]wire.PricePoint{}
	for _, p := range points {
		by[p.OfferID] = append(by[p.OfferID], p)
	}
	for i := range rows {
		own := by[rows[i].Offer.ID]
		if len(own) > 0 {
			rows[i].Newest = &own[0]
			rows[i].Offer.LatestPrice = &own[0]
		}
		if len(own) > 1 {
			rows[i].Previous = &own[1]
			rows[i].ChangePct = changePct(own[0], own[1])
		}
	}
	return rows, nil
}

// changePct is purchasing's _change_pct: (newest - previous) / previous in percent, to one
// place, half away from zero; of the prices per kg when both have one, else per unit. Nil
// for a previous price of 0.
func changePct(newest, previous wire.PricePoint) *string {
	n, p := newest.PricePerUnit, previous.PricePerUnit
	if newest.PricePerKg != nil && previous.PricePerKg != nil {
		n, p = *newest.PricePerKg, *previous.PricePerKg
	}
	was := numeric(p)
	if was.Sign() == 0 {
		return nil
	}
	pct := new(big.Rat).Quo(new(big.Rat).Sub(numeric(n), was), was)
	out := pct.Mul(pct, big.NewRat(100, 1)).FloatString(1)
	if out == "-0.0" {
		out = "0.0"
	}
	return &out
}
