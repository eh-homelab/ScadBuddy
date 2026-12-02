// Package labeldraft is a spool draft from what a spool's label says (#8069): the brand,
// material, variant, colour, weight, diameter and temperatures, as the assistant read them
// from a photo, and the codes on the label. A code's JSON fills the label, and a ScadBuddy
// code names its row. Each name is matched to the filament catalog with a fuzzy match
// (match.go), and a spool type of the matched material, brand and subtype is found by its
// colour. The draft is in SpoolCreate's shape, for the person to confirm: nothing here
// writes a spool. Area scan serves it (scan/label.go).
package labeldraft

import (
	"context"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/codes"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/unknowntrays"
)

// nilScope is filament/catalog.py NIL: a subtype key for every material.
const nilScope = "00000000-0000-0000-0000-000000000000"

// closeColour is the CIEDE2000 distance up to which a type's colour is the label's: a
// smaller step than unknowntrays' tray match, since a label prints the maker's own colour.
const closeColour = 5.0

// keySQL is filament/catalog.py `key_sql` of column.
func keySQL(column string) string {
	return fmt.Sprintf(`upper(regexp_replace(replace(%s, '+', 'PLUS'), '[^[:alnum:]]', '', 'g'))`, column)
}

// Type is a spool type a draft may name, with the values a spool of it takes.
type Type struct {
	ID, Code, ColourName, Rgba string
	MaterialID                 string
	BrandID, SubtypeID         *string
	LabelWeightG               int
	DiameterMM                 float64
	NozzleTempMin              *int
	NozzleTempMax              *int
	BedTempMin                 *int
	BedTempMax                 *int
	DryingTempC                *int
	DryingHours                *float64
}

// Colour is a row of the colour catalog.
type Colour struct {
	ID, Name, Rgba string
}

// Catalog is what a draft is matched against.
type Catalog struct {
	Materials, Brands, Subtypes []Name
	Types                       []Type
	Colours                     []Colour
}

// Draft is a new spool in SpoolCreate's shape. With a type it names the type and only the
// label's values that differ from the type's; else the material, brand and subtype and
// each value the label gave.
type Draft struct {
	TypeID        *string  `json:"type_id,omitempty"`
	MaterialID    *string  `json:"material_id,omitempty"`
	BrandID       *string  `json:"brand_id,omitempty"`
	SubtypeID     *string  `json:"subtype_id,omitempty"`
	ColourName    *string  `json:"colour_name,omitempty"`
	Rgba          *string  `json:"rgba,omitempty"`
	DiameterMM    *float64 `json:"diameter_mm,omitempty"`
	NozzleTempMin *int     `json:"nozzle_temp_min,omitempty"`
	NozzleTempMax *int     `json:"nozzle_temp_max,omitempty"`
	BedTempMin    *int     `json:"bed_temp_min,omitempty"`
	BedTempMax    *int     `json:"bed_temp_max,omitempty"`
	DryingTempC   *int     `json:"drying_temp_c,omitempty"`
	DryingHours   *float64 `json:"drying_hours,omitempty"`
	LabelWeightG  *int     `json:"label_weight_g,omitempty"`
}

// Matches are how each text of the label matched; nil for a text the label did not give.
type Matches struct {
	Material *Match `json:"material"`
	Brand    *Match `json:"brand"`
	Subtype  *Match `json:"subtype"`
	Colour   *Match `json:"colour"`
	Type     *Match `json:"type"`
}

// Answer is the draft and how it was made.
type Answer struct {
	// Draft is nil when no material or type matched: a spool needs one.
	Draft *Draft `json:"draft"`
	// Existing is the spool a code names: the label is a ScadBuddy spool's already.
	Existing *codes.Resolved `json:"existing"`
	// Label is what the draft was made from: the label's fields, a code's JSON in their place.
	Label   Label   `json:"label"`
	Matches Matches `json:"matches"`
	Codes   []Read  `json:"codes"`
	// Unmatched are the label's texts that matched no catalog row.
	Unmatched []string `json:"unmatched"`
}

