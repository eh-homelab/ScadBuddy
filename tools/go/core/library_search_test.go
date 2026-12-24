package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// Area library-search (#7336) ranks the native library's files from Go behind the gate;
// without the area the path goes on to Python, which has no handler there.
func TestTheLibrarySearchAreaRanksTheNativeLibrary(t *testing.T) {
	pool := testdb.New(t)
	if _, err := pool.Exec(t.Context(), `INSERT INTO settings (name, value) VALUES ('library_backend', '"native"');
		INSERT INTO library_files (id, name, size, sha256, blob_key, media_type) OVERRIDING SYSTEM VALUE
		VALUES (7, 'Dragon.3mf', 1, 'a', 'k7', 'model/3mf')`); err != nil {
		t.Fatal(err)
	}
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	get := func(areas string) (int, map[string]any) {
		router, err := newRouter(pool, next, nil, areas, "", nil, nil, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodGet, "/api/v1/library/search?q=dragon", nil)
		req.Header.Set(auth.RequestHeader, "1")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		out := map[string]any{}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	status, body := get("library-search")
	items, _ := body["items"].([]any)
	if status != 200 || len(items) != 1 || items[0].(map[string]any)["id"] != float64(7) {
		t.Fatalf("search: %d %v", status, body)
	}
	if status, _ := get(""); status != http.StatusTeapot {
		t.Errorf("without the area: %d, not Python's", status)
	}
}

// The library search was compiled before each run, for longer than it ran (#11571).
func TestCorePoolRunsWithoutJIT(t *testing.T) {
	pool := testdb.NewWith(t, configurePool)
	var jit, app string
	if err := pool.QueryRow(t.Context(), `SELECT current_setting('jit'), current_setting('application_name')`).Scan(&jit, &app); err != nil {
		t.Fatal(err)
	}
	if jit != "off" || app != "scadbuddy-core" {
		t.Fatalf("jit %q, application_name %q", jit, app)
	}
}
