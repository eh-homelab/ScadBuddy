package main

import (
	"net/http"
	"strings"
	"testing"
)

// Caller fleet's read of the rotations and their checks (#8693; spec
// 2026-11-26-fleet-session-registry-and-rotator-design §6.8): the fleet chat server's
// GET /api/rotations reads it.

const rotationsPath = fleetBase + "/rotations"

// rotate records a rotation of dir on the test machine at at, and answers its id. An empty
// from or to names no credential.
func (l *logins) rotate(dir, from, to, at string) string {
	l.t.Helper()
	body := map[string]any{"machine_id": machineID, "config_dir": dir, "reason": "rate_limit", "rotated_at": at}
	if from != "" {
		body["from_credential_id"] = from
	}
	if to != "" {
		body["to_credential_id"] = to
	}
	return l.rotator("POST", "/rotations", mustJSON(body), 201).body["id"].(string)
}

// The fleet caller reads each rotation with its check and the credentials by id, name, kind and
// last 4 characters, never a secret. A credential that is gone is its id alone.
func TestTheFleetCallerReadsRotationsWithNoSecret(t *testing.T) {
	l := newLogins(t)
	from, to := l.add(loginOf(accountA, "from-AAAA")), l.add(loginOf(accountB, "to-BBBB"))
	id := l.rotate(homeDir, from, to, "2026-11-28T12:00:00Z")
	session := uuid()
	l.rotator("PUT", "/rotations/"+id, object("sessions",
		[]any{map[string]any{"session_id": session, "result": "passed", "at": "2026-11-28T12:00:05Z"}},
		"verified_at", "2026-11-28T12:00:06Z"), 200)
	gone := l.rotate("/home/elan/.claude-b", "c-gone", to, "2026-11-28T11:00:00Z")

	got := l.do("GET", rotationsPath, "", bearer(l.credential("fleet", "crud.fleet")))
	if got.status != 200 {
		t.Fatalf("GET rotations: %d %s", got.status, got.raw)
	}
	for _, secret := range []string{"sk-ant", "from-AAAA", "to-BBBB", "accessToken", "refreshToken", "secret",
		"sealed", "account", "@"} {
		if strings.Contains(got.raw, secret) {
			t.Errorf("the answer holds %q: %s", secret, got.raw)
		}
	}
	expect(t, got.body["more"], false)
	list := got.body["rotations"].([]any)
	if len(list) != 2 {
		t.Fatalf("rotations %s", got.raw)
	}
	first := list[0].(map[string]any)
	expect(t, []any{first["id"], first["machine_id"], first["config_dir"], first["reason"], first["rotated_at"],
		first["verified_at"], first["from_credential_id"], first["to_credential_id"]},
		[]any{id, machineID, homeDir, "rate_limit", "2026-11-28T12:00:00Z", "2026-11-28T12:00:06Z", from, to})
	expect(t, first["sessions"], []any{map[string]any{"session_id": session, "result": "passed",
		"at": "2026-11-28T12:00:05Z"}})
	machine := first["machine"].(map[string]any)
	expect(t, []any{len(machine), machine["id"], machine["hostname"]}, []any{2, machineID, "devbox"})
	cred := first["from_credential"].(map[string]any)
	expect(t, []any{len(cred), cred["id"], cred["kind"], cred["last4"]}, []any{4, from, "claude_login", "AAAA"})
	second := list[1].(map[string]any)
	expect(t, []any{second["id"], second["from_credential_id"], second["from_credential"], second["verified_at"],
		second["sessions"]}, []any{gone, "c-gone", nil, nil, []any{}})
	expect(t, second["to_credential"].(map[string]any)["last4"], "BBBB")
}

// A machine writes a rotation's ids, so one may name the agent's own credential: the read
// names only a fleet row, and gives an agent row by its id alone.
func TestARotationNamesOnlyAFleetCredential(t *testing.T) {
	l := newLogins(t)
	l.sql(`INSERT INTO ai_credentials (id, priority, kind, name, secret_sealed, dek_sealed, kek_id, last4)
		VALUES ('agent-cred', 0, 'claude_oauth_token', 'Agent only', '\x01', '\x02', 'kek', 'zzzz')`)
	l.rotate(homeDir, "agent-cred", "", "2026-11-28T09:00:00Z")
	got := l.do("GET", rotationsPath, "", bearer(l.credential("fleet", "crud.fleet")))
	if got.status != 200 || strings.Contains(got.raw, "Agent only") || strings.Contains(got.raw, "zzzz") {
		t.Fatalf("GET rotations: %d %s", got.status, got.raw)
	}
	r := got.body["rotations"].([]any)[0].(map[string]any)
	expect(t, []any{r["from_credential_id"], r["from_credential"]}, []any{"agent-cred", nil})
}

