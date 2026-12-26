package store

import (
	"encoding/json"
	"strings"
	"testing"
)

// What checkSchema refuses and takes, as entities/properties.py check_schema does (spec
// 6.3a, 6.3b). The kinds' tests cover it through a save; these name each refusal.

// property is a kind's schema with the one key a, whose subschema is sub.
func property(sub string) string { return `{"type": "object", "properties": {"a": ` + sub + `}}` }

func TestCheckSchemaRefuses(t *testing.T) {
	const invalid = "not a valid Draft 2020-12 schema: "
	text := func(n int) string { return `"` + strings.Repeat("é", n) + `"` }
	for _, tc := range []struct{ name, schema, detail string }{
		{"no JSON", `{`, "a schema is a JSON object"},
		{"a list", `[]`, "a schema is a JSON object"},
		{"null", `null`, "a schema is a JSON object"},
		{"U+0000 in a string", `{"type": "object", "title": "a\u0000b"}`, "a schema may not hold U+0000 in a string or a key"},
		{"U+0000 in a key", `{"type": "object", "a\u0000": 1}`, "a schema may not hold U+0000 in a string or a key"},
		{"U+0000 in a list", property(`{"enum": ["a", "\u0000"]}`), "a schema may not hold U+0000 in a string or a key"},

		{"a top keyword", `{"type": "object", "minProperties": 1}`, "keyword 'minProperties' is not allowed at the top level"},
		{"a key's keyword", property(`{"pattern": "(a+)+$"}`), "keyword 'pattern' is not allowed in property 'a'"},
		{"an items' keyword", property(`{"items": {"items": {}}}`), "keyword 'items' is not allowed in the items of property 'a'"},
		{"properties no object", `{"type": "object", "properties": []}`, `"properties" is a JSON object`},
		{"a key's subschema no object", property(`true`), "the subschema in property 'a' is a JSON object"},
		{"a boolean items", property(`{"items": true}`), "the subschema in the items of property 'a' is a JSON object"},

		{"a type that is none", `{"type": 5}`, invalid + "5 is not valid under any of the given schemas"},
		{"no type in the list", property(`{"type": []}`), invalid + "type is an empty list"},
		{"a type twice", property(`{"type": ["string", "string"]}`), invalid + "[string string] has non-unique elements"},
		{"additionalProperties a string", `{"type": "object", "additionalProperties": "no"}`,
			invalid + "additionalProperties is not of type 'object', 'boolean'"},
		{"a number for a title", `{"type": "object", "title": 1}`, invalid + "title is not of type 'string'"},
		{"examples no list", `{"type": "object", "examples": {}}`, invalid + "examples is not of type 'array'"},
		{"required no list", `{"type": "object", "required": "a"}`, invalid + "required is not of type 'array'"},
		{"required a number", `{"type": "object", "required": [1]}`, invalid + "required holds a value that is not a string"},
		{"a key's title", property(`{"title": 1}`), invalid + "title is not of type 'string'"},
		{"an enum no list", property(`{"enum": "a"}`), invalid + "enum is not of type 'array'"},
		{"a word for a boolean", property(`{"deprecated": "yes"}`), invalid + "deprecated is not of type 'boolean'"},
		{"a text bound", property(`{"minimum": "1"}`), invalid + "minimum is not of type 'number'"},
		{"a bound no float holds", property(`{"maximum": 1e999}`), invalid + "maximum is not of type 'number'"},
		{"multipleOf 0", property(`{"multipleOf": 0}`), invalid + "multipleOf is not a number above 0"},
		{"a length below 0", property(`{"minLength": -1}`), invalid + "minLength is not a non-negative integer"},
		{"half a length", property(`{"maxLength": 1.5}`), invalid + "maxLength is not a non-negative integer"},
		{"items a number", property(`{"items": 5}`), invalid + "a subschema is not of type 'object', 'boolean'"},
		{"a bad keyword in items", property(`{"items": {"maxLength": "5"}}`), invalid + "maxLength is not a non-negative integer"},

		{"no type", `{}`, `a schema's "type" is "object"`},
		{"another type", `{"type": "string"}`, `a schema's "type" is "object"`},
		{"a closed schema", `{"type": "object", "additionalProperties": false}`, `"additionalProperties" may only be true`},
		{"a schema for the other keys", `{"type": "object", "additionalProperties": {}}`, `"additionalProperties" may only be true`},
		{"another draft", `{"type": "object", "$schema": "http://json-schema.org/draft-07/schema#"}`,
			`"$schema" may only be "https://json-schema.org/draft/2020-12/schema"`},
		{"a key no value is set under", `{"type": "object", "properties": {"Bad key": {}}}`,
			"property 'Bad key' is no key a value can be set under"},

		{"an object value", property(`{"type": "object"}`),
			`the type in property 'a' is one of string, number, integer, boolean, array, or a list of them and "null"`},
		{"null alone", property(`{"type": ["null"]}`),
			`the type in property 'a' is one of string, number, integer, boolean, array, or a list of them and "null"`},
		{"one type of two", property(`{"type": ["string", "object"]}`),
			`the type in property 'a' is one of string, number, integer, boolean, array, or a list of them and "null"`},
		{"a list of numbers", property(`{"type": "array", "items": {"type": "number"}}`),
			`the type in the items of property 'a' is one of string, or a list of them and "null"`},
		{"a regex", property(`{"type": "string", "format": "regex"}`), "format 'regex' is not allowed in property 'a'"},

		{"an enum of null", property(`{"enum": [null]}`), "'enum' in property 'a' holds no value a key can take"},
		{"an empty enum", property(`{"enum": []}`), "'enum' in property 'a' holds no value a key can take"},
		{"an enum past the type", property(`{"type": "string", "enum": [1, 2]}`), "'enum' in property 'a' holds no value a key can take"},
		{"an enum past a string's cap", property(`{"enum": [` + text(maxString+1) + `]}`), "'enum' in property 'a' holds no value a key can take"},
		{"an items' enum past its cap", property(`{"type": "array", "items": {"enum": [` + text(maxListItem+1) + `]}}`),
			"'enum' in the items of property 'a' holds no value a key can take"},
		{"a const object", property(`{"const": {}}`), "'const' in property 'a' is no value a key can take"},
		{"a const out of bounds", property(`{"const": 5, "maximum": 4}`), "'const' in property 'a' is no value a key can take"},
		{"a const of another type", property(`{"const": true, "type": "integer"}`), "'const' in property 'a' is no value a key can take"},

		{"crossed bounds", property(`{"minimum": 2, "maximum": 1}`), "the number bounds in property 'a' leave no number"},
		{"an open bound on a closed one", property(`{"exclusiveMinimum": 1, "maximum": 1}`), "the number bounds in property 'a' leave no number"},
		{"a closed bound on an open one", property(`{"minimum": 1, "exclusiveMaximum": 1}`), "the number bounds in property 'a' leave no number"},
		{"two open bounds", property(`{"exclusiveMinimum": 1, "exclusiveMaximum": 1}`), "the number bounds in property 'a' leave no number"},
		{"crossed lengths", property(`{"minLength": 3, "maxLength": 2}`), "'minLength' in property 'a' passes 'maxLength' or the cap of 2000"},
		{"a length past the cap", property(`{"minLength": 2001, "maxLength": 3000}`), "'minLength' in property 'a' passes 'maxLength' or the cap of 2000"},
		{"an item's length past its cap", property(`{"items": {"minLength": 501}}`),
			"'minLength' in the items of property 'a' passes 'maxLength' or the cap of 500"},
		{"crossed counts", property(`{"minItems": 3, "maxItems": 2}`), "'minItems' in property 'a' passes 'maxItems' or the cap of 50"},
		{"a count past the cap", property(`{"minItems": 51}`), "'minItems' in property 'a' passes 'maxItems' or the cap of 50"},

		{"a required key twice", `{"type": "object", "properties": {"a": {}}, "required": ["a", "a"]}`, `"required" names each key once`},
		{"a required key nobody has", `{"type": "object", "properties": {"a": {}}, "required": ["a", "b"]}`,
			"required key 'b' is not one of the kind's keys"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := checkSchema(json.RawMessage(tc.schema), nil)
			if got := refusal(t, err, 422, "bad_property_schema"); got.Detail != tc.detail || got.Type != entityProblems+"bad_property_schema" {
				t.Errorf("%q, type %q; want %q", got.Detail, got.Type, tc.detail)
			}
		})
	}
}

