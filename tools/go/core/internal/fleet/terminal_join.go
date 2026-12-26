package fleet

// The browser's half of a terminal: the open, the wait for fleetd's stream, the join of the two
// sockets and the end. The join copies binary messages both ways and counts them, closes after
// terminalIdle with no byte from the browser, pings both sockets, and runs the gate again every
// terminalRecheck. Bytes are never logged, stored or put in an error.

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// statusTerminalFailed is the close status fleetd's stream ends with when it could not open the
// terminal, or the terminal ended on fleetd's side; the close reason is the reason code.
const statusTerminalFailed websocket.StatusCode = 4000

// browserFrame is one checked message from the browser: terminal bytes, or a resize or history
// frame written again from its checked fields.
type browserFrame struct {
	kind websocket.MessageType
	data []byte
	// resize says data is a resize frame.
	resize bool
}

// browserIn are the browser's checked messages. reason is set before frames closes: why the
// browser's side ended.
type browserIn struct {
	frames chan browserFrame
	quit   chan struct{}
	reason string
}

// serveBrowser serves one browser socket from its upgrade to its end.
func (t *Terminals) serveBrowser(ctx context.Context, b *websocket.Conn, o opening) {
	defer b.CloseNow()
	if !t.serve() {
		_ = writeFrame(ctx, b, stateFrame{Type: "state", State: "closed", Reason: "restarting"})
		_ = b.Close(websocket.StatusNormalClosure, "restarting")
		return
	}
	defer t.serving.Done()
	term, secret, pod, err := t.open(ctx, o)
	if err != nil {
		reason := reasonOf(ctx, err)
		_ = writeFrame(ctx, b, stateFrame{Type: "state", State: "closed", Reason: reason})
		_ = b.Close(websocket.StatusNormalClosure, reason)
		return
	}
	var wg sync.WaitGroup
	in := &browserIn{frames: make(chan browserFrame), quit: make(chan struct{})}
	wg.Go(func() { readBrowser(ctx, b, in) })
	term.control = pod
	var stream *streamHalf
	reason := "closed"
	if err := writeFrame(ctx, b, stateFrame{Type: "state", State: "connecting"}); err == nil {
		f := openFrame{Type: "open", TerminalID: term.id, SessionID: term.session, Secret: secret, Cols: o.cols, Rows: o.rows, Shell: term.start}
		if pod == t.Relay.Self() {
			err = t.deliver(ctx, term.machine, f)
		} else {
			err = t.Relay.Open(ctx, pod, f)
		}
		switch {
		case errors.Is(err, errRelayOff):
			reason = "relay-off"
		case err != nil:
			reason = "machine-offline"
		default:
			stream, reason = t.await(ctx, term, in)
			if stream != nil && reason == "" {
				reason = t.join(ctx, term, b, stream.conn, in, &wg)
			}
		}
	}
	if term.shell {
		reason = shellReason(reason)
	}
	t.end(ctx, term, b, stream, in, &wg, reason)
}

// shellReason is the reason a recorded shell's terminal ended with: fleetd names a session's
// reasons for some of a shell's.
func shellReason(reason string) string {
	switch reason {
	case "not-in-tmux":
		// A fleetd from before shells took the shell's id for a session's.
		return "fleetd-too-old"
	case "pane-gone":
		return "shell-ended"
	}
	return reason
}

// readBrowser reads the browser's messages into in until the socket ends. A text frame that is
// not a checked resize or history closes the socket with 1008; a message past browserMessageMax
// is closed with 1009 by the socket itself.
func readBrowser(ctx context.Context, b *websocket.Conn, in *browserIn) {
	defer close(in.frames)
	for {
		kind, data, err := b.Read(ctx)
		if err != nil {
			in.reason = "closed"
			if errors.Is(err, websocket.ErrMessageTooBig) {
				in.reason = "message-too-big"
			}
			return
		}
		f, ok := checkBrowser(kind, data)
		if !ok {
			in.reason = "bad-frame"
			_ = b.Close(websocket.StatusPolicyViolation, "a text frame is resize or history, in range")
			return
		}
		select {
		case in.frames <- f:
		case <-in.quit:
			in.reason = "closed"
			return
		}
	}
}

