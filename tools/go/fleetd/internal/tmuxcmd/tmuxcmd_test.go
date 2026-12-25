package tmuxcmd

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

const session = "11111111-1111-4111-8111-111111111111"

// fakeCore is core's command routes in memory.
type fakeCore struct {
	waiting  []Command
	texts    map[string]string // a send's text, handed over once by Claim
	claimed  []string
	reports  map[string]Result
	failNext error // the next Report's answer
}

func (f *fakeCore) Commands(context.Context) ([]Command, error) {
	var out []Command
	for _, c := range f.waiting {
		c.Text = nil
		out = append(out, c)
	}
	return out, nil
}

func (f *fakeCore) Claim(_ context.Context, id string) (Command, error) {
	for i, c := range f.waiting {
		if c.ID != id {
			continue
		}
		f.waiting = append(f.waiting[:i], f.waiting[i+1:]...)
		f.claimed = append(f.claimed, id)
		if t, ok := f.texts[id]; ok {
			c.Text = &t
			delete(f.texts, id)
		}
		return c, nil
	}
	return Command{}, &registry.ProblemError{Status: 409, Reason: "not-pending"}
}

func (f *fakeCore) Report(_ context.Context, id string, r Result) error {
	if err := f.failNext; err != nil {
		f.failNext = nil
		return err
	}
	f.reports[id] = r
	return nil
}

// fakeTmux records each call; list-panes names pane %4 of pid 4242.
type fakeTmux struct {
	calls [][]string
	stdin []string
	fail  string // a subcommand that fails
	pane  []byte // capture-pane's output, when set
}

func (f *fakeTmux) Run(_ context.Context, stdin []byte, args ...string) ([]byte, error) {
	f.calls = append(f.calls, args)
	f.stdin = append(f.stdin, string(stdin))
	for _, a := range args {
		if a == f.fail {
			return nil, errors.New("tmux failed")
		}
		if a == "list-panes" {
			return []byte("%4 4242\n"), nil
		}
		if a == "has-session" {
			return nil, errors.New("can't find session")
		}
		if a == "capture-pane" && f.pane != nil {
			return f.pane, nil
		}
		if a == "capture-pane" {
			return []byte("\x1b[1m> \x1b[0mhello\n"), nil
		}
	}
	return nil, nil
}

type world struct {
	core *fakeCore
	tmux *fakeTmux
	home string
	r    *Runner
	rows []discover.Row
}

