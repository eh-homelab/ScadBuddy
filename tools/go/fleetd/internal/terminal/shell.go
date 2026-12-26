package terminal

// A recorded shell's tmux session (#11495, spec 2026-12-23-fleet-machine-shell-design). Its pane
// runs `fleetd shell`, which takes the shell from core once, runs it and records it
// (internal/shell). The session is on the default tmux server, so a person at the machine can
// attach to it too, and it outlives this fleetd.

import (
	"context"
	"errors"
	"log/slog"
	"strconv"
	"strings"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmuxcmd"
)

// shellPrefix starts the name of every shell's tmux session.
const shellPrefix = "fleet-shell-"

// ShellName is the tmux session of a shell: the first 12 hex digits of its id, dashes removed.
func ShellName(id string) (string, error) {
	if !uuidPattern.MatchString(id) {
		return "", ErrBadTerminalID
	}
	return shellPrefix + strings.ReplaceAll(id, "-", "")[:12], nil
}

// shellPane is the pane of shell id, started first when s asks for it and its tmux session is not
// there. A session that is gone and may not start is shell-ended: core knows how it ended.
func (r *runner) shellPane(ctx context.Context, id string, s shellFrame, cols, rows int) (tmux.Pane, string) {
	name, err := ShellName(id)
	if err != nil {
		return tmux.Pane{}, "tmux-failed"
	}
	pane, err := namedPane(ctx, r.o.Tmux, name)
	if err == nil {
		return pane, ""
	}
	if errors.Is(err, tmux.ErrNoTmux) {
		return pane, "no-tmux"
	}
	if !s.Start {
		return pane, "shell-ended"
	}
	if r.o.ShellCommand == nil {
		return pane, "tmux-failed"
	}
	dir := s.Dir
	if dir == "" {
		dir = r.o.Home
	}
	if dir = tmuxcmd.InHome(r.o.Home, dir); dir == "" {
		return pane, "outside-home"
	}
	args := append([]string{"new-session", "-d", "-s", name, "-x", strconv.Itoa(cols), "-y", strconv.Itoa(rows), "-c", tmux.StartDir(dir), "--"},
		r.o.ShellCommand(id)...)
	if _, err := r.o.Tmux.Run(ctx, nil, args...); err != nil {
		slog.Warn("fleetd: starting a shell's tmux session failed", "shell", id, "err", err)
		return pane, tmuxcmd.ReasonOfTmux(err)
	}
	slog.Info("fleetd: started a shell", "shell", id)
	if pane, err = namedPane(ctx, r.o.Tmux, name); err != nil {
		// It ended at once: core refused to give the shell, or the pane's program did not run.
		return pane, "shell-ended"
	}
	return pane, ""
}

// namedPane is the pane of the tmux session name on the default server.
func namedPane(ctx context.Context, r tmux.Runner, name string) (tmux.Pane, error) {
	out, err := r.Run(ctx, nil, "display-message", "-p", "-t", "="+name+":", "#{socket_path} #{pane_id}")
	if err != nil {
		return tmux.Pane{}, err
	}
	line := strings.TrimSpace(string(out))
	i := strings.LastIndexByte(line, ' ')
	if i < 1 || line[i+1] != '%' {
		return tmux.Pane{}, tmux.ErrPaneGone
	}
	return tmux.Pane{Socket: line[:i], ID: line[i+1:]}, nil
}