// Load is the catalog, its rows not archived. The colours are loaded only when the label
// names one: of the brand the label's brand matches (by the maker's key), else of every maker.
func Load(ctx context.Context, q Querier, label Label) (Catalog, error) {
	var c Catalog
	var err error
	if c.Materials, err = names(ctx, q, `SELECT n.material_id::text, m.name, n.key, '' FROM filament_material_names n
 JOIN filament_materials m ON m.id = n.material_id WHERE m.archived_at IS NULL`); err != nil {
		return c, err
	}
	if c.Brands, err = names(ctx, q, `SELECT n.brand_id::text, b.name, n.key, '' FROM filament_brand_names n
 JOIN filament_brands b ON b.id = n.brand_id WHERE b.archived_at IS NULL`); err != nil {
		return c, err
	}
	if c.Subtypes, err = names(ctx, q, `SELECT n.subtype_id::text, s.name, n.key, n.material_scope::text FROM filament_subtype_names n
 JOIN filament_subtypes s ON s.id = n.subtype_id WHERE s.archived_at IS NULL`); err != nil {
		return c, err
	}
	if c.Types, err = types(ctx, q); err != nil {
		return c, err
	}
	if label.ColourName == nil || strings.TrimSpace(*label.ColourName) == "" {
		return c, nil
	}
	var makers []string
	if label.Brand != nil {
		if m := match(*label.Brand, c.Brands, true); m != nil && m.ID != nil {
			for _, n := range c.Brands {
				if n.ID == *m.ID {
					makers = append(makers, n.Key)
				}
			}
		}
	}
	c.Colours, err = colours(ctx, q, makers)
	return c, err
}

// Querier is what Load reads with: a pool, a connection or a transaction.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

func names(ctx context.Context, q Querier, sql string) ([]Name, error) {
	rows, err := q.Query(ctx, sql)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Name, error) {
		var n Name
		err := row.Scan(&n.ID, &n.Name, &n.Key, &n.Scope)
		return n, err
	})
}

func types(ctx context.Context, q Querier) ([]Type, error) {
	rows, err := q.Query(ctx, `SELECT id::text, code, coalesce(colour_name, ''), rgba, material_id::text,
 brand_id::text, subtype_id::text, label_weight_g, diameter_mm::float8, nozzle_temp_min, nozzle_temp_max,
 bed_temp_min, bed_temp_max, drying_temp_c, drying_hours::float8
 FROM filament_spool_types WHERE archived_at IS NULL`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Type, error) {
		var t Type
		err := row.Scan(&t.ID, &t.Code, &t.ColourName, &t.Rgba, &t.MaterialID, &t.BrandID, &t.SubtypeID,
			&t.LabelWeightG, &t.DiameterMM, &t.NozzleTempMin, &t.NozzleTempMax, &t.BedTempMin, &t.BedTempMax,
			&t.DryingTempC, &t.DryingHours)
		return t, err
	})
}

func colours(ctx context.Context, q Querier, makers []string) ([]Colour, error) {
	sql := `SELECT id::text, name, rgba FROM filament_colours WHERE archived_at IS NULL`
	var args []any
	if len(makers) > 0 {
		sql += ` AND ` + keySQL("coalesce(manufacturer, '')") + ` = ANY($1)`
		args = append(args, makers)
	}
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Colour, error) {
		var c Colour
		err := row.Scan(&c.ID, &c.Name, &c.Rgba)
		return c, err
	})
}

