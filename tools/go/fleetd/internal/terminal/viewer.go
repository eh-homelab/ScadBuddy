// Package terminal builds what a live terminal needs on the machine: a tmux viewer session that
// holds only the work session's window, so a browser attach sees and types into that window
// without a change to the work session's own options.
//
// Measured with tmux 3.4 (2026-12-21, spec 2026-12-21-fleet-live-terminal-design §4): after
// `link-window` the same window id is in the work session and in the viewer, `prefix` and
// `mouse` set on the viewer leave the work session's values alone, and the viewer ends when its
// one window ends. History comes from `capture-pane`, not copy mode, and fleetd does not zoom the pane.
// The viewer's keys and mouse are its own (keys.go).
package terminal

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

// viewerPrefix starts the name of every viewer session.
const viewerPrefix = "fleet-view-"

// uuidPattern is a lower-case canonical UUID. Only such an id makes a name tmux takes as typed:
// tmux reads ";" as a command separator and rewrites ":" and "." in a session name.
var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// ErrBadTerminalID: the terminal id is not a lower-case canonical UUID.
var ErrBadTerminalID = errors.New("the terminal id is not a lower-case UUID")

// ViewerName is the viewer session of a terminal: the first 12 hex digits of its id, dashes removed.
func ViewerName(terminalID string) (string, error) {
	if !uuidPattern.MatchString(terminalID) {
		return "", ErrBadTerminalID
	}
	return viewerPrefix + strings.ReplaceAll(terminalID, "-", "")[:12], nil
}

// MakeViewer creates the viewer session name on p's server, sized cols by rows. It holds only
// the window of pane p, and its keys and mouse are set (keys.go). destroy-unattached is
// not set: tmux ends a detached session with that option at once, so AttachArgs sets it when a
// client attaches. A failed call kills what it made.
func MakeViewer(ctx context.Context, r tmux.Runner, p tmux.Pane, name string, cols, rows int) error {
	return makeViewer(ctx, r, p, name, cols, rows, "keys", viewerKeys)
}

// MakeShellViewer is MakeViewer for the pane of a recorded shell, whose keys start no other pane.
func MakeShellViewer(ctx context.Context, r tmux.Runner, p tmux.Pane, name string, cols, rows int) error {
	return makeViewer(ctx, r, p, name, cols, rows, "shell-keys", shellKeys)
}

func makeViewer(ctx context.Context, r tmux.Runner, p tmux.Pane, name string, cols, rows int, kind string, keys [][]string) (err error) {
	run := func(args ...string) ([]byte, error) {
		return r.Run(ctx, nil, append([]string{"-S", p.Socket}, args...)...)
	}
	win, err := run("display-message", "-p", "-t", p.ID, "#{window_id}")
	if err != nil {
		return err
	}
	window := strings.TrimSpace(string(win))
	if _, err := run("new-session", "-d", "-s", name, "-x", strconv.Itoa(cols), "-y", strconv.Itoa(rows), "sleep 2147483647"); err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_, _ = run("kill-session", "-t", "="+name)
		}
	}()
	if _, err = run("link-window", "-s", window, "-t", "="+name+":"); err != nil {
		return err
	}
	if _, err = run("kill-window", "-t", "="+name+":^"); err != nil {
		return err
	}
	table, err := bindKeys(run, p, kind, keys)
	if err != nil {
		return fmt.Errorf("bind the viewer's keys: %w", err)
	}
	// tmux takes keys that arrive within assume-paste-time (1 ms) of each other for a paste, and a paste
	// reaches no binding. A slow connection delivers a person's keys together, and a browser's real paste
	// comes in brackets, so the viewer assumes none (#11605).
	for _, o := range [][2]string{{"assume-paste-time", "0"}, {"prefix", "None"}, {"prefix2", "None"}, {"key-table", table}, {"mouse", "on"}} {
		if _, err = run("set-option", "-t", "="+name+":", o[0], o[1]); err != nil {
			return fmt.Errorf("set %s: %w", o[0], err)
		}
	}
	return nil
}

// AttachArgs are the tmux arguments a client runs to attach to the viewer session name. The
// same command line sets destroy-unattached once the client is attached, so the session ends
// with the client. links adds -T hyperlinks, which says that the browser's terminal takes links
// (OSC 8): tmux 3.4's default terminal-features for xterm do not hold it, and tmux drops each link
// then (#11806). A tmux that has -T (takesFeatures) and does not know the feature skips it.
func AttachArgs(socket, name string, links bool) []string {
	args := []string{"-S", socket}
	if links {
		args = append(args, "-T", "hyperlinks")
	}
	return append(args, "attach-session", "-t", "="+name, ";", "set-option", "-t", "="+name+":", "destroy-unattached", "on")
}

// versionPattern is the number in what tmux -V prints: "tmux 3.1c", or "tmux next-3.5" for a build
// between releases.
var versionPattern = regexp.MustCompile(`^tmux (?:next-)?([0-9]{1,4})\.([0-9]{1,4})`)

// takesFeatures is whether the tmux that r runs has the client flag -T, which came with tmux 3.2
// (its CHANGES): an older one refuses the whole command line (#11828). A build with no number
// ("tmux master") is taken for a newer one. One that does not say has none: a terminal without links
// is better than no terminal.
func takesFeatures(ctx context.Context, r tmux.Runner) bool {
	out, err := r.Run(ctx, nil, "-V")
	if err != nil {
		return false
	}
	m := versionPattern.FindStringSubmatch(string(out))
	if m == nil {
		return true
	}
	major, _ := strconv.Atoi(m[1])
	minor, _ := strconv.Atoi(m[2])
	return major > 3 || major == 3 && minor >= 2
}

// KillViewer ends the viewer session name. A session already gone is not an error.
func KillViewer(ctx context.Context, r tmux.Runner, socket, name string) error {
	_, err := r.Run(ctx, nil, "-S", socket, "kill-session", "-t", "="+name)
	if err != nil && noSuch(err) {
		return nil
	}
	return err
}

// KillLeftovers ends every viewer session on the server at socket, and no other session. One that
// it fails to end does not keep the rest: it answers every failure, joined.
func KillLeftovers(ctx context.Context, r tmux.Runner, socket string) error {
	out, err := r.Run(ctx, nil, "-S", socket, "list-sessions", "-F", "#{session_name}")
	if err != nil {
		if noSuch(err) {
			return nil
		}
		return err
	}
	var failed []error
	for _, name := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(name, viewerPrefix) {
			failed = append(failed, KillViewer(ctx, r, socket, name))
		}
	}
	return errors.Join(failed...)
}

// noSuch is tmux's answer for a session or server that is not there (measured with tmux 3.4,
// 2026-12-22): "can't find session", "no server running", or "error connecting" with "No such
// file or directory" for a socket that does not exist. A permission error is not one.
func noSuch(err error) bool {
	m := err.Error()
	return strings.Contains(m, "can't find session") || strings.Contains(m, "no server running") ||
		(strings.Contains(m, "error connecting") && strings.Contains(m, "(No such file or directory)"))
}

// History is up to the given number of last lines of p's scrollback and screen, with the escape
// sequences that colour them, and wrapped lines joined.
func History(ctx context.Context, r tmux.Runner, p tmux.Pane, lines int) ([]byte, error) {
	return r.Run(ctx, nil, "-S", p.Socket, "capture-pane", "-p", "-e", "-J", "-S", "-"+strconv.Itoa(lines), "-t", p.ID)
}
