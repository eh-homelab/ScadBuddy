package terminal

// This file is fleetd's half of a live terminal (#11247, spec 2026-12-21-fleet-live-terminal-design
// §7): one control socket to core, which sends open and close, and per terminal a viewer session,
// a tmux client attached to it in a PTY, and a stream socket that carries the PTY's bytes both
// ways. Log lines and errors carry the terminal id and the reason; they hold no terminal bytes,
// history text or secret.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/creack/pty"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmuxcmd"
)

const (
	// historyLinesMax is the most lines a history asks for: core's historyLinesMax
	// (tools/go/core/internal/fleet/terminal.go).
	historyLinesMax = 5000
	// streamMessageMax bounds one message on a stream, both ways: core's streamMessageMax.
	streamMessageMax = 1 << 20
	// controlMessageMax bounds one message from core on the control socket.
	controlMessageMax = 64 << 10
	// sizeMax is the most columns or rows a terminal takes, as core checks a resize.
	sizeMax = 1000
	// backoffMin and backoffMax bound the wait before the control socket is dialed again.
	backoffMin = time.Second
	backoffMax = time.Minute
	// cleanupTimeout bounds the tmux call that kills a viewer after its terminal ended.
	cleanupTimeout = 10 * time.Second
	// readSize is the most PTY bytes one binary message carries.
	readSize = 32 << 10
)

// statusFailed is the close status of a stream that ends on fleetd's side: its close reason is
// the reason code core shows (the plan's wire protocol).
const statusFailed websocket.StatusCode = 4000

// secretHeader carries a terminal's one-time stream secret.
const secretHeader = "X-ScadBuddy-Terminal-Secret"

// PTY is the attach client's terminal. Close ends the attach process.
type PTY interface {
	io.ReadWriteCloser
	Resize(cols, rows int) error
}

// Options configure Run.
type Options struct {
	// Dial opens a WebSocket to route under core's fleet-rotator routes ((*registry.Client).Dial).
	Dial      func(ctx context.Context, route string, h http.Header) (*websocket.Conn, error)
	MachineID string
	Tmux      tmux.Runner
	// Rows are the live sessions of the last scan.
	Rows func() []discover.Row
	// Off (fleetd --no-tmux) refuses every terminal with reason tmux-off and runs no tmux. A
	// terminal id that is not a lower-case UUID is refused with tmux-failed first.
	Off bool
	// Attach starts a tmux client of the viewer session name in a PTY (AttachTmux unless a test
	// sets it).
	Attach func(ctx context.Context, socket, name string, cols, rows int) (PTY, error)
	// ProcRoot is /proc; a test gives a fake one.
	ProcRoot string
	// Home is the user's home: a shell starts in it, or in a directory under it.
	Home string
	// ShellCommand is the command line of a shell's tmux pane: this fleetd's `shell` for the
	// shell's id. Nil refuses every shell.
	ShellCommand func(id string) []string
}

// frame is a text message of the control socket or a stream; each type uses some fields.
type frame struct {
	Type       string `json:"type"`
	TerminalID string `json:"terminal_id,omitempty"`
	SessionID  string `json:"session_id,omitempty"`
	Secret     string `json:"secret,omitempty"`
	Cols       int    `json:"cols,omitempty"`
	Rows       int    `json:"rows,omitempty"`
	Lines      int    `json:"lines,omitempty"`
	// Shell is set on the open of a recorded shell's terminal (#11495); SessionID is then the
	// shell's id.
	Shell *shellFrame `json:"shell,omitempty"`
}

// shellFrame says which shell a terminal shows. Start asks fleetd to start it when its tmux
// session is not there, in Dir ("" for the home directory).
type shellFrame struct {
	Start bool   `json:"start"`
	Dir   string `json:"dir"`
}

type runner struct {
	o    Options
	mu   sync.Mutex
	open map[string]context.CancelFunc // the terminals held, by id
	wg   sync.WaitGroup
}

