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
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/origins"
)

// A live terminal on a session's tmux window (#11247; spec 2026-12-21-fleet-live-terminal-design
// §6 to §8): the browser's socket, fleetd's control socket and a terminal's stream, on one pod.

const (
	// terminalWait bounds every wait of these tests for a frame or a row.
	terminalWait = 10 * time.Second
	// ownOrigin is the public URL the tests store, the page's origin.
	ownOrigin = "https://scadbuddy.test"
	// fleetdHello is what the fake fleetd writes first on a stream, as tmux draws the window.
	fleetdHello = "\x1b[H\x1b[2J$ "
)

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

// storePublicURL stores ownOrigin as the public URL, the origin the browser's socket takes.
func (l *logins) storePublicURL() {
	l.t.Helper()
	l.sql(`INSERT INTO settings (name, value) VALUES ('public_url', $1::jsonb)
		ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, `"`+ownOrigin+`"`)
}

// openTerminal dials the browser's socket of session as cookie from ownOrigin, and fails the
// test unless it upgrades.
func (l *logins) openTerminal(cookie, session string) *websocket.Conn {
	l.t.Helper()
	return l.openTerminalWith(browserHeader(cookie, ownOrigin), session)
}

// openTerminalWith is openTerminal with the handshake's header.
func (l *logins) openTerminalWith(header http.Header, session string) *websocket.Conn {
	l.t.Helper()
	conn, res, err := l.dialTerminalWith(header, terminalPath(session))
	if err != nil {
		l.t.Fatalf("the terminal socket did not open: %v %v", err, res)
	}
	return conn
}

// browserHeader is a browser's handshake: the session cookie ("" for none) and the page's
// origin ("" for none), never X-ScadBuddy-Request.
func browserHeader(cookie, origin string) http.Header {
	header := http.Header{}
	if cookie != "" {
		header.Set("Cookie", cookie)
	}
	if origin != "" {
		header.Set("Origin", origin)
	}
	return header
}

// dialTerminal dials the browser's socket as a browser does (browserHeader).
func (l *logins) dialTerminal(cookie, origin, path string) (*websocket.Conn, *http.Response, error) {
	return l.dialTerminalWith(browserHeader(cookie, origin), path)
}

func (l *logins) dialTerminalWith(header http.Header, path string) (*websocket.Conn, *http.Response, error) {
	conn, res, err := websocket.Dial(waitCtx(l.t), wsURL(l.url)+path, &websocket.DialOptions{HTTPHeader: header})
	if conn != nil {
		conn.SetReadLimit(-1)
		l.t.Cleanup(func() { _ = conn.CloseNow() })
	}
	return conn, res, err
}

// refusedTerminal fails the test unless the browser's socket is refused before its upgrade.
func (l *logins) refusedTerminal(name, cookie, origin, session string) {
	l.t.Helper()
	l.refusedTerminalPath(name, cookie, origin, terminalPath(session))
}

// refusedTerminalPath is refusedTerminal of the socket at path.
func (l *logins) refusedTerminalPath(name, cookie, origin, path string) {
	l.t.Helper()
	conn, res, err := l.dialTerminal(cookie, origin, path)
	if err == nil || conn != nil || res == nil || (res.StatusCode != 401 && res.StatusCode != 403) {
		l.t.Errorf("%s: upgraded or not refused: %v %v", name, err, res)
	}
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

// readBytes reads conn's next message, which must be terminal bytes, and answers them.
func readBytes(t *testing.T, conn *websocket.Conn) string {
	t.Helper()
	kind, data := readFrame(t, conn)
	if kind != websocket.MessageBinary {
		t.Fatalf("not terminal bytes: %q", data)
	}
	return string(data)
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

// dialStream dials terminal id's stream on machine with token and secret.
func (l *logins) dialStream(token, machine, id, secret string) (*websocket.Conn, *http.Response, error) {
	conn, res, err := websocket.Dial(waitCtx(l.t), wsURL(l.url)+rotatorBase+"/machines/"+machine+"/terminals/"+id,
		&websocket.DialOptions{HTTPHeader: http.Header{
			"Authorization":            {"Bearer " + token},
			fleet.TerminalSecretHeader: {secret},
		}})
	if conn != nil {
		l.t.Cleanup(func() { _ = conn.CloseNow() })
	}
	return conn, res, err
}

// dialStream dials terminal id's stream of this machine with secret.
func (f *fakeFleetd) dialStream(id, secret string) (*websocket.Conn, *http.Response, error) {
	return f.l.dialStream(f.l.token, machineID, id, secret)
}

// streamRefused fails the test unless the stream dial is refused 403 with reason (any reason
// for "").
func streamRefused(t *testing.T, conn *websocket.Conn, res *http.Response, err error, reason string) {
	t.Helper()
	if err == nil || conn != nil || res == nil || res.StatusCode != 403 {
		t.Fatalf("the stream was not refused: %v %v", err, res)
	}
	body, _ := io.ReadAll(res.Body)
	if reason != "" && !bytes.Contains(body, []byte(`"reason":"`+reason+`"`)) {
		t.Errorf("refusal %s, want reason %s", body, reason)
	}
}

// echo dials the stream of the open frame, writes fleetdHello, and sends every binary message
// back until it closes. ended answers its close status.
func (f *fakeFleetd) echo(open map[string]any) (ended chan websocket.StatusCode) {
	f.l.t.Helper()
	s, res, err := f.dialStream(open["terminal_id"].(string), open["secret"].(string))
	if err != nil {
		f.l.t.Fatalf("the stream did not open: %v %v", err, res)
	}
	if err := s.Write(waitCtx(f.l.t), websocket.MessageBinary, []byte(fleetdHello)); err != nil {
		f.l.t.Fatal(err)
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

// joined opens a terminal of session as cookie, has f echo on its stream, and reads state open
// and fleetdHello: the terminal is open both ways.
func (l *logins) joined(f *fakeFleetd, cookie, session string) (*websocket.Conn, map[string]any, chan websocket.StatusCode) {
	l.t.Helper()
	return l.joinedWith(f, browserHeader(cookie, ownOrigin), session)
}

// joinedWith is joined with the handshake's header.
func (l *logins) joinedWith(f *fakeFleetd, header http.Header, session string) (*websocket.Conn, map[string]any, chan websocket.StatusCode) {
	l.t.Helper()
	b := l.openTerminalWith(header, session)
	expect(l.t, readState(l.t, b)["state"], "connecting")
	open := f.next()
	ended := f.echo(open)
	expect(l.t, readState(l.t, b)["state"], "open")
	expect(l.t, readBytes(l.t, b), fleetdHello)
	return b, open, ended
}

// endsWith fails the test unless the joined terminal closes with reason: the browser gets state
// closed and 1000, fleetd gets close on the control socket and its stream ends, and the row is
// closed with reason.
func (l *logins) endsWith(f *fakeFleetd, b *websocket.Conn, open map[string]any, ended chan websocket.StatusCode, reason string) {
	l.t.Helper()
	closedWith(l.t, b, reason)
	expect(l.t, f.next(), map[string]any{"type": "close", "terminal_id": open["terminal_id"]})
	select {
	case <-ended:
	case <-time.After(terminalWait):
		l.t.Fatal("the stream stayed open")
	}
	l.waitFor(`SELECT count(*) FROM fleet_terminals WHERE id = $1 AND closed_at IS NOT NULL AND close_reason = $2`,
		1, open["terminal_id"], reason)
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

// newTerminals is the API with fleet_tmux_terminal on, the public URL stored, and a live
// session in a pane.
func newTerminals(t *testing.T, options ...routerOption) (*logins, string) {
	t.Helper()
	l := newLogins(t, options...)
	l.storePublicURL()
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

// openTerminalRows writes n open terminals another pod holds, seen ago.
func (l *logins) openTerminalRows(n int, machine, principal string, ago time.Duration) {
	l.t.Helper()
	for range n {
		l.sql(`INSERT INTO fleet_terminals (id, session_id, machine_id, requested_by, browser_pod, secret_sha256, seen_at)
			VALUES (gen_random_uuid(), gen_random_uuid(), $1, $2, 'another-pod', '\x00', now() - $3 * interval '1 second')`,
			machine, principal, int(ago.Seconds()))
	}
}

func TestTerminalRefusals(t *testing.T) {
	l := newLogins(t)
	l.storePublicURL()
	s := uuid()
	l.inTmux(s)
	closedWith(t, l.openTerminal(l.cookie, s), "tmux-off")

	l.settingOn(fleet.TmuxTerminalSetting)
	closedWith(t, l.openTerminal(l.person(bob), s), "tmux-not-allowed")

	bare := uuid()
	l.rotator("PUT", onMachine+bare, sessionBody(), 200)
	closedWith(t, l.openTerminal(l.cookie, bare), "not-in-tmux")
	closedWith(t, l.openTerminal(l.cookie, uuid()), "unknown-session")

	l.openTerminalRows(4, machineID, bob, 0)
	closedWith(t, l.openTerminal(l.cookie, s), "too-many-terminals")
	l.sql(`DELETE FROM fleet_terminals`)
	laptop, _ := l.laptop()
	l.openTerminalRows(8, laptop, alice, 0)
	closedWith(t, l.openTerminal(l.cookie, s), "too-many-terminals")
	l.sql(`DELETE FROM fleet_terminals`)

	l.refusedTerminal("signed out", "", ownOrigin, s)
	l.refusedTerminal("a delegated session", l.delegated(alice), ownOrigin, s)
	expect(t, l.count(`SELECT count(*) FROM fleet_terminals`), 0)
	expect(t, l.audits("fleet.tmux-terminal"), 0)
}

func TestTerminalOpensOnlyFromTheOwnOrigin(t *testing.T) {
	l, s := newTerminals(t)
	l.fleetd()
	l.refusedTerminal("another site", l.cookie, "https://evil.example", s)
	l.refusedTerminal("no origin", l.cookie, "", s)
	l.refusedTerminal("the API's host", l.cookie, l.url, s)
	expect(t, l.count(`SELECT count(*) FROM fleet_terminals`), 0)
}

func TestTerminalTakesTheAnonymousCallerFromTheOwnOrigin(t *testing.T) {
	l, s := newTerminals(t)
	f := l.fleetd()
	l.refusedTerminal("anonymous, not allowed", "", ownOrigin, s)
	l.personAlso(`["anonymous"]`)
	anonymousAs(l.api, `"`+alice+`"`)
	l.refusedTerminal("anonymous from another site", "", "https://evil.example", s)
	b, _, _ := l.joined(f, "", s)
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.tmux-terminal'
		AND principal_id = $1 AND principal_label = $2`, alice, "anonymous caller acting as "+alice), 1)
	_ = b.Close(websocket.StatusNormalClosure, "")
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
	expect(t, readState(t, b)["state"], "open")
	expect(t, readBytes(t, b), fleetdHello)
	if err := b.Write(waitCtx(t), websocket.MessageBinary, []byte("ls -la\r")); err != nil {
		t.Fatal(err)
	}
	expect(t, readBytes(t, b), "ls -la\r")
}

