package realtime

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/binary"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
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
	if x.anonymousReaderLive(context.Background()) || !x.topics[FleetSessionTopicPrefix+aliceSession] {
		t.Fatal("an unchanged allowance dropped the topic")
	}
	allowAnonymous(t, pool, `["write_token"]`, `"alice"`)
	if !x.anonymousReaderLive(context.Background()) || x.topics[FleetSessionTopicPrefix+aliceSession] {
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

// anonymousSocket opens an anonymous handshake on Path from origin. send writes a text frame;
// next reads the next frame's opcode and payload.
func anonymousSocket(t *testing.T, server *httptest.Server, origin string) (func(string), func() (byte, []byte)) {
	t.Helper()
	conn, err := net.Dial("tcp", strings.TrimPrefix(server.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	_, _ = conn.Write([]byte("GET " + Path + " HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
		"Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: " + base64.StdEncoding.EncodeToString([]byte("0123456789abcdef")) +
		"\r\nOrigin: " + origin + "\r\n\r\n"))
	read := bufio.NewReader(conn)
	res, err := http.ReadResponse(read, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("handshake: %d", res.StatusCode)
	}
	send := func(text string) {
		frame := []byte{0x81, 0x80 | byte(len(text)), 0, 0, 0, 0}
		_, _ = conn.Write(append(frame, text...))
	}
	next := func() (byte, []byte) {
		_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
		var head [2]byte
		if _, err := io.ReadFull(read, head[:]); err != nil {
			t.Fatalf("no frame: %v", err)
		}
		n := int(head[1] & 0x7f)
		if n == 126 {
			var ext [2]byte
			_, _ = io.ReadFull(read, ext[:])
			n = int(binary.BigEndian.Uint16(ext[:]))
		}
		payload := make([]byte, n)
		_, _ = io.ReadFull(read, payload)
		return head[0] & 0x0f, payload
	}
	return send, next
}

// When the stored principal changes, a socket that follows a fleet session topic closes with
// FleetAccessChanged, so the page reconnects and subscribes again as the new principal. A
// socket that follows none stays open and reads as the new principal.
func TestAnAnonymousSocketClosesWhenItsPrincipalChanges(t *testing.T) {
	pool := testdb.New(t)
	hub := bus.NewHub(pool, nil)
	t.Cleanup(hub.Close)
	gate := auth.NewGate(&auth.Resolver{Pool: pool}, auth.Observe, nil)
	env := func(name string) string {
		if name == "SCADBUDDY_PUBLIC_URL" {
			return "https://sb.example"
		}
		return ""
	}
	sock, err := New(context.Background(), hub, pool, http.NotFoundHandler(), env, gate)
	if err != nil {
		t.Fatal(err)
	}
	sock.FleetSessions = owners{aliceSession: "alice", bobSession: "bob"}
	hub.Start(5 * time.Second)
	server := httptest.NewServer(sock)
	t.Cleanup(server.Close)
	allowAnonymous(t, pool, `["anonymous"]`, `"alice"`)

	sendA, nextA := anonymousSocket(t, server, "https://sb.example")
	sendA(`{"type":"subscribe","topics":["` + FleetSessionTopicPrefix + aliceSession + `"]}`)
	if op, got := nextA(); op != 1 || !strings.Contains(string(got), `"type":"subscribed"`) {
		t.Fatalf("alice's session: %d %s", op, got)
	}
	sendB, nextB := anonymousSocket(t, server, "https://sb.example")
	sendB(`{"type":"subscribe","topics":["models"]}`)
	if op, got := nextB(); op != 1 || !strings.Contains(string(got), `"type":"subscribed"`) {
		t.Fatalf("models: %d %s", op, got)
	}

	allowAnonymous(t, pool, `["anonymous"]`, `"bob"`)
	bus.Publish(context.Background(), pool, "settings.changed", httpx.Field{Key: "section", Value: "connection"})
	for {
		op, got := nextA()
		if op == 1 {
			continue // a text frame sent before the close
		}
		if op != 8 || len(got) < 2 {
			t.Fatalf("want a close frame, got %d %q", op, got)
		}
		if code := int(binary.BigEndian.Uint16(got)); code != FleetAccessChanged || string(got[2:]) != "fleet access changed" {
			t.Fatalf("close %d %q", code, got[2:])
		}
		break
	}

	// The socket with no fleet session topic reads as bob once it heard the change, and stays.
	for deadline := time.Now().Add(10 * time.Second); ; {
		sendB(`{"type":"subscribe","topics":["` + FleetSessionTopicPrefix + bobSession + `"]}`)
		op, got := nextB()
		if op != 1 {
			t.Fatalf("the socket with no fleet session topic closed: %d %q", op, got)
		}
		if strings.Contains(string(got), `"type":"subscribed"`) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("never read as bob: %s", got)
		}
		time.Sleep(20 * time.Millisecond)
	}
	sendB(`{"type":"subscribe","topics":["` + FleetSessionTopicPrefix + aliceSession + `"]}`)
	if op, got := nextB(); op != 1 || !strings.Contains(string(got), `"type":"error"`) {
		t.Fatalf("alice's session after the change: %d %s", op, got)
	}
}
