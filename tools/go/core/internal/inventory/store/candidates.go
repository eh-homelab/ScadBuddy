package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// Candidates (#9006 K3, plan Task 6; spec 2026-11-21 §6.7): per line, the items it could be
// and the stock it could adopt instead of receiving new stock. The base rules are for every
// kind. The match order is the supplier's offer SKU, then the item's mpn property, then the
// item's name in the line's description, then the line's colour_code against the item's
// colour_code property. Bambu Studio's colour code table is a file of the API's image
// (filament/colour_codes.py), not a table, so Go does not turn a code into a colour: an
// item carries its code as a property. An item matched once is listed once, by its first
// match. Adoptable stock is each lot and unit of the line's item or a matched item with no
// invoice line, uncosted first. A special type may add the stock its own rule finds
// (adoptMatchers, R-K3-13): the base code has no kind branch.

// matchSQL are the queries of each match, in order: $1 the supplier, $2 the value. Each
// gives an unarchived item and the supplier's unarchived offer of it, if it has one.
var matchSQL = []struct{ by, sql string }{
	{"sku", `SELECT o.item_id::text, o.id::text FROM supplier_offers o JOIN items i ON i.id = o.item_id
		WHERE o.supplier_id = $1::uuid AND o.archived_at IS NULL AND i.archived_at IS NULL AND upper(o.sku) = upper($2)
		ORDER BY lower(i.name), i.id, upper(o.sku), o.id`},
	{"mpn", propertyMatch("mpn")},
	{"name", `SELECT i.id::text, ` + supplierOffer + ` FROM items i
		WHERE i.archived_at IS NULL AND ` + words("i.name") + ` <> ''
		AND strpos(' ' || ` + words("$2") + ` || ' ', ' ' || ` + words("i.name") + ` || ' ') > 0
		ORDER BY lower(i.name), i.id`},
	{"colour", propertyMatch("colour_code")},
}

// supplierOffer is the supplier's first unarchived offer of item i.
const supplierOffer = `(SELECT o.id::text FROM supplier_offers o WHERE o.supplier_id = $1::uuid AND o.item_id = i.id
    AND o.archived_at IS NULL ORDER BY upper(o.sku), o.id LIMIT 1)`

// words is s in lower case with each run of characters that are not letters or digits one
// space, so a name matches whole words only.
func words(s string) string {
	return `btrim(regexp_replace(lower(` + s + `), '[^[:alnum:]]+', ' ', 'g'))`
}

// propertyMatch matches the items whose string property key is the value, in any case.
func propertyMatch(key string) string {
	return `SELECT i.id::text, ` + supplierOffer + ` FROM items i
		JOIN entities e ON e.kind = 'item' AND e.ref = i.id::text
		JOIN entity_properties p ON p.entity_id = e.id AND p.key = '` + key + `'
		WHERE i.archived_at IS NULL AND jsonb_typeof(p.value) = 'string'
		AND upper(btrim(p.value #>> '{}')) = upper(btrim($2))
		ORDER BY lower(i.name), i.id`
}

// adoptSQL is the stock of the items $1 that no invoice line received: a unit (with its
// spool, which is costed by its own cost too) or a lot. A unit is archived when it is not in
// stock or its spool is archived; a lot when it holds nothing.
const adoptSQL = `SELECT unit_id, lot_id, item_id, spool_id, costed, archived, NULL::text FROM (
    SELECT u.id::text AS unit_id, NULL::text AS lot_id, u.item_id::text AS item_id, s.id::text AS spool_id,
        (NOT u.cost_unknown OR s.cost_per_kg IS NOT NULL) AS costed,
        (u.status <> 'in_stock' OR s.archived_at IS NOT NULL) AS archived, u.received_at AS at, u.id AS id
    FROM stock_units u LEFT JOIN filament_spools s ON s.unit_id = u.id
    WHERE u.item_id = ANY($1::uuid[]) AND u.invoice_line_id IS NULL AND s.invoice_line_id IS NULL
    UNION ALL
    SELECT NULL, l.id::text, l.item_id::text, NULL, NOT l.cost_unknown, l.on_hand <= 0, l.received_at, l.id
    FROM stock_lots l WHERE l.item_id = ANY($1::uuid[]) AND l.invoice_line_id IS NULL
) a ORDER BY costed, at, id`

func scanAdoptable(r pgx.Row) (wire.Adoptable, error) {
	var a wire.Adoptable
	err := r.Scan(&a.UnitID, &a.LotID, &a.ItemID, &a.SpoolID, &a.Costed, &a.Archived, &a.InvoiceLineID)
	return a, err
}

// adoptMatcher finds the stock of a special type that a line may adopt: for the line's item
// (itemID) or for the item it proposes (proposed). Its answer comes first in the line's
// adoptable stock, uncosted first, and wins over the base rows of the same spool.
type adoptMatcher func(ctx context.Context, q Querier, itemID *string, proposed *wire.ProposedItem) ([]wire.Adoptable, error)

