package main

import (
	"slices"
	"strings"
	"testing"
)

func (a *api) read(id string) map[string]any {
	a.t.Helper()
	return a.ok("GET", "/sessions/"+id, "").body["session"].(map[string]any)
}

// The agent's choices for a session replace the ones before them, so one left out is unset.
func TestASessionsAgentChoicesAreReplacedWhole(t *testing.T) {
	a := agentAPI(t)
	id := a.create(newSession())["id"].(string)
	other := a.create(newSession())["id"].(string)
	expect(t, a.ok("POST", "/sessions/"+id+"/agent",
		object("model", "claude-opus-4[1m]", "effort", "high", "type", "analyzer")).raw, `{"ok":true}`)
	row := a.read(id)
	expect(t, []any{row["agent_model"], row["agent_effort"], row["agent_type"]}, []any{"claude-opus-4[1m]", "high", "analyzer"})
	a.ok("POST", "/sessions/"+id+"/agent", object("effort", "low"))
	row = a.read(id)
	expect(t, []any{row["agent_model"], row["agent_effort"], row["agent_type"]}, []any{nil, "low", nil})
	expect(t, a.read(other)["agent_effort"], nil)
	for _, bad := range []string{object("effort", "extreme"), object("type", "Analyzer"), object("model", "a b")} {
		expect(t, a.do("POST", base+"/sessions/"+id+"/agent", bad).status, 422)
	}
	expect(t, a.read(id)["agent_effort"], "low")
}

// An offer is for one person and a time: another person, or the same one too late, does not
// get the session.
func TestAnOfferIsTakenOnlyByWhomItNamesAndInItsTime(t *testing.T) {
	a := agentAPI(t)
	id := a.create(newSession())["id"].(string)
	owner := map[string]any{"kind": "browser", "id": "browser"}
	guest := map[string]any{"kind": "bearer", "id": "token:42"}
	stranger := map[string]any{"kind": "oidc", "id": "someone", "label": "Someone"}
	offer := func() {
		expect(t, a.ok("POST", "/sessions/"+id+"/offer", js(map[string]any{
			"owner": owner, "to": tokenOwner, "ttl_ms": 60000})).raw, `{"changed":true}`)
	}
	transfer := func(from, to map[string]any, accepting bool) string {
		return a.ok("POST", "/sessions/"+id+"/owner", js(map[string]any{
			"owner": from, "to": to, "accepting": accepting})).raw
	}
	sees := func(who map[string]any) bool {
		listed := a.ok("POST", "/sessions/list", js(map[string]any{
			"principal": map[string]any{"kind": who["kind"], "id": who["id"]}})).body["sessions"].([]any)
		return len(listed) == 1
	}

	expect(t, transfer(owner, tokenOwner, true), `{"changed":false}`) // no offer yet
	offer()
	expect(t, []bool{sees(owner), sees(guest), sees(stranger)}, []bool{true, true, false})
	expect(t, transfer(owner, stranger, true), `{"changed":false}`)

	a.sql(`UPDATE ai_sessions SET pending_owner_until = now() - interval '1 second' WHERE id = $1`, id)
	expect(t, a.read(id)["offer_id"], nil)
	expect(t, sees(guest), false)
	expect(t, transfer(owner, tokenOwner, true), `{"changed":false}`)

	offer()
	expect(t, a.ok("POST", "/sessions/"+id+"/offer/cancel", js(map[string]any{
		"to": map[string]any{"kind": "oidc", "id": "someone"}})).raw, `{"changed":false}`)
	expect(t, a.ok("POST", "/sessions/"+id+"/offer/cancel", js(map[string]any{"to": guest})).raw, `{"changed":true}`)
	expect(t, transfer(owner, tokenOwner, true), `{"changed":false}`)

	expect(t, transfer(guest, tokenOwner, false), `{"changed":false}`) // not the owner
	expect(t, a.read(id)["owner_id"], "browser")
	expect(t, transfer(owner, tokenOwner, false), `{"changed":true}`)
	// Its creator still sees it; the row keeps who that was.
	expect(t, []bool{sees(owner), sees(guest)}, []bool{true, true})
	expect(t, a.read(id)["creator_id"], "browser")
}

