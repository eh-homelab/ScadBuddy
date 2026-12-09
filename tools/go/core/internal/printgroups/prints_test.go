package printgroups

import (
	"encoding/json"
	"net/http/httptest"
	"slices"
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

// rowIDs are the rows' ids, in the list's order.
func rowIDs(items []PrintSummary) []string {
	out := []string{}
	for _, s := range items {
		out = append(out, s.ID)
	}
	return out
}

// With no Bambuddy, the flat list is every copy that started, newest first, as
// PrintSummary rows from ScadBuddy's own records: the LAN starts with no archive too
// (#10126), each keyed by its copy id with a null archive_id. A queued send is no row.
func TestTheFlatListIsTheStartedCopies(t *testing.T) {
	a := printsApp(t)
	a.stacks()
	var page Page[PrintSummary]
	if code := a.get("/api/v1/prints", &page); code != 200 {
		t.Fatalf("status %d", code)
	}
	want := []string{"archive:102", "lan:r3:1", "lan:r2:1", "archive:101"}
	if got := rowIDs(page.Items); !slices.Equal(got, want) {
		t.Fatalf("rows %v, want %v", got, want)
	}
	if page.NextCursor != nil {
		t.Errorf("a cursor with nothing left: %v", *page.NextCursor)
	}
	lib, printing, failed, out := page.Items[0], page.Items[1], page.Items[2], page.Items[3]
	if lib.ArchiveID == nil || *lib.ArchiveID != 102 || lib.LibraryFileID == nil || *lib.LibraryFileID != 6 ||
		str(lib.OutputName) != "link name" || lib.Status != StatusUnknown || lib.QueueItemID != nil {
		t.Errorf("the library print: %+v", lib)
	}
	if printing.ArchiveID != nil || printing.Status != StatusPrinting || str(printing.RunID) != "r3" ||
		str(printing.OutputName) != "Keychain copy" || str(printing.PrinterName) != "H2C" ||
		printing.StartedAt == nil || printing.Cover == nil || printing.AttachmentCount != 0 {
		t.Errorf("the LAN start with no archive: %+v", printing)
	}
	if failed.ArchiveID != nil || failed.Status != StatusFailed || failed.CompletedAt == nil ||
		failed.ActualTimeSeconds == nil || *failed.ActualTimeSeconds != 3600 {
		t.Errorf("the failed LAN start: %+v", failed)
	}
	if out.ArchiveID == nil || *out.ArchiveID != 101 || out.Status != StatusCompleted ||
		str(out.OutputName) != "Keychain red" || str(out.Slug) != "keychain" || str(out.RunID) != "r1" ||
		out.QueueItemID == nil || *out.QueueItemID != 1 || str(out.PrinterName) != "H2C" ||
		out.CompletedAt == nil || out.Cover == nil || out.Cover.Kind != "thumbnail" {
		t.Errorf("the output's print: %+v", out)
	}
	if out.HasTimelapse || out.RunCount != 0 || out.ParamsDiff != nil || out.PreviewGLBURL != nil ||
		out.AttachmentCount != 0 {
		t.Errorf("Bambuddy's facts are not empty: %+v", out)
	}

	// status=queued names no row of the flat list.
	var queued Page[PrintSummary]
	if code := a.get("/api/v1/prints?status=queued", &queued); code != 200 || len(queued.Items) != 0 {
		t.Errorf("status=queued: %d %v", code, rowIDs(queued.Items))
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
	if s.ID != "lan:r1:1" || s.ArchiveID == nil || *s.ArchiveID != 7 || s.Status != StatusCompleted ||
		s.ActualTimeSeconds == nil || *s.ActualTimeSeconds != 3600 ||
		s.FilamentUsedGrams == nil || *s.FilamentUsedGrams != 12.5 || s.StartedAt == nil || !s.StartedAt.Equal(started) {
		t.Errorf("the start's facts: %+v", s)
	}
	if s.AttachmentCount != 2 || str(s.PreviewGLBURL) != "/api/v1/outputs/o1/preview.glb" {
		t.Errorf("attachments %d, preview %s", s.AttachmentCount, str(s.PreviewGLBURL))
	}
}

// The list pages with its own cursor, over rows with an archive and rows without one,
// filters as the stacks do, and answers every PrintSummary field.
func TestTheFlatListPagesFiltersAndKeepsPythonsShape(t *testing.T) {
	a := printsApp(t)
	a.stacks()
	var got []string
	path := "/api/v1/prints?limit=1"
	for range 6 {
		var page Page[PrintSummary]
		if code := a.get(path, &page); code != 200 {
			t.Fatalf("%s: status %d", path, code)
		}
		got = append(got, rowIDs(page.Items)...)
		if page.NextCursor == nil {
			break
		}
		path = "/api/v1/prints?limit=1&cursor=" + *page.NextCursor
	}
	if want := []string{"archive:102", "lan:r3:1", "lan:r2:1", "archive:101"}; !slices.Equal(got, want) {
		t.Fatalf("pages %v, want %v", got, want)
	}
	var done Page[PrintSummary]
	if code := a.get("/api/v1/prints?status=completed", &done); code != 200 ||
		!slices.Equal(rowIDs(done.Items), []string{"archive:101"}) {
		t.Errorf("status filter: %d %v", code, rowIDs(done.Items))
	}
	var failed Page[PrintSummary]
	if code := a.get("/api/v1/prints?status=failed", &failed); code != 200 ||
		!slices.Equal(rowIDs(failed.Items), []string{"lan:r2:1"}) {
		t.Errorf("status filter: %d %v", code, rowIDs(failed.Items))
	}
	var lib Page[PrintSummary]
	if code := a.get("/api/v1/prints?library_file_id=6", &lib); code != 200 ||
		!slices.Equal(rowIDs(lib.Items), []string{"archive:102"}) {
		t.Errorf("library filter: %d %v", code, rowIDs(lib.Items))
	}
	for _, bad := range []string{"?cursor=x101", "?cursor=-101", "?limit=101", "?slug=k&library_file_id=6"} {
		if code := a.get("/api/v1/prints"+bad, nil); code != 422 {
			t.Errorf("%s: %d, want 422", bad, code)
		}
	}

	code, body := a.raw("/api/v1/prints?limit=2")
	if code != 200 {
		t.Fatalf("status %d", code)
	}
	fields := []string{"id", "archive_id", "run_id", "output_id", "slug", "library_file_id", "library_file_name",
		"queue_item_id", "output_name", "status", "printer_id", "printer_name", "started_at", "completed_at",
		"actual_time_seconds", "filament_used_grams", "cover", "has_timelapse", "attachment_count", "params_diff",
		"run_count", "preview_glb_url"}
	for _, raw := range body["items"].([]any) {
		item := raw.(map[string]any)
		for _, field := range fields {
			if _, ok := item[field]; !ok {
				t.Errorf("a print has no %q", field)
			}
		}
		if len(item) != len(fields) {
			t.Errorf("a print has fields PrintSummary does not: %v", item)
		}
	}
	if second := body["items"].([]any)[1].(map[string]any); second["archive_id"] != nil || second["id"] != "lan:r3:1" {
		t.Errorf("the row with no archive: %v", second)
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
	if got := rowIDs(python.Items); !slices.Equal(got, []string{"archive:102"}) || python.NextCursor == nil ||
		first.NextCursor == nil || *python.NextCursor != *first.NextCursor {
		t.Fatalf("rows %v, next %v, want the first page's %v", got, python.NextCursor, first.NextCursor)
	}
}

// A read that asks for ScadBuddy's own records only (#10142) gets the same page: the
// header is Python's cue to refuse, and this route reads nothing else.
func TestARecordsOnlyReadGetsTheSamePage(t *testing.T) {
	a := printsApp(t)
	a.stacks()
	var plain Page[PrintSummary]
	if code := a.get("/api/v1/prints", &plain); code != 200 {
		t.Fatalf("status %d", code)
	}
	r := httptest.NewRequest("GET", "/api/v1/prints", nil)
	r.Header.Set(RecordsOnlyHeader, "1")
	w := httptest.NewRecorder()
	a.mux.ServeHTTP(w, r)
	if w.Code != 200 {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	var asked Page[PrintSummary]
	if err := json.Unmarshal(w.Body.Bytes(), &asked); err != nil {
		t.Fatal(err)
	}
	if got, want := rowIDs(asked.Items), rowIDs(plain.Items); len(got) == 0 || !slices.Equal(got, want) {
		t.Fatalf("rows %v, want %v", got, want)
	}
}

// Two copies at the same time, a page apart: the cursor's tie-break on the copy's id
// gives each once, in id order, a LAN start with no archive among them.
func TestCopiesAtOneTimeComeOnceEachAcrossAPage(t *testing.T) {
	a := printsApp(t)
	printer := a.printer("H2C", 1)
	a.output("o1", "keychain", "Keychain")
	a.run("r9", "o1", printer, time.Hour, map[string]any{"lan": []any{map[string]any{
		"subtask_name": "a", "started_at": "2026-01-15T12:00:00Z", "ended": "done"}}})
	a.link("model:widget", 201, "import", nil, 1)
	a.link("model:widget", 202, "import", nil, 1)
	a.link("model:widget", 203, "import", nil, 1)
	a.exec(`UPDATE print_links SET first_seen = '2026-01-15 12:00:00+00' WHERE archive_id IN (201, 202)`)
	a.exec(`UPDATE print_links SET first_seen = '2026-01-10 12:00:00+00' WHERE archive_id = 203`)

	var got []string
	path := "/api/v1/prints?limit=1"
	for range 6 {
		var page Page[PrintSummary]
		if code := a.get(path, &page); code != 200 {
			t.Fatalf("%s: status %d", path, code)
		}
		got = append(got, rowIDs(page.Items)...)
		if page.NextCursor == nil {
			break
		}
		path = "/api/v1/prints?limit=1&cursor=" + *page.NextCursor
	}
	if want := []string{"archive:201", "archive:202", "lan:r9:1", "archive:203"}; !slices.Equal(got, want) {
		t.Fatalf("rows %v, want %v", got, want)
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

	all := []string{"archive:102", "lan:r3:1", "lan:r2:1", "archive:101"}
	for _, c := range []struct {
		query string
		want  []string
	}{
		{"slug=keychain", []string{"lan:r2:1", "archive:101"}},
		{"slug=widget", []string{"archive:103"}},
		{"slug=nothing", []string{}},
		{"printer_id=1", all},
		{"printer_id=2", []string{"archive:103"}},
		{"from=2026-01-15&to=2026-01-15", []string{"archive:103"}},
		{"to=2026-01-14", []string{}},
		{"from=2026-01-16", all},
		{"q=red", []string{"archive:101"}},
		{"q=copy", []string{"lan:r3:1"}},
		{"q=link%20name", []string{"archive:102", "archive:101", "archive:103"}},
		{"q=nothing", []string{}},
	} {
		var page Page[PrintSummary]
		if code := a.get("/api/v1/prints?"+c.query, &page); code != 200 {
			t.Errorf("%s: status %d", c.query, code)
			continue
		}
		if got := rowIDs(page.Items); !slices.Equal(got, c.want) {
			t.Errorf("%s: rows %v, want %v", c.query, got, c.want)
		}
	}
}
