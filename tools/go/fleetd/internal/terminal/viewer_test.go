package terminal

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

// server starts a tmux server of the test's own on a socket under t.TempDir and a session
// "work" with two windows. It kills only that server.
func server(t *testing.T) (tmux.Runner, tmux.Pane, string) {
	t.Helper()
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("no tmux")
	}
	sock := filepath.Join(t.TempDir(), "t.sock")
	t.Cleanup(func() { _ = exec.Command("tmux", "-S", sock, "kill-server").Run() })
	r := tmux.Exec{}
	ctx := context.Background()
	run := func(args ...string) string {
		t.Helper()
		out, err := r.Run(ctx, nil, append([]string{"-S", sock, "-f", "/dev/null"}, args...)...)
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(out))
	}
	run("new-session", "-d", "-s", "work", "-x", "80", "-y", "24", "cat")
	run("new-window", "-t", "work:", "cat")
	id := run("display-message", "-p", "-t", "work:^", "#{pane_id}")
	return r, tmux.Pane{Socket: sock, ID: id}, sock
}

func out(t *testing.T, r tmux.Runner, sock string, args ...string) string {
	t.Helper()
	b, err := r.Run(context.Background(), nil, append([]string{"-S", sock}, args...)...)
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(b))
}

func TestViewerName(t *testing.T) {
	got, err := ViewerName("0a1b2c3d-4e5f-6789-abcd-ef0123456789")
	if err != nil || got != "fleet-view-0a1b2c3d4e5f" {
		t.Fatal(got, err)
	}
}

func TestViewerNameRefusesWhatIsNotALowerCaseUUID(t *testing.T) {
	for _, id := range []string{
		"", "short", "0a1b2c3d-4e5f-6789-abcd-ef0123456789;", "0a1b2c3d-4e5f-6789-abcd-ef01234567;9",
		"0a1b2c3d-4e5f-6789-abcd-ef012345678:", "0a1b2c3d.4e5f-6789-abcd-ef0123456789",
		"0A1B2C3D-4E5F-6789-ABCD-EF0123456789", "0a1b2c3d4e5f6789abcdef0123456789",
	} {
		if _, err := ViewerName(id); err == nil {
			t.Errorf("accepted %q", id)
		}
	}
}

