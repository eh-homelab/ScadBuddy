package fleet

// A live terminal on a session's tmux window (#11247; spec 2026-12-21-fleet-live-terminal-design).
// fleetd holds a control socket to core; a person's browser socket makes a terminal, core sends
// "open" on the control socket, and fleetd dials the terminal's stream socket with a one-time
// secret. Core then relays the bytes between the browser and the stream (terminal_join.go). The
// database records the control sockets and the terminals, never a byte: no log, audit row or
// error message carries what the terminal shows or what the person types.

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/origins"
)

const (
	// terminalsPerMachineMax is the most open terminals on one machine.
	terminalsPerMachineMax = 4
	// terminalsPerPersonMax is the most open terminals one person holds, over every machine.
	terminalsPerPersonMax = 8
	// browserMessageMax bounds one message from the browser; a larger one closes it with 1009.
	browserMessageMax = 64 << 10
	// streamMessageMax bounds one message from fleetd's stream.
	streamMessageMax = 1 << 20
	// terminalIdle closes a terminal with no byte from the browser for this long. Bytes to the
	// browser do not count: an idle viewer still draws its status line whenever its text changes.
	// Measured with tmux 3.4 on spark-c9d9 (2026-12-22): a server started with -f /dev/null, a
	// viewer session made as fleetd makes one, attached under script(1) for 75 s with the pane's
	// program asleep, wrote 125 bytes when the clock in the default status-right turned the
	// minute, and nothing at the other ticks of status-interval (15 s).
	terminalIdle = 30 * time.Minute
	// terminalSecretAge is how long after the open fleetd may dial the stream with its secret.
	terminalSecretAge = 30 * time.Second
	// terminalRecheck is how often an open terminal runs its gate again.
	terminalRecheck = 15 * time.Second
	// historyLinesMax is the most lines of the pane's history one history frame asks for.
	historyLinesMax = 5000
	// terminalSizeMax is the most columns, or rows, a terminal takes.
	terminalSizeMax = 1000
	// controlPing is how often core pings fleetd's control socket, and each socket keepAlive
	// keeps.
	controlPing = 20 * time.Second
	// controlMessageMax bounds a message fleetd sends on its control socket.
	controlMessageMax = smallBodyMax
	// terminalWriteWait bounds one write of a frame core makes, and each database write that
	// ends a terminal.
	terminalWriteWait = 10 * time.Second
	// terminalAction is the audit action of a terminal's open and close.
	terminalAction = "fleet.tmux-terminal"
)

// TerminalSecretHeader carries a stream's one-time secret.
const TerminalSecretHeader = "X-ScadBuddy-Terminal-Secret"

// terminalUnseen is how long an open terminal's row goes unseen (seen_at) before any pod
// closes it as a dead pod's: its own pod refreshes it at each re-check.
const terminalUnseen = 3 * terminalRecheck

// recheckEvery, idleAfter, secretAge and pingEvery are the period of an open terminal's gate,
// its idle time, its secret's age and keepAlive's period, in nanoseconds: 0 is terminalRecheck,
// terminalIdle, terminalSecretAge and controlPing. SetTerminalRecheck, SetTerminalIdle,
// SetTerminalSecretAge and SetTerminalPing shorten them for a test.
var recheckEvery, idleAfter, secretAge, pingEvery atomic.Int64

func recheckPeriod() time.Duration { return orDefault(&recheckEvery, terminalRecheck) }

func idlePeriod() time.Duration { return orDefault(&idleAfter, terminalIdle) }

func secretAgePeriod() time.Duration { return orDefault(&secretAge, terminalSecretAge) }

func pingPeriod() time.Duration { return orDefault(&pingEvery, controlPing) }

func orDefault(v *atomic.Int64, d time.Duration) time.Duration {
	if n := v.Load(); n > 0 {
		return time.Duration(n)
	}
	return d
}

// SetTerminalRecheck sets how often an open terminal runs its gate again, for a test, and
// answers the function that puts terminalRecheck back.
func SetTerminalRecheck(d time.Duration) (restore func()) {
	recheckEvery.Store(int64(d))
	return func() { recheckEvery.Store(0) }
}

