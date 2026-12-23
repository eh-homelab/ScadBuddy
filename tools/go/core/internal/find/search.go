package find

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/codes"
)

// Strength is how well a hit matched. It comes before every signal: a weaker hit never ranks
// above a stronger one because it is recent.
type Strength int

// The strengths, the strongest first.
const (
	ExactCode Strength = iota
	ExactField
	Prefix
	Text
)

const (
	// valueMin is the shortest text compared with a property value: a shorter one would equal
	// a short value by chance (codes.valueMin).
	valueMin = 4
	// searchMin is search.properties' min_length when a definition sets none.
	searchMin = 3
	// queryMax is the longest text searched for, in characters: a longer one names nothing.
	queryMax = 200
	// searchMax is the most rows one search takes of a kind, the strongest and live ones first.
	searchMax = 500
	// listMax is the most rows a list with no text takes of a kind.
	listMax = 5000
)

// candidate is one thing a step found, before its row is read (load).
type candidate struct {
	kind, id string
	strength Strength
	match    *Match
	// property marks a match on a property, whose label comes from the kind's schema.
	property bool
	// via is the code of the spool type a spool was reached through, "" for none.
	via string
	// known is what codes.Resolve answered, for a kind with no source.
	known *codes.Resolved

	details
	fits bool
}

func (c candidate) ref() string { return c.kind + ":" + c.id }

// valueTexts is a property value's texts, v.value: the string, or each string of a list.
const valueTexts = `CROSS JOIN LATERAL (
		SELECT p.value #>> '{}' WHERE jsonb_typeof(p.value) = 'string'
		UNION ALL
		SELECT one #>> '{}' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.value) = 'array' THEN p.value ELSE '[]' END) AS one
		WHERE jsonb_typeof(one) = 'string'
	) AS v (value)`

// same is whether two texts are equal in the form codes.valueMatch compares: 8 to 14 digits
// as a GTIN-14, any other text in lower case.
func same(a, b string) string {
	return "property_value_texts(to_jsonb(" + a + ")) = property_value_texts(to_jsonb(" + b + "))"
}

// search is the things of kinds whose texts hold text: a value equal to it is ExactField, one
// that starts with it Prefix, any other Text. A text shorter than minLength finds nothing.
// Each thing comes once, by its strongest match. asked is what the field takes: where it asks
// for spools and not for types, a type that matches is its spools (expandTypes).
func search(ctx context.Context, q codes.Querier, text string, kinds, asked []string, minLength int) ([]candidate, error) {
	n := len([]rune(text))
	if n < minLength || n > queryMax {
		return nil, nil
	}
	reach := kinds
	if slices.Contains(asked, "spool") && !slices.Contains(kinds, "spool_type") {
		reach = append(slices.Clone(kinds), "spool_type")
	}
	var out []candidate
	for _, kind := range reach {
		s, ok := sourceOf(kind)
		if !ok {
			continue
		}
		found, err := s.search(ctx, q, text)
		if err != nil {
			return nil, err
		}
		out = append(out, found...)
	}
	return expandTypes(ctx, q, out, asked)
}

