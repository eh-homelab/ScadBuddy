package afterboot

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"log/slog"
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
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/remotecontrol"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

// TestMain is also the tests' stand-in for Claude Code: a link named claude to this test binary.
func TestMain(m *testing.M) {
	if filepath.Base(os.Args[0]) == "claude" {
		standIn(os.Args[1:])
		return
	}
	os.Exit(m.Run())
}

func home(name string) string { return filepath.Join(os.Getenv("HOME"), name) }

// standIn logs its command line, writes a session file as Claude Code does, and waits. A
// `remote-control` runs the session that follows.
func standIn(args []string) {
	end := make(chan os.Signal, 1)
	signal.Notify(end, syscall.SIGTERM, syscall.SIGHUP, syscall.SIGINT)
	log, _ := os.OpenFile(home("log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	_, _ = log.WriteString(strings.Join(args, " ") + "\n")
	cwd, _ := os.Getwd()
	write := func(id, entrypoint string) {
		b, _ := json.Marshal(map[string]any{"pid": os.Getpid(), "procStart": discover.StartOf("/proc", os.Getpid()), "sessionId": id,
			"cwd": cwd, "kind": "interactive", "entrypoint": entrypoint, "status": "idle"})
		path := home(filepath.Join(".claude", "sessions", strconv.Itoa(os.Getpid())+".json"))
		_ = os.WriteFile(path+".new", b, 0o600)
		_ = os.Rename(path+".new", path)
	}
	switch args[0] {
	case "remote-control":
		c := exec.Command(os.Args[0], "--print", "--sdk-url", "https://example.invalid", "--session-id", strings.TrimPrefix(args[1], "--name="))
		if c.Start() == nil {
			defer func() { _ = c.Process.Kill(); _ = c.Wait() }()
		}
	case "--print":
		write(args[4], "sdk-cli")
	case "--resume", "--session-id":
		write(args[1], "cli")
	}
	<-end
}

func sid(n int) string { return fmt.Sprintf("0b0c0d0e-1111-4222-8333-%012d", n) }

// world is a home with a stand-in claude and a tmux server of the test's own.
type world struct {
	t         *testing.T
	home, dir string
	boot      string
	now       time.Time
	// down is when the machine went down, now unless a test sets it.
	down    time.Time
	k       *Keeper
	folders []remotecontrol.Folder
}

func newWorld(t *testing.T) *world {
	t.Helper()
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("no tmux")
	}
	root, err := os.MkdirTemp("/tmp", "ab") // A socket's path has a short limit.
	if err != nil {
		t.Fatal(err)
	}
	w := &world{t: t, home: filepath.Join(root, "home"), boot: "one", now: time.Now(), folders: []remotecontrol.Folder{}}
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
	if err := os.Symlink(self, w.claude()); err != nil {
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
	w.start()
	return w
}

func (w *world) claude() string { return filepath.Join(w.home, "bin", "claude") }

// start is a start of fleetd.
func (w *world) start() {
	w.k = New(Options{Tmux: tmux.Exec{}, Home: w.home, StateFile: filepath.Join(w.home, "state", "sessions-running.json"),
		BootID: func() string { return w.boot }, Now: func() time.Time { return w.now },
		WentDown: func(string) time.Time { return cmp.Or(w.down, w.now) },
		LookPath: func(string) (string, error) { return w.claude(), nil }})
	w.k.background = func(f func()) { f() }
}

// run starts a claude in the folder, and gives back what ends it.
func (w *world) run(args ...string) func() {
	w.t.Helper()
	c := exec.Command(w.claude(), args...)
	c.Dir = w.dir
	if err := c.Start(); err != nil {
		w.t.Fatal(err)
	}
	stopped := false
	stop := func() {
		if !stopped {
			stopped = true
			_ = c.Process.Signal(syscall.SIGTERM)
			_ = c.Wait()
		}
	}
	w.t.Cleanup(stop)
	return stop
}

// said gives the session a transcript.
func (w *world) said(id string) {
	w.t.Helper()
	path := filepath.Join(w.home, ".claude", "projects", discover.Slug(w.dir), id+".jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		w.t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("{}\n"), 0o600); err != nil {
		w.t.Fatal(err)
	}
}

func (w *world) rows() []discover.Row {
	return discover.Scan(context.Background(), discover.Options{ConfigDirs: []string{filepath.Join(w.home, ".claude")}, ProcRoot: "/proc", GitTimeout: time.Second})
}

// ids are the live sessions, sorted.
func (w *world) ids() []string {
	var out []string
	for _, r := range w.rows() {
		out = append(out, r.SessionID)
	}
	return out
}

// eventually waits for ok while it does each.
func (w *world) eventually(what string, each func(), ok func() bool) {
	w.t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if each != nil {
			each()
		}
		if ok() {
			return
		}
	}
	w.t.Fatalf("not so: %s; log:\n%s", what, w.log())
}

func (w *world) live(ids ...string) {
	w.t.Helper()
	w.eventually(fmt.Sprint("live: ", ids), nil, func() bool { return slices.Equal(w.ids(), ids) })
}

func (w *world) step() {
	on := true
	w.k.Step(context.Background(), &on, &w.folders)
}

func (w *world) log() string {
	b, _ := os.ReadFile(filepath.Join(w.home, "log"))
	return strings.TrimSpace(string(b))
}

func (w *world) clearLog() { _ = os.Remove(filepath.Join(w.home, "log")) }

// reboot is a start of fleetd under another boot id, with an empty log.
func (w *world) reboot() {
	w.boot += "+"
	w.clearLog()
	w.start()
}

func TestSessionsThatRanOpenAgainOnceAfterAReboot(t *testing.T) {
	w := newWorld(t)
	a, b := w.run("--session-id", sid(1), "--dangerously-skip-permissions"), w.run("--session-id", sid(2))
	w.said(sid(1))
	w.said(sid(2))
	w.live(sid(1), sid(2))
	w.k.Seen(w.rows())

	// A restart of fleetd alone opens nothing, also when a session ended meanwhile.
	b()
	w.live(sid(1))
	w.clearLog()
	w.start()
	w.step()
	if got := w.log(); got != "" {
		t.Fatalf("a restart of fleetd opened: %s", got)
	}

	// The shutdown ended both; fleetd saw the end of one.
	w.k.Seen(w.rows())
	a()
	w.live()
	w.reboot()
	w.k.Seen(w.rows())
	w.eventually("both run", w.step, func() bool { return len(w.ids()) == 2 })
	w.step()
	w.step()
	lines := strings.Split(w.log(), "\n")
	slices.Sort(lines)
	want := []string{"--resume " + sid(1) + " --dangerously-skip-permissions", "--resume " + sid(2)}
	if !slices.Equal(lines, want) {
		t.Fatalf("opened %q, want %q", lines, want)
	}
	for _, r := range w.rows() {
		if r.TmuxPane == "" || r.Cwd != w.dir {
			t.Errorf("not in tmux in its folder: %+v", r)
		}
	}
	if len(w.k.st.Reopen) != 0 {
		t.Errorf("still waits: %v", w.k.st.Reopen)
	}
}

func TestASessionAPersonEndedStaysEnded(t *testing.T) {
	w := newWorld(t)
	stop := w.run("--session-id", sid(1))
	w.said(sid(1))
	w.live(sid(1))
	w.k.Seen(w.rows())
	stop()
	w.live()
	w.k.Seen(nil)
	w.now = w.now.Add(endedWithin + time.Second)
	w.k.Seen(nil)
	w.reboot()
	w.step()
	if got := w.log(); got != "" {
		t.Fatalf("opened: %s", got)
	}
}

// fleetd was stopped long before the machine went down: nobody knows what ran then.
func TestAnOldListOpensNothing(t *testing.T) {
	for _, c := range []struct {
		name string
		off  time.Duration
		want string
	}{{"right before", seenWithin - time.Second, "--resume " + sid(1)}, {"long before", seenWithin + time.Second, ""}} {
		t.Run(c.name, func(t *testing.T) {
			w := newWorld(t)
			stop := w.run("--session-id", sid(1))
			w.said(sid(1))
			w.live(sid(1))
			w.k.Seen(w.rows())
			stop()
			w.live()
			w.down = w.now.Add(c.off)
			w.now = w.now.Add(48 * time.Hour) // The machine was off for long, which does not count.
			w.reboot()
			w.eventually("nothing waits", w.step, func() bool { return len(w.k.st.Reopen) == 0 && (c.want == "" || w.log() != "") })
			if got := w.log(); got != c.want {
				t.Fatalf("opened %q, want %q", got, c.want)
			}
		})
	}
}

func TestASessionDoesNotWaitForDays(t *testing.T) {
	w := newWorld(t)
	stop := w.run("--session-id", sid(1))
	w.said(sid(1))
	w.live(sid(1))
	w.k.Seen(w.rows())
	stop()
	w.live()
	w.reboot()
	w.k.Seen(nil) // Core does not answer in this boot.
	w.now = w.now.Add(waitsFor + time.Second)
	w.reboot()
	if len(w.k.st.Reopen) != 0 {
		t.Fatal("read before its first use")
	}
	w.step()
	if got := w.log(); got != "" || len(w.k.st.Reopen) != 0 {
		t.Fatalf("opened %q; waits: %v", got, w.k.st.Reopen)
	}
}

// carried is a world whose session 1 waited through a boot in which core did not answer.
func carried(t *testing.T) *world {
	w := newWorld(t)
	stop := w.run("--session-id", sid(1))
	w.said(sid(1))
	w.live(sid(1))
	w.k.Seen(w.rows())
	stop()
	w.live()
	w.reboot()
	w.k.Seen(nil)
	if len(w.k.st.Reopen) != 1 {
		t.Fatalf("waits: %v", w.k.st.Reopen)
	}
	return w
}

func TestASessionAPersonResumedThemselvesIsNotOpenedAgain(t *testing.T) {
	w := carried(t)
	stop := w.run("--resume", sid(1))
	w.live(sid(1))
	w.k.Seen(w.rows())
	stop()
	w.live()
	w.clearLog()
	w.step()
	if got := w.log(); got != "" || len(w.k.st.Reopen) != 0 {
		t.Fatalf("opened %q; waits: %v", got, w.k.st.Reopen)
	}
}

func TestASlowJournalHoldsNoScanUp(t *testing.T) {
	for _, c := range []struct {
		name string
		off  time.Duration
		want string
	}{{"right before", 0, "--resume " + sid(1)}, {"long before", seenWithin + time.Second, ""}} {
		t.Run(c.name, func(t *testing.T) {
			w := newWorld(t)
			stop := w.run("--session-id", sid(1))
			w.said(sid(1))
			w.live(sid(1))
			w.k.Seen(w.rows())
			stop()
			w.live()
			answers, down := make(chan struct{}), w.now.Add(c.off)
			slow := func(string) time.Time { <-answers; return down }
			restart := func() {
				w.start()
				w.k.o.WentDown, w.k.background = slow, New(Options{}).background
			}
			w.reboot()
			restart()
			for range 3 {
				w.k.Seen(nil)
				w.step()
			}
			// fleetd stops before the journal answers: the next start asks again.
			restart()
			w.k.Seen(nil)
			w.step()
			if got, there := w.k.st.Reopen[sid(1)]; !there || got.Tries != 0 {
				t.Fatalf("before the journal answered: %+v, %t", got, there)
			}
			close(answers)
			w.eventually("nothing waits", w.step, func() bool { return len(w.k.st.Reopen) == 0 && (c.want == "" || w.log() != "") })
			if got := w.log(); got != c.want {
				t.Fatalf("opened %q, want %q", got, c.want)
			}
		})
	}
}

// A session that ends right after fleetd opened it is not opened again, since a person may have ended
// it. The journal says so.
func TestAnOpenedSessionThatEndsAtOnceIsLogged(t *testing.T) {
	const ended = "ended soon after fleetd opened it"
	for _, c := range []struct {
		name string
		// scans tells that a scan sees it run before it ends, and not Step alone.
		scans bool
		after time.Duration
		want  int
	}{{"seen by a scan", true, 0, 1}, {"seen by Step alone", false, 0, 1}, {"much later", true, openWithin + time.Second, 0}} {
		t.Run(c.name, func(t *testing.T) {
			logs := captureLogs(t)
			w := carried(t)
			if c.scans {
				w.eventually("it opens", w.step, func() bool { return w.log() != "" })
				w.live(sid(1))
				w.k.Seen(w.rows())
			} else {
				w.eventually("it runs", w.step, func() bool { return slices.Equal(w.ids(), []string{sid(1)}) && len(w.k.st.Reopen) == 0 })
				w.k.Seen(nil) // A scan that read the rows before it ran.
			}
			if got := strings.Count(logs.String(), ended); got != 0 || len(w.k.st.Reopen) != 0 {
				t.Fatalf("while it runs: %d lines, waits %v", got, w.k.st.Reopen)
			}
			_ = syscall.Kill(w.rows()[0].PID, syscall.SIGTERM)
			w.live()
			w.now = w.now.Add(c.after)
			_ = exec.Command("tmux", "kill-server").Run()
			for range 3 {
				w.k.Seen(w.rows())
				w.step()
			}
			if got := strings.Count(logs.String(), ended); got != c.want || len(w.k.st.Opened) != 0 {
				t.Errorf("%d lines, want %d; watched: %v", got, c.want, w.k.st.Opened)
			}
			if got := w.log(); got != "--resume "+sid(1) {
				t.Errorf("opened %q", got)
			}
		})
	}
}

// captureLogs collects the log lines until the test ends.
func captureLogs(t *testing.T) *bytes.Buffer {
	t.Helper()
	var logs bytes.Buffer
	prev, out, flags := slog.Default(), log.Writer(), log.Flags()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev); log.SetOutput(out); log.SetFlags(flags) })
	return &logs
}