// Build is the draft of label and its codes, matched against c.
func Build(c Catalog, label Label, reads []Read) Answer {
	a := Answer{Label: label, Codes: reads, Unmatched: []string{}}
	if a.Codes == nil {
		a.Codes = []Read{}
	}
	var codeType *string
	for _, r := range reads {
		switch {
		case r.Resolved == nil:
		case r.Resolved.Kind == "spool" && a.Existing == nil:
			a.Existing = r.Resolved
		case r.Resolved.Kind == "spool_type" && !r.Resolved.Archived && codeType == nil:
			codeType = &r.Resolved.ID
		}
	}
	unmatched := func(field string, m *Match) {
		if m != nil && m.ID == nil {
			a.Unmatched = append(a.Unmatched, field)
		}
	}

	a.Matches.Material = match(text(label.Material), c.Materials, false)
	unmatched("material", a.Matches.Material)
	a.Matches.Brand = match(text(label.Brand), c.Brands, true)
	unmatched("brand", a.Matches.Brand)
	material, brand := idOf(a.Matches.Material), idOf(a.Matches.Brand)

	// The variant, else the material's words that did not match it ("Silk" of "Silk PLA").
	variant := text(label.Variant)
	if variant == "" && a.Matches.Material != nil && a.Matches.Material.ID != nil {
		variant = a.Matches.Material.rest
	}
	scopes := []string{nilScope}
	if material != nil {
		scopes = append(scopes, *material)
	}
	var subtypes []Name
	for _, n := range c.Subtypes {
		for _, s := range scopes {
			if n.Scope == s {
				subtypes = append(subtypes, n)
			}
		}
	}
	a.Matches.Subtype = match(variant, subtypes, false)
	if label.Variant != nil {
		unmatched("variant", a.Matches.Subtype)
	}
	subtype := idOf(a.Matches.Subtype)

	rgba := rgbaOf(text(label.Rgba))
	colourName := clip(text(label.ColourName))
	if colourName != "" {
		names := make([]Name, len(c.Colours))
		for i, row := range c.Colours {
			names[i] = Name{ID: row.ID, Name: row.Name, Key: Key(row.Name)}
		}
		a.Matches.Colour = match(colourName, names, false)
		unmatched("colour_name", a.Matches.Colour)
		if m := a.Matches.Colour; m != nil && m.ID != nil {
			colourName = *m.Name
			if rgba == nil {
				for _, row := range c.Colours {
					if row.ID == *m.ID {
						rgba = rgbaOf(row.Rgba)
					}
				}
			}
		}
	}

	t := pickType(c.Types, codeType, material, brand, subtype, colourName, rgba, label.WeightG)
	if t != nil {
		a.Matches.Type = t.match
	}
	switch {
	case t != nil:
		d := &Draft{TypeID: &t.row.ID}
		if colourName != "" && Key(colourName) != Key(t.row.ColourName) {
			d.ColourName = &colourName
		}
		if rgba != nil && *rgba != strings.ToUpper(t.row.Rgba) {
			d.Rgba = rgba
		}
		if w := weight(label.WeightG); w != nil && *w != t.row.LabelWeightG {
			d.LabelWeightG = w
		}
		if mm := diameter(label.DiameterMM); mm != nil && *mm != t.row.DiameterMM {
			d.DiameterMM = mm
		}
		d.NozzleTempMin, d.NozzleTempMax = pair(label.NozzleTempMin, label.NozzleTempMax)
		d.NozzleTempMin, d.NozzleTempMax = unlessSame(d.NozzleTempMin, t.row.NozzleTempMin), unlessSame(d.NozzleTempMax, t.row.NozzleTempMax)
		d.BedTempMin, d.BedTempMax = pair(label.BedTempMin, label.BedTempMax)
		d.BedTempMin, d.BedTempMax = unlessSame(d.BedTempMin, t.row.BedTempMin), unlessSame(d.BedTempMax, t.row.BedTempMax)
		d.DryingTempC = unlessSame(temp(label.DryingTempC), t.row.DryingTempC)
		if h := hours(label.DryingHours); h != nil && (t.row.DryingHours == nil || *h != *t.row.DryingHours) {
			d.DryingHours = h
		}
		a.Draft = d
	case material != nil:
		d := &Draft{MaterialID: material, BrandID: brand, SubtypeID: subtype, Rgba: rgba}
		if colourName != "" {
			d.ColourName = &colourName
		}
		d.LabelWeightG, d.DiameterMM = weight(label.WeightG), diameter(label.DiameterMM)
		d.NozzleTempMin, d.NozzleTempMax = pair(label.NozzleTempMin, label.NozzleTempMax)
		d.BedTempMin, d.BedTempMax = pair(label.BedTempMin, label.BedTempMax)
		d.DryingTempC, d.DryingHours = temp(label.DryingTempC), hours(label.DryingHours)
		a.Draft = d
	}
	return a
}

// picked is the type a draft names and how it matched.
type picked struct {
	row   Type
	match *Match
}

// pickType is the type a code names, else the best type of the material (and of the brand
// and subtype, when they matched) whose colour name matches or whose colour is within
// closeColour of rgba. Ties go to the label's weight, then the closer name, then the
// closer colour, each closer as shown (rounded as the match's score is). Types that still tie are the match's others (at most othersMax), and the
// match is then not exact: the person chooses.
func pickType(all []Type, codeType, material, brand, subtype *string, colourName string, rgba *string, weightG *float64) *picked {
	if codeType != nil {
		for _, t := range all {
			if t.ID == *codeType {
				name := typeName(t)
				return &picked{row: t, match: &Match{Text: t.Code, ID: &t.ID, Name: &name, Score: 1, Exact: true, Others: []Choice{}}}
			}
		}
	}
	if material == nil || (colourName == "" && rgba == nil) {
		return nil
	}
	w := weight(weightG)
	type scored struct {
		t          Type
		name, dist float64
		weighs     bool
	}
	better := func(a, b scored) bool {
		if a.weighs != b.weighs {
			return a.weighs
		}
		if an, bn := shown(a.name), shown(b.name); an != bn {
			return an > bn
		}
		return shown(1-a.dist/100) > shown(1-b.dist/100)
	}
	var found []scored
	for _, t := range all {
		if t.MaterialID != *material || !same(brand, t.BrandID) || !same(subtype, t.SubtypeID) {
			continue
		}
		s := scored{t: t, dist: math.Inf(1), weighs: w != nil && *w == t.LabelWeightG}
		if colourName != "" && t.ColourName != "" {
			s.name = similar(Key(colourName), Key(t.ColourName), false)
		}
		rowRgba := t.Rgba
		if d := unknowntrays.ColourDistance(rgba, &rowRgba); d != nil {
			s.dist = *d
		}
		if s.name < matchAt && s.dist > closeColour {
			continue
		}
		found = append(found, s)
	}
	if len(found) == 0 {
		return nil
	}
	// The catalog's order is not fixed: types that tie go by their name, then their id.
	sort.SliceStable(found, func(i, j int) bool {
		a, b := found[i], found[j]
		if better(a, b) || better(b, a) {
			return better(a, b)
		}
		if an, bn := typeName(a.t), typeName(b.t); an != bn {
			return an < bn
		}
		return a.t.ID < b.t.ID
	})
	best := found[0]
	text := colourName
	if text == "" {
		text = *rgba
	}
	scoreOf := func(s scored) float64 { return round(max(s.name, 1-s.dist/100)) }
	// The types that tie with the best are the others: the label does not say which it is.
	others := []Choice{}
	for _, s := range found[1:] {
		if better(best, s) || len(others) == othersMax {
			break
		}
		others = append(others, Choice{ID: s.t.ID, Name: typeName(s.t), Score: scoreOf(s)})
	}
	name := typeName(best.t)
	return &picked{row: best.t, match: &Match{Text: text, ID: &best.t.ID, Name: &name, Score: scoreOf(best),
		Exact: best.name == 1 && len(others) == 0, Others: others}}
}

