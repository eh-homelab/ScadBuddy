package main

import (
	"context"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
	"github.com/jackc/pgx/v5"
)

// A read-only view of a session's tmux pane (#9904): a capture command on the tmux queue, gated
// exactly as a send.

func panePath(session string) string { return "/api/v1/fleet/sessions/" + session + "/tmux-capture" }

func (l *logins) paneCapture(cookie, session string) answer {
	l.t.Helper()
	return l.do("POST", panePath(session), object("machine_id", machineID), personCookie(cookie))
}

// runPaneCapture is fleetd: it lists the waiting command, claims it, and reports result with pane.
func (l *logins) runPaneCapture(result string, pane any, reason any) {
	l.t.Helper()
	list := l.rotator("GET", "/machines/"+machineID+"/commands", "", 200).body["commands"].([]any)
	if len(list) != 1 {
		l.t.Fatalf("waiting commands: %v", list)
	}
	id := list[0].(map[string]any)["id"].(string)
	claimed := l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/claim", "", 200)
	expect(l.t, []any{claimed.body["kind"], claimed.body["text"]}, []any{"capture", nil})
	l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/result",
		object("result", result, "text", pane, "reason", reason), 200)
}

func TestACaptureIsGatedAsASend(t *testing.T) {
	l := newLogins(t)
	s := uuid()
	l.inTmux(s)
	off := l.paneCapture(l.cookie, s)
	expect(t, []any{off.status, off.body["reason"]}, []any{409, "tmux-off"})
	l.settingOn("fleet_tmux_send")
	other := l.person(bob)
	expect(t, l.paneCapture(other, s).body["reason"], "tmux-not-allowed")
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)
	expect(t, l.paneCapture(l.cookie, s).status, 200)
	l.settingOn("fleet_tmux_any_person")
	expect(t, l.paneCapture(other, s).status, 200)

	plain := uuid()
	l.liveOn(plain)
	expect(t, l.paneCapture(l.cookie, plain).body["reason"], "not-in-tmux")
	expect(t, l.paneCapture(l.cookie, uuid()).status, 404)
}

func TestOnlyAPersonSignedInThemselvesCapturesByDefault(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	l.settingOn("fleet_tmux_any_person")
	s := uuid()
	l.inTmux(s)
	anonymousAs(l.api, `"`+alice+`"`)
	write, _ := accessToken(l.api, "write")
	for name, with := range map[string]func(*http.Request){
		"a write token":       bearer(write),
		"a delegated session": personCookie(l.delegated(alice)),
		"the machine's token": bearer(l.token),
		"the agent service":   bearer(l.api.token),
		"an anonymous caller": signedOut,
	} {
		got := l.do("POST", panePath(s), object("machine_id", machineID), with)
		if got.status != 401 && got.status != 403 {
			t.Errorf("%s captures: %d %s", name, got.status, got.raw)
		}
	}
	// The callers person_routes_also_allow names pass, as on a send.
	l.personAlso(`["write_token"]`)
	expect(t, l.do("POST", panePath(s), object("machine_id", machineID), bearer(write)).status, 200)
}

func TestACaptureRoundTripsAndItsTextIsGoneAfterTheRead(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	first := l.paneCapture(l.cookie, s)
	expect(t, []any{first.body["state"], first.body["pane"]}, []any{"waiting", nil})
	// A second read while one capture waits asks for no other.
	expect(t, l.paneCapture(l.cookie, s).body["state"], "waiting")
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE kind = 'capture'`), 1)
	expect(t, l.rotator("GET", "/machines/"+machineID+"/rescan", "", 200).body["commands"], 1.0)

	pane := "\x1b[1;32m> \x1b[0mrun the tests\n"
	l.runPaneCapture("done", pane, nil)
	got := l.paneCapture(l.cookie, s)
	expect(t, []any{got.status, got.body["state"], got.body["pane"]}, []any{200, "done", pane})
	// The read took the text: no row keeps it, and the next capture is already asked for.
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE text IS NOT NULL`), 0)
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE kind = 'capture'`), 1)
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE kind = 'capture' AND state = 'pending'`), 1)
	// No audit names a capture, and the Fleet page's list of commands leaves them out.
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action LIKE 'fleet.tmux%'`), 0)
	expect(t, len(l.do("GET", tmuxRead, "", personCookie(l.cookie)).body["commands"].([]any)), 0)
}

func TestACaptureThatFailedSaysWhy(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	l.paneCapture(l.cookie, s)
	l.runPaneCapture("failed", nil, "pane-gone")
	got := l.paneCapture(l.cookie, s)
	expect(t, []any{got.body["state"], got.body["reason"], got.body["pane"]}, []any{"failed", "pane-gone", nil})
}

func TestOnlyACaptureReportsAText(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	id := l.sendText(l.cookie, s, "hi").body["id"].(string)
	l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/claim", "", 200)
	l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/result", object("result", "done", "text", "pane"), 422)
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE text IS NOT NULL`), 0)
}

