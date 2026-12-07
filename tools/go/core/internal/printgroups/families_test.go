package printgroups

import (
	"maps"
	"testing"
)

// The cases of library/families.py family_roots: chains share one root, a deleted
// upstream still roots its copies by its id, and a cycle roots at its smallest id, with
// every chain that leads into it.
func TestRootsFollowUpstreamToTheEnd(t *testing.T) {
	for name, c := range map[string]struct {
		upstreams map[string]string
		want      map[string]string
	}{
		"none": {map[string]string{}, map[string]string{}},
		"chain": {
			map[string]string{"c": "b", "b": "a"},
			map[string]string{"a": "a", "b": "a", "c": "a"},
		},
		"gone upstream": {
			map[string]string{"copy": "deleted"},
			map[string]string{"copy": "deleted", "deleted": "deleted"},
		},
		"siblings": {
			map[string]string{"x": "root", "y": "root", "z": "y"},
			map[string]string{"root": "root", "x": "root", "y": "root", "z": "root"},
		},
		"cycle": {
			map[string]string{"m": "n", "n": "o", "o": "m", "tail": "o"},
			map[string]string{"m": "m", "n": "m", "o": "m", "tail": "m"},
		},
		"self": {
			map[string]string{"s": "s"},
			map[string]string{"s": "s"},
		},
	} {
		t.Run(name, func(t *testing.T) {
			if got := Roots(c.upstreams); !maps.Equal(got, c.want) {
				t.Fatalf("Roots(%v) = %v, want %v", c.upstreams, got, c.want)
			}
		})
	}
}

func TestRootOfAnAbsentIDIsItself(t *testing.T) {
	roots := Roots(map[string]string{"b": "a"})
	if got := RootOf(roots, "lonely"); got != "lonely" {
		t.Fatalf("RootOf lonely = %q", got)
	}
	if got := RootOf(roots, "b"); got != "a" {
		t.Fatalf("RootOf b = %q", got)
	}
}
