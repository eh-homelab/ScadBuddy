package store

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// The spool type an invoice line proposes (#9006 K3, plan Task 7): filament/types.py
// create_on, ported for the writes a confirm makes, with catalog.py resolve_or_add for its
// brand, material and subtype names. The type gets its filament item in the same
// transaction, with the type's id (R-K3-3, R-K3-11): the item is inserted first, so the
// K3 type trigger, which makes an item only for a type with no item_id, makes none. The
// item and its rgba and diameter_mm properties (R-K3-12) are written by the K3 migration's
// own functions, as that trigger writes them.

// spoolTypeRefused is a proposed spool type that cannot be made: invoices.py raises an
// InvoiceLineError for it, a 409 that the confirm names the line in.
func spoolTypeRefused(format string, args ...any) error {
	return &Refused{Status: 409, Code: "spool_type_refused", Detail: fmt.Sprintf(format, args...)}
}

// spoolTypeIn is models.py SpoolTypeCreate. Each pointer is a field the body may leave out.
type spoolTypeIn struct {
	Code             string          `json:"code"`
	BrandID          *string         `json:"brand_id"`
	BrandName        *string         `json:"brand_name"`
	MaterialID       *string         `json:"material_id"`
	MaterialName     *string         `json:"material_name"`
	SubtypeID        *string         `json:"subtype_id"`
	SubtypeName      *string         `json:"subtype_name"`
	CategoryID       *string         `json:"category_id"`
	EffectID         *string         `json:"effect_id"`
	ColourName       *string         `json:"colour_name"`
	RGBA             string          `json:"rgba"`
	ExtraColours     []string        `json:"extra_colours"`
	DiameterMM       *json.Number    `json:"diameter_mm"`
	DensityGCM3      *json.Number    `json:"density_g_cm3"`
	NozzleTempMin    *json.Number    `json:"nozzle_temp_min"`
	NozzleTempMax    *json.Number    `json:"nozzle_temp_max"`
	BedTempMin       *json.Number    `json:"bed_temp_min"`
	BedTempMax       *json.Number    `json:"bed_temp_max"`
	DryingTempC      *json.Number    `json:"drying_temp_c"`
	DryingHours      *json.Number    `json:"drying_hours"`
	LabelWeightG     json.Number     `json:"label_weight_g"`
	InsertTypeID     *string         `json:"insert_type_id"`
	LowStockPct      *json.Number    `json:"low_stock_pct"`
	CostPerKg        *json.Number    `json:"cost_per_kg"`
	LeadTimeDays     *json.Number    `json:"lead_time_days"`
	SafetyMarginDays *json.Number    `json:"safety_margin_days"`
	TdfpID           *json.Number    `json:"tdfp_id"`
	Note             *string         `json:"note"`
	Properties       json.RawMessage `json:"properties"`
	BambuFilaID      json.RawMessage `json:"bambu_fila_id"`
}

// bambuFilaID is models.py BambuFilaId: a Bambu filament id, such as GFA00.
var bambuFilaID = regexp.MustCompile(`^GF[0-9A-Z]{2,6}$`)

// filaIDIn checks a proposed type's bambu_fila_id. The presets step reads it from the
// invoice line after the confirm (filament/fila_presets.py); the type stores nothing of it.
func filaIDIn(raw json.RawMessage) error {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var v string
	if json.Unmarshal(raw, &v) != nil || !bambuFilaID.MatchString(v) {
		return spoolTypeRefused("bambu_fila_id is a Bambu filament id, such as GFA00")
	}
	return nil
}

// rgbaText is colour.py normalise_rgba's pattern.
var rgbaText = regexp.MustCompile(`^#?([0-9A-Fa-f]{6})([0-9A-Fa-f]{2})?$`)

// normalRGBA is colour.py normalise_rgba: #RRGGBBAA in upper case, six digits opaque.
func normalRGBA(v string) (string, bool) {
	m := rgbaText.FindStringSubmatch(v)
	if m == nil {
		return "", false
	}
	alpha := m[2]
	if alpha == "" {
		alpha = "FF"
	}
	return strings.ToUpper("#" + m[1] + alpha), true
}

// catalogName is models.py Name: stripped, 1 to 128 characters.
func catalogName(field string, v string) (string, error) {
	v = strings.TrimSpace(v)
	if v == "" || utf8.RuneCountInString(v) > 128 {
		return "", spoolTypeRefused("%s is 1 to 128 characters", field)
	}
	return v, nil
}