func (s source) search(ctx context.Context, q codes.Querier, text string) ([]candidate, error) {
	values := make([]string, len(s.columns))
	for i, c := range s.columns {
		values[i] = fmt.Sprintf("(%d, '%s', '%s', (%s)::text)", i, c.key, c.label, c.expr)
	}
	// Every name comes from sources, never from a request. A property comes after the kind's
	// own columns when both match as well.
	rows, err := q.Query(ctx, `WITH hit AS (
		SELECT t.id::text AS id, t.number, t.archived_at IS NOT NULL AS archived, c.ord, c.key, c.label, c.value, false AS property
		FROM `+s.from+` CROSS JOIN LATERAL (VALUES `+strings.Join(values, ", ")+`) AS c (ord, key, label, value)
		WHERE c.value ILIKE $1
		UNION ALL
		SELECT t.id::text, t.number, t.archived_at IS NOT NULL, 1000, p.key, p.key, v.value, true
		FROM entities e JOIN entity_properties p ON p.entity_id = e.id `+valueTexts+`
		JOIN `+s.table+` t ON t.id::text = e.ref
		WHERE e.kind = '`+s.kind+`' AND (v.value ILIKE $1 OR `+same("v.value", "$2::text")+`)
	), strong AS (
		SELECT *, CASE WHEN `+same("value", "$2::text")+` THEN 1 WHEN value ILIKE $3 THEN 2 ELSE 3 END AS strength FROM hit
	), one AS (
		SELECT DISTINCT ON (id) * FROM strong ORDER BY id, strength, ord, key, value
	)
	SELECT id, key, label, value, property, strength FROM one ORDER BY archived, strength, number DESC LIMIT $4`,
		"%"+likeText(text)+"%", text, likeText(text)+"%", searchMax)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (candidate, error) {
		c := candidate{kind: s.kind, match: &Match{}}
		var strength int
		err := row.Scan(&c.id, &c.match.Field, &c.match.Label, &c.match.Value, &c.property, &strength)
		c.strength = Strength(strength)
		c.match.Spans = spans(c.match.Value, text)
		return c, err
	})
}

// list is every row of kinds, the live and newest first: a picker with no text yet.
func list(ctx context.Context, q codes.Querier, kinds []string) ([]candidate, error) {
	var out []candidate
	for _, kind := range kinds {
		s, ok := sourceOf(kind)
		if !ok {
			continue
		}
		rows, err := q.Query(ctx, "SELECT t.id::text FROM "+s.table+
			" t ORDER BY t.archived_at IS NOT NULL, t.number DESC LIMIT $1", listMax)
		if err != nil {
			return nil, err
		}
		found, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (candidate, error) {
			c := candidate{kind: kind, strength: Text}
			err := row.Scan(&c.id)
			return c, err
		})
		if err != nil {
			return nil, err
		}
		out = append(out, found...)
	}
	return out, nil
}

// spans are where text is in value, in code points, in any case. A GTIN matches a value of
// another length: the shorter one's digits are the span. No place found is no span.
func spans(value, text string) [][2]int {
	v, t := lowered(value), lowered(text)
	at := index(v, t)
	if at < 0 {
		// A stored EAN-13 scanned as its GTIN-14: the value is inside the text.
		if len(v) > 0 && digits(v) && digits(t) && index(t, v) >= 0 {
			return [][2]int{{0, len(v)}}
		}
		return [][2]int{}
	}
	return [][2]int{{at, at + len(t)}}
}

func lowered(s string) []rune {
	out := []rune(s)
	for i, r := range out {
		out[i] = unicode.ToLower(r)
	}
	return out
}

func digits(rs []rune) bool {
	return !slices.ContainsFunc(rs, func(r rune) bool { return r < '0' || r > '9' })
}

func index(in, of []rune) int {
	for i := 0; i+len(of) <= len(in); i++ {
		if slices.Equal(in[i:i+len(of)], of) {
			return i
		}
	}
	return -1
}

// resolveCode is the thing a ScadBuddy label's code names; nil for any other text, which
// codes.Resolve would compare with property values.
func resolveCode(ctx context.Context, q codes.Querier, text string) ([]candidate, error) {
	if !codes.IsLabel(text) {
		return nil, nil
	}
	r, err := codes.Resolve(ctx, q, text)
	if err != nil || r == nil {
		return nil, err
	}
	return []candidate{coded(r)}, nil
}

func coded(r *codes.Resolved) candidate {
	return candidate{kind: r.Kind, id: r.ID, strength: ExactCode, known: r,
		match: &Match{Field: "code", Label: "code", Value: r.Code, Spans: [][2]int{{0, len(r.Code)}}}}
}

