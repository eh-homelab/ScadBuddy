package main

import (
	"fmt"
	"strings"
	"testing"
)

// What the agent's session and store routes answer when a request or a statement is no good.

const refusalAreas = sessionAreas + ", " + storeAreas

// agentRequest is a request the routes below take: a body each accepts, and one it does not.
type agentRequest struct{ method, path, good, bad string }

func agentRequests(id string) []agentRequest {
	you, tab := `{"kind":"browser","id":"browser"}`, object("tab_id", "t")
	to := `{"kind":"bearer","id":"token:42","label":"CI"}`
	return []agentRequest{
		{"GET", "/sessions/" + id, "", ""},
		{"GET", "/session-starts?owner_kind=browser&owner_id=browser&window_ms=1000", "", ""},
		{"POST", "/sessions/list", `{"principal":null}`, `{"principal":null,"limit":0}`},
		{"POST", "/sessions", js(newSession("id", id)), js(newSession("max_turns", 0))},
		{"POST", "/sessions/" + id + "/agent", `{"model":"opus"}`, `{"model":"two words"}`},
		{"POST", "/sessions/" + id + "/offer", `{"owner":` + you + `,"to":` + to + `,"ttl_ms":1000}`,
			`{"owner":` + you + `,"to":null,"ttl_ms":1000}`},
		{"POST", "/sessions/" + id + "/offer/cancel", `{"to":` + you + `}`, `{"to":null}`},
		{"POST", "/sessions/" + id + "/owner", `{"owner":` + you + `,"to":` + to + `}`, `{"owner":null,"to":` + to + `}`},
		{"POST", "/sessions/" + id + "/budget", `{"by":` + you + `,"add_usd":1,"max_usd":5}`, `{"by":` + you + `,"add_usd":-1,"max_usd":5}`},
		{"POST", "/sessions/" + id + "/discard", "", ""},
		{"GET", "/sessions/" + id + "/resources", "", ""},
		{"POST", "/sessions/" + id + "/resources", `{"rows":[{"tool":"t","resource_type":"model","resource_id":"m",
			"action":"created","model_slug":null,"before_id":null,"after_id":null}]}`, `{"rows":[]}`},
		{"POST", "/sessions/live", `{"ids":["` + id + `"]}`, `{"ids":["x"]}`},
		{"POST", "/sessions/" + id + "/forget-rows", "", ""},

		{"POST", "/activity-kinds", `{"kinds":[]}`, `{"kinds":[{"key":"other.x","label":"x"}]}`},
		{"GET", "/browser-origins?session_id=" + id, "", ""},
		{"GET", "/browser-origins/approved", "", ""},
		{"POST", "/browser-origins/approve", object("session_id", id, "origin", "https://a.example", "scope", "once"),
			object("session_id", id, "origin", "https://a.example/path", "scope", "once")},
		{"POST", "/browser-origins/revoke", object("session_id", id, "origin", "https://a.example"), object("session_id", id)},
		{"GET", "/session-tabs?session_id=" + id, "", ""},
		{"POST", "/session-tabs", object("session_id", id, "tab_id", "t"), object("session_id", "x", "tab_id", "t")},
		{"GET", "/tab-owners?tab_id=t", "", ""},
		{"POST", "/tab-owners/claim", object("tab_id", "t", "queue", "q"), object("tab_id", "t", "queue", "")},
		{"POST", "/tab-owners/refresh", `{"tab_ids":["t"],"queue":"q"}`, `{"tab_ids":[""],"queue":"q"}`},
		{"POST", "/tab-owners/release", object("tab_id", "t", "queue", "q"), object("tab_id", "t")},
		{"POST", "/tab-owners/release-all", object("queue", "q"), object("queue", nil)},
		{"POST", "/tab-images/" + sha("x") + ".png/take", "", ""},
		{"GET", "/pairings/pending", "", ""},
		{"GET", "/pairings/paired-tab?principal_kind=oidc&principal_id=p", "", ""},
		{"POST", "/pairings", object("principal_kind", "oidc", "principal_id", "p", "fallback_label", "f", "code_hash", sha("c")),
			object("principal_kind", "oidc", "principal_id", "p", "fallback_label", "f", "code_hash", "123456")},
		{"POST", "/pairings/paired-with", `{"tab_ids":["t"]}`, `{"tab_ids":"t"}`},
		{"POST", "/pairings/" + id + "/accept", object("code_hash", sha("c"), "tab_id", "t"), object("code_hash", "123456", "tab_id", "t")},
		{"POST", "/pairings/" + id + "/deny", "", ""},
		{"POST", "/pairings/" + id + "/end", tab, `{}`},
		{"GET", "/mcp-tokens", "", ""},
		{"GET", "/mcp-tokens/" + id + "/live", "", ""},
		{"POST", "/mcp-tokens/verify", object("token_hash", sha("t")), object("token_hash", "not-a-hash")},
		{"POST", "/mcp-tokens", object("name", "n", "tier", "read", "token_hash", sha("t")), object("name", "n", "tier", "admin", "token_hash", sha("t"))},
		{"POST", "/mcp-tokens/" + id + "/revoke", "", ""},
	}
}

