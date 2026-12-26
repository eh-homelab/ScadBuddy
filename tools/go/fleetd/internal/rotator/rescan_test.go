package rotator

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/remotecontrol"
)

// A machine's rescan (#9297): a person asks that fleetd look at its config dirs' logins again,
// with no restart. The rescan forgets what the run learned about each dir's login and steps at
// once; it never drops a lease.

// run starts r's loop and answers a stop that waits for it to end.
func (e *env) run(r *Rotator) func() {
	e.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	rows := make(chan []discover.Row, 1)
	rows <- e.rows()
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		r.Run(ctx, rows, time.Hour)
	}()
	stop := func() { cancel(); wg.Wait() }
	e.t.Cleanup(stop)
	return stop
}

func (e *env) rescan(r *Rotator) {
	e.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := r.Rescan(ctx); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) captures() int {
	return len(e.core.bodies("POST /machines/" + machineID + "/logins"))
}

// The case of the issue: the run sent the dir's login once (core kept a newer one), so the
// rotator neither captures nor adopts it again, and the adoption waits NoRecoveryWait. A rescan
// captures the login the dir holds now and adopts it at once.
func TestARescanCapturesAndAdoptsTheDirsLoginAgain(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	e.core.captureKept = true
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	if n := e.captures(); n != 1 {
		t.Fatalf("%d captures, want 1", n)
	}
	e.core.mu.Lock()
	e.core.captureKept = false
	e.core.mu.Unlock()
	r.Step(context.Background(), e.rows())
	if n := e.captures(); n != 1 {
		t.Fatalf("a capture before the rescan: %d", n)
	}

	e.run(r)
	e.rescan(r)
	if n := e.captures(); n != 2 {
		t.Fatalf("%d captures after the rescan, want 2", n)
	}
	if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "captured" {
		t.Fatalf("state %+v", st.Lease)
	}
	if !strings.Contains(e.logs.String(), "rescanning the config dirs' logins") {
		t.Errorf("no rescan log:\n%s", e.logs.String())
	}
}

// A rescan undoes core's capture-off for the run: capture is sent again once the setting reads on.
func TestARescanSendsACaptureAgainAfterCaptureOff(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	e.core.queue("POST /machines/"+machineID+"/logins", answer{status: 409, reason: "capture-off"})
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	if n := e.captures(); n != 1 {
		t.Fatalf("%d captures, want 1", n)
	}
	e.run(r)
	e.rescan(r)
	if n := e.captures(); n != 2 {
		t.Fatalf("%d captures after the rescan, want 2", n)
	}
}

// A rescan keeps the dir's lease and writes its login back at once.
func TestARescanKeepsTheLeaseAndWritesTheLoginBack(t *testing.T) {
	e := newEnv(t, true)
	r := e.rotator()
	e.start(r)
	e.run(r)
	e.rescan(r)
	if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "old" {
		t.Fatalf("state %+v", st.Lease)
	}
	if n := len(e.core.bodies("PUT /leases/old")); n != 1 {
		t.Fatalf("%d write-backs, want 1: %v", n, e.core.keys())
	}
	if n := len(e.core.bodies("DELETE /leases/old")); n != 0 {
		t.Fatalf("the rescan released the lease: %v", e.core.keys())
	}
}