func TestAnOldListDropsWhatStillWaitedToo(t *testing.T) {
	w := carried(t)
	w.down = w.now.Add(seenWithin + time.Second)
	w.reboot()
	w.step()
	if got := w.log(); got != "" || len(w.k.st.Reopen) != 0 {
		t.Fatalf("opened %q; waits: %v", got, w.k.st.Reopen)
	}
}

// A shutdown can end the server before its session.
func TestASessionOutlivesItsServerOnTheList(t *testing.T) {
	w := newWorld(t)
	w.run("remote-control", "--name="+sid(1))
	w.live(sid(1))
	w.k.Seen(w.rows())
	pid := w.rows()[0].PID
	t.Cleanup(func() { _ = syscall.Kill(pid, syscall.SIGKILL) })
	for _, sv := range remotecontrol.Servers("/proc") {
		if sv.Dir == w.dir {
			_ = syscall.Kill(sv.PID, syscall.SIGKILL)
		}
	}
	w.eventually("the server is gone", nil, func() bool {
		return !slices.ContainsFunc(remotecontrol.Servers("/proc"), func(sv remotecontrol.Server) bool { return sv.Dir == w.dir })
	})
	w.k.Seen(w.rows())
	if s := w.k.st.Running[sid(1)]; s.Server != w.dir || !s.Ended.IsZero() {
		t.Fatalf("on the list: %+v", w.k.st.Running)
	}
}

