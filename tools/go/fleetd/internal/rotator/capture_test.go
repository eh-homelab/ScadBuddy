package rotator

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// A machine's login capture (#9063): a dir whose login is not in the pool (409 not-held) is
// sent to core, bound to the machine, while core's setting fleet_capture_logins is on, and then
// adopted by hash. The dir's files are never written.

const personLogin = `{"accessToken":"person-access-tok","refreshToken":"person-refresh-tok","accountUuid":"acct-z"}`

func (e *env) personDir(account string) {
	e.t.Helper()
	e.setLogin(personLogin)
	writeFile(e.t, filepath.Join(e.cfg, ".claude.json"),
		`{"numStartups":3,"oauthAccount":{"accountUuid":"`+account+`","emailAddress":"ann@example.com","displayName":"Ann"}}`, 0o600)
}

func TestANotHeldLoginIsCapturedThenAdopted(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	creds, _ := os.ReadFile(filepath.Join(e.cfg, ".credentials.json"))
	home, _ := os.ReadFile(filepath.Join(e.cfg, ".claude.json"))
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	keys := e.core.keys()
	if len(keys) < 3 {
		t.Fatalf("calls %v", keys)
	}
	equalKeys(t, keys[:3], []string{"POST /leases", "POST /machines/" + machineID + "/logins", "POST /leases"})
	got := e.core.bodies("POST /machines/" + machineID + "/logins")[0]
	var login json.RawMessage
	var body map[string]json.RawMessage
	_ = json.Unmarshal([]byte(got.raw), &body)
	login = body["login"]
	if string(login) != personLogin {
		t.Errorf("captured login %s", login)
	}
	for k, want := range map[string]any{"name": "Ann on devbox", "email": "ann@example.com",
		"account_uuid": "acct-z", "config_dir": e.cfg} {
		if got.body[k] != want {
			t.Errorf("%s = %v, want %v", k, got.body[k], want)
		}
	}
	if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "captured" {
		t.Fatalf("state %+v", st.Lease)
	}
	// The dir's files are as they were.
	if after, _ := os.ReadFile(filepath.Join(e.cfg, ".credentials.json")); string(after) != string(creds) {
		t.Fatalf(".credentials.json was written: %s", after)
	}
	if after, _ := os.ReadFile(filepath.Join(e.cfg, ".claude.json")); string(after) != string(home) {
		t.Fatalf(".claude.json was written: %s", after)
	}
	if !strings.Contains(e.logs.String(), "captured the config dir's Claude login") {
		t.Errorf("no capture log:\n%s", e.logs.String())
	}
	// newEnv's cleanup checks that no log line holds a token.
}

func TestNoCaptureWhileTheSettingIsOff(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.Hostname = "devbox"
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /leases"})
}

// Core's 409 capture-off (the setting went off after fleetd's start) stops the captures for the
// run: logged once, and the dir is left as today.
func TestCoreRefusingCaptureStopsItForTheRun(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	e.core.queue("POST /machines/"+machineID+"/logins", answer{409, "capture-off"})
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /leases", "POST /machines/" + machineID + "/logins"})
	e.clock.add(NoRecoveryWait)
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 1 {
		t.Fatalf("%d captures, want 1", n)
	}
	if n := strings.Count(e.logs.String(), "core does not take captured logins"); n != 1 {
		t.Fatalf("logged the refusal %d times:\n%s", n, e.logs.String())
	}
}

// Core's 409 capture-cap (the pool is full) is logged once, and the login is sent again at the
// next due adoption: a place that comes free is taken with no restart and no rescan.
func TestACaptureAtTheCapIsSentAgain(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	e.core.queue("POST /machines/"+machineID+"/logins", answer{409, "capture-cap"}, answer{409, "capture-cap"})
	r := e.rotator()
	for n := range 3 {
		r.Step(context.Background(), e.rows())
		if got := len(e.core.bodies("POST /machines/" + machineID + "/logins")); got != n+1 {
			t.Fatalf("%d captures after step %d", got, n+1)
		}
		e.clock.add(NoRecoveryWait)
	}
	if n := strings.Count(e.logs.String(), "capture-cap"); n != 1 {
		t.Fatalf("logged the refusal %d times:\n%s", n, e.logs.String())
	}
	if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "captured" {
		t.Fatalf("state %+v", st.Lease)
	}
}

