package main

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// Area entity-property-history (#8206) serves both history reads from Go behind the gate;
// without the area the paths go on to Python.
func TestTheEntityPropertyHistoryAreaServesBothReads(t *testing.T) {
	pool := testdb.New(t)
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	get := func(areas, path string) (int, string) {
		router, err := newRouter(pool, next, nil, areas, "", nil, nil, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set(auth.RequestHeader, "1")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec.Code, rec.Body.String()
	}
	for _, path := range []string{
		"/api/v1/entities/spool:1/properties/history",
		"/api/v1/entity-kinds/spool/property-schema/history",
	} {
		if status, body := get("entity-property-history", path); status != 200 || body != `{"changes":[]}` {
			t.Errorf("%s: %d %s", path, status, body)
		}
		if status, _ := get("", path); status != http.StatusTeapot {
			t.Errorf("%s without the area: %d, not Python's", path, status)
		}
	}
}
