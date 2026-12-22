package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/printerrefill"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// Area printer-refill (#9452) serves a registry printer's auto-refill groups from Go behind
// the gate; without the area the path goes on to Python.
func TestThePrinterRefillAreaServesARegistryPrinter(t *testing.T) {
	pool := testdb.New(t)
	const id = "7f6876fe-546e-432b-b155-9e4cb6a6eab7"
	if _, err := pool.Exec(t.Context(), `INSERT INTO printers (id, serial, name) VALUES ($1, '32X', 'H3C')`, id); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO printer_reports (printer_id, report, seen_at) VALUES ($1,
		'{"fun2": "18F833B7F", "cfg": "7C0306FDA19", "RefillInfo": []}', now())`, id); err != nil {
		t.Fatal(err)
	}
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	path := "/api/v1/printers/" + id + "/refill"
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
	status, body := get("printer-refill")
	if status != 200 || body["printer_id"] != id || body["format"] != "refill_info" || body["enabled"] != true || body["editable"] != true {
		t.Fatalf("%d %v", status, body)
	}
	if status, _ := get(""); status != http.StatusTeapot {
		t.Errorf("without the area: %d, not Python's", status)
	}
}

// sentSwitch records the switch's runs.
type sentSwitch struct{ ids []string }

func (s *sentSwitch) Started(context.Context, string) (bool, error) { return false, nil }

func (s *sentSwitch) Run(_ context.Context, id string, _ printerrefill.LanCommandRun, _ time.Duration) (*printerrefill.LanCommandOutcome, error) {
	s.ids = append(s.ids, id)
	return nil, nil
}

// The switch (#9452) is served behind the gate with the area, on the router's LanCommands,
// and answers 503 without them; without the area the PUT goes on to Python.
func TestThePrinterRefillAreaServesTheSwitch(t *testing.T) {
	pool := testdb.New(t)
	const id = "7f6876fe-546e-432b-b155-9e4cb6a6eab8"
	if _, err := pool.Exec(t.Context(), `INSERT INTO printers (id, serial, name, kind, lan_host, lan_cert_sha256,
			access_code_sealed, access_code_dek_sealed, access_code_kek_id)
		VALUES ($1, '31B', 'H2C', 'physical', '10.0.0.5', 'ab', '\x01', '\x02', 'k')`, id); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO printer_reports (printer_id, report, seen_at) VALUES ($1,
		'{"cfg": "D0181FDA99", "filam_bak": [3]}', now())`, id); err != nil {
		t.Fatal(err)
	}
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	put := func(areas string, options ...routerOption) (int, map[string]any) {
		router, err := newRouter(pool, next, nil, areas, "", nil, nil, nil, nil, options...)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPut, "/api/v1/printers/"+id+"/refill", strings.NewReader(`{"enabled": true}`))
		req.Header.Set(auth.RequestHeader, "1")
		req.Header.Set("Idempotency-Key", "k")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		out := map[string]any{}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	sent := &sentSwitch{}
	if status, body := put("printer-refill", withLanCommands(sent)); status != http.StatusAccepted ||
		body["workflow_id"] != printerrefill.WorkflowID(id, "k") || len(sent.ids) != 1 {
		t.Fatalf("%d %v %v", status, body, sent.ids)
	}
	if status, body := put("printer-refill"); status != http.StatusServiceUnavailable || body["code"] != "writes_not_configured" {
		t.Errorf("without Temporal: %d %v", status, body)
	}
	if status, _ := put(""); status != http.StatusTeapot {
		t.Errorf("without the area: %d, not Python's", status)
	}
}
