package find

import (
	"cmp"
	"encoding/base64"
	"encoding/json"
	"slices"
	"time"
)

// The groupings a client may choose.
const (
	ByCodeThenKind = "code_then_kind"
	ByKind         = "kind"
	ByNone         = "none"
)

// Groupings are every grouping, in a menu's order.
var Groupings = []string{ByCodeThenKind, ByKind, ByNone}

// pageMax is the most hits one section, and one page of a query, holds.
const pageMax = 50

// wants is what the field takes: its kinds and codes, none meaning anything.
type wants struct{ kinds, codes []string }

func (w wants) any() bool { return len(w.kinds) == 0 && len(w.codes) == 0 }

func (w wants) take(c candidate) bool {
	return w.any() || slices.Contains(w.kinds, c.kind) || slices.Contains(w.codes, c.code)
}

// found is one code's candidates; a nil code is the typed text's.
type found struct {
	code  *CodeRef
	cands []candidate
}

// view is how a reply is drawn: what the field takes, the sorts, the grouping and the clock.
type view struct {
	want        wants
	sort        func(kind string) string
	signalOrder []string
	group       string
	now         time.Time
}

// regroup puts every code's candidates in one group when the grouping is not by code.
func (v view) regroup(all []found) []found {
	if v.group == ByCodeThenKind || len(all) == 0 {
		return all
	}
	var one found
	for _, f := range all {
		one.cands = append(one.cands, f.cands...)
	}
	one.cands = merge(one.cands)
	return []found{one}
}

// section is a kind's candidates, in order. total is how many there are before a page's cut.
type section struct {
	kind  string
	sort  Offer
	total int
	cands []candidate
}

// sections splits a group's candidates by kind, each sorted: the asked kinds first, in the
// field's order, then the others in Kinds' order. With grouping none, all are in one.
func (v view) sections(cands []candidate) []section {
	if len(cands) == 0 {
		return nil
	}
	byKind := map[string][]candidate{}
	var kinds []string
	for _, c := range cands {
		kind := c.kind
		if v.group == ByNone {
			kind = ""
		}
		if _, seen := byKind[kind]; !seen {
			kinds = append(kinds, kind)
		}
		byKind[kind] = append(byKind[kind], c)
	}
	place := func(kind string) int {
		if i := slices.Index(v.want.kinds, kind); i >= 0 {
			return i
		}
		if i := slices.Index(Kinds(), kind); i >= 0 {
			return len(v.want.kinds) + i
		}
		return len(v.want.kinds) + len(sources)
	}
	slices.SortStableFunc(kinds, func(a, b string) int { return cmp.Compare(place(a), place(b)) })
	out := make([]section, 0, len(kinds))
	for _, kind := range kinds {
		s := section{kind: kind, total: len(byKind[kind]), cands: byKind[kind]}
		s.sort = Offer{Current: v.sort(kind), Offered: offeredSorts(s.cands)}
		if !slices.Contains(s.sort.Offered, s.sort.Current) {
			s.sort.Current = SortBest
		}
		order(s.cands, s.sort.Current, v.signalOrder)
		out = append(out, s)
	}
	return out
}

// present draws one group's sections. Hits holds at most pageMax of each.
func (v view) present(code *CodeRef, sections []section) Group {
	g := Group{Code: code, Sections: []Section{}}
	for _, s := range sections {
		out := Section{Kind: s.kind, Label: labelOf(s.kind), Count: s.total, Sort: s.sort, Hits: []Hit{}}
		if s.kind == "" {
			out.Label = "Results"
		}
		out.AskedFor = v.want.any() || slices.Contains(v.want.kinds, s.kind) ||
			slices.ContainsFunc(s.cands, func(c candidate) bool { return c.fits })
		out.Folded = !out.AskedFor
		for _, c := range s.cands[:min(len(s.cands), pageMax)] {
			out.Hits = append(out.Hits, v.hit(c))
		}
		g.Sections = append(g.Sections, out)
	}
	return g
}

func (v view) hit(c candidate) Hit {
	return Hit{Ref: c.ref(), Code: c.code, Title: c.title, Subtitle: c.subtitle, Swatch: c.swatch,
		Badges: badge(c.signals, v.now), Match: c.match, Fits: c.fits, Archived: c.archived,
		Strength: c.strength, Kind: c.kind}
}

// acceptOne is the only live thing across every code that fits the field, nil for none or
// several. One thing named by two codes is one. An archived thing never answers by itself, and
// neither does a prefix or a part of a text: an answer may be sent with no person's look, so
// only a label's code, a bound tag or an equal value is one.
func acceptOne(all []found) *Accepted {
	var ref, code string
	exact := false
	for _, f := range all {
		for _, c := range f.cands {
			if !c.fits || c.archived {
				continue
			}
			if c.ref() == ref {
				exact = exact || c.strength <= ExactField
				continue
			}
			if ref != "" {
				return nil
			}
			ref, code, exact = c.ref(), c.code, c.strength <= ExactField
		}
	}
	if !exact {
		return nil
	}
	return &Accepted{Ref: ref, Code: code}
}

// place is where a query's page ended: how many hits came before the next, and the last one.
type place struct {
	Offset int    `json:"o"`
	Last   string `json:"r"`
}

func (p place) cursor() *string {
	raw, _ := json.Marshal(p)
	text := base64.RawURLEncoding.EncodeToString(raw)
	return &text
}

func placeOf(cursor string) (place, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(cursor)
	var p place
	if err != nil || json.Unmarshal(raw, &p) != nil || p.Offset < 0 {
		return place{}, false
	}
	return p, true
}

// page cuts sections to the page after from, over all of them in order. A page starts after
// the last hit of the one before it, wherever that hit is now; when it is gone, at the same
// count. It answers the page's sections and the next page's cursor, nil on the last page.
func page(sections []section, from *place) ([]section, *string) {
	start, at := 0, 0
	if from != nil {
		start = from.Offset
		for _, s := range sections {
			for _, c := range s.cands {
				at++
				if c.ref() == from.Last {
					start = at
				}
			}
		}
	}
	out := []section{}
	at = 0
	var last string
	left := pageMax
	more := false
	for _, s := range sections {
		skip := min(max(start-at, 0), len(s.cands))
		at += len(s.cands)
		rest := s.cands[skip:]
		take := min(left, len(rest))
		more = more || take < len(rest)
		if take == 0 {
			continue
		}
		left -= take
		s.cands = rest[:take]
		last = s.cands[take-1].ref()
		out = append(out, s)
	}
	if !more {
		return out, nil
	}
	return out, place{Offset: start + pageMax - left, Last: last}.cursor()
}
