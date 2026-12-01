package rotator

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/claudecreds"
)

// The continue message and the post-rotation check (#7990, spec §6.7), with a fake core and a
// fake clock.

const (
	rotationID   = "00000000-0000-4000-8000-0000000000aa"
	rotationPut  = "PUT /rotations/" + rotationID
	continueCall = "POST /rotations/" + rotationID + "/continue"
	answerUUID   = "00000000-0000-4000-8000-000000000021"
)

// rotated runs a rotation of the leased dir on a rate limit of sessionID, then the step that
// names the session and tells it. It answers with the calls reset.
func rotated(t *testing.T, e *env) *Rotator {
	t.Helper()
	e.core.leases = []string{"new", "third"}
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /events", "POST /leases", "PUT /leases/old", "DELETE /leases/old", "POST /rotations"})
	e.core.reset()
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /leases/new/renew", rotationPut, continueCall})
	named := e.core.bodies(rotationPut)[0].body["sessions"].([]any)
	if len(named) != 1 || named[0].(map[string]any)["session_id"] != sessionID ||
		named[0].(map[string]any)["result"] != "pending" {
		t.Fatalf("named %v", named)
	}
	e.core.reset()
	return r
}

// result is the session's result in the last PUT of the rotation, and its verified_at.
func lastResult(t *testing.T, e *env) (string, any) {
	t.Helper()
	puts := e.core.bodies(rotationPut)
	if len(puts) == 0 {
		t.Fatalf("no PUT of the rotation: %v", e.core.keys())
	}
	b := puts[len(puts)-1].body
	return b["sessions"].([]any)[0].(map[string]any)["result"].(string), b["verified_at"]
}

func TestAToldSessionThatAnswersPassesTheCheck(t *testing.T) {
	e := newEnv(t, true)
	r := rotated(t, e)
	// An answer written before the message does not count.
	e.appendLine("testdata/assistant.jsonl", "00000000-0000-4000-8000-000000000020", clockStart.Add(-time.Second))
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), nil)

	e.clock.add(30 * time.Second)
	e.appendLine("testdata/assistant.jsonl", answerUUID, e.clock.now())
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{rotationPut})
	result, verified := lastResult(t, e)
	if result != "passed" || verified != e.clock.now().Format(time.RFC3339Nano) {
		t.Fatalf("result %s, verified_at %v", result, verified)
	}
	// The check is over: nothing more is written.
	e.core.reset()
	e.clock.add(NoAnswerAfter)
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), nil)
}

func TestAToldSessionThatHitsTheLimitAgainFailsAndRotatesAgain(t *testing.T) {
	e := newEnv(t, true)
	r := rotated(t, e)
	e.clock.add(30 * time.Second)
	e.appendLine(usageLimitLine, limitUUID2, e.clock.now())
	r.Step(context.Background(), e.rows())
	keys := e.core.keys()
	if !contains(keys, "POST /events") || !contains(keys, rotationPut) {
		t.Fatalf("calls %v", keys)
	}
	if ev := e.core.bodies("POST /events")[0].body; ev["credential_id"] != "new" || ev["kind"] != "rate_limit" {
		t.Fatalf("event %v", ev)
	}
	if result, verified := lastResult(t, e); result != "failed" || verified != nil {
		t.Fatalf("result %s, verified_at %v", result, verified)
	}
	// The failed login cooled; the next rotation leases another one and tells the session again.
	e.core.reset()
	e.clock.add(RotateEvery)
	r.Step(context.Background(), e.rows())
	keys = e.core.keys()
	if !contains(keys, "POST /leases") || !contains(keys, "POST /rotations") {
		t.Fatalf("no second rotation: %v", keys)
	}
}

func TestAToldSessionThatStaysSilentIsNoAnswer(t *testing.T) {
	e := newEnv(t, true)
	r := rotated(t, e)
	e.clock.add(NoAnswerAfter - time.Second)
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), nil)
	e.clock.add(time.Second)
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{rotationPut})
	if result, verified := lastResult(t, e); result != "no-answer" || verified != nil {
		t.Fatalf("result %s, verified_at %v", result, verified)
	}
}

