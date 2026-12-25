package tmuxcmd

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/creack/pty"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

// TestMain is also the tests' stand-in for Claude Code: a link named claude to this test binary
// writes its session file as Claude Code does, and ends at SIGTERM (standIn).
func TestMain(m *testing.M) {
	if filepath.Base(os.Args[0]) == "claude" {
		standIn(os.Args[1:])
		return
	}
	os.Exit(m.Run())
}

func startOf(pid int) string {
	b, _ := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	fields := strings.Fields(string(b[strings.LastIndexByte(string(b), ')')+1:]))
	return fields[19]
}

// standIn is `claude [--resume <id>] …` with STAND_IN_STATUS as its status, or `claude attach <job>`,
// which writes no session file. STAND_IN_STUBBORN ignores SIGTERM. With STAND_IN_RESUME, a `--resume`
// "asks": it runs and writes no session file, as Claude Code while it asks how to resume, or
// "fails": it exits at once.
func standIn(args []string) {
	end := make(chan os.Signal, 1)
	signal.Notify(end, syscall.SIGTERM, syscall.SIGHUP)
	asks := false
	if len(args) > 0 && args[0] == "--resume" {
		switch os.Getenv("STAND_IN_RESUME") {
		case "asks":
			asks = true
		case "fails":
			return
		}
	}
	if !asks && (len(args) == 0 || args[0] != "attach") {
		id := session
		for i, a := range args {
			// A copy (--fork-session) comes after --resume and runs as its own session.
			if a == "--resume" || a == "--session-id" {
				id = args[i+1]
			}
		}
		status := os.Getenv("STAND_IN_STATUS")
		if status == "" {
			status = "idle"
		}
		dir := os.Getenv("CLAUDE_CONFIG_DIR")
		if dir == "" {
			dir = filepath.Join(os.Getenv("HOME"), ".claude")
		}
		cwd, _ := os.Getwd()
		b, _ := json.Marshal(map[string]any{"pid": os.Getpid(), "procStart": startOf(os.Getpid()), "sessionId": id,
			"cwd": cwd, "kind": "interactive", "entrypoint": "cli", "status": status})
		path := filepath.Join(dir, "sessions", strconv.Itoa(os.Getpid())+".json")
		// As one step, so that no reader meets half a file.
		if os.WriteFile(path+".new", b, 0o600) != nil || os.Rename(path+".new", path) != nil {
			os.Exit(1)
		}
		defer os.Remove(path)
	}
	for sig := range end {
		if os.Getenv("STAND_IN_STUBBORN") == "" || sig == syscall.SIGHUP {
			return
		}
	}
}

// adoptWorld is a home with a stand-in claude, a tmux server of the test's own, and a Runner over
// the real /proc.
type adoptWorld struct {
	t                *testing.T
	home, dir, where string
	core             *fakeCore
	r                *Runner
}

func newAdoptWorld(t *testing.T) *adoptWorld {
	t.Helper()
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("no tmux")
	}
	// A socket's path has a short limit, which t.TempDir's long names can pass.
	root, err := os.MkdirTemp("/tmp", "adopt")
	if err != nil {
		t.Fatal(err)
	}
	w := &adoptWorld{t: t, home: filepath.Join(root, "home"), where: root,
		core: &fakeCore{texts: map[string]string{}, reports: map[string]Result{}}}
	w.dir = filepath.Join(w.home, "repo")
	for _, d := range []string{w.dir, filepath.Join(w.home, ".claude", "sessions"), filepath.Join(w.home, "bin")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(self, filepath.Join(w.home, "bin", "claude")); err != nil {
		t.Fatal(err)
	}
	for k, v := range map[string]string{"TMUX_TMPDIR": root, "TMUX": "", "TMUX_PANE": "", "HOME": w.home, "SHELL": "/bin/sh",
		"CLAUDE_CONFIG_DIR": "", "INVOCATION_ID": "",
		// A race build waits a second at its exit.
		"GORACE": "atexit_sleep_ms=0"} {
		t.Setenv(k, v)
	}
	os.Unsetenv("TMUX")
	os.Unsetenv("TMUX_PANE")
	t.Cleanup(func() {
		_ = exec.Command("tmux", "kill-server").Run()
		_ = os.RemoveAll(root)
	})
	w.r = New(Options{Core: w.core, Tmux: tmux.Exec{}, Home: w.home, ConfigDir: filepath.Join(w.home, ".claude"),
		Rows: w.rows, LookPath: func(string) (string, error) { return filepath.Join(w.home, "bin", "claude"), nil },
		Waits: Waits{End: 10 * time.Second, Open: 5 * time.Second, Look: 20 * time.Millisecond}})
	return w
}

