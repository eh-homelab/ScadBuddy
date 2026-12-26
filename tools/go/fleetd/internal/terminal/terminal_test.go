package terminal

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
)

const (
	testMachine  = "m1"
	testTerminal = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
	testViewer   = "fleet-view-aaaaaaaabbbb"
	testSession  = "11111111-2222-4333-8444-555555555555"
	testSecret   = "s3cret"
	testPID      = 4242
)

// wait bounds every wait for an event in these tests. It is a failure deadline, never a delay.
const wait = 10 * time.Second

// fakeTmux answers the tmux calls a terminal makes and records each.
type fakeTmux struct {
	mu      sync.Mutex
	calls   [][]string
	seen    chan []string
	capture []byte
	// captureErr, when set, fails every capture-pane.
	captureErr error
	// block, when set, is called for a new-session before it answers.
	block func(ctx context.Context) error
}

func newFakeTmux() *fakeTmux { return &fakeTmux{seen: make(chan []string, 256)} }

func (f *fakeTmux) Run(ctx context.Context, _ []byte, args ...string) ([]byte, error) {
	f.mu.Lock()
	f.calls = append(f.calls, args)
	block := f.block
	capture, captureErr := f.capture, f.captureErr
	f.mu.Unlock()
	f.seen <- args
	cmd := ""
	if len(args) > 2 {
		cmd = args[2]
	}
	switch cmd {
	case "list-panes":
		return []byte("%1 " + strconv.Itoa(testPID) + "\n"), nil
	case "display-message":
		return []byte("@1\n"), nil
	case "new-session":
		if block != nil {
			if err := block(ctx); err != nil {
				return nil, err
			}
		}
	case "capture-pane":
		return capture, captureErr
	}
	return nil, nil
}

// waitFor waits until a recorded call has cmd as its tmux command and holds every word of want.
func (f *fakeTmux) waitFor(t *testing.T, cmd string, want ...string) []string {
	t.Helper()
	timeout := time.After(wait)
	for {
		select {
		case args := <-f.seen:
			if len(args) > 2 && args[2] == cmd && containsAll(args, want) {
				return args
			}
		case <-timeout:
			t.Fatalf("no tmux %s %v; calls %v", cmd, want, f.all())
		}
	}
}

func (f *fakeTmux) all() [][]string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.calls)
}

func containsAll(args, want []string) bool {
	for _, w := range want {
		if !slices.Contains(args, w) {
			return false
		}
	}
	return true
}

// fakePTY is the fleetd end of a net.Pipe; the test holds the other end.
type fakePTY struct {
	net.Conn
	// writeErr, when set, fails every Write: the attach client is gone.
	writeErr error
	resized  chan [2]int
	once     sync.Once
	closed   chan struct{}
}

func (p *fakePTY) Write(b []byte) (int, error) {
	if p.writeErr != nil {
		return 0, p.writeErr
	}
	return p.Conn.Write(b)
}

func (p *fakePTY) Resize(cols, rows int) error {
	p.resized <- [2]int{cols, rows}
	return nil
}

func (p *fakePTY) Close() error {
	p.once.Do(func() {
		_ = p.Conn.Close()
		close(p.closed)
	})
	return nil
}

type attached struct {
	socket, name string
	cols, rows   int
	pty          *fakePTY
	peer         net.Conn
}

// fakeCore is core's two sockets for one machine: the control socket and the terminal streams.
type fakeCore struct {
	srv      *httptest.Server
	controls chan *websocket.Conn
	streams  chan stream
	// refuse, when set, answers a stream dial with this status, and refused gets its terminal id.
	refuse  atomic.Int32
	refused chan string
}

type stream struct {
	id, secret string
	conn       *websocket.Conn
}

func newFakeCore(t *testing.T) *fakeCore {
	t.Helper()
	c := &fakeCore{controls: make(chan *websocket.Conn, 8), streams: make(chan stream, 8), refused: make(chan string, 8)}
	mux := http.NewServeMux()
	mux.HandleFunc("/machines/"+testMachine+"/terminal-control", func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		c.controls <- conn
		// Hold the socket until the test ends it; the read answers fleetd's close.
		_, _, _ = conn.Read(context.Background())
	})
	mux.HandleFunc("/machines/"+testMachine+"/terminals/{id}", func(w http.ResponseWriter, r *http.Request) {
		if code := c.refuse.Load(); code != 0 {
			c.refused <- r.PathValue("id")
			http.Error(w, "refused", int(code))
			return
		}
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		conn.SetReadLimit(streamMessageMax)
		c.streams <- stream{id: r.PathValue("id"), secret: r.Header.Get("X-ScadBuddy-Terminal-Secret"), conn: conn}
	})
	c.srv = httptest.NewServer(mux)
	t.Cleanup(c.srv.Close)
	return c
}

