package fleet

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/origins"
)

// browserSocket serves terms' browser half over a test server, with no gate and no database,
// and answers the browser's end of one socket.
func browserSocket(t *testing.T, terms *Terminals) *websocket.Conn {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		terms.serveBrowser(r.Context(), b, opening{})
	}))
	t.Cleanup(server.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.CloseNow() })
	return conn
}

func TestStoppedTerminalsEndABrowserSocketWithRestarting(t *testing.T) {
	terms := NewTerminals(nil, nil, origins.Rule{})
	terms.Stop()
	b := browserSocket(t, terms)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	kind, data, err := b.Read(ctx)
	var state stateFrame
	if err != nil || kind != websocket.MessageText || json.Unmarshal(data, &state) != nil {
		t.Fatalf("read %d %q %v", kind, data, err)
	}
	if state != (stateFrame{Type: "state", State: "closed", Reason: "restarting"}) {
		t.Fatalf("state %+v, want closed restarting", state)
	}
	if _, _, err := b.Read(ctx); websocket.CloseStatus(err) != websocket.StatusNormalClosure {
		t.Fatalf("closed with %v, want 1000", err)
	}
	if err := terms.Wait(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestWaitWaitsForTheBrowserSockets(t *testing.T) {
	terms := NewTerminals(nil, nil, origins.Rule{})
	if !terms.serve() {
		t.Fatal("refused before the stop")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := terms.Wait(ctx); err == nil {
		t.Fatal("Wait returned with a socket still served")
	}
	if terms.serve() {
		t.Fatal("served after Wait")
	}
	terms.serving.Done()
	if err := terms.Wait(context.Background()); err != nil {
		t.Fatal(err)
	}
}

// pingPair is a socket core holds and its peer, over a test server. The peer answers a ping only
// while a test reads it.
func pingPair(t *testing.T) (core, peer *websocket.Conn) {
	t.Helper()
	held := make(chan *websocket.Conn, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		held <- c
		<-r.Context().Done()
	}))
	t.Cleanup(server.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	peer, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = peer.CloseNow() })
	core = <-held
	t.Cleanup(func() { _ = core.CloseNow() })
	return core, peer
}

func TestKeepAliveClosesASocketWhosePeerAnswersNoPing(t *testing.T) {
	t.Cleanup(SetTerminalPing(50 * time.Millisecond))
	core, _ := pingPair(t)
	done := make(chan struct{})
	go func() {
		defer close(done)
		// core's own read takes the pongs; the peer never reads, so none comes.
		_, _, _ = core.Read(context.Background())
	}()
	keepAlive(context.Background(), core)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("keepAlive left the socket open")
	}
}

func TestKeepAliveLeavesTheSocketToItsOwnerWhenItsContextEnds(t *testing.T) {
	t.Cleanup(SetTerminalPing(50 * time.Millisecond))
	core, peer := pingPair(t)
	read := make(chan error, 1)
	go func() {
		_, _, err := core.Read(context.Background())
		read <- err
	}()
	// The peer answers no ping: the context ends while a ping waits for its pong.
	ctx, cancel := context.WithTimeout(context.Background(), 75*time.Millisecond)
	defer cancel()
	keepAlive(ctx, core)
	go func() { _, _, _ = peer.Read(context.Background()) }()
	write, stop := context.WithTimeout(context.Background(), 5*time.Second)
	defer stop()
	if err := core.Write(write, websocket.MessageText, []byte(`{"type":"state","state":"closed"}`)); err != nil {
		t.Fatalf("the socket closed with keepAlive's context: %v", err)
	}
	select {
	case err := <-read:
		t.Fatalf("the socket closed with keepAlive's context: %v", err)
	default:
	}
}
