package main

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
)

// A person's continue (#8693 part 2; spec 2026-11-26-fleet-session-registry-and-rotator-design
// §6.8): the fleet chat server's POST /api/continue asks core, as caller fleet, to tell every
// live session, one machine's, or one session the fixed text from `rotator`. The body names
// only the target, and seen_since when given. A signed-in person's POST /api/v1/fleet/continue
// may add their own text. Each continue is an ai_operations row that Activity shows. The route starts the target's workflow (#9633) and answers at once; these
// tests start it through fakeContinues, which runs the activity's Tell in the request and holds
// a target for a minute as the workflow does. The workflow itself is tested in internal/fleet.

const continueTargetPath = fleetBase + "/continue"

// fakeContinues is the route's starter: Tell at once, with a fresh run id, and a target that
// told a session held for a minute. With fail set, a start keeps its input in unanswered and
// answers fail, as a start whose run began but whose answer was lost; with entered set, a start
// closes it and waits until its request is cancelled.
type fakeContinues struct {
	mu         sync.Mutex
	c          *fleet.Continues
	held       map[string]time.Time
	started    []string
	fail       error
	unanswered []fleet.ContinueInput
	entered    chan struct{}
}

func (f *fakeContinues) Start(ctx context.Context, in fleet.ContinueInput) (string, string, error) {
	target := in.Target
	f.mu.Lock()
	if f.entered != nil {
		close(f.entered)
		f.entered = nil
		f.mu.Unlock()
		<-ctx.Done()
		return "", "", ctx.Err()
	}
	defer f.mu.Unlock()
	if f.fail != nil {
		f.unanswered = append(f.unanswered, in)
		return "", "", f.fail
	}
	if until, ok := f.held[target]; ok && time.Now().Before(until) {
		return "", "", &fleet.ContinueRunning{RetryAt: until}
	}
	f.started = append(f.started, target)
	run := uuid()
	n, err := f.c.Tell(ctx, in, run)
	if n > 0 {
		f.held[target] = time.Now().Add(time.Minute)
	}
	return fleet.ContinueWorkflowID(target), run, err
}

// newContinueLogins is newLogins with the fake starter.
func newContinueLogins(t *testing.T) (*logins, *fakeContinues) {
	t.Helper()
	f := &fakeContinues{held: map[string]time.Time{}}
	l := newLogins(t, withFleetContinues(f))
	f.c = &fleet.Continues{Pool: l.pool}
	return l, f
}

// fleetCaller is a credential of caller fleet, as the fleet chat server holds.
func (l *logins) fleetCaller() string {
	l.t.Helper()
	return l.credential("fleet", "crud.fleet")
}

// continueTarget posts body to the person's continue route and checks the status.
func (l *logins) continueTarget(body string, status int) answer {
	l.t.Helper()
	got := l.do("POST", continueTargetPath, body, bearer(l.fleetCaller()))
	if got.status != status {
		l.t.Fatalf("POST continue %s: %d %s, want %d", body, got.status, got.raw, status)
	}
	return got
}

// sessionsOf is the count an answer says the continue tells.
func sessionsOf(got answer) int { return int(got.body["sessions"].(float64)) }

// ended makes a live session's row on the test machine ended: its fleet agent stays, its row
// is not live.
func (l *logins) ended(session string) {
	l.t.Helper()
	l.rotator("PUT", onMachine+session, sessionBody("live", false), 200)
}

