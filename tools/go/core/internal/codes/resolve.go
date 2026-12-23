// Package codes resolves a typed label code (L-12, S-3), a spool label's payload or a place
// label's address to the row it names, as GET /api/v1/codes/{code} does
// (backend/scadbuddy/codes/resolve.py). Any other text resolves to the one thing whose
// property value equals it (#8470, resolveValue). It imports nothing of core's, so area scan
// and area devices both use it (#8574).
package codes

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Resolved is the thing a code names, as GET /api/v1/codes/{code} answers it
// (backend/scadbuddy/codes/resolve.py Resolved).
type Resolved struct {
	Kind     string  `json:"kind"`
	ID       string  `json:"id"`
	Code     string  `json:"code"`
	Name     *string `json:"name"`
	Archived bool    `json:"archived"`
	// ItemID is a spool type's item (filament_spool_types.item_id), from its typed code; left
	// out for every other thing and for a type with no item.
	ItemID *string `json:"item_id,omitempty"`
}

// lookup is one typed code's prefix: its table and kind (codes/resolve.py PREFIXES). A new
// prefix there is a new entry here too. name is the SQL of the name, "" for none; archived
// is the SQL of "archived", "" for archived_at IS NOT NULL; only is a condition the row must
// meet, "" for none.
type lookup struct{ table, kind, name, archived, only string }

var prefixes = map[string]lookup{
	"L": {"filament_locations", "location", "name", "", ""},
	"S": {"filament_spools", "spool", "", "", ""},
	"K": {"item_kinds", "item_kind", "name", "", ""},
	"T": {"filament_spool_types", "spool_type", "concat_ws(' ', code, colour_name)", "", ""},
	"I": {"items", "item", "name", "", ""},
	// A unit has no archived_at: one that left stock, or whose service term ended, is
	// archived. A spool's unit has the spool's code, so U-<number> names it not (#8419).
	"U": {"stock_units", "unit", unitName, "status IN ('retired', 'scrapped', 'sold', 'ended')",
		"NOT EXISTS (SELECT 1 FROM filament_spools s WHERE s.unit_id = stock_units.id)"},
}

// unitName is a unit's name, else its item's, with its serial (codes/resolve.py NAME_SQL).
const unitName = `concat_ws(' ', coalesce(nullif(stock_units.name, ''),
	(SELECT i.name FROM items i WHERE i.id = stock_units.item_id)), stock_units.serial)`

// maxNumber is PostgreSQL's integer maximum (codes/parse.py MAX_NUMBER).
const maxNumber = 1<<31 - 1

var (
	// typedCode is codes/parse.py _CODE: a letter, a dash or none, at most 10 digits.
	typedCode = regexp.MustCompile(`^([A-Z])-?([0-9]{1,10})$`)
	// spoolPayload is a spool label's QR code (frontend labelSheet.ts labelPayload).
	spoolPayload = regexp.MustCompile(`^scadbuddy:spool:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$`)
	// placeURL is a place label's QR code, <https origin>/x/<code> (labelSheet.ts
	// locationPayload). Any host: the code is resolved against this ScadBuddy's rows only.
	placeURL = regexp.MustCompile(`^https?://[^/?#\s]+/x/([A-Za-z]-?[0-9]{1,10})/?$`)
)

// ParseCode is codes/parse.py parse_code: the prefix and number of a typed code, ok false
// for any other text.
func ParseCode(text string) (prefix string, number int, ok bool) {
	m := typedCode.FindStringSubmatch(strings.ToUpper(strings.TrimSpace(text)))
	if m == nil {
		return "", 0, false
	}
	n, err := strconv.Atoi(m[2])
	if err != nil || n < 1 || n > maxNumber {
		return "", 0, false
	}
	return m[1], n, true
}

