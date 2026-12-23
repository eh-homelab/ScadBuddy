package find

import (
	"fmt"
	"maps"
	"math"
	"slices"
	"strings"
)

// Refuse is the handler of a step that does not apply: an input that needs the step is a 422.
const Refuse = "refuse"

// Param is one handler parameter's schema, as the inventory catalog's
// (internal/inventory/handlers.Param). Enum holds a list's allowed items too.
type Param struct {
	Type     string // integer, string, boolean or list (of texts)
	Required bool
	Enum     []string
	// Least and Most bound an integer; both 0 for no bound.
	Least, Most int
}

// Spec is one handler: the steps it fills and its parameters.
type Spec struct {
	ID     string
	Steps  []Step
	Params map[string]Param
}

// Builtin is every handler by its id.
func Builtin() map[string]Spec {
	specs := []Spec{
		{ID: Refuse, Steps: StepOrder},
		{ID: "decode.server", Steps: []Step{Decode}, Params: map[string]Param{
			"trust_local": {Type: "string", Enum: []string{"hint", "trust"}},
		}},
		{ID: "resolve.code", Steps: []Step{Resolve}},
		{ID: "resolve.tag_uid", Steps: []Step{Resolve}},
		{ID: "resolve.property_exact", Steps: []Step{Resolve}},
		{ID: "search.properties", Steps: []Step{Search}, Params: map[string]Param{
			"kinds":      {Type: "list", Enum: Kinds()},
			"min_length": {Type: "integer", Least: 1, Most: queryMax},
		}},
		{ID: "filter.expects", Steps: []Step{Filter}, Params: map[string]Param{
			// A field may ask for a kind the finder does not search, such as a unit.
			"kinds": {Type: "list"},
			"codes": {Type: "list"},
		}},
		{ID: "rank.signals", Steps: []Step{Rank}, Params: map[string]Param{
			"order":        {Type: "list", Enum: []string{"in_use", "last_used", "purchased"}},
			"default_sort": {Type: "string", Enum: Sorts},
		}},
		{ID: "group.by", Steps: []Step{GroupBy}, Params: map[string]Param{
			"default": {Type: "string", Enum: Groupings},
		}},
		{ID: "present.schema", Steps: []Step{Present}},
		{ID: "accept.single_fit", Steps: []Step{Accept}, Params: map[string]Param{
			"auto": {Type: "boolean"},
		}},
	}
	out := make(map[string]Spec, len(specs))
	for _, s := range specs {
		out[s.ID] = s
	}
	return out
}

var catalog = Builtin()

// Check is why d cannot run, nil when it can: each step has a handler of the catalog that
// fills it, with parameters its schema takes, and the mode names d's own inputs.
func Check(d Definition) error {
	ids := map[string]bool{}
	for _, in := range d.Inputs {
		if in.ID == "" || ids[in.ID] {
			return fmt.Errorf("an input needs an id of its own, not %q", in.ID)
		}
		if !slices.Contains(InputTypes, in.Type) {
			return fmt.Errorf("input %q has the unknown type %q", in.ID, in.Type)
		}
		ids[in.ID] = true
	}
	for _, id := range d.Mode.Default {
		if !ids[id] {
			return fmt.Errorf("the mode names the input %q, which is not there", id)
		}
	}
	if len(d.Steps.Resolve) == 0 {
		return fmt.Errorf("step %q has no handler", Resolve)
	}
	for _, c := range d.Steps.Resolve {
		if err := checkStep(Resolve, c); err != nil {
			return err
		}
	}
	for _, step := range StepOrder {
		if c := d.config(step); c != nil {
			if err := checkStep(step, *c); err != nil {
				return err
			}
		}
	}
	return nil
}

func checkStep(step Step, c StepConfig) error {
	s, ok := catalog[c.Handler]
	if !ok {
		return fmt.Errorf("step %q has the unknown handler %q", step, c.Handler)
	}
	if !slices.Contains(s.Steps, step) {
		return fmt.Errorf("handler %q does not fill step %q", c.Handler, step)
	}
	for _, name := range slices.Sorted(maps.Keys(c.Params)) {
		p, ok := s.Params[name]
		if !ok {
			return fmt.Errorf("handler %q has no parameter %q", c.Handler, name)
		}
		if err := p.check(c.Params[name]); err != nil {
			return fmt.Errorf("handler %q, parameter %q: %w", c.Handler, name, err)
		}
	}
	for _, name := range slices.Sorted(maps.Keys(s.Params)) {
		if _, given := c.Params[name]; s.Params[name].Required && !given {
			return fmt.Errorf("handler %q needs the parameter %q", c.Handler, name)
		}
	}
	return nil
}

func (p Param) check(value any) error {
	oneOf := func(s string) error {
		if len(p.Enum) > 0 && !slices.Contains(p.Enum, s) {
			return fmt.Errorf("%q is not one of %s", s, strings.Join(p.Enum, ", "))
		}
		return nil
	}
	switch p.Type {
	case "string":
		if s, ok := value.(string); ok {
			return oneOf(s)
		}
	case "boolean":
		if _, ok := value.(bool); ok {
			return nil
		}
	case "integer":
		n, ok := value.(float64)
		if i, whole := value.(int); whole {
			n, ok = float64(i), true
		}
		if ok && n == math.Trunc(n) {
			if (p.Least != 0 || p.Most != 0) && (n < float64(p.Least) || n > float64(p.Most)) {
				return fmt.Errorf("must be %d to %d", p.Least, p.Most)
			}
			return nil
		}
	case "list":
		items, ok := value.([]any)
		if !ok {
			break
		}
		for _, item := range items {
			s, ok := item.(string)
			if !ok {
				return fmt.Errorf("must be a list of texts")
			}
			if err := oneOf(s); err != nil {
				return err
			}
		}
		return nil
	}
	return fmt.Errorf("must be a %s", p.Type)
}
