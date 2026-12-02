package realtime

import (
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

const authVectors = "../../../../../backend/tests/fixtures/auth-vectors.json"

// frontDoorSocket is a front-door caller's socket for principal, its header the vectors' live
// JWT (owner@example.com), checked under the settings settings answers.
func frontDoorSocket(t *testing.T, principal string, settings func() auth.FrontDoorSettings) *session {
	t.Helper()
	raw, err := os.ReadFile(authVectors)
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		FrontDoor struct {
			JWKS json.RawMessage `json:"jwks"`
			Live string          `json:"live"`
		} `json:"front_door"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	door := &auth.FrontDoor{
		Settings: func(context.Context) (auth.FrontDoorSettings, error) { return settings(), nil },
		Fetch:    func(context.Context, string) ([]byte, error) { return doc.FrontDoor.JWKS, nil },
	}
	gate := &auth.Gate{Resolver: &auth.Resolver{FrontDoor: door}}
	return &session{s: &Socket{Gate: gate}, who: caller{principal: principal, viewer: principal,
		assertion: doc.FrontDoor.Live}}
}

// A front-door caller's socket (#9444) closes once its header no longer verifies as the same
// person under the settings as they are now: the front door turned off, or its email mapped
// to another principal. pump asks at each settings.changed and resync.
func TestAFrontDoorSocketEndsWhenTheSettingsNoLongerLetItIn(t *testing.T) {
	const alice, bob = "user:test#alice", "user:test#bob"
	s := auth.FrontDoorSettings{Enabled: true, Issuer: "scadbuddy.sso.example",
		Audience: "scadbuddy.sso.example", JWKSURL: "https://jwks.example/jwks.json",
		People: []string{"owner@example.com=" + alice}}
	x := frontDoorSocket(t, alice, func() auth.FrontDoorSettings { return s })
	ctx := context.Background()
	if !x.frontDoorLive(ctx) {
		t.Fatal("the socket's own person is refused")
	}
	s.People = []string{"owner@example.com=" + bob}
	if x.frontDoorLive(ctx) {
		t.Fatal("a socket mapped to another person stays")
	}
	s.People = []string{"owner@example.com=" + alice}
	s.Enabled = false
	if x.frontDoorLive(ctx) {
		t.Fatal("a socket stays with the front door off")
	}
	// Any other socket is never checked.
	if !(&session{who: caller{principal: alice, session: "ab"}}).frontDoorLive(ctx) {
		t.Fatal("a session's socket is checked as a front-door one")
	}
}

// A front-door caller's socket closes at its JWT's exp; any other socket's expire waits for
// the socket to end.
func TestAFrontDoorSocketEndsAtItsJWTsExp(t *testing.T) {
	c := auth.Caller{Kind: auth.KindPerson, Principal: "p", SessionKind: auth.SessionFrontDoor,
		Expires: time.Now().Add(20 * time.Millisecond)}
	x := &session{who: callerFor(c)}
	if got := x.expire(context.Background()); got != "signed out" {
		t.Fatalf("expire %q", got)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	login := &session{who: callerFor(auth.Caller{Kind: auth.KindPerson, Principal: "p", SessionKind: "login"})}
	if got := login.expire(ctx); got != "" {
		t.Fatalf("a login's socket expired: %q", got)
	}
}

// A front-door caller's socket (#9444) is its person's, as a login session's is: the viewer
// and the principal are the person. It has no session row, so no session id: no read of
// auth_sessions and no session revocation ends it, and the socket lives while the gate lets
// the JWT in.
func TestAFrontDoorSocketIsItsPersons(t *testing.T) {
	const person = "user:break-glass#break-glass"
	c := auth.Caller{Kind: auth.KindPerson, Principal: person, SessionKind: auth.SessionFrontDoor}
	if !c.SignedIn() {
		t.Fatal("a front-door caller is not signed in")
	}
	who := callerFor(c)
	if who.viewer != person || who.principal != person || who.reader != person || who.session != "" || who.person() != person {
		t.Fatalf("caller %+v", who)
	}
	login := callerFor(auth.Caller{Kind: auth.KindPerson, Principal: person, SessionKind: "login", SessionID: "ab"})
	if login.session != "ab" || login.principal != person {
		t.Fatalf("a login's caller %+v", login)
	}
	if anon := callerFor(auth.Caller{Kind: auth.KindAnonymous}); anon.principal != "" || anon.person() != "anonymous" {
		t.Fatalf("anonymous %+v", anon)
	}
}
