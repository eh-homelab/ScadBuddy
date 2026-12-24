package main

import (
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"
)

// A person's say over a fleet machine's login: PUT /api/v1/fleet/machines/{machine_id}/login chooses
// one (#11537) and locks the machine to it (#11538), GET /api/v1/fleet/machine-logins shows them, and
// fleetd reads both with its rescan poll, asks POST /leases for the chosen one and records the choice.

func machineLoginPath(machine string) string { return "/api/v1/fleet/machines/" + machine + "/login" }

func (l *logins) say(machine, cookie, body string) answer {
	l.t.Helper()
	return l.do("PUT", machineLoginPath(machine), body, personCookie(cookie))
}

func (l *logins) chooses(credential string) {
	l.t.Helper()
	if got := l.say(machineID, l.cookie, object("credential_id", credential)); got.status != 200 {
		l.t.Fatalf("choose a login: %d %s", got.status, got.raw)
	}
}

// machineLogin is the machine's row of the Fleet page's read, and the pool's logins by id.
func (l *logins) machineLogin(machine string) (map[string]any, map[string]map[string]any) {
	l.t.Helper()
	got := l.do("GET", "/api/v1/fleet/machine-logins", "", personCookie(l.cookie))
	expect(l.t, got.status, 200)
	pool := map[string]map[string]any{}
	for _, row := range got.body["logins"].([]any) {
		login := row.(map[string]any)
		pool[login["id"].(string)] = login
	}
	for _, row := range got.body["machines"].([]any) {
		if m := row.(map[string]any); m["machine_id"] == machine {
			return m, pool
		}
	}
	l.t.Fatalf("no machine %s: %s", machine, got.raw)
	return nil, nil
}

// asks is fleetd's POST /leases for the config dir with the extra fields.
func (l *logins) asks(status int, fields map[string]any) answer {
	l.t.Helper()
	body := map[string]any{"machine_id": machineID, "config_dir": homeDir}
	for k, v := range fields {
		body[k] = v
	}
	return l.rotator("POST", "/leases", mustJSON(body), status)
}

func (l *logins) pollLogin() map[string]any {
	l.t.Helper()
	return l.rotator("GET", "/machines/"+machineID+"/rescan", "", 200).body["login"].(map[string]any)
}

