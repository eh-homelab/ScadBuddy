package find

import (
	"fmt"
	"testing"
	"time"
)

var noon = time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)

func ago(d time.Duration) *time.Time { at := noon.Add(-d); return &at }

func spool(n int, strength Strength, s Signals) candidate {
	return candidate{kind: "spool", id: fmt.Sprint(n), strength: strength, fits: true,
		details: details{number: n, code: fmt.Sprintf("S-%d", n), signals: s}}
}

func codesOf(cands []candidate) string {
	out := ""
	for _, c := range cands {
		out += c.code + " "
	}
	return out
}

func testView(kinds ...string) view {
	return view{want: wants{kinds: kinds}, sort: func(string) string { return SortBest },
		signalOrder: []string{"in_use", "last_used", "purchased"}, group: ByCodeThenKind, now: noon}
}

func TestStrengthBeatsRecency(t *testing.T) {
	cands := []candidate{spool(1, Text, Signals{InUse: "AMS-A slot 1", LastUsed: ago(0)}), spool(2, ExactField, Signals{}),
		spool(3, Prefix, Signals{LastUsed: ago(0)})}
	order(cands, SortBest, testView().signalOrder)
	expect(t, codesOf(cands), "S-2 S-3 S-1 ")
}

func TestBestIsInUseThenLastUsedThenPurchased(t *testing.T) {
	cands := []candidate{spool(1, Text, Signals{}), spool(2, Text, Signals{Purchased: ago(time.Hour)}),
		spool(3, Text, Signals{LastUsed: ago(48 * time.Hour)}), spool(4, Text, Signals{LastUsed: ago(time.Hour)}),
		spool(5, Text, Signals{InUse: "AMS-A slot 1"}), spool(6, Text, Signals{})}
	order(cands, SortBest, testView().signalOrder)
	expect(t, codesOf(cands), "S-5 S-4 S-3 S-2 S-6 S-1 ")
}

func TestOldestPurchaseFirstForLoad(t *testing.T) {
	left := 12.0
	cands := []candidate{spool(1, ExactField, Signals{Purchased: ago(time.Hour)}), spool(2, ExactField, Signals{}),
		spool(3, ExactField, Signals{Purchased: ago(99 * time.Hour), GramsLeft: &left})}
	order(cands, SortOldestPurchase, nil)
	expect(t, codesOf(cands), "S-3 S-1 S-2 ")
	order(cands, SortLeastLeft, nil)
	expect(t, codesOf(cands), "S-3 S-2 S-1 ")
	expect(t, fmt.Sprint(offeredSorts(cands)), "[best newest_purchase oldest_purchase least_left]")
}

func TestArchivedRanksLastAndNeverAccepts(t *testing.T) {
	old := spool(1, ExactCode, Signals{InUse: "AMS-A slot 1"})
	old.archived = true
	cands := []candidate{old, spool(2, ExactCode, Signals{})}
	order(cands, SortBest, testView().signalOrder)
	expect(t, codesOf(cands), "S-2 S-1 ")
	if got := acceptOne([]found{{cands: []candidate{old}}}); got != nil {
		t.Fatalf("an archived spool answered: %v", got)
	}
	expect(t, acceptOne([]found{{cands: cands}}).Ref, "spool:2")
}

func TestBadgeShowsTheTopSignal(t *testing.T) {
	for want, s := range map[string]Signals{
		"In AMS-B slot 2 now": {InUse: "AMS-B slot 2", LastUsed: ago(0)},
		"Used today":          {LastUsed: ago(time.Hour), Purchased: ago(0)},
		"Used yesterday":      {LastUsed: ago(25 * time.Hour)},
		"Used 3 days ago":     {LastUsed: ago(73 * time.Hour)},
		"Bought Nov 20":       {Purchased: ago(32 * 24 * time.Hour), Bought: true},
		"Added Dec 22, 2025":  {Purchased: ago(365 * 24 * time.Hour)},
	} {
		expect(t, badge(s, noon)[0].Text, want)
	}
	expect(t, len(badge(Signals{}, noon)), 0)
}

func TestSlotLabels(t *testing.T) {
	one, two := 1, 1
	expect(t, slot(&one, &two), "AMS-B slot 2")
	expect(t, slot(&one, nil), "")
}