// resolvePropertyExact is every thing whose property value equals text, as codes.Resolve
// compares them, but all of them where codes.Resolve answers none for two or more.
func resolvePropertyExact(ctx context.Context, q codes.Querier, text string, asked []string) ([]candidate, error) {
	if n := len([]rune(text)); n < valueMin || n > queryMax {
		return nil, nil
	}
	// The first condition is the one the index entity_properties_value_texts serves.
	rows, err := q.Query(ctx, `SELECT DISTINCT ON (e.kind, e.ref) e.kind, e.ref, p.key, v.value
		FROM entity_properties p JOIN entities e ON e.id = p.entity_id `+valueTexts+`
		WHERE property_value_texts(p.value) @> property_value_texts(to_jsonb($1::text)) AND `+same("v.value", "$1::text")+`
		AND e.kind = ANY($2) ORDER BY e.kind, e.ref, p.key, v.value`, text, Kinds())
	if err != nil {
		return nil, err
	}
	found, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (candidate, error) {
		c := candidate{strength: ExactField, property: true, match: &Match{}}
		err := row.Scan(&c.kind, &c.id, &c.match.Field, &c.match.Value)
		c.match.Label, c.match.Spans = c.match.Field, spans(c.match.Value, text)
		return c, err
	})
	if err != nil {
		return nil, err
	}
	return expandTypes(ctx, q, found, asked)
}

// expandTypes makes a spool type a way to reach its spools where asked names spools and
// not for types: each type is replaced with its spools, archived ones too, with the type's
// strength and match. A type with no spool stays, so the person sees what the code is. A
// type's own item (the same id, #9006) counts once, as the type.
func expandTypes(ctx context.Context, q codes.Querier, cands []candidate, asked []string) ([]candidate, error) {
	types := map[string]candidate{}
	var ids []string
	for _, c := range cands {
		if c.kind == "spool_type" {
			types[c.id] = c
			ids = append(ids, c.id)
		}
	}
	if len(ids) == 0 {
		return merge(cands), nil
	}
	cands = slices.DeleteFunc(slices.Clone(cands), func(c candidate) bool {
		_, own := types[c.id]
		return c.kind == "item" && own
	})
	if !slices.Contains(asked, "spool") || slices.Contains(asked, "spool_type") {
		return merge(cands), nil
	}
	rows, err := q.Query(ctx, `SELECT s.id::text, t.id::text, 'T-' || t.number FROM filament_spools s
		JOIN filament_spool_types t ON t.id = s.type_id WHERE t.id::text = ANY($1) ORDER BY s.number DESC`, ids)
	if err != nil {
		return nil, err
	}
	reached := map[string]bool{}
	var spool, typeID, code string
	if _, err := pgx.ForEachRow(rows, []any{&spool, &typeID, &code}, func() error {
		c := types[typeID]
		m := *c.match
		c.kind, c.id, c.via, c.match = "spool", spool, code, &m
		cands = append(cands, c)
		reached[typeID] = true
		return nil
	}); err != nil {
		return nil, err
	}
	return merge(slices.DeleteFunc(cands, func(c candidate) bool { return c.kind == "spool_type" && reached[c.id] })), nil
}

// merge is cands with each thing once, by its strongest match, the first of equal ones.
func merge(cands []candidate) []candidate {
	at := map[string]int{}
	out := make([]candidate, 0, len(cands))
	for _, c := range cands {
		i, seen := at[c.ref()]
		switch {
		case !seen:
			at[c.ref()] = len(out)
			out = append(out, c)
		case c.strength < out[i].strength:
			out[i] = c
		}
	}
	return out
}

