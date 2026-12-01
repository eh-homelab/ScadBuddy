package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleet/sbfleet"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetchat"
)

// leakyCore answers the registry read with secret-like fields beside the real ones, as a
// core that grew a column by mistake would: none of them may reach a response.
const leakyCore = `{"sessions":[{"session_id":"0a1b2c3d-0000-4000-8000-000000000001","handle":"0a1b2c3d",
	"last_seen":"2026-11-26T12:00:00Z","access_token":"sk-ant-oat01-leaked","hosts":[{"pid":4242,
	"proc_start":"97360477","cwd":"/home/u/repo","config_dir":"/home/u/.claude","git_branch":"main",
	"git_head":"0123456789012345678901234567890123456789","cc_version":"2.1.332","credential_id":"c1",
	"credential":{"id":"c1","name":"Main","kind":"claude_login","last4":"wxyz","secret":"sk-ant-oat01-leaked",
		"refresh_token":"sk-ant-ort01-leaked","email":"someone@example.com"},
	"account_uuid":"11111111-2222-4333-8444-555555555555","oauth_token":"eyJhbGciOiJIUzI1NiJ9.e30.sig",
	"last_rate_limit_at":"2026-11-26T10:00:00Z","last_reset_at":"2026-11-26T15:00:00Z",
	"last_seen":"2026-11-26T12:00:00Z","live":true,"machine":{"id":"` + machineID + `","hostname":"devbox","os":"linux",
		"os_user":"u","service_version":"0.1.0","last_seen":"2026-11-26T12:00:00Z","token_id":"tok-1",
		"proof_name":"fleet-rotator.x"}}]}],"more":false}`

const machineID = "abababababababababababababababababababababababababababababababab"

func TestSessionsRoute(t *testing.T) {
	var asked []string
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.Method+" "+r.URL.Path+"?"+r.URL.RawQuery)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, leakyCore)
	}))
	defer core.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	token := func() (string, error) { return "tok", nil }
	svc := fleetchat.NewService(nil, idleBus{}, fleetchat.DefaultConfig()).
		WithRegistry(sbfleet.ChatRegistry(sbfleet.NewRegistry(core.URL, token)))
	srv := httptest.NewServer(newMux(ctx, svc, nil))
	defer srv.Close()

	res, err := http.Get(srv.URL + "/api/sessions?limit=5")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("GET /api/sessions: %d %s", res.StatusCode, body)
	}
	if len(asked) != 1 || asked[0] != "GET /api/v1/internal/crud/fleet/sessions?limit=5&live=true" {
		t.Errorf("core saw %v", asked)
	}
	var page fleetchat.SessionsPage
	if err := json.Unmarshal(body, &page); err != nil {
		t.Fatal(err)
	}
	h := page.Sessions[0].Hosts[0]
	if h.Machine.Hostname != "devbox" || *h.GitBranch != "main" || *h.CCVersion != "2.1.332" ||
		h.Credential.Name == nil || *h.Credential.Name != "Main" || h.Credential.Last4 != "wxyz" ||
		h.LastRateLimitAt == nil || h.LastResetAt == nil || !h.Stale {
		t.Errorf("host %+v", h)
	}
	assertNoSecrets(t, body)
	if strings.Contains(string(body), "leaked") || strings.Contains(string(body), "example.com") {
		t.Errorf("a secret reached the response: %s", body)
	}

	// No route takes a body: a write method is a 405, and a query other than limit a 400.
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/sessions", strings.NewReader(`{"token":"sk-ant-x"}`))
	if res, err := http.DefaultClient.Do(req); err != nil || res.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("POST /api/sessions: %v %v; want 405", res, err)
	}
	if res, err := http.Get(srv.URL + "/api/sessions?token=sk-ant-x"); err != nil || res.StatusCode != http.StatusBadRequest {
		t.Errorf("GET with a token query: %v %v; want 400", res, err)
	}
	if len(asked) != 1 {
		t.Errorf("a refused request reached core: %v", asked)
	}
}

