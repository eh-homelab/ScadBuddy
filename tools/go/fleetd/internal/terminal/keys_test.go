package terminal

import (
	"bytes"
	"context"
	"encoding/base64"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

// client is a tmux client attached to a viewer in a PTY, as a browser's is.
type client struct {
	t    *testing.T
	pty  PTY
	r    tmux.Runner
	p    tmux.Pane
	mu   sync.Mutex
	seen bytes.Buffer
}

// attach makes a viewer of p, 80 by 24, and attaches a client to it.
func attach(t *testing.T, r tmux.Runner, p tmux.Pane) *client {
	t.Helper()
	return attachTo(t, r, p, MakeViewer)
}

func attachTo(t *testing.T, r tmux.Runner, p tmux.Pane, view func(context.Context, tmux.Runner, tmux.Pane, string, int, int) error) *client {
	t.Helper()
	name := viewerName(t)
	if err := view(t.Context(), r, p, name, 80, 24); err != nil {
		t.Fatal(err)
	}
	pty, err := AttachTmux(t.Context(), p.Socket, name, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	c := &client{t: t, pty: pty, r: r, p: p}
	t.Cleanup(func() { _ = pty.Close() })
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := pty.Read(buf)
			c.mu.Lock()
			c.seen.Write(buf[:n])
			c.mu.Unlock()
			if err != nil {
				return
			}
		}
	}()
	c.until("the client is attached", func() bool { return c.ask("list-clients", "-F", "#{session_name}") == name })
	return c
}

func (c *client) ask(args ...string) string { return out(c.t, c.r, c.p.Socket, args...) }

func (c *client) pane(format string) string {
	return c.ask("display-message", "-p", "-t", c.p.ID, format)
}

func (c *client) shown() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.seen.String()
}

func (c *client) press(keys string) {
	c.t.Helper()
	if _, err := c.pty.Write([]byte(keys)); err != nil {
		c.t.Fatal(err)
	}
}

func (c *client) until(what string, ok func() bool) {
	c.t.Helper()
	for deadline := time.Now().Add(10 * time.Second); !ok(); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			c.t.Fatalf("waited 10 s: %s; the client saw %q", what, c.shown())
		}
	}
}

func TestPrefixKeysWorkOnPanes(t *testing.T) {
	r, p, _ := server(t)
	c := attach(t, r, p)
	c.press("\x02%")
	c.until("the window has two panes", func() bool { return c.pane("#{window_panes}") == "2" })
	c.press("\x02\x1b[D")
	c.until("the first pane is active again", func() bool { return c.pane("#{pane_active}") == "1" })
	c.press("\x02z")
	c.until("the pane is zoomed", func() bool { return c.pane("#{window_zoomed_flag}") == "1" })
}

// A slow connection delivers keys a person pressed one by one in one write (#11605).
func TestKeysThatArriveTogetherAreStillKeys(t *testing.T) {
	r, p, _ := server(t)
	c := attach(t, r, p)
	c.press("a\x02%")
	c.until("the window has two panes", func() bool { return c.pane("#{window_panes}") == "2" })
}

// A browser's paste comes in brackets, and none of it is a key.
func TestAPasteHoldsNoKeys(t *testing.T) {
	r, p, sock := server(t)
	out(t, r, sock, "respawn-pane", "-k", "-t", p.ID, "cat -v")
	c := attach(t, r, p)
	c.press("\x1b[200~a\x02%b\x1b[201~")
	c.until("the program got the paste", func() bool { return strings.Contains(c.ask("capture-pane", "-p", "-t", p.ID), "a^B%b") })
	if n := c.pane("#{window_panes}"); n != "1" {
		t.Errorf("%s panes, want 1", n)
	}
}

// A second pane of a recorded shell would be neither recorded nor stopped, and one that a key ends
// would end with no stop. The tables hold for a tmux server that an older fleetd bound them on, too.
func TestARecordedShellHasOnePane(t *testing.T) {
	for _, key := range []string{"%", `"`, "c", "x"} {
		t.Run(key, func(t *testing.T) {
			r, p, sock := server(t)
			out(t, r, sock, "bind-key", "-T", "fleet-view-shell-keys-C-b-prefix", "x", "confirm-before", "-p", "kill-pane #P? (y/n)", "kill-pane")
			c := attachTo(t, r, p, MakeShellViewer)
			c.press("\x02" + key)
			c.until("the message shows", func() bool { return strings.Contains(c.shown(), otherShellKey) })
			if n := c.pane("#{window_panes}"); n != "1" {
				t.Errorf("%s panes, want 1", n)
			}
			c.press("\x02[")
			c.until("copy mode is on", func() bool { return c.pane("#{pane_in_mode}") == "1" })
		})
	}
}

func TestPrefixTwiceReachesTheProgram(t *testing.T) {
	r, p, sock := server(t)
	out(t, r, sock, "respawn-pane", "-k", "-t", p.ID, "cat -v")
	c := attach(t, r, p)
	c.press("a\x02\x02b")
	c.until("the program got one Ctrl+B", func() bool { return strings.Contains(c.ask("capture-pane", "-p", "-t", p.ID), "a^Bb") })
}

