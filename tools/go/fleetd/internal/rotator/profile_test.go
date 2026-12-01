package rotator

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A login that an older Claude Code made names no account (#9293): fleetd learns it from the
// login's own access token, at Anthropic's OAuth profile endpoint, and adds it to what it sends.

const (
	anonLogin = `{"accessToken":"anon-access-tok","refreshToken":"anon-refresh-tok","expiresAt":1,"subscriptionType":"max"}`
	anonAcct  = "0e7a0c2e-1111-4111-8111-111111111111"
	anonOrg   = "0e7a0c2e-2222-4222-8222-222222222222"
)

// fakeProfiles answers each access token's profile, or an error, and counts the calls.
type fakeProfiles struct {
	answers map[string]Profile
	errs    map[string][]error // in order, then answers
	calls   map[string]int
}

func newFakeProfiles() *fakeProfiles {
	return &fakeProfiles{answers: map[string]Profile{
		"anon-access-tok":  {AccountUUID: anonAcct, OrganizationUUID: anonOrg, Email: "bo@example.com", DisplayName: "Bo"},
		"anon-access-tok2": {AccountUUID: anonAcct, OrganizationUUID: anonOrg, Email: "bo@example.com", DisplayName: "Bo"},
	}, errs: map[string][]error{}, calls: map[string]int{}}
}

func (f *fakeProfiles) Profile(_ context.Context, token string) (Profile, error) {
	f.calls[token]++
	if q := f.errs[token]; len(q) > 0 {
		f.errs[token] = q[1:]
		return Profile{}, q[0]
	}
	p, ok := f.answers[token]
	if !ok {
		return Profile{}, &ProfileError{Status: http.StatusUnauthorized}
	}
	return p, nil
}

func (e *env) anonDir() *fakeProfiles {
	e.t.Helper()
	e.setLogin(anonLogin)
	// .claude.json names another account: it is never the source of the login's account.
	writeFile(e.t, filepath.Join(e.cfg, ".claude.json"),
		`{"oauthAccount":{"accountUuid":"acct-other","emailAddress":"eve@example.com","displayName":"Eve"}}`, 0o600)
	// A lease held for the dir is of the row of the login's own account, as core answers it.
	var st dirState
	if readJSON(statePath(e.state, e.cfg), &st) == nil && st.Lease != nil {
		st.Lease.AccountUUID = anonAcct
		if err := writeJSON(statePath(e.state, e.cfg), st); err != nil {
			e.t.Fatal(err)
		}
	}
	p := newFakeProfiles()
	e.opts.Profiles = p
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	return p
}

func loginOf(t *testing.T, c call) map[string]any {
	t.Helper()
	m, ok := c.body["login"].(map[string]any)
	if !ok {
		t.Fatalf("body %v", c.body)
	}
	return m
}

func TestALoginWithNoAccountIsCapturedWithItsTokensAccount(t *testing.T) {
	e := newEnv(t, false)
	p := e.anonDir()
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	got := e.core.bodies("POST /machines/" + machineID + "/logins")
	if len(got) != 1 {
		t.Fatalf("calls %v", e.core.keys())
	}
	login := loginOf(t, got[0])
	want := map[string]any{"accessToken": "anon-access-tok", "refreshToken": "anon-refresh-tok", "expiresAt": float64(1),
		"subscriptionType": "max", "accountUuid": anonAcct, "organizationUuid": anonOrg}
	if len(login) != len(want) {
		t.Errorf("login keys %v", login)
	}
	for k, v := range want {
		if login[k] != v {
			t.Errorf("login %s = %v, want %v", k, login[k], v)
		}
	}
	for k, v := range map[string]any{"account_uuid": anonAcct, "name": "Bo (max) on devbox", "email": "bo@example.com"} {
		if got[0].body[k] != v {
			t.Errorf("%s = %v, want %v", k, got[0].body[k], v)
		}
	}
	if p.calls["anon-access-tok"] != 1 {
		t.Errorf("profile calls %v", p.calls)
	}
	if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "captured" {
		t.Fatalf("state %+v", st.Lease)
	}
	// The dir's file is as it was.
	if e.login() != anonLogin {
		t.Errorf("file %s", e.login())
	}
}

// A login that names its account is sent as it is: the profile endpoint is not asked.
func TestALoginWithItsAccountIsNotLookedUp(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	p := newFakeProfiles()
	e.opts.Profiles = p
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 1 {
		t.Fatalf("calls %v", e.core.keys())
	}
	if len(p.calls) != 0 {
		t.Errorf("profile calls %v", p.calls)
	}
}

// The endpoint's refusal of the access token (401: expired or revoked) sends nothing to core,
// is logged once, and is not asked again for that token. Claude Code's refresh brings a new
// token, which is asked and captured.
func TestARefusedAccessTokenIsNotCapturedUntilARefresh(t *testing.T) {
	e := newEnv(t, false)
	p := e.anonDir()
	p.errs["anon-access-tok"] = []error{&ProfileError{Status: 401}}
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	for range 2 {
		e.clock.add(NoRecoveryWait)
		r.Step(context.Background(), e.rows())
	}
	if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 0 {
		t.Fatalf("calls %v", e.core.keys())
	}
	if p.calls["anon-access-tok"] != 1 {
		t.Errorf("profile calls %v", p.calls)
	}
	if n := strings.Count(e.logs.String(), "names no account, and Anthropic's OAuth profile endpoint"); n != 1 {
		t.Fatalf("logged %d times:\n%s", n, e.logs.String())
	}
	e.setLogin(strings.Replace(anonLogin, "anon-access-tok", "anon-access-tok2", 1))
	e.clock.add(NoRecoveryWait)
	r.Step(context.Background(), e.rows())
	got := e.core.bodies("POST /machines/" + machineID + "/logins")
	if len(got) != 1 || got[0].body["account_uuid"] != anonAcct {
		t.Fatalf("captures %v", got)
	}
}

// Each access token's final failure is logged once: a second token that also fails for good
// (Claude Code refreshed the login) is logged too.
func TestEachAccessTokensFinalProfileFailureIsLogged(t *testing.T) {
	e := newEnv(t, false)
	p := e.anonDir()
	r := e.rotator()
	p.errs["anon-access-tok"] = []error{&ProfileError{Status: 401}}
	r.Step(context.Background(), e.rows())
	// anon-access-tok3 has no answer, so the fake refuses it with a 401.
	e.setLogin(strings.Replace(anonLogin, "anon-access-tok", "anon-access-tok3", 1))
	e.clock.add(NoRecoveryWait)
	r.Step(context.Background(), e.rows())
	e.clock.add(NoRecoveryWait)
	r.Step(context.Background(), e.rows())
	if p.calls["anon-access-tok"] != 1 || p.calls["anon-access-tok3"] != 1 {
		t.Errorf("profile calls %v", p.calls)
	}
	if n := strings.Count(e.logs.String(), "names no account, and Anthropic's OAuth profile endpoint"); n != 2 {
		t.Fatalf("logged %d times:\n%s", n, e.logs.String())
	}
}

// The dir keeps the once-keys of its current access token only: after several refreshes whose
// tokens each fail for good, no key of an old token is left.
func TestNoAccountKeysAreOnlyTheCurrentTokens(t *testing.T) {
	e := newEnv(t, false)
	p := e.anonDir()
	r := e.rotator()
	p.errs["anon-access-tok"] = []error{&ProfileError{Status: 401}}
	r.Step(context.Background(), e.rows())
	tok := "anon-access-tok"
	for _, next := range []string{"anon-access-tok3", "anon-access-tok4", "anon-access-tok5"} {
		// The fake has no answer for these tokens, so it refuses each with a 401.
		e.setLogin(strings.Replace(anonLogin, "anon-access-tok", next, 1))
		tok = next
		e.clock.add(NoRecoveryWait)
		r.Step(context.Background(), e.rows())
	}
	// A second pass on the current token keeps its keys, so its failure is not logged again.
	e.clock.add(NoRecoveryWait)
	r.Step(context.Background(), e.rows())
	if p.calls[tok] != 1 {
		t.Fatalf("profile calls %v", p.calls)
	}
	// Each token's final failure is logged once: the first token and each refreshed one.
	if n := strings.Count(e.logs.String(), "names no account, and Anthropic's OAuth profile endpoint"); n != 4 {
		t.Fatalf("logged %d times:\n%s", n, e.logs.String())
	}
	want := tokenSHA(tok)
	n := 0
	for k := range r.dirs[0].logged {
		if !strings.HasPrefix(k, noAccountKey) {
			continue
		}
		n++
		if !strings.HasSuffix(k, "-"+want) {
			t.Errorf("key %q is of an old token", k)
		}
	}
	if n == 0 {
		t.Fatalf("no once-key of the current token: %v", r.dirs[0].logged)
	}
}

// A rotation whose live login names no account, and whose token's account fleetd cannot learn,
// takes no lease: the write-back inside the locks could not be sent.
func TestARotationTakesNoLeaseWhenTheLiveLoginsAccountIsUnknown(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new"}
	p := e.anonDir()
	p.errs["anon-access-tok"] = []error{&ProfileError{Status: 401}}
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	e.clock.add(RotateEvery)
	r.Step(context.Background(), e.rows())
	for _, c := range e.core.bodies("POST /leases") {
		if c.body["replacing"] != nil {
			t.Fatalf("a lease was taken: %v (calls %v)", c.body, e.core.keys())
		}
	}
	if n := len(e.core.bodies("DELETE /leases/new")); n != 0 {
		t.Fatalf("calls %v", e.core.keys())
	}
	if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "old" {
		t.Fatalf("state %+v", st.Lease)
	}
	if e.login() != anonLogin {
		t.Fatalf("file %s", e.login())
	}
	if p.calls["anon-access-tok"] != 1 {
		t.Errorf("profile calls %v", p.calls)
	}
}

// A transient profile failure (a 5xx) during a rotation also takes no lease, and is logged at
// each attempt.
func TestARotationTakesNoLeaseOnATransientProfileFailure(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new"}
	p := e.anonDir()
	p.errs["anon-access-tok"] = []error{&ProfileError{Status: 503}, &ProfileError{Status: 503}}
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	e.clock.add(RotateEvery)
	r.Step(context.Background(), e.rows())
	for _, c := range e.core.bodies("POST /leases") {
		if c.body["replacing"] != nil {
			t.Fatalf("a lease was taken: %v (calls %v)", c.body, e.core.keys())
		}
	}
	if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "old" {
		t.Fatalf("state %+v", st.Lease)
	}
	if e.login() != anonLogin {
		t.Fatalf("file %s", e.login())
	}
	if p.calls["anon-access-tok"] != 2 {
		t.Errorf("profile calls %v", p.calls)
	}
	if n := strings.Count(e.logs.String(), "before rotating it failed"); n != 2 {
		t.Fatalf("logged %d times:\n%s", n, e.logs.String())
	}
}

// A transient failure (no answer, a 5xx) is asked again after ProfileRetry, at the next due
// adoption, and then captured.
func TestATransientProfileFailureIsAskedAgain(t *testing.T) {
	e := newEnv(t, false)
	p := e.anonDir()
	p.errs["anon-access-tok"] = []error{&ProfileError{Status: 503}}
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 0 {
		t.Fatalf("calls %v", e.core.keys())
	}
	e.clock.add(NoRecoveryWait + ProfileRetry)
	r.Step(context.Background(), e.rows())
	if p.calls["anon-access-tok"] != 2 {
		t.Errorf("profile calls %v", p.calls)
	}
	if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 1 {
		t.Fatalf("calls %v", e.core.keys())
	}
}

// A login whose organizationUuid is not the token's organization is not sent: it names no
// account, and its fields disagree with its token.
func TestALoginOfAnotherOrganizationThanItsTokenIsNotCaptured(t *testing.T) {
	e := newEnv(t, false)
	e.anonDir()
	e.setLogin(`{"accessToken":"anon-access-tok","refreshToken":"anon-refresh-tok","organizationUuid":"org-x"}`)
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 0 {
		t.Fatalf("calls %v", e.core.keys())
	}
}

// With no client of the endpoint, a login that names no account is not captured (as before #9293).
func TestNoProfilesNoCaptureOfALoginWithNoAccount(t *testing.T) {
	e := newEnv(t, false)
	e.anonDir()
	e.opts.Profiles = nil
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /machines/" + machineID + "/logins")); n != 0 {
		t.Fatalf("calls %v", e.core.keys())
	}
}