func TestTerminalSecretOnce(t *testing.T) {
	var ahead atomic.Int64
	l, s := newTerminals(t, withTerminalNow(func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) }))
	f := l.fleetd()

	b := l.openTerminal(l.cookie, s)
	readState(t, b)
	open := f.next()
	id, secret := open["terminal_id"].(string), open["secret"].(string)
	conn, res, err := f.dialStream(id, strings.Repeat("0", 64))
	streamRefused(t, conn, res, err, "terminal-secret")
	f.echo(open)
	conn, res, err = f.dialStream(id, secret)
	streamRefused(t, conn, res, err, "terminal-secret")

	late := l.openTerminal(l.cookie, s)
	readState(t, late)
	second := f.next()
	ahead.Store(int64(31 * time.Second))
	conn, res, err = f.dialStream(second["terminal_id"].(string), second["secret"].(string))
	streamRefused(t, conn, res, err, "terminal-secret")
}

func TestTerminalStreamIsBoundToItsMachine(t *testing.T) {
	l, s := newTerminals(t)
	f := l.fleetd()
	laptop, laptopToken := l.laptop()
	b := l.openTerminal(l.cookie, s)
	readState(t, b)
	open := f.next()
	id, secret := open["terminal_id"].(string), open["secret"].(string)
	// Another machine's token on this machine's path.
	conn, res, err := l.dialStream(laptopToken, machineID, id, secret)
	streamRefused(t, conn, res, err, "")
	// Another machine's own path with this machine's terminal.
	conn, res, err = l.dialStream(laptopToken, laptop, id, secret)
	streamRefused(t, conn, res, err, "terminal-secret")
	// The secret is still unused: this machine's stream opens.
	f.echo(open)
	expect(t, readState(t, b)["state"], "open")
}

