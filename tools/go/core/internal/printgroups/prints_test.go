package printgroups

import (
	"strings"
	"testing"
	"time"
)

// printsApp is newApp with the flat list's route too.
func printsApp(t *testing.T) *app {
	a := newApp(t)
	p := a.groups.printsRoute()
	a.mux.Handle(p.Pattern, p.Handler)
	return a
}

func archiveIDs(items []PrintSummary) []int64 {
	out := []int64{}
	for _, s := range items {
		out = append(out, s.ArchiveID)
	}
	return out
}

// With no Bambuddy, the flat list is the copies with an archive, newest first, as
// PrintSummary rows from ScadBuddy's own records. A LAN start with no archive and a queued
// send are not rows of it: PrintSummary's archive_id is not nullable.
func TestTheFlatListIsTheArchivedCopies(t *testing.T) {
	a := printsApp(t)
	a.stacks()
	var page Page[PrintSummary]
	if code := a.get("/api/v1/prints", &page); code != 200 {
		t.Fatalf("status %d", code)
	}
	if got := archiveIDs(page.Items); len(got) != 2 || got[0] != 102 || got[1] != 101 {
		t.Fatalf("archives %v, want [102 101]", got)
	}
	if page.NextCursor != nil {
		t.Errorf("a cursor with nothing left: %v", *page.NextCursor)
	}
	lib, out := page.Items[0], page.Items[1]
	if lib.LibraryFileID == nil || *lib.LibraryFileID != 6 || str(lib.OutputName) != "link name" ||
		lib.Status != StatusUnknown || lib.QueueItemID != nil {
		t.Errorf("the library print: %+v", lib)
	}
	if out.Status != StatusCompleted || str(out.OutputName) != "Keychain red" || str(out.Slug) != "keychain" ||
		out.QueueItemID == nil || *out.QueueItemID != 1 || str(out.PrinterName) != "H2C" ||
		out.CompletedAt == nil || out.Cover == nil || out.Cover.Kind != "thumbnail" {
		t.Errorf("the output's print: %+v", out)
	}
	if out.HasTimelapse || out.RunCount != 0 || out.ParamsDiff != nil || out.PreviewGLBURL != nil ||
		out.AttachmentCount != 0 {
		t.Errorf("Bambuddy's facts are not empty: %+v", out)
	}
}

// A LAN start whose archive lan_print_archives records is a row with the start's own
// facts, its attachment count and its output's preview when the store holds it.
func TestALanStartWithAnArchiveIsARow(t *testing.T) {
	a := printsApp(t)
	printer := a.printer("H2C", 1)
	a.output("o1", "keychain", "Keychain")
	started := time.Now().Add(-2 * time.Hour).UTC().Truncate(time.Second)
	a.run("r1", "o1", printer, 3*time.Hour, map[string]any{"lan": []any{map[string]any{
		"subtask_name": "a", "started_at": started.Format(time.RFC3339), "ended": "done",
		"ended_at": started.Add(time.Hour).Format(time.RFC3339), "grams_by_slot": map[string]any{"1": 12.5}}}})
	a.exec(`INSERT INTO lan_print_archives (archive_id, run_id, subtask_name) VALUES (7, 'r1', 'a')`)
	a.link("output:o1", 7, "content_hash", nil, 1)
	a.exec(`INSERT INTO store_blobs (key, sha256, kind, backend, backend_id, size, meta, touched_at)
		VALUES ('preview-o1', $1, 'piece', 'local', 'preview-o1', 10, '{}'::jsonb, now())`, strings.Repeat("a", 64))
	a.exec(`UPDATE outputs SET preview_blob = 'preview-o1' WHERE output_id = 'o1'`)
	a.exec(`INSERT INTO print_attachments (archive_id, kind, archive_photo, filename, size_bytes)
		VALUES (7, 'photo', 'p.jpg', 'p.jpg', 1), (7, 'photo', 'q.jpg', 'q.jpg', 1)`)

	var page Page[PrintSummary]
	if code := a.get("/api/v1/prints", &page); code != 200 || len(page.Items) != 1 {
		t.Fatalf("status %d, %+v", code, page)
	}
	s := page.Items[0]
	if s.ArchiveID != 7 || s.Status != StatusCompleted || s.ActualTimeSeconds == nil || *s.ActualTimeSeconds != 3600 ||
		s.FilamentUsedGrams == nil || *s.FilamentUsedGrams != 12.5 || s.StartedAt == nil || !s.StartedAt.Equal(started) {
		t.Errorf("the start's facts: %+v", s)
	}
	if s.AttachmentCount != 2 || str(s.PreviewGLBURL) != "/api/v1/outputs/o1/preview.glb" {
		t.Errorf("attachments %d, preview %s", s.AttachmentCount, str(s.PreviewGLBURL))
	}
}

