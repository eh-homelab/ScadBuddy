// Package settingscatalogue is area settings-catalogue (#6273): Bambu Studio's slicer
// settings, each with its label, tooltip, type, unit, range, enum values and labels, mode,
// place in the process tab (page, group, order), wiki path and scope. Bambu Studio compiles
// these definitions into its binary, so Generate reads them from its source at the release
// tag the Dockerfile pins (BAMBU_STUDIO_VERSION); settings-catalogue.json is that output,
// committed and embedded, and the package's tests regenerate it from testdata/ and refuse a
// difference. Python has no handler at this path: without the area it answers 404 with no
// reason.
package settingscatalogue

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// Area names the route.
	Area = "settings-catalogue"
	path = "/api/v1/print/settings-catalogue"
	// QueryMax is the longest q, in characters.
	QueryMax = 200
	// LimitDefault and LimitMax bound one answer.
	LimitDefault = 100
	LimitMax     = 2000
)

// The scopes. A process key (Preset.cpp s_Preset_print_options) is object, region or print;
// filament and machine are the filament's and the printer's keys.
const (
	ScopePrint    = "print"
	ScopeObject   = "object"
	ScopeRegion   = "region"
	ScopeFilament = "filament"
	ScopeMachine  = "machine"
	// ScopeProcess is the query's name for print, object and region together.
	ScopeProcess = "process"
)

// Setting is one Bambu Studio option. Unit is its sidetext; Page, Group, Order and Wiki are
// its place in TabPrint::build (nil for a key that tab does not show); Scope is nil for a
// key no preset lists.
type Setting struct {
	Key        string   `json:"key"`
	Label      string   `json:"label"`
	Tooltip    string   `json:"tooltip"`
	Type       string   `json:"type"`
	Unit       *string  `json:"unit"`
	Min        *float64 `json:"min"`
	Max        *float64 `json:"max"`
	EnumValues []string `json:"enum_values"`
	EnumLabels []string `json:"enum_labels"`
	Mode       string   `json:"mode"`
	Page       *string  `json:"page"`
	Group      *string  `json:"group"`
	Order      *int     `json:"order"`
	Wiki       *string  `json:"wiki"`
	Scope      *string  `json:"scope"`

	fullLabel string
}

// Catalogue is every option of one Bambu Studio release, by key.
type Catalogue struct {
	Version  string    `json:"version"`
	Source   string    `json:"source"`
	Settings []Setting `json:"settings"`
}

// Encode is the catalogue as settings-catalogue.json holds it.
func (c Catalogue) Encode() ([]byte, error) {
	var b strings.Builder
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(c); err != nil {
		return nil, err
	}
	return []byte(b.String()), nil
}

//go:embed settings-catalogue.json
var embedded []byte

var load = sync.OnceValues(func() (*Catalogue, error) {
	var c Catalogue
	if err := json.Unmarshal(embedded, &c); err != nil {
		return nil, fmt.Errorf("settings-catalogue.json: %w", err)
	}
	return &c, nil
})

// Load is the embedded catalogue.
func Load() (*Catalogue, error) { return load() }

// Get is the setting with this key.
func (c *Catalogue) Get(key string) (Setting, bool) {
	i, found := slices.BinarySearchFunc(c.Settings, key, func(s Setting, k string) int { return strings.Compare(s.Key, k) })
	if !found {
		return Setting{}, false
	}
	return c.Settings[i], true
}

