package printgroups

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

type app struct {
	*seed
	groups *PrintGroups
	mux    *http.ServeMux
}

func newApp(t *testing.T) *app {
	s := newSeed(t)
	a := &app{seed: s, groups: &PrintGroups{Pool: s.pool}, mux: http.NewServeMux()}
	for _, p := range a.groups.Public() {
		h := p.Handler
		a.mux.Handle(p.Pattern, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			caller := auth.Caller{Kind: auth.KindPerson, Principal: "user:test#shop", SessionKind: "login"}
			h.ServeHTTP(w, r.WithContext(auth.WithCaller(r.Context(), caller)))
		}))
	}
	return a
}

func (a *app) get(path string, out any) int {
	a.t.Helper()
	w := httptest.NewRecorder()
	a.mux.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	if out != nil && w.Code == 200 {
		if err := json.Unmarshal(w.Body.Bytes(), out); err != nil {
			a.t.Fatal(err)
		}
	}
	return w.Code
}

func (a *app) raw(path string) (int, map[string]any) {
	a.t.Helper()
	w := httptest.NewRecorder()
	a.mux.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	out := map[string]any{}
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out
}

// stacks seeds a family of two templates with prints of three outputs, a library file's
// prints and a queued send, with no Bambuddy configured.
func (a *app) stacks() (printer string) {
	printer = a.printer("H2C", 1)
	a.template("keychain", "Keychain", "")
	a.template("keychain-copy", "Keychain copy", "keychain")
	a.output("o1", "keychain", "Keychain red")
	a.output("o2", "keychain", "Keychain blue")
	a.output("o3", "keychain-copy", "Keychain copy")
	a.run("r1", "o1", printer, 5*time.Hour, nil)
	a.outcome("r1", "finished", time.Now().Add(-4*time.Hour))
	a.send(1, "output:o1", "r1", 1, false)
	a.link("output:o1", 101, "queue_item", 1, 1)
	a.run("r2", "o2", printer, 3*time.Hour, map[string]any{"lan": []any{
		map[string]any{"subtask_name": "b", "started_at": time.Now().Add(-3 * time.Hour).UTC().Format(time.RFC3339),
			"ended": "failed", "ended_at": time.Now().Add(-2 * time.Hour).UTC().Format(time.RFC3339)}}})
	a.run("r3", "o3", printer, time.Hour, map[string]any{"lan": []any{
		map[string]any{"subtask_name": "c", "started_at": time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)}}})
	a.link("library:6", 102, "content_hash", nil, 1)
	a.exec(`UPDATE print_links SET first_seen = now() - interval '30 minutes' WHERE archive_id = 102`)
	a.send(2, "output:o1", nil, 1, false)
	a.exec(`UPDATE print_sends SET first_seen = now() - interval '6 hours' WHERE queue_item_id = 2`)
	return printer
}

func TestTheListGroupsByFile(t *testing.T) {
	a := newApp(t)
	printer := a.stacks()
	var page Page[Group]
	if code := a.get("/api/v1/print-groups?by=file", &page); code != 200 {
		t.Fatalf("status %d", code)
	}
	keys := []string{}
	for _, g := range page.Items {
		keys = append(keys, g.Key)
	}
	want := []string{"file:library:6", "file:output:o3", "file:output:o2", "file:output:o1"}
	if len(keys) != len(want) || page.NextCursor != nil {
		t.Fatalf("keys %v next %v", keys, page.NextCursor)
	}
	for i := range want {
		if keys[i] != want[i] {
			t.Fatalf("keys %v, want %v", keys, want)
		}
	}
	o1 := page.Items[3]
	if o1.Name != "Keychain red" || o1.Counts.Total != 2 || o1.Counts.Done != 1 || o1.Counts.Queued != 1 ||
		o1.Counts.SuccessPercent == nil || *o1.Counts.SuccessPercent != 100 || len(o1.Printers) != 1 ||
		str(o1.Printers[0].Printer) != printer || o1.NewestArchiveID == nil || *o1.NewestArchiveID != 101 {
		t.Fatalf("o1 %+v", o1)
	}
	if o3 := page.Items[1]; o3.Counts.Printing != 1 || !o3.Printers[0].Printing {
		t.Fatalf("o3 %+v", o3)
	}
	if lib := page.Items[0]; lib.Counts.Unknown != 1 || lib.Name != "file:library:6" || lib.Cover != nil {
		t.Fatalf("library %+v", lib)
	}
}

