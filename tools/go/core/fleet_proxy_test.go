package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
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

func TestAPersonReadsTheFleetThroughCore(t *testing.T) {
	fleet, seen := fakeFleet(t)
	a, cookie := newFleetProxyAPI(t, fleet.URL+"/root/")

	got := a.do("GET", "/fleet/api/sessions?limit=5", "", personCookie(cookie))
	expect(t, []any{got.status, got.body["path"]}, []any{200, "/root/api/sessions"})
	got = a.do("GET", "/fleet/api/rotations?limit=20&after=r1", "", personCookie(cookie))
	expect(t, []any{got.status, got.body["path"]}, []any{200, "/root/api/rotations"})
	if got.header.Get("Set-Cookie") != "" {
		t.Errorf("the fleet server's cookie reached the page: %q", got.header.Get("Set-Cookie"))
	}
	// Fleet chat's reads (#9465); a reference's "/" and "#" are percent-encoded in the query.
	got = a.do("GET", "/fleet/api/channels", "", personCookie(cookie))
	expect(t, []any{got.status, got.body["path"]}, []any{200, "/root/api/channels"})
	got = a.do("GET", "/fleet/api/messages?channel=eh-homelab%2Fscadbuddy%231&before=9&limit=20", "", personCookie(cookie))
	expect(t, []any{got.status, got.body["path"]}, []any{200, "/root/api/messages"})

	seen.mu.Lock()
	defer seen.mu.Unlock()
	expect(t, len(seen.reqs), 4)
	expect(t, []any{seen.reqs[0].URL.RawQuery, seen.reqs[1].URL.RawQuery, seen.reqs[3].URL.RawQuery},
		[]any{"limit=5", "limit=20&after=r1", "channel=eh-homelab%2Fscadbuddy%231&before=9&limit=20"})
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
		for _, call := range [][3]string{{"GET", "/fleet/api/sessions", ""}, {"GET", "/fleet/api/rotations", ""},
			{"GET", "/fleet/api/channels", ""}, {"GET", "/fleet/api/messages?channel=ops", ""}} {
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

// In mode off the gate refuses no one, so the forward itself answers an anonymous caller on
// a host that is not the LAN's (#9430): a JSON 403 not_a_person, the gate's own refusal, which
// the Fleet page reads as "sign in".
func TestInModeOffAnAnonymousCallerGetsTheGatesNotAPersonRefusal(t *testing.T) {
	fleet, seen := fakeFleet(t)
	a, _ := newFleetProxyAPI(t, fleet.URL)
	got := a.do("GET", "/fleet/api/sessions", "", personCookie(""))
	want := auth.NotAPersonRefusal()
	expect(t, []any{got.status, got.header.Get("Content-Type"), got.body["reason"], got.body["detail"], got.body["type"]},
		[]any{403, "application/problem+json", "not_a_person", want.Detail, want.Type})
	seen.mu.Lock()
	defer seen.mu.Unlock()
	expect(t, len(seen.reqs), 0)
}

// A fleet route says the same not_a_person whether the gate (enforce) or the forward (off)
// refused the caller (#9449).
func TestTheGateAndTheForwardRefuseAWriteTokenAlike(t *testing.T) {
	fleet, _ := fakeFleet(t)
	refusal := func(mode string) answer {
		routes, err := fleetProxy(fleet.URL, nil)
		if err != nil {
			t.Fatal(err)
		}
		a := newAPIWith(t, "", mode, nil, withFleetProxy(routes))
		write, _ := accessToken(a, "write")
		return a.do("GET", "/fleet/api/sessions", "", bearer(write), func(r *http.Request) { r.Header.Set(auth.RequestHeader, "1") })
	}
	gate, forward := refusal("enforce"), refusal("")
	want := auth.NotAPersonRefusal()
	for _, got := range []answer{gate, forward} {
		expect(t, []any{got.status, got.body["reason"], got.body["detail"], got.body["type"]},
			[]any{403, "not_a_person", want.Detail, want.Type})
	}
}

// The fleet server's continue records no person, so core does not forward a person's: the page
// sends core's own POST /api/v1/fleet/continue, which records who sent it. The path goes on to
// Python, which the test's upstream answers 418.
func TestCoreDoesNotForwardAPersonsContinueToTheFleet(t *testing.T) {
	fleet, seen := fakeFleet(t)
	a, cookie := newFleetProxyAPI(t, fleet.URL)
	expect(t, a.do("POST", "/fleet/api/continue", `{"all":true}`, personCookie(cookie)).status, http.StatusTeapot)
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
	big := `{"pad":"` + strings.Repeat("x", fleetProxyBodyMax) + `"}`
	expect(t, a.do("GET", "/fleet/api/sessions", big, personCookie(cookie)).status, http.StatusRequestEntityTooLarge)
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
