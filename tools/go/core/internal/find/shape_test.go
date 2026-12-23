package find

import (
	"testing"
)

func place1(n string) candidate {
	return candidate{kind: "location", id: n, strength: Text, details: details{title: "Shelf " + n, code: "L-" + n}}
}

func TestOtherKindsFoldAndDoNotBlockAccept(t *testing.T) {
	v := testView("spool")
	cands := []candidate{place1("1"), place1("2"), spool(7, ExactField, Signals{})}
	g := v.present(nil, v.sections(cands))
	expect(t, len(g.Sections), 2)
	expect(t, g.Sections[0].Kind, "spool")
	expect(t, g.Sections[0].AskedFor && !g.Sections[0].Folded, true)
	expect(t, g.Sections[1].Kind, "location")
	expect(t, g.Sections[1].Count, 2)
	expect(t, g.Sections[1].AskedFor || !g.Sections[1].Folded, false)
	expect(t, acceptOne([]found{{cands: cands}}).Ref, "spool:7")
}

func TestNoFitOpensNoAccept(t *testing.T) {
	v := testView("spool")
	kind := candidate{kind: "spool_type", id: "t", details: details{title: "10101 White", code: "T-1"}}
	g := v.present(nil, v.sections([]candidate{kind}))
	expect(t, len(g.Sections), 1)
	expect(t, g.Sections[0].AskedFor, false)
	if got := acceptOne([]found{{cands: []candidate{kind}}}); got != nil {
		t.Fatal(got)
	}
}

func TestTwoFittingSpoolsAcceptNoneAndOneSpoolByTwoCodesIsOne(t *testing.T) {
	a, b := spool(1, ExactCode, Signals{}), spool(2, ExactCode, Signals{})
	if got := acceptOne([]found{{cands: []candidate{a}}, {cands: []candidate{b}}}); got != nil {
		t.Fatal(got)
	}
	expect(t, acceptOne([]found{{cands: []candidate{a}}, {cands: []candidate{a}}}).Ref, "spool:1")
}

// A part of a text is no answer: one may be sent with no person's look.
func TestAWeakMatchNeverAnswersByItself(t *testing.T) {
	for strength, want := range map[Strength]bool{ExactCode: true, ExactField: true, Prefix: false, Text: false} {
		got := acceptOne([]found{{cands: []candidate{spool(1, strength, Signals{})}}})
		expect(t, got != nil, want)
	}
	// One thing by two codes answers by its stronger match.
	expect(t, acceptOne([]found{{cands: []candidate{spool(1, Text, Signals{})}}, {cands: []candidate{spool(1, ExactCode, Signals{})}}}).Code, "S-1")
}

func TestAFieldOfCodesTakesOnlyThem(t *testing.T) {
	w := wants{codes: []string{"L-1"}}
	expect(t, w.take(place1("1")), true)
	expect(t, w.take(place1("2")), false)
	expect(t, wants{}.take(place1("2")), true)
}

func TestGroupingByKindMergesTheCodes(t *testing.T) {
	v := testView()
	all := []found{{code: &CodeRef{Text: "a"}, cands: []candidate{spool(1, Text, Signals{}), place1("1")}},
		{code: &CodeRef{Text: "b"}, cands: []candidate{spool(1, ExactCode, Signals{})}}}
	v.group = ByKind
	one := v.regroup(all)
	expect(t, len(one), 1)
	expect(t, one[0].code == nil, true)
	expect(t, len(one[0].cands), 2)
	expect(t, one[0].cands[0].strength, ExactCode)
	v.group = ByNone
	g := v.present(nil, v.sections(one[0].cands))
	expect(t, len(g.Sections), 1)
	expect(t, g.Sections[0].Label, "Results")
	v.group = ByCodeThenKind
	expect(t, len(v.regroup(all)), 2)
}

// Every hit comes once over the pages, and a hit that moves or goes away loses no other.
func TestPagesHoldEveryHitOnce(t *testing.T) {
	v := testView("spool", "location")
	var cands []candidate
	for n := range pageMax + 20 {
		cands = append(cands, spool(n+1, Text, Signals{}))
	}
	cands = append(cands, place1("1"))
	seen := map[string]int{}
	var from *place
	pages := 0
	for {
		cut, next := page(v.sections(cands), from)
		pages++
		for _, s := range cut {
			if s.kind == "spool" {
				expect(t, s.total, pageMax+20)
			}
			for _, c := range s.cands {
				seen[c.ref()]++
			}
		}
		if next == nil {
			break
		}
		p, ok := placeOf(*next)
		if !ok {
			t.Fatal("a cursor of its own was refused")
		}
		from = &p
	}
	expect(t, pages, 2)
	expect(t, len(seen), pageMax+21)
	for ref, n := range seen {
		if n != 1 {
			t.Fatalf("%s came %d times", ref, n)
		}
	}
	// The last hit went away: the next page starts at the same count.
	cut, _ := page(v.sections(cands), &place{Offset: pageMax, Last: "spool:gone"})
	expect(t, len(cut[0].cands), 20)
	if _, ok := placeOf("not a cursor"); ok {
		t.Fatal("a bad cursor was taken")
	}
}

func TestSpans(t *testing.T) {
	for _, c := range []struct {
		value, text string
		start, end  int
	}{
		{"Blue Gray", "gray", 5, 9},
		{"06975337032946", "6975337032946", 1, 14},
		{"6975337032946", "06975337032946", 0, 13},
		{"Größe Ünter", "ünter", 6, 11},
	} {
		got := spans(c.value, c.text)
		if len(got) != 1 || got[0] != [2]int{c.start, c.end} {
			t.Errorf("%q in %q: %v", c.text, c.value, got)
		}
	}
	expect(t, len(spans("abc", "x")), 0)
}