// leakyRotations answers the rotations read with secret-like fields beside the real ones.
const leakyRotations = `{"rotations":[{"id":"7d1e0c2a-0000-4000-8000-000000000001","machine_id":"` + machineID + `",
	"machine":{"id":"` + machineID + `","hostname":"devbox","token_id":"tok-1"},"config_dir":"/home/u/.claude",
	"from_credential_id":"c1","to_credential_id":"c2",
	"from_credential":{"id":"c1","name":"Main","kind":"claude_login","last4":"wxyz","secret":"sk-ant-oat01-leaked",
		"refresh_token":"sk-ant-ort01-leaked","email":"someone@example.com"},
	"to_credential":{"id":"c2","name":"Spare","kind":"claude_login","last4":"abcd","login":{"accessToken":"sk-ant-oat01-leaked"}},
	"reason":"rate_limit","rotated_at":"2026-11-28T12:00:00Z","oauth_token":"eyJhbGciOiJIUzI1NiJ9.e30.sig",
	"sessions":[{"session_id":"0a1b2c3d-0000-4000-8000-000000000001","result":"passed","at":"2026-11-28T12:00:30Z",
		"access_token":"sk-ant-oat01-leaked"}],
	"verified_at":"2026-11-28T12:01:00Z","created_at":"2026-11-28T12:00:00Z","updated_at":"2026-11-28T12:01:00Z"}],"more":false}`

func TestRotationsRoute(t *testing.T) {
	var asked []string
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.Method+" "+r.URL.Path+"?"+r.URL.RawQuery)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, leakyRotations)
	}))
	defer core.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	token := func() (string, error) { return "tok", nil }
	svc := fleetchat.NewService(nil, idleBus{}, fleetchat.DefaultConfig()).
		WithRotations(sbfleet.ChatRotations(sbfleet.NewRegistry(core.URL, token)))
	srv := httptest.NewServer(newMux(ctx, svc, nil))
	defer srv.Close()

	res, err := http.Get(srv.URL + "/api/rotations?limit=5&machine_id=" + machineID)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("GET /api/rotations: %d %s", res.StatusCode, body)
	}
	if len(asked) != 1 || asked[0] != "GET /api/v1/internal/crud/fleet/rotations?limit=5&machine_id="+machineID {
		t.Errorf("core saw %v", asked)
	}
	var page fleetchat.RotationsPage
	if err := json.Unmarshal(body, &page); err != nil {
		t.Fatal(err)
	}
	r := page.Rotations[0]
	if r.Machine.Hostname != "devbox" || r.From.Last4 != "wxyz" || *r.To.Name != "Spare" || r.VerifiedAt == nil ||
		len(r.Sessions) != 1 || r.Sessions[0].Result != "passed" {
		t.Errorf("rotation %+v", r)
	}
	assertNoSecrets(t, body)
	if strings.Contains(string(body), "leaked") || strings.Contains(string(body), "example.com") {
		t.Errorf("a secret reached the response: %s", body)
	}

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/rotations", strings.NewReader(`{"token":"sk-ant-x"}`))
	if res, err := http.DefaultClient.Do(req); err != nil || res.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("POST /api/rotations: %v %v; want 405", res, err)
	}
	if res, err := http.Get(srv.URL + "/api/rotations?token=sk-ant-x"); err != nil || res.StatusCode != http.StatusBadRequest {
		t.Errorf("GET with a token query: %v %v; want 400", res, err)
	}
	if len(asked) != 1 {
		t.Errorf("a refused request reached core: %v", asked)
	}
}

// leakyContinue answers a continue with secret-like fields beside who was told.
const leakyContinue = `{"told":[{"session_id":"0a1b2c3d-0000-4000-8000-000000000001","seq":42,
	"access_token":"sk-ant-oat01-leaked"}],"login":{"refreshToken":"sk-ant-ort01-leaked"},"email":"someone@example.com"}`

