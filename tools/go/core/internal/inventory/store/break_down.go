package store

import (
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// breakDownContentsMax is how many contents one break down takes.
const breakDownContentsMax = 50

// BreakDown breaks qty of the lot lotID down into a new lot of each content (#9288): a
// kit bought as one invoice line becomes its parts. The source lot leaves stock by one
// break_down move at its cost. Each content gets a lot of origin break_down that names the
// source lot (source_lot_id), with the source lot's place, received_at and currency, and
// a break_down move that brings its qty in. The cost the source lot gives up (qty times
// its unit cost) is shared by the contents' cost_share weights, or by their quantities
// when none is given; a source of unknown cost gives contents of unknown cost. Refusals:
// lot_not_found, lot_empty, bad_input, bad_quantity (qty past the lot's on hand too), and
// for an item that is not counted in lots wrong_counting or step_not_applicable.
//
// A content lot names no invoice line, so the source lot stays the line's stock: a later
// re-cost of the source lot moves no content lot.
func BreakDown(ctx context.Context, tx pgx.Tx, lotID string, in wire.BreakDownInput, by json.RawMessage) (wire.BreakDown, error) {
	if !uuidText.MatchString(lotID) {
		return wire.BreakDown{}, lotNotFound(lotID)
	}
	if err := checkBreakDown(in); err != nil {
		return wire.BreakDown{}, err
	}
	var sourceItem string
	if err := tx.QueryRow(ctx, `SELECT item_id::text FROM stock_lots WHERE id = $1::uuid`, lotID).Scan(&sourceItem); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return wire.BreakDown{}, lotNotFound(lotID)
		}
		return wire.BreakDown{}, err
	}
	ids := []string{sourceItem}
	for _, c := range in.Contents {
		if strings.EqualFold(c.ItemID, sourceItem) {
			return wire.BreakDown{}, badInput("a content is another item than the lot's: %s", c.ItemID)
		}
		ids = append(ids, c.ItemID)
	}
	// Every item's lots, in one lock order (R-P2-28); the source lot is among them.
	if err := LockItems(ctx, tx, ids); err != nil {
		return wire.BreakDown{}, err
	}
	src, err := lockedLot(ctx, tx, lotID)
	if err != nil {
		return wire.BreakDown{}, err
	}
	item, err := lotItem(ctx, tx, src.ItemID, false)
	if err != nil {
		return wire.BreakDown{}, err
	}
	if src.OnHand.Sign() <= 0 {
		return wire.BreakDown{}, lotEmpty(lotID)
	}
	qty := src.OnHand
	if in.Qty != nil {
		if qty, err = decimal(*in.Qty); err != nil {
			return wire.BreakDown{}, err
		}
	}
	if err := positive(item.UOM, qty); err != nil {
		return wire.BreakDown{}, err
	}
	if qty.Cmp(src.OnHand) > 0 {
		return wire.BreakDown{}, badQuantity(text(qty) + " is more than the lot has on hand, " + text(src.OnHand))
	}
	parts, weights := make([]*big.Rat, len(in.Contents)), new(big.Rat)
	shares := make([]*big.Rat, len(in.Contents))
	for i, c := range in.Contents {
		content, err := lotItem(ctx, tx, c.ItemID, false)
		if err != nil {
			return wire.BreakDown{}, err
		}
		if parts[i], err = decimal(c.Qty); err != nil {
			return wire.BreakDown{}, err
		}
		if err := positive(content.UOM, parts[i]); err != nil {
			return wire.BreakDown{}, err
		}
		shares[i] = parts[i]
		if c.CostShare != nil {
			if shares[i], err = cost(*c.CostShare); err != nil {
				return wire.BreakDown{}, err
			}
		}
		weights.Add(weights, shares[i])
	}
	if weights.Sign() == 0 {
		return wire.BreakDown{}, badInput("the cost shares add up to 0")
	}
	var place, currency, foreign *string
	var received time.Time
	if err := tx.QueryRow(ctx, `SELECT location_id::text, cost_currency, foreign_unit_cost_minor::text, received_at
		FROM stock_lots WHERE id = $1::uuid`, lotID).Scan(&place, &currency, &foreign, &received); err != nil {
		return wire.BreakDown{}, err
	}
	out := wire.BreakDown{Lots: []wire.Lot{}, Moves: []wire.Move{}}
	gone, err := (move{Item: src.ItemID, Lot: &src.ID, Kind: "break_down", Qty: new(big.Rat).Neg(qty), Cost: src.Cost,
		Unknown: src.Unknown, Reason: in.Note, By: by}).write(ctx, tx)
	if err != nil {
		return wire.BreakDown{}, err
	}
	out.Moves = append(out.Moves, gone)
	total := new(big.Rat).Mul(qty, src.Cost)
	var foreignTotal *big.Rat
	if foreign != nil {
		foreignTotal = new(big.Rat).Mul(qty, numeric(*foreign))
	}
	for i, c := range in.Contents {
		// Each content's unit cost: its share of what the source gives up, per unit.
		per := func(of *big.Rat) *big.Rat {
			r := new(big.Rat).Mul(of, shares[i])
			r.Quo(r, weights)
			return six(r.Quo(r, parts[i]))
		}
		unitCost := per(total)
		var foreignCost *string
		if foreignTotal != nil {
			foreignCost = ptrTo(arg(per(foreignTotal)))
		}
		var id string
		if err := tx.QueryRow(ctx, `INSERT INTO stock_lots (item_id, location_id, received_qty, on_hand, unit_cost_minor,
			cost_unknown, cost_currency, foreign_unit_cost_minor, origin, source_lot_id, note, received_at, created_by)
			VALUES ($1::uuid, $2::uuid, $3::numeric, 0, $4::numeric, $5, $6, $7::numeric, 'break_down', $8::uuid, $9,
			$10, $11::jsonb) RETURNING id::text`,
			c.ItemID, place, arg(parts[i]), arg(unitCost), src.Unknown, currency, foreignCost, src.ID, in.Note,
			received, string(by)).Scan(&id); err != nil {
			return wire.BreakDown{}, err
		}
		m, err := (move{Item: c.ItemID, Lot: &id, Kind: "break_down", Qty: parts[i], Cost: unitCost, Unknown: src.Unknown,
			Reason: in.Note, By: by}).write(ctx, tx)
		if err != nil {
			return wire.BreakDown{}, err
		}
		out.Moves = append(out.Moves, m)
		l, _, err := Lot(ctx, tx, id)
		if err != nil {
			return wire.BreakDown{}, err
		}
		out.Lots = append(out.Lots, l)
	}
	if out.Source, _, err = Lot(ctx, tx, src.ID); err != nil {
		return wire.BreakDown{}, err
	}
	return out, nil
}

// checkBreakDown checks the input's shape: 1 to breakDownContentsMax contents, each with an
// item id, and the note's length.
func checkBreakDown(in wire.BreakDownInput) error {
	if len(in.Contents) == 0 || len(in.Contents) > breakDownContentsMax {
		return badInput("contents has 1 to %d items, not %d", breakDownContentsMax, len(in.Contents))
	}
	seen := map[string]bool{}
	for _, c := range in.Contents {
		id := strings.ToLower(c.ItemID)
		if !uuidText.MatchString(id) {
			return badInput("a content's item_id is not an item id: %q", c.ItemID)
		}
		if seen[id] {
			return badInput("an item is in contents once: %s", c.ItemID)
		}
		seen[id] = true
	}
	return checkText("note", in.Note, 4000)
}