// SetTerminalIdle sets how long an open terminal may pass with no byte from the browser, for a
// test, and answers the function that puts terminalIdle back.
func SetTerminalIdle(d time.Duration) (restore func()) {
	idleAfter.Store(int64(d))
	return func() { idleAfter.Store(0) }
}

// SetTerminalSecretAge sets how long after the open fleetd may dial the stream, for a test, and
// answers the function that puts terminalSecretAge back.
func SetTerminalSecretAge(d time.Duration) (restore func()) {
	secretAge.Store(int64(d))
	return func() { secretAge.Store(0) }
}

// SetTerminalPing sets how often keepAlive pings a terminal's sockets, and how long it waits for
// each pong, for a test, and answers the function that puts controlPing back.
func SetTerminalPing(d time.Duration) (restore func()) {
	pingEvery.Store(int64(d))
	return func() { pingEvery.Store(0) }
}

// Relay meets a terminal's halves when they are on two of core's pods. Terminals serves its own
// pod itself: it calls Open and Join only for a pod that is not Self.
type Relay interface {
	// Self names this pod's end of the relay, as fleet_terminal_controls.pod and
	// fleet_terminals.browser_pod hold it: an address other pods reach it by, or for localRelay an
	// id unique to the process.
	Self() string
	// Open hands f to the pod that holds the machine's control socket.
	Open(ctx context.Context, pod string, f openFrame) error
	// Close hands a close of terminal terminalID to the pod that holds the machine's control
	// socket.
	Close(ctx context.Context, pod, terminalID string) error
	// Join answers the browser's half of terminal terminalID, held by pod.
	Join(ctx context.Context, pod, terminalID string) (*websocket.Conn, error)
}

// errRelayOff is a Relay's answer for a pod it cannot reach.
var errRelayOff = errors.New("relay-off")

// localRelay is one pod's Relay: it reaches no other pod. self is unique to the process, so
// two replicas are never taken for one.
type localRelay struct{ self string }

func (l localRelay) Self() string { return l.self }

func (localRelay) Open(context.Context, string, openFrame) error { return errRelayOff }

func (localRelay) Close(context.Context, string, string) error { return errRelayOff }

func (localRelay) Join(context.Context, string, string) (*websocket.Conn, error) {
	return nil, errRelayOff
}

// openFrame is core's "open" to fleetd on the control socket.
type openFrame struct {
	Type       string `json:"type"`
	TerminalID string `json:"terminal_id"`
	SessionID  string `json:"session_id"`
	Secret     string `json:"secret"`
	Cols       int    `json:"cols"`
	Rows       int    `json:"rows"`
	// Shell is set for a recorded shell's terminal (#11495): SessionID is then the shell's id.
	Shell *shellFrame `json:"shell,omitempty"`
}

// shellFrame tells fleetd how to make the tmux session of a recorded shell when it is not there.
type shellFrame struct {
	// Start is true until the shell's recorder has started: fleetd then makes the session.
	Start bool `json:"start"`
	// Dir is where it starts; empty is the home directory.
	Dir string `json:"dir,omitempty"`
}

// closeFrame is core's "close" to fleetd on the control socket.
type closeFrame struct {
	Type       string `json:"type"`
	TerminalID string `json:"terminal_id"`
}

// stateFrame tells the browser how its terminal stands.
type stateFrame struct {
	Type   string `json:"type"`
	State  string `json:"state"`
	Reason string `json:"reason,omitempty"`
}

// Terminals serves the live terminals: the browser's socket, fleetd's control socket and each
// terminal's stream.
type Terminals struct {
	Pool  *pgxpool.Pool
	Relay Relay
	// Now is the clock of a terminal's open, its secret's age, its row's seen_at and its
	// caller's session.
	Now func() time.Time
	// Origins are ScadBuddy's own origins: the browser's socket opens only from one of them.
	Origins origins.Rule
	// FrontDoor is the gate's front door (#9444): each re-check resolves a front-door caller's
	// header again with it. Nil ends every front-door caller's terminal at its first re-check.
	FrontDoor *auth.FrontDoor

	// base ends at Stop: each open terminal then ends with restarting.
	base context.Context
	stop context.CancelFunc
	// serving counts the browser sockets, each from its start to its end's record, and the
	// streams forwarded to another pod, each until both its sides are closed (Wait).
	serving sync.WaitGroup

	mu sync.Mutex
	// stopped is set by Wait: a browser socket that starts after it ends at once.
	stopped bool
	// controls are the control sockets this pod holds, by machine id.
	controls map[string]*control
	// waiting are the browser halves this pod holds, by terminal id, from the open to the end.
	waiting map[string]*waiter
}