// A /login to another account in a dir whose login was sent already is a new login: it is
// captured with no restart and no rescan. So is another organization of the same account.
func TestALaterLoginOfAnotherAccountOrOrganizationIsCaptured(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	e.core.captureKept = true // core answers the capture, and the dir stays with no holding
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	for n, login := range []string{
		`{"accessToken":"acct-y-access-tok","refreshToken":"acct-y-refresh-tok","accountUuid":"acct-y"}`,
		`{"accessToken":"org-y-access-tok","refreshToken":"org-y-refresh-tok","accountUuid":"acct-y","organizationUuid":"org-y"}`,
	} {
		e.setLogin(login)
		for range 2 { // sent once, not at each step
			e.clock.add(NoRecoveryWait)
			r.Step(context.Background(), e.rows())
		}
		bodies := e.core.bodies("POST /machines/" + machineID + "/logins")
		if len(bodies) != n+2 {
			t.Fatalf("%d captures, want %d", len(bodies), n+2)
		}
		if got := bodies[n+1].body["account_uuid"]; got != "acct-y" {
			t.Errorf("captured account %v", got)
		}
	}
}

// A final refusal is of one login: a /login to another account in the dir is captured. So is a later
// /login back to the first account, whose tokens are new, and each is sent once.
func TestALoginAfterARefusedOneIsCaptured(t *testing.T) {
	for _, refusal := range []answer{{status: 400}, {422, "expires-too-late"}, {409, "login-disabled"}} {
		t.Run(strconv.Itoa(refusal.status), func(t *testing.T) {
			e := newEnv(t, false)
			e.personDir("acct-z")
			e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
			e.core.captureKept = true // core answers the capture, and the dir stays with no holding
			e.core.queue("POST /machines/"+machineID+"/logins", refusal)
			r := e.rotator()
			r.Step(context.Background(), e.rows())
			sent := []string{personLogin}
			for _, login := range []string{
				`{"accessToken":"acct-y-access-tok","refreshToken":"acct-y-refresh-tok","accountUuid":"acct-y"}`,
				`{"accessToken":"again-access-tok","refreshToken":"again-refresh-tok","accountUuid":"acct-z"}`,
			} {
				e.setLogin(login)
				sent = append(sent, login)
				for range 2 {
					e.clock.add(NoRecoveryWait)
					r.Step(context.Background(), e.rows())
				}
				bodies := e.core.bodies("POST /machines/" + machineID + "/logins")
				if len(bodies) != len(sent) {
					t.Fatalf("%d captures, want %d", len(bodies), len(sent))
				}
				var body CaptureBody
				if err := json.Unmarshal([]byte(bodies[len(bodies)-1].raw), &body); err != nil || string(body.Login) != login {
					t.Fatalf("captured %s, %v; want %s", body.Login, err, login)
				}
			}
		})
	}
}

// A capture answered "kept" (the row of the account holds a newer login, so the dir's hash is
// still not held) is sent once: the dir is not captured again until a rescan, and is left as it is.
func TestAKeptCaptureIsNotSentAgain(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	e.core.captureKept = true
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /leases", "POST /machines/" + machineID + "/logins"})
	for range 3 {
		e.clock.add(NoRecoveryWait)
		r.Step(context.Background(), e.rows())
	}
	if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 1 {
		t.Fatalf("%d captures, want 1", n)
	}
	if n := strings.Count(e.logs.String(), "captured the config dir's Claude login"); n != 0 {
		t.Fatalf("logged a kept capture as captured:\n%s", e.logs.String())
	}
	if n := strings.Count(e.logs.String(), "outcome=kept"); n != 1 {
		t.Fatalf("logged the kept capture %d times:\n%s", n, e.logs.String())
	}
	if st := e.state0(); st.Lease != nil {
		t.Fatalf("state %+v", st.Lease)
	}
}

// Core's final refusal of the dir's login (a 400 for an email it refuses) is sent once: the dir's
// login is not sent again at the next due adoption.
func TestARefusedCaptureIsNotSentAgain(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	e.core.queue("POST /machines/"+machineID+"/logins", answer{status: 400})
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	for range 3 {
		e.clock.add(NoRecoveryWait)
		r.Step(context.Background(), e.rows())
	}
	if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 1 {
		t.Fatalf("%d captures, want 1", n)
	}
	if n := strings.Count(e.logs.String(), "core refuses the config dir's login"); n != 1 {
		t.Fatalf("logged the refusal %d times:\n%s", n, e.logs.String())
	}
	if st := e.state0(); st.Lease != nil {
		t.Fatalf("state %+v", st.Lease)
	}
}

// Core's 422 expires-too-late is logged as what it is, never as a newer login core holds, and
// the dir's login is not sent again.
func TestAnExpiresTooLateCaptureIsNamedAndNotSentAgain(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	e.core.queue("POST /machines/"+machineID+"/logins", answer{422, "expires-too-late"})
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	e.clock.add(NoRecoveryWait)
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 1 {
		t.Fatalf("%d captures, want 1", n)
	}
	if n := strings.Count(e.logs.String(), "422 expires-too-late"); n != 1 {
		t.Fatalf("logged expires-too-late %d times:\n%s", n, e.logs.String())
	}
	if strings.Contains(e.logs.String(), "holds a newer login") {
		t.Fatalf("logged expires-too-late as a newer login:\n%s", e.logs.String())
	}
}