// checkBrowser checks one browser message: binary is terminal bytes; text is {type: resize, cols,
// rows} or {type: history, lines}, with nothing else, in range.
func checkBrowser(kind websocket.MessageType, data []byte) (browserFrame, bool) {
	if kind == websocket.MessageBinary {
		return browserFrame{kind: kind, data: data}, true
	}
	var f struct {
		Type  string `json:"type"`
		Cols  *int   `json:"cols"`
		Rows  *int   `json:"rows"`
		Lines *int   `json:"lines"`
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if dec.Decode(&f) != nil || dec.Decode(&struct{}{}) != io.EOF {
		return browserFrame{}, false
	}
	within := func(n *int, most int) bool { return n != nil && *n >= 1 && *n <= most }
	var out any
	switch {
	case f.Type == "resize" && within(f.Cols, terminalSizeMax) && within(f.Rows, terminalSizeMax) && f.Lines == nil:
		out = map[string]any{"type": "resize", "cols": *f.Cols, "rows": *f.Rows}
	case f.Type == "history" && within(f.Lines, historyLinesMax) && f.Cols == nil && f.Rows == nil:
		out = map[string]any{"type": "history", "lines": *f.Lines}
	default:
		return browserFrame{}, false
	}
	text, err := json.Marshal(out)
	return browserFrame{kind: websocket.MessageText, data: text, resize: f.Type == "resize"}, err == nil
}

// await waits up to terminalSecretAge for fleetd's stream, or until Stop. It keeps the browser's
// last resize and sends it on once the stream is there; other messages before the stream are
// dropped (the page sends input only once the terminal is open).
func (t *Terminals) await(ctx context.Context, term *terminal, in *browserIn) (*streamHalf, string) {
	timer := time.NewTimer(secretAgePeriod())
	defer timer.Stop()
	var resize []byte
	for {
		select {
		case s := <-term.waiter.stream:
			if resize != nil && writeMessage(ctx, s.conn, websocket.MessageText, resize) != nil {
				return s, "closed"
			}
			return s, ""
		case f, ok := <-in.frames:
			if !ok {
				return nil, in.reason
			}
			if f.resize {
				resize = f.data
			}
		case <-timer.C:
			return nil, "machine-offline"
		case <-t.base.Done():
			return nil, "restarting"
		}
	}
}

func writeMessage(ctx context.Context, conn *websocket.Conn, kind websocket.MessageType, data []byte) error {
	ctx, cancel := context.WithTimeout(ctx, terminalWriteWait)
	defer cancel()
	return conn.Write(ctx, kind, data)
}

// join relays between the browser b and fleetd's stream s until one side ends, a ping of either
// fails (keepAlive), the browser sends no byte for terminalIdle, the gate stops passing, a
// front-door caller's JWT expires, or Stop ends every terminal (restarting). It runs
// the re-check once before any byte moves, as the caller or the gate may have changed while
// fleetd built the viewer. It sends state open before the first message from the stream. It
// answers why the terminal ended; the goroutines it starts end once both sockets are closed
// (end).
func (t *Terminals) join(ctx context.Context, term *terminal, b, s *websocket.Conn, in *browserIn, wg *sync.WaitGroup) string {
	if reason := t.recheck(ctx, term); reason != "" {
		return reason
	}
	active := make(chan struct{}, 1)
	poke := func() {
		select {
		case active <- struct{}{}:
		default:
		}
	}
	fromFleetd, toFleetd := make(chan string, 1), make(chan string, 1)
	wg.Go(func() {
		opened := false
		for {
			kind, data, err := s.Read(ctx)
			if err != nil {
				fromFleetd <- streamReason(err)
				return
			}
			if !opened {
				opened = true
				if writeFrame(ctx, b, stateFrame{Type: "state", State: "open"}) != nil {
					fromFleetd <- "closed"
					return
				}
			}
			if kind == websocket.MessageText {
				data = checkHistory(data)
				if data == nil {
					continue
				}
			} else {
				term.bytesOut.Add(int64(len(data)))
			}
			if writeMessage(ctx, b, kind, data) != nil {
				fromFleetd <- "closed"
				return
			}
		}
	})
	wg.Go(func() {
		for f := range in.frames {
			if f.kind == websocket.MessageBinary {
				poke()
				term.bytesIn.Add(int64(len(f.data)))
			}
			if writeMessage(ctx, s, f.kind, f.data) != nil {
				toFleetd <- "closed"
				return
			}
		}
		toFleetd <- in.reason
	})
	// The reads of b and of s take the pongs. The pings stop when join returns, and end closes
	// the sockets.
	pinging, stopPings := context.WithCancel(ctx)
	defer stopPings()
	wg.Go(func() { keepAlive(pinging, b) })
	wg.Go(func() { keepAlive(pinging, s) })
	idleFor := idlePeriod()
	idle := time.NewTimer(idleFor)
	defer idle.Stop()
	recheck := time.NewTicker(recheckPeriod())
	defer recheck.Stop()
	var expired <-chan time.Time
	if exp := term.caller.Expires; !exp.IsZero() {
		timer := time.NewTimer(exp.Sub(t.Now()))
		defer timer.Stop()
		expired = timer.C
	}
	for {
		select {
		case reason := <-fromFleetd:
			return reason
		case reason := <-toFleetd:
			return reason
		case <-active:
			idle.Reset(idleFor)
		case <-idle.C:
			return "idle"
		case <-expired:
			return "signed-out"
		case <-recheck.C:
			if reason := t.recheck(ctx, term); reason != "" {
				return reason
			}
		case <-t.base.Done():
			return "restarting"
		}
	}
}

// checkHistory is fleetd's history frame {type: history, text} written again, or nil for any
// other text frame.
func checkHistory(data []byte) []byte {
	var f struct {
		Type string  `json:"type"`
		Text *string `json:"text"`
	}
	if json.Unmarshal(data, &f) != nil || f.Type != "history" || f.Text == nil {
		return nil
	}
	out, err := json.Marshal(map[string]any{"type": "history", "text": *f.Text})
	if err != nil {
		return nil
	}
	return out
}

// streamReason is why fleetd's stream ended: the reason of a close 4000, or closed.
func streamReason(err error) string {
	var ce websocket.CloseError
	if errors.As(err, &ce) && ce.Code == statusTerminalFailed {
		if reasonPattern.MatchString(ce.Reason) {
			return ce.Reason
		}
		return "tmux-failed"
	}
	return "closed"
}

// recheck runs term's gate again in a read-only transaction: the caller is still signed in
// (callerLive), the setting and the person check pass, and the session is in its pane, or the shell
// has not ended. Then it
// marks the row seen, so no sweep takes it for a dead pod's; a row already closed (swept) ends
// the terminal. It answers "" while the terminal goes on, else the reason it ends.
func (t *Terminals) recheck(ctx context.Context, term *terminal) string {
	err := pgx.BeginTxFunc(ctx, t.Pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if err := t.callerLive(ctx, tx, term.opening); err != nil {
			return err
		}
		if term.shell {
			if err := mayCommandLocking(ctx, tx, term.machine, term.principal, TmuxShellSetting, false); err != nil {
				return err
			}
			_, err := liveShell(ctx, tx, term.principal, term.session)
			return err
		}
		if err := mayCommandLocking(ctx, tx, term.machine, term.principal, TmuxTerminalSetting, false); err != nil {
			return err
		}
		return inTmux(ctx, tx, term.session, term.machine)
	})
	if err != nil {
		return reasonOf(ctx, err)
	}
	tag, err := t.Pool.Exec(ctx, `UPDATE fleet_terminals SET seen_at = $2 WHERE id = $1 AND closed_at IS NULL`,
		term.id, t.Now())
	if err != nil {
		return reasonOf(ctx, err)
	}
	if tag.RowsAffected() == 0 {
		return "closed"
	}
	return ""
}

