package main

import (
	"encoding/json"
	"testing"
	"time"
)

// A pool login's identity is its account and its organization, never its email: one Claude
// account can sign in to more than one organization (a Team seat and a personal Max plan), and
// each sign-in is a login of its own. A login that names no organization never goes into a row
// that names one (fail closed).

const (
	orgTeam = "5f0e9d1c-0000-4000-8000-0000000000aa"
	orgMax  = "5f0e9d1c-0000-4000-8000-0000000000bb"
)

// loginIn is a login of account in organization org, of subscription sub, that ends at expires.
func loginIn(account, org, sub, tail string, expires int64) string {
	return object("accessToken", "sk-ant-oat01-access-"+tail, "refreshToken", "sk-ant-ort01-refresh-"+tail,
		"expiresAt", expires, "accountUuid", account, "organizationUuid", org, "subscriptionType", sub)
}

func TestTeamAndMaxLoginsOfOneAccountOnOneMachineAreTwoRows(t *testing.T) {
	l := newLogins(t)
	l.captureOn()
	team := l.capture(captureBody(loginIn(accountA, orgTeam, "team", "team-TTTT", soon(time.Hour)), accountA,
		"Elan (team) on devbox"))
	expect(t, []any{team.status, team.body["outcome"]}, []any{200, "created"})
	max := l.capture(captureBody(loginIn(accountA, orgMax, "max", "max-MMMM", soon(2*time.Hour)), accountA,
		"Elan (max) on devbox"))
	expect(t, []any{max.status, max.body["outcome"]}, []any{200, "created"})
	teamID := team.body["credential"].(map[string]any)["id"].(string)
	maxID := max.body["credential"].(map[string]any)["id"].(string)
	if teamID == maxID {
		t.Fatalf("the Max login was written over the Team login's row %s", teamID)
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE machine_id = $1 AND account_uuid = $2`,
		machineID, accountA), 2)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND organization_uuid = $2
		AND subscription_type = 'team' AND last4 = 'TTTT'`, teamID, orgTeam), 1)

	// A later Team login updates the Team row only.
	again := l.capture(captureBody(loginIn(accountA, orgTeam, "team", "later-LLLL", soon(3*time.Hour)), accountA,
		"Elan (team) on devbox"))
	expect(t, []any{again.body["outcome"], again.body["credential"].(map[string]any)["id"]}, []any{"updated", teamID})
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND last4 = 'MMMM'`, maxID), 1)

	// A login of the account that names no organization never goes into a row that names one.
	none := l.capture(captureBody(loginAt(accountA, "none-NNNN", soon(4*time.Hour)), accountA, "Elan on devbox"))
	expect(t, none.body["outcome"], "created")
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE machine_id = $1`, machineID), 3)
}

