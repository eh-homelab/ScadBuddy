package main

import (
	"strings"
	"testing"
)

// A person's continue (#8693 part 2; spec 2026-11-26-fleet-session-registry-and-rotator-design
// §6.8): the fleet chat server's POST /api/continue asks core, as caller fleet, to tell every
// live session, one machine's, or one session the fixed text from `rotator`. The body names
// only the target; core allows one continue a minute per target.

const continueTargetPath = fleetBase + "/continue"

// fleetCaller is a credential of caller fleet, as the fleet chat server holds.
func (l *logins) fleetCaller() string {
	l.t.Helper()
	return l.credential("fleet", "crud.fleet")
}

// continueTarget posts body to the person's continue route and checks the status.
func (l *logins) continueTarget(body string, status int) answer {
	l.t.Helper()
	got := l.do("POST", continueTargetPath, body, bearer(l.fleetCaller()))
	if got.status != status {
		l.t.Fatalf("POST continue %s: %d %s, want %d", body, got.status, got.raw, status)
	}
	return got
}

// toldIDs are the session ids an answer's told names.
func toldIDs(t *testing.T, got answer) map[string]bool {
	t.Helper()
	out := map[string]bool{}
	for _, e := range got.body["told"].([]any) {
		m := e.(map[string]any)
		if _, ok := m["seq"].(float64); !ok {
			t.Errorf("told entry with no seq: %s", got.raw)
		}
		out[m["session_id"].(string)] = true
	}
	return out
}

// ended makes a live session's row on the test machine ended: its fleet agent stays, its row
// is not live.
func (l *logins) ended(session string) {
	l.t.Helper()
	l.rotator("PUT", onMachine+session, sessionBody("live", false), 200)
}

// The target "all" tells every live session with a fleet agent, on every machine, the fixed
// text from `rotator`; an ended session and one with no fleet agent are not told. The answer
// names no secret and the call is audited.
func TestAPersonsContinueOfAllTellsEachLiveSession(t *testing.T) {
	l := newLogins(t)
	laptop, laptopToken := l.laptop()
	here, there, gone, noAgent := uuid(), uuid(), uuid(), uuid()
	l.liveOn(here)
	expect(t, l.do("PUT", rotatorBase+hostPath(laptop, there), sessionBody(), bearer(laptopToken)).status, 200)
	l.liveOn(gone)
	l.ended(gone)
	l.liveOn(noAgent)
	l.sql(`DELETE FROM fleet_agents WHERE session_id = $1`, noAgent)

	got := l.continueTarget(object("all", true), 200)
	expect(t, toldIDs(t, got), map[string]bool{here: true, there: true})
	for _, s := range []string{here, there} {
		msgs, _ := l.inboxOf(s)
		expect(t, len(msgs), 1)
		expect(t, msgs[0]["from"], "rotator")
		expect(t, msgs[0]["text"], "The Claude login may have changed. Continue the task you were doing.")
	}
	for _, s := range []string{gone} {
		msgs, _ := l.inboxOf(s)
		expect(t, len(msgs), 0)
	}
	for _, secret := range []string{"sk-ant", "token", "secret", "login", "@"} {
		if strings.Contains(got.raw, secret) {
			t.Errorf("the answer holds %q: %s", secret, got.raw)
		}
	}
	expect(t, l.audits("fleet.continue-person"), 1)
}

// The target machine_id tells only that machine's live sessions; session_id tells only that
// session, and only while it is live.
func TestAPersonsContinueOfAMachineOrASession(t *testing.T) {
	l := newLogins(t)
	laptop, laptopToken := l.laptop()
	mine, other, theirs, gone := uuid(), uuid(), uuid(), uuid()
	l.liveOn(mine)
	l.liveOn(other)
	l.liveOn(gone)
	l.ended(gone)
	expect(t, l.do("PUT", rotatorBase+hostPath(laptop, theirs), sessionBody(), bearer(laptopToken)).status, 200)

	got := l.continueTarget(object("machine_id", laptop), 200)
	expect(t, toldIDs(t, got), map[string]bool{theirs: true})

	got = l.continueTarget(object("session_id", mine), 200)
	expect(t, toldIDs(t, got), map[string]bool{mine: true})
	got = l.continueTarget(object("session_id", gone), 200)
	expect(t, toldIDs(t, got), map[string]bool{})
	for s, n := range map[string]int{mine: 1, other: 0, theirs: 1, gone: 0} {
		msgs, _ := l.inboxOf(s)
		expect(t, len(msgs), n)
	}

	expect(t, l.continueTarget(object("session_id", uuid()), 404).body["reason"], "unknown-session")
	expect(t, l.continueTarget(object("machine_id", strings.Repeat("2", 64)), 404).body["reason"], "unknown-machine")
}

// A second continue of a target within a minute is a 429 that tells no one; another target is
// not held by it, and a minute later the first may be continued again.
func TestAPersonsContinueIsOnceAMinutePerTarget(t *testing.T) {
	l := newLogins(t)
	s := uuid()
	l.liveOn(s)
	l.continueTarget(object("session_id", s), 200)

	again := l.continueTarget(object("session_id", s), 429)
	expect(t, again.body["reason"], "continue-too-soon")
	if again.body["retry_at"] == nil || again.header.Get("Retry-After") == "" {
		t.Errorf("a 429 with no retry time: %v %s", again.header, again.raw)
	}
	msgs, _ := l.inboxOf(s)
	expect(t, len(msgs), 1)

	// Each target is its own: the machine and "all" are not held by the session's continue.
	expect(t, toldIDs(t, l.continueTarget(object("machine_id", machineID), 200)), map[string]bool{s: true})
	expect(t, toldIDs(t, l.continueTarget(object("all", true), 200)), map[string]bool{s: true})
	l.continueTarget(object("all", true), 429)
	l.continueTarget(object("machine_id", machineID), 429)

	// A minute on, the session may be told again.
	l.sql(`UPDATE fleet_continue_limits SET told_at = now() - interval '61 seconds'`)
	expect(t, toldIDs(t, l.continueTarget(object("session_id", s), 200)), map[string]bool{s: true})
	expect(t, l.audits("fleet.continue-person"), 4)
}

// A continue that told no session does not hold its target: the next one within the minute
// is not refused.
func TestAPersonsContinueThatToldNoOneDoesNotHoldTheTarget(t *testing.T) {
	l := newLogins(t)
	expect(t, toldIDs(t, l.continueTarget(object("all", true), 200)), map[string]bool{})
	s := uuid()
	l.liveOn(s)
	expect(t, toldIDs(t, l.continueTarget(object("all", true), 200)), map[string]bool{s: true})
	l.continueTarget(object("all", true), 429)
}

// The body names exactly one target and nothing else: text, a session list or two targets are
// 422, and only caller fleet (or the service) reaches the route, never a machine's token.
func TestAPersonsContinueTakesOnlyATarget(t *testing.T) {
	l := newLogins(t)
	s := uuid()
	l.liveOn(s)
	for _, bad := range []string{
		object("all", true, "text", "free text"),
		object("session_id", s, "sender", "github"),
		object("machine_id", machineID, "sessions", []any{s}),
		object("all", true, "session_id", s),
		object("all", false),
		object(),
		object("session_id", "not-a-uuid"),
		object("machine_id", "short"),
	} {
		l.continueTarget(bad, 422)
	}
	if got := l.do("POST", continueTargetPath, object("all", true), bearer(l.token)); got.status == 200 {
		t.Fatalf("a machine's fleet token continued every session: %s", got.raw)
	}
	msgs, _ := l.inboxOf(s)
	expect(t, len(msgs), 0)
}
