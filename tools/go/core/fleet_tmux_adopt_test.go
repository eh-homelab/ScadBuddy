package main

import (
	"strings"
	"testing"
)

// Adopt: a person brings a live session fleet did not start into tmux
// (internal/fleet/tmux.go adopt).

func adoptPath(session string) string { return "/api/v1/fleet/sessions/" + session + "/tmux-adopt" }

func (l *logins) adopt(cookie, session string, pairs ...any) answer {
	l.t.Helper()
	return l.do("POST", adoptPath(session), object(append([]any{"machine_id", machineID}, pairs...)...), personCookie(cookie))
}

// adoptLogins has the two settings an adopt needs on.
func adoptLogins(t *testing.T) *logins {
	l := newLogins(t)
	l.settingOn("fleet_tmux_spawn")
	l.settingOn("fleet_tmux_send")
	return l
}

func TestAnAdoptIsQueuedClaimedOnceAndAudited(t *testing.T) {
	l := adoptLogins(t)
	s := uuid()
	l.liveOn(s)
	asked := l.adopt(l.cookie, s)
	expect(t, []any{asked.status, asked.body["kind"], asked.body["session_id"], asked.body["state"], asked.body["stop_work"]},
		[]any{200, "adopt", s, "pending", false})
	name := asked.body["tmux_session"].(string)
	if !strings.HasPrefix(name, "fleet-") {
		t.Fatalf("tmux session %q", name)
	}
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.tmux-adopt' AND detail LIKE '%only if idle'
		AND detail LIKE '%' || $1 || '%'`, s), 1)
	// A second press while the first waits asks for nothing more.
	again := l.adopt(l.cookie, s)
	expect(t, []any{again.status, again.body["reason"]}, []any{409, "adopt-waiting"})

	claim := "/machines/" + machineID + "/commands/" + asked.body["id"].(string)
	claimed := l.rotator("POST", claim+"/claim", "", 200)
	expect(t, []any{claimed.body["kind"], claimed.body["session_id"], claimed.body["tmux_session"], claimed.body["stop_work"]},
		[]any{"adopt", s, name, false})
	expect(t, l.rotator("POST", claim+"/claim", "", 409).body["reason"], "not-pending")
	expect(t, l.rotator("POST", claim+"/result", object("result", "failed", "reason", "working"), 200).body["reason"], "working")

	// Once it ended, the person may ask again, now letting the running work stop.
	sure := l.adopt(l.cookie, s, "stop_work", true)
	expect(t, []any{sure.status, sure.body["stop_work"]}, []any{200, true})
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.tmux-adopt'
		AND detail LIKE '%stopping its running work'`), 1)
}

func TestAnAdoptNeedsBothSettingsAlsoAtTheClaim(t *testing.T) {
	l := newLogins(t)
	s := uuid()
	l.liveOn(s)
	expect(t, l.adopt(l.cookie, s).body["reason"], "tmux-off")
	l.settingOn("fleet_tmux_spawn")
	expect(t, l.adopt(l.cookie, s).body["reason"], "tmux-off")
	l.settingOn("fleet_tmux_send")
	id := l.adopt(l.cookie, s).body["id"].(string)
	l.sql(`DELETE FROM settings WHERE name = 'fleet_tmux_spawn'`)
	expect(t, l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/claim", "", 409).body["reason"], "tmux-off")
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE state = 'failed' AND reason = 'tmux-off'`), 1)
}

func TestAnAdoptIsRefusedForASessionItCannotBring(t *testing.T) {
	l := adoptLogins(t)
	inPane, ended, piped, unsaid := uuid(), uuid(), uuid(), uuid()
	l.inTmux(inPane)
	l.liveOn(ended)
	l.rotator("PUT", onMachine+ended, sessionBody("live", false), 200)
	l.rotator("PUT", onMachine+piped, sessionBody("entrypoint", "sdk-cli"), 200)
	l.rotator("PUT", onMachine+unsaid, sessionBody("entrypoint", nil), 200)
	for _, c := range []struct {
		session, reason string
		status          int
	}{
		{inPane, "already-in-tmux", 409},
		{ended, "session-not-live", 422},
		{piped, "no-terminal", 422},
		{uuid(), "unknown-session", 404},
	} {
		got := l.adopt(l.cookie, c.session)
		if got.status != c.status || got.body["reason"] != c.reason {
			t.Errorf("want %d %s, got %d %s", c.status, c.reason, got.status, got.raw)
		}
	}
	expect(t, l.adopt(l.cookie, uuid(), "text", "hi").status, 422)
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)
	// A session that reports no entrypoint is fleetd's to judge.
	expect(t, l.adopt(l.cookie, unsaid).status, 200)
}

func TestOnlyTheMachinesPersonAdopts(t *testing.T) {
	l := adoptLogins(t)
	s := uuid()
	l.liveOn(s)
	other := l.person(bob)
	expect(t, l.adopt(other, s).body["reason"], "tmux-not-allowed")
	for name, status := range map[string]int{
		"the machine's token": l.do("POST", adoptPath(s), object("machine_id", machineID), bearer(l.token)).status,
		"a delegated session": l.do("POST", adoptPath(s), object("machine_id", machineID), personCookie(l.delegated(alice))).status,
	} {
		if status != 401 && status != 403 {
			t.Errorf("%s adopts: %d", name, status)
		}
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)
	l.settingOn("fleet_tmux_any_person")
	expect(t, l.adopt(other, s).status, 200)
}
