package printgroups

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

// seed writes ScadBuddy's own print records as the API writes them.
type seed struct {
	t    *testing.T
	pool *pgxpool.Pool
}

func newSeed(t *testing.T) *seed { return &seed{t: t, pool: testdb.New(t)} }

func (s *seed) exec(sql string, args ...any) {
	s.t.Helper()
	if _, err := s.pool.Exec(context.Background(), sql, args...); err != nil {
		s.t.Fatal(err)
	}
}

func (s *seed) one(sql string, args ...any) string {
	s.t.Helper()
	var out string
	if err := s.pool.QueryRow(context.Background(), sql, args...).Scan(&out); err != nil {
		s.t.Fatal(err)
	}
	return out
}

func (s *seed) printer(name string, bambuddyID any) string {
	s.t.Helper()
	return s.one(`INSERT INTO printers (id, serial, name, bambuddy_printer_id) VALUES (gen_random_uuid(), $1, $1, $2)
		RETURNING id::text`, name, bambuddyID)
}

func (s *seed) output(id, slug, name string) {
	s.t.Helper()
	meta, _ := json.Marshal(map[string]any{"id": id, "slug": slug, "name": name})
	s.exec(`INSERT INTO outputs (output_id, slug, meta, params, created_at) VALUES ($1, $2, $3, '{"text":"hello"}', now())`,
		id, slug, string(meta))
}

func (s *seed) template(id, name string, upstream string) {
	s.t.Helper()
	meta := map[string]any{"name": name}
	if upstream != "" {
		meta["upstream"] = map[string]any{"id": upstream}
	}
	by, _ := json.Marshal(meta)
	s.exec(`INSERT INTO templates (template_id, origin, meta, name, updated_at, has_readme, files_stamp)
		VALUES ($1, 'mine', $2, $3, now(), false, 'x')`, id, string(by), name)
}

// run is a print run made ago before now, with result.
func (s *seed) run(id, subject string, printer any, ago time.Duration, result map[string]any) {
	s.t.Helper()
	var by any
	if result != nil {
		b, _ := json.Marshal(result)
		by = string(b)
	}
	s.exec(`INSERT INTO print_runs (id, output_id, idempotency_key, status, result, created_at, printer)
		VALUES ($1, $2, $1, 'succeeded', $3, now() - make_interval(secs => $4), $5::uuid)`,
		id, subject, by, ago.Seconds(), printer)
}

func (s *seed) outcome(run, outcome string, settled time.Time) {
	s.t.Helper()
	s.exec(`INSERT INTO print_outcomes (run_id, subject, slug, outcome, settled_at) VALUES ($1, 'x', 'x', $2, $3)`,
		run, outcome, settled)
}

func (s *seed) link(subject string, archive int64, matchedBy string, queueItem any, printerID any) {
	s.t.Helper()
	s.exec(`INSERT INTO print_links (subject, archive_id, matched_by, queue_item_id, printer_id, name)
		VALUES ($1, $2, $3, $4, $5, 'link name')`, subject, archive, matchedBy, queueItem, printerID)
}

func (s *seed) send(queueItem int64, subject string, run any, printerID any, gone bool) {
	s.t.Helper()
	s.exec(`INSERT INTO print_sends (queue_item_id, subject, run_id, printer_id, gone) VALUES ($1, $2, $3, $4, $5)`,
		queueItem, subject, run, printerID, gone)
}

func (s *seed) spool() string {
	s.t.Helper()
	return s.one(`INSERT INTO filament_spools (material_id, label_weight_g)
		SELECT id, 1000 FROM filament_materials ORDER BY name LIMIT 1 RETURNING id::text`)
}

func (s *seed) read(f Filters) []Copy {
	s.t.Helper()
	copies, capped, err := readCopies(context.Background(), s.pool, f, MaxCopies)
	if err != nil {
		s.t.Fatal(err)
	}
	if capped {
		s.t.Fatal("capped")
	}
	return copies
}

func byID(copies []Copy) map[string]Copy {
	out := map[string]Copy{}
	for _, c := range copies {
		out[c.ID] = c
	}
	return out
}

func str(p *string) string {
	if p == nil {
		return "<nil>"
	}
	return *p
}

func at(s string) time.Time {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		panic(err)
	}
	return t
}

