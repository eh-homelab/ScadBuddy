package jsonv

import (
	"encoding/json"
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