// errSignedOut ends a terminal whose caller is no longer signed in, or no longer passes the
// person class.
var errSignedOut = httpx.WithReason(http.StatusUnauthorized, "the caller that opened this terminal is signed out", "signed-out")

// callerLive is nil while o's caller could open its terminal now: its session row is live
// (realtime's session read), its access token is live, a front-door caller's header still
// resolves to the same principal under the front door's settings as they are now (fail closed
// with no FrontDoor), and a caller that is not a person signed in themselves is still named by
// PersonAlsoSetting (an anonymous caller still acting as o's principal). join also ends a
// front-door caller's terminal at its JWT's exp.
func (t *Terminals) callerLive(ctx context.Context, tx pgx.Tx, o opening) error {
	c, principal := o.caller, o.principal
	now := t.Now().UTC()
	live := true
	switch {
	case c.SessionKind == auth.SessionFrontDoor:
		if t.FrontDoor == nil {
			return errSignedOut
		}
		again, err := t.FrontDoor.Resolve(ctx, o.assertion, "terminal")
		if err != nil {
			return err
		}
		live = again != nil && again.Principal == principal
	case c.Kind == auth.KindPerson && c.SessionID != "":
		idHash, err := hex.DecodeString(c.SessionID)
		if err != nil {
			return errSignedOut
		}
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM auth_sessions WHERE id_hash = $1
			AND revoked_at IS NULL AND idle_expires_at > $2 AND absolute_expires_at > $2)`, idHash, now).Scan(&live); err != nil {
			return err
		}
	case c.Kind == auth.KindToken:
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM personal_access_tokens WHERE id = $1
			AND revoked_at IS NULL AND expires_at > $2)`, c.TokenID, now).Scan(&live); err != nil {
			return err
		}
	}
	if !live {
		return errSignedOut
	}
	if c.SignedIn() {
		return nil
	}
	also, err := auth.ReadPersonAlso(ctx, tx)
	if err != nil {
		return err
	}
	if !slices.Contains(also, auth.PersonEntry(c)) {
		return errSignedOut
	}
	if c.Kind == auth.KindAnonymous {
		as, err := auth.ReadAnonymousAs(ctx, tx)
		if err != nil {
			return err
		}
		if as != principal {
			return errSignedOut
		}
	}
	return nil
}

