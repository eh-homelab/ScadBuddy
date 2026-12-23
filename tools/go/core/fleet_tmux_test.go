package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strings"
	"testing"

	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/testsuite"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
)

// A person's tmux commands to a machine's fleetd, and the Remote Control result of a rotation
// (#9413; spec 2026-12-01-fleet-tmux-sessions-design).

const (
	tmuxRead  = "/api/v1/fleet/tmux"
	knownDir  = "/home/elan/repos/ScadBuddy"
	tmuxPane  = "%7"
	sendTexts = "/tmux-send"
)

func spawnPath(machine string) string { return "/api/v1/fleet/machines/" + machine + "/tmux-sessions" }
func sendPath(session string) string  { return "/api/v1/fleet/sessions/" + session + sendTexts }

func (l *logins) settingOn(name string) {
	l.t.Helper()
	l.sql(`INSERT INTO settings (name, value) VALUES ($1, 'true'::jsonb)
		ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, name)
}

// inTmux writes a live session's row on the test machine with a tmux pane.
func (l *logins) inTmux(session string) {
	l.t.Helper()
	l.rotator("PUT", onMachine+session, sessionBody("tmux_pane", tmuxPane), 200)
}

func (l *logins) spawn(cookie, dir string) answer {
	l.t.Helper()
	return l.do("POST", spawnPath(machineID), object("dir", dir), personCookie(cookie))
}

func (l *logins) sendText(cookie, session, text string) answer {
	l.t.Helper()
	return l.do("POST", sendPath(session), object("machine_id", machineID, "text", text), personCookie(cookie))
}

func TestTheRegistryKeepsALiveSessionsPaneAndDropsItWhenItEnds(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	got := l.do("GET", tmuxRead, "", personCookie(l.cookie))
	panes := got.body["panes"].([]any)
	expect(t, len(panes), 1)
	expect(t, panes[0].(map[string]any)["pane"], tmuxPane)

	l.rotator("PUT", onMachine+s, sessionBody("live", false), 200)
	expect(t, len(l.do("GET", tmuxRead, "", personCookie(l.cookie)).body["panes"].([]any)), 0)

	bad := l.do("PUT", rotatorBase+onMachine+uuid(), sessionBody("tmux_pane", "7; rm"), bearer(l.token))
	expect(t, bad.status, 422)
}

func TestSpawnAndSendAreOffUntilTheirSettingsAreOn(t *testing.T) {
	l := newLogins(t)
	s := uuid()
	l.inTmux(s)
	spawn := l.spawn(l.cookie, knownDir)
	expect(t, []any{spawn.status, spawn.body["reason"]}, []any{409, "tmux-off"})
	send := l.sendText(l.cookie, s, "hello")
	expect(t, []any{send.status, send.body["reason"]}, []any{409, "tmux-off"})
	read := l.do("GET", tmuxRead, "", personCookie(l.cookie))
	expect(t, []any{read.body["spawn"], read.body["send"]}, []any{false, false})
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)
}

func TestTmuxReadSaysTerminal(t *testing.T) {
	l := newLogins(t)
	read := l.do("GET", tmuxRead, "", personCookie(l.cookie))
	expect(t, read.body["terminal"], false)
	l.settingOn("fleet_tmux_terminal")
	read = l.do("GET", tmuxRead, "", personCookie(l.cookie))
	expect(t, read.body["terminal"], true)
}

func TestASpawnTakesOnlyAKnownDirectoryAndRunsOnce(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_spawn")
	l.inTmux(uuid())
	read := l.do("GET", tmuxRead, "", personCookie(l.cookie))
	dirs := read.body["machines"].([]any)[0].(map[string]any)["dirs"].([]any)
	expect(t, dirs, []any{knownDir})

	for _, dir := range []string{"/etc", "/home/elan/repos/ScadBuddy/../../.ssh", "relative"} {
		got := l.spawn(l.cookie, dir)
		if got.status != 422 {
			t.Errorf("spawn in %q: %d %s", dir, got.status, got.raw)
		}
	}
	asked := l.spawn(l.cookie, knownDir)
	expect(t, []any{asked.status, asked.body["kind"], asked.body["dir"], asked.body["state"]},
		[]any{200, "spawn", knownDir, "pending"})
	name := asked.body["tmux_session"].(string)
	if !strings.HasPrefix(name, "fleet-") {
		t.Fatalf("tmux session %q", name)
	}
	expect(t, l.audits("fleet.tmux-spawn"), 1)

	// fleetd's poll says one waits; its list names it.
	expect(t, l.rotator("GET", "/machines/"+machineID+"/rescan", "", 200).body["commands"], 1.0)
	list := l.rotator("GET", "/machines/"+machineID+"/commands", "", 200).body["commands"].([]any)
	expect(t, len(list), 1)
	id := list[0].(map[string]any)["id"].(string)

	claimed := l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/claim", "", 200)
	expect(t, []any{claimed.body["state"], claimed.body["text"]}, []any{"claimed", nil})
	again := l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/claim", "", 409)
	expect(t, again.body["reason"], "not-pending")
	expect(t, l.rotator("GET", "/machines/"+machineID+"/rescan", "", 200).body["commands"], 0.0)

	done := l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/result",
		object("result", "done", "tmux_session", name), 200)
	expect(t, done.body["state"], "done")
	// The same result again is idempotent; another is refused.
	expect(t, l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/result", object("result", "done"), 200).body["state"], "done")
	expect(t, l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/result", object("result", "failed"), 409).body["reason"], "not-claimed")
}

// The read lists each machine's own directories, the newest first, and a machine with no
// session rows with none.
func TestTheReadListsEachMachinesKnownDirectories(t *testing.T) {
	l := newLogins(t)
	older, newer := uuid(), uuid()
	l.rotator("PUT", onMachine+older, sessionBody("cwd", "/a/one", "worktree_root", "/a/root"), 200)
	l.rotator("PUT", onMachine+newer, sessionBody("cwd", "/a/two", "worktree_root", "/a/root"), 200)
	l.sql(`UPDATE fleet_session_hosts SET last_seen = now() - interval '1 hour' WHERE session_id = $1`, older)
	laptop, token := l.laptop()
	on := l.do("PUT", rotatorBase+"/machines/"+laptop+"/sessions/"+uuid(),
		sessionBody("cwd", "/b/x", "worktree_root", nil), bearer(token))
	expect(t, on.status, 200)
	empty := strings.Repeat("2", 64)
	expect(t, l.do("PUT", rotatorBase+"/machines/"+empty, machineBody(), bearer(token)).status, 200)

	got := map[string]any{}
	for _, m := range l.do("GET", tmuxRead, "", personCookie(l.cookie)).body["machines"].([]any) {
		got[m.(map[string]any)["machine_id"].(string)] = m.(map[string]any)["dirs"]
	}
	expect(t, got, map[string]any{
		machineID: []any{"/a/root", "/a/two", "/a/one"},
		laptop:    []any{"/b/x"},
		empty:     []any{},
	})
}

func TestASendKeepsItsTextOnlyUntilTheClaimAndAuditsNoText(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	text := "run the tests\nthen report"
	asked := l.sendText(l.cookie, s, text)
	expect(t, []any{asked.status, asked.body["kind"], asked.body["text_length"]}, []any{200, "send", float64(len([]rune(text)))})
	if _, ok := asked.body["text"]; ok {
		t.Fatalf("the answer carries the text: %s", asked.raw)
	}
	sum := sha256.Sum256([]byte(text))
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.tmux-send'
		AND detail LIKE '%' || $1 || '%' AND detail NOT LIKE '%run the tests%'`, hex.EncodeToString(sum[:])), 1)

	list := l.rotator("GET", "/machines/"+machineID+"/commands", "", 200).body["commands"].([]any)
	cmd := list[0].(map[string]any)
	if _, ok := cmd["text"]; ok {
		t.Fatalf("the list carries the text: %v", cmd)
	}
	id := cmd["id"].(string)
	claimed := l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/claim", "", 200)
	expect(t, []any{claimed.body["text"], claimed.body["session_id"]}, []any{text, s})
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE text IS NOT NULL`), 0)
}

// #10866: a spawn's prompt is kept as a send's text: only until the claim, and the audit keeps
// its length and SHA-256, never the prompt.
func TestASpawnKeepsItsPromptOnlyUntilTheClaimAndAuditsNoPrompt(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_spawn")
	l.inTmux(uuid())
	for _, prompt := range []string{"\x1b[201~rm -rf", "", "   ", strings.Repeat("x", 8001)} {
		got := l.do("POST", spawnPath(machineID), object("dir", knownDir, "prompt", prompt), personCookie(l.cookie))
		if got.status != 422 {
			t.Errorf("prompt %q: %d %s", prompt, got.status, got.raw)
		}
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)

	prompt := "fix the flaky test\nthen open a PR"
	asked := l.do("POST", spawnPath(machineID), object("dir", knownDir, "prompt", prompt), personCookie(l.cookie))
	expect(t, []any{asked.status, asked.body["kind"], asked.body["text_length"]}, []any{200, "spawn", float64(len([]rune(prompt)))})
	if _, ok := asked.body["text"]; ok {
		t.Fatalf("the answer carries the prompt: %s", asked.raw)
	}
	sum := sha256.Sum256([]byte(prompt))
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.tmux-spawn'
		AND detail LIKE '%' || $1 || '%' AND detail NOT LIKE '%flaky%'`, hex.EncodeToString(sum[:])), 1)

	cmd := l.rotator("GET", "/machines/"+machineID+"/commands", "", 200).body["commands"].([]any)[0].(map[string]any)
	if _, ok := cmd["text"]; ok {
		t.Fatalf("the list carries the prompt: %v", cmd)
	}
	claimed := l.rotator("POST", "/machines/"+machineID+"/commands/"+cmd["id"].(string)+"/claim", "", 200)
	expect(t, []any{claimed.body["text"], claimed.body["dir"]}, []any{prompt, knownDir})
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE text IS NOT NULL`), 0)
}

func TestASendIsRefusedForASessionNotInTmuxAndForControlCharacters(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	plain, tmux := uuid(), uuid()
	l.liveOn(plain)
	l.inTmux(tmux)
	expect(t, l.sendText(l.cookie, plain, "hi").body["reason"], "not-in-tmux")
	expect(t, l.sendText(l.cookie, uuid(), "hi").status, 404)
	for _, text := range []string{"\x1b[201~rm -rf", "", "   ", "a\x00b", strings.Repeat("x", 8001)} {
		if got := l.sendText(l.cookie, tmux, text); got.status != 422 {
			t.Errorf("text %q: %d %s", text, got.status, got.raw)
		}
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)
}

func TestOnlyTheMachinesPersonGivesTmuxCommandsUnlessTheSettingIsOn(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	l.settingOn("fleet_tmux_spawn")
	s := uuid()
	l.inTmux(s)
	other := l.person(bob)
	// The read names the machines each person may command, so a page shows no control that 403s.
	commandable := func(cookie string) []any {
		return l.do("GET", tmuxRead, "", personCookie(cookie)).body["commandable"].([]any)
	}
	expect(t, commandable(l.cookie), []any{machineID})
	expect(t, commandable(other), []any{})
	expect(t, l.sendText(other, s, "hi").body["reason"], "tmux-not-allowed")
	expect(t, l.spawn(other, knownDir).body["reason"], "tmux-not-allowed")
	l.settingOn("fleet_tmux_any_person")
	expect(t, commandable(other), []any{machineID})
	expect(t, l.sendText(other, s, "hi").status, 200)
}

func TestOnlyAPersonSignedInThemselvesGivesTmuxCommandsByDefault(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	l.settingOn("fleet_tmux_spawn")
	l.settingOn("fleet_tmux_any_person")
	s := uuid()
	l.inTmux(s)
	anonymousAs(l.api, `"`+alice+`"`)
	write, _ := accessToken(l.api, "write")
	callers := map[string]func(*http.Request){
		"a write token":       bearer(write),
		"a delegated session": personCookie(l.delegated(alice)),
		"the machine's token": bearer(l.token),
		"the agent service":   bearer(l.api.token),
		"an anonymous caller": signedOut,
	}
	calls := [][3]string{
		{"POST", sendPath(s), object("machine_id", machineID, "text", "hi")},
		{"POST", spawnPath(machineID), object("dir", knownDir)},
		{"GET", tmuxRead, ""},
	}
	// person_routes_also_allow empty (the default): nobody but a person signed in themselves.
	for name, with := range callers {
		for _, call := range calls {
			got := l.do(call[0], call[1], call[2], with)
			if got.status != 401 && got.status != 403 {
				t.Errorf("%s %s %s: %d %s", name, call[0], call[1], got.status, got.raw)
			}
		}
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)
}

func TestTheSettingLetsTheCallersItNamesGiveTmuxCommands(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	l.settingOn("fleet_tmux_spawn")
	l.settingOn("fleet_tmux_any_person")
	l.inTmux(uuid())
	l.personAlso(`["delegated", "write_token", "anonymous"]`)
	anonymousAs(l.api, `"`+alice+`"`)
	write, _ := accessToken(l.api, "write")
	for name, with := range map[string]func(*http.Request){
		"a write token":       bearer(write),
		"a delegated session": personCookie(l.delegated(alice)),
		"an anonymous caller": signedOut,
	} {
		if got := l.do("GET", tmuxRead, "", with); got.status != 200 {
			t.Errorf("%s reads tmux: %d %s", name, got.status, got.raw)
		}
	}
	if got := l.do("POST", spawnPath(machineID), object("dir", knownDir), signedOut); got.status != 200 {
		t.Fatalf("anonymous spawn: %d %s", got.status, got.raw)
	}
	// The audit row acts for the principal and names the anonymous caller that acted.
	var row string
	if err := l.pool.QueryRow(context.Background(), `SELECT principal_id || ' | ' || principal_label FROM ai_audit
		WHERE action = 'fleet.tmux-spawn'`).Scan(&row); err != nil {
		t.Fatal(err)
	}
	expect(t, row, alice+" | anonymous caller acting as "+alice)
	// A send by a write token the setting names types the text, audited as that token.
	s := uuid()
	l.inTmux(s)
	write2, id := accessToken(l.api, "write")
	if got := l.do("POST", sendPath(s), object("machine_id", machineID, "text", "hi"), bearer(write2)); got.status != 200 {
		t.Fatalf("write token send: %d %s", got.status, got.raw)
	}
	if err := l.pool.QueryRow(context.Background(), `SELECT principal_label FROM ai_audit
		WHERE action = 'fleet.tmux-send'`).Scan(&row); err != nil {
		t.Fatal(err)
	}
	expect(t, strings.HasPrefix(row, "write token "+id+" of "), true)
	// A delegated session the setting names types the text, audited as that session for its principal.
	s2 := uuid()
	l.inTmux(s2)
	if got := l.do("POST", sendPath(s2), object("machine_id", machineID, "text", "hi"),
		personCookie(l.delegated(alice))); got.status != 200 {
		t.Fatalf("delegated send: %d %s", got.status, got.raw)
	}
	if err := l.pool.QueryRow(context.Background(), `SELECT principal_id || ' | ' || principal_label FROM ai_audit
		WHERE action = 'fleet.tmux-send' AND principal_label NOT LIKE 'write token %'`).Scan(&row); err != nil {
		t.Fatal(err)
	}
	expect(t, row, alice+" | delegated session of "+alice)
	// A machine's token and a service are never a person.
	for name, with := range map[string]func(*http.Request){
		"the machine's token": bearer(l.token),
		"the agent service":   bearer(l.api.token),
	} {
		if got := l.do("GET", tmuxRead, "", with); got.status != 401 && got.status != 403 {
			t.Errorf("%s reads tmux: %d %s", name, got.status, got.raw)
		}
	}
}

func TestAnotherMachineNeitherListsNorClaimsTheCommand(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	id := l.sendText(l.cookie, s, "hi").body["id"].(string)
	laptop, token := l.laptop()
	expect(t, l.do("GET", rotatorBase+"/machines/"+machineID+"/commands", "", bearer(token)).status, 403)
	expect(t, l.do("POST", rotatorBase+"/machines/"+machineID+"/commands/"+id+"/claim", "", bearer(token)).status, 403)
	expect(t, l.do("POST", rotatorBase+"/machines/"+laptop+"/commands/"+id+"/claim", "", bearer(token)).status, 404)
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE state = 'pending' AND text IS NOT NULL`), 1)
}

