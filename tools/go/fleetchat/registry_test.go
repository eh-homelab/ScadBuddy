package fleetchat

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type fakeRegistry struct {
	sessions []SessionInfo
	more     bool
	err      error
	limits   []int
}

func (f *fakeRegistry) Sessions(_ context.Context, limit int) ([]SessionInfo, bool, error) {
	f.limits = append(f.limits, limit)
	return f.sessions, f.more, f.err
}

func ptr[T any](v T) *T { return &v }

// registrySessions is one session on two machines: devbox seen now, the laptop an hour ago.
func registrySessions(now time.Time) []SessionInfo {
	return []SessionInfo{{
		SessionID: sidA, Handle: ptr(sidA[:8]), LastSeen: now,
		Hosts: []HostInfo{{
			Machine: MachineInfo{ID: strings.Repeat("ab", 32), Hostname: "devbox", OS: "linux", OSUser: "u",
				ServiceVersion: "0.1.0", LastSeen: now},
			PID: ptr[int64](4242), Cwd: ptr("/home/u/repo"), ConfigDir: "/home/u/.claude", WorktreeRoot: ptr("/home/u/repo"),
			GitRemote: ptr("git@github.com:o/r.git"), GitBranch: ptr("main"),
			GitHead: ptr(strings.Repeat("0123456789", 4)), CCVersion: ptr("2.1.332"), Status: ptr("busy"),
			Credential:      &CredentialInfo{ID: "c1", Name: ptr("Main"), Kind: "claude_login", Last4: "wxyz"},
			LastRateLimitAt: ptr(now.Add(-time.Hour)), LastSeen: now,
		}, {
			Machine: MachineInfo{ID: strings.Repeat("cd", 32), Hostname: "laptop", OS: "linux", OSUser: "u",
				ServiceVersion: "0.1.0", LastSeen: now.Add(-time.Hour)},
			PID: ptr[int64](7), Cwd: ptr("/home/u/laptop"), ConfigDir: "/home/u/.claude", LastSeen: now.Add(-time.Hour),
		}},
	}}
}

func newRegistryService(reg Registry, now time.Time) *Service {
	svc := NewService(newFakeStore(), newFakeBus(), DefaultConfig()).WithRegistry(reg)
	svc.now = func() time.Time { return now }
	return svc
}

