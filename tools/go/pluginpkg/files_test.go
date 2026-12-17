package pluginpkg

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// The repository's fixtures: this module's tests read them, and so do the agent's
// (agent/test/pluginPackageParity.test.ts, hostedPluginHashVectors.test.ts) and the
// backend's (backend/tests/hosted_plugins/test_hash_vectors.py).
var fixtures = filepath.Join("..", "..", "..", "test-fixtures", "plugin-package")

// The content hash is hash.ts's, byte for byte: the golden value of the shared fixture
// tree is what hashTree computes for it.
func TestContentHashOfTheFixtureIsTheGolden(t *testing.T) {
	golden, err := os.ReadFile(filepath.Join(fixtures, "content-hash.txt"))
	if err != nil {
		t.Fatal(err)
	}
	hash, files, err := ContentHash(filepath.Join(fixtures, "hash"))
	if err != nil {
		t.Fatal(err)
	}
	if want := strings.TrimSpace(string(golden)); hash != want {
		t.Fatalf("hash %s, golden %s", hash, want)
	}
	var exec []string
	for _, f := range files {
		if f.Executable {
			exec = append(exec, f.Path)
		}
	}
	if !slices.Equal(exec, []string{"skills/hello/scripts/run.sh"}) {
		t.Fatalf("executable files %v", exec)
	}
}

// The agent's hosted plugin vectors: each tree hashed by hashTree, its file list in
// JavaScript's order (UTF-16 code units, not code points).
func TestHostedPluginHashVectors(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "agent", "test", "fixtures", "hosted-plugin-hash-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var vectors struct {
		Cases []struct {
			Name  string
			Files []struct {
				Path       string
				Text       string
				Executable bool
			}
			Hash     string
			FileList json.RawMessage `json:"file_list"`
		}
	}
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	if len(vectors.Cases) == 0 {
		t.Fatal("no vectors")
	}
	for _, c := range vectors.Cases {
		t.Run(c.Name, func(t *testing.T) {
			root := t.TempDir()
			for _, f := range c.Files {
				abs := filepath.Join(root, filepath.FromSlash(f.Path))
				if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
					t.Fatal(err)
				}
				mode := os.FileMode(0o644)
				if f.Executable {
					mode = 0o755
				}
				if err := os.WriteFile(abs, []byte(f.Text), mode); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(abs, mode); err != nil {
					t.Fatal(err)
				}
			}
			hash, files, err := ContentHash(root)
			if err != nil {
				t.Fatal(err)
			}
			if hash != c.Hash {
				t.Errorf("hash %s, want %s", hash, c.Hash)
			}
			// The vector's file list, its keys in its own order.
			v, err := parseJSON(c.FileList)
			if err != nil {
				t.Fatal(err)
			}
			want := v.(*object)
			var paths []string
			for _, f := range files {
				paths = append(paths, f.Path)
				e := want.values[f.Path].(*object)
				if e.values["sha256"] != f.SHA256 || e.values["executable"] != f.Executable || string(e.values["size"].(json.Number)) != jsNumber(float64(f.Size)) {
					t.Errorf("%s: %+v, want %+v", f.Path, f, e.values)
				}
			}
			if !slices.Equal(paths, want.keys) {
				t.Errorf("order %q, want %q", paths, want.keys)
			}
		})
	}
}