// The keys that would leave the window do nothing but say so.
func TestPrefixCannotLeaveTheWindow(t *testing.T) {
	for _, key := range []string{"c", "n", "s", "w", ":", ")", "!", "d", "1"} {
		t.Run(key, func(t *testing.T) {
			r, p, _ := server(t)
			c := attach(t, r, p)
			sessions, windows := c.ask("list-sessions", "-F", "#{session_name}"), c.ask("list-windows", "-a", "-F", "#{session_name} #{window_id}")
			c.press("\x02" + key)
			c.until("the message shows", func() bool { return strings.Contains(c.shown(), otherKey) })
			if got := c.ask("list-sessions", "-F", "#{session_name}"); got != sessions {
				t.Errorf("sessions %q, want %q", got, sessions)
			}
			if got := c.ask("list-windows", "-a", "-F", "#{session_name} #{window_id}"); got != windows {
				t.Errorf("windows %q, want %q", got, windows)
			}
			if got := c.ask("list-clients", "-F", "#{session_name}"); got != viewerName(t) {
				t.Errorf("the client is on %q", got)
			}
		})
	}
}

// sgr is one mouse event as xterm.js reports it (SGR 1006), final M for a press or m for a release.
func sgr(button, x, y string, final string) string {
	return "\x1b[<" + button + ";" + x + ";" + y + final
}

func TestWheelScrollsAndTypingLeavesCopyMode(t *testing.T) {
	r, p, sock := server(t)
	out(t, r, sock, "respawn-pane", "-k", "-t", p.ID, "seq 1 200; cat")
	c := attach(t, r, p)
	c.until("the pane has history", func() bool { return c.pane("#{history_size}") != "0" })
	c.press(sgr("64", "5", "5", "M"))
	c.until("the pane is in copy mode", func() bool { return c.pane("#{pane_in_mode}") == "1" })
	if err := tmux.Submit(t.Context(), r, p, "typed"); err != nil {
		t.Fatal(err)
	}
	c.until("the text is typed", func() bool { return strings.Contains(c.ask("capture-pane", "-p", "-t", p.ID), "typed") })
}

func TestDragCopiesToTheBrowser(t *testing.T) {
	r, p, sock := server(t)
	out(t, r, sock, "respawn-pane", "-k", "-t", p.ID, "echo hello world; cat")
	c := attach(t, r, p)
	c.until("the text shows", func() bool { return strings.Contains(c.shown(), "hello world") })
	c.press(sgr("0", "1", "1", "M") + sgr("32", "3", "1", "M"))
	c.until("the drag selects", func() bool { return c.pane("#{selection_present}") == "1" })
	c.press(sgr("32", "5", "1", "M") + sgr("0", "5", "1", "m"))
	// OSC 52: the terminal's clipboard, base64.
	c.until("the client got the selection", func() bool {
		_, after, ok := strings.Cut(c.shown(), "\x1b]52;")
		if !ok {
			return false
		}
		_, after, _ = strings.Cut(after, ";")
		text, _, ok := strings.Cut(after, "\a")
		b, err := base64.StdEncoding.DecodeString(text)
		return ok && err == nil && strings.HasPrefix("hello world", string(b)) && len(b) >= 4
	})
}

// xterm.js opens the link of an OSC 8, whose address is not in the text (#11806).
func TestAProgramsLinksReachTheBrowser(t *testing.T) {
	r, p, sock := server(t)
	out(t, r, sock, "respawn-pane", "-k", "-t", p.ID, `printf '\033]8;;https://example.com/pr\033\\the change\033]8;;\033\\'; cat`)
	c := attach(t, r, p)
	c.until("the client got the link", func() bool {
		_, after, ok := strings.Cut(c.shown(), ";https://example.com/pr\x1b\\")
		return ok && strings.Contains(after, "the change\x1b]8;;")
	})
}

func TestCtrlCInterruptsAndLeavesTheShell(t *testing.T) {
	r, p, sock := server(t)
	out(t, r, sock, "respawn-pane", "-k", "-t", p.ID, "sh")
	c := attachTo(t, r, p, MakeShellViewer)
	c.press("sleep 1000\r")
	c.until("sleep runs", func() bool { return c.pane("#{pane_current_command}") == "sleep" })
	c.press("\x03")
	c.until("sleep ended", func() bool { return c.pane("#{pane_current_command}") != "sleep" })
}

func TestViewerTakesThePersonsPrefix(t *testing.T) {
	r, p, sock := server(t)
	out(t, r, sock, "set-option", "-g", "prefix", "C-a")
	mine := out(t, r, sock, "list-keys", "-T", "root") + out(t, r, sock, "list-keys", "-T", "prefix")
	c := attach(t, r, p)
	c.press("\x01%")
	c.until("the window has two panes", func() bool { return c.pane("#{window_panes}") == "2" })
	if got := out(t, r, sock, "list-keys", "-T", "root") + out(t, r, sock, "list-keys", "-T", "prefix"); got != mine {
		t.Error("the person's own key tables changed")
	}
}

func TestViewerHasAPrefixWhenTheSessionHasNone(t *testing.T) {
	r, p, sock := server(t)
	out(t, r, sock, "set-option", "-g", "prefix", "None")
	c := attach(t, r, p)
	c.press("\x02%")
	c.until("the window has two panes", func() bool { return c.pane("#{window_panes}") == "2" })
}