// control is one fleetd's control socket.
type control struct {
	conn *websocket.Conn
}

// waiter is a browser's half: the stream handler hands it fleetd's stream.
type waiter struct {
	stream chan *streamHalf
}

// streamHalf is fleetd's stream, handed to the browser's half. Its handler returns once done
// is closed.
type streamHalf struct {
	conn *websocket.Conn
	done chan struct{}
}

// NewTerminals serves terminals over pool, with the browser's socket from origins only. A nil
// relay is one pod's: a control socket or stream on another pod is refused with relay-off.
func NewTerminals(pool *pgxpool.Pool, relay Relay, own origins.Rule) *Terminals {
	if relay == nil {
		relay = localRelay{self: "local-" + randomHex(8)}
	}
	base, stop := context.WithCancel(context.Background())
	return &Terminals{Pool: pool, Relay: relay, Now: time.Now, Origins: own, base: base, stop: stop,
		controls: map[string]*control{}, waiting: map[string]*waiter{}}
}

// Stop ends every open terminal, and every browser socket that starts after it, with the reason
// restarting. http.Server.Shutdown does not drain a WebSocket, so run calls Stop when its
// context ends and again before Wait. A second call does nothing.
func (t *Terminals) Stop() { t.stop() }

// Wait waits, within ctx, until every browser socket has ended and recorded its end.
func (t *Terminals) Wait(ctx context.Context) error {
	t.mu.Lock()
	t.stopped = true
	t.mu.Unlock()
	done := make(chan struct{})
	go func() {
		t.serving.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// serve counts a browser socket or a forwarded stream in serving, or answers false after Stop
// or Wait.
func (t *Terminals) serve() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.stopped || t.base.Err() != nil {
		return false
	}
	t.serving.Add(1)
	return true
}

// Routes are fleetd's sockets, under /api/v1/internal/crud/fleet-rotator: its control socket and
// a terminal's stream. Each is bound to the caller's machine.
func (t *Terminals) Routes() []crud.Route {
	return []crud.Route{
		{Method: "GET", Path: "/machines/{machine_id}/terminal-control", Upgrade: t.control},
		{Method: "GET", Path: "/machines/{machine_id}/terminals/{terminal_id}", Upgrade: t.stream},
	}
}

// Public is the browser's socket (class person, with auth.Route.PersonAlso as the other tmux
// routes): GET /api/v1/fleet/sessions/{session_id}/terminal?machine_id=&cols=&rows=.
//
// A handshake carries no X-ScadBuddy-Request, which the gate asks of an anonymous caller before
// it acts as PersonAnonymousAsSetting's principal. Scriptless lifts that ask, as realtime's
// socket does for its own anonymous reader (#9453), and the handler then takes a handshake only
// from one of ScadBuddy's own origins (Origins), so another site's page acts as no one.
//
// And a recorded shell's (#11495): GET /api/v1/fleet/shells/{shell_id}/terminal?cols=&rows=. It
// takes only a person signed in themselves, so it sets no PersonAlso.
func (t *Terminals) Public() []auth.Public {
	const session, shell = "/api/v1/fleet/sessions/{session_id}/terminal", "/api/v1/fleet/shells/{shell_id}/terminal"
	return []auth.Public{
		{Pattern: "GET " + session, Handler: http.HandlerFunc(t.browser),
			Route: auth.Route{Class: "person", Template: session, PersonAlso: true, Scriptless: true}},
		{Pattern: "GET " + shell, Handler: http.HandlerFunc(t.browser),
			Route: auth.Route{Class: "person", Template: shell, Scriptless: true}},
	}
}

// opening is what a browser asks for, and the caller that asked: kept to check again at each
// re-check that the caller is still signed in (callerLive). assertion is a front-door caller's
// header, held in memory only: never logged, stored or put in an error.
type opening struct {
	principal, session, machine string
	// shell says session is a recorded shell's id; open then reads machine from its row.
	shell      bool
	cols, rows int
	caller     auth.Caller
	assertion  string
}

// terminal is one open terminal on the browser's pod.
type terminal struct {
	opening
	id, pane string
	// start is the open frame's Shell, for a shell.
	start *shellFrame
	// control is the pod that held the machine's control socket at the open.
	control string
	opened  time.Time
	waiter  *waiter
	// bytesIn and bytesOut count the terminal bytes from the browser and to it.
	bytesIn, bytesOut atomic.Int64
}

// writeProblem answers err before an upgrade.
func writeProblem(w http.ResponseWriter, r *http.Request, err error) {
	var p *httpx.Problem
	if !errors.As(err, &p) {
		slog.ErrorContext(r.Context(), "a terminal socket failed before its upgrade", "error", err.Error())
		p = &httpx.Problem{Status: http.StatusInternalServerError, Detail: "InternalError"}
	}
	httpx.WriteProblem(w, r, p)
}

// reasonOf is the reason code of a refusal, or "closed" for any other error.
func reasonOf(ctx context.Context, err error) string {
	var p *httpx.Problem
	if errors.As(err, &p) {
		for _, f := range p.Extensions {
			if s, ok := f.Value.(string); ok && f.Key == "reason" {
				return s
			}
		}
	}
	if ctx.Err() == nil {
		slog.WarnContext(ctx, "a terminal's gate failed", "error", err.Error())
	}
	return "closed"
}

// browser is a person's socket. A handshake from another origin, a caller that is not a
// person, or a malformed request, is refused before the upgrade; every other refusal is a state
// closed frame with its reason and a close 1000, since a page cannot read a refused upgrade's
// status.
func (t *Terminals) browser(w http.ResponseWriter, r *http.Request) {
	if !t.Origins.Own(r) {
		slog.WarnContext(r.Context(), "refused a terminal socket from an origin that is not the public URL's "+
			"and not in SCADBUDDY_ALLOWED_ORIGINS")
		writeProblem(w, r, httpx.WithReason(http.StatusForbidden,
			"a terminal opens only from a page on ScadBuddy's own origin", "foreign-origin"))
		return
	}
	o, err := browserOpening(r)
	if err != nil {
		writeProblem(w, r, err)
		return
	}
	// The origin passed Origins.Own above, which is stricter than Accept's own check: that one
	// compares the Origin with the Host header, which a front door may rewrite.
	b, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	b.SetReadLimit(browserMessageMax)
	t.serveBrowser(r.Context(), b, o)
}

func browserOpening(r *http.Request) (opening, error) {
	principal, err := person(r.Context())
	if err != nil {
		return opening{}, err
	}
	o := opening{principal: principal, caller: auth.CallerOf(r.Context())}
	if shell := r.PathValue("shell_id"); shell != "" {
		o.shell = true
		if o.session, err = (crud.Params{"shell_id": shell}).UUID("shell_id"); err != nil {
			return opening{}, err
		}
	} else {
		if o.session, err = (crud.Params{"session_id": r.PathValue("session_id")}).UUID("session_id"); err != nil {
			return opening{}, err
		}
		o.machine = r.URL.Query().Get("machine_id")
		if !machinePattern.MatchString(o.machine) {
			return opening{}, httpx.Invalid(httpx.Issue{Loc: []string{"query", "machine_id"},
				Msg: "String should match pattern '" + machinePattern.String() + "'"})
		}
	}
	if o.caller.SessionKind == auth.SessionFrontDoor {
		o.assertion = r.Header.Get(auth.FrontDoorHeader)
	}
	for name, into := range map[string]*int{"cols": &o.cols, "rows": &o.rows} {
		n, given, err := crud.QueryInt(r, name, 1, terminalSizeMax)
		if err != nil {
			return opening{}, err
		}
		if !given {
			return opening{}, httpx.Invalid(httpx.Issue{Loc: []string{"query", name}, Msg: "Field required"})
		}
		*into = int(n)
	}
	return o, nil
}

// open runs the gate and the limits, closes the dead pods' terminals (sweep), records the
// terminal with its secret's SHA-256 and the open audit, and answers the terminal, its secret and
// the pod that holds the machine's control socket. The terminal's waiter is registered from
// before the commit until untrack.
func (t *Terminals) open(ctx context.Context, o opening) (*terminal, string, string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return nil, "", "", err
	}
	secret := hex.EncodeToString(raw)
	sum := sha256.Sum256([]byte(secret))
	term := &terminal{opening: o, opened: t.Now(), waiter: &waiter{stream: make(chan *streamHalf, 1)}}
	var pod string
	err := pgx.BeginFunc(ctx, t.Pool, func(tx pgx.Tx) error {
		if o.shell {
			if err := openShell(ctx, tx, term); err != nil {
				return err
			}
			o.machine = term.machine
			if err := mayCommand(ctx, tx, o.machine, o.principal, TmuxShellSetting); err != nil {
				return err
			}
		} else {
			if err := mayCommand(ctx, tx, o.machine, o.principal, TmuxTerminalSetting); err != nil {
				return err
			}
			if err := inTmux(ctx, tx, o.session, o.machine); err != nil {
				return err
			}
			if err := tx.QueryRow(ctx, `SELECT tmux_pane FROM fleet_session_hosts WHERE session_id = $1 AND machine_id = $2`,
				o.session, o.machine).Scan(&term.pane); err != nil {
				return err
			}
		}
		// mayCommand's lock orders the opens of one machine; this lock orders one person's.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('fleet_terminals ' || $1, 0))`,
			o.principal); err != nil {
			return err
		}
		if err := t.sweep(ctx, tx, term.opened); err != nil {
			return err
		}
		var onMachine, byPerson int
		if err := tx.QueryRow(ctx, `SELECT count(*) FILTER (WHERE machine_id = $1), count(*) FILTER (WHERE requested_by = $2)
			FROM fleet_terminals WHERE closed_at IS NULL AND (machine_id = $1 OR requested_by = $2)`,
			o.machine, o.principal).Scan(&onMachine, &byPerson); err != nil {
			return err
		}
		if onMachine >= terminalsPerMachineMax || byPerson >= terminalsPerPersonMax {
			return httpx.WithReason(http.StatusConflict, "too many open terminals on that machine, or of yours", "too-many-terminals")
		}
		err := tx.QueryRow(ctx, `SELECT pod FROM fleet_terminal_controls WHERE machine_id = $1`, o.machine).Scan(&pod)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.WithReason(http.StatusConflict, "that machine's fleetd holds no control socket", "machine-offline")
		}
		if err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `INSERT INTO fleet_terminals (id, session_id, machine_id, requested_by, browser_pod,
				secret_sha256, opened_at, seen_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $6)
				RETURNING id::text, session_id::text`,
			o.session, o.machine, o.principal, t.Relay.Self(), sum[:], term.opened).Scan(&term.id, &term.session); err != nil {
			return err
		}
		t.mu.Lock()
		t.waiting[term.id] = term.waiter
		t.mu.Unlock()
		return t.audit(ctx, tx, term, map[string]any{"phase": "open"})
	})
	if err != nil {
		if term.id != "" {
			t.untrack(term)
		}
		return nil, "", "", err
	}
	return term, secret, pod, nil
}

