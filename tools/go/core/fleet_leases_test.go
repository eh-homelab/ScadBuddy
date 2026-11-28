package main

import (
	"encoding/json"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/seal"
)

// The login rotator's leases, events and rotations (internal/fleet/leases.go, spec
// 2026-11-26-fleet-session-registry-and-rotator-design §6.2, #7984): a machine's token or proof
// acts for its own machine only, and a login is revealed only to the machine that leased it.

const laptopID = "1111111111111111111111111111111111111111111111111111111111111111"

type rotator struct {
	*api
	keys *seal.Keys
	// mine and theirs are two fleet tokens, of machineID and laptopID.
	mine, theirs string
}

func newRotator(t *testing.T) *rotator {
	t.Helper()
	keys := &seal.Keys{Current: seal.NewKEK(make([]byte, 32))}
	a := newAPIWithKeys(t, "fleet", "", keys)
	g := &rotator{api: a, keys: keys}
	g.mine, _ = accessToken(a, "fleet")
	g.theirs, _ = accessToken(a, "fleet")
	g.call("PUT", "/machines/"+machineID, machineBody(), g.mine, 200)
	g.call("PUT", "/machines/"+laptopID, machineBody(), g.theirs, 200)
	return g
}

func (g *rotator) call(method, path, body, token string, status int) answer {
	g.t.Helper()
	out := g.do(method, rotatorBase+path, body, bearer(token))
	if out.status != status {
		g.t.Fatalf("%s %s: %d %s, want %d", method, path, out.status, out.raw, status)
	}
	return out
}

// loginJSON is a claudeAiOauth object of account, with refresh as its refresh token.
func loginJSON(account, refresh string) string {
	return object("accessToken", "sk-ant-oat01-"+refresh+"-access-token", "refreshToken", refresh,
		"expiresAt", 1798761600000, "accountUuid", account, "subscriptionType", "max")
}

// addLogin stores a fleet claude_login sealed as the pool seals one, and answers its id.
func (g *rotator) addLogin(priority int, account, refresh string) string {
	g.t.Helper()
	id := uuid()
	secret := loginJSON(account, refresh)
	e := seal.SealSecret(g.keys.Current, secret,
		"ai_credentials:"+id+`:{"kind":"claude_login","base_url":null}`)
	g.sql(`INSERT INTO ai_credentials (id, priority, kind, secret_sealed, dek_sealed, kek_id, last4, scope,
		account_uuid) VALUES ($1, $2, 'claude_login', $3, $4, $5, 'oken', 'fleet', $6)`,
		id, priority, e.SecretSealed, e.DEKSealed, e.KEKID, account)
	return id
}

func (g *rotator) lease(machine, token string) answer {
	g.t.Helper()
	return g.call("POST", "/leases", object("machine_id", machine), token, 200)
}

func leased(t *testing.T, a answer) (id string, epoch float64) {
	t.Helper()
	c, ok := a.body["credential"].(map[string]any)
	if !ok {
		t.Fatalf("no lease: %s", a.raw)
	}
	return c["id"].(string), c["lease_epoch"].(float64)
}

const (
	accountA = "aaaaaaaa-0000-4000-8000-000000000001"
	accountB = "bbbbbbbb-0000-4000-8000-000000000002"
	accountC = "cccccccc-0000-4000-8000-000000000003"
)

