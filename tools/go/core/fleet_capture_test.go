package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/secrets"
)

// A machine's captured login (#9063): fleetd sends a config dir's Claude login that is not in
// the pool to POST …/machines/{machine_id}/logins while the setting fleet_capture_logins is on.
// Core stores it as a claude_login of scope fleet, bound to that machine: only that machine may
// lease, share, adopt, write back, renew, release or record an event on it. A login a person
// adds stays shared across machines.

func capturePath(machine string) string { return "/machines/" + machine + "/logins" }

// captureBody is a capture of login, of account, named name.
func captureBody(login, account, name string) string {
	return mustJSON(map[string]any{"config_dir": homeDir, "login": json.RawMessage(login), "name": name,
		"email": "elan@example.com", "account_uuid": account})
}

// captureOn turns the setting on as the API writes it.
func (l *logins) captureOn() {
	l.t.Helper()
	l.sql(`INSERT INTO settings (name, value) VALUES ('fleet_capture_logins', 'true'::jsonb)
		ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`)
}

func (l *logins) capture(body string) answer {
	l.t.Helper()
	return l.do("POST", rotatorBase+capturePath(machineID), body, bearer(l.token))
}

func noLogin(t *testing.T, got answer) {
	t.Helper()
	if strings.Contains(got.raw, "sk-ant-") {
		t.Fatalf("the answer carries a login: %s", got.raw)
	}
}

func TestACaptureIsRefusedWhileTheSettingIsOff(t *testing.T) {
	l := newLogins(t)
	got := l.capture(captureBody(loginOf(accountA, "mine-AAAA"), accountA, "Elan on devbox"))
	expect(t, []any{got.status, got.body["reason"]}, []any{409, "capture-off"})
	l.sql(`INSERT INTO settings (name, value) VALUES ('fleet_capture_logins', '"true"'::jsonb)`)
	got = l.capture(captureBody(loginOf(accountA, "mine-AAAA"), accountA, "Elan on devbox"))
	expect(t, []any{got.status, got.body["reason"]}, []any{409, "capture-off"})
	expect(t, l.count(`SELECT count(*) FROM ai_credentials`), 0)
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines`), 0)
}

func TestACaptureStoresALoginBoundToItsMachine(t *testing.T) {
	l := newLogins(t)
	l.captureOn()
	got := l.capture(captureBody(loginOf(accountA, "mine-AAAA"), accountA, "Elan on devbox"))
	expect(t, got.status, 200)
	noLogin(t, got)
	expect(t, got.body["outcome"], "created")
	credential := got.body["credential"].(map[string]any)
	id := credential["id"].(string)
	expect(t, []any{credential["kind"], credential["scope"], credential["name"], credential["email"],
		credential["account_uuid"], credential["last4"]},
		[]any{"claude_login", "fleet", "Elan on devbox", "elan@example.com", accountA, "AAAA"})
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE credential_id = $1 AND machine_id = $2
		AND account_uuid = $3`, id, machineID, accountA), 1)
	expect(t, l.audits("fleet.capture"), 1)
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.capture' AND detail LIKE '%sk-ant-%'`), 0)

	// Its machine adopts it by hash, as any pool login.
	adopted := l.rotator("POST", "/leases", object("machine_id", machineID, "config_dir", homeDir,
		"holds_sha256", refreshOf("mine-AAAA")), 200)
	expect(t, leaseOf(t, adopted)["credential"].(map[string]any)["id"], id)
}

func TestAnotherMachineCannotCaptureForThisMachine(t *testing.T) {
	l := newLogins(t)
	l.captureOn()
	laptop, token := l.laptop()
	got := l.do("POST", rotatorBase+capturePath(machineID),
		captureBody(loginOf(accountA, "mine-AAAA"), accountA, "Elan on devbox"), bearer(token))
	expect(t, []any{got.status, got.body["reason"]}, []any{403, "machine-of-another-proof"})
	// The path names the machine; the laptop's own capture is bound to the laptop.
	own := l.do("POST", rotatorBase+capturePath(laptop),
		captureBody(loginOf(accountA, "mine-AAAA"), accountA, "Elan on laptop"), bearer(token))
	expect(t, own.status, 200)
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE machine_id = $1`, laptop), 1)
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE machine_id = $1`, machineID), 0)
}