// A Bambuddy-queue print: the owner link's archive, its run through the send, one outcome
// for each of the run's archives, the printer by the run's uuid, grams from bb_usage.
func TestABambuddyQueuePrintTakesItsRunsOutcome(t *testing.T) {
	s := newSeed(t)
	p := s.printer("H2C", 1)
	s.output("out-1", "keychain", "Keychain A")
	s.run("run-1", "out-1", p, time.Hour, nil)
	s.outcome("run-1", "finished", at("2026-12-01T12:00:00Z"))
	s.send(100, "output:out-1", "run-1", 1, false)
	s.send(101, "output:out-1", "run-1", 1, false)
	s.link("output:out-1", 7, "queue_item", 100, 1)
	s.link("output:out-1", 8, "queue_item", 101, 1)
	spool := s.spool()
	s.exec(`INSERT INTO filament_spool_events (spool_id, kind, delta_g, ref_kind, ref_id, data)
		VALUES ($1, 'print_ended', -12.5, 'bb_usage', '55', '{"bb_archive_id": 7}'),
		       ($1, 'print_ended', -2.5, 'bb_usage', '56', '{"bb_archive_id": 7}'),
		       ($1, 'print_ended', -9, 'bb_usage', '57', '{"bb_archive_id": null}')`, spool)

	got := byID(s.read(Filters{}))
	if len(got) != 2 {
		t.Fatalf("copies %v", got)
	}
	c := got["archive:7"]
	if c.Status != StatusCompleted || str(c.RunID) != "run-1" || str(c.Printer) != p || str(c.PrinterName) != "H2C" ||
		c.PrinterID == nil || *c.PrinterID != 1 || str(c.OutputName) != "Keychain A" || str(c.Slug) != "keychain" {
		t.Fatalf("copy %+v", c)
	}
	if c.FilamentGrams == nil || *c.FilamentGrams != 15 || c.Seconds != nil {
		t.Fatalf("grams %v seconds %v", c.FilamentGrams, c.Seconds)
	}
	if c.EndedAt == nil || !c.EndedAt.Equal(at("2026-12-01T12:00:00Z")) || c.Cover == nil ||
		c.Cover.URL != "/api/v1/outputs/out-1/thumbnail" {
		t.Fatalf("ended %v cover %+v", c.EndedAt, c.Cover)
	}
	if g := got["archive:8"]; g.Status != StatusCompleted || g.FilamentGrams != nil {
		t.Fatalf("second archive %+v", g)
	}
}

// One archive with links of an output, a library file and an import is one copy, the
// output's (print_links.py _OWNER_ORDER).
func TestAnArchiveIsCountedOnceByItsOwner(t *testing.T) {
	s := newSeed(t)
	s.output("out-1", "keychain", "Keychain")
	s.link("model:keychain", 9, "import", nil, nil)
	s.link("library:4", 9, "content_hash", nil, nil)
	s.link("output:out-1", 9, "content_hash", nil, nil)
	copies := s.read(Filters{})
	if len(copies) != 1 || copies[0].Subject != "output:out-1" || copies[0].Status != StatusUnknown {
		t.Fatalf("copies %+v", copies)
	}
}

// A link whose output row is gone is skipped; an import onto a model stands with the
// model as its slug and an unknown status.
func TestAGoneOutputIsSkippedAndAnImportIsUnknown(t *testing.T) {
	s := newSeed(t)
	s.link("output:gone", 1, "content_hash", nil, nil)
	s.link("model:widget", 2, "import", nil, 3)
	copies := s.read(Filters{})
	if len(copies) != 1 || copies[0].Subject != "model:widget" || str(copies[0].Slug) != "widget" ||
		copies[0].Status != StatusUnknown || copies[0].OutputID != nil || copies[0].PrinterID == nil {
		t.Fatalf("copies %+v", copies)
	}
}

// A LAN run's starts are each a copy: one with an archive keeps its archive id; each
// takes its own ended, and the last takes the run's outcome. Seconds and grams follow
// lan_facts for each start.
func TestLanStartsAreCopiesWithTheirOwnFacts(t *testing.T) {
	s := newSeed(t)
	p := s.printer("P1S", nil)
	s.output("out-2", "badge", "Badge")
	s.run("run-2", "out-2", p, 2*time.Hour, map[string]any{"lan": []any{
		map[string]any{"subtask_name": "badge-1", "started_at": "2026-12-01T10:00:00Z", "ended": "done",
			"ended_at": "2026-12-01T10:30:00Z", "grams_by_slot": map[string]any{"1": 4.5, "2": 0.5}},
		map[string]any{"subtask_name": "badge-2", "started_at": "2026-12-01T10:40:00Z",
			"grams_by_slot": map[string]any{"1": 4.0}},
	}})
	s.outcome("run-2", "failed", at("2026-12-01T11:00:00Z"))
	s.exec(`INSERT INTO lan_print_archives (archive_id, run_id, subtask_name) VALUES (30, 'run-2', 'badge-1')`)
	s.link("output:out-2", 30, "content_hash", nil, 5)

	got := byID(s.read(Filters{}))
	if len(got) != 2 {
		t.Fatalf("copies %v", got)
	}
	first := got["lan:run-2:1"]
	if first.ArchiveID == nil || *first.ArchiveID != 30 || first.Status != StatusCompleted ||
		first.Seconds == nil || *first.Seconds != 1800 || first.FilamentGrams == nil || *first.FilamentGrams != 5 ||
		str(first.Printer) != p || first.PrinterID == nil || *first.PrinterID != 5 {
		t.Fatalf("first %+v", first)
	}
	second := got["lan:run-2:2"]
	if second.ArchiveID != nil || second.Status != StatusFailed || second.Seconds == nil || *second.Seconds != 1200 ||
		second.FilamentGrams != nil || !second.At.Equal(at("2026-12-01T10:40:00Z")) {
		t.Fatalf("second %+v", second)
	}
}