func newWorld(t *testing.T, off bool) *world {
	t.Helper()
	root := t.TempDir()
	proc := filepath.Join(root, "proc")
	pidDir := filepath.Join(proc, "4242")
	if err := os.MkdirAll(pidDir, 0o755); err != nil {
		t.Fatal(err)
	}
	write := func(p, s string) {
		if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(pidDir, "stat"), "4242 (claude) S 1 1 1 0")
	write(filepath.Join(pidDir, "environ"), "TMUX=/tmp/tmux-1000/default,1,0\x00TMUX_PANE=%4\x00")
	home := filepath.Join(root, "home")
	for _, d := range []string{filepath.Join(home, "repos", "x"), filepath.Join(home, ".local", "bin")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(home, ".local", "bin", "claude"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	w := &world{core: &fakeCore{texts: map[string]string{}, reports: map[string]Result{}}, tmux: &fakeTmux{}, home: home}
	w.rows = []discover.Row{{SessionID: session, Live: true, PID: 4242}}
	w.r = New(Options{Core: w.core, Tmux: w.tmux, ProcRoot: proc, Home: home, ConfigDir: filepath.Join(home, ".claude"),
		Off: off, Rows: func() []discover.Row { return w.rows },
		LookPath: func(string) (string, error) { return "", exec.ErrNotFound }})
	return w
}

func (w *world) send(id, text string) {
	s := session
	w.core.waiting = append(w.core.waiting, Command{ID: id, Kind: "send", SessionID: &s})
	w.core.texts[id] = text
}

func (w *world) spawn(id, dir string) {
	name := "fleet-" + id
	w.core.waiting = append(w.core.waiting, Command{ID: id, Kind: "spawn", Dir: &dir, TmuxSession: &name})
}

func TestASendTypesTheClaimedTextIntoTheSessionsPane(t *testing.T) {
	w := newWorld(t, false)
	w.send("c1", "run the tests\nthen report")
	w.r.Run(context.Background(), 1)
	if got := w.core.reports["c1"]; got.Result != "done" {
		t.Fatalf("report %+v", got)
	}
	var pasted bool
	for i, c := range w.tmux.calls {
		if strings.Contains(strings.Join(c, " "), "load-buffer") && w.tmux.stdin[i] == "run the tests\nthen report" {
			pasted = true
		}
	}
	last := strings.Join(w.tmux.calls[len(w.tmux.calls)-1], " ")
	if !pasted || last != "-S /tmp/tmux-1000/default send-keys -t %4 Enter" {
		t.Fatalf("calls %v", w.tmux.calls)
	}
	// Run again: the command is not run twice.
	n := len(w.tmux.calls)
	w.r.Run(context.Background(), 1)
	if len(w.tmux.calls) != n || len(w.core.claimed) != 1 {
		t.Fatalf("ran again: %v", w.tmux.calls[n:])
	}
}

func TestASendToASessionThatIsNotLiveOrNotInTmuxFails(t *testing.T) {
	w := newWorld(t, false)
	w.rows = []discover.Row{}
	w.send("c1", "hi")
	w.r.Run(context.Background(), 1)
	if got := w.core.reports["c1"]; got.Result != "failed" || got.Reason != "session-not-live" {
		t.Fatalf("report %+v", got)
	}
	w.rows = []discover.Row{{SessionID: session, Live: true, PID: 999}}
	w.send("c2", "hi")
	w.r.Run(context.Background(), 1)
	if got := w.core.reports["c2"]; got.Reason != "not-in-tmux" {
		t.Fatalf("report %+v", got)
	}
	if len(w.tmux.calls) != 0 {
		t.Fatalf("typed: %v", w.tmux.calls)
	}
}

func TestASpawnStartsClaudeInADetachedSessionInTheHome(t *testing.T) {
	w := newWorld(t, false)
	dir := filepath.Join(w.home, "repos", "x")
	w.spawn("c1", dir)
	w.r.Run(context.Background(), 1)
	if got := w.core.reports["c1"]; got.Result != "done" || got.TmuxSession != "fleet-c1" {
		t.Fatalf("report %+v", got)
	}
	newSession := strings.Join(w.tmux.calls[1], " ")
	if newSession != "new-session -d -s fleet-c1 -c "+dir {
		t.Fatalf("new-session: %s", newSession)
	}
	claude := filepath.Join(w.home, ".local", "bin", "claude")
	if w.tmux.stdin[2] != "'"+claude+"'" {
		t.Fatalf("typed %q", w.tmux.stdin[2])
	}
}

func TestASpawnWithAPromptLoadsItIntoABufferAndTypesNoneOfIt(t *testing.T) {
	w := newWorld(t, false)
	dir := filepath.Join(w.home, "repos", "x")
	w.spawn("c1", dir)
	prompt := "fix #12's test\n\tthen open a PR"
	w.core.texts["c1"] = prompt
	w.r.Run(context.Background(), 1)
	if got := w.core.reports["c1"]; got.Result != "done" {
		t.Fatalf("report %+v", got)
	}
	if w.tmux.calls[2][0] != "load-buffer" || w.tmux.stdin[2] != prompt {
		t.Fatalf("load-buffer %v %q", w.tmux.calls[2], w.tmux.stdin[2])
	}
	buf := w.tmux.calls[2][2]
	claude := filepath.Join(w.home, ".local", "bin", "claude")
	want := "'" + claude + "' -- \"$(tmux show-buffer -b " + buf + " && tmux delete-buffer -b " + buf + ")\""
	if w.tmux.stdin[3] != want {
		t.Fatalf("typed %q, want %q", w.tmux.stdin[3], want)
	}
}

func TestASpawnOpensTheSessionWithTheIDCoreNamed(t *testing.T) {
	w := newWorld(t, false)
	w.spawn("c1", filepath.Join(w.home, "repos", "x"))
	id := "0B7E9D5C-1F7D-4C39-9B55-6F1D2C3B4A59"
	w.core.waiting[0].CopySessionID = &id
	w.r.Run(context.Background(), 1)
	if got := w.core.reports["c1"]; got.Result != "done" {
		t.Fatalf("report %+v", got)
	}
	want := "'" + filepath.Join(w.home, ".local", "bin", "claude") + "' --session-id '" + strings.ToLower(id) + "'"
	if w.tmux.stdin[2] != want {
		t.Fatalf("typed %q, want %q", w.tmux.stdin[2], want)
	}
}

func TestASpawnOutsideTheHomeFails(t *testing.T) {
	w := newWorld(t, false)
	outside := t.TempDir()
	link := filepath.Join(w.home, "repos", "out")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	for i, dir := range []string{outside, link, filepath.Join(w.home, "repos", "x", "..", "..", ".."),
		filepath.Join(w.home, "missing"), "relative"} {
		id := "c" + strconv.Itoa(i)
		w.spawn(id, dir)
		w.r.Run(context.Background(), 1)
		if got := w.core.reports[id]; got.Reason != "outside-home" {
			t.Errorf("%s: %+v", dir, got)
		}
	}
	if len(w.tmux.calls) != 0 {
		t.Fatalf("calls %v", w.tmux.calls)
	}
}

func TestNoTmuxFailsEveryCommandAndTypesNothing(t *testing.T) {
	w := newWorld(t, true)
	w.send("c1", "hi")
	w.spawn("c2", filepath.Join(w.home, "repos", "x"))
	w.r.Run(context.Background(), 2)
	for _, id := range []string{"c1", "c2"} {
		if got := w.core.reports[id]; got.Reason != "tmux-off" {
			t.Errorf("%s: %+v", id, got)
		}
	}
	if len(w.tmux.calls) != 0 {
		t.Fatalf("calls %v", w.tmux.calls)
	}
}

func TestAFailedReportIsSentAgainAndTheCommandIsNotRunAgain(t *testing.T) {
	w := newWorld(t, false)
	w.send("c1", "hi")
	w.core.failNext = &registry.ProblemError{Status: 503}
	w.r.Run(context.Background(), 1)
	if _, ok := w.core.reports["c1"]; ok {
		t.Fatal("reported")
	}
	n := len(w.tmux.calls)
	w.r.Run(context.Background(), 0)
	if got := w.core.reports["c1"]; got.Result != "done" || len(w.tmux.calls) != n {
		t.Fatalf("report %+v, calls %v", got, w.tmux.calls[n:])
	}
}

func TestNothingIsListedWhileNoCommandWaits(t *testing.T) {
	w := newWorld(t, false)
	w.send("c1", "hi")
	w.r.Run(context.Background(), 0)
	if len(w.core.claimed) != 0 {
		t.Fatalf("claimed %v", w.core.claimed)
	}
}

// Right after fleetd starts no session is known yet: a command waits, and does not fail.
func TestACommandWaitsForTheFirstScan(t *testing.T) {
	w := newWorld(t, false)
	rows := w.rows
	w.rows = nil
	w.send("c1", "hi")
	w.r.Run(context.Background(), 1)
	if len(w.core.claimed) != 0 || len(w.core.reports) != 0 {
		t.Fatalf("claimed %v, reports %v", w.core.claimed, w.core.reports)
	}
	w.rows = rows
	w.r.Run(context.Background(), 1)
	if got := w.core.reports["c1"]; got.Result != "done" {
		t.Fatalf("report %+v", got)
	}
}

func (w *world) capture(id string) {
	s := session
	w.core.waiting = append(w.core.waiting, Command{ID: id, Kind: "capture", SessionID: &s})
}

func TestACaptureReportsTheSessionsPaneWithItsColors(t *testing.T) {
	w := newWorld(t, false)
	w.capture("c1")
	w.r.Run(context.Background(), 1)
	got := w.core.reports["c1"]
	if got.Result != "done" || got.Text == nil || *got.Text != "\x1b[1m> \x1b[0mhello\n" {
		t.Fatalf("report %+v", got)
	}
	last := strings.Join(w.tmux.calls[len(w.tmux.calls)-1], " ")
	if last != "-S /tmp/tmux-1000/default capture-pane -p -e -t %4" {
		t.Fatalf("calls %v", w.tmux.calls)
	}
	for _, c := range w.tmux.calls {
		if c[2] == "send-keys" || c[2] == "paste-buffer" || c[2] == "load-buffer" {
			t.Fatalf("a capture typed: %v", c)
		}
	}
}

func TestACaptureOfASessionNotInTmuxOrGoneFails(t *testing.T) {
	w := newWorld(t, false)
	w.rows = []discover.Row{{SessionID: session, Live: true, PID: 999}}
	w.capture("c1")
	w.r.Run(context.Background(), 1)
	if got := w.core.reports["c1"]; got.Reason != "not-in-tmux" || got.Text != nil {
		t.Fatalf("report %+v", got)
	}
	w.rows = []discover.Row{{SessionID: session, Live: true, PID: 4242}}
	w.tmux.fail = "capture-pane"
	w.capture("c2")
	w.r.Run(context.Background(), 1)
	if got := w.core.reports["c2"]; got.Reason != "pane-gone" || got.Text != nil {
		t.Fatalf("report %+v", got)
	}
}

// A capture's report that fails is not kept to send again: the pane's text stays in memory no
// longer than one report, and the view asks for the next capture.
func TestAFailedCaptureReportIsNotKept(t *testing.T) {
	w := newWorld(t, false)
	w.capture("c1")
	w.core.failNext = &registry.ProblemError{Status: 503}
	w.r.Run(context.Background(), 1)
	if len(w.r.unsent) != 0 {
		t.Fatalf("kept %v", w.r.unsent)
	}
	w.r.Run(context.Background(), 0)
	if _, ok := w.core.reports["c1"]; ok {
		t.Fatal("reported again")
	}
}

// A pane larger than core takes keeps its bottom: whole lines, cut at a line boundary, so no
// escape sequence or UTF-8 rune is split and core accepts the report.
func TestAnOversizedCaptureKeepsThePanesLastLines(t *testing.T) {
	w := newWorld(t, false)
	line := "\x1b[38;2;10;20;30mé\x1b[0m " + strings.Repeat("x", 90) + "\n"
	w.tmux.pane = []byte(strings.Repeat(line, CaptureTextMax/len(line)+50) + "the last line\n")
	w.capture("c1")
	w.r.Run(context.Background(), 1)
	got := w.core.reports["c1"]
	if got.Result != "done" || got.Text == nil {
		t.Fatalf("report %+v", got)
	}
	text := *got.Text
	if len(text) > CaptureTextMax || !strings.HasSuffix(text, "\nthe last line\n") || !strings.HasPrefix(text, "\x1b[38;2;10;20;30m") {
		t.Fatalf("kept %d bytes, starting %q, ending %q", len(text), text[:20], text[len(text)-20:])
	}
}