// The list pages newest first: limit, then after the last id read; machine_id narrows it.
func TestTheRotationsListPages(t *testing.T) {
	l := newLogins(t)
	ids := []string{
		l.rotate(homeDir, "", "", "2026-11-28T09:00:00Z"),
		l.rotate(homeDir, "", "", "2026-11-28T10:00:00Z"),
		l.rotate(homeDir, "", "", "2026-11-28T11:00:00Z"),
	}
	fleetCaller := l.credential("fleet", "crud.fleet")
	read := func(query string, status int) answer {
		t.Helper()
		got := l.do("GET", rotationsPath+query, "", bearer(fleetCaller))
		if got.status != status {
			t.Fatalf("GET rotations%s: %d %s, want %d", query, got.status, got.raw, status)
		}
		return got
	}
	idsOf := func(got answer) []any {
		out := []any{}
		for _, r := range got.body["rotations"].([]any) {
			out = append(out, r.(map[string]any)["id"])
		}
		return out
	}
	page := read("?limit=2", 200)
	expect(t, []any{idsOf(page), page.body["more"]}, []any{[]any{ids[2], ids[1]}, true})
	page = read("?limit=2&after="+ids[1], 200)
	expect(t, []any{idsOf(page), page.body["more"]}, []any{[]any{ids[0]}, false})
	expect(t, idsOf(read("?machine_id="+strings.Repeat("e", 64), 200)), []any{})
	expect(t, idsOf(read("?machine_id="+machineID+"&limit=1", 200)), []any{ids[2]})
	gone := read("?after="+uuid(), 404)
	expect(t, gone.body["reason"], "unknown-rotation")
	for _, bad := range []string{"?limit=0", "?limit=201", "?limit=x", "?after=nope", "?machine_id=ABC"} {
		read(bad, 422)
	}
}

// Only the fleet caller reads the rotations: the rotator's token and credentials, the agent, a
// person's tokens and no one are refused.
func TestOnlyTheFleetCallerReadsRotations(t *testing.T) {
	l := newLogins(t)
	l.rotate(homeDir, "", "", "2026-11-28T09:00:00Z")
	read, _ := accessToken(l.api, "read")
	write, _ := accessToken(l.api, "write")
	for name, token := range map[string]string{
		"the machine's fleet token": l.token,
		"a rotator credential":      l.credential("fleet-rotator", "crud.fleet", "crud.fleet-rotator"),
		"the agent":                 l.credential("agent", "crud.agent", "crud.fleet"),
		"a bootstrap proof":         rotatorCredential(l.api, "devbox"),
	} {
		if got := l.do("GET", rotationsPath, "", bearer(token)); got.status != 403 {
			t.Errorf("%s: %d %s", name, got.status, got.raw)
		}
	}
	// A person's read or write token is no service credential: the router refuses it first.
	for name, token := range map[string]string{"a read token": read, "a write token": write} {
		if got := l.do("GET", rotationsPath, "", bearer(token)); got.status != 401 || got.body["reason"] != "no_credential" {
			t.Errorf("%s: %d %s", name, got.status, got.raw)
		}
	}
	none := l.do("GET", rotationsPath, "", func(r *http.Request) { r.Header.Del("Authorization") })
	expect(t, none.status, 401)
}

// A session still pending once no continue can tell it and no check still waits reads as
// no-answer when it was told (fleetd lost its check, as on a restart), and as unreachable when
// it was never told (it has no at). A newer rotation's pending session stays.
func TestAStalePendingSessionReadsAsNoAnswerOrUnreachable(t *testing.T) {
	l := newLogins(t)
	old := l.rotate(homeDir, "", "", "2026-11-28T12:00:00Z")
	fresh := l.rotate("/home/elan/.claude-b", "", "", "2026-11-28T13:00:00Z")
	stale, never, waiting, passed := uuid(), uuid(), uuid(), uuid()
	l.rotator("PUT", "/rotations/"+old, object("sessions", []any{
		map[string]any{"session_id": stale, "result": "pending", "at": "2026-11-28T12:00:05Z"},
		map[string]any{"session_id": never, "result": "pending"},
		map[string]any{"session_id": passed, "result": "passed", "at": "2026-11-28T12:00:05Z"}}), 200)
	l.named(fresh, waiting)
	l.sql(`UPDATE fleet_rotations SET created_at = now() - interval '2 hours' WHERE id = $1`, old)

	got := l.do("GET", rotationsPath, "", bearer(l.credential("fleet", "crud.fleet")))
	if got.status != 200 {
		t.Fatalf("GET rotations: %d %s", got.status, got.raw)
	}
	results := map[string]any{}
	for _, r := range got.body["rotations"].([]any) {
		for _, s := range r.(map[string]any)["sessions"].([]any) {
			e := s.(map[string]any)
			results[e["session_id"].(string)] = e["result"]
		}
	}
	expect(t, results, map[string]any{stale: "no-answer", never: "unreachable", passed: "passed",
		waiting: "pending"})
}