func TestTerminalNoControlSocket(t *testing.T) {
	l, s := newTerminals(t)
	closedWith(t, l.openTerminal(l.cookie, s), "machine-offline")
	expect(t, l.count(`SELECT count(*) FROM fleet_terminals`), 0)
}

func TestTerminalControlSocketOnAnotherPodIsRelayOff(t *testing.T) {
	l, s := newTerminals(t)
	l.sql(`INSERT INTO fleet_terminal_controls (machine_id, pod, connection_id) VALUES ($1, 'another-pod', gen_random_uuid())`,
		machineID)
	b := l.openTerminal(l.cookie, s)
	expect(t, readState(t, b)["state"], "connecting")
	closedWith(t, b, "relay-off")
	l.waitFor(`SELECT count(*) FROM fleet_terminals WHERE closed_at IS NOT NULL AND close_reason = 'relay-off'`, 1)
	l.sql(`DELETE FROM fleet_terminal_controls`)
}

func TestTerminalClosesWhenSettingGoesOff(t *testing.T) {
	t.Cleanup(fleet.SetTerminalRecheck(50 * time.Millisecond))
	l, s := newTerminals(t)
	f := l.fleetd()
	b, open, ended := l.joined(f, l.cookie, s)
	l.sql(`UPDATE settings SET value = 'false'::jsonb WHERE name = $1`, fleet.TmuxTerminalSetting)
	l.endsWith(f, b, open, ended, "tmux-off")
}

