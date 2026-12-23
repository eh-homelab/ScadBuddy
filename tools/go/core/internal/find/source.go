package find

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/codes"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
)

// column is a kind's own text the search reads beside its properties.
type column struct{ key, label, expr string }

// source is where one kind's rows and texts are. Each field is SQL over from, whose row is t;
// "" is no such value. A new kind is a new entry here; no client changes.
type source struct {
	kind, label, prefix string
	table, from         string
	columns             []column
	title, subtitle     string
	swatch              string
	amsID, trayID       string
	lastUsed            string
	purchased, bought   string
	gramsLeft           string
	// textID marks a table whose id is text, not a uuid.
	textID bool
}

const filamentNames = ` LEFT JOIN filament_brands b ON b.id = %[1]s
	LEFT JOIN filament_materials m ON m.id = %[2]s
	LEFT JOIN filament_subtypes st ON st.id = %[3]s`

// sources are the kinds the finder searches and lists, in the order a reply shows them.
var sources = []source{
	{
		kind: "spool", label: "Spools", prefix: "S", table: "filament_spools",
		from: `filament_spools t LEFT JOIN filament_spool_types ty ON ty.id = t.type_id` +
			fmt.Sprintf(filamentNames, "coalesce(t.brand_id, ty.brand_id)", "coalesce(t.material_id, ty.material_id)",
				"coalesce(t.subtype_id, ty.subtype_id)") + `
			LEFT JOIN filament_locations l ON l.id = t.location_id
			LEFT JOIN stock_units u ON u.id = t.unit_id`,
		columns: []column{
			{"code", "code", "'S-' || t.number"},
			{"colour_name", "colour", "coalesce(nullif(t.colour_name, ''), ty.colour_name)"},
			{"material", "material", "m.name"},
			{"subtype", "subtype", "st.name"},
			{"brand", "brand", "b.name"},
			{"type_code", "type code", "ty.code"},
			{"place", "place", "l.name"},
			{"name", "name", "concat_ws(' ', b.name, m.name, st.name, coalesce(nullif(t.colour_name, ''), ty.colour_name))"},
		},
		title:    "concat_ws(' · ', 'Spool #' || t.number, coalesce(nullif(t.colour_name, ''), nullif(ty.colour_name, '')))",
		subtitle: "concat_ws(' · ', nullif(concat_ws(' ', b.name, m.name, st.name), ''), l.name)",
		swatch:   "coalesce(t.rgba, ty.rgba)",
		// A spool in an AMS slot or on the external holder has that slot's place, a place with
		// a tray_id (backend/scadbuddy/filament/locations.py ensure_ams).
		amsID: "CASE WHEN l.tray_id IS NOT NULL THEN l.ams_id END", trayID: "l.tray_id",
		lastUsed:  "t.last_used_at",
		purchased: "coalesce(u.received_at, t.created_at)", bought: "u.origin = 'invoice_line'",
		gramsLeft: "t.grams_left",
	},
	{
		kind: "spool_type", label: "Spool types", prefix: "T", table: "filament_spool_types",
		from: "filament_spool_types t" + fmt.Sprintf(filamentNames, "t.brand_id", "t.material_id", "t.subtype_id"),
		columns: []column{
			{"code", "code", "'T-' || t.number"},
			{"colour_name", "colour", "t.colour_name"},
			{"material", "material", "m.name"},
			{"subtype", "subtype", "st.name"},
			{"brand", "brand", "b.name"},
			{"type_code", "type code", "t.code"},
			{"name", "name", "concat_ws(' ', b.name, m.name, st.name, t.colour_name)"},
		},
		title:    "coalesce(nullif(concat_ws(' ', nullif(t.code, ''), nullif(t.colour_name, '')), ''), 'T-' || t.number)",
		subtitle: "concat_ws(' ', b.name, m.name, st.name)",
		swatch:   "t.rgba",
	},
	{
		kind: "location", label: "Places", prefix: "L", table: "filament_locations",
		from: `filament_locations t LEFT JOIN filament_locations up ON up.id = t.parent_id
			LEFT JOIN filament_location_kinds k ON k.id = t.kind_id`,
		columns: []column{
			{"code", "code", "'L-' || t.number"},
			{"name", "name", "t.name"},
			{"identifier", "identifier", "t.identifier"},
			{"kind", "kind", "k.name"},
		},
		title: "t.name", subtitle: "concat_ws(' · ', k.name, up.name)",
	},
	{
		kind: "item", label: "Items", prefix: "I", table: "items",
		from: "items t LEFT JOIN item_kinds k ON k.id = t.kind_id",
		columns: []column{
			{"code", "code", "'I-' || t.number"},
			{"name", "name", "t.name"},
			{"manufacturer", "manufacturer", "nullif(t.manufacturer, '')"},
			{"kind", "kind", "k.name"},
		},
		title: "t.name", subtitle: "concat_ws(' · ', nullif(t.manufacturer, ''), k.name)",
	},
	{
		kind: "item_kind", label: "Item kinds", prefix: "K", table: "item_kinds",
		from: "item_kinds t LEFT JOIN item_kinds up ON up.id = t.parent_id",
		columns: []column{
			{"code", "code", "'K-' || t.number"},
			{"name", "name", "t.name"},
		},
		title: "t.name", subtitle: "up.name", textID: true,
	},
}

