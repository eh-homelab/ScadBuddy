package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

// The fleet's logins (#7984; spec 2026-11-26-fleet-session-registry-and-rotator-design §6.2):
// the rotator's lease, write-back, release, event and rotation routes, each bound to the
// caller's machine, and a person's route that adds a fleet login.

const fleetLoginsPath = "/api/v1/fleet/logins"

// logins is the API with areas fleet, fleet-logins and credentials, and a KEK.
type logins struct {
	*api
	// token is a fleet access token that owns machineID.
	token string
	// cookie is a person signed in themselves.
	cookie string
}

func newLogins(t *testing.T, options ...routerOption) *logins {
	t.Helper()
	file := filepath.Join(t.TempDir(), "kek")
	if err := os.WriteFile(file, []byte(base64.StdEncoding.EncodeToString(make([]byte, 32))+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	keys, err := seal.LoadKeys(func(name string) string { return map[string]string{seal.Variable: file}[name] })
	if err != nil {
		t.Fatal(err)
	}
	a := newAPIWith(t, "fleet, fleet-logins, credentials, approvals", "", keys, append([]routerOption{withJWKSFetch(frontDoorJWKS(t))}, options...)...)
	l := &logins{api: a}
	l.token, _ = accessToken(a, "fleet")
	l.cookie = l.person(alice)
	expect(t, l.do("PUT", rotatorBase+"/machines/"+machineID, machineBody(), bearer(l.token)).status, 200)
	return l
}

// person is a session cookie of principal, signed in themselves.
func (l *logins) person(principal string) string {
	l.t.Helper()
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	token := base64.RawURLEncoding.EncodeToString(b)
	l.sql(`INSERT INTO auth_sessions (id_hash, principal, issuer, subject, kind, created_at, last_seen_at,
		idle_expires_at, absolute_expires_at) VALUES (sha256($1::bytea), $2, 'i', $2, 'login', now(), now(),
		now() + interval '1 day', now() + interval '2 days')`, []byte(token), principal)
	return "__Host-scadbuddy_session=" + token
}

func personCookie(c string) func(*http.Request) {
	return func(r *http.Request) {
		r.Header.Del("Authorization")
		r.Header.Set("Cookie", c)
		r.Header.Set("X-ScadBuddy-Request", "1")
	}
}

// loginOf is a claudeAiOauth object of account, its access token ending in tail.
func loginOf(account, tail string) string {
	return object("accessToken", "sk-ant-oat01-access-"+tail, "refreshToken", "sk-ant-ort01-refresh-"+tail,
		"expiresAt", 1795000000000, "accountUuid", account, "subscriptionType", "max")
}

// add adds a fleet login as a person does, and answers its id.
func (l *logins) add(login string) string {
	l.t.Helper()
	got := l.do("POST", fleetLoginsPath, object("kind", "claude_login", "secret", login), personCookie(l.cookie))
	if got.status != 200 {
		l.t.Fatalf("add a fleet login: %d %s", got.status, got.raw)
	}
	return got.body["credential"].(map[string]any)["id"].(string)
}

func (l *logins) rotator(method, path, body string, status int) answer {
	l.t.Helper()
	got := l.do(method, rotatorBase+path, body, bearer(l.token))
	if got.status != status {
		l.t.Fatalf("%s %s: %d %s, want %d", method, path, got.status, got.raw, status)
	}
	return got
}

// homeDir is the config dir the tests lease for.
const homeDir = "/home/elan/.claude"

func (l *logins) lease() answer {
	l.t.Helper()
	return l.rotator("POST", "/leases", object("machine_id", machineID, "config_dir", homeDir), 200)
}

// leaseIn leases for dir; replacing, when given, is the {credential_id, lease_epoch} the new
// lease is to replace (a rotation).
func (l *logins) leaseIn(dir string, replacing map[string]any) answer {
	l.t.Helper()
	body := map[string]any{"machine_id": machineID, "config_dir": dir}
	if replacing != nil {
		body["replacing"] = replacing
	}
	return l.rotator("POST", "/leases", mustJSON(body), 200)
}

// leaseOf is a lease answer's lease.
func leaseOf(t *testing.T, got answer) map[string]any {
	t.Helper()
	lease, ok := got.body["lease"].(map[string]any)
	if !ok {
		t.Fatalf("no lease: %s", got.raw)
	}
	return lease
}

func (l *logins) audits(action string) int {
	l.t.Helper()
	return l.count(`SELECT count(*) FROM ai_audit WHERE kind = 'credential' AND action = '` + action + `'`)
}

const (
	accountA = "8d2c3a4e-0000-4000-8000-00000000000a"
	accountB = "8d2c3a4e-0000-4000-8000-00000000000b"
	accountC = "8d2c3a4e-0000-4000-8000-00000000000c"
	accountD = "8d2c3a4e-0000-4000-8000-00000000000d"
)

func TestALeaseRevealsTheBestUsableLogin(t *testing.T) {
	l := newLogins(t)
	disabled := l.add(loginOf(accountA, "disabled-AAAA"))
	cooling := l.add(loginOf(accountB, "cooling-BBBB"))
	best := l.add(loginOf(accountC, "best-CCCC"))
	// Its account is cooling down on another login, so it waits too (#7995 §6.1).
	sibling := l.add(loginOf(accountB, "sibling-DDDD"))
	next := l.add(loginOf(accountD, "next-EEEE"))
	l.sql(`UPDATE ai_credentials SET status = 'disabled' WHERE id = $1`, disabled)
	l.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = now() + interval '2 hours' WHERE id = $1`, cooling)

	lease := leaseOf(t, l.lease())
	credential := lease["credential"].(map[string]any)
	expect(t, credential["id"], best)
	expect(t, []any{credential["leased_to"], lease["lease_epoch"]}, []any{machineID, 1.0})
	var login map[string]any
	if err := json.Unmarshal([]byte(mustJSON(lease["login"])), &login); err != nil {
		t.Fatal(err)
	}
	expect(t, login["accessToken"], "sk-ant-oat01-access-best-CCCC")
	expect(t, l.audits("fleet.lease"), 1)
	expect(t, l.audits("fleet.reveal"), 1)

	// A login held by a machine is not leased again.
	expect(t, leaseOf(t, l.leaseIn("/home/elan/.claude-work", nil))["credential"].(map[string]any)["id"], next)
	// The rest are disabled, cooling, or of a cooling account: none is leased, and the dir shares
	// the best working one (a lease is optional).
	third := l.leaseIn("/home/elan/.claude-third", nil)
	expect(t, []any{third.body["mode"], third.body["lease"]}, []any{"shared", nil})
	expect(t, sharedOf(t, third)["credential"].(map[string]any)["id"], best)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = '`+sibling+`' AND leased_to IS NULL
		AND status = 'active'`), 1)
}

func TestNoUsableLoginAnswersWhenOneRecovers(t *testing.T) {
	l := newLogins(t)
	got := l.lease()
	expect(t, []any{got.body["mode"], got.body["lease"], got.body["shared"], got.body["recovers_at"]},
		[]any{nil, nil, nil, nil})
	cooling := l.add(loginOf(accountA, "cooling-AAAA"))
	l.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = '2099-01-01T00:00:00Z' WHERE id = $1`, cooling)
	got = l.lease()
	expect(t, []any{got.body["lease"], got.body["recovers_at"]}, []any{nil, "2099-01-01T00:00:00+00:00"})
	expect(t, l.audits("fleet.reveal"), 0)
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.lease' AND outcome = 'refused'`), 2)
}

