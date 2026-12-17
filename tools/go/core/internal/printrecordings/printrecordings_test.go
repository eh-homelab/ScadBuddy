package printrecordings

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

const (
	h2c   = "7f6876fe-546e-432b-b155-9e4cb6a6eab7"
	other = "00000000-0000-4000-8000-000000000001"
	first = "10000000-0000-4000-8000-000000000001"
	done  = "10000000-0000-4000-8000-000000000002"
	gone  = "10000000-0000-4000-8000-000000000003"
	open  = "10000000-0000-4000-8000-000000000004"
)

// seed is two printers: the H2C with a finished recording (two layers, a run and an archive
// linked), an older one and a deleted one; the other printer with an open recording.
func seed(t *testing.T) *pgxpool.Pool {
	pool := testdb.New(t)
	if _, err := pool.Exec(t.Context(), `INSERT INTO printers (id, serial, name)
		VALUES ($1, '31B', '3DP-31B-598'), ($2, '32X', '3DP-32X-898')`, h2c, other); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO print_recordings
		(id, printer_id, started_at, ended_at, end_state, subtask_name, task_id, source, deleted_at) VALUES
		($1, $5, '2026-12-01T10:00:00Z', '2026-12-01T11:00:00Z', 'FINISH', 'old', NULL, 'backfill', NULL),
		($2, $5, '2026-12-02T10:00:00Z', '2026-12-02T12:00:00Z', 'FINISH', 'cube', '3568', 'report', NULL),
		($3, $5, '2026-12-03T10:00:00Z', '2026-12-03T11:00:00Z', 'FAILED', 'gone', NULL, 'report', now()),
		($4, $6, '2026-12-04T10:00:00Z', NULL, NULL, 'live', NULL, 'report', NULL)`,
		first, done, gone, open, h2c, other); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO print_recording_layers (recording_id, layer_num, at)
		VALUES ($1, 0, '2026-12-02T10:01:00Z'), ($1, 1, '2026-12-02T10:02:00Z')`, done); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO print_recording_links (recording_id, kind, ref)
		VALUES ($1, 'print_run', 'r1'), ($1, 'archive', '77')`, done); err != nil {
		t.Fatal(err)
	}
	return pool
}

func call(t *testing.T, pool *pgxpool.Pool, path string, out any) int {
	t.Helper()
	return send(t, pool, nil, http.MethodGet, path, "", out)
}

func send(t *testing.T, pool *pgxpool.Pool, signer Signer, method, path, body string, out any) int {
	t.Helper()
	mux := http.NewServeMux()
	for _, route := range Public(pool, nil, signer)[Area] {
		mux.Handle(route.Pattern, route.Handler)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(method, path, strings.NewReader(body)))
	if text, ok := out.(*string); ok {
		*text = rec.Body.String()
	} else if out != nil {
		if err := json.Unmarshal(rec.Body.Bytes(), out); err != nil {
			t.Fatalf("%s: %v %s", path, err, rec.Body.String())
		}
	}
	return rec.Code
}

func TestTheListIsNewestFirstWithoutDeletedOnes(t *testing.T) {
	pool := seed(t)
	var page Page
	if code := call(t, pool, listPath, &page); code != 200 {
		t.Fatal(code)
	}
	var ids []string
	for _, r := range page.Items {
		ids = append(ids, r.ID)
	}
	if len(ids) != 3 || ids[0] != open || ids[1] != done || ids[2] != first || page.NextCursor != nil {
		t.Fatalf("%v %v", ids, page.NextCursor)
	}
}

func TestAPrinterPagesItsOwnRecordings(t *testing.T) {
	pool := seed(t)
	var page Page
	call(t, pool, listPath+"?printer_id="+h2c+"&limit=1", &page)
	if len(page.Items) != 1 || page.Items[0].ID != done || page.NextCursor == nil {
		t.Fatalf("%+v", page)
	}
	var next Page
	call(t, pool, listPath+"?printer_id="+h2c+"&limit=1&cursor="+*page.NextCursor, &next)
	if len(next.Items) != 1 || next.Items[0].ID != first || next.NextCursor != nil {
		t.Fatalf("%+v", next)
	}
	if code := call(t, pool, listPath+"?cursor=nope", nil); code != 422 {
		t.Errorf("a cursor this route did not give: %d", code)
	}
	if code := call(t, pool, listPath+"?printer_id=nope", nil); code != 422 {
		t.Errorf("a printer id that is no uuid: %d", code)
	}
}

func TestTheListFindsARecordingByItsLink(t *testing.T) {
	pool := seed(t)
	var page Page
	call(t, pool, listPath+"?link=archive:77", &page)
	if len(page.Items) != 1 || page.Items[0].ID != done {
		t.Fatalf("%+v", page)
	}
	call(t, pool, listPath+"?link=print_run:r2", &page)
	if len(page.Items) != 0 {
		t.Fatalf("a run no recording links: %+v", page)
	}
	for _, bad := range []string{"archive", "archive:", "spool:1", ":77"} {
		if code := call(t, pool, listPath+"?link="+bad, nil); code != 422 {
			t.Errorf("link %q: %d", bad, code)
		}
	}
}

func TestOneRecordingHasItsLayersAndLinks(t *testing.T) {
	pool := seed(t)
	var rec Recording
	if code := call(t, pool, listPath+"/"+done, &rec); code != 200 {
		t.Fatal(code)
	}
	if rec.PrinterName != "3DP-31B-598" || rec.Layers != 2 || *rec.EndState != "FINISH" || *rec.TaskID != "3568" ||
		rec.Source != "report" || rec.TimelapseStatus != "none" || rec.VideoFrom != nil {
		t.Fatalf("%+v", rec)
	}
	if len(rec.Links) != 2 || rec.Links[0] != (Link{"archive", "77"}) || rec.Links[1] != (Link{"print_run", "r1"}) {
		t.Fatalf("%+v", rec.Links)
	}
	var live Recording
	call(t, pool, listPath+"/"+open, &live)
	if live.EndedAt != nil || live.EndState != nil || len(live.Links) != 0 {
		t.Fatalf("%+v", live)
	}
	if code := call(t, pool, listPath+"/"+gone, nil); code != 404 {
		t.Errorf("a deleted recording: %d", code)
	}
	if code := call(t, pool, listPath+"/nope", nil); code != 422 {
		t.Errorf("an id that is no uuid: %d", code)
	}
}
