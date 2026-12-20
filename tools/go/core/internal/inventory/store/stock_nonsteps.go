package store

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// -- what is not a step ----------------------------------------------------------------

// GiveBack is phase 2 give_back: one return per use move of the order item and item not
// yet reversed, the same lot, the same quantity, the use's own cost (D14). A second call
// writes nothing.
func GiveBack(ctx context.Context, tx pgx.Tx, itemID, orderItemID string, by Actor) ([]wire.Move, error) {
	item, err := lotItem(ctx, tx, itemID, true)
	if err != nil {
		return nil, err
	}
	// The lots first, as a take locks them: a second give-back waits here, then reads the
	// returns the first wrote.
	if _, err := lockLots(ctx, tx, item.ID); err != nil {
		return nil, err
	}
	type use struct {
		id, lot, qty, cost string
		unknown            bool
		orderID, entityID  *string
	}
	uses, err := collect(ctx, tx, func(row pgx.Row) (use, error) {
		var u use
		err := row.Scan(&u.id, &u.lot, &u.qty, &u.cost, &u.unknown, &u.orderID, &u.entityID)
		return u, err
	}, `SELECT m.id::text, m.lot_id::text, m.qty::text, m.unit_cost_minor::text, m.cost_unknown, m.order_id,
		m.entity_id::text FROM stock_moves m WHERE m.order_item_id = $1 AND m.item_id = $2::uuid
		AND m.kind = 'use' AND m.lot_id IS NOT NULL AND NOT EXISTS
		(SELECT 1 FROM stock_moves r WHERE r.reverses_move_id = m.id) ORDER BY m.at, m.id`, orderItemID, item.ID)
	if err != nil {
		return nil, err
	}
	out := []wire.Move{}
	for _, u := range uses {
		m, err := (move{Item: item.ID, Lot: &u.lot, Kind: "return", Qty: new(big.Rat).Neg(numeric(u.qty)),
			Cost: numeric(u.cost), Unknown: u.unknown, Reverses: &u.id, OrderID: u.orderID,
			OrderItemID: &orderItemID, EntityID: u.entityID, By: by}).write(ctx, tx)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, nil
}

// UpdateLot is phase 2 update_lot's note (C30): the lot locked as update_lot locks it, and
// its note when note is not nil. lot_not_found.
func UpdateLot(ctx context.Context, tx pgx.Tx, lotID string, note *string) error {
	l, _, err := lockLot(ctx, tx, lotID)
	if err != nil || note == nil {
		return err
	}
	if err := checkText("note", *note, 4000); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE stock_lots SET note = $1 WHERE id = $2::uuid`, *note, l.ID)
	return err
}

// SetReceivedAt moves the received_at of a lot or a unit (t.Lot or t.Unit, which the caller
// has locked) to at, and its receive move with it (#7915), so the move list and FIFO read
// the real date; a unit's spool's `created` event moves too (moveSpoolCreated). A date
// after another of its moves, or more than ReceivedAhead after now, is refused, bad_input:
// the moves would read out of order.
func SetReceivedAt(ctx context.Context, tx pgx.Tx, t Target, at time.Time) error {
	if err := receivedNotFuture(&at); err != nil {
		return err
	}
	table, column, id := "stock_lots", "lot_id", t.Lot
	if t.Unit != "" {
		table, column, id = "stock_units", "unit_id", t.Unit
	}
	var first *time.Time
	if err := tx.QueryRow(ctx, `SELECT min(at) FROM stock_moves WHERE `+column+` = $1::uuid
		AND kind <> 'receive'`, id).Scan(&first); err != nil {
		return err
	}
	if first != nil && at.After(*first) {
		return badInput("received_at is after this stock's first move since its receive (%s)",
			first.UTC().Format(time.RFC3339))
	}
	if _, err := tx.Exec(ctx, `UPDATE `+table+` SET received_at = $1 WHERE id = $2::uuid`, at, id); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE stock_moves SET at = $1 WHERE `+column+` = $2::uuid AND kind = 'receive'`, at, id); err != nil {
		return err
	}
	if t.Unit == "" {
		return nil
	}
	return moveSpoolCreated(ctx, tx, t.Unit, at)
}