func TestAMachineLeasesTheBestUsableLoginAndItIsRevealed(t *testing.T) {
	g := newRotator(t)
	cooled := g.addLogin(0, accountA, "r0")
	second := g.addLogin(1, accountB, "r1")
	third := g.addLogin(2, accountC, "r2")
	g.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = now() + interval '1 hour' WHERE id = $1`, cooled)
	// An API key of scope fleet is never leased: only a claude_login is.
	g.sql(`INSERT INTO ai_credentials (id, priority, kind, secret_sealed, dek_sealed, kek_id, last4, scope)
		VALUES ('key', -1, 'anthropic_api_key', '\x00', '\x00', 'k', '', 'fleet')`)

	got := g.lease(machineID, g.mine)
	id, epoch := leased(t, got)
	expect(t, []any{id, epoch}, []any{second, 1.0})
	var login map[string]any
	if err := json.Unmarshal([]byte(loginJSON(accountB, "r1")), &login); err != nil {
		t.Fatal(err)
	}
	expect(t, got.body["login"], any(login))
	expect(t, got.body["recovers_at"], nil)
	expect(t, got.body["credential"].(map[string]any)["leased_to"], machineID)
	if strings.Contains(got.raw, "secret_sealed") {
		t.Fatalf("a sealed column in the answer: %s", got.raw)
	}
	expect(t, g.count(`SELECT count(*) FROM fleet_credential_audit WHERE credential_id = $1 AND outcome = 'ok'
		AND action IN ('lease', 'reveal') AND machine_id = $2`, second, machineID), 2)

	// A second lease of the same machine (another config dir) takes the next login, not its own.
	id, _ = leased(t, g.lease(machineID, g.mine))
	expect(t, id, third)
}

func TestNoUsableLoginAnswersWhenOneRecovers(t *testing.T) {
	g := newRotator(t)
	soon := g.addLogin(0, accountA, "r0")
	sibling := g.addLogin(1, accountA, "r1")
	late := g.addLogin(2, accountB, "r2")
	disabled := g.addLogin(3, accountC, "r3")
	g.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = '2099-01-01T00:00:00Z' WHERE id = $1`, late)
	g.sql(`UPDATE ai_credentials SET status = 'disabled' WHERE id = $1`, disabled)
	// A usage limit is the account's: the sibling of a cooling login is not usable either, and
	// recovers when its account does.
	g.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = '2098-01-01T00:00:00Z' WHERE id = $1`, soon)

	got := g.lease(machineID, g.mine)
	expect(t, got.body["credential"], nil)
	expect(t, got.body["login"], nil)
	expect(t, got.body["recovers_at"], "2098-01-01T00:00:00Z")
	expect(t, g.count(`SELECT count(*) FROM ai_credentials WHERE leased_to IS NOT NULL`), 0)
	expect(t, g.count(`SELECT count(*) FROM fleet_credential_audit WHERE action = 'lease' AND outcome = 'refused'`), 1)
	_ = sibling

	// Disabled and leased elsewhere only: nothing recovers by itself.
	g.sql(`UPDATE ai_credentials SET status = 'disabled', cooldown_until = NULL WHERE id <> $1`, disabled)
	expect(t, g.lease(machineID, g.mine).body["recovers_at"], nil)
}

func TestAnotherLiveMachinesLeaseIsNotTakenButADeadOnesIs(t *testing.T) {
	g := newRotator(t)
	only := g.addLogin(0, accountA, "r0")
	id, epoch := leased(t, g.lease(machineID, g.mine))
	expect(t, id, only)

	none := g.lease(laptopID, g.theirs)
	expect(t, none.body["credential"], nil)
	expect(t, none.body["recovers_at"], nil)

	// The holder is not seen for longer than the lease lives: the laptop takes the login, and
	// the old holder's write-back is refused.
	g.sql(`UPDATE fleet_machines SET last_seen = now() - interval '16 minutes' WHERE id = $1`, machineID)
	took, tookEpoch := leased(t, g.lease(laptopID, g.theirs))
	expect(t, []any{took, tookEpoch}, []any{only, epoch + 1})
	stale := g.call("PUT", "/leases/"+only, object("machine_id", machineID, "lease_epoch", epoch,
		"login", json.RawMessage(loginJSON(accountA, "r0b"))), g.mine, 409)
	expect(t, stale.body["reason"], "stale-lease")
	expect(t, g.count(`SELECT count(*) FROM fleet_credential_audit WHERE action = 'write_back' AND outcome = 'refused'`), 1)
}

func TestTwoMachinesLeasingAtOnceGetOneLoginOnce(t *testing.T) {
	g := newRotator(t)
	g.addLogin(0, accountA, "r0")
	var wg sync.WaitGroup
	got := make([]answer, 2)
	for i, c := range []struct{ machine, token string }{{machineID, g.mine}, {laptopID, g.theirs}} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got[i] = g.do("POST", rotatorBase+"/leases", object("machine_id", c.machine), bearer(c.token))
		}()
	}
	wg.Wait()
	leases := 0
	for _, a := range got {
		expect(t, a.status, 200)
		if a.body["credential"] != nil {
			leases++
		}
	}
	expect(t, leases, 1)
	expect(t, g.count(`SELECT count(*) FROM ai_credentials WHERE lease_epoch = 1`), 1)
}

func TestAWriteBackSealsTheRefreshedLoginAtItsEpoch(t *testing.T) {
	g := newRotator(t)
	id := g.addLogin(0, accountA, "r0")
	_, epoch := leased(t, g.lease(machineID, g.mine))
	put := func(epoch float64, login string) answer {
		return g.do("PUT", rotatorBase+"/leases/"+id, object("machine_id", machineID, "lease_epoch", epoch,
			"login", json.RawMessage(login)), bearer(g.mine))
	}
	ok := put(epoch, loginJSON(accountA, "r0-refreshed"))
	expect(t, ok.status, 200)
	expect(t, ok.body["credential"].(map[string]any)["lease_epoch"], epoch)
	expect(t, ok.body["credential"].(map[string]any)["last4"], "oken")

	stale := put(epoch+1, loginJSON(accountA, "r0-again"))
	expect(t, []any{stale.status, stale.body["reason"]}, []any{409, "stale-lease"})
	other := put(epoch, loginJSON(accountB, "r0-other"))
	expect(t, []any{other.status, other.body["reason"]}, []any{422, "account-changed"})
	expect(t, put(epoch, `{"accessToken": "x"}`).status, 400)
	missing := g.do("PUT", rotatorBase+"/leases/"+uuid(), object("machine_id", machineID, "lease_epoch", 1,
		"login", json.RawMessage(loginJSON(accountA, "r"))), bearer(g.mine))
	expect(t, []any{missing.status, missing.body["reason"]}, []any{404, "unknown-credential"})

	// The pool holds the refreshed login: a release and a new lease reveal it.
	g.call("DELETE", "/leases/"+id+"?machine_id="+machineID, "", g.mine, 200)
	again := g.lease(machineID, g.mine)
	expect(t, again.body["login"].(map[string]any)["refreshToken"], "r0-refreshed")
	expect(t, g.count(`SELECT count(*) FROM fleet_credential_audit WHERE action = 'write_back' AND outcome = 'ok'`), 1)
}

func TestAReleaseIsIdempotent(t *testing.T) {
	g := newRotator(t)
	id := g.addLogin(0, accountA, "r0")
	_, epoch := leased(t, g.lease(machineID, g.mine))
	path := "/leases/" + id + "?machine_id=" + machineID
	// A release at another epoch ends nothing.
	expect(t, g.call("DELETE", path+"&lease_epoch=99", "", g.mine, 200).body["released"], false)
	first := g.call("DELETE", path+"&lease_epoch="+url.QueryEscape("1"), "", g.mine, 200)
	expect(t, first.body["released"], true)
	expect(t, first.body["credential"].(map[string]any)["lease_epoch"], epoch+1)
	expect(t, first.body["credential"].(map[string]any)["leased_to"], nil)
	expect(t, g.call("DELETE", path, "", g.mine, 200).body["released"], false)
	expect(t, g.call("DELETE", "/leases/"+uuid()+"?machine_id="+machineID, "", g.mine, 200).body["released"], false)
	expect(t, g.count(`SELECT count(*) FROM fleet_credential_audit WHERE action = 'release'`), 1)
}

func eventBody(credential, entry, kind string, pairs ...any) string {
	m := []any{"machine_id", machineID, "credential_id", credential, "entry_uuid", entry, "session_id",
		"0b9b0e3e-4f39-4a8a-9d4c-6f1d2b3c4d5e", "kind", kind, "reason", "You've hit your session limit"}
	return object(append(m, pairs...)...)
}

func TestARateLimitCoolsTheAccountOnceAndIsDeduplicated(t *testing.T) {
	g := newRotator(t)
	id := g.addLogin(0, accountA, "r0")
	sibling := g.addLogin(1, accountA, "r1")
	other := g.addLogin(2, accountB, "r2")
	leased(t, g.lease(machineID, g.mine))
	entry := uuid()
	resets := time.Now().Add(2 * time.Hour).UTC().Truncate(time.Second)
	body := eventBody(id, entry, "rate_limit", "reset_source", "epoch", "resets_at", resets.Format(time.RFC3339))
	first := g.call("POST", "/events", body, g.mine, 200)
	expect(t, first.body["duplicate"], false)
	expect(t, first.body["cooldown_until"], resets.Format("2006-01-02T15:04:05Z"))
	expect(t, len(first.body["credentials"].([]any)), 2)
	expect(t, g.count(`SELECT count(*) FROM ai_credentials WHERE status = 'cooling_down' AND cooldown_until = $1`, resets), 2)
	expect(t, g.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND status = 'active'`, other), 1)
	_ = sibling

	// The same entry again (a retry, a second watcher) changes nothing, even with a later reset.
	later := eventBody(id, entry, "rate_limit", "reset_source", "epoch", "resets_at",
		resets.Add(time.Hour).Format(time.RFC3339))
	again := g.call("POST", "/events", later, g.mine, 200)
	expect(t, again.body["duplicate"], true)
	expect(t, again.body["credentials"], []any{})
	expect(t, g.count(`SELECT count(*) FROM ai_credentials WHERE cooldown_until = $1`, resets), 2)
	expect(t, g.count(`SELECT count(*) FROM fleet_credential_events`), 1)

	// A default reset is the agent's default cooldown, a minute; an earlier one never shortens
	// the cooldown the account has.
	short := g.call("POST", "/events", eventBody(id, uuid(), "rate_limit", "reset_source", "default"), g.mine, 200)
	expect(t, short.body["duplicate"], false)
	expect(t, g.count(`SELECT count(*) FROM ai_credentials WHERE cooldown_until = $1`, resets), 2)

	// A permanent failure disables that login only.
	g.call("POST", "/events", eventBody(id, uuid(), "permanent", "category", "authentication_failed"), g.mine, 200)
	expect(t, g.count(`SELECT count(*) FROM ai_credentials WHERE status = 'disabled'`), 1)
	expect(t, g.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND status = 'disabled'`, id), 1)

	// A rate limit's reset is checked.
	for _, bad := range []string{
		eventBody(id, uuid(), "rate_limit"),
		eventBody(id, uuid(), "rate_limit", "reset_source", "epoch"),
		eventBody(id, uuid(), "rate_limit", "reset_source", "default", "resets_at", resets.Format(time.RFC3339)),
		eventBody(id, uuid(), "transient", "reset_source", "text"),
	} {
		expect(t, g.call("POST", "/events", bad, g.mine, 422).status, 422)
	}
}

func TestAnEventOnALoginTheMachineDoesNotHoldIsRefused(t *testing.T) {
	g := newRotator(t)
	held := g.addLogin(0, accountA, "r0")
	g.addLogin(1, accountB, "r1")
	theirs, _ := leased(t, g.lease(laptopID, g.theirs))
	expect(t, theirs, held)
	got := g.call("POST", "/events", eventBody(held, uuid(), "transient", "category", "server_error"), g.mine, 409)
	expect(t, got.body["reason"], "not-leased")
	expect(t, g.count(`SELECT count(*) FROM fleet_credential_events`), 0)
	expect(t, g.count(`SELECT count(*) FROM ai_credentials WHERE last_error IS NOT NULL`), 0)
}

func TestARotationAndItsCheck(t *testing.T) {
	g := newRotator(t)
	from := g.addLogin(0, accountA, "r0")
	to := g.addLogin(1, accountB, "r1")
	leased(t, g.lease(machineID, g.mine))
	g.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = now() + interval '1 hour' WHERE id = $1`, from)
	got, _ := leased(t, g.lease(machineID, g.mine))
	expect(t, got, to)

	made := g.call("POST", "/rotations", object("machine_id", machineID, "config_dir", "/home/elan/.claude",
		"from_credential_id", from, "to_credential_id", to, "reason", "rate_limit"), g.mine, 201)
	rotation := made.body["id"].(string)
	expect(t, made.body["sessions"], []any{})
	expect(t, made.body["verified_at"], nil)
	// A rotation names a login the machine holds.
	free := g.addLogin(2, accountC, "r2")
	refused := g.call("POST", "/rotations", object("machine_id", machineID, "config_dir", "/home/elan/.claude",
		"to_credential_id", free, "reason", "rate_limit"), g.mine, 409)
	expect(t, refused.body["reason"], "not-leased")

	s1, s2 := uuid(), uuid()
	pending := g.call("PUT", "/rotations/"+rotation, object("sessions", []any{
		map[string]any{"session_id": s1, "result": "pending"},
		map[string]any{"session_id": s2, "result": "unreachable"},
	}), g.mine, 200)
	expect(t, pending.body["verified_at"], nil)
	passed := g.call("PUT", "/rotations/"+rotation, object("sessions", []any{
		map[string]any{"session_id": s1, "result": "passed"},
		map[string]any{"session_id": s2, "result": "unreachable"},
	}), g.mine, 200)
	if passed.body["verified_at"] == nil {
		t.Fatalf("a passed session did not verify the rotation: %s", passed.raw)
	}
	expect(t, len(passed.body["sessions"].([]any)), 2)
	expect(t, g.call("PUT", "/rotations/"+rotation, object("sessions", []any{
		map[string]any{"session_id": s1, "result": "maybe"}}), g.mine, 422).status, 422)
	expect(t, g.call("PUT", "/rotations/"+uuid(), object("sessions", []any{}), g.mine, 404).body["reason"], "unknown-rotation")
	expect(t, g.count(`SELECT count(*) FROM fleet_credential_audit WHERE rotation_id = $1::uuid`, rotation), 3)
}

