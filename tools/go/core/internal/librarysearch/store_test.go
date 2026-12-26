package librarysearch

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

// seed is a native library: Keychains/Gifts and Brackets, two models, and files that a
// name, a folder, a model or a model's tag finds, a trashed one and a copy.
func seed(t *testing.T) *pgxpool.Pool {
	pool := testdb.New(t)
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO settings (name, value) VALUES ('library_backend', '"native"');
		INSERT INTO library_folders (id, parent_id, name) OVERRIDING SYSTEM VALUE VALUES
			(1, NULL, 'Keychains'), (2, 1, 'Gifts'), (3, NULL, 'Brackets');
		INSERT INTO templates (template_id, origin, meta, name, updated_at, has_readme, files_stamp) VALUES
			('name-tag', 'mine', '{"tags": ["keychain", "gift"]}', 'Name Tag', now(), false, 's'),
			('shelf-bracket', 'mine', '{"tags": ["hardware"]}', 'Shelf Bracket', now(), false, 's');
		INSERT INTO outputs (output_id, slug, meta, created_at) VALUES ('o1', 'name-tag', '{}', now());
		INSERT INTO library_files (id, folder_id, name, size, sha256, blob_key, media_type, output_id,
			updated_at, deleted_at) OVERRIDING SYSTEM VALUE VALUES
			(10, 2, 'Dragon_Keychain.3mf', 100, 'aaa', 'k10', 'model/3mf', NULL, '2026-12-01', NULL),
			(11, 1, 'dragon keychain copy.3mf', 100, 'aaa', 'k11', 'model/3mf', NULL, '2026-12-02', NULL),
			(12, 2, 'Elan.gcode.3mf', 200, 'bbb', 'k12', 'model/3mf', 'o1', '2026-12-01', NULL),
			(13, 3, 'bracket.stl', 300, 'ccc', 'k13', 'model/stl', NULL, '2026-12-01', NULL),
			(14, 1, 'Dragon old.3mf', 100, 'ddd', 'k14', 'model/3mf', NULL, '2026-12-01', now()),
			(15, NULL, 'plate.3mf', 100, 'eee', 'k15', 'model/3mf', NULL, '2026-12-01', NULL);
		INSERT INTO library_file_associations (library_file_id, target, relation, created_by)
			VALUES (15, 'model:shelf-bracket', 'source', '{}');
		INSERT INTO print_runs (id, output_id, idempotency_key, status) VALUES
			('r1', 'library:12', 'k1', 'succeeded'), ('r2', 'library:12', 'k2', 'failed');
		INSERT INTO print_links (subject, archive_id, matched_by) VALUES ('library:13', 5, 'content_hash')`); err != nil {
		t.Fatal(err)
	}
	return pool
}

func get(t *testing.T, pool *pgxpool.Pool, query url.Values) (int, Result, map[string]any) {
	t.Helper()
	route := PublicAreas(pool, nil)[Area][0]
	mux := http.NewServeMux()
	mux.Handle(route.Pattern, route.Handler)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path+"?"+query.Encode(), nil))
	var out Result
	problem := map[string]any{}
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("%s: %v", rec.Body, err)
		}
	} else {
		_ = json.Unmarshal(rec.Body.Bytes(), &problem)
	}
	return rec.Code, out, problem
}

func ids(r Result) []int64 {
	out := []int64{}
	for _, h := range r.Items {
		out = append(out, h.ID)
	}
	return out
}

func search1(t *testing.T, pool *pgxpool.Pool, kv ...string) Result {
	t.Helper()
	query := url.Values{}
	for i := 0; i+1 < len(kv); i += 2 {
		query.Add(kv[i], kv[i+1])
	}
	code, out, problem := get(t, pool, query)
	if code != http.StatusOK {
		t.Fatalf("%v: %d %v", kv, code, problem)
	}
	return out
}

func TestANameMatchFindsTheLiveFilesWithTheirSpansAndCopies(t *testing.T) {
	pool := seed(t)
	got := search1(t, pool, "q", "Dragon")
	if !slices.Equal(got.Words, []string{"dragon"}) || len(got.Items) != 2 || got.NextCursor != nil {
		t.Fatalf("%+v", got)
	}
	for _, h := range got.Items {
		if h.ID != 10 && h.ID != 11 {
			t.Fatalf("hit %d", h.ID)
		}
		want := []Match{{"dragon", "name", 0, 0, 6, KindPrefix}}
		if !slices.Equal(h.Matches, want) || h.Copies != 1 || len(h.CopyIDs) != 1 || h.Trashed {
			t.Fatalf("%+v", h)
		}
	}
	first := got.Items[0]
	if first.ID != 10 || first.FileType != "3mf" || len(first.FolderPath) != 2 ||
		first.FolderPath[1] != (Folder{ID: 2, Name: "Gifts"}) || first.CopyIDs[0] != 11 {
		t.Fatalf("the shorter name ranks first, with its path: %+v", first)
	}
	if got.Items[0].Score < got.Items[1].Score {
		t.Fatalf("scores %v, %v", got.Items[0].Score, got.Items[1].Score)
	}
}

func TestATypoFindsTheWordByTrigrams(t *testing.T) {
	got := search1(t, seed(t), "q", "dragn")
	if len(got.Items) != 2 {
		t.Fatalf("%+v", got)
	}
	if m := got.Items[0].Matches; len(m) != 1 || m[0] != (Match{"dragn", "name", 0, 0, 6, KindFuzzy}) {
		t.Fatalf("%+v", m)
	}
}

func TestEveryWordMustMatchSomeField(t *testing.T) {
	pool := seed(t)
	got := search1(t, pool, "q", "gifts")
	if !slices.Equal(ids(got), []int64{12, 10}) && !slices.Equal(ids(got), []int64{10, 12}) {
		t.Fatalf("a folder finds what is under it: %v", ids(got))
	}
	for _, h := range got.Items {
		if !slices.Equal(h.Matches, []Match{{"gifts", "path", 1, 0, 5, KindPrefix}}) {
			t.Fatalf("%+v", h.Matches)
		}
	}
	got = search1(t, pool, "q", "name tag")
	if !slices.Equal(ids(got), []int64{12}) || got.Items[0].Model == nil || got.Items[0].Model.Slug != "name-tag" ||
		!slices.Equal(got.Items[0].Model.Tags, []string{"keychain", "gift"}) {
		t.Fatalf("a model finds its output's file: %+v", got)
	}
	if m := got.Items[0].Matches; len(m) != 2 || m[0].Field != "model" || m[1] != (Match{"tag", "model", 0, 5, 8, KindPrefix}) {
		t.Fatalf("%+v", m)
	}
	got = search1(t, pool, "q", "hardware")
	if !slices.Equal(ids(got), []int64{15}) || got.Items[0].Matches[0] != (Match{"hardware", "tags", 0, 0, 8, KindPrefix}) {
		t.Fatalf("an associated model's tag finds the file: %+v", got)
	}
	if got := search1(t, pool, "q", "dragon bracket"); len(got.Items) != 0 {
		t.Fatalf("%v", ids(got))
	}
	// "keychain" is file 10's and 11's name and file 12's model's tag: the name outranks.
	got = search1(t, pool, "q", "keychain")
	if len(got.Items) != 3 || got.Items[2].ID != 12 {
		t.Fatalf("%v", ids(got))
	}
}

func TestTheFiltersNarrowTheHits(t *testing.T) {
	pool := seed(t)
	if got := search1(t, pool, "q", "elan", "type", "sliced"); !slices.Equal(ids(got), []int64{12}) ||
		!got.Items[0].Sliced || got.Items[0].PrintCount != 1 {
		t.Fatalf("%+v", got)
	}
	if got := search1(t, pool, "q", "elan", "type", "stl"); len(got.Items) != 0 {
		t.Fatalf("%v", ids(got))
	}
	if got := search1(t, pool, "q", "bracket", "printed", "true"); !slices.Equal(ids(got), []int64{13}) ||
		got.Items[0].PrintCount != 1 {
		t.Fatalf("an archive linked by no run counts: %+v", got)
	}
	if got := search1(t, pool, "q", "bracket", "printed", "false"); !slices.Equal(ids(got), []int64{15}) {
		t.Fatalf("%v", ids(got))
	}
	got := search1(t, pool, "q", "dragon", "include_trash", "true")
	if len(got.Items) != 3 || !slices.ContainsFunc(got.Items, func(h Hit) bool { return h.ID == 14 && h.Trashed }) {
		t.Fatalf("%+v", got)
	}
	if got := search1(t, pool, "q", "dragon", "folder_id", "1"); len(got.Items) != 2 {
		t.Fatalf("a folder's scope holds its subfolders: %v", ids(got))
	}
	if got := search1(t, pool, "q", "dragon", "folder_id", "3"); len(got.Items) != 0 {
		t.Fatalf("%v", ids(got))
	}
	code, _, problem := get(t, pool, url.Values{"q": {"dragon"}, "folder_id": {"999"}})
	if code != http.StatusNotFound || problem["reason"] != "folder_not_found" {
		t.Fatalf("%d %v", code, problem)
	}
}

// TestBracketsSplitWordsInTheSQLAsInGo checks that the SQL's norm class and isSeparator cut a
// name at the same brackets and parentheses, so each word matches and its span is Go's (#10724).
func TestBracketsSplitWordsInTheSQLAsInGo(t *testing.T) {
	pool := seed(t)
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO library_files (id, folder_id, name, size, sha256, blob_key, media_type, updated_at)
		OVERRIDING SYSTEM VALUE VALUES (16, NULL, 'Lamp(v2)[final].3mf', 100, 'fff', 'k16', 'model/3mf', '2026-12-01')`); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		q    string
		want Match
	}{
		{"v2", Match{"v2", "name", 0, 5, 7, KindPrefix}},
		{"final", Match{"final", "name", 0, 9, 14, KindPrefix}},
		{"[final]", Match{"final", "name", 0, 9, 14, KindPrefix}},
		{"(v2)", Match{"v2", "name", 0, 5, 7, KindPrefix}},
	} {
		got := search1(t, pool, "q", c.q)
		if !slices.Equal(ids(got), []int64{16}) || !slices.Equal(got.Items[0].Matches, []Match{c.want}) {
			t.Fatalf("%q: %+v", c.q, got)
		}
	}
	if got := search1(t, pool, "q", "lamp final"); !slices.Equal(ids(got), []int64{16}) || len(got.Items[0].Matches) != 2 {
		t.Fatalf("%+v", got)
	}
}

