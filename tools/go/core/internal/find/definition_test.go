package find

import (
	"encoding/json"
	"testing"
)

func expect[T comparable](t *testing.T, got, want T) {
	t.Helper()
	if got != want {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestSeedsPassTheCatalog(t *testing.T) {
	for id, d := range Seeds() {
		expect(t, d.ID, id)
		if err := Check(d); err != nil {
			t.Fatalf("%s: %v", id, err)
		}
		// A definition read back from JSON is the same to the catalog: numbers and lists too.
		raw, _ := json.Marshal(d)
		var again Definition
		if err := json.Unmarshal(raw, &again); err != nil {
			t.Fatal(err)
		}
		if err := Check(again); err != nil {
			t.Fatalf("%s from JSON: %v", id, err)
		}
	}
}

func TestLoadSpoolSortsOldestPurchaseFirst(t *testing.T) {
	expect(t, Seeds()[LoadSpool].Steps.Rank.Params["default_sort"], any(SortOldestPurchase))
}

func TestOverrideMergesAndRefusesUnknown(t *testing.T) {
	seed := Seeds()[TaskScan]
	d, err := seed.With(map[string]map[string]any{"filter": {"kinds": []any{"location"}}, "search": {"min_length": 5.0}})
	if err != nil {
		t.Fatal(err)
	}
	expect(t, d.Steps.Filter.list("kinds")[0], "location")
	expect(t, d.Steps.Search.integer("min_length", 0), 5)
	expect(t, len(d.Steps.Search.list("kinds")), 4)
	expect(t, len(seed.Steps.Filter.list("kinds")), 0)
	for name, bad := range map[string]map[string]map[string]any{
		"an unknown parameter": {"filter": {"nope": 1}},
		"an unknown step":      {"nope": {}},
		"a value of no menu":   {"rank": {"default_sort": "loudest"}},
		"a kind of no source":  {"search": {"kinds": []any{"planet"}}},
		"a fraction":           {"search": {"min_length": 2.5}},
		"a number too low":     {"search": {"min_length": 0.0}},
		"a list that is none":  {"filter": {"kinds": "spool"}},
	} {
		if _, err := seed.With(bad); err == nil {
			t.Errorf("%s was taken", name)
		}
	}
}

func TestCheckRefusesWhatCannotRun(t *testing.T) {
	for name, change := range map[string]func(*Definition){
		"a handler on the wrong step": func(d *Definition) { d.Steps.Search = StepConfig{Handler: "rank.signals"} },
		"an unknown handler":          func(d *Definition) { d.Steps.Rank.Handler = "rank.magic" },
		"no resolve handler":          func(d *Definition) { d.Steps.Resolve = nil },
		"an unknown input type":       func(d *Definition) { d.Inputs[0].Type = "telepathy" },
		"a mode of no input":          func(d *Definition) { d.Mode.Default = []string{"camera2"} },
		"one input twice":             func(d *Definition) { d.Inputs = append(d.Inputs, d.Inputs[0]) },
	} {
		d := Seeds()[TaskScan]
		change(&d)
		if Check(d) == nil {
			t.Errorf("%s was taken", name)
		}
	}
}