func (c *fakeCore) dial(ctx context.Context, route string, h http.Header) (*websocket.Conn, error) {
	conn, _, err := websocket.Dial(ctx, c.srv.URL+route, &websocket.DialOptions{HTTPHeader: h})
	return conn, err
}

// procRoot is a fake /proc where each pid's environment names the tmux socket given.
func procRoot(t *testing.T, sockets map[int]string) string {
	t.Helper()
	root := t.TempDir()
	for pid, sock := range sockets {
		dir := filepath.Join(root, strconv.Itoa(pid))
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		env := "TMUX=" + sock + ",1,0\x00TMUX_PANE=%1\x00"
		if err := os.WriteFile(filepath.Join(dir, "environ"), []byte(env), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

type harness struct {
	core     *fakeCore
	tmux     *fakeTmux
	attaches chan attached
	control  *websocket.Conn
	done     chan struct{}
	// writeErr is each fake PTY's writeErr.
	writeErr error
	// attachErr, when set, fails every attach.
	attachErr error
	stop      context.CancelFunc
}

// start runs Run against a fake core with one live session in tmux, and waits for its control
// socket. Rows and Off come from rows and off.
func start(t *testing.T, rows []discover.Row, off bool, edit func(*harness)) *harness {
	t.Helper()
	h := &harness{core: newFakeCore(t), tmux: newFakeTmux(), attaches: make(chan attached, 8), done: make(chan struct{})}
	if edit != nil {
		edit(h)
	}
	ctx, cancel := context.WithCancel(context.Background())
	h.stop = cancel
	o := Options{
		Dial:      h.core.dial,
		MachineID: testMachine,
		Tmux:      h.tmux,
		Rows:      func() []discover.Row { return rows },
		Off:       off,
		ProcRoot:  procRoot(t, map[int]string{testPID: "/tmp/fake-tmux.sock"}),
		Attach: func(_ context.Context, socket, name string, cols, rows int) (PTY, error) {
			if h.attachErr != nil {
				return nil, h.attachErr
			}
			mine, peer := net.Pipe()
			p := &fakePTY{Conn: mine, writeErr: h.writeErr, resized: make(chan [2]int, 8), closed: make(chan struct{})}
			h.attaches <- attached{socket: socket, name: name, cols: cols, rows: rows, pty: p, peer: peer}
			return p, nil
		},
	}
	go func() {
		defer close(h.done)
		Run(ctx, o)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-h.done:
		case <-time.After(wait):
			t.Error("Run did not end")
		}
	})
	select {
	case h.control = <-h.core.controls:
	case <-time.After(wait):
		t.Fatal("fleetd opened no control socket")
	}
	return h
}

func liveRows() []discover.Row {
	return []discover.Row{{SessionID: testSession, Live: true, PID: testPID}}
}

func (h *harness) send(t *testing.T, frame any) {
	t.Helper()
	b, err := json.Marshal(frame)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	if err := h.control.Write(ctx, websocket.MessageText, b); err != nil {
		t.Fatal(err)
	}
}

func (h *harness) open(t *testing.T, id string) {
	t.Helper()
	h.send(t, map[string]any{"type": "open", "terminal_id": id, "session_id": testSession, "secret": testSecret, "cols": 100, "rows": 30})
}

func (h *harness) stream(t *testing.T) stream {
	t.Helper()
	select {
	case s := <-h.core.streams:
		return s
	case <-time.After(wait):
		t.Fatal("fleetd dialed no stream")
	}
	return stream{}
}

func (h *harness) attached(t *testing.T) attached {
	t.Helper()
	select {
	case a := <-h.attaches:
		return a
	case <-time.After(wait):
		t.Fatal("fleetd attached no PTY")
	}
	return attached{}
}

// closedWith reads conn until it closes, and answers its close status and reason.
func closedWith(t *testing.T, conn *websocket.Conn) (websocket.StatusCode, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	for {
		_, _, err := conn.Read(ctx)
		if err == nil {
			continue
		}
		var ce websocket.CloseError
		if errors.As(err, &ce) {
			return ce.Code, ce.Reason
		}
		t.Fatalf("the stream ended with %v, not a close", err)
	}
}

func waitClosed(t *testing.T, p *fakePTY) {
	t.Helper()
	select {
	case <-p.closed:
	case <-time.After(wait):
		t.Fatal("the PTY was not closed")
	}
}

func TestOpenDialsStreamWithSecret(t *testing.T) {
	h := start(t, liveRows(), false, nil)
	h.open(t, testTerminal)
	a := h.attached(t)
	if a.socket != "/tmp/fake-tmux.sock" || a.name != testViewer || a.cols != 100 || a.rows != 30 {
		t.Fatalf("attached %+v", a)
	}
	s := h.stream(t)
	if s.id != testTerminal || s.secret != testSecret {
		t.Fatalf("stream %q with secret %q", s.id, s.secret)
	}
	h.tmux.waitFor(t, "new-session", testViewer)
}

func TestBytesAndResize(t *testing.T) {
	h := start(t, liveRows(), false, nil)
	h.open(t, testTerminal)
	a := h.attached(t)
	s := h.stream(t)
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()

	// browser → PTY
	if err := s.conn.Write(ctx, websocket.MessageBinary, []byte("ls\r")); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, 3)
	if _, err := io.ReadFull(a.peer, got); err != nil || string(got) != "ls\r" {
		t.Fatalf("PTY got %q, %v", got, err)
	}
	// PTY → browser
	go func() { _, _ = a.peer.Write([]byte("\x1b[31mhi")) }()
	typ, b, err := s.conn.Read(ctx)
	if err != nil || typ != websocket.MessageBinary || string(b) != "\x1b[31mhi" {
		t.Fatalf("stream got %v %q, %v", typ, b, err)
	}
	// resize
	if err := s.conn.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","cols":120,"rows":40}`)); err != nil {
		t.Fatal(err)
	}
	select {
	case sz := <-a.pty.resized:
		if sz != [2]int{120, 40} {
			t.Fatalf("resized to %v", sz)
		}
	case <-time.After(wait):
		t.Fatal("no resize")
	}
}

