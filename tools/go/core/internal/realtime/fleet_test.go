package realtime

import (
	"bufio"
	"context"
	"io"
	"net"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
)

const (
	aliceSession = "5b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c45"
	bobSession   = "6b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c46"
)

// owners is a FleetSessions that knows each session's person.
type owners map[string]string

func (o owners) SessionVisible(_ context.Context, session, principal string) bool {
	return principal != "" && o[session] == principal
}

func fleetSession(t *testing.T, who caller, fleet FleetSessions) *session {
	t.Helper()
	server, client := net.Pipe()
	t.Cleanup(func() { server.Close(); client.Close() })
	go func() { _, _ = io.Copy(io.Discard, client) }()
	c := &conn{net: server, rw: bufio.NewReadWriter(bufio.NewReader(server), bufio.NewWriter(server)),
		pong: make(chan struct{}, 1)}
	return &session{s: &Socket{Hub: bus.NewHub(nil, nil), FleetSessions: fleet}, c: c, who: who, reader: who.reader,
		topics: map[string]bool{}, knownTasks: map[string]bool{}}
}

func subscribe(t *testing.T, x *session, topic string) bool {
	t.Helper()
	if err := x.frame(context.Background(), message{text: `{"type":"subscribe","topics":["` + topic + `"]}`}); err != nil {
		t.Fatal(err)
	}
	return x.topics[topic]
}

// A person signed in themselves follows their own fleet session's topic and no other; a
// token's socket, a device's and a socket without the area follow none.
func TestAFleetSessionTopicIsItsPersonsOnly(t *testing.T) {
	o := owners{aliceSession: "alice", bobSession: "bob"}
	alice := caller{principal: "alice", viewer: "alice", reader: "alice"}
	if !subscribe(t, fleetSession(t, alice, o), FleetSessionTopicPrefix+aliceSession) {
		t.Fatal("alice cannot follow her session")
	}
	if subscribe(t, fleetSession(t, alice, o), FleetSessionTopicPrefix+bobSession) {
		t.Fatal("alice follows bob's session")
	}
	if subscribe(t, fleetSession(t, caller{viewer: "alice"}, o), FleetSessionTopicPrefix+aliceSession) {
		t.Fatal("a token's socket follows a fleet session")
	}
	if subscribe(t, fleetSession(t, caller{device: ownID, reader: "alice"}, o), FleetSessionTopicPrefix+aliceSession) {
		t.Fatal("a device follows a fleet session")
	}
	if subscribe(t, fleetSession(t, alice, nil), FleetSessionTopicPrefix+aliceSession) {
		t.Fatal("a fleet session is followed without the area")
	}
	if subscribe(t, fleetSession(t, alice, o), FleetSessionTopicPrefix+"not-a-uuid") {
		t.Fatal("a malformed fleet topic is followed")
	}
}

// The event is news for its own topics, and its frame carries its fields.
func TestAFleetSessionEventIsNewsForItsTopic(t *testing.T) {
	e, err := bus.Decode(`{"id":"0123456789abcdef0123456789abcdef","at":"2026-12-01T00:00:00Z","kind":"fleet.session_files",` +
		`"session_id":"` + aliceSession + `","path":"transcript.jsonl","generation":0,"uploaded_bytes":16,` +
		`"topics":["fleet:session:` + aliceSession + `"]}`)
	if err != nil {
		t.Fatal(err)
	}
	topics := topicsOf(e)
	if len(topics) != 1 || topics[0] != FleetSessionTopicPrefix+aliceSession {
		t.Fatalf("topics %v", topics)
	}
	frame := frameOf(e, topics)
	if !strings.Contains(frame, `"path":"transcript.jsonl"`) || !strings.Contains(frame, `"uploaded_bytes":16`) {
		t.Fatalf("frame %s", frame)
	}
}
