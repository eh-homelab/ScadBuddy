package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// The Fleet page's routes through core (SCADBUDDY_CORE_FLEET_URL): a person signed in themselves
// reaches the fleet server's /api/… routes on any host that reaches core.

type fleetSeen struct {
	mu   sync.Mutex
	reqs []*http.Request
	body []string
}

func fakeFleet(t *testing.T) (*httptest.Server, *fleetSeen) {
	t.Helper()
	seen := &fleetSeen{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		seen.mu.Lock()
		seen.reqs = append(seen.reqs, r.Clone(r.Context()))
		seen.body = append(seen.body, string(b))
		seen.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Set-Cookie", "fleet=1")
		if r.URL.Path == "/root/api/continue" {
			w.Header().Set("Retry-After", "42")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"detail":"too soon","retry_at":"2026-12-01T00:00:00Z"}`))
			return
		}
		_, _ = w.Write([]byte(`{"path":"` + r.URL.Path + `"}`))
	}))
	t.Cleanup(server.Close)
	return server, seen
}

func newFleetProxyAPI(t *testing.T, fleetURL string) (*api, string) {
	t.Helper()
	routes, err := fleetProxy(fleetURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	a := newAPIWith(t, "", "", nil, withFleetProxy(routes))
	l := &logins{api: a}
	return a, l.person(alice)
}

func TestAPersonReadsAndContinuesTheFleetThroughCore(t *testing.T) {
	fleet, seen := fakeFleet(t)
	a, cookie := newFleetProxyAPI(t, fleet.URL+"/root/")

	got := a.do("GET", "/fleet/api/sessions?limit=5", "", personCookie(cookie))
	expect(t, []any{got.status, got.body["path"]}, []any{200, "/root/api/sessions"})
	got = a.do("GET", "/fleet/api/rotations?limit=20&after=r1", "", personCookie(cookie))
	expect(t, []any{got.status, got.body["path"]}, []any{200, "/root/api/rotations"})
	got = a.do("POST", "/fleet/api/continue", `{"all":true}`, personCookie(cookie))
	expect(t, []any{got.status, got.body["detail"], got.header.Get("Retry-After")}, []any{429, "too soon", "42"})
	if got.header.Get("Set-Cookie") != "" {
		t.Errorf("the fleet server's cookie reached the page: %q", got.header.Get("Set-Cookie"))
	}
	// Fleet chat's reads (#9465); a reference's segment is "~" and its base64url.
	got = a.do("GET", "/fleet/api/channels", "", personCookie(cookie))
	expect(t, []any{got.status, got.body["path"]}, []any{200, "/root/api/channels"})
	got = a.do("GET", "/fleet/api/channels/~ZWgtaG9tZWxhYi9zY2FkYnVkZHkjMQ/messages?before=9&limit=20", "", personCookie(cookie))
	expect(t, []any{got.status, got.body["path"]}, []any{200, "/root/api/channels/~ZWgtaG9tZWxhYi9zY2FkYnVkZHkjMQ/messages"})

	seen.mu.Lock()
	defer seen.mu.Unlock()
	expect(t, len(seen.reqs), 5)
	expect(t, []any{seen.reqs[0].URL.RawQuery, seen.reqs[1].URL.RawQuery, seen.body[2], seen.reqs[4].URL.RawQuery},
		[]any{"limit=5", "limit=20&after=r1", `{"all":true}`, "before=9&limit=20"})
	for _, r := range seen.reqs {
		for _, h := range []string{"Cookie", "Authorization", "X-ScadBuddy-Request", "Origin", "Referer"} {
			if v := r.Header.Get(h); v != "" {
				t.Errorf("%s %s reached the fleet server with %s: %q", r.Method, r.URL.Path, h, v)
			}
		}
	}
}

func TestOnlyAPersonSignedInThemselvesReachesTheFleetThroughCore(t *testing.T) {
	fleet, seen := fakeFleet(t)
	a, cookie := newFleetProxyAPI(t, fleet.URL)
	write, _ := accessToken(a, "write")
	for name, with := range map[string]func(*http.Request){
		"a write token":     bearer(write),
		"the agent service": bearer(a.token),
		"no one":            func(r *http.Request) { r.Header.Del("Authorization") },
		"a cookie with no request header": func(r *http.Request) {
			r.Header.Del("Authorization")
			r.Header.Set("Cookie", cookie)
		},
	} {
		for _, call := range [][3]string{{"GET", "/fleet/api/sessions", ""}, {"GET", "/fleet/api/rotations", ""}, {"POST", "/fleet/api/continue", `{"all":true}`},
			{"GET", "/fleet/api/channels", ""}, {"GET", "/fleet/api/channels/ops/messages", ""}} {
			got := a.do(call[0], call[1], call[2], with)
			if got.status != 401 && got.status != 403 {
				t.Errorf("%s %s %s: %d %s", name, call[0], call[1], got.status, got.raw)
			}
		}
	}
	seen.mu.Lock()
	defer seen.mu.Unlock()
	expect(t, len(seen.reqs), 0)
}

func TestWithoutTheFleetURLCoreServesNoFleetRoute(t *testing.T) {
	a := newAPIWith(t, "", "", nil)
	cookie := (&logins{api: a}).person(alice)
	// The request goes on to Python, which the test's upstream answers 418.
	expect(t, a.do("GET", "/fleet/api/sessions", "", personCookie(cookie)).status, http.StatusTeapot)
}

func TestTheFleetURLMustBeAnHTTPURL(t *testing.T) {
	for _, raw := range []string{"fleet:8080", "ftp://fleet", "http://", "http://fleet/?x=1", "http://u:p@fleet"} {
		if _, err := fleetProxy(raw, nil); err == nil || !strings.Contains(err.Error(), fleetProxyVariable) {
			t.Errorf("%q: %v", raw, err)
		}
	}
	if routes, err := fleetProxy("", nil); err != nil || routes != nil {
		t.Errorf("empty: %v %v", routes, err)
	}
}

func TestAFleetThatDoesNotAnswerIsAJSON502(t *testing.T) {
	fleet, _ := fakeFleet(t)
	fleet.Close()
	a, cookie := newFleetProxyAPI(t, fleet.URL)
	got := a.do("GET", "/fleet/api/sessions", "", personCookie(cookie))
	expect(t, []any{got.status, got.header.Get("Content-Type"), got.body["detail"]},
		[]any{502, "application/json", "the fleet server did not answer"})
}

func TestAFleetBodyOverTheLimitIs413AndReachesNothing(t *testing.T) {
	fleet, seen := fakeFleet(t)
	a, cookie := newFleetProxyAPI(t, fleet.URL)
	big := `{"all":true,"pad":"` + strings.Repeat("x", fleetProxyBodyMax) + `"}`
	expect(t, a.do("POST", "/fleet/api/continue", big, personCookie(cookie)).status, http.StatusRequestEntityTooLarge)
	seen.mu.Lock()
	defer seen.mu.Unlock()
	expect(t, len(seen.reqs), 0)
}

// In enforce the gate refuses first; a person with the request header still reaches the fleet.
func TestInEnforceAPersonIsForwardedAndATokenIsNot(t *testing.T) {
	fleet, seen := fakeFleet(t)
	routes, err := fleetProxy(fleet.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	a := newAPIWith(t, "", "enforce", nil, withFleetProxy(routes))
	cookie := (&logins{api: a}).person(alice)
	write, _ := accessToken(a, "write")

	expect(t, a.do("GET", "/fleet/api/sessions", "", personCookie(cookie)).status, 200)
	if got := a.do("GET", "/fleet/api/sessions", "", bearer(write)).status; got != 401 && got != 403 {
		t.Errorf("a write token: %d", got)
	}
	seen.mu.Lock()
	defer seen.mu.Unlock()
	expect(t, len(seen.reqs), 1)
}