// end closes the browser with state closed and reason, closes fleetd's stream, sends close on the
// control socket, here or through the Relay on the pod that holds it (so fleetd ends a viewer it
// may still be building), waits for the goroutines, then records the end and its audit. b and in are
// nil for a terminal that nobody looks at (startShell).
func (t *Terminals) end(ctx context.Context, term *terminal, b *websocket.Conn, s *streamHalf, in *browserIn,
	wg *sync.WaitGroup, reason string) {
	ctx = context.WithoutCancel(ctx)
	t.untrack(term)
	if b != nil {
		close(in.quit)
		_ = writeFrame(ctx, b, stateFrame{Type: "state", State: "closed", Reason: reason})
		_ = b.Close(websocket.StatusNormalClosure, reason)
	}
	if s != nil {
		_ = s.conn.Close(websocket.StatusNormalClosure, reason)
		close(s.done)
	}
	var err error
	if term.control == t.Relay.Self() {
		err = t.deliver(ctx, term.machine, closeFrame{Type: "close", TerminalID: term.id})
	} else {
		err = t.Relay.Close(ctx, term.control, term.id)
	}
	if err != nil && !errors.Is(err, errNoControl) && !errors.Is(err, errRelayOff) {
		slog.WarnContext(ctx, "a terminal's close did not reach fleetd", "terminal_id", term.id)
	}
	wg.Wait()
	write, cancel := context.WithTimeout(ctx, terminalWriteWait)
	defer cancel()
	now := t.Now()
	err = pgx.BeginFunc(write, t.Pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(write, `UPDATE fleet_terminals SET closed_at = $2, close_reason = $3
			WHERE id = $1 AND closed_at IS NULL`, term.id, now, reason)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			// A sweep closed the row and wrote its close audit already.
			return nil
		}
		return t.audit(write, tx, term, map[string]any{"phase": "close", "reason": reason,
			"bytes_in": term.bytesIn.Load(), "bytes_out": term.bytesOut.Load(),
			"seconds": int64(now.Sub(term.opened).Seconds())})
	})
	if err != nil {
		slog.WarnContext(ctx, "a terminal's end was not recorded", "terminal_id", term.id, "error", err.Error())
	}
}

// forward joins fleetd's stream s to the browser's half on another pod, through the Relay,
// message by message, until one side ends or a ping of the joined socket fails. A close 4000 passes on with its reason when that
// matches reasonPattern, else with tmux-failed; any other end passes on as a close 1000 with its
// reason when that matches, else with closed.
func (t *Terminals) forward(ctx context.Context, s *websocket.Conn, pod, id string) {
	b, err := t.Relay.Join(ctx, pod, id)
	if err != nil {
		reason := "closed"
		if errors.Is(err, errRelayOff) {
			reason = "relay-off"
		}
		_ = s.Close(websocket.StatusNormalClosure, reason)
		return
	}
	defer b.CloseNow()
	var wg sync.WaitGroup
	ended := make(chan struct{}, 2)
	// stopping is set before forward closes both sides itself, so a pipe passes no close on.
	var stopping atomic.Bool
	pipe := func(from, to *websocket.Conn) {
		defer func() { ended <- struct{}{} }()
		for {
			kind, data, err := from.Read(ctx)
			if err != nil {
				if !stopping.Load() {
					_ = to.Close(forwardedClose(err))
				}
				return
			}
			if writeMessage(ctx, to, kind, data) != nil {
				return
			}
		}
	}
	pinging, stop := context.WithCancel(ctx)
	defer stop()
	wg.Go(func() { pipe(s, b) })
	wg.Go(func() { pipe(b, s) })
	wg.Go(func() { keepAlive(pinging, b) })
	select {
	case <-ended:
	case <-t.base.Done():
		// This pod is stopping: both sides end with restarting, as a local terminal does.
		stopping.Store(true)
		// The browser's pod passes on a reason only from a close 4000 (streamReason).
		_ = b.Close(statusTerminalFailed, "restarting")
		_ = s.Close(websocket.StatusNormalClosure, "restarting")
	}
	stop()
	_ = s.CloseNow()
	_ = b.CloseNow()
	wg.Wait()
}

// forwardedClose is the close forward passes on for a side that ended with err.
func forwardedClose(err error) (websocket.StatusCode, string) {
	var ce websocket.CloseError
	switch {
	case !errors.As(err, &ce):
		return websocket.StatusNormalClosure, "closed"
	case ce.Code == statusTerminalFailed:
		return ce.Code, streamReason(err)
	case reasonPattern.MatchString(ce.Reason):
		return websocket.StatusNormalClosure, ce.Reason
	}
	return websocket.StatusNormalClosure, "closed"
}