// sweep closes every open terminal whose row went unseen for terminalUnseen: the pod that held
// it is gone, and it would count against the limits for ever. A row another sweep holds is
// skipped, so sweeps at once never wait on each other. Each row it closes gets its close audit,
// for the row's own person, with the reason closed, `by` sweep, since that person closed nothing,
// and null byte counts: the counts were in the gone pod's memory.
func (t *Terminals) sweep(ctx context.Context, tx pgx.Tx, now time.Time) error {
	rows, err := tx.Query(ctx, `UPDATE fleet_terminals SET closed_at = $1, close_reason = 'closed'
		WHERE id IN (SELECT id FROM fleet_terminals WHERE closed_at IS NULL AND seen_at < $2
			FOR UPDATE SKIP LOCKED)
		RETURNING id::text, session_id::text, machine_id, requested_by, opened_at`, now, now.Add(-terminalUnseen))
	if err != nil {
		return err
	}
	type swept struct {
		id, session, machine, principal string
		opened                          time.Time
	}
	closed, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (swept, error) {
		var s swept
		return s, r.Scan(&s.id, &s.session, &s.machine, &s.principal, &s.opened)
	})
	if err != nil {
		return err
	}
	for _, s := range closed {
		detail, err := json.Marshal(map[string]any{"phase": "close", "reason": "closed", "by": "sweep",
			"terminal_id": s.id, "session_id": s.session, "machine_id": s.machine,
			"bytes_in": nil, "bytes_out": nil, "seconds": int64(now.Sub(s.opened).Seconds())})
		if err != nil {
			return err
		}
		owner := auth.WithCaller(ctx, auth.Caller{Kind: auth.KindPerson, Principal: s.principal})
		if err := audit(owner, tx, s.principal, terminalAction, string(detail)); err != nil {
			return err
		}
	}
	return nil
}