// moveSpoolCreated dates the `created` event of the unit's spool at at, as CreateSpool booked
// it at the unit's received_at, so the spool's history starts on the edited day (#10948). An
// at after now is booked at now, as the receive path books it (#9900). A date not before
// another of the spool's events is refused, bad_input: the ledger would read out of order.
func moveSpoolCreated(ctx context.Context, tx pgx.Tx, unitID string, at time.Time) error {
	rows, err := tx.Query(ctx, `SELECT id::text FROM filament_spools WHERE unit_id = $1::uuid ORDER BY id FOR UPDATE`, unitID)
	if err != nil {
		return err
	}
	spools, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil || len(spools) == 0 {
		return err
	}
	var next *time.Time
	if err := tx.QueryRow(ctx, `SELECT min(at) FROM filament_spool_events
		WHERE spool_id = ANY($1::uuid[]) AND kind <> 'created'`, spools).Scan(&next); err != nil {
		return err
	}
	if next != nil && !at.Before(*next) {
		return badInput("received_at is not before this unit's spool's first event since its creation (%s)",
			next.UTC().Format(time.RFC3339))
	}
	_, err = tx.Exec(ctx, `UPDATE filament_spool_events SET at = least($1, clock_timestamp())
		WHERE spool_id = ANY($2::uuid[]) AND kind = 'created'`, at, spools)
	return err
}

// UpdateUnit is phase 2 update_unit's name and serial (C30): the unit locked as
// update_unit locks it; the name when it is not nil; the serial when it is set (null or
// blank clears it). unit_not_found or serial_exists.
func UpdateUnit(ctx context.Context, tx pgx.Tx, unitID string, name *string, serial wire.Opt[string]) error {
	if err := lockUnit(ctx, tx, unitID); err != nil {
		return err
	}
	if name != nil {
		if err := checkText("name", *name, 200); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE stock_units SET name = $1 WHERE id = $2::uuid`, *name, unitID); err != nil {
			return err
		}
	}
	if serial.Set {
		var value *string
		if serial.Value != nil {
			if err := checkText("serial", *serial.Value, 200); err != nil {
				return err
			}
			if s := strings.TrimSpace(*serial.Value); s != "" {
				value = &s
			}
		}
		_, err := tx.Exec(ctx, `UPDATE stock_units SET serial = $1 WHERE id = $2::uuid`, value, unitID)
		if isCode(err, "23505") {
			return serialExists(deref(value))
		}
		return err
	}
	return nil
}

// SetUnitPrinter is update_unit's printer_id: the printer the unit is (nil clears it),
// spec 2026-11-21 §6.4. A unit put in service in a printer keeps that printer on its use
// move's entity, not here (#10937). unit_not_found or printer_not_found.
func SetUnitPrinter(ctx context.Context, tx pgx.Tx, unitID string, printer *string) error {
	if err := checkUUID("printer_id", printer); err != nil {
		return err
	}
	if err := lockUnit(ctx, tx, unitID); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE stock_units SET printer_id = $1::uuid WHERE id = $2::uuid`, printer, unitID)
	if isCode(err, "23503") {
		return printerNotFound(deref(printer))
	}
	return err
}

