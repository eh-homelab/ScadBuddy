package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
)

// A live terminal on a session's tmux window (#11247; spec 2026-12-21-fleet-live-terminal-design
// §6 to §8): the browser's socket, fleetd's control socket and a terminal's stream, on one pod.

// terminalWait bounds every wait of these tests for a frame or a row.
const terminalWait = 10 * time.Second

func terminalPath(session string) string {
	return "/api/v1/fleet/sessions/" + session + "/terminal?machine_id=" + machineID + "&cols=80&rows=24"
}

func wsURL(url string) string { return "ws" + strings.TrimPrefix(url, "http") }

// waitCtx is a context that ends with the test, bounded by terminalWait.
func waitCtx(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), terminalWait)
	t.Cleanup(cancel)
	return ctx
}

// openTerminal dials the browser's socket of session as cookie, and fails the test unless it
// upgrades.
func (l *logins) openTerminal(cookie, session string) *websocket.Conn {
	l.t.Helper()
	conn, res, err := l.dialTerminal(cookie, terminalPath(session))
	if err != nil {
		l.t.Fatalf("the terminal socket did not open: %v %v", err, res)
	}
	return conn
}

func (l *logins) dialTerminal(cookie, path string) (*websocket.Conn, *http.Response, error) {
	header := http.Header{}
	if cookie != "" {
		header.Set("Cookie", cookie)
		header.Set("X-ScadBuddy-Request", "1")
	}
	conn, res, err := websocket.Dial(waitCtx(l.t), wsURL(l.url)+path, &websocket.DialOptions{HTTPHeader: header})
	if conn != nil {
		conn.SetReadLimit(-1)
		l.t.Cleanup(func() { _ = conn.CloseNow() })
	}
	return conn, res, err
}

// readFrame reads conn's next message.
func readFrame(t *testing.T, conn *websocket.Conn) (websocket.MessageType, []byte) {
	t.Helper()
	kind, data, err := conn.Read(waitCtx(t))
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	return kind, data
}

// readState reads conn's next message, which must be a state frame, and answers it.
func readState(t *testing.T, conn *websocket.Conn) map[string]any {
	t.Helper()
	kind, data := readFrame(t, conn)
	var f map[string]any
	if kind != websocket.MessageText || json.Unmarshal(data, &f) != nil || f["type"] != "state" {
		t.Fatalf("not a state frame: %d %q", kind, data)
	}
	return f
}

// closedWith reads conn's next message as state closed with reason, then its close 1000.
func closedWith(t *testing.T, conn *websocket.Conn, reason string) {
	t.Helper()
	state := readState(t, conn)
	expect(t, []any{state["state"], state["reason"]}, []any{"closed", reason})
	expect(t, socketCloseOf(t, conn), websocket.StatusNormalClosure)
}

// socketCloseOf reads conn until it ends and answers its close status.
func socketCloseOf(t *testing.T, conn *websocket.Conn) websocket.StatusCode {
	t.Helper()
	ctx := waitCtx(t)
	for {
		if _, _, err := conn.Read(ctx); err != nil {
			if ctx.Err() != nil {
				t.Fatal("the socket did not close")
			}
			return websocket.CloseStatus(err)
		}
	}
}

// fakeFleetd is fleetd's control socket: frames are the text frames core sends on it.
type fakeFleetd struct {
	l      *logins
	conn   *websocket.Conn
	frames chan map[string]any
}