// audit records a terminal's open or close for its person. fields hold no byte of the terminal.
func (t *Terminals) audit(ctx context.Context, tx pgx.Tx, term *terminal, fields map[string]any) error {
	fields["terminal_id"], fields["session_id"] = term.id, term.session
	fields["machine_id"], fields["pane"] = term.machine, term.pane
	if term.shell {
		// session_id is the shell's id.
		fields["shell"] = true
	}
	detail, err := json.Marshal(fields)
	if err != nil {
		return err
	}
	return audit(ctx, tx, term.principal, terminalAction, string(detail))
}

// untrack forgets term's waiter, and closes a stream that reached it after its browser's half
// stopped waiting.
func (t *Terminals) untrack(term *terminal) {
	t.mu.Lock()
	delete(t.waiting, term.id)
	t.mu.Unlock()
	select {
	case s := <-term.waiter.stream:
		_ = s.conn.Close(websocket.StatusNormalClosure, "closed")
		close(s.done)
	default:
	}
}

// deliver writes frame on machine's control socket, when this pod holds it.
func (t *Terminals) deliver(ctx context.Context, machine string, frame any) error {
	t.mu.Lock()
	c := t.controls[machine]
	t.mu.Unlock()
	if c == nil {
		return errNoControl
	}
	return writeFrame(ctx, c.conn, frame)
}

