package fleet

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

// personContinue posts body to ContinuePublic's handler, with no pool and no starter, as a
// person signed in, and answers the status. A body that passes the size and text checks is a
// 503 (no starter); a body over continueBodyMax is a 413; a text over ContinueTextMax a 422.
func personContinue(t *testing.T, body string) int {
	t.Helper()
	routes := ContinuePublic(nil, nil)
	r := httptest.NewRequest(http.MethodPost, "/api/v1/fleet/continue", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r = r.WithContext(auth.WithCaller(r.Context(), auth.Caller{Kind: auth.KindPerson,
		Principal: "user:https://id.example#alice", SessionKind: "login"}))
	w := httptest.NewRecorder()
	routes[0].Handler.ServeHTTP(w, r)
	return w.Code
}

// jsonEscape is the JSON escape of the UTF-16 code units hex: jsonEscape("0001") is the six
// bytes backslash, u, 0, 0, 0, 1.
func jsonEscape(hex ...string) string { return `\u` + strings.Join(hex, `\u`) }

// A text of ContinueTextMax characters fits the body however a client escapes it, so its
// length is judged on the decoded characters (422), never on the escaped bytes (413).
func TestAContinueTextIsMeasuredDecoded(t *testing.T) {
	for _, c := range []struct{ name, escaped string }{
		{"a control character", jsonEscape("0001")},               // JSON.stringify's escape of U+0001
		{"a line separator", jsonEscape("2028")},                  // json.Encoder's escape of U+2028
		{"an escaped surrogate pair", jsonEscape("d83d", "de00")}, // an ASCII-only encoder's U+1F600
		{"a raw 4-byte character", "\U0001F600"},                  // U+1F600 as 4 UTF-8 bytes, no JSON escape
	} {
		t.Run(c.name, func(t *testing.T) {
			// The text starts with "x": a text of only U+2028 is refused as only space.
			text := func(n int) string { return `{"all": true, "text": "x` + strings.Repeat(c.escaped, n-1) + `"}` }
			if got := personContinue(t, text(ContinueTextMax)); got != http.StatusServiceUnavailable {
				t.Fatalf("a text of ContinueTextMax characters: status %d, want 503", got)
			}
			if got := personContinue(t, text(ContinueTextMax+1)); got != http.StatusUnprocessableEntity {
				t.Fatalf("a text of ContinueTextMax+1 characters: status %d, want 422", got)
			}
		})
	}
	if got := personContinue(t, `{"all": true, "text": "`+strings.Repeat("x", continueBodyMax)+`"}`); got != http.StatusRequestEntityTooLarge {
		t.Fatalf("a body over continueBodyMax: status %d, want 413", got)
	}
}