// Run kills the viewer sessions a crash left on each tmux server of Rows(), then holds core's
// control socket until ctx ends. It dials it again after backoffMin, doubling up to backoffMax
// while each dial fails or its socket ends within backoffMax. It returns once every terminal it opened has ended and its viewer is killed.
func Run(ctx context.Context, o Options) {
	if o.ProcRoot == "" {
		o.ProcRoot = "/proc"
	}
	if o.Attach == nil {
		o.Attach = AttachTmux
	}
	if !o.Off {
		killLeftovers(ctx, o)
	}
	r := &runner{o: o, open: map[string]context.CancelFunc{}}
	defer r.wg.Wait()
	backoff := backoffMin
	for {
		held, err := r.control(ctx)
		if ctx.Err() != nil {
			return
		}
		long := held >= backoffMax
		if long {
			backoff = backoffMin
		}
		slog.Info("fleetd: the live terminals' control socket ended; fleetd dials it again", "err", err, "in", backoff)
		select {
		case <-ctx.Done():
			return
		case <-after(backoff):
		}
		if !long {
			backoff = min(backoff*2, backoffMax)
		}
	}
}

// now and after are the clock of Run's backoff; a test sets them.
var (
	now   = time.Now
	after = time.After
)

// killLeftovers runs KillLeftovers once on each tmux server a live session of Rows() runs on.
func killLeftovers(ctx context.Context, o Options) {
	seen := map[string]bool{}
	for _, row := range o.Rows() {
		if !row.Live || row.PID <= 0 {
			continue
		}
		p, ok := tmux.PaneOf(o.ProcRoot, row.TerminalPID(o.ProcRoot))
		if !ok || seen[p.Socket] {
			continue
		}
		seen[p.Socket] = true
		if err := KillLeftovers(ctx, o.Tmux, p.Socket); err != nil {
			slog.Warn("fleetd: killing the viewer sessions left from before failed", "err", err)
		}
	}
}

// control holds one control socket until it ends, and answers how long it held it: 0 when the
// dial failed.
func (r *runner) control(ctx context.Context) (held time.Duration, err error) {
	conn, err := r.o.Dial(ctx, "/machines/"+url.PathEscape(r.o.MachineID)+"/terminal-control", nil)
	if err != nil {
		return 0, err
	}
	open := now()
	defer conn.CloseNow()
	conn.SetReadLimit(controlMessageMax)
	slog.Info("fleetd: the live terminals' control socket is open")
	for {
		// The read also answers core's pings.
		typ, b, err := conn.Read(ctx)
		if err != nil {
			return now().Sub(open), err
		}
		if typ != websocket.MessageText {
			continue
		}
		var f frame
		if err := json.Unmarshal(b, &f); err != nil {
			slog.Warn("fleetd: core sent a control frame that does not parse; it is dropped")
			continue
		}
		switch f.Type {
		case "open":
			r.start(ctx, f)
		case "close":
			r.stop(f.TerminalID)
		}
	}
}

// start opens terminal f in a goroutine of its own, unless this fleetd holds f's id already.
func (r *runner) start(ctx context.Context, f frame) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, held := r.open[f.TerminalID]; held {
		slog.Warn("fleetd: core opened a live terminal this fleetd holds already; the second open is dropped", "terminal", f.TerminalID)
		return
	}
	tctx, cancel := context.WithCancel(ctx)
	r.open[f.TerminalID] = cancel
	r.wg.Add(1)
	go func() {
		defer r.wg.Done()
		defer func() {
			r.mu.Lock()
			delete(r.open, f.TerminalID)
			r.mu.Unlock()
			cancel()
		}()
		r.serve(tctx, f)
	}()
}

