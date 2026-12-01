package main

import (
	"strings"
	"testing"
	"time"
)

// The continue message after a rotation (#7990; spec
// 2026-11-26-fleet-session-registry-and-rotator-design §6.7): the machine asks core, with its
// own fleet token, to tell the sessions its rotation names. Core writes the fixed text from the
// rotation's row and posts it as the virtual sender `rotator`.

// liveOn writes a live session's row on the test machine with the machine's token.
func (l *logins) liveOn(session string) {
	l.t.Helper()
	l.rotator("PUT", onMachine+session, sessionBody(), 200)
}

// name sets a credential's name, as a person would in Settings.
func (l *logins) name(credential, name string) {
	l.t.Helper()
	l.sql(`UPDATE ai_credentials SET name = $2 WHERE id = $1`, credential, name)
}

// named writes the rotation's told sessions, each pending.
func (l *logins) named(rotation string, sessions ...string) {
	l.t.Helper()
	list := []any{}
	for _, s := range sessions {
		list = append(list, map[string]any{"session_id": s, "result": "pending"})
	}
	l.rotator("PUT", "/rotations/"+rotation, object("sessions", list), 200)
}

func continuePath(rotation string) string { return "/rotations/" + rotation + "/continue" }

// The machine's continue tells each pending session its rotation names, once, from `rotator`,
// with the text core builds from the rotation's row; a session with no fleet agent is marked
// unreachable.
func TestContinueTellsTheRotationsSessionsFromTheRotator(t *testing.T) {
	l := newLogins(t)
	to := l.add(loginOf(accountB, "to-BBBB"))
	l.name(to, "Max B")
	id := l.rotate(homeDir, "", to, nowUTC())
	told, gone := uuid(), uuid()
	l.liveOn(told)
	l.liveOn(gone)
	// An ended session has no fleet agent: no fleet chat can tell it.
	l.sql(`DELETE FROM fleet_agents WHERE session_id = $1`, gone)
	l.named(id, told, gone)

	got := l.rotator("POST", continuePath(id), object("machine_id", machineID), 200)
	results := map[string]any{}
	for _, s := range got.body["rotation"].(map[string]any)["sessions"].([]any) {
		e := s.(map[string]any)
		results[e["session_id"].(string)] = e["result"]
		if e["at"] == nil {
			t.Errorf("session %s has no at: %s", e["session_id"], got.raw)
		}
	}
	expect(t, results, map[string]any{told: "pending", gone: "unreachable"})
	expect(t, len(got.body["told"].([]any)), 1)
	expect(t, got.body["told"].([]any)[0].(map[string]any)["session_id"], told)

	msgs, _ := l.inboxOf(told)
	expect(t, len(msgs), 1)
	expect(t, msgs[0]["from"], "rotator")
	expect(t, msgs[0]["text"], "The Claude login on devbox moved to Max B. Continue the task you were doing.")
	expect(t, l.audits("fleet.continue"), 1)

	// Asked again, core tells no one twice.
	again := l.rotator("POST", continuePath(id), object("machine_id", machineID), 200)
	expect(t, len(again.body["told"].([]any)), 0)
	msgs, _ = l.inboxOf(told)
	expect(t, len(msgs), 0)
}

// A rotation whose credential has no fleet name says "another login".
func TestContinueWithNoCredentialNameSaysAnotherLogin(t *testing.T) {
	l := newLogins(t)
	id := l.rotate(homeDir, "", "c-gone", nowUTC())
	s := uuid()
	l.liveOn(s)
	l.named(id, s)
	l.rotator("POST", continuePath(id), object("machine_id", machineID), 200)
	msgs, _ := l.inboxOf(s)
	expect(t, msgs[0]["text"], "The Claude login on devbox moved to another login. Continue the task you were doing.")
}

