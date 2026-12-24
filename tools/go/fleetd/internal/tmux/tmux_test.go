package tmux

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// fake is a tmux that records each call and answers from answer.
type fake struct {
	calls  [][]string
	stdin  []string
	answer func(args []string) ([]byte, error)
}

func (f *fake) Run(_ context.Context, stdin []byte, args ...string) ([]byte, error) {
	f.calls = append(f.calls, args)
	f.stdin = append(f.stdin, string(stdin))
	if f.answer != nil {
		return f.answer(args)
	}
	return nil, nil
}

// proc writes a fake /proc entry for pid: its parent and its environment.
func proc(t *testing.T, root string, pid, ppid int, env ...string) {
	t.Helper()
	dir := filepath.Join(root, strconv.Itoa(pid))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	stat := strconv.Itoa(pid) + " (claude) S " + strconv.Itoa(ppid) + " 1 1 0"
	if err := os.WriteFile(filepath.Join(dir, "stat"), []byte(stat), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "environ"), []byte(strings.Join(env, "\x00")+"\x00"), 0o644); err != nil {
		t.Fatal(err)
	}
}

const socket = "/tmp/tmux-1000/default"

func listing(lines string) func([]string) ([]byte, error) {
	return func(args []string) ([]byte, error) {
		if len(args) > 2 && args[2] == "list-panes" {
			return []byte(lines), nil
		}
		return nil, nil
	}
}

func TestFindTakesThePaneWhoseProcessIsTheSessionsParent(t *testing.T) {
	root := t.TempDir()
	// The shell (300) runs in the pane; claude (301) is its child and inherits TMUX_PANE.
	proc(t, root, 300, 1, "TMUX="+socket+",76080,4", "TMUX_PANE=%4")
	proc(t, root, 301, 300, "HOME=/home/elan", "TMUX="+socket+",76080,4", "TMUX_PANE=%4")
	f := &fake{answer: listing("%3 200\n%4 300\n")}
	p, err := Find(context.Background(), f, root, 301)
	if err != nil || p != (Pane{Socket: socket, ID: "%4"}) {
		t.Fatalf("Find: %+v %v", p, err)
	}
	if got := strings.Join(f.calls[0], " "); got != "-S "+socket+" list-panes -a -F #{pane_id} #{pane_pid}" {
		t.Fatalf("call: %s", got)
	}
}

func TestFindRefusesAPaneOfAnotherProcess(t *testing.T) {
	root := t.TempDir()
	proc(t, root, 301, 1, "TMUX="+socket+",1,4", "TMUX_PANE=%4")
	f := &fake{answer: listing("%4 999\n")}
	if _, err := Find(context.Background(), f, root, 301); !errors.Is(err, ErrPaneGone) {
		t.Fatalf("Find: %v", err)
	}
	f = &fake{answer: listing("%9 301\n")}
	if _, err := Find(context.Background(), f, root, 301); !errors.Is(err, ErrPaneGone) {
		t.Fatalf("Find of a pane gone: %v", err)
	}
}

func TestASessionNotInTmuxGetsNoKeystrokes(t *testing.T) {
	root := t.TempDir()
	proc(t, root, 301, 1, "HOME=/home/elan")
	proc(t, root, 302, 1, "TMUX_PANE=%4") // no TMUX: no socket
	proc(t, root, 303, 1, "TMUX="+socket+",1,4", "TMUX_PANE=4; rm")
	f := &fake{}
	for _, pid := range []int{301, 302, 303, 404} {
		if got := RemoteControl(context.Background(), f, root, pid); got != "not-in-tmux" {
			t.Errorf("pid %d: %s", pid, got)
		}
	}
	if len(f.calls) != 0 {
		t.Fatalf("calls: %v", f.calls)
	}
}

func TestRemoteControlTypesTheFullCommandThenEnter(t *testing.T) {
	root := t.TempDir()
	proc(t, root, 301, 1, "TMUX="+socket+",1,4", "TMUX_PANE=%4")
	f := &fake{answer: listing("%4 301\n")}
	if got := RemoteControl(context.Background(), f, root, 301); got != "sent" {
		t.Fatalf("result: %s", got)
	}
	want := []string{
		"-S " + socket + " display-message -p -t %4 #{pane_in_mode}",
		"-S " + socket + " send-keys -t %4 -l -- /remote-control",
		"-S " + socket + " send-keys -t %4 Enter",
	}
	for i, w := range want {
		if got := strings.Join(f.calls[i+1], " "); got != w {
			t.Errorf("call %d: %s, want %s", i+1, got, w)
		}
	}
	failing := &fake{answer: func(args []string) ([]byte, error) {
		if args[2] == "send-keys" {
			return nil, errors.New("no pane")
		}
		return []byte("%4 301\n"), nil
	}}
	if got := RemoteControl(context.Background(), failing, root, 301); got != "failed" {
		t.Fatalf("a failed send-keys: %s", got)
	}
}