// Search answers the settings that match, best first. Every word of q must be in the key,
// the label, the page, the group or the tooltip (case ignored); an empty q matches every
// setting. section matches the page or the group, whole and case ignored; scope is one scope,
// ScopeProcess, or empty for all. A key equal to q comes first, then keys and labels that
// hold q whole, then the rest; then the tab's order, then the key.
func (c *Catalogue) Search(q, section, scope string) []Setting {
	q = strings.ToLower(strings.TrimSpace(q))
	words := strings.Fields(q)
	type hit struct {
		s    Setting
		rank int
	}
	var hits []hit
	for _, s := range c.Settings {
		if !inScope(s, scope) || !inSection(s, section) {
			continue
		}
		key, label := strings.ToLower(s.Key), strings.ToLower(s.Label)
		text := strings.Join([]string{key, label, strings.ToLower(deref(s.Page)), strings.ToLower(deref(s.Group)),
			strings.ToLower(s.Tooltip)}, "\n")
		if !all(words, func(w string) bool { return strings.Contains(text, w) }) {
			continue
		}
		rank := 3
		switch {
		case q == "":
		case key == q || key == strings.ReplaceAll(q, " ", "_"):
			rank = 0
		case strings.Contains(key, strings.ReplaceAll(q, " ", "_")):
			rank = 1
		case strings.Contains(label, q):
			rank = 2
		}
		hits = append(hits, hit{s, rank})
	}
	slices.SortStableFunc(hits, func(a, b hit) int {
		if a.rank != b.rank {
			return a.rank - b.rank
		}
		ao, bo := math.MaxInt, math.MaxInt
		if a.s.Order != nil {
			ao = *a.s.Order
		}
		if b.s.Order != nil {
			bo = *b.s.Order
		}
		if ao != bo {
			if ao < bo {
				return -1
			}
			return 1
		}
		return strings.Compare(a.s.Key, b.s.Key)
	})
	out := make([]Setting, len(hits))
	for i, h := range hits {
		out[i] = h.s
	}
	return out
}

func all(words []string, ok func(string) bool) bool {
	for _, w := range words {
		if !ok(w) {
			return false
		}
	}
	return true
}

func inScope(s Setting, scope string) bool {
	switch scope {
	case "":
		return true
	case ScopeProcess:
		v := deref(s.Scope)
		return v == ScopePrint || v == ScopeObject || v == ScopeRegion
	}
	return deref(s.Scope) == scope
}

func inSection(s Setting, section string) bool {
	if section == "" {
		return true
	}
	return strings.EqualFold(deref(s.Page), section) || strings.EqualFold(deref(s.Group), section)
}

// CheckValue says what is wrong with value for key, as a warning, or "" when nothing is: an
// unknown key, a value of another type, one outside the range, or an enum value the option
// does not list. It never refuses: the slicer judges every value (#2998). value is a JSON
// value (bool, float64, string, or a list of them for a list option), as a request decodes it.
func (c *Catalogue) CheckValue(key string, value any) string {
	s, ok := c.Get(key)
	if !ok {
		return fmt.Sprintf("unknown key %q: Bambu Studio %s defines no such option; it is written as given", key, c.Version)
	}
	elem, list := listOf[s.Type]
	if !list {
		elem = s.Type
	}
	values := []any{value}
	if items, ok := value.([]any); ok && list {
		values = items
	} else if text, ok := value.(string); ok && list && strings.Contains(text, ",") && elem != "string" && elem != "point" {
		values = nil
		for _, part := range strings.Split(text, ",") {
			values = append(values, strings.TrimSpace(part))
		}
	}
	for _, v := range values {
		if warning := s.checkOne(elem, v); warning != "" {
			return fmt.Sprintf("%s: %s", key, warning)
		}
	}
	return ""
}

// listOf is a list type's item type. A list value is a JSON list, or a string of items
// joined by commas, as Bambu Studio writes most lists in a 3MF's config.
var listOf = map[string]string{
	"bools": "bool", "ints": "int", "floats": "float", "percents": "percent", "strings": "string",
	"enums": "enum", "floats_or_percents": "float_or_percent", "points": "point",
}

