package receiving

import (
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bambutag"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/devices"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/invoiceparse"
)

// Line is an invoice line as a scan matches it: its position, its variant ("" when its SKU
// names none), whether its SKU is a refill's, and its room: the quantity in a draft, the
// owed units in an owed scan.
type Line struct {
	Position  int
	VariantID string
	Refill    bool
	Room      int
}

// Holder is the spool a read's tag is bound to, read when the scan is read.
type Holder struct {
	SpoolID, ItemID            string
	Costed, Archived, Received bool
}

// Outcome is what one read of a scan came to.
type Outcome string

const (
	// Matched is a read kept, on one line or more.
	Matched Outcome = "matched"
	// Repeat is a tray UID the invoice has a read of: the same tag again, or the spool's
	// other side.
	Repeat Outcome = "repeat"
	// NoLine is a read kept whose variant is on no line.
	NoLine Outcome = "no_line"
	// NotBambu is a tag that is not a Bambu MIFARE tag.
	NotBambu Outcome = "not_bambu"
	// Partial is a Bambu read without block 1 or block 9: the tag moved away too soon.
	Partial Outcome = "partial"
	// ReceivedBefore is a read kept whose spool an invoice line received already.
	ReceivedBefore Outcome = "received_before"
)

// Assigned is a read as the tally counts it: the positions of the lines its variant is on,
// and the line the person chose, nil for none.
type Assigned struct {
	Lines  []int
	Choice *int
}

// SameVariant says whether two variant ids name one product (plan Ruling 21): the material
// parts equal, and the colour parts equal as a letter and a number with no leading zero, so a
// tag's "A00-B01" is a SKU's "A00-B1". A colour part of another shape must be equal as it is.
func SameVariant(a, b string) bool {
	am, ac, okA := strings.Cut(a, "-")
	bm, bc, okB := strings.Cut(b, "-")
	return okA && okB && am == bm && colourKey(ac) == colourKey(bc)
}

// colourKey is a colour part as SameVariant compares it.
func colourKey(c string) string {
	if len(c) < 2 || c[0] < 'A' || c[0] > 'Z' {
		return c
	}
	digits := c[1:]
	for _, r := range digits {
		if r < '0' || r > '9' {
			return c
		}
	}
	if digits = strings.TrimLeft(digits, "0"); digits == "" {
		digits = "0"
	}
	return c[:1] + digits
}

// Lines are the positions, in order, of the lines whose variant is the tag's (SameVariant);
// none when the tag's variant is not in the shape a SKU names (invoiceparse.IsVariant), as a
// bundle's is not.
func Lines(tag bambutag.Tag, lines []Line) []int {
	if tag.VariantID == nil || !invoiceparse.IsVariant(*tag.VariantID) {
		return nil
	}
	var out []int
	for _, l := range lines {
		if l.VariantID != "" && SameVariant(l.VariantID, *tag.VariantID) {
			out = append(out, l.Position)
		}
	}
	slices.Sort(out)
	return out
}

// Tally is how many reads count toward the lines with a variant (matched) and how many those
// lines expect, each line its room. A read counts toward its chosen line, else toward its one
// line, else toward its lines' sum; a line counts at most its room.
func Tally(lines []Line, reads []Assigned) (matched, expected int) {
	room := map[int]int{}
	for _, l := range lines {
		if l.VariantID == "" || l.Room <= 0 {
			continue
		}
		room[l.Position] += l.Room
		expected += l.Room
	}
	singles := map[int]int{}
	groups := map[string][]int{}
	counts := map[string]int{}
	for _, r := range reads {
		on := r.Lines
		if r.Choice != nil {
			on = []int{*r.Choice}
		}
		var kept []int
		for _, p := range on {
			if _, ok := room[p]; ok && !slices.Contains(kept, p) {
				kept = append(kept, p)
			}
		}
		switch len(kept) {
		case 0:
		case 1:
			singles[kept[0]]++
		default:
			slices.Sort(kept)
			key := fmt.Sprint(kept)
			groups[key], counts[key] = kept, counts[key]+1
		}
	}
	for _, p := range slices.Sorted(maps.Keys(singles)) {
		take := min(singles[p], room[p])
		matched, room[p] = matched+take, room[p]-take
	}
	for _, key := range slices.Sorted(maps.Keys(groups)) {
		left := counts[key]
		for _, p := range groups[key] {
			take := min(left, room[p])
			matched, room[p], left = matched+take, room[p]-take, left-take
		}
	}
	return matched, expected
}

