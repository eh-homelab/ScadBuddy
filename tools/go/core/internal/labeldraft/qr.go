package labeldraft

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/codes"
)

// Label is what a spool's label says, as the assistant read it or a code holds it. Each
// field is nil when the label does not say.
type Label struct {
	Brand         *string  `json:"brand"`
	Material      *string  `json:"material"`
	Variant       *string  `json:"variant"`
	ColourName    *string  `json:"colour_name"`
	Rgba          *string  `json:"rgba"`
	WeightG       *float64 `json:"weight_g"`
	DiameterMM    *float64 `json:"diameter_mm"`
	NozzleTempMin *float64 `json:"nozzle_temp_min"`
	NozzleTempMax *float64 `json:"nozzle_temp_max"`
	BedTempMin    *float64 `json:"bed_temp_min"`
	BedTempMax    *float64 `json:"bed_temp_max"`
	DryingTempC   *float64 `json:"drying_temp_c"`
	DryingHours   *float64 `json:"drying_hours"`
}

// Code is one code of the label: its format when a photo gave it (nil when the caller sent
// its text), its text, and the thing it names in ScadBuddy (codes.Resolve), nil for none.
type Code struct {
	Format   *string
	Text     string
	Resolved *codes.Resolved
}

// The kinds of a code's text.
const (
	// KindScadBuddy is a code that names a ScadBuddy row (a spool label, a type code).
	KindScadBuddy = "scadbuddy"
	// KindJSON is a JSON object; its fields fill the label.
	KindJSON = "json"
	// KindURL is an http or https address, answered as it is and never fetched.
	KindURL = "url"
	// KindText is any other text.
	KindText = "text"
)

// Read is a code as the answer gives it: its kind, and for a JSON object the label fields
// it gave.
type Read struct {
	Format   *string         `json:"format"`
	Text     string          `json:"text"`
	Kind     string          `json:"kind"`
	Resolved *codes.Resolved `json:"resolved"`
	Fields   *Label          `json:"fields,omitempty"`
}

// keys are the names a code's JSON may give each label field, in the order tried: OpenSpool's
// (`type`, `color_hex`, `min_temp`, `max_temp`) and common other names.
var keys = struct {
	brand, material, variant, colourName, rgba, weight, diameter  []string
	nozzleMin, nozzleMax, bedMin, bedMax, dryingTemp, dryingHours []string
}{
	brand:       []string{"brand", "manufacturer", "vendor", "maker"},
	material:    []string{"material", "type", "filament_type", "material_type"},
	variant:     []string{"variant", "subtype", "sub_type", "finish"},
	colourName:  []string{"colour_name", "color_name", "colour", "color"},
	rgba:        []string{"rgba", "color_hex", "colour_hex", "hex", "colour", "color"},
	weight:      []string{"weight_g", "weight", "net_weight", "net_weight_g"},
	diameter:    []string{"diameter_mm", "diameter"},
	nozzleMin:   []string{"nozzle_temp_min", "min_temp", "print_temp_min", "nozzle_min_temp", "hotend_min_temp"},
	nozzleMax:   []string{"nozzle_temp_max", "max_temp", "print_temp_max", "nozzle_max_temp", "hotend_max_temp"},
	bedMin:      []string{"bed_temp_min", "bed_min_temp"},
	bedMax:      []string{"bed_temp_max", "bed_max_temp"},
	dryingTemp:  []string{"drying_temp_c", "drying_temp", "dry_temp"},
	dryingHours: []string{"drying_hours", "drying_time", "dry_time"},
}

// Classify is each code with its kind, and the fields of each JSON object.
func Classify(found []Code) []Read {
	reads := make([]Read, 0, len(found))
	for _, c := range found {
		r := Read{Format: c.Format, Text: c.Text, Resolved: c.Resolved, Kind: KindText}
		text := strings.TrimSpace(c.Text)
		switch {
		case c.Resolved != nil:
			r.Kind = KindScadBuddy
		case strings.HasPrefix(text, "{"):
			var object map[string]any
			if json.Unmarshal([]byte(text), &object) == nil {
				r.Kind, r.Fields = KindJSON, fieldsOf(object)
			}
		case strings.HasPrefix(strings.ToLower(text), "http://") || strings.HasPrefix(strings.ToLower(text), "https://"):
			r.Kind = KindURL
		}
		reads = append(reads, r)
	}
	return reads
}

// fieldsOf is the label fields a code's JSON object gives. Keys compare in any case; a
// value of another type, or a number out of its range, is none.
func fieldsOf(object map[string]any) *Label {
	lower := make(map[string]any, len(object))
	for k, v := range object {
		lower[strings.ToLower(k)] = v
	}
	text := func(names []string, hex bool) *string {
		for _, n := range names {
			s, ok := lower[n].(string)
			s = strings.TrimSpace(s)
			if !ok || s == "" || len(s) > 128 {
				continue
			}
			if (rgbaOf(s) != nil) == hex {
				return &s
			}
		}
		return nil
	}
	number := func(names []string) *float64 {
		for _, n := range names {
			switch v := lower[n].(type) {
			case float64:
				return &v
			case string:
				if f, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && !math.IsInf(f, 0) && !math.IsNaN(f) {
					return &f
				}
			}
		}
		return nil
	}
	return &Label{
		Brand: text(keys.brand, false), Material: text(keys.material, false), Variant: text(keys.variant, false),
		ColourName: text(keys.colourName, false), Rgba: text(keys.rgba, true),
		WeightG: number(keys.weight), DiameterMM: number(keys.diameter),
		NozzleTempMin: number(keys.nozzleMin), NozzleTempMax: number(keys.nozzleMax),
		BedTempMin: number(keys.bedMin), BedTempMax: number(keys.bedMax),
		DryingTempC: number(keys.dryingTemp), DryingHours: number(keys.dryingHours),
	}
}

// Merge is label with each field a code's JSON gives in its place: a code is the maker's
// data, the label's text a reading of it. The first code that gives a field wins.
func Merge(label Label, reads []Read) Label {
	for i := len(reads) - 1; i >= 0; i-- {
		f := reads[i].Fields
		if f == nil {
			continue
		}
		label.Brand = orText(f.Brand, label.Brand)
		label.Material = orText(f.Material, label.Material)
		label.Variant = orText(f.Variant, label.Variant)
		label.ColourName = orText(f.ColourName, label.ColourName)
		label.Rgba = orText(f.Rgba, label.Rgba)
		label.WeightG = orNumber(f.WeightG, label.WeightG)
		label.DiameterMM = orNumber(f.DiameterMM, label.DiameterMM)
		label.NozzleTempMin = orNumber(f.NozzleTempMin, label.NozzleTempMin)
		label.NozzleTempMax = orNumber(f.NozzleTempMax, label.NozzleTempMax)
		label.BedTempMin = orNumber(f.BedTempMin, label.BedTempMin)
		label.BedTempMax = orNumber(f.BedTempMax, label.BedTempMax)
		label.DryingTempC = orNumber(f.DryingTempC, label.DryingTempC)
		label.DryingHours = orNumber(f.DryingHours, label.DryingHours)
	}
	return label
}

func orText(first, second *string) *string {
	if first != nil {
		return first
	}
	return second
}

func orNumber(first, second *float64) *float64 {
	if first != nil {
		return first
	}
	return second
}
