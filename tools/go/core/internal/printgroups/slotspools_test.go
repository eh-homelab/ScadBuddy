package printgroups

import (
	"testing"
	"time"
)

// The spools a file's prints used, by slot: each LAN start's print_started events, a
// spool's grams from its print_ended uses, the spools of a slot used last first, and no
// other file's uses (#9876).
func TestSlotSpoolsListEachSlotsSpoolsUsedLastFirst(t *testing.T) {
	a := newApp(t)
	a.run("run-1", "library:7", nil, 2*time.Hour, map[string]any{"lan": []any{
		map[string]any{"subtask_name": "plate"},
		map[string]any{"subtask_name": "plate/2"},
	}})
	a.run("run-2", "library:7", nil, time.Hour, map[string]any{"lan": []any{map[string]any{"subtask_name": "plate"}}})
	a.run("run-3", "library:8", nil, time.Hour, map[string]any{"lan": []any{map[string]any{"subtask_name": "plate"}}})
	blue, pink, other := a.spool(), a.spool(), a.spool()
	a.exec(`INSERT INTO filament_spool_events (spool_id, kind, at, delta_g, ref_kind, ref_id, data) VALUES
		($1, 'print_started', '2026-12-01T10:00:00Z', -3, 'print_run', 'run-1/plate/1', '{}'),
		($1, 'print_ended', '2026-12-01T10:20:00Z', -4, 'print_run', 'run-1/plate/1', '{}'),
		($2, 'print_started', '2026-12-01T10:00:00Z', -2, 'print_run', 'run-1/plate/2', '{}'),
		($1, 'print_started', '2026-12-01T11:00:00Z', -3, 'print_run', 'run-1/plate/2/1', '{}'),
		($2, 'print_started', '2026-12-02T10:00:00Z', -3, 'print_run', 'run-2/plate/1', '{}'),
		($3, 'print_started', '2026-12-02T10:00:00Z', -3, 'print_run', 'run-3/plate/1', '{}')`, blue, pink, other)

	var got SlotSpools
	if code := a.get("/api/v1/print-groups/file:library:7/slot-spools", &got); code != 200 {
		t.Fatalf("status %d", code)
	}
	if len(got.Slots) != 2 {
		t.Fatalf("slots %+v", got.Slots)
	}
	one := got.Slots[0]
	if one.SlotID != 1 || one.Total != 2 || len(one.Spools) != 2 {
		t.Fatalf("slot 1 %+v", one)
	}
	// run-2 used pink last; run-1 used blue twice (plate and plate/2), with one end booked.
	if one.Spools[0].SpoolID != pink || one.Spools[0].Prints != 1 || one.Spools[0].UsedG != nil {
		t.Fatalf("slot 1 first %+v", one.Spools[0])
	}
	if b := one.Spools[1]; b.SpoolID != blue || b.Prints != 2 || b.UsedG == nil || *b.UsedG != 4 || b.Material == "" {
		t.Fatalf("slot 1 second %+v", b)
	}
	two := got.Slots[1]
	if two.SlotID != 2 || len(two.Spools) != 1 || two.Spools[0].SpoolID != pink {
		t.Fatalf("slot 2 %+v", two)
	}
	for _, slot := range got.Slots {
		for _, s := range slot.Spools {
			if s.SpoolID == other {
				t.Fatalf("another file's spool %+v", s)
			}
		}
	}
}

// An output's key reads its runs by output id; a file with no booked use answers no slot.
func TestSlotSpoolsOfAnOutputAndOfAFileWithNoUse(t *testing.T) {
	a := newApp(t)
	a.output("out-1", "clip", "Clip")
	a.run("run-1", "out-1", nil, time.Hour, map[string]any{"lan": []any{map[string]any{"subtask_name": "clip"}}})
	spool := a.spool()
	a.exec(`INSERT INTO filament_spool_events (spool_id, kind, at, delta_g, ref_kind, ref_id, data) VALUES
		($1, 'print_started', '2026-12-01T10:00:00Z', -3, 'print_run', 'run-1/clip/3', '{}')`, spool)
	var got SlotSpools
	if code := a.get("/api/v1/print-groups/file:output:out-1/slot-spools", &got); code != 200 {
		t.Fatalf("status %d", code)
	}
	if len(got.Slots) != 1 || got.Slots[0].SlotID != 3 || got.Slots[0].Spools[0].SpoolID != spool {
		t.Fatalf("output %+v", got)
	}
	var none SlotSpools
	if code := a.get("/api/v1/print-groups/file:library:99/slot-spools", &none); code != 200 || none.Slots == nil || len(none.Slots) != 0 {
		t.Fatalf("none %d %+v", code, none)
	}
}

// Only a file's key names a file's slots: a family or a print key is a 422.
func TestSlotSpoolsRefuseAKeyThatIsNoFile(t *testing.T) {
	a := newApp(t)
	for _, key := range []string{"family:keychain", "print:12", "family:library:4", "nonsense"} {
		if code, _ := a.raw("/api/v1/print-groups/" + key + "/slot-spools"); code != 422 {
			t.Fatalf("%s: %d", key, code)
		}
	}
}

// A slot lists at most maxSpoolsPerSlot spools and counts them all.
func TestSlotSpoolsCapEachSlot(t *testing.T) {
	a := newApp(t)
	a.run("run-1", "library:3", nil, time.Hour, map[string]any{"lan": []any{map[string]any{"subtask_name": "p"}}})
	for i := 0; i < maxSpoolsPerSlot+2; i++ {
		a.exec(`INSERT INTO filament_spool_events (spool_id, kind, at, delta_g, ref_kind, ref_id, data) VALUES
			($1, 'print_started', now() - make_interval(mins => $2), -1, 'print_run', 'run-1/p/1', '{}')`, a.spool(), i)
	}
	var got SlotSpools
	if code := a.get("/api/v1/print-groups/file:library:3/slot-spools", &got); code != 200 {
		t.Fatalf("status %d", code)
	}
	if len(got.Slots) != 1 || len(got.Slots[0].Spools) != maxSpoolsPerSlot || got.Slots[0].Total != maxSpoolsPerSlot+2 {
		t.Fatalf("capped %+v", got.Slots)
	}
}