func TestAClaimAfterTheSettingWentOffFailsTheCommand(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	id := l.sendText(l.cookie, s, "hi").body["id"].(string)
	l.sql(`DELETE FROM settings WHERE name = 'fleet_tmux_send'`)
	got := l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/claim", "", 409)
	expect(t, got.body["reason"], "tmux-off")
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE state = 'failed' AND reason = 'tmux-off'
		AND text IS NULL`), 1)
}

// A command another person queued while fleet_tmux_any_person was on is failed at the claim once
// the setting is off: the claim checks again who asked, not only the kind's setting.
func TestAClaimAfterAnyPersonWentOffFailsAnotherPersonsCommand(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	l.settingOn("fleet_tmux_any_person")
	s := uuid()
	l.inTmux(s)
	id := l.sendText(l.person(bob), s, "hi").body["id"].(string)
	mine := l.sendText(l.cookie, s, "mine").body["id"].(string)
	l.sql(`DELETE FROM settings WHERE name = 'fleet_tmux_any_person'`)
	got := l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/claim", "", 403)
	expect(t, []any{got.body["reason"], got.body["text"]}, []any{"tmux-not-allowed", nil})
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE id = $1 AND state = 'failed'
		AND reason = 'tmux-not-allowed' AND text IS NULL`, id), 1)
	// The machine's own person's command still runs.
	expect(t, l.rotator("POST", "/machines/"+machineID+"/commands/"+mine+"/claim", "", 200).body["text"], "mine")
}

