package rotator

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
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

// Core's 409 capture-cap (it holds as many captured logins as it takes) stops the captures for
// the run too, logged once, never retried on every pass.
func TestCoreAtItsCaptureCapStopsItForTheRun(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	e.core.queue("POST /machines/"+machineID+"/logins", answer{409, "capture-cap"})
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	e.clock.add(NoRecoveryWait)
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 1 {
		t.Fatalf("%d captures, want 1", n)
	}
	if n := strings.Count(e.logs.String(), "capture-cap"); n != 1 {
		t.Fatalf("logged the refusal %d times:\n%s", n, e.logs.String())
	}
}

// A capture answered "kept" (the row of the account holds a newer login, so the dir's hash is
// still not held) is sent once: the dir is not captured again this run, and is left as it is.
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
		if got := captureName(c.display, c.email, c.host); got != c.want {
			t.Errorf("captureName(%q, %q, %q) = %q, want %q", c.display, c.email, c.host, got, c.want)
		}
	}
}