func TestHistoryKeepsTheEnd(t *testing.T) {
	var capture bytes.Buffer
	for i := 0; capture.Len() < 2*streamMessageMax; i++ {
		capture.WriteString("\x1b[32mline " + strconv.Itoa(i) + "\x1b[0m\n")
	}
	h := start(t, liveRows(), false, func(h *harness) { h.tmux.capture = capture.Bytes() })
	h.open(t, testTerminal)
	h.attached(t)
	s := h.stream(t)
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	if err := s.conn.Write(ctx, websocket.MessageText, []byte(`{"type":"history","lines":999999}`)); err != nil {
		t.Fatal(err)
	}
	typ, b, err := s.conn.Read(ctx)
	if err != nil || typ != websocket.MessageText {
		t.Fatalf("answer %v, %v", typ, err)
	}
	if len(b) > streamMessageMax {
		t.Fatalf("answer of %d bytes", len(b))
	}
	var f struct{ Type, Text string }
	if err := json.Unmarshal(b, &f); err != nil || f.Type != "history" {
		t.Fatalf("answer %q: %v", b[:min(len(b), 80)], err)
	}
	if !strings.HasSuffix(capture.String(), f.Text) || !strings.HasPrefix(f.Text, "\x1b[32mline ") {
		t.Fatalf("text is not whole lines of the end: %q…", f.Text[:min(len(f.Text), 40)])
	}
	args := h.tmux.waitFor(t, "capture-pane")
	if !slices.Contains(args, "-"+strconv.Itoa(historyLinesMax)) {
		t.Fatalf("capture-pane %v: lines not capped at historyLinesMax", args)
	}
}

func TestUnknownSessionFails(t *testing.T) {
	h := start(t, nil, false, nil)
	h.open(t, testTerminal)
	s := h.stream(t)
	if code, reason := closedWith(t, s.conn); code != 4000 || reason != "not-in-tmux" {
		t.Fatalf("closed %d %q", code, reason)
	}
}