func TestPagesFollowTheCursor(t *testing.T) {
	pool := seed(t)
	first := search1(t, pool, "q", "dragon", "limit", "1")
	if len(first.Items) != 1 || first.NextCursor == nil {
		t.Fatalf("%+v", first)
	}
	second := search1(t, pool, "q", "dragon", "limit", "1", "cursor", *first.NextCursor)
	if len(second.Items) != 1 || second.Items[0].ID == first.Items[0].ID {
		t.Fatalf("%+v", second)
	}
	if second.NextCursor != nil {
		third := search1(t, pool, "q", "dragon", "limit", "1", "cursor", *second.NextCursor)
		if len(third.Items) != 0 || third.NextCursor != nil {
			t.Fatalf("%+v", third)
		}
	}
	code, _, problem := get(t, pool, url.Values{"q": {"keychain"}, "cursor": {*first.NextCursor}})
	if code != http.StatusUnprocessableEntity {
		t.Fatalf("another search's cursor: %d %v", code, problem)
	}
}

func TestTheRouteAnswersOnlyANativeLibrary(t *testing.T) {
	pool := seed(t)
	code, _, problem := get(t, pool, url.Values{"q": {"--"}})
	if code != http.StatusUnprocessableEntity {
		t.Fatalf("a q of separators: %d %v", code, problem)
	}
	if _, err := pool.Exec(t.Context(), `UPDATE settings SET value = '"bambuddy"' WHERE name = 'library_backend'`); err != nil {
		t.Fatal(err)
	}
	code, _, problem = get(t, pool, url.Values{"q": {"dragon"}})
	if code != http.StatusConflict || problem["reason"] != "library_not_native" {
		t.Fatalf("%d %v", code, problem)
	}
	if _, err := pool.Exec(t.Context(), `DELETE FROM settings WHERE name = 'library_backend'`); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SCADBUDDY_LIBRARY_BACKEND", "native")
	if code, _, problem = get(t, pool, url.Values{"q": {"dragon"}}); code != http.StatusOK {
		t.Fatalf("the environment's backend: %d %v", code, problem)
	}
}