func TestASessionNotInTheFleetIsUnreachable(t *testing.T) {
	e := newEnv(t, true)
	e.core.unreachable[sessionID] = true
	r := rotated(t, e)
	// Core marked it unreachable; fleetd waits for no answer and writes nothing more.
	e.clock.add(NoAnswerAfter)
	e.appendLine("testdata/assistant.jsonl", answerUUID, e.clock.now())
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), nil)
	if len(r.dirs[0].checks) != 0 {
		t.Fatal("the check still runs")
	}
}

// A dir whose login is not the pool's never rotates, so it is never told anything.
func TestNoContinueWithoutAPoolLogin(t *testing.T) {
	e := newEnv(t, false)
	e.core.stored["old"] = `{"refreshToken":"another-refresh-tok"}`
	e.core.leases = []string{"new"}
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	for range 3 {
		r.Step(context.Background(), e.rows())
		e.clock.add(NoAnswerAfter)
	}
	for _, k := range e.core.keys() {
		if k == "POST /rotations" || k == rotationPut || k == continueCall {
			t.Fatalf("a dir with no pool login made %s: %v", k, e.core.keys())
		}
	}
	if e.login() != oldLogin || len(r.dirs[0].checks) != 0 {
		t.Fatal("the dir was changed")
	}
}

// A continue whose reply is lost after core told the session: the next continue answers it
// told before (at set, not in told), and fleetd watches it from then and passes it on its
// answer.
func TestALostContinueReplyStillWatchesTheToldSession(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new", "third"}
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	e.core.reset()
	// Core commits the continue, but its reply is lost.
	e.core.hooks[continueCall] = func() {
		e.core.mu.Lock()
		e.core.toldAt[sessionID] = clockStart.Format(time.RFC3339Nano)
		e.core.mu.Unlock()
	}
	e.core.queue(continueCall, answer{503, ""})
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /leases/new/renew", rotationPut, continueCall})
	delete(e.core.hooks, continueCall)
	e.core.reset()

	e.clock.add(10 * time.Second)
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{continueCall})
	e.core.reset()
	e.clock.add(20 * time.Second)
	e.appendLine("testdata/assistant.jsonl", answerUUID, e.clock.now())
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{rotationPut})
	if result, _ := lastResult(t, e); result != "passed" {
		t.Fatalf("result %s, want passed", result)
	}
}

// A second rotation does not end the first one's check: a session the first rotation told
// that never answered still ends as no-answer in that rotation, not pending.
func TestASecondRotationLetsTheFirstCheckRunOut(t *testing.T) {
	e := newEnv(t, true)
	r := e.rotator()
	e.start(r)
	d := r.dirs[0]
	const (
		first  = "00000000-0000-4000-8000-0000000000b1"
		second = "00000000-0000-4000-8000-0000000000b2"
		a      = "22222222-2222-4222-8222-222222222222"
		b      = "33333333-3333-4333-8333-333333333333"
	)
	r.startCheck(d, first, []string{a, b})
	r.Step(context.Background(), e.rows())
	// a hits the limit again: failed in the first rotation, and told again by the second.
	e.clock.add(30 * time.Second)
	r.observe(d, a, claudecreds.Event{Kind: claudecreds.KindRateLimit, Timestamp: e.clock.now()})
	r.startCheck(d, second, []string{a})
	r.Step(context.Background(), e.rows())
	e.clock.add(NoAnswerAfter)
	r.Step(context.Background(), e.rows())

	results := map[string]any{}
	puts := e.core.bodies("PUT /rotations/" + first)
	for _, s := range puts[len(puts)-1].body["sessions"].([]any) {
		results[s.(map[string]any)["session_id"].(string)] = s.(map[string]any)["result"]
	}
	if results[a] != "failed" || results[b] != "no-answer" {
		t.Fatalf("the first rotation's results %v, want %s failed and %s no-answer", results, a, b)
	}
	if len(d.checks) != 0 {
		t.Fatalf("%d checks still run", len(d.checks))
	}
}

