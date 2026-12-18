package pluginpkg

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// test-fixtures/plugin-package/vet-vectors.json is what vet.ts `vetPackage` and
// `frontmatter` answer for each case (agent/test/pluginPackageParity.test.ts writes it).
type vectors struct {
	Vet []struct {
		Name         string
		FallbackName string `json:"fallback_name"`
		Files        []struct {
			Path       string
			Text       string
			Executable bool
		}
		Problems []string
		Fatal    []string
		Review   *struct {
			Name         string
			Version      *string
			Description  *string
			Skills       []string
			Commands     []string
			Agents       []string
			MCPServers   []struct{ Name, Type, URL string } `json:"mcp_servers"`
			LocalServers []string                           `json:"local_servers"`
			BuiltinTools []string                           `json:"builtin_tools"`
		}
	}
	Frontmatter []struct {
		Name  string
		Text  string
		Keys  *[][2]json.RawMessage
		Error *string
	}
}

func loadVectors(t *testing.T) vectors {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(fixtures, "vet-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Vet) == 0 || len(v.Frontmatter) == 0 {
		t.Fatal("no vectors")
	}
	return v
}

var repeat = regexp.MustCompile(`<<REPEAT (.) (\d+)>>`)

// expand is the parity test's `expand`.
func expand(text string) string {
	return repeat.ReplaceAllStringFunc(text, func(m string) string {
		g := repeat.FindStringSubmatch(m)
		n, _ := strconv.Atoi(g[2])
		return strings.Repeat(g[1], n)
	})
}

