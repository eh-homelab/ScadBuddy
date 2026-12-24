package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/terminal"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

// TestMain is also fleetd itself: a shell's tmux pane runs this test binary as `fleetd shell`.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "shell" {
		os.Exit(realMain(os.Args[1:], os.Stdout, os.Stderr))
	}
	os.Exit(m.Run())
}

const (
	shellID   = "0a1b2c3d-4e5f-4789-abcd-ef0123456789"
	shellWait = 15 * time.Second
)

// shellCore is core for one shell: its control socket, its terminals' streams, and the recorder's
// two routes.
type shellCore struct {
	srv      *httptest.Server
	controls chan *websocket.Conn
	streams  chan *websocket.Conn

	mu     sync.Mutex
	text   string
	starts int
	end    map[string]any
	auth   string
}

func newShellCore(t *testing.T, command string, input bool) *shellCore {
	t.Helper()
	c := &shellCore{controls: make(chan *websocket.Conn, 4), streams: make(chan *websocket.Conn, 4)}
	const base = "/api/v1/internal/crud/fleet-rotator/machines/{machine}"
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+base+"/terminal-control", func(w http.ResponseWriter, r *http.Request) {
		if conn, err := websocket.Accept(w, r, nil); err == nil {
			c.controls <- conn
			_, _, _ = conn.Read(context.Background())
		}
	})
	mux.HandleFunc("GET "+base+"/terminals/{id}", func(w http.ResponseWriter, r *http.Request) {
		if conn, err := websocket.Accept(w, r, nil); err == nil {
			conn.SetReadLimit(1 << 20)
			c.streams <- conn
		}
	})
	mux.HandleFunc("POST "+base+"/shells/"+shellID+"/start", func(w http.ResponseWriter, r *http.Request) {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.starts++
		c.auth = r.Header.Get("Authorization")
		_ = json.NewEncoder(w).Encode(map[string]any{"command": command, "record_input": input})
	})
	mux.HandleFunc("POST "+base+"/shells/"+shellID+"/recording", func(w http.ResponseWriter, r *http.Request) {
		var p struct {
			Offset int
			Text   string
			End    map[string]any
		}
		_ = json.NewDecoder(r.Body).Decode(&p)
		c.mu.Lock()
		defer c.mu.Unlock()
		if p.Offset == len(c.text) {
			c.text += p.Text
		}
		if p.End != nil {
			c.end = p.End
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"bytes": len(c.text), "stop": false})
	})
	c.srv = httptest.NewServer(mux)
	t.Cleanup(c.srv.Close)
	return c
}

// recorded waits until the recording holds want and, with ended, its end.
func (c *shellCore) recorded(t *testing.T, want string, ended bool) string {
	t.Helper()
	deadline := time.Now().Add(shellWait)
	for {
		c.mu.Lock()
		text, end := c.text, c.end
		c.mu.Unlock()
		if strings.Contains(text, want) && (!ended || end != nil) {
			return text
		}
		if time.Now().After(deadline) {
			t.Fatalf("the recording never held %q: %s", want, text)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// typed is what the recording says was typed: the data of its "i" events.
func typed(t *testing.T, recording string) string {
	t.Helper()
	var out strings.Builder
	for line := range strings.Lines(recording) {
		var e []any
		if json.Unmarshal([]byte(line), &e) == nil && len(e) == 3 && e[1] == "i" {
			fmt.Fprint(&out, e[2])
		}
	}
	return out.String()
}

func within[T any](t *testing.T, ch <-chan T, what string) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(shellWait):
		t.Fatal("no " + what)
	}
	panic("unreachable")
}

// serveTerminals runs fleetd's live terminals as `fleetd run` does, until stop.
func serveTerminals(t *testing.T, c *shellCore, home string) (control *websocket.Conn, stop func()) {
	t.Helper()
	cfg := config{API: c.srv.URL + "/api/v1", TokenFile: filepath.Join(home, "token")}
	client, err := registry.New(cfg.API, cfg.TokenFile)
	if err != nil {
		t.Fatal(err)
	}
	m, err := readMachine()
	if err != nil {
		t.Skip("this computer has no machine id")
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		terminal.Run(ctx, terminal.Options{Dial: client.Dial, MachineID: m.ID, Tmux: tmux.Exec{},
			Rows: func() []discover.Row { return nil }, Home: home, ShellCommand: shellCommand(cfg)})
	}()
	stop = sync.OnceFunc(func() {
		cancel()
		<-done
	})
	t.Cleanup(stop)
	return within(t, c.controls, "control socket"), stop
}

func openShellTerminal(t *testing.T, c *shellCore, control *websocket.Conn, id string, start bool) *websocket.Conn {
	t.Helper()
	open := fmt.Sprintf(`{"type":"open","terminal_id":%q,"session_id":%q,"secret":"s","cols":90,"rows":20,"shell":{"start":%t}}`, id, shellID, start)
	if err := control.Write(t.Context(), websocket.MessageText, []byte(open)); err != nil {
		t.Fatal(err)
	}
	return within(t, c.streams, "stream")
}

// shown reads a terminal's stream until it showed want.
func shown(t *testing.T, conn *websocket.Conn, want string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), shellWait)
	defer cancel()
	var all bytes.Buffer
	for !strings.Contains(all.String(), want) {
		_, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("the terminal never showed %q (%v): %q", want, err, all.String())
		}
		all.Write(data)
	}
}

