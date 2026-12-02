package costing

import (
	"context"
	"errors"
	"fmt"
	"math/big"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
)

// The price rule (#9301): which of an offer's price points is the newest, and what a pack
// price comes to per unit and per kg. The newest point is the newest by on_date, then by
// created_at, then by id, in any currency; the answer says its currency. A price per unit
// or per kg is computed exactly and rounded once, to 4 places, half to even, as a cost per
// kg is.

// NewestFirst orders offer_price_points, aliased pp, newest first.
const NewestFirst = "pp.on_date DESC, pp.created_at DESC, pp.id DESC"

// OldestFirst is NewestFirst reversed.
const OldestFirst = "pp.on_date, pp.created_at, pp.id"

// ErrBadOfferID is an offer id that is no UUID.
var ErrBadOfferID = errors.New("costing: an offer id is no UUID")

// ErrBadItemID is an item id that is no UUID.
var ErrBadItemID = errors.New("costing: an item id is no UUID")

// PerUnit is price over pack: the price of one unit of a pack of that many units.
func PerUnit(price, pack *big.Rat) string {
	return Round4(new(big.Rat).Quo(price, pack))
}

// PerKg is the price of a pack of pack spools of labelG grams each, per kg.
func PerKg(price, pack *big.Rat, labelG int64) string {
	grams := new(big.Rat).Mul(pack, big.NewRat(labelG, 1))
	return Round4(new(big.Rat).Quo(new(big.Rat).Mul(price, big.NewRat(1000, 1)), grams))
}

// PricePoint is an offer's newest price point. Price is the pack's price in Currency;
// PricePerKg is nil when the offer's item has no spool type.
type PricePoint struct {
	OfferID      string  `json:"offer_id"`
	ID           string  `json:"id"`
	Price        string  `json:"price"`
	Currency     string  `json:"currency"`
	OnDate       string  `json:"on_date"`
	Source       string  `json:"source"`
	PricePerUnit string  `json:"price_per_unit"`
	PricePerKg   *string `json:"price_per_kg"`
}

// NewestPrices is the newest price point of each offer, in the order of offerIDs, from one read:
// nil for an offer with no point, or no such offer. Every id is checked before the read,
// as pydantic reads a UUID (crud.PyUUID): one that is no UUID is ErrBadOfferID.
func NewestPrices(ctx context.Context, db Querier, offerIDs []string) ([]*PricePoint, error) {
	ids := make([]string, len(offerIDs))
	for i, raw := range offerIDs {
		id, ok := crud.PyUUID(raw)
		if !ok {
			return nil, fmt.Errorf("offer %d: %w: %q", i, ErrBadOfferID, truncate(raw))
		}
		ids[i] = id
	}
	out := make([]*PricePoint, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := db.Query(ctx, `SELECT DISTINCT ON (pp.offer_id) pp.offer_id::text, pp.id::text, pp.price::text,
		pp.currency, to_char(pp.on_date, 'YYYY-MM-DD'), pp.source, o.pack_size::text, t.label_weight_g
		FROM offer_price_points pp
		JOIN supplier_offers o ON o.id = pp.offer_id
		LEFT JOIN filament_spool_types t ON t.item_id = o.item_id
		WHERE pp.offer_id = ANY($1::uuid[])
		ORDER BY pp.offer_id, `+NewestFirst, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	by := map[string]*PricePoint{}
	for rows.Next() {
		var p PricePoint
		var pack string
		var labelG *int64
		if err := rows.Scan(&p.OfferID, &p.ID, &p.Price, &p.Currency, &p.OnDate, &p.Source, &pack, &labelG); err != nil {
			return nil, err
		}
		price, _ := new(big.Rat).SetString(p.Price)
		size, _ := new(big.Rat).SetString(pack)
		p.PricePerUnit = PerUnit(price, size)
		if labelG != nil {
			kg := PerKg(price, size, *labelG)
			p.PricePerKg = &kg
		}
		by[p.OfferID] = &p
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i, id := range ids {
		out[i] = by[id]
	}
	return out, nil
}

// ItemPrice is an item's newest price point, from one of its offers.
type ItemPrice struct {
	ItemID string `json:"item_id"`
	PricePoint
}

// NewestItemPrices is each item's newest offer price: each unarchived offer of the item at
// an unarchived supplier gives its newest point (NewestFirst), and the newest of those
// (NewestFirst) is the item's. With currency set, an offer whose newest point is in another
// currency gives none. With no itemIDs it answers every item that has such a point, else
// only the items named; by item id, an item with no point left out. Every id is checked
// before the read, as NewestPrices checks an offer id: one that is no UUID is ErrBadItemID.
func NewestItemPrices(ctx context.Context, db Querier, itemIDs []string, currency string) ([]ItemPrice, error) {
	var ids []string
	for i, raw := range itemIDs {
		id, ok := crud.PyUUID(raw)
		if !ok {
			return nil, fmt.Errorf("item %d: %w: %q", i, ErrBadItemID, truncate(raw))
		}
		ids = append(ids, id)
	}
	rows, err := db.Query(ctx, `WITH pp AS (
		SELECT DISTINCT ON (pp.offer_id) pp.id, pp.offer_id, pp.price, pp.currency, pp.on_date, pp.created_at, pp.source,
			o.item_id, o.pack_size
		FROM offer_price_points pp
		JOIN supplier_offers o ON o.id = pp.offer_id
		JOIN suppliers s ON s.id = o.supplier_id
		WHERE o.archived_at IS NULL AND s.archived_at IS NULL AND ($1::uuid[] IS NULL OR o.item_id = ANY($1::uuid[]))
		ORDER BY pp.offer_id, `+NewestFirst+`)
		SELECT DISTINCT ON (pp.item_id) pp.item_id::text, pp.offer_id::text, pp.id::text, pp.price::text, pp.currency,
			to_char(pp.on_date, 'YYYY-MM-DD'), pp.source, pp.pack_size::text, t.label_weight_g
		FROM pp LEFT JOIN filament_spool_types t ON t.item_id = pp.item_id
		WHERE $2 = '' OR pp.currency = $2
		ORDER BY pp.item_id, `+NewestFirst, ids, currency)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ItemPrice{}
	for rows.Next() {
		var p ItemPrice
		var pack string
		var labelG *int64
		if err := rows.Scan(&p.ItemID, &p.OfferID, &p.ID, &p.Price, &p.Currency, &p.OnDate, &p.Source, &pack, &labelG); err != nil {
			return nil, err
		}
		price, _ := new(big.Rat).SetString(p.Price)
		size, _ := new(big.Rat).SetString(pack)
		p.PricePerUnit = PerUnit(price, size)
		if labelG != nil {
			kg := PerKg(price, size, *labelG)
			p.PricePerKg = &kg
		}
		out = append(out, p)
	}
	return out, rows.Err()
}
