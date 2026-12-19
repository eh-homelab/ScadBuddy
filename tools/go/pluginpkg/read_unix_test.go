//go:build unix

package pluginpkg

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// readRegular decides on the open handle, not on the name: it opens a FIFO without
// blocking (O_NONBLOCK) and refuses it after Fstat. No earlier check of the name stands
// in front of it, so this test calls it directly on a FIFO.
func TestReadRegularChecksTheHandle(t *testing.T) {
	dir := t.TempDir()
	fifo := filepath.Join(dir, "pipe")
	if err := mkfifo(fifo); err != nil {
		t.Skipf("no FIFO here: %v", err)
	}
	var kind readKind
	within(t, "readRegular on a FIFO", func() { _, kind, _ = readRegular(fifo) })
	if kind != readNotRegular {
		t.Fatalf("FIFO: kind %v", kind)
	}

	big := filepath.Join(dir, "big")
	if err := os.WriteFile(big, []byte(strings.Repeat("x", MaxFileBytes+1)), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, kind, _ := readRegular(big); kind != readTooLarge {
		t.Fatalf("big: kind %v", kind)
	}

	link := filepath.Join(dir, "link")
	small := filepath.Join(dir, "small")
	if err := os.WriteFile(small, []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(small, link); err != nil {
		t.Fatal(err)
	}
	// A link swapped in for a resolved path is not followed (O_NOFOLLOW).
	if _, kind, _ := readRegular(link); kind == readOK {
		t.Fatal("a symbolic link was followed")
	}
	if data, kind, err := readRegular(small); kind != readOK || err != nil || string(data) != "ok" {
		t.Fatalf("small: %q %v %v", data, kind, err)
	}
}

// A Markdown file Vet cannot read is an error of Vet's, not a Finding.
func TestVetErrsOnAMarkdownFileItCannotRead(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads a file of mode 000")
	}
	root := writeTree(t, map[string]string{
		".claude-plugin/plugin.json": `{"name":"unreadable"}`,
		"README.md":                  "# Unreadable\n",
	})
	md := filepath.Join(root, "README.md")
	if err := os.Chmod(md, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(md, 0o644) })
	if r, err := Vet(root, Options{Checks: DefaultChecks()}); err == nil {
		t.Fatalf("got no error and %d findings", len(r.Findings))
	}
}

// readRegularMode answers the mode of the handle it read, which ReadFiles records as a
// file's executable bit (#10730, #10825).
func TestReadRegularModeAnswersTheHandlesMode(t *testing.T) {
	dir := t.TempDir()
	for _, perm := range []os.FileMode{0o755, 0o644} {
		p := filepath.Join(dir, perm.String())
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(p, perm); err != nil {
			t.Fatal(err)
		}
		data, mode, kind, err := readRegularMode(p)
		if kind != readOK || err != nil || string(data) != "#!/bin/sh\n" {
			t.Fatalf("%v: kind %v, err %v, data %q", perm, kind, err, data)
		}
		if mode.Perm() != perm {
			t.Fatalf("mode %v, want %v", mode.Perm(), perm)
		}
	}
}
