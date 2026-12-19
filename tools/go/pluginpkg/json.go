package pluginpkg

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"strconv"
	"strings"
)

// A JSON value as JSON.parse gives it to the TypeScript checks: *object (its keys in
// JavaScript's order), []any, string, json.Number, bool or nil (JSON null). A missing
// member is `undefined`, which is not nil: the checks treat `"key": null` and no key
// differently, as JavaScript's `!== undefined` does.

type undefinedValue struct{}

var undefined any = undefinedValue{}

// object is a JSON object with JavaScript's key order: integer-like keys first, in
// numeric order, then the others in the order they were first written.
type object struct {
	keys   []string
	values map[string]any
}

func (o *object) get(key string) any {
	if v, ok := o.values[key]; ok {
		return v
	}
	return undefined
}

func (o *object) has(key string) bool {
	_, ok := o.values[key]
	return ok
}

func isUndefined(v any) bool { return v == undefined }

func asObject(v any) (*object, bool) {
	o, ok := v.(*object)
	return o, ok
}

func asString(v any) (string, bool) {
	s, ok := v.(string)
	return s, ok
}

// parseJSON is JSON.parse: one value, white space around it only.
func parseJSON(data []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	v, err := readValue(dec)
	if err != nil {
		return nil, err
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, errors.New("data after the JSON value")
	}
	return v, nil
}

func readValue(dec *json.Decoder) (any, error) {
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch t := tok.(type) {
	case json.Delim:
		switch t {
		case '{':
			o := &object{values: map[string]any{}}
			for dec.More() {
				kt, err := dec.Token()
				if err != nil {
					return nil, err
				}
				key, ok := kt.(string)
				if !ok {
					return nil, errors.New("an object key is not a string")
				}
				v, err := readValue(dec)
				if err != nil {
					return nil, err
				}
				// A repeated key keeps its first place and takes the last value.
				if _, seen := o.values[key]; !seen {
					o.keys = append(o.keys, key)
				}
				o.values[key] = v
			}
			if _, err := dec.Token(); err != nil {
				return nil, err
			}
			sortJSKeys(o.keys)
			return o, nil
		case '[':
			out := []any{}
			for dec.More() {
				v, err := readValue(dec)
				if err != nil {
					return nil, err
				}
				out = append(out, v)
			}
			if _, err := dec.Token(); err != nil {
				return nil, err
			}
			return out, nil
		}
		return nil, errors.New("unexpected delimiter")
	default:
		return tok, nil
	}
}

// arrayIndex reports whether key is an array index (ECMA-262 §6.1.7), which
// JavaScript lists before every other key, in numeric order.
func arrayIndex(key string) (uint64, bool) {
	if key == "" || (len(key) > 1 && key[0] == '0') {
		return 0, false
	}
	n, err := strconv.ParseUint(key, 10, 64)
	if err != nil || n >= 1<<32-1 {
		return 0, false
	}
	return n, true
}

func sortJSKeys(keys []string) {
	slices.SortStableFunc(keys, func(a, b string) int {
		na, ia := arrayIndex(a)
		nb, ib := arrayIndex(b)
		switch {
		case ia && ib:
			if na < nb {
				return -1
			} else if na > nb {
				return 1
			}
			return 0
		case ia:
			return -1
		case ib:
			return 1
		}
		return 0
	})
}

// jsStringOf is String(value).
func jsStringOf(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case json.Number:
		f, err := t.Float64()
		if err != nil {
			return t.String()
		}
		return jsNumber(f)
	case bool:
		if t {
			return "true"
		}
		return "false"
	case nil:
		return "null"
	case *object:
		return "[object Object]"
	case []any:
		parts := make([]string, len(t))
		for i, e := range t {
			if e != nil && !isUndefined(e) {
				parts[i] = jsStringOf(e)
			}
		}
		return strings.Join(parts, ",")
	}
	return "undefined"
}

// truthy is JavaScript's truthiness of a JSON value.
func truthy(v any) bool {
	switch t := v.(type) {
	case nil, undefinedValue:
		return false
	case bool:
		return t
	case string:
		return t != ""
	case json.Number:
		f, err := t.Float64()
		return err != nil || (f != 0 && f == f)
	}
	return true
}

// eachDeclared is plugins.ts `eachDeclared`: a manifest value that is a path, an inline
// value, or an array of either.
func eachDeclared(v any) []any {
	if isUndefined(v) {
		return nil
	}
	if a, ok := v.([]any); ok {
		return a
	}
	return []any{v}
}

// dollarFields is vet.ts `dollarFields`: the dotted paths of the fields whose key or
// value holds a `$`.
func dollarFields(v any, at string) []string {
	switch t := v.(type) {
	case string:
		if strings.Contains(t, "$") {
			if at == "" {
				return []string{"(value)"}
			}
			return []string{at}
		}
	case []any:
		var out []string
		for i, e := range t {
			out = append(out, dollarFields(e, at+"["+strconv.Itoa(i)+"]")...)
		}
		return out
	case *object:
		var out []string
		for _, k := range t.keys {
			field := k
			if at != "" {
				field = at + "." + k
			}
			if strings.Contains(k, "$") {
				out = append(out, field)
			} else {
				out = append(out, dollarFields(t.values[k], field)...)
			}
		}
		return out
	}
	return nil
}