// adoptMatchers are the matchers by special type id.
var adoptMatchers = map[string]adoptMatcher{filamentSpecial: filamentSpools}

// filamentKeySQL is a spool type's (material_id, rgba) by its item id.
const filamentKeySQL = `SELECT material_id::text, rgba FROM filament_spool_types WHERE item_id = $1::uuid`

// materialByKeySQL is catalog.py find_by_key for materials: the material whose name or alias
// has the name's key (key_sql), archived or not.
const materialByKeySQL = `SELECT material_id::text FROM filament_material_names
    WHERE key = upper(regexp_replace(replace($1, '+', 'PLUS'), '[^[:alnum:]]', '', 'g')) AND key <> '' LIMIT 1`

// spoolsByKeySQL is invoices.py candidates' spool match: every spool, archived ones too,
// whose effective material (its own, else its type's) and RGBA (its own, else its type's)
// are $1 and $2, by number. Costed is a spool's own cost_per_kg or an invoice line; a type's
// cost is a default, not a purchase.
const spoolsByKeySQL = `SELECT s.unit_id::text, NULL::text, t.item_id::text, s.id::text,
    (s.cost_per_kg IS NOT NULL OR s.invoice_line_id IS NOT NULL), s.archived_at IS NOT NULL, s.invoice_line_id::text
FROM filament_spools s LEFT JOIN filament_spool_types t ON t.id = s.type_id
WHERE coalesce(s.material_id, t.material_id) = $1::uuid AND coalesce(s.rgba, t.rgba) = $2
ORDER BY s.number`

// filamentSpools is the matcher of filament_spool (R-K3-13): the spools whose effective
// material and colour are the line's spool type's, or the proposed spool type's (its
// material_id, else the material its material_name names). Untyped spools and spools of
// other types are listed too, as invoices.py candidates lists them. A key with no material
// finds nothing.
func filamentSpools(ctx context.Context, q Querier, itemID *string, proposed *wire.ProposedItem) ([]wire.Adoptable, error) {
	var material, rgba *string
	switch {
	case itemID != nil:
		err := q.QueryRow(ctx, filamentKeySQL, *itemID).Scan(&material, &rgba)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
	case proposed != nil:
		var st struct {
			MaterialID   *string `json:"material_id"`
			MaterialName *string `json:"material_name"`
			RGBA         *string `json:"rgba"`
		}
		if json.Unmarshal(proposed.SpoolType, &st) != nil {
			return nil, nil
		}
		material, rgba = st.MaterialID, st.RGBA
		if material == nil && st.MaterialName != nil {
			err := q.QueryRow(ctx, materialByKeySQL, *st.MaterialName).Scan(&material)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, nil
			}
			if err != nil {
				return nil, err
			}
		}
	}
	if material == nil || rgba == nil || !uuidText.MatchString(*material) {
		return nil, nil
	}
	found, err := collect(ctx, q, scanAdoptable, spoolsByKeySQL, *material, *rgba)
	if err != nil {
		return nil, err
	}
	// Uncosted first, each half by number.
	slices.SortStableFunc(found, func(a, b wire.Adoptable) int { return boolOrder(a.Costed, b.Costed) })
	return found, nil
}

func boolOrder(a, b bool) int {
	switch {
	case a == b:
		return 0
	case a:
		return 1
	}
	return -1
}

// Candidates is each line's candidates, by position: invoice_not_found.
func Candidates(ctx context.Context, q Querier, invoiceID string) ([]wire.LineCandidates, error) {
	if !uuidText.MatchString(invoiceID) {
		return nil, invoiceNotFound(invoiceID)
	}
	var supplierID string
	if err := q.QueryRow(ctx, `SELECT supplier_id::text FROM invoices WHERE id = $1::uuid`, invoiceID).Scan(&supplierID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, invoiceNotFound(invoiceID)
		}
		return nil, err
	}
	lines, err := collect(ctx, q, func(r pgx.Row) (candidateLine, error) {
		var l candidateLine
		var proposed []byte
		if err := r.Scan(&l.position, &l.description, &l.sku, &l.colour, &l.itemID, &l.kind, &proposed, &l.personal); err != nil {
			return l, err
		}
		if proposed != nil {
			l.proposed = &wire.ProposedItem{}
			if err := json.Unmarshal(proposed, l.proposed); err != nil {
				return l, err
			}
		}
		return l, nil
	}, `SELECT l.position, l.description, l.sku, l.colour_code, l.item_id::text, i.kind_id, l.proposed_item,
		l.kind = 'personal' FROM invoice_lines l LEFT JOIN items i ON i.id = l.item_id WHERE l.invoice_id = $1::uuid ORDER BY l.position`, invoiceID)
	if err != nil {
		return nil, err
	}
	return candidatesOf(ctx, q, supplierID, lines)
}

