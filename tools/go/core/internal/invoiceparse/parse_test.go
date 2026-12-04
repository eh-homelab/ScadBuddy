package invoiceparse

import (
	"errors"
	"os"
	"strings"
	"testing"
)

func readText(t *testing.T, name string) string {
	t.Helper()
	raw, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// unread asserts that err is an *Unread with the reason, and answers it.
func unread(t *testing.T, err error, reason string) *Unread {
	t.Helper()
	var u *Unread
	if !errors.As(err, &u) {
		t.Fatalf("err = %v; want an *Unread", err)
	}
	if u.Reason != reason {
		t.Fatalf("reason = %q (%s); want %q", u.Reason, u.Detail, reason)
	}
	t.Logf("%s: %s", u.Reason, u.Detail)
	return u
}

func TestAnotherSuppliersTextIsNoParser(t *testing.T) {
	text := `Order Details
Order placed November 2, 2026      Order # 000-0000000-0000000

Ship to                Payment method          Order Summary
REDACTED NAME          Card ending in 0000     Item(s) Subtotal:  $19.99
REDACTED ADDRESS                               Shipping:           $0.00
                                               Grand Total:       $21.19
Sample filament, 1 kg
Sold by: Example Shop
$19.99
`
	_, err := Parse([]string{text})
	unread(t, err, ReasonNoParser)
}

func TestAnEmptyTextIsNoParser(t *testing.T) {
	_, err := Parse(nil)
	unread(t, err, ReasonNoParser)
}

func TestAMissingTaxCentIsDoesNotAddUp(t *testing.T) {
	text := readText(t, "bambulab-filament.txt")
	changed := strings.Replace(text, "$1.01", "$1.00", 1)
	if changed == text {
		t.Fatal("the filament text has no line tax $1.01")
	}
	_, err := Parse([]string{changed})
	unread(t, err, ReasonDoesNotAddUp)
}

func TestALineThatDoesNotAddUpIsNamed(t *testing.T) {
	text := readText(t, "bambulab-filament.txt")
	changed := strings.Replace(text, "$15.59", "$15.58", 1)
	if changed == text {
		t.Fatal("the filament text has no line subtotal $15.59")
	}
	_, err := Parse([]string{changed})
	u := unread(t, err, ReasonDoesNotAddUp)
	if !strings.Contains(u.Detail, "line 1") {
		t.Errorf("detail = %q; want it to name line 1", u.Detail)
	}
}

func TestUnreadError(t *testing.T) {
	u := &Unread{Reason: ReasonUnsupported, Detail: "a detail"}
	if got := u.Error(); got != "invoiceparse: unsupported: a detail" {
		t.Errorf("Error() = %q", got)
	}
}