// A start with no outcome is printing while its run is newer than OpenRunWindow, and
// unknown after it. A start whose started_at is not a time reads, timed by its run.
func TestAnOpenStartIsPrintingOnlyInsideTheWindow(t *testing.T) {
	s := newSeed(t)
	s.output("out-3", "tag", "Tag")
	s.run("new", "out-3", nil, time.Hour, map[string]any{"lan": []any{
		map[string]any{"subtask_name": "a", "started_at": "2026-02-30T10:00:00Z"}}})
	s.run("old", "out-3", nil, OpenRunWindow+time.Hour, map[string]any{"lan": []any{
		map[string]any{"subtask_name": "b", "started_at": "2026-11-01T10:00:00Z"}}})
	s.run("bad", "out-3", nil, time.Hour, map[string]any{"lan": "not a list"})
	got := byID(s.read(Filters{}))
	if len(got) != 2 {
		t.Fatalf("copies %v", got)
	}
	if c := got["lan:new:1"]; c.Status != StatusPrinting || c.StartedAt == nil || c.Seconds != nil {
		t.Fatalf("new %+v", c)
	}
	if c := got["lan:old:1"]; c.Status != StatusUnknown {
		t.Fatalf("old %+v", c)
	}
}

// With no sliced grams, a start's grams are what the ledger booked when every use ended
// applied; its end is the report's that timed a use.
func TestLanGramsFromTheLedgerAndATimedEnd(t *testing.T) {
	s := newSeed(t)
	s.output("out-4", "clip", "Clip")
	s.run("run-4", "out-4", nil, time.Hour, map[string]any{"lan": []any{
		map[string]any{"subtask_name": "clip", "started_at": "2026-12-01T10:00:00Z"},
		map[string]any{"subtask_name": "clip/2", "started_at": "2026-12-01T11:00:00Z"},
	}})
	a, b := s.spool(), s.spool()
	s.exec(`INSERT INTO filament_spool_events (spool_id, kind, at, delta_g, ref_kind, ref_id, data) VALUES
		($1, 'print_started', '2026-12-01T10:00:00Z', -3, 'print_run', 'run-4/clip/1', '{}'),
		($1, 'print_ended', '2026-12-01T10:20:00Z', -3, 'print_run', 'run-4/clip/1', '{"basis":"sliced","ended":"report"}'),
		($2, 'print_started', '2026-12-01T10:00:00Z', -2, 'print_run', 'run-4/clip/2', '{}'),
		($2, 'print_ended', '2026-12-01T10:25:00Z', -2, 'print_run', 'run-4/clip/2', '{"basis":"sliced"}'),
		($2, 'print_started', '2026-12-01T11:00:00Z', -7, 'print_run', 'run-4/clip/2/1', '{}')`, a, b)
	got := byID(s.read(Filters{}))
	first := got["lan:run-4:1"]
	if first.FilamentGrams == nil || *first.FilamentGrams != 5 || first.Seconds == nil || *first.Seconds != 1200 {
		t.Fatalf("first %+v grams %v seconds %v", first, first.FilamentGrams, first.Seconds)
	}
	// clip/2's use is still open: no grams. It is the last start with no settle: no end.
	second := got["lan:run-4:2"]
	if second.FilamentGrams != nil || second.Seconds != nil || second.EndedAt != nil || second.Status != StatusPrinting {
		t.Fatalf("second %+v", second)
	}
}

