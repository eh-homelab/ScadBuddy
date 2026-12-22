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

// NotPersonal keeps the price points that set an offer's price: every point but one of a
// personal invoice line (#9290), a private purchase. It reads invoice_lines, aliased il,
// LEFT JOINed on pp.invoice_line_id.
const NotPersonal = "il.kind IS DISTINCT FROM 'personal'"

// ErrBadOfferID is an offer id that is no UUID.
var ErrBadOfferID = errors.New("costing: an offer id is no UUID")

// PerUnit is price over pack: the price of one unit of a pack of that many units.
func PerUnit(price, pack *big.Rat) string {
	return Round4(perUnit(price, pack))
}

// PerUnitRounded is whether PerUnit dropped digits: the quotient has more than four places,
// or repeats (#9800).
func PerUnitRounded(price, pack *big.Rat) bool {
	return !fourPlaces(perUnit(price, pack))
}

// PerKg is the price of a pack of pack spools of labelG grams each, per kg.
func PerKg(price, pack *big.Rat, labelG int64) string {
	return Round4(perKg(price, pack, labelG))
}

// PerKgRounded is whether PerKg dropped digits (#9800).
func PerKgRounded(price, pack *big.Rat, labelG int64) bool {
	return !fourPlaces(perKg(price, pack, labelG))
}

func perUnit(price, pack *big.Rat) *big.Rat { return new(big.Rat).Quo(price, pack) }

func perKg(price, pack *big.Rat, labelG int64) *big.Rat {
	grams := new(big.Rat).Mul(pack, big.NewRat(labelG, 1))
	return new(big.Rat).Quo(new(big.Rat).Mul(price, big.NewRat(1000, 1)), grams)
}

// fourPlaces is whether r is exact at four decimal places.
func fourPlaces(r *big.Rat) bool {
	return new(big.Rat).Mul(r, big.NewRat(10000, 1)).IsInt()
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
// nil for an offer with no point, or no such offer. A point of a personal line is no
// offer's price (NotPersonal). Every id is checked before the read,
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
		LEFT JOIN invoice_lines il ON il.id = pp.invoice_line_id
		WHERE pp.offer_id = ANY($1::uuid[]) AND `+NotPersonal+`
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