func TestReadFilesRefusesLinksAndCaps(t *testing.T) {
	var ce *ContentError
	root := writeTree(t, map[string]string{"a.md": "a"})
	symlink(t, "a.md", filepath.Join(root, "b.md"))
	if _, err := ReadFiles(root); !errors.As(err, &ce) || ce.Msg != "b.md is a symbolic link; a package holds regular files only" {
		t.Fatalf("link: %v", err)
	}

	many := map[string]string{}
	for i := range MaxFiles + 1 {
		many[filepath.Join("d", strings.Repeat("x", 1+i%7)+string(rune('a'+i%26))+jsNumber(float64(i)))] = ""
	}
	if _, err := ReadFiles(writeTree(t, many)); !errors.As(err, &ce) || ce.Msg != "the package has more than 2000 files" {
		t.Fatalf("files: %v", err)
	}
	if _, err := ReadFiles(writeTree(t, map[string]string{"big": strings.Repeat("x", MaxFileBytes+1)})); !errors.As(err, &ce) || ce.Msg != "big is larger than 5242880 bytes" {
		t.Fatalf("file bytes: %v", err)
	}
	total := map[string]string{}
	for _, n := range []string{"a", "b", "c", "d", "e"} {
		total[n] = strings.Repeat("x", MaxTotalBytes/5+1)
	}
	if _, err := ReadFiles(writeTree(t, total)); !errors.As(err, &ce) || ce.Msg != "the package is larger than 20971520 bytes" {
		t.Fatalf("total bytes: %v", err)
	}
}

func TestEntryPath(t *testing.T) {
	for raw, want := range map[string]string{"a/b": "a/b", "./a//b/": "a/b", "": "", ".": ""} {
		if got, err := EntryPath(raw); err != nil || got != want {
			t.Errorf("%q: %q %v", raw, got, err)
		}
	}
	for raw, msg := range map[string]string{
		"a\x00b": `"a\u0000b": a path holds a NUL`,
		`a\b`:    `a\b: a path holds a backslash`,
		"/a":     "/a: an absolute path",
		"C:x":    "C:x: an absolute path",
		"a/../b": `a/../b: a path that leaves the archive ("..")`,
	} {
		var pe *PathError
		if _, err := EntryPath(raw); !errors.As(err, &pe) || pe.Msg != msg {
			t.Errorf("%q: %v, want %s", raw, err, msg)
		}
	}
}

func TestDiffFiles(t *testing.T) {
	before := []File{{Path: "a", SHA256: "1"}, {Path: "b", SHA256: "2"}, {Path: "c", SHA256: "3"}}
	after := []File{{Path: "c", SHA256: "3", Executable: true}, {Path: "a", SHA256: "1"}, {Path: "d", SHA256: "4"}}
	d := DiffFiles(before, after)
	if !slices.Equal(d.Added, []string{"d"}) || !slices.Equal(d.Removed, []string{"b"}) || !slices.Equal(d.Changed, []string{"c"}) {
		t.Fatalf("%+v", d)
	}
}

func TestPluginRoot(t *testing.T) {
	top := writeTree(t, map[string]string{"package/.claude-plugin/plugin.json": "{}"})
	if got, err := PluginRoot(top); err != nil || got != "package" {
		t.Fatalf("%q %v", got, err)
	}
	if got, err := PluginRoot(filepath.Join(top, "package")); err != nil || got != "" {
		t.Fatalf("%q %v", got, err)
	}
}

// A Markdown file over MaxFileBytes is a finding, as hash.ts refuses it, and Vet and
// ReadPackage do not read it.
func TestATooLargeMarkdownFileIsNotRead(t *testing.T) {
	big := "---\nname: big\nhooks: {}\n---\n" + strings.Repeat("x", MaxFileBytes)
	root := writeTree(t, map[string]string{
		".claude-plugin/plugin.json": `{"name":"big"}`,
		"skills/big/SKILL.md":        big,
	})
	r := vet(t, root, DefaultChecks())
	got := findingsOf(r, CheckFileTooLarge)
	want := []Finding{{Check: CheckFileTooLarge, Fatal: true, Path: "skills/big/SKILL.md", Message: "skills/big/SKILL.md is larger than 5242880 bytes"}}
	if !slices.Equal(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	if f := findingsOf(r, CheckFrontmatterKey); len(f) != 0 {
		t.Fatalf("the large file was read: %+v", f)
	}
	if f := findingsOf(vet(t, root, DefaultChecks().Off(CheckFileTooLarge)), CheckFileTooLarge); len(f) != 0 {
		t.Fatalf("off: %+v", f)
	}
	p, err := ReadPackage(root, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Skills) != 1 || p.Skills[0].DeclaredName != "" {
		t.Fatalf("the large SKILL.md was read: %+v", p.Skills)
	}
}