// WatchRescans runs a pending rescan once: it reads the settings again, rescans, and tells core.
// An acknowledgement that failed is sent again without a second rescan.
func TestWatchRescansRunsEachRequestOnce(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	e.opts.Hostname = "devbox"
	r := e.rotator()
	e.core.mu.Lock()
	e.core.rescanSeq = 1
	e.core.mu.Unlock()
	e.core.queue("POST /machines/"+machineID+"/rescan", answer{status: 503})
	e.run(r)
	var reads atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.WatchRescans(ctx, e.opts.Core.(RescanCore), func(context.Context) (bool, error) {
			reads.Add(1)
			return true, nil
		}, 5*time.Millisecond)
	}()
	t.Cleanup(func() { cancel(); <-done })
	waitFor(t, func() bool {
		e.core.mu.Lock()
		defer e.core.mu.Unlock()
		return e.core.rescanDone == 1
	})
	if n := e.captures(); n != 1 {
		t.Fatalf("the re-read setting did not capture: %d captures", n)
	}
	time.Sleep(50 * time.Millisecond)
	if n := reads.Load(); n != 1 {
		t.Fatalf("%d settings reads, want 1", n)
	}
	if n := strings.Count(e.logs.String(), "ran the rescan a person asked for"); n != 1 {
		t.Fatalf("%d rescans, want 1:\n%s", n, e.logs.String())
	}
	if n := len(e.core.bodies("POST /machines/" + machineID + "/rescan")); n < 2 {
		t.Fatalf("the failed acknowledgement was not sent again: %d", n)
	}

	// A new request runs again.
	e.core.mu.Lock()
	e.core.rescanSeq = 2
	e.core.mu.Unlock()
	waitFor(t, func() bool {
		e.core.mu.Lock()
		defer e.core.mu.Unlock()
		return e.core.rescanDone == 2
	})
	if n := reads.Load(); n != 2 {
		t.Fatalf("%d settings reads, want 2", n)
	}
}

// Each read tells Reopen core's setting and folders, and tells an answer that has neither from "off" and "none".
func TestWatchRescansPassesOnWhetherSessionsMayReopen(t *testing.T) {
	for more, want := range map[string]string{
		"": "unknown unknown",
		`,"reopen_sessions":false,"remote_folders":[]`:                                                     "false 0",
		`,"reopen_sessions":true,"remote_folders":[{"id":"f1","dir":"/home/elan/repo","mode":"same-dir"}]`: "true 1",
	} {
		e := newEnv(t, false)
		got := make(chan string, 1)
		e.opts.Reopen = func(_ context.Context, allowed *bool, folders *[]remotecontrol.Folder) {
			a, n := "unknown", "unknown"
			if allowed != nil {
				a = strconv.FormatBool(*allowed)
			}
			if folders != nil {
				n = strconv.Itoa(len(*folders))
			}
			select {
			case got <- a + " " + n:
			default:
			}
		}
		r := e.rotator()
		e.core.mu.Lock()
		e.core.rescanMore = more
		e.core.mu.Unlock()
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() {
			defer close(done)
			r.WatchRescans(ctx, e.opts.Core.(RescanCore), nil, 5*time.Millisecond)
		}()
		select {
		case g := <-got:
			if g != want {
				t.Errorf("%s: %q, want %q", more, g, want)
			}
		case <-time.After(5 * time.Second):
			t.Errorf("%s: not called", more)
		}
		cancel()
		<-done
	}
}

// A failed settings read leaves the request pending: nothing runs and nothing is acknowledged
// until the read works.
func TestWatchRescansWaitsForTheSettings(t *testing.T) {
	e := newEnv(t, false)
	r := e.rotator()
	e.core.mu.Lock()
	e.core.rescanSeq = 1
	e.core.mu.Unlock()
	e.run(r)
	var fails atomic.Int32
	fails.Store(3)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.WatchRescans(ctx, e.opts.Core.(RescanCore), func(context.Context) (bool, error) {
			if fails.Add(-1) >= 0 {
				if n := len(e.core.bodies("POST /machines/" + machineID + "/rescan")); n != 0 {
					t.Errorf("acknowledged before the settings read: %d", n)
				}
				return false, errors.New("core did not answer")
			}
			return false, nil
		}, 5*time.Millisecond)
	}()
	t.Cleanup(func() { cancel(); <-done })
	waitFor(t, func() bool {
		e.core.mu.Lock()
		defer e.core.mu.Unlock()
		return e.core.rescanDone == 1
	})
}