func TestAWriteBackOfAMaxLoginToATeamRowIsAnotherLogin(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginIn(accountA, orgTeam, "team", "team-TTTT", soon(time.Hour)))
	epoch := leaseOf(t, l.lease())["lease_epoch"].(float64)
	write := func(login string) answer {
		return l.do("PUT", rotatorBase+"/leases/"+id, `{"machine_id":"`+machineID+`","lease_epoch":`+
			jsonNumber(epoch)+`,"login":`+login+`}`, bearer(l.token))
	}
	other := write(loginIn(accountA, orgMax, "max", "max-MMMM", soon(2*time.Hour)))
	expect(t, []any{other.status, other.body["reason"]}, []any{409, "another-account"})
	none := write(loginAt(accountA, "none-NNNN", soon(2*time.Hour)))
	expect(t, []any{none.status, none.body["reason"]}, []any{409, "another-account"})
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND last4 = 'TTTT'
		AND organization_uuid = $2 AND subscription_type = 'team'`, id, orgTeam), 1)
	ok := write(loginIn(accountA, orgTeam, "team", "refreshed-RRRR", soon(2*time.Hour)))
	expect(t, ok.status, 200)
}

func TestASharedWriteBackOfAnotherOrganizationIsRefused(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginIn(accountA, orgTeam, "team", "team-TTTT", soon(time.Hour)))
	epoch := jsonNumber(leaseOf(t, l.lease())["lease_epoch"].(float64))
	laptop, token := l.laptop()
	expect(t, l.do("POST", rotatorBase+"/leases", object("machine_id", laptop, "config_dir", homeDir),
		bearer(token)).body["mode"], "shared")
	l.rotator("DELETE", "/leases/"+id+"?machine_id="+machineID+"&lease_epoch="+epoch, "", 200)
	write := func(login string) answer {
		return l.do("PUT", rotatorBase+"/leases/"+id, mustJSON(map[string]any{"machine_id": laptop,
			"config_dir": homeDir, "previous_sha256": refreshOf("team-TTTT"), "login": json.RawMessage(login)}),
			bearer(token))
	}
	got := write(loginIn(accountA, orgMax, "max", "max-MMMM", soon(2*time.Hour)))
	expect(t, []any{got.status, got.body["reason"]}, []any{422, "account-changed"})
	got = write(loginAt(accountA, "none-NNNN", soon(2*time.Hour)))
	expect(t, []any{got.status, got.body["reason"]}, []any{422, "account-changed"})
	expect(t, write(loginIn(accountA, orgTeam, "team", "later-LLLL", soon(2*time.Hour))).status, 200)
}

func TestARateLimitCoolsOnlyTheSameOrganizationsLogins(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginIn(accountA, orgTeam, "team", "team-TTTT", soon(time.Hour)))
	sibling := l.add(loginIn(accountA, orgTeam, "team", "sibling-SSSS", soon(time.Hour)))
	max := l.add(loginIn(accountA, orgMax, "max", "max-MMMM", soon(time.Hour)))
	credential := leaseOf(t, l.lease())["credential"].(map[string]any)
	expect(t, credential["id"], id)
	until := time.Now().Add(3 * time.Hour).UTC().Format(time.RFC3339)
	got := l.rotator("POST", "/events", object("machine_id", machineID, "entry_uuid", uuid(), "session_id", uuid(),
		"credential_id", id, "epoch", credential["epoch"], "kind", "rate_limit", "until", until,
		"reset_source", "epoch"), 200)
	expect(t, got.body["cooled"], []any{sibling})
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND status = 'active'`, max), 1)

	// The Max login is usable while the Team logins cool down.
	next := l.rotator("POST", "/leases", object("machine_id", machineID, "config_dir", "/home/elan/.claude-2"), 200)
	expect(t, leaseOf(t, next)["credential"].(map[string]any)["id"], max)
}

func TestACaptureOfAnOrganizationTakesTheMachinesRowThatNamesNone(t *testing.T) {
	l := newLogins(t)
	l.captureOn()
	first := l.capture(captureBody(loginAt(accountA, "none-NNNN", soon(2*time.Hour)), accountA, "Elan on devbox"))
	expect(t, []any{first.status, first.body["outcome"]}, []any{200, "created"})
	id := first.body["credential"].(map[string]any)["id"].(string)

	// An older login of the organization keeps the row and its binding as they are.
	older := l.capture(captureBody(loginIn(accountA, orgTeam, "team", "older-OOOO", soon(time.Hour)), accountA,
		"Elan (team) on devbox"))
	expect(t, []any{older.status, older.body["outcome"], older.body["credential"].(map[string]any)["id"]},
		[]any{200, "kept", id})
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE credential_id = $1
		AND organization_uuid IS NULL`, id), 1)

	// A newer one goes into that row, and the row and its binding record its organization.
	newer := l.capture(captureBody(loginIn(accountA, orgTeam, "team", "team-TTTT", soon(3*time.Hour)), accountA,
		"Elan (team) on devbox"))
	expect(t, []any{newer.status, newer.body["outcome"], newer.body["credential"].(map[string]any)["id"]},
		[]any{200, "updated", id})
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE machine_id = $1`, machineID), 1)
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE credential_id = $1
		AND organization_uuid = $2`, id, orgTeam), 1)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND organization_uuid = $2
		AND last4 = 'TTTT'`, id, orgTeam), 1)

	// The row names the organization now: a login that names none makes a row of its own.
	none := l.capture(captureBody(loginAt(accountA, "later-LLLL", soon(4*time.Hour)), accountA, "Elan on devbox"))
	expect(t, none.body["outcome"], "created")
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE machine_id = $1`, machineID), 2)
}

func TestACaptureOfAnotherOrganizationNeverTakesARowAWriteBackGaveAnOrganization(t *testing.T) {
	l := newLogins(t)
	l.captureOn()
	first := l.capture(captureBody(loginAt(accountA, "none-NNNN", soon(time.Hour)), accountA, "Elan on devbox"))
	expect(t, []any{first.status, first.body["outcome"]}, []any{200, "created"})
	id := first.body["credential"].(map[string]any)["id"].(string)
	lease := leaseOf(t, l.lease())
	expect(t, lease["credential"].(map[string]any)["id"], id)
	got := l.do("PUT", rotatorBase+"/leases/"+id, `{"machine_id":"`+machineID+`","lease_epoch":`+
		jsonNumber(lease["lease_epoch"].(float64))+`,"login":`+
		loginIn(accountA, orgTeam, "team", "team-TTTT", soon(2*time.Hour))+`}`, bearer(l.token))
	expect(t, got.status, 200)

	// The binding still names no organization, but its row is the Team login's now.
	max := l.capture(captureBody(loginIn(accountA, orgMax, "max", "max-MMMM", soon(3*time.Hour)), accountA,
		"Elan (max) on devbox"))
	expect(t, []any{max.status, max.body["outcome"]}, []any{200, "created"})
	if max.body["credential"].(map[string]any)["id"] == id {
		t.Fatalf("the Max login was written over the Team login's row %s", id)
	}
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND organization_uuid = $2
		AND last4 = 'TTTT'`, id, orgTeam), 1)
}

