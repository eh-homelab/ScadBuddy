package terminal

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

const testShell = "0a1b2c3d-4e5f-6789-abcd-ef0123456789"

// shellTmux is a tmux that has the shell's session once new-session ran, unless it ends at once.
type shellTmux struct {
	there, endsAtOnce bool
	fail              error
	made              []string
}

func (s *shellTmux) Run(_ context.Context, _ []byte, args ...string) ([]byte, error) {
	switch args[0] {
	case "new-session":
		s.made, s.there = args, !s.endsAtOnce
		return nil, s.fail
	case "display-message":
		if s.fail != nil {
			return nil, s.fail
		}
		if s.there {
			return []byte("/tmp/tmux-1000/default %7\n"), nil
		}
		// tmux 3.4 exits 0 for a session that is not there.
		return []byte("/tmp/tmux-1000/default \n"), nil
	}
	return nil, nil
}

func TestShellNameRefusesWhatIsNotALowerCaseUUID(t *testing.T) {
	if got, err := ShellName(testShell); err != nil || got != "fleet-shell-0a1b2c3d4e5f" {
		t.Error(got, err)
	}
	for _, id := range []string{"", "short", strings.ToUpper(testShell), testShell + ";"} {
		if got, err := ShellName(id); err == nil {
			t.Errorf("%q gave %q", id, got)
		}
	}
}

func TestShellPaneStartsTheShellOnce(t *testing.T) {
	home := t.TempDir()
	repo := filepath.Join(home, "repo")
	hash := filepath.Join(home, "a#{session_name}")
	for _, d := range []string{repo, hash} {
		if err := os.Mkdir(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	command := func(id string) []string { return []string{"/bin/fleetd", "shell", id} }
	for _, tc := range []struct {
		name   string
		tmux   *shellTmux
		id     string
		frame  shellFrame
		off    bool
		reason string
		made   bool
	}{
		{name: "starts in the home directory", tmux: &shellTmux{}, frame: shellFrame{Start: true}, made: true},
		{name: "starts in a directory under it", tmux: &shellTmux{}, frame: shellFrame{Start: true, Dir: repo}, made: true},
		{name: "is there already", tmux: &shellTmux{there: true}, frame: shellFrame{Start: true}},
		{name: "ended before", tmux: &shellTmux{}, reason: "shell-ended"},
		{name: "ends at once", tmux: &shellTmux{endsAtOnce: true}, frame: shellFrame{Start: true}, reason: "shell-ended", made: true},
		{name: "in a directory named as a tmux format", tmux: &shellTmux{}, frame: shellFrame{Start: true, Dir: hash}, made: true},
		{name: "outside the home directory", tmux: &shellTmux{}, frame: shellFrame{Start: true, Dir: "/etc"}, reason: "outside-home"},
		{name: "no tmux", tmux: &shellTmux{fail: tmux.ErrNoTmux}, frame: shellFrame{Start: true}, reason: "no-tmux"},
		{name: "a bad id", tmux: &shellTmux{}, id: "x;y", frame: shellFrame{Start: true}, reason: "tmux-failed"},
		{name: "a fleetd that records none", tmux: &shellTmux{}, frame: shellFrame{Start: true}, off: true, reason: "tmux-failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := &runner{o: Options{Tmux: tc.tmux, Home: home, ShellCommand: command}}
			if tc.off {
				r.o.ShellCommand = nil
			}
			id := tc.id
			if id == "" {
				id = testShell
			}
			pane, reason := r.shellPane(t.Context(), id, tc.frame, 90, 20)
			if reason != tc.reason || (reason == "" && pane != tmux.Pane{Socket: "/tmp/tmux-1000/default", ID: "%7"}) {
				t.Errorf("pane %v, reason %q", pane, reason)
			}
			if (tc.tmux.made != nil) != tc.made {
				t.Fatalf("made %v", tc.tmux.made)
			}
			if tc.made {
				dir := tc.frame.Dir
				if dir == "" {
					dir = home
				}
				want := []string{"new-session", "-d", "-s", "fleet-shell-0a1b2c3d4e5f", "-x", "90", "-y", "20", "-c", strings.ReplaceAll(dir, "#", "##"), "--", "/bin/fleetd", "shell", testShell}
				if !slices.Equal(tc.tmux.made, want) {
					t.Errorf("made %q, want %q", tc.tmux.made, want)
				}
			}
		})
	}
}