// stop ends terminal id, at whatever step it is.
func (r *runner) stop(id string) {
	r.mu.Lock()
	cancel := r.open[id]
	r.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func clamp(n int) int { return max(1, min(n, sizeMax)) }

// reasonOf is the close reason of a pane that was not found.
func reasonOf(err error) string {
	if errors.Is(err, tmuxcmd.ErrSessionNotLive) {
		return "not-in-tmux"
	}
	return tmuxcmd.ReasonOfTmux(err)
}

// serve runs terminal f until it ends: when ctx ends (core's close, or fleetd stops), the stream
// ends or is refused, or the PTY ends. Once a pane is found, every end kills the viewer session,
// with a context of its own, so a close that came while MakeViewer ran still kills it.
func (r *runner) serve(ctx context.Context, f frame) {
	id := f.TerminalID
	name, err := ViewerName(id)
	if err != nil {
		r.fail(ctx, f, "tmux-failed")
		return
	}
	if r.o.Off {
		r.fail(ctx, f, "tmux-off")
		return
	}
	cols, rows := clamp(f.Cols), clamp(f.Rows)
	pane, reason := r.paneOf(ctx, f, cols, rows)
	if reason != "" {
		r.fail(ctx, f, reason)
		return
	}
	defer func() {
		kctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cleanupTimeout)
		defer cancel()
		if err := KillViewer(kctx, r.o.Tmux, pane.Socket, name); err != nil {
			slog.Warn("fleetd: killing a live terminal's viewer session failed", "terminal", id, "err", err)
		}
	}()
	view := MakeViewer
	if f.Shell != nil {
		view = MakeShellViewer
	}
	if err := view(ctx, r.o.Tmux, pane, name, cols, rows); err != nil {
		if ctx.Err() == nil {
			slog.Warn("fleetd: making a live terminal's viewer session failed", "terminal", id, "err", err)
			r.fail(ctx, f, "tmux-failed")
		}
		return
	}
	if ctx.Err() != nil {
		return
	}
	p, err := r.o.Attach(ctx, pane.Socket, name, cols, rows)
	if err != nil {
		slog.Warn("fleetd: attaching to a live terminal's viewer session failed", "terminal", id, "err", err)
		r.fail(ctx, f, "tmux-failed")
		return
	}
	defer p.Close()
	conn, err := r.dialStream(ctx, f)
	if err != nil {
		if ctx.Err() == nil {
			slog.Warn("fleetd: core refused a live terminal's stream", "terminal", id, "err", err)
		}
		return
	}
	defer conn.CloseNow()
	slog.Info("fleetd: a live terminal is open", "terminal", id)
	reason = r.pump(ctx, conn, p, pane)
	slog.Info("fleetd: a live terminal ended", "terminal", id, "reason", reason)
}

// paneOf is the pane terminal f shows: a session's, or a shell's (shellPane), or why there is none.
func (r *runner) paneOf(ctx context.Context, f frame, cols, rows int) (tmux.Pane, string) {
	if f.Shell != nil {
		return r.shellPane(ctx, f.SessionID, *f.Shell, cols, rows)
	}
	pane, err := tmuxcmd.LivePane(ctx, r.o.Tmux, r.o.ProcRoot, r.o.Rows(), f.SessionID)
	if err != nil {
		return pane, reasonOf(err)
	}
	return pane, ""
}

func (r *runner) dialStream(ctx context.Context, f frame) (*websocket.Conn, error) {
	route := "/machines/" + url.PathEscape(r.o.MachineID) + "/terminals/" + url.PathEscape(f.TerminalID)
	return r.o.Dial(ctx, route, http.Header{secretHeader: {f.Secret}})
}

// fail tells core that terminal f did not open: its stream, closed at once with statusFailed and
// reason. Nothing is sent once ctx ended, as core has ended the terminal then.
func (r *runner) fail(ctx context.Context, f frame, reason string) {
	if ctx.Err() != nil {
		return
	}
	slog.Info("fleetd: a live terminal did not open", "terminal", f.TerminalID, "reason", reason)
	conn, err := r.dialStream(ctx, f)
	if err != nil {
		slog.Warn("fleetd: core refused a live terminal's stream", "terminal", f.TerminalID, "err", err)
		return
	}
	defer conn.CloseNow()
	_ = conn.Close(statusFailed, reason)
}

// pump copies the PTY's bytes to the stream and the stream's to the PTY, and applies the stream's
// resize and history frames, until either ends or ctx ends. It returns once both copies stopped,
// with why the terminal ended.
func (r *runner) pump(ctx context.Context, conn *websocket.Conn, p PTY, pane tmux.Pane) string {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	// A close or a stream's end unblocks a PTY read or write in progress.
	stopClose := context.AfterFunc(ctx, func() { _ = p.Close() })
	defer stopClose()
	conn.SetReadLimit(streamMessageMax)
	var wg sync.WaitGroup
	paneGone := false
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer cancel()
		buf := make([]byte, readSize)
		for {
			n, err := p.Read(buf)
			if n > 0 {
				if conn.Write(ctx, websocket.MessageBinary, buf[:n]) != nil {
					return
				}
			}
			if err != nil {
				if ctx.Err() == nil {
					// The attach client exited: the session's window, so the viewer, ended.
					paneGone = true
					_ = conn.Close(statusFailed, "pane-gone")
				}
				return
			}
		}
	}()
	reason := r.readStream(ctx, conn, p, pane)
	cancel()
	wg.Wait()
	if paneGone {
		return "pane-gone"
	}
	return reason
}

