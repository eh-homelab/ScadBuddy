package printgroups

import (
	"testing"
	"time"
)

func ptr[T any](v T) *T { return &v }

var t0 = time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

func copyOf(id string, minutes int, status string) Copy {
	return Copy{ID: id, At: t0.Add(time.Duration(minutes) * time.Minute), Status: status}
}

func TestGroupsGatherCopiesByKeyNewestFirst(t *testing.T) {
	roots := Roots(map[string]string{"copy": "root"})
	a := copyOf("a", 10, StatusCompleted)
	a.OutputID, a.Slug, a.ArchiveID, a.OutputName = ptr("o1"), ptr("root"), ptr(int64(1)), ptr("Root A")
	b := copyOf("b", 30, StatusFailed)
	b.OutputID, b.Slug, b.ArchiveID, b.OutputName = ptr("o2"), ptr("copy"), ptr(int64(2)), ptr("Copy B")
	c := copyOf("c", 20, StatusQueued)
	c.LibraryFileID, c.LibraryFileName = ptr(int64(5)), ptr("bracket.3mf")
	d := copyOf("d", 5, StatusUnknown)
	d.Slug, d.ArchiveID, d.LinkName = ptr("widget"), ptr(int64(4)), ptr("widget print")
	lost := copyOf("e", 40, StatusQueued)
	lost.Slug = ptr("widget")
	copies := []Copy{lost, b, c, a, d}

	file := groupCopies(copies, ByFile, roots)
	keys := []string{}
	for _, g := range file {
		keys = append(keys, g.key.String())
	}
	want := []string{"file:output:o2", "file:library:5", "file:output:o1", "print:4"}
	if len(keys) != len(want) {
		t.Fatalf("file keys %v, want %v", keys, want)
	}
	for i := range want {
		if keys[i] != want[i] {
			t.Fatalf("file keys %v, want %v", keys, want)
		}
	}

	family := groupCopies(copies, ByFamily, roots)
	if len(family) != 3 || family[0].key.String() != "family:widget" || family[1].key.String() != "family:root" ||
		len(family[1].copies) != 2 || family[1].copies[0].ID != "b" || family[2].key.String() != "family:library:5" {
		t.Fatalf("family groups %+v", family)
	}
}

func TestAGroupCountsItsCopies(t *testing.T) {
	p1, p2 := "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
	mk := func(id string, min int, status string, printer *string, printerID *int64, secs *int64, grams *float64) Copy {
		c := copyOf(id, min, status)
		c.OutputID, c.Slug, c.OutputName = ptr("o1"), ptr("keychain"), ptr("Keychain")
		c.Printer, c.PrinterID, c.Seconds, c.FilamentGrams = printer, printerID, secs, grams
		c.Cover = &Cover{Kind: "thumbnail", URL: "/api/v1/outputs/o1/thumbnail", FullURL: "/api/v1/outputs/o1/thumbnail"}
		return c
	}
	copies := []Copy{
		mk("q", 60, StatusQueued, &p1, nil, nil, nil),
		mk("p", 50, StatusPrinting, &p1, ptr(int64(1)), nil, nil),
		mk("d1", 40, StatusCompleted, &p1, ptr(int64(1)), ptr(int64(100)), ptr(2.5)),
		mk("d2", 30, StatusCompleted, &p2, nil, ptr(int64(201)), nil),
		mk("d3", 25, StatusCompleted, &p2, nil, nil, ptr(1.0)),
		mk("f", 20, StatusFailed, &p2, nil, ptr(int64(5000)), ptr(0.5)),
		mk("c", 10, StatusCancelled, nil, nil, nil, nil),
		mk("u", 5, StatusUnknown, nil, ptr(int64(9)), nil, nil),
	}
	copies[2].ArchiveID = ptr(int64(77))
	groups := groupCopies(copies, ByFile, nil)
	if len(groups) != 1 {
		t.Fatalf("groups %+v", groups)
	}
	g := buildGroup(groups[0], ByFile, nil, true)
	n := g.Counts
	if n.Total != 8 || n.Done != 3 || n.Failed != 1 || n.Cancelled != 1 || n.Printing != 1 || n.Queued != 1 || n.Unknown != 1 {
		t.Fatalf("counts %+v", n)
	}
	if n.SuccessPercent == nil || *n.SuccessPercent != 60 {
		t.Fatalf("success %v", n.SuccessPercent)
	}
	if n.AverageSeconds == nil || *n.AverageSeconds != 151 {
		t.Fatalf("average %v", n.AverageSeconds)
	}
	if n.FilamentGrams == nil || *n.FilamentGrams != 4 {
		t.Fatalf("grams %v", n.FilamentGrams)
	}
	if g.Key != "file:output:o1" || g.Level != ByFile || g.Name != "Keychain" || str(g.Slug) != "keychain" ||
		str(g.OutputID) != "o1" || g.LibraryFileID != nil || g.Cover == nil || !g.NewestAt.Equal(t0.Add(time.Hour)) ||
		g.NewestArchiveID == nil || *g.NewestArchiveID != 77 || !g.CountedAll {
		t.Fatalf("group %+v", g)
	}
	// Printers: by registry uuid, else Bambuddy id; queued copies are not counted.
	if len(g.Printers) != 3 {
		t.Fatalf("printers %+v", g.Printers)
	}
	byKey := map[string]GroupPrinter{}
	for _, p := range g.Printers {
		k := str(p.Printer)
		if p.Printer == nil && p.PrinterID != nil {
			k = "bb"
		}
		byKey[k] = p
	}
	if p := byKey[p1]; p.Done != 1 || p.Failed != 0 || !p.Printing || p.PrinterID == nil || *p.PrinterID != 1 {
		t.Fatalf("p1 %+v", p)
	}
	if p := byKey[p2]; p.Done != 2 || p.Failed != 1 || p.Printing {
		t.Fatalf("p2 %+v", p)
	}
	if p := byKey["bb"]; p.Done != 0 || p.PrinterID == nil || *p.PrinterID != 9 {
		t.Fatalf("bb %+v", p)
	}
}

