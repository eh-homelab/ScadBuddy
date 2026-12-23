// Package find is the finder (#9505, design
// docs/superpowers/specs/2026-12-02-finder-design.md): one pipeline that turns codes, tag
// UIDs, photos and typed text into grouped, ranked hits that say why they matched. A
// definition is data: it names a handler and its parameters for each step, as the inventory
// platform's kinds do (internal/inventory/handlers). The clients collect inputs and draw the
// reply; no client knows what a spool is.
//
// Area find serves the person route POST /api/v1/find. Area devices runs the same Runner for
// POST /api/v1/devices/find and for the phone's task scan.
//
// The finder reads only: no handler writes a row or a tag.
package find

import (
	"fmt"
	"maps"
	"slices"
)

// Step is one thing the pipeline does with what a client sends.
type Step string

// The pipeline's steps.
const (
	Decode  Step = "decode"
	Resolve Step = "resolve"
	Search  Step = "search"
	Filter  Step = "filter"
	Rank    Step = "rank"
	Present Step = "present"
	GroupBy Step = "group"
	Accept  Step = "accept"
)

// StepOrder is the steps in the order Run takes them.
var StepOrder = []Step{Decode, Resolve, Search, Filter, Rank, GroupBy, Present, Accept}

// StepConfig is one step's handler and its parameters.
type StepConfig struct {
	Handler string         `json:"handler"`
	Params  map[string]any `json:"params,omitempty"`
}

// Steps are a definition's handlers. Resolve is a list: the first that finds a code answers.
type Steps struct {
	Decode  StepConfig   `json:"decode"`
	Resolve []StepConfig `json:"resolve"`
	Search  StepConfig   `json:"search"`
	Filter  StepConfig   `json:"filter"`
	Rank    StepConfig   `json:"rank"`
	Group   StepConfig   `json:"group"`
	Present StepConfig   `json:"present"`
	Accept  StepConfig   `json:"accept"`
}

// Input is one way a client may collect what it sends. The server does not run it: the
// client arms its camera, its NFC reader or its text box from it.
type Input struct {
	ID     string         `json:"id"`
	Type   string         `json:"type"`
	Params map[string]any `json:"params,omitempty"`
}

// InputTypes are the inputs a client knows.
var InputTypes = []string{"barcode.live", "nfc", "image.upload", "text", "device.call"}

// Mode is the inputs a client arms first, and whether it remembers the person's choice.
type Mode struct {
	Default  []string `json:"default"`
	Remember bool     `json:"remember"`
}

// Definition is one configured finder.
type Definition struct {
	ID     string  `json:"id"`
	Inputs []Input `json:"inputs"`
	Mode   Mode    `json:"mode"`
	Steps  Steps   `json:"steps"`
}

// The seeded definitions' ids.
const (
	TaskScan  = "task.scan"
	LoadSpool = "task.load_spool"
	Pick      = "pick"
)

func strs(items ...string) []any {
	out := make([]any, len(items))
	for i, s := range items {
		out[i] = s
	}
	return out
}