// rows are the live sessions as fleetd's scan reads them.
func (w *adoptWorld) rows() []discover.Row {
	return discover.Scan(context.Background(), discover.Options{ConfigDirs: []string{filepath.Join(w.home, ".claude")},
		ProcRoot: "/proc", GitTimeout: time.Second})
}

// start runs the stand-in outside tmux, on a terminal of its own unless piped, and waits until
// its session shows. It answers the process.
func (w *adoptWorld) start(piped bool, env []string, args ...string) *exec.Cmd {
	w.t.Helper()
	cmd := exec.Command(filepath.Join(w.home, "bin", "claude"), args...)
	cmd.Dir, cmd.Env = w.dir, append(os.Environ(), env...)
	if piped {
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		if err := cmd.Start(); err != nil {
			w.t.Fatal(err)
		}
	} else {
		tty, err := pty.Start(cmd)
		if err != nil {
			w.t.Fatal(err)
		}
		w.t.Cleanup(func() { _ = tty.Close() })
	}
	gone := make(chan struct{})
	go func() { _ = cmd.Wait(); close(gone) }()
	w.t.Cleanup(func() { _ = cmd.Process.Kill(); <-gone })
	for deadline := time.Now().Add(5 * time.Second); len(w.rows()) == 0; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			w.t.Fatal("the stand-in's session does not show")
		}
	}
	return cmd
}

func (w *adoptWorld) adopt(stopWork bool) Result {
	s, name := session, "fleet-0a0b0c0d"
	return w.r.run(context.Background(), Command{ID: "a1", Kind: "adopt", SessionID: &s, TmuxSession: &name, StopWork: stopWork})
}

func tmuxSessions() string {
	out, _ := exec.Command("tmux", "list-sessions", "-F", "#{session_name}").Output()
	return strings.TrimSpace(string(out))
}

func alive(cmd *exec.Cmd) bool { return syscall.Kill(cmd.Process.Pid, 0) == nil }

func TestAnAdoptReopensAnIdleSessionInTmuxWithItsFlags(t *testing.T) {
	w := newAdoptWorld(t)
	old := w.start(false, nil, "--dangerously-skip-permissions", "--add-dir", w.home, "--model", "opus", "say hi")
	if got := w.adopt(false); got.Result != "done" || got.TmuxSession != "fleet-0a0b0c0d" {
		t.Fatalf("adopt: %+v", got)
	}
	rows := w.rows()
	if len(rows) != 1 || rows[0].SessionID != session || rows[0].TmuxPane == "" || rows[0].PID == old.Process.Pid || rows[0].Cwd != w.dir {
		t.Fatalf("rows after the adopt: %+v", rows)
	}
	if alive(old) {
		t.Fatal("the old process still runs")
	}
	want := []string{"--resume", session, "--dangerously-skip-permissions", "--add-dir", w.home}
	if got := tmux.Argv("/proc", rows[0].PID)[1:]; !reflect.DeepEqual(got, want) {
		t.Fatalf("reopened with %q, want %q", got, want)
	}
	// Now a person can type into it, and a second adopt has nothing to do.
	if _, err := LivePane(context.Background(), tmux.Exec{}, "/proc", rows, session); err != nil {
		t.Fatal(err)
	}
	if got := w.adopt(false); got.Reason != "already-in-tmux" {
		t.Fatalf("second adopt: %+v", got)
	}
}

