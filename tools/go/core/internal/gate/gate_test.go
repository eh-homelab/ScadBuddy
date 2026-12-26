package gate

import (
	"reflect"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
)

// The helpers that write a value as gate.py wrote it. The gate's routes
// (tools/go/core/gate_test.go) cover them for the values an agent sends.

func object(t *testing.T, text string) jsonv.Object {
	t.Helper()
	o, ok := jsonv.MustParse(text).(jsonv.Object)
	if !ok {
		t.Fatalf("%s is no object", text)
	}
	return o
}

func TestTheActorOfAHopNamesTheResponder(t *testing.T) {
	for responder, want := range map[string]string{
		// Of these there is one each, so the id says nothing.
		`{"kind": "browser", "id": "browser", "label": "You"}`: "browser",
		`{"kind": "system", "id": "scadbuddy"}`:                "system",
		`{"kind": "flow", "id": "run-1"}`:                      "flow",
		`{"kind": "session", "id": "s-1"}`:                     "session:s-1",
		`{"kind": "session"}`:                                  "session:",
		`{"kind": "grant", "id": "g-1"}`:                       "grant:g-1",
		`{"kind": "bearer", "id": 7}`:                          "bearer:7",
		`{"kind": "grant", "id": null}`:                        "grant:",
		`{"kind": "grant", "id": ""}`:                          "grant:",
		`{"id": "x"}`:                                          ":x",
		`{"kind": null, "id": 0}`:                              ":",
		`{}`:                                                   ":",
	} {
		if got := actor(object(t, responder)); got != want {
			t.Errorf("%s: %q, want %q", responder, got, want)
		}
	}
}

func TestListIsPythonsList(t *testing.T) {
	for value, want := range map[string][]any{
		`["a", ["b"]]`:     {"a", []any{"b"}},
		`[]`:               {},
		`{"b": 1, "a": 2}`: {"b", "a"},
		`{}`:               {},
		`"né"`:             {"n", "é"},
		`""`:               {},
	} {
		if got := list(jsonv.MustParse(value)); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %#v, want %#v", value, got, want)
		}
	}
}

func TestStrIsPythonsStrOfAScalar(t *testing.T) {
	for value, want := range map[string]string{`null`: "None", `true`: "True", `false`: "False", `""`: "", `"0"`: "0", `-2`: "-2", `0.5`: "0.5"} {
		if got := Str(jsonv.MustParse(value)); got != want {
			t.Errorf("%s: %q, want %q", value, got, want)
		}
	}
}

func TestTruthyIsPythonsTruth(t *testing.T) {
	for value, want := range map[string]bool{`null`: false, `true`: true, `false`: false, `""`: false, `"0"`: true, `0`: false,
		`0.0`: false, `-2`: true, `[]`: false, `[0]`: true, `{}`: false, `{"a": null}`: true} {
		if got := Truthy(jsonv.MustParse(value)); got != want {
			t.Errorf("%s: %v, want %v", value, got, want)
		}
	}
}

func TestCapAndHeadCountCodePoints(t *testing.T) {
	for _, tc := range []struct {
		text      string
		n         int
		cap, head string
	}{
		{"ééé", 3, "ééé", "ééé"},
		{"éééé", 3, "éé…", "ééé"},
		{"", 3, "", ""},
	} {
		if got := Cap(tc.text, tc.n); got != tc.cap {
			t.Errorf("Cap(%q, %d) = %q, want %q", tc.text, tc.n, got, tc.cap)
		}
		if got := Head(tc.text, tc.n); got != tc.head {
			t.Errorf("Head(%q, %d) = %q, want %q", tc.text, tc.n, got, tc.head)
		}
	}
}

func TestAToolUseIDIsReadFromADurableRequestOnly(t *testing.T) {
	const session = "0b7f6a4e-5d3c-4b2a-9e1f-123456789abc"
	for request, want := range map[string]string{
		"durable:" + session + ":run-1:toolu_1":     "toolu_1",
		"durable:" + session + ":run-1:toolu_1:a:b": "toolu_1:a:b",
		"tab:" + session + ":run-1:toolu_1":         "",
		"durable:not-a-session:run-1:toolu_1":       "",
		"durable:" + session + "::toolu_1":          "",
		"durable:" + session + ":run-1:":            "",
		"durable:" + session + ":run-1":             "",
		"durable":                                   "",
		"":                                          "",
	} {
		got := ToolUseID(request)
		if (got == nil) != (want == "") || got != nil && *got != want {
			t.Errorf("%q: %v, want %q", request, got, want)
		}
	}
}

func TestAHopKeepsAReasonOnlyWhenOneIsGiven(t *testing.T) {
	empty, why := "", "too hot"
	before := time.Now().Add(-time.Second)
	for _, tc := range []struct {
		reason *string
		keys   []string
	}{
		{nil, []string{"hop", "action", "actor", "at"}},
		{&empty, []string{"hop", "action", "actor", "at"}},
		{&why, []string{"hop", "action", "actor", "at", "reason"}},
	} {
		hop := Hop("print", "deny", "grant:g-1", tc.reason)
		keys := []string{}
		for _, m := range hop {
			keys = append(keys, m.Key)
		}
		if !reflect.DeepEqual(keys, tc.keys) {
			t.Errorf("keys %v, want %v", keys, tc.keys)
		}
		text, _ := hop.Text("at")
		if at, err := time.Parse(time.RFC3339Nano, text); err != nil || at.Before(before) || at.After(time.Now().Add(time.Second)) {
			t.Errorf("at %q (%v) is not now", text, err)
		}
	}
}
