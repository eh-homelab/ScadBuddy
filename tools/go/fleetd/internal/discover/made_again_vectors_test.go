package discover

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// What a scan leaves out as made again, held to testdata/made-again-vectors.json, which the session
// page's `madeAgain` test reads too: the page hides no file that a scan lists.
func TestScanHoldsToTheMadeAgainVectors(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/made-again-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Cases []struct {
			Name             string
			Files            map[string]string
			Uploaded, Listed []string
		}
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Cases) == 0 {
		t.Fatal("made-again-vectors.json has no case")
	}
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			s, tmp, _, cfg := symlinkScan(t)
			roots := map[string]string{
				"scratchpad":   padOf(tmp),
				"tasks":        filepath.Join(filepath.Dir(padOf(tmp)), "tasks"),
				"images":       filepath.Join(filepath.Dir(padOf(tmp)), "images"),
				"uploads":      filepath.Join(cfg, "uploads", sessionLive),
				"tool-results": filepath.Join(cfg, "projects", "-work", sessionLive, "tool-results"),
			}
			for path, body := range c.Files {
				prefix, rel, _ := strings.Cut(path, "/")
				if roots[prefix] == "" {
					t.Fatalf("no dir for %s", path)
				}
				write(t, filepath.Join(roots[prefix], rel), body)
			}
			var got []string
			for _, f := range s.Scan(t.Context()).Files {
				if f.SessionID == sessionLive && !f.Transcript {
					got = append(got, f.Path)
				}
			}
			want := slices.Sorted(slices.Values(c.Uploaded))
			if slices.Sort(got); !slices.Equal(got, want) {
				t.Errorf("uploaded %q, want %q", got, want)
			}
			for _, path := range c.Listed {
				if _, ok := c.Files[path]; !ok || slices.Contains(want, path) {
					t.Errorf("%s is listed, but not a file that is left out", path)
				}
			}
		})
	}
}
