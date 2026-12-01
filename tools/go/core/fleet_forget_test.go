package main

import (
	"net/http"
	"strings"
	"testing"
)

// A person forgets a fleet machine (#8450): DELETE /api/v1/fleet/machines/{machine_id} deletes
// its row, so fleetd registers it again with a new token. The person whose token registered it
// may, and every person may while the setting fleet_forget_any_machine is on.

const bob = "user:https://idp.example#bob"

func forgetPath(machine string) string { return "/api/v1/fleet/machines/" + machine }

func (l *logins) forget(machine, cookie string) answer {
	l.t.Helper()
	return l.do("DELETE", forgetPath(machine), "", personCookie(cookie))
}

func (l *logins) forgetAnyOn() {
	l.t.Helper()
	l.sql(`INSERT INTO settings (name, value) VALUES ('fleet_forget_any_machine', 'true'::jsonb)
		ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`)
}

func (l *logins) machines() int {
	l.t.Helper()
	return l.count(`SELECT count(*) FROM fleet_machines WHERE id = $1`, machineID)
}

func TestAPersonForgetsTheirMachine(t *testing.T) {
	l := newLogins(t)
	leased := l.add(loginOf(accountA, "lease-AAAA"))
	epoch := leaseOf(t, l.lease())["lease_epoch"].(float64)
	shared := l.add(loginOf(accountB, "shared-BBBB"))
	l.sql(`INSERT INTO fleet_login_uses (machine_id, config_dir, credential_id) VALUES ($1, '/home/elan/.claude-b', $2)`,
		machineID, shared)
	l.captureOn()
	captured := l.capture(captureBody(loginOf(accountC, "mine-CCCC"), accountC, "Elan on devbox"))
	expect(t, captured.status, 200)
	bound := captured.body["credential"].(map[string]any)["id"].(string)
	expect(t, l.rotator("PUT", "/machines/"+machineID+"/sessions/"+uuid(), sessionBody(), 200).status, 200)

	got := l.forget(machineID, l.cookie)
	expect(t, []any{got.status, got.raw}, []any{204, ""})
	expect(t, l.machines(), 0)
	expect(t, l.count(`SELECT count(*) FROM fleet_session_hosts WHERE machine_id = $1`, machineID), 0)
	// Its shared use goes with the row, and its lease is released: the login is free again.
	expect(t, l.count(`SELECT count(*) FROM fleet_login_uses WHERE machine_id = $1`, machineID), 0)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND leased_to IS NULL
		AND lease_epoch > $2`, leased, int64(epoch)), 1)
	// A login captured on it is deleted with its binding: a machine that registers the id again
	// captures its own login anew.
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE machine_id = $1`, machineID), 0)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1`, bound), 0)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE priority >= (SELECT count(*) FROM ai_credentials)`), 0)
	expect(t, l.audits("fleet.forget-machine"), 1)
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.forget-machine'
		AND principal_kind = 'person' AND principal_id = $1 AND outcome = 'ok'`, alice), 1)

	again := l.forget(machineID, l.cookie)
	expect(t, []any{again.status, again.body["reason"]}, []any{404, "unknown-machine"})

	// Another machine never gets the deleted login.
	_, laptopToken := l.laptop()
	other := l.do("POST", rotatorBase+"/leases", object("machine_id", strings.Repeat("1", 64), "config_dir", homeDir),
		bearer(laptopToken))
	if strings.Contains(other.raw, bound) {
		t.Fatalf("another machine got the forgotten machine's bound login: %s", other.raw)
	}

	// fleetd registers the machine again, with a new token.
	fresh, _ := accessToken(l.api, "fleet")
	expect(t, l.do("PUT", rotatorBase+"/machines/"+machineID, machineBody(), bearer(fresh)).status, 200)
}

func TestOnlyTheMachinesPersonForgetsItUnlessTheSettingIsOn(t *testing.T) {
	l := newLogins(t)
	other := l.person(bob)
	got := l.forget(machineID, other)
	expect(t, []any{got.status, got.body["reason"]}, []any{403, "forget-not-allowed"})
	if !strings.Contains(got.body["detail"].(string), "fleet_forget_any_machine") {
		t.Fatalf("the refusal names no setting: %s", got.raw)
	}
	expect(t, l.machines(), 1)
	expect(t, l.audits("fleet.forget-machine"), 0)

	l.forgetAnyOn()
	expect(t, l.forget(machineID, other).status, 204)
	expect(t, l.machines(), 0)
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.forget-machine' AND principal_id = $1`, bob), 1)
}

// The issue's case: the token that registered the machine is gone, so no token takes it over
// (403 machine-of-unknown-owner, which names the route). Its person is unknown too, so only the
// setting lets a person forget it; then fleetd registers it with a new token.
func TestAMachineOfAnUnknownOwnerIsForgottenAndRegisteredAgain(t *testing.T) {
	l := newLogins(t)
	l.sql(`DELETE FROM personal_access_tokens`)
	fresh, _ := accessToken(l.api, "fleet")
	refused := l.do("PUT", rotatorBase+"/machines/"+machineID, machineBody(), bearer(fresh))
	expect(t, []any{refused.status, refused.body["reason"]}, []any{403, "machine-of-unknown-owner"})
	if !strings.Contains(refused.body["detail"].(string), "DELETE /api/v1/fleet/machines/") {
		t.Fatalf("the refusal names no route: %s", refused.raw)
	}

	expect(t, l.forget(machineID, l.cookie).body["reason"], "forget-not-allowed")
	l.forgetAnyOn()
	expect(t, l.forget(machineID, l.cookie).status, 204)
	expect(t, l.do("PUT", rotatorBase+"/machines/"+machineID, machineBody(), bearer(fresh)).status, 200)
}

func TestOnlyAPersonSignedInThemselvesForgetsAMachine(t *testing.T) {
	l := newLogins(t)
	l.forgetAnyOn()
	write, _ := accessToken(l.api, "write")
	for name, with := range map[string]func(*http.Request){
		"a write token":        bearer(write),
		"the machine's token":  bearer(l.token),
		"the agent service":    bearer(l.api.token),
		"a fleet-rotator cred": bearer(l.api.credential("fleet-rotator", "crud.fleet-rotator")),
		"no one":               func(r *http.Request) { r.Header.Del("Authorization") },
		"no request header":    func(r *http.Request) { r.Header.Del("Authorization"); r.Header.Set("Cookie", l.cookie) },
	} {
		got := l.do("DELETE", forgetPath(machineID), "", with)
		if got.status != 401 && got.status != 403 {
			t.Errorf("%s: %d %s", name, got.status, got.raw)
		}
	}
	expect(t, l.machines(), 1)
	expect(t, l.audits("fleet.forget-machine"), 0)
}

func TestForgettingAnUnknownMachineIs404(t *testing.T) {
	l := newLogins(t)
	l.forgetAnyOn()
	for _, id := range []string{strings.Repeat("2", 64), "not-a-machine"} {
		got := l.forget(id, l.cookie)
		expect(t, []any{got.status, got.body["reason"]}, []any{404, "unknown-machine"})
	}
	expect(t, l.machines(), 1)
}