func (s Setting) checkOne(elem string, v any) string {
	switch elem {
	case "bool":
		switch x := v.(type) {
		case bool:
			return ""
		case float64:
			if x == 0 || x == 1 {
				return ""
			}
		case string:
			if x == "0" || x == "1" || x == "true" || x == "false" {
				return ""
			}
		}
		return fmt.Sprintf("%v is not a bool (true, false, 1 or 0)", v)
	case "int", "float", "percent", "float_or_percent":
		n, percent, ok := numeric(v)
		if !ok {
			return fmt.Sprintf("%v is not a number", v)
		}
		if percent && elem != "percent" && elem != "float_or_percent" {
			return fmt.Sprintf("%v is a percentage; this option takes a plain number", v)
		}
		if elem == "int" && n != math.Trunc(n) {
			return fmt.Sprintf("%v is not a whole number", v)
		}
		if percent && elem == "float_or_percent" {
			return "" // the range is in mm; a percentage of a width has none here
		}
		if s.Min != nil && n < *s.Min {
			return fmt.Sprintf("%v is below the minimum %v", v, *s.Min)
		}
		if s.Max != nil && n > *s.Max {
			return fmt.Sprintf("%v is above the maximum %v", v, *s.Max)
		}
	case "enum":
		text, ok := v.(string)
		if !ok || !slices.Contains(s.EnumValues, text) {
			return fmt.Sprintf("%v is not one of %s", v, strings.Join(s.EnumValues, ", "))
		}
	case "string":
		if _, ok := v.(string); !ok {
			return fmt.Sprintf("%v is not a string", v)
		}
	}
	return ""
}

// numeric reads a JSON number, or a string of one with an optional % sign.
func numeric(v any) (float64, bool, bool) {
	switch x := v.(type) {
	case float64:
		return x, false, true
	case string:
		text, percent := strings.CutSuffix(strings.TrimSpace(x), "%")
		n, err := strconv.ParseFloat(text, 64)
		return n, percent, err == nil
	}
	return 0, false, false
}

// PublicAreas is the area's route, for core's router.
func PublicAreas(_ *pgxpool.Pool, _ *seal.Keys) map[string][]auth.Public {
	return map[string][]auth.Public{Area: {{
		Pattern: "GET " + path,
		Route:   auth.Route{Class: "api", Template: path},
		Handler: crud.Serve(answer, 0),
	}}}
}

// Answer is one search: the release, how many settings matched, and the first limit of them.
type Answer struct {
	Version string    `json:"version"`
	Source  string    `json:"source"`
	Total   int       `json:"total"`
	Items   []Setting `json:"items"`
}

var scopes = []string{ScopePrint, ScopeObject, ScopeRegion, ScopeFilament, ScopeMachine, ScopeProcess}

func answer(r *http.Request) (any, error) {
	query := r.URL.Query()
	q, section, scope := query.Get("q"), query.Get("section"), query.Get("scope")
	issues := []httpx.Issue{}
	if len([]rune(q)) > QueryMax {
		issues = append(issues, httpx.Issue{Loc: []string{"query", "q"}, Msg: fmt.Sprintf("q is at most %d characters", QueryMax)})
	}
	if scope != "" && !slices.Contains(scopes, scope) {
		issues = append(issues, httpx.Issue{Loc: []string{"query", "scope"}, Msg: "scope is one of " + strings.Join(scopes, ", ")})
	}
	limit := LimitDefault
	if text := query.Get("limit"); text != "" {
		n, err := strconv.Atoi(text)
		if err != nil || n < 1 || n > LimitMax {
			issues = append(issues, httpx.Issue{Loc: []string{"query", "limit"}, Msg: fmt.Sprintf("limit is 1 to %d", LimitMax)})
		}
		limit = n
	}
	if len(issues) > 0 {
		return nil, httpx.Invalid(issues...)
	}
	c, err := Load()
	if err != nil {
		return nil, err
	}
	hits := c.Search(q, section, scope)
	return Answer{Version: c.Version, Source: c.Source, Total: len(hits), Items: hits[:min(limit, len(hits))]}, nil
}