// An old, long conversation: Claude Code asks how to resume it, and writes no session file before
// the answer. The person must see that question to answer it.
func TestAnAdoptedSessionThatAsksFirstShowsWithItsPane(t *testing.T) {
	t.Setenv("STAND_IN_RESUME", "asks")
	w := newAdoptWorld(t)
	w.r.o.Waits.Open = 300 * time.Millisecond
	old := w.start(false, nil)
	if got := w.adopt(false); got.Result != "done" || got.TmuxSession != "fleet-0a0b0c0d" {
		t.Fatalf("adopt: %+v", got)
	}
	rows := w.rows()
	if len(rows) != 1 {
		t.Fatalf("rows %+v", rows)
	}
	row := rows[0]
	if row.SessionID != session || !row.Live || row.TmuxPane == "" || row.PID == old.Process.Pid || row.Cwd != w.dir ||
		row.Status != discover.StatusWaiting || row.ConfigDir != filepath.Join(w.home, ".claude") || row.ProcStart != startOf(row.PID) {
		t.Fatalf("row %+v", row)
	}
	p, err := LivePane(context.Background(), tmux.Exec{}, "/proc", rows, session)
	if err != nil || p.ID != row.TmuxPane {
		t.Fatalf("pane %+v %v, want %s", p, err, row.TmuxPane)
	}
	// It opens the conversation: its session file is the row, once.
	b, err := json.Marshal(map[string]any{"pid": row.PID, "procStart": row.ProcStart, "sessionId": session,
		"cwd": w.dir, "kind": "interactive", "entrypoint": "cli", "status": "idle"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(w.home, ".claude", "sessions", strconv.Itoa(row.PID)+".json"), b, 0o600); err != nil {
		t.Fatal(err)
	}
	if rows := w.rows(); len(rows) != 1 || rows[0].Status != "idle" || rows[0].PID != row.PID {
		t.Fatalf("rows once open: %+v", rows)
	}
}

func TestAnAdoptSaysWhenClaudeCodeDidNotStayOpen(t *testing.T) {
	t.Setenv("STAND_IN_RESUME", "fails")
	w := newAdoptWorld(t)
	w.r.o.Waits.Open = 500 * time.Millisecond
	w.start(false, nil)
	if got := w.adopt(false); got.Reason != "not-seen-in-tmux" || got.TmuxSession != "fleet-0a0b0c0d" {
		t.Fatalf("adopt: %+v", got)
	}
	if rows := w.rows(); len(rows) != 0 {
		t.Fatalf("rows %+v", rows)
	}
}

func TestAnAdoptLeavesAWorkingSessionAloneUntilThePersonConfirms(t *testing.T) {
	for _, status := range []string{"busy", "shell", "waiting"} {
		t.Run(status, func(t *testing.T) {
			w := newAdoptWorld(t)
			old := w.start(false, []string{"STAND_IN_STATUS=" + status})
			if got := w.adopt(false); got.Reason != "working" {
				t.Fatalf("adopt: %+v", got)
			}
			if !alive(old) || tmuxSessions() != "" {
				t.Fatalf("touched: alive %v, tmux %q", alive(old), tmuxSessions())
			}
			if got := w.adopt(true); got.Result != "done" {
				t.Fatalf("confirmed adopt: %+v", got)
			}
		})
	}
}

func TestAnAdoptNeverOpensASecondProcessBesideOneThatDoesNotEnd(t *testing.T) {
	w := newAdoptWorld(t)
	w.r.o.Waits.End = 500 * time.Millisecond
	old := w.start(false, []string{"STAND_IN_STUBBORN=1"})
	if got := w.adopt(false); got.Reason != "not-ended" {
		t.Fatalf("adopt: %+v", got)
	}
	if rows := w.rows(); !alive(old) || len(rows) != 1 || rows[0].PID != old.Process.Pid {
		t.Fatalf("rows %+v", rows)
	}
	if left := tmuxSessions(); left != "" {
		t.Fatalf("the tmux session stays: %q", left)
	}
}

func TestAnAdoptThatMayNotEndTheProcessLeavesItAlone(t *testing.T) {
	w := newAdoptWorld(t)
	w.r.o.End = func(int) error { return syscall.EPERM }
	old := w.start(false, nil)
	if got := w.adopt(false); got.Reason != "end-refused" {
		t.Fatalf("adopt: %+v", got)
	}
	if left := tmuxSessions(); !alive(old) || left != "" {
		t.Fatalf("alive %v, tmux %q", alive(old), left)
	}
}

func TestAnAdoptRefusesWhatItCannotBringBack(t *testing.T) {
	for name, c := range map[string]struct {
		piped  bool
		args   []string
		before func(w *adoptWorld)
		reason string
	}{
		"no terminal":                            {piped: true, reason: "no-terminal"},
		"unknown flag":                           {args: []string{"--new-flag"}, reason: "launch-flags"},
		"inline config, which can hold a secret": {args: []string{"--mcp-config", `{"mcpServers":{}}`}, reason: "launch-flags"},
		"tmux name taken": {reason: "name-taken", before: func(w *adoptWorld) {
			if out, err := exec.Command("tmux", "new-session", "-d", "-s", "fleet-0a0b0c0d").CombinedOutput(); err != nil {
				w.t.Fatalf("%v %s", err, out)
			}
		}},
		"folder gone": {reason: "dir-gone", before: func(w *adoptWorld) {
			if err := os.Remove(w.dir); err != nil {
				w.t.Fatal(err)
			}
		}},
	} {
		t.Run(name, func(t *testing.T) {
			w := newAdoptWorld(t)
			old := w.start(c.piped, nil, c.args...)
			if c.before != nil {
				c.before(w)
			}
			if got := w.adopt(true); got.Reason != c.reason {
				t.Fatalf("adopt: %+v, want %s", got, c.reason)
			}
			if !alive(old) {
				t.Fatal("the session was ended")
			}
		})
	}
	w := newAdoptWorld(t)
	if got := w.adopt(true); got.Reason != "session-not-live" {
		t.Fatalf("no session: %+v", got)
	}
}

// Its process inherits the pane of the `claude remote-control` that runs it, which is not its own (#11596).
func TestAnAdoptOfASessionAProgramRunsSaysItHasNoTerminal(t *testing.T) {
	w := newAdoptWorld(t)
	old := w.start(true, []string{"TMUX=/tmp/none/default,1,0", "TMUX_PANE=%11"})
	path := filepath.Join(w.home, ".claude", "sessions", strconv.Itoa(old.Process.Pid)+".json")
	b, err := json.Marshal(map[string]any{"pid": old.Process.Pid, "procStart": startOf(old.Process.Pid), "sessionId": session,
		"cwd": w.dir, "kind": "interactive", "entrypoint": "sdk-cli", "status": "idle"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := w.adopt(true); got.Reason != "no-terminal" || !alive(old) {
		t.Fatalf("adopt: %+v, alive %v", got, alive(old))
	}
}

// A background session goes on in its own process: only an attach client opens in tmux.
func TestAnAdoptAttachesToABackgroundSessionAndEndsNothing(t *testing.T) {
	w := newAdoptWorld(t)
	old := w.start(false, []string{"STAND_IN_STATUS=busy"})
	path := filepath.Join(w.home, ".claude", "sessions", strconv.Itoa(old.Process.Pid)+".json")
	b, err := json.Marshal(map[string]any{"pid": old.Process.Pid, "procStart": startOf(old.Process.Pid), "sessionId": session,
		"cwd": w.dir, "kind": "bg", "entrypoint": "cli", "status": "busy", "jobId": "11111111"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	if rows := w.rows(); rows[0].TmuxPane != "" {
		t.Fatalf("in tmux before: %+v", rows)
	}
	if got := w.adopt(false); got.Result != "done" {
		t.Fatalf("adopt: %+v", got)
	}
	rows := w.rows()
	if !alive(old) || len(rows) != 1 || rows[0].PID != old.Process.Pid || rows[0].TmuxPane == "" {
		t.Fatalf("rows %+v", rows)
	}
	p, err := LivePane(context.Background(), tmux.Exec{}, "/proc", rows, session)
	if err != nil || p.ID != rows[0].TmuxPane {
		t.Fatalf("pane %+v %v, want %s", p, err, rows[0].TmuxPane)
	}
	// The client is closed: the pane holds a shell now, and nothing may be typed into it.
	_ = syscall.Kill(rows[0].TerminalPID("/proc"), syscall.SIGTERM)
	for deadline := time.Now().Add(3 * time.Second); w.rows()[0].TmuxPane != ""; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the row still names the pane")
		}
	}
	if _, err := LivePane(context.Background(), tmux.Exec{}, "/proc", w.rows(), session); err == nil {
		t.Fatal("a send would type into the shell")
	}
}

func TestAZombieHasEnded(t *testing.T) {
	proc := t.TempDir()
	for pid, state := range map[int]string{7: "S", 8: "Z"} {
		dir := filepath.Join(proc, strconv.Itoa(pid))
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		stat := strconv.Itoa(pid) + " (a) Z (b) " + state + strings.Repeat(" 1", 18) + " 500 0"
		if err := os.WriteFile(filepath.Join(dir, "stat"), []byte(stat), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for pid, want := range map[int]bool{7: false, 8: true, 9: true} {
		if got := ended(proc, pid, "500"); got != want {
			t.Errorf("pid %d ended: %v", pid, got)
		}
	}
}

func TestResumeFlags(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "mcp.json"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		argv, want []string
		ok         bool
	}{
		{[]string{"claude"}, nil, true},
		{[]string{"claude", "fix it"}, nil, true},
		{[]string{"node", "/usr/lib/claude/cli.js", "--verbose"}, []string{"--verbose"}, true},
		{[]string{"claude", "--resume", "abc", "--continue", "-n", "x", "--worktree", "--verbose"}, []string{"--verbose"}, true},
		{[]string{"claude", "--permission-mode", "plan"}, nil, true},
		{[]string{"claude", "--permission-mode", "bypassPermissions"}, []string{"--permission-mode", "bypassPermissions"}, true},
		{[]string{"claude", "--allowedTools", "Bash(git *)", "Edit", "--rc"}, []string{"--allowedTools", "Bash(git *)", "Edit", "--rc"}, true},
		{[]string{"claude", "--tools=", "--mcp-config", "mcp.json"}, []string{"--tools=", "--mcp-config", "mcp.json"}, true},
		{[]string{"claude", "--", "--not-a-flag"}, nil, true},
		{[]string{"claude", "--mcp-config", "gone.json"}, nil, false},
		{[]string{"claude", "--settings={\"env\":{}}"}, nil, false},
		{[]string{"claude", "--system-prompt", "be brief"}, nil, false},
		{[]string{"claude", "--add-dir"}, nil, false},
		{[]string{"claude", "--verbose=1"}, nil, false},
		{nil, nil, false},
	} {
		got, ok := ResumeFlags(c.argv, dir)
		if ok != c.ok || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%q: %q %v, want %q %v", c.argv, got, ok, c.want, c.ok)
		}
	}
}
