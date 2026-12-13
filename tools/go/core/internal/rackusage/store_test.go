package rackusage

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
	h3c   = "7f6876fe-546e-432b-b155-9e4cb6a6eab7"
	empty = "00000000-0000-4000-8000-000000000001"
)

// seed is the H3C with its stored report, a printer with no report, and the H3C's first
// hotend's records: a Bambuddy-queue print and a LAN print, each with its spools, and the
// picks behind them.
func seed(t *testing.T) *pgxpool.Pool {
	pool := testdb.New(t)
	report := `{"device": {"nozzle": ` + string(fixture(t, "h3c-nozzle.json")) + `}}`
	if _, err := pool.Exec(t.Context(), `INSERT INTO printers (id, serial, name)
		VALUES ($1, '32X', '3DP-32X-898'), ($2, 'other', 'Other')`, h3c, empty); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO printer_reports (printer_id, report, seen_at)
		VALUES ($1, $2::jsonb, now())`, h3c, report); err != nil {
		t.Fatal(err)
	}
	// One statement string with no parameters runs as a simple query, which takes several.
	if _, err := pool.Exec(t.Context(), strings.ReplaceAll(`
		INSERT INTO rack_nozzle_seen (serial, printer, first_seen_at) VALUES ('H3C-SN-1', $1, '2026-12-01T00:00:00Z');
		INSERT INTO rack_nozzle_picks (queue_item_id, group_id, serial, picked_at, copies)
			VALUES (10, 1, 'H3C-SN-1', now(), 2);
		INSERT INTO rack_nozzle_picks (lan_run_id, lan_subtask, group_id, serial, printer, picked_at) VALUES
			('r1', 's1', 0, 'H3C-SN-1', $1, now()),
			('r2', 's2', 0, 'H3C-SN-1', $1, now()),
			('r0', 's0', 0, 'H3C-SN-1', $1, now() - interval '4 days');
		INSERT INTO rack_nozzle_prints (archive_id, group_id, serial, settled_at, print_seconds, grams, queue_item_id)
			VALUES (5, 1, 'H3C-SN-1', '2026-12-02T00:00:00Z', 600, 12.5, 10);
		INSERT INTO rack_nozzle_prints (lan_run_id, lan_subtask, group_id, serial, settled_at, print_seconds, grams)
			VALUES ('r1', 's1', 0, 'H3C-SN-1', '2026-12-03T00:00:00Z', 300, 2.5);
		INSERT INTO rack_nozzle_pick_spools (queue_item_id, group_id, slot_id, spool_id, label, material, colour, grams)
			VALUES (10, 1, 1, 7, 'Red PLA', 'PLA', '#FF0000', 12.5);
		INSERT INTO rack_nozzle_pick_spools (lan_run_id, lan_subtask, group_id, slot_id, spool_id, label, material, colour, grams)
			VALUES ('r1', 's1', 0, 1, 7, 'Red PLA v2', 'PLA', '#FF0000', 2.5),
			       ('r1', 's1', 0, 2, NULL, 'PETG', 'PETG', '#FFFFFF', 1)`, "$1", "'"+h3c+"'")); err != nil {
		t.Fatal(err)
	}
	return pool
}

func get(t *testing.T, pool *pgxpool.Pool, printer string, into any) int {
	t.Helper()
	route := PublicAreas(pool, nil)[Area][0]
	mux := http.NewServeMux()
	mux.Handle(route.Pattern, route.Handler)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/printers/"+printer+"/rack-usage", nil))
	if into != nil {
		if err := json.Unmarshal(rec.Body.Bytes(), into); err != nil {
			t.Fatalf("%d %s: %v", rec.Code, rec.Body, err)
		}
	}
	return rec.Code
}

// The H3C, linked over the LAN only, lists its nine hotends from its stored report, each
// with the counts and spools rack/usage.py's statements give its serial.
func TestALANPrintersRackUsageIsItsStoredReport(t *testing.T) {
	pool := seed(t)
	var got PrinterRackUsage
	if code := get(t, pool, h3c, &got); code != 200 {
		t.Fatalf("status %d", code)
	}
	if got.PrinterID != h3c || len(got.Hotends) != 9 {
		t.Fatalf("%+v", got)
	}
	first := got.Hotends[0]
	if first.Position != 1 || *first.Serial != "H3C-SN-1" || first.NozzleDiameter != "0.4" || first.HighFlow ||
		*first.FilamentID != "GFA20" || *first.FilamentName != "Bambu PLA Palette" ||
		*first.FilamentMaterial != "PLA" || *first.FilamentColour != "#E24585" {
		t.Errorf("position 1: %+v", first)
	}
	// Two prints, one each way; the open picks: one copy of the queue item's two, and the
	// LAN start r2 (r0 is older than three days, r1 settled).
	if first.Prints != 2 || first.PrintSeconds != 900 || first.Grams != 15 || first.Pending != 2 ||
		first.FirstSeenAt.Format("2006-01-02") != "2026-12-01" || first.LastUsedAt.Format("2006-01-02") != "2026-12-03" {
		t.Errorf("position 1's use: %+v", first)
	}
	if len(first.Spools) != 2 {
		t.Fatalf("spools: %+v", first.Spools)
	}
	spool, other := first.Spools[0], first.Spools[1]
	if *spool.SpoolID != 7 || *spool.Label != "Red PLA v2" || spool.Prints != 2 || spool.Grams != 15 {
		t.Errorf("spool 7: %+v", spool)
	}
	if other.SpoolID != nil || *other.Label != "PETG" || other.Prints != 1 || other.Grams != 1 {
		t.Errorf("the unnumbered spool: %+v", other)
	}
	if h := got.Hotends[6]; h.Position != 7 || h.FilamentID != nil || h.FilamentColour != nil || h.FilamentName != nil ||
		h.Prints != 0 || h.FirstSeenAt != nil || h.Spools == nil || len(h.Spools) != 0 {
		t.Errorf("position 7: %+v", h)
	}
	if h := got.Hotends[3]; h.Position != 4 || *h.Serial != "H3C-SN-4" {
		t.Errorf("the carriage's position 4: %+v", h)
	}
}

func TestAPrinterWithNoReportListsNoHotends(t *testing.T) {
	pool := seed(t)
	var got map[string]any
	if code := get(t, pool, empty, &got); code != 200 {
		t.Fatalf("status %d", code)
	}
	if hotends, ok := got["hotends"].([]any); !ok || len(hotends) != 0 || got["printer_id"] != empty {
		t.Errorf("%v", got)
	}
}

func TestAnUnknownOrMalformedPrinterIsRefused(t *testing.T) {
	pool := seed(t)
	var problem map[string]any
	if code := get(t, pool, "00000000-0000-4000-8000-0000000000ff", &problem); code != 404 || problem["reason"] != "printer_not_found" {
		t.Errorf("unknown: %d %v", code, problem)
	}
	if code := get(t, pool, "not-a-uuid", nil); code != 422 {
		t.Errorf("malformed: %d", code)
	}
}