var errNoControl = errors.New("this pod holds no control socket of that machine")

// writeFrame writes frame as a JSON text message, bounded by terminalWriteWait.
func writeFrame(ctx context.Context, conn *websocket.Conn, frame any) error {
	data, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, terminalWriteWait)
	defer cancel()
	return conn.Write(ctx, websocket.MessageText, data)
}

// control is fleetd's control socket. The machine's row in fleet_terminal_controls names this
// pod once the socket is held in memory, so a terminal that reads the row finds the socket. A
// reconnect replaces the row and the socket; the end deletes the row only while it is still
// this socket's.
func (t *Terminals) control(w http.ResponseWriter, r *http.Request, p crud.Params) {
	ctx := r.Context()
	machine, err := p.Match("machine_id", machinePattern)
	if err != nil {
		writeProblem(w, r, err)
		return
	}
	if err := pgx.BeginFunc(ctx, t.Pool, func(tx pgx.Tx) error { return OwnMachine(ctx, tx, r, machine) }); err != nil {
		writeProblem(w, r, err)
		return
	}
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(controlMessageMax)
	c := &control{conn: conn}
	t.mu.Lock()
	old := t.controls[machine]
	t.controls[machine] = c
	t.mu.Unlock()
	if old != nil {
		_ = old.conn.CloseNow()
	}
	defer func() {
		t.mu.Lock()
		if t.controls[machine] == c {
			delete(t.controls, machine)
		}
		t.mu.Unlock()
	}()
	var id string
	if err := t.Pool.QueryRow(ctx, `INSERT INTO fleet_terminal_controls (machine_id, pod, connection_id, connected_at)
		VALUES ($1, $2, gen_random_uuid(), now())
		ON CONFLICT (machine_id) DO UPDATE SET pod = EXCLUDED.pod, connection_id = EXCLUDED.connection_id,
			connected_at = EXCLUDED.connected_at
		RETURNING connection_id::text`, machine, t.Relay.Self()).Scan(&id); err != nil {
		slog.WarnContext(ctx, "a control socket's row was not written", "error", err.Error())
		_ = conn.Close(websocket.StatusInternalError, "")
		return
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), terminalWriteWait)
		defer cancel()
		if _, err := t.Pool.Exec(ctx, `DELETE FROM fleet_terminal_controls WHERE machine_id = $1 AND connection_id = $2`,
			machine, id); err != nil {
			slog.WarnContext(ctx, "a control socket's row was not deleted", "error", err.Error())
		}
	}()
	pinging, stop := context.WithCancel(ctx)
	pinged := make(chan struct{})
	go func() {
		defer close(pinged)
		tick := time.NewTicker(controlPing)
		defer tick.Stop()
		for {
			select {
			case <-pinging.Done():
				return
			case <-tick.C:
				wait, cancel := context.WithTimeout(pinging, controlPing)
				err := conn.Ping(wait)
				cancel()
				if err != nil {
					_ = conn.CloseNow()
					return
				}
			}
		}
	}()
	// fleetd sends nothing core acts on: the reads answer pings and see the close.
	for {
		if _, _, err := conn.Read(ctx); err != nil {
			break
		}
	}
	stop()
	<-pinged
}