// The fleet chat server's credential never reaches these routes: it serves the unauthenticated
// MCP and must never reveal a secret.
func TestTheFleetChatCallerReachesNoLeaseRoute(t *testing.T) {
	g := newRotator(t)
	id := g.addLogin(0, accountA, "r0")
	chat := g.credential("fleet", "crud.fleet")
	for _, c := range rotatorCalls(id, "fake") {
		got := g.do(c.method, rotatorBase+c.path, c.body, bearer(chat))
		if got.status != 403 || got.body["reason"] != "wrong_caller" {
			t.Errorf("%s %s: %d %s", c.method, c.path, got.status, got.raw)
		}
	}
	// Nor a read or write token.
	for _, scope := range []string{"read", "write"} {
		token, _ := accessToken(g.api, scope)
		got := g.do("POST", rotatorBase+"/leases", object("machine_id", machineID), bearer(token))
		expect(t, []any{got.status, got.body["reason"]}, []any{403, "out_of_scope"})
	}
	expect(t, g.count(`SELECT count(*) FROM ai_credentials WHERE leased_to IS NOT NULL`), 0)
	expect(t, g.count(`SELECT count(*) FROM fleet_credential_audit`), 0)
}

type call struct{ method, path, body string }

// rotatorCalls are one call of each route, for machineID, on login id and rotation.
func rotatorCalls(id, rotation string) []call {
	return []call{
		{"POST", "/leases", object("machine_id", machineID)},
		{"PUT", "/leases/" + id, object("machine_id", machineID, "lease_epoch", 1,
			"login", json.RawMessage(loginJSON(accountA, "x")))},
		{"DELETE", "/leases/" + id + "?machine_id=" + machineID, ""},
		{"POST", "/events", eventBody(id, uuid(), "transient")},
		{"POST", "/rotations", object("machine_id", machineID, "config_dir", "/home/u/.claude",
			"to_credential_id", id, "reason", "rate_limit")},
		{"PUT", "/rotations/" + rotation, object("sessions", []any{})},
	}
}

