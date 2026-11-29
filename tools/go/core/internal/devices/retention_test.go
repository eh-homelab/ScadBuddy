package devices

import (
	"context"
	"strings"
	"testing"
	"time"

	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/testsuite"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

// readCall makes an nfc.read call that uploaded a dump and ended done, and answers the call's
// id and the dump's key.
func (h *harness) readCall(me string, d paired) (call, key string) {
	h.t.Helper()
	call = h.start(me, d, `{"method":"nfc.read"}`)
	key = h.upload(d, call, "tag_dump", fixtureDump(h.t))
	done := h.post(d, call, "result", `{"outcome":"done","result":{"read":{"blob_key":"`+key+`","uid":"dc999be3",
		"tech":"mifare_classic","complete":true}}}`)
	expectStatus(h.t, done, 200)
	return call, key
}

// endedAgo moves the call's end, and its start and deadline, back by ago.
func (h *harness) endedAgo(call string, ago time.Duration) {
	h.t.Helper()
	h.sql(`UPDATE device_calls SET created_at = created_at - $2::interval, deadline = deadline - $2::interval,
		sent_at = sent_at - $2::interval, ended_at = ended_at - $2::interval WHERE id = $1::uuid`,
		call, ago.String())
}

func (h *harness) retention() *CallRetention {
	return &CallRetention{Pool: h.pool, Keep: DefaultRetention}
}

const day = 24 * time.Hour

func TestRetentionDeletesAnOldCallAndReleasesItsUpload(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	old, oldKey := h.readCall("", d)
	young, youngKey := h.readCall("", d)
	h.endedAgo(old, 8*day)
	h.endedAgo(young, 6*day)

	got, err := h.retention().Sweep(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, got, Swept{Calls: 1, Reads: 1, Holds: 1})
	expect(t, h.count(`SELECT count(*) FROM blob_refs WHERE holder_kind = 'device_call' AND holder_id = $1`, old), 0)
	// Both calls read the same tag, so one content key: the young call's hold keeps it.
	expect(t, oldKey, youngKey)
	expect(t, h.count(`SELECT count(*) FROM device_calls WHERE id = $1::uuid`, old), 0)
	expect(t, h.count(`SELECT count(*) FROM device_reads WHERE call_id = $1::uuid`, old), 0)
	// A call younger than the retention keeps its rows and its hold.
	expect(t, h.count(`SELECT count(*) FROM blob_refs WHERE key = $1 AND holder_kind = 'device_call' AND holder_id = $2`,
		youngKey, young), 1)
	expect(t, h.count(`SELECT count(*) FROM device_calls WHERE id = $1::uuid`, young), 1)
	expect(t, h.count(`SELECT count(*) FROM device_reads WHERE call_id = $1::uuid`, young), 1)
	// The device stays: only its old calls go.
	expect(t, h.count(`SELECT count(*) FROM devices WHERE id = $1::uuid`, d.id), 1)
}

// Before the API has applied the retention's migration, the sweep deletes nothing. Once the
// migration is in the ledger, it sweeps.
func TestRetentionWaitsForItsMigration(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	old, _ := h.readCall("", d)
	h.endedAgo(old, 8*day)
	h.sql(`DELETE FROM scadbuddy_migrations WHERE id = $1`, RetentionMigration)
	got, err := h.retention().Sweep(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, got, Swept{})
	expect(t, h.count(`SELECT count(*) FROM device_calls WHERE id = $1::uuid`, old), 1)
	h.sql(`INSERT INTO scadbuddy_migrations (id) VALUES ($1)`, RetentionMigration)
	got, err = h.retention().Sweep(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, got, Swept{Calls: 1, Reads: 1, Holds: 1})
}

// tagReadOf writes a tag read made from call's read as an older core does: a plain insert. It
// answers the row's id.
func (h *harness) tagReadOf(call, uid string) string {
	h.t.Helper()
	var row string
	if err := h.pool.QueryRow(context.Background(), `WITH tag AS (
		INSERT INTO filament_tags (kind, tag_uid) VALUES ('other', $2) RETURNING id)
	INSERT INTO filament_tag_reads (tag_id, source, uid, device_read_id)
		SELECT tag.id, 'app', $2, r.id FROM tag, device_reads r WHERE r.call_id = $1::uuid
		RETURNING id::text`, call, uid).Scan(&row); err != nil {
		h.t.Fatal(err)
	}
	return row
}

// unheldTagRead is tagReadOf as a row from before the migration's insert triggers: it names
// and holds none of the read's blob.
func (h *harness) unheldTagRead(call string) string {
	h.t.Helper()
	h.sql(`ALTER TABLE filament_tag_reads DISABLE TRIGGER filament_tag_reads_device_blob`)
	row := h.tagReadOf(call, "DC999BE3")
	h.sql(`ALTER TABLE filament_tag_reads ENABLE TRIGGER filament_tag_reads_device_blob`)
	return row
}

// A tag read that an older core writes, with no lock and no hold, gets both from the insert
// triggers: the row names the read's blob and holds it. One written while the sweep is
// deleting its read's call waits for the sweep, and then names and holds nothing.
func TestAnOlderCoresTagReadIsHeldByTheTriggers(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	call, key := h.readCall("", d)
	row := h.tagReadOf(call, "DC999BE3")
	expect(t, h.count(`SELECT count(*) FROM filament_tag_reads WHERE id = $1::uuid AND device_blob_key = $2`, row, key), 1)
	expect(t, h.count(`SELECT count(*) FROM blob_refs WHERE key = $1 AND holder_kind = 'tag_read' AND holder_id = $2`,
		key, row), 1)

	swept, sweptKey := h.readCall("", d)
	sweep, err := h.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer sweep.Rollback(context.Background()) //nolint:errcheck // a no-op after the commit
	if _, err := sweep.Exec(t.Context(), `SELECT 1 FROM device_reads WHERE call_id = $1::uuid FOR UPDATE`, swept); err != nil {
		t.Fatal(err)
	}
	if _, err := sweep.Exec(t.Context(), `DELETE FROM device_calls WHERE id = $1::uuid`, swept); err != nil {
		t.Fatal(err)
	}
	type result struct {
		row string
		err error
	}
	done := make(chan result, 1)
	go func() {
		var id string
		err := h.pool.QueryRow(context.Background(), `INSERT INTO filament_tag_reads (tag_id, source, uid, device_read_id)
			SELECT t.id, 'app', 'DC999BE3', r.id FROM filament_tags t, device_reads r
			WHERE t.tag_uid = 'DC999BE3' AND r.call_id = $1::uuid RETURNING id::text`, swept).Scan(&id)
		done <- result{id, err}
	}()
	for deadline := time.Now().Add(15 * time.Second); ; {
		if h.count(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()
			AND wait_event_type = 'Lock' AND query LIKE 'INSERT INTO filament_tag_reads%'`) > 0 {
			break
		}
		select {
		case r := <-done:
			t.Fatalf("the insert did not wait for the sweep: %v %v", r.row, r.err)
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("the insert never waited on the read's lock")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := sweep.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	r := <-done
	if r.err != nil {
		t.Fatal(r.err)
	}
	expect(t, h.count(`SELECT count(*) FROM filament_tag_reads WHERE id = $1::uuid AND device_blob_key IS NULL`, r.row), 1)
	expect(t, h.count(`SELECT count(*) FROM blob_refs WHERE key = $1 AND holder_kind = 'tag_read' AND holder_id = $2`,
		sweptKey, r.row), 0)
}

// A tag read made from a call's read that holds none of the read's blob (one written before
// the migration's triggers) gets that hold from the sweep that deletes the call, so the bytes
// stay with the history row.
func TestRetentionHoldsAnUnheldTagReadsDeviceBlob(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	old, key := h.readCall("", d)
	h.endedAgo(old, 8*day)
	row := h.unheldTagRead(old)
	got, err := h.retention().Sweep(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, got, Swept{Calls: 1, Reads: 1, Holds: 1})
	expect(t, h.count(`SELECT count(*) FROM blob_refs WHERE key = $1 AND holder_kind = 'tag_read' AND holder_id = $2`,
		key, row), 1)
	// The row now names the blob, which the keep trigger allows once; no other change is.
	expect(t, h.count(`SELECT count(*) FROM filament_tag_reads WHERE id = $1::uuid AND device_blob_key = $2`, row, key), 1)
	if _, err := h.pool.Exec(t.Context(), `UPDATE filament_tag_reads SET device_blob_key = 'other' WHERE id = $1::uuid`,
		row); err == nil || !strings.Contains(err.Error(), "never changed") {
		t.Errorf("a second fill: %v", err)
	}
}

// A tag merge that moves a tag read's tag_id while the sweep fills that row's device_blob_key
// makes the sweep wait, not fail: the merge takes no lock on a device read, so the two
// cannot deadlock. After the merge commits, the sweep names the blob on the moved row.
func TestRetentionWaitsForATagMerge(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	old, key := h.readCall("", d)
	h.endedAgo(old, 8*day)
	row := h.unheldTagRead(old)
	var other string
	if err := h.pool.QueryRow(t.Context(), `INSERT INTO filament_tags (kind, tag_uid) VALUES ('other', '04AABBCC') RETURNING id::text`).
		Scan(&other); err != nil {
		t.Fatal(err)
	}
	merge, err := h.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer merge.Rollback(context.Background()) //nolint:errcheck // a no-op after the commit
	if _, err := merge.Exec(t.Context(), `UPDATE filament_tag_reads SET tag_id = $2::uuid WHERE id = $1::uuid`,
		row, other); err != nil {
		t.Fatal(err)
	}
	type result struct {
		got Swept
		err error
	}
	done := make(chan result, 1)
	go func() {
		got, err := h.retention().Sweep(context.Background())
		done <- result{got, err}
	}()
	for deadline := time.Now().Add(15 * time.Second); ; {
		if h.count(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()
			AND wait_event_type = 'Lock' AND query LIKE '%named AS%'`) > 0 {
			break
		}
		select {
		case r := <-done:
			t.Fatalf("the sweep did not wait for the merge: %+v %v", r.got, r.err)
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("the sweep never waited on the merge's row lock")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := merge.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	r := <-done
	if r.err != nil {
		t.Fatal(r.err)
	}
	expect(t, r.got, Swept{Calls: 1, Reads: 1, Holds: 1})
	expect(t, h.count(`SELECT count(*) FROM filament_tag_reads WHERE id = $1::uuid AND tag_id = $2::uuid
		AND device_blob_key = $3`, row, other, key), 1)
}

func TestRetentionRunsTwiceAndInBatches(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	for range 3 {
		call, _ := h.readCall("", d)
		h.endedAgo(call, 8*day)
	}
	// A call that ended in error with no read, and an upload, goes as well.
	failed := h.start("", d, `{"method":"camera.capture"}`)
	h.upload(d, failed, "scan_image", "\xff\xd8\xff\xe0 a jpeg")
	expectStatus(t, h.post(d, failed, "result", `{"outcome":"error","error":"cancelled"}`), 204)
	h.endedAgo(failed, 8*day)

	r := h.retention()
	r.Batch = 1
	got, err := r.Sweep(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, got, Swept{Calls: 4, Reads: 3, Holds: 4})
	got, err = r.Sweep(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, got, Swept{})
	expect(t, h.count(`SELECT count(*) FROM blob_refs WHERE holder_kind = 'device_call'`), 0)
	expect(t, h.count(`SELECT count(*) FROM device_calls`), 0)
}

// A call no timer ended (its pod went away) still goes once its deadline is past the retention;
// an open call inside it stays.
func TestRetentionTakesAnOpenCallLongPastItsDeadline(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	lost := h.start("", d, `{"method":"nfc.read"}`)
	key := h.upload(d, lost, "tag_dump", fixtureDump(t))
	h.endedAgo(lost, 8*day)
	open := h.start("", d, `{"method":"nfc.read"}`)
	h.endedAgo(open, 6*day)

	got, err := h.retention().Sweep(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, got, Swept{Calls: 1, Holds: 1})
	expect(t, h.count(`SELECT count(*) FROM blob_refs WHERE key = $1`, key), 0)
	expect(t, h.count(`SELECT count(*) FROM device_calls WHERE id = $1::uuid`, open), 1)
}

// A revoked device's calls are not deleted at its revoke: the retention takes them.
func TestRetentionTakesARevokedDevicesCallsInTime(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	call, key := h.readCall("", d)
	expectStatus(t, h.do("DELETE", "/api/v1/devices/"+d.id, "", ""), 204)
	expect(t, h.count(`SELECT count(*) FROM blob_refs WHERE key = $1`, key), 1)
	h.endedAgo(call, 8*day)
	if _, err := h.retention().Sweep(t.Context()); err != nil {
		t.Fatal(err)
	}
	expect(t, h.count(`SELECT count(*) FROM blob_refs WHERE key = $1`, key), 0)
}

func TestRetentionFromEnv(t *testing.T) {
	for raw, want := range map[string]time.Duration{"": DefaultRetention, "  ": DefaultRetention, "1h": time.Hour, " 720h ": 720 * time.Hour} {
		got, err := RetentionFromEnv(func(string) (string, bool) { return raw, true })
		if err != nil || got != want {
			t.Errorf("%q: %v %v", raw, got, err)
		}
	}
	if got, err := RetentionFromEnv(func(string) (string, bool) { return "", false }); err != nil || got != 7*day {
		t.Errorf("unset: %v %v", got, err)
	}
	for _, raw := range []string{"7d", "59m", "-1h", "0"} {
		if _, err := RetentionFromEnv(func(string) (string, bool) { return raw, true }); err == nil || !strings.Contains(err.Error(), RetentionEnv) {
			t.Errorf("%q: %v", raw, err)
		}
	}
}

// The workflow runs the sweep's one activity and answers what it deleted; a failed try is
// tried again.
func TestRetentionWorkflowRunsTheActivity(t *testing.T) {
	env := (&testsuite.WorkflowTestSuite{}).NewTestWorkflowEnvironment()
	tries := 0
	env.RegisterActivityWithOptions(func(context.Context) (Swept, error) {
		tries++
		if tries == 1 {
			return Swept{}, context.DeadlineExceeded
		}
		return Swept{Calls: 2, Reads: 1, Holds: 2}, nil
	}, activity.RegisterOptions{Name: RetentionActivity})
	env.ExecuteWorkflow(RetentionRun)
	if !env.IsWorkflowCompleted() || env.GetWorkflowError() != nil {
		t.Fatal(env.GetWorkflowError())
	}
	var got Swept
	if err := env.GetWorkflowResult(&got); err != nil {
		t.Fatal(err)
	}
	expect(t, got, Swept{Calls: 2, Reads: 1, Holds: 2})
	expect(t, tries, 2)
}

func TestRetentionSchedule(t *testing.T) {
	spec, action, policy := retentionSchedule("q")
	expect(t, spec.Intervals[0].Every, time.Hour)
	expect(t, action.ID, "scadbuddy-device-retention-q")
	expect(t, action.Workflow, any(RetentionWorkflow))
	expect(t, action.TaskQueue, "q")
	if action.WorkflowExecutionTimeout < 4*10*time.Minute {
		t.Errorf("timeout %v", action.WorkflowExecutionTimeout)
	}
	expect(t, policy.CatchupWindow, time.Hour)
}