// stream is fleetd's stream of one terminal, with its one-time secret: it works once, only for
// its terminal and machine, and only for terminalSecretAge after the open; any other is 403
// terminal-secret. Then it is joined to the browser's half.
func (t *Terminals) stream(w http.ResponseWriter, r *http.Request, p crud.Params) {
	ctx := r.Context()
	machine, err := p.Match("machine_id", machinePattern)
	if err != nil {
		writeProblem(w, r, err)
		return
	}
	id, err := p.UUID("terminal_id")
	if err != nil {
		writeProblem(w, r, err)
		return
	}
	sum := sha256.Sum256([]byte(r.Header.Get(TerminalSecretHeader)))
	now := t.Now()
	var pod string
	err = pgx.BeginFunc(ctx, t.Pool, func(tx pgx.Tx) error {
		if err := OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		err := tx.QueryRow(ctx, `UPDATE fleet_terminals SET secret_used = true, attached_at = $5
			WHERE id = $1 AND machine_id = $2 AND NOT secret_used AND secret_sha256 = $3 AND opened_at > $4
				AND closed_at IS NULL
			RETURNING browser_pod`, id, machine, sum[:], now.Add(-secretAgePeriod()), now).Scan(&pod)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.WithReason(http.StatusForbidden,
				"that terminal's secret is wrong, used or too old, or the terminal is closed", "terminal-secret")
		}
		return err
	})
	if err != nil {
		writeProblem(w, r, err)
		return
	}
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(streamMessageMax)
	if pod != t.Relay.Self() {
		if !t.serve() {
			_ = conn.Close(websocket.StatusNormalClosure, "restarting")
			return
		}
		defer t.serving.Done()
		t.forward(ctx, conn, pod, id)
		return
	}
	t.hand(conn, id)
}

// hand gives conn, fleetd's stream of terminal id or another pod's forward of it, to the
// browser's half this pod holds, and returns once that half is done with it. With no half
// waiting, it closes conn.
func (t *Terminals) hand(conn *websocket.Conn, id string) {
	half := &streamHalf{conn: conn, done: make(chan struct{})}
	t.mu.Lock()
	wait := t.waiting[id]
	handed := false
	if wait != nil {
		select {
		case wait.stream <- half:
			handed = true
		default:
		}
	}
	t.mu.Unlock()
	if !handed {
		_ = conn.Close(websocket.StatusNormalClosure, "closed")
		return
	}
	<-half.done
}
