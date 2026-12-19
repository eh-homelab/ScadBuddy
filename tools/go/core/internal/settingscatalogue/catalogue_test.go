package settingscatalogue

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func catalogue(t *testing.T) *Catalogue {
	t.Helper()
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func setting(t *testing.T, key string) Setting {
	t.Helper()
	s, ok := catalogue(t).Get(key)
	if !ok {
		t.Fatalf("no %s", key)
	}
	return s
}

// #6273 acceptance, checked against the source at v02.09.02.62 (PrintConfig.cpp and Tab.cpp).
func TestPrintSequence(t *testing.T) {
	s := setting(t, "print_sequence")
	if s.Type != "enum" || !slices.Equal(s.EnumValues, []string{"by layer", "by object"}) || s.Mode != "simple" {
		t.Fatalf("%+v", s)
	}
	if !slices.Equal(s.EnumLabels, []string{"By layer", "By object"}) || s.Label != "Print sequence" || deref(s.Scope) != ScopePrint {
		t.Fatalf("%+v", s)
	}
}

func TestNoSparseLayers(t *testing.T) {
	s := setting(t, "wipe_tower_no_sparse_layers")
	if deref(s.Page) != "Others" || deref(s.Group) != "Prime tower" || deref(s.Wiki) != "parameter/prime-tower" {
		t.Fatalf("%+v", s)
	}
	if s.Mode != "develop" || s.Type != "bool" {
		t.Fatalf("%+v", s)
	}
}

func TestScopes(t *testing.T) {
	for key, want := range map[string]string{
		"wall_loops":          ScopeRegion,
		"enable_prime_tower":  ScopePrint,
		"layer_height":        ScopeObject,
		"nozzle_temperature":  ScopeFilament,
		"machine_max_speed_x": ScopeMachine,
		"nozzle_diameter":     ScopeMachine,
	} {
		if got := deref(setting(t, key).Scope); got != want {
			t.Errorf("%s: scope %q, want %q", key, got, want)
		}
	}
}

func TestFields(t *testing.T) {
	w := setting(t, "wall_loops")
	if w.Type != "int" || w.Min == nil || *w.Min != 0 || w.Max == nil || *w.Max != 1000 || w.Label != "Wall loops" {
		t.Errorf("wall_loops: %+v", w)
	}
	if l := setting(t, "layer_height"); deref(l.Unit) != "mm" || l.Order == nil || *l.Order != 0 || deref(l.Page) != "Quality" {
		t.Errorf("layer_height: %+v", l)
	}
	// A constant of init_fff_params (max_temp) and a copy from another definition.
	if n := setting(t, "nozzle_temperature"); n.Max == nil || *n.Max != 360 || deref(n.Unit) != "°C" {
		t.Errorf("nozzle_temperature: %+v", n)
	}
	if a := setting(t, "sparse_infill_anchor_max"); a.Unit == nil || a.Mode != setting(t, "sparse_infill_anchor").Mode {
		t.Errorf("sparse_infill_anchor_max: %+v", a)
	}
	// A filament override is the extruder option's copy, with the loop's own mode and label.
	if f := setting(t, "filament_retract_length_toolchange"); f.Label != "Filament switch retraction length" || f.Mode != "simple" || f.Type != "floats" {
		t.Errorf("filament_retract_length_toolchange: %+v", f)
	}
	if f := setting(t, "filament_wipe"); f.Mode != "advanced" || f.Type != "bools" {
		t.Errorf("filament_wipe: %+v", f)
	}
}

func TestCheckValueWarnsNeverRefuses(t *testing.T) {
	c := catalogue(t)
	for _, tc := range []struct {
		key   string
		value any
		want  string
	}{
		{"wall_loops", float64(3), ""},
		{"wall_loops", float64(-3), "below the minimum"},
		{"wall_loops", 2.5, "not a whole number"},
		{"wall_loops", "x", "not a number"},
		{"wall_loops", "3%", "a percentage"},
		{"print_sequence", "by object", ""},
		{"print_sequence", "sideways", "not one of by layer, by object"},
		{"enable_prime_tower", true, ""},
		{"enable_prime_tower", "1", ""},
		{"enable_prime_tower", "maybe", "not a bool"},
		{"sparse_infill_density", "15%", ""},
		{"sparse_infill_anchor", "400%", ""},
		{"nozzle_temperature", []any{float64(220), float64(400)}, "above the maximum"},
		{"nozzle_temperature", "220,230", ""},
		{"no_such_key", float64(1), `unknown key "no_such_key"`},
	} {
		got := c.CheckValue(tc.key, tc.value)
		if (tc.want == "") != (got == "") || !strings.Contains(got, tc.want) {
			t.Errorf("%s=%v: %q, want %q", tc.key, tc.value, got, tc.want)
		}
	}
}

func TestSearch(t *testing.T) {
	c := catalogue(t)
	hits := c.Search("wall loops", "", "")
	if len(hits) == 0 || hits[0].Key != "wall_loops" {
		t.Fatalf("first hit %v", hits)
	}
	for _, s := range c.Search("", "prime tower", ScopeProcess) {
		if deref(s.Group) != "Prime tower" {
			t.Fatalf("%s in group %v", s.Key, deref(s.Group))
		}
	}
	if got := c.Search("", "Others", ""); len(got) < 2 || *got[0].Order > *got[1].Order {
		t.Fatalf("a section is in the tab's order: %v", got)
	}
	if got := c.Search("", "", ScopeFilament); slices.ContainsFunc(got, func(s Setting) bool { return deref(s.Scope) != ScopeFilament }) {
		t.Fatal("scope filament answered another scope")
	}
}

func get(t *testing.T, query string) (int, map[string]any) {
	t.Helper()
	h := PublicAreas(nil, nil)[Area][0].Handler
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path+"?"+query, nil))
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("%s: %v", rec.Body.String(), err)
	}
	return rec.Code, body
}

func TestRoute(t *testing.T) {
	code, body := get(t, "q=print_sequence&scope=process&section=Others&limit=1")
	if code != http.StatusOK {
		t.Fatalf("%d %v", code, body)
	}
	items := body["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["key"] != "print_sequence" || body["version"] != catalogue(t).Version {
		t.Fatalf("%v", body)
	}
	if code, body := get(t, ""); code != http.StatusOK || len(body["items"].([]any)) != LimitDefault ||
		int(body["total"].(float64)) != len(catalogue(t).Settings) {
		t.Fatalf("%d total %v", code, body["total"])
	}
	for _, q := range []string{"scope=everything", "limit=0", "limit=x", "q=" + strings.Repeat("a", QueryMax+1)} {
		if code, _ := get(t, q); code != http.StatusUnprocessableEntity {
			t.Errorf("%s: %d", q, code)
		}
	}
}