// lineNames is how the phone names the lines at positions: "line 2", "line 2 or 3", "lines 2,
// 3 or 4". A person counts the lines from 1; positions count from 0.
func lineNames(positions []int) string {
	const shown = 4
	names := make([]string, 0, shown)
	for i, p := range positions {
		if i == shown {
			break
		}
		names = append(names, strconv.Itoa(p+1))
	}
	switch {
	case len(positions) == 1:
		return "line " + names[0]
	case len(positions) > shown:
		return fmt.Sprintf("lines %s and %d more", strings.Join(names, ", "), len(positions)-shown)
	case len(positions) == 2:
		return "line " + names[0] + " or " + names[1]
	}
	return "lines " + strings.Join(names[:len(names)-1], ", ") + " or " + names[len(names)-1]
}

// SayFor is what the phone shows after a read: what it came to, the lines it is on (for a
// repeat, the earlier read's), and the tally.
func SayFor(o Outcome, lines []int, matched, expected int) devices.Say {
	tally := fmt.Sprintf("%d of %d spools matched", matched, expected)
	on := ""
	if len(lines) > 0 {
		on = ": " + lineNames(lines)
	}
	var say devices.Say
	switch o {
	case Matched:
		say = devices.Say{Text: "Matched" + on, Detail: tally}
	case Repeat:
		say = devices.Say{Text: "Already read" + on, Detail: tally}
	case NoLine:
		say = devices.Say{Text: "Not on this invoice", Detail: tally}
	case NotBambu:
		say = devices.Say{Text: "Not a Bambu tag", Detail: tally}
	case Partial:
		say = devices.Say{Text: "Tap it again", Detail: "Hold the phone on the spool a moment longer."}
	case ReceivedBefore:
		say = devices.Say{Text: "Received before", Detail: "An earlier invoice line has this spool. " + tally}
	default:
		say = devices.Say{Text: "Read", Detail: tally}
	}
	say.Text, say.Detail = cut(say.Text), cut(say.Detail)
	return say
}

// cut keeps s within the phone's 200 runes.
func cut(s string) string {
	const most = 200
	if utf8.RuneCountInString(s) <= most {
		return s
	}
	return string([]rune(s)[:most-1]) + "…"
}

// askOptionsMax is the most options a phone's ask holds (devices' bound).
const askOptionsMax = 4

// AskFor is the phone's question for a read whose variant is on a spool's line and a refill's
// line (Ruling D5): one option per line, in the order of positions. It is nil when the lines
// are all of one kind, or more than an ask holds (the run asks those after the scan).
func AskFor(read string, lines []Line, positions []int) *devices.Ask {
	if len(positions) < 2 || len(positions) > askOptionsMax {
		return nil
	}
	byPosition := map[int]Line{}
	for _, l := range lines {
		byPosition[l.Position] = l
	}
	refills, spools := 0, 0
	options := make([]string, 0, len(positions))
	for _, p := range positions {
		l, ok := byPosition[p]
		if !ok {
			return nil
		}
		if l.Refill {
			refills++
			options = append(options, fmt.Sprintf("Refill (line %d)", p+1))
		} else {
			spools++
			options = append(options, fmt.Sprintf("With spool (line %d)", p+1))
		}
	}
	if refills == 0 || spools == 0 {
		return nil
	}
	return &devices.Ask{ID: askID(read), Question: "Is this a spool or a refill?", Options: options}
}

// askID is the id of a read's ask.
func askID(read string) string { return "line:" + read }