// A machine tells only its own rotation's sessions, and only those on that machine: another
// machine's rotation, another machine's session and a session the rotation does not name are
// never told. The machine's token never posts free text as `rotator` either.
func TestAMachineCannotContinueAnotherMachinesSessions(t *testing.T) {
	l := newLogins(t)
	laptop, laptopToken := l.laptop()
	mine := l.rotate(homeDir, "", "", nowUTC())
	own, notNamed := uuid(), uuid()
	l.liveOn(own)
	l.liveOn(notNamed)

	// The laptop's session, named in this machine's rotation, is not this machine's; a session
	// with no row anywhere is not either. Neither is told: each is unreachable, and the
	// rotation's own session is told all the same.
	theirs, unknown := uuid(), uuid()
	expect(t, l.do("PUT", rotatorBase+hostPath(laptop, theirs), sessionBody(), bearer(laptopToken)).status, 200)
	l.named(mine, own, theirs, unknown)
	mixed := l.rotator("POST", continuePath(mine), object("machine_id", machineID), 200)
	results := map[string]any{}
	for _, s := range mixed.body["rotation"].(map[string]any)["sessions"].([]any) {
		e := s.(map[string]any)
		results[e["session_id"].(string)] = e["result"]
	}
	expect(t, results, map[string]any{own: "pending", theirs: "unreachable", unknown: "unreachable"})
	expect(t, len(mixed.body["told"].([]any)), 1)
	for s, n := range map[string]int{own: 1, theirs: 0, notNamed: 0} {
		msgs, _ := l.inboxOf(s)
		expect(t, len(msgs), n)
	}

	// The laptop cannot continue this machine's rotation, naming either machine.
	mine = l.rotate(homeDir, "", "", nowUTC())
	l.named(mine, own)
	for _, machine := range []string{laptop, machineID} {
		got := l.do("POST", rotatorBase+continuePath(mine), object("machine_id", machine), bearer(laptopToken))
		if got.status != 403 {
			t.Errorf("the laptop naming %s: %d %s", machine[:4], got.status, got.raw)
		}
	}
	msgs, _ := l.inboxOf(own)
	expect(t, len(msgs), 0)

	// Its own continue tells the named session and not the other.
	l.rotator("POST", continuePath(mine), object("machine_id", machineID), 200)
	msgs, _ = l.inboxOf(own)
	expect(t, len(msgs), 1)
	msgs, _ = l.inboxOf(notNamed)
	expect(t, len(msgs), 0)

	// The token still cannot post a virtual message of its own.
	free := l.do("POST", rotatorBase+"/virtual-messages",
		object("sender", "rotator", "agent", handle(notNamed), "text", "anything"), bearer(l.token))
	if free.status == 200 {
		t.Fatalf("a fleet token posted as rotator: %s", free.raw)
	}
	for _, bad := range []string{
		object("machine_id", machineID, "text", "free text"),
		object("machine_id", machineID, "sessions", []any{notNamed}),
	} {
		if got := l.do("POST", rotatorBase+continuePath(mine), bad, bearer(l.token)); got.status != 422 {
			t.Errorf("body %s: %d %s", bad, got.status, got.raw)
		}
	}
	expect(t, l.do("POST", rotatorBase+continuePath(uuid()), object("machine_id", machineID),
		bearer(l.token)).body["reason"], "unknown-rotation")
}

// A rotation an hour old is no longer continued.
func TestAnOldRotationIsNotContinued(t *testing.T) {
	l := newLogins(t)
	id := l.rotate(homeDir, "", "", "2026-01-01T00:00:00Z")
	s := uuid()
	l.liveOn(s)
	l.named(id, s)
	got := l.rotator("POST", continuePath(id), object("machine_id", machineID), 409)
	expect(t, got.body["reason"], "rotation-too-old")
	if msgs, _ := l.inboxOf(s); len(msgs) != 0 || strings.Contains(got.raw, "Continue") {
		t.Fatalf("told: %v %s", msgs, got.raw)
	}
}

// A machine cannot keep a rotation open past the hour with a rotated_at in the future: core
// refuses one past a small skew, and one inside the skew is bounded by core's created_at.
func TestAFutureRotatedAtDoesNotStretchTheHour(t *testing.T) {
	l := newLogins(t)
	body := mustJSON(map[string]any{"machine_id": machineID, "config_dir": homeDir, "reason": "rate_limit",
		"rotated_at": time.Now().Add(24 * time.Hour).UTC().Format(time.RFC3339)})
	expect(t, l.rotator("POST", "/rotations", body, 422).body["reason"], "rotated-at-in-future")

	id := l.rotate(homeDir, "", "", time.Now().Add(2*time.Minute).UTC().Format(time.RFC3339))
	s := uuid()
	l.liveOn(s)
	l.named(id, s)
	l.sql(`UPDATE fleet_rotations SET created_at = now() - interval '61 minutes', rotated_at = now() + interval '1 day'
		WHERE id = $1`, id)
	got := l.rotator("POST", continuePath(id), object("machine_id", machineID), 409)
	expect(t, got.body["reason"], "rotation-too-old")
	if msgs, _ := l.inboxOf(s); len(msgs) != 0 {
		t.Fatalf("told: %v", msgs)
	}
}