// The start read of core's settings retries with backoff, so a rescan can read the setting first.
// The start read's answer then ends late (or gives up, which is off) and must not put back its
// older answer: capture stays as the rescan set it (#9372).
func TestTheStartReadDoesNotOverwriteARescansCapture(t *testing.T) {
	e := newEnv(t, false)
	r := e.rotator()
	e.core.mu.Lock()
	e.core.rescanSeq = 1
	e.core.mu.Unlock()
	e.run(r)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.WatchRescans(ctx, e.opts.Core.(RescanCore), func(context.Context) (bool, error) {
			return true, nil
		}, 5*time.Millisecond)
	}()
	t.Cleanup(func() { cancel(); <-done })
	waitFor(t, func() bool {
		e.core.mu.Lock()
		defer e.core.mu.Unlock()
		return e.core.rescanDone == 1
	})
	if r.SetCaptureLogins(false) {
		t.Error("the start read's answer was used after a rescan set capture")
	}
	if !r.captureOn.Load() {
		t.Fatal("the start read's late answer turned off the capture a rescan turned on")
	}
}

func waitFor(t *testing.T, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// A final refusal of a login with no account is logged once a run. A rescan forgets that, so a
// person who asks for one sees again why the dir's login is not captured.
func TestARescanLogsTheNoAccountWarningAgain(t *testing.T) {
	e := newEnv(t, false)
	p := e.anonDir()
	p.errs["anon-access-tok"] = []error{&ProfileError{Status: 401}}
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	e.clock.add(NoRecoveryWait)
	r.Step(context.Background(), e.rows())
	const warning = "names no account, and Anthropic's OAuth profile endpoint"
	if n := strings.Count(e.logs.String(), warning); n != 1 {
		t.Fatalf("logged %d times before the rescan:\n%s", n, e.logs.String())
	}
	e.run(r)
	e.rescan(r)
	if n := strings.Count(e.logs.String(), warning); n != 2 {
		t.Fatalf("logged %d times after the rescan, want 2:\n%s", n, e.logs.String())
	}
}

// A forgotten machine that registers again starts its rescans at seq 1 once more. The run's
// last seq must not mark that new request as run.
func TestWatchRescansRunsTheSameSeqOfANewMachineRow(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	r := e.rotator()
	e.core.mu.Lock()
	e.core.rescanSeq = 1
	e.core.mu.Unlock()
	e.run(r)
	var reads atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.WatchRescans(ctx, e.opts.Core.(RescanCore), func(context.Context) (bool, error) {
			reads.Add(1)
			return true, nil
		}, 5*time.Millisecond)
	}()
	t.Cleanup(func() { cancel(); <-done })
	waitFor(t, func() bool {
		e.core.mu.Lock()
		defer e.core.mu.Unlock()
		return e.core.rescanDone == 1
	})

	// The machine is forgotten and registers again; a person asks for a rescan of the new row.
	e.core.mu.Lock()
	e.core.rescanSeq, e.core.rescanDone = 1, 0
	e.core.mu.Unlock()
	waitFor(t, func() bool {
		e.core.mu.Lock()
		defer e.core.mu.Unlock()
		return e.core.rescanDone == 1
	})
	if n := reads.Load(); n != 2 {
		t.Fatalf("%d settings reads, want 2", n)
	}
	if n := strings.Count(e.logs.String(), "ran the rescan a person asked for"); n != 2 {
		t.Fatalf("%d rescans, want 2:\n%s", n, e.logs.String())
	}
}

// #9413: each read of the machine's rescan hands Options.Commands how many tmux commands wait,
// so the one poll also runs them.
func TestWatchRescansHandsTheWaitingCommandsOn(t *testing.T) {
	e := newEnv(t, false)
	var waiting atomic.Int64
	var calls atomic.Int32
	e.opts.Commands = func(_ context.Context, n int64) {
		calls.Add(1)
		waiting.Store(n)
	}
	r := e.rotator()
	e.core.mu.Lock()
	e.core.commands = 2
	e.core.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.WatchRescans(ctx, e.opts.Core.(RescanCore), func(context.Context) (bool, error) { return false, nil },
			5*time.Millisecond)
	}()
	t.Cleanup(func() { cancel(); <-done })
	waitFor(t, func() bool { return waiting.Load() == 2 })
	e.core.mu.Lock()
	e.core.commands = 0
	e.core.mu.Unlock()
	waitFor(t, func() bool { return waiting.Load() == 0 })
	if calls.Load() < 2 {
		t.Fatalf("%d calls", calls.Load())
	}
}
