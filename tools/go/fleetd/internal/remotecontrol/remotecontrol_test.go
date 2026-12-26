package remotecontrol

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

const session = "0b0c0d0e-1111-4222-8333-444455556666"

// TestMain is also the tests' stand-in for Claude Code: a link named claude to this test binary.
func TestMain(m *testing.M) {
	if filepath.Base(os.Args[0]) == "claude" {
		standIn(os.Args[1:])
		return
	}
	os.Exit(m.Run())
}

func home(name string) string { return filepath.Join(os.Getenv("HOME"), name) }

// standIn is `claude remote-control`, which shows $HOME/screen, logs its start, and runs the session
// that $HOME/serves names; the session such a server runs; or `claude --resume`.
func standIn(args []string) {
	end := make(chan os.Signal, 1)
	signal.Notify(end, syscall.SIGTERM, syscall.SIGHUP, syscall.SIGINT)
	log, _ := os.OpenFile(home("log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	cwd, _ := os.Getwd()
	switch args[0] {
	case "remote-control":
		_, _ = log.WriteString(strings.Join(args, " ") + "\n")
		if b, err := os.ReadFile(home("exits")); err == nil {
			_, _ = os.Stdout.Write(b)
			return
		}
		screen, _ := os.ReadFile(home("screen"))
		_, _ = os.Stdout.Write(screen)
		if id, err := os.ReadFile(home("serves")); err == nil && slices.Contains(args, "--spawn") {
			c := exec.Command(os.Args[0], "--print", "--sdk-url", "https://example.invalid", "--session-id", string(id))
			if c.Start() == nil {
				defer func() { _ = c.Process.Kill(); _ = c.Wait() }()
			}
		}
	case "--print":
		writeSession(cwd, args[4], "sdk-cli")
		go endWithParent(end)
	case "--resume":
		_, _ = log.WriteString(strings.Join(args, " ") + "\n")
		writeSession(cwd, args[1], "cli")
	}
	<-end
}

// endWithParent ends a session whose server was killed, which would else outlive the test.
func endWithParent(end chan<- os.Signal) {
	for parent := os.Getppid(); os.Getppid() == parent; time.Sleep(100 * time.Millisecond) {
		if _, err := os.Stat(os.Getenv("HOME")); err != nil {
			break
		}
	}
	end <- syscall.SIGTERM
}

func writeSession(cwd, id, entrypoint string) {
	b, _ := json.Marshal(map[string]any{"pid": os.Getpid(), "procStart": discover.StartOf("/proc", os.Getpid()), "sessionId": id,
		"cwd": cwd, "kind": "interactive", "entrypoint": entrypoint, "status": "idle"})
	path := home(filepath.Join(".claude", "sessions", strconv.Itoa(os.Getpid())+".json"))
	_ = os.WriteFile(path+".new", b, 0o600)
	_ = os.Rename(path+".new", path)
}

type fakeCore struct {
	reports [][]Status
	err     error
}

func (f *fakeCore) ReportFolders(_ context.Context, s []Status) error {
	if f.err != nil {
		return f.err
	}
	f.reports = append(f.reports, slices.Clone(s))
	return nil
}

// world is a home with a stand-in claude and a tmux server of the test's own.
type world struct {
	t         *testing.T
	home, dir string
	login     string
	now       time.Time
	core      *fakeCore
	k         *Keeper
	list      []Folder
}

func newWorld(t *testing.T) *world {
	t.Helper()
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("no tmux")
	}
	// A socket's path has a short limit, which t.TempDir's long names can pass.
	root, err := os.MkdirTemp("/tmp", "rc")
	if err != nil {
		t.Fatal(err)
	}
	w := &world{t: t, home: filepath.Join(root, "home"), login: "one|org", now: time.Now(), core: &fakeCore{}}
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
		"CLAUDE_CONFIG_DIR": "", "INVOCATION_ID": "", "GORACE": "atexit_sleep_ms=0"} {
		t.Setenv(k, v)
	}
	os.Unsetenv("TMUX")
	os.Unsetenv("TMUX_PANE")
	t.Cleanup(func() {
		_ = exec.Command("tmux", "kill-server").Run()
		_ = os.RemoveAll(root)
	})
	w.write("screen", "Spawn mode: same-dir\n·✔︎· Connected · repo\n")
	w.list = []Folder{{ID: "f1", Dir: w.dir, Mode: "same-dir"}}
	w.k = w.keeper()
	return w
}

// keeper is a Keeper as a start of fleetd makes it.
func (w *world) keeper() *Keeper {
	return New(Options{Core: w.core, Tmux: tmux.Exec{}, Home: w.home, ConfigDir: filepath.Join(w.home, ".claude"),
		StateFile: filepath.Join(w.home, "state", "remote-control.json"), Login: func(string) string { return w.login },
		Now:      func() time.Time { return w.now },
		LookPath: func(string) (string, error) { return filepath.Join(w.home, "bin", "claude"), nil }})
}