func TestAPersonChoosesAMachinesLoginAndFleetdMovesToIt(t *testing.T) {
	l := newLogins(t)
	first, second := l.add(loginOf(accountA, "first-AAAA")), l.add(loginOf(accountB, "second-BBBB"))
	third := l.add(loginOf(accountC, "third-CCCC"))
	l.sql(`UPDATE ai_credentials SET email = 'elan@example.com', subscription_type = 'max' WHERE id = $1`, first)
	epoch := leaseOf(t, l.lease())["lease_epoch"]
	expect(t, l.pollLogin(), map[string]any{"locked": false, "lock_to": []any{}, "seq": 0.0, "chosen": nil})
	replacing := map[string]any{"credential_id": first, "lease_epoch": epoch}

	// No login is chosen: the machine's token may not name one.
	early := l.asks(409, map[string]any{"replacing": replacing, "chosen": third})
	expect(t, early.body["reason"], "not-chosen")

	l.chooses(third)
	expect(t, l.pollLogin(), map[string]any{"locked": false, "lock_to": []any{}, "seq": 1.0, "chosen": third})
	m, pool := l.machineLogin(machineID)
	choice := m["choice"].(map[string]any)
	expect(t, []any{m["allowed"], m["locked"], choice["credential_id"], choice["pending"], choice["ran_at"]},
		[]any{true, false, third, true, nil})
	expect(t, m["holds"], []any{map[string]any{"config_dir": homeDir, "credential_id": first, "shared": false}})
	expect(t, []any{pool[first]["state"], pool[first]["last4"], pool[first]["only_machine_id"]}, []any{"ready", "AAAA", nil})
	expect(t, []any{pool[first]["email"], pool[first]["subscription_type"]}, []any{"elan@example.com", "max"})
	expect(t, pool[second]["email"], nil)
	if _, ok := pool[first]["secret"]; ok {
		t.Fatal("the read names a login's secret")
	}

	// Only the chosen one, not the next by priority.
	other := l.asks(409, map[string]any{"replacing": replacing, "chosen": second})
	expect(t, other.body["reason"], "not-chosen")
	moved := l.asks(200, map[string]any{"replacing": replacing, "chosen": third})
	expect(t, []any{moved.body["mode"], leaseOf(t, moved)["credential"].(map[string]any)["id"]}, []any{"lease", third})
	expect(t, revealedLogin(t, leaseOf(t, moved))["accessToken"], "sk-ant-oat01-access-third-CCCC")

	report := func(seq int, status int) answer {
		return l.rotator("POST", "/machines/"+machineID+"/login-choice",
			mustJSON(map[string]any{"seq": seq, "results": []any{map[string]any{"config_dir": homeDir, "result": "moved"}}}), status)
	}
	expect(t, report(2, 409).body["reason"], "unknown-choice")
	expect(t, report(1, 200).body["pending"], false)
	expect(t, report(1, 200).body["done_seq"], 1.0)
	expect(t, l.pollLogin(), map[string]any{"locked": false, "lock_to": []any{}, "seq": 1.0, "chosen": nil})
	m, _ = l.machineLogin(machineID)
	choice = m["choice"].(map[string]any)
	expect(t, []any{choice["pending"], choice["results"]},
		[]any{false, []any{map[string]any{"config_dir": homeDir, "result": "moved"}}})
	// The choice ran: it reveals its login no more.
	expect(t, l.asks(409, map[string]any{"replacing": replacing, "chosen": third}).body["reason"], "not-chosen")
	expect(t, l.audits("fleet.choose-login"), 1)

	// A later choice replaces one that waits, and the older one's report changes nothing.
	l.chooses(second)
	l.chooses(first)
	expect(t, report(2, 200).body["pending"], true)
	expect(t, l.pollLogin(), map[string]any{"locked": false, "lock_to": []any{}, "seq": 3.0, "chosen": first})
}

// A login that another machine leases becomes one both share, so that each one's refresh reaches the
// other through the row.
func TestAChosenLoginInUseElsewhereIsShared(t *testing.T) {
	l := newLogins(t)
	mine := l.add(loginAt(accountA, "mine-AAAA", soon(time.Hour)))
	epoch := leaseOf(t, l.lease())["lease_epoch"]
	theirs := l.add(loginAt(accountB, "theirs-BBBB", soon(time.Hour)))
	laptop, token := l.laptop()
	as := func(method, path, body string) answer { return l.do(method, rotatorBase+path, body, bearer(token)) }
	leased := as("POST", "/leases", object("machine_id", laptop, "config_dir", homeDir))
	expect(t, leaseOf(t, leased)["credential"].(map[string]any)["id"], theirs)
	stale := leaseOf(t, leased)["lease_epoch"]

	l.chooses(theirs)
	got := l.asks(200, map[string]any{"replacing": map[string]any{"credential_id": mine, "lease_epoch": epoch}, "chosen": theirs})
	expect(t, sharedOf(t, got)["credential"].(map[string]any)["id"], theirs)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND leased_to IS NULL`, theirs), 1)
	expect(t, l.count(`SELECT count(*) FROM fleet_login_uses WHERE credential_id = $1`, theirs), 2)
	expect(t, l.audits("fleet.share"), 1)

	// The machine that leased it learns so at its next call, and adopts the use it was left.
	renewed := as("POST", "/leases/"+theirs+"/renew", object("machine_id", laptop, "lease_epoch", stale))
	expect(t, []any{renewed.status, renewed.body["reason"]}, []any{409, "lease-stale"})
	adopted := as("POST", "/leases", object("machine_id", laptop, "config_dir", homeDir, "holds_sha256", refreshOf("theirs-BBBB")))
	expect(t, []any{adopted.status, adopted.body["mode"]}, []any{200, "shared"})
	// Its refresh is taken, and the machine that chose the login fetches it.
	write := as("PUT", "/leases/"+theirs, `{"machine_id":"`+laptop+`","config_dir":"`+homeDir+`","previous_sha256":"`+
		refreshOf("theirs-BBBB")+`","login":`+loginAt(accountB, "later-CCCC", soon(2*time.Hour))+`}`)
	expect(t, write.status, 200)
	l.rotator("DELETE", "/leases/"+mine+"?machine_id="+machineID+"&lease_epoch="+jsonNumber(epoch.(float64)), "", 200)
	fetched := l.asks(200, map[string]any{"holding_only": true})
	expect(t, revealedLogin(t, sharedOf(t, fetched))["accessToken"], "sk-ant-oat01-access-later-CCCC")
	m, _ := l.machineLogin(laptop)
	expect(t, m["holds"], []any{map[string]any{"config_dir": homeDir, "credential_id": theirs, "shared": true}})
}