func vectorTree(t *testing.T, files []struct {
	Path       string
	Text       string
	Executable bool
}) string {
	t.Helper()
	root := t.TempDir()
	for _, f := range files {
		abs := filepath.Join(root, filepath.FromSlash(f.Path))
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(abs, []byte(expand(f.Text)), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// Vet finds what vetPackage finds, in its order and its words.
func TestVetMatchesTheTypeScript(t *testing.T) {
	for _, c := range loadVectors(t).Vet {
		t.Run(c.Name, func(t *testing.T) {
			root := vectorTree(t, c.Files)
			r, err := Vet(root, Options{FallbackName: c.FallbackName})
			if err != nil {
				t.Fatal(err)
			}
			if got := nonNil(r.Problems()); !slices.Equal(got, nonNil(c.Problems)) {
				t.Errorf("problems\n got %q\nwant %q", got, c.Problems)
			}
			if got := nonNil(r.FatalProblems()); !slices.Equal(got, nonNil(c.Fatal)) {
				t.Errorf("fatal\n got %q\nwant %q", got, c.Fatal)
			}
			if c.Review == nil {
				if r.Name != "" {
					t.Errorf("name %q, want none", r.Name)
				}
				return
			}
			if r.Name != c.Review.Name {
				t.Errorf("name %q, want %q", r.Name, c.Review.Name)
			}
			if got := nonNil(r.BuiltinTools); !slices.Equal(got, nonNil(c.Review.BuiltinTools)) {
				t.Errorf("builtin tools %q, want %q", got, c.Review.BuiltinTools)
			}
			p, err := ReadPackage(root, c.FallbackName)
			if err != nil {
				t.Fatal(err)
			}
			prefixed := func(items []Item) []string {
				out := []string{}
				for _, it := range items {
					out = append(out, c.Review.Name+":"+it.Name)
				}
				return out
			}
			for what, pair := range map[string][2][]string{
				"skills":   {prefixed(p.Skills), c.Review.Skills},
				"commands": {prefixed(p.Commands), c.Review.Commands},
				"agents":   {prefixed(p.Agents), c.Review.Agents},
			} {
				if !slices.Equal(pair[0], nonNil(pair[1])) {
					t.Errorf("%s %q, want %q", what, pair[0], pair[1])
				}
			}
			if want := c.Review.Version; (want == nil && p.Version != "") || (want != nil && *want != p.Version) {
				t.Errorf("version %q", p.Version)
			}
			if want := c.Review.Description; (want == nil && p.Description != "") || (want != nil && *want != p.Description) {
				t.Errorf("description %q", p.Description)
			}
			var remote []struct{ Name, Type, URL string }
			local := []string{}
			for _, s := range p.MCPServers {
				if s.URL != "" {
					remote = append(remote, struct{ Name, Type, URL string }{s.Name, s.Type, s.URL})
				} else if !slices.Contains(local, s.Name) {
					local = append(local, s.Name)
				}
			}
			slices.Sort(local)
			if !slices.Equal(remote, c.Review.MCPServers) {
				t.Errorf("mcp servers %+v, want %+v", remote, c.Review.MCPServers)
			}
			if !slices.Equal(local, nonNil(c.Review.LocalServers)) {
				t.Errorf("local servers %q, want %q", local, c.Review.LocalServers)
			}
		})
	}
}

// symlinkCase is a tree that fires the checks the vectors cannot hold: a symbolic link
// and a FIFO.
func symlinkCase(t *testing.T) string {
	root := writeTree(t, map[string]string{".claude-plugin/plugin.json": `{"name":"links"}`, "a.md": "a"})
	symlink(t, "a.md", filepath.Join(root, "b.md"))
	return root
}

// Every check fires on some case and is silent when it is off, and nothing else
// changes; the default runs every check.
func TestEachCheckHasASwitch(t *testing.T) {
	type tree struct {
		name, root, fallback string
	}
	var trees []tree
	for _, c := range loadVectors(t).Vet {
		trees = append(trees, tree{c.Name, vectorTree(t, c.Files), c.FallbackName})
	}
	trees = append(trees, tree{"a symbolic link", symlinkCase(t), ""})
	trees = append(trees, tree{"a file over the cap", writeTree(t, map[string]string{
		".claude-plugin/plugin.json": `{"name":"big"}`,
		"big.md":                     strings.Repeat("x", MaxFileBytes+1),
	}), ""})
	special := writeTree(t, map[string]string{".claude-plugin/plugin.json": `{"name":"fifo"}`})
	fifo := mkfifo(filepath.Join(special, "pipe")) == nil
	if fifo {
		trees = append(trees, tree{"a FIFO", special, ""})
	} else {
		t.Logf("no FIFO here: %s is not exercised", CheckSpecialFile)
	}

	// Each tree vetted once with the zero value and once with DefaultChecks.
	ons := make([]*Result, len(trees))
	for i, tr := range trees {
		on, err := Vet(tr.root, Options{FallbackName: tr.fallback})
		if err != nil {
			t.Fatal(err)
		}
		def, err := Vet(tr.root, Options{Checks: DefaultChecks(), FallbackName: tr.fallback})
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(on.Findings, def.Findings) {
			t.Fatalf("%s: the zero value and DefaultChecks differ", tr.name)
		}
		ons[i] = on
	}
	for _, info := range AllChecks() {
		t.Run(string(info.ID), func(t *testing.T) {
			fired := false
			for i, tr := range trees {
				on := ons[i]
				hits := findingsOf(on, info.ID)
				if len(hits) == 0 {
					continue
				}
				fired = true
				for _, f := range hits {
					if f.Fatal != info.Fatal {
						t.Errorf("%s: %q fatal %v", tr.name, f.Message, f.Fatal)
					}
				}
				off, err := Vet(tr.root, Options{Checks: DefaultChecks().Off(info.ID), FallbackName: tr.fallback})
				if err != nil {
					t.Fatal(err)
				}
				if f := findingsOf(off, info.ID); len(f) != 0 {
					t.Errorf("%s: off, it still reports %+v", tr.name, f)
				}
				var rest []Finding
				for _, f := range on.Findings {
					if f.Check != info.ID {
						rest = append(rest, f)
					}
				}
				if !slices.Equal(off.Findings, rest) {
					t.Errorf("%s: off, the other findings changed\n got %+v\nwant %+v", tr.name, off.Findings, rest)
				}
			}
			if again := DefaultChecks().Off(info.ID).On(info.ID); !again.Enabled(info.ID) {
				t.Errorf("On does not switch it back on")
			}
			if !fired && !(info.ID == CheckSpecialFile && !fifo) {
				t.Errorf("no case fires %s", info.ID)
			}
		})
	}
}

func TestAnUnknownCheckIDChangesNothing(t *testing.T) {
	c := DefaultChecks().Off("no-such-check")
	for _, info := range AllChecks() {
		if !c.Enabled(info.ID) {
			t.Fatalf("%s is off", info.ID)
		}
	}
}

// Findings say where they are: the file, and the line in Markdown.
func TestFindingsCarryPathAndLine(t *testing.T) {
	root := writeTree(t, map[string]string{
		".claude-plugin/plugin.json": `{"name":"lines"}`,
		"skills/x/SKILL.md":          "---\nname: x\nallowed-tools: Bash\nhooks: {}\n---\n\nText.\nNow !`date`\n",
	})
	r := vet(t, root, DefaultChecks())
	want := map[CheckID]int{CheckShellInjection: 8, CheckBuiltinTools: 3, CheckFrontmatterKey: 4}
	for id, line := range want {
		f := findingsOf(r, id)
		if len(f) != 1 || f[0].Path != "skills/x/SKILL.md" || f[0].Line != line {
			t.Errorf("%s: %+v, want line %d", id, f, line)
		}
	}
}

// A declared JSON path that is a directory is "not valid JSON", as plugins.ts `readJson`
// reports it (readFileSync throws EISDIR), and it is not opened.
func TestADirectoryAtAJSONPathIsNotValidJSON(t *testing.T) {
	root := writeTree(t, map[string]string{
		".claude-plugin/plugin.json": `{"name":"dirs","hooks":"./hooks"}`,
		"hooks/readme.txt":           "a directory, not a hooks file",
		".mcp.json/readme.txt":       "a directory, not an MCP file",
	})
	var got []string
	for _, f := range findingsOf(vet(t, root, DefaultChecks()), CheckInvalidJSON) {
		got = append(got, f.Message)
	}
	want := []string{"./hooks is not valid JSON", ".mcp.json is not valid JSON"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q, want %q", got, want)
	}
}