// A statement that fails is an error the agent sees: an empty list, a null token or a
// "nothing changed" would pass for the answer.
func TestAFailedStatementIsAnErrorNotAnEmptyAnswer(t *testing.T) {
	a := newAPI(t, refusalAreas)
	for _, table := range []string{"ai_sessions", "ai_session_resources", "ai_forgotten_subjects", "ai_activity_kinds",
		"ai_browser_session_origins", "ai_session_tabs", "ai_tab_owners", "ai_tab_images", "ai_browser_pairings", "ai_mcp_tokens"} {
		a.sql(`ALTER TABLE ` + table + ` RENAME TO ` + table + `_away`)
	}
	for _, c := range agentRequests(uuid()) {
		got := a.do(c.method, base+c.path, c.good)
		if got.status != 500 {
			t.Errorf("%s %s: %d %s", c.method, c.path, got.status, got.raw)
		}
		if strings.Contains(got.raw, "ai_") {
			t.Errorf("%s %s answers the server's own words: %s", c.method, c.path, got.raw)
		}
	}
}

// A request that is no good is refused by its field before any statement runs, a session or
// pairing id that is no UUID too.
func TestAMalformedRequestIsRefusedBeforeItIsStored(t *testing.T) {
	a := newAPI(t, refusalAreas)
	id := a.create(newSession())["id"].(string)
	stored := func() string {
		return fmt.Sprint(a.value(`SELECT jsonb_build_array(
			(SELECT jsonb_agg(s) FROM ai_sessions s), (SELECT count(*) FROM ai_session_resources),
			(SELECT count(*) FROM ai_activity_kinds WHERE retired_at IS NULL), (SELECT count(*) FROM ai_browser_session_origins),
			(SELECT count(*) FROM ai_session_tabs), (SELECT count(*) FROM ai_tab_owners),
			(SELECT count(*) FROM ai_browser_pairings), (SELECT count(*) FROM ai_mcp_tokens))::text`))
	}
	before := stored()
	refuse := func(method, path, body string) {
		t.Helper()
		if got := a.do(method, base+path, body); got.status != 422 || got.body["errors"] == nil {
			t.Errorf("%s %s %s: %d %s", method, path, body, got.status, got.raw)
		}
	}
	for _, c := range agentRequests(id) {
		if c.bad != "" {
			refuse(c.method, c.path, c.bad)
			refuse(c.method, c.path, "{")
			refuse(c.method, c.path, strings.TrimSuffix(c.good, "}")+`,"extra":1}`)
		}
		if strings.Contains(c.path, "/"+id) {
			refuse(c.method, strings.Replace(c.path, id, "not-a-uuid", 1), c.good)
		}
		if strings.Contains(c.path, "="+id) {
			refuse(c.method, strings.Replace(c.path, id, "not-a-uuid", 1), c.good)
		}
	}
	refuse("GET", "/session-starts?owner_id=browser&window_ms=1", "")
	refuse("GET", "/session-starts?owner_kind=browser&owner_id=browser", "")
	refuse("GET", "/session-starts?owner_kind=browser&window_ms=1", "")
	refuse("GET", "/pairings/paired-tab?principal_kind=browser&principal_id=p", "")
	refuse("GET", "/pairings/paired-tab?principal_kind=oidc", "")
	refuse("GET", "/tab-owners", "")
	expect(t, stored(), before)
}