func TestAWriteBackAndAReleaseNeedTheLeaseEpoch(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginOf(accountA, "first-AAAA"))
	epoch := leaseOf(t, l.lease())["lease_epoch"].(float64)
	refreshed := loginOf(accountA, "refreshed-ZZZZ")
	write := func(e float64, login string) answer {
		return l.do("PUT", rotatorBase+"/leases/"+id, `{"machine_id":"`+machineID+`","lease_epoch":`+
			jsonNumber(e)+`,"login":`+login+`}`, bearer(l.token))
	}
	stale := write(epoch-1, refreshed)
	expect(t, []any{stale.status, stale.body["reason"]}, []any{409, "lease-stale"})
	other := write(epoch, loginOf(accountB, "other-BBBB"))
	expect(t, []any{other.status, other.body["reason"]}, []any{409, "another-account"})
	ok := write(epoch, refreshed)
	expect(t, ok.status, 200)
	if strings.Contains(ok.raw, "refreshed-ZZZZ\"") || strings.Contains(ok.raw, "refresh-refreshed") {
		t.Fatalf("a write-back answered the secret: %s", ok.raw)
	}
	expect(t, ok.body["credential"].(map[string]any)["last4"], "ZZZZ")
	expect(t, l.audits("fleet.write_back"), 1)

	release := func(e float64) answer {
		return l.do("DELETE", rotatorBase+"/leases/"+id+"?machine_id="+machineID+"&lease_epoch="+jsonNumber(e), "",
			bearer(l.token))
	}
	gone := release(epoch + 1)
	expect(t, []any{gone.status, gone.body["reason"]}, []any{409, "lease-stale"})
	done := release(epoch)
	expect(t, done.status, 200)
	expect(t, done.body["credential"].(map[string]any)["leased_to"], nil)
	expect(t, l.audits("fleet.release"), 1)
	// The old epoch no longer writes back.
	expect(t, write(epoch, refreshed).status, 409)

	// The written-back login is what the next lease reveals.
	again := leaseOf(t, l.lease())
	expect(t, again["lease_epoch"], epoch+2)
	var login map[string]any
	_ = json.Unmarshal([]byte(mustJSON(again["login"])), &login)
	expect(t, login["refreshToken"], "sk-ant-ort01-refresh-refreshed-ZZZZ")
}

func TestAnEventIsRecordedOncePerEntryAndCoolsTheAccount(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginOf(accountA, "mine-AAAA"))
	sibling := l.add(loginOf(accountA, "sibling-BBBB"))
	other := l.add(loginOf(accountB, "other-CCCC"))
	credential := leaseOf(t, l.lease())["credential"].(map[string]any)
	expect(t, credential["id"], id)
	until := time.Now().Add(3 * time.Hour).UTC().Format(time.RFC3339)
	entry := uuid()
	event := object("machine_id", machineID, "entry_uuid", entry, "session_id", uuid(), "credential_id", id,
		"epoch", credential["epoch"], "kind", "rate_limit", "until", until, "reset_source", "epoch")
	got := l.rotator("POST", "/events", event, 200)
	expect(t, got.body["duplicate"], false)
	expect(t, got.body["transition"], map[string]any{"before": "active", "after": "cooling_down", "recovered": false})
	expect(t, got.body["cooled"], []any{sibling})
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE status = 'cooling_down'`), 2)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = '`+other+`' AND status = 'active'`), 1)

	again := l.rotator("POST", "/events", event, 200)
	expect(t, []any{again.body["duplicate"], again.body["transition"]}, []any{true, nil})
	expect(t, l.count(`SELECT count(*) FROM fleet_credential_events`), 1)

	// A login the machine does not lease takes no event.
	refused := l.do("POST", rotatorBase+"/events", object("machine_id", machineID, "entry_uuid", uuid(),
		"credential_id", other, "epoch", 0, "kind", "permanent", "reason", "billing_error"), bearer(l.token))
	expect(t, []any{refused.status, refused.body["reason"]}, []any{409, "not-leased"})
}

func TestARotationIsRecordedAndChecked(t *testing.T) {
	l := newLogins(t)
	from, to := l.add(loginOf(accountA, "from-AAAA")), l.add(loginOf(accountB, "to-BBBB"))
	made := l.rotator("POST", "/rotations", object("machine_id", machineID, "config_dir", "/home/elan/.claude",
		"from_credential_id", from, "to_credential_id", to, "reason", "rate_limit"), 201)
	id := made.body["id"].(string)
	expect(t, []any{made.body["sessions"], made.body["verified_at"]}, []any{[]any{}, nil})
	session := uuid()
	checked := l.rotator("PUT", "/rotations/"+id, object("sessions",
		[]any{map[string]any{"session_id": session, "result": "passed", "at": "2026-11-28T12:00:00Z"}},
		"verified_at", "2026-11-28T12:00:01Z"), 200)
	expect(t, checked.body["sessions"], []any{map[string]any{"session_id": session, "result": "passed",
		"at": "2026-11-28T12:00:00Z"}})
	if checked.body["verified_at"] == nil {
		t.Fatalf("no verified_at: %s", checked.raw)
	}
	expect(t, l.audits("fleet.rotation"), 1)
	expect(t, l.audits("fleet.rotation_check"), 1)
	missing := l.do("PUT", rotatorBase+"/rotations/"+uuid(), object("sessions", []any{}), bearer(l.token))
	expect(t, []any{missing.status, missing.body["reason"]}, []any{404, "unknown-rotation"})
}

