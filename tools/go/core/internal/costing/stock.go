package costing

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"strings"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/assistantcost"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
)

// The stock rule (#9301): what an item's stock, a take, a stock move and an invoice line
// cost. Every figure is in minor units of the shop's currency, numeric(20,6), and a figure
// that a column stores is rounded once to 6 places, half away from zero, as Postgres round
// is (the CHECK stock_moves_amount holds a move's amount to exactly that).

// ErrBadLineID is an invoice line id that is no UUID.
var ErrBadLineID = errors.New("costing: an invoice line id is no UUID")

// ErrBadOrderItemID is an order item id that is no UUID.
var ErrBadOrderItemID = errors.New("costing: an order item id is no UUID")

// Six is r rounded to 6 places, half away from zero (FloatString rounds half away from
// zero), as Postgres round(r, 6).
func Six(r *big.Rat) *big.Rat {
	out, _ := new(big.Rat).SetString(r.FloatString(6))
	return out
}

// Text is r as a plain decimal with at most 6 places and no trailing zero, as
// trim_scale(numeric(20,6)) writes it.
func Text(r *big.Rat) string {
	s := r.FloatString(6)
	if strings.Contains(s, ".") {
		s = strings.TrimRight(strings.TrimRight(s, "0"), ".")
	}
	if s == "-0" {
		return "0"
	}
	return s
}

// Amount is what qty at unitCost comes to: round(qty * unitCost, 6).
func Amount(qty, unitCost *big.Rat) *big.Rat {
	return Six(new(big.Rat).Mul(qty, unitCost))
}

// UnitCost is a total spread over qty: round(total / qty, 6).
func UnitCost(total, qty *big.Rat) *big.Rat {
	return Six(new(big.Rat).Quo(total, qty))
}

// Minor is an amount in major units as minor units of a currency with exp places.
func Minor(major *big.Rat, exp int) *big.Rat {
	scale := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(exp)), nil)
	return new(big.Rat).Mul(major, new(big.Rat).SetInt(scale))
}

// LineUnitCost is what one unit of an invoice line cost, in major units: its allocated
// cost over the units it received, rounded once to 4 places, half to even (PerUnit).
func LineUnitCost(allocated, received *big.Rat) string {
	return PerUnit(allocated, received)
}

// LineUnitCostMinor is the same in minor units of a currency with exp places, at 6
// places: what a confirm stores as the lot's, the unit's or the spool's cost.
func LineUnitCostMinor(allocated, received *big.Rat, exp int) *big.Rat {
	return UnitCost(Minor(allocated, exp), received)
}

// Taken is one part of a take: Qty at UnitCost, or of unknown cost.
type Taken struct {
	Qty      *big.Rat
	UnitCost *big.Rat
	Unknown  bool
}

// TakeCost is what a take of qty made of parts charges per unit: the Amount of each known
// part, summed, over qty (UnitCost), and whether a part is of unknown cost. The known share
// is kept; an unknown part adds nothing.
func TakeCost(parts []Taken, qty *big.Rat) (*big.Rat, bool) {
	total, unknown := new(big.Rat), false
	for _, p := range parts {
		if p.Unknown {
			unknown = true
			continue
		}
		total.Add(total, Amount(p.Qty, p.UnitCost))
	}
	return UnitCost(total, qty), unknown
}

// Move is an order item's use or return move as job cost reads it. Open is a use that no
// return names.
type Move struct {
	ID          string
	OrderID     *string
	OrderItemID string
	Amount      *big.Rat
	Unknown     bool
	Open        bool
}

// Parts is an order item's parts as its moves say.
type Parts struct {
	// Cost is -sum(Amount) of the known-cost moves.
	Cost *big.Rat
	// Unknown is a use of unknown cost that is not given back.
	Unknown bool
	// Open is a use that is not given back.
	Open bool
}