// An answer written after core told the session but before fleetd's retried continue succeeds
// is held and counts: the session passes, not no-answer.
func TestAnAnswerBeforeTheRetriedContinueStillPasses(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new", "third"}
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	e.core.reset()
	// Core commits the continue, but its reply is lost, twice.
	e.core.hooks[continueCall] = func() {
		e.core.mu.Lock()
		e.core.toldAt[sessionID] = clockStart.Format(time.RFC3339Nano)
		e.core.mu.Unlock()
	}
	e.core.queue(continueCall, answer{503, ""}, answer{503, ""})
	r.Step(context.Background(), e.rows())
	// The session got the message and answers before fleetd's continue goes through.
	e.clock.add(5 * time.Second)
	e.appendLine("testdata/assistant.jsonl", answerUUID, e.clock.now())
	r.Step(context.Background(), e.rows())
	delete(e.core.hooks, continueCall)
	e.core.reset()
	e.clock.add(10 * time.Second)
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{continueCall, rotationPut})
	if result, _ := lastResult(t, e); result != "passed" {
		t.Fatalf("result %s, want passed", result)
	}
}

// A continue core refuses (409 rotation-too-old) ends the check with a final result: the named
// session is written unreachable, never left pending.
func TestARefusedContinueEndsTheCheckWithAFinalResult(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new", "third"}
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	e.core.reset()
	e.core.queue(continueCall, answer{status: 409, reason: "rotation-too-old"})
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /leases/new/renew", rotationPut, continueCall, rotationPut})
	if result, verified := lastResult(t, e); result != "unreachable" || verified != nil {
		t.Fatalf("result %s, verified_at %v", result, verified)
	}
	if len(r.dirs[0].checks) != 0 {
		t.Fatal("the check still runs")
	}
}

// A continue whose reply is lost after core told the session, and whose retry core refuses
// (409 rotation-too-old): fleetd does not know which sessions core told, so it writes no
// result. The told session keeps what core holds; it is not written unreachable. The answer
// held while the continue was retried is dropped with the check, never sent in a later PUT.
func TestARefusedContinueAfterALostReplyKeepsWhatCoreHolds(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new", "third"}
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	e.core.reset()
	// Core commits the continue, but its reply is lost, twice.
	e.core.hooks[continueCall] = func() {
		e.core.mu.Lock()
		e.core.toldAt[sessionID] = clockStart.Format(time.RFC3339Nano)
		e.core.mu.Unlock()
	}
	e.core.queue(continueCall, answer{503, ""}, answer{503, ""}, answer{status: 409, reason: "rotation-too-old"})
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /leases/new/renew", rotationPut, continueCall})
	e.core.reset()

	// The session answers while the continue is retried: the answer is held.
	e.clock.add(5 * time.Second)
	e.appendLine("testdata/assistant.jsonl", answerUUID, e.clock.now())
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{continueCall})
	if checks := r.dirs[0].checks; len(checks) != 1 || len(checks[0].held[sessionID]) == 0 {
		t.Fatalf("the answer is not held: %+v", checks)
	}
	delete(e.core.hooks, continueCall)
	e.core.reset()

	e.clock.add(10 * time.Second)
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{continueCall})
	if len(r.dirs[0].checks) != 0 {
		t.Fatal("the check still runs")
	}
	if n := strings.Count(e.logs.String(), "fleetd leaves their results to core"); n != 1 {
		t.Fatalf("logged the refusal %d times:\n%s", n, e.logs.String())
	}
	// Later steps, and a later answer, write nothing for the rotation.
	e.clock.add(30 * time.Second)
	e.appendLine("testdata/assistant.jsonl", "00000000-0000-4000-8000-000000000022", e.clock.now())
	r.Step(context.Background(), e.rows())
	e.clock.add(NoAnswerAfter)
	r.Step(context.Background(), e.rows())
	if puts := e.core.bodies(rotationPut); len(puts) != 0 {
		t.Fatalf("wrote the told session after the refusal: %v", puts)
	}
}

