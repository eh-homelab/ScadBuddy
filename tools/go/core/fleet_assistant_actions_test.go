package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/url"
	"strings"
	"testing"
	"time"

	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/testsuite"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
)

// The assistant's actions on the fleet (#9454, #11773): each is a pending action a person approves,
// then the page's own action, once, as that person.

const (
	actionsPath  = base + "/fleet/actions"
	startMachine = base + "/fleet/machines"
	startPrompt  = "fix the flaky test\nthen open a PR"
)

const startTool = "fleet_session_start"

func actionBody(tool string, pairs ...any) string {
	return object(append([]any{"tool", tool, "asked_by", asker}, pairs...)...)
}

func startBody(pairs ...any) string {
	return actionBody(startTool, append([]any{"machine_id", machineID, "dir", knownDir}, pairs...)...)
}

// startable is a machine with a known directory and every setting a start needs.
func startable(t *testing.T) *logins {
	l := newLogins(t)
	l.settingOn("fleet_tmux_spawn")
	l.personAlso(`["delegated"]`)
	l.inTmux(uuid())
	return l
}

func (l *logins) agent(method, path, body string) answer {
	l.t.Helper()
	return l.do(method, path, body, bearer(l.api.token))
}

func (l *logins) askStart(pairs ...any) string {
	l.t.Helper()
	return l.ask(startBody(pairs...))
}

func (l *logins) ask(body string) string {
	l.t.Helper()
	got := l.agent("POST", actionsPath, body)
	if got.status != 200 || got.body["state"] != "pending_approval" {
		l.t.Fatalf("not asked: %d %s", got.status, got.raw)
	}
	return got.body["action_id"].(string)
}

// approved asks, approves as who, and confirms.
func (l *logins) approved(who, body string) (string, answer) {
	l.t.Helper()
	id := l.ask(body)
	l.decide(id, "approved", "browser", who)
	return id, l.agent("POST", actionsPath+"/"+id+"/confirm", body)
}

func result(a answer) map[string]any {
	r, _ := a.body["result"].(map[string]any)
	return r
}

// decide settles a start as the UI does for who, a principal or "browser" for one not signed in.
func (l *logins) decide(id, decision, kind, who string) {
	l.t.Helper()
	by := map[string]any{"kind": kind, "id": who, "label": "Someone"}
	expect(l.t, l.agent("POST", base+"/approvals/settle", js(settleBody(id, decision, map[string]any{"by": by}))).status, 200)
}

func (l *logins) confirmStart(id string, pairs ...any) answer {
	l.t.Helper()
	return l.agent("POST", actionsPath+"/"+id+"/confirm", startBody(pairs...))
}

func (l *logins) actionOf(id, who string) answer {
	l.t.Helper()
	return l.agent("GET", actionsPath+"/"+id+"?asked_by_kind=bearer&asked_by_id="+url.QueryEscape(who), "")
}

func TestTheAssistantListsTheMachinesAStartCanUse(t *testing.T) {
	l := newLogins(t)
	got := l.agent("GET", startMachine, "")
	expect(t, []any{got.status, got.body["reason"]}, []any{403, "assistant-not-allowed"})
	if !strings.Contains(got.raw, "person_routes_also_allow") {
		t.Fatalf("the refusal names no setting: %s", got.raw)
	}
	l.personAlso(`["delegated"]`)
	l.inTmux(uuid())
	got = l.agent("GET", startMachine, "")
	expect(t, []any{got.status, got.body["spawn"]}, []any{200, false})
	m := got.body["machines"].([]any)[0].(map[string]any)
	expect(t, []any{m["machine_id"], m["hostname"], m["live"], m["dirs"]}, []any{machineID, "devbox", true, []any{knownDir}})
	l.sql(`UPDATE fleet_machines SET last_seen = now() - interval '11 minutes'`)
	m = l.agent("GET", startMachine, "").body["machines"].([]any)[0].(map[string]any)
	expect(t, m["live"], false)
}

