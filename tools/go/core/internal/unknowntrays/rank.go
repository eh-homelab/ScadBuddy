package unknowntrays

import (
	"cmp"
	"slices"
	"strings"
	"time"
	"unicode"
)

// CandidateLimit is how many candidates a tray lists.
const CandidateLimit = 10

// Row is one unknown tray as the list reads it.
type Row struct {
	ID         string
	PrinterID  string
	Printer    string
	AmsID      int
	TrayID     int
	Material   string
	ColourRGBA *string
	RemainPct  *int
	FirstSeen  time.Time
	SeenAt     time.Time
	PlaceID    *string
	PlaceName  *string
	PlaceNo    *int
	TagRead    bool
}

// SpoolRow is one spool with its effective values (its own, else its type's).
type SpoolRow struct {
	ID           string
	Number       int
	MaterialID   *string
	Material     string
	SubtypeID    *string
	ColourName   *string
	RGBA         *string
	LabelWeightG *int
	GramsLeft    *float64
	PlaceID      *string
	PlaceName    *string
	// EmptyWeightG is the effective empty weight: what a weighing takes off the reading.
	EmptyWeightG *int
	Archived     bool
}

// Candidate is a spool the owner may pick for a tray.
type Candidate struct {
	SpoolID        string   `json:"spool_id"`
	Number         int      `json:"number"`
	Code           string   `json:"code"`
	Material       string   `json:"material"`
	ColourName     *string  `json:"colour_name"`
	RGBA           *string  `json:"rgba"`
	LabelWeightG   *int     `json:"label_weight_g"`
	GramsLeft      *float64 `json:"grams_left"`
	PlaceID        *string  `json:"place_id"`
	PlaceName      *string  `json:"place_name"`
	ColourDistance *float64 `json:"colour_distance"`
	// EmptyWeightG is the spool's effective empty weight, null when none is known (#8760): the
	// dialog adds it to the remain-percent prefill, which is then a scale reading.
	EmptyWeightG *int `json:"empty_weight_g"`
}

// catalogKey is backend filament/catalog.py catalog_key: "+" read as "PLUS", then the
// letters and digits, upper case.
func catalogKey(name string) string {
	var b strings.Builder
	for _, r := range strings.ReplaceAll(name, "+", "PLUS") {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(unicode.ToUpper(r))
		}
	}
	return b.String()
}

// SameMaterial is whether s is of the material a printer or a tag reports by name: the
// name's catalog key is a key of the spool's material (keys, as ReadKeys reads them).
func SameMaterial(material string, s SpoolRow, keys map[string]map[string]bool) bool {
	reported := catalogKey(material)
	return s.MaterialID != nil && reported != "" && keys[*s.MaterialID][reported]
}

// Rank is the tray's candidates, at most limit. An archived spool is left out. The order:
// unplaced spools first, then the spools of the tray's material, then the nearest colour
// (a spool with no colour to compare last), then the number. keys holds each material's
// catalog keys by material id. A tray that reports no material and no colour has no
// candidates (#8836): nothing ranks the spools, so a list would only be the first numbers.
func Rank(row Row, spools []SpoolRow, keys map[string]map[string]bool, limit int) []Candidate {
	if catalogKey(row.Material) == "" && row.ColourRGBA == nil {
		return []Candidate{}
	}
	ranked := RankBy(row.Material, row.ColourRGBA, spools, keys, nil, limit)
	out := make([]Candidate, 0, len(ranked))
	for _, r := range ranked {
		out = append(out, r.Candidate)
	}
	return out
}

// Lead is a tier a caller ranks before Rank's own order: a spool for which it is true comes
// first. RankBy calls it once for each spool it does not leave out.
type Lead func(SpoolRow) bool

// Ranked is one spool as RankBy orders it: its candidate, the result of each lead in the
// order they were given, and the tiers of Rank's own order it won.
type Ranked struct {
	Candidate
	Leads        []bool
	Unplaced     bool
	SameMaterial bool
}

// RankBy is Rank's order for a material as a printer or a tag reports it and a colour, with
// leads compared first, strongest first. An archived spool is left out; at most limit are
// kept.
func RankBy(material string, rgba *string, spools []SpoolRow, keys map[string]map[string]bool, leads []Lead, limit int) []Ranked {
	type ranked struct {
		spool    SpoolRow
		leads    []bool
		distance *float64
		sameKind bool
	}
	var found []ranked
	for _, s := range spools {
		if s.Archived {
			continue
		}
		same := SameMaterial(material, s, keys)
		won := make([]bool, len(leads))
		for i, lead := range leads {
			won[i] = lead(s)
		}
		found = append(found, ranked{s, won, ColourDistance(rgba, s.RGBA), same})
	}
	slices.SortStableFunc(found, func(a, b ranked) int {
		for i := range a.leads {
			if c := cmp.Compare(boolInt(!a.leads[i]), boolInt(!b.leads[i])); c != 0 {
				return c
			}
		}
		if c := cmp.Compare(boolInt(a.spool.PlaceID != nil), boolInt(b.spool.PlaceID != nil)); c != 0 {
			return c
		}
		if c := cmp.Compare(boolInt(!a.sameKind), boolInt(!b.sameKind)); c != 0 {
			return c
		}
		if c := cmp.Compare(boolInt(a.distance == nil), boolInt(b.distance == nil)); c != 0 {
			return c
		}
		if a.distance != nil && b.distance != nil {
			if c := cmp.Compare(*a.distance, *b.distance); c != 0 {
				return c
			}
		}
		return cmp.Compare(a.spool.Number, b.spool.Number)
	})
	if limit < 0 {
		limit = 0
	}
	if len(found) > limit {
		found = found[:limit]
	}
	out := make([]Ranked, 0, len(found))
	for _, f := range found {
		s := f.spool
		out = append(out, Ranked{
			Candidate: Candidate{
				SpoolID: s.ID, Number: s.Number, Code: SpoolCode(s.Number), Material: s.Material,
				ColourName: s.ColourName, RGBA: s.RGBA, LabelWeightG: s.LabelWeightG,
				GramsLeft: s.GramsLeft, PlaceID: s.PlaceID, PlaceName: s.PlaceName,
				ColourDistance: f.distance, EmptyWeightG: s.EmptyWeightG,
			},
			Leads: f.leads, Unplaced: s.PlaceID == nil, SameMaterial: f.sameKind,
		})
	}
	return out
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
