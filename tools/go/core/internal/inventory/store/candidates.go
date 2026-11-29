package store

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// Candidates (#9006 K3, plan Task 6; spec 2026-11-21 §6.7): per line, the items it could be
// and the stock it could adopt instead of receiving new stock. No rule is for one kind
// only. The match order is the supplier's offer SKU, then the item's mpn property, then the
// item's name in the line's description, then the line's colour_code against the item's
// colour_code property. Bambu Studio's colour code table is a file of the API's image
// (filament/colour_codes.py), not a table, so Go does not turn a code into a colour: an
// item carries its code as a property. An item matched once is listed once, by its first
// match. Adoptable stock is each lot and unit of the line's item or a matched item with no
// invoice line, uncosted first.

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
const adoptSQL = `SELECT unit_id, lot_id, item_id, spool_id, costed, archived FROM (
    SELECT u.id::text AS unit_id, NULL::text AS lot_id, u.item_id::text AS item_id, s.id::text AS spool_id,
        (NOT u.cost_unknown OR s.cost_per_kg IS NOT NULL) AS costed,
        (u.status <> 'in_stock' OR s.archived_at IS NOT NULL) AS archived, u.received_at AS at, u.id AS id
    FROM stock_units u LEFT JOIN filament_spools s ON s.unit_id = u.id
    WHERE u.item_id = ANY($1::uuid[]) AND u.invoice_line_id IS NULL AND s.invoice_line_id IS NULL
    UNION ALL
    SELECT NULL, l.id::text, l.item_id::text, NULL, NOT l.cost_unknown, l.on_hand <= 0, l.received_at, l.id
    FROM stock_lots l WHERE l.item_id = ANY($1::uuid[]) AND l.invoice_line_id IS NULL
) a ORDER BY costed, at, id`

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
	type line struct {
		position            int
		description         string
		sku, colour, itemID *string
	}
	lines, err := collect(ctx, q, func(r pgx.Row) (line, error) {
		var l line
		err := r.Scan(&l.position, &l.description, &l.sku, &l.colour, &l.itemID)
		return l, err
	}, `SELECT position, description, sku, colour_code, item_id::text FROM invoice_lines WHERE invoice_id = $1::uuid
		ORDER BY position`, invoiceID)
	if err != nil {
		return nil, err
	}
	out := make([]wire.LineCandidates, 0, len(lines))
	for _, l := range lines {
		c := wire.LineCandidates{Position: l.position, Items: []wire.ItemMatch{}, Adopt: []wire.Adoptable{}}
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
		items := []string{}
		if l.itemID != nil {
			items = append(items, *l.itemID)
		}
		for _, match := range c.Items {
			items = append(items, match.ItemID)
		}
		if len(items) > 0 {
			if c.Adopt, err = collect(ctx, q, func(r pgx.Row) (wire.Adoptable, error) {
				var a wire.Adoptable
				err := r.Scan(&a.UnitID, &a.LotID, &a.ItemID, &a.SpoolID, &a.Costed, &a.Archived)
				return a, err
			}, adoptSQL, items); err != nil {
				return nil, err
			}
		}
		out = append(out, c)
	}
	return out, nil
}