// A token uses these routes for its own machines only, and a service credential for none.
func TestTheRoutesAreBoundToTheCallersMachine(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginOf(accountA, "mine-AAAA"))
	theirs, _ := accessToken(l.api, "fleet")
	laptop := strings.Repeat("1", 64)
	expect(t, l.do("PUT", rotatorBase+"/machines/"+laptop, machineBody(), bearer(theirs)).status, 200)
	epoch := leaseOf(t, l.lease())["lease_epoch"].(float64)
	rotation := l.rotator("POST", "/rotations", object("machine_id", machineID, "reason", "rate_limit"), 201).body["id"].(string)
	worker := l.credential("fleet-rotator", "crud.fleet-rotator")

	for who, by := range map[string]struct{ token, reason string }{
		"another token": {theirs, "machine-of-another-proof"}, "the in-cluster worker": {worker, "no-machine"},
	} {
		for name, c := range map[string]struct{ method, path, body string }{
			"lease":     {"POST", "/leases", object("machine_id", machineID, "config_dir", homeDir)},
			"write":     {"PUT", "/leases/" + id, `{"machine_id":"` + machineID + `","lease_epoch":` + jsonNumber(epoch) + `,"login":` + loginOf(accountA, "x-XXXX") + `}`},
			"release":   {"DELETE", "/leases/" + id + "?machine_id=" + machineID + "&lease_epoch=" + jsonNumber(epoch), ""},
			"event":     {"POST", "/events", object("machine_id", machineID, "entry_uuid", uuid(), "credential_id", id, "epoch", 0, "kind", "recovery")},
			"rotation":  {"POST", "/rotations", object("machine_id", machineID, "reason", "x")},
			"its check": {"PUT", "/rotations/" + rotation, object("sessions", []any{})},
		} {
			got := l.do(c.method, rotatorBase+c.path, c.body, bearer(by.token))
			if got.status != 403 || got.body["reason"] != by.reason {
				t.Errorf("%s, %s: %d %s", who, name, got.status, got.raw)
			}
		}
	}
	// On its own machine, another token holds no lease of mine.
	write := l.do("PUT", rotatorBase+"/leases/"+id, `{"machine_id":"`+laptop+`","lease_epoch":`+jsonNumber(epoch)+
		`,"login":`+loginOf(accountA, "x-XXXX")+`}`, bearer(theirs))
	expect(t, []any{write.status, write.body["reason"]}, []any{409, "lease-stale"})
	unknown := l.do("POST", rotatorBase+"/leases", object("machine_id", strings.Repeat("2", 64), "config_dir", homeDir), bearer(l.token))
	expect(t, []any{unknown.status, unknown.body["reason"]}, []any{404, "unknown-machine"})
	expect(t, l.audits("fleet.write_back"), 0)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE leased_to = '`+machineID+`'`), 1)
	expect(t, l.count(`SELECT count(*) FROM fleet_rotations`), 1)
}

// rotatorRoutes are every lease, event and rotation route, with a body that would pass.
func rotatorRoutes(id string) map[string]struct{ method, path, body string } {
	return map[string]struct{ method, path, body string }{
		"lease":     {"POST", "/leases", object("machine_id", machineID, "config_dir", homeDir)},
		"write":     {"PUT", "/leases/" + id, `{"machine_id":"` + machineID + `","lease_epoch":1,"login":` + loginOf(accountA, "x-XXXX") + `}`},
		"release":   {"DELETE", "/leases/" + id + "?machine_id=" + machineID + "&lease_epoch=1", ""},
		"event":     {"POST", "/events", object("machine_id", machineID, "entry_uuid", uuid(), "credential_id", id, "epoch", 0, "kind", "recovery")},
		"rotation":  {"POST", "/rotations", object("machine_id", machineID, "reason", "x")},
		"its check": {"PUT", "/rotations/" + uuid(), object("sessions", []any{})},
	}
}

// The fleet chat server's caller never reaches a secret: every one of these routes refuses it.
func TestTheFleetCallerReachesNoLeaseRoute(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginOf(accountA, "mine-AAAA"))
	fleetCaller := l.credential("fleet", "crud.fleet", "crud.fleet-rotator")
	for name, c := range rotatorRoutes(id) {
		got := l.do(c.method, rotatorBase+c.path, c.body, bearer(fleetCaller))
		if got.status != 403 || got.body["reason"] != "wrong_caller" {
			t.Errorf("%s: %d %s", name, got.status, got.raw)
		}
	}
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE leased_to IS NOT NULL`), 0)
	expect(t, l.count(`SELECT count(*) FROM fleet_rotations`), 0)
}

func TestAReadOrWriteTokenReachesNoLeaseRoute(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginOf(accountA, "mine-AAAA"))
	for _, scope := range []string{"read", "write"} {
		token, _ := accessToken(l.api, scope)
		for name, c := range rotatorRoutes(id) {
			got := l.do(c.method, rotatorBase+c.path, c.body, bearer(token))
			if got.status != 403 || got.body["reason"] != "out_of_scope" {
				t.Errorf("%s token, %s: %d %s", scope, name, got.status, got.raw)
			}
		}
	}
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE leased_to IS NOT NULL`), 0)
}

// A person adds a fleet login without the agent (#8009's agent=False path), and the agent's
// caller still never reveals it.
func TestAPersonAddsAFleetLoginTheAgentNeverReveals(t *testing.T) {
	l := newLogins(t)
	login := loginOf(accountA, "person-AAAA")
	got := l.do("POST", fleetLoginsPath, object("kind", "claude_login", "secret", login, "name", "spark"), personCookie(l.cookie))
	expect(t, got.status, 200)
	row := got.body["credential"].(map[string]any)
	expect(t, []any{row["kind"], row["scope"], row["name"], row["account_uuid"]}, []any{"claude_login", "fleet", "spark", accountA})
	if strings.Contains(got.raw, "person-AAAA\"") || strings.Contains(got.raw, "refresh-person") {
		t.Fatalf("the add answered the secret: %s", got.raw)
	}
	expect(t, l.audits("fleet.add"), 1)
	// Another kind is a fleet login when its scope is fleet or both; scope agent is not one.
	both := l.do("POST", fleetLoginsPath, object("kind", "claude_oauth_token", "secret", "sk-ant-oat01-shared-token-1234",
		"scope", "both"), personCookie(l.cookie))
	expect(t, both.status, 200)
	agent := l.do("POST", fleetLoginsPath, object("kind", "claude_oauth_token", "secret", "sk-ant-oat01-agent-token-1234",
		"scope", "agent"), personCookie(l.cookie))
	expect(t, agent.status, 422)

	// The agent's reveal of every credential opens the `both` row, never the login.
	revealed := l.do("POST", base+"/credentials/reveal", object("all", true, "purpose", "turn"))
	expect(t, revealed.status, 200)
	if strings.Contains(revealed.raw, "person-AAAA") || strings.Contains(revealed.raw, row["id"].(string)) {
		t.Fatalf("the agent revealed the fleet login: %s", revealed.raw)
	}
	one := l.do("POST", base+"/credentials/reveal", object("id", row["id"], "purpose", "turn"))
	expect(t, one.body["credential"], nil)

	// Only a person signed in themselves adds one: no token, service or anonymous caller.
	write, _ := accessToken(l.api, "write")
	fleetToken, _ := accessToken(l.api, "fleet")
	for name, with := range map[string]func(*http.Request){
		"a write token":     bearer(write),
		"a fleet token":     bearer(fleetToken),
		"the agent service": bearer(l.api.token),
		"no one":            func(r *http.Request) { r.Header.Del("Authorization") },
		"no request header": func(r *http.Request) { r.Header.Del("Authorization"); r.Header.Set("Cookie", l.cookie) },
	} {
		got := l.do("POST", fleetLoginsPath, object("kind", "claude_login", "secret", login), with)
		if got.status != 401 && got.status != 403 {
			t.Errorf("%s: %d %s", name, got.status, got.raw)
		}
	}
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE kind = 'claude_login'`), 1)
}

func jsonNumber(f float64) string { return mustJSON(int64(f)) }

// loginWithout is a claudeAiOauth object that names no account.
func loginWithout(tail string) string {
	return object("accessToken", "sk-ant-oat01-access-"+tail, "refreshToken", "sk-ant-ort01-refresh-"+tail,
		"expiresAt", 1795000000000)
}

// A write-back never changes the row's account: a row with one takes only a login of that
// account, and a row with none is never given one (only a person's add sets it).
func TestAWriteBackKeepsTheRowsAccount(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginOf(accountA, "first-AAAA"))
	epoch := jsonNumber(leaseOf(t, l.lease())["lease_epoch"].(float64))
	write := func(id, epoch, login string) answer {
		return l.do("PUT", rotatorBase+"/leases/"+id, `{"machine_id":"`+machineID+`","lease_epoch":`+epoch+
			`,"login":`+login+`}`, bearer(l.token))
	}
	missing := write(id, epoch, loginWithout("none-ZZZZ"))
	expect(t, []any{missing.status, missing.body["reason"]}, []any{409, "another-account"})

	bare := l.add(loginWithout("bare-BBBB"))
	bareEpoch := jsonNumber(leaseOf(t, l.leaseIn("/home/elan/.claude-bare", nil))["lease_epoch"].(float64))
	expect(t, write(bare, bareEpoch, loginOf(accountB, "set-YYYY")).status, 200)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = '`+bare+`' AND account_uuid IS NULL
		AND subscription_type IS NULL`), 1)
}

// A rate limit's until is now to 7 days on: Claude's usage windows are five hours and a week
// (tools/go/claudecreds Event.LimitType, quotaLimits.rateLimitType).
func TestAnEventsUntilIsBounded(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginOf(accountA, "mine-AAAA"))
	l.add(loginOf(accountA, "sibling-BBBB"))
	credential := leaseOf(t, l.lease())["credential"].(map[string]any)
	for name, until := range map[string]time.Time{
		"in the past":    time.Now().Add(-time.Hour),
		"past 7 days on": time.Now().Add(8 * 24 * time.Hour),
	} {
		got := l.do("POST", rotatorBase+"/events", object("machine_id", machineID, "entry_uuid", uuid(),
			"credential_id", id, "epoch", credential["epoch"], "kind", "rate_limit",
			"until", until.UTC().Format(time.RFC3339)), bearer(l.token))
		if got.status != 422 {
			t.Errorf("%s: %d %s", name, got.status, got.raw)
		}
	}
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE status = 'cooling_down'`), 0)
	expect(t, l.count(`SELECT count(*) FROM fleet_credential_events`), 0)
}