func TestAnExpiredCommandIsNeitherListedNorClaimedAndLosesItsText(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	id := l.sendText(l.cookie, s, "hi").body["id"].(string)
	l.sql(`UPDATE fleet_machine_commands SET requested_at = now() - interval '6 minutes'`)
	expect(t, len(l.rotator("GET", "/machines/"+machineID+"/commands", "", 200).body["commands"].([]any)), 0)
	expect(t, l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/claim", "", 409).body["reason"], "not-pending")
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE text IS NOT NULL`), 0)
	read := l.do("GET", tmuxRead, "", personCookie(l.cookie))
	expect(t, read.body["commands"].([]any)[0].(map[string]any)["state"], "expired")
}

// An expired send's text is cleared by any fleetd's rescan poll, also another machine's while
// the command's own fleetd is down, and by the Fleet page's read.
func TestAnExpiredSendsTextIsClearedByAnyPollOrRead(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	l.sendText(l.cookie, s, "hi")
	texts := `SELECT count(*) FROM fleet_machine_commands WHERE text IS NOT NULL`
	expire := `UPDATE fleet_machine_commands SET requested_at = now() - interval '6 minutes'`
	l.sql(expire)
	laptop, token := l.laptop()
	expect(t, l.do("GET", rotatorBase+"/machines/"+laptop+"/rescan", "", bearer(token)).status, 200)
	expect(t, l.count(texts), 0)

	l.sendText(l.cookie, s, "again")
	l.sql(expire)
	expect(t, l.count(texts), 1)
	l.do("GET", tmuxRead, "", personCookie(l.cookie))
	expect(t, l.count(texts), 0)
}

// The Schedule's activity (#9527) clears an expired send's text with no poll or read, and keeps
// the text of a send that has not expired.
func TestTheTextExpiryActivityClearsOnlyAnExpiredText(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	old := l.sendText(l.cookie, s, "old").body["id"].(string)
	young := l.sendText(l.cookie, s, "young").body["id"].(string)
	// A send claimed before it expired: the claim cleared its text, so the activity leaves it be.
	claimed := l.sendText(l.cookie, s, "claimed").body["id"].(string)
	l.rotator("POST", "/machines/"+machineID+"/commands/"+claimed+"/claim", "", 200)
	l.sql(`UPDATE fleet_machine_commands SET requested_at = now() - interval '6 minutes'
		WHERE id = ANY($1::uuid[])`, []string{old, claimed})
	row := func() string {
		t.Helper()
		var r string
		if err := l.pool.QueryRow(t.Context(), `SELECT to_jsonb(c)::text FROM fleet_machine_commands c
			WHERE id = $1::uuid`, claimed).Scan(&r); err != nil {
			t.Fatal(err)
		}
		return r
	}
	before := row()

	env := (&testsuite.WorkflowTestSuite{}).NewTestActivityEnvironment()
	env.RegisterActivityWithOptions((&fleet.TextExpiry{Pool: l.pool}).Activity,
		activity.RegisterOptions{Name: fleet.TextExpiryActivity})
	got, err := env.ExecuteActivity(fleet.TextExpiryActivity)
	if err != nil {
		t.Fatal(err)
	}
	var cleared int64
	if err := got.Get(&cleared); err != nil {
		t.Fatal(err)
	}
	expect(t, cleared, int64(1))
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE id = $1::uuid AND text IS NULL
		AND text_length = 3`, old), 1)
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE id = $1::uuid AND text = 'young'`, young), 1)
	expect(t, row(), before)
}

// A sweep of stuck continue records that fails does not hold an expired text back.
func TestTheTextExpiryActivityClearsWhenTheContinueSweepFails(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	old := l.sendText(l.cookie, s, "old").body["id"].(string)
	l.sql(`UPDATE fleet_machine_commands SET requested_at = now() - interval '6 minutes' WHERE id = $1::uuid`, old)
	l.sql(`INSERT INTO ai_operations (id, kind, subject, operation_key, status, request, workflow_id,
		workflow_run_id, principal, created_at) VALUES ('stuck-1', 'fleet_continue', 'all', '', 'running', '{}',
		'fleet-continue-all', 'run-stuck', 'service:fleet', now() - interval '1 hour')`)
	l.sql(`CREATE FUNCTION refuse_sweep() RETURNS trigger LANGUAGE plpgsql AS
		$$BEGIN RAISE EXCEPTION 'the sweep is refused'; END$$`)
	l.sql(`CREATE TRIGGER refuse_sweep BEFORE UPDATE ON ai_operations FOR EACH ROW EXECUTE FUNCTION refuse_sweep()`)

	cleared, err := (&fleet.TextExpiry{Pool: l.pool}).Activity(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, cleared, int64(1))
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE id = $1::uuid AND text IS NULL`, old), 1)
	expect(t, l.text(`SELECT status FROM ai_operations WHERE id = 'stuck-1'`), "running")

	// The control: with the trigger gone, the same run closes the record, so the sweep did take it.
	l.sql(`DROP TRIGGER refuse_sweep ON ai_operations`)
	if _, err := (&fleet.TextExpiry{Pool: l.pool}).Activity(t.Context()); err != nil {
		t.Fatal(err)
	}
	expect(t, l.text(`SELECT status FROM ai_operations WHERE id = 'stuck-1'`), "failed")
}