func TestWhereTheJournalHasNoSuchBootItWentDownBeforeThisOne(t *testing.T) {
	if at := wentDown("00000000-0000-4000-8000-000000000001"); at.IsZero() || at.After(time.Now()) {
		t.Fatalf("went down at %v", at)
	}
}

func TestAConversationThatClearLeftStaysClosed(t *testing.T) {
	w := newWorld(t)
	row := discover.Row{SessionID: sid(1), Live: true, PID: os.Getpid(), ProcStart: discover.StartOf("/proc", os.Getpid()), Cwd: w.dir, Entrypoint: "cli"}
	w.k.Seen([]discover.Row{row})
	row.SessionID = sid(2)
	w.k.Seen([]discover.Row{row})
	if _, there := w.k.st.Running[sid(1)]; there || len(w.k.st.Running) != 1 {
		t.Fatalf("running: %v", w.k.st.Running)
	}
}

// linkTo is another path of dir, through a symbolic link beside it.
func linkTo(t *testing.T, dir string) string {
	t.Helper()
	link := dir + "-link"
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	return link
}

func TestARemoteControlSessionIsLeftToAListedFoldersServer(t *testing.T) {
	for _, c := range []struct {
		name    string
		folders func(dir string) []remotecontrol.Folder
		want    string
	}{
		{"listed", func(dir string) []remotecontrol.Folder { return []remotecontrol.Folder{{ID: "f", Dir: dir}} }, ""},
		{"paused", func(dir string) []remotecontrol.Folder {
			return []remotecontrol.Folder{{ID: "f", Dir: dir, Paused: true}}
		}, ""},
		{"not listed", func(string) []remotecontrol.Folder { return nil }, "--resume " + sid(1) + " --remote-control"},
		{"listed by a link", func(dir string) []remotecontrol.Folder {
			return []remotecontrol.Folder{{ID: "f", Dir: linkTo(t, dir)}}
		}, ""},
		{"paused by a link", func(dir string) []remotecontrol.Folder {
			return []remotecontrol.Folder{{ID: "f", Dir: linkTo(t, dir), Paused: true}}
		}, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := newWorld(t)
			stop := w.run("remote-control", "--name="+sid(1))
			w.said(sid(1))
			w.live(sid(1))
			w.k.Seen(w.rows())
			stop()
			w.live()
			w.reboot()
			w.folders = c.folders(w.dir)
			w.eventually("nothing waits", w.step, func() bool { return len(w.k.st.Reopen) == 0 && (c.want == "" || w.log() != "") })
			if got := w.log(); got != c.want {
				t.Fatalf("opened %q, want %q", got, c.want)
			}
		})
	}
}