// A capture's text that no view read is gone at its expiry, row and all.
func TestAnExpiredCaptureIsDeleted(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	l.paneCapture(l.cookie, s)
	l.runPaneCapture("done", "secret on screen", nil)
	l.sql(`UPDATE fleet_machine_commands SET requested_at = now() - interval '6 minutes'`)
	cleared, err := (&fleet.TextExpiry{Pool: l.pool}).Activity(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, cleared, int64(1))
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)
}

func (l *logins) paneCaptureFrom(cookie, session, view string) answer {
	l.t.Helper()
	return l.do("POST", panePath(session), object("machine_id", machineID, "view_id", view), personCookie(cookie))
}

// answerCaptures is fleetd answering every waiting capture with pane, and says how many it answered.
func (l *logins) answerCaptures(pane string) int {
	l.t.Helper()
	list := l.rotator("GET", "/machines/"+machineID+"/commands", "", 200).body["commands"].([]any)
	for _, each := range list {
		id := each.(map[string]any)["id"].(string)
		l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/claim", "", 200)
		l.rotator("POST", "/machines/"+machineID+"/commands/"+id+"/result", object("result", "done", "text", pane), 200)
	}
	return len(list)
}

// #10356: two views of one pane by one person each take every frame they asked for; one view's
// read never takes the other's.
func TestTwoViewsOfOnePaneEachGetTheirOwnFrames(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	desk, phone := uuid(), uuid()
	expect(t, l.paneCaptureFrom(l.cookie, s, desk).body["state"], "waiting")
	expect(t, l.paneCaptureFrom(l.cookie, s, phone).body["state"], "waiting")
	// Each view asks for its own frame, and a read again asks for no other.
	expect(t, l.paneCaptureFrom(l.cookie, s, desk).body["state"], "waiting")
	expect(t, l.answerCaptures("frame one"), 2)
	for _, view := range []string{desk, phone} {
		got := l.paneCaptureFrom(l.cookie, s, view)
		expect(t, []any{got.body["state"], got.body["pane"]}, []any{"done", "frame one"})
	}
	// Each read took its own row and asked for the next frame: no text is kept.
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE text IS NOT NULL`), 0)
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE kind = 'capture' AND state = 'pending'`), 2)
	// A read with no view id is a view of its own.
	expect(t, l.paneCapture(l.cookie, s).body["state"], "waiting")
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE kind = 'capture' AND view_id IS NULL`), 1)
	expect(t, l.do("POST", panePath(s), object("machine_id", machineID, "view_id", "not-a-uuid"), personCookie(l.cookie)).status, 422)
}

// #10356: a full queue does not hide an answered capture: the read takes it and asks for no other.
func TestAFullQueueStillAnswersTheCaptureThatCame(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	l.paneCapture(l.cookie, s)
	l.runPaneCapture("done", "on screen", nil)
	for i := 0; i < 20; i++ {
		expect(t, l.sendText(l.cookie, s, "hi").status, 200)
	}
	got := l.paneCapture(l.cookie, s)
	expect(t, []any{got.status, got.body["state"], got.body["pane"]}, []any{200, "done", "on screen"})
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE kind = 'capture'`), 0)
	expect(t, l.paneCapture(l.cookie, s).body["state"], "waiting")
}

// #10356: the expiry counts a capture it deleted with no text, one that fleetd never answered.
func TestTheExpiryCountsAnUnansweredCapture(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	l.paneCapture(l.cookie, s)
	l.sql(`UPDATE fleet_machine_commands SET requested_at = now() - interval '6 minutes'`)
	cleared, err := (&fleet.TextExpiry{Pool: l.pool}).Activity(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, cleared, int64(1))
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands`), 0)
}

// #10500: reloads while fleetd is offline queue at most capturesInFlightMax captures of one pane
// for one person, so the person's sends still go in.
func TestReloadsWhileFleetdIsOfflineDoNotFillTheQueue(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	for i := 0; i < 25; i++ {
		expect(t, l.paneCaptureFrom(l.cookie, s, uuid()).body["state"], "waiting")
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE kind = 'capture'`), 4)
	expect(t, l.sendText(l.cookie, s, "hi").status, 200)
}

