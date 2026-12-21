package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// -- reads -----------------------------------------------------------------------------

// The columns of a lot, a unit and a move as the wire reads them: decimals as plain text
// (trim_scale, as Python's format(value.normalize(), "f")). A unit's number is read
// through to_jsonb, so a core that starts before the API's migration
// 20261221T1640Z_unit_numbers (no number column) reads 0 and the code "" for a unit no
// spool names.
const (
	lotColumns = `id::text, item_id::text, location_id::text, trim_scale(received_qty)::text,
	trim_scale(on_hand)::text, trim_scale(unit_cost_minor)::text, cost_unknown, cost_currency,
	trim_scale(foreign_unit_cost_minor)::text, origin, invoice_line_id::text, production_run_id::text, note,
	received_at, created_by, source_lot_id::text,
	(SELECT s.invoice_line_id::text FROM stock_lots s WHERE s.id = stock_lots.source_lot_id)`
	unitColumns = `id::text, item_id::text, serial, name, location_id::text, status, installed_in_unit_id::text,
	trim_scale(cost_minor)::text, cost_unknown, origin, invoice_line_id::text, production_run_id::text,
	in_service_at, retired_at, trim_scale(life_hours)::text, life_months::bigint, printer_id::text,
	location_ref_id::text, received_at, created_by, steps, starts_at, ends_at,
	coalesce((to_jsonb(stock_units) ->> 'number')::bigint, 0),
	coalesce((SELECT 'S-' || s.number FROM filament_spools s WHERE s.unit_id = stock_units.id),
		'U-' || (to_jsonb(stock_units) ->> 'number'), '')`
	baseMoveColumns = `id::text, at, item_id::text, lot_id::text, unit_id::text, kind, trim_scale(qty)::text,
	trim_scale(unit_cost_minor)::text, trim_scale(amount_minor)::text, cost_unknown, needs_review,
	reverses_move_id::text, reason, order_id, order_item_id, production_run_id::text, print_run_id,
	entity_id::text, actor`
	moveColumns = baseMoveColumns + `, coalesce(to_jsonb(stock_moves) -> 'details', '{}'::jsonb), to_jsonb(stock_moves) ->> 'replaces_lot_id', to_jsonb(stock_moves) ->> 'replaces_unit_id'`
)

func scanLot(row pgx.Row) (wire.Lot, error) {
	var l wire.Lot
	err := row.Scan(&l.ID, &l.ItemID, &l.LocationID, &l.ReceivedQty, &l.OnHand, &l.UnitCostMinor, &l.CostUnknown,
		&l.CostCurrency, &l.ForeignUnitCostMinor, &l.Origin, &l.InvoiceLineID, &l.ProductionRunID, &l.Note,
		&l.ReceivedAt, &l.CreatedBy, &l.SourceLotID, &l.SourceInvoiceLineID)
	return l, err
}

func scanUnit(row pgx.Row) (wire.Unit, error) {
	var u wire.Unit
	var steps []byte
	err := row.Scan(&u.ID, &u.ItemID, &u.Serial, &u.Name, &u.LocationID, &u.Status, &u.InstalledInUnitID,
		&u.CostMinor, &u.CostUnknown, &u.Origin, &u.InvoiceLineID, &u.ProductionRunID, &u.InServiceAt,
		&u.RetiredAt, &u.LifeHours, &u.LifeMonths, &u.PrinterID, &u.LocationRefID, &u.ReceivedAt, &u.CreatedBy,
		&steps, &u.StartsAt, &u.EndsAt, &u.Number, &u.Code)
	if err != nil {
		return u, err
	}
	return u, json.Unmarshal(steps, &u.Steps)
}

func scanMove(row pgx.Row) (wire.Move, error) {
	var m wire.Move
	err := row.Scan(&m.ID, &m.At, &m.ItemID, &m.LotID, &m.UnitID, &m.Kind, &m.Qty, &m.UnitCostMinor, &m.AmountMinor,
		&m.CostUnknown, &m.NeedsReview, &m.ReversesMoveID, &m.Reason, &m.OrderID, &m.OrderItemID,
		&m.ProductionRunID, &m.PrintRunID, &m.EntityID, &m.Actor, &m.Details, &m.ReplacesLotID, &m.ReplacesUnitID)
	return m, err
}

func collect[T any](ctx context.Context, q Querier, scan func(pgx.Row) (T, error), sql string, args ...any) ([]T, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []T{}
	for rows.Next() {
		v, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// Lot is the lot, and whether there is one.
func Lot(ctx context.Context, q Querier, id string) (wire.Lot, bool, error) {
	if !uuidText.MatchString(id) {
		return wire.Lot{}, false, nil
	}
	l, err := scanLot(q.QueryRow(ctx, `SELECT `+lotColumns+` FROM stock_lots WHERE id = $1::uuid`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.Lot{}, false, nil
	}
	return l, err == nil, err
}

// Lots is the item's lots in FIFO order.
func Lots(ctx context.Context, q Querier, itemID string) ([]wire.Lot, error) {
	if !uuidText.MatchString(itemID) {
		return []wire.Lot{}, nil
	}
	return collect(ctx, q, scanLot, `SELECT `+lotColumns+` FROM stock_lots WHERE item_id = $1::uuid
		ORDER BY received_at, id`, itemID)
}

// Unit is the unit, and whether there is one.
func Unit(ctx context.Context, q Querier, id string) (wire.Unit, bool, error) {
	if !uuidText.MatchString(id) {
		return wire.Unit{}, false, nil
	}
	u, err := scanUnit(q.QueryRow(ctx, `SELECT `+unitColumns+` FROM stock_units WHERE id = $1::uuid`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.Unit{}, false, nil
	}
	return u, err == nil, err
}

// Units is the item's units, oldest first; only those of status when it is not empty.
func Units(ctx context.Context, q Querier, itemID, status string) ([]wire.Unit, error) {
	if !uuidText.MatchString(itemID) {
		return []wire.Unit{}, nil
	}
	return collect(ctx, q, scanUnit, `SELECT `+unitColumns+` FROM stock_units WHERE item_id = $1::uuid
		AND ($2 = '' OR status = $2) ORDER BY received_at, id`, itemID, status)
}

// MoveFilter is the moves to read: those matching every filter given, up to Limit (200 when
// 0).
type MoveFilter struct {
	ItemID, LotID, UnitID, OrderItemID string
	Limit                              int
}

// Moves is the moves matching f, newest first.
func Moves(ctx context.Context, q Querier, f MoveFilter) ([]wire.Move, error) {
	if f.Limit == 0 {
		f.Limit = 200
	}
	var where []string
	var args []any
	for _, c := range []struct{ column, value string }{{"item_id", f.ItemID}, {"lot_id", f.LotID}, {"unit_id", f.UnitID}} {
		if c.value == "" {
			continue
		}
		if !uuidText.MatchString(c.value) {
			return []wire.Move{}, nil
		}
		args = append(args, c.value)
		where = append(where, fmt.Sprintf("%s = $%d::uuid", c.column, len(args)))
	}
	if f.OrderItemID != "" {
		args = append(args, f.OrderItemID)
		where = append(where, fmt.Sprintf("order_item_id = $%d", len(args)))
	}
	clause := ""
	if len(where) > 0 {
		clause = " WHERE " + strings.Join(where, " AND ")
	}
	args = append(args, f.Limit)
	return collect(ctx, q, scanMove, `SELECT `+moveColumns+` FROM stock_moves`+clause+
		fmt.Sprintf(` ORDER BY at DESC, id DESC LIMIT $%d`, len(args)), args...)
}
