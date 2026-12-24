package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/eventrules"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/spooloffers"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

const offersPath = "/api/v1/filament/spool-offers"

// swapRows is the owner's case (#11554) as capture.py books it in one report: the red spool
// (…a1) comes out of AMS-C slot 2, and the green one (…a2) goes in from its dry box (…b1).
var swapRows = []string{
	`INSERT INTO printers (id, serial, name, model) VALUES ('5d0c8f1e-0000-4000-8000-0000000071aa', 'SN1', '3DP', 'H2C')`,
	`INSERT INTO filament_locations (id, name, kind_id, capacity, printer_id, ams_id, tray_id) VALUES
		('5d0c8f1e-0000-4000-8000-0000000000b1', 'Dry box 9', (SELECT id FROM filament_location_kinds WHERE name = 'Dry box'), 1, NULL, NULL, NULL),
		('5d0c8f1e-0000-4000-8000-0000000000b2', '3DP AMS-C slot 2', (SELECT id FROM filament_location_kinds WHERE name = 'AMS'), NULL,
		 '5d0c8f1e-0000-4000-8000-0000000071aa', 2, 1)`,
	`INSERT INTO filament_spools (id, material_id, rgba, label_weight_g, location_id)
		SELECT v.id::uuid, m.id, v.rgba, 1000, v.place::uuid FROM filament_materials m,
		(VALUES ('5d0c8f1e-0000-4000-8000-0000000000a1', '#FF0000FF', NULL),
		        ('5d0c8f1e-0000-4000-8000-0000000000a2', '#00FF00FF', '5d0c8f1e-0000-4000-8000-0000000000b2')) v (id, rgba, place)
		WHERE m.name = 'PLA'`,
	`INSERT INTO filament_spool_events (spool_id, at, kind, printer_id, ams_id, tray_id, data)
		SELECT v.spool::uuid, now(), v.kind, v.printer::uuid, v.ams, v.tray, v.data::jsonb FROM (VALUES
		('5d0c8f1e-0000-4000-8000-0000000000a1', 'unloaded', '5d0c8f1e-0000-4000-8000-0000000071aa', 2, 1, '{}'),
		('5d0c8f1e-0000-4000-8000-0000000000a1', 'moved', NULL, NULL, NULL, '{"from": "5d0c8f1e-0000-4000-8000-0000000000b2", "to": null}'),
		('5d0c8f1e-0000-4000-8000-0000000000a2', 'loaded', '5d0c8f1e-0000-4000-8000-0000000071aa', 2, 1, '{"by": "tag"}'),
		('5d0c8f1e-0000-4000-8000-0000000000a2', 'moved', NULL, NULL, NULL,
		 '{"from": "5d0c8f1e-0000-4000-8000-0000000000b1", "to": "5d0c8f1e-0000-4000-8000-0000000000b2"}')) v (spool, kind, printer, ams, tray, data)`,
}

// TestASwapBecomesAnOfferOnTemporal starts a Temporal dev server and core with the area
// unknown-trays (#11553): the ledger's rows reach the rule's workflow through the event log,
// and the route lists the offer.
func TestASwapBecomesAnOfferOnTemporal(t *testing.T) {
	cli := temporalCLI(t)
	setWorkerRetry(t, 100*time.Millisecond)
	pool := testdb.New(t)
	ctx := context.Background()
	// The template's log is emptied after the migrations, so the cursor stands past its end.
	if _, err := pool.Exec(ctx, `UPDATE event_subscribers SET seq = 0`); err != nil {
		t.Fatal(err)
	}
	temporalAddress, c := startTemporal(t, cli)
	listen := freeAddress(t)
	runCore(t, map[string]string{
		"SCADBUDDY_CORE_UPSTREAM":                   "http://127.0.0.1:1",
		"SCADBUDDY_DATABASE_URL":                    pool.Config().ConnString(),
		"SCADBUDDY_CORE_LISTEN":                     listen,
		"SCADBUDDY_CORE_AREAS":                      "unknown-trays",
		"SCADBUDDY_TEMPORAL_ADDRESS":                temporalAddress,
		"SCADBUDDY_TEMPORAL_TASK_QUEUE_EVENT_RULES": "event-rules-test",
	})
	for _, sql := range swapRows {
		if _, err := pool.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	waitForNone(t, pool, `SELECT 1 - count(*) FROM event_offers WHERE rule = 'spool_swap' AND shown`)
	waitForNone(t, pool, `SELECT 1 - count(*) FROM events WHERE kind = 'needs_you.changed' AND payload->>'source' = 'spool_offers'`)

	req, err := http.NewRequest("GET", "http://"+listen+offersPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set(auth.RequestHeader, "1")
	answer, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer answer.Body.Close()
	raw, _ := io.ReadAll(answer.Body)
	var got spooloffers.Listing
	if err := json.Unmarshal(raw, &got); err != nil || answer.StatusCode != 200 {
		t.Fatalf("%d %s", answer.StatusCode, raw)
	}
	if len(got.Offers) != 1 || got.Offers[0].Spool.ID != "5d0c8f1e-0000-4000-8000-0000000000a1" ||
		got.Offers[0].Box == nil || got.Offers[0].Box.Name != "Dry box 9" {
		t.Fatalf("%s", raw)
	}

	d, err := c.DescribeWorkflow(ctx, eventrules.WorkflowID(spooloffers.RuleName), "")
	if err != nil {
		t.Fatal(err)
	}
	if q := d.RawResponse.GetExecutionConfig().GetTaskQueue().GetName(); q != "event-rules-test" {
		t.Errorf("the window runs on %q", q)
	}
}

func TestTheSpoolOffersRoutes(t *testing.T) {
	a := newAPI(t, "unknown-trays")
	asked := func(r *http.Request) { r.Header.Set(auth.RequestHeader, "1") }
	empty := a.do("GET", offersPath, "", asked)
	expect(t, empty.status, 200)
	expect(t, empty.raw, `{"offers":[]}`)
	for _, id := range []string{"5d0c8f1e-0000-4000-8000-000000000001", "nothing"} {
		gone := a.do("POST", offersPath+"/"+id+"/dismiss", "", asked)
		expect(t, gone.status, 404)
		expect(t, gone.body["code"], "offer_gone")
	}
	// The read-only area lists and does not dismiss: that goes on to Python.
	reads := newAPI(t, "unknown-trays:read")
	expect(t, reads.do("GET", offersPath, "", asked).status, 200)
	expect(t, reads.do("POST", offersPath+"/5d0c8f1e-0000-4000-8000-000000000001/dismiss", "", asked).status, http.StatusTeapot)
}