func TestSubmitPastesTheTextFromABufferThenEnter(t *testing.T) {
	f := &fake{}
	text := "hello \"world\" $HOME `x`\nsecond line"
	if err := Submit(context.Background(), f, Pane{Socket: socket, ID: "%4"}, text); err != nil {
		t.Fatal(err)
	}
	if len(f.calls) != 4 {
		t.Fatalf("calls: %v", f.calls)
	}
	leave, load, pasted, enter := f.calls[0], f.calls[1], f.calls[2], f.calls[3]
	if strings.Join(leave, " ") != "-S "+socket+" display-message -p -t %4 #{pane_in_mode}" {
		t.Fatalf("copy mode: %v", leave)
	}
	buf := load[4]
	if strings.Join(load, " ") != "-S "+socket+" load-buffer -b "+buf+" -" || f.stdin[1] != text {
		t.Fatalf("load: %v %q", load, f.stdin[1])
	}
	if strings.Join(pasted, " ") != "-S "+socket+" paste-buffer -d -p -b "+buf+" -t %4" {
		t.Fatalf("paste: %v", pasted)
	}
	if strings.Join(enter, " ") != "-S "+socket+" send-keys -t %4 Enter" {
		t.Fatalf("enter: %v", enter)
	}
}

func TestNewSessionStartsDetachedAndTypesTheCommand(t *testing.T) {
	f := &fake{answer: func(args []string) ([]byte, error) {
		if args[0] == "has-session" {
			return nil, errors.New("can't find session")
		}
		return nil, nil
	}}
	err := NewSession(context.Background(), f, "fleet-ab12cd34", "/home/elan/repos/x", []string{"CLAUDE_CONFIG_DIR=/home/elan/.claude-b"},
		Quote("/home/elan/.local/bin/claude"), "")
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(f.calls[1], " "); got != "new-session -d -s fleet-ab12cd34 -c /home/elan/repos/x -e CLAUDE_CONFIG_DIR=/home/elan/.claude-b" {
		t.Fatalf("new-session: %s", got)
	}
	if f.stdin[2] != "'/home/elan/.local/bin/claude'" || f.calls[3][len(f.calls[3])-1] != "=fleet-ab12cd34:" {
		t.Fatalf("paste: %v %q", f.calls[3], f.stdin[2])
	}
	taken := &fake{}
	if err := NewSession(context.Background(), taken, "fleet-x", "/tmp", nil, "claude", ""); !errors.Is(err, ErrNameTaken) {
		t.Fatalf("a name taken: %v", err)
	}
	if err := NewSession(context.Background(), &fake{}, "a:b", "/tmp", nil, "claude", ""); err == nil {
		t.Fatal("a name with a colon was taken")
	}
}

func TestNewSessionReadsThePromptFromABufferAndNeverTypesIt(t *testing.T) {
	f := &fake{answer: func(args []string) ([]byte, error) {
		if args[0] == "has-session" {
			return nil, errors.New("can't find session")
		}
		return nil, nil
	}}
	prompt := "fix\tthe 'test'\n$(id)"
	if err := NewSession(context.Background(), f, "fleet-x", "/tmp", nil, "'claude'", prompt); err != nil {
		t.Fatal(err)
	}
	buf := f.calls[2][2]
	if got := strings.Join(f.calls[2], " "); got != "load-buffer -b "+buf+" -" || f.stdin[2] != prompt {
		t.Fatalf("load-buffer: %v %q", f.calls[2], f.stdin[2])
	}
	want := `'claude' -- "$(tmux show-buffer -b ` + buf + ` && tmux delete-buffer -b ` + buf + `)"`
	if f.stdin[3] != want {
		t.Fatalf("typed %q, want %q", f.stdin[3], want)
	}
	if strings.Contains(f.stdin[3], "fix") {
		t.Fatal("the typed line holds the prompt")
	}
}

func TestNewSessionDeletesThePromptsBufferWhenThePasteFails(t *testing.T) {
	f := &fake{answer: func(args []string) ([]byte, error) {
		if args[0] == "has-session" || args[0] == "paste-buffer" {
			return nil, errors.New("no")
		}
		return nil, nil
	}}
	if err := NewSession(context.Background(), f, "fleet-x", "/tmp", nil, "'claude'", "run the tests"); err == nil {
		t.Fatal("a failed paste passed")
	}
	buf := f.calls[2][2]
	if got := strings.Join(f.calls[len(f.calls)-1], " "); got != "delete-buffer -b "+buf {
		t.Fatalf("last call %q, want the prompt's buffer deleted", got)
	}
}