func TestALoginTheMachineCannotUseIsNotChosen(t *testing.T) {
	l := newLogins(t)
	disabled, cooling := l.add(loginOf(accountA, "disabled-AAAA")), l.add(loginOf(accountB, "cooling-BBBB"))
	bound, ready := l.add(loginOf(accountC, "bound-CCCC")), l.add(loginOf(accountD, "ready-DDDD"))
	laptop, _ := l.laptop()
	l.sql(`UPDATE ai_credentials SET status = 'disabled' WHERE id = $1`, disabled)
	l.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = '2099-01-01T00:00:00Z' WHERE id = $1`, cooling)
	l.sql(`INSERT INTO fleet_login_machines (credential_id, machine_id, account_uuid) VALUES ($1, $2, $3)`, bound, laptop, accountC)
	for id, reason := range map[string]string{disabled: "login-disabled", bound: "machine-bound"} {
		got := l.say(machineID, l.cookie, object("credential_id", id, "locked", true))
		expect(t, []any{got.status, got.body["reason"]}, []any{409, reason})
	}
	got := l.say(machineID, l.cookie, object("credential_id", "no-such-login"))
	expect(t, []any{got.status, got.body["reason"]}, []any{404, "unknown-credential"})
	// A refused choice locks nothing.
	m, pool := l.machineLogin(machineID)
	expect(t, []any{m["locked"], m["choice"]}, []any{false, nil})
	expect(t, []any{pool[disabled]["state"], pool[cooling]["state"], pool[bound]["only_machine_id"], pool[ready]["state"]},
		[]any{"disabled", "cooling_down", laptop, "ready"})
	expect(t, pool[cooling]["recovers_at"], "2099-01-01T00:00:00+00:00")

	// One that stops being usable after the choice reveals nothing.
	l.chooses(ready)
	l.sql(`UPDATE ai_credentials SET status = 'disabled' WHERE id = $1`, ready)
	expect(t, l.asks(409, map[string]any{"chosen": ready}).body["reason"], "login-unusable")
	expect(t, l.audits("fleet.reveal"), 0)
}

// A login at its usage limit is a person's to choose (#11623), leased or shared, though no rotation picks it.
func TestALoginAtItsLimitIsChosen(t *testing.T) {
	l := newLogins(t)
	first, cooling := l.add(loginOf(accountA, "first-AAAA")), l.add(loginOf(accountB, "cooling-BBBB"))
	epoch := leaseOf(t, l.lease())["lease_epoch"]
	const until = "2099-01-01T00:00:00+00:00"
	l.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = $2 WHERE id = $1`, cooling, until)
	replacing := map[string]any{"credential_id": first, "lease_epoch": epoch}
	expect(t, l.asks(200, map[string]any{"replacing": replacing}).body["lease"], nil)

	l.chooses(cooling)
	moved := l.asks(200, map[string]any{"replacing": replacing, "chosen": cooling})
	expect(t, []any{moved.body["mode"], moved.body["withheld"]}, []any{"lease", false})
	expect(t, revealedLogin(t, leaseOf(t, moved))["accessToken"], "sk-ant-oat01-access-cooling-BBBB")
	// The choice does not end the limit.
	_, pool := l.machineLogin(machineID)
	expect(t, []any{pool[cooling]["state"], pool[cooling]["recovers_at"]}, []any{"cooling_down", until})

	laptop, token := l.laptop()
	got := l.say(laptop, l.cookie, object("credential_id", cooling))
	expect(t, got.status, 200)
	shared := l.do("POST", rotatorBase+"/leases", object("machine_id", laptop, "config_dir", homeDir, "chosen", cooling), bearer(token))
	expect(t, []any{shared.status, shared.body["mode"]}, []any{200, "shared"})
	expect(t, revealedLogin(t, sharedOf(t, shared))["accessToken"], "sk-ant-oat01-access-cooling-BBBB")
}