func TestListSessionsMarksStaleHosts(t *testing.T) {
	now := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	reg := &fakeRegistry{sessions: registrySessions(now), more: true}
	page, err := newRegistryService(reg, now).ListSessions(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	if !page.More || len(page.Sessions) != 1 || len(page.Sessions[0].Hosts) != 2 {
		t.Fatalf("page %+v", page)
	}
	if h := page.Sessions[0].Hosts; h[0].Stale || !h[1].Stale {
		t.Errorf("stale: devbox %v, laptop %v; want false, true", h[0].Stale, h[1].Stale)
	}
	if !slices.Equal(reg.limits, []int{50}) {
		t.Errorf("limits %v; want the page size, 50", reg.limits)
	}
}

func TestListSessionsLimit(t *testing.T) {
	reg := &fakeRegistry{}
	svc := newRegistryService(reg, time.Now())
	for _, l := range []int{-1, 0, 1, 200, 201, 5000} {
		if _, err := svc.ListSessions(context.Background(), l); err != nil {
			t.Fatal(err)
		}
	}
	if want := []int{50, 50, 1, 200, 200, 200}; !slices.Equal(reg.limits, want) {
		t.Errorf("limits %v; want %v", reg.limits, want)
	}
	page, err := svc.ListSessions(context.Background(), 0)
	if err != nil || page.Sessions == nil {
		t.Errorf("an empty registry: %+v, %v; want an empty list", page, err)
	}
}

func TestListSessionsWithoutRegistry(t *testing.T) {
	svc := NewService(newFakeStore(), newFakeBus(), DefaultConfig())
	if _, err := svc.ListSessions(context.Background(), 0); !errors.Is(err, ErrNoRegistry) {
		t.Errorf("got %v; want ErrNoRegistry", err)
	}
}

// TestSessionsUnknownFactsAreNull: a session with no handle and a host that sent no pid or
// cwd (as a row of an ended session can be) show null, never 0 or "", which read as a live
// process.
func TestSessionsUnknownFactsAreNull(t *testing.T) {
	now := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	reg := &fakeRegistry{sessions: []SessionInfo{{SessionID: sidA, LastSeen: now, Hosts: []HostInfo{{
		Machine:   MachineInfo{ID: strings.Repeat("ab", 32), Hostname: "devbox", LastSeen: now},
		ConfigDir: "/home/u/.claude", LastSeen: now,
	}}}}}
	srv := httptest.NewServer(NewSessionsHandler(newRegistryService(reg, now)))
	defer srv.Close()
	res, err := http.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var page struct {
		Sessions []struct {
			Handle any `json:"handle"`
			Hosts  []struct {
				PID any `json:"pid"`
				Cwd any `json:"cwd"`
			} `json:"hosts"`
		} `json:"sessions"`
	}
	if err := json.NewDecoder(res.Body).Decode(&page); err != nil {
		t.Fatal(err)
	}
	if len(page.Sessions) != 1 || len(page.Sessions[0].Hosts) != 1 {
		t.Fatalf("page %+v", page)
	}
	s := page.Sessions[0]
	if s.Handle != nil || s.Hosts[0].PID != nil || s.Hosts[0].Cwd != nil {
		t.Errorf("handle %v, pid %v, cwd %v; want null for each", s.Handle, s.Hosts[0].PID, s.Hosts[0].Cwd)
	}
}

func newRegistryHarness(t *testing.T, reg Registry, now time.Time) *harness {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	h := &harness{ctx: ctx, store: newFakeStore(), bus: newFakeBus()}
	svc := NewService(h.store, h.bus, DefaultConfig()).WithRegistry(reg)
	svc.now = func() time.Time { return now }
	srv, _ := newServer(ctx, svc, "fleetchat-test", "0", false)
	st, ct := mcp.NewInMemoryTransports()
	ss, err := srv.Connect(ctx, st, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ss.Close() })
	h.client, err = mcp.NewClient(&mcp.Implementation{Name: "test", Version: "0"}, nil).Connect(ctx, ct, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = h.client.Close() })
	return h
}

