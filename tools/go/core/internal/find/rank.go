package find

import (
	"cmp"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/unknowntrays"
)

// The sorts a client may choose for a kind. Each comes after the match's strength.
const (
	SortBest           = "best"
	SortLastUsed       = "last_used"
	SortNewestPurchase = "newest_purchase"
	SortOldestPurchase = "oldest_purchase"
	SortLeastLeft      = "least_left"
)

// Sorts are every sort, in a menu's order.
var Sorts = []string{SortBest, SortLastUsed, SortNewestPurchase, SortOldestPurchase, SortLeastLeft}

// Signals are what ranks a hit after its match, from records that exist.
type Signals struct {
	// InUse is the slot a spool is in ("AMS-B slot 2"), "" for none.
	InUse string
	// LastUsed is the spool's newest use; Purchased its stock unit's receipt, else when it
	// was added, and Bought whether an invoice line is where it came from.
	LastUsed, Purchased *time.Time
	Bought              bool
	GramsLeft           *float64
}

func slot(amsID, trayID *int) string {
	if amsID == nil || trayID == nil {
		return ""
	}
	return unknowntrays.TrayLabel(*amsID, *trayID)
}

// newest orders a time before an older one, and none last; oldest the other way, none last.
func newest(a, b *time.Time) int {
	return known(a, b, func(x, y time.Time) int { return y.Compare(x) })
}
func oldest(a, b *time.Time) int {
	return known(a, b, func(x, y time.Time) int { return x.Compare(y) })
}

func known[T any](a, b *T, compare func(x, y T) int) int {
	switch {
	case a == nil && b == nil:
		return 0
	case a == nil:
		return 1
	case b == nil:
		return -1
	}
	return compare(*a, *b)
}

func yesFirst(a, b bool) int {
	switch {
	case a == b:
		return 0
	case a:
		return -1
	}
	return 1
}

// compareBy is a sort's comparison of two hits of one strength. best takes the signals in
// signalOrder.
func compareBy(sort string, signalOrder []string) func(a, b candidate) int {
	switch sort {
	case SortLastUsed:
		return func(a, b candidate) int { return newest(a.signals.LastUsed, b.signals.LastUsed) }
	case SortNewestPurchase:
		return func(a, b candidate) int { return newest(a.signals.Purchased, b.signals.Purchased) }
	case SortOldestPurchase:
		return func(a, b candidate) int { return oldest(a.signals.Purchased, b.signals.Purchased) }
	case SortLeastLeft:
		return func(a, b candidate) int { return known(a.signals.GramsLeft, b.signals.GramsLeft, cmp.Compare[float64]) }
	}
	return func(a, b candidate) int {
		for _, signal := range signalOrder {
			by := 0
			switch signal {
			case "in_use":
				by = yesFirst(a.signals.InUse != "", b.signals.InUse != "")
			case "last_used":
				by = newest(a.signals.LastUsed, b.signals.LastUsed)
			case "purchased":
				by = newest(a.signals.Purchased, b.signals.Purchased)
			}
			if by != 0 {
				return by
			}
		}
		return 0
	}
}

// order sorts cands in place: the match's strength first, always; then the archived last;
// then the sort; then the name and the number, so equal hits keep one order.
func order(cands []candidate, sort string, signalOrder []string) {
	by := compareBy(sort, signalOrder)
	slices.SortStableFunc(cands, func(a, b candidate) int {
		return cmp.Or(
			cmp.Compare(a.strength, b.strength),
			yesFirst(!a.archived, !b.archived),
			by(a, b),
			strings.Compare(strings.ToLower(a.name()), strings.ToLower(b.name())),
			cmp.Compare(b.number, a.number),
			strings.Compare(a.ref(), b.ref()),
		)
	})
}

// name is what sorts a hit by name. A spool's title starts with its number, which says
// nothing about it: its place in the order is its number's, the newest first.
func (c candidate) name() string {
	if c.kind == "spool" {
		return ""
	}
	return c.title
}

// offeredSorts are the sorts some hit has data for.
func offeredSorts(cands []candidate) []string {
	has := func(of func(Signals) bool) bool {
		return slices.ContainsFunc(cands, func(c candidate) bool { return of(c.signals) })
	}
	out := []string{SortBest}
	if has(func(s Signals) bool { return s.LastUsed != nil }) {
		out = append(out, SortLastUsed)
	}
	if has(func(s Signals) bool { return s.Purchased != nil }) {
		out = append(out, SortNewestPurchase, SortOldestPurchase)
	}
	if has(func(s Signals) bool { return s.GramsLeft != nil }) {
		out = append(out, SortLeastLeft)
	}
	return out
}

// badge says the top signal of a hit, none when it has none. Days are whole 24 hours before
// now: core does not know the person's time zone.
func badge(s Signals, now time.Time) []Badge {
	switch {
	case s.InUse != "":
		return []Badge{{"in_use", "In " + s.InUse + " now"}}
	case s.LastUsed != nil:
		days := int(now.Sub(*s.LastUsed).Hours() / 24)
		text := fmt.Sprintf("Used %d days ago", days)
		if days <= 0 {
			text = "Used today"
		} else if days == 1 {
			text = "Used yesterday"
		}
		return []Badge{{"last_used", text}}
	case s.Purchased != nil:
		at, verb := s.Purchased.UTC(), "Added"
		if s.Bought {
			verb = "Bought"
		}
		layout := "Jan 2"
		if at.Year() != now.UTC().Year() {
			layout = "Jan 2, 2006"
		}
		return []Badge{{"purchased", verb + " " + at.Format(layout)}}
	}
	return []Badge{}
}