// The list pages with its own cursor, filters as the stacks do, and answers every
// PrintSummary field.
func TestTheFlatListPagesFiltersAndKeepsPythonsShape(t *testing.T) {
	a := printsApp(t)
	a.stacks()
	var first, second Page[PrintSummary]
	if code := a.get("/api/v1/prints?limit=1", &first); code != 200 || first.NextCursor == nil {
		t.Fatalf("status %d, %+v", code, first)
	}
	if code := a.get("/api/v1/prints?limit=1&cursor="+*first.NextCursor, &second); code != 200 {
		t.Fatalf("status %d", code)
	}
	if got := append(archiveIDs(first.Items), archiveIDs(second.Items)...); len(got) != 2 || got[0] != 102 ||
		got[1] != 101 || second.NextCursor != nil {
		t.Fatalf("pages %v, next %v", got, second.NextCursor)
	}
	var done Page[PrintSummary]
	if code := a.get("/api/v1/prints?status=completed", &done); code != 200 || len(done.Items) != 1 ||
		done.Items[0].ArchiveID != 101 {
		t.Errorf("status filter: %d %v", code, archiveIDs(done.Items))
	}
	var lib Page[PrintSummary]
	if code := a.get("/api/v1/prints?library_file_id=6", &lib); code != 200 || len(lib.Items) != 1 ||
		lib.Items[0].ArchiveID != 102 {
		t.Errorf("library filter: %d %v", code, archiveIDs(lib.Items))
	}
	for _, bad := range []string{"?cursor=x101", "?cursor=-101", "?limit=101", "?slug=k&library_file_id=6"} {
		if code := a.get("/api/v1/prints"+bad, nil); code != 422 {
			t.Errorf("%s: %d, want 422", bad, code)
		}
	}

	code, body := a.raw("/api/v1/prints?limit=1")
	if code != 200 {
		t.Fatalf("status %d", code)
	}
	item := body["items"].([]any)[0].(map[string]any)
	fields := []string{"archive_id", "output_id", "slug", "library_file_id", "library_file_name",
		"queue_item_id", "output_name", "status", "printer_id", "printer_name", "started_at", "completed_at",
		"actual_time_seconds", "filament_used_grams", "cover", "has_timelapse", "attachment_count", "params_diff",
		"run_count", "preview_glb_url"}
	for _, field := range fields {
		if _, ok := item[field]; !ok {
			t.Errorf("a print has no %q", field)
		}
	}
	if len(item) != len(fields) {
		t.Errorf("a print has fields PrintSummary does not: %v", item)
	}
}

// A cursor in the shape Python's handler gives (an archive id) reads as no cursor: the
// answer is the first page, with this route's own cursor to go on from.
func TestAPythonCursorStartsAtTheFirstPage(t *testing.T) {
	a := printsApp(t)
	a.stacks()
	var first, python Page[PrintSummary]
	if code := a.get("/api/v1/prints?limit=1", &first); code != 200 {
		t.Fatalf("status %d", code)
	}
	if code := a.get("/api/v1/prints?limit=1&cursor=101", &python); code != 200 {
		t.Fatalf("status %d", code)
	}
	if got := archiveIDs(python.Items); len(got) != 1 || got[0] != 102 || python.NextCursor == nil ||
		first.NextCursor == nil || *python.NextCursor != *first.NextCursor {
		t.Fatalf("archives %v, next %v, want the first page's %v", got, python.NextCursor, first.NextCursor)
	}
}

// Two copies at the same time, a page apart: the cursor's tie-break on the copy's id
// gives each once, in id order.
func TestCopiesAtOneTimeComeOnceEachAcrossAPage(t *testing.T) {
	a := printsApp(t)
	a.link("model:widget", 201, "import", nil, 1)
	a.link("model:widget", 202, "import", nil, 1)
	a.link("model:widget", 203, "import", nil, 1)
	a.exec(`UPDATE print_links SET first_seen = '2026-01-15 12:00:00+00' WHERE archive_id IN (201, 202)`)
	a.exec(`UPDATE print_links SET first_seen = '2026-01-10 12:00:00+00' WHERE archive_id = 203`)

	var got []int64
	path := "/api/v1/prints?limit=1"
	for range 5 {
		var page Page[PrintSummary]
		if code := a.get(path, &page); code != 200 {
			t.Fatalf("%s: status %d", path, code)
		}
		got = append(got, archiveIDs(page.Items)...)
		if page.NextCursor == nil {
			break
		}
		path = "/api/v1/prints?limit=1&cursor=" + *page.NextCursor
	}
	if len(got) != 3 || got[0] != 201 || got[1] != 202 || got[2] != 203 {
		t.Fatalf("archives %v, want [201 202 203]", got)
	}
}

// Each filter of the flat list keeps the rows it names: slug (a model import's too),
// printer_id, from and to (UTC days) and q.
func TestTheFlatListFilters(t *testing.T) {
	a := printsApp(t)
	a.stacks()
	a.printer("P1S", 2)
	a.link("model:widget", 103, "import", nil, 2)
	a.exec(`UPDATE print_links SET first_seen = '2026-01-15 12:00:00+00' WHERE archive_id = 103`)

	for _, c := range []struct {
		query string
		want  []int64
	}{
		{"slug=keychain", []int64{101}},
		{"slug=widget", []int64{103}},
		{"slug=nothing", []int64{}},
		{"printer_id=1", []int64{102, 101}},
		{"printer_id=2", []int64{103}},
		{"from=2026-01-15&to=2026-01-15", []int64{103}},
		{"to=2026-01-14", []int64{}},
		{"from=2026-01-16", []int64{102, 101}},
		{"q=red", []int64{101}},
		{"q=hello", []int64{101}},
		{"q=link%20name", []int64{102, 101, 103}},
		{"q=nothing", []int64{}},
	} {
		var page Page[PrintSummary]
		if code := a.get("/api/v1/prints?"+c.query, &page); code != 200 {
			t.Errorf("%s: status %d", c.query, code)
			continue
		}
		got := archiveIDs(page.Items)
		if len(got) != len(c.want) {
			t.Errorf("%s: archives %v, want %v", c.query, got, c.want)
			continue
		}
		for i := range got {
			if got[i] != c.want[i] {
				t.Errorf("%s: archives %v, want %v", c.query, got, c.want)
				break
			}
		}
	}
}