// intIn is an integer field in [lo, hi], as text for the insert; nil stays nil.
func intIn(field string, n *json.Number, lo, hi int64) (*int64, error) {
	if n == nil {
		return nil, nil
	}
	r, ok := new(big.Rat).SetString(n.String())
	if !ok || !r.IsInt() || !r.Num().IsInt64() || r.Num().Int64() < lo || r.Num().Int64() > hi {
		return nil, spoolTypeRefused("%s is a whole number from %d to %d", field, lo, hi)
	}
	v := r.Num().Int64()
	return &v, nil
}

// decimalIn is a decimal field with lo < v (or lo <= v with closedLo) and v < hi, as text.
func decimalIn(field string, n *json.Number, lo, hi int64, closedLo bool) (*string, error) {
	if n == nil {
		return nil, nil
	}
	r, ok := new(big.Rat).SetString(n.String())
	low := r != nil && (r.Cmp(big.NewRat(lo, 1)) > 0 || (closedLo && r.Cmp(big.NewRat(lo, 1)) == 0))
	if !ok || !low || r.Cmp(big.NewRat(hi, 1)) >= 0 {
		return nil, spoolTypeRefused("%s is out of range", field)
	}
	s := n.String()
	return &s, nil
}

func uuidIn(field string, v *string) error {
	if v != nil && !uuidText.MatchString(*v) {
		return spoolTypeRefused("%s is not a UUID", field)
	}
	return nil
}

// checkTemps is catalog.py check_temps: no minimum above its maximum.
func checkTemps(nozzleMin, nozzleMax, bedMin, bedMax *int64) error {
	for _, pair := range []struct {
		name     string
		low, top *int64
	}{{"nozzle", nozzleMin, nozzleMax}, {"bed", bedMin, bedMax}} {
		if pair.low != nil && pair.top != nil && *pair.low > *pair.top {
			return spoolTypeRefused("%s_temp_min is above %s_temp_max", pair.name, pair.name)
		}
	}
	return nil
}

// catalogKeySQL is catalog.py key_sql of $1.
const catalogKeySQL = `upper(regexp_replace(replace($1, '+', 'PLUS'), '[^[:alnum:]]', '', 'g'))`

// catalogs are the catalogs a spool type names by name: the table, its names table and the
// names table's column of the row.
var catalogs = map[string]struct{ table, names, owner string }{
	"brand":    {"filament_brands", "filament_brand_names", "brand_id"},
	"material": {"filament_materials", "filament_material_names", "material_id"},
	"subtype":  {"filament_subtypes", "filament_subtype_names", "subtype_id"},
}

// nilScope is catalog.py NIL: the material_scope of a subtype key for every material.
const nilScope = "00000000-0000-0000-0000-000000000000"

// findByKey is catalog.py find_by_key: the row, archived or not, whose name or alias has
// name's key; a subtype is the material's own, else one for every material.
func findByKey(ctx context.Context, tx pgx.Tx, kind, name string, material *string) (*string, error) {
	c := catalogs[kind]
	where, args := `n.key = `+catalogKeySQL, []any{name}
	order := ""
	if kind == "subtype" {
		scope := nilScope
		if material != nil {
			scope = *material
		}
		where += ` AND n.material_scope IN ($2::uuid, $3::uuid)`
		order = ` ORDER BY n.material_scope = $3::uuid`
		args = append(args, scope, nilScope)
	}
	var id *string
	err := tx.QueryRow(ctx, `SELECT n.`+c.owner+`::text FROM `+c.names+` n WHERE `+where+order+` LIMIT 1`, args...).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && id == nil) {
		return nil, nil
	}
	return id, err
}

// resolveOrAdd is catalog.py resolve_or_add with sort_order 1000 (types.py _ADDED_SORT):
// the row findByKey finds, else a new row of that name (a subtype of material), whose key
// the names trigger claims in the same transaction. A row another writer adds first is
// found on the next pass. A name with no letter or digit, or one that keeps clashing, is
// refused.
func resolveOrAdd(ctx context.Context, tx pgx.Tx, kind, name string, material *string) (string, error) {
	c := catalogs[kind]
	for range 3 {
		found, err := findByKey(ctx, tx, kind, name, material)
		if err != nil {
			return "", err
		}
		if found != nil {
			return *found, nil
		}
		columns, values, args := "name, sort_order", "$1, 1000", []any{name}
		if kind == "subtype" {
			columns, values, args = columns+", material_id", values+", $2::uuid", append(args, material)
		}
		sp, err := tx.Begin(ctx)
		if err != nil {
			return "", err
		}
		var id string
		err = sp.QueryRow(ctx, `INSERT INTO `+c.table+` (`+columns+`) VALUES (`+values+`) RETURNING id::text`, args...).Scan(&id)
		if err == nil {
			return id, sp.Commit(ctx)
		}
		if rb := sp.Rollback(ctx); rb != nil {
			return "", rb
		}
		var pg *pgconn.PgError
		switch {
		case errors.As(err, &pg) && pg.Code == "23505" && pg.TableName == c.names:
			continue
		case errors.As(err, &pg) && pg.Code == "23514" && strings.HasSuffix(pg.Message, "has no letter or digit"):
			return "", spoolTypeRefused("the %s name %q has no letter or digit", kind, name)
		default:
			return "", err
		}
	}
	return "", spoolTypeRefused("the %s name %q clashes with another %s's", kind, name, kind)
}