func TestTerminalClosesWhenTheMachineChangesOwner(t *testing.T) {
	t.Cleanup(fleet.SetTerminalRecheck(50 * time.Millisecond))
	l, s := newTerminals(t)
	f := l.fleetd()
	b, open, ended := l.joined(f, l.cookie, s)
	_, bobsToken := accessTokenOf(l.api, "fleet", bob)
	l.sql(`UPDATE fleet_machines SET token_id = $1 WHERE id = $2`, bobsToken, machineID)
	l.endsWith(f, b, open, ended, "tmux-not-allowed")
}

func TestTerminalClosesWhenTheSessionLeavesTmux(t *testing.T) {
	t.Cleanup(fleet.SetTerminalRecheck(50 * time.Millisecond))
	l, s := newTerminals(t)
	f := l.fleetd()
	b, open, ended := l.joined(f, l.cookie, s)
	l.sql(`UPDATE fleet_session_hosts SET live = false WHERE session_id = $1 AND machine_id = $2`, s, machineID)
	l.endsWith(f, b, open, ended, "not-in-tmux")
}

func TestTerminalClosesWhenTheCallersSessionIsRevoked(t *testing.T) {
	t.Cleanup(fleet.SetTerminalRecheck(50 * time.Millisecond))
	l, s := newTerminals(t)
	f := l.fleetd()
	b, open, ended := l.joined(f, l.cookie, s)
	l.sql(`UPDATE auth_sessions SET revoked_at = now() WHERE principal = $1`, alice)
	l.endsWith(f, b, open, ended, "signed-out")
}

func TestTerminalClosesWhenTheCallerNoLongerPassesAsAPerson(t *testing.T) {
	t.Cleanup(fleet.SetTerminalRecheck(50 * time.Millisecond))
	l, s := newTerminals(t)
	f := l.fleetd()
	l.personAlso(`["anonymous"]`)
	anonymousAs(l.api, `"`+alice+`"`)
	b, open, ended := l.joined(f, "", s)
	l.personAlso(`[]`)
	l.endsWith(f, b, open, ended, "signed-out")
}

