package crud

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/coder/websocket"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

type fleetTokens struct{}

func (fleetTokens) Token(_ context.Context, authorization string) *auth.Caller {
	if authorization != "Bearer "+auth.TokenPrefix+"fleet" {
		return nil
	}
	return &auth.Caller{TokenScope: auth.FleetScope}
}

type noService struct{}

func (noService) Resolve(context.Context, string) *auth.Service { return nil }

func upgradeRouter(upgrade func(http.ResponseWriter, *http.Request, Params)) *Router {
	rt := &Router{Resolver: noService{}, Tokens: fleetTokens{}, Next: http.NotFoundHandler()}
	rt.AddForToken("fleet-rotator", auth.FleetScope, Route{Method: "GET", Path: "/socket", Upgrade: upgrade})
	return rt
}

func TestUpgradeRouteRefusesNoCredential(t *testing.T) {
	called := false
	rt := upgradeRouter(func(http.ResponseWriter, *http.Request, Params) { called = true })
	w := httptest.NewRecorder()
	rt.ServeHTTP(w, httptest.NewRequest("GET", Prefix+"fleet-rotator/socket", nil))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status %d, want 401: %s", w.Code, w.Body.String())
	}
	if called {
		t.Error("Upgrade ran with no credential")
	}
}

func TestUpgradeRouteGetsCallerAndWriter(t *testing.T) {
	type seen struct {
		scope    string
		hijacker bool
	}
	observed := make(chan seen, 1)
	rt := upgradeRouter(func(w http.ResponseWriter, r *http.Request, _ Params) {
		_, hijacker := w.(http.Hijacker)
		observed <- seen{auth.CallerOf(r.Context()).TokenScope, hijacker}
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		c.Close(websocket.StatusNormalClosure, "")
	})
	srv := httptest.NewServer(rt)
	defer srv.Close()
	url := "ws" + strings.TrimPrefix(srv.URL, "http") + Prefix + "fleet-rotator/socket"
	c, _, err := websocket.Dial(context.Background(), url, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + auth.TokenPrefix + "fleet"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	c.CloseNow()
	got := <-observed
	if got.scope != auth.FleetScope {
		t.Errorf("token scope %q, want %q", got.scope, auth.FleetScope)
	}
	if !got.hijacker {
		t.Error("Upgrade's writer is no http.Hijacker")
	}
}

func TestAnUpgradeRouteSetsOnlyUpgradeOnAGet(t *testing.T) {
	up := func(http.ResponseWriter, *http.Request, Params) {}
	h := func(*http.Request, Params) (any, error) { return nil, nil }
	for name, route := range map[string]Route{
		"both":    {Method: "GET", Path: "/a", Handle: h, Upgrade: up},
		"neither": {Method: "GET", Path: "/a"},
		"post":    {Method: "POST", Path: "/a", Upgrade: up},
		"body":    {Method: "GET", Path: "/a", Upgrade: up, MaxBody: 1},
	} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s: no panic", name)
				}
			}()
			(&Router{}).Add("agent", route)
		}()
	}
}

// A cancel is the client's only when the client's request was canceled.
func TestAClientThatLeftIsNoServerError(t *testing.T) {
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	canceled := fmt.Errorf("blobstore: reading the blob: %w", context.Canceled)
	for name, c := range map[string]struct {
		ctx  context.Context
		err  error
		want int
	}{
		"the client left":              {gone, canceled, 499},
		"a cancel of core's own":       {context.Background(), canceled, http.StatusInternalServerError},
		"a failure as the client left": {gone, fmt.Errorf("a bug"), http.StatusInternalServerError},
	} {
		r := httptest.NewRequest("POST", "/", nil).WithContext(c.ctx)
		if p := ProblemOf(r, c.err); p.Status != c.want {
			t.Errorf("%s: status %d, want %d", name, p.Status, c.want)
		}
	}
}
