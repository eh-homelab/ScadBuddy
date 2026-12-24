package tmuxcmd

import (
	"context"
	"os"
	"strings"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

// restart opens a session's conversation again in the new detached tmux session a person asked for
// (#11598). One that ended is resumed (`claude --resume <id>`) in its folder. One that still runs in a
// terminal, a tmux pane included, is ended first, as an adopt ends it (move). Two processes would
// write one conversation, so nothing is resumed that a process runs: a background session is an
// adopt's, and one that another program runs stays that program's.
func (r *Runner) restart(ctx context.Context, c Command) Result {
	if c.SessionID == nil || c.TmuxSession == nil {
		return failed("no-session")
	}
	id := strings.ToLower(*c.SessionID)
	row, live := liveRow(r.o.Rows(), id)
	if live && !discover.Live(r.o.ProcRoot, row.PID, row.ProcStart) {
		live = false // It ended since the last scan.
	}
	if !live {
		var known bool
		if row, known = r.savedRow(row, id); !known {
			return failed("no-conversation")
		}
	}
	claude, err := tmux.FindClaude(r.o.Home, r.o.LookPath)
	if err != nil {
		return failed("no-claude")
	}
	if st, err := os.Stat(row.Cwd); err != nil || !st.IsDir() {
		return failed("dir-gone")
	}
	switch {
	case live && row.Kind == discover.KindBackground:
		return failed("background-session")
	case live:
		return r.move(ctx, row, *c.TmuxSession, claude, c.StopWork)
	case r.runs(row):
		// It started again since the last scan.
		return failed("already-running")
	}
	if err := tmux.NewSession(ctx, r.o.Tmux, *c.TmuxSession, row.Cwd, r.configEnv(row.ConfigDir),
		tmux.Quote(claude)+" --resume "+tmux.Quote(id), ""); err != nil {
		return failed(ReasonOfTmux(err))
	}
	return r.opened(ctx, row, *c.TmuxSession, 0)
}

// copy opens a copy of the session's conversation so far in the new detached tmux session a person
// asked for (#11599): `claude --resume <id> --fork-session --session-id <new>`, which reads the
// conversation and writes one of its own. The session itself is not touched and goes on, whoever runs it.
func (r *Runner) copy(ctx context.Context, c Command) Result {
	if c.SessionID == nil || c.TmuxSession == nil || c.CopySessionID == nil {
		return failed("no-session")
	}
	id, copied := strings.ToLower(*c.SessionID), strings.ToLower(*c.CopySessionID)
	row, _ := liveRow(r.o.Rows(), id)
	row, known := r.savedRow(row, id)
	if !known {
		return failed("no-conversation")
	}
	claude, err := tmux.FindClaude(r.o.Home, r.o.LookPath)
	if err != nil {
		return failed("no-claude")
	}
	if st, err := os.Stat(row.Cwd); err != nil || !st.IsDir() {
		return failed("dir-gone")
	}
	if err := tmux.NewSession(ctx, r.o.Tmux, *c.TmuxSession, row.Cwd, r.configEnv(row.ConfigDir),
		tmux.Quote(claude)+" --resume "+tmux.Quote(id)+" --fork-session --session-id "+tmux.Quote(copied), ""); err != nil {
		return failed(ReasonOfTmux(err))
	}
	return r.opened(ctx, discover.Row{SessionID: copied, ConfigDir: row.ConfigDir}, *c.TmuxSession, 0)
}

// runs is whether a process runs the row's session now, or was told to resume it and asks something first.
func (r *Runner) runs(row discover.Row) bool {
	return len(discover.Running(row.ConfigDir, r.o.ProcRoot, row.SessionID)) > 0 ||
		tmux.ReadClients(r.o.ProcRoot).Resuming[row.SessionID] > 0
}

// savedRow is the row of session, which has ended, when its transcript is still there: was, its row
// while it ran, or the last scan's.
func (r *Runner) savedRow(was discover.Row, session string) (discover.Row, bool) {
	for _, row := range append([]discover.Row{was}, r.o.Ended()...) {
		if row.SessionID != session || row.Cwd == "" || row.TranscriptPath == "" {
			continue
		}
		if st, err := os.Stat(row.TranscriptPath); err == nil && st.Mode().IsRegular() {
			return row, true
		}
	}
	return discover.Row{}, false
}
