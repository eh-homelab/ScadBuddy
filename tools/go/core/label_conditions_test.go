package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/labelprint"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// TestTheLabelConditionsArePolledOnTemporal starts a Temporal dev server, a fake CUPS server
// and core with the area label-printing (#9037): core starts the watch, and its worker stores
// the condition of a stopped queue, which CUPS also says is paused.
func TestTheLabelConditionsArePolledOnTemporal(t *testing.T) {
	cli := temporalCLI(t)
	setWorkerRetry(t, 100*time.Millisecond)
	cups := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req, err := labelprint.Decode(r.Body, 1<<20)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		out := labelprint.Message{Version: [2]byte{1, 1}, RequestID: req.RequestID, Attrs: []labelprint.Attr{
			labelprint.StrAttr(labelprint.TagOperation, "attributes-charset", labelprint.TagCharset, "utf-8"),
			labelprint.StrAttr(labelprint.TagOperation, "attributes-natural-language", labelprint.TagLanguage, "en"),
		}}
		if req.Code == 0x4002 {
			out.Attrs = append(out.Attrs, labelprint.Attr{Group: labelprint.TagPrinter},
				labelprint.StrAttr(labelprint.TagPrinter, "printer-name", labelprint.TagName, "Zebra"),
				labelprint.IntAttr(labelprint.TagPrinter, "printer-state", labelprint.TagEnum, 5),
				labelprint.StrAttr(labelprint.TagPrinter, "printer-state-reasons", labelprint.TagKeyword, "paused"),
				labelprint.IntAttr(labelprint.TagPrinter, "printer-is-accepting-jobs", labelprint.TagBoolean, 1))
		}
		w.Header().Set("Content-Type", "application/ipp")
		_ = out.Encode(w)
	}))
	t.Cleanup(cups.Close)
	pool := testdb.New(t)
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ($1, to_jsonb($2::text))`,
		labelprint.ServerSetting, cups.URL); err != nil {
		t.Fatal(err)
	}

	temporalAddress, c := startTemporal(t, cli)
	runCore(t, map[string]string{
		"SCADBUDDY_CORE_UPSTREAM":                      "http://127.0.0.1:1",
		"SCADBUDDY_DATABASE_URL":                       pool.Config().ConnString(),
		"SCADBUDDY_CORE_LISTEN":                        freeAddress(t),
		"SCADBUDDY_CORE_AREAS":                         labelprint.Area,
		"SCADBUDDY_TEMPORAL_ADDRESS":                   temporalAddress,
		"SCADBUDDY_TEMPORAL_TASK_QUEUE_LABEL_PRINTING": "label-printing-test",
	})

	waitForNone(t, pool, `SELECT CASE WHEN array_agg(kind ORDER BY kind) = ARRAY['queue_stopped'] THEN 0 ELSE 1 END
		FROM label_print_conditions WHERE server = 'default' AND queue = 'Zebra'`)
	d, err := c.DescribeWorkflowExecution(ctx, labelprint.WatchID(labelprint.StoredServer), "")
	if err != nil {
		t.Fatal(err)
	}
	if q := d.GetExecutionConfig().GetTaskQueue().GetName(); q != "label-printing-test" {
		t.Errorf("the watch runs on %q", q)
	}
	// A second start leaves the run as it is.
	if err := labelprint.StartWatch(ctx, c, "label-printing-test", labelprint.StoredServer); err != nil {
		t.Fatal(err)
	}
}

// TestTheStaleLabelConditionsGoWithoutTheArea starts core without the area label-printing and
// without Temporal (#11374): the conditions an earlier poll stored go all the same.
func TestTheStaleLabelConditionsGoWithoutTheArea(t *testing.T) {
	pool := testdb.New(t)
	if _, err := labelprint.ReplaceConditions(t.Context(), pool, labelprint.StoredServer,
		time.Now().Add(-labelprint.StaleAfter-time.Second),
		[]labelprint.Condition{{Queue: "Zebra", Kind: labelprint.KindPaused}}); err != nil {
		t.Fatal(err)
	}
	runCore(t, map[string]string{
		"SCADBUDDY_CORE_UPSTREAM": "http://127.0.0.1:1",
		"SCADBUDDY_DATABASE_URL":  pool.Config().ConnString(),
		"SCADBUDDY_CORE_LISTEN":   freeAddress(t),
	})
	waitForNone(t, pool, `SELECT count(*) FROM label_print_conditions`)
}