func TestALockedMachineTakesNoOtherLogin(t *testing.T) {
	l := newLogins(t)
	first, second := l.add(loginOf(accountA, "first-AAAA")), l.add(loginOf(accountB, "second-BBBB"))
	epoch := leaseOf(t, l.lease())["lease_epoch"]
	locked := l.say(machineID, l.cookie, `{"locked": true}`)
	expect(t, []any{locked.status, locked.body["locked"]}, []any{200, true})
	if locked.body["locked_at"] == nil {
		t.Fatalf("no locked_at: %s", locked.raw)
	}
	expect(t, l.pollLogin()["locked"], true)
	// Locked again, nothing changes.
	expect(t, l.say(machineID, l.cookie, `{"locked": true}`).body["locked_at"], locked.body["locked_at"])
	expect(t, l.audits("fleet.lock-machine"), 1)

	// Its login reaches the limit: the rotation is answered none, and when the login is usable again.
	l.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = '2099-01-01T00:00:00Z' WHERE id = $1`, first)
	replacing := map[string]any{"credential_id": first, "lease_epoch": epoch}
	none := l.asks(200, map[string]any{"replacing": replacing})
	expect(t, []any{none.body["mode"], none.body["lease"], none.body["shared"], none.body["locked"], none.body["recovers_at"]},
		[]any{nil, nil, nil, true, "2099-01-01T00:00:00+00:00"})
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND leased_to IS NULL`, second), 1)
	// A successor that core gave it before the lock, in an answer that never arrived, is freed.
	l.sql(`UPDATE ai_credentials SET leased_to = $2, lease_dir = $3, leased_at = now(),
		lease_expires_at = now() + interval '1 hour' WHERE id = $1`, second, machineID, homeDir)
	expect(t, l.asks(200, map[string]any{"replacing": replacing}).body["mode"], nil)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND leased_to IS NULL`, second), 1)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND leased_to = $2`, first, machineID), 1)
	expect(t, l.audits("fleet.release"), 1)
	// Its lease is renewed, and what it holds is still answered.
	l.rotator("POST", "/leases/"+first+"/renew", object("machine_id", machineID, "lease_epoch", epoch), 200)
	expect(t, l.asks(200, map[string]any{"holding_only": true}).body["withheld"], true)
	// A dir with no login gets none.
	expect(t, l.asks(200, map[string]any{"config_dir": "/home/elan/.claude-work"}).body["locked"], true)
	// Another machine is not locked.
	laptop, token := l.laptop()
	free := l.do("POST", rotatorBase+"/leases", object("machine_id", laptop, "config_dir", homeDir), bearer(token))
	expect(t, []any{free.body["mode"], free.body["locked"]}, []any{"lease", false})

	// A person's own choice moves a locked machine, and the lock stays.
	l.chooses(second)
	moved := l.asks(200, map[string]any{"replacing": replacing, "chosen": second})
	expect(t, sharedOf(t, moved)["credential"].(map[string]any)["id"], second)
	expect(t, l.pollLogin()["locked"], true)

	unlocked := l.say(machineID, l.cookie, `{"locked": false}`)
	expect(t, unlocked.body["locked"], false)
	expect(t, l.audits("fleet.unlock-machine"), 1)
	work := l.asks(200, map[string]any{"config_dir": "/home/elan/.claude-work"})
	expect(t, []any{work.body["mode"], work.body["locked"]}, []any{"shared", false})
}

