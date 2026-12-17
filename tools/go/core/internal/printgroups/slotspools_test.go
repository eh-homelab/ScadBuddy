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

// A start the run settled as not used (not_applied) is no use, and a start whose estimate
// Bambuddy's usage covered counts on the spool Bambuddy booked, with its grams (#10637).
func TestSlotSpoolsCountTheSpoolTheSettlementBooked(t *testing.T) {
	a := newApp(t)
	a.run("run-1", "library:5", nil, time.Hour, map[string]any{"lan": []any{map[string]any{"subtask_name": "p"}}})
	failed, estimate, booked := a.spool(), a.spool(), a.spool()
	bbEvent := a.one(`INSERT INTO filament_spool_events (spool_id, kind, at, delta_g, ref_kind, ref_id, data)
		VALUES ($1, 'print_ended', '2026-12-01T10:30:00Z', -7, 'bb_usage', '41', '{"job": "p", "basis": "bb_usage"}')
		RETURNING id::text`, booked)
	a.exec(`INSERT INTO filament_spool_events (spool_id, kind, at, delta_g, ref_kind, ref_id, data) VALUES
		($1, 'print_started', '2026-12-01T09:00:00Z', -3, 'print_run', 'run-1/p/1', '{}'),
		($1, 'print_ended', '2026-12-01T09:20:00Z', 0, 'print_run', 'run-1/p/1', '{"basis": "not_applied"}'),
		($2, 'print_started', '2026-12-01T10:00:00Z', -3, 'print_run', 'run-1/p/2', '{}'),
		($2, 'print_ended', '2026-12-01T10:30:00Z', 0, 'print_run', 'run-1/p/2',
			jsonb_build_object('basis', 'covered', 'job', 'p', 'covered_by', $3::text))`, failed, estimate, bbEvent)

	var got SlotSpools
	if code := a.get("/api/v1/print-groups/file:library:5/slot-spools", &got); code != 200 {
		t.Fatalf("status %d", code)
	}
	if len(got.Slots) != 1 || got.Slots[0].SlotID != 2 {
		t.Fatalf("a not_applied start is no use: %+v", got.Slots)
	}
	two := got.Slots[0]
	if len(two.Spools) != 1 || two.Total != 1 {
		t.Fatalf("slot 2 %+v", two)
	}
	if s := two.Spools[0]; s.SpoolID != booked || s.Prints != 1 || s.UsedG == nil || *s.UsedG != 7 {
		t.Fatalf("a covered start counts on Bambuddy's spool: %+v", s)
	}
}

// A covered end whose data.covered_by is no uuid, or names no print_ended event, still
// counts the start on its own spool, with no grams: the covered end books none (#10644).
func TestSlotSpoolsCountACoveredStartWhoseCoverIsGoneOnItsOwnSpool(t *testing.T) {
	a := newApp(t)
	a.run("run-1", "library:9", nil, time.Hour, map[string]any{"lan": []any{map[string]any{"subtask_name": "p"}}})
	badID, gone := a.spool(), a.spool()
	a.exec(`INSERT INTO filament_spool_events (spool_id, kind, at, delta_g, ref_kind, ref_id, data) VALUES
		($1, 'print_started', '2026-12-01T09:00:00Z', -3, 'print_run', 'run-1/p/1', '{}'),
		($1, 'print_ended', '2026-12-01T09:20:00Z', 0, 'print_run', 'run-1/p/1', '{"basis": "covered", "covered_by": "41"}'),
		($2, 'print_started', '2026-12-01T10:00:00Z', -3, 'print_run', 'run-1/p/2', '{}'),
		($2, 'print_ended', '2026-12-01T10:30:00Z', 0, 'print_run', 'run-1/p/2',
			jsonb_build_object('basis', 'covered', 'covered_by', gen_random_uuid()::text))`, badID, gone)

	var got SlotSpools
	if code := a.get("/api/v1/print-groups/file:library:9/slot-spools", &got); code != 200 {
		t.Fatalf("status %d", code)
	}
	if len(got.Slots) != 2 {
		t.Fatalf("each start counts on a slot: %+v", got.Slots)
	}
	for i, want := range []string{badID, gone} {
		slot := got.Slots[i]
		if slot.SlotID != i+1 || len(slot.Spools) != 1 {
			t.Fatalf("slot %d %+v", i+1, slot)
		}
		if s := slot.Spools[0]; s.SpoolID != want || s.Prints != 1 || s.UsedG != nil {
			t.Fatalf("slot %d counts on its own spool with no grams: %+v", i+1, s)
		}
	}
}

