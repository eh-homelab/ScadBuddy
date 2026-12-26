// Package tmux finds the tmux pane a Claude Code session runs in and types into it, and starts
// Claude Code in a new detached tmux session (#9413, spec 2026-12-01-fleet-tmux-sessions-design), and
// reads a pane for a read-only view (#9904).
// It follows the claude-conductor plugin's "tmux method" (scripts/conductor.sh): a session starts
// as `tmux new-session -d -s <name> -c <dir>` with the `claude` command line typed into its
// shell, so the tmux session stays when claude exits, and text is submitted with load-buffer,
// paste-buffer and send-keys Enter.
//
// Measured with tmux 3.4 (2026-12-01): a pane's process has TMUX=<socket>,<server pid>,<n> and
// TMUX_PANE=%<n> in /proc/<pid>/environ, and `list-panes -a -F '#{pane_id} #{pane_pid}'` names
// the same pane.
package tmux

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// RemoteControlCommand is the slash command fleetd types after a rotation. Claude Code 2.1.333
// defines it as {name:"remote-control", aliases:["rc"], immediate:!0} (`strings` on the binary,
// 2026-12-01); the full name leaves no typeahead a choice.
const RemoteControlCommand = "/remote-control"

// Timeout bounds each tmux call.
const Timeout = 5 * time.Second

var (
	// ErrNotInTmux: the process's environment names no tmux pane.
	ErrNotInTmux = errors.New("the session does not run in tmux")
	// ErrPaneGone: the pane the environment names is gone, or another process runs in it.
	ErrPaneGone = errors.New("the session's tmux pane is gone")
	// ErrNoTmux: no tmux binary.
	ErrNoTmux = errors.New("tmux is not installed")
	// ErrNameTaken: a tmux session of that name exists.
	ErrNameTaken = errors.New("a tmux session of that name exists")

	panePattern = regexp.MustCompile(`^%[0-9]{1,9}$`)
	namePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

// Runner runs tmux with args, stdin on its standard input. A test gives a fake one.
type Runner interface {
	Run(ctx context.Context, stdin []byte, args ...string) ([]byte, error)
}

// Exec runs the tmux binary on PATH.
type Exec struct{}

// Run runs tmux args. A missing binary is ErrNoTmux.
func (Exec) Run(ctx context.Context, stdin []byte, args ...string) ([]byte, error) {
	path, err := exec.LookPath("tmux")
	if err != nil {
		return nil, ErrNoTmux
	}
	if own := ownScope(os.Getenv, exec.LookPath, args); own != nil {
		if out, err := run(ctx, stdin, own[0], append(own[1:], append([]string{path}, args...)...)...); err == nil {
			return out, nil
		}
		// No user manager answered, or tmux itself refused: the plain call says which.
	}
	return run(ctx, stdin, path, args...)
}

// ownScope is the systemd-run command line that starts a new session's tmux outside fleetd's own
// systemd service, or nil when fleetd is no service. The first new-session starts the tmux server,
// which would else stay in the service's control group: a stop or restart of fleetd would then
// kill the server and every session in it.
func ownScope(getenv func(string) string, lookPath func(string) (string, error), args []string) []string {
	if len(args) == 0 || args[0] != "new-session" || getenv("INVOCATION_ID") == "" {
		return nil
	}
	path, err := lookPath("systemd-run")
	if err != nil {
		return nil
	}
	return []string{path, "--user", "--scope", "--quiet", "--collect", "--"}
}

func run(ctx context.Context, stdin []byte, path string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, Timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, args...)
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return out, fmt.Errorf("tmux %s: %w: %s", args[0], err, strings.TrimSpace(stderr.String()))
	}
	return out, nil
}

// Pane is a tmux pane: its server's socket and its id.
type Pane struct {
	Socket string
	ID     string
}

