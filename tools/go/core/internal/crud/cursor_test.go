package crud

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

type oneService struct{}

func (oneService) Resolve(context.Context, string) *auth.Service {
	return &auth.Service{ID: "c", Caller: "agent", Scopes: []string{"crud.agent"}}
}

// cursorRouter is a router with one GET route, whose handler runs during, and a forward
// that answers with a cursor of its own (the Python process's).
func cursorRouter(cursor *string, during func()) *Router {
	rt := &Router{
		Resolver: oneService{},
		Cursor:   func() string { return *cursor },
		Next: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set(CursorHeader, "python")
			w.WriteHeader(http.StatusOK)
		}),
	}
	rt.Add("agent", Route{Method: "GET", Path: "/things", Handle: func(*http.Request, Params) (any, error) {
		during()
		return map[string]any{}, nil
	}})
	return rt
}

func cursorOf(t *testing.T, rt *Router, path string) (string, bool) {
	t.Helper()
	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", path, nil)
	r.Header.Set("Authorization", "Bearer x")
	rt.ServeHTTP(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("%s: status %d: %s", path, w.Code, w.Body.String())
	}
	values := w.Header().Values(CursorHeader)
	if len(values) > 1 {
		t.Fatalf("%s: %d cursors", path, len(values))
	}
	if len(values) == 0 {
		return "", false
	}
	return values[0], true
}

func TestAnAnswerCarriesTheCursorHeardWhenTheRequestArrived(t *testing.T) {
	cursor := "0123456789abcdef0123456789abcdef"
	rt := cursorRouter(&cursor, func() { cursor = "fedcba9876543210fedcba9876543210" })
	got, ok := cursorOf(t, rt, Prefix+"agent/things")
	if !ok || got != "0123456789abcdef0123456789abcdef" {
		t.Errorf("cursor %q (%v), want the one heard before the handler ran", got, ok)
	}
}

func TestAnAnswerCarriesNoCursorWhenNoneWasHeard(t *testing.T) {
	cursor := ""
	rt := cursorRouter(&cursor, func() {})
	if got, ok := cursorOf(t, rt, Prefix+"agent/things"); ok {
		t.Errorf("cursor %q, want none", got)
	}
	rt.Cursor = nil
	if got, ok := cursorOf(t, rt, Prefix+"agent/things"); ok {
		t.Errorf("cursor %q with no Cursor, want none", got)
	}
}

func TestAForwardedAnswerKeepsItsOwnCursor(t *testing.T) {
	cursor := "0123456789abcdef0123456789abcdef"
	rt := cursorRouter(&cursor, func() {})
	if got, _ := cursorOf(t, rt, Prefix+"agent/other"); got != "python" {
		t.Errorf("cursor %q, want the forward's own", got)
	}
}