func TestOffFails(t *testing.T) {
	h := start(t, liveRows(), true, nil)
	h.open(t, testTerminal)
	s := h.stream(t)
	if code, reason := closedWith(t, s.conn); code != 4000 || reason != "tmux-off" {
		t.Fatalf("closed %d %q", code, reason)
	}
	if calls := h.tmux.all(); len(calls) != 0 {
		t.Fatalf("tmux ran with --no-tmux: %v", calls)
	}
}

func TestBadTerminalIDFails(t *testing.T) {
	h := start(t, liveRows(), false, nil)
	h.open(t, "NOT-A-UUID")
	s := h.stream(t)
	if code, reason := closedWith(t, s.conn); code != 4000 || reason != "tmux-failed" {
		t.Fatalf("closed %d %q", code, reason)
	}
}

func TestSecondOpenOfAHeldTerminalIsRefused(t *testing.T) {
	h := start(t, liveRows(), false, nil)
	h.open(t, testTerminal)
	h.attached(t)
	h.stream(t)
	h.open(t, testTerminal)
	// The control frames are handled in order: once this one's stream comes, the second open
	// of testTerminal was handled.
	h.open(t, "NOT-A-UUID")
	if s := h.stream(t); s.id != "NOT-A-UUID" {
		t.Fatalf("a second stream of %s", s.id)
	} else {
		closedWith(t, s.conn)
	}
	select {
	case a := <-h.attaches:
		t.Fatalf("a second attach %+v", a)
	default:
	}
}

func TestCloseKillsViewer(t *testing.T) {
	kill := func(t *testing.T, h *harness) {
		t.Helper()
		h.tmux.waitFor(t, "kill-session", "/tmp/fake-tmux.sock", "="+testViewer)
	}
	t.Run("control close", func(t *testing.T) {
		h := start(t, liveRows(), false, nil)
		h.open(t, testTerminal)
		a := h.attached(t)
		h.stream(t)
		h.send(t, map[string]any{"type": "close", "terminal_id": testTerminal})
		kill(t, h)
		waitClosed(t, a.pty)
	})
	t.Run("stream ends", func(t *testing.T) {
		h := start(t, liveRows(), false, nil)
		h.open(t, testTerminal)
		a := h.attached(t)
		s := h.stream(t)
		_ = s.conn.Close(websocket.StatusNormalClosure, "closed")
		kill(t, h)
		waitClosed(t, a.pty)
	})
	t.Run("stream refused", func(t *testing.T) {
		h := start(t, liveRows(), false, func(h *harness) { h.core.refuse.Store(http.StatusForbidden) })
		h.open(t, testTerminal)
		a := h.attached(t)
		kill(t, h)
		waitClosed(t, a.pty)
	})
	t.Run("close while the viewer is made", func(t *testing.T) {
		making := make(chan struct{})
		h := start(t, liveRows(), false, func(h *harness) {
			// new-session answers only once its context ends: the close reached MakeViewer.
			h.tmux.block = func(ctx context.Context) error {
				close(making)
				<-ctx.Done()
				return ctx.Err()
			}
		})
		h.open(t, testTerminal)
		select {
		case <-making:
		case <-time.After(wait):
			t.Fatal("MakeViewer did not start")
		}
		h.send(t, map[string]any{"type": "close", "terminal_id": testTerminal})
		kill(t, h)
		select {
		case a := <-h.attaches:
			t.Fatalf("attached after the close: %+v", a)
		default:
		}
	})
	t.Run("fleetd stops", func(t *testing.T) {
		h := start(t, liveRows(), false, nil)
		h.open(t, testTerminal)
		a := h.attached(t)
		h.stream(t)
		h.stop()
		select {
		case <-h.done:
		case <-time.After(wait):
			t.Fatal("Run did not end")
		}
		kill(t, h)
		waitClosed(t, a.pty)
	})
}

// The session's window closes while attached: the attach client exits, so the PTY ends.
func TestPaneGoneClosesStream(t *testing.T) {
	h := start(t, liveRows(), false, nil)
	h.open(t, testTerminal)
	a := h.attached(t)
	s := h.stream(t)
	_ = a.peer.Close()
	if code, reason := closedWith(t, s.conn); code != 4000 || reason != "pane-gone" {
		t.Fatalf("closed %d %q", code, reason)
	}
	h.tmux.waitFor(t, "kill-session", "="+testViewer)
}