// Seeds are the definitions the finder starts with, new on each call.
func Seeds() map[string]Definition {
	scan := func(id string, kinds []any, sort string) Definition {
		return Definition{
			ID: id,
			Inputs: []Input{
				{ID: "camera", Type: "barcode.live", Params: map[string]any{
					"formats":      strs("qr_code", "data_matrix", "ean_13", "ean_8", "upc_a", "upc_e", "code_128"),
					"local_decode": true}},
				{ID: "tag", Type: "nfc", Params: map[string]any{"ndef": true, "mifare": true}},
				{ID: "photo", Type: "image.upload"},
				{ID: "text", Type: "text", Params: map[string]any{"typeahead": true}},
				{ID: "phone", Type: "device.call", Params: map[string]any{"method": "code.scan"}},
			},
			Mode: Mode{Default: []string{"camera", "tag"}, Remember: true},
			Steps: Steps{
				Decode:  StepConfig{Handler: "decode.server", Params: map[string]any{"trust_local": "hint"}},
				Resolve: []StepConfig{{Handler: "resolve.code"}, {Handler: "resolve.tag_uid"}, {Handler: "resolve.property_exact"}},
				Search:  StepConfig{Handler: "search.properties", Params: map[string]any{"kinds": strs("spool", "spool_type", "item", "location")}},
				Filter:  StepConfig{Handler: "filter.expects", Params: map[string]any{"kinds": kinds, "codes": strs()}},
				Rank:    StepConfig{Handler: "rank.signals", Params: map[string]any{"order": strs("in_use", "last_used", "purchased"), "default_sort": sort}},
				Group:   StepConfig{Handler: "group.by", Params: map[string]any{"default": ByCodeThenKind}},
				Present: StepConfig{Handler: "present.schema"},
				Accept:  StepConfig{Handler: "accept.single_fit", Params: map[string]any{"auto": true}},
			},
		}
	}
	pick := scan(Pick, strs(), SortBest)
	pick.Inputs = []Input{{ID: "text", Type: "text", Params: map[string]any{"typeahead": true}}}
	pick.Mode = Mode{Default: []string{"text"}}
	pick.Steps.Decode = StepConfig{Handler: Refuse}
	pick.Steps.Resolve = []StepConfig{{Handler: Refuse}}
	// A picker lists only the kinds it is asked for (filter.kinds), or every kind for none.
	pick.Steps.Search.Params = map[string]any{"kinds": strs()}
	// A person picks from a list: one row left is not an answer.
	pick.Steps.Accept = StepConfig{Handler: "accept.single_fit", Params: map[string]any{"auto": false}}
	return map[string]Definition{
		// The caller fills filter.kinds from the field.
		TaskScan: scan(TaskScan, strs(), SortBest),
		// A load task uses the oldest purchase first (owner, 2026-12-02).
		LoadSpool: scan(LoadSpool, strs("spool"), SortOldestPurchase),
		Pick:      pick,
	}
}

// config is d's step config that an override of step changes, nil for an unknown step and
// for resolve, whose handlers take no parameter.
func (d *Definition) config(step Step) *StepConfig {
	switch step {
	case Decode:
		return &d.Steps.Decode
	case Search:
		return &d.Steps.Search
	case Filter:
		return &d.Steps.Filter
	case Rank:
		return &d.Steps.Rank
	case GroupBy:
		return &d.Steps.Group
	case Present:
		return &d.Steps.Present
	case Accept:
		return &d.Steps.Accept
	}
	return nil
}

// With is d with a use site's parameters over its own, by step name. An unknown step or
// parameter, or a value the handler's schema refuses, is an error. d is not changed.
func (d Definition) With(overrides map[string]map[string]any) (Definition, error) {
	for _, name := range slices.Sorted(maps.Keys(overrides)) {
		c := d.config(Step(name))
		if c == nil {
			return Definition{}, fmt.Errorf("no step %q takes an override", name)
		}
		merged := maps.Clone(c.Params)
		if merged == nil {
			merged = map[string]any{}
		}
		maps.Copy(merged, overrides[name])
		c.Params = merged
		if err := checkStep(Step(name), *c); err != nil {
			return Definition{}, err
		}
	}
	return d, nil
}

// list is a list parameter's texts, nil when it is not set.
func (c StepConfig) list(name string) []string {
	items, _ := c.Params[name].([]any)
	var out []string
	for _, item := range items {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func (c StepConfig) text(name, fallback string) string {
	if s, ok := c.Params[name].(string); ok {
		return s
	}
	return fallback
}

func (c StepConfig) flag(name string) bool {
	on, _ := c.Params[name].(bool)
	return on
}

func (c StepConfig) integer(name string, fallback int) int {
	switch n := c.Params[name].(type) {
	case int:
		return n
	case float64:
		return int(n)
	}
	return fallback
}