// A server's sandbox or settings hold its sessions back, so a session opens with them or not at all.
func TestASessionKeepsTheLimitsOfItsServer(t *testing.T) {
	for _, c := range []struct {
		name, want string
		args       func(settings string) []string
	}{
		{"sandbox", "", func(string) []string { return []string{"--sandbox"} }},
		{"settings", "--resume " + sid(1) + " --remote-control --settings SETTINGS",
			func(f string) []string { return []string{"--spawn", "same-dir", "--settings", f} }},
		// A session in a worktree runs in another folder than its server.
		{"settings by a relative path", "--resume " + sid(1) + " --remote-control --settings SETTINGS",
			func(f string) []string { return []string{"--settings", "../" + filepath.Base(f)} }},
		{"settings by a relative path after =", "--resume " + sid(1) + " --remote-control --settings=SETTINGS",
			func(f string) []string { return []string{"--settings=../" + filepath.Base(f)} }},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := newWorld(t)
			settings := w.settings()
			stop := w.run(append([]string{"remote-control", "--name=" + sid(1)}, c.args(settings)...)...)
			w.said(sid(1))
			w.live(sid(1))
			w.k.Seen(w.rows())
			stop()
			w.live()
			w.reboot()
			w.eventually("nothing waits", w.step, func() bool { return len(w.k.st.Reopen) == 0 && (c.want == "" || w.log() != "") })
			if got := strings.ReplaceAll(w.log(), settings, "SETTINGS"); got != c.want {
				t.Fatalf("opened %q, want %q", got, c.want)
			}
		})
	}
}