// A transient failure (a 503) is not a refusal: the dir's login is sent again at the next due
// adoption.
func TestATransientCaptureFailureIsSentAgain(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	e.core.queue("POST /machines/"+machineID+"/logins", answer{status: 503})
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	e.clock.add(NoRecoveryWait)
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 2 {
		t.Fatalf("%d captures, want 2", n)
	}
	if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "captured" {
		t.Fatalf("state %+v", st.Lease)
	}
}

// A 401 or 403 refuses fleetd's token, not the dir's login: the login is sent again at the next
// due adoption, and the log names the token in one warning, however many passes it refuses.
func TestACaptureRefusedForTheTokenIsSentAgain(t *testing.T) {
	for _, status := range []int{401, 403} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			e := newEnv(t, false)
			e.personDir("acct-z")
			e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
			e.core.queue("POST /machines/"+machineID+"/logins", answer{status: status}, answer{status: status},
				answer{status: status})
			r := e.rotator()
			r.Step(context.Background(), e.rows())
			for range 3 {
				e.clock.add(NoRecoveryWait)
				r.Step(context.Background(), e.rows())
			}
			if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 4 {
				t.Fatalf("%d captures, want 4", n)
			}
			if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "captured" {
				t.Fatalf("state %+v", st.Lease)
			}
			logs := e.logs.String()
			warned := 0
			for _, l := range strings.Split(logs, "\n") {
				if strings.Contains(l, "level=WARN") && strings.Contains(l, "core refuses fleetd's token on the capture call") {
					warned++
				}
			}
			if warned != 1 {
				t.Fatalf("%d warnings name the token, want 1:\n%s", warned, logs)
			}
			if strings.Contains(logs, "core refuses the config dir's login") {
				t.Fatalf("logged the token's refusal as the login's:\n%s", logs)
			}
		})
	}
}

// A 403 machine-bound is about the login, not fleetd's token: it is a final refusal and the
// dir's login is not sent again.
func TestAMachineBoundCaptureIsNotSentAgain(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	e.core.queue("POST /machines/"+machineID+"/logins", answer{403, "machine-bound"})
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	for range 3 {
		e.clock.add(NoRecoveryWait)
		r.Step(context.Background(), e.rows())
	}
	if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 1 {
		t.Fatalf("%d captures, want 1", n)
	}
	if strings.Contains(e.logs.String(), "core refuses fleetd's token") {
		t.Fatalf("logged a login's refusal as the token's:\n%s", e.logs.String())
	}
}

// Capture starts off when core's setting has not read yet: SetCaptureLogins turns it on while
// the rotator runs, and the next due adoption captures.
func TestSetCaptureLoginsTurnsCaptureOn(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.Hostname = "devbox"
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /leases"})
	r.SetCaptureLogins(true)
	e.clock.add(NoRecoveryWait)
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 1 {
		t.Fatalf("%d captures, want 1: %v", n, e.core.keys())
	}
}

// The oauthAccount of another account names nothing: the login's own account is sent, and the
// name falls back to the hostname alone.
func TestACaptureNamesOnlyTheLoginsOwnAccount(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-other")
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	got := e.core.bodies("POST /machines/" + machineID + "/logins")
	if len(got) != 1 {
		t.Fatalf("calls %v", e.core.keys())
	}
	if got[0].body["account_uuid"] != "acct-z" || got[0].body["name"] != "Claude login on devbox" ||
		got[0].body["email"] != nil {
		t.Errorf("body %v", got[0].body)
	}
}

func TestCaptureName(t *testing.T) {
	long := strings.Repeat("x", 70)
	for _, c := range []struct{ display, email, host, want string }{
		{"Elan", "elan@example.com", "newoldboy", "Elan on newoldboy"},
		{"", "elan@example.com", "newoldboy", "elan@example.com on newoldboy"},
		{"  ", "", "newoldboy", "Claude login on newoldboy"},
		{"Elan", "", "", "Elan"},
		{"El\x00an\n", "", "box", "Elan on box"},
		{long, "", "box", strings.Repeat("x", 53) + " on box"},
		{"Elan", "", long, strings.Repeat("x", 60)},
	} {
		if got := captureName(c.display, c.email, "", c.host); got != c.want {
			t.Errorf("captureName(%q, %q, %q) = %q, want %q", c.display, c.email, c.host, got, c.want)
		}
	}
}
