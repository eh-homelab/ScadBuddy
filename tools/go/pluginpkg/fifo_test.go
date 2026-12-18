//go:build unix

package pluginpkg

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func mkfifo(path string) error { return syscall.Mkfifo(path, 0o644) }

// within fails the test when f does not return before the deadline: opening a FIFO for
// reading blocks until something writes to it.
func within(t *testing.T, what string, f func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		f()
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("%s did not return: it opened a FIFO", what)
	}
}

// A FIFO at a path Vet or ReadPackage reads (a skill's SKILL.md, hooks/hooks.json) is
// reported and never opened.
func TestAFIFOAtAReadPathIsNotOpened(t *testing.T) {
	root := writeTree(t, map[string]string{".claude-plugin/plugin.json": `{"name":"fifos"}`})
	for _, p := range []string{"skills/a/SKILL.md", "hooks/hooks.json"} {
		abs := filepath.Join(root, filepath.FromSlash(p))
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := mkfifo(abs); err != nil {
			t.Skipf("no FIFO here: %v", err)
		}
	}
	var r *Result
	within(t, "Vet", func() {
		var err error
		if r, err = Vet(root, Options{}); err != nil {
			t.Error(err)
		}
	})
	if r == nil {
		return
	}
	var paths []string
	for _, f := range findingsOf(r, CheckSpecialFile) {
		paths = append(paths, f.Path)
	}
	if len(paths) != 2 || paths[0] != "hooks/hooks.json" || paths[1] != "skills/a/SKILL.md" {
		t.Fatalf("special-file findings %q; all %+v", paths, r.Findings)
	}
	within(t, "ReadPackage", func() {
		if _, err := ReadPackage(root, ""); err != nil {
			t.Error(err)
		}
	})
}
