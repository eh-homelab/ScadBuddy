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

// TestManyKeysAreOneLookupEach holds Parse to one index lookup per member, so an object
// of many names, repeated or not, costs time linear in its size (#9922's review). It
// counts lookups and checks the result, and times nothing.
func TestManyKeysAreOneLookupEach(t *testing.T) {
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
	p := &parser{b: []byte(b.String())}
	v, err := p.value()
	if err != nil {
		t.Fatal(err)
	}
	if want := 2*distinct + 1 + 2; p.lookups != want {
		t.Fatalf("%d lookups for %d members", p.lookups, want)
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
