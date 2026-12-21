package receiving

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bambutag"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/invoiceparse"
)

// The match, with no database (#8778 Rulings D4, D5 and 21).

// phoneDump is the owner's phone read of a PLA Basic spool, as bambutag_test.go reads it:
// "index:hex" pairs, one per data block.
func phoneDump(t *testing.T) bambutag.Tag {
	t.Helper()
	raw, err := os.ReadFile("../bambutag/testdata/dc999be3.txt")
	if err != nil {
		t.Fatal(err)
	}
	var blocks []bambutag.Block
	for _, pair := range strings.Fields(string(raw)) {
		i, h, ok := strings.Cut(pair, ":")
		n, err := strconv.Atoi(i)
		data, herr := hex.DecodeString(h)
		if !ok || err != nil || herr != nil || len(data) != bambutag.BlockSize {
			t.Fatalf("bad pair %q", pair)
		}
		b := bambutag.Block{Index: n}
		copy(b.Data[:], data)
		blocks = append(blocks, b)
	}
	uid, _ := hex.DecodeString("DC999BE3")
	tag, err := bambutag.Decode(uid, blocks)
	if err != nil {
		t.Fatal(err)
	}
	return tag
}

func tagOf(variant string) bambutag.Tag { return bambutag.Tag{VariantID: &variant} }

// lineOf is a line of the SKU at position, room 1.
func lineOf(t *testing.T, position int, sku string) Line {
	t.Helper()
	variant, refill, ok := invoiceparse.VariantID(sku)
	if !ok {
		variant = ""
	}
	return Line{Position: position, VariantID: variant, Refill: refill, Room: 1}
}

func TestThePhonesOwnDumpJoinsItsSKU(t *testing.T) {
	tag := phoneDump(t)
	if tag.VariantID == nil || *tag.VariantID != "A00-N0" {
		t.Fatalf("variant %v", tag.VariantID)
	}
	variant, _, ok := invoiceparse.VariantID("A00-N0-1.75-1000-SPL")
	if !ok || variant != "A00-N0" {
		t.Fatalf("SKU variant %q %v", variant, ok)
	}
	lines := []Line{lineOf(t, 0, "A00-K0-1.75-1000-SPL"), lineOf(t, 1, "A00-N0-1.75-1000-SPL")}
	if got := Lines(tag, lines); !slices.Equal(got, []int{1}) {
		t.Fatalf("Lines = %v", got)
	}
}

func TestEachGuideDumpsVariantFitsTheSKUPattern(t *testing.T) {
	files, err := filepath.Glob("../bambutag/testdata/*.json")
	if err != nil || len(files) == 0 {
		t.Fatalf("no golden dumps: %v", err)
	}
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		var decoded struct {
			VariantID *string `json:"variant_id"`
		}
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatal(err)
		}
		if decoded.VariantID == nil || !invoiceparse.IsVariant(*decoded.VariantID) {
			t.Errorf("%s: variant %v does not fit the SKU pattern", f, decoded.VariantID)
		}
	}
}

func TestAZeroPaddedColourJoinsItsSKU(t *testing.T) {
	for _, c := range []struct {
		tag, sku string
		same     bool
	}{
		{"A00-B01", "A00-B1", true},
		{"A00-Y02", "A00-Y2", true},
		{"A00-B1", "A00-B01", true},
		{"A00-N0", "A00-N0", true},
		{"A00-B00", "A00-B0", true},
		{"A00-B01", "A00-B10", false},
		{"A00-B01", "A01-B1", false},
		{"A00-B01", "A00-K1", false},
		{"A00-CMYK", "A00-CMYK", true},
		{"A00", "A00", false},
	} {
		if got := SameVariant(c.tag, c.sku); got != c.same {
			t.Errorf("SameVariant(%q, %q) = %v, want %v", c.tag, c.sku, got, c.same)
		}
	}
	lines := []Line{{Position: 0, VariantID: "A00-B1", Room: 1}, {Position: 1, VariantID: "A00-Y2", Room: 1},
		{Position: 2, VariantID: "A00-B10", Room: 1}}
	if got := Lines(tagOf("A00-B01"), lines); !slices.Equal(got, []int{0}) {
		t.Errorf("A00-B01: %v", got)
	}
	if got := Lines(tagOf("A00-Y02"), lines); !slices.Equal(got, []int{1}) {
		t.Errorf("A00-Y02: %v", got)
	}
}