// shown is a score as the person sees it, rounded as the match's score is. Types tie when their
// shown scores are equal. A colour's score is 1 - distance/100, so its distance is compared on
// that scale. No colour to compare (an infinite distance) stays as it is.
func shown(v float64) float64 {
	if math.IsInf(v, 0) {
		return v
	}
	return round(v)
}

// same says whether a matched id (nil: none matched) allows a type's id.
func same(matched, row *string) bool {
	return matched == nil || (row != nil && *row == *matched)
}

// typeName is a type's code and colour name, as codes/resolve.py NAME_SQL gives it.
func typeName(t Type) string {
	return strings.TrimSpace(t.Code + " " + t.ColourName)
}

func idOf(m *Match) *string {
	if m == nil {
		return nil
	}
	return m.ID
}

func text(s *string) string {
	if s == nil {
		return ""
	}
	return strings.TrimSpace(*s)
}

// clip is s cut to the 128 characters a spool's text takes.
func clip(s string) string {
	r := []rune(s)
	if len(r) > 128 {
		return string(r[:128])
	}
	return s
}

var hexPattern = regexp.MustCompile(`^(?:#|0[xX])?([0-9A-Fa-f]{6})([0-9A-Fa-f]{2})?$`)

// rgbaOf is a colour as a spool takes it, #RRGGBBAA in upper case: from #RRGGBB, RRGGBB,
// 0xRRGGBB or the same with alpha. Nil for any other text.
func rgbaOf(s string) *string {
	m := hexPattern.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil {
		return nil
	}
	alpha := m[2]
	if alpha == "" {
		alpha = "FF"
	}
	v := "#" + strings.ToUpper(m[1]+alpha)
	return &v
}

// weight is a label weight a spool takes: whole grams, more than 0 and at most 100,000.
func weight(v *float64) *int {
	if v == nil {
		return nil
	}
	g := int(math.Round(*v))
	if g <= 0 || g > 100_000 {
		return nil
	}
	return &g
}

// diameter is a diameter a spool takes (more than 0 and less than 100 mm), to 0.01 mm.
func diameter(v *float64) *float64 {
	if v == nil {
		return nil
	}
	mm := math.Round(*v*100) / 100
	if !(mm > 0 && mm < 100) {
		return nil
	}
	return &mm
}

// temp is a temperature a spool takes (up to 1000 °C); 0 is none, as on a Bambu tag.
func temp(v *float64) *int {
	if v == nil {
		return nil
	}
	c := int(math.Round(*v))
	if c <= 0 || c > 1000 {
		return nil
	}
	return &c
}

// pair is a low and a high temperature; both none when the low is above the high.
func pair(lo, hi *float64) (*int, *int) {
	l, h := temp(lo), temp(hi)
	if l != nil && h != nil && *l > *h {
		return nil, nil
	}
	return l, h
}

// hours is a drying time a spool takes (more than 0 and less than 1000), to 0.01 hour.
func hours(v *float64) *float64 {
	if v == nil {
		return nil
	}
	h := math.Round(*v*100) / 100
	if !(h > 0 && h < 1000) {
		return nil
	}
	return &h
}

// unlessSame is v, or nil when the type has the same value.
func unlessSame(v, typed *int) *int {
	if v != nil && typed != nil && *v == *typed {
		return nil
	}
	return v
}