// The write-back of a leased dir whose login names no account (Claude Code refreshed it) carries
// the token's account. A failed lookup sends no write-back and keeps the lease: a login with no
// account would read to core as another account's.
func TestAWriteBackOfALoginWithNoAccountCarriesItsTokensAccount(t *testing.T) {
	e := newEnv(t, true)
	p := e.anonDir()
	p.errs["anon-access-tok"] = []error{errors.New("no answer")}
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("PUT /leases/old")); n != 0 {
		t.Fatalf("calls %v", e.core.keys())
	}
	if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "old" {
		t.Fatalf("state %+v", st.Lease)
	}
	e.clock.add(ProfileRetry)
	r.Step(context.Background(), e.rows())
	wb := e.core.bodies("PUT /leases/old")
	if len(wb) != 1 {
		t.Fatalf("calls %v", e.core.keys())
	}
	if l := loginOf(t, wb[0]); l["accountUuid"] != anonAcct || l["organizationUuid"] != anonOrg ||
		l["refreshToken"] != "anon-refresh-tok" {
		t.Errorf("write-back login %v", l)
	}
}

// The rotation's write-back, inside Claude Code's locks, carries the token's account too.
func TestARotationsWriteBackOfALoginWithNoAccountCarriesItsTokensAccount(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new"}
	e.anonDir()
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	wb := e.core.bodies("PUT /leases/old")
	if len(wb) != 1 || loginOf(t, wb[0])["accountUuid"] != anonAcct {
		t.Fatalf("write-backs %v (calls %v)", wb, e.core.keys())
	}
	if e.login() != newLogin {
		t.Fatalf("file %s", e.login())
	}
}

