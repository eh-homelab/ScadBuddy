package main

import (
	"context"
	"testing"
)

// The sweep archives a session a day after it ended (#11820, internal/fleet/auto_archive.go).

type endedLong struct{ *askedSession }

// endedDayAgo is a session that ended with its last live send 25 hours ago.
func endedDayAgo(t *testing.T) *endedLong {
	t.Helper()
	f := newFilesAPI(t)
	e := &endedLong{&askedSession{f, filesBase + "/machines/" + machineID + "/sessions/" + f.session + "/archived"}}
	e.send(endedBody)
	e.age("25 hours")
	return e
}

func (e *endedLong) age(ago string) {
	e.t.Helper()
	e.sql(`UPDATE fleet_session_hosts SET last_seen = now() - $1::interval, updated_at = now() - $1::interval WHERE session_id = $2`,
		ago, e.session)
}

// sweep runs the sweep and answers how many sessions it archived.
func (e *endedLong) sweep() int64 {
	e.t.Helper()
	got, err := e.retention().Sweep(context.Background())
	if err != nil {
		e.t.Fatal(err)
	}
	return got.Archived
}

// counted has the machine tell its counts now, with these of the session.
func (e *endedLong) counted(files, unsent, held int) {
	e.t.Helper()
	got := e.rotator("PUT", unsentPath, mustJSON(map[string]any{"done": true,
		"sessions": []any{map[string]any{"session_id": e.session, "files": files, "unsent": unsent, "held": held}}}))
	expect(e.t, got.status, 200)
}

func TestTheSweepArchivesASessionADayAfterItEnded(t *testing.T) {
	e := endedDayAgo(t)
	e.age("23 hours")
	expect(t, e.sweep(), int64(0))
	expect(t, e.host()["archived_at"], nil)
	e.age("25 hours")
	expect(t, e.sweep(), int64(1))
	expect(t, e.host()["archived_at"] != nil, true)
	expect(t, e.count(`SELECT count(*) FROM fleet_session_hosts WHERE archived_by = 'fleet'`), 1)
	// Its machine never told its counts, so it is asked for the files, once.
	push := e.pushAsks("")
	expect(t, len(push), 1)
	expect(t, e.sweep(), int64(0))
	e.send(endedBody)
	expect(t, e.pushAsks(""), push)

	// Running again, it is back in use, and archived again only a day after its next end.
	e.send(sessionBody())
	expect(t, []any{e.host()["archived_at"], len(e.pushAsks(""))}, []any{nil, 0})
	e.age("29 minutes")
	expect(t, e.sweep(), int64(0))
	e.send(endedBody)
	expect(t, e.sweep(), int64(0))
	e.age("25 hours")
	expect(t, e.sweep(), int64(1))
}

func TestAnUnarchivedSessionStaysOutUntilItRunsAgain(t *testing.T) {
	e := endedDayAgo(t)
	expect(t, e.sweep(), int64(1))
	expect(t, e.do("PUT", e.path, `{"archived": false}`, cookie(e.cookie)).body["archived"], false)
	e.age("25 hours")
	expect(t, e.sweep(), int64(0))
	// The machine's scan sends the ended session again: still out.
	e.send(endedBody)
	e.age("25 hours")
	expect(t, e.sweep(), int64(0))
	// An archive by hand still works, and its unarchive keeps it out as well.
	expect(t, e.do("PUT", e.path, `{"archived": true}`, cookie(e.cookie)).body["archived"], true)
	expect(t, e.do("PUT", e.path, `{"archived": false}`, cookie(e.cookie)).body["archived"], false)
	expect(t, e.sweep(), int64(0))

	e.send(sessionBody())
	e.send(endedBody)
	e.age("25 hours")
	expect(t, e.sweep(), int64(1))
}

func TestTheSweepAsksOnlyForFilesThatCoreMayLack(t *testing.T) {
	for _, c := range []struct {
		name    string
		prepare func(*endedLong)
		asks    int
	}{
		{"every file is in the blob store", func(e *endedLong) { e.counted(3, 0, 0) }, 0},
		{"a file waits on the machine", func(e *endedLong) { e.counted(3, 2, 1) }, 1},
		{"the machine cannot send what is left", func(e *endedLong) { e.counted(3, 1, 1) }, 0},
		{"the counts are older than the session's last change", func(e *endedLong) {
			e.counted(3, 0, 0)
			e.sql(`UPDATE fleet_unsent_counts SET counted_at = now() - interval '26 hours'`)
		}, 1},
		{"the retention deleted its uploads", func(e *endedLong) {
			e.sql(`INSERT INTO fleet_swept_sessions (session_id) VALUES ($1)`, e.session)
		}, 0},
		{"a refresh was answered before", func(e *endedLong) {
			e.counted(3, 2, 0)
			e.sql(`INSERT INTO fleet_archive_pushes (session_id, machine_id, answered_at, files, unsent)
				VALUES ($1, $2, now(), 1, 0)`, e.session, machineID)
		}, 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := endedDayAgo(t)
			c.prepare(e)
			expect(t, e.sweep(), int64(1))
			expect(t, len(e.pushAsks("")), c.asks)
		})
	}
}

// An ended send of a session archived with no ask before it asks for nothing: only an ask that
// the sweep kept while the machine was away does (askMissedPush).
func TestAnEndedSendOfAnArchivedSessionAsksForNothing(t *testing.T) {
	e := endedDayAgo(t)
	e.counted(1, 0, 0)
	expect(t, e.sweep(), int64(1))
	e.send(endedBody)
	expect(t, len(e.pushAsks("")), 0)
}
