package main

import (
	"net/http"
	"strings"
	"testing"
)

func (a *api) ask(principal, code string) answer {
	a.t.Helper()
	return a.do("POST", base+"/pairings", object("principal_kind", "oidc", "principal_id", principal,
		"fallback_label", principal, "code_hash", sha(code)))
}

func (a *api) accept(id, code, tab string) any {
	a.t.Helper()
	return a.ok("POST", "/pairings/"+id+"/accept", object("code_hash", sha(code), "tab_id", tab)).body["result"]
}

func (a *api) pairedTab(principal string) any {
	a.t.Helper()
	pairing, ok := a.ok("GET", "/pairings/paired-tab?principal_kind=oidc&principal_id="+principal, "").body["pairing"].(map[string]any)
	if !ok {
		return nil
	}
	return pairing["tab_id"]
}

// Past its time a request cannot be accepted, with the right code too, and a pairing drives
// no tab.
func TestAPairingPastItsTimeDrivesNothing(t *testing.T) {
	a := newAPI(t, storeAreas)
	late := a.ask("p", "code").body["id"].(string)
	a.sql(`UPDATE ai_browser_pairings SET expires_at = now() - interval '1 second' WHERE id = $1`, late)
	expect(t, a.ok("GET", "/pairings/pending", "").raw, `{"pairings":[]}`)
	expect(t, a.accept(late, "code", "tab"), "gone")
	expect(t, a.pairedTab("p"), nil)

	id := a.ask("p", "code").body["id"].(string)
	expect(t, a.accept(id, "code", "tab"), "ok")
	expect(t, a.pairedTab("p"), "tab")
	a.sql(`UPDATE ai_browser_pairings SET expires_at = now() - interval '1 second' WHERE id = $1`, id)
	expect(t, a.pairedTab("p"), nil)
	expect(t, a.ok("POST", "/pairings/paired-with", `{"tab_ids":["tab"]}`).raw, `{"pairings":[]}`)
}

func TestAPrincipalDrivesOneTabAndADeniedRequestNone(t *testing.T) {
	a := newAPI(t, storeAreas)
	first, second, other := a.ask("p", "one").body["id"].(string), a.ask("p", "two").body["id"].(string), a.ask("q", "q").body["id"].(string)
	expect(t, a.accept(first, "one", "tab-1"), "ok")
	expect(t, a.accept(other, "q", "tab-q"), "ok")
	expect(t, a.accept(second, "two", "tab-2"), "ok")
	expect(t, a.pairedTab("p"), "tab-2")
	expect(t, a.pairedTab("q"), "tab-q")
	expect(t, a.text(`SELECT status FROM ai_browser_pairings WHERE id = $1`, first), "ended")

	denied := a.ask("p", "three").body["id"].(string)
	expect(t, a.ok("POST", "/pairings/"+denied+"/deny", "").raw, `{"done":true}`)
	expect(t, a.accept(denied, "three", "tab-3"), "gone")
	expect(t, a.pairedTab("p"), "tab-2")
}

// Requests from many callers are capped together, and what is past its use is dropped.
func TestPairingRequestsAreCappedAndTheOldOnesGo(t *testing.T) {
	a := newAPI(t, storeAreas)
	insert := `INSERT INTO ai_browser_pairings (id, principal_kind, principal_id, principal_label, code_hash, status, expires_at, ended_at)
		SELECT gen_random_uuid(), 'oidc', 'caller-' || n, 'l', $1, $2, now() + $3::text::interval, now() + $4::text::interval
		FROM generate_series(1, $5::int) n`
	a.sql(insert, sha("c"), "pending", "4 minutes", nil, 19)
	a.sql(insert, sha("c"), "pending", "-1 minute", nil, 5) // past their time: they hold no place
	a.sql(insert, sha("c"), "pending", "-2 days", nil, 3)
	a.sql(insert, sha("c"), "denied", "1 hour", "-2 days", 7)
	a.sql(insert, sha("c"), "denied", "1 hour", "-1 hour", 1)
	expect(t, a.ask("new", "code").status, 201)
	expect(t, a.count(`SELECT count(*) FROM ai_browser_pairings WHERE status = 'denied'`), 1)
	expect(t, a.count(`SELECT count(*) FROM ai_browser_pairings WHERE status = 'pending'`), 25)
	full := a.ask("another", "code")
	expect(t, full.status, 409)
	expect(t, full.body["reason"], "pairing-refused")
	expect(t, strings.Contains(full.body["detail"].(string), "too many pairing requests"), true)
}

