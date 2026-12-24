package rotator

import (
	"context"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
)

// Remote Control after a rotation (#9413): with core's setting on, fleetd types /remote-control
// into each live session of the rotated dir that runs in tmux, and records each result on the
// rotation.

const (
	otherSession     = "22222222-2222-4222-8222-222222222222"
	remoteControlPut = "PUT /rotations/" + rotationID + "/remote-control"
)

// typed is a fake Options.RemoteControl: it records each pid and answers by pid.
type typed struct {
	pids    []int
	answers map[int]string
}

func (k *typed) control(_ context.Context, row discover.Row) string {
	k.pids = append(k.pids, row.PID)
	return k.answers[row.PID]
}

func (e *env) liveRows() []discover.Row {
	return []discover.Row{
		{SessionID: sessionID, ConfigDir: e.cfg, TranscriptPath: e.transcript, Live: true, PID: 4242},
		{SessionID: otherSession, ConfigDir: e.cfg, Live: true, PID: 4243},
		{SessionID: "33333333-3333-4333-8333-333333333333", ConfigDir: "/elsewhere", Live: true, PID: 4244},
	}
}

// rotateWith runs a rotation of the leased dir on a rate limit, with RemoteControl k and core's
// setting on.
func rotateWith(t *testing.T, e *env, k *typed, on bool) *Rotator {
	t.Helper()
	e.core.leases = []string{"new", "third"}
	if k != nil {
		e.opts.RemoteControl = k.control
	}
	r := e.rotator()
	r.SetRemoteControl(on, false)
	r.Step(context.Background(), e.liveRows())
	e.core.reset()
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.liveRows())
	return r
}

func TestARotationTypesRemoteControlIntoTheDirsTmuxSessions(t *testing.T) {
	e := newEnv(t, true)
	k := &typed{answers: map[int]string{4242: "sent", 4243: "not-in-tmux"}}
	rotateWith(t, e, k, true)
	equalKeys(t, e.core.keys(), []string{"POST /events", "POST /leases", "PUT /leases/old", "DELETE /leases/old",
		"POST /rotations", remoteControlPut})
	if len(k.pids) != 2 || k.pids[0] != 4242 || k.pids[1] != 4243 {
		t.Fatalf("typed into %v, want the dir's two sessions", k.pids)
	}
	sessions := e.core.bodies(remoteControlPut)[0].body["sessions"].([]any)
	got := map[string]string{}
	for _, s := range sessions {
		m := s.(map[string]any)
		got[m["session_id"].(string)] = m["result"].(string)
		if m["at"] != clockStart.Format(time.RFC3339Nano) {
			t.Errorf("at %v", m["at"])
		}
	}
	if got[sessionID] != "sent" || got[otherSession] != "not-in-tmux" || len(got) != 2 {
		t.Fatalf("results %v", got)
	}
}

func TestARotationTypesNothingWhileTheSettingIsOff(t *testing.T) {
	e := newEnv(t, true)
	k := &typed{answers: map[int]string{4242: "sent"}}
	rotateWith(t, e, k, false)
	if len(k.pids) != 0 || len(e.core.bodies(remoteControlPut)) != 0 {
		t.Fatalf("typed into %v; calls %v", k.pids, e.core.keys())
	}
	if len(e.core.bodies("POST /rotations")) != 1 {
		t.Fatalf("the rotation was not recorded: %v", e.core.keys())
	}
}

// A rescan's read is newer than the start read, so a start read that ends after it changes
// nothing (as #9372 for the login capture).
func TestTheStartReadDoesNotUndoARescansRemoteControl(t *testing.T) {
	e := newEnv(t, true)
	r := e.rotator()
	if !r.SetRemoteControl(true, true) || r.SetRemoteControl(false, false) || !r.remoteControl.Load() {
		t.Fatal("the start read undid the rescan's setting")
	}
	if !r.SetRemoteControl(false, true) || r.remoteControl.Load() {
		t.Fatal("a later rescan did not set it")
	}
}

func TestARotationTypesNothingWithNoTmux(t *testing.T) {
	e := newEnv(t, true)
	rotateWith(t, e, nil, true)
	if len(e.core.bodies(remoteControlPut)) != 0 || len(e.core.bodies("POST /rotations")) != 1 {
		t.Fatalf("calls %v", e.core.keys())
	}
}

func TestAFailedRemoteControlRecordIsSentAgainAndNothingIsTypedAgain(t *testing.T) {
	e := newEnv(t, true)
	e.core.fail[remoteControlPut] = []answer{{status: 500}}
	k := &typed{answers: map[int]string{4242: "sent", 4243: "sent"}}
	r := rotateWith(t, e, k, true)
	if len(e.core.bodies(remoteControlPut)) != 1 {
		t.Fatalf("calls %v", e.core.keys())
	}
	// A transient failure is sent again later, and the keys are never typed again.
	e.core.reset()
	e.clock.add(time.Minute)
	r.Step(context.Background(), e.liveRows())
	if len(e.core.bodies(remoteControlPut)) != 1 {
		t.Fatalf("not sent again: %v", e.core.keys())
	}
	if len(k.pids) != 2 {
		t.Fatalf("typed again: %v", k.pids)
	}
}