// One lease per config dir: a lease asked again answers the one held, a rotation names the
// lease it replaces, and a lease no one renews ends after its TTL.
func TestALeaseIsOnePerConfigDirAndEnds(t *testing.T) {
	l := newLogins(t)
	first := l.add(loginOf(accountA, "first-AAAA"))
	second := l.add(loginOf(accountB, "second-BBBB"))
	third := l.add(loginOf(accountC, "third-CCCC"))
	held := leaseOf(t, l.lease())
	expect(t, held["credential"].(map[string]any)["id"], first)
	again := leaseOf(t, l.lease())
	expect(t, []any{again["credential"].(map[string]any)["id"], again["lease_epoch"]},
		[]any{first, held["lease_epoch"]})
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE leased_to IS NOT NULL`), 1)

	// A rotation: the next login, while the old one is still held; asked again, the same one.
	replacing := map[string]any{"credential_id": first, "lease_epoch": held["lease_epoch"]}
	next := leaseOf(t, l.leaseIn(homeDir, replacing))
	expect(t, next["credential"].(map[string]any)["id"], second)
	expect(t, leaseOf(t, l.leaseIn(homeDir, replacing))["credential"].(map[string]any)["id"], second)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE leased_to IS NOT NULL`), 2)
	stale := l.do("POST", rotatorBase+"/leases", mustJSON(map[string]any{"machine_id": machineID,
		"config_dir": homeDir, "replacing": map[string]any{"credential_id": third, "lease_epoch": 1}}), bearer(l.token))
	expect(t, []any{stale.status, stale.body["reason"]}, []any{409, "lease-stale"})

	// A renew moves the lease's end on; one that ended is free to another machine.
	renew := l.rotator("POST", "/leases/"+first+"/renew", object("machine_id", machineID,
		"lease_epoch", held["lease_epoch"]), 200)
	expect(t, renew.body["credential"].(map[string]any)["leased_to"], machineID)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = '`+first+`'
		AND lease_expires_at > now() + interval '23 hours'`), 1)
	l.sql(`UPDATE ai_credentials SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, first)
	// An ended lease stays ended, even before another machine takes the row: no renew, and no
	// event on it.
	ended := l.do("POST", rotatorBase+"/leases/"+first+"/renew", object("machine_id", machineID,
		"lease_epoch", held["lease_epoch"]), bearer(l.token))
	expect(t, []any{ended.status, ended.body["reason"]}, []any{409, "lease-stale"})
	event := l.do("POST", rotatorBase+"/events", object("machine_id", machineID, "entry_uuid", uuid(),
		"credential_id", first, "epoch", held["credential"].(map[string]any)["epoch"], "kind", "recovery"),
		bearer(l.token))
	expect(t, []any{event.status, event.body["reason"]}, []any{409, "not-leased"})
	theirs, _ := accessToken(l.api, "fleet")
	laptop := strings.Repeat("1", 64)
	expect(t, l.do("PUT", rotatorBase+"/machines/"+laptop, machineBody(), bearer(theirs)).status, 200)
	taken := l.do("POST", rotatorBase+"/leases", object("machine_id", laptop, "config_dir", homeDir), bearer(theirs))
	expect(t, taken.status, 200)
	expect(t, leaseOf(t, taken)["credential"].(map[string]any)["id"], first)
	// The old holder's lease is stale now.
	expect(t, l.do("POST", rotatorBase+"/leases/"+first+"/renew", object("machine_id", machineID,
		"lease_epoch", held["lease_epoch"]), bearer(l.token)).status, 409)
}