// PaneOf reads TMUX and TMUX_PANE from /proc/<pid>/environ. ok is false when either is missing
// or malformed.
func PaneOf(procRoot string, pid int) (Pane, bool) {
	b, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "environ"))
	if err != nil {
		return Pane{}, false
	}
	var p Pane
	for _, kv := range bytes.Split(b, []byte{0}) {
		switch {
		case bytes.HasPrefix(kv, []byte("TMUX=")):
			socket, _, _ := strings.Cut(string(kv[len("TMUX="):]), ",")
			p.Socket = socket
		case bytes.HasPrefix(kv, []byte("TMUX_PANE=")):
			p.ID = string(kv[len("TMUX_PANE="):])
		}
	}
	if !filepath.IsAbs(p.Socket) || !panePattern.MatchString(p.ID) {
		return Pane{}, false
	}
	return p, true
}

// parentOf is pid's parent: field 4 of /proc/<pid>/stat.
func parentOf(procRoot string, pid int) int {
	b, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "stat"))
	if err != nil {
		return 0
	}
	i := bytes.LastIndexByte(b, ')')
	if i < 0 {
		return 0
	}
	fields := strings.Fields(string(b[i+1:]))
	if len(fields) < 2 {
		return 0
	}
	ppid, _ := strconv.Atoi(fields[1])
	return ppid
}

// Clients are the Claude Code processes a scan knows by their command line alone.
type Clients struct {
	// Attached are the running `claude attach <job>` processes by the job they name (AttachClients).
	Attached map[string]int
	// Resuming are the running `claude --resume <session> …` processes in a tmux pane by the
	// session they name. Before Claude Code opens an old, long conversation it may ask how to
	// resume it, and has written no session file yet: only its command line names the session.
	// One in print mode asks nothing and is left out. A copy (--fork-session) is the session its
	// --session-id names, and left out without one: Claude Code picks its id.
	Resuming map[string]int
}

// ReadClients reads the command line of every process once.
func ReadClients(procRoot string) Clients {
	c := Clients{Attached: map[string]int{}, Resuming: map[string]int{}}
	entries, err := os.ReadDir(procRoot)
	if err != nil {
		return c
	}
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		argv := Argv(procRoot, pid)
		if len(argv) < 3 || filepath.Base(argv[0]) != "claude" {
			continue
		}
		attach := argv[1] == "attach" && len(argv) == 3
		if !attach && (argv[1] != "--resume" || printMode(argv[3:])) {
			continue
		}
		_, inPane := PaneOf(procRoot, pid)
		switch {
		// One in tmux wins over one that is not, whichever /proc lists last.
		case attach && (inPane || c.Attached[argv[2]] == 0):
			c.Attached[argv[2]] = pid
		case !attach && inPane:
			if id := resumes(argv[2], argv[3:]); id != "" {
				c.Resuming[strings.ToLower(id)] = pid
			}
		}
	}
	return c
}

// resumes is the session `claude --resume <session> args…` runs, "" when its command line does not say.
func resumes(session string, args []string) string {
	fork, id := false, ""
	if i := slices.Index(args, "--"); i >= 0 {
		args = args[:i]
	}
	for i, a := range args {
		switch {
		case a == "--fork-session":
			fork = true
		case a == "--session-id" && i+1 < len(args):
			id = args[i+1]
		case strings.HasPrefix(a, "--session-id="):
			id = strings.TrimPrefix(a, "--session-id=")
		}
	}
	if fork {
		return id
	}
	return session
}

// printMode is whether args run Claude Code without its screen (-p, --print): it answers once and
// exits, and asks nobody anything.
func printMode(args []string) bool {
	for _, a := range args {
		switch a {
		case "--":
			return false
		case "-p", "--print":
			return true
		}
	}
	return false
}

// AttachClients are the running `claude attach <job>` processes by the job they name. A background
// session runs on a terminal of its own that no tmux pane holds; what a person sees and types into
// is its attach client. `claude --resume <session>` of a running background session becomes the
// same process (measured with Claude Code 2.1.357, 2026-12-23).
func AttachClients(procRoot string) map[string]int { return ReadClients(procRoot).Attached }

// Argv is the command line of pid from /proc/<pid>/cmdline, nil when it does not read.
func Argv(procRoot string, pid int) []string {
	b, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "cmdline"))
	if err != nil || len(b) == 0 {
		return nil
	}
	return strings.Split(strings.TrimSuffix(string(b), "\x00"), "\x00")
}