// Another machine's token, or a bootstrap proof, cannot act for a machine: a revealed login goes
// only to the machine that leased it.
func TestAnotherMachinesTokenOrProofIsRefused(t *testing.T) {
	g := newRotator(t)
	id := g.addLogin(0, accountA, "r0")
	leased(t, g.lease(machineID, g.mine))
	rotation := g.call("POST", "/rotations", object("machine_id", machineID, "config_dir", "/home/u/.claude",
		"to_credential_id", id, "reason", "rate_limit"), g.mine, 201).body["id"].(string)
	proof := rotatorCredential(g.api, "devbox")
	for name, token := range map[string]string{"another token": g.theirs, "a bootstrap proof": proof} {
		for _, c := range rotatorCalls(id, rotation) {
			got := g.do(c.method, rotatorBase+c.path, c.body, bearer(token))
			if got.status != 403 || got.body["reason"] != "machine-of-another-proof" {
				t.Errorf("%s, %s %s: %d %s", name, c.method, c.path, got.status, got.raw)
			}
		}
	}
	expect(t, g.count(`SELECT count(*) FROM ai_credentials WHERE leased_to = $1 AND lease_epoch = 1`, machineID), 1)
	expect(t, g.count(`SELECT count(*) FROM fleet_credential_events`), 0)
	expect(t, g.count(`SELECT count(*) FROM fleet_rotations`), 1)

	// An unregistered machine is a 404.
	got := g.do("POST", rotatorBase+"/leases", object("machine_id", strings.Repeat("2", 64)), bearer(g.mine))
	expect(t, []any{got.status, got.body["reason"]}, []any{404, "unknown-machine"})
}

func TestAProofLeasesForItsOwnMachine(t *testing.T) {
	g := newRotator(t)
	g.addLogin(0, accountA, "r0")
	proof := rotatorCredential(g.api, "spark")
	box := strings.Repeat("3", 64)
	g.call("PUT", "/machines/"+box, machineBody(), proof, 200)
	id, _ := leased(t, g.lease(box, proof))
	expect(t, g.count(`SELECT count(*) FROM fleet_credential_audit WHERE proof_name = 'spark' AND credential_id = $1`, id), 2)
}

func TestWithoutTheKEKTheLeaseRoutesAreNotServed(t *testing.T) {
	a := newAPI(t, "fleet")
	token, _ := accessToken(a, "fleet")
	got := a.do("POST", rotatorBase+"/leases", object("machine_id", machineID), bearer(token))
	expect(t, got.header.Get("X-From"), "python")
}
