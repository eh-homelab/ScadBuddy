package realtime

import (
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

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
	if who.viewer != person || who.principal != person || who.session != "" || who.person() != person {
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