// candidateLine is a line as its candidates read it: kind is its item's kind, and personal
// says the line is a personal one, which has no candidates.
type candidateLine struct {
	position                  int
	description               string
	sku, colour, itemID, kind *string
	proposed                  *wire.ProposedItem
	personal                  bool
}

// NewLineCandidates is the candidates of lines not saved yet (an amend's new lines, #9277),
// by the positions an amend gives them: after the invoice's last line, in order.
// invoice_not_found; bad_input for an item_id that is not a UUID.
func NewLineCandidates(ctx context.Context, q Querier, invoiceID string, in []wire.CandidateLine) ([]wire.LineCandidates, error) {
	if !uuidText.MatchString(invoiceID) {
		return nil, invoiceNotFound(invoiceID)
	}
	var supplierID string
	var last int
	err := q.QueryRow(ctx, `SELECT i.supplier_id::text, coalesce((SELECT max(position) FROM invoice_lines
		WHERE invoice_id = i.id), 0) FROM invoices i WHERE i.id = $1::uuid`, invoiceID).Scan(&supplierID, &last)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, invoiceNotFound(invoiceID)
	}
	if err != nil {
		return nil, err
	}
	lines := make([]candidateLine, 0, len(in))
	for i, l := range in {
		c := candidateLine{position: last + 1 + i, description: l.Description, sku: l.SKU, colour: l.ColourCode,
			itemID: l.ItemID, proposed: l.ProposedItem}
		if l.ItemID != nil {
			if !uuidText.MatchString(*l.ItemID) {
				return nil, badInput("line %d: item_id is not a UUID", i+1)
			}
			var kind string
			err := q.QueryRow(ctx, `SELECT kind_id FROM items WHERE id = $1::uuid`, *l.ItemID).Scan(&kind)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return nil, err
			}
			if err == nil {
				c.kind, c.proposed = &kind, nil
			}
		}
		lines = append(lines, c)
	}
	return candidatesOf(ctx, q, supplierID, lines)
}

// candidatesOf is each line's candidates at the supplier; a personal line's are empty.
func candidatesOf(ctx context.Context, q Querier, supplierID string, lines []candidateLine) ([]wire.LineCandidates, error) {
	set, err := loadKinds(ctx, q)
	if err != nil {
		return nil, err
	}
	out := make([]wire.LineCandidates, 0, len(lines))
	for _, l := range lines {
		c := wire.LineCandidates{Position: l.position, Items: []wire.ItemMatch{}, Adopt: []wire.Adoptable{}}
		if l.personal {
			out = append(out, c)
			continue
		}
		seen := map[string]bool{}
		for _, m := range matchSQL {
			value := ""
			switch m.by {
			case "sku", "mpn":
				value = deref(l.sku)
			case "name":
				value = l.description
			case "colour":
				value = deref(l.colour)
			}
			if strings.TrimSpace(value) == "" {
				continue
			}
			found, err := collect(ctx, q, func(r pgx.Row) (wire.ItemMatch, error) {
				match := wire.ItemMatch{By: m.by}
				err := r.Scan(&match.ItemID, &match.OfferID)
				return match, err
			}, m.sql, supplierID, strings.TrimSpace(value))
			if err != nil {
				return nil, err
			}
			for _, match := range found {
				if !seen[match.ItemID] {
					seen[match.ItemID] = true
					c.Items = append(c.Items, match)
				}
			}
		}
		// The special type's matcher, for the line's item or the item it proposes.
		var proposed *wire.ProposedItem
		special := ""
		if l.kind != nil {
			special = set.special(*l.kind)
		} else if l.proposed != nil {
			proposed = l.proposed
			special = set.special(proposed.KindID)
		}
		spools := map[string]bool{}
		if match, ok := adoptMatchers[special]; ok {
			found, err := match(ctx, q, l.itemID, proposed)
			if err != nil {
				return nil, err
			}
			for _, a := range found {
				if a.SpoolID != nil {
					spools[*a.SpoolID] = true
				}
			}
			c.Adopt = append(c.Adopt, found...)
		}
		items := []string{}
		if l.itemID != nil {
			items = append(items, *l.itemID)
		}
		for _, match := range c.Items {
			items = append(items, match.ItemID)
		}
		if len(items) > 0 {
			base, err := collect(ctx, q, scanAdoptable, adoptSQL, items)
			if err != nil {
				return nil, err
			}
			for _, a := range base {
				if a.SpoolID == nil || !spools[*a.SpoolID] {
					c.Adopt = append(c.Adopt, a)
				}
			}
		}
		slices.SortStableFunc(c.Adopt, func(a, b wire.Adoptable) int { return boolOrder(a.Costed, b.Costed) })
		out = append(out, c)
	}
	return out, nil
}