func TestTheListGroupsByFamilyAndFilters(t *testing.T) {
	a := newApp(t)
	a.stacks()
	var page Page[Group]
	if code := a.get("/api/v1/print-groups?by=family", &page); code != 200 || len(page.Items) != 2 {
		t.Fatalf("status %d %+v", code, page)
	}
	family := page.Items[1]
	if family.Key != "family:keychain" || family.Name != "Keychain" || family.Counts.Total != 4 ||
		family.Counts.Done != 1 || family.Counts.Failed != 1 || family.Counts.Printing != 1 || family.Counts.Queued != 1 {
		t.Fatalf("family %+v", family)
	}
	// A narrowing filter counts no queued copy.
	if code := a.get("/api/v1/print-groups?by=family&printer_id=1", &page); code != 200 || page.Items[1].Counts.Queued != 0 {
		t.Fatalf("filtered %d %+v", code, page)
	}
	if code := a.get("/api/v1/print-groups?by=file&status=failed", &page); code != 200 || len(page.Items) != 1 ||
		page.Items[0].Key != "file:output:o2" {
		t.Fatalf("status filter %d %+v", code, page)
	}
	if code := a.get("/api/v1/print-groups?by=file&slug=keychain-copy", &page); code != 200 || len(page.Items) != 1 {
		t.Fatalf("slug %d %+v", code, page)
	}
	if code := a.get("/api/v1/print-groups?by=file&library_file_id=6", &page); code != 200 || len(page.Items) != 1 {
		t.Fatalf("library %d %+v", code, page)
	}
	today := time.Now().UTC().Format(time.DateOnly)
	if code := a.get("/api/v1/print-groups?by=file&from=2000-01-01&to="+today+"&q=red", &page); code != 200 ||
		len(page.Items) != 1 || page.Items[0].Key != "file:output:o1" {
		t.Fatalf("q %d %+v", code, page)
	}
}

func TestTheListPagesWithACursor(t *testing.T) {
	a := newApp(t)
	a.stacks()
	var seen []string
	path := "/api/v1/print-groups?by=file&limit=3"
	for range 5 {
		var page Page[Group]
		if code := a.get(path, &page); code != 200 {
			t.Fatalf("status %d", code)
		}
		for _, g := range page.Items {
			seen = append(seen, g.Key)
		}
		if page.NextCursor == nil {
			break
		}
		path = "/api/v1/print-groups?by=file&limit=3&cursor=" + url.QueryEscape(*page.NextCursor)
	}
	if len(seen) != 4 || seen[3] != "file:output:o1" {
		t.Fatalf("seen %v", seen)
	}
}

func TestTheListRefusesWhatItCannotRead(t *testing.T) {
	a := newApp(t)
	for _, q := range []string{
		"", "by=nope", "by=file&slug=keychain&library_file_id=1", "by=file&limit=0", "by=file&limit=51",
		"by=file&cursor=zzz", "by=file&from=yesterday", "by=file&printer=abc", "by=file&slug=Bad_Slug",
		"by=file&library_file_id=0", "by=file&printer_id=x",
	} {
		if code, out := a.raw("/api/v1/print-groups?" + q); code != 422 {
			t.Errorf("%q: %d %v", q, code, out)
		}
	}
}

