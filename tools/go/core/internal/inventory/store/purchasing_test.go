package store

import "testing"

// plateGrams ports tests/filament/test_suppliers.py
// test_stats_consumed_counts_a_paired_plate_once: a plate that ScadBuddy and Bambuddy both
// booked counts once, by Bambuddy's grams; a covered end counts nothing, a not_applied one
// 0 g; an unpaired ScadBuddy end counts.
func TestAPairedPlateCountsOnce(t *testing.T) {
	g := func(v float64) *float64 { return &v }
	s := func(v string) *string { return &v }
	events := []plateEvent{
		{kind: "print_started", deltaG: g(-40), refKind: s(printRun), refID: s("run/job-1/0")},
		{kind: "print_ended", deltaG: g(-40), refKind: s(printRun), refID: s("run/job-1/0")},
		{kind: "print_ended", deltaG: g(-42), refKind: s(bbUsage), data: map[string]any{"job": "job-1"}},
		{kind: "print_ended", deltaG: g(-10), refKind: s(printRun), refID: s("run/job-2/0")},
		{kind: "print_ended", deltaG: g(-7), refKind: s(printRun), refID: s("run/job-3/0"), data: map[string]any{"basis": "covered"}},
		{kind: "print_ended", deltaG: g(-9), refKind: s(printRun), refID: s("run/job-4/0"), data: map[string]any{"basis": "not_applied"}},
		{kind: "print_ended", deltaG: nil, refKind: s("other")},
	}
	if got := plateGrams(events); got != 52 {
		t.Fatalf("grams %v, want 52", got)
	}
}