func TestAWriteBackRecordsTheOrganizationOnARowThatNamesNone(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginAt(accountA, "none-NNNN", soon(time.Hour)))
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND account_uuid = $2
		AND organization_uuid IS NULL`, id, accountA), 1)
	lease := leaseOf(t, l.lease())
	expect(t, lease["credential"].(map[string]any)["id"], id)
	got := l.do("PUT", rotatorBase+"/leases/"+id, `{"machine_id":"`+machineID+`","lease_epoch":`+
		jsonNumber(lease["lease_epoch"].(float64))+`,"login":`+
		loginIn(accountA, orgTeam, "team", "team-TTTT", soon(2*time.Hour))+`}`, bearer(l.token))
	expect(t, got.status, 200)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND organization_uuid = $2
		AND subscription_type = 'team' AND last4 = 'TTTT'`, id, orgTeam), 1)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE kind = 'claude_login'`), 1)
}

// A login of an organization does not get past a disable of the machine's row that names none:
// the capture is refused and makes no second row.
func TestACaptureOfAnOrganizationIsRefusedByADisabledRowThatNamesNone(t *testing.T) {
	l := newLogins(t)
	l.captureOn()
	first := l.capture(captureBody(loginAt(accountA, "none-NNNN", soon(time.Hour)), accountA, "Elan on devbox"))
	expect(t, []any{first.status, first.body["outcome"]}, []any{200, "created"})
	id := first.body["credential"].(map[string]any)["id"].(string)
	l.sql(`UPDATE ai_credentials SET status = 'disabled' WHERE id = $1`, id)

	team := l.capture(captureBody(loginIn(accountA, orgTeam, "team", "team-TTTT", soon(2*time.Hour)), accountA,
		"Elan (team) on devbox"))
	expect(t, []any{team.status, team.body["reason"], team.body["detail"]}, []any{409, "login-disabled",
		"the machine's captured login of that account is disabled (it names no organization): " +
			"a person must enable it first, or delete it in Settings so that the next capture makes a new one"})
	noLogin(t, team)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials`), 1)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND last4 = 'NNNN'
		AND organization_uuid IS NULL AND status = 'disabled'`, id), 1)
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE machine_id = $1`, machineID), 1)
	expect(t, l.count(`SELECT count(*) FROM fleet_login_machines WHERE credential_id = $1
		AND organization_uuid IS NULL`, id), 1)
}

// The 409 detail names the disabled row that was found (#9377): a row of the login's own
// organization says so, and a capture that names no organization, onto a row that names
// none, says the row names no organization.
func TestADisabledRowsDetailNamesTheRowFound(t *testing.T) {
	const rest = ": a person must enable it first, or delete it in Settings so that the next capture makes a new one"
	for _, c := range []struct {
		name   string
		body   func(last4 string) string
		detail string
	}{
		{"its own organization", func(last4 string) string {
			return captureBody(loginIn(accountA, orgTeam, "team", last4, soon(time.Hour)), accountA, "Elan (team) on devbox")
		}, "the machine's captured login of that account and organization is disabled" + rest},
		{"no organization", func(last4 string) string {
			return captureBody(loginAt(accountA, last4, soon(time.Hour)), accountA, "Elan on devbox")
		}, "the machine's captured login of that account is disabled (it names no organization)" + rest},
	} {
		t.Run(c.name, func(t *testing.T) {
			l := newLogins(t)
			l.captureOn()
			first := l.capture(c.body("one-1111"))
			expect(t, []any{first.status, first.body["outcome"]}, []any{200, "created"})
			id := first.body["credential"].(map[string]any)["id"].(string)
			l.sql(`UPDATE ai_credentials SET status = 'disabled' WHERE id = $1`, id)

			again := l.capture(c.body("two-2222"))
			expect(t, []any{again.status, again.body["reason"], again.body["detail"]}, []any{409, "login-disabled", c.detail})
			noLogin(t, again)
			expect(t, l.count(`SELECT count(*) FROM ai_credentials`), 1)
		})
	}
}