// Concurrent leases for one config dir lease one login and reveal only it: a fleetd retry after
// a lost reply, or a restart racing its old process, never leaves the dir with two leases.
func TestConcurrentLeasesForOneDirLeaseOneLogin(t *testing.T) {
	l := newLogins(t)
	for _, account := range []string{accountA, accountB, accountC, accountD} {
		l.add(loginOf(account, "race-"+account[len(account)-4:]))
	}
	const n, rounds = 8, 5
	for round := range rounds {
		dir := fmt.Sprintf("/home/elan/.claude-race-%d", round)
		start := make(chan struct{})
		got := make([]answer, n)
		var wg sync.WaitGroup
		for i := range got {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				got[i] = l.do("POST", rotatorBase+"/leases", object("machine_id", machineID, "config_dir", dir),
					bearer(l.token))
			}()
		}
		close(start)
		wg.Wait()
		revealed := map[any]bool{}
		for _, g := range got {
			if g.status != 200 {
				t.Fatalf("round %d: lease: %d %s", round, g.status, g.raw)
			}
			revealed[leaseOf(t, g)["credential"].(map[string]any)["id"]] = true
		}
		if len(revealed) != 1 {
			t.Fatalf("round %d: %d logins revealed for one dir, want 1", round, len(revealed))
		}
		expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE lease_dir = '`+dir+`'`), 1)
		// Free the login again, so the next round races over every login.
		l.sql(`UPDATE ai_credentials SET leased_to = NULL, leased_at = NULL, lease_dir = NULL,
			lease_expires_at = NULL WHERE lease_dir = $1`, dir)
	}
	expect(t, l.audits("fleet.lease"), rounds)
}

// A lease is optional (owner, 2026-11-28: "login is shared across machines. we try to lease, but
// we fall back to a working one. a lease should be optional").

// sharedOf is a lease answer's shared use.
func sharedOf(t *testing.T, got answer) map[string]any {
	t.Helper()
	if got.body["mode"] != "shared" {
		t.Fatalf("not a shared use: %s", got.raw)
	}
	shared, ok := got.body["shared"].(map[string]any)
	if !ok {
		t.Fatalf("no shared use: %s", got.raw)
	}
	return shared
}

// loginAt is a claudeAiOauth object of account that ends at expires (ms), its tokens ending in tail.
func loginAt(account, tail string, expires int64) string {
	return object("accessToken", "sk-ant-oat01-access-"+tail, "refreshToken", "sk-ant-ort01-refresh-"+tail,
		"expiresAt", expires, "accountUuid", account, "subscriptionType", "max")
}

// revealedLogin is the login an answer part reveals.
func revealedLogin(t *testing.T, part map[string]any) map[string]any {
	t.Helper()
	var login map[string]any
	if err := json.Unmarshal([]byte(mustJSON(part["login"])), &login); err != nil {
		t.Fatal(err)
	}
	return login
}

// laptop registers a second machine with a token of its own.
func (l *logins) laptop() (string, string) {
	l.t.Helper()
	token, _ := accessToken(l.api, "fleet")
	id := strings.Repeat("1", 64)
	expect(l.t, l.do("PUT", rotatorBase+"/machines/"+id, machineBody(), bearer(token)).status, 200)
	return id, token
}

// A free login is leased; with none free, a dir shares a working one with no lease; with none
// working, the answer is recovers_at.
func TestWithNoFreeLoginADirSharesAWorkingOne(t *testing.T) {
	l := newLogins(t)
	only := l.add(loginOf(accountA, "only-AAAA"))
	held := l.lease()
	expect(t, held.body["mode"], "lease")
	expect(t, leaseOf(t, held)["credential"].(map[string]any)["id"], only)

	// Another machine finds no free login: it shares the leased one, and takes no lease.
	laptop, token := l.laptop()
	got := l.do("POST", rotatorBase+"/leases", object("machine_id", laptop, "config_dir", homeDir), bearer(token))
	expect(t, got.status, 200)
	shared := sharedOf(t, got)
	expect(t, []any{got.body["lease"], shared["credential"].(map[string]any)["id"]}, []any{nil, only})
	expect(t, shared["epoch"], shared["credential"].(map[string]any)["epoch"])
	expect(t, revealedLogin(t, shared)["accessToken"], "sk-ant-oat01-access-only-AAAA")
	expect(t, shared["credential"].(map[string]any)["leased_to"], machineID)
	expect(t, l.count(`SELECT count(*) FROM fleet_login_uses WHERE machine_id = $1 AND config_dir = $2
		AND credential_id = $3`, laptop, homeDir, only), 1)
	expect(t, l.audits("fleet.reveal-shared"), 1)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND leased_to = $2 AND lease_epoch = 1`,
		only, machineID), 1)

	// Asked again, the dir answers its use; another dir of the same machine shares too.
	again := l.do("POST", rotatorBase+"/leases", object("machine_id", laptop, "config_dir", homeDir), bearer(token))
	expect(t, sharedOf(t, again)["credential"].(map[string]any)["id"], only)
	expect(t, sharedOf(t, l.leaseIn("/home/elan/.claude-work", nil))["credential"].(map[string]any)["id"], only)
	expect(t, l.count(`SELECT count(*) FROM fleet_login_uses`), 2)

	// A free login is still preferred: the next dir leases it.
	free := l.add(loginOf(accountB, "free-BBBB"))
	next := l.leaseIn("/home/elan/.claude-next", nil)
	expect(t, next.body["mode"], "lease")
	expect(t, leaseOf(t, next)["credential"].(map[string]any)["id"], free)

	// A login in a shared use is not free: released, it is still not leased while a dir uses it.
	epoch := jsonNumber(leaseOf(t, held)["lease_epoch"].(float64))
	l.rotator("DELETE", "/leases/"+only+"?machine_id="+machineID+"&lease_epoch="+epoch, "", 200)
	fourth := l.leaseIn("/home/elan/.claude-fourth", nil)
	expect(t, fourth.body["mode"], "shared")

	// None working: recovers_at, no use.
	l.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = '2099-01-01T00:00:00Z'`)
	none := l.leaseIn("/home/elan/.claude-fifth", nil)
	expect(t, []any{none.body["mode"], none.body["shared"], none.body["recovers_at"]},
		[]any{nil, nil, "2099-01-01T00:00:00+00:00"})
	expect(t, l.count(`SELECT count(*) FROM fleet_login_uses WHERE config_dir = '/home/elan/.claude-fifth'`), 0)
}

// refreshOf is the SHA-256, in hex, of the refresh token loginOf and loginAt give for tail.
func refreshOf(tail string) string {
	sum := sha256.Sum256([]byte("sk-ant-ort01-refresh-" + tail))
	return hex.EncodeToString(sum[:])
}

// soon is an expiresAt (ms) d from now.
func soon(d time.Duration) int64 { return time.Now().Add(d).UnixMilli() }

// A shared use writes back only over the stored login it replaced (previous_sha256), only a
// later login of the same account that ends within 24 hours, and never over a row a machine
// leases. Every shared write-back is audited. A lease's write-back must be newer too while
// another dir shares the row. A stored login that does not open fails closed.
func TestASharedWriteBackTakesOnlyALaterLoginOverTheStoredOne(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginAt(accountA, "first-AAAA", soon(time.Hour)))
	epoch := jsonNumber(leaseOf(t, l.lease())["lease_epoch"].(float64))
	laptop, token := l.laptop()
	expect(t, l.do("POST", rotatorBase+"/leases", object("machine_id", laptop, "config_dir", homeDir),
		bearer(token)).body["mode"], "shared")
	write := func(previous, login string) answer {
		body := map[string]any{"machine_id": laptop, "config_dir": homeDir, "login": json.RawMessage(login)}
		if previous != "" {
			body["previous_sha256"] = previous
		}
		return l.do("PUT", rotatorBase+"/leases/"+id, mustJSON(body), bearer(token))
	}
	refused := func(got answer, status int, reason string) {
		t.Helper()
		expect(t, []any{got.status, got.body["reason"]}, []any{status, reason})
	}
	// The row is leased: only the lessee writes back.
	refused(write(refreshOf("first-AAAA"), loginAt(accountA, "shared-SSSS", soon(2*time.Hour))), 409, "leased-elsewhere")
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.write_back' AND outcome = 'refused'`), 1)

	// The lessee's older login does not overwrite the stored one while the row is shared.
	lessee := func(login string) answer {
		return l.do("PUT", rotatorBase+"/leases/"+id, `{"machine_id":"`+machineID+`","lease_epoch":`+epoch+
			`,"login":`+login+`}`, bearer(l.token))
	}
	refused(lessee(loginAt(accountA, "lessee-LLLL", soon(30*time.Minute))), 409, "older-login")
	expect(t, lessee(loginAt(accountA, "lessee-MMMM", soon(2*time.Hour))).status, 200)
	l.rotator("DELETE", "/leases/"+id+"?machine_id="+machineID+"&lease_epoch="+epoch, "", 200)

	// No lease now. The write-back names the refresh token it replaced, and that is the stored one.
	missing := l.do("PUT", rotatorBase+"/leases/"+id, mustJSON(map[string]any{"machine_id": laptop,
		"config_dir": homeDir, "login": json.RawMessage(loginAt(accountA, "x-XXXX", soon(3*time.Hour)))}), bearer(token))
	expect(t, missing.status, 422)
	refused(write(refreshOf("first-AAAA"), loginAt(accountA, "stale-TTTT", soon(3*time.Hour))), 409, "older-login")
	previous := refreshOf("lessee-MMMM")
	refused(write(previous, loginAt(accountA, "older-OOOO", soon(time.Hour))), 409, "older-login")
	refused(write(previous, loginAt(accountB, "other-BBBB", soon(3*time.Hour))), 422, "account-changed")
	refused(write(previous, loginWithout("none-NNNN")), 422, "account-changed")
	refused(write(previous, loginAt(accountA, "far-FFFF", soon(48*time.Hour))), 422, "expires-too-late")
	newer := write(previous, loginAt(accountA, "newer-NNNN", soon(3*time.Hour)))
	expect(t, newer.status, 200)
	expect(t, newer.body["credential"].(map[string]any)["last4"], "NNNN")
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.write_back' AND outcome = 'refused'`), 6)
	expect(t, l.audits("fleet.write_back"), 8)

	// The sharer fetches the stored login by asking again (after an authentication failure).
	refetch := l.do("POST", rotatorBase+"/leases", object("machine_id", laptop, "config_dir", homeDir), bearer(token))
	expect(t, revealedLogin(t, sharedOf(t, refetch))["refreshToken"], "sk-ant-ort01-refresh-newer-NNNN")

	// A dir with no use of the row writes nothing back; lease_epoch and config_dir are one or the other.
	none := l.do("PUT", rotatorBase+"/leases/"+id, mustJSON(map[string]any{"machine_id": laptop,
		"config_dir": "/home/elan/.claude-x", "previous_sha256": refreshOf("newer-NNNN"),
		"login": json.RawMessage(loginAt(accountA, "x-XXXX", soon(4*time.Hour)))}), bearer(token))
	refused(none, 409, "lease-stale")
	both := l.do("PUT", rotatorBase+"/leases/"+id, `{"machine_id":"`+machineID+`","lease_epoch":`+epoch+
		`,"config_dir":"`+homeDir+`","login":`+loginAt(accountA, "x-XXXX", soon(4*time.Hour))+`}`, bearer(l.token))
	expect(t, both.status, 422)

	// A stored login that does not open fails closed: nothing is written.
	l.sql(`UPDATE ai_credentials SET dek_sealed = $2 WHERE id = $1`, id, []byte("not a sealed key"))
	refused(write(refreshOf("newer-NNNN"), loginAt(accountA, "late-LLLL", soon(5*time.Hour))), 409, "credential-sealed")
}