// The target "all" tells every live session with a fleet agent, on every machine, the fixed
// text from `rotator`; an ended session and one with no fleet agent are not told. The answer
// names the workflow and the count, and no secret, and the continue is audited.
func TestAPersonsContinueOfAllTellsEachLiveSession(t *testing.T) {
	l, f := newContinueLogins(t)
	laptop, laptopToken := l.laptop()
	here, there, gone, noAgent := uuid(), uuid(), uuid(), uuid()
	l.liveOn(here)
	expect(t, l.do("PUT", rotatorBase+hostPath(laptop, there), sessionBody(), bearer(laptopToken)).status, 200)
	l.liveOn(gone)
	l.ended(gone)
	l.liveOn(noAgent)
	l.sql(`DELETE FROM fleet_agents WHERE session_id = $1`, noAgent)

	got := l.continueTarget(object("all", true), 200)
	expect(t, sessionsOf(got), 2)
	expect(t, got.body["workflow_id"], "fleet-continue-all")
	expect(t, f.started, []string{"all"})
	for _, s := range []string{here, there} {
		msgs, _ := l.inboxOf(s)
		expect(t, len(msgs), 1)
		expect(t, msgs[0]["from"], "rotator")
		expect(t, msgs[0]["text"], "The Claude login may have changed. Continue the task you were doing.")
	}
	msgs, _ := l.inboxOf(gone)
	expect(t, len(msgs), 0)
	for _, secret := range []string{"sk-ant", "token", "secret", "login", "@"} {
		if strings.Contains(got.raw, secret) {
			t.Errorf("the answer holds %q: %s", secret, got.raw)
		}
	}
	expect(t, l.audits("fleet.continue-person"), 1)
}

// The target machine_id tells only that machine's live sessions; session_id tells only that
// session, and only while it is live.
func TestAPersonsContinueOfAMachineOrASession(t *testing.T) {
	l, f := newContinueLogins(t)
	laptop, laptopToken := l.laptop()
	mine, other, theirs, gone := uuid(), uuid(), uuid(), uuid()
	l.liveOn(mine)
	l.liveOn(other)
	l.liveOn(gone)
	l.ended(gone)
	expect(t, l.do("PUT", rotatorBase+hostPath(laptop, theirs), sessionBody(), bearer(laptopToken)).status, 200)

	expect(t, sessionsOf(l.continueTarget(object("machine_id", laptop), 200)), 1)
	got := l.continueTarget(object("session_id", mine), 200)
	expect(t, sessionsOf(got), 1)
	expect(t, got.body["workflow_id"], "fleet-continue-session:"+mine)
	expect(t, sessionsOf(l.continueTarget(object("session_id", gone), 200)), 0)
	for s, n := range map[string]int{mine: 1, other: 0, theirs: 1, gone: 0} {
		msgs, _ := l.inboxOf(s)
		expect(t, len(msgs), n)
	}
	expect(t, f.started, []string{"machine:" + laptop, "session:" + mine, "session:" + gone})

	expect(t, l.continueTarget(object("session_id", uuid()), 404).body["reason"], "unknown-session")
	expect(t, l.continueTarget(object("machine_id", strings.Repeat("2", 64)), 404).body["reason"], "unknown-machine")
	expect(t, len(f.started), 3)
}

// A target whose workflow runs is a 429 that tells no one, with retry_at and Retry-After from
// the run; another target is not held by it.
func TestAPersonsContinueWhileItsWorkflowRunsIsTooSoon(t *testing.T) {
	l, _ := newContinueLogins(t)
	s := uuid()
	l.liveOn(s)
	l.continueTarget(object("session_id", s), 200)

	again := l.continueTarget(object("session_id", s), 429)
	expect(t, again.body["reason"], "continue-too-soon")
	at, err := time.Parse(time.RFC3339Nano, again.body["retry_at"].(string))
	if err != nil || time.Until(at) <= 0 || time.Until(at) > time.Minute {
		t.Errorf("retry_at %v: %v", again.body["retry_at"], err)
	}
	if ra := again.header.Get("Retry-After"); ra == "" || ra == "0" {
		t.Errorf("Retry-After %q", ra)
	}
	msgs, _ := l.inboxOf(s)
	expect(t, len(msgs), 1)

	expect(t, sessionsOf(l.continueTarget(object("machine_id", machineID), 200)), 1)
	expect(t, sessionsOf(l.continueTarget(object("all", true), 200)), 1)
	l.continueTarget(object("all", true), 429)
	expect(t, l.audits("fleet.continue-person"), 3)
}