// Locked to a set of logins (#11548), a machine rotates among those and no other.
func TestAMachineLockedToASetRotatesOnlyAmongIt(t *testing.T) {
	l := newLogins(t)
	first, second := l.add(loginOf(accountA, "first-AAAA")), l.add(loginOf(accountB, "second-BBBB"))
	third := l.add(loginOf(accountC, "third-CCCC"))
	epoch := leaseOf(t, l.lease())["lease_epoch"]
	cool := func(id, until string) {
		l.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = $2 WHERE id = $1`, id, until)
	}
	say := func(body map[string]any, status int, reason any) answer {
		t.Helper()
		got := l.say(machineID, l.cookie, mustJSON(body))
		expect(t, []any{got.status, got.body["reason"]}, []any{status, reason})
		return got
	}

	set := []any{first, third}
	locked := say(map[string]any{"locked": true, "lock_to": []any{third, first, third}}, 200, nil)
	sorted := locked.body["lock_to"].([]any)
	if len(sorted) != 2 || !slices.Contains(sorted, any(first)) || !slices.Contains(sorted, any(third)) {
		t.Fatalf("lock_to %v, want %v", sorted, set)
	}
	expect(t, l.pollLogin(), map[string]any{"locked": true, "lock_to": sorted, "seq": 0.0, "chosen": nil})
	// The same again, and a lock that names no set, change nothing.
	say(map[string]any{"locked": true, "lock_to": set}, 200, nil)
	expect(t, say(map[string]any{"locked": true}, 200, nil).body["lock_to"], sorted)
	expect(t, l.audits("fleet.lock-machine"), 1)

	// At the limit it takes the one of the set, though another is next by priority.
	cool(first, "2099-01-02T00:00:00Z")
	replacing := map[string]any{"credential_id": first, "lease_epoch": epoch}
	// Nor the one outside the set that core gave it before, in an answer that never arrived.
	l.sql(`UPDATE ai_credentials SET leased_to = $2, lease_dir = $3, leased_at = now(),
		lease_expires_at = now() + interval '1 hour' WHERE id = $1`, second, machineID, homeDir)
	moved := l.asks(200, map[string]any{"replacing": replacing})
	// Asked again, it is answered the one of the set, not another.
	expect(t, leaseOf(t, l.asks(200, map[string]any{"replacing": replacing}))["credential"].(map[string]any)["id"], third)
	expect(t, l.audits("fleet.release"), 1)
	expect(t, []any{leaseOf(t, moved)["credential"].(map[string]any)["id"], moved.body["locked"]}, []any{third, false})
	l.rotator("DELETE", "/leases/"+first+"?machine_id="+machineID+"&lease_epoch="+jsonNumber(epoch.(float64)), "", 200)

	// The whole set at its limit: none, until the first of it recovers. The free one is left alone.
	cool(third, "2099-01-01T00:00:00Z")
	none := l.asks(200, map[string]any{"replacing": map[string]any{"credential_id": third, "lease_epoch": leaseOf(t, moved)["lease_epoch"]}})
	expect(t, []any{none.body["mode"], none.body["locked"], none.body["recovers_at"]}, []any{nil, true, "2099-01-01T00:00:00+00:00"})
	expect(t, l.asks(200, map[string]any{"config_dir": "/home/elan/.claude-work"}).body["locked"], true)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND leased_to IS NULL`, second), 1)

	// A login outside the set is chosen only with a set that has it.
	say(map[string]any{"credential_id": second}, 409, "login-outside-lock")
	m, _ := l.machineLogin(machineID)
	expect(t, m["choice"], nil)
	say(map[string]any{"credential_id": second, "lock_to": []any{second, third}}, 200, nil)
	say(map[string]any{"lock_to": set}, 409, "login-outside-lock")
	// No set again: no rotation. An unlock ends the set.
	expect(t, say(map[string]any{"lock_to": []any{}}, 200, nil).body["locked"], true)
	say(map[string]any{"lock_to": []any{second}}, 200, nil)
	expect(t, say(map[string]any{"locked": false}, 200, nil).body["lock_to"], []any{})
	expect(t, l.audits("fleet.unlock-machine"), 1)
}