func (w *world) write(name, text string) {
	w.t.Helper()
	path := filepath.Join(w.home, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		w.t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		w.t.Fatal(err)
	}
}

func (w *world) log() string {
	b, _ := os.ReadFile(filepath.Join(w.home, "log"))
	return strings.TrimSpace(string(b))
}

// step runs one Step and answers the first folder's state and reason.
func (w *world) step() string {
	w.t.Helper()
	w.k.sentAt = time.Time{}
	w.k.Step(context.Background(), &w.list)
	if len(w.list) == 0 || len(w.core.reports) == 0 {
		return ""
	}
	s := w.core.reports[len(w.core.reports)-1][0]
	return strings.TrimSpace(s.State + " " + s.Reason)
}

// until steps until the folder reads as want.
func (w *world) until(want string) {
	w.t.Helper()
	got := ""
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if got = w.step(); got == want {
			return
		}
	}
	w.t.Fatalf("state %q, want %q; log:\n%s", got, want, w.log())
}

// eventually waits for ok while it steps.
func (w *world) eventually(what string, ok func() bool) {
	w.t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		w.step()
		if ok() {
			return
		}
	}
	w.t.Fatalf("not so: %s; log:\n%s", what, w.log())
}

func (w *world) servers() []proc {
	var out []proc
	for _, p := range readServers("/proc") {
		if p.cwd == w.dir {
			out = append(out, p)
		}
	}
	return out
}

func (w *world) running(id string) int {
	return len(discover.Running(filepath.Join(w.home, ".claude"), "/proc", id))
}

// serves has the next server run session, whose conversation has a transcript.
func (w *world) serves() {
	w.write("serves", session)
	w.write(filepath.Join(".claude", "projects", discover.Slug(w.dir), session+".jsonl"), "{}\n")
}

// status sets the status that the running session's file says.
func (w *world) status(status string) {
	w.t.Helper()
	for _, pid := range discover.Running(filepath.Join(w.home, ".claude"), "/proc", session) {
		name := filepath.Join(".claude", "sessions", strconv.Itoa(pid)+".json")
		b, err := os.ReadFile(filepath.Join(w.home, name))
		if err != nil {
			w.t.Fatal(err)
		}
		var f map[string]any
		if err := json.Unmarshal(b, &f); err != nil {
			w.t.Fatal(err)
		}
		f["status"] = status
		b, _ = json.Marshal(f)
		w.write(name, string(b))
	}
}

func TestAListedFolderHasAServerThatStartsAgainWhenItIsKilled(t *testing.T) {
	w := newWorld(t)
	w.serves()
	if got := w.step(); got != Starting {
		t.Fatalf("first step: %q", got)
	}
	w.until(Connected)
	w.eventually("the session runs", func() bool { return w.running(session) == 1 })
	if got := w.log(); got != "remote-control --spawn same-dir" {
		t.Fatalf("started with %q", got)
	}
	first := w.servers()[0].pid
	_ = syscall.Kill(first, syscall.SIGKILL)
	w.eventually("it ended", func() bool { return len(w.servers()) == 0 })
	if len(w.servers()) != 0 {
		t.Fatal("it started again before the wait")
	}
	w.now = w.now.Add(slowShell)
	w.until(Connected)
	if now := w.servers(); len(now) != 1 || now[0].pid == first {
		t.Fatalf("servers %+v, the first was %d", now, first)
	}
	// Claude Code brings the sessions back itself.
	if strings.Contains(w.log(), "--resume") {
		t.Fatalf("fleetd resumed a session of the same account:\n%s", w.log())
	}
}

func TestARestartOfFleetdKeepsTheServer(t *testing.T) {
	w := newWorld(t)
	w.until(Connected)
	pid := w.servers()[0].pid
	w.k = w.keeper()
	w.until(Connected)
	if now := w.servers(); len(now) != 1 || now[0].pid != pid {
		t.Fatalf("servers %+v, want %d", now, pid)
	}
}

