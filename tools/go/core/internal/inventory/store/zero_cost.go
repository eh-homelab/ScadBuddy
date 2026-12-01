package store

import (
	"context"
	"fmt"
	"math/big"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// $0 invoice lines (#9301, spec 2026-12-01-costing-plumbing-design.md "Zero-cost invoice
// lines"): a gift or a free sample stays $0 on the invoice and on its stock, so the invoice
// adds up to what was paid. The person gives the confirm what one pack of the line's offer
// is worth, which becomes the line's price point, and for a line of a spool type the type's
// cost per kg, which costing falls back to for a spool that cost 0.

// typeCostMax is the bound of a spool type's cost_per_kg (CreateSpoolType's).
const typeCostMax = 100_000_000

// zeroCostValues checks the person's values for the $0 lines: a line whose line_total, the
// source of its price point, is 0, and that has an item or proposes one (a line with
// neither writes no price point). Each such line needs an entry with offer_value_minor, and
// a line whose item is a spool type (or that proposes one) needs type_cost_per_kg too. An
// entry for a line that is not $0, a second entry for a line, an offer value of 0 or less, a
// type cost that is not above 0 and below 10^8 with at most 4 places, or a type cost for a
// line that is not a spool type's is 422 bad_input. A $0 line without its values is 409
// zero_cost_line_needs_value. Both name the lines in positions; the 409 also names in
// type_cost_positions the ones that need a type cost.
func zeroCostValues(ctx context.Context, tx pgx.Tx, lines []wire.InvoiceLine, given []wire.ZeroCostValue) (map[int]wire.ZeroCostValue, error) {
	// zero is each $0 line's position, and whether it is a spool type's.
	zero := map[int]bool{}
	var set kindSet
	for _, l := range lines {
		if numeric(l.LineTotal).Sign() != 0 || l.ItemID == nil && l.ProposedItem == nil {
			continue
		}
		var filament bool
		if l.ItemID != nil {
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM filament_spool_types WHERE item_id = $1::uuid)`,
				*l.ItemID).Scan(&filament); err != nil {
				return nil, err
			}
		} else {
			if set == nil {
				var err error
				if set, err = loadKinds(ctx, tx); err != nil {
					return nil, err
				}
			}
			filament = set.special(l.ProposedItem.KindID) == filamentSpecial
		}
		zero[l.Position] = filament
	}
	out := map[int]wire.ZeroCostValue{}
	var bad []int
	for _, v := range given {
		filament, ok := zero[v.Position]
		_, twice := out[v.Position]
		if !ok || twice || v.OfferValueMinor <= 0 || v.TypeCostPerKg != nil && (!filament || !typeCostIn(*v.TypeCostPerKg)) {
			bad = append(bad, v.Position)
			continue
		}
		out[v.Position] = v
	}
	if len(bad) > 0 {
		slices.Sort(bad)
		bad = slices.Compact(bad)
		return nil, &Refused{Status: 422, Code: "bad_input",
			Detail: fmt.Sprintf("the values for %s do not fit: each is for a $0 line, once, with an offer value above 0, "+
				"and a type cost per kg above 0 with at most 4 places only for a spool type's line", linesText(bad)),
			Fields: map[string]any{"positions": bad}}
	}
	var missing, typeCost []int
	for _, l := range lines {
		filament, ok := zero[l.Position]
		if !ok {
			continue
		}
		v, given := out[l.Position]
		if given && (!filament || v.TypeCostPerKg != nil) {
			continue
		}
		missing = append(missing, l.Position)
		if filament {
			typeCost = append(typeCost, l.Position)
		}
	}
	if len(missing) > 0 {
		return nil, &Refused{Status: 409, Code: "zero_cost_line_needs_value",
			Detail: fmt.Sprintf("%s cost 0: give what one pack is worth, and for a spool type its cost per kg", linesText(missing)),
			Fields: map[string]any{"positions": missing, "type_cost_positions": nonNil(typeCost)}}
	}
	return out, nil
}

// typeCostIn is a type cost per kg the confirm takes: above 0 and below 10^8, with at most
// 4 places.
func typeCostIn(d wire.Decimal) bool {
	r, ok := new(big.Rat).SetString(string(d))
	if !ok || r.Sign() <= 0 || r.Cmp(big.NewRat(typeCostMax, 1)) >= 0 {
		return false
	}
	return new(big.Rat).Mul(r, big.NewRat(10_000, 1)).IsInt()
}

func linesText(positions []int) string {
	words := make([]string, len(positions))
	for i, p := range positions {
		words[i] = fmt.Sprint(p)
	}
	if len(words) == 1 {
		return "line " + words[0]
	}
	return "lines " + strings.Join(words, ", ")
}

func nonNil(v []int) []int {
	if v == nil {
		return []int{}
	}
	return v
}

// setTypeCost gives the spool type of itemID the cost per kg a person chose for a $0 line,
// as types.py update does for a cost_per_kg patch: the type's price book row takes it
// (linkPriceBook), and each unarchived spool of the type with no cost of its own gets one
// edited event (types.py _fan_out), as invoice:<id>. A cost the type has already writes
// nothing more.
func setTypeCost(ctx context.Context, tx pgx.Tx, run *confirmRun, itemID, cost string) error {
	typeID, _, err := Stock{}.SpoolTypeOf(ctx, tx, itemID)
	if err != nil {
		return err
	}
	var before *string
	if err := tx.QueryRow(ctx, `SELECT cost_per_kg::text FROM filament_spool_types WHERE id = $1::uuid FOR UPDATE`, typeID).
		Scan(&before); err != nil {
		return err
	}
	var after string
	if err := tx.QueryRow(ctx, `UPDATE filament_spool_types SET cost_per_kg = $2::numeric, updated_at = now()
		WHERE id = $1::uuid RETURNING cost_per_kg::text`, typeID, cost).Scan(&after); err != nil {
		return err
	}
	if before != nil && numeric(*before).Cmp(numeric(after)) == 0 {
		return nil
	}
	if err := linkPriceBook(ctx, tx, typeID); err != nil {
		return err
	}
	spools, err := collect(ctx, tx, func(r pgx.Row) (string, error) {
		var id string
		return id, r.Scan(&id)
	}, `SELECT id::text FROM filament_spools WHERE type_id = $1::uuid AND archived_at IS NULL AND cost_per_kg IS NULL
		ORDER BY id FOR UPDATE`, typeID)
	if err != nil {
		return err
	}
	ref := wire.SpoolRef{Actor: "invoice:" + run.head.id}
	for _, id := range spools {
		if err := record(ctx, tx, id, spoolEvent{kind: "edited", ref: ref, data: map[string]any{
			"changes": map[string]any{"cost_per_kg": []any{before, after}}, "type_id": typeID}}, run.by); err != nil {
			return err
		}
	}
	return nil
}