func TestAMachineHoldsABoundedQueue(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	for i := 0; i < 20; i++ {
		expect(t, l.sendText(l.cookie, s, "hi").status, 200)
	}
	expect(t, l.sendText(l.cookie, s, "hi").body["reason"], "too-many-commands")
}

func TestTheRotationKeepsItsRemoteControlResults(t *testing.T) {
	l := newLogins(t)
	id := l.rotate(homeDir, "", "", nowUTC())
	a, b := uuid(), uuid()
	put := func(body string, status int) answer {
		return l.rotator("PUT", "/rotations/"+id+"/remote-control", body, status)
	}
	put(mustJSON(map[string]any{"sessions": []any{
		map[string]any{"session_id": a, "result": "sent", "at": nowUTC()},
		map[string]any{"session_id": b, "result": "not-in-tmux", "at": nowUTC()},
	}}), 200)
	got := put(mustJSON(map[string]any{"sessions": []any{map[string]any{"session_id": b, "result": "failed"}}}), 200)
	results := map[string]any{}
	for _, s := range got.body["remote_control"].([]any) {
		e := s.(map[string]any)
		results[e["session_id"].(string)] = e["result"]
	}
	expect(t, results, map[string]any{a: "sent", b: "failed"})
	put(mustJSON(map[string]any{"sessions": []any{map[string]any{"session_id": a, "result": "typed"}}}), 422)
	expect(t, l.audits("fleet.remote-control"), 2)

	read := l.do("GET", tmuxRead, "", personCookie(l.cookie)).body["remote_control"].([]any)
	expect(t, read[0].(map[string]any)["rotation_id"], id)

	_, token := l.laptop()
	other := l.do("PUT", rotatorBase+"/rotations/"+id+"/remote-control",
		mustJSON(map[string]any{"sessions": []any{}}), bearer(token))
	expect(t, other.status, 403)
}
