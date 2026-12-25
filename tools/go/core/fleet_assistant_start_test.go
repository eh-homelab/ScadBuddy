package main

import (
	"crypto/sha256"
	"encoding/hex"
	"net/url"
	"strings"
	"testing"

	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/testsuite"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
)

// The assistant's start of a fleet session (#9454): a pending action a person approves, then a spawn
// that acts for that person.

const (
	startsPath   = base + "/fleet/session-starts"
	startMachine = base + "/fleet/machines"
	startPrompt  = "fix the flaky test\nthen open a PR"
)

func startBody(pairs ...any) string {
	return object(append([]any{"machine_id", machineID, "dir", knownDir, "asked_by", asker}, pairs...)...)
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
	got := l.agent("POST", startsPath, startBody(pairs...))
	expect(l.t, []any{got.status, got.body["state"]}, []any{200, "pending_approval"})
	return got.body["start_id"].(string)
}

// decide settles a start as the UI does for who, a principal or "browser" for one not signed in.
func (l *logins) decide(id, decision, kind, who string) {
	l.t.Helper()
	by := map[string]any{"kind": kind, "id": who, "label": "Someone"}
	expect(l.t, l.agent("POST", base+"/approvals/settle", js(settleBody(id, decision, map[string]any{"by": by}))).status, 200)
}

func (l *logins) confirmStart(id string, pairs ...any) answer {
	l.t.Helper()
	return l.agent("POST", startsPath+"/"+id+"/confirm", startBody(pairs...))
}

func (l *logins) startOf(id, who string) answer {
	l.t.Helper()
	return l.agent("GET", startsPath+"/"+id+"?asked_by_kind=bearer&asked_by_id="+url.QueryEscape(who), "")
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

func TestOnlyTheAgentServiceReachesTheAssistantsStart(t *testing.T) {
	l := startable(t)
	for _, call := range [][3]string{{"GET", startMachine, ""}, {"POST", startsPath, startBody()}} {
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
	id := l.askStart("prompt", startPrompt)
	summary := l.text(`SELECT input_summary FROM ai_approvals`)
	for _, part := range []string{"devbox", knownDir, startPrompt} {
		if !strings.Contains(summary, part) {
			t.Errorf("the approver does not see %q: %s", part, summary)
		}
	}
	early := l.confirmStart(id, "prompt", startPrompt)
	expect(t, []any{early.status, early.body["reason"]}, []any{409, "approval-pending"})
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)

	l.decide(id, "approved", "browser", alice)
	other := l.confirmStart(id, "prompt", "something else")
	expect(t, []any{other.status, other.body["reason"]}, []any{409, "approval-mismatch"})
	started := l.confirmStart(id, "prompt", startPrompt)
	expect(t, []any{started.status, started.body["state"], started.body["session_id"]}, []any{200, "pending", nil})
	command := started.body["command"].(map[string]any)
	expect(t, []any{command["id"], command["dir"]}, []any{id, knownDir})
	// The same confirm again answers the same command.
	expect(t, l.confirmStart(id, "prompt", startPrompt).body["command"].(map[string]any)["id"], id)
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 1)
	expect(t, l.text(`SELECT requested_by FROM fleet_machine_commands`), alice)

	sum := sha256.Sum256([]byte(startPrompt))
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.tmux-spawn' AND principal_id = $1
		AND detail LIKE '%' || $2 || '%' AND principal_label LIKE '%Agent one%'`, alice, hex.EncodeToString(sum[:])), 1)
	expect(t, l.count(`SELECT count(*) FROM ai_audit a WHERE to_jsonb(a)::text LIKE '%flaky%'`), 0)
	expect(t, l.count(`SELECT count(*) FROM ai_approvals WHERE input_summary LIKE '%flaky%'`), 0)

	claimed := l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/claim", "", 200)
	expect(t, claimed.body["text"], startPrompt)
	l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/result",
		object("result", "done", "tmux_session", command["tmux_session"]), 200)
	got := l.startOf(id, "agent-1")
	expect(t, []any{got.status, got.body["state"], got.body["session_id"]}, []any{200, "done", nil})
	session := claimed.body["copy_session_id"].(string)
	l.inTmux(session)
	expect(t, l.startOf(id, "agent-1").body["session_id"], session)
	expect(t, l.startOf(id, "agent-2").status, 404)
}

func TestAStartTakesAnEmojiAsItIsWritten(t *testing.T) {
	l := startable(t)
	l.askStart("prompt", "né 日本語 \u2764\ufe0f \U0001f468\u200d\U0001f4bb \u2764\ufe0f\u200d\U0001f525 \U0001f44d\U0001f3fd")
}

func TestAStartIsRefusedBeforeAPersonIsAsked(t *testing.T) {
	l := startable(t)
	refused := func(status int, reason string, pairs ...any) {
		t.Helper()
		got := l.agent("POST", startsPath, startBody(pairs...))
		expect(t, []any{got.status, got.body["reason"]}, []any{status, reason})
	}
	refused(422, "unknown-dir", "dir", "/etc")
	expect(t, l.agent("POST", startsPath, startBody("prompt", "\x1b[201~rm")).status, 422)
	// What the approver's page would not show, or would show in another order.
	for _, hidden := range []string{"\u202e", "\u200b", "\u200d", "\ufe0f", "\u2028", "\u3164", "\U000e0041", "\U000e0100", "\ue000",
		"\u2764\ufe0f\ufe0f"} {
		expect(t, l.agent("POST", startsPath, startBody("prompt", "fix it"+hidden+" now")).status, 422)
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
	expect(t, l.confirmStart(id).status, 200)
	expect(t, l.text(`SELECT requested_by FROM fleet_machine_commands WHERE id = $1::uuid`, id), alice)
}

func TestADeniedOrExpiredStartQueuesNothingAndLosesItsPrompt(t *testing.T) {
	l := startable(t)
	denied, late, waiting := l.askStart("prompt", startPrompt), l.askStart("prompt", startPrompt), l.askStart("prompt", startPrompt)
	l.decide(denied, "denied", "browser", alice)
	expect(t, l.confirmStart(denied, "prompt", startPrompt).body["reason"], "approval-denied")
	l.sql(`UPDATE ai_approvals SET expires_at = now() - interval '1 second' WHERE id = $1::uuid`, late)
	expect(t, l.confirmStart(late, "prompt", startPrompt).body["reason"], "approval-expired")
	expect(t, l.startOf(late, "agent-1").body["state"], "expired")
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)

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
	expect(t, l.confirmStart(id).status, 200)
}