// inboxOf is a session's inbox as fleet chat reads it, with the fleet caller.
func (l *logins) inboxOf(session string) ([]map[string]any, bool) {
	l.t.Helper()
	got := l.do("GET", fleetBase+"/agents/"+session+"/inbox", "", bearer(l.credential("fleet", "crud.fleet")))
	if got.status != 200 {
		l.t.Fatalf("inbox: %d %s", got.status, got.raw)
	}
	var msgs []map[string]any
	for _, m := range got.body["messages"].([]any) {
		msgs = append(msgs, m.(map[string]any))
	}
	return msgs, got.body["more"].(bool)
}

func nowUTC() string { return time.Now().UTC().Format(time.RFC3339) }

// A machine's PUT cannot undo a told session: core keeps a stored at and a stored result past
// pending, and a dropped told session comes back, so a later continue tells no one again.
func TestAPutCannotResetAToldSession(t *testing.T) {
	l := newLogins(t)
	to := l.add(loginOf(accountB, "to-BBBB"))
	id := l.rotate(homeDir, "", to, nowUTC())
	told, other := uuid(), uuid()
	l.liveOn(told)
	l.liveOn(other)
	l.named(id, told)
	l.rotator("POST", continuePath(id), object("machine_id", machineID), 200)
	_, _ = l.inboxOf(told)

	// The PUT names the told session pending with no at, then drops it for another.
	l.named(id, told)
	again := l.rotator("POST", continuePath(id), object("machine_id", machineID), 200)
	expect(t, len(again.body["told"].([]any)), 0)
	l.named(id, other)
	stored := l.rotator("POST", continuePath(id), object("machine_id", machineID), 200)
	toldIDs := []any{}
	for _, s := range stored.body["told"].([]any) {
		toldIDs = append(toldIDs, s.(map[string]any)["session_id"])
	}
	expect(t, toldIDs, []any{other})
	msgs, _ := l.inboxOf(told)
	expect(t, len(msgs), 0)

	// A result past pending stays: a PUT of pending does not reopen it.
	l.rotator("PUT", "/rotations/"+id, object("sessions", []any{
		map[string]any{"session_id": told, "result": "passed", "at": nowUTC()}}), 200)
	back := l.rotator("PUT", "/rotations/"+id, object("sessions", []any{
		map[string]any{"session_id": told, "result": "pending"}}), 200)
	results := map[string]any{}
	for _, s := range back.body["sessions"].([]any) {
		e := s.(map[string]any)
		results[e["session_id"].(string)] = e["result"]
		if e["at"] == nil {
			t.Errorf("session %s lost its at: %s", e["session_id"], back.raw)
		}
	}
	expect(t, results, map[string]any{told: "passed", other: "pending"})
}

// A machine's PUT cannot mark a told session unreachable: unreachable says the session was never
// told, so core keeps the stored result (pending, or the one past it) and the stored at.
func TestAPutCannotMarkAToldSessionUnreachable(t *testing.T) {
	l := newLogins(t)
	to := l.add(loginOf(accountB, "to-BBBB"))
	id := l.rotate(homeDir, "", to, nowUTC())
	waiting, answered := uuid(), uuid()
	l.liveOn(waiting)
	l.liveOn(answered)
	l.named(id, waiting, answered)
	l.rotator("POST", continuePath(id), object("machine_id", machineID), 200)
	l.rotator("PUT", "/rotations/"+id, object("sessions", []any{
		map[string]any{"session_id": waiting, "result": "pending"},
		map[string]any{"session_id": answered, "result": "passed", "at": nowUTC()}}), 200)

	back := l.rotator("PUT", "/rotations/"+id, object("sessions", []any{
		map[string]any{"session_id": waiting, "result": "unreachable"},
		map[string]any{"session_id": answered, "result": "unreachable"}}), 200)
	results := map[string]any{}
	for _, s := range back.body["sessions"].([]any) {
		e := s.(map[string]any)
		results[e["session_id"].(string)] = e["result"]
		if e["at"] == nil {
			t.Errorf("session %s lost its at: %s", e["session_id"], back.raw)
		}
	}
	expect(t, results, map[string]any{waiting: "pending", answered: "passed"})
}