func TestOnlyTheAgentServiceReachesTheAssistantsActions(t *testing.T) {
	l := startable(t)
	for _, call := range [][3]string{{"GET", startMachine, ""}, {"GET", base + "/fleet/sessions", ""},
		{"GET", base + "/fleet/shells", ""}, {"POST", actionsPath, startBody()}} {
		for name, with := range map[string]string{"the machine's token": l.token} {
			if got := l.do(call[0], call[1], call[2], bearer(with)); got.status != 401 && got.status != 403 {
				t.Errorf("%s %s %s: %d", name, call[0], call[1], got.status)
			}
		}
		if got := l.do(call[0], call[1], call[2], personCookie(l.cookie)); got.status != 401 && got.status != 403 {
			t.Errorf("a person %s %s: %d", call[0], call[1], got.status)
		}
	}
}

func TestAnApprovedStartQueuesOneSpawnForItsApprover(t *testing.T) {
	l := startable(t)
	id := l.askStart("text", startPrompt)
	summary := l.text(`SELECT input_summary FROM ai_approvals`)
	for _, part := range []string{"devbox", knownDir, startPrompt} {
		if !strings.Contains(summary, part) {
			t.Errorf("the approver does not see %q: %s", part, summary)
		}
	}
	early := l.confirmStart(id, "text", startPrompt)
	expect(t, []any{early.status, early.body["reason"]}, []any{409, "approval-pending"})
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)

	l.decide(id, "approved", "browser", alice)
	other := l.confirmStart(id, "text", "something else")
	expect(t, []any{other.status, other.body["reason"]}, []any{409, "approval-mismatch"})
	started := l.confirmStart(id, "text", startPrompt)
	command := result(started)
	expect(t, []any{started.status, started.body["state"], command["state"], command["new_session_id"], command["dir"]},
		[]any{200, "done", "pending", nil, knownDir})
	queued := command["command_id"].(string)
	// The same confirm again answers the same command.
	expect(t, result(l.confirmStart(id, "text", startPrompt))["command_id"], queued)
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 1)
	expect(t, l.text(`SELECT requested_by FROM fleet_machine_commands`), alice)

	sum := sha256.Sum256([]byte(startPrompt))
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.tmux-spawn' AND principal_id = $1
		AND detail LIKE '%' || $2 || '%' AND principal_label LIKE '%Agent one%'`, alice, hex.EncodeToString(sum[:])), 1)
	expect(t, l.count(`SELECT count(*) FROM ai_audit a WHERE to_jsonb(a)::text LIKE '%flaky%'`), 0)
	expect(t, l.count(`SELECT count(*) FROM ai_approvals WHERE input_summary LIKE '%flaky%'`), 0)

	claimed := l.rotator("POST", "/machines/"+machineID+"/commands/"+queued+"/claim", "", 200)
	expect(t, claimed.body["text"], startPrompt)
	l.rotator("POST", "/machines/"+machineID+"/commands/"+queued+"/result",
		object("result", "done", "tmux_session", command["tmux_session"]), 200)
	got := l.actionOf(id, "agent-1")
	expect(t, []any{got.status, result(got)["state"], result(got)["new_session_id"]}, []any{200, "done", nil})
	session := claimed.body["copy_session_id"].(string)
	l.inTmux(session)
	expect(t, result(l.actionOf(id, "agent-1"))["new_session_id"], session)
	expect(t, l.actionOf(id, "agent-2").status, 404)
}

func TestAStartTakesAnEmojiAsItIsWritten(t *testing.T) {
	l := startable(t)
	l.askStart("text", "né 日本語 \u2764\ufe0f \U0001f468\u200d\U0001f4bb \u2764\ufe0f\u200d\U0001f525 \U0001f44d\U0001f3fd")
}

func TestAStartIsRefusedBeforeAPersonIsAsked(t *testing.T) {
	l := startable(t)
	refused := func(status int, reason string, pairs ...any) {
		t.Helper()
		got := l.agent("POST", actionsPath, startBody(pairs...))
		expect(t, []any{got.status, got.body["reason"]}, []any{status, reason})
	}
	refused(422, "unknown-dir", "dir", "/etc")
	expect(t, l.agent("POST", actionsPath, startBody("text", "\x1b[201~rm")).status, 422)
	// What the approver's page would not show, or would show in another order.
	for _, hidden := range []string{"\u202e", "\u200b", "\u200d", "\ufe0f", "\u2028", "\u3164", "\U000e0041", "\U000e0100", "\ue000",
		"\u2764\ufe0f\ufe0f",
		// Scotland's flag, a black flag and tag characters: they can spell any hidden text, so it is refused as well.
		"\U0001f3f4\U000e0067\U000e0062\U000e0073\U000e0063\U000e0074\U000e007f"} {
		expect(t, l.agent("POST", actionsPath, startBody("text", "fix it"+hidden+" now")).status, 422)
	}
	refused(404, "unknown-machine", "machine_id", strings.Repeat("0", 64))
	l.sql(`UPDATE fleet_machines SET last_seen = now() - interval '11 minutes'`)
	refused(409, "machine-offline")
	l.sql(`UPDATE fleet_machines SET last_seen = now()`)
	l.sql(`UPDATE settings SET value = 'false' WHERE name = 'fleet_tmux_spawn'`)
	refused(409, "tmux-off")
	l.settingOn("fleet_tmux_spawn")
	l.personAlso(`["write_token", "anonymous"]`)
	refused(403, "assistant-not-allowed")
	expect(t, l.count(`SELECT count(*) FROM ai_approvals`), 0)
}

func TestAStartActsOnlyForAPersonWhoMayUseTheMachine(t *testing.T) {
	l := startable(t)
	for _, c := range []struct{ kind, who, reason string }{
		{"bearer", "agent-2", "approval-not-a-person"},
		{"browser", "browser", "approver-signed-out"},
		{"browser", bob, "tmux-not-allowed"},
	} {
		id := l.askStart()
		l.decide(id, "approved", c.kind, c.who)
		got := l.confirmStart(id)
		if got.status != 403 || got.body["reason"] != c.reason {
			t.Errorf("approved by %s %s: %d %s", c.kind, c.who, got.status, got.raw)
		}
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)

	// The setting lets another person's approval, and one from a browser that is not signed in, start it.
	l.settingOn("fleet_tmux_any_person")
	id := l.askStart()
	l.decide(id, "approved", "browser", bob)
	expect(t, l.confirmStart(id).status, 200)
	l.personAlso(`["delegated", "anonymous"]`)
	anonymousAs(l.api, `"`+alice+`"`)
	id = l.askStart()
	l.decide(id, "approved", "browser", "browser")
	got := l.confirmStart(id)
	expect(t, got.status, 200)
	expect(t, l.text(`SELECT requested_by FROM fleet_machine_commands WHERE id = $1::uuid`, result(got)["command_id"]), alice)
	// The page's summary route takes only a person signed in themselves.
	_, got = l.approved("browser", actionBody("fleet_session_summary", "session_id", l.text(`SELECT session_id::text FROM fleet_session_hosts`)))
	expect(t, got.body["reason"], "approver-signed-out")
}

func TestADeniedOrExpiredStartQueuesNothingAndLosesItsPrompt(t *testing.T) {
	l := startable(t)
	denied, late, waiting := l.askStart("text", startPrompt), l.askStart("text", startPrompt), l.askStart("text", startPrompt)
	l.decide(denied, "denied", "browser", alice)
	expect(t, l.confirmStart(denied, "text", startPrompt).body["reason"], "approval-denied")
	l.sql(`UPDATE ai_approvals SET expires_at = now() - interval '1 second' WHERE id = $1::uuid`, late)
	expect(t, l.confirmStart(late, "text", startPrompt).body["reason"], "approval-expired")
	expect(t, l.actionOf(late, "agent-1").body["state"], "expired")
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)

	// Its heading does not matter: #9454's was "Prompt:".
	l.sql(`UPDATE ai_approvals SET input_summary = replace(input_summary, 'The whole text:', 'Prompt:') WHERE id = $1::uuid`, late)
	env := (&testsuite.WorkflowTestSuite{}).NewTestActivityEnvironment()
	env.RegisterActivityWithOptions((&fleet.TextExpiry{Pool: l.pool}).Activity,
		activity.RegisterOptions{Name: fleet.TextExpiryActivity})
	if _, err := env.ExecuteActivity(fleet.TextExpiryActivity); err != nil {
		t.Fatal(err)
	}
	expect(t, l.text(`SELECT string_agg(id::text, ',') FROM ai_approvals WHERE input_summary LIKE '%flaky%'`), waiting)
	expect(t, l.count(`SELECT count(*) FROM ai_audit a WHERE to_jsonb(a)::text LIKE '%flaky%'`), 0)
}

func TestARefusalAfterTheApprovalLeavesItToConfirmAgain(t *testing.T) {
	l := startable(t)
	id := l.askStart()
	l.decide(id, "approved", "browser", alice)
	l.sql(`UPDATE fleet_machines SET last_seen = now() - interval '11 minutes'`)
	expect(t, l.confirmStart(id).body["reason"], "machine-offline")
	l.sql(`UPDATE fleet_machines SET last_seen = now()`)
	// The page's handler refuses it, after the approval was used up: it is given back.
	l.sql(`UPDATE settings SET value = 'false' WHERE name = 'fleet_tmux_spawn'`)
	expect(t, l.confirmStart(id).body["reason"], "tmux-off")
	expect(t, l.actionOf(id, "agent-1").body["state"], "approved")
	expect(t, l.count(`SELECT count(*) FROM fleet_assistant_actions`), 0)
	l.settingOn("fleet_tmux_spawn")
	expect(t, l.confirmStart(id).status, 200)
}

func TestEachActionRunsThePagesActionAsItsApprover(t *testing.T) {
	l := startable(t)
	l.settingOn("fleet_tmux_send")
	session := uuid()
	l.inTmux(session)
	live := []any{"machine_id", machineID, "session_id", session}
	loose, over := uuid(), uuid()
	l.liveOn(loose)
	l.endedOn(over)
	audited := func(action, session string) string {
		return `SELECT count(*) FROM ai_audit WHERE principal_id = $1 AND action = '` + action + `' AND detail LIKE '%` + session + `%'
			AND principal_label LIKE 'the assistant for agent-1 (Agent one), approved by %'`
	}
	for _, c := range []struct {
		tool, shows string
		input       []any
		check       string
	}{
		{"fleet_session_send", "flaky", append(live, "text", startPrompt),
			`SELECT count(*) FROM fleet_machine_commands WHERE kind = 'send' AND requested_by = $1`},
		{"fleet_session_copy", "Open a copy", live,
			`SELECT count(*) FROM fleet_machine_commands WHERE kind = 'copy' AND requested_by = $1`},
		{"fleet_session_adopt", "tmux, and stop the work", []any{"machine_id", machineID, "session_id", loose, "stop_work", true},
			audited("fleet.tmux-adopt", loose)},
		{"fleet_session_restart", "Restart a session", []any{"machine_id", machineID, "session_id", over}, audited("fleet.tmux-restart", over)},
		{"fleet_machine_rescan", "Check a machine", []any{"machine_id", machineID},
			`SELECT count(*) FROM fleet_machines WHERE rescan_seq = 1 AND $1 <> ''`},
		{"fleet_session_refresh", "Send a session's files", live,
			`SELECT count(*) FROM fleet_archive_pushes WHERE $1 <> ''`},
		{"fleet_session_archive", "Archive an ended session", []any{"machine_id", machineID, "session_id", over, "archived", true},
			`SELECT count(*) FROM fleet_session_hosts WHERE archived_by = $1 AND archived_at IS NOT NULL AND session_id = '` + over + `'`},
		{"fleet_session_summary", "flaky", []any{"session_id", session, "text", startPrompt},
			`SELECT count(*) FROM ai_audit WHERE principal_id = $1 AND action LIKE '%summary%' AND principal_label LIKE 'the assistant for agent-1 (Agent one)%'`},
	} {
		id := l.ask(actionBody(c.tool, c.input...))
		summary := l.text(`SELECT input_summary FROM ai_approvals WHERE id = $1::uuid`, id)
		if !strings.Contains(summary, "devbox") || !strings.Contains(summary, c.shows) {
			t.Errorf("%s: the approver sees %s", c.tool, summary)
		}
		expect(t, l.count(c.check, alice), 0)
		l.decide(id, "approved", "browser", alice)
		for range 2 {
			got := l.agent("POST", actionsPath+"/"+id+"/confirm", actionBody(c.tool, c.input...))
			if got.status != 200 || got.body["state"] != "done" {
				t.Errorf("%s: %d %s", c.tool, got.status, got.raw)
			}
		}
		if n := l.count(c.check, alice); n != 1 {
			t.Errorf("%s ran %d times", c.tool, n)
		}
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE kind = 'adopt' AND session_id = $1::uuid AND stop_work`, loose), 1)
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE kind = 'restart' AND session_id = $1::uuid AND NOT stop_work`, over), 1)
	expect(t, l.count(`SELECT count(*) FROM fleet_assistant_actions a WHERE to_jsonb(a)::text LIKE '%flaky%'`), 0)
	expect(t, l.count(`SELECT count(*) FROM ai_audit a WHERE to_jsonb(a)::text LIKE '%flaky%'`), 0)
}

func TestAnActionTakesItsOwnFieldsAlone(t *testing.T) {
	l := startable(t)
	for _, body := range []string{
		actionBody("fleet_login_add", "machine_id", machineID),
		actionBody("fleet_machine_rescan"),
		actionBody("fleet_machine_rescan", "machine_id", machineID, "dir", knownDir),
		actionBody("fleet_continue"),
		actionBody("fleet_continue", "all", false),
		actionBody("fleet_continue", "all", true, "machine_id", machineID),
		startBody("dir", "/home/\u202ebox"),
	} {
		if got := l.agent("POST", actionsPath, body); got.status != 422 {
			t.Errorf("%s: %d %s", body, got.status, got.raw)
		}
	}
	expect(t, l.count(`SELECT count(*) FROM ai_approvals`), 0)
}

func TestAnApprovalOfOneActionReleasesNoOther(t *testing.T) {
	l := startable(t)
	session := uuid()
	l.inTmux(session)
	id := l.ask(actionBody("fleet_session_refresh", "machine_id", machineID, "session_id", session))
	l.decide(id, "approved", "browser", alice)
	l.settingOn("fleet_tmux_send")
	got := l.agent("POST", actionsPath+"/"+id+"/confirm", actionBody("fleet_session_copy", "machine_id", machineID, "session_id", session))
	expect(t, []any{got.status, got.body["reason"]}, []any{409, "approval-mismatch"})
}

func TestTheContinueShowsTheTextItTellsAndIsGivenBackWhenItIsTooSoon(t *testing.T) {
	starter := &refusingContinues{}
	l := newLogins(t, withFleetContinues(starter))
	l.personAlso(`["delegated"]`)
	body := actionBody("fleet_continue", "all", true)
	id := l.ask(body)
	if s := l.text(`SELECT input_summary FROM ai_approvals`); !strings.Contains(s, fleet.PersonContinueText) || !strings.Contains(s, "every live session of the fleet") {
		t.Errorf("the approver sees %s", s)
	}
	l.decide(id, "approved", "browser", alice)
	expect(t, l.agent("POST", actionsPath+"/"+id+"/confirm", body).body["reason"], "continue-too-soon")
	starter.on = true
	expect(t, l.agent("POST", actionsPath+"/"+id+"/confirm", body).body["state"], "done")
	expect(t, starter.last.Person, alice)
}

// A start that broke off after the approval was used up may have run, so it never runs again.
func TestABrokenActionIsUnknownAndNeverRunsAgain(t *testing.T) {
	starter := &refusingContinues{fails: true}
	l := newLogins(t, withFleetContinues(starter))
	l.personAlso(`["delegated"]`)
	body := actionBody("fleet_continue", "all", true)
	id, got := l.approved(alice, body)
	expect(t, []any{got.status, got.body["state"]}, []any{200, "unknown"})
	starter.fails, starter.on = false, true
	expect(t, l.agent("POST", actionsPath+"/"+id+"/confirm", body).body["state"], "unknown")
	expect(t, starter.calls, 1)
	// Core stopped while it ran.
	l.sql(`UPDATE fleet_assistant_actions SET state = 'running', ended_at = NULL, started_at = now() - interval '3 minutes'`)
	expect(t, l.actionOf(id, "agent-1").body["state"], "unknown")
	// Its row went after a week.
	l.sql(`DELETE FROM fleet_assistant_actions`)
	expect(t, l.agent("POST", actionsPath+"/"+id+"/confirm", body).body["state"], "used")
	expect(t, starter.calls, 1)
}

type refusingContinues struct {
	on, fails bool
	calls     int
	last      fleet.ContinueInput
}

func (r *refusingContinues) Start(_ context.Context, in fleet.ContinueInput) (string, string, error) {
	r.calls++
	r.last = in
	switch {
	case r.fails:
		return "", "", errors.New("the reply was lost")
	case r.on:
		return "w", "r", nil
	}
	return "", "", &fleet.ContinueRunning{RetryAt: time.Now()}
}

func TestTheAssistantListsTheLiveSessions(t *testing.T) {
	l := startable(t)
	session := uuid()
	l.inTmux(session)
	got := l.agent("GET", base+"/fleet/sessions?machine_id="+machineID, "")
	if got.status != 200 || !strings.Contains(got.raw, session) || !strings.Contains(got.raw, "devbox") {
		t.Fatalf("%d %s", got.status, got.raw)
	}
	l.personAlso(`["write_token"]`)
	for _, path := range []string{"/fleet/sessions", "/fleet/shells?asked_by_kind=bearer&asked_by_id=agent-1"} {
		expect(t, l.agent("GET", base+path, "").body["reason"], "assistant-not-allowed")
	}
}

// --- Shells ---------------------------------------------------------------------------------

func commandBody(command string) string {
	return actionBody("fleet_command_run", "machine_id", machineID, "dir", knownDir, "text", command)
}

func newAssistantShells(t *testing.T) *shells {
	s := newShells(t)
	s.personAlso(`["delegated"]`)
	s.inTmux(uuid())
	return s
}

// runs confirms id while the machine's fleetd starts the shell, and answers the confirm and the shell.
func (s *shells) runs(f *fakeFleetd, id, body string) (answer, string) {
	s.t.Helper()
	done := make(chan answer, 1)
	go func() { done <- s.agent("POST", actionsPath+"/"+id+"/confirm", body) }()
	open := f.next()
	shell := open["session_id"].(string)
	ended := f.echo(open)
	expect(s.t, s.start(shell).status, 200)
	got := <-done
	<-ended
	expect(s.t, f.next()["type"], "close")
	return got, shell
}

func TestAnApprovedCommandRunsOnceAndItsOutputIsRead(t *testing.T) {
	s := newAssistantShells(t)
	f := s.fleetd()
	body := commandBody(secretly)
	id := s.ask(body)
	if sum := s.text(`SELECT input_summary FROM ai_approvals`); !strings.Contains(sum, secretly) || !strings.Contains(sum, knownDir) || !strings.Contains(sum, "devbox") {
		t.Errorf("the approver sees %s", sum)
	}
	expect(t, s.count(`SELECT count(*) FROM fleet_shells`), 0)
	s.decide(id, "approved", "browser", alice)
	got, shell := s.runs(f, id, body)
	expect(t, []any{got.status, got.body["state"], result(got)["state"], result(got)["shell_id"]}, []any{200, "done", "running", shell})
	expect(t, result(s.agent("POST", actionsPath+"/"+id+"/confirm", body))["shell_id"], shell)
	expect(t, s.count(`SELECT count(*) FROM fleet_shells WHERE opened_by = $1 AND command = $2 AND NOT record_input`, alice, secretly), 1)

	token := "ghp_" + strings.Repeat("a", 36)
	cast := castHead + `[0.1,"o","\u001b[1mok\u001b[0m\r\ntok"]` + "\n" + `[0.2,"i","typed"]` + "\n" +
		`[0.3,"o","en gh\u001b[0mp_` + token[4:] + ` end\r\n"]` + "\n"
	expect(t, s.record(shell, "offset", 0, "text", cast, "end", map[string]any{"exit_code": 3, "reason": "exited"}).status, 200)
	r := result(s.actionOf(id, "agent-1"))
	expect(t, []any{r["state"], r["exit_code"], r["output_cut"]}, []any{"ended", float64(3), false})
	out := r["output"].(string)
	if !strings.HasPrefix(out, "ok\ntoken ") || !strings.HasSuffix(out, " end\n") || strings.Contains(out, token[4:]) || strings.Contains(out, "typed") {
		t.Errorf("the output reads %q", out)
	}
	expect(t, s.actionOf(id, "agent-2").status, 404)
	expect(t, s.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.shell-output' AND principal_id = $1`, alice) > 0, true)
	// Without the output nothing is read or audited; unredacted, all of it shows, and the audit says so.
	reads := func() int { return s.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.shell-output'`) }
	as := actionsPath + "/" + id + "?asked_by_kind=bearer&asked_by_id=agent-1"
	before := reads()
	r = result(s.agent("GET", as+"&no_output=true", ""))
	expect(t, []any{r["exit_code"], r["output"], reads()}, []any{float64(3), nil, before})
	// Only a person who may read the shell shows it, and then the audit names them.
	approvalOf := func(action, who string) string {
		return s.approval("fleet_action_get", `{"action_id":"`+action+`","unredacted":true}`, "agent-1", "browser", who, "0")
	}
	shownBy := func(who string) answer { return s.agent("GET", as+"&approval="+approvalOf(id, who), "") }
	before = reads()
	got = shownBy("user:https://idp#bobby")
	expect(t, []any{got.status, got.body["reason"], reads()}, []any{403, "approver-not-owner", before})
	// Nor does an approval of another action's output, or one that an asker of another kind got.
	got = s.agent("GET", as+"&approval="+approvalOf(uuid(), alice), "")
	expect(t, []any{got.status, got.body["reason"], reads()}, []any{403, "approval-mismatch", before})
	got = s.agent("GET", strings.Replace(as, "=bearer", "=oidc", 1)+"&approval="+approvalOf(id, alice), "")
	expect(t, []any{got.status, got.body["reason"], reads()}, []any{403, "approval-not-used", before})
	expect(t, s.agent("GET", as+"&unredacted=true", "").status, 422)
	expect(t, result(shownBy(alice))["output"], any("ok\ntoken "+token+" end\n"))
	expect(t, s.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.shell-output' AND principal_id = $1 AND detail LIKE '%"unredacted":true%'`, alice), 1)
	for _, table := range []string{"ai_audit", "fleet_assistant_actions", "ai_approvals"} {
		expect(t, s.count(`SELECT count(*) FROM `+table+` a WHERE to_jsonb(a)::text LIKE '%hunter2%'`), 0)
	}
	list := s.shellsOf("bearer", "agent-1")
	if !strings.Contains(list.raw, shell) || strings.Contains(list.raw, "hunter2") {
		t.Errorf("the shells read %s", list.raw)
	}
	s.personAlso(`[]`)
	expect(t, s.actionOf(id, "agent-1").body["reason"], "assistant-not-allowed")
}

func TestAShellNeedsItsSettingAndAPersonSignedInThemselves(t *testing.T) {
	s := newAssistantShells(t)
	s.fleetd()
	s.personAlso(`["delegated", "anonymous"]`)
	anonymousAs(s.api, `"`+alice+`"`)
	for who, reason := range map[string]string{"browser": "approver-signed-out", bob: "tmux-not-allowed"} {
		_, got := s.approved(who, commandBody("ls"))
		expect(t, []any{got.status, got.body["reason"]}, []any{403, reason})
	}
	id := s.ask(commandBody("ls"))
	s.decide(id, "approved", "browser", alice)
	s.sql(`UPDATE settings SET value = 'false' WHERE name = $1`, fleet.TmuxShellSetting)
	got := s.agent("POST", actionsPath+"/"+id+"/confirm", commandBody("ls"))
	expect(t, []any{got.status, got.body["reason"]}, []any{409, "tmux-off"})
	expect(t, s.agent("POST", actionsPath, commandBody("ls")).body["reason"], "tmux-off")
	expect(t, s.count(`SELECT count(*) FROM fleet_shells`), 0)
}

func TestACommandThatDidNotStartNeverStartsLaterAndGivesItsApprovalBack(t *testing.T) {
	s := newAssistantShells(t)
	id, got := s.approved(alice, commandBody("ls"))
	expect(t, []any{got.status, got.body["reason"]}, []any{409, "machine-offline"})
	shell := s.text(`SELECT id::text FROM fleet_shells`)
	expect(t, s.start(shell).status, 409)
	expect(t, s.actionOf(id, "agent-1").body["state"], "approved")
	got, _ = s.runs(s.fleetd(), id, commandBody("ls"))
	expect(t, got.body["state"], "done")
}

func TestAnApprovedStopEndsAShell(t *testing.T) {
	s := newAssistantShells(t)
	shell := s.openShell()
	_, got := s.approved(bob, actionBody("fleet_shell_stop", "shell_id", shell))
	expect(t, got.body["reason"], "unknown-shell")
	_, got = s.approved(alice, actionBody("fleet_shell_stop", "shell_id", shell))
	expect(t, result(got)["state"], "ended")
}

// Every browser's label is "You", which the approver would read as themselves.
func TestTheApproverSeesWhichPrincipalAsks(t *testing.T) {
	l := startable(t)
	for id, shows := range map[string]string{bob: "Asked by: " + bob, "browser": "Asked by: browser (not signed in)"} {
		action := l.ask(startBody("asked_by", map[string]any{"kind": "browser", "id": id, "label": "You"}))
		for _, column := range []string{"input_summary", "requested_by_label"} {
			got := l.text(`SELECT `+column+` FROM ai_approvals WHERE id = $1::uuid`, action)
			if !strings.Contains("Asked by: "+got, shows) || strings.Contains(got, "You") {
				t.Errorf("%s's %s reads %s", id, column, got)
			}
		}
	}
	expect(t, l.agent("POST", actionsPath, startBody("asked_by", map[string]any{"kind": "bearer", "id": "a\u202eb", "label": "x"})).status, 422)
}

func (s *shells) shellsOf(kind, id string) answer {
	s.t.Helper()
	got := s.agent("GET", base+"/fleet/shells?asked_by_kind="+kind+"&asked_by_id="+url.QueryEscape(id), "")
	expect(s.t, got.status, 200)
	return got
}

// An asker sees the shells its own actions opened, and a person those the page shows them.
func TestTheShellsListShowsAnAskerItsOwnShellsAlone(t *testing.T) {
	s := newAssistantShells(t)
	page := s.openShell()
	body := commandBody("ls")
	id := s.ask(body)
	s.decide(id, "approved", "browser", alice)
	_, made := s.runs(s.fleetd(), id, body)
	for _, c := range []struct {
		kind, id    string
		page, asked bool
	}{
		{"bearer", "agent-1", false, true}, {"bearer", "agent-2", false, false}, {"browser", "agent-1", false, false},
		{"browser", "browser", false, false}, {"browser", alice, true, true}, {"browser", bob, false, false}, {"bearer", alice, false, false},
	} {
		got := s.shellsOf(c.kind, c.id).raw
		if strings.Contains(got, page) != c.page || strings.Contains(got, made) != c.asked {
			t.Errorf("%s %s reads %s", c.kind, c.id, got)
		}
	}
	expect(t, s.agent("GET", base+"/fleet/shells", "").status, 422)
	expect(t, s.record(made, "offset", 0, "text", castHead, "end", map[string]any{"exit_code": 0, "reason": "exited"}).status, 200)
}

// A browser's ask for a shell or a command is for the person who asks, and no one else releases it.
func TestABrowsersShellIsReleasedByItsAskerAlone(t *testing.T) {
	s := newAssistantShells(t)
	s.settingOn("fleet_tmux_any_person")
	shell := s.openShell()
	by := func(id string) map[string]any { return map[string]any{"kind": "browser", "id": id, "label": "You"} }
	for _, body := range []func(who string) string{
		func(who string) string {
			return actionBody("fleet_shell_open", "machine_id", machineID, "asked_by", by(who))
		},
		func(who string) string {
			return actionBody("fleet_command_run", "machine_id", machineID, "dir", knownDir, "text", "ls", "asked_by", by(who))
		},
		func(who string) string { return actionBody("fleet_shell_stop", "shell_id", shell, "asked_by", by(who)) },
	} {
		got := s.agent("POST", actionsPath, body("browser"))
		expect(t, []any{got.status, got.body["reason"]}, []any{403, "asker-signed-out"})
		anonymous := strings.Replace(body("anonymous:1"), `"browser"`, `"anonymous"`, 1)
		got = s.agent("POST", actionsPath, anonymous)
		expect(t, []any{got.status, got.body["reason"]}, []any{403, "asker-signed-out"})
		_, got = s.approved(alice, body(bob))
		expect(t, []any{got.status, got.body["reason"]}, []any{403, "approver-not-asker"})
	}
	expect(t, s.count(`SELECT count(*) FROM fleet_shells`), 1)
	_, got := s.approved(alice, actionBody("fleet_shell_stop", "shell_id", shell, "asked_by", by(alice)))
	expect(t, result(got)["state"], "ended")
}