// Events are taken for a login the machine uses, and a shared use ends on release or when its
// machine goes quiet for 15 minutes.
func TestASharedUseTakesEventsAndEnds(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginOf(accountA, "mine-AAAA"))
	l.lease()
	used := sharedOf(t, l.leaseIn("/home/elan/.claude-work", nil))
	expect(t, used["credential"].(map[string]any)["id"], id)
	until := time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339)
	event := object("machine_id", machineID, "entry_uuid", uuid(), "credential_id", id,
		"epoch", used["epoch"], "kind", "rate_limit", "until", until, "reset_source", "epoch")
	got := l.rotator("POST", "/events", event, 200)
	expect(t, got.body["transition"], map[string]any{"before": "active", "after": "cooling_down", "recovered": false})

	// Released, the use takes no more events (the lease of the row in the other dir still does).
	l.rotator("DELETE", "/leases/"+id+"?machine_id="+machineID+"&config_dir=/home/elan/.claude-work", "", 200)
	expect(t, l.count(`SELECT count(*) FROM fleet_login_uses`), 0)
	again := l.do("DELETE", rotatorBase+"/leases/"+id+"?machine_id="+machineID+"&config_dir=/home/elan/.claude-work",
		"", bearer(l.token))
	expect(t, []any{again.status, again.body["reason"]}, []any{409, "lease-stale"})

	// A use whose machine is quiet for 15 minutes has ended: it takes no event.
	l.sql(`UPDATE ai_credentials SET status = 'active', cooldown_until = NULL`)
	laptop, token := l.laptop()
	expect(t, l.do("POST", rotatorBase+"/leases", object("machine_id", laptop, "config_dir", homeDir),
		bearer(token)).body["mode"], "shared")
	recovery := func() answer {
		return l.do("POST", rotatorBase+"/events", object("machine_id", laptop, "entry_uuid", uuid(),
			"credential_id", id, "epoch", 0, "kind", "recovery"), bearer(token))
	}
	expect(t, recovery().status, 200)
	l.sql(`UPDATE fleet_login_uses SET last_seen = now() - interval '16 minutes' WHERE machine_id = $1`, laptop)
	l.sql(`UPDATE fleet_machines SET last_seen = now() - interval '16 minutes' WHERE id = $1`, laptop)
	quiet := recovery()
	expect(t, []any{quiet.status, quiet.body["reason"]}, []any{409, "not-leased"})
	// Its registry PUT makes it live again.
	expect(t, l.do("PUT", rotatorBase+"/machines/"+laptop, machineBody(), bearer(token)).status, 200)
	expect(t, recovery().status, 200)
}

// A rotation replaces a shared use (named with no lease_epoch) with a lease or another use.
func TestARotationReplacesASharedUse(t *testing.T) {
	l := newLogins(t)
	first := l.add(loginOf(accountA, "first-AAAA"))
	l.lease()
	used := sharedOf(t, l.leaseIn("/home/elan/.claude-work", nil))
	expect(t, used["credential"].(map[string]any)["id"], first)
	// A lease epoch names a lease, not the use.
	wrong := l.do("POST", rotatorBase+"/leases", mustJSON(map[string]any{"machine_id": machineID,
		"config_dir": "/home/elan/.claude-work", "replacing": map[string]any{"credential_id": first, "lease_epoch": 1}}),
		bearer(l.token))
	expect(t, []any{wrong.status, wrong.body["reason"]}, []any{409, "lease-stale"})
	second := l.add(loginOf(accountB, "second-BBBB"))
	next := l.leaseIn("/home/elan/.claude-work", map[string]any{"credential_id": first})
	expect(t, next.body["mode"], "lease")
	expect(t, leaseOf(t, next)["credential"].(map[string]any)["id"], second)
	// The old use stays until it is released (§6.6 step 5), and the dir answers its successor.
	expect(t, l.count(`SELECT count(*) FROM fleet_login_uses WHERE config_dir = '/home/elan/.claude-work'`), 1)
	expect(t, leaseOf(t, l.leaseIn("/home/elan/.claude-work", nil))["credential"].(map[string]any)["id"], second)
}

// Concurrent asks for one dir, with no login free, give the dir one shared use.
func TestConcurrentSharedUsesForOneDirAreOne(t *testing.T) {
	l := newLogins(t)
	l.add(loginOf(accountA, "race-AAAA"))
	l.add(loginOf(accountB, "race-BBBB"))
	l.lease()
	l.leaseIn("/home/elan/.claude-held", nil)
	const n = 8
	for round := range 5 {
		dir := fmt.Sprintf("/home/elan/.claude-share-%d", round)
		start := make(chan struct{})
		got := make([]answer, n)
		var wg sync.WaitGroup
		for i := range got {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				got[i] = l.do("POST", rotatorBase+"/leases", object("machine_id", machineID, "config_dir", dir),
					bearer(l.token))
			}()
		}
		close(start)
		wg.Wait()
		revealed := map[any]bool{}
		for _, g := range got {
			if g.status != 200 {
				t.Fatalf("round %d: %d %s", round, g.status, g.raw)
			}
			revealed[sharedOf(t, g)["credential"].(map[string]any)["id"]] = true
		}
		if len(revealed) != 1 {
			t.Fatalf("round %d: %d logins shared with one dir, want 1", round, len(revealed))
		}
		expect(t, l.count(`SELECT count(*) FROM fleet_login_uses WHERE config_dir = $1`, dir), 1)
	}
}