// Queued copies: the sends no link names, not gone, and the plates a run still waits to
// start, unless it stopped. A narrowing filter reads none of them.
func TestQueuedCopiesAndTheFilterThatHidesThem(t *testing.T) {
	s := newSeed(t)
	p := s.printer("X1", 2)
	s.output("out-5", "box", "Box")
	s.send(200, "output:out-5", nil, 2, false)
	s.send(201, "output:out-5", nil, 2, true)
	s.send(202, "output:out-5", nil, 2, false)
	s.link("output:out-5", 40, "queue_item", 202, 2)
	s.run("run-5", "out-5", p, time.Minute, map[string]any{
		"lan":            []any{map[string]any{"subtask_name": "box-1", "started_at": "2026-12-01T10:00:00Z"}},
		"lan_waiting":    []any{2, 3},
		"handed_waiting": []any{4}})
	s.run("run-6", "out-5", p, time.Minute, map[string]any{"lan_waiting": []any{2},
		"lan_stopped": map[string]any{"stage": "cancelled", "message": "x"}})

	got := byID(s.read(Filters{}))
	for _, id := range []string{"send:200", "wait:run-5:lan:1", "wait:run-5:lan:2", "wait:run-5:handed:1"} {
		c, ok := got[id]
		if !ok || c.Status != StatusQueued {
			t.Errorf("%s: %+v", id, c)
		}
	}
	if _, ok := got["send:201"]; ok {
		t.Error("a gone send is queued")
	}
	if _, ok := got["send:202"]; ok {
		t.Error("a linked send is queued")
	}
	for id := range got {
		if strings.HasPrefix(id, "wait:run-6:") {
			t.Errorf("a stopped run's plate is queued: %s", id)
		}
	}
	if c := got["wait:run-5:lan:1"]; str(c.Printer) != p || str(c.PrinterName) != "X1" {
		t.Errorf("waiting plate's printer %+v", c)
	}
	two := int64(2)
	for _, c := range s.read(Filters{PrinterID: &two}) {
		if c.Status == StatusQueued {
			t.Errorf("a filtered read has a queued copy: %+v", c)
		}
	}
}

func TestFiltersNarrowTheCopies(t *testing.T) {
	s := newSeed(t)
	p := s.printer("A1", 3)
	s.output("out-6", "sign", "Shop sign")
	s.output("out-7", "other", "Other")
	s.link("output:out-6", 50, "content_hash", nil, 3)
	s.link("output:out-7", 51, "content_hash", nil, nil)
	s.link("library:8", 52, "content_hash", nil, nil)
	s.exec(`INSERT INTO library_files (id, name, size, sha256, blob_key, media_type) OVERRIDING SYSTEM VALUE
		VALUES (8, 'bracket_100%.3mf', 1, 'x', 'k', 'model/3mf')`)
	s.link("model:sign", 53, "import", nil, nil)
	s.exec(`UPDATE print_links SET first_seen = '2026-11-10T08:00:00Z' WHERE archive_id = 50`)
	ids := func(f Filters) map[string]bool {
		out := map[string]bool{}
		for _, c := range s.read(f) {
			out[c.ID] = true
		}
		return out
	}
	three := int64(3)
	from, to := at("2026-11-10T00:00:00Z"), at("2026-11-11T00:00:00Z")
	for name, c := range map[string]struct {
		f    Filters
		want []string
	}{
		"slug":       {Filters{Slug: "sign"}, []string{"archive:50", "archive:53"}},
		"library":    {Filters{LibraryFileID: 8}, []string{"archive:52"}},
		"printer_id": {Filters{PrinterID: &three}, []string{"archive:50"}},
		"printer":    {Filters{Printer: p}, []string{"archive:50"}},
		"status":     {Filters{Status: StatusCompleted}, nil},
		"days":       {Filters{From: &from, To: &to}, []string{"archive:50"}},
		"q name":     {Filters{Q: "shop"}, []string{"archive:50"}},
		"q params":   {Filters{Q: "HELLO"}, []string{"archive:50", "archive:51"}},
		"q literal%": {Filters{Q: "100%"}, []string{"archive:52"}},
		"q no _":     {Filters{Q: "_"}, []string{"archive:52"}},
	} {
		got := ids(c.f)
		if len(got) != len(c.want) {
			t.Errorf("%s: %v, want %v", name, got, c.want)
			continue
		}
		for _, id := range c.want {
			if !got[id] {
				t.Errorf("%s: %v, want %v", name, got, c.want)
			}
		}
	}
}