func TestAGroupsCopies(t *testing.T) {
	a := newApp(t)
	a.stacks()
	var page Page[Copy]
	if code := a.get("/api/v1/print-groups/"+url.PathEscape("family:keychain")+"/copies?limit=3", &page); code != 200 ||
		len(page.Items) != 3 || page.NextCursor == nil {
		t.Fatalf("status %d %+v", code, page)
	}
	if page.Items[0].Status != StatusPrinting || str(page.Items[0].RunID) != "r3" {
		t.Fatalf("first %+v", page.Items[0])
	}
	var rest Page[Copy]
	if code := a.get("/api/v1/print-groups/family:keychain/copies?limit=3&cursor="+url.QueryEscape(*page.NextCursor), &rest); code != 200 ||
		len(rest.Items) != 1 || rest.Items[0].Status != StatusQueued || rest.NextCursor != nil {
		t.Fatalf("rest %d %+v", code, rest)
	}
	code, body := a.raw("/api/v1/print-groups/file:output:o1/copies")
	items, _ := body["items"].([]any)
	if code != 200 || len(items) != 2 {
		t.Fatalf("o1 %d %v", code, body)
	}
	first := items[0].(map[string]any)
	for _, field := range []string{"id", "archive_id", "run_id", "subject", "output_id", "slug", "library_file_id", "output_name",
		"status", "printer", "printer_id", "printer_name", "started_at", "ended_at", "seconds", "filament_grams", "cover"} {
		if _, ok := first[field]; !ok {
			t.Errorf("a copy has no %q: %v", field, first)
		}
	}
	if first["archive_id"] != float64(101) || first["status"] != StatusCompleted {
		t.Fatalf("o1's first %v", first)
	}
	for _, bad := range []string{"print:abc", "file:model:x", "family:"} {
		if code, _ := a.raw("/api/v1/print-groups/" + url.PathEscape(bad) + "/copies"); code != 422 {
			t.Errorf("%q: %d", bad, code)
		}
	}
	if code, body := a.raw("/api/v1/print-groups/print:999/copies"); code != 200 || len(body["items"].([]any)) != 0 {
		t.Fatalf("an empty group %d %v", code, body)
	}
}

func TestAGroupsWireShape(t *testing.T) {
	a := newApp(t)
	a.stacks()
	code, body := a.raw("/api/v1/print-groups?by=file&limit=1")
	if code != 200 {
		t.Fatalf("status %d", code)
	}
	if _, ok := body["next_cursor"]; !ok {
		t.Fatal("no next_cursor")
	}
	g := body["items"].([]any)[0].(map[string]any)
	for _, field := range []string{"key", "level", "name", "slug", "output_id", "library_file_id", "cover",
		"newest_archive_id", "newest_at", "counts", "printers", "counted_all"} {
		if _, ok := g[field]; !ok {
			t.Errorf("a group has no %q", field)
		}
	}
	counts := g["counts"].(map[string]any)
	for _, field := range []string{"total", "done", "failed", "cancelled", "printing", "queued", "unknown",
		"success_percent", "average_seconds", "filament_grams"} {
		if _, ok := counts[field]; !ok {
			t.Errorf("counts have no %q", field)
		}
	}
}

// The copies route reads only its group's copies, so an older group's page is whole when
// the history holds more newer copies than one read takes.
func TestAnOlderGroupsCopiesPastTheCap(t *testing.T) {
	a := newApp(t)
	a.groups.maxCopies = 2
	a.template("fam", "Fam", "")
	a.template("fam-copy", "Fam copy", "fam")
	a.output("o-a", "fam-copy", "A")
	a.output("o-b", "fam", "B")
	a.output("o-new", "other", "New")
	a.link("output:o-a", 1, "content_hash", nil, nil)
	a.link("output:o-b", 2, "content_hash", nil, nil)
	a.link("library:5", 3, "content_hash", nil, nil)
	a.link("model:lone", 4, "import", nil, nil)
	a.exec(`UPDATE print_links SET first_seen = now() - make_interval(days => 10 - archive_id::int)`)
	for _, archive := range []int64{10, 11, 12} {
		a.link("output:o-new", archive, "content_hash", nil, nil)
		a.exec(`UPDATE print_links SET first_seen = now() - make_interval(mins => 20 - archive_id::int) WHERE archive_id = $1`, archive)
	}
	for key, want := range map[string][]float64{
		"file:output:o-a":  {1},
		"family:fam":       {2, 1},
		"file:library:5":   {3},
		"family:library:5": {3},
		"print:4":          {4},
		// More copies than one read takes: the page stops at the newest.
		"file:output:o-new": {12, 11},
	} {
		code, body := a.raw("/api/v1/print-groups/" + url.PathEscape(key) + "/copies")
		if code != 200 {
			t.Errorf("%s: %d %v", key, code, body)
			continue
		}
		items, _ := body["items"].([]any)
		var got []float64
		for _, item := range items {
			got = append(got, item.(map[string]any)["archive_id"].(float64))
		}
		if len(got) != len(want) {
			t.Errorf("%s: archives %v, want %v", key, got, want)
			continue
		}
		for i := range want {
			if got[i] != want[i] {
				t.Errorf("%s: archives %v, want %v", key, got, want)
				break
			}
		}
	}
}