// load reads each candidate's row, and gives each property match its schema's label. A thing
// whose row is gone is dropped.
func load(ctx context.Context, q codes.Querier, cands []candidate) ([]candidate, error) {
	ids := map[string][]string{}
	for _, c := range cands {
		ids[c.kind] = append(ids[c.kind], c.id)
	}
	rows := map[string]map[string]details{}
	for _, s := range sources {
		if len(ids[s.kind]) == 0 {
			continue
		}
		found, err := s.describe(ctx, q, ids[s.kind])
		if err != nil {
			return nil, err
		}
		rows[s.kind] = found
	}
	out := make([]candidate, 0, len(cands))
	for _, c := range cands {
		if d, ok := rows[c.kind][c.id]; ok {
			c.details = d
		} else if _, has := sourceOf(c.kind); !has && c.known != nil {
			c.details = details{code: c.known.Code, title: c.known.Code, archived: c.known.Archived}
			if c.known.Name != nil && *c.known.Name != "" {
				c.title = *c.known.Name
			}
		} else {
			continue
		}
		out = append(out, c)
	}
	return out, label(ctx, q, out)
}

// label gives each property match the name its kind's schema has for the key: its title,
// else its description, else the key. An item's schema is its kind's, with its parents' keys.
func label(ctx context.Context, q codes.Querier, cands []candidate) error {
	const name = `coalesce(nullif(%[1]s #>> ARRAY['properties', %[2]s, 'title'], ''), nullif(%[1]s #>> ARRAY['properties', %[2]s, 'description'], ''))`
	names := map[string]string{}
	var items, keys, kinds, kindKeys []string
	of := func(c candidate) (kind string) {
		if c.via != "" {
			return "spool_type"
		}
		return c.kind
	}
	for _, c := range cands {
		if !c.property {
			continue
		}
		if c.kind == "item" {
			items, keys = append(items, c.id), append(keys, c.match.Field)
		} else {
			kinds, kindKeys = append(kinds, of(c)), append(kindKeys, c.match.Field)
		}
	}
	read := func(sql string, a, b []string) error {
		if len(a) == 0 {
			return nil
		}
		rows, err := q.Query(ctx, sql, a, b)
		if err != nil {
			return err
		}
		var owner, key string
		var text *string
		_, err = pgx.ForEachRow(rows, []any{&owner, &key, &text}, func() error {
			if text != nil {
				names[owner+"\n"+key] = *text
			}
			return nil
		})
		return err
	}
	err := errors.Join(
		read(`SELECT DISTINCT w.kind, w.key, `+fmt.Sprintf(name, "s.schema", "w.key")+`
			FROM unnest($1::text[], $2::text[]) AS w (kind, key) JOIN entity_property_schemas s ON s.kind = w.kind`, kinds, kindKeys),
		read(`WITH RECURSIVE up AS (
				SELECT w.id, w.key, k.parent_id, k.attribute_schema, 0 AS depth
				FROM (SELECT DISTINCT * FROM unnest($1::text[], $2::text[]) AS u (id, key)) AS w
				JOIN items i ON i.id::text = w.id JOIN item_kinds k ON k.id = i.kind_id
				UNION ALL
				SELECT up.id, up.key, k.parent_id, k.attribute_schema, up.depth + 1
				FROM up JOIN item_kinds k ON k.id = up.parent_id WHERE up.depth < 32
			)
			SELECT DISTINCT ON (id, key) id, key, `+fmt.Sprintf(name, "attribute_schema", "key")+` AS name FROM up
			WHERE `+fmt.Sprintf(name, "attribute_schema", "key")+` IS NOT NULL ORDER BY id, key, depth`, items, keys),
	)
	if err != nil {
		return err
	}
	for _, c := range cands {
		if c.match == nil {
			continue
		}
		if c.property {
			owner := of(c)
			if c.kind == "item" {
				owner = c.id
			}
			if text, ok := names[owner+"\n"+c.match.Field]; ok {
				c.match.Label = text
			}
		}
		if c.via != "" {
			c.match.Label = "type " + strings.TrimPrefix(c.match.Label, "type ")
		}
	}
	return nil
}