func TestHTTPProfilesReadsTheTokensAccount(t *testing.T) {
	var auth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth = r.Header.Get("Authorization")
		if r.Method != http.MethodGet || r.URL.Path != "/api/oauth/profile" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write([]byte(`{"account":{"uuid":"0E7A0C2E-1111-4111-8111-111111111111","email":"bo@example.com",
			"display_name":"Bo","full_name":"Bo B"},"organization":{"uuid":"` + anonOrg + `","name":"x"}}`))
	}))
	defer srv.Close()
	got, err := (&HTTPProfiles{URL: srv.URL + "/api/oauth/profile"}).Profile(context.Background(), "tok")
	if err != nil {
		t.Fatal(err)
	}
	if auth != "Bearer tok" {
		t.Errorf("Authorization %q", auth)
	}
	if got != (Profile{AccountUUID: anonAcct, OrganizationUUID: anonOrg, Email: "bo@example.com", DisplayName: "Bo"}) {
		t.Errorf("profile %+v", got)
	}
}

func TestHTTPProfilesRefusals(t *testing.T) {
	for _, c := range []struct {
		name      string
		handler   http.HandlerFunc
		transient bool
	}{
		{"401", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(401) }, false},
		{"503", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) }, true},
		{"429", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(429) }, true},
		// A redirect is not followed: the token goes to the one endpoint only.
		{"redirect", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/elsewhere", http.StatusFound) }, false},
		{"no account", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"account":{}}`)) }, false},
		{"not a uuid", func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"account":{"uuid":"acct-z"}}`))
		}, false},
		{"not json", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`<html>`)) }, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			var paths []string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				paths = append(paths, r.URL.Path)
				c.handler(w, r)
			}))
			defer srv.Close()
			_, err := (&HTTPProfiles{URL: srv.URL + "/api/oauth/profile"}).Profile(context.Background(), "secret-access-tok")
			if err == nil {
				t.Fatal("no error")
			}
			if profileTransient(err) != c.transient {
				t.Errorf("transient = %v for %v", !c.transient, err)
			}
			if strings.Contains(err.Error(), "secret-access-tok") {
				t.Errorf("the error holds the token: %v", err)
			}
			if len(paths) != 1 {
				t.Errorf("requests %v", paths)
			}
		})
	}
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	srv.Close()
	if _, err := (&HTTPProfiles{URL: srv.URL}).Profile(context.Background(), "t"); err == nil || !profileTransient(err) {
		t.Errorf("no answer: %v", err)
	}
}