func TestTerminalClosesWhenTheFrontDoorNoLongerNamesTheCaller(t *testing.T) {
	for name, change := range map[string]string{
		"the person left the front door's people": `UPDATE settings SET value = '[]'::jsonb WHERE name = 'front_door_people'`,
		"the front door turned off":               `UPDATE settings SET value = 'false'::jsonb WHERE name = 'front_door_identity'`,
	} {
		t.Run(name, func(t *testing.T) {
			t.Cleanup(fleet.SetTerminalRecheck(50 * time.Millisecond))
			l, s := newTerminals(t)
			f := l.fleetd()
			frontDoorOn(l.api, alice)
			header := browserHeader("", ownOrigin)
			header.Set("X-Pomerium-Jwt-Assertion", loadFrontDoorFixture(t).Live)
			b, open, ended := l.joinedWith(f, header, s)
			l.sql(change)
			l.endsWith(f, b, open, ended, "signed-out")
		})
	}
}

func TestTerminalChecksOnceBeforeItOpens(t *testing.T) {
	l, s := newTerminals(t)
	f := l.fleetd()
	b := l.openTerminal(l.cookie, s)
	expect(t, readState(t, b)["state"], "connecting")
	open := f.next()
	// The setting goes off while fleetd builds the viewer: no byte moves, and no state open.
	l.sql(`UPDATE settings SET value = 'false'::jsonb WHERE name = $1`, fleet.TmuxTerminalSetting)
	ended := f.echo(open)
	l.endsWith(f, b, open, ended, "tmux-off")
}

func TestTerminalClosesWhenIdle(t *testing.T) {
	t.Cleanup(fleet.SetTerminalIdle(200 * time.Millisecond))
	l, s := newTerminals(t)
	f := l.fleetd()
	b, open, ended := l.joined(f, l.cookie, s)
	l.endsWith(f, b, open, ended, "idle")
}

func TestTerminalSweepFreesADeadPodsRows(t *testing.T) {
	l, s := newTerminals(t)
	f := l.fleetd()
	// Unseen for longer than any live pod leaves its rows: a dead pod's, past the machine's limit.
	l.openTerminalRows(4, machineID, bob, time.Hour)
	b, _, _ := l.joined(f, l.cookie, s)
	expect(t, l.count(`SELECT count(*) FROM fleet_terminals WHERE browser_pod = 'another-pod' AND closed_at IS NULL`), 0)
	// A row seen just now stays open: its pod is alive.
	l.openTerminalRows(1, machineID, bob, 0)
	second := l.openTerminal(l.cookie, s)
	readState(t, second)
	f.next()
	expect(t, l.count(`SELECT count(*) FROM fleet_terminals WHERE browser_pod = 'another-pod' AND closed_at IS NULL`), 1)
	l.sql(`DELETE FROM fleet_terminals WHERE browser_pod = 'another-pod'`)
	_ = b.Close(websocket.StatusNormalClosure, "")
}

func TestTerminalAudit(t *testing.T) {
	l, s := newTerminals(t)
	f := l.fleetd()
	b, open, _ := l.joined(f, l.cookie, s)
	const typed = "echo unseen-keystrokes"
	if err := b.Write(waitCtx(t), websocket.MessageBinary, []byte(typed)); err != nil {
		t.Fatal(err)
	}
	expect(t, readBytes(t, b), typed)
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
		[]any{float64(len(typed)), float64(len(fleetdHello) + len(typed)), "closed", open["terminal_id"], tmuxPane})
	// Its person closed it, so no `by` names a sweep.
	expect(t, closed["by"], nil)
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

func TestTerminalSweepAuditsTheRowsItCloses(t *testing.T) {
	l, s := newTerminals(t)
	f := l.fleetd()
	// A dead pod's two rows of bob's: the next open closes them, each with its close audit.
	l.openTerminalRows(2, machineID, bob, time.Hour)
	b, _, _ := l.joined(f, l.cookie, s)
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.tmux-terminal'
		AND principal_id = $1 AND principal_label = $1
		AND detail::jsonb @> '{"phase":"close","reason":"closed","by":"sweep","bytes_in":null,"bytes_out":null}'
		AND detail::jsonb->>'machine_id' = $2
		AND detail::jsonb->>'terminal_id' IN (SELECT id::text FROM fleet_terminals WHERE browser_pod = 'another-pod')`,
		bob, machineID), 2)
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.tmux-terminal' AND principal_id = $1`, alice), 1)
	_ = b.Close(websocket.StatusNormalClosure, "")
}

