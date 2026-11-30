package store

import (
	"context"
	"math/big"
	"slices"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// setCost is phase 2 _set_cost: the locked lot's cost now, known. bad_quantity for a cost
// below 0, with more than six places, or at which the lot's stock (received or on hand) is
// worth more than an amount holds.
func setCost(ctx context.Context, tx pgx.Tx, l lotRow, c wire.Decimal) error {
	unitCost, err := cost(c)
	if err != nil {
		return err
	}
	most := abs(l.OnHand)
	if l.ReceivedQty.Cmp(most) > 0 {
		most = l.ReceivedQty
	}
	if _, err := amount(most, unitCost); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE stock_lots SET unit_cost_minor = $1::numeric, cost_unknown = false WHERE id = $2::uuid`,
		arg(unitCost), l.ID)
	return err
}

// SetLotCost is phase 2 set_lot_cost: the lot's cost now, known. No move changes (D14);
// Recost re-snapshots. cost_currency and foreign_unit_cost_minor stay: what it was bought
// in and at (R-P2-12).
func SetLotCost(ctx context.Context, tx pgx.Tx, lotID string, c wire.Decimal) (wire.Lot, error) {
	l, _, err := lockLot(ctx, tx, lotID)
	if err != nil {
		return wire.Lot{}, err
	}
	if err := setCost(ctx, tx, l, c); err != nil {
		return wire.Lot{}, err
	}
	out, _, err := Lot(ctx, tx, l.ID)
	return out, err
}

// partsMove is an order item's use or return move as job cost reads it (phase 2
// parts_moves): open is a use that no return names.
type partsMove struct {
	id, orderItemID string
	orderID         *string
	amount          *big.Rat
	unknown, open   bool
}

// partsMoved is phase 2 PartsMoved: an order item's parts as its moves say.
type partsMoved struct {
	cost          *big.Rat
	unknown, open bool
}

func readPartsMoves(ctx context.Context, tx pgx.Tx, orderItemIDs []string) ([]partsMove, error) {
	return collect(ctx, tx, func(row pgx.Row) (partsMove, error) {
		var m partsMove
		var amt string
		err := row.Scan(&m.id, &m.orderID, &m.orderItemID, &amt, &m.unknown, &m.open)
		m.amount = numeric(amt)
		return m, err
	}, `SELECT m.id::text, m.order_id, m.order_item_id, m.amount_minor::text, m.cost_unknown,
		m.kind = 'use' AND NOT EXISTS (SELECT 1 FROM stock_moves r WHERE r.reverses_move_id = m.id)
		FROM stock_moves m WHERE m.order_item_id = ANY($1) AND m.kind IN ('use', 'return')`, orderItemIDs)
}

// sumParts is phase 2 parts_moved: each order item's -sum(amount_minor) of its known-cost
// moves, whether a use not given back is of unknown cost, and whether one is not given
// back.
func sumParts(moves []partsMove) map[string]partsMoved {
	out := map[string]partsMoved{}
	for _, m := range moves {
		was, ok := out[m.orderItemID]
		if !ok {
			was = partsMoved{cost: new(big.Rat)}
		}
		c := new(big.Rat).Set(was.cost)
		if !m.unknown {
			c.Sub(c, m.amount)
		}
		out[m.orderItemID] = partsMoved{cost: c, unknown: was.unknown || (m.open && m.unknown), open: was.open || m.open}
	}
	return out
}

// Recost is phase 2 recost_lot ("Re-cost past uses", spec §6.6): every use, return and
// adjust move of the lot takes the lot's cost now. It names each order item whose parts
// cost or unknown flag changed, as job cost reads them, with both before and after
// (R-P2-31). orders are the orders the caller locked before the lot: a move of the lot that
// names another order is 409 recost_orders_moved, and nothing is written (phase 2's
// _OrdersMoved, checked here under the lot's lock).
func Recost(ctx context.Context, tx pgx.Tx, lotID string, orders []string) (wire.RecostResult, error) {
	l, _, err := lockLot(ctx, tx, lotID)
	if err != nil {
		return wire.RecostResult{}, err
	}
	named, err := collect(ctx, tx, func(row pgx.Row) (string, error) {
		var s string
		return s, row.Scan(&s)
	}, `SELECT DISTINCT order_id FROM stock_moves WHERE lot_id = $1::uuid AND order_id IS NOT NULL ORDER BY order_id`, l.ID)
	if err != nil {
		return wire.RecostResult{}, err
	}
	var other []string
	for _, o := range named {
		if !slices.Contains(orders, o) {
			other = append(other, o)
		}
	}
	if len(other) > 0 {
		return wire.RecostResult{}, &Refused{Status: 409, Code: "recost_orders_moved",
			Detail: "a move of the lot names an order the re-cost did not lock: " + strings.Join(other, ", "),
			Fields: map[string]any{"orders": other}}
	}
	var largest *string
	if err := tx.QueryRow(ctx, `SELECT max(abs(qty))::text FROM stock_moves WHERE lot_id = $1::uuid AND kind = ANY($2)`,
		l.ID, recostKinds).Scan(&largest); err != nil {
		return wire.RecostResult{}, err
	}
	if largest != nil {
		if _, err := amount(numeric(*largest), l.Cost); err != nil {
			return wire.RecostResult{}, err
		}
	}
	touched, err := collect(ctx, tx, func(row pgx.Row) (string, error) {
		var s string
		return s, row.Scan(&s)
	}, `SELECT DISTINCT order_item_id FROM stock_moves WHERE lot_id = $1::uuid AND kind = ANY($2)
		AND order_item_id IS NOT NULL`, l.ID, recostKinds)
	if err != nil {
		return wire.RecostResult{}, err
	}
	moves, err := readPartsMoves(ctx, tx, touched)
	if err != nil {
		return wire.RecostResult{}, err
	}
	type changed struct {
		id, oldCost, amount string
		unknown             bool
	}
	rows, err := collect(ctx, tx, func(row pgx.Row) (changed, error) {
		var c changed
		return c, row.Scan(&c.id, &c.oldCost, &c.amount, &c.unknown)
	}, `UPDATE stock_moves SET unit_cost_minor = $1::numeric, amount_minor = round(qty * $1::numeric, 6),
		cost_unknown = $2 WHERE lot_id = $3::uuid AND kind = ANY($4)
		AND (unit_cost_minor <> $1::numeric OR cost_unknown <> $2)
		RETURNING id::text, old.unit_cost_minor::text, new.amount_minor::text, new.cost_unknown`,
		arg(l.Cost), l.Unknown, l.ID, recostKinds)
	if err != nil {
		return wire.RecostResult{}, err
	}
	byID := map[string]changed{}
	for _, r := range rows {
		byID[r.id] = r
	}
	after := make([]partsMove, len(moves))
	for i, m := range moves {
		after[i] = m
		if c, ok := byID[m.id]; ok {
			after[i].amount, after[i].unknown = numeric(c.amount), c.unknown
		}
	}
	before, now := sumParts(moves), sumParts(after)
	orderOf := map[string]*string{}
	for _, m := range moves {
		if orderOf[m.orderItemID] == nil {
			orderOf[m.orderItemID] = m.orderID
		}
	}
	items := make([]string, 0, len(before))
	for oi := range before {
		items = append(items, oi)
	}
	sort.Slice(items, func(i, j int) bool {
		a, b := deref(orderOf[items[i]]), deref(orderOf[items[j]])
		if a != b {
			return a < b
		}
		return items[i] < items[j]
	})
	result := wire.RecostResult{ItemID: l.ItemID, UnitCostMinor: text(l.Cost), CostUnknown: l.Unknown,
		BeforeUnitCostsMinor: []string{}, Moves: len(rows), Orders: []wire.RecostedItem{}}
	for _, oi := range items {
		b, a := before[oi], now[oi]
		if b.cost.Cmp(a.cost) == 0 && b.unknown == a.unknown {
			continue
		}
		result.Orders = append(result.Orders, wire.RecostedItem{OrderID: orderOf[oi], OrderItemID: oi,
			BeforeMinor: text(b.cost), AfterMinor: text(a.cost), BeforeUnknown: b.unknown, AfterUnknown: a.unknown})
	}
	var costs []*big.Rat
	for _, r := range rows {
		c := numeric(r.oldCost)
		if !slices.ContainsFunc(costs, func(x *big.Rat) bool { return x.Cmp(c) == 0 }) {
			costs = append(costs, c)
		}
	}
	slices.SortFunc(costs, func(a, b *big.Rat) int { return a.Cmp(b) })
	for _, c := range costs {
		result.BeforeUnitCostsMinor = append(result.BeforeUnitCostsMinor, text(c))
	}
	return result, nil
}