// PartsCost is each order item's Parts from its moves.
func PartsCost(moves []Move) map[string]Parts {
	out := map[string]Parts{}
	for _, m := range moves {
		was, ok := out[m.OrderItemID]
		if !ok {
			was = Parts{Cost: new(big.Rat)}
		}
		c := new(big.Rat).Set(was.Cost)
		if !m.Unknown {
			c.Sub(c, m.Amount)
		}
		out[m.OrderItemID] = Parts{Cost: c, Unknown: was.Unknown || (m.Open && m.Unknown), Open: was.Open || m.Open}
	}
	return out
}

// ReadMoves is the use and return moves of the order items named, as read: no id is
// checked.
func ReadMoves(ctx context.Context, db Querier, orderItemIDs []string) ([]Move, error) {
	rows, err := db.Query(ctx, `SELECT m.id::text, m.order_id, m.order_item_id, m.amount_minor::text, m.cost_unknown,
		m.kind = 'use' AND NOT EXISTS (SELECT 1 FROM stock_moves r WHERE r.reverses_move_id = m.id)
		FROM stock_moves m WHERE m.order_item_id = ANY($1) AND m.kind IN ('use', 'return')`, orderItemIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Move{}
	for rows.Next() {
		var m Move
		var amount string
		if err := rows.Scan(&m.ID, &m.OrderID, &m.OrderItemID, &amount, &m.Unknown, &m.Open); err != nil {
			return nil, err
		}
		m.Amount, _ = new(big.Rat).SetString(amount)
		out = append(out, m)
	}
	return out, rows.Err()
}

// MovedParts is one order item's Parts as an answer: CostMinor exact, Whole rounded to whole
// minor units, half away from zero, and the Currency they are in (the shop's).
type MovedParts struct {
	OrderItemID string `json:"order_item_id"`
	CostMinor   string `json:"cost_minor"`
	Whole       string `json:"whole"`
	Unknown     bool   `json:"unknown"`
	Open        bool   `json:"open"`
	Currency    string `json:"currency"`
}

// Moved is each named order item's parts, in the order of orderItemIDs, from one read of
// their moves: an item with no move has 0, known and not open. shop is the currency with no
// orders_currency setting. Every id is checked before the read (crud.PyUUID): one that is no
// UUID is ErrBadOrderItemID.
func Moved(ctx context.Context, db Querier, shop string, orderItemIDs []string) ([]MovedParts, error) {
	ids := make([]string, len(orderItemIDs))
	for i, raw := range orderItemIDs {
		id, ok := crud.PyUUID(raw)
		if !ok {
			return nil, fmt.Errorf("order item %d: %w: %q", i, ErrBadOrderItemID, truncate(raw))
		}
		ids[i] = id
	}
	out := make([]MovedParts, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	currency, err := ShopCurrency(ctx, db, shop)
	if err != nil {
		return nil, err
	}
	moves, err := ReadMoves(ctx, db, ids)
	if err != nil {
		return nil, err
	}
	parts := PartsCost(moves)
	for i, id := range ids {
		p, ok := parts[id]
		if !ok {
			p = Parts{Cost: new(big.Rat)}
		}
		whole, _ := new(big.Int).SetString(p.Cost.FloatString(0), 10)
		out[i] = MovedParts{OrderItemID: id, CostMinor: Text(p.Cost), Whole: whole.String(), Unknown: p.Unknown,
			Open: p.Open, Currency: currency}
	}
	return out, nil
}

// ShopCurrency is the setting orders_currency, else shop, else USD (readSettings).
func ShopCurrency(ctx context.Context, db Querier, shop string) (string, error) {
	if shop == "" {
		shop = "USD"
	}
	_, _, currency, err := readSettings(ctx, db, Average, nil, shop)
	return currency, err
}

// Value is an item's stock value in minor units, and whether some of its stock has no
// known cost.
type Value struct {
	ValueMinor string
	Unknown    bool
}

// StockValues is each named item's stock value, by id; an id that names no item is left
// out. A lot item's value is the Amount of each lot that holds stock (on_hand above 0) at
// its unit cost, summed: what a take of all of it would charge. It is unknown when such a
// lot's cost is. A unit item's value is the cost of its units in stock, unknown when one's
// is. Any other item (filament, whose spools are valued by their own rule, or an item not
// counted) is 0. Every id is checked before the read, as NewestItemPrices checks one.
func StockValues(ctx context.Context, db Querier, itemIDs []string) (map[string]Value, error) {
	ids := make([]string, len(itemIDs))
	for i, raw := range itemIDs {
		id, ok := crud.PyUUID(raw)
		if !ok {
			return nil, fmt.Errorf("item %d: %w: %q", i, ErrBadItemID, truncate(raw))
		}
		ids[i] = id
	}
	out := map[string]Value{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := db.Query(ctx, `SELECT i.id::text, k.tracking FROM items i JOIN item_kinds k ON k.id = i.kind_id
		WHERE i.id = ANY($1::uuid[])`, ids)
	if err != nil {
		return nil, err
	}
	tracking := map[string]string{}
	for rows.Next() {
		var id, t string
		if err := rows.Scan(&id, &t); err != nil {
			rows.Close()
			return nil, err
		}
		tracking[id] = t
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	type sum struct {
		value   *big.Rat
		unknown bool
	}
	lots, units := map[string]*sum{}, map[string]*sum{}
	add := func(into map[string]*sum, sql string) error {
		rows, err := db.Query(ctx, sql, ids)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id, a, b string
			var u bool
			if err := rows.Scan(&id, &a, &b, &u); err != nil {
				return err
			}
			qty, _ := new(big.Rat).SetString(a)
			cost, _ := new(big.Rat).SetString(b)
			s := into[id]
			if s == nil {
				s = &sum{value: new(big.Rat)}
				into[id] = s
			}
			s.value.Add(s.value, Amount(qty, cost))
			s.unknown = s.unknown || u
		}
		return rows.Err()
	}
	if err := add(lots, `SELECT item_id::text, on_hand::text, unit_cost_minor::text, cost_unknown FROM stock_lots
		WHERE item_id = ANY($1::uuid[]) AND on_hand > 0`); err != nil {
		return nil, err
	}
	if err := add(units, `SELECT item_id::text, '1', cost_minor::text, cost_unknown FROM stock_units
		WHERE item_id = ANY($1::uuid[]) AND status = 'in_stock'`); err != nil {
		return nil, err
	}
	for id, t := range tracking {
		var s *sum
		switch t {
		case "lot":
			s = lots[id]
		case "unit":
			s = units[id]
		}
		v := Value{ValueMinor: "0"}
		if s != nil {
			v = Value{ValueMinor: Text(s.value), Unknown: s.unknown}
		}
		out[id] = v
	}
	return out, nil
}

// LineCost is what one unit of an invoice line cost: UnitCost in major units of the
// invoice's Currency at 4 places, half to even (LineUnitCost), and UnitCostMinor in its
// minor units (assistantcost.MinorExponent) at 6 places (LineUnitCostMinor).
type LineCost struct {
	LineID        string `json:"line_id"`
	UnitCost      string `json:"unit_cost"`
	UnitCostMinor string `json:"unit_cost_minor"`
	Currency      string `json:"currency"`
}

// LineCosts is each named line's unit cost, in the order of lineIDs, from one read: nil for
// no such line. A line's units received are its received_units, else its quantity times its
// pack size. Every id is checked before the read (crud.PyUUID): one that is no UUID is
// ErrBadLineID.
func LineCosts(ctx context.Context, db Querier, lineIDs []string) ([]*LineCost, error) {
	ids := make([]string, len(lineIDs))
	for i, raw := range lineIDs {
		id, ok := crud.PyUUID(raw)
		if !ok {
			return nil, fmt.Errorf("line %d: %w: %q", i, ErrBadLineID, truncate(raw))
		}
		ids[i] = id
	}
	out := make([]*LineCost, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := db.Query(ctx, `SELECT l.id::text, l.allocated_cost::text,
		coalesce(l.received_units, l.quantity * l.pack_size)::text, i.currency
		FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id WHERE l.id = ANY($1::uuid[])`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	by := map[string]*LineCost{}
	for rows.Next() {
		var c LineCost
		var allocated, received string
		if err := rows.Scan(&c.LineID, &allocated, &received, &c.Currency); err != nil {
			return nil, err
		}
		a, _ := new(big.Rat).SetString(allocated)
		r, _ := new(big.Rat).SetString(received)
		c.UnitCost = LineUnitCost(a, r)
		c.UnitCostMinor = Text(LineUnitCostMinor(a, r, assistantcost.MinorExponent(c.Currency)))
		by[c.LineID] = &c
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i, id := range ids {
		out[i] = by[id]
	}
	return out, nil
}

// PartUse is one part of an order item: PerUnit of the item ItemID in each unit made.
type PartUse struct {
	ItemID  string `json:"item_id"`
	PerUnit int64  `json:"per_unit"`
}

// PartsQuery is an order item's parts, the units it makes and the currency it is sold in.
type PartsQuery struct {
	Parts    []PartUse `json:"parts"`
	Quantity int64     `json:"quantity"`
	Currency string    `json:"currency"`
}

// PartsAnswer is one unit's parts at what a take of them would charge now (UnitCostMinor,
// exact), and whether some of it is of unknown cost: the known share is kept.
type PartsAnswer struct {
	UnitCostMinor string `json:"unit_cost_minor"`
	Unknown       bool   `json:"unknown"`
}

// Estimate is what a take of qty of an item would charge per unit now, and whether some of
// it is of unknown cost (flow.Estimate).
type Estimate func(ctx context.Context, itemID string, qty *big.Rat) (*big.Rat, bool, error)

// PartsCosts answers each query in order: the sum, over its parts, of what a take of
// PerUnit × Quantity would charge per unit (estimate) times PerUnit. Stock costs are in the
// shop's currency (ShopCurrency of shop): a query in another currency is 0, and unknown when
// it names a part. Every item id is checked first (crud.PyUUID, ErrBadItemID). An error of
// estimate is returned as it is.
func PartsCosts(ctx context.Context, db Querier, shop string, qs []PartsQuery, estimate Estimate) ([]PartsAnswer, error) {
	for i, q := range qs {
		for j, p := range q.Parts {
			id, ok := crud.PyUUID(p.ItemID)
			if !ok {
				return nil, fmt.Errorf("parts %d, part %d: %w: %q", i, j, ErrBadItemID, truncate(p.ItemID))
			}
			qs[i].Parts[j].ItemID = id
		}
	}
	out := make([]PartsAnswer, len(qs))
	if len(qs) == 0 {
		return out, nil
	}
	currency, err := ShopCurrency(ctx, db, shop)
	if err != nil {
		return nil, err
	}
	for i, q := range qs {
		if q.Currency != currency {
			out[i] = PartsAnswer{UnitCostMinor: "0", Unknown: len(q.Parts) > 0}
			continue
		}
		total, unknown := new(big.Rat), false
		for _, p := range q.Parts {
			per := big.NewRat(p.PerUnit, 1)
			unit, some, err := estimate(ctx, p.ItemID, new(big.Rat).Mul(per, big.NewRat(q.Quantity, 1)))
			if err != nil {
				return nil, err
			}
			total.Add(total, new(big.Rat).Mul(unit, per))
			unknown = unknown || some
		}
		out[i] = PartsAnswer{UnitCostMinor: Text(total), Unknown: unknown}
	}
	return out, nil
}