// An adoption proves the dir holds the stored login (holds_sha256, the SHA-256 of its refresh
// token) and never reveals one: a lease when the row is free, else a shared use. A claim that
// matches no stored login is 409 not-held.
func TestAnAdoptionNeedsTheStoredRefreshTokenAndRevealsNothing(t *testing.T) {
	l := newLogins(t)
	l.add(loginOf(accountA, "other-AAAA"))
	mine := l.add(loginOf(accountB, "mine-BBBB"))
	adopt := func(dir, holds string) answer {
		return l.do("POST", rotatorBase+"/leases", object("machine_id", machineID, "config_dir", dir,
			"holds_sha256", holds), bearer(l.token))
	}
	noSecret := func(got answer) {
		t.Helper()
		if strings.Contains(got.raw, "sk-ant-") {
			t.Fatalf("an adoption revealed a login: %s", got.raw)
		}
	}
	// A bare claim, of an account or of a token the pool does not hold, gets nothing.
	claim := adopt(homeDir, refreshOf("guess-GGGG"))
	expect(t, []any{claim.status, claim.body["reason"]}, []any{409, "not-held"})
	noSecret(claim)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE leased_to IS NOT NULL`), 0)

	got := adopt(homeDir, refreshOf("mine-BBBB"))
	expect(t, got.status, 200)
	noSecret(got)
	lease := leaseOf(t, got)
	expect(t, []any{got.body["mode"], lease["credential"].(map[string]any)["id"], lease["login"]}, []any{"lease", mine, nil})
	expect(t, l.audits("fleet.adopt"), 1)
	expect(t, l.audits("fleet.reveal"), 0)

	// The account cools: a second dir that holds the login still adopts the row, as a shared use.
	l.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = now() + interval '1 hour' WHERE id = $1`, mine)
	work := adopt("/home/elan/.claude-work", refreshOf("mine-BBBB"))
	noSecret(work)
	expect(t, sharedOf(t, work)["credential"].(map[string]any)["id"], mine)
	expect(t, sharedOf(t, work)["login"], nil)
	expect(t, l.audits("fleet.reveal-shared"), 0)
	// Asked again with the claim, the dir's holding is answered, still with no login.
	noSecret(adopt("/home/elan/.claude-work", refreshOf("mine-BBBB")))

	both := l.do("POST", rotatorBase+"/leases", mustJSON(map[string]any{"machine_id": machineID, "config_dir": homeDir,
		"holds_sha256": refreshOf("mine-BBBB"), "replacing": map[string]any{"credential_id": mine}}), bearer(l.token))
	expect(t, both.status, 422)
}

// An adoption that waits on a shared pick's lock of the row sees the use that pick committed: it
// takes a shared use, not a lease, so the row is never leased and shared at once by it (#8611).
func TestAnAdoptionAfterAConcurrentSharedPickSharesTheRow(t *testing.T) {
	l := newLogins(t)
	laptop, _ := l.laptop()
	for round := range 3 {
		tail := fmt.Sprintf("race%d-AAAA", round)
		id := l.add(loginOf(accountA, tail))
		dir := fmt.Sprintf("/home/elan/.claude-race-%d", round)
		got := l.waits(func() answer {
			return l.do("POST", rotatorBase+"/leases", object("machine_id", machineID, "config_dir", dir,
				"holds_sha256", refreshOf(tail)), bearer(l.token))
		}, `SELECT 1 FROM ai_credentials WHERE id = '`+id+`' FOR SHARE`,
			`INSERT INTO fleet_login_uses (machine_id, config_dir, credential_id) VALUES ('`+laptop+`', '`+
				homeDir+`', '`+id+`')`)
		expect(t, got.status, 200)
		expect(t, sharedOf(t, got)["credential"].(map[string]any)["id"], id)
		expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND leased_to IS NOT NULL`, id), 0)
		l.sql(`UPDATE ai_credentials SET status = 'disabled' WHERE id = $1`, id)
	}
}

// A dir's holding that is cooling down or disabled is answered with no login and its
// recovers_at, as the pick would reveal no such row; an adoption takes one that cools (#8611).
func TestAHeldLoginThatCoolsIsNotRevealed(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginOf(accountA, "cool-AAAA"))
	l.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = '2099-01-01T00:00:00Z' WHERE id = $1`, id)
	adopted := l.rotator("POST", "/leases", object("machine_id", machineID, "config_dir", homeDir,
		"holds_sha256", refreshOf("cool-AAAA")), 200)
	expect(t, leaseOf(t, adopted)["credential"].(map[string]any)["id"], id)

	asked := l.lease()
	if strings.Contains(asked.raw, "sk-ant-") {
		t.Fatalf("a cooling holding was revealed: %s", asked.raw)
	}
	lease := leaseOf(t, asked)
	expect(t, []any{asked.body["mode"], lease["credential"].(map[string]any)["id"], lease["login"], asked.body["recovers_at"]},
		[]any{"lease", id, nil, "2099-01-01T00:00:00+00:00"})
	expect(t, l.audits("fleet.reveal"), 0)

	// Disabled: no login and no recovers_at.
	l.sql(`UPDATE ai_credentials SET status = 'disabled', cooldown_until = NULL WHERE id = $1`, id)
	off := l.lease()
	expect(t, []any{leaseOf(t, off)["login"], off.body["recovers_at"]}, []any{nil, nil})

	// Usable again, the holding is revealed.
	l.sql(`UPDATE ai_credentials SET status = 'active' WHERE id = $1`, id)
	back := l.lease()
	expect(t, revealedLogin(t, leaseOf(t, back))["accessToken"], "sk-ant-oat01-access-cool-AAAA")
	expect(t, back.body["recovers_at"], nil)
	expect(t, l.audits("fleet.reveal"), 1)
}

