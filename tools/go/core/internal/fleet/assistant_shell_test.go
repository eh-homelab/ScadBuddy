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
		got, cut, withheld := outputOf(castOf(c.first), true, false, false)
		if got != c.want || !cut || withheld {
			t.Errorf("%s: %q %v %v", name, got, cut, withheld)
		}
	}
}

func TestTheOutputIsBoundedAndPlain(t *testing.T) {
	got, cut, _ := outputOf(castOf("\x1b]0;title\x07\x1b[31mré", "d\x1b[0m\r\n"), false, false, false)
	if got != "réd\n" || cut {
		t.Errorf("%q %v", got, cut)
	}
	if got, cut, _ = outputOf(castOf(strings.Repeat("a b\n", outputMax)), false, false, false); len([]rune(got)) != outputMax || !cut {
		t.Errorf("%d characters, cut %v", len([]rune(got)), cut)
	}
	if got, _, withheld := outputOf(castOf("sk-\x00ant"), false, false, false); got != "" || !withheld {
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
				got, _, withheld := outputOf(castOf(text), false, false, false)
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

// A lone or an unfinished escape takes the first letter after it.
func TestTheOutputHidesACredentialWhoseStartAnEscapeTook(t *testing.T) {
	body := strings.Repeat("aB3", 12)
	for _, escape := range []string{"\x1b", "\x1b ", "\x1b[", "\x1b[31", "\x1b[1;", "\x1b\x1b[0m\x1b"} {
		for _, secret := range []string{"ghp_" + body, "sk-ant-" + body, "token=" + body, "password: " + body, "Bearer " + body,
			"AKIA" + strings.Repeat("aB3"[1:2]+"3", 8), "-----BEGIN PRIVATE KEY-----\n" + body + "\n-----END PRIVATE KEY-----"} {
			for _, split := range []string{"", "\x1b[0m"} {
				half := len(secret) - 6
				got, _, _ := outputOf(castOf("id "+escape+secret[:half]+split+secret[half:]+" end\n"), false, false, false)
				if strings.Contains(got, "B3") || !strings.HasSuffix(got, " end\n") {
					t.Errorf("%q before %.12q: %q", escape, secret, got)
				}
			}
		}
	}
}

// A lone escape at each place in a credential, alone and with another beside it.
func TestTheOutputHidesACredentialThatAnEscapeTookALetterOf(t *testing.T) {
	body := strings.Repeat("Q7", 8)
	for _, secret := range []string{"ghp_" + body + body, "sk-ant-" + body + body, "AKIA" + body, "token=" + body, "eyJ" + body + ".eyJ" + body + "." + body} {
		for at := range len(secret) {
			for _, before := range []string{"id ", "id", "id\x1b[32m"} {
				got, _, _ := outputOf(castOf(before+secret[:at]+"\x1b"+secret[at:]+" end\n"), false, false, false)
				if strings.Contains(got, "Q7Q") && !(before == "id" && at > 0) {
					t.Errorf("%.8q after %q at %d: %q", secret, before, at, got)
				}
			}
			if at > 0 && at < 20 {
				got, _, _ := outputOf(castOf("id "+secret[:at]+"\x1b"+secret[at:20]+"\x1b(B"+secret[20:]+" end\n"), false, false, false)
				if strings.Contains(got, "Q7Q") {
					t.Errorf("%.8q at %d with a character set: %q", secret, at, got)
				}
			}
			if at+2 < len(secret) {
				got, _, _ := outputOf(castOf("id "+secret[:at]+"\x1b"+secret[at:at+1]+"\x1b"+secret[at+1:]+" end\n"), false, false, false)
				if strings.Contains(got, "Q7Q") {
					t.Errorf("%.8q at %d and on: %q", secret, at, got)
				}
			}
		}
	}
}

func TestTheOutputOfARunningCommandEndsWithALine(t *testing.T) {
	if got, _, _ := outputOf(castOf("done\nghp_abc"), false, true, false); got != "done\n" {
		t.Errorf("%q", got)
	}
}

func TestTheOutputAsItIsHidesNothing(t *testing.T) {
	token := "ghp_" + strings.Repeat("a1B2c3", 6)
	if got, _, withheld := outputOf(castOf("\x1b[32m"+token+"\x00 "+token), true, true, true); got != token+" "+token || withheld {
		t.Errorf("%q %v", got, withheld)
	}
}