// fleetd dials the control socket with the machine's token, and waits until core recorded it.
func (l *logins) fleetd() *fakeFleetd {
	l.t.Helper()
	conn, res, err := websocket.Dial(waitCtx(l.t), wsURL(l.url)+rotatorBase+"/machines/"+machineID+"/terminal-control",
		&websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + l.token}}})
	if err != nil {
		l.t.Fatalf("the control socket did not open: %v %v", err, res)
	}
	f := &fakeFleetd{l: l, conn: conn, frames: make(chan map[string]any, 64)}
	read := make(chan struct{})
	go func() {
		defer close(read)
		defer close(f.frames)
		for {
			_, data, err := conn.Read(context.Background())
			if err != nil {
				return
			}
			var m map[string]any
			_ = json.Unmarshal(data, &m)
			f.frames <- m
		}
	}()
	l.t.Cleanup(func() {
		_ = conn.CloseNow()
		<-read
	})
	l.waitFor(`SELECT count(*) FROM fleet_terminal_controls WHERE machine_id = $1`, 1, machineID)
	return f
}

// next is the next frame core sent on the control socket.
func (f *fakeFleetd) next() map[string]any {
	f.l.t.Helper()
	select {
	case m, ok := <-f.frames:
		if !ok {
			f.l.t.Fatal("the control socket closed")
		}
		return m
	case <-time.After(terminalWait):
		f.l.t.Fatal("no frame on the control socket")
	}
	return nil
}

// dialStream dials terminal id's stream with secret.
func (f *fakeFleetd) dialStream(id, secret string) (*websocket.Conn, *http.Response, error) {
	conn, res, err := websocket.Dial(waitCtx(f.l.t), wsURL(f.l.url)+rotatorBase+"/machines/"+machineID+"/terminals/"+id,
		&websocket.DialOptions{HTTPHeader: http.Header{
			"Authorization":            {"Bearer " + f.l.token},
			fleet.TerminalSecretHeader: {secret},
		}})
	if conn != nil {
		f.l.t.Cleanup(func() { _ = conn.CloseNow() })
	}
	return conn, res, err
}

// echo dials the stream of the open frame and sends every binary message back until it closes.
// ended answers its close status.
func (f *fakeFleetd) echo(open map[string]any) (ended chan websocket.StatusCode) {
	f.l.t.Helper()
	s, res, err := f.dialStream(open["terminal_id"].(string), open["secret"].(string))
	if err != nil {
		f.l.t.Fatalf("the stream did not open: %v %v", err, res)
	}
	ended = make(chan websocket.StatusCode, 1)
	go func() {
		for {
			kind, data, err := s.Read(context.Background())
			if err != nil {
				ended <- websocket.CloseStatus(err)
				return
			}
			if kind == websocket.MessageBinary {
				_ = s.Write(context.Background(), kind, data)
			}
		}
	}()
	return ended
}

