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
		got, cut, withheld := outputOf(castOf(c.first), true)
		if got != c.want || !cut || withheld {
			t.Errorf("%s: %q %v %v", name, got, cut, withheld)
		}
	}
}

func TestTheOutputIsBoundedAndPlain(t *testing.T) {
	got, cut, _ := outputOf(castOf("\x1b]0;title\x07\x1b[31mré", "d\x1b[0m\r\n"), false)
	if got != "réd\n" || cut {
		t.Errorf("%q %v", got, cut)
	}
	if got, cut, _ = outputOf(castOf(strings.Repeat("a b\n", outputMax)), false); len([]rune(got)) != outputMax || !cut {
		t.Errorf("%d characters, cut %v", len([]rune(got)), cut)
	}
	if got, _, withheld := outputOf(castOf("sk-\x00ant"), false); got != "" || !withheld {
		t.Errorf("%q %v", got, withheld)
	}
}