func TestAMachineIsNotLockedToALoginItCannotHave(t *testing.T) {
	l := newLogins(t)
	disabled, bound := l.add(loginOf(accountA, "disabled-AAAA")), l.add(loginOf(accountB, "bound-BBBB"))
	laptop, _ := l.laptop()
	l.sql(`UPDATE ai_credentials SET status = 'disabled' WHERE id = $1`, disabled)
	l.sql(`INSERT INTO fleet_login_machines (credential_id, machine_id, account_uuid) VALUES ($1, $2, $3)`, bound, laptop, accountB)
	for body, want := range map[string][]any{
		`{"locked": true, "lock_to": ["` + bound + `"]}`:                     {409, "machine-bound"},
		`{"locked": true, "lock_to": ["` + disabled + `", "no-such-login"]}`: {404, "unknown-credential"},
		`{"lock_to": ["` + disabled + `"]}`:                                  {422, nil},
		`{"locked": false, "lock_to": ["` + disabled + `"]}`:                 {422, nil},
		`{"locked": true, "lock_to": null}`:                                  {422, nil},
	} {
		got := l.say(machineID, l.cookie, body)
		expect(t, []any{got.status, got.body["reason"]}, want)
	}
	m, _ := l.machineLogin(machineID)
	expect(t, []any{m["locked"], m["lock_to"]}, []any{false, []any{}})
	// One that is only disabled now is kept for later.
	expect(t, l.say(machineID, l.cookie, `{"locked": true, "lock_to": ["`+disabled+`"]}`).status, 200)
}

func TestOnlyTheMachinesPersonChoosesItsLoginUnlessTheSettingIsOn(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginOf(accountA, "first-AAAA"))
	other := l.person(bob)
	body := object("credential_id", id, "locked", true)
	got := l.say(machineID, other, body)
	expect(t, []any{got.status, got.body["reason"]}, []any{403, "login-not-allowed"})
	if !strings.Contains(got.body["detail"].(string), "fleet_login_any_machine") {
		t.Fatalf("the refusal names no setting: %s", got.raw)
	}
	seen := l.do("GET", "/api/v1/fleet/machine-logins", "", personCookie(other))
	expect(t, seen.body["machines"].([]any)[0].(map[string]any)["allowed"], false)
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_logins`), 0)

	l.sql(`INSERT INTO settings (name, value) VALUES ('fleet_login_any_machine', 'true'::jsonb)`)
	expect(t, l.say(machineID, other, body).status, 200)
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_logins WHERE chosen_by = $1 AND locked_by = $1`, bob), 1)

	for _, unknown := range []string{strings.Repeat("2", 64), "not-a-machine"} {
		expect(t, l.say(unknown, l.cookie, body).body["reason"], "unknown-machine")
	}
	expect(t, l.say(machineID, l.cookie, `{}`).status, 422)
}

func TestNoTokenChoosesOrLocks(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginOf(accountA, "first-AAAA"))
	l.sql(`INSERT INTO settings (name, value) VALUES ('fleet_login_any_machine', 'true'::jsonb)`)
	write, _ := accessToken(l.api, "write")
	for name, with := range map[string]func(*http.Request){
		"a write token":       bearer(write),
		"the machine's token": bearer(l.token),
		"the agent service":   bearer(l.api.token),
		"no one":              func(r *http.Request) { r.Header.Del("Authorization") },
	} {
		for _, call := range [][3]string{{"PUT", machineLoginPath(machineID), object("credential_id", id, "locked", true)},
			{"GET", "/api/v1/fleet/machine-logins", ""}} {
			if got := l.do(call[0], call[1], call[2], with); got.status != 401 && got.status != 403 {
				t.Errorf("%s %s: %d %s", name, call[0], got.status, got.raw)
			}
		}
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_logins`), 0)

	// Another machine's token records no choice.
	_, laptopToken := l.laptop()
	l.chooses(id)
	got := l.do("POST", rotatorBase+"/machines/"+machineID+"/login-choice", `{"seq": 1, "results": []}`, bearer(laptopToken))
	expect(t, got.status, 403)
}

func TestForgettingAMachineForgetsItsLockAndChoice(t *testing.T) {
	l := newLogins(t)
	l.chooses(l.add(loginOf(accountA, "first-AAAA")))
	expect(t, l.forget(machineID, l.cookie).status, 204)
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_logins`), 0)
}