// A shared use's rate limit cools the account; its permanent failure disables the row only from
// the stored login (the row's epoch and the stored refresh token), else it is recorded and 409
// stale-copy.
func TestASharedUsesPermanentFailureNeedsTheStoredLogin(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginOf(accountA, "mine-AAAA"))
	l.lease()
	permanent := func(epoch any, holds string) answer {
		body := map[string]any{"machine_id": machineID, "entry_uuid": uuid(), "credential_id": id,
			"epoch": epoch, "kind": "permanent", "reason": "authentication_failed"}
		if holds != "" {
			body["holds_sha256"] = holds
		}
		return l.do("POST", rotatorBase+"/events", mustJSON(body), bearer(l.token))
	}
	// Without config_dir a machine with a shared use of the row gets the shared rules: a second
	// machine holds the shared use, so the lessee's events here get the lease rules.
	laptop, token := l.laptop()
	used := sharedOf(t, l.do("POST", rotatorBase+"/leases", object("machine_id", laptop, "config_dir", homeDir),
		bearer(token)))
	shared := func(epoch any, holds string) answer {
		body := map[string]any{"machine_id": laptop, "entry_uuid": uuid(), "credential_id": id,
			"epoch": epoch, "kind": "permanent", "reason": "authentication_failed"}
		if holds != "" {
			body["holds_sha256"] = holds
		}
		return l.do("POST", rotatorBase+"/events", mustJSON(body), bearer(token))
	}
	for name, got := range map[string]answer{
		"no hash":       shared(used["epoch"], ""),
		"a stale copy":  shared(used["epoch"], refreshOf("old-OOOO")),
		"a stale epoch": shared(used["epoch"].(float64)+1, refreshOf("mine-AAAA")),
	} {
		if got.status != 409 || got.body["reason"] != "stale-copy" {
			t.Errorf("%s: %d %s", name, got.status, got.raw)
		}
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_credential_events WHERE machine_id = $1`, laptop), 3)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE status = 'disabled'`), 0)
	ok := shared(used["epoch"], refreshOf("mine-AAAA"))
	expect(t, ok.status, 200)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND status = 'disabled'`, id), 1)
	// The lessee's own rule is as before: no hash needed.
	expect(t, permanent(used["epoch"], "").status, 200)
}

// A machine may lease a row in one config dir and share it in another (#8611): an event names
// its dir, and a dir's shared copy keeps the stale-copy check on a permanent failure even though
// the machine leases the row elsewhere. Without config_dir (an older fleetd), a machine with a
// live shared use of the row gets the shared rules.
func TestAnEventNamesItsConfigDir(t *testing.T) {
	l := newLogins(t)
	l.add(loginOf(accountA, "x-XXXX"))
	l.add(loginOf(accountB, "y-YYYY"))
	// The review's sequence: this machine leases X in /a, another machine leases Y, /b shares X.
	a := leaseOf(t, l.lease())
	x := a["credential"].(map[string]any)["id"].(string)
	laptop, token := l.laptop()
	theirs := l.do("POST", rotatorBase+"/leases", object("machine_id", laptop, "config_dir", homeDir), bearer(token))
	expect(t, theirs.body["mode"], "lease")
	const b = "/home/elan/.claude-b"
	shared := sharedOf(t, l.leaseIn(b, nil))
	expect(t, shared["credential"].(map[string]any)["id"], x)

	// /a refreshes and writes X back: /b's copy is stale now.
	expect(t, l.do("PUT", rotatorBase+"/leases/"+x, `{"machine_id":"`+machineID+`","lease_epoch":`+
		jsonNumber(a["lease_epoch"].(float64))+`,"login":`+loginAt(accountA, "x2-XXXX", soon(2*time.Hour))+`}`,
		bearer(l.token)).status, 200)
	current := l.count(`SELECT epoch FROM ai_credentials WHERE id = $1`, x)
	permanent := func(dir string, epoch any, holds string) answer {
		body := map[string]any{"machine_id": machineID, "entry_uuid": uuid(), "credential_id": x,
			"epoch": epoch, "kind": "permanent", "reason": "authentication_failed"}
		if dir != "" {
			body["config_dir"] = dir
		}
		if holds != "" {
			body["holds_sha256"] = holds
		}
		return l.do("POST", rotatorBase+"/events", mustJSON(body), bearer(l.token))
	}
	for name, got := range map[string]answer{
		"/b, its stale copy":            permanent(b, shared["epoch"], refreshOf("x-XXXX")),
		"/b, the current epoch no hash": permanent(b, current, ""),
		"no dir, its stale copy":        permanent("", shared["epoch"], refreshOf("x-XXXX")),
		"no dir, the current epoch":     permanent("", current, ""),
	} {
		if got.status != 409 || got.body["reason"] != "stale-copy" {
			t.Errorf("%s: %d %s", name, got.status, got.raw)
		}
	}
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND status <> 'disabled'`, x), 1)

	// A dir that holds neither the lease nor a use records nothing.
	none := permanent("/home/elan/.claude-c", current, "")
	expect(t, []any{none.status, none.body["reason"]}, []any{409, "not-leased"})
	expect(t, l.count(`SELECT count(*) FROM fleet_credential_events WHERE credential_id = $1`, x), 4)

	// The lease's dir gets the lessee's rule: no hash needed.
	expect(t, permanent(homeDir, current, "").status, 200)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE id = $1 AND status = 'disabled'`, x), 1)
}

// A lease is optional (owner, 2026-11-28): a machine with more config dirs than usable logins
// gives its extra dir a shared use of the login its other dir leases.
func TestAMachinesSecondDirSharesTheLoginItsFirstDirLeases(t *testing.T) {
	l := newLogins(t)
	only := l.add(loginOf(accountA, "only-AAAA"))
	expect(t, leaseOf(t, l.lease())["credential"].(map[string]any)["id"], only)
	got := sharedOf(t, l.leaseIn("/home/elan/.claude-b", nil))
	expect(t, got["credential"].(map[string]any)["id"], only)
	expect(t, revealedLogin(t, got)["accessToken"], "sk-ant-oat01-access-only-AAAA")
	expect(t, l.count(`SELECT count(*) FROM fleet_login_uses WHERE machine_id = $1 AND credential_id = $2`,
		machineID, only), 1)
}

// A withheld answer (the dir's holding is cooling down or disabled) is marked withheld and takes
// nothing new: it names the holding the dir already had (#8751).
func TestAWithheldAnswerTakesNothingNew(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginOf(accountA, "held-AAAA"))
	l.add(loginOf(accountB, "free-BBBB"))
	first := l.lease()
	expect(t, []any{leaseOf(t, first)["credential"].(map[string]any)["id"], first.body["withheld"]}, []any{id, false})
	l.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = '2099-01-01T00:00:00Z' WHERE id = $1`, id)
	asked := l.lease()
	lease := leaseOf(t, asked)
	expect(t, []any{lease["credential"].(map[string]any)["id"], lease["login"], asked.body["withheld"], asked.body["recovers_at"]},
		[]any{id, nil, true, "2099-01-01T00:00:00+00:00"})
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE leased_to IS NOT NULL`), 1)
	expect(t, l.count(`SELECT count(*) FROM fleet_login_uses`), 0)
	// None usable at all: no holding, and nothing is held back.
	l.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = '2099-01-01T00:00:00Z'`)
	none := l.leaseIn("/home/elan/.claude-none", nil)
	expect(t, []any{none.body["mode"], none.body["withheld"]}, []any{nil, false})
}

// holding_only answers the dir's holding and takes nothing new: with none it is 409
// holds-nothing (#8751).
func TestHoldingOnlyTakesNothingNew(t *testing.T) {
	l := newLogins(t)
	id := l.add(loginOf(accountA, "only-AAAA"))
	ask := func(body map[string]any) answer {
		body["machine_id"], body["config_dir"] = machineID, homeDir
		return l.do("POST", rotatorBase+"/leases", mustJSON(body), bearer(l.token))
	}
	none := ask(map[string]any{"holding_only": true})
	expect(t, []any{none.status, none.body["reason"]}, []any{409, "holds-nothing"})
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE leased_to IS NOT NULL`), 0)
	expect(t, l.audits("fleet.reveal"), 0)

	l.lease()
	again := ask(map[string]any{"holding_only": true})
	expect(t, again.status, 200)
	expect(t, leaseOf(t, again)["credential"].(map[string]any)["id"], id)
	expect(t, revealedLogin(t, leaseOf(t, again))["accessToken"], "sk-ant-oat01-access-only-AAAA")
	// false is what a body without it means.
	expect(t, ask(map[string]any{"holding_only": false}).status, 200)

	expect(t, ask(map[string]any{"holding_only": true, "holds_sha256": refreshOf("only-AAAA")}).status, 422)
	expect(t, ask(map[string]any{"holding_only": true, "replacing": map[string]any{"credential_id": id}}).status, 422)
}

// An adoption of a row that is cooling down takes it (the dir already uses that login, and its
// refreshes must be written back), but is marked withheld with its recovers_at (#8751).
func TestAWithheldAdoptionIsMarked(t *testing.T) {
	l := newLogins(t)
	cool := l.add(loginOf(accountA, "cool-AAAA"))
	l.add(loginOf(accountB, "fine-BBBB"))
	adopt := func(dir, tail string) answer {
		return l.rotator("POST", "/leases", object("machine_id", machineID, "config_dir", dir,
			"holds_sha256", refreshOf(tail)), 200)
	}
	fine := adopt("/home/elan/.claude-fine", "fine-BBBB")
	expect(t, []any{fine.body["withheld"], fine.body["recovers_at"]}, []any{false, nil})

	l.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = '2099-01-01T00:00:00Z' WHERE id = $1`, cool)
	got := adopt(homeDir, "cool-AAAA")
	expect(t, []any{leaseOf(t, got)["credential"].(map[string]any)["id"], got.body["withheld"], got.body["recovers_at"]},
		[]any{cool, true, "2099-01-01T00:00:00+00:00"})
	// Asked again, the held adoption is still marked.
	expect(t, adopt(homeDir, "cool-AAAA").body["withheld"], true)
}
