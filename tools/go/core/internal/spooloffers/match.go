package spooloffers

import (
	"cmp"
	"slices"
	"time"
)

// Out is a spool that came out of an AMS slot.
type Out struct {
	// EventID is the ledger row of its unload.
	EventID, SpoolID string
	At               time.Time
	PrinterID        string
	AmsID, TrayID    int
}

// Emptied is a dry box that a spool left for an AMS slot.
type Emptied struct {
	// EventID is the ledger row of the move out of the box; SpoolID is the spool that left.
	EventID, BoxID, SpoolID string
	// At, PrinterID, AmsID and TrayID are its load.
	At            time.Time
	PrinterID     string
	AmsID, TrayID int
}

// Appeared is a slot that shows a spool with no tag, which no spool is linked to.
type Appeared struct {
	// TrayID is the row of filament_unknown_trays.
	TrayID string
	// First is when the slot first showed it.
	First time.Time
}

// Pair is a spool that came out and where it may have gone: a dry box or an unknown tray.
type Pair struct {
	Out      Out       `json:"out"`
	Emptied  *Emptied  `json:"emptied,omitempty"`
	Appeared *Appeared `json:"appeared,omitempty"`
}

func (p Pair) kind() string {
	if p.Appeared != nil {
		return KindSlot
	}
	return KindBox
}

func (p Pair) key() string {
	if p.Appeared != nil {
		return "slot:" + p.Out.EventID + ":" + p.Appeared.TrayID
	}
	return "box:" + p.Out.EventID + ":" + p.Emptied.EventID
}

// at is the later of the pair's two moments.
func (p Pair) at() time.Time {
	other := p.Out.At
	if p.Appeared != nil {
		other = p.Appeared.First
	} else if p.Emptied != nil {
		other = p.Emptied.At
	}
	if other.After(p.Out.At) {
		return other
	}
	return p.Out.At
}

// gap is how far apart they are.
func (p Pair) gap() time.Duration {
	if p.Appeared != nil {
		return p.Appeared.First.Sub(p.Out.At).Abs()
	}
	return p.Emptied.At.Sub(p.Out.At).Abs()
}

// sameSlot is whether the box's spool went into the slot this one came out of.
func (p Pair) sameSlot() bool {
	return p.Emptied != nil && p.Emptied.PrinterID == p.Out.PrinterID &&
		p.Emptied.AmsID == p.Out.AmsID && p.Emptied.TrayID == p.Out.TrayID
}

// pairs gives every spool that came out with every box that emptied and every slot that showed
// an unknown spool within window of it. A slot shows a spool only after it came out of another
// slot; a box can empty before or after. choose picks among them.
func pairs(outs []Out, boxes []Emptied, slots []Appeared, window time.Duration) []Pair {
	found := []Pair{}
	for _, o := range outs {
		for _, s := range slots {
			if d := s.First.Sub(o.At); d >= 0 && d <= window {
				found = append(found, Pair{Out: o, Appeared: &s})
			}
		}
		for _, b := range boxes {
			if b.SpoolID != o.SpoolID && b.At.Sub(o.At).Abs() <= window {
				found = append(found, Pair{Out: o, Emptied: &b})
			}
		}
	}
	return found
}

// choose gives each spool at most one of its pairs, and each box and each slot at most one
// spool. An unknown spool in a slot goes before a box: the spool is in one place, and the slot
// shows something there. Then the box whose spool took this one's slot, then the nearest in
// time.
func choose[T any](found []T, pair func(T) Pair) []T {
	order := slices.Clone(found)
	slices.SortStableFunc(order, func(x, y T) int {
		a, b := pair(x), pair(y)
		return cmp.Or(
			first(a.Appeared != nil, b.Appeared != nil),
			first(a.sameSlot(), b.sameSlot()),
			cmp.Compare(a.gap(), b.gap()),
			a.Out.At.Compare(b.Out.At),
			cmp.Compare(a.key(), b.key()),
		)
	})
	taken := map[string]bool{}
	out := []T{}
	for _, x := range order {
		p := pair(x)
		place := ""
		if p.Appeared != nil {
			place = "slot:" + p.Appeared.TrayID
		} else {
			place = "box:" + p.Emptied.BoxID
		}
		spool := "spool:" + p.Out.SpoolID
		if taken[spool] || taken[place] {
			continue
		}
		taken[spool], taken[place] = true, true
		out = append(out, x)
	}
	return out
}

// first sorts true before false.
func first(a, b bool) int {
	switch {
	case a == b:
		return 0
	case a:
		return -1
	}
	return 1
}
