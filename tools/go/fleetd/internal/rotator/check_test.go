package rotator

import (
	"context"
	"testing"
	"time"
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
	if r.dirs[0].check != nil {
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
	if e.login() != oldLogin || r.dirs[0].check != nil {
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
