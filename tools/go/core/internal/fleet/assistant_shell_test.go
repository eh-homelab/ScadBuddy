package fleet

import (
	"encoding/json"
	"strings"
	"testing"
)

func castOf(outputs ...string) []byte {
	var b strings.Builder
	b.WriteString(`{"version":3}` + "\n")
	for _, o := range outputs {
		raw, _ := json.Marshal(o)
		b.WriteString(`[0.1,"o",` + string(raw) + "]\n")
	}
	return []byte(b.String())
}

func TestTheOutputOfACutRecordingHoldsNoRestOfACredential(t *testing.T) {
	for name, c := range map[string]struct{ first, want string }{
		"a line":        {"rest-of-a-token\nshown\n", "shown\n"},
		"a private key": {"x\nMIIrest\n-----END RSA PRIVATE KEY-----\nshown\n", "\nshown\n"},
	} {
		got, cut, withheld := outputOf(castOf(c.first), true, false)
		if got != c.want || !cut || withheld {
			t.Errorf("%s: %q %v %v", name, got, cut, withheld)
		}
	}
}

func TestTheOutputIsBoundedAndPlain(t *testing.T) {
	got, cut, _ := outputOf(castOf("\x1b]0;title\x07\x1b[31mré", "d\x1b[0m\r\n"), false, false)
	if got != "réd\n" || cut {
		t.Errorf("%q %v", got, cut)
	}
	if got, cut, _ = outputOf(castOf(strings.Repeat("a b\n", outputMax)), false, false); len([]rune(got)) != outputMax || !cut {
		t.Errorf("%d characters, cut %v", len([]rune(got)), cut)
	}
	if got, _, withheld := outputOf(castOf("sk-\x00ant"), false, false); got != "" || !withheld {
		t.Errorf("%q %v", got, withheld)
	}
}

// GitHub's shape needs 30 characters after its prefix: one pass over the marked text would redact those
// and leave the rest, and one over the plain text would miss a token right after a letter.
func TestTheOutputHidesACredentialAroundWhatATerminalDoesNotShow(t *testing.T) {
	const prefix = "ghp_"
	least := len(prefix) + 30
	token := prefix + strings.Repeat("a1B2c3", 6)
	for name, c := range map[string]string{"an escape sequence": "\x1b[0m", "a NUL": "\x00", "a bell": "\a", "a backspace": "\b", "a zero-width space": "\u200b"} {
		for _, at := range []int{0, 2, 10, least - 1, least, least + 1, len(token)} {
			for _, text := range []string{"id " + token[:at] + c + token[at:] + " end\n", "id" + c + token[:at] + c + token[at:] + " end\n"} {
				got, _, withheld := outputOf(castOf(text), false, false)
				if withheld != (c == "\x00") {
					t.Errorf("%s at %d: withheld %v", name, at, withheld)
				}
				if strings.Contains(got, "a1") || strings.Contains(got, "B2") || strings.Contains(got, "c3") || !withheld && !strings.HasSuffix(got, " end\n") {
					t.Errorf("%s at %d: %q", name, at, got)
				}
			}
		}
	}
}

func TestTheOutputOfARunningCommandEndsWithALine(t *testing.T) {
	if got, _, _ := outputOf(castOf("done\nghp_abc"), false, true); got != "done\n" {
		t.Errorf("%q", got)
	}
}
