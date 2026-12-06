package fleet

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
)

// bearerCaller resolves a bearer to the service it names, with that caller's own scope.
type bearerCaller struct{}

func (bearerCaller) Resolve(_ context.Context, authorization string) *auth.Service {
	caller := strings.TrimPrefix(authorization, "Bearer ")
	return &auth.Service{Caller: caller, Scopes: []string{"crud." + caller}}
}

// postMessage posts body to caller's route path, through the CRUD guard, over a pool whose
// database is out of reach, and answers the status and the problem's reason. A body that
// passes the size and text checks is a 503 (database-unavailable); a body over
// messageBodyMax is a 413; a text over textMax a 422 (text-too-long).
func postMessage(t *testing.T, caller, path, body string) (int, string) {
	t.Helper()
	pool, err := pgxpool.New(t.Context(), "postgres://fleet@127.0.0.1:1/fleet?connect_timeout=1")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	router := &crud.Router{Resolver: bearerCaller{}, Next: http.NotFoundHandler()}
	router.Add(Caller, Routes(pool)...)
	router.Add(VirtualCaller, VirtualRoutes(pool)...)
	r := httptest.NewRequest(http.MethodPost, crud.Prefix+caller+path, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+caller)
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	router.ServeHTTP(w, r)
	var p struct {
		Reason string `json:"reason"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &p)
	return w.Code, p.Reason
}

// A text of textMax bytes fits the body however a client escapes it, so its length is
// judged on the decoded text (422), never on the escaped bytes (413).
func TestAMessageTextIsMeasuredDecoded(t *testing.T) {
	// The body cap is core's memory bound for one send: it stays within 33 MiB.
	if messageBodyMax > 33<<20 {
		t.Fatalf("messageBodyMax is %d bytes, over 33 MiB", messageBodyMax)
	}
	for _, c := range []struct{ name, caller, path, head string }{
		{"a send", Caller, "/messages", `{"from": "00000000-0000-4000-8000-000000000001", "agent": "0123abcd", "text": "`},
		{"a virtual send", VirtualCaller, "/virtual-messages", `{"sender": "rotator", "agent": "0123abcd", "text": "`},
	} {
		t.Run(c.name, func(t *testing.T) {
			// A control byte is the longest escape: 6 bytes in the body for 1 of text.
			text := func(n int) string { return c.head + "x" + strings.Repeat(`\u0001`, n-1) + `"}` }
			if status, reason := postMessage(t, c.caller, c.path, text(textMax)); status != http.StatusServiceUnavailable {
				t.Fatalf("a text of textMax control bytes: status %d (%s), want 503", status, reason)
			}
			if status, reason := postMessage(t, c.caller, c.path, text(textMax+1)); status != http.StatusUnprocessableEntity || reason != "text-too-long" {
				t.Fatalf("a text of textMax+1 control bytes: status %d (%s), want 422 text-too-long", status, reason)
			}
			if status, _ := postMessage(t, c.caller, c.path, c.head+strings.Repeat("x", messageBodyMax)+`"}`); status != http.StatusRequestEntityTooLarge {
				t.Fatalf("a body over messageBodyMax: status %d, want 413", status)
			}
		})
	}
}