// failing makes each statement of this kind on table that meets the condition fail.
func (a *api) failing(table, on, when string) {
	a.t.Helper()
	a.sql(`CREATE OR REPLACE FUNCTION refuse_it() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'refused by the test'; END $$`)
	a.sql(`CREATE TRIGGER refuse_it BEFORE ` + on + ` ON ` + table + ` FOR EACH ROW WHEN (` + when + `) EXECUTE FUNCTION refuse_it()`)
}

// A write of several statements that fails at a later one leaves what was there.
func TestAWriteThatFailsHalfWayLeavesWhatWasThere(t *testing.T) {
	a := newAPI(t, refusalAreas)
	fails := func(method, path, body string) {
		t.Helper()
		expect(t, a.do(method, base+path, body).status, 500)
	}
	id := a.create(newSession())["id"].(string)

	touch := func(tool string) map[string]any {
		return map[string]any{"tool": tool, "resource_type": "model", "resource_id": "m", "action": "created",
			"model_slug": nil, "before_id": nil, "after_id": nil}
	}
	a.failing("ai_session_resources", "INSERT", "NEW.tool = 'last'")
	fails("POST", "/sessions/"+id+"/resources", js(map[string]any{"rows": []any{touch("first"), touch("last")}}))
	expect(t, a.ok("GET", "/sessions/"+id+"/resources", "").raw, `{"resources":[]}`)

	a.ok("POST", "/activity-kinds", `{"kinds":[{"key":"agent.a","label":"A"},{"key":"agent.b","label":"B"}]}`)
	a.failing("ai_activity_kinds", "UPDATE", "NEW.label = 'B2'")
	fails("POST", "/activity-kinds", `{"kinds":[{"key":"agent.a","label":"A2"},{"key":"agent.b","label":"B2"}]}`)
	expect(t, a.text(`SELECT string_agg(label, ',' ORDER BY key) FROM ai_activity_kinds WHERE key IN ('agent.a', 'agent.b')`), "A,B")

	// The principal's paired tab is not lost to a pairing that failed.
	ask := func() string {
		return a.do("POST", base+"/pairings", object("principal_kind", "oidc", "principal_id", "p",
			"fallback_label", "f", "code_hash", sha("code"))).body["id"].(string)
	}
	first, second := ask(), ask()
	expect(t, a.ok("POST", "/pairings/"+first+"/accept", object("code_hash", sha("code"), "tab_id", "one")).body["result"], "ok")
	a.failing("ai_browser_pairings", "UPDATE", "NEW.tab_id = 'two'")
	fails("POST", "/pairings/"+second+"/accept", object("code_hash", sha("code"), "tab_id", "two"))
	expect(t, a.ok("GET", "/pairings/paired-tab?principal_kind=oidc&principal_id=p", "").body["pairing"].(map[string]any)["tab_id"], "one")
	expect(t, a.text(`SELECT status FROM ai_browser_pairings WHERE id = $1`, second), "pending")

	// A fork's row and its payload key go together.
	a.sql(`INSERT INTO ai_payload_keys (subject, dek_sealed, kek_id) VALUES ($1, '\x00', 'k1')`, "session-"+id)
	a.failing("ai_payload_keys", "DELETE", "true")
	fails("POST", "/sessions/"+id+"/discard", "")
	expect(t, a.count(`SELECT count(*) FROM ai_sessions WHERE id = $1`, id), 1)
}