func TestALoginChangeWaitsUntilIdleAndOpensTheSessionsAgain(t *testing.T) {
	w := newWorld(t)
	w.serves()
	w.until(Connected)
	w.eventually("the session runs", func() bool { return w.running(session) == 1 })
	w.status("busy")
	first := w.servers()[0].pid

	w.login = "two|org"
	for range 5 {
		if got := w.step(); got != "waiting-for-idle sessions-busy" {
			t.Fatalf("while a session works: %q", got)
		}
	}
	if now := w.servers(); len(now) != 1 || now[0].pid != first {
		t.Fatalf("a busy session's server ended: %+v", now)
	}

	// Idle, and fleetd stops right after it asked the server to end: the state file knows the session.
	w.status("idle")
	if err := os.Remove(filepath.Join(w.home, "serves")); err != nil {
		t.Fatal(err)
	}
	if got := w.step(); got != "waiting-for-idle restarting" {
		t.Fatalf("idle: %q", got)
	}
	w.k = w.keeper()
	w.until(Connected)
	if now := w.servers(); len(now) != 1 || now[0].pid == first {
		t.Fatalf("servers %+v, the first was %d", now, first)
	}
	w.eventually("the session was opened again", func() bool { return w.running(session) == 1 && len(w.k.servers[w.dir].Reopen) == 0 })
	for range 5 {
		w.step()
	}
	if n := strings.Count(w.log(), "--resume "+session+" --remote-control"); n != 1 || w.running(session) != 1 {
		t.Fatalf("resumed %d times, %d processes:\n%s", n, w.running(session), w.log())
	}
	if got := w.step(); got != Connected {
		t.Fatalf("after: %q", got)
	}
}

// slowTmux types nothing for a resume, as a shell that has not come up yet.
type slowTmux struct{ resumes *int }

func (s slowTmux) Run(ctx context.Context, stdin []byte, args ...string) ([]byte, error) {
	if strings.Contains(string(stdin), "--resume") {
		*s.resumes++
		return nil, nil
	}
	if *s.resumes > 0 && (args[0] == "paste-buffer") {
		return nil, nil
	}
	return tmux.Exec{}.Run(ctx, stdin, args...)
}

func TestASlowShellIsNotGivenASecondResume(t *testing.T) {
	w := newWorld(t)
	w.serves()
	w.until(Connected)
	w.eventually("the session runs", func() bool { return w.running(session) == 1 })
	resumes := 0
	w.k.o.Tmux = slowTmux{&resumes}
	_ = os.Remove(filepath.Join(w.home, "serves"))
	w.login = "two|org"
	w.eventually("the resume was typed", func() bool { return resumes == 1 })
	for range 5 {
		w.step()
	}
	w.now = w.now.Add(2 * slowShell)
	w.until("connected " + notReopened)
	if resumes != 1 {
		t.Fatalf("typed %d times", resumes)
	}
}

func TestAModeChangeLeavesTheSessionsToClaudeCode(t *testing.T) {
	w := newWorld(t)
	w.serves()
	w.until(Connected)
	w.eventually("the session runs", func() bool { return w.running(session) == 1 })
	w.list[0].Mode = "worktree"
	w.eventually("it runs in the new mode", func() bool { return strings.HasSuffix(w.log(), "remote-control --spawn worktree") })
	w.until(Connected)
	if strings.Contains(w.log(), "--resume") {
		t.Fatalf("log:\n%s", w.log())
	}
}

func TestAFolderTakenOffTheListLosesOnlyFleetdsServer(t *testing.T) {
	w := newWorld(t)
	other := filepath.Join(w.home, "other")
	if err := os.Mkdir(other, 0o755); err != nil {
		t.Fatal(err)
	}
	theirs := exec.Command(filepath.Join(w.home, "bin", "claude"), "remote-control")
	theirs.Dir = other
	if err := theirs.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = theirs.Process.Kill(); _ = theirs.Wait() })
	w.serves()
	w.until(Connected)
	w.eventually("the session runs", func() bool { return w.running(session) == 1 })

	// A person's own server keeps its folder.
	w.list = []Folder{{ID: "f2", Dir: other, Mode: "same-dir"}, w.list[0]}
	w.until(OtherServer)

	w.status("busy")
	w.list = w.list[:1]
	for range 5 {
		w.step()
	}
	if len(w.servers()) != 1 {
		t.Fatal("a busy session's server ended")
	}
	w.status("idle")
	w.eventually("its server ended", func() bool { return len(w.servers()) == 0 && len(w.k.servers) == 0 })
	if syscall.Kill(theirs.Process.Pid, 0) != nil {
		t.Fatal("a person's server ended")
	}
}

