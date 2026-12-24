package main

import (
	"strings"
	"testing"
)

// A session's summary (#8613, internal/fleet/summary.go): the session sets it through fleet
// chat, the person who owns the session edits or clears it, and every session read carries it.

const summaryPath = "/api/v1/fleet/sessions/"

type summaryAPI struct {
	*api
	fleetToken, machineToken, cookie, session string
}

func newSummaryAPI(t *testing.T) *summaryAPI {
	t.Helper()
	a := newAPI(t, "fleet")
	s := &summaryAPI{api: a, session: uuid()}
	s.fleetToken = a.credential("fleet", "crud.fleet")
	s.machineToken, _ = accessToken(a, "fleet")
	s.cookie = signIn(a, alice)
	expect(t, a.do("PUT", rotatorBase+"/machines/"+machineID, machineBody(), bearer(s.machineToken)).status, 200)
	expect(t, a.do("PUT", rotatorBase+onMachine+s.session, sessionBody(), bearer(s.machineToken)).status, 200)
	return s
}

func (s *summaryAPI) bySession(session, text string) answer {
	s.t.Helper()
	return s.do("PUT", fleetBase+"/sessions/"+session+"/summary", object("text", text), bearer(s.fleetToken))
}

func (s *summaryAPI) byPerson(cookieValue, session, text string) answer {
	s.t.Helper()
	return s.do("PUT", summaryPath+session+"/summary", object("text", text), cookie(cookieValue))
}

// summaryOf is the session's summary in the fleet's session read, nil when it has none.
func (s *summaryAPI) summaryOf() any {
	s.t.Helper()
	got := s.do("GET", fleetBase+"/sessions/"+s.session, "", bearer(s.fleetToken))
	expect(s.t, got.status, 200)
	return got.body["summary"]
}

