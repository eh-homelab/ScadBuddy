package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// AllowAnonymousSetting (#9412, #9453) gives an anonymous caller a principal on a "person" or
// fleet.transcripts route whose area it names, or on every such route with AnonymousAll. On
// any other route the caller stays anonymous and passes nothing.
func TestAllowAnonymousGivesAPrincipalOnTheRoutesOfItsAreasOnly(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	set := func(name, value string) {
		t.Helper()
		if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ($1, $2::jsonb)
			ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, name, value); err != nil {
			t.Fatal(err)
		}
	}
	const actsAs = "user:break-glass#break-glass"
	set(PersonAnonymousAsSetting, `"`+actsAs+`"`)
	r := &Resolver{Pool: pool}
	anonymous := Caller{Kind: KindAnonymous}
	fleetRoute := Route{Class: "person", Area: AreaFleet}
	tmuxRoute := Route{Class: "person", Area: AreaTmux}

	// No row: nothing passes.
	if c, _, _ := r.personCaller(ctx, fleetRoute, anonymous, true, true); c.Principal != "" {
		t.Fatalf("the default: %+v", c)
	}
	set(AllowAnonymousSetting, `["fleet"]`)
	c, also, allow := r.personCaller(ctx, fleetRoute, anonymous, true, true)
	if c.Principal != actsAs || WouldRefuse("person", c, true, true, "POST", also) != "" || !slices.Equal(allow, []string{AreaFleet}) {
		t.Fatalf("on a fleet route: %+v %v %v", c, also, allow)
	}
	if c, _, _ := r.personCaller(ctx, tmuxRoute, anonymous, true, true); c.Principal != "" {
		t.Fatalf("a tmux route with the fleet only: %+v", c)
	}
	if r.AnonymousAs(ctx, AreaFleet) != actsAs || r.AnonymousAs(ctx, AreaTmux) != "" {
		t.Fatal("AnonymousAs")
	}
	// Without the request header, another site's page stays anonymous.
	if c, _, _ := r.personCaller(ctx, fleetRoute, anonymous, false, true); c.Principal != "" {
		t.Fatalf("no header: %+v", c)
	}
	if c, also, _ := r.personCaller(ctx, Route{Class: TranscriptsClass, Area: AreaFleet, Scriptless: true}, anonymous, false, true); c.Principal != actsAs || FleetReader(c) != actsAs || WouldRefuse(TranscriptsClass, c, false, false, "GET", also) != "" {
		t.Fatalf("a scriptless transcripts GET: %+v", c)
	}
	set(AllowAnonymousSetting, `["all"]`)
	if c, _, _ := r.personCaller(ctx, tmuxRoute, anonymous, true, true); c.Principal != actsAs {
		t.Fatalf("a tmux route with all: %+v", c)
	}
	for _, route := range []Route{{Class: "internal.outputs"}, {Class: "crud.agent"}} {
		c, also, allow := r.personCaller(ctx, route, anonymous, true, true)
		if c.Principal != "" || also != nil || allow != nil {
			t.Errorf("%+v: %+v %v %v", route, c, also, allow)
		}
		if WouldRefuse(route.Class, c, true, true, "GET", also) == "" {
			t.Errorf("%+v: an anonymous caller passed", route)
		}
	}
	// A service never takes the principal, even with all.
	service := Caller{Kind: KindService, Service: &Service{Caller: "agent", Scopes: []string{"api"}}}
	if c, _, _ := r.personCaller(ctx, fleetRoute, service, true, true); c.Principal != "" {
		t.Fatalf("service: %+v", c)
	}
}

