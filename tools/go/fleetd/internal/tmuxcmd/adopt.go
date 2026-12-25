package tmuxcmd

import (
	"bytes"
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

// Waits are how long an adopt waits for Claude Code, and how often it looks.
type Waits struct {
	// End is for the session's process to end after SIGTERM: Claude Code runs its SessionEnd hooks.
	End time.Duration
	// Open is for the session to run in its new pane.
	Open time.Duration
	// Look is the time between two looks.
	Look time.Duration
}

var defaultWaits = Waits{End: 15 * time.Second, Open: 25 * time.Second, Look: 200 * time.Millisecond}

// adopt brings a live session fleet did not start into a new detached tmux session, where a person
// can see it and type into it from the Fleet page.
//
// A background session keeps running: `claude attach` shows it in the new tmux session. One in a
// terminal cannot change terminals, so its process is ended and `claude --resume <id>` opens the
// same conversation in tmux. That stops what runs in it, so it is done only to an idle session,
// unless the person confirmed (StopWork). Everything that can refuse is checked before anything is
// ended, and the resume is never typed while the old process lives: two processes would write one
// transcript.
func (r *Runner) adopt(ctx context.Context, c Command) Result {
	if c.SessionID == nil || c.TmuxSession == nil {
		return failed("no-session")
	}
	row, ok := liveRow(r.o.Rows(), *c.SessionID)
	if !ok {
		return failed("session-not-live")
	}
	if _, inPane := tmux.PaneOf(r.o.ProcRoot, row.TerminalPID(r.o.ProcRoot)); inPane {
		return failed("already-in-tmux")
	}
	claude, err := tmux.FindClaude(r.o.Home, r.o.LookPath)
	if err != nil {
		return failed("no-claude")
	}
	if st, err := os.Stat(row.Cwd); err != nil || !st.IsDir() {
		return failed("dir-gone")
	}
	if row.Kind == discover.KindBackground {
		return r.attach(ctx, row, *c.TmuxSession, claude)
	}
	return r.move(ctx, row, *c.TmuxSession, claude, c.StopWork)
}

// attach opens a background session in the tmux session name. Nothing in it stops.
func (r *Runner) attach(ctx context.Context, row discover.Row, name, claude string) Result {
	if row.Job == "" {
		return failed("no-terminal")
	}
	if err := tmux.NewSession(ctx, r.o.Tmux, name, row.Cwd, r.configEnv(row.ConfigDir),
		tmux.Quote(claude)+" attach "+tmux.Quote(row.Job), ""); err != nil {
		return failed(ReasonOfTmux(err))
	}
	return r.opened(ctx, row, name, 0)
}

// move ends the session's process and resumes the session in the tmux session name.
func (r *Runner) move(ctx context.Context, row discover.Row, name, claude string, stopWork bool) Result {
	// A session with another entrypoint, or no terminal, is run by a program that talks to it
	// through pipes (the Agent SDK, `claude remote-control`): that program would start it again.
	if discover.Piped(row.Entrypoint) || !tmux.HasTerminal(r.o.ProcRoot, row.PID) {
		return failed("no-terminal")
	}
	flags, ok := resumeFlags(tmux.Argv(r.o.ProcRoot, row.PID), row.Cwd)
	if !ok {
		return failed("launch-flags")
	}
	if reason := r.mayEnd(row, stopWork); reason != "" {
		return failed(reason)
	}
	// The new tmux session is there before the old process ends, so a tmux that fails costs nothing.
	if err := tmux.OpenShell(ctx, r.o.Tmux, name, row.Cwd, r.configEnv(row.ConfigDir)); err != nil {
		return failed(ReasonOfTmux(err))
	}
	// From here the work is finished also when fleetd stops: an ended session must be opened again.
	ctx = context.WithoutCancel(ctx)
	giveUp := func(reason string) Result {
		if err := tmux.CloseSession(ctx, r.o.Tmux, name); err != nil {
			slog.Warn("fleetd: closing the tmux session of an adopt that did not run failed", "tmux_session", name, "err", err)
		}
		return failed(reason)
	}
	// Asked again right before the end: the session may have started a turn meanwhile.
	if reason := r.mayEnd(row, stopWork); reason != "" {
		return giveUp(reason)
	}
	if err := r.o.End(row.PID); err != nil {
		return giveUp("end-refused")
	}
	if !r.wait(r.o.Waits.End, func() bool { return ended(r.o.ProcRoot, row.PID, row.ProcStart) }) {
		// It was asked to end and may still do so. The page says how to open it again then.
		return giveUp("not-ended")
	}
	line := tmux.Quote(claude) + " --resume " + tmux.Quote(row.SessionID)
	for _, f := range flags {
		line += " " + tmux.Quote(f)
	}
	if err := tmux.TypeCommand(ctx, r.o.Tmux, name, line); err != nil {
		slog.Error("fleetd: an adopt ended a session and could not open it in tmux; `claude --resume` opens it",
			"session", row.SessionID, "tmux_session", name, "err", err)
		return Result{Result: "failed", Reason: "ended-not-opened", TmuxSession: name}
	}
	return r.opened(ctx, row, name, row.PID)
}

// mayEnd is why the row's process may not be ended now, or "": it must still be the same process
// running the same session, and idle unless stopWork.
func (r *Runner) mayEnd(row discover.Row, stopWork bool) string {
	session, status, ok := discover.SessionNow(row.ConfigDir, row.PID, row.ProcStart)
	if !ok || session != row.SessionID || !discover.Live(r.o.ProcRoot, row.PID, row.ProcStart) {
		return "session-not-live"
	}
	if !stopWork && status != "idle" {
		return "working"
	}
	return ""
}

// opened waits until the session shows in a tmux pane, and is the adopt's result. old is the
// process that ended, 0 when none did.
func (r *Runner) opened(ctx context.Context, row discover.Row, name string, old int) Result {
	shows := func() bool {
		pids := []int{row.TerminalPID(r.o.ProcRoot)}
		if row.Kind != discover.KindBackground {
			pids = discover.Running(row.ConfigDir, r.o.ProcRoot, row.SessionID)
		}
		for _, pid := range pids {
			if pid <= 0 || pid == old {
				continue
			}
			if _, err := tmux.Find(ctx, r.o.Tmux, r.o.ProcRoot, pid); err == nil {
				return true
			}
		}
		return false
	}
	if r.wait(r.o.Waits.Open, shows) {
		return Result{Result: "done", TmuxSession: name}
	}
	if pid := tmux.ReadClients(r.o.ProcRoot).Resuming[row.SessionID]; pid > 0 && pid != old {
		// It runs there and has not opened the conversation: it asks something first. The scan
		// reports such a session with its pane, so the person answers it on the page.
		if _, err := tmux.Find(ctx, r.o.Tmux, r.o.ProcRoot, pid); err == nil {
			return Result{Result: "done", TmuxSession: name}
		}
	}
	// Claude Code did not stay open. The tmux session stays, and shows why.
	return Result{Result: "failed", Reason: "not-seen-in-tmux", TmuxSession: name}
}

// ended is whether the process that started at start no longer runs: it is gone, or a zombie its
// parent has not waited for yet.
func ended(procRoot string, pid int, start string) bool {
	if !discover.Live(procRoot, pid, start) {
		return true
	}
	b, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "stat"))
	// Field 3, after the last ')': field 2, the name, can hold one too.
	return err != nil || strings.HasPrefix(string(b[bytes.LastIndexByte(b, ')')+1:]), " Z")
}

// wait looks until done is true, for at most most, and answers whether it was.
func (r *Runner) wait(most time.Duration, done func() bool) bool {
	for deadline := time.Now().Add(most); ; time.Sleep(r.o.Waits.Look) {
		if done() {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
	}
}

func (r *Runner) configEnv(configDir string) []string { return ConfigEnv(r.o.Home, configDir) }

// ConfigEnv names configDir to Claude Code when it is not ~/.claude.
func ConfigEnv(home, configDir string) []string {
	if configDir == "" || filepath.Clean(configDir) == filepath.Join(home, ".claude") {
		return nil
	}
	return []string{"CLAUDE_CONFIG_DIR=" + configDir}
}

// endProcess asks pid to end as closing its terminal would: Claude Code saves the conversation,
// runs its SessionEnd hooks and exits (measured with 2.1.357, 2026-12-23).
func endProcess(pid int) error { return syscall.Kill(pid, syscall.SIGTERM) }