// settings writes a settings file.
func (w *world) settings() string {
	w.t.Helper()
	path := filepath.Join(w.home, "settings.json")
	if err := os.WriteFile(path, []byte("{}"), 0o600); err != nil {
		w.t.Fatal(err)
	}
	return path
}

func TestAnOptionsFileThatIsGoneKeepsTheSessionClosed(t *testing.T) {
	w := newWorld(t)
	settings := w.settings()
	stop := w.run("--session-id", sid(1), "--settings", settings)
	w.said(sid(1))
	w.live(sid(1))
	w.k.Seen(w.rows())
	stop()
	w.live()
	if err := os.Remove(settings); err != nil {
		t.Fatal(err)
	}
	w.reboot()
	w.step()
	if got := w.log(); got != "" || len(w.k.st.Reopen) != 0 {
		t.Fatalf("opened %q, waits %v", got, w.k.st.Reopen)
	}
}

func TestAnAgentSDKSessionStaysItsPrograms(t *testing.T) {
	w := newWorld(t)
	w.k.Seen([]discover.Row{{SessionID: sid(1), PID: os.Getpid(), Cwd: w.dir, Entrypoint: "sdk-py"}})
	if len(w.k.st.Running) != 0 {
		t.Fatalf("running: %v", w.k.st.Running)
	}
}