func TestAnotherMachineNeverUsesABoundLogin(t *testing.T) {
	l := newLogins(t)
	l.captureOn()
	got := l.capture(captureBody(loginOf(accountA, "mine-AAAA"), accountA, "Elan on devbox"))
	id := got.body["credential"].(map[string]any)["id"].(string)
	laptop, token := l.laptop()
	as := func(method, path, body string) answer { return l.do(method, rotatorBase+path, body, bearer(token)) }

	// Its pick skips the bound row, as a lease and as a shared use: nothing is usable.
	pick := as("POST", "/leases", object("machine_id", laptop, "config_dir", homeDir))
	expect(t, []any{pick.status, pick.body["mode"], pick.body["recovers_at"]}, []any{200, nil, nil})
	noLogin(t, pick)
	// Its adoption by the bound row's hash finds none.
	adopt := as("POST", "/leases", object("machine_id", laptop, "config_dir", homeDir,
		"holds_sha256", refreshOf("mine-AAAA")))
	expect(t, []any{adopt.status, adopt.body["reason"]}, []any{409, "not-held"})

	// The bound machine leases it; the laptop's direct calls on it are refused.
	epoch := leaseOf(t, l.lease())["lease_epoch"].(float64)
	refused := func(got answer) {
		t.Helper()
		expect(t, []any{got.status, got.body["reason"]}, []any{403, "machine-bound"})
	}
	refused(as("PUT", "/leases/"+id, `{"machine_id":"`+laptop+`","lease_epoch":`+jsonNumber(epoch)+
		`,"login":`+loginOf(accountA, "theirs-ZZZZ")+`}`))
	refused(as("POST", "/leases/"+id+"/renew", object("machine_id", laptop, "lease_epoch", epoch)))
	refused(as("DELETE", "/leases/"+id+"?machine_id="+laptop+"&lease_epoch="+jsonNumber(epoch), ""))
	refused(as("POST", "/events", object("machine_id", laptop, "entry_uuid", uuid(), "credential_id", id,
		"epoch", 0, "kind", "permanent", "reason", "billing_error")))
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND status = 'active'`, id), 1)

	// A login a person adds stays shared across machines: the laptop leases it.
	shared := l.add(loginOf(accountB, "person-BBBB"))
	lease := leaseOf(t, as("POST", "/leases", object("machine_id", laptop, "config_dir", homeDir)))
	expect(t, lease["credential"].(map[string]any)["id"], shared)
}

func TestARecaptureUpdatesOnlyANewerLogin(t *testing.T) {
	l := newLogins(t)
	l.captureOn()
	first := l.capture(captureBody(loginAt(accountA, "first-AAAA", soon(time.Hour)), accountA, "Elan on devbox"))
	id := first.body["credential"].(map[string]any)["id"].(string)

	newer := l.capture(captureBody(loginAt(accountA, "newer-NNNN", soon(2*time.Hour)), accountA, "Elan on devbox"))
	expect(t, newer.status, 200)
	noLogin(t, newer)
	expect(t, []any{newer.body["outcome"], newer.body["credential"].(map[string]any)["id"],
		newer.body["credential"].(map[string]any)["last4"]}, []any{"updated", id, "NNNN"})

	older := l.capture(captureBody(loginAt(accountA, "older-OOOO", soon(30*time.Minute)), accountA, "Elan on devbox"))
	expect(t, older.status, 200)
	expect(t, []any{older.body["outcome"], older.body["credential"].(map[string]any)["id"],
		older.body["credential"].(map[string]any)["last4"]}, []any{"kept", id, "NNNN"})
	expect(t, l.count(`SELECT count(*) FROM ai_credentials`), 1)

	// Another account on the machine is a row of its own, never an overwrite.
	other := l.capture(captureBody(loginAt(accountB, "other-BBBB", soon(time.Hour)), accountB, "Ann on devbox"))
	expect(t, other.body["outcome"], "created")
	if other.body["credential"].(map[string]any)["id"] == id {
		t.Fatalf("another account's capture wrote over the first row")
	}
	expect(t, l.count(`SELECT count(*) FROM ai_credentials`), 2)
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE machine_id = $1`, machineID), 2)

	// A person deletes a captured login as any; the next capture of the account makes a new row.
	l.sql(`DELETE FROM ai_credentials WHERE id = $1`, id)
	again := l.capture(captureBody(loginAt(accountA, "again-GGGG", soon(time.Hour)), accountA, "Elan on devbox"))
	expect(t, again.body["outcome"], "created")
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE credential_id = $1`, id), 0)
	// Each capture is audited, the kept one too.
	expect(t, l.audits("fleet.capture"), 5)
}

// A re-capture whose login ends more than 24 hours on is no real login: it is refused as what it
// is, never answered kept.
func TestARecaptureThatEndsTooLateIsRefused(t *testing.T) {
	l := newLogins(t)
	l.captureOn()
	first := l.capture(captureBody(loginAt(accountA, "first-AAAA", soon(time.Hour)), accountA, "Elan on devbox"))
	id := first.body["credential"].(map[string]any)["id"].(string)

	late := l.capture(captureBody(loginAt(accountA, "late-LLLL", soon(48*time.Hour)), accountA, "Elan on devbox"))
	expect(t, []any{late.status, late.body["reason"], late.body["outcome"]}, []any{422, "expires-too-late", nil})
	noLogin(t, late)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND last4 = 'AAAA'`, id), 1)
	expect(t, l.audits("fleet.capture"), 1)
}