// CreateSpoolType is types.py create_on for a proposed spool type body (models.py
// SpoolTypeCreate), with its filament item. It answers the type's id, which is its item's
// id. A type with a cost_per_kg gets its price book row in the same transaction
// (linkPriceBook). A body that SpoolTypeCreate refuses, a duplicate type or a catalog row
// that does not exist is refused, 409 spool_type_refused.
func (Stock) CreateSpoolType(ctx context.Context, tx pgx.Tx, body json.RawMessage, by Actor) (string, error) {
	var in spoolTypeIn
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	dec.UseNumber()
	if err := dec.Decode(&in); err != nil {
		return "", spoolTypeRefused("the proposed spool type is not a spool type: %v", err)
	}
	if len(in.Properties) > 0 && string(in.Properties) != "null" {
		return "", spoolTypeRefused("a proposed spool type takes no properties")
	}
	if err := filaIDIn(in.BambuFilaID); err != nil {
		return "", err
	}
	code, err := catalogName("code", in.Code)
	if err != nil {
		return "", err
	}
	names := map[string]*string{"brand": in.BrandName, "material": in.MaterialName, "subtype": in.SubtypeName}
	ids := map[string]*string{"brand": in.BrandID, "material": in.MaterialID, "subtype": in.SubtypeID}
	for _, noun := range []string{"brand", "material", "subtype"} {
		if ids[noun] != nil && names[noun] != nil {
			return "", spoolTypeRefused("give %s_id or %s_name, not both", noun, noun)
		}
		if names[noun] != nil {
			v, err := catalogName(noun+"_name", *names[noun])
			if err != nil {
				return "", err
			}
			names[noun] = &v
		}
	}
	if ids["material"] == nil && names["material"] == nil {
		return "", spoolTypeRefused("give material_id or material_name")
	}
	for field, v := range map[string]*string{"brand_id": in.BrandID, "material_id": in.MaterialID, "subtype_id": in.SubtypeID,
		"category_id": in.CategoryID, "effect_id": in.EffectID, "insert_type_id": in.InsertTypeID} {
		if err := uuidIn(field, v); err != nil {
			return "", err
		}
	}
	if in.ColourName != nil && utf8.RuneCountInString(*in.ColourName) > 128 {
		return "", spoolTypeRefused("colour_name is at most 128 characters")
	}
	if in.Note != nil && utf8.RuneCountInString(*in.Note) > 2000 {
		return "", spoolTypeRefused("note is at most 2000 characters")
	}
	rgba, ok := normalRGBA(in.RGBA)
	if !ok {
		return "", spoolTypeRefused("a colour is RRGGBB or RRGGBBAA hex digits, with or without #")
	}
	if len(in.ExtraColours) > 16 {
		return "", spoolTypeRefused("extra_colours has at most 16 colours")
	}
	var extra []string
	if in.ExtraColours != nil {
		extra = []string{}
		for _, c := range in.ExtraColours {
			n, ok := normalRGBA(c)
			if !ok {
				return "", spoolTypeRefused("a colour is RRGGBB or RRGGBBAA hex digits, with or without #")
			}
			extra = append(extra, n)
		}
	}
	ints := map[string]*int64{}
	for _, f := range []struct {
		name   string
		v      *json.Number
		lo, hi int64
	}{
		{"nozzle_temp_min", in.NozzleTempMin, 0, 1000}, {"nozzle_temp_max", in.NozzleTempMax, 0, 1000},
		{"bed_temp_min", in.BedTempMin, 0, 1000}, {"bed_temp_max", in.BedTempMax, 0, 1000},
		{"drying_temp_c", in.DryingTempC, 0, 1000}, {"low_stock_pct", in.LowStockPct, 0, 100},
		{"lead_time_days", in.LeadTimeDays, 0, 365}, {"safety_margin_days", in.SafetyMarginDays, 0, 365},
		{"tdfp_id", in.TdfpID, 1, 1<<31 - 1}, {"label_weight_g", &in.LabelWeightG, 1, 100_000},
	} {
		if ints[f.name], err = intIn(f.name, f.v, f.lo, f.hi); err != nil {
			return "", err
		}
	}
	diameter := json.Number("1.75")
	if in.DiameterMM != nil {
		diameter = *in.DiameterMM
	}
	diameterText, err := decimalIn("diameter_mm", &diameter, 0, 100, false)
	if err != nil {
		return "", err
	}
	density, err := decimalIn("density_g_cm3", in.DensityGCM3, 0, 1000, false)
	if err != nil {
		return "", err
	}
	hours, err := decimalIn("drying_hours", in.DryingHours, 0, 1000, true)
	if err != nil {
		return "", err
	}
	cost, err := decimalIn("cost_per_kg", in.CostPerKg, 0, 100_000_000, true)
	if err != nil {
		return "", err
	}
	// The order of types.py create_on: material, brand, then the material's subtype.
	for _, noun := range []string{"material", "brand", "subtype"} {
		if names[noun] == nil {
			continue
		}
		id, err := resolveOrAdd(ctx, tx, noun, *names[noun], ids["material"])
		if err != nil {
			return "", err
		}
		ids[noun] = &id
	}
	if err := checkTemps(ints["nozzle_temp_min"], ints["nozzle_temp_max"], ints["bed_temp_min"], ints["bed_temp_max"]); err != nil {
		return "", err
	}

	// The item first, with the type's id and number, made by the K3 migration's own function
	// (filament_type_make_item), so it is the item the type trigger would make.
	var typeID string
	if err := tx.QueryRow(ctx, `SELECT filament_type_make_item(jsonb_populate_record(NULL::filament_spool_types,
		jsonb_build_object('id', gen_random_uuid(), 'number', nextval('item_numbers_seq'), 'code', $1::text,
			'colour_name', $2::text, 'brand_id', $3::uuid, 'created_at', now(), 'updated_at', now())))::text`,
		code, in.ColourName, ids["brand"]).Scan(&typeID); err != nil {
		if isUnique(err) {
			return "", spoolTypeRefused("a filament item named like the spool type %q already exists", code)
		}
		return "", err
	}
	var number int64
	if err := tx.QueryRow(ctx, `SELECT number FROM items WHERE id = $1::uuid`, typeID).Scan(&number); err != nil {
		return "", err
	}
	_, err = tx.Exec(ctx, `INSERT INTO filament_spool_types (id, number, item_id, code, brand_id, material_id, subtype_id,
		category_id, effect_id, colour_name, rgba, extra_colours, diameter_mm, density_g_cm3, nozzle_temp_min, nozzle_temp_max,
		bed_temp_min, bed_temp_max, drying_temp_c, drying_hours, label_weight_g, insert_type_id, low_stock_pct, cost_per_kg,
		lead_time_days, safety_margin_days, tdfp_id, note)
		VALUES ($1::uuid, $2, $1::uuid, $3, $4::uuid, $5::uuid, $6::uuid, $7::uuid, $8::uuid, $9, $10, $11, $12::numeric,
		$13::numeric, $14, $15, $16, $17, $18, $19::numeric, $20, $21::uuid, $22, $27::numeric, $23, $24, $25, $26)`,
		typeID, number, code, ids["brand"], ids["material"], ids["subtype"], in.CategoryID, in.EffectID, in.ColourName, rgba,
		extra, diameterText, density, ints["nozzle_temp_min"], ints["nozzle_temp_max"], ints["bed_temp_min"],
		ints["bed_temp_max"], ints["drying_temp_c"], hours, ints["label_weight_g"], in.InsertTypeID, ints["low_stock_pct"],
		ints["lead_time_days"], ints["safety_margin_days"], ints["tdfp_id"], in.Note, cost)
	switch {
	case isCode(err, "23505"):
		return "", spoolTypeRefused("a spool type like %q already exists; choose it instead", code)
	case isCode(err, "23503"):
		return "", spoolTypeRefused("the proposed spool type names a catalog row that does not exist")
	case isCode(err, "23514"), isCode(err, "22003"):
		return "", spoolTypeRefused("the proposed spool type is out of range: %v", err)
	case err != nil:
		return "", err
	}
	// The item's mirror of the type (R-K3-12), by the K3 migration's own function.
	if _, err := tx.Exec(ctx, `SELECT filament_type_item_properties(t, t.id, $2::jsonb) FROM filament_spool_types t
		WHERE t.id = $1::uuid`, typeID, string(by)); err != nil {
		return "", err
	}
	if cost != nil {
		if err := linkPriceBook(ctx, tx, typeID); err != nil {
			return "", err
		}
	}
	return typeID, nil
}

