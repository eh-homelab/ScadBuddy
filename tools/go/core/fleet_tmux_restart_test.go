package main

import (
	"strings"
	"testing"
)

// Restart (#11598): a person opens a session's conversation again in tmux
// (internal/fleet/tmux.go restart).

func (l *logins) restart(cookie, session string, pairs ...any) answer {
	l.t.Helper()
	return l.do("POST", "/api/v1/fleet/sessions/"+session+"/tmux-restart",
		object(append([]any{"machine_id", machineID}, pairs...)...), personCookie(cookie))
}

// endedOn is a session with a row on the machine that ended.
func (l *logins) endedOn(session string, pairs ...any) {
	l.t.Helper()
	l.rotator("PUT", onMachine+session, sessionBody(pairs...), 200)
	l.rotator("PUT", onMachine+session, endedBody, 200)
}

func TestARestartOfAnEndedSessionIsQueuedClaimedAndAudited(t *testing.T) {
	l := adoptLogins(t)
	s := uuid()
	// What ran it no longer matters once it ended: `claude --resume` opens the conversation.
	l.endedOn(s, "entrypoint", "sdk-cli")
	asked := l.restart(l.cookie, s)
	expect(t, []any{asked.status, asked.body["kind"], asked.body["session_id"], asked.body["state"], asked.body["stop_work"]},
		[]any{200, "restart", s, "pending", false})
	name := asked.body["tmux_session"].(string)
	if !strings.HasPrefix(name, "fleet-") {
		t.Fatalf("tmux session %q", name)
	}
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.tmux-restart' AND detail LIKE '%' || $1 || '%'`, s), 1)
	again := l.restart(l.cookie, s)
	expect(t, []any{again.status, again.body["reason"]}, []any{409, "restart-waiting"})

	claim := "/machines/" + machineID + "/commands/" + asked.body["id"].(string)
	claimed := l.rotator("POST", claim+"/claim", "", 200)
	expect(t, []any{claimed.body["kind"], claimed.body["session_id"], claimed.body["tmux_session"]}, []any{"restart", s, name})
	expect(t, l.rotator("POST", claim+"/result", object("result", "failed", "reason", "dir-gone"), 200).body["reason"], "dir-gone")
	expect(t, l.restart(l.cookie, s).status, 200)
}

func TestARestartIsRefusedForASessionThatMustNotRunTwice(t *testing.T) {
	l := adoptLogins(t)
	inPane, piped, background, away := uuid(), uuid(), uuid(), uuid()
	l.inTmux(inPane)
	l.rotator("PUT", onMachine+piped, sessionBody("entrypoint", "sdk-cli"), 200)
	l.rotator("PUT", onMachine+background, sessionBody("kind", "bg"), 200)
	l.endedOn(away)
	other := "7" + machineID[1:]
	l.sql(`INSERT INTO fleet_machines SELECT (jsonb_populate_record(m, jsonb_build_object('id', $1::text))).* FROM fleet_machines m WHERE id = $2`, other, machineID)
	l.sql(`INSERT INTO fleet_session_hosts SELECT (jsonb_populate_record(h, jsonb_build_object('machine_id', $1::text, 'live', true,
		'pid', 9, 'proc_start', '9', 'previous_session_id', NULL))).* FROM fleet_session_hosts h WHERE session_id = $2`, other, away)
	for _, c := range []struct {
		session, reason string
		status          int
	}{
		{piped, "no-terminal", 422},
		{background, "background-session", 422},
		{away, "live-elsewhere", 409},
		{uuid(), "unknown-session", 404},
	} {
		got := l.restart(l.cookie, c.session)
		if got.status != c.status || got.body["reason"] != c.reason {
			t.Errorf("want %d %s, got %d %s", c.status, c.reason, got.status, got.raw)
		}
	}
	expect(t, l.restart(l.cookie, uuid(), "text", "hi").status, 422)
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)
	// One in a terminal, in tmux or not, may be restarted; an adopt then waits its turn.
	sure := l.restart(l.cookie, inPane, "stop_work", true)
	expect(t, []any{sure.status, sure.body["stop_work"]}, []any{200, true})
}

func TestARestartTakesTheAdoptsSettingsAndPersonRule(t *testing.T) {
	l := newLogins(t)
	s := uuid()
	l.endedOn(s)
	expect(t, l.restart(l.cookie, s).body["reason"], "tmux-off")
	l.settingOn("fleet_tmux_spawn")
	l.settingOn("fleet_tmux_send")
	other := l.person(bob)
	expect(t, l.restart(other, s).body["reason"], "tmux-not-allowed")
	id := l.restart(l.cookie, s).body["id"].(string)
	l.sql(`DELETE FROM settings WHERE name = 'fleet_tmux_send'`)
	expect(t, l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/claim", "", 409).body["reason"], "tmux-off")
}

func TestACopyNamesTheNewSessionAndTakesOneThatAProgramRuns(t *testing.T) {
	l := adoptLogins(t)
	s := uuid()
	l.rotator("PUT", onMachine+s, sessionBody("entrypoint", "sdk-cli"), 200)
	ask := func(cookie, session string) answer {
		return l.do("POST", "/api/v1/fleet/sessions/"+session+"/tmux-copy", object("machine_id", machineID, "stop_work", true), personCookie(cookie))
	}
	asked := ask(l.cookie, s)
	expect(t, []any{asked.status, asked.body["kind"], asked.body["session_id"], asked.body["stop_work"]}, []any{200, "copy", s, false})
	id, _ := asked.body["copy_session_id"].(string)
	if len(id) != 36 || id == s {
		t.Fatalf("copy_session_id %q", id)
	}
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.tmux-copy' AND detail LIKE '%as session ' || $1`, id), 1)
	expect(t, ask(l.cookie, s).body["reason"], "copy-waiting")
	// It holds back an adopt and a restart of the same session too.
	cli := uuid()
	l.liveOn(cli)
	expect(t, ask(l.cookie, cli).status, 200)
	expect(t, l.adopt(l.cookie, cli).body["reason"], "adopt-waiting")
	expect(t, l.restart(l.cookie, cli).body["reason"], "restart-waiting")
	expect(t, ask(l.cookie, uuid()).body["reason"], "unknown-session")
	expect(t, ask(l.person(bob), s).body["reason"], "tmux-not-allowed")
	claimed := l.rotator("POST", "/machines/"+machineID+"/commands/"+asked.body["id"].(string)+"/claim", "", 200)
	expect(t, claimed.body["copy_session_id"], id)
}