// waitFor waits until query counts want.
func (l *logins) waitFor(query string, want int, args ...any) {
	l.t.Helper()
	deadline := time.Now().Add(terminalWait)
	for l.count(query, args...) != want {
		if time.Now().After(deadline) {
			l.t.Fatalf("%s: never %d", query, want)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// newTerminals is the API with fleet_tmux_terminal on and a live session in a pane.
func newTerminals(t *testing.T, options ...routerOption) (*logins, string) {
	t.Helper()
	l := newLogins(t, options...)
	l.settingOn(fleet.TmuxTerminalSetting)
	s := uuid()
	l.inTmux(s)
	// Runs after the test's sockets closed, before the server and the database go: every
	// terminal and control socket has ended.
	t.Cleanup(func() {
		l.waitFor(`SELECT count(*) FROM fleet_terminals WHERE closed_at IS NULL`, 0)
		l.waitFor(`SELECT count(*) FROM fleet_terminal_controls`, 0)
	})
	return l, s
}

// openTerminalRows writes n open terminals another pod holds.
func (l *logins) openTerminalRows(n int, machine, principal string) {
	l.t.Helper()
	for range n {
		l.sql(`INSERT INTO fleet_terminals (id, session_id, machine_id, requested_by, browser_pod, secret_sha256)
			VALUES (gen_random_uuid(), gen_random_uuid(), $1, $2, 'another-pod', '\x00')`, machine, principal)
	}
}

func TestTerminalRefusals(t *testing.T) {
	l := newLogins(t)
	s := uuid()
	l.inTmux(s)
	closedWith(t, l.openTerminal(l.cookie, s), "tmux-off")

	l.settingOn(fleet.TmuxTerminalSetting)
	closedWith(t, l.openTerminal(l.person(bob), s), "tmux-not-allowed")

	bare := uuid()
	l.rotator("PUT", onMachine+bare, sessionBody(), 200)
	closedWith(t, l.openTerminal(l.cookie, bare), "not-in-tmux")
	closedWith(t, l.openTerminal(l.cookie, uuid()), "unknown-session")

	l.openTerminalRows(4, machineID, bob)
	closedWith(t, l.openTerminal(l.cookie, s), "too-many-terminals")
	l.sql(`DELETE FROM fleet_terminals`)
	laptop, _ := l.laptop()
	l.openTerminalRows(8, laptop, alice)
	closedWith(t, l.openTerminal(l.cookie, s), "too-many-terminals")
	l.sql(`DELETE FROM fleet_terminals`)

	for name, cookie := range map[string]string{"signed out": "", "a delegated session": l.delegated(alice)} {
		conn, res, err := l.dialTerminal(cookie, terminalPath(s))
		if err == nil || conn != nil || res == nil || (res.StatusCode != 401 && res.StatusCode != 403) {
			t.Errorf("%s: upgraded or not refused: %v %v", name, err, res)
		}
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_terminals`), 0)
	expect(t, l.audits("fleet.tmux-terminal"), 0)
}

func TestTerminalBytesBothWays(t *testing.T) {
	l, s := newTerminals(t)
	f := l.fleetd()
	b := l.openTerminal(l.cookie, s)
	expect(t, readState(t, b)["state"], "connecting")
	open := f.next()
	expect(t, []any{open["type"], open["session_id"], open["cols"], open["rows"]}, []any{"open", s, 80.0, 24.0})
	if secret, _ := open["secret"].(string); len(secret) != 64 {
		t.Fatalf("secret %q", secret)
	}
	f.echo(open)
	if err := b.Write(waitCtx(t), websocket.MessageBinary, []byte("ls -la\r")); err != nil {
		t.Fatal(err)
	}
	expect(t, readState(t, b)["state"], "open")
	kind, data := readFrame(t, b)
	expect(t, []any{kind, string(data)}, []any{websocket.MessageBinary, "ls -la\r"})
}

func TestTerminalSecretOnce(t *testing.T) {
	var ahead atomic.Int64
	l, s := newTerminals(t, withTerminalNow(func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) }))
	f := l.fleetd()
	refused := func(open map[string]any, secret string) {
		t.Helper()
		conn, res, err := f.dialStream(open["terminal_id"].(string), secret)
		if err == nil || conn != nil || res == nil || res.StatusCode != 403 {
			t.Fatalf("the stream was not refused: %v %v", err, res)
		}
		body, _ := io.ReadAll(res.Body)
		if !bytes.Contains(body, []byte(`"reason":"terminal-secret"`)) {
			t.Errorf("refusal %s", body)
		}
	}

	b := l.openTerminal(l.cookie, s)
	readState(t, b)
	open := f.next()
	refused(open, strings.Repeat("0", 64))
	f.echo(open)
	refused(open, open["secret"].(string))

	late := l.openTerminal(l.cookie, s)
	readState(t, late)
	second := f.next()
	ahead.Store(int64(31 * time.Second))
	refused(second, second["secret"].(string))
}

func TestTerminalNoControlSocket(t *testing.T) {
	l, s := newTerminals(t)
	closedWith(t, l.openTerminal(l.cookie, s), "machine-offline")
	expect(t, l.count(`SELECT count(*) FROM fleet_terminals`), 0)
}

func TestTerminalClosesWhenSettingGoesOff(t *testing.T) {
	t.Cleanup(fleet.SetTerminalRecheck(50 * time.Millisecond))
	l, s := newTerminals(t)
	f := l.fleetd()
	b := l.openTerminal(l.cookie, s)
	readState(t, b)
	open := f.next()
	ended := f.echo(open)
	if err := b.Write(waitCtx(t), websocket.MessageBinary, []byte("x")); err != nil {
		t.Fatal(err)
	}
	expect(t, readState(t, b)["state"], "open")
	readFrame(t, b)

	l.sql(`UPDATE settings SET value = 'false'::jsonb WHERE name = $1`, fleet.TmuxTerminalSetting)
	closedWith(t, b, "tmux-off")
	expect(t, f.next(), map[string]any{"type": "close", "terminal_id": open["terminal_id"]})
	select {
	case <-ended:
	case <-time.After(terminalWait):
		t.Fatal("the stream stayed open")
	}
	l.waitFor(`SELECT count(*) FROM fleet_terminals WHERE closed_at IS NOT NULL AND close_reason = 'tmux-off'`, 1)
}

func TestTerminalAudit(t *testing.T) {
	l, s := newTerminals(t)
	f := l.fleetd()
	b := l.openTerminal(l.cookie, s)
	readState(t, b)
	open := f.next()
	f.echo(open)
	const typed = "echo unseen-keystrokes"
	if err := b.Write(waitCtx(t), websocket.MessageBinary, []byte(typed)); err != nil {
		t.Fatal(err)
	}
	readState(t, b)
	readFrame(t, b)
	if err := b.Close(websocket.StatusNormalClosure, ""); err != nil {
		t.Fatal(err)
	}
	l.waitFor(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.tmux-terminal' AND detail LIKE '%"phase":"close"%'`, 1)
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.tmux-terminal' AND detail LIKE '%"phase":"open"%'`), 1)
	var detail string
	if err := l.pool.QueryRow(context.Background(), `SELECT detail FROM ai_audit
		WHERE action = 'fleet.tmux-terminal' AND detail LIKE '%"phase":"close"%'`).Scan(&detail); err != nil {
		t.Fatal(err)
	}
	var closed map[string]any
	if err := json.Unmarshal([]byte(detail), &closed); err != nil {
		t.Fatal(err)
	}
	expect(t, []any{closed["bytes_in"], closed["bytes_out"], closed["reason"], closed["terminal_id"], closed["pane"]},
		[]any{float64(len(typed)), float64(len(typed)), "closed", open["terminal_id"], tmuxPane})
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE detail LIKE '%unseen-keystrokes%'`), 0)
	expect(t, l.count(`SELECT count(*) FROM fleet_terminals WHERE closed_at IS NOT NULL AND close_reason = 'closed'`), 1)
}

func TestTerminalBrowserFramesChecked(t *testing.T) {
	l, s := newTerminals(t)
	l.fleetd()
	for name, c := range map[string]struct {
		kind websocket.MessageType
		data []byte
		want websocket.StatusCode
	}{
		"another type":     {websocket.MessageText, []byte(`{"type":"zoom"}`), websocket.StatusPolicyViolation},
		"no columns":       {websocket.MessageText, []byte(`{"type":"resize","cols":0,"rows":24}`), websocket.StatusPolicyViolation},
		"too much history": {websocket.MessageText, []byte(`{"type":"history","lines":5001}`), websocket.StatusPolicyViolation},
		"too big":          {websocket.MessageBinary, make([]byte, 64<<10+1), websocket.StatusMessageTooBig},
	} {
		b := l.openTerminal(l.cookie, s)
		readState(t, b)
		_ = b.Write(waitCtx(t), c.kind, c.data)
		if got := socketCloseOf(t, b); got != c.want {
			t.Errorf("%s: closed %d, want %d", name, got, c.want)
		}
		l.waitFor(`SELECT count(*) FROM fleet_terminals WHERE closed_at IS NULL`, 0)
	}
}