func TestAGroupWithNothingFinishedHasNoRates(t *testing.T) {
	g := buildGroup(&bucket{key: Key{ByFile, KindLibrary, "3"}, copies: []Copy{copyOf("x", 0, StatusUnknown)}}, ByFile, nil, false)
	if g.Counts.SuccessPercent != nil || g.Counts.AverageSeconds != nil || g.Counts.FilamentGrams != nil || g.CountedAll ||
		g.Name != "file:library:3" || g.NewestArchiveID != nil || g.Printers == nil {
		t.Fatalf("group %+v", g)
	}
}

func TestAFamilyIsNamedByItsRoot(t *testing.T) {
	c := copyOf("x", 0, StatusCompleted)
	c.OutputID, c.Slug, c.OutputName = ptr("o9"), ptr("copy"), ptr("Copy output")
	b := &bucket{key: Key{ByFamily, KindFamily, "root"}, copies: []Copy{c}}
	if g := buildGroup(b, ByFamily, map[string]string{"root": "Root template"}, true); g.Name != "Root template" ||
		str(g.Slug) != "root" || g.OutputID != nil {
		t.Fatalf("named %+v", g)
	}
	if g := buildGroup(b, ByFamily, nil, true); g.Name != "root" {
		t.Fatalf("gone root %+v", g)
	}
	lib := copyOf("y", 0, StatusCompleted)
	lib.LibraryFileID, lib.LibraryFileName = ptr(int64(4)), ptr("bracket.3mf")
	if g := buildGroup(&bucket{key: Key{ByFamily, KindLibrary, "4"}, copies: []Copy{lib}}, ByFamily, nil, true); g.Name != "bracket.3mf" ||
		g.Slug != nil || g.LibraryFileID == nil || *g.LibraryFileID != 4 {
		t.Fatalf("library family %+v", g)
	}
}

func TestPagesFollowTheCursor(t *testing.T) {
	var groups []Group
	for i, k := range []string{"a", "b", "c", "d", "e"} {
		groups = append(groups, Group{Key: k, NewestAt: t0.Add(-time.Duration(i/2) * time.Minute)})
	}
	var seen []string
	cursor := ""
	for range 10 {
		items, next, err := pageGroups(groups, cursor, 2)
		if err != nil {
			t.Fatal(err)
		}
		for _, g := range items {
			seen = append(seen, g.Key)
		}
		if next == nil {
			break
		}
		cursor = *next
	}
	if len(seen) != 5 || seen[0] != "a" || seen[4] != "e" {
		t.Fatalf("seen %v", seen)
	}
	for _, bad := range []string{"x", "e30", "!!!", encodeCursor(cursorAt{At: "nope", ID: "a"})} {
		if _, _, err := pageGroups(groups, bad, 2); err == nil {
			t.Errorf("cursor %q was taken", bad)
		}
	}
}

func TestCopyPagesFollowTheCursor(t *testing.T) {
	copies := []Copy{copyOf("b", 1, StatusQueued), copyOf("a", 1, StatusQueued), copyOf("c", 0, StatusQueued)}
	sortCopies(copies)
	items, next, err := pageCopies(copies, "", 2)
	if err != nil || len(items) != 2 || items[0].ID != "a" || items[1].ID != "b" || next == nil {
		t.Fatalf("first %+v %v %v", items, next, err)
	}
	items, next, err = pageCopies(copies, *next, 2)
	if err != nil || len(items) != 1 || items[0].ID != "c" || next != nil {
		t.Fatalf("second %+v %v %v", items, next, err)
	}
}