// A shell on a real tmux server: the terminal starts it, the person types, fleetd stops and starts
// again (a release), and the shell and its recording go on and end.
func TestAShellOutlivesFleetd(t *testing.T) {
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("no tmux")
	}
	home, sockets := t.TempDir(), t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("TMUX_TMPDIR", sockets)
	t.Setenv("TMUX", "")
	t.Setenv("SHELL", "/bin/sh")
	t.Setenv("FLEETD_TOKEN_FILE", "/not/this")
	if err := os.WriteFile(filepath.Join(home, "token"), []byte("the-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = exec.Command("tmux", "kill-server").Run() })

	c := newShellCore(t, "", true)
	control, stop := serveTerminals(t, c, home)
	first := openShellTerminal(t, c, control, "11111111-1111-4111-8111-111111111111", true)
	enter := func(conn *websocket.Conn, text string) {
		t.Helper()
		if err := conn.Write(t.Context(), websocket.MessageBinary, []byte(text)); err != nil {
			t.Fatal(err)
		}
	}
	shown(t, first, "\x1b")
	enter(first, "echo one-$((40+2)); env | grep FLEETD_ || echo clean\r")
	shown(t, first, "one-42")
	c.recorded(t, "clean", false)

	stop()
	control, _ = serveTerminals(t, c, home)
	second := openShellTerminal(t, c, control, "22222222-2222-4222-8222-222222222222", false)
	shown(t, second, "clean")
	enter(second, "echo two-$((40+3))\r")
	shown(t, second, "two-43")
	enter(second, "exit 5\r")
	recording := c.recorded(t, `"x", "5"`, true)

	// The pane is gone, so its terminal ends too.
	for {
		if _, _, err := second.Read(t.Context()); err != nil {
			if websocket.CloseStatus(err) != 4000 {
				t.Errorf("the terminal of a shell that ended closed with %v", err)
			}
			break
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.starts != 1 || c.auth != "Bearer the-token" || c.end["reason"] != "exited" || c.end["exit_code"] != 5.0 {
		t.Errorf("starts %d, auth %q, end %v", c.starts, c.auth, c.end)
	}
	if !strings.HasPrefix(recording, `{"version":3,`) || !strings.Contains(recording, "one-42") || !strings.Contains(recording, "two-43") {
		t.Errorf("recording %s", recording)
	}
	if got := typed(t, recording); !strings.Contains(got, "echo two-$((40+3))\rexit 5\r") {
		t.Errorf("typed %q", got)
	}

	// Opened again, there is nothing to show, and nothing starts.
	third := openShellTerminal(t, c, control, "33333333-3333-4333-8333-333333333333", false)
	_, _, err := third.Read(t.Context())
	if websocket.CloseStatus(err) != 4000 || !strings.Contains(err.Error(), "shell-ended") {
		t.Errorf("a shell that ended: %v", err)
	}
}
