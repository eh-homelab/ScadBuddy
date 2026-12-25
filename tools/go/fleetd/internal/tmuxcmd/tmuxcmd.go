// Package tmuxcmd runs a person's tmux commands on this machine (#9413, spec
// 2026-12-01-fleet-tmux-sessions-design §3 and §5): spawn, Claude Code in a new detached tmux
// session, send, text typed into a live session's tmux pane, capture (#9904), a live session's
// pane read for a person's read-only view, adopt, a live session fleet did not start brought
// into tmux (adopt.go), restart, a session's conversation opened again in tmux, and copy, a copy of
// one opened in tmux beside it (restart.go). core's rescan read says how many
// wait; Run lists them, claims each once (a send's text or a spawn's prompt comes only in the claim's answer), runs it
// and reports the result. A report that fails is sent again at the next poll, except a capture's,
// which is dropped so the pane's text is not kept; a command is never run twice.
package tmuxcmd

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

// Command is one of core's commands for this machine. Text, a send's text or a spawn's prompt, is
// set only in a claim's answer.
type Command struct {
	ID          string  `json:"id"`
	Kind        string  `json:"kind"`
	SessionID   *string `json:"session_id"`
	Dir         *string `json:"dir"`
	TmuxSession *string `json:"tmux_session"`
	Text        *string `json:"text"`
	// StopWork is an adopt's or a restart's: the person confirmed that work running in the session may stop.
	StopWork bool `json:"stop_work"`
	// CopySessionID is a copy's or a spawn's: the id core gave the new session. A core from before
	// spawns had one sends none, and Claude Code then picks the id.
	CopySessionID *string `json:"copy_session_id"`
}

// CaptureTextMax is the most a capture reports, in bytes: core's captureTextMax
// (tools/go/core/internal/fleet/tmux.go), which counts characters, so a text of this many bytes
// is never over it.
const CaptureTextMax = 256 << 10

// Result is how a command ended: Result done or failed, Reason a short code. Text is a capture's
// pane text.
type Result struct {
	Result      string  `json:"result"`
	Reason      string  `json:"reason,omitempty"`
	TmuxSession string  `json:"tmux_session,omitempty"`
	Text        *string `json:"text,omitempty"`
}

// Core is core's command routes for this machine.
type Core interface {
	Commands(ctx context.Context) ([]Command, error)
	Claim(ctx context.Context, id string) (Command, error)
	Report(ctx context.Context, id string, r Result) error
}

// HTTPCore is Core over core's fleet-rotator routes.
type HTTPCore struct {
	Client    *registry.Client
	MachineID string
}

func (c *HTTPCore) base() string { return "/machines/" + url.PathEscape(c.MachineID) + "/commands" }

// Commands lists the machine's waiting commands, with no text.
func (c *HTTPCore) Commands(ctx context.Context) ([]Command, error) {
	var out struct {
		Commands []Command `json:"commands"`
	}
	err := c.Client.Call(ctx, http.MethodGet, c.base(), nil, &out)
	return out.Commands, err
}

// Claim takes the command, once.
func (c *HTTPCore) Claim(ctx context.Context, id string) (Command, error) {
	var out Command
	err := c.Client.Call(ctx, http.MethodPost, c.base()+"/"+url.PathEscape(id)+"/claim", nil, &out)
	return out, err
}

// Report records how the command ended.
func (c *HTTPCore) Report(ctx context.Context, id string, r Result) error {
	return c.Client.Call(ctx, http.MethodPost, c.base()+"/"+url.PathEscape(id)+"/result", r, nil)
}

// Options configure a Runner.
type Options struct {
	Core Core
	Tmux tmux.Runner
	// ProcRoot is /proc; a test gives a fake one.
	ProcRoot string
	// Home is the user's home: a spawn's directory must be in it.
	Home string
	// ConfigDir is fleetd's first --config-dir: a spawned session uses it, named by
	// CLAUDE_CONFIG_DIR when it is not ~/.claude.
	ConfigDir string
	// Off (fleetd --no-tmux) fails every command with reason tmux-off and types nothing.
	Off bool
	// Rows are the live sessions of the last scan, nil until one ended.
	Rows func() []discover.Row
	// Ended are the last scan's sessions with the ended ones, which a restart or a copy opens. Nil
	// knows none.
	Ended func() []discover.Row
	// LookPath finds a binary on PATH (exec.LookPath unless a test sets it).
	LookPath func(string) (string, error)
	// End asks a session's process to end (SIGTERM unless a test sets it).
	End func(pid int) error
	// Waits bound an adopt (defaultWaits when zero).
	Waits Waits
}

