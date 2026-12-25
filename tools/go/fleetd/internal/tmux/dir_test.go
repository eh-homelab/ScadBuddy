package tmux

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// A folder's name is only a name: tmux expands formats in new-session's -c.
func TestAFoldersNameRunsNoCommand(t *testing.T) {
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("no tmux")
	}
	root, err := os.MkdirTemp("/tmp", "td") // A socket's path has a short limit.
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range map[string]string{"TMUX_TMPDIR": root, "INVOCATION_ID": "", "SHELL": "/bin/sh"} {
		t.Setenv(k, v)
	}
	t.Setenv("TMUX", "")
	os.Unsetenv("TMUX")
	t.Cleanup(func() {
		_ = exec.Command("tmux", "kill-server").Run()
		_ = os.RemoveAll(root)
	})
	dir := filepath.Join(root, "a#(touch hit)#{session_name}")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := OpenShell(context.Background(), Exec{}, "one", dir, nil); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("tmux", "list-panes", "-t", "one", "-F", "#{pane_pid}").Output()
	if err != nil {
		t.Fatal(err)
	}
	if got, err := os.Readlink("/proc/" + strings.TrimSpace(string(out)) + "/cwd"); got != dir {
		t.Fatalf("the shell is in %q, want %q (%v)", got, dir, err)
	}
}