// With no PersonAnonymousAsSetting, or one that is not a principal, an anonymous caller the
// setting lets through acts as AnonymousPrincipal: it is never refused for want of one.
func TestAnAnonymousCallerWithNoPrincipalActsAsAnonymousPrincipal(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ('allow_anonymous', '["all"]'::jsonb)`); err != nil {
		t.Fatal(err)
	}
	r := &Resolver{Pool: pool}
	route := Route{Class: "person", Area: AreaAccounts}
	for _, value := range []string{"", `""`, `"has a space"`, `null`, `["x"]`} {
		if value != "" {
			if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ('person_routes_anonymous_as', $1::jsonb)
				ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, value); err != nil {
				t.Fatal(err)
			}
		}
		c, also, _ := r.personCaller(ctx, route, Caller{Kind: KindAnonymous}, true, true)
		if c.Principal != AnonymousPrincipal || WouldRefuse("person", c, true, true, "POST", also) != "" {
			t.Errorf("%q: %+v", value, c)
		}
		if got := PersonLabel(c); got != "anonymous caller (acting as user:anonymous)" {
			t.Errorf("%q: label %q", value, got)
		}
	}
}

// A handler's own check of another area than its route's (PersonCaller) holds the anonymous
// caller to that area.
func TestPersonCallerHoldsAnAnonymousCallerToTheHandlersArea(t *testing.T) {
	c := Caller{Kind: KindAnonymous, Principal: AnonymousPrincipal}
	for _, tc := range []struct {
		allow []string
		area  string
		pass  bool
	}{
		{nil, AreaFleet, false},
		{[]string{AreaFleet}, AreaFleet, true},
		{[]string{AreaFleet}, AreaTmux, false},
		{[]string{AnonymousAll}, AreaTmux, true},
		{[]string{AnonymousAll}, "", true},
		{[]string{AreaFleet}, "", false},
	} {
		ctx := WithAllowAnonymous(WithCaller(context.Background(), c), tc.allow)
		if got := PassesPerson(ctx, tc.area); got != tc.pass {
			t.Errorf("%v %q: %v", tc.allow, tc.area, got)
		}
	}
}

// Gate.Wrap refuses to serve a "person" or fleet.transcripts route that names no area of
// AllowAnonymousSetting, so no such route can be added without one.
func TestGateWrapRefusesAPersonRouteWithNoArea(t *testing.T) {
	g := NewGate(&Resolver{}, Off, nil)
	for _, route := range []Route{{Class: "person"}, {Class: TranscriptsClass}, {Class: "person", Area: "nowhere"}, {Class: "person", Area: AnonymousAll}} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%+v: served", route)
				}
			}()
			g.Wrap(route, http.NotFoundHandler())
		}()
	}
	for _, area := range Areas {
		g.Wrap(Route{Class: "person", Area: area}, http.NotFoundHandler())
	}
	g.Wrap(Route{Class: "api"}, http.NotFoundHandler())
}

// AnonymousAll also lets an anonymous caller through the routes any login passes ("api",
// flow.host) in enforce and observe, acting as the same principal; no area does, and in off,
// where nothing is refused, the gate reads nothing for them.
func TestAllLetsAnAnonymousCallerThroughTheAPIRoutes(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	set := func(value string) {
		t.Helper()
		if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ('allow_anonymous', $1::jsonb)
			ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, value); err != nil {
			t.Fatal(err)
		}
	}
	r := &Resolver{Pool: pool}
	anonymous := Caller{Kind: KindAnonymous}
	for _, class := range []string{"api", "flow.host"} {
		route := Route{Class: class}
		for _, allow := range []string{`[]`, `["fleet", "tmux", "settings", "accounts", "money", "flows"]`} {
			set(allow)
			c, also, _ := r.personCaller(ctx, route, anonymous, true, true)
			if c.Principal != "" || WouldRefuse(class, c, true, true, "POST", also) != SignedOut {
				t.Errorf("%s %s: %+v", class, allow, c)
			}
		}
		set(`["all"]`)
		c, also, allow := r.personCaller(ctx, route, anonymous, true, true)
		if c.Principal != AnonymousPrincipal || WouldRefuse(class, c, true, true, "POST", also) != "" || !slices.Equal(allow, []string{AnonymousAll}) {
			t.Errorf("%s all: %+v %v", class, c, allow)
		}
		// Another site's page sends no header: refused still.
		if c, _, _ := r.personCaller(ctx, route, anonymous, false, true); c.Principal != "" {
			t.Errorf("%s all, no header: %+v", class, c)
		}
		// Off refuses nothing, so the gate reads nothing.
		if c, _, allow := r.personCaller(ctx, route, anonymous, true, false); c.Principal != "" || allow != nil {
			t.Errorf("%s all, off: %+v", class, c)
		}
	}
}

// Through the gate in enforce: an "api" route answers 401 to an anonymous caller until
// AllowAnonymousSetting names AnonymousAll.
func TestGateEnforceServesAnAPIRouteToAnAnonymousCallerWithAll(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	g := NewGate(&Resolver{Pool: pool}, Enforce, nil)
	var seen string
	h := g.Wrap(Route{Class: "api", Template: "/x"}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = CallerOf(r.Context()).Principal
		w.WriteHeader(http.StatusNoContent)
	}))
	call := func() int {
		req := httptest.NewRequest("POST", "/x", nil)
		req.Header.Set(RequestHeader, "1")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	for _, allow := range []string{"", `[]`, `["fleet", "settings"]`, `["all"]`} {
		if allow != "" {
			if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ('allow_anonymous', $1::jsonb)
				ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, allow); err != nil {
				t.Fatal(err)
			}
		}
		want := http.StatusUnauthorized
		if allow == `["all"]` {
			want = http.StatusNoContent
		}
		if got := call(); got != want {
			t.Errorf("%q: %d, want %d", allow, got, want)
		}
	}
	if seen != AnonymousPrincipal {
		t.Errorf("acted as %q", seen)
	}
}