func TestTheReadIsCappedNewestFirst(t *testing.T) {
	s := newSeed(t)
	s.link("model:a", 1, "import", nil, nil)
	s.link("model:a", 2, "import", nil, nil)
	s.link("model:a", 3, "import", nil, nil)
	s.exec(`UPDATE print_links SET first_seen = now() - make_interval(days => archive_id::int)`)
	copies, capped, err := readCopies(context.Background(), s.pool, Filters{}, 2)
	if err != nil {
		t.Fatal(err)
	}
	if !capped || len(copies) != 2 || *copies[0].ArchiveID != 1 || *copies[1].ArchiveID != 2 {
		t.Fatalf("capped %v copies %+v", capped, copies)
	}
}

func TestFamiliesReadTheUpstreamsOfMine(t *testing.T) {
	s := newSeed(t)
	s.template("root", "Root", "")
	s.template("copy", "Copy", "root")
	s.template("copy2", "Copy 2", "copy")
	s.exec(`INSERT INTO templates (template_id, origin, meta, meta_error, name, updated_at, has_readme, files_stamp)
		VALUES ('broken', 'mine', NULL, 'not storable (x)', 'Broken', now(), false, 'x'),
		       ('builtin', 'builtin', '{"upstream":{"id":"root"}}', NULL, 'B', now(), false, 'x')`)
	f, err := readFamilies(context.Background(), s.pool)
	if err != nil {
		t.Fatal(err)
	}
	if RootOf(f.Roots, "copy2") != "root" || RootOf(f.Roots, "builtin") != "builtin" ||
		RootOf(f.Roots, "broken") != "broken" || f.Unreadable != 1 {
		t.Fatalf("families %+v", f)
	}
	names, err := templateNames(context.Background(), s.pool, []string{"root", "nope"})
	if err != nil || names["root"] != "Root" || len(names) != 1 {
		t.Fatalf("names %v %v", names, err)
	}
}

// status=queued reads the queued copies, and only them, with or without a narrowing filter.
func TestTheQueuedStatusReadsTheQueuedCopies(t *testing.T) {
	s := newSeed(t)
	p := s.printer("X1", 2)
	s.output("out-8", "box", "Box")
	s.send(300, "output:out-8", nil, 2, false)
	s.send(301, "output:out-8", nil, 9, false)
	s.link("output:out-8", 41, "content_hash", nil, 2)
	s.run("run-8", "out-8", p, time.Minute, map[string]any{
		"lan":         []any{map[string]any{"subtask_name": "box-1", "started_at": "2026-12-01T10:00:00Z"}},
		"lan_waiting": []any{2}})
	ids := func(f Filters) map[string]bool {
		out := map[string]bool{}
		for _, c := range s.read(f) {
			if c.Status != StatusQueued {
				t.Errorf("%+v: a copy that is not queued: %+v", f, c)
			}
			out[c.ID] = true
		}
		return out
	}
	if got := ids(Filters{Status: StatusQueued}); len(got) != 3 || !got["send:300"] || !got["send:301"] || !got["wait:run-8:lan:1"] {
		t.Errorf("queued %v", got)
	}
	two := int64(2)
	if got := ids(Filters{Status: StatusQueued, PrinterID: &two}); len(got) != 2 || !got["send:300"] || !got["wait:run-8:lan:1"] {
		t.Errorf("queued on printer 2 %v", got)
	}
}

// A LAN start is one copy: lan_print_archives refuses a second archive for it (the index
// lan_print_archives_one_per_start), and its archive is no copy of its own.
func TestALanStartWithTwoArchivesIsOneCopy(t *testing.T) {
	s := newSeed(t)
	s.output("out-9", "tray", "Tray")
	s.run("run-9", "out-9", nil, time.Hour, map[string]any{"lan": []any{
		map[string]any{"subtask_name": "tray", "started_at": "2026-12-01T10:00:00Z", "ended": "done"}}})
	s.exec(`INSERT INTO lan_print_archives (archive_id, run_id, subtask_name) VALUES (60, 'run-9', 'tray')`)
	if _, err := s.pool.Exec(context.Background(),
		`INSERT INTO lan_print_archives (archive_id, run_id, subtask_name) VALUES (61, 'run-9', 'tray')`); err == nil ||
		!strings.Contains(err.Error(), "lan_print_archives_one_per_start") {
		t.Fatalf("a second archive for one start: %v", err)
	}
	s.link("output:out-9", 60, "content_hash", nil, nil)
	copies := s.read(Filters{})
	if len(copies) != 1 || copies[0].ID != "lan:run-9:1" || copies[0].ArchiveID == nil || *copies[0].ArchiveID != 60 ||
		copies[0].Status != StatusCompleted {
		t.Fatalf("copies %+v", copies)
	}
}