// Tell is idempotent per run: a second try of the same run tells no one again and answers the
// count the first told; a new run tells again.
func TestAContinueRunTellsOnce(t *testing.T) {
	l, f := newContinueLogins(t)
	s := uuid()
	l.liveOn(s)
	run := uuid()
	for range 2 {
		n, err := f.c.Tell(context.Background(), fleet.ContinueInput{Target: "all"}, run)
		if err != nil {
			t.Fatal(err)
		}
		expect(t, n, 1)
	}
	msgs, _ := l.inboxOf(s)
	expect(t, len(msgs), 1)
	if _, err := f.c.Tell(context.Background(), fleet.ContinueInput{Target: "all"}, uuid()); err != nil {
		t.Fatal(err)
	}
	// The inbox read moved the cursor past the first message.
	msgs, _ = l.inboxOf(s)
	expect(t, len(msgs), 1)
	expect(t, l.count(`SELECT count(*) FROM fleet_messages WHERE to_session = $1`, s), 2)
	expect(t, l.audits("fleet.continue-person"), 2)
}

// One continue of many sessions writes its messages in one statement and announces them in a
// few events, not one per message (#9633: 792 sessions took 34.9 s).
func TestAContinueOfManySessionsAnnouncesInChunks(t *testing.T) {
	l, f := newContinueLogins(t)
	var sessions []string
	for range 100 {
		s := uuid()
		l.liveOn(s)
		sessions = append(sessions, s)
	}
	before := l.count(`SELECT count(*) FROM events WHERE kind = 'fleet.message'`)
	n, err := f.c.Tell(context.Background(), fleet.ContinueInput{Target: "all"}, uuid())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, n, 100)
	if events := l.count(`SELECT count(*) FROM events WHERE kind = 'fleet.message'`) - before; events < 2 || events > 4 {
		t.Errorf("%d fleet.message events for 100 sessions; want one per chunk of 64 topics", events)
	}
	expect(t, l.count(`SELECT count(DISTINCT r) FROM events, jsonb_array_elements_text(payload->'recipients') r
		WHERE kind = 'fleet.message'`), 100)
	for _, s := range sessions[:3] {
		msgs, _ := l.inboxOf(s)
		expect(t, len(msgs), 1)
	}
}

// The body names exactly one target and, at most, seen_since: text, a sender, a session list,
// two targets, no target or a seen_since that is not a date and time are 422, and only caller fleet (or the service) reaches the route, never a machine's token.
func TestAPersonsContinueTakesOnlyATarget(t *testing.T) {
	l, f := newContinueLogins(t)
	s := uuid()
	l.liveOn(s)
	for _, bad := range []string{
		object("all", true, "text", "free text"),
		object("session_id", s, "sender", "github"),
		object("machine_id", machineID, "sessions", []any{s}),
		object("all", true, "session_id", s),
		object("all", false),
		object(),
		object("session_id", "not-a-uuid"),
		object("machine_id", "short"),
		object("all", true, "seen_since", "yesterday"),
		object("seen_since", "2026-12-01T10:00:00Z"),
	} {
		l.continueTarget(bad, 422)
	}
	if got := l.do("POST", continueTargetPath, object("all", true), bearer(l.token)); got.status == 200 {
		t.Fatalf("a machine's fleet token continued every session: %s", got.raw)
	}
	msgs, _ := l.inboxOf(s)
	expect(t, len(msgs), 0)
	expect(t, len(f.started), 0)
}