// bookEffects maps catalog.py catalog_key of each orders/models.py FilamentEffect value to
// the value.
var bookEffects = map[string]string{"SPARKLE": "sparkle", "WOOD": "wood", "MARBLE": "marble", "GLOW": "glow",
	"MATTE": "matte", "SILK": "silk", "GALAXY": "galaxy", "RAINBOW": "rainbow", "METAL": "metal",
	"TRANSLUCENT": "translucent", "GRADIENT": "gradient", "DUALCOLOR": "dual-color", "TRICOLOR": "tri-color",
	"MULTICOLOR": "multicolor"}

// linkPriceBook is types.py _link_price_book for a new type with a cost. The price book
// row of the type's identity (its material, subtype and brand names, the #RRGGBB of its
// rgba and its alpha: orders/store.py existing_filament) takes the type's cost and keeps
// its label and look, unless a person set the row's cost (cost_source manual): that cost
// stays. With no such row, one is inserted with the type's colour name,
// alpha, first eight colour stops and effect (insert_filament, types.py _book_effect).
// The type then names the row in filament_id.
func linkPriceBook(ctx context.Context, tx pgx.Tx, typeID string) error {
	var material string
	var subtype, brand, colourName *string
	var colour, cost string
	var alpha int
	var extra, effectKeys []string
	if err := tx.QueryRow(ctx, `SELECT m.name, s.name, b.name, t.colour_name, substr(t.rgba, 1, 7),
		('x' || substr(t.rgba, 8, 2))::bit(8)::int, t.cost_per_kg::text, coalesce(t.extra_colours[1:8], '{}'),
		coalesce((SELECT array_agg(n.key ORDER BY NOT n.canonical, upper(n.name), n.name) FROM filament_effect_names n
			WHERE n.effect_id = t.effect_id), '{}')
		FROM filament_spool_types t JOIN filament_materials m ON m.id = t.material_id
		LEFT JOIN filament_subtypes s ON s.id = t.subtype_id LEFT JOIN filament_brands b ON b.id = t.brand_id
		WHERE t.id = $1::uuid`, typeID).Scan(&material, &subtype, &brand, &colourName, &colour, &alpha, &cost, &extra,
		&effectKeys); err != nil {
		return err
	}
	var target string
	err := tx.QueryRow(ctx, `SELECT id FROM filaments WHERE upper(material) = upper($1)
		AND upper(coalesce(subtype, '')) = upper(coalesce($2, '')) AND upper(coalesce(brand, '')) = upper(coalesce($3, ''))
		AND upper(colour) = upper($4) AND alpha = $5 AND archived_at IS NULL ORDER BY alpha DESC, id LIMIT 1`,
		material, subtype, brand, colour, alpha).Scan(&target)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		// FilamentInput's bounds, which a catalog name or a colour name can pass.
		for field, v := range map[string]*string{"material": &material, "subtype": subtype, "brand": brand, "colour_name": colourName} {
			if v != nil && utf8.RuneCountInString(*v) > 100 {
				return spoolTypeRefused("the price book takes a %s of at most 100 characters", field)
			}
		}
		var effect *string
		for _, key := range effectKeys {
			if v, ok := bookEffects[key]; ok {
				effect = &v
				break
			}
		}
		if err := tx.QueryRow(ctx, `INSERT INTO filaments (material, subtype, brand, colour_name, colour, cost_per_kg, alpha,
			extra_colours, effect, colour_source) VALUES ($1, $2, $3, $4, $5, $6::numeric, $7, $8, $9, 'manual') RETURNING id`,
			material, subtype, brand, colourName, colour, cost, alpha, extra, effect).Scan(&target); err != nil {
			return err
		}
	case err != nil:
		return err
	default:
		if _, err := tx.Exec(ctx, `UPDATE filaments SET cost_per_kg = $2::numeric, updated_at = now()
			WHERE id = $1 AND cost_per_kg <> $2::numeric AND cost_source = 'import'`, target, cost); err != nil {
			return err
		}
	}
	_, err = tx.Exec(ctx, `UPDATE filament_spool_types SET filament_id = $2 WHERE id = $1::uuid
		AND filament_id IS DISTINCT FROM $2`, typeID, target)
	return err
}