func TestABundleSKUJoinsNoLine(t *testing.T) {
	bundle := lineOf(t, 0, "A00-CMYK-1.75-1000-SPL")
	if bundle.VariantID != "" || invoiceparse.IsVariant("A00-CMYK") {
		t.Fatalf("a bundle's SKU named a variant: %+v", bundle)
	}
	if got := Lines(tagOf("A00-CMYK"), []Line{bundle, {Position: 1, VariantID: "A00-K0", Room: 1}}); len(got) != 0 {
		t.Fatalf("Lines = %v", got)
	}
	if say := SayFor(NoLine, nil, 0, 1); say.Text != "Not on this invoice" {
		t.Fatalf("%+v", say)
	}
}

func TestAVariantOnNoLineIsNoLine(t *testing.T) {
	lines := []Line{lineOf(t, 0, "A00-K0-1.75-1000-SPL"), lineOf(t, 1, "FAT003")}
	if got := Lines(tagOf("A00-W1"), lines); len(got) != 0 {
		t.Fatalf("Lines = %v", got)
	}
	if got := Lines(bambutag.Tag{}, lines); len(got) != 0 {
		t.Fatalf("no variant: %v", got)
	}
}

func TestAVariantOnASpoolAndARefillLineAsksWhich(t *testing.T) {
	// Positions count from 1, as store/invoice_lines.go writeLines writes them, and the phone
	// names a line by its position.
	lines := []Line{lineOf(t, 1, "A00-K0-1.75-1000-SPL"), lineOf(t, 2, "A00-W1-1.75-1000-SPL"),
		lineOf(t, 3, "A00-W1-1.75-1000-SPLFREE")}
	positions := Lines(tagOf("A00-W1"), lines)
	if !slices.Equal(positions, []int{2, 3}) {
		t.Fatalf("Lines = %v", positions)
	}
	ask := AskFor("read-1", lines, positions)
	if ask == nil || !slices.Equal(ask.Options, []string{"With spool (line 2)", "Refill (line 3)"}) || ask.ID == "" ||
		ask.Question == "" {
		t.Fatalf("%+v", ask)
	}
	// Two spool lines of one variant ask nothing: the tally sums them.
	two := []Line{lineOf(t, 0, "A00-W1-1.75-1000-SPL"), lineOf(t, 1, "A00-W1-1.75-1000-SPL")}
	if ask := AskFor("read-1", two, []int{0, 1}); ask != nil {
		t.Fatalf("%+v", ask)
	}
	if ask := AskFor("read-1", lines, []int{2}); ask != nil {
		t.Fatalf("one line: %+v", ask)
	}
}

func TestTheTallyCountsEachLineToItsRoom(t *testing.T) {
	lines := []Line{{Position: 0, VariantID: "A00-K0", Room: 2}, {Position: 1, VariantID: "", Room: 4}}
	reads := []Assigned{{Lines: []int{0}}, {Lines: []int{0}}, {Lines: []int{0}}, {Lines: nil}}
	if matched, expected := Tally(lines, reads); matched != 2 || expected != 2 {
		t.Fatalf("matched %d of %d", matched, expected)
	}
	// A read on two lines counts toward their sum; a chosen line takes it alone.
	two := []Line{{Position: 0, VariantID: "A00-W1", Room: 1}, {Position: 1, VariantID: "A00-W1", Refill: true, Room: 1}}
	first := 0
	reads = []Assigned{{Lines: []int{0, 1}}, {Lines: []int{0, 1}}, {Lines: []int{0, 1}, Choice: &first}}
	if matched, expected := Tally(two, reads); matched != 2 || expected != 2 {
		t.Fatalf("two lines: matched %d of %d", matched, expected)
	}
}