// A row a person disabled takes no new login from a re-capture, until a person enables it again.
// Secure by default: a machine cannot refresh a login that a person took out of use.
func TestARecaptureOfADisabledRowIsRefused(t *testing.T) {
	l := newLogins(t)
	l.captureOn()
	first := l.capture(captureBody(loginAt(accountA, "first-AAAA", soon(time.Hour)), accountA, "Elan on devbox"))
	id := first.body["credential"].(map[string]any)["id"].(string)
	l.sql(`UPDATE ai_credentials SET status = 'disabled' WHERE id = $1`, id)

	newer := l.capture(captureBody(loginAt(accountA, "newer-NNNN", soon(2*time.Hour)), accountA, "Elan on devbox"))
	expect(t, []any{newer.status, newer.body["reason"]}, []any{409, "login-disabled"})
	noLogin(t, newer)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND last4 = 'AAAA' AND status = 'disabled'`, id), 1)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials`), 1)
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE credential_id = $1`, id), 1)

	// Enabled again, the row takes the newer login.
	l.sql(`UPDATE ai_credentials SET status = 'active' WHERE id = $1`, id)
	again := l.capture(captureBody(loginAt(accountA, "newer-NNNN", soon(2*time.Hour)), accountA, "Elan on devbox"))
	expect(t, []any{again.status, again.body["outcome"]}, []any{200, "updated"})
}

func TestACaptureTakesOnlyAClaudeLoginOfItsAccount(t *testing.T) {
	l := newLogins(t)
	l.captureOn()
	// The login's own account must be the one the body names.
	mismatch := l.capture(captureBody(loginOf(accountB, "mine-BBBB"), accountA, "Elan on devbox"))
	expect(t, []any{mismatch.status, mismatch.body["reason"]}, []any{422, "account-mismatch"})
	// Only a claudeAiOauth login: an API key, or another kind or scope, is refused.
	key := l.capture(mustJSON(map[string]any{"config_dir": homeDir, "login": map[string]any{"apiKey": "sk-ant-api03-x"},
		"name": "Elan on devbox", "account_uuid": accountA}))
	expect(t, key.status, 400)
	noLogin(t, key)
	for _, extra := range []string{"kind", "scope"} {
		body := map[string]any{"config_dir": homeDir, "login": json.RawMessage(loginOf(accountA, "mine-AAAA")),
			"name": "Elan on devbox", "account_uuid": accountA, extra: "anthropic_api_key"}
		got := l.capture(mustJSON(body))
		expect(t, got.status, 422)
	}
	expect(t, l.count(`SELECT count(*) FROM ai_credentials`), 0)
}

// One machine's token can name any account_uuid, so captures are capped per machine and across
// the pool: a machine cannot fill the credential cap that every other credential needs.
func TestCapturesAreCappedPerMachineAndAcrossThePool(t *testing.T) {
	l := newLogins(t)
	l.captureOn()
	accountN := func(n int) string { return fmt.Sprintf("8d2c3a4e-0000-4000-8000-%012x", 0x100+n) }
	for n := range secrets.CaptureMachineMax {
		got := l.capture(captureBody(loginOf(accountN(n), fmt.Sprintf("cap-%04d", n)), accountN(n), "Elan on devbox"))
		expect(t, got.status, 200)
	}
	got := l.capture(captureBody(loginOf(accountN(99), "cap-0099"), accountN(99), "Elan on devbox"))
	expect(t, []any{got.status, got.body["reason"]}, []any{409, "capture-cap"})
	// A later capture of an account the machine already holds still updates its row.
	again := l.capture(captureBody(loginOf(accountN(0), "cap-0000"), accountN(0), "Elan on devbox"))
	expect(t, again.status, 200)

	// Across machines, the pool's captured rows stop at secrets.CapturePoolMax.
	token, _ := accessToken(l.api, "fleet")
	next := secrets.CaptureMachineMax
	for m := 2; next < secrets.CapturePoolMax+1; m++ {
		id := strings.Repeat(fmt.Sprintf("%x", m), 64)
		expect(t, l.do("PUT", rotatorBase+"/machines/"+id, machineBody(), bearer(token)).status, 200)
		for range secrets.CaptureMachineMax {
			got := l.do("POST", rotatorBase+capturePath(id),
				captureBody(loginOf(accountN(next), fmt.Sprintf("cap-%04d", next)), accountN(next), "Elan"), bearer(token))
			if next < secrets.CapturePoolMax {
				expect(t, got.status, 200)
			} else {
				expect(t, []any{got.status, got.body["reason"]}, []any{409, "capture-cap"})
				next++
				break
			}
			next++
		}
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines`), secrets.CapturePoolMax)
}