// Runner runs the commands. Run is called from one goroutine.
type Runner struct {
	o      Options
	unsent map[string]Result // results core has not taken yet, by command id
}

// New is a Runner.
func New(o Options) *Runner {
	if o.LookPath == nil {
		o.LookPath = exec.LookPath
	}
	if o.ProcRoot == "" {
		o.ProcRoot = "/proc"
	}
	if o.Ended == nil {
		o.Ended = func() []discover.Row { return nil }
	}
	if o.End == nil {
		o.End = endProcess
	}
	if o.Waits == (Waits{}) {
		o.Waits = defaultWaits
	}
	return &Runner{o: o, unsent: map[string]Result{}}
}

// Run sends the results core has not taken, then, when waiting is above zero, lists, claims,
// runs and reports each waiting command.
func (r *Runner) Run(ctx context.Context, waiting int64) {
	for id, res := range r.unsent {
		if err := r.o.Core.Report(ctx, id, res); err == nil || !transient(err) {
			delete(r.unsent, id)
		}
	}
	if waiting <= 0 || r.o.Rows() == nil {
		// Before the first scan ends no session is known, and a send or an adopt would fail as if
		// its session had ended. The commands wait for the next call.
		return
	}
	list, err := r.o.Core.Commands(ctx)
	if err != nil {
		slog.Warn("fleetd: listing the tmux commands failed; fleetd asks again at the next interval", "err", err)
		return
	}
	for _, c := range list {
		if _, ok := r.unsent[c.ID]; ok {
			continue
		}
		claimed, err := r.o.Core.Claim(ctx, c.ID)
		if err != nil {
			slog.Info("fleetd: core did not hand over a tmux command; it is not run", "command", c.ID, "err", err)
			continue
		}
		res := r.run(ctx, claimed)
		slog.Info("fleetd: ran a tmux command a person asked for", "command", c.ID, "kind", claimed.Kind,
			"result", res.Result, "reason", res.Reason)
		// A capture's report is not kept to send again: its pane text stays in memory no longer than
		// one report, and the view asks for a new capture.
		if err := r.o.Core.Report(ctx, c.ID, res); err != nil && transient(err) && claimed.Kind != "capture" {
			r.unsent[c.ID] = res
		}
	}
}

func failed(reason string) Result { return Result{Result: "failed", Reason: reason} }

// run runs one claimed command. It never logs a send's text, a spawn's prompt or a capture's text.
func (r *Runner) run(ctx context.Context, c Command) Result {
	if r.o.Off {
		return failed("tmux-off")
	}
	switch c.Kind {
	case "send":
		return r.send(ctx, c)
	case "spawn":
		return r.spawn(ctx, c)
	case "capture":
		return r.capture(ctx, c)
	case "adopt":
		return r.adopt(ctx, c)
	case "restart":
		return r.restart(ctx, c)
	case "copy":
		return r.copy(ctx, c)
	}
	return failed("unknown-kind")
}

// ReasonOfTmux is the short code core records for an error of package tmux.
func ReasonOfTmux(err error) string {
	switch {
	case errors.Is(err, tmux.ErrNotInTmux):
		return "not-in-tmux"
	case errors.Is(err, tmux.ErrPaneGone):
		return "pane-gone"
	case errors.Is(err, tmux.ErrNoTmux):
		return "no-tmux"
	case errors.Is(err, tmux.ErrNameTaken):
		return "name-taken"
	}
	return "tmux-failed"
}

// ErrSessionNotLive: no live row of the last scan has the session's id.
var ErrSessionNotLive = errors.New("the session is not live on this machine")

// LivePane is the pane of session's live process in rows, found again from procRoot now. A
// session with no live row is ErrSessionNotLive; other errors are tmux.Find's.
func LivePane(ctx context.Context, r tmux.Runner, procRoot string, rows []discover.Row, session string) (tmux.Pane, error) {
	row, ok := liveRow(rows, session)
	if !ok {
		return tmux.Pane{}, ErrSessionNotLive
	}
	return tmux.Find(ctx, r, procRoot, row.TerminalPID(procRoot))
}

// liveRow is session's live row.
func liveRow(rows []discover.Row, session string) (discover.Row, bool) {
	for i := len(rows) - 1; i >= 0; i-- {
		if row := rows[i]; row.Live && row.SessionID == strings.ToLower(session) && row.PID > 0 {
			return row, true
		}
	}
	return discover.Row{}, false
}