func TestOnlyTheOwnerRaisesABudget(t *testing.T) {
	a := agentAPI(t)
	id := a.create(newSession("owner", tokenOwner))["id"].(string)
	raise := func(kind, who string, add, most float64) string {
		return a.ok("POST", "/sessions/"+id+"/budget", js(map[string]any{
			"by": map[string]any{"kind": kind, "id": who}, "add_usd": add, "max_usd": most})).raw
	}
	expect(t, raise("bearer", "token:43", 1, 100), `{"budget_usd":null}`)
	expect(t, raise("oidc", "token:42", 1, 100), `{"budget_usd":null}`)
	expect(t, raise("browser", "browser", 1, 100), `{"budget_usd":null}`)
	expect(t, a.read(id)["budget_usd"], 5.0)
	expect(t, raise("bearer", "token:42", 0.01, 5), `{"budget_usd":null}`)
	expect(t, raise("bearer", "token:42", 5, 10), `{"budget_usd":10}`)
}

func TestTheListFiltersByEachField(t *testing.T) {
	a := agentAPI(t)
	make := func(name string, extra ...any) string {
		return a.create(newSession(append(extra, "title", name)...))["id"].(string)
	}
	done, archived, tool := make("done"), make("archived"), make("tool", "origin", "mcp")
	a.sql(`UPDATE ai_sessions SET status = 'done' WHERE id = $1`, done)
	a.sql(`UPDATE ai_sessions SET archived_at = now() WHERE id = $1`, archived)
	a.sql(`INSERT INTO ai_session_resources (session_id, tool, resource_type, resource_id, action, model_slug) VALUES
		($1, 'render', 'output', 'o1', 'created', 'bracket'), ($2, 'preset', 'preset', 'bracket', 'created', 'lid')`, done, tool)
	list := func(filter map[string]any) []string {
		filter["principal"] = nil
		titles := []string{}
		for _, s := range a.ok("POST", "/sessions/list", js(filter)).body["sessions"].([]any) {
			titles = append(titles, s.(map[string]any)["title"].(string))
		}
		slices.Sort(titles)
		return titles
	}
	resource := func(kind, id string) map[string]any {
		return map[string]any{"resource": map[string]any{"type": kind, "id": id}}
	}
	expect(t, list(map[string]any{}), []string{"done", "tool"})
	expect(t, list(map[string]any{"archived": "only"}), []string{"archived"})
	expect(t, list(map[string]any{"archived": "include"}), []string{"archived", "done", "tool"})
	expect(t, list(map[string]any{"status": "done"}), []string{"done"})
	expect(t, list(map[string]any{"origin": "mcp"}), []string{"tool"})
	expect(t, list(map[string]any{"limit": 1}), []string{"tool"})
	// A model is found by each resource of it; another resource by its own kind and id.
	expect(t, list(resource("model", "bracket")), []string{"done"})
	expect(t, list(resource("preset", "bracket")), []string{"tool"})
	expect(t, list(resource("output", "bracket")), []string{})
	// A name in the search is found in a file's path too, and only a file of an accepted type.
	a.sql(`INSERT INTO ai_session_files (workspace, session_id, path, media_type, data, sha256, size)
		VALUES ('session:' || $1::text, $1::text::uuid, 'out/lid.stl', 'model/stl', 'x', $2, 1)`, tool, strings.Repeat("0", 64))
	expect(t, list(map[string]any{"search": "LID"}), []string{"tool"})
	expect(t, list(map[string]any{"search": "lid", "accept": []string{"model/stl"}}), []string{"tool"})
	expect(t, list(map[string]any{"search": "lid", "accept": []string{"image/png"}}), []string{})
	expect(t, list(map[string]any{"search": "lid", "accept": []string{".3mf", "model/*"}}), []string{"tool"})
}

// The limit on a scope is on the bytes Python's json.dumps gives it, so that a session one of
// the two servers takes, the other takes as well. Each length here is json.dumps's own.
func TestAScopesSizeIsPythons(t *testing.T) {
	a := agentAPI(t)
	const most = 64 * 1024
	// json.dumps({"v": [...], "x": ""}) without the characters of x.
	fixed := map[string]any{"v": []any{nil, true, false, 1.5, map[string]any{"k": 1, "l": 2}, "\"\\\n\t\r\b\f\x01"}}
	const rest = len(`{"v": [null, true, false, 1.5, {"k": 1, "l": 2}, "\"\\\n\t\r\b\f\u0001"], "x": ""}`)
	for name, c := range map[string]struct {
		char  string
		bytes int
	}{
		"a letter": {"a", 1}, "a quote": {`"`, 2}, "a newline": {"\n", 2}, "a control character": {"\x1f", 6},
		"a delete character": {"\x7f", 6}, "an accent": {"é", 6}, "an emoji": {"😀", 12},
	} {
		room := most - rest
		fits := strings.Repeat(c.char, room/c.bytes) + strings.Repeat("a", room%c.bytes)
		scope := map[string]any{"v": fixed["v"], "x": fits}
		if got := a.do("POST", base+"/sessions", js(newSession("scope", scope))); got.status != 200 {
			t.Errorf("%s: a scope of the most bytes answered %d", name, got.status)
		}
		scope["x"] = fits + "a"
		if got := a.do("POST", base+"/sessions", js(newSession("scope", scope))); got.status != 422 {
			t.Errorf("%s: a scope one byte over answered %d", name, got.status)
		}
	}
}