// Querier is what Resolve reads with: a pool, a connection or a transaction.
type Querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Resolve is the thing text names, nil when it names none: a spool label's payload names
// the spool by id; a place label's address, or a typed code, names what its code names. Any
// other text names the one thing whose property value equals it (resolveValue).
func Resolve(ctx context.Context, q Querier, text string) (*Resolved, error) {
	if m := spoolPayload.FindStringSubmatch(text); m != nil {
		var r Resolved
		var number int
		var archived *time.Time
		err := q.QueryRow(ctx, "SELECT id::text, number, archived_at FROM filament_spools WHERE id = $1",
			strings.ToLower(m[1])).Scan(&r.ID, &number, &archived)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		r.Kind, r.Code, r.Archived = "spool", "S-"+strconv.Itoa(number), archived != nil
		return &r, nil
	}
	if m := placeURL.FindStringSubmatch(text); m != nil {
		text = m[1]
	}
	prefix, number, ok := ParseCode(text)
	if !ok {
		if IsLabel(text) {
			return nil, nil
		}
		return resolveValue(ctx, q, strings.TrimSpace(text))
	}
	l, ok := prefixes[prefix]
	if !ok {
		return nil, nil
	}
	name := "NULL::text"
	if l.name != "" {
		name = l.name
	}
	r := Resolved{Kind: l.kind, Code: prefix + "-" + strconv.Itoa(number)}
	item := "NULL::text"
	if l.kind == "spool_type" {
		item = "item_id::text"
	}
	archived, only := "archived_at IS NOT NULL", ""
	if l.archived != "" {
		archived = l.archived
	}
	if l.only != "" {
		only = " AND " + l.only
	}
	// The table and columns come from prefixes, never from the text.
	err := q.QueryRow(ctx, "SELECT id::text, "+name+", "+archived+", "+item+" FROM "+l.table+" WHERE number = $1"+only,
		number).Scan(&r.ID, &r.Name, &r.Archived, &r.ItemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &r, nil
}

// valueMin is the shortest text that resolveValue compares: a shorter text would equal a
// short value by chance.
const valueMin = 4

// typedShape is a text with a typed code's shape, or a place label's address, that names no
// row: it is never compared with a property value (#8372 D11, frontend scanSearch.ts
// searchesSpools).
var typedShape = regexp.MustCompile(`(?i)^\s*(https?://[^/?#\s]+/x/)?[a-z]-?[0-9]+/?\s*$`)

// IsLabel is whether text has the shape of a ScadBuddy label's code: a typed code, a place
// label's address or a scadbuddy: payload, whether or not a row has it. Resolve compares no
// such text with a property value, and the finder (package find) searches for none.
func IsLabel(text string) bool {
	return typedShape.MatchString(text) || strings.HasPrefix(strings.ToLower(strings.TrimSpace(text)), "scadbuddy:")
}

// valueOrder is the prefixes whose things a property value may name, in the order a shared
// id prefers: a spool type's own item has the type's id (#9006), and counts once, as the type.
var valueOrder = []string{"S", "T", "L", "I", "K"}

// valueMatch is the values whose texts hold $1's own, compared in the form two equal texts
// share (#8372: 8 to 14 digits as a GTIN-14, any other text in lower case). The expression is
// the one the index entity_properties_value_texts holds (migration
// 20261203T2049Z_property_value_texts.sql, #9517); codes/resolve.py _VALUE_MATCH is the same
// text.
const valueMatch = `property_value_texts(p.value) @> property_value_texts(to_jsonb($1::text))`

// valueSQL finds the things whose property value equals $1, at most two: the live ones
// first, then in valueOrder. A string value, or one string item of a list, must equal it; a
// number or a yes/no value never does. The name's SQL names only the table's columns: hit
// has none of those names.
var valueSQL = func() string {
	kinds := make([]string, 0, len(valueOrder))
	each := make([]string, 0, len(valueOrder))
	for rank, prefix := range valueOrder {
		l := prefixes[prefix]
		name := "NULL::text"
		if l.name != "" {
			name = l.name
		}
		kinds = append(kinds, "'"+l.kind+"'")
		// The table, kind and name come from prefixes, never from the text.
		each = append(each, fmt.Sprintf(`SELECT %d AS rank, '%s' AS kind, t.id::text AS id,
			'%s-' || t.number AS code, %s AS name, t.archived_at IS NOT NULL AS archived
			FROM hit h JOIN %s t ON h.kind = '%s' AND t.id::text = h.ref`,
			rank, l.kind, prefix, name, l.table, l.kind))
	}
	return `WITH hit AS (
		SELECT DISTINCT e.kind, e.ref FROM entity_properties p JOIN entities e ON e.id = p.entity_id
		WHERE e.kind IN (` + strings.Join(kinds, ", ") + `) AND ` + valueMatch + `
	), found AS (
		SELECT DISTINCT ON (id) * FROM (` + strings.Join(each, "\n\t\tUNION ALL ") + `) AS one ORDER BY id, rank
	)
	SELECT kind, id, code, name, archived FROM found ORDER BY archived, rank, code LIMIT 2`
}()

// resolveValue is the one thing whose property value equals text (#8470), nil when none or
// several do. One live thing resolves. An archived thing counts only when no live thing
// matches, so the one open spool of a lot resolves while the lot's used spools are archived.
func resolveValue(ctx context.Context, q Querier, text string) (*Resolved, error) {
	if len([]rune(text)) < valueMin {
		return nil, nil
	}
	rows, err := q.Query(ctx, valueSQL, text)
	if err != nil {
		return nil, err
	}
	found, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Resolved, error) {
		var r Resolved
		err := row.Scan(&r.Kind, &r.ID, &r.Code, &r.Name, &r.Archived)
		return r, err
	})
	if err != nil {
		return nil, err
	}
	switch {
	case len(found) == 1:
		return &found[0], nil
	case len(found) == 2 && !found[0].Archived && found[1].Archived:
		return &found[0], nil
	}
	return nil, nil
}