func TestAnOwedScanExpectsTheOwedUnits(t *testing.T) {
	// An owed scan's lines carry their owed units as their room.
	lines := []Line{{Position: 0, VariantID: "A00-K0", Room: 3}, {Position: 1, VariantID: "A00-W1", Room: 0}}
	matched, expected := Tally(lines, []Assigned{{Lines: []int{0}}, {Lines: []int{1}}})
	if matched != 1 || expected != 3 {
		t.Fatalf("matched %d of %d", matched, expected)
	}
}

func TestSayIsShortEnoughForTheCallScreen(t *testing.T) {
	many := make([]int, 40)
	for i := range many {
		many[i] = i * 1000
	}
	for _, o := range []Outcome{Matched, Repeat, NoLine, NotBambu, Partial, ReceivedBefore} {
		for _, lines := range [][]int{nil, {1}, {1, 2}, {1, 2, 3}, many} {
			say := SayFor(o, lines, 1<<30, 1<<30)
			if n := utf8.RuneCountInString(say.Text); n < 1 || n > 200 {
				t.Errorf("%s %v: text %d runes", o, lines, n)
			}
			if n := utf8.RuneCountInString(say.Detail); n > 200 {
				t.Errorf("%s %v: detail %d runes", o, lines, n)
			}
		}
	}
	if say := SayFor(Repeat, []int{1}, 1, 2); say.Text != "Already read: line 1" {
		t.Errorf("%+v", say)
	}
	if say := SayFor(Partial, nil, 1, 2); say.Text != "Tap it again" {
		t.Errorf("%+v", say)
	}
}

// Plan Ruling T3-17: a line's room is the whole units the delivery brings: a draft's received
// units, else its billed units (quantity × pack_size); an owed scan's owed units. A line with
// no room, an expense and a personal line (#9290) are left out.
func TestALinesRoomIsTheUnitsTheDeliveryBrings(t *testing.T) {
	sku := func(s string) *string { return &s }
	one := "1"
	d := wire.InvoiceDetail{Lines: []wire.InvoiceLine{
		{Position: 0, SKU: sku(pla), Quantity: 2, PackSize: "4", BilledUnits: "8", OwedUnits: "0", Kind: "stock"},
		{Position: 1, SKU: sku(pla), Quantity: 3, PackSize: "1", BilledUnits: "3", ReceivedUnits: &one, OwedUnits: "2",
			Kind: "stock"},
		{Position: 2, SKU: sku(pla), Quantity: 1, PackSize: "1", BilledUnits: "1", OwedUnits: "0", Kind: "expense"},
		{Position: 3, SKU: sku(pla), Quantity: 1, PackSize: "1", BilledUnits: "1", OwedUnits: "0", Kind: "personal"},
	}}
	room := func(lines []Line) map[int]int {
		out := map[int]int{}
		for _, l := range lines {
			out[l.Position] = l.Room
		}
		return out
	}
	if got := room(linesFor(d, "draft")); len(got) != 2 || got[0] != 8 || got[1] != 1 {
		t.Errorf("draft %v", got)
	}
	if got := room(linesFor(d, "owed")); len(got) != 1 || got[1] != 2 {
		t.Errorf("owed %v", got)
	}
	if _, expected := Tally(linesFor(d, "draft"), nil); expected != 9 {
		t.Errorf("draft expects %d", expected)
	}
}

// Plan Ruling T3-20: a scan is read by the person it was started for, or by a delegate that
// started it as its own kind for that person, as the devices read rule.
func TestAScanIsVisibleAsItsCallIs(t *testing.T) {
	sc := scanRow{startedBy: "user:i#me", callerKind: "flow"}
	for _, c := range []struct {
		kind, who string
		want      bool
	}{
		{"", "user:i#me", true},
		{"flow", "user:i#me", true},
		{"assistant", "user:i#me", false},
		{"", "user:i#bob", false},
		{"flow", "user:i#bob", false},
		{"", "", false},
	} {
		if got := visible(sc, c.kind, c.who); got != c.want {
			t.Errorf("%q %q: %v", c.kind, c.who, got)
		}
	}
}
