package crud

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

type downResolver struct{}

func (downResolver) Resolve(context.Context, string) *auth.Service { return nil }

func (downResolver) Lookup(context.Context, string) (*auth.Service, error) {
	return nil, context.DeadlineExceeded
}

type deadResolver struct{}

func (deadResolver) Resolve(context.Context, string) *auth.Service { return nil }

func (deadResolver) Lookup(context.Context, string) (*auth.Service, error) { return nil, nil }

func lookupStatus(t *testing.T, resolver Resolver) (int, map[string]any, http.Header) {
	t.Helper()
	rt := &Router{Resolver: resolver, Next: http.NotFoundHandler()}
	rt.Add("agent", Route{Method: "GET", Path: "/things", Handle: func(*http.Request, Params) (any, error) {
		return nil, errors.New("the handler ran")
	}})
	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", Prefix+"agent/things", nil)
	r.Header.Set("Authorization", "Bearer x")
	rt.ServeHTTP(w, r)
	var body map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &body)
	return w.Code, body, w.Header()
}

// A credential the database could not check is a 503 the caller tries again, never a 401
// that has it drop a live credential (#10433).
func TestACredentialThatCouldNotBeCheckedIs503(t *testing.T) {
	code, body, header := lookupStatus(t, downResolver{})
	if code != http.StatusServiceUnavailable || body["reason"] != "database-unavailable" {
		t.Fatalf("status %d, body %v", code, body)
	}
	if header.Get("Retry-After") == "" || header.Get("X-ScadBuddy-Crud") != "1" {
		t.Errorf("headers %v", header)
	}
	if code, body, _ := lookupStatus(t, deadResolver{}); code != http.StatusUnauthorized || body["reason"] != "no_credential" {
		t.Errorf("a credential that is not live: status %d, body %v", code, body)
	}
}