func TestSessionsTool(t *testing.T) {
	now := time.Now().UTC()
	reg := &fakeRegistry{sessions: registrySessions(now)}
	h := newRegistryHarness(t, reg, now)
	res, err := h.client.ListTools(h.ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(res.Tools, func(tool *mcp.Tool) bool { return tool.Name == "fleet_sessions" }) {
		t.Fatal("fleet_sessions is not listed with a registry")
	}
	text := h.mustCall(t, "fleet_sessions", map[string]any{"session_id": sidA, "limit": 3})
	first, body, ok := strings.Cut(text, "\n")
	if !ok || first != RegistryUntrustedLine {
		t.Fatalf("the result does not start with the untrusted line: %q", text)
	}
	var page SessionsPage
	if err := json.Unmarshal([]byte(body), &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Sessions) != 1 || page.Sessions[0].Hosts[0].Credential.Last4 != "wxyz" ||
		page.Sessions[0].Hosts[0].Machine.Hostname != "devbox" || !page.Sessions[0].Hosts[1].Stale {
		t.Fatalf("page %s", body)
	}
	if !slices.Equal(reg.limits, []int{3}) {
		t.Errorf("limits %v", reg.limits)
	}
	if _, ok := h.store.agents[sidA]; !ok {
		t.Error("fleet_sessions did not touch the caller")
	}
	assertNoSecrets(t, []byte(body))
	if res := h.call(t, "fleet_sessions", map[string]any{"session_id": "nope"}); !res.IsError {
		t.Error("a bad session id is no tool error")
	}
}

func TestSessionsToolNeedsRegistry(t *testing.T) {
	res, err := newHarness(t).client.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if slices.ContainsFunc(res.Tools, func(tool *mcp.Tool) bool { return tool.Name == "fleet_sessions" }) {
		t.Error("fleet_sessions is listed without a registry")
	}
}

func TestSessionsHandler(t *testing.T) {
	now := time.Now().UTC()
	reg := &fakeRegistry{sessions: registrySessions(now), more: true}
	srv := httptest.NewServer(NewSessionsHandler(newRegistryService(reg, now)))
	defer srv.Close()
	get := func(method, query string) (int, []byte, http.Header) {
		t.Helper()
		req, _ := http.NewRequest(method, srv.URL+query, strings.NewReader(`{"token":"x"}`))
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return res.StatusCode, b, res.Header
	}
	code, body, hdr := get("GET", "/?limit=2")
	if code != 200 || hdr.Get("Content-Type") != "application/json" {
		t.Fatalf("GET: %d %s %q", code, body, hdr.Get("Content-Type"))
	}
	var page SessionsPage
	if err := json.Unmarshal(body, &page); err != nil || !page.More || len(page.Sessions) != 1 {
		t.Fatalf("GET: %s, %v", body, err)
	}
	assertNoSecrets(t, body)
	if !slices.Equal(reg.limits, []int{2}) {
		t.Errorf("limits %v", reg.limits)
	}
	for _, q := range []string{"/?limit=x", "/?limit=0", "/?limit=201", "/?token=abc", "/?limit=1&limit=2"} {
		if code, body, _ := get("GET", q); code != http.StatusBadRequest {
			t.Errorf("GET %s: %d %s; want 400", q, code, body)
		}
	}
	for _, m := range []string{"POST", "PUT", "DELETE", "PATCH"} {
		if code, _, hdr := get(m, "/"); code != http.StatusMethodNotAllowed || hdr.Get("Allow") != "GET, HEAD" {
			t.Errorf("%s: %d, Allow %q; want 405, GET, HEAD", m, code, hdr.Get("Allow"))
		}
	}
	reg.err = errors.New("core said: secret-detail")
	if code, body, _ := get("GET", "/"); code != http.StatusBadGateway || strings.Contains(string(body), "secret-detail") {
		t.Errorf("a registry error: %d %s; want 502 without core's text", code, body)
	}
	none := httptest.NewServer(NewSessionsHandler(NewService(newFakeStore(), newFakeBus(), DefaultConfig())))
	defer none.Close()
	res, err := http.Get(none.URL)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusServiceUnavailable {
		t.Errorf("no registry: %d; want 503", res.StatusCode)
	}
}

// secretKey is a field name that would hold a secret.
var secretKey = regexp.MustCompile(`(?i)secret|token|login|refresh|password|email|oauth|bearer`)

// tokenValue is a value shaped like a token: a known token prefix, a JWT, or a long run of
// base64url characters that is not plain hex (ids, UUIDs, hashes and git heads are).
var (
	tokenPrefix = regexp.MustCompile(`(?i)sk-ant-|ghp_|gho_|ghs_|ghu_|github_pat_|xox[abp]-|eyJ[A-Za-z0-9_-]{8,}\.`)
	tokenRun    = regexp.MustCompile(`[A-Za-z0-9_\-]{32,}`)
	hexOnly     = regexp.MustCompile(`^[0-9a-f-]+$`)
)

// assertNoSecrets fails when a JSON body holds a field named like a secret or a value
// shaped like a token.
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

func TestAssertNoSecretsCatches(t *testing.T) {
	for _, body := range []string{
		`{"access_token":"a"}`, `{"x":{"refreshToken":"a"}}`, `{"email":"a@b"}`,
		`{"v":"sk-ant-oat01-abc"}`, `{"v":["eyJhbGciOiJIUzI1NiJ9.e30.x"]}`,
		`{"v":"Zm9vYmFyYmF6cXV4cXV1eHF1dXhxdXV4cXV1eHF1dXg"}`,
	} {
		ft := &testing.T{}
		done := make(chan struct{})
		go func() { defer close(done); assertNoSecrets(ft, []byte(body)) }()
		<-done
		if !ft.Failed() {
			t.Errorf("%s passed", body)
		}
	}
}