// Only the files a word matched are scored (#11575): the plan holds the candidates (`base`)
// as a CTE of its own, and the words pick them inside it. Inlined, the planner scored every
// file of the library first.
func TestOnlyTheCandidatesAreScored(t *testing.T) {
	pool := seed(t)
	rows, err := pool.Query(t.Context(), "EXPLAIN (COSTS OFF) "+searchSQL, []string{"dragon"}, "dragon", 1,
		false, nil, []string{}, nil, nil, nil, nil, nil, 21)
	if err != nil {
		t.Fatal(err)
	}
	plan, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	at := slices.IndexFunc(plan, func(line string) bool { return strings.TrimSpace(line) == "CTE base" })
	if at < 0 {
		t.Fatalf("the candidates are not a CTE of the plan:\n%s", strings.Join(plan, "\n"))
	}
	// base's own steps are the lines under it that are indented deeper.
	indent := func(line string) int { return len(line) - len(strings.TrimLeft(line, " ")) }
	base := plan[at+1:]
	if end := slices.IndexFunc(base, func(line string) bool { return indent(line) <= indent(plan[at]) }); end >= 0 {
		base = base[:end]
	}
	steps := strings.Join(base, "\n")
	// The files that a word names, those in a folder that it names, and those of a model.
	for _, scan := range []string{"CTE Scan on words", " on library_folders d", "CTE Scan on hit_models"} {
		if !strings.Contains(steps, scan) {
			t.Errorf("no %q among the steps that make the candidates:\n%s", scan, steps)
		}
	}
}
