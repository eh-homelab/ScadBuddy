package main

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// Area print-recordings (#7329) serves the print recordings from Go behind the gate;
// without the area the path goes on to Python.
func TestThePrintRecordingsAreaServesTheList(t *testing.T) {
	pool := testdb.New(t)
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	get := func(areas, path string) int {
		router, err := newRouter(pool, next, nil, areas, "", nil, nil, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set(auth.RequestHeader, "1")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec.Code
	}
	if status := get("print-recordings", "/api/v1/prints/recordings"); status != 200 {
		t.Errorf("the list: %d", status)
	}
	if status := get("print-recordings", "/api/v1/prints/recordings/00000000-0000-4000-8000-000000000001"); status != 404 {
		t.Errorf("an unknown recording: %d", status)
	}
	if status := get("", "/api/v1/prints/recordings"); status != http.StatusTeapot {
		t.Errorf("without the area: %d, not Python's", status)
	}
}