// HasTerminal is whether pid has a controlling terminal: field 7 of /proc/<pid>/stat is not 0.
func HasTerminal(procRoot string, pid int) bool {
	b, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "stat"))
	if err != nil {
		return false
	}
	fields := strings.Fields(string(b[bytes.LastIndexByte(b, ')')+1:]))
	const tty = 7 - 3
	return len(fields) > tty && fields[tty] != "0"
}

// Find is the pane session process pid runs in, checked against the tmux server: the pane the
// process's environment names must exist, and its process must be pid or one of pid's parents.
func Find(ctx context.Context, r Runner, procRoot string, pid int) (Pane, error) {
	p, ok := PaneOf(procRoot, pid)
	if !ok {
		return Pane{}, ErrNotInTmux
	}
	out, err := r.Run(ctx, nil, "-S", p.Socket, "list-panes", "-a", "-F", "#{pane_id} #{pane_pid}")
	if errors.Is(err, ErrNoTmux) {
		return Pane{}, err
	}
	if err != nil {
		return Pane{}, ErrPaneGone
	}
	panePID := 0
	for _, line := range strings.Split(string(out), "\n") {
		id, rest, _ := strings.Cut(strings.TrimSpace(line), " ")
		if id == p.ID {
			panePID, _ = strconv.Atoi(rest)
		}
	}
	if Under(procRoot, pid, panePID) {
		return p, nil
	}
	return Pane{}, ErrPaneGone
}

// Under is whether pid is ancestor or runs under it.
func Under(procRoot string, pid, ancestor int) bool {
	for at, hops := pid, 0; at > 1 && hops < 64; at, hops = parentOf(procRoot, at), hops+1 {
		if at == ancestor {
			return true
		}
	}
	return false
}

// Capture is the pane's visible text with its colors as escape sequences (capture-pane -p -e). A
// pane that went away is ErrPaneGone.
func Capture(ctx context.Context, r Runner, p Pane) ([]byte, error) {
	out, err := r.Run(ctx, nil, "-S", p.Socket, "capture-pane", "-p", "-e", "-t", p.ID)
	if errors.Is(err, ErrNoTmux) {
		return nil, err
	}
	if err != nil {
		return nil, ErrPaneGone
	}
	return out, nil
}

// leaveMode ends the pane's copy mode, or does nothing when it is in none. A person who scrolled
// back in a terminal left the pane in it, and keys typed there would move the view, not type.
func leaveMode(ctx context.Context, r Runner, p Pane) error {
	out, err := r.Run(ctx, nil, "-S", p.Socket, "display-message", "-p", "-t", p.ID, "#{pane_in_mode}")
	if in := strings.TrimSpace(string(out)); err != nil || in == "" || in == "0" {
		return err
	}
	_, err = r.Run(ctx, nil, "-S", p.Socket, "copy-mode", "-q", "-t", p.ID)
	return err
}

// TypeKeys types literal into the pane as keys, then Enter.
func TypeKeys(ctx context.Context, r Runner, p Pane, literal string) error {
	if err := leaveMode(ctx, r, p); err != nil {
		return err
	}
	if _, err := r.Run(ctx, nil, "-S", p.Socket, "send-keys", "-t", p.ID, "-l", "--", literal); err != nil {
		return err
	}
	_, err := r.Run(ctx, nil, "-S", p.Socket, "send-keys", "-t", p.ID, "Enter")
	return err
}

func bufferName() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return "fleetd-" + hex.EncodeToString(b)
}

// paste puts text in a buffer of its own, pastes it into target (bracketed paste when the pane's
// program asked for it, so a newline does not submit early), deletes the buffer, and sends Enter.
func paste(ctx context.Context, r Runner, socket []string, target, text string) error {
	buf := bufferName()
	if _, err := r.Run(ctx, []byte(text), append(socket, "load-buffer", "-b", buf, "-")...); err != nil {
		return err
	}
	if _, err := r.Run(ctx, nil, append(socket, "paste-buffer", "-d", "-p", "-b", buf, "-t", target)...); err != nil {
		_, _ = r.Run(ctx, nil, append(socket, "delete-buffer", "-b", buf)...)
		return err
	}
	_, err := r.Run(ctx, nil, append(socket, "send-keys", "-t", target, "Enter")...)
	return err
}