// Kinds are the kinds the finder searches and lists, in a reply's order.
func Kinds() []string {
	out := make([]string, len(sources))
	for i, s := range sources {
		out[i] = s.kind
	}
	return out
}

func sourceOf(kind string) (source, bool) {
	i := slices.IndexFunc(sources, func(s source) bool { return s.kind == kind })
	if i < 0 {
		return source{}, false
	}
	return sources[i], true
}

// labelOf is a kind's heading: its source's, or for a kind only a code names (a unit), its
// own name.
func labelOf(kind string) string {
	if s, ok := sourceOf(kind); ok {
		return s.label
	}
	if kind == "unit" {
		return "Units"
	}
	return kind
}

func or(expr, null string) string {
	if expr == "" {
		return null
	}
	return expr
}

// details is what the reply shows of one row, and the signals that rank it.
type details struct {
	code, title      string
	subtitle, swatch *string
	number           int
	archived         bool
	signals          Signals
}

// describe reads the rows ids of one kind. A row that is gone is not in the answer.
func (s source) describe(ctx context.Context, q codes.Querier, ids []string) (map[string]details, error) {
	cast := "uuid[]"
	if s.textID {
		cast = "text[]"
	} else {
		// An entity's ref is any text; one that is no uuid names no row.
		ids = slices.DeleteFunc(slices.Clone(ids), func(id string) bool { return !crud.IsUUID(id) })
	}
	out := map[string]details{}
	if len(ids) == 0 {
		return out, nil
	}
	// Every name comes from sources, never from a request.
	rows, err := q.Query(ctx, `SELECT t.id::text, t.number::bigint, t.archived_at IS NOT NULL, `+s.title+`,
		nullif(`+or(s.subtitle, "NULL::text")+`, ''), `+or(s.swatch, "NULL::text")+`,
		`+or(s.amsID, "NULL::integer")+`, `+or(s.trayID, "NULL::integer")+`, `+or(s.lastUsed, "NULL::timestamptz")+`,
		`+or(s.purchased, "NULL::timestamptz")+`, coalesce(`+or(s.bought, "false")+`, false),
		`+or(s.gramsLeft, "NULL::double precision")+`
		FROM `+s.from+` WHERE t.id = ANY($1::`+cast+`)`, ids)
	if err != nil {
		return nil, err
	}
	var id string
	var number int64
	var d details
	var amsID, trayID *int
	var lastUsed, purchased *time.Time
	_, err = pgx.ForEachRow(rows, []any{&id, &number, &d.archived, &d.title, &d.subtitle, &d.swatch, &amsID, &trayID,
		&lastUsed, &purchased, &d.signals.Bought, &d.signals.GramsLeft}, func() error {
		one := d
		one.number, one.code = int(number), fmt.Sprintf("%s-%d", s.prefix, number)
		one.signals.InUse = slot(amsID, trayID)
		one.signals.LastUsed, one.signals.Purchased = lastUsed, purchased
		out[id] = one
		return nil
	})
	return out, err
}

// likeText is s as a LIKE pattern's literal text.
func likeText(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}