// #10500: a closed view's answered capture does not keep the pane's text: another view's read
// deletes it once it has waited closedViewAfter.
func TestAClosedViewsAnswerGoesWithTheNextRead(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	closed, open := uuid(), uuid()
	l.paneCaptureFrom(l.cookie, s, closed)
	l.paneCaptureFrom(l.cookie, s, open)
	expect(t, l.answerCaptures("on screen"), 2)
	// Fresh, the closed view's answer stays: its tab may read it yet.
	expect(t, l.paneCaptureFrom(l.cookie, s, open).body["state"], "done")
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE text IS NOT NULL`), 1)
	l.sql(`UPDATE fleet_machine_commands SET done_at = now() - interval '31 seconds' WHERE state = 'done'`)
	expect(t, l.paneCaptureFrom(l.cookie, s, open).body["state"], "waiting")
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE text IS NOT NULL`), 0)
}

// #10512: reads of one pane from many views at once queue no more than capturesInFlightMax
// captures: mayCommand's lock on the machine's row orders them.
func TestReadsAtOnceKeepTheCapturesInFlightCap(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	for i := 0; i < 3; i++ {
		l.paneCaptureFrom(l.cookie, s, uuid())
	}
	views := make([]string, 3)
	for i := range views {
		views[i] = uuid()
	}
	// The reads queue up behind this lock, which their first write of the commands waits on, and
	// go on together once it is let go: with nothing that orders them, each would count the same
	// three captures in flight and queue one. The lock and the wait below each take a connection
	// of their own: from the server's pool, at its default size of four on a four-CPU runner, they
	// left the reads too few to finish. The wait reads pg_stat_activity outside the lock's
	// transaction, which would keep its first snapshot of it.
	connect := func() *pgx.Conn {
		conn, err := pgx.Connect(t.Context(), l.pool.Config().ConnString())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.Close(context.Background()) })
		return conn
	}
	own, watch := connect(), connect()
	held, err := own.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer held.Rollback(context.Background())
	if _, err := held.Exec(t.Context(), `LOCK TABLE fleet_machine_commands IN SHARE ROW EXCLUSIVE MODE`); err != nil {
		t.Fatal(err)
	}
	waiting := func() int {
		var n int
		if err := watch.QueryRow(t.Context(), `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	statuses := make([]int, len(views))
	var wg sync.WaitGroup
	for i, view := range views {
		wg.Add(1)
		go func() {
			defer wg.Done()
			statuses[i] = l.paneCaptureFrom(l.cookie, s, view).status
		}()
	}
	for deadline := time.Now().Add(10 * time.Second); waiting() < len(views); {
		if time.Now().After(deadline) {
			t.Fatal("the reads never all waited")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := held.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	wg.Wait()
	for _, status := range statuses {
		expect(t, status, 200)
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE kind = 'capture'`), 4)
}

// #10512: a view whose answered capture another view deleted after closedViewAfter (a hidden or
// slow tab) reads again and is answered waiting, with a new capture queued for it.
func TestAViewWhoseAnswerWasDeletedAsksAgain(t *testing.T) {
	l := newLogins(t)
	l.settingOn("fleet_tmux_send")
	s := uuid()
	l.inTmux(s)
	hidden, shown := uuid(), uuid()
	l.paneCaptureFrom(l.cookie, s, hidden)
	expect(t, l.answerCaptures("on screen"), 1)
	l.sql(`UPDATE fleet_machine_commands SET done_at = now() - interval '31 seconds' WHERE state = 'done'`)
	expect(t, l.paneCaptureFrom(l.cookie, s, shown).body["state"], "waiting")
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE text IS NOT NULL`), 0)
	expect(t, l.paneCaptureFrom(l.cookie, s, hidden).body["state"], "waiting")
	expect(t, l.count(`SELECT count(*) FROM fleet_machine_commands WHERE kind = 'capture' AND state = 'pending'
		AND view_id = '`+hidden+`'`), 1)
}
