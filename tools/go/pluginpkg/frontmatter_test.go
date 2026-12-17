package pluginpkg

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"
)

// ParseFrontmatter answers what vet.ts `frontmatter` answers: the same keys and values,
// or the same refusal. For YAML the reader cannot judge as the `yaml` package does, the
// message after "frontmatter is not valid YAML: " may differ, never the refusal itself.
func TestFrontmatterMatchesTheTypeScript(t *testing.T) {
	for _, c := range loadVectors(t).Frontmatter {
		t.Run(c.Name, func(t *testing.T) {
			fm, err := ParseFrontmatter(c.Text)
			if c.Error != nil {
				var fe *FrontmatterError
				if !errors.As(err, &fe) {
					t.Fatalf("got %+v, %v; want the error %q", fm, err, *c.Error)
				}
				if fe.Msg != *c.Error {
					t.Errorf("error %q, want %q", fe.Msg, *c.Error)
				}
				return
			}
			if err != nil {
				t.Fatalf("error %v", err)
			}
			if c.Keys == nil {
				if fm != nil {
					t.Fatalf("got %+v, want no frontmatter", fm)
				}
				return
			}
			if fm == nil {
				t.Fatal("got no frontmatter")
			}
			var keys []string
			for _, kv := range *c.Keys {
				var k string
				var vals []string
				if err := json.Unmarshal(kv[0], &k); err != nil {
					t.Fatal(err)
				}
				if err := json.Unmarshal(kv[1], &vals); err != nil {
					t.Fatal(err)
				}
				keys = append(keys, k)
				if got := fm.Values[k]; !slices.Equal(got, vals) || (got == nil) != (vals == nil) {
					t.Errorf("%s: %q, want %q", k, got, vals)
				}
			}
			if !slices.Equal(fm.Keys, keys) {
				t.Errorf("keys %q, want %q", fm.Keys, keys)
			}
		})
	}
}

func TestToolNamesAndBuiltins(t *testing.T) {
	got := ToolNames([]string{`Bash(git status, git diff), Read  'Write' "mcp__a__b"`})
	if want := []string{"Bash(git status, git diff)", "Read", "Write", "mcp__a__b"}; !slices.Equal(got, want) {
		t.Fatalf("%q", got)
	}
	for name, want := range map[string]string{"Bash(git *)": "Bash", "Read": "Read", "mcp__a__b": "", "lower": "", "Web-Fetch": ""} {
		if b := BuiltinToolOf(name); b != want {
			t.Errorf("%s: %q", name, b)
		}
	}
	if !IsAllowlistedTool("mcp__a__b") || !IsAllowlistedTool("mcp__a__*") || IsAllowlistedTool("mcp__a b") {
		t.Fatal("allowlist")
	}
}
