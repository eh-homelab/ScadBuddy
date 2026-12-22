package printerrefill

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

const (
	h2cID  = "6a1b0c4e-5d2f-4a77-9a9b-31b598000001"
	bareID = "00000000-0000-4000-8000-000000000001"
)

// seed is the H2C with its measured report and a printer with no report.
func seed(t *testing.T) *pgxpool.Pool {
	pool := testdb.New(t)
	if _, err := pool.Exec(t.Context(), `INSERT INTO printers (id, serial, name)
		VALUES ($1, '31B', '3DP-31B-598'), ($2, 'other', 'Other')`, h2cID, bareID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO printer_reports (printer_id, report, seen_at)
		VALUES ($1, $2::jsonb, '2026-12-22T10:00:00Z')`, h2cID, h2c); err != nil {
		t.Fatal(err)
	}
	return pool
}

func get(t *testing.T, pool *pgxpool.Pool, printer string) (int, map[string]any) {
	t.Helper()
	route := Public(pool, nil, nil)[Area][0]
	mux := http.NewServeMux()
	mux.Handle(route.Pattern, route.Handler)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/printers/"+printer+"/refill", nil))
	out := map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func TestTheH2CsRefillGroupsComeFromItsStoredReport(t *testing.T) {
	pool := seed(t)
	code, body := get(t, pool, h2cID)
	if code != 200 || body["printer_id"] != h2cID || body["format"] != "fila_backup" ||
		body["enabled"] != true || body["editable"] != false || body["seen_at"] != "2026-12-22T10:00:00Z" ||
		body["supported"] != true {
		t.Fatalf("%d %v", code, body)
	}
	groups, _ := body["groups"].([]any)
	if len(groups) != 2 {
		t.Fatalf("groups: %v", body["groups"])
	}
	first, _ := groups[0].(map[string]any)
	slots, _ := first["slots"].([]any)
	if first["extruder"] != float64(0) || first["filament_id"] != "P56e25b4" || len(slots) != 2 {
		t.Fatalf("group 0: %v", first)
	}
	slot, _ := slots[1].(map[string]any)
	want := map[string]any{"ams_id": float64(3), "slot_id": float64(1), "created": nil, "material": "PLA", "colour": "#000080", "tray_info_idx": "P56e25b4"}
	if len(slot) != len(want) {
		t.Errorf("slot keys: %v", slot)
	}
	for k, v := range want {
		if slot[k] != v {
			t.Errorf("slot %s: %v", k, slot[k])
		}
	}
}

func TestAPrinterWithNoReportHasNoGroups(t *testing.T) {
	pool := seed(t)
	code, body := get(t, pool, bareID)
	groups, ok := body["groups"].([]any)
	if code != 200 || !ok || len(groups) != 0 || body["printer_id"] != bareID {
		t.Fatalf("%d %v", code, body)
	}
	for _, key := range []string{"seen_at", "format", "enabled", "editable", "supported"} {
		if v, ok := body[key]; !ok || v != nil {
			t.Errorf("%s: %v (present %v)", key, v, ok)
		}
	}
}

func TestAnUnknownOrMalformedPrinterIsRefused(t *testing.T) {
	pool := seed(t)
	if code, problem := get(t, pool, "00000000-0000-4000-8000-0000000000ff"); code != 404 || problem["reason"] != "printer_not_found" {
		t.Errorf("unknown: %d %v", code, problem)
	}
	if code, _ := get(t, pool, "not-a-uuid"); code != 422 {
		t.Errorf("malformed: %d", code)
	}
}
