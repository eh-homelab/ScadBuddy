package credshape

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func breaksAt(at ...int) []Break {
	var out []Break
	for _, i := range slices.Compact(at) {
		out = append(out, Break{At: i})
	}
	return out
}

// A long credential with a break after each letter is read once a shape, not once a break.
func TestALongCredentialOfManyBreaksTakesNoLongTime(t *testing.T) {
	text := "x_token=" + strings.Repeat("sk-", 1<<15/3)
	at := make([]int, len(text))
	for i := range at {
		at[i] = i
	}
	done := make(chan string, 1)
	go func() { done <- RedactBroken(text, breaksAt(at...)) }()
	select {
	case got := <-done:
		if got != "x_token="+Redacted {
			t.Errorf("%.80q", got)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("it takes longer than 30 s")
	}
}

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
					breaks := breaksAt(start, start+in, start+len(token))
					got := RedactBroken(before+token+after, breaks)
					// A shape of no fixed length takes the letter right after it too.
					if got != before+Redacted+after && got != before+Redacted {
						t.Fatalf("%s broken at %v: %q", name, breaks, got)
					}
				}
			}
			// Only its end is at a break, and a letter follows.
			if got := RedactBroken(token+"Y", breaksAt(in, len(token))); got != Redacted+"Y" && got != Redacted {
				t.Fatalf("%s broken at %d and its end: %q", name, in, got)
			}
			if got := RedactBroken("a "+token+" b", breaksAt(2+in)); got != "a "+Redacted+" b" {
				t.Fatalf("%s broken at %d: %q", name, in, got)
			}
		}
	}
	key, value := "api_key=", strings.Repeat("v", 12)
	if got := RedactBroken(key+value+" ok", breaksAt(3, len(key)+5)); got != key+Redacted+" ok" {
		t.Errorf("%q", got)
	}
	if got := RedactBroken("plain words stay", breaksAt(0, 3, 16)); got != "plain words stay" {
		t.Errorf("%q", got)
	}
}