func viewerName(t *testing.T) string {
	t.Helper()
	n, err := ViewerName("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func TestViewerHoldsOnlyTheWindow(t *testing.T) {
	r, p, sock := server(t)
	name := viewerName(t)
	if err := MakeViewer(context.Background(), r, p, name, 100, 30); err != nil {
		t.Fatal(err)
	}
	want := out(t, r, sock, "display-message", "-p", "-t", p.ID, "#{window_id}")
	if got := out(t, r, sock, "list-windows", "-t", "="+name, "-F", "#{window_id}"); got != want {
		t.Fatalf("viewer windows %q, want %q", got, want)
	}
}

func TestViewerOptions(t *testing.T) {
	r, p, sock := server(t)
	name := viewerName(t)
	if err := MakeViewer(context.Background(), r, p, name, 100, 30); err != nil {
		t.Fatal(err)
	}
	opts := out(t, r, sock, "show-options", "-t", "="+name+":")
	for _, w := range []string{"prefix None", "prefix2 None", "mouse on", "key-table fleet-view-keys-C-b"} {
		if !strings.Contains(opts, w) {
			t.Fatalf("missing %q in %q", w, opts)
		}
	}
	if got := out(t, r, sock, "show-options", "-A", "-t", "work", "prefix"); !strings.HasSuffix(got, " C-b") {
		t.Fatalf("work prefix %q", got)
	}
}

func TestViewerEndsWithWindow(t *testing.T) {
	r, p, sock := server(t)
	name := viewerName(t)
	if err := MakeViewer(context.Background(), r, p, name, 100, 30); err != nil {
		t.Fatal(err)
	}
	win := out(t, r, sock, "display-message", "-p", "-t", p.ID, "#{window_id}")
	out(t, r, sock, "kill-window", "-t", win)
	deadline := time.Now().Add(3 * time.Second)
	for {
		_, err := r.Run(context.Background(), nil, "-S", sock, "has-session", "-t", "="+name)
		if err != nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("viewer session still exists")
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestKillLeftovers(t *testing.T) {
	r, p, sock := server(t)
	ctx := context.Background()
	for _, n := range []string{"fleet-view-one", "fleet-view-two"} {
		out(t, r, sock, "new-session", "-d", "-s", n, "cat")
	}
	out(t, r, sock, "new-session", "-d", "-s", "mine", "cat")
	if err := KillLeftovers(ctx, r, p.Socket); err != nil {
		t.Fatal(err)
	}
	got := out(t, r, sock, "list-sessions", "-F", "#{session_name}")
	if strings.Contains(got, "fleet-view") || !strings.Contains(got, "mine") || !strings.Contains(got, "work") {
		t.Fatalf("sessions left: %q", got)
	}
}

// stubborn is a tmux with viewer sessions and one of a person's, which fails to end those in fails.
type stubborn struct {
	fails  []string
	killed []string
}

func (s *stubborn) Run(_ context.Context, _ []byte, args ...string) ([]byte, error) {
	switch args[2] {
	case "list-sessions":
		return []byte("fleet-view-one\nmine\nfleet-view-two\nfleet-view-three\n"), nil
	case "kill-session":
		name := strings.TrimPrefix(args[4], "=")
		if slices.Contains(s.fails, name) {
			return nil, errors.New("no answer for " + name)
		}
		s.killed = append(s.killed, name)
	}
	return nil, nil
}

// A viewer that does not end leaves no other one behind, and each failure is told.
func TestKillLeftoversGoesOnAfterAFailure(t *testing.T) {
	r := &stubborn{fails: []string{"fleet-view-one", "fleet-view-three"}}
	err := KillLeftovers(t.Context(), r, "/tmp/fake-tmux.sock")
	if !slices.Equal(r.killed, []string{"fleet-view-two"}) {
		t.Errorf("killed %q", r.killed)
	}
	for _, name := range r.fails {
		if err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("the failure of %s is not in %v", name, err)
		}
	}
}

func TestKillViewer(t *testing.T) {
	r, p, sock := server(t)
	name := viewerName(t)
	if err := MakeViewer(context.Background(), r, p, name, 100, 30); err != nil {
		t.Fatal(err)
	}
	if err := KillViewer(context.Background(), r, sock, name); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Run(context.Background(), nil, "-S", sock, "has-session", "-t", "="+name); err == nil {
		t.Fatal("viewer still exists")
	}
	if err := KillViewer(context.Background(), r, sock, name); err != nil {
		t.Fatalf("a second kill must not fail: %v", err)
	}
}

func TestHistoryHasEscapes(t *testing.T) {
	r, p, sock := server(t)
	out(t, r, sock, "respawn-pane", "-k", "-t", p.ID, `printf '\033[31mred\033[0m\n'; sleep 30`)
	deadline := time.Now().Add(3 * time.Second)
	for {
		b, err := History(context.Background(), r, p, 100)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(b), "\x1b[") {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("no escape in %q", b)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestAttachSetsDestroyUnattached(t *testing.T) {
	r, p, sock := server(t)
	name := viewerName(t)
	if err := MakeViewer(context.Background(), r, p, name, 100, 30); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("tmux", append([]string{"-C"}, AttachArgs(sock, name, true)...)...)
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	t.Cleanup(func() { _ = in.Close(); _ = cmd.Process.Kill(); <-done })
	deadline := time.Now().Add(3 * time.Second)
	for !strings.Contains(out(t, r, sock, "show-options", "-t", "="+name+":"), "destroy-unattached on") {
		if time.Now().After(deadline) {
			t.Fatal("option not set")
		}
		time.Sleep(50 * time.Millisecond)
	}
	_ = in.Close()
	for {
		if _, err := r.Run(context.Background(), nil, "-S", sock, "has-session", "-t", "="+name); err != nil {
			return
		}
		if time.Now().After(deadline.Add(3 * time.Second)) {
			t.Fatal("viewer outlived its client")
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// version is a tmux that answers -V with said, or with err.
type version struct {
	said string
	err  error
}

func (v version) Run(_ context.Context, _ []byte, args ...string) ([]byte, error) {
	if !slices.Equal(args, []string{"-V"}) {
		return nil, fmt.Errorf("ran tmux %v", args)
	}
	return []byte(v.said), v.err
}

func TestWhichTmuxTakesFeatures(t *testing.T) {
	for _, tc := range []struct {
		tmux version
		want bool
	}{
		{version{said: "tmux 1.8\n"}, false},
		{version{said: "tmux 2.9a\n"}, false},
		{version{said: "tmux 3.1c\n"}, false},
		{version{said: "tmux 3.2\n"}, true},
		{version{said: "tmux 3.2a\n"}, true},
		{version{said: "tmux 3.10\n"}, true},
		{version{said: "tmux next-3.5\n"}, true},
		{version{said: "tmux 4.0\n"}, true},
		{version{said: "tmux master\n"}, true},
		{version{err: errors.New("exit status 1")}, false},
	} {
		if got := takesFeatures(t.Context(), tc.tmux); got != tc.want {
			t.Errorf("%q, %v: %v, want %v", tc.tmux.said, tc.tmux.err, got, tc.want)
		}
	}
}

// A tmux from before -T refuses a command line that has it, and the terminal would not open.
func TestAnOlderTmuxAttachesWithoutTheFlag(t *testing.T) {
	r, p, sock := server(t)
	name := viewerName(t)
	if err := MakeViewer(t.Context(), r, p, name, 80, 24); err != nil {
		t.Fatal(err)
	}
	installed, err := exec.LookPath("tmux")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	script := `#!/bin/sh
[ "$1" = -V ] && { echo "tmux 3.1c"; exit; }
for a; do [ "$a" = -T ] && { echo "tmux: invalid option -- 'T'" >&2; exit 1; }; done
exec ` + tmux.Quote(installed) + ` "$@"
`
	if err := os.WriteFile(filepath.Join(bin, "tmux"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	term, err := AttachTmux(t.Context(), sock, name, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer term.Close()
	go func() { _, _ = io.Copy(io.Discard, term) }()
	for deadline := time.Now().Add(wait); out(t, r, sock, "list-clients", "-F", "#{client_session}") != name; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("no client attached")
		}
	}
}