func TestStartKillsLeftovers(t *testing.T) {
	root := procRoot(t, map[int]string{1: "/tmp/a.sock", 2: "/tmp/a.sock", 3: "/tmp/b.sock"})
	rows := []discover.Row{
		{SessionID: "s1", Live: true, PID: 1}, {SessionID: "s2", Live: true, PID: 2},
		{SessionID: "s3", Live: true, PID: 3}, {SessionID: "s4", Live: true, PID: 99},
	}
	core := newFakeCore(t)
	tm := newFakeTmux()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		Run(ctx, Options{Dial: core.dial, MachineID: testMachine, Tmux: tm, Rows: func() []discover.Row { return rows }, ProcRoot: root})
	}()
	defer func() { cancel(); <-done }()
	// Run sweeps before it dials the control socket.
	select {
	case <-core.controls:
	case <-time.After(wait):
		t.Fatal("no control socket")
	}
	var sockets []string
	for _, c := range tm.all() {
		if len(c) > 2 && c[2] == "list-sessions" {
			sockets = append(sockets, c[1])
		}
	}
	slices.Sort(sockets)
	if !slices.Equal(sockets, []string{"/tmp/a.sock", "/tmp/b.sock"}) {
		t.Fatalf("swept %v", sockets)
	}
}

// The real attach: the tmux client draws the viewer in the PTY, and the PTY ends when the
// session's window closes.
func TestAttachTmuxEndsWithWindow(t *testing.T) {
	r, p, sock := server(t)
	name := viewerName(t)
	if err := MakeViewer(context.Background(), r, p, name, 80, 24); err != nil {
		t.Fatal(err)
	}
	term, err := AttachTmux(context.Background(), sock, name, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer term.Close()
	if err := term.Resize(100, 30); err != nil {
		t.Fatal(err)
	}
	ended := make(chan int)
	go func() {
		n := 0
		buf := make([]byte, 4096)
		for {
			k, err := term.Read(buf)
			n += k
			if err != nil {
				ended <- n
				return
			}
		}
	}()
	deadline := time.Now().Add(wait)
	for !strings.Contains(out(t, r, sock, "list-clients", "-F", "#{client_session}"), name) {
		if time.Now().After(deadline) {
			t.Fatal("no client attached")
		}
		time.Sleep(20 * time.Millisecond)
	}
	out(t, r, sock, "kill-window", "-t", out(t, r, sock, "display-message", "-p", "-t", p.ID, "#{window_id}"))
	select {
	case n := <-ended:
		if n == 0 {
			t.Fatal("the PTY showed nothing")
		}
	case <-time.After(wait):
		t.Fatal("the PTY did not end with the window")
	}
}

// Close ends the attach client, and with destroy-unattached the viewer.
func TestAttachTmuxCloseEndsClient(t *testing.T) {
	r, p, sock := server(t)
	name := viewerName(t)
	if err := MakeViewer(context.Background(), r, p, name, 80, 24); err != nil {
		t.Fatal(err)
	}
	term, err := AttachTmux(context.Background(), sock, name, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(wait)
	for !strings.Contains(out(t, r, sock, "show-options", "-t", "="+name+":"), "destroy-unattached on") {
		if time.Now().After(deadline) {
			t.Fatal("no client attached")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := term.Close(); err != nil {
		t.Fatal(err)
	}
	for {
		if _, err := r.Run(context.Background(), nil, "-S", sock, "has-session", "-t", "="+name); err != nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the viewer outlived its closed client")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// An attach that fails after the viewer was made tells core why, and leaves no viewer behind.
func TestAFailedAttachIsToldAndKillsTheViewer(t *testing.T) {
	h := start(t, liveRows(), false, func(h *harness) { h.attachErr = errors.New("no PTY left") })
	h.open(t, testTerminal)
	s := h.stream(t)
	if s.id != testTerminal || s.secret != testSecret {
		t.Fatalf("stream %q with secret %q", s.id, s.secret)
	}
	if code, reason := closedWith(t, s.conn); code != statusFailed || reason != "tmux-failed" {
		t.Fatalf("closed with %d %q", code, reason)
	}
	h.tmux.waitFor(t, "new-session", testViewer)
	h.tmux.waitFor(t, "kill-session", "="+testViewer)
}

// A PTY write that fails first still closes the stream with the reason.
func TestPaneGoneOnWriteClosesStream(t *testing.T) {
	h := start(t, liveRows(), false, func(h *harness) { h.writeErr = io.ErrClosedPipe })
	h.open(t, testTerminal)
	a := h.attached(t)
	s := h.stream(t)
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	if err := s.conn.Write(ctx, websocket.MessageBinary, []byte("x")); err != nil {
		t.Fatal(err)
	}
	if code, reason := closedWith(t, s.conn); code != 4000 || reason != "pane-gone" {
		t.Fatalf("closed %d %q", code, reason)
	}
	h.tmux.waitFor(t, "kill-session", "="+testViewer)
	waitClosed(t, a.pty)
}

func TestHistoryFailureAnswersEmpty(t *testing.T) {
	h := start(t, liveRows(), false, func(h *harness) { h.tmux.captureErr = errors.New("tmux capture-pane: exit status 1") })
	h.open(t, testTerminal)
	h.attached(t)
	s := h.stream(t)
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	if err := s.conn.Write(ctx, websocket.MessageText, []byte(`{"type":"history","lines":10}`)); err != nil {
		t.Fatal(err)
	}
	typ, b, err := s.conn.Read(ctx)
	if err != nil || typ != websocket.MessageText || string(b) != `{"type":"history","text":""}` {
		t.Fatalf("answer %v %q, %v", typ, b, err)
	}
}

// clock makes Run's backoff instant and records each wait; each now() is step later than the
// one before.
func clock(t *testing.T, step time.Duration) <-chan time.Duration {
	t.Helper()
	waits := make(chan time.Duration, 64)
	var mu sync.Mutex
	at := time.Unix(0, 0)
	oldNow, oldAfter := now, after
	now = func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		at = at.Add(step)
		return at
	}
	after = func(d time.Duration) <-chan time.Time {
		waits <- d
		c := make(chan time.Time, 1)
		c <- time.Time{}
		return c
	}
	t.Cleanup(func() { now, after = oldNow, oldAfter })
	return waits
}

func backoffs(t *testing.T, step time.Duration, n int) []time.Duration {
	t.Helper()
	waits := clock(t, step)
	h := start(t, nil, false, nil)
	_ = h.control.Close(websocket.StatusNormalClosure, "")
	var got []time.Duration
	for len(got) < n {
		select {
		case c := <-h.core.controls:
			_ = c.Close(websocket.StatusNormalClosure, "")
		case d := <-waits:
			got = append(got, d)
		case <-time.After(wait):
			t.Fatalf("waits %v", got)
		}
	}
	return got
}

// A control socket core accepts and drops at once is dialed again later each time.
func TestControlBackoffGrowsWhileCoreDrops(t *testing.T) {
	got := backoffs(t, time.Millisecond, 8)
	want := []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second,
		16 * time.Second, 32 * time.Second, time.Minute, time.Minute}
	if !slices.Equal(got, want) {
		t.Fatalf("waits %v, want %v", got, want)
	}
}

// A control socket held at least backoffMax starts the backoff again.
func TestControlBackoffResetsAfterALongSocket(t *testing.T) {
	got := backoffs(t, 2*backoffMax, 4)
	for _, d := range got {
		if d != backoffMin {
			t.Fatalf("waits %v", got)
		}
	}
}

// A terminal outlives its control socket: a close on the next control socket ends it.
func TestTerminalOutlivesControlSocket(t *testing.T) {
	clock(t, time.Millisecond)
	h := start(t, liveRows(), false, nil)
	h.open(t, testTerminal)
	a := h.attached(t)
	s := h.stream(t)
	_ = h.control.Close(websocket.StatusNormalClosure, "")
	select {
	case h.control = <-h.core.controls:
	case <-time.After(wait):
		t.Fatal("fleetd did not dial the control socket again")
	}
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	if err := s.conn.Write(ctx, websocket.MessageBinary, []byte("ok")); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, 2)
	if _, err := io.ReadFull(a.peer, got); err != nil || string(got) != "ok" {
		t.Fatalf("PTY got %q, %v", got, err)
	}
	h.send(t, map[string]any{"type": "close", "terminal_id": testTerminal})
	h.tmux.waitFor(t, "kill-session", "="+testViewer)
	waitClosed(t, a.pty)
}