// seen_since keeps only the sessions whose host was last seen at or after it, in the count
// and in who is told, for every kind of target.
func TestAPersonsContinueSeenSinceSkipsOlderSessions(t *testing.T) {
	l, f := newContinueLogins(t)
	recent, old := uuid(), uuid()
	l.liveOn(recent)
	l.liveOn(old)
	l.sql(`UPDATE fleet_session_hosts SET last_seen = now() - interval '2 days' WHERE session_id = $1`, old)
	since := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)

	expect(t, sessionsOf(l.continueTarget(object("all", true, "seen_since", since), 200)), 1)
	expect(t, sessionsOf(l.continueTarget(object("machine_id", machineID, "seen_since", since), 200)), 1)
	expect(t, sessionsOf(l.continueTarget(object("session_id", old, "seen_since", since), 200)), 0)
	msgs, _ := l.inboxOf(recent)
	expect(t, len(msgs), 2)
	msgs, _ = l.inboxOf(old)
	expect(t, len(msgs), 0)
	expect(t, f.started, []string{"all", "machine:" + machineID, "session:" + old})
}

const personContinuePath = "/api/v1/fleet/continue"

// A signed-in person's continue may carry their own text, told from `rotator` in place of the
// default. It is recorded as an ai_operations row of kind fleet_continue, with the person, the
// target, seen_since and own_text, finished with how many were told, and Activity shows it. The
// record and the audit row note the own text but do not hold it.
func TestAPersonsOwnTextIsToldAndRecorded(t *testing.T) {
	l, _ := newContinueLogins(t)
	s := uuid()
	l.liveOn(s)
	since := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)
	got := l.do("POST", personContinuePath, object("session_id", s, "seen_since", since, "text", "Pull main, then go on."), personCookie(l.cookie))
	expect(t, got.status, 200)
	expect(t, sessionsOf(got), 1)
	msgs, _ := l.inboxOf(s)
	expect(t, len(msgs), 1)
	expect(t, msgs[0]["from"], "rotator")
	expect(t, msgs[0]["text"], "Pull main, then go on.")

	// The record and Activity say the person wrote their own text, but hold no copy of it, as the
	// audit row does: the text stays only in the messages.
	expect(t, l.text(`SELECT principal || ' ' || status || ' ' || subject || ' ' || (request->>'own_text') || ' ' ||
		(request ? 'seen_since' AND NOT request ? 'default_text' AND NOT request ? 'text')::text || ' ' || (result->>'told') || ' ' || (workflow_run_id NOT LIKE 'pending:%')::text
		FROM ai_operations WHERE kind = 'fleet_continue'`), alice+" succeeded session:"+s+" true true 1 true")
	expect(t, l.text(`SELECT kind || ' ' || status || ' ' || principal || ' ' || (detail->'request'->>'own_text') || ' ' || (detail::text NOT LIKE '%Pull main%')::text
		FROM activity WHERE kind = 'agent.fleet_continue'`), "agent.fleet_continue succeeded "+alice+" true true")
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.continue-person'
		AND detail LIKE '%own text%' AND detail NOT LIKE '%Pull main%'`), 1)
	// The audit row names the person who sent it, as the Activity row does, not the fleet server.
	expect(t, l.text(`SELECT principal_kind || ' | ' || principal_id || ' | ' || principal_label FROM ai_audit
		WHERE action = 'fleet.continue-person'`), "person | "+alice+" | "+alice)

	// Text that is empty, only space or too long is a 422 and records nothing.
	for _, bad := range []string{"", " \n ", strings.Repeat("x", fleet.ContinueTextMax+1)} {
		expect(t, l.do("POST", personContinuePath, object("all", true, "text", bad), personCookie(l.cookie)).status, 422)
	}
	expect(t, l.count(`SELECT count(*) FROM ai_operations WHERE kind = 'fleet_continue'`), 1)
}

// The fleet chat server's continue is recorded too, with its caller as principal and the default
// text; a refused continue (too soon) records nothing. Only a signed-in person reaches the
// person's route.
func TestEveryContinueIsRecorded(t *testing.T) {
	l, _ := newContinueLogins(t)
	s := uuid()
	l.liveOn(s)
	l.continueTarget(object("all", true), 200)
	l.continueTarget(object("all", true), 429)
	expect(t, l.count(`SELECT count(*) FROM ai_operations WHERE kind = 'fleet_continue'`), 1)
	expect(t, l.text(`SELECT principal || ' ' || (request->>'default_text') || ' ' || (request->>'text') FROM ai_operations
		WHERE kind = 'fleet_continue'`), "service:fleet true The Claude login may have changed. Continue the task you were doing.")
	expect(t, l.count(`SELECT count(*) FROM activity WHERE kind = 'agent.fleet_continue'`), 1)
	expect(t, l.text(`SELECT principal_kind || ' | ' || principal_id || ' | ' || principal_label FROM ai_audit
		WHERE action = 'fleet.continue-person'`), "service | fleet | fleet chat server")

	if got := l.do("POST", personContinuePath, object("all", true, "text", "x"), bearer(l.fleetCaller())); got.status == 200 {
		t.Fatalf("caller fleet reached the person's route: %s", got.raw)
	}
}

// With no Temporal the route answers 503 and tells no one.
func TestAPersonsContinueWithNoTemporalIs503(t *testing.T) {
	l := newLogins(t)
	s := uuid()
	l.liveOn(s)
	expect(t, l.continueTarget(object("all", true), 503).body["reason"], "continue-unavailable")
	msgs, _ := l.inboxOf(s)
	expect(t, len(msgs), 0)
}

// A start that failed late may still have started its run: the record is failed at once, and the
// run's own finish replaces that failure with how many it told.
func TestARunFinishesTheRecordOfAStartThatFailedLate(t *testing.T) {
	l, f := newContinueLogins(t)
	s := uuid()
	l.liveOn(s)
	f.fail = errors.New("the start's deadline passed")
	if got := l.do("POST", personContinuePath, object("session_id", s), personCookie(l.cookie)); got.status < 500 {
		t.Fatalf("a failed start answered %d %s", got.status, got.raw)
	}
	expect(t, l.text(`SELECT status || ' ' || (error->>'message') FROM ai_operations WHERE kind = 'fleet_continue'`),
		"failed the continue could not be started")

	expect(t, len(f.unanswered), 1)
	if _, err := f.c.Tell(context.Background(), f.unanswered[0], uuid()); err != nil {
		t.Fatal(err)
	}
	expect(t, l.text(`SELECT status || ' ' || (result->>'told') || ' ' || (error IS NULL)::text
		FROM ai_operations WHERE kind = 'fleet_continue'`), "succeeded 1 true")
	expect(t, l.text(`SELECT status FROM activity WHERE kind = 'agent.fleet_continue'`), "succeeded")
}

// A continue whose request is cancelled while its start waits still closes its record: the
// record's writes do not use the cancelled context.
func TestACancelledContinueClosesItsRecord(t *testing.T) {
	l, f := newContinueLogins(t)
	s := uuid()
	l.liveOn(s)
	entered := make(chan struct{})
	f.entered = entered
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "POST", l.url+personContinuePath, strings.NewReader(object("all", true)))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	personCookie(l.cookie)(req)
	done := make(chan struct{})
	go func() {
		defer close(done)
		if res, err := http.DefaultClient.Do(req); err == nil {
			res.Body.Close()
		}
	}()
	<-entered
	cancel()
	<-done
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		if l.count(`SELECT count(*) FROM ai_operations WHERE kind = 'fleet_continue' AND status = 'failed'`) == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the record stayed %s", l.text(`SELECT status FROM ai_operations WHERE kind = 'fleet_continue'`))
		}
	}
}

// A record left waiting for its start's run id past the run's timeout (core stopped between the
// record and the start) is finished failed by the next continue.
func TestAContinueClosesStaleRecords(t *testing.T) {
	l, _ := newContinueLogins(t)
	s := uuid()
	l.liveOn(s)
	l.sql(`INSERT INTO ai_operations (id, kind, subject, operation_key, status, request, workflow_id,
		workflow_run_id, principal, created_at) VALUES ('stale-1', 'fleet_continue', 'all', '', 'running', '{}',
		'fleet-continue-all', 'pending:stale-1', 'service:fleet', now() - interval '1 hour'),
		('fresh-1', 'fleet_continue', 'all', '', 'running', '{}', 'fleet-continue-all', 'pending:fresh-1',
		'service:fleet', now())`)
	l.continueTarget(object("session_id", s), 200)
	expect(t, l.text(`SELECT string_agg(id || ' ' || status, ', ' ORDER BY id) FROM ai_operations
		WHERE id IN ('stale-1', 'fresh-1')`), "fresh-1 running, stale-1 failed")
}

// A record whose run ended without finishing it (the run's timeout, a terminate, a failure
// activity that failed too, or a worker from before records) is finished failed by the fleet's
// periodic sweep once the run's timeout has passed. A run that still finishes it later replaces
// that failure with how many it told.
func TestTheSweepClosesARecordItsRunLeftRunning(t *testing.T) {
	l, f := newContinueLogins(t)
	s := uuid()
	l.liveOn(s)
	l.sql(`INSERT INTO ai_operations (id, kind, subject, operation_key, status, request, workflow_id,
		workflow_run_id, principal, created_at) VALUES ('stuck-1', 'fleet_continue', 'all', '', 'running', '{}',
		'fleet-continue-all', 'run-stuck', 'service:fleet', now() - interval '1 hour'),
		('fresh-2', 'fleet_continue', 'all', '', 'running', '{}', 'fleet-continue-all', 'run-fresh',
		'service:fleet', now())`)
	if _, err := (&fleet.TextExpiry{Pool: l.pool}).Activity(context.Background()); err != nil {
		t.Fatal(err)
	}
	expect(t, l.text(`SELECT string_agg(id || ' ' || status || coalesce(' ' || (error->>'message'), ''), ', ' ORDER BY id)
		FROM ai_operations WHERE id IN ('stuck-1', 'fresh-2')`),
		"fresh-2 running, stuck-1 failed the continue's run ended without finishing it")
	expect(t, l.text(`SELECT status FROM activity WHERE id = 'agent_operation:stuck-1'`), "failed")

	if _, err := f.c.Tell(context.Background(), fleet.ContinueInput{Target: "all", OperationID: "stuck-1"}, uuid()); err != nil {
		t.Fatal(err)
	}
	expect(t, l.text(`SELECT status || ' ' || (result->>'told') FROM ai_operations WHERE id = 'stuck-1'`), "succeeded 1")
}

// The failure activity's own write: the record and its Activity row are failed, and Activity
// knows the kind (an ai_activity_kinds row labels it).
func TestAFailedRunFinishesItsRecordAndActivityRow(t *testing.T) {
	l, f := newContinueLogins(t)
	l.sql(`INSERT INTO ai_operations (id, kind, subject, operation_key, status, request, workflow_id,
		workflow_run_id, principal) VALUES ('failing-1', 'fleet_continue', 'all', '', 'running', '{}',
		'fleet-continue-all', 'run-failing', 'service:fleet')`)
	if err := f.c.Failed(context.Background(), fleet.ContinueInput{Target: "all", OperationID: "failing-1"}); err != nil {
		t.Fatal(err)
	}
	expect(t, l.text(`SELECT status || ' ' || (error->>'message') || ' ' || (finished_at IS NOT NULL)::text
		FROM ai_operations WHERE id = 'failing-1'`), "failed the continue could not be sent true")
	expect(t, l.text(`SELECT status || ' ' || (finished_at IS NOT NULL)::text FROM activity
		WHERE id = 'agent_operation:failing-1'`), "failed true")
	expect(t, l.text(`SELECT label FROM ai_activity_kinds WHERE key = 'agent.fleet_continue'`), "Fleet continue")
}