// A start whose cover is gone and a booked start on one spool and slot count as two
// prints, with the booked grams only (#10649).
func TestSlotSpoolsSumABookedStartBesideOneWhoseCoverIsGone(t *testing.T) {
	a := newApp(t)
	lan := map[string]any{"lan": []any{map[string]any{"subtask_name": "p"}}}
	a.run("run-1", "library:9", nil, time.Hour, lan)
	a.run("run-2", "library:9", nil, time.Hour, lan)
	spool := a.spool()
	a.exec(`INSERT INTO filament_spool_events (spool_id, kind, at, delta_g, ref_kind, ref_id, data) VALUES
		($1, 'print_started', '2026-12-01T09:00:00Z', -3, 'print_run', 'run-1/p/1', '{}'),
		($1, 'print_ended', '2026-12-01T09:20:00Z', 0, 'print_run', 'run-1/p/1',
			jsonb_build_object('basis', 'covered', 'covered_by', gen_random_uuid()::text)),
		($1, 'print_started', '2026-12-01T10:00:00Z', -3, 'print_run', 'run-2/p/1', '{}'),
		($1, 'print_ended', '2026-12-01T10:30:00Z', -5, 'print_run', 'run-2/p/1', '{}')`, spool)

	var got SlotSpools
	if code := a.get("/api/v1/print-groups/file:library:9/slot-spools", &got); code != 200 {
		t.Fatalf("status %d", code)
	}
	if len(got.Slots) != 1 || got.Slots[0].SlotID != 1 || len(got.Slots[0].Spools) != 1 {
		t.Fatalf("one slot with one spool: %+v", got.Slots)
	}
	if s := got.Slots[0].Spools[0]; s.SpoolID != spool || s.Prints != 2 || s.UsedG == nil || *s.UsedG != 5 {
		t.Fatalf("both starts count, with the booked grams: %+v", s)
	}
}

// A spool's colour comes from its type when it names none, and an archived spool says so.
func TestSlotSpoolsTakeTheTypesColourAndSayArchived(t *testing.T) {
	a := newApp(t)
	a.run("run-1", "library:6", nil, time.Hour, map[string]any{"lan": []any{map[string]any{"subtask_name": "p"}}})
	typed := a.one(`WITH t AS (
			INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, colour_name)
			SELECT 'T-10637', id, '#112233FF', 1000, 'Jade' FROM filament_materials ORDER BY name LIMIT 1
			RETURNING id, material_id)
		INSERT INTO filament_spools (type_id, material_id, label_weight_g, archived_at)
		SELECT id, material_id, 1000, now() FROM t RETURNING id::text`)
	a.exec(`INSERT INTO filament_spool_events (spool_id, kind, at, delta_g, ref_kind, ref_id, data) VALUES
		($1, 'print_started', '2026-12-01T10:00:00Z', -3, 'print_run', 'run-1/p/1', '{}')`, typed)

	var got SlotSpools
	if code := a.get("/api/v1/print-groups/file:library:6/slot-spools", &got); code != 200 {
		t.Fatalf("status %d", code)
	}
	if len(got.Slots) != 1 || len(got.Slots[0].Spools) != 1 {
		t.Fatalf("slots %+v", got.Slots)
	}
	s := got.Slots[0].Spools[0]
	if s.ColourName == nil || *s.ColourName != "Jade" || s.RGBA == nil || *s.RGBA != "#112233FF" || !s.Archived {
		t.Fatalf("type's colour and archived: %+v", s)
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
