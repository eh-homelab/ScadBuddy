package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// Area print-groups (#9561) serves the stacks and a stack's copies from Go behind the gate,
// with no Bambuddy; without the area both paths go on to Python.
func TestThePrintGroupsAreaServesTheStacks(t *testing.T) {
	pool := testdb.New(t)
	if _, err := pool.Exec(t.Context(), `INSERT INTO outputs (output_id, slug, meta, created_at)
		VALUES ('o1', 'keychain', '{"name":"Keychain"}', now());
		INSERT INTO print_links (subject, archive_id, matched_by) VALUES ('output:o1', 5, 'content_hash')`); err != nil {
		t.Fatal(err)
	}
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	get := func(areas, path string) (int, map[string]any) {
		router, err := newRouter(pool, next, nil, areas, "", nil, nil, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set(auth.RequestHeader, "1")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		out := map[string]any{}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	status, body := get("print-groups", "/api/v1/print-groups?by=file")
	items, _ := body["items"].([]any)
	if status != 200 || len(items) != 1 || items[0].(map[string]any)["key"] != "file:output:o1" {
		t.Fatalf("list: %d %v", status, body)
	}
	if status, body := get("print-groups", "/api/v1/print-groups/file:output:o1/copies"); status != 200 ||
		len(body["items"].([]any)) != 1 {
		t.Fatalf("copies: %d %v", status, body)
	}
	for _, path := range []string{"/api/v1/print-groups?by=file", "/api/v1/print-groups/file:output:o1/copies"} {
		if status, _ := get("", path); status != http.StatusTeapot {
			t.Errorf("%s without the area: %d, not Python's", path, status)
		}
	}
}

// Area prints-list (#10002) serves the flat History list from Go with no Bambuddy;
// without the area the path goes on to Python, whose handler stays.
func TestThePrintsListAreaServesTheFlatList(t *testing.T) {
	pool := testdb.New(t)
	if _, err := pool.Exec(t.Context(), `INSERT INTO outputs (output_id, slug, meta, created_at)
		VALUES ('o1', 'keychain', '{"name":"Keychain"}', now());
		INSERT INTO print_links (subject, archive_id, matched_by) VALUES ('output:o1', 5, 'content_hash')`); err != nil {
		t.Fatal(err)
	}
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	get := func(areas, path string) (int, map[string]any) {
		router, err := newRouter(pool, next, nil, areas, "", nil, nil, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set(auth.RequestHeader, "1")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		out := map[string]any{}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	status, body := get("prints-list", "/api/v1/prints")
	items, _ := body["items"].([]any)
	if status != 200 || len(items) != 1 || items[0].(map[string]any)["archive_id"] != float64(5) {
		t.Fatalf("list: %d %v", status, body)
	}
	for _, c := range []struct{ areas, path string }{
		{"", "/api/v1/prints"}, {"print-groups", "/api/v1/prints"}, {"prints-list", "/api/v1/prints/5"},
	} {
		if status, _ := get(c.areas, c.path); status != http.StatusTeapot {
			t.Errorf("%s with areas %q: %d, not Python's", c.path, c.areas, status)
		}
	}
}

// Area print-library-file (#9603) serves a print's library file link; without the area the
// path goes on to Python, which has no such route.
func TestThePrintLibraryFileAreaServesTheLink(t *testing.T) {
	pool := testdb.New(t)
	if _, err := pool.Exec(t.Context(), `INSERT INTO print_links (subject, archive_id, matched_by)
		VALUES ('library:1000000001', 5, 'import')`); err != nil {
		t.Fatal(err)
	}
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	get := func(areas string) (int, map[string]any) {
		router, err := newRouter(pool, next, nil, areas, "", nil, nil, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodGet, "/api/v1/prints/5/library-file", nil)
		req.Header.Set(auth.RequestHeader, "1")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		out := map[string]any{}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	if status, body := get("print-library-file"); status != 200 || body["recorded_library_file_id"] != float64(1000000001) {
		t.Fatalf("with the area: %d %v", status, body)
	}
	for _, areas := range []string{"", "prints-list", "print-groups"} {
		if status, _ := get(areas); status != http.StatusTeapot {
			t.Errorf("areas %q: %d, not Python's", areas, status)
		}
	}
}
