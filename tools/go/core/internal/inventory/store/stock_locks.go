package store

import (
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// -- locks and moves -------------------------------------------------------------------

// lotRow is a lot as a take, a count or a re-cost computes with it.
type lotRow struct {
	ID, ItemID                string
	OnHand, Cost, ReceivedQty *big.Rat
	Unknown                   bool
}

const lotCalc = `id::text, item_id::text, on_hand::text, unit_cost_minor::text, received_qty::text, cost_unknown`

func scanLotRow(row pgx.Row) (lotRow, error) {
	var l lotRow
	var onHand, cost, received string
	err := row.Scan(&l.ID, &l.ItemID, &onHand, &cost, &received, &l.Unknown)
	l.OnHand, l.Cost, l.ReceivedQty = numeric(onHand), numeric(cost), numeric(received)
	return l, err
}

// lockLots is phase 2 _lock_lots: the item's lots FOR UPDATE, in FIFO order (one lock order
// for every caller).
func lockLots(ctx context.Context, tx pgx.Tx, itemID string) ([]lotRow, error) {
	return collect(ctx, tx, scanLotRow, `SELECT `+lotCalc+` FROM stock_lots WHERE item_id = $1::uuid
		ORDER BY received_at, id FOR UPDATE`, itemID)
}

// openLock is phase 2 _open_lock: the transaction's lock on adding a lot to the item. Every
// lot insert takes it first, and so do LockItems and a count.
func openLock(ctx context.Context, tx pgx.Tx, itemID string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext('stock_lots_open'), hashtext($1))`, itemID)
	return err
}

// openLots is phase 2 _open_lots: for an item that had no lot, a zero-cost adjustment lot of
// unknown cost. Two callers that both found none wait on one lock, and the second takes
// the lot the first opened.
func openLots(ctx context.Context, tx pgx.Tx, itemID string, by json.RawMessage) ([]lotRow, error) {
	if err := openLock(ctx, tx, itemID); err != nil {
		return nil, err
	}
	lots, err := lockLots(ctx, tx, itemID)
	if err != nil || len(lots) > 0 {
		return lots, err
	}
	l, err := scanLotRow(tx.QueryRow(ctx, `INSERT INTO stock_lots (item_id, received_qty, on_hand, unit_cost_minor,
		cost_unknown, origin, created_by) VALUES ($1::uuid, 0, 0, 0, true, 'adjustment', $2::jsonb) RETURNING `+lotCalc,
		itemID, string(by)))
	if err != nil {
		return nil, err
	}
	return []lotRow{l}, nil
}

// lockLot is phase 2 _lock_lot: the lot FOR UPDATE, after its item FOR SHARE.
func lockLot(ctx context.Context, tx pgx.Tx, lotID string) (lotRow, wire.Item, error) {
	if !uuidText.MatchString(lotID) {
		return lotRow{}, wire.Item{}, lotNotFound(lotID)
	}
	var itemID string
	err := tx.QueryRow(ctx, `SELECT item_id::text FROM stock_lots WHERE id = $1::uuid`, lotID).Scan(&itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return lotRow{}, wire.Item{}, lotNotFound(lotID)
	}
	if err != nil {
		return lotRow{}, wire.Item{}, err
	}
	item, err := lotItem(ctx, tx, itemID, true)
	if err != nil {
		return lotRow{}, wire.Item{}, err
	}
	l, err := scanLotRow(tx.QueryRow(ctx, `SELECT `+lotCalc+` FROM stock_lots WHERE id = $1::uuid FOR UPDATE`, lotID))
	return l, item, err
}

// lockedLot is the lot FOR UPDATE, when the base flow has locked its item.
func lockedLot(ctx context.Context, tx pgx.Tx, lotID string) (lotRow, error) {
	l, err := scanLotRow(tx.QueryRow(ctx, `SELECT `+lotCalc+` FROM stock_lots WHERE id = $1::uuid FOR UPDATE`, lotID))
	if errors.Is(err, pgx.ErrNoRows) {
		return lotRow{}, lotNotFound(lotID)
	}
	return l, err
}

// lockUnit is phase 2 _lock_unit: the unit FOR UPDATE, after its item FOR SHARE.
func lockUnit(ctx context.Context, tx pgx.Tx, unitID string) error {
	if !uuidText.MatchString(unitID) {
		return unitNotFound(unitID)
	}
	var itemID string
	err := tx.QueryRow(ctx, `SELECT item_id::text FROM stock_units WHERE id = $1::uuid`, unitID).Scan(&itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return unitNotFound(unitID)
	}
	if err != nil {
		return err
	}
	if _, err := countedItem(ctx, tx, itemID, "unit", true); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `SELECT 1 FROM stock_units WHERE id = $1::uuid FOR UPDATE`, unitID)
	return err
}

// move is one move, written as phase 2 _move writes it, and its lot's on_hand moved by its
// qty.
type move struct {
	Item, Kind                     string
	Lot, Unit                      *string
	Qty, Cost                      *big.Rat
	Unknown, Review                bool
	Reverses                       *string
	Reason                         string
	OrderID, OrderItemID, EntityID *string
	At                             *time.Time
	By                             json.RawMessage
	// Details are a configured kind's field values (#7925), and ReplacesLot or
	// ReplacesUnit the stock an in move replaces.
	Details                   json.RawMessage
	ReplacesLot, ReplacesUnit *string
	// UnitStatus is the status a unit's out move of a configured kind gives the unit, kept on
	// the move for the replace check once the API has applied MoveStatusMigration.
	UnitStatus *string
}

// details is raw as a jsonb argument, or nil (the column's default) when it is empty.
func details(raw json.RawMessage) *string {
	if len(raw) == 0 {
		return nil
	}
	s := string(raw)
	return &s
}

func (m move) write(ctx context.Context, tx pgx.Tx) (wire.Move, error) {
	amt, err := amount(m.Qty, m.Cost)
	if err != nil {
		return wire.Move{}, err
	}
	args := []any{m.At, m.Item, m.Lot, m.Unit, m.Kind, arg(m.Qty), arg(m.Cost), arg(amt), m.Unknown, m.Review,
		m.Reverses, m.Reason, m.OrderID, m.OrderItemID, m.EntityID, string(m.By)}
	// A move of a kind the code writes names none of #7925's columns, so a core that starts
	// before the API has applied MoveKindsMigration still writes it.
	columns, values, returning := "", "", baseMoveColumns+`, '{}'::jsonb, NULL::text, NULL::text`
	if len(m.Details) > 0 || m.ReplacesLot != nil || m.ReplacesUnit != nil {
		columns, values, returning = ", details, replaces_lot_id, replaces_unit_id",
			", coalesce($17::jsonb, '{}'), $18::uuid, $19::uuid", moveColumns
		args = append(args, details(m.Details), m.ReplacesLot, m.ReplacesUnit)
	}
	if m.UnitStatus != nil {
		args = append(args, *m.UnitStatus)
		columns, values = columns+", unit_status", values+", $"+strconv.Itoa(len(args))
	}
	out, err := scanMove(tx.QueryRow(ctx, `INSERT INTO stock_moves (at, item_id, lot_id, unit_id, kind, qty,
		unit_cost_minor, amount_minor, cost_unknown, needs_review, reverses_move_id, reason, order_id, order_item_id,
		entity_id, actor`+columns+`) VALUES (coalesce($1::timestamptz, clock_timestamp()), $2::uuid, $3::uuid, $4::uuid,
		$5, $6::numeric, $7::numeric, $8::numeric, $9, $10, $11::uuid, $12, $13, $14, $15::uuid, $16::jsonb`+values+`)
		RETURNING `+returning, args...))
	if err != nil {
		return wire.Move{}, err
	}
	if m.Lot != nil {
		var id string
		err := tx.QueryRow(ctx, `UPDATE stock_lots SET on_hand = on_hand + $1::numeric WHERE id = $2::uuid
			AND abs(on_hand + $1::numeric) < $3::numeric RETURNING id::text`, arg(m.Qty), *m.Lot, arg(limit)).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return wire.Move{}, badQuantity(text(m.Qty))
		}
		if err != nil {
			return wire.Move{}, err
		}
	}
	return out, nil
}

// part is what a take takes from one lot (phase 2 _fifo's tuples).
type part struct {
	lot   lotRow
	qty   *big.Rat
	short bool
}

// fifo is phase 2 _fifo: what a take of qty takes from each lot, the named lot first, then
// FIFO over the lots with stock; the rest on the newest lot. lots are in FIFO order and not
// empty. A named lot with no stock on hand is lot_empty (R-P2-14).
func fifo(lots []lotRow, qty *big.Rat, lotID string) ([]part, error) {
	order := lots
	if lotID != "" {
		i := slices.IndexFunc(lots, func(l lotRow) bool { return strings.EqualFold(l.ID, lotID) })
		if i < 0 {
			return nil, lotNotFound(lotID)
		}
		if lots[i].OnHand.Sign() <= 0 {
			return nil, lotEmpty(lotID)
		}
		order = append([]lotRow{lots[i]}, slices.Delete(slices.Clone(lots), i, i+1)...)
	}
	left := new(big.Rat).Set(qty)
	var out []part
	for _, l := range order {
		if left.Sign() <= 0 {
			break
		}
		if l.OnHand.Sign() <= 0 {
			continue
		}
		p := l.OnHand
		if left.Cmp(p) < 0 {
			p = left
		}
		out = append(out, part{l, new(big.Rat).Set(p), false})
		left.Sub(left, p)
	}
	if left.Sign() > 0 {
		out = append(out, part{lots[len(lots)-1], left, true})
	}
	return out, nil
}