func TestTerminalIdleCountsOnlyTheBrowsersBytes(t *testing.T) {
	t.Cleanup(fleet.SetTerminalIdle(300 * time.Millisecond))
	l, s := newTerminals(t)
	f := l.fleetd()
	b := l.openTerminal(l.cookie, s)
	expect(t, readState(t, b)["state"], "connecting")
	open := f.next()
	stream, res, err := f.dialStream(open["terminal_id"].(string), open["secret"].(string))
	if err != nil {
		t.Fatalf("the stream did not open: %v %v", err, res)
	}
	// fleetd draws every 50 ms, as tmux redraws a status line, and the browser types nothing.
	ended := make(chan websocket.StatusCode, 1)
	go func() {
		for {
			if _, _, err := stream.Read(context.Background()); err != nil {
				ended <- websocket.CloseStatus(err)
				return
			}
		}
	}()
	go func() {
		for stream.Write(context.Background(), websocket.MessageBinary, []byte(".")) == nil {
			time.Sleep(50 * time.Millisecond)
		}
	}()
	expect(t, readState(t, b)["state"], "open")
	for {
		kind, data := readFrame(t, b)
		if kind == websocket.MessageText {
			var state map[string]any
			_ = json.Unmarshal(data, &state)
			expect(t, []any{state["type"], state["state"], state["reason"]}, []any{"state", "closed", "idle"})
			break
		}
	}
	expect(t, socketCloseOf(t, b), websocket.StatusNormalClosure)
	expect(t, f.next(), map[string]any{"type": "close", "terminal_id": open["terminal_id"]})
	select {
	case <-ended:
	case <-time.After(terminalWait):
		t.Fatal("the stream stayed open")
	}
	l.waitFor(`SELECT count(*) FROM fleet_terminals WHERE id = $1 AND close_reason = 'idle'`, 1, open["terminal_id"])
}

func TestTerminalEndsWhenTheBrowserStopsAnsweringPings(t *testing.T) {
	t.Cleanup(fleet.SetTerminalPing(100 * time.Millisecond))
	l, s := newTerminals(t)
	f := l.fleetd()
	_, open, ended := l.joined(f, l.cookie, s)
	// The browser reads nothing from here on, so it answers no ping: core ends the terminal.
	expect(t, f.next(), map[string]any{"type": "close", "terminal_id": open["terminal_id"]})
	select {
	case <-ended:
	case <-time.After(terminalWait):
		t.Fatal("the stream stayed open")
	}
	l.waitFor(`SELECT count(*) FROM fleet_terminals WHERE id = $1 AND close_reason = 'closed'`, 1, open["terminal_id"])
}

func TestTerminalEndsWithRestartingWhenCoreStops(t *testing.T) {
	l, s := newTerminals(t)
	terms := fleet.NewTerminals(l.pool, nil, origins.FromEnv(l.pool, func(string) string { return "" }))
	pod := l.pod(relayKeys(nil), terms)
	f := pod.fleetd()
	b, open, ended := pod.joined(f, l.cookie, s)
	// A second terminal still waits for its stream.
	waiting := pod.openTerminal(l.cookie, s)
	expect(t, readState(t, waiting)["state"], "connecting")
	second := f.next()

	terms.Stop()
	closedWith(t, b, "restarting")
	closedWith(t, waiting, "restarting")
	closes := map[any]bool{}
	for range 2 {
		frame := f.next()
		expect(t, frame["type"], "close")
		closes[frame["terminal_id"]] = true
	}
	expect(t, closes, map[any]bool{open["terminal_id"]: true, second["terminal_id"]: true})
	select {
	case <-ended:
	case <-time.After(terminalWait):
		t.Fatal("the stream stayed open")
	}
	if err := terms.Wait(waitCtx(t)); err != nil {
		t.Fatal(err)
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_terminals WHERE id IN ($1, $2) AND close_reason = 'restarting'`,
		open["terminal_id"], second["terminal_id"]), 2)
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.tmux-terminal'
		AND detail::jsonb @> '{"phase":"close","reason":"restarting"}'`), 2)
	// A browser socket after the stop ends at once, with no row.
	closedWith(t, pod.openTerminal(l.cookie, s), "restarting")
	expect(t, l.count(`SELECT count(*) FROM fleet_terminals`), 2)
}
