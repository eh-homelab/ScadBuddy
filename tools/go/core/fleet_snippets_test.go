package main

import (
	"fmt"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
)

// The snippets (#11495, internal/fleet/snippets.go): a person's saved commands.

const snippetsPath = "/api/v1/fleet/snippets"

func TestSnippetsAreTheirOwnersAlone(t *testing.T) {
	l := newLogins(t)
	other := l.person(bob)
	do := func(method, path, cookie, body string) answer {
		t.Helper()
		return l.do(method, snippetsPath+path, body, personCookie(cookie))
	}
	names := func(cookie string) string {
		t.Helper()
		var out []string
		for _, s := range do("GET", "", cookie, "").body["snippets"].([]any) {
			out = append(out, s.(map[string]any)["name"].(string))
		}
		return strings.Join(out, ",")
	}
	made := do("POST", "", l.cookie, object("name", "Pods", "command", secretly))
	expect(t, made.status, 200)
	// A pick runs it unless it says otherwise.
	expect(t, []any{made.body["run_now"], made.body["note"], made.body["uses"]}, []any{true, "", 0.0})
	id := made.body["id"].(string)
	expect(t, do("POST", "", l.cookie, object("name", "pods", "command", "x")).body["reason"], "snippet-name")
	expect(t, do("POST", "", other, object("name", "Pods", "command", "x")).status, 200)
	logs := do("POST", "", l.cookie, object("name", "Logs", "command", "tail -f ", "note", "a file", "run_now", false))
	expect(t, []any{logs.status, logs.body["run_now"], logs.body["note"]}, []any{200, false, "a file"})
	expect(t, names(l.cookie), "Logs,Pods")

	// The most used first.
	used := do("POST", "/"+id+"/used", l.cookie, `{"ran":true}`)
	expect(t, []any{used.status, used.body["uses"]}, []any{200, 1.0})
	expect(t, names(l.cookie), "Pods,Logs")

	put := do("PUT", "/"+id, l.cookie, object("name", "All pods", "command", "kubectl get pods -A", "run_now", false))
	expect(t, []any{put.status, put.body["name"], put.body["run_now"], put.body["uses"]}, []any{200, "All pods", false, 1.0})
	expect(t, do("PUT", "/"+id, l.cookie, object("name", "LOGS", "command", "x")).body["reason"], "snippet-name")
	for _, act := range [][3]string{{"PUT", "", object("name", "a", "command", "b")}, {"DELETE", "", ""}, {"POST", "/used", `{}`}} {
		expect(t, do(act[0], "/"+id+act[1], other, act[2]).body["reason"], "unknown-snippet")
	}
	expect(t, do("DELETE", "/"+id, l.cookie, "").status, 200)
	expect(t, do("DELETE", "/"+id, l.cookie, "").body["reason"], "unknown-snippet")
	expect(t, names(l.cookie), "Logs")

	events := l.rows(`SELECT payload->>'action' || ' ' || (payload->>'name') FROM events WHERE kind = $1 AND payload->>'snippet_id' = $2 ORDER BY seq`,
		fleet.SnippetEvent, id)
	expect(t, strings.Join(events, ", "), "created Pods, used Pods, updated All pods, deleted All pods")
	for _, action := range []string{"create", "update", "delete"} {
		expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.snippet-`+action+`' AND detail LIKE '%'||$1||'%'`, id), 1)
	}
	for _, table := range []string{"ai_audit WHERE detail", "events WHERE payload::text"} {
		expect(t, l.count(`SELECT count(*) FROM `+table+` LIKE '%hunter2%'`), 0)
	}
}

func TestSnippetsAreCheckedAndBounded(t *testing.T) {
	l := newLogins(t)
	post := func(pairs ...any) answer {
		t.Helper()
		return l.do("POST", snippetsPath, object(pairs...), personCookie(l.cookie))
	}
	for name, pairs := range map[string][]any{
		"no name":           {"name", "", "command", "x"},
		"a blank name":      {"name", " ", "command", "x"},
		"a long name":       {"name", strings.Repeat("n", 81), "command", "x"},
		"no command":        {"name", "n", "command", ""},
		"a control code":    {"name", "n", "command", "a\x1bb"},
		"a long command":    {"name", "n", "command", strings.Repeat("x", 8001)},
		"a code in a note":  {"name", "n", "command", "x", "note", "\x07"},
		"an unknown field":  {"name", "n", "command", "x", "owner", "me"},
		"run_now is no yes": {"name", "n", "command", "x", "run_now", "yes"},
		"lines to fill in":  {"name", "n", "command", "a\nb", "run_now", false},
	} {
		if got := post(pairs...); got.status != 422 {
			t.Errorf("%s: %d %s", name, got.status, got.raw)
		}
	}
	expect(t, l.do("GET", snippetsPath, "", bearer(l.token)).status == 200, false)
	expect(t, post("name", "lines that run", "command", "a\nb").status, 200)
	for i := range 2 {
		expect(t, post("name", fmt.Sprint("s", i), "command", "x").status, 200)
	}
	l.sql(`INSERT INTO fleet_snippets (id, owner, name, command) SELECT gen_random_uuid(), $1, 'many ' || n, 'x' FROM generate_series(4, 500) n`, alice)
	expect(t, post("name", "one more", "command", "x").body["reason"], "too-many-snippets")
}