// readStream reads the stream until it ends or ctx ends.
func (r *runner) readStream(ctx context.Context, conn *websocket.Conn, p PTY, pane tmux.Pane) string {
	for {
		typ, b, err := conn.Read(ctx)
		if err != nil {
			return "closed"
		}
		if typ == websocket.MessageBinary {
			if _, err := p.Write(b); err != nil {
				if ctx.Err() != nil {
					return "closed"
				}
				// The attach client is gone: core gets the reason before pump cancels.
				_ = conn.Close(statusFailed, "pane-gone")
				return "pane-gone"
			}
			continue
		}
		var f frame
		if json.Unmarshal(b, &f) != nil {
			continue
		}
		switch f.Type {
		case "resize":
			if f.Cols >= 1 && f.Cols <= sizeMax && f.Rows >= 1 && f.Rows <= sizeMax {
				_ = p.Resize(f.Cols, f.Rows)
			}
		case "history":
			out, err := History(ctx, r.o.Tmux, pane, max(1, min(f.Lines, historyLinesMax)))
			if err != nil {
				// core passes on only a history frame with text: answer an empty one, so the
				// page does not wait.
				out = nil
			}
			if conn.Write(ctx, websocket.MessageText, historyAnswer(out)) != nil {
				return "closed"
			}
		}
	}
}

// historyAnswer is the history frame of out, at most streamMessageMax bytes: the whole lines of
// out's end that fit once JSON-escaped.
func historyAnswer(out []byte) []byte {
	text := tmuxcmd.LastLines(out, streamMessageMax)
	for {
		var b bytes.Buffer
		enc := json.NewEncoder(&b)
		enc.SetEscapeHTML(false)
		_ = enc.Encode(struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}{"history", string(text)})
		msg := bytes.TrimSuffix(b.Bytes(), []byte("\n"))
		over := len(msg) - streamMessageMax
		if over <= 0 || len(text) == 0 {
			return msg
		}
		// Each byte cut from text shortens the JSON by at least one byte.
		text = tmuxcmd.LastLines(text, max(len(text)-over, 0))
	}
}

// ptyProc is a tmux client in a PTY.
type ptyProc struct {
	f    *os.File
	cmd  *exec.Cmd
	once sync.Once
}

func (p *ptyProc) Read(b []byte) (int, error)  { return p.f.Read(b) }
func (p *ptyProc) Write(b []byte) (int, error) { return p.f.Write(b) }

func (p *ptyProc) Resize(cols, rows int) error {
	return pty.Setsize(p.f, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
}

// Close kills the tmux client, waits for it, and closes the PTY.
func (p *ptyProc) Close() error {
	p.once.Do(func() {
		_ = p.cmd.Process.Kill()
		_ = p.cmd.Wait()
		_ = p.f.Close()
	})
	return nil
}

// AttachTmux runs tmux with AttachArgs in a PTY of cols by rows, with TERM=xterm-256color and no
// TMUX in its environment (tmux refuses to attach from inside a tmux client). It asks tmux for its
// version each time, so an upgrade of tmux needs no restart of fleetd.
func AttachTmux(ctx context.Context, socket, name string, cols, rows int) (PTY, error) {
	path, err := exec.LookPath("tmux")
	if err != nil {
		return nil, tmux.ErrNoTmux
	}
	cmd := exec.Command(path, AttachArgs(socket, name, takesFeatures(ctx, tmux.Exec{}))...)
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "TERM=") && !strings.HasPrefix(kv, "TMUX=") && !strings.HasPrefix(kv, "TMUX_PANE=") {
			cmd.Env = append(cmd.Env, kv)
		}
	}
	cmd.Env = append(cmd.Env, "TERM=xterm-256color")
	f, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
	if err != nil {
		return nil, err
	}
	return &ptyProc{f: f, cmd: cmd}, nil
}
