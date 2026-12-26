package main

import (
	"context"
	"testing"
)

// Archive for a session that still runs and for a recorded shell (#11802,
// internal/fleet/archive_ask.go and shell.go).

type askedSession struct {
	*filesAPI
	path string
}

// askArchive asks to archive the session, which runs, when it ends.
func askArchive(t *testing.T) *askedSession {
	t.Helper()
	f := newFilesAPI(t)
	a := &askedSession{f, filesBase + "/machines/" + machineID + "/sessions/" + f.session + "/archived"}
	got := f.do("PUT", a.path, `{"archived": true, "when_ended": true}`, cookie(f.cookie))
	expect(t, got.status, 200)
	expect(t, []any{got.body["archived"], got.body["archived_at"], got.body["push"]}, []any{false, nil, nil})
	expect(t, a.asked(), got.body["archive_asked_at"])
	expect(t, got.body["archive_asked_at"] != nil, true)
	return a
}

func (a *askedSession) host() map[string]any {
	a.t.Helper()
	got := a.do("GET", filesBase+"/sessions/"+a.session+"/touches", "", cookie(a.cookie))
	expect(a.t, got.status, 200)
	return onlyHost(a.t, got.body)
}

// asked is since when the session's page says that an archive waits for its end.
func (a *askedSession) asked() any { a.t.Helper(); return a.host()["archive_asked_at"] }

func (a *askedSession) send(body string) {
	a.t.Helper()
	expect(a.t, a.rotator("PUT", onMachine+a.session, body).status, 200)
}

func TestARunningSessionIsArchivedWhenItEnds(t *testing.T) {
	a := askArchive(t)
	since := a.asked()
	// Its next live sends keep the ask, and asking again keeps its time.
	a.send(sessionBody())
	expect(t, a.do("PUT", a.path, `{"archived": true, "when_ended": true}`, cookie(a.cookie)).body["archive_asked_at"], since)
	expect(t, a.asked(), since)
	// A plain archive is still refused.
	expect(t, a.do("PUT", a.path, `{"archived": true}`, cookie(a.cookie)).body["reason"], "session-live")

	a.send(endedBody)
	host := a.host()
	expect(t, []any{host["live"], host["archived_at"] != nil, host["archive_asked_at"]}, []any{false, true, nil})
	expect(t, a.count(`SELECT count(*) FROM fleet_session_hosts WHERE archived_by = $1`, alice), 1)
	// Its unsent files are asked for once, as an archive does.
	push := a.pushAsks("")
	expect(t, len(push), 1)
	a.send(endedBody)
	expect(t, a.pushAsks(""), push)

	// Opened again, it is another process: back in use, and its next end archives nothing.
	a.send(sessionBody("pid", 777))
	host = a.host()
	expect(t, []any{host["live"], host["archived_at"], host["archive_asked_at"]}, []any{true, nil, nil})
	a.send(endedBody)
	expect(t, a.host()["archived_at"], nil)
}

func TestAnAskToArchiveIsTakenBack(t *testing.T) {
	a := askArchive(t)
	bob := signIn(a.api, "user:https://idp.example#bob")
	expect(t, a.do("PUT", a.path, `{"archived": false}`, cookie(bob)).status, 404)
	expect(t, a.asked() != nil, true)
	expect(t, a.do("PUT", a.path, `{"archived": false}`, cookie(a.cookie)).body["archive_asked_at"], nil)
	expect(t, a.asked(), nil)
	a.send(endedBody)
	expect(t, a.host()["archived_at"], nil)

	// On a session that ended, the ask is an archive.
	got := a.do("PUT", a.path, `{"archived": true, "when_ended": true}`, cookie(a.cookie))
	expect(t, []any{got.body["archived"], got.body["archive_asked_at"]}, []any{true, nil})
}

func TestAnAskToArchiveOutlivesAMachineThatWasAway(t *testing.T) {
	a := askArchive(t)
	since := a.asked()
	a.sql(`UPDATE fleet_session_hosts SET last_seen = now() - interval '31 minutes'`)
	if _, err := a.retention().Sweep(context.Background()); err != nil {
		t.Fatal(err)
	}
	expect(t, a.host()["archived_at"] != nil, true)
	expect(t, len(a.pushAsks("")), 0)
	// The machine sends it as ended: its files are asked for, once.
	a.send(endedBody)
	push := a.pushAsks("")
	expect(t, len(push), 1)
	a.send(endedBody)
	expect(t, a.pushAsks(""), push)
	// The same process again: the machine was only away.
	a.send(sessionBody())
	expect(t, []any{a.host()["archived_at"], a.asked()}, []any{nil, since})
	a.send(endedBody)
	expect(t, a.host()["archived_at"] != nil, true)
}

func TestAShellIsArchived(t *testing.T) {
	s := newShells(t)
	ended := func() string {
		id := s.openShell()
		expect(t, s.start(id).status, 200)
		expect(t, s.record(id, "offset", 0, "text", castHead, "end", map[string]any{"exit_code": 0, "reason": "exited"}).status, 200)
		return id
	}
	first, second, running := ended(), ended(), s.openShell()
	mark := func(id, who, body string) answer { return s.person("PUT", "/shells/"+id+"/archived", who, body) }
	list := func(query string) []any {
		t.Helper()
		got := s.person("GET", "/shells"+query, s.cookie, "")
		expect(t, got.status, 200)
		ids := []any{}
		for _, row := range got.body["shells"].([]any) {
			ids = append(ids, row.(map[string]any)["id"])
		}
		counts := got.body["counts"].(map[string]any)
		return append(ids, counts["open"], counts["archived"])
	}

	expect(t, mark(running, s.cookie, `{"archived": true}`).body["reason"], "shell-running")
	expect(t, mark(first, s.person0(bob), `{"archived": true}`).body["reason"], "unknown-shell")
	expect(t, mark(first, s.cookie, `{}`).status, 422)
	got := mark(first, s.cookie, `{"archived": true}`)
	expect(t, []any{got.status, got.body["state"], got.body["archived_at"] != nil}, []any{200, "ended", true})
	// Archived again: the same time, and nothing new is told.
	expect(t, mark(first, s.cookie, `{"archived": true}`).body["archived_at"], got.body["archived_at"])
	expect(t, []any{s.events(first), s.audits("fleet.shell-archive")}, []any{"opened started ended archived", 1})

	expect(t, list("?archived=false"), []any{running, second, 2.0, 1.0})
	expect(t, list("?archived=true"), []any{first, 2.0, 1.0})
	expect(t, list(""), []any{running, second, first, 2.0, 1.0})
	expect(t, s.person("GET", "/shells?archived=maybe", s.cookie, "").status, 422)
	// It keeps its recording.
	_, body, _ := s.recording(first, s.cookie, "")
	expect(t, body, castHead)

	expect(t, mark(first, s.cookie, `{"archived": false}`).body["archived_at"], nil)
	expect(t, list("?archived=true"), []any{3.0, 0.0})
	expect(t, s.events(first), "opened started ended archived unarchived")

	// A lost shell whose recorder comes back runs again, which clears the mark.
	s.sql(`UPDATE fleet_shells SET end_reason = 'lost' WHERE id = $1`, second)
	expect(t, mark(second, s.cookie, `{"archived": true}`).status, 200)
	expect(t, s.record(second, "offset", len(castHead), "text", "[1,\"o\",\"a\"]\n").status, 200)
	one := s.person("GET", "/shells/"+second, s.cookie, "")
	expect(t, []any{one.body["state"], one.body["archived_at"]}, []any{"running", nil})
}
