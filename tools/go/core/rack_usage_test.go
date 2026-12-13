package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// Area printer-rack-usage (#10307) serves a registry printer's rack usage from Go behind
// the gate, with no Bambuddy; without the area the path goes on to Python.
func TestThePrinterRackUsageAreaServesARegistryPrinter(t *testing.T) {
	pool := testdb.New(t)
	const id = "7f6876fe-546e-432b-b155-9e4cb6a6eab7"
	if _, err := pool.Exec(t.Context(), `INSERT INTO printers (id, serial, name) VALUES ($1, '32X', 'H3C')`, id); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO printer_reports (printer_id, report, seen_at) VALUES ($1,
		'{"device": {"nozzle": {"info": [{"id": 16, "sn": "a", "addr_id": 0}, {"id": 0, "sn": "b", "addr_id": 1}]}}}', now())`, id); err != nil {
		t.Fatal(err)
	}
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	path := "/api/v1/printers/" + id + "/rack-usage"
	get := func(areas string) (int, map[string]any) {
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
	status, body := get("printer-rack-usage")
	hotends, _ := body["hotends"].([]any)
	if status != 200 || body["printer_id"] != id || len(hotends) != 2 {
		t.Fatalf("%d %v", status, body)
	}
	if status, _ := get(""); status != http.StatusTeapot {
		t.Errorf("without the area: %d, not Python's", status)
	}
}