// LockItems is phase 2 lock_items: every item's locks a take of it takes, in the caller's
// transaction, item by item in item id order: the item FOR SHARE, the lock that every lot
// insert takes, then its lots FOR UPDATE in FIFO order. A caller that then takes several
// items takes no lock out of this order (R-P2-28), and no receive or count adds a lot to an
// item it holds until it ends (R-P2-32).
func LockItems(ctx context.Context, tx pgx.Tx, itemIDs []string) error {
	ids := make([]string, 0, len(itemIDs))
	for _, id := range itemIDs {
		if id = strings.ToLower(id); !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	for _, id := range ids {
		item, err := lotItem(ctx, tx, id, true)
		if err != nil {
			return err
		}
		if err := openLock(ctx, tx, item.ID); err != nil {
			return err
		}
		if _, err := lockLots(ctx, tx, item.ID); err != nil {
			return err
		}
	}
	return nil
}

// Moved is what a Repoint moved: the ids of the moves and the units.
type Moved struct {
	Moves []string `json:"moves"`
	Units []string `json:"units"`
}

func uuids(ids []string) []string {
	out := []string{}
	for _, id := range ids {
		if uuidText.MatchString(id) {
			out = append(out, id)
		}
	}
	return out
}

func returningIDs(ctx context.Context, tx pgx.Tx, sql string, args ...any) ([]string, error) {
	ids, err := collect(ctx, tx, func(row pgx.Row) (string, error) {
		var s string
		return s, row.Scan(&s)
	}, sql, args...)
	slices.Sort(ids)
	return ids, err
}

// Repoint moves the stock rows that name the entity kind:gone to kind:kept, for a merge
// that deletes gone's row and keeps kept's (the printer merge, R-K1-15): stock_moves.
// entity_id, and the stock_units column that names an owner of the kind (a printer's
// printer_id). It answers the ids it moved; a repeat finds nothing to move. A non-nil
// only limits it to those ids, and of them to the rows that still name gone: an id whose
// row was deleted, or names another entity now, is skipped, not refused, and is left out of
// the answer. So a back Repoint of a refused merge moves exactly what the forward one
// moved, and never kept's own stock.
func Repoint(ctx context.Context, tx pgx.Tx, kind, gone, kept string, only *Moved) (Moved, error) {
	out := Moved{Moves: []string{}, Units: []string{}}
	k, ok := entityKinds[kind]
	if !ok {
		return out, entityRefused(422, "unknown_entity_kind", fmt.Sprintf("no entity kind %q", kind))
	}
	var moveIDs, unitIDs []string
	if only != nil {
		moveIDs, unitIDs = uuids(only.Moves), uuids(only.Units)
	}
	var goneID string
	err := tx.QueryRow(ctx, `SELECT id::text FROM entities WHERE kind = $1 AND ref = $2`, kind, gone).Scan(&goneID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return out, err
	}
	if goneID != "" && (only == nil || len(moveIDs) > 0) {
		var named bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM stock_moves WHERE entity_id = $1::uuid
			AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[])))`, goneID, nullable(only, moveIDs)).Scan(&named); err != nil {
			return out, err
		}
		if named {
			keptID, err := EnsureEntity(ctx, tx, kind, kept)
			if err != nil {
				return out, err
			}
			if out.Moves, err = returningIDs(ctx, tx, `UPDATE stock_moves SET entity_id = $1::uuid
				WHERE entity_id = $2::uuid AND ($3::uuid[] IS NULL OR id = ANY($3::uuid[])) RETURNING id::text`,
				keptID, goneID, nullable(only, moveIDs)); err != nil {
				return out, err
			}
		}
	}
	if k.stockColumn != "" && uuidText.MatchString(gone) && uuidText.MatchString(kept) && (only == nil || len(unitIDs) > 0) {
		if out.Units, err = returningIDs(ctx, tx, `UPDATE stock_units SET `+k.stockColumn+` = $1::uuid
			WHERE `+k.stockColumn+` = $2::uuid AND ($3::uuid[] IS NULL OR id = ANY($3::uuid[])) RETURNING id::text`,
			kept, gone, nullable(only, unitIDs)); err != nil {
			return out, err
		}
	}
	return out, nil
}

// nullable is ids as a uuid[] parameter, or null (every row) when there is no only.
func nullable(only *Moved, ids []string) []string {
	if only == nil {
		return nil
	}
	return ids
}