// A token past its time is no token to each route that judges one, and its use is not stamped.
func TestAnMCPTokenPastItsTimeIsNoToken(t *testing.T) {
	a := newAPI(t, storeAreas)
	id := a.do("POST", base+"/mcp-tokens", object("name", "n", "tier", "outward", "token_hash", sha("t"),
		"approval_grant", true, "expires_at", "2099-01-01T00:00:00Z")).body["token"].(map[string]any)["id"].(string)
	expect(t, a.ok("GET", "/mcp-tokens/"+id+"/live", "").raw, `{"tier":"outward","approval_grant":true}`)
	a.sql(`UPDATE ai_mcp_tokens SET expires_at = now() - interval '1 second' WHERE id = $1`, id)
	expect(t, a.ok("POST", "/mcp-tokens/verify", object("token_hash", sha("t"))).raw, `{"token":null}`)
	expect(t, a.ok("GET", "/mcp-tokens/"+id+"/live", "").raw, `{"tier":null,"approval_grant":false}`)
	listed := a.ok("GET", "/mcp-tokens", "").body["tokens"].([]any)[0].(map[string]any)
	expect(t, listed["last_used_at"], nil)
	expect(t, listed["revoked_at"], nil)
	if _, told := listed["token_hash"]; told {
		t.Error("the list gives the token's hash")
	}
}

// An image nobody took in its time is gone, and the next write or read drops it.
func TestATabImageNobodyTookIsDropped(t *testing.T) {
	a := newAPI(t, storeAreas)
	old, fresh := sha("old")+".gif", sha("fresh")+".webp"
	insert := `INSERT INTO ai_tab_images (name, media_type, bytes, stored_at) VALUES ($1, 'image/gif', 'old', now() - interval '11 minutes')`
	a.sql(insert, old)
	expect(t, a.do("POST", base+"/tab-images/"+old+"/take", "").status, 204)
	expect(t, a.count(`SELECT count(*) FROM ai_tab_images`), 0)

	a.sql(insert, old)
	put := a.do("PUT", base+"/tab-images/"+fresh, "fresh", func(r *http.Request) { r.Header.Set("Content-Type", "image/webp") })
	expect(t, put.status, 204)
	expect(t, a.text(`SELECT string_agg(name, ',') FROM ai_tab_images`), fresh)
	// Another image's read leaves it.
	expect(t, a.do("POST", base+"/tab-images/"+old+"/take", "").status, 204)
	took := a.do("POST", base+"/tab-images/"+fresh+"/take", "")
	expect(t, took.raw, "fresh")
	expect(t, took.header.Get("Content-Type"), "image/webp")
}

func TestApprovedOriginsAreListedForOneSessionOrAll(t *testing.T) {
	a := newAPI(t, storeAreas)
	one, two := a.session(nil), a.session(nil)
	for session, origin := range map[string]string{one: "https://one.example", two: "https://two.example"} {
		a.ok("POST", "/browser-origins/approve", object("session_id", session, "origin", origin, "scope", "session"))
	}
	origins := func(query string) []any {
		var out []any
		for _, row := range a.ok("GET", "/browser-origins/approved"+query, "").body["approved"].([]any) {
			out = append(out, row.(map[string]any)["origin"])
		}
		return out
	}
	expect(t, len(origins("")), 2)
	expect(t, origins("?session_id="+two), []any{"https://two.example"})
	expect(t, a.do("GET", base+"/browser-origins/approved?session_id=x", "").status, 422)
	// A session's revoke is its own.
	expect(t, a.ok("POST", "/browser-origins/revoke", object("session_id", one, "origin", "https://two.example")).raw, `{"done":false}`)
	expect(t, len(origins("")), 2)
}