func TestASessionSetsItsOwnSummary(t *testing.T) {
	s := newSummaryAPI(t)
	expect(t, s.summaryOf(), nil)

	got := s.bySession(s.session, "  Fixing the AMS mapping.\nThen the tests.  ")
	expect(t, got.status, 200)
	expect(t, got.body["summary"], "Fixing the AMS mapping.\nThen the tests.")
	if got.body["summary_updated_at"] == nil {
		t.Fatalf("no summary_updated_at: %s", got.raw)
	}
	expect(t, s.summaryOf(), "Fixing the AMS mapping.\nThen the tests.")
	// Each listing carries it, live or not.
	for _, path := range []string{"/sessions", "/sessions?live=true"} {
		list := s.do("GET", fleetBase+path, "", bearer(s.fleetToken))
		first := list.body["sessions"].([]any)[0].(map[string]any)
		expect(t, first["summary"], "Fixing the AMS mapping.\nThen the tests.")
	}
	// fleetd's session PUT keeps it.
	expect(t, s.do("PUT", rotatorBase+onMachine+s.session, sessionBody(), bearer(s.machineToken)).status, 200)
	expect(t, s.summaryOf(), "Fixing the AMS mapping.\nThen the tests.")
	expect(t, s.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.summary' AND principal_kind = 'service'`), 1)

	// An empty or blank text clears it.
	got = s.bySession(s.session, "   ")
	expect(t, got.status, 200)
	expect(t, got.body["summary"], nil)
	expect(t, s.summaryOf(), nil)
}

func TestASummaryIsBoundedPlainText(t *testing.T) {
	s := newSummaryAPI(t)
	expect(t, s.bySession(s.session, strings.Repeat("é", 500)).status, 200)
	// Trimmed first, so blanks around 500 characters pass.
	expect(t, s.bySession(s.session, "  "+strings.Repeat("a", 500)+"\n").status, 200)
	for name, text := range map[string]string{
		"too long": strings.Repeat("a", 501),
		"a tab":    "one\ttwo",
		"a CR":     "one\r\ntwo",
		"an ESC":   "red \x1b[31m",
		"a NUL":    "a\x00b",
		"a C1":     "a\u0085b",
		"DEL":      "a\x7fb",
	} {
		got := s.bySession(s.session, text)
		if got.status != 422 {
			t.Errorf("%s: %d %s", name, got.status, got.raw)
		}
		if got = s.byPerson(s.cookie, s.session, text); got.status != 422 {
			t.Errorf("%s, by the person: %d %s", name, got.status, got.raw)
		}
	}
	expect(t, s.summaryOf(), strings.Repeat("a", 500))
	expect(t, s.do("PUT", fleetBase+"/sessions/"+s.session+"/summary", `{}`, bearer(s.fleetToken)).status, 422)
	expect(t, s.do("PUT", fleetBase+"/sessions/not-a-uuid/summary", object("text", "x"), bearer(s.fleetToken)).status, 422)
	got := s.bySession(uuid(), "a session the registry never saw")
	expect(t, got.status, 404)
	expect(t, got.body["reason"], "unknown-session")
}

// The trim is Go's unicode.IsSpace: U+0085 at an edge is trimmed, not refused as a C1 control,
// and U+FEFF is no space, so it is kept and counted. The frontend's trimSummary
// (frontend/src/api/fleet.ts) trims the same set.
func TestASummaryTrimsGoSpaceOnly(t *testing.T) {
	s := newSummaryAPI(t)
	a500 := strings.Repeat("a", 500)
	got := s.byPerson(s.cookie, s.session, "\u0085"+a500+"\u0085")
	expect(t, got.status, 200)
	expect(t, got.body["summary"], a500)

	kept := "\ufeff" + strings.Repeat("a", 499)
	got = s.byPerson(s.cookie, s.session, kept+"\u0085")
	expect(t, got.status, 200)
	expect(t, got.body["summary"], kept)
	expect(t, s.summaryOf(), kept)

	if got = s.byPerson(s.cookie, s.session, "\ufeff"+a500); got.status != 422 {
		t.Errorf("U+FEFF and 500 characters: %d %s", got.status, got.raw)
	}
	expect(t, s.summaryOf(), kept)
}

func TestThePersonWhoOwnsTheSessionEditsItsSummary(t *testing.T) {
	s := newSummaryAPI(t)
	got := s.byPerson(s.cookie, s.session, "Reviewing #8613.")
	expect(t, got.status, 200)
	expect(t, got.body["summary"], "Reviewing #8613.")
	expect(t, s.summaryOf(), "Reviewing #8613.")
	expect(t, s.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.summary' AND principal_kind = 'person'
		AND principal_id = $1`, alice), 1)

	// Another person: as if there were no such session.
	bob := signIn(s.api, "user:https://idp.example#bob")
	got = s.byPerson(bob, s.session, "mine now")
	expect(t, got.status, 404)
	expect(t, got.body["reason"], "unknown-session")
	// No token, not even the machine's own, edits it as a person.
	for name, token := range map[string]string{"the machine's fleet token": s.machineToken, "the fleet service": s.fleetToken} {
		if got := s.do("PUT", summaryPath+s.session+"/summary", object("text", "x"), bearer(token)); got.status != 403 {
			t.Errorf("%s: %d %s", name, got.status, got.raw)
		}
	}
	expect(t, s.summaryOf(), "Reviewing #8613.")

	got = s.byPerson(s.cookie, s.session, "")
	expect(t, got.status, 200)
	expect(t, got.body["summary"], nil)
	expect(t, s.summaryOf(), nil)
}

// fleetd never sets a summary: its caller reaches no summary route, and a session PUT
// carries no summary field.
func TestFleetdSetsNoSummary(t *testing.T) {
	s := newSummaryAPI(t)
	worker := s.credential("fleet-rotator", "crud.fleet-rotator")
	for name, token := range map[string]string{"a fleet token": s.machineToken, "the in-cluster worker": worker} {
		got := s.do("PUT", fleetBase+"/sessions/"+s.session+"/summary", object("text", "x"), bearer(token))
		if got.status != 403 {
			t.Errorf("%s: %d %s", name, got.status, got.raw)
		}
	}
	got := s.do("PUT", rotatorBase+onMachine+s.session, sessionBody("summary", "invented"), bearer(s.machineToken))
	expect(t, got.status, 422)
	expect(t, s.summaryOf(), nil)
}
