package tmuxcmd

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"syscall"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

// ended writes the transcript of a session that ran in the world's folder and ended, and gives the
// Runner fleetd's scan, which has the ended sessions too.
func (w *adoptWorld) ended() string {
	w.t.Helper()
	path := filepath.Join(w.home, ".claude", "projects", discover.Slug(w.dir), session+".jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		w.t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"type":"user","cwd":"`+w.dir+`","sessionId":"`+session+`"}`+"\n"), 0o600); err != nil {
		w.t.Fatal(err)
	}
	w.r.o.Ended = func() []discover.Row {
		return discover.NewScanner(discover.Options{ConfigDirs: []string{filepath.Join(w.home, ".claude")},
			ProcRoot: "/proc", GitTimeout: time.Second}).Scan(context.Background()).Rows
	}
	return path
}

func (w *adoptWorld) restart(stopWork bool) Result {
	s, name := session, "fleet-0a0b0c0d"
	return w.r.run(context.Background(), Command{ID: "r1", Kind: "restart", SessionID: &s, TmuxSession: &name, StopWork: stopWork})
}

func TestARestartOpensAnEndedSessionInTmuxInItsFolder(t *testing.T) {
	w := newAdoptWorld(t)
	w.ended()
	if got := w.restart(false); got.Result != "done" || got.TmuxSession != "fleet-0a0b0c0d" {
		t.Fatalf("restart: %+v", got)
	}
	rows := w.rows()
	if len(rows) != 1 || rows[0].SessionID != session || rows[0].TmuxPane == "" || rows[0].Cwd != w.dir {
		t.Fatalf("rows after the restart: %+v", rows)
	}
	if got, want := tmux.Argv("/proc", rows[0].PID)[1:], []string{"--resume", session}; !reflect.DeepEqual(got, want) {
		t.Fatalf("opened with %q, want %q", got, want)
	}
}

func TestARestartNeverOpensASecondProcessOfASession(t *testing.T) {
	w := newAdoptWorld(t)
	w.ended()
	// The scan's rows are from before the session started again.
	stale := w.r.o.Rows()
	w.r.o.Rows = func() []discover.Row { return stale }
	old := w.start(false, nil)
	if got := w.restart(true); got.Reason != "already-running" {
		t.Fatalf("restart: %+v", got)
	}
	if !alive(old) || tmuxSessions() != "" {
		t.Fatalf("alive %v, tmux %q", alive(old), tmuxSessions())
	}
}

func TestARestartOfALiveSessionInTmuxClosesItFirst(t *testing.T) {
	w := newAdoptWorld(t)
	w.ended()
	if got := w.restart(false); got.Result != "done" {
		t.Fatalf("first restart: %+v", got)
	}
	was := w.rows()[0].PID
	s, name := session, "fleet-1a1b1c1d"
	got := w.r.run(context.Background(), Command{ID: "r2", Kind: "restart", SessionID: &s, TmuxSession: &name})
	rows := w.rows()
	if got.Result != "done" || len(rows) != 1 || rows[0].PID == was || rows[0].TmuxPane == "" {
		t.Fatalf("second restart: %+v, rows %+v", got, rows)
	}
}

func TestARestartAsksBeforeItStopsWork(t *testing.T) {
	w := newAdoptWorld(t)
	w.ended()
	old := w.start(false, []string{"STAND_IN_STATUS=busy"})
	if got := w.restart(false); got.Reason != "working" || !alive(old) {
		t.Fatalf("restart: %+v, alive %v", got, alive(old))
	}
	if got := w.restart(true); got.Result != "done" || alive(old) {
		t.Fatalf("confirmed restart: %+v, alive %v", got, alive(old))
	}
	// It ran outside tmux, and runs in it now.
	if rows := w.rows(); len(rows) != 1 || rows[0].TmuxPane == "" {
		t.Fatalf("rows %+v", rows)
	}
}

func TestARestartOfASessionThatEndedSinceTheScanOpensIt(t *testing.T) {
	w := newAdoptWorld(t)
	w.ended()
	old := w.start(false, nil)
	stale := w.r.o.Rows()
	w.r.o.Rows = func() []discover.Row { return stale }
	_ = old.Process.Signal(syscall.SIGTERM)
	for deadline := time.Now().Add(5 * time.Second); alive(old) && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
	}
	if got := w.restart(false); got.Result != "done" {
		t.Fatalf("restart: %+v", got)
	}
}

func TestARestartSaysWhatIsMissing(t *testing.T) {
	for name, c := range map[string]struct {
		before func(w *adoptWorld)
		reason string
	}{
		"no conversation": {reason: "no-conversation", before: func(*adoptWorld) {}},
		"conversation deleted": {reason: "no-conversation", before: func(w *adoptWorld) {
			path := w.ended()
			rows := w.r.o.Ended()
			w.r.o.Ended = func() []discover.Row { return rows }
			if err := os.Remove(path); err != nil {
				w.t.Fatal(err)
			}
		}},
		"folder gone": {reason: "dir-gone", before: func(w *adoptWorld) {
			w.ended()
			if err := os.Remove(w.dir); err != nil {
				w.t.Fatal(err)
			}
		}},
		"another program runs it": {reason: "no-terminal", before: func(w *adoptWorld) {
			w.ended()
			w.start(true, nil)
		}},
		"tmux name taken": {reason: "name-taken", before: func(w *adoptWorld) {
			w.ended()
			if out, err := exec.Command("tmux", "new-session", "-d", "-s", "fleet-0a0b0c0d").CombinedOutput(); err != nil {
				w.t.Fatalf("%v %s", err, out)
			}
		}},
	} {
		t.Run(name, func(t *testing.T) {
			w := newAdoptWorld(t)
			c.before(w)
			if got := w.restart(true); got.Result != "failed" || got.Reason != c.reason {
				t.Fatalf("restart: %+v, want %s", got, c.reason)
			}
		})
	}
}

const copied = "c0b1ed00-1111-4222-8333-444455556666"

func (w *adoptWorld) copy() Result {
	s, name, id := session, "fleet-0a0b0c0d", copied
	return w.r.run(context.Background(), Command{ID: "c1", Kind: "copy", SessionID: &s, TmuxSession: &name, CopySessionID: &id})
}

// The way into a session another program runs: the copy is a session of its own, and the program's goes on.
func TestACopyOpensBesideASessionThatAnotherProgramRuns(t *testing.T) {
	for _, asks := range []string{"", "asks"} {
		t.Run("resume "+asks, func(t *testing.T) {
			w := newAdoptWorld(t)
			w.ended()
			old := w.start(true, nil)
			t.Setenv("STAND_IN_RESUME", asks)
			w.r.o.Waits.Open = time.Second
			if got := w.copy(); got.Result != "done" || got.TmuxSession != "fleet-0a0b0c0d" {
				t.Fatalf("copy: %+v", got)
			}
			rows := w.rows()
			if len(rows) != 2 || !alive(old) {
				t.Fatalf("rows %+v, alive %v", rows, alive(old))
			}
			for _, row := range rows {
				switch row.SessionID {
				case session:
					if row.PID != old.Process.Pid || row.TmuxPane != "" {
						t.Errorf("the session: %+v", row)
					}
				case copied:
					if row.TmuxPane == "" || row.Cwd != w.dir {
						t.Errorf("the copy: %+v", row)
					}
				default:
					t.Errorf("row %+v", row)
				}
			}
		})
	}
}

func TestACopyNeedsTheConversation(t *testing.T) {
	w := newAdoptWorld(t)
	if got := w.copy(); got.Reason != "no-conversation" {
		t.Fatalf("copy: %+v", got)
	}
}