// A continue that fails before it is sent (the token file does not read) did not reach core,
// so core told no session. When core then refuses the retry (409 rotation-too-old), the named
// session is written unreachable, as when core refuses the first continue.
func TestARefusedContinueAfterAnUnsentOneWritesUnreachable(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new", "third"}
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	e.core.reset()
	// The token file goes away once the rotation is named, so the continue is not sent.
	token := filepath.Join(filepath.Dir(e.cfg), "token")
	e.core.hooks[rotationPut] = func() {
		if err := os.Remove(token); err != nil {
			t.Error(err)
		}
	}
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /leases/new/renew", rotationPut})
	if checks := r.dirs[0].checks; len(checks) != 1 || checks[0].mayHaveTold {
		t.Fatalf("checks after an unsent continue: %+v", checks)
	}
	delete(e.core.hooks, rotationPut)
	writeFile(t, token, "sbpat_test\n", 0o600)
	e.core.reset()

	e.core.queue(continueCall, answer{status: 409, reason: "rotation-too-old"})
	e.clock.add(10 * time.Second)
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{continueCall, rotationPut})
	if result, verified := lastResult(t, e); result != "unreachable" || verified != nil {
		t.Fatalf("result %s, verified_at %v", result, verified)
	}
	if len(r.dirs[0].checks) != 0 {
		t.Fatal("the check still runs")
	}
}

// A rotation whose rotated_at core takes as in the future (422 rotated-at-in-future) is not
// sent again, and fleetd logs that the machine's clock is probably ahead of core's.
func TestARotationRefusedAsInTheFutureNamesTheClock(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new", "third"}
	r := e.rotator()
	e.start(r)
	e.core.queue("POST /rotations", answer{status: 422, reason: "rotated-at-in-future"})
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	if n := strings.Count(e.logs.String(), "clock is probably ahead of core's"); n != 1 {
		t.Fatalf("logged the clock %d times:\n%s", n, e.logs.String())
	}
	e.clock.add(time.Hour)
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /rotations")); n != 1 {
		t.Fatalf("a refused rotation was sent %d times", n)
	}
	for _, k := range e.core.keys() {
		if k == rotationPut || k == continueCall {
			t.Fatalf("a rotation core refused was checked: %v", e.core.keys())
		}
	}
}

// appendLineAs appends a fixture's line whose sessionId is session, not the row's.
func (e *env) appendLineAs(fixture, uuid, session string, at time.Time) {
	e.t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(line(e.t, fixture, uuid, at)), &m); err != nil {
		e.t.Fatal(err)
	}
	m["sessionId"] = session
	out, _ := json.Marshal(m)
	f, err := os.OpenFile(e.transcript, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		e.t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.Write(append(out, '\n')); err != nil {
		e.t.Fatal(err)
	}
}

// A transcript whose entries carry another session's id: the check names and watches the
// session by its registry row's id, so the told session's answer passes it.
func TestAToldSessionIsKeyedByItsRegistryRow(t *testing.T) {
	const other = "44444444-4444-4444-8444-444444444444"
	e := newEnv(t, true)
	e.core.leases = []string{"new", "third"}
	r := e.rotator()
	e.start(r)
	e.appendLineAs(usageLimitLine, limitUUID, other, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	e.core.reset()
	r.Step(context.Background(), e.rows())
	named := e.core.bodies(rotationPut)[0].body["sessions"].([]any)
	if len(named) != 1 || named[0].(map[string]any)["session_id"] != sessionID {
		t.Fatalf("named %v, want the row's %s", named, sessionID)
	}
	e.core.reset()
	e.clock.add(30 * time.Second)
	e.appendLineAs("testdata/assistant.jsonl", answerUUID, other, e.clock.now())
	r.Step(context.Background(), e.rows())
	if result, _ := lastResult(t, e); result != "passed" {
		t.Fatalf("result %s, want passed", result)
	}
}