func TestABackgroundSessionIsAttached(t *testing.T) {
	w := newWorld(t)
	w.k.Seen([]discover.Row{{SessionID: sid(1), PID: os.Getpid(), Cwd: w.dir, ConfigDir: filepath.Join(w.home, ".claude"), Kind: discover.KindBackground, Job: "ab12", Entrypoint: "cli"}})
	w.reboot()
	w.eventually("nothing waits", w.step, func() bool { return len(w.k.st.Reopen) == 0 && w.log() != "" })
	if got := w.log(); got != "attach ab12" {
		t.Fatalf("opened %q", got)
	}
}

func TestAFewOpenAtATimeAndAnEmptyOneNot(t *testing.T) {
	w := newWorld(t)
	// None comes to run: a script is not taken for Claude Code while it logs its command line.
	if err := os.Remove(w.claude()); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(w.claude(), []byte("#!/bin/sh\necho \"$@\" >> \"$HOME/log\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	var rows []discover.Row
	for n := range atOnce + 2 {
		rows = append(rows, discover.Row{SessionID: sid(n), PID: 1 << 21, Cwd: w.dir, ConfigDir: filepath.Join(w.home, ".claude"), Entrypoint: "cli"})
		if n > 0 {
			w.said(sid(n))
		}
	}
	w.k.Seen(rows)
	for id, s := range w.k.st.Running {
		s.Unknown = false // Their processes do not exist, so neither do their command lines.
		w.k.st.Running[id] = s
	}
	w.k.save()
	w.reboot()
	opened := func() int { return len(strings.Fields(w.log())) / 2 }
	w.eventually("the first ones open", w.step, func() bool { return opened() == atOnce })
	w.step()
	if got := opened(); got != atOnce {
		t.Fatalf("%d opened at once", got)
	}
	if strings.Contains(w.log(), sid(0)) {
		t.Fatal("a session with no conversation was opened")
	}
	// They did not stay open: they are given up, once each, and the next one gets its turn.
	w.now = w.now.Add(openWithin + time.Second)
	w.eventually("the last one opens", w.step, func() bool { return opened() == atOnce+1 })
}

func TestWhatFleetdCannotOpenAsItWasStaysClosed(t *testing.T) {
	w := newWorld(t)
	stop := w.run("--session-id", sid(1), "--an-option-of-later")
	w.said(sid(1))
	w.live(sid(1))
	w.k.Seen(w.rows())
	stop()
	w.live()
	w.reboot()
	w.step()
	if got := w.log(); got != "" || len(w.k.st.Reopen) != 0 {
		t.Fatalf("opened %q, waits %v", got, w.k.st.Reopen)
	}
}

func TestCoresSettingDecides(t *testing.T) {
	w := newWorld(t)
	stop := w.run("--session-id", sid(1))
	w.said(sid(1))
	w.live(sid(1))
	w.k.Seen(w.rows())
	stop()
	w.live()
	w.reboot()
	on, off := true, false
	// Until core says, they wait.
	w.k.Step(context.Background(), nil, &w.folders)
	w.k.Step(context.Background(), &on, nil)
	if len(w.k.st.Reopen) != 1 {
		t.Fatalf("waits: %v", w.k.st.Reopen)
	}
	w.k.Step(context.Background(), &off, &w.folders)
	w.step()
	if got := w.log(); got != "" {
		t.Fatalf("opened with the setting off: %s", got)
	}
}