func TestAPromptIsReportedAndNotAnswered(t *testing.T) {
	for _, c := range []struct{ want, screen string }{
		{"waiting-for-person folder-trust", "  │ Files here can run code and change settings without asking.\n  Trust this folder?\n  ❯ No, cancel\n    Yes, I trust this folder\n"},
		{"waiting-for-person folder-trust", "Remote Control starts Claude Code sessions in this folder\nTrust /a/long\n/folder? [y/N] "},
		{"waiting-for-person first-use", "Remote Control lets you…\nEnable Remote Control? (y/n) "},
	} {
		w := newWorld(t)
		w.write("screen", c.screen)
		w.until(c.want)
		if strings.Contains(w.log(), "\n") {
			t.Fatalf("log:\n%s", w.log())
		}
		_ = exec.Command("tmux", "kill-server").Run()
	}
	w := newWorld(t)
	w.write("screen", "Something new\n")
	w.eventually("it runs", func() bool { return len(w.servers()) == 1 })
	w.now = w.now.Add(quietFor + time.Second)
	if got := w.step(); got != "waiting-for-person look-at-terminal" {
		t.Fatalf("an unknown screen: %q", got)
	}
}

func TestAServerThatReconnectedIsConnected(t *testing.T) {
	for _, c := range []struct{ want, screen string }{
		{"connected", "Spawn mode: same-dir (saved for this folder) · w to change\n[16:12:09] Reconnected after 1m 11s\n"},
		{"starting", "[16:12:09] Reconnected after 46s\n·|· Reconnecting · retrying in 2s\n"},
	} {
		t.Run(c.want, func(t *testing.T) {
			w := newWorld(t)
			w.write("screen", c.screen)
			w.eventually("it runs", func() bool { return len(w.servers()) == 1 })
			w.now = w.now.Add(quietFor + time.Second)
			w.until(c.want)
		})
	}
}

func TestAServerThatEndsAtOnceWaitsLongerEachTime(t *testing.T) {
	w := newWorld(t)
	w.write("exits", "Error: You must be logged in to use Remote Control.\n")
	starts := func() int { return strings.Count(w.log(), "remote-control") }
	w.eventually("the first start", func() bool { return starts() == 1 })
	w.now = w.now.Add(slowShell)
	w.eventually("the second start", func() bool { return starts() == 2 })
	w.now = w.now.Add(slowShell)
	w.until("failed not-logged-in")
	if starts() != 2 {
		t.Fatalf("%d starts", starts())
	}
	w.now = w.now.Add(slowShell)
	w.eventually("the third start", func() bool { return starts() == 3 })
}

func TestNothingChangesWithoutAListOrWhilePausedOrOff(t *testing.T) {
	w := newWorld(t)
	w.until(Connected)
	w.k.Step(context.Background(), nil)
	w.list[0].Paused, w.login = true, "two|org"
	for range 5 {
		if got := w.step(); got != Connected {
			t.Fatalf("paused: %q", got)
		}
	}
	_ = syscall.Kill(w.servers()[0].pid, syscall.SIGKILL)
	w.now = w.now.Add(time.Hour)
	w.until("failed paused")
	w.k.o.Off = true
	if got := w.step(); got != "failed tmux-off" || len(w.servers()) != 0 {
		t.Fatalf("off: %q, %d servers", got, len(w.servers()))
	}
}

func TestWithNoTmuxAServerThatRunsIsStillReported(t *testing.T) {
	w := newWorld(t)
	w.until(Connected)
	pid := w.servers()[0].pid
	w.k = w.keeper()
	w.k.o.Off = true
	w.login, w.list[0].Mode = "two|org", "worktree" // Without --no-tmux either would restart it.
	for range 3 {
		if got := w.step(); got != Connected {
			t.Fatalf("a server that runs: %q", got)
		}
	}
	if now := w.servers(); len(now) != 1 || now[0].pid != pid {
		t.Fatalf("servers %+v, want %d", now, pid)
	}
	w.write("state/remote-control.json", "{")
	w.k = w.keeper()
	w.k.o.Off = true
	if got := w.step(); got != "failed tmux-off" {
		t.Fatalf("with a state that does not read: %q", got)
	}
}

func TestAStateThatDoesNotReadStopsTheKeeper(t *testing.T) {
	w := newWorld(t)
	w.write("state/remote-control.json", "{")
	w.step()
	if w.log() != "" || tmuxThere() {
		t.Fatal("a server started")
	}
}

func tmuxThere() bool { return exec.Command("tmux", "has-session").Run() == nil }

func TestAReportIsSentWhenItChangesAndAgainAfterAFailure(t *testing.T) {
	core := &fakeCore{err: errors.New("no")}
	now := time.Now()
	k := New(Options{Core: core, Now: func() time.Time { return now }})
	s := []Status{{ID: "a", State: Connected}}
	k.report(context.Background(), s)
	core.err = nil
	k.report(context.Background(), s)
	k.report(context.Background(), s)
	if len(core.reports) != 1 {
		t.Fatalf("%d reports", len(core.reports))
	}
	now = now.Add(reportEvery)
	k.report(context.Background(), s)
	if len(core.reports) != 2 {
		t.Fatalf("%d reports after the interval", len(core.reports))
	}
}