// Submit types text into the pane as a person would, and submits it with Enter.
func Submit(ctx context.Context, r Runner, p Pane, text string) error {
	if err := leaveMode(ctx, r, p); err != nil {
		return err
	}
	return paste(ctx, r, []string{"-S", p.Socket}, p.ID, text)
}

// Quote is s as one word of a POSIX shell.
func Quote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

// NewSession starts a detached tmux session name in dir on the default tmux server, with env
// (KEY=VALUE) set in it, and types command into its shell. The shell stays when command ends.
// A prompt that is not empty goes into a buffer of its own through stdin, and the typed line
// is command plus ` -- "$(tmux show-buffer …)"` that reads and deletes that buffer, so the
// prompt is one argument after `--` and is never typed: the shell's history keeps no copy,
// and its line editor sees no tab or other key of it (#10884).
func NewSession(ctx context.Context, r Runner, name, dir string, env []string, command, prompt string) error {
	if err := OpenShell(ctx, r, name, dir, env); err != nil {
		return err
	}
	if prompt == "" {
		return TypeCommand(ctx, r, name, command)
	}
	buf := bufferName()
	if _, err := r.Run(ctx, []byte(prompt), "load-buffer", "-b", buf, "-"); err != nil {
		return err
	}
	line := command + ` -- "$(tmux show-buffer -b ` + buf + ` && tmux delete-buffer -b ` + buf + `)"`
	if err := TypeCommand(ctx, r, name, line); err != nil {
		_, _ = r.Run(ctx, nil, "delete-buffer", "-b", buf)
		return err
	}
	return nil
}

// StartDir is dir as the value of tmux's -c, which expands formats: a folder's name that holds #(…)
// would run a command.
func StartDir(dir string) string { return strings.ReplaceAll(dir, "#", "##") }

// OpenShell starts a detached tmux session name in dir on the default tmux server, with env
// (KEY=VALUE) set in it and nothing typed into its shell.
func OpenShell(ctx context.Context, r Runner, name, dir string, env []string) error {
	if !namePattern.MatchString(name) {
		return fmt.Errorf("tmux session name %q", name)
	}
	if _, err := r.Run(ctx, nil, "has-session", "-t", "="+name); err == nil {
		return ErrNameTaken
	} else if errors.Is(err, ErrNoTmux) {
		return err
	}
	args := []string{"new-session", "-d", "-s", name, "-c", StartDir(dir)}
	for _, kv := range env {
		args = append(args, "-e", kv)
	}
	_, err := r.Run(ctx, nil, args...)
	return err
}

// TypeCommand types line into the shell of the tmux session name, and Enter.
func TypeCommand(ctx context.Context, r Runner, name, line string) error {
	return paste(ctx, r, nil, "="+name+":", line)
}

// CloseSession ends the tmux session name and what runs in it.
func CloseSession(ctx context.Context, r Runner, name string) error {
	_, err := r.Run(ctx, nil, "kill-session", "-t", "="+name)
	return err
}

// FindClaude is the claude binary, as the conductor finds it: on PATH, then the native
// installer's ~/.local/bin/claude, then the old local install ~/.claude/local/claude.
func FindClaude(home string, lookPath func(string) (string, error)) (string, error) {
	if p, err := lookPath("claude"); err == nil {
		if abs, err := filepath.Abs(p); err == nil {
			return abs, nil
		}
	}
	for _, p := range []string{filepath.Join(home, ".local", "bin", "claude"), filepath.Join(home, ".claude", "local", "claude")} {
		if st, err := os.Stat(p); err == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
			return p, nil
		}
	}
	return "", errors.New("claude is not installed")
}

// RemoteControl types RemoteControlCommand into the pane of session process pid, and answers
// the result core records: sent, not-in-tmux (no keystrokes) or failed.
func RemoteControl(ctx context.Context, r Runner, procRoot string, pid int) string {
	p, err := Find(ctx, r, procRoot, pid)
	if errors.Is(err, ErrNotInTmux) {
		return "not-in-tmux"
	}
	if err != nil {
		return "failed"
	}
	if err := TypeKeys(ctx, r, p, RemoteControlCommand); err != nil {
		return "failed"
	}
	return "sent"
}
