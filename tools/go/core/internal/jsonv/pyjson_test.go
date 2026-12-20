package jsonv

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
)

func TestLoadsWritesWhatPythonsJSONWrites(t *testing.T) {
	raw, err := os.ReadFile("../../../../../backend/tests/fixtures/python-json-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct{ Input, Output string }
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) == 0 {
		t.Fatal("no vectors")
	}
	for _, c := range cases {
		v, err := Loads([]byte(c.Input))
		if err != nil {
			t.Fatalf("%s: %v", c.Input, err)
		}
		if got := Dumps(v); got != c.Output {
			t.Errorf("%s:\n got %s\nwant %s", c.Input, got, c.Output)
		}
	}
}

// TestLoadsPydanticWritesAnOutOfRangeFloatAsNull holds LoadsPydantic to FastAPI's answer
// for a JsonValue field holding json.loads of each input, measured 2026-12-20 with pydantic
// 2.14.4 (a response_model of a JsonValue field, read through fastapi.testclient).
func TestLoadsPydanticWritesAnOutOfRangeFloatAsNull(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"1e400", "null"}, {"-1e400", "null"},
		{"[1e400,-1e400,1.5]", "[null,null,1.5]"}, {`{"a":-1e400}`, `{"a":null}`},
	} {
		v, err := LoadsPydantic([]byte(c.in))
		if err != nil {
			t.Fatalf("%s: %v", c.in, err)
		}
		if got := Dumps(v); got != c.want {
			t.Errorf("%s: got %s, want %s", c.in, got, c.want)
		}
	}
}

// TestLoadsPydanticWritesAnUnderflowingFloatAsZero holds LoadsPydantic to FastAPI's answer
// for a float too small for float64, measured 2026-12-20 as the test above: json.loads reads
// it as a signed zero, and pydantic writes 0.0 or -0.0.
func TestLoadsPydanticWritesAnUnderflowingFloatAsZero(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"1e-400", "0.0"}, {"-1e-400", "-0.0"},
		{"[1e-400,-1e-400,1.5]", "[0.0,-0.0,1.5]"},
	} {
		v, err := LoadsPydantic([]byte(c.in))
		if err != nil {
			t.Fatalf("%s: %v", c.in, err)
		}
		if got := Dumps(v); got != c.want {
			t.Errorf("%s: got %s, want %s", c.in, got, c.want)
		}
	}
}

// TestUnstorableIsPythons holds Unstorable to json_values.py unstorable's first problem:
// backend/tests/tasks/test_validate.py reads the same vectors (#9922).
func TestUnstorableIsPythons(t *testing.T) {
	raw, err := os.ReadFile("../../../../../backend/tests/fixtures/unstorable-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Vectors []struct {
			Name    string
			JSON    json.RawMessage
			Problem *string
		}
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	if len(file.Vectors) == 0 {
		t.Fatal("no vectors")
	}
	for _, v := range file.Vectors {
		want := ""
		if v.Problem != nil {
			want = *v.Problem
		}
		if got := Unstorable([]byte(vectorText(t, v.JSON))); got != want {
			t.Errorf("%s: %q, want %q", v.Name, got, want)
		}
	}
}

// TestARepeatedNameKeepsItsFirstPlaceAndLastValue reads an object of many names, each
// repeated, as Python's dict holds it: one member per name, in first-seen order, with the
// last value.
func TestARepeatedNameKeepsItsFirstPlaceAndLastValue(t *testing.T) {
	const distinct = 50000
	var b strings.Builder
	b.WriteString("{")
	for i := range distinct {
		fmt.Fprintf(&b, `"k%d":%d,`, i, i)
	}
	for i := range distinct {
		fmt.Fprintf(&b, `"k%d":"again",`, i)
	}
	b.WriteString(`"inner":{"a":1,"a":2}}`)
	v, err := Parse([]byte(b.String()))
	if err != nil {
		t.Fatal(err)
	}
	o := v.(Object)
	if len(o) != distinct+1 || o[0].Key != "k0" || o[0].Value != "again" ||
		o[distinct-1].Key != fmt.Sprintf("k%d", distinct-1) || o[distinct].Key != "inner" {
		t.Fatalf("a repeated name must keep its first place and take its last value: %d members", len(o))
	}
	if inner := o[distinct].Value.(Object); len(inner) != 1 || inner[0].Value != json.Number("2") {
		t.Fatalf("%v", inner)
	}
}

// vectorText is a vector's text: a string, or its parts joined, {"repeat", "times"} repeated.
func vectorText(t *testing.T, raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	var parts []json.RawMessage
	if err := json.Unmarshal(raw, &parts); err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for _, p := range parts {
		var s string
		if json.Unmarshal(p, &s) == nil {
			b.WriteString(s)
			continue
		}
		var r struct {
			Repeat string
			Times  int
		}
		if err := json.Unmarshal(p, &r); err != nil {
			t.Fatal(err)
		}
		b.WriteString(strings.Repeat(r.Repeat, r.Times))
	}
	return b.String()
}