// paneOf is the pane of session's live process, found again from /proc now, or the failed result.
func (r *Runner) paneOf(ctx context.Context, session string) (tmux.Pane, *Result) {
	p, err := LivePane(ctx, r.o.Tmux, r.o.ProcRoot, r.o.Rows(), session)
	if errors.Is(err, ErrSessionNotLive) {
		res := failed("session-not-live")
		return tmux.Pane{}, &res
	}
	if err != nil {
		res := failed(ReasonOfTmux(err))
		return tmux.Pane{}, &res
	}
	return p, nil
}

// send types the text into the pane of the session's live process.
func (r *Runner) send(ctx context.Context, c Command) Result {
	if c.SessionID == nil || c.Text == nil || *c.Text == "" {
		return failed("no-text")
	}
	p, res := r.paneOf(ctx, *c.SessionID)
	if res != nil {
		return *res
	}
	if err := tmux.Submit(ctx, r.o.Tmux, p, *c.Text); err != nil {
		return failed("tmux-failed")
	}
	return Result{Result: "done"}
}

// capture reads the visible pane of the session's live process, with its colors, and types nothing.
func (r *Runner) capture(ctx context.Context, c Command) Result {
	if c.SessionID == nil {
		return failed("no-session")
	}
	p, res := r.paneOf(ctx, *c.SessionID)
	if res != nil {
		return *res
	}
	out, err := tmux.Capture(ctx, r.o.Tmux, p)
	if err != nil {
		return failed(ReasonOfTmux(err))
	}
	text := string(LastLines(out, CaptureTextMax))
	return Result{Result: "done", Text: &text}
}

// LastLines is the end of out in at most most bytes: the whole lines after the first line break
// in that tail, so the cut splits no escape sequence and no UTF-8 rune. A tail with no line break
// starts at its first rune.
func LastLines(out []byte, most int) []byte {
	if len(out) <= most {
		return out
	}
	tail := out[len(out)-most:]
	if i := bytes.IndexByte(tail, '\n'); i >= 0 && i < len(tail)-1 {
		return tail[i+1:]
	}
	for len(tail) > 0 && !utf8.RuneStart(tail[0]) {
		tail = tail[1:]
	}
	return tail
}

// InHome is dir resolved (every symbolic link followed) when it is a directory under home, else "".
func InHome(home, dir string) string {
	if home == "" || !filepath.IsAbs(dir) {
		return ""
	}
	realHome, err := filepath.EvalSymlinks(home)
	if err != nil {
		return ""
	}
	real, err := filepath.EvalSymlinks(filepath.Clean(dir))
	if err != nil {
		return ""
	}
	rel, err := filepath.Rel(realHome, real)
	if err != nil || rel == ".." || strings.HasPrefix(rel, "../") || filepath.IsAbs(rel) {
		return ""
	}
	if st, err := os.Stat(real); err != nil || !st.IsDir() {
		return ""
	}
	return real
}

// spawn starts Claude Code in a new detached tmux session in the command's directory, with the
// command's text, when it has one, as Claude Code's first prompt (tmux.NewSession's prompt).
func (r *Runner) spawn(ctx context.Context, c Command) Result {
	if c.Dir == nil || c.TmuxSession == nil {
		return failed("no-dir")
	}
	dir := InHome(r.o.Home, *c.Dir)
	if dir == "" {
		return failed("outside-home")
	}
	claude, err := tmux.FindClaude(r.o.Home, r.o.LookPath)
	if err != nil {
		return failed("no-claude")
	}
	prompt := ""
	if c.Text != nil {
		prompt = *c.Text
	}
	command := tmux.Quote(claude)
	if c.CopySessionID != nil {
		command += " --session-id " + tmux.Quote(strings.ToLower(*c.CopySessionID))
	}
	if err := tmux.NewSession(ctx, r.o.Tmux, *c.TmuxSession, dir, r.configEnv(r.o.ConfigDir), command, prompt); err != nil {
		return failed(ReasonOfTmux(err))
	}
	return Result{Result: "done", TmuxSession: *c.TmuxSession}
}

// transient tells whether a report may succeed when sent again: anything but core's 4xx refusal.
func transient(err error) bool {
	var pe *registry.ProblemError
	if errors.As(err, &pe) {
		return pe.Status >= 500 || pe.Status == http.StatusTooManyRequests || pe.Status == http.StatusRequestTimeout
	}
	return true
}