// sharedFile makes a workspace file of the session that names shared bytes.
func (a *api) sharedFile(session, path, data string) {
	a.t.Helper()
	a.sql(`INSERT INTO ai_session_file_bytes (sha256, data) VALUES ($1, $2) ON CONFLICT DO NOTHING`, sha(data), []byte(data))
	a.sql(`INSERT INTO ai_session_files (workspace, session_id, path, media_type, bytes_sha256, sha256, size)
		VALUES ('session:' || $1::text, $1::text::uuid, $2, 'text/plain', $3, $3, $4)`, session, path, sha(data), len(data))
}

// A forget takes the session's words and the bytes that were its alone. Bytes another
// session's file names, and another session's rows, stay.
func TestAForgetTakesTheBytesThatWereTheSessionsAlone(t *testing.T) {
	a := agentAPI(t)
	gone, kept := a.create(newSession())["id"].(string), a.create(newSession())["id"].(string)
	a.sharedFile(gone, "own.txt", "its own")
	a.sharedFile(gone, "both.txt", "shared")
	a.sharedFile(kept, "both.txt", "shared")
	for _, session := range []string{gone, kept} {
		a.sql(`INSERT INTO ai_session_entries (project_key, session_id, entry) VALUES ('p', $1, '{}'), ('p', $1, '{}')`, session)
	}
	rows := func() []int {
		return []int{a.count(`SELECT count(*) FROM ai_sessions`), a.count(`SELECT count(*) FROM ai_session_entries`),
			a.count(`SELECT count(*) FROM ai_session_files`), a.count(`SELECT count(*) FROM ai_session_file_bytes`)}
	}

	refused := a.do("POST", base+"/sessions/"+gone+"/forget-rows", "")
	expect(t, refused.status, 409)
	expect(t, rows(), []int{2, 4, 3, 2})

	a.sql(`INSERT INTO ai_forgotten_subjects (subject) VALUES ($1)`, "session-"+gone)
	expect(t, a.ok("POST", "/sessions/"+gone+"/forget-rows", "").raw, `{"rows":3}`)
	expect(t, rows(), []int{1, 2, 1, 1})
	expect(t, a.text(`SELECT convert_from(data, 'UTF8') FROM ai_session_file_bytes`), "shared")
	// The agent asks again when it did not hear the answer.
	expect(t, a.ok("POST", "/sessions/"+gone+"/forget-rows", "").raw, `{"rows":0}`)
}

// Bytes that cannot go yet are the sweep's to take: the session is gone all the same, and
// its warm process hears of it.
func TestAForgetIsDoneWhenItsBytesCannotGoYet(t *testing.T) {
	a := agentAPI(t)
	id := a.create(newSession())["id"].(string)
	a.sharedFile(id, "own.txt", "its own")
	a.sql(`INSERT INTO ai_forgotten_subjects (subject) VALUES ($1)`, "session-"+id)
	a.failing("ai_session_file_bytes", "DELETE", "true")
	evict := listen(t, a, "scadbuddy_warm_evict")
	expect(t, a.ok("POST", "/sessions/"+id+"/forget-rows", "").raw, `{"rows":1}`)
	expect(t, evict(), []string{id})
	expect(t, a.count(`SELECT count(*) FROM ai_sessions`), 0)
	expect(t, a.count(`SELECT count(*) FROM ai_session_file_bytes`), 1)
}

// A forget whose rows cannot go is an error, takes nothing, and evicts nothing.
func TestAForgetThatFailsTakesNothing(t *testing.T) {
	a := agentAPI(t)
	id := a.create(newSession())["id"].(string)
	a.sharedFile(id, "own.txt", "its own")
	a.sql(`INSERT INTO ai_session_entries (project_key, session_id, entry) VALUES ('p', $1, '{}')`, id)
	a.sql(`INSERT INTO ai_forgotten_subjects (subject) VALUES ($1)`, "session-"+id)
	a.failing("ai_sessions", "DELETE", "true")
	evict := listen(t, a, "scadbuddy_warm_evict")
	expect(t, a.do("POST", base+"/sessions/"+id+"/forget-rows", "").status, 500)
	expect(t, evict(), []string(nil))
	expect(t, a.count(`SELECT count(*) FROM ai_session_entries`), 1)
	expect(t, a.count(`SELECT count(*) FROM ai_session_file_bytes`), 1)
}