func TestContinueRoute(t *testing.T) {
	var asked []string
	status, answer := 200, leakyContinue
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		asked = append(asked, r.Method+" "+r.URL.Path+" "+string(b))
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, answer)
	}))
	defer core.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	token := func() (string, error) { return "tok", nil }
	svc := fleetchat.NewService(nil, idleBus{}, fleetchat.DefaultConfig()).
		WithContinue(sbfleet.ChatContinue(sbfleet.NewRegistry(core.URL, token)))
	srv := httptest.NewServer(newMux(ctx, svc, nil))
	defer srv.Close()

	res, err := http.Post(srv.URL+"/api/continue", "application/json", strings.NewReader(`{"machine_id":"`+machineID+`"}`))
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("POST /api/continue: %d %s", res.StatusCode, body)
	}
	if len(asked) != 1 || asked[0] != `POST /api/v1/internal/crud/fleet/continue {"machine_id":"`+machineID+`"}` {
		t.Errorf("core saw %v", asked)
	}
	if string(body) != `{"told":[{"session_id":"0a1b2c3d-0000-4000-8000-000000000001","seq":42}]}`+"\n" {
		t.Errorf("answer %s", body)
	}
	assertNoSecrets(t, body)

	// The route takes a target only: text, a sender or a query never reach core.
	for _, bad := range []string{`{"all":true,"text":"free text"}`, `{"session_id":"x","sender":"github"}`} {
		res, err := http.Post(srv.URL+"/api/continue", "application/json", strings.NewReader(bad))
		if err != nil || res.StatusCode/100 != 4 {
			t.Errorf("POST %s: %v %v; want a 4xx", bad, res, err)
		}
	}
	if res, err := http.Post(srv.URL+"/api/continue?token=sk-ant-x", "application/json", strings.NewReader(`{"all":true}`)); err != nil || res.StatusCode != http.StatusBadRequest {
		t.Errorf("a token query: %v %v; want 400", res, err)
	}
	if res, err := http.Get(srv.URL + "/api/continue"); err != nil || res.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("GET /api/continue: %v %v; want 405", res, err)
	}
	if len(asked) != 1 {
		t.Errorf("a refused request reached core: %v", asked)
	}

	// Core's once-a-minute refusal passes through with its retry time.
	status, answer = 429, `{"status":429,"detail":"too soon","reason":"continue-too-soon","retry_at":"2026-11-30T12:00:30Z"}`
	res, err = http.Post(srv.URL+"/api/continue", "application/json", strings.NewReader(`{"all":true}`))
	if err != nil {
		t.Fatal(err)
	}
	body, _ = io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != http.StatusTooManyRequests || res.Header.Get("Retry-After") == "" ||
		!strings.Contains(string(body), `"retry_at":"2026-11-30T12:00:30Z"`) {
		t.Errorf("too soon: %d %v %s", res.StatusCode, res.Header, body)
	}

	// Core's 404 unknown-machine is the fleet server's 404.
	status, answer = 404, `{"status":404,"detail":"no fleet machine has that id","reason":"unknown-machine"}`
	res, err = http.Post(srv.URL+"/api/continue", "application/json", strings.NewReader(`{"machine_id":"`+machineID+`"}`))
	if err != nil {
		t.Fatal(err)
	}
	body, _ = io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != http.StatusNotFound || !strings.Contains(string(body), `"status":404`) ||
		!strings.Contains(string(body), "no machine or session has that id") {
		t.Errorf("unknown machine: %d %s", res.StatusCode, body)
	}
}

var (
	secretKey   = regexp.MustCompile(`(?i)secret|token|login|refresh|password|email|oauth|bearer`)
	tokenPrefix = regexp.MustCompile(`(?i)sk-ant-|ghp_|gho_|ghs_|ghu_|github_pat_|xox[abp]-|eyJ[A-Za-z0-9_-]{8,}\.`)
	tokenRun    = regexp.MustCompile(`[A-Za-z0-9_\-]{32,}`)
	hexOnly     = regexp.MustCompile(`^[0-9a-f-]+$`)
)

// assertNoSecrets fails when a JSON body holds a field named like a secret or a value
// shaped like a token (a known prefix, a JWT, or a long base64url run that is not hex:
// ids, UUIDs and git heads are).
func assertNoSecrets(t *testing.T, body []byte) {
	t.Helper()
	var v any
	if err := json.Unmarshal(body, &v); err != nil {
		t.Fatalf("not JSON: %v: %s", err, body)
	}
	var walk func(path string, v any)
	walk = func(path string, v any) {
		switch v := v.(type) {
		case map[string]any:
			for k, x := range v {
				if secretKey.MatchString(k) {
					t.Errorf("%s.%s: a field named like a secret", path, k)
				}
				walk(path+"."+k, x)
			}
		case []any:
			for _, x := range v {
				walk(path+"[]", x)
			}
		case string:
			if tokenPrefix.MatchString(v) {
				t.Errorf("%s: a token-like value %q", path, v)
			}
			for _, run := range tokenRun.FindAllString(v, -1) {
				if !hexOnly.MatchString(run) {
					t.Errorf("%s: a token-like value %q", path, v)
				}
			}
		}
	}
	walk("$", v)
}
