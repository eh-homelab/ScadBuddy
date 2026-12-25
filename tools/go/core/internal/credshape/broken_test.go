package credshape

import (
	"slices"
	"strings"
	"testing"
)

// A credential with a break at every place in it, alone and with a break and a letter on either side.
func TestACredentialIsFoundWhereverTheTextIsBroken(t *testing.T) {
	for name, token := range map[string]string{
		"github": "ghp_" + strings.Repeat("aB3", 12),
		"aws":    "AKIA" + strings.Repeat("Q7", 8),
		"jwt":    "eyJ" + strings.Repeat("h", 12) + ".eyJ" + strings.Repeat("p", 12) + "." + strings.Repeat("s", 12),
		"openai": "sk-" + strings.Repeat("k9", 14),
	} {
		for in := 0; in <= len(token); in++ {
			for _, before := range []string{"", "x"} {
				for _, after := range []string{"", "Y"} {
					start := len(before)
					breaks := slices.Compact([]int{start, start + in, start + len(token)})
					got := RedactBroken(before+token+after, breaks)
					// A shape of no fixed length takes the letter right after it too.
					if got != before+Redacted+after && got != before+Redacted {
						t.Fatalf("%s broken at %v: %q", name, breaks, got)
					}
				}
			}
			// Only its end is at a break, and a letter follows.
			if got := RedactBroken(token+"Y", slices.Compact([]int{in, len(token)})); got != Redacted+"Y" && got != Redacted {
				t.Fatalf("%s broken at %d and its end: %q", name, in, got)
			}
			if got := RedactBroken("a "+token+" b", []int{2 + in}); got != "a "+Redacted+" b" {
				t.Fatalf("%s broken at %d: %q", name, in, got)
			}
		}
	}
	key, value := "api_key=", strings.Repeat("v", 12)
	if got := RedactBroken(key+value+" ok", []int{3, len(key) + 5}); got != key+Redacted+" ok" {
		t.Errorf("%q", got)
	}
	if got := RedactBroken("plain words stay", []int{0, 3, 16}); got != "plain words stay" {
		t.Errorf("%q", got)
	}
}