func TestQuoteKeepsOneWord(t *testing.T) {
	if got := Quote("/home/o'brien/bin/claude"); got != `'/home/o'\''brien/bin/claude'` {
		t.Fatal(got)
	}
}

func TestFindClaudeLooksWhereTheConductorDoes(t *testing.T) {
	home := t.TempDir()
	none := func(string) (string, error) { return "", exec.ErrNotFound }
	if _, err := FindClaude(home, none); err == nil {
		t.Fatal("found a claude in an empty home")
	}
	bin := filepath.Join(home, ".local", "bin")
	if err := os.MkdirAll(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bin, "claude"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got, err := FindClaude(home, none); err != nil || got != filepath.Join(bin, "claude") {
		t.Fatalf("%s %v", got, err)
	}
	onPath := func(string) (string, error) { return "/usr/bin/claude", nil }
	if got, _ := FindClaude(home, onPath); got != "/usr/bin/claude" {
		t.Fatal(got)
	}
}

// The real tmux, on a server of the test's own: a pane running cat gets the text as typed.
func TestTheRealTmuxTakesTheTextAsTyped(t *testing.T) {
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("no tmux")
	}
	sock := filepath.Join(t.TempDir(), "tmux.sock")
	name := "fleetd-test-" + strconv.Itoa(os.Getpid())
	run := func(args ...string) string {
		out, err := exec.Command("tmux", append([]string{"-S", sock}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("tmux %v: %v %s", args, err, out)
		}
		return string(out)
	}
	run("new-session", "-d", "-s", name, "-x", "120", "-y", "20", "--", "cat")
	t.Cleanup(func() { _ = exec.Command("tmux", "-S", sock, "kill-server").Run() })
	pid, _ := strconv.Atoi(strings.TrimSpace(run("list-panes", "-t", "="+name, "-F", "#{pane_pid}")))
	// tmux runs a one-word command through its default shell, which then execs cat, and
	// until the first exec /proc shows tmux's own environment, with no TMUX. A read during
	// an exec can miss TMUX too (#10026). Wait until the process is cat and Find answers,
	// so that no later read of /proc meets an exec.
	ctx := context.Background()
	var p Pane
	for deadline := time.Now().Add(3 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		comm, _ := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "comm"))
		found, err := Find(ctx, Exec{}, "/proc", pid)
		if strings.TrimSpace(string(comm)) == "cat" && err == nil {
			p = found
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the pane's process is %q and Find answers %+v %v", comm, found, err)
		}
	}
	if p.Socket != sock {
		t.Fatalf("Find: %+v, want socket %s", p, sock)
	}
	if err := Submit(ctx, Exec{}, p, `say "hi" $HOME`); err != nil {
		t.Fatal(err)
	}
	if got := RemoteControl(ctx, Exec{}, "/proc", pid); got != "sent" {
		t.Fatalf("RemoteControl: %s", got)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		screen := run("capture-pane", "-p", "-t", p.ID)
		if strings.Count(screen, `say "hi" $HOME`) == 2 && strings.Count(screen, RemoteControlCommand) == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the pane shows:\n%s", screen)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestANewSessionStartsOutsideFleetdsOwnService(t *testing.T) {
	service := func(k string) string { return map[string]string{"INVOCATION_ID": "abc"}[k] }
	none := func(string) string { return "" }
	has := func(n string) (string, error) { return "/usr/bin/" + n, nil }
	hasNot := func(string) (string, error) { return "", exec.ErrNotFound }
	want := "/usr/bin/systemd-run --user --scope --quiet --collect --"
	if got := strings.Join(ownScope(service, has, []string{"new-session", "-d"}), " "); got != want {
		t.Fatalf("in a service: %q", got)
	}
	for name, got := range map[string][]string{
		"no service":     ownScope(none, has, []string{"new-session"}),
		"no systemd-run": ownScope(service, hasNot, []string{"new-session"}),
		"another call":   ownScope(service, has, []string{"list-panes"}),
	} {
		if got != nil {
			t.Errorf("%s: %q", name, got)
		}
	}
}

// A service whose systemd-run does not work still starts tmux.
func TestANewSessionFallsBackToPlainTmux(t *testing.T) {
	bin, log := t.TempDir(), filepath.Join(t.TempDir(), "log")
	for name, body := range map[string]string{"systemd-run": "exit 1", "tmux": "exit 0"} {
		script := "#!/bin/sh\necho " + name + " $1 >> " + log + "\n" + body + "\n"
		if err := os.WriteFile(filepath.Join(bin, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("INVOCATION_ID", "abc")
	if _, err := (Exec{}).Run(context.Background(), nil, "new-session", "-d"); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(log)
	if got := string(b); got != "systemd-run --user\ntmux new-session\n" {
		t.Fatalf("ran %q", got)
	}
}