func TestCheckSchemaTakes(t *testing.T) {
	for name, schema := range map[string]string{
		"the least":           `{"type": "object"}`,
		"every top keyword":   `{"type": "object", "additionalProperties": true, "$schema": "https://json-schema.org/draft/2020-12/schema", "$comment": "c", "title": "t", "description": "d", "examples": [{}], "properties": {}, "required": []}`,
		"a nullable string":   property(`{"type": ["null", "string"], "minLength": 2000, "format": "uuid"}`),
		"a list of strings":   property(`{"type": "array", "items": {"type": "string", "maxLength": 9000, "enum": ["x", "y"]}, "minItems": 50, "uniqueItems": true}`),
		"a point of a number": property(`{"minimum": 1, "maximum": 1, "multipleOf": 0.5, "const": 1.0}`),
		"one enum value fits": property(`{"type": "integer", "enum": [null, "a", 2.5, 3]}`),
		"annotations":         property(`{"title": "A", "description": "d", "examples": [1], "deprecated": true, "readOnly": false, "writeOnly": false, "default": {}}`),
		"an inherited key":    `{"type": "object", "required": ["from_parent"]}`,
	} {
		if err := checkSchema(json.RawMessage(schema), map[string]bool{"from_parent": true}); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// jsonOf is raw as checkSchema reads it, its numbers json.Number.
func jsonOf(t *testing.T, raw string) any {
	t.Helper()
	v, err := decodeJSON([]byte(raw))
	if err != nil {
		t.Fatalf("%s: %v", raw, err)
	}
	return v
}

func TestTakesIsWhatAPropertyCanHold(t *testing.T) {
	list := func(n int) string { return "[" + strings.TrimSuffix(strings.Repeat(`"x",`, n), ",") + "]" }
	text := func(n int) string { return `"` + strings.Repeat("é", n) + `"` }
	for _, tc := range []struct {
		name, value string
		key, item   bool
	}{
		{"a boolean", `false`, true, false},
		{"a number", `-1.5`, true, false},
		{"a number no float holds", `1e999`, false, false},
		{"null", `null`, false, false},
		{"an object", `{}`, false, false},
		{"an item's longest string", text(maxListItem), true, true},
		{"past an item's longest", text(maxListItem + 1), true, false},
		{"the longest string", text(maxString), true, false},
		{"past the longest string", text(maxString + 1), false, false},
		// checkSchema refuses U+0000 anywhere in a schema first, so an item's check leaves it out.
		{"U+0000", `"a\u0000"`, false, true},
		{"no strings", `[]`, true, false},
		{"the longest list", list(maxList), true, false},
		{"past the longest list", list(maxList + 1), false, false},
		{"a list with a number", `["x", 1]`, false, false},
		{"a list with a string too long", `[` + text(maxListItem+1) + `]`, false, false},
		{"a list with U+0000", `["\u0000"]`, false, false},
	} {
		v := jsonOf(t, tc.value)
		if got := takes(v, false); got != tc.key {
			t.Errorf("%s: a key takes it: %v, want %v", tc.name, got, tc.key)
		}
		if got := takes(v, true); got != tc.item {
			t.Errorf("%s: a list's item takes it: %v, want %v", tc.name, got, tc.item)
		}
	}
}

func TestJSONEqualIsJSONSchemas(t *testing.T) {
	for _, tc := range []struct {
		a, b string
		want bool
	}{
		{`1`, `1.0`, true},
		{`100`, `1e2`, true},
		{`1`, `2`, false},
		{`1`, `true`, false},
		{`0`, `false`, false},
		{`1`, `"1"`, false},
		{`null`, `null`, true},
		{`null`, `false`, false},
		{`null`, `{}`, false},
		{`"a"`, `"a"`, true},
		{`"a"`, `"A"`, false},
		{`"a"`, `["a"]`, false},
		{`[1, "a"]`, `[1.0, "a"]`, true},
		{`[1, 2]`, `[2, 1]`, false},
		{`[1]`, `[1, 1]`, false},
		{`[]`, `{}`, false},
		{`{"a": 1, "b": [true]}`, `{"b": [true], "a": 1.0}`, true},
		{`{"a": 1}`, `{"a": 2}`, false},
		{`{"a": null}`, `{"b": null}`, false},
		{`{"a": 1}`, `{"a": 1, "b": 1}`, false},
	} {
		a, b := jsonOf(t, tc.a), jsonOf(t, tc.b)
		if jsonEqual(a, b) != tc.want || jsonEqual(b, a) != tc.want {
			t.Errorf("%s and %s: %v, %v the other way; want %v", tc.a, tc.b, jsonEqual(a, b), jsonEqual(b, a), tc.want)
		}
	}
}
