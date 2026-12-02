package realtime

import (
	"context"
	"net/http/httptest"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// The person routes' `anonymous` entry (#9453) lets an anonymous socket from ScadBuddy's own
// origin follow the stored principal's fleet sessions, and turning it off ends that at the
// next settings change.

func allowAnonymous(t *testing.T, pool *pgxpool.Pool, also, as string) {
	t.Helper()
	for name, value := range map[string]string{"person_routes_also_allow": also, "person_routes_anonymous_as": as} {
		if _, err := pool.Exec(context.Background(), `INSERT INTO settings (name, value) VALUES ($1, $2::jsonb)
			ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, name, value); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAnAnonymousSocketReadsTheStoredPrincipalsSessionsFromItsOwnOriginOnly(t *testing.T) {
	pool := testdb.New(t)
	s := &Socket{Pool: pool, PublicURL: "https://sb.example",
		Gate: auth.NewGate(&auth.Resolver{Pool: pool}, auth.Observe, nil)}
	handshake := func(origin string) (string, bool) {
		r := httptest.NewRequest("GET", Path, nil)
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		return s.anonymousReader(r, auth.Caller{Kind: auth.KindAnonymous})
	}

	// Off: the socket reads no one's sessions.
	if reader, _ := handshake("https://sb.example"); reader != "" {
		t.Fatalf("off: %q", reader)
	}
	allowAnonymous(t, pool, `["anonymous"]`, `"alice"`)
	if reader, ok := handshake("https://sb.example"); reader != "alice" || !ok {
		t.Fatalf("own origin: %q %v", reader, ok)
	}
	// Another site's page, a loopback page while the public URL is not loopback, or a
	// handshake with no Origin, gets nothing.
	for _, origin := range []string{"https://evil.example", "", "http://localhost:5173", "http://127.0.0.1",
		"http://[::1]:8080", "https://sb.example:8443"} {
		if reader, ok := handshake(origin); reader != "" || ok {
			t.Fatalf("origin %q: %q %v", origin, reader, ok)
		}
	}
	// An explicit SCADBUDDY_ALLOWED_ORIGINS entry is ScadBuddy's own.
	s.AllowedOrigins = []string{"https://lan.sb.example"}
	if reader, ok := handshake("https://lan.sb.example"); reader != "alice" || !ok {
		t.Fatalf("allowed origin: %q %v", reader, ok)
	}
	s.AllowedOrigins = nil
	// A loopback origin passes only when it is the public URL's, port included.
	s.PublicURL = "http://localhost:8000"
	if reader, ok := handshake("http://localhost:8000"); reader != "alice" || !ok {
		t.Fatalf("loopback public URL: %q %v", reader, ok)
	}
	if _, ok := handshake("http://localhost:5173"); ok {
		t.Fatal("another loopback port passed")
	}
	s.PublicURL = "https://sb.example"
	// A signed-in or token caller never takes the stored principal.
	r := httptest.NewRequest("GET", Path, nil)
	r.Header.Set("Origin", "https://sb.example")
	if _, ok := s.anonymousReader(r, auth.Caller{Kind: auth.KindToken, Principal: "bob", TokenScope: "read"}); ok {
		t.Fatal("a token took the anonymous reader")
	}

	// Followed while on; a settings change that turns it off drops the topic and refuses it.
	o := owners{aliceSession: "alice", bobSession: "bob"}
	x := fleetSession(t, caller{reader: "alice", anonymousReader: true}, o)
	x.s.Gate = s.Gate
	if !subscribe(t, x, FleetSessionTopicPrefix+aliceSession) {
		t.Fatal("the anonymous socket cannot follow alice's session")
	}
	if subscribe(t, x, FleetSessionTopicPrefix+bobSession) {
		t.Fatal("the anonymous socket follows bob's session")
	}
	x.anonymousReaderLive(context.Background())
	if !x.topics[FleetSessionTopicPrefix+aliceSession] {
		t.Fatal("an unchanged allowance dropped the topic")
	}
	allowAnonymous(t, pool, `["write_token"]`, `"alice"`)
	x.anonymousReaderLive(context.Background())
	if x.topics[FleetSessionTopicPrefix+aliceSession] {
		t.Fatal("turning the allowance off kept the topic")
	}
	if subscribe(t, x, FleetSessionTopicPrefix+aliceSession) {
		t.Fatal("the socket follows a fleet session with the allowance off")
	}
	// A socket signed in themselves is not read again.
	y := fleetSession(t, caller{principal: "alice", viewer: "alice", reader: "alice"}, o)
	y.s.Gate = s.Gate
	y.anonymousReaderLive(context.Background())
	if !subscribe(t, y, FleetSessionTopicPrefix+aliceSession) {
		t.Fatal("a person's socket lost their session")
	}
}
