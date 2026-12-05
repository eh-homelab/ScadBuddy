package main

import (
	"context"
	"fmt"
	"testing"
	"time"

	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/testsuite"
	"go.temporal.io/sdk/workflow"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
)

// The retention of fleet uploads (#9617, internal/fleet/retention.go): a sweep deletes whole
// ended sessions, oldest last activity first, past fleet_uploads_max_age_days or until the
// fleet's bytes are at most fleet_uploads_max_total_bytes; 0 turns a limit off.

// sessionWith registers a session on the test's machine, uploads a transcript chunk and a file
// of it, marks it ended unless live, and dates its uploads age ago. It answers the session.
func (f *filesAPI) sessionWith(t *testing.T, live bool, age time.Duration, body string) string {
	t.Helper()
	id := uuid()
	expect(t, f.rotator("PUT", onMachine+id, sessionBody()).status, 200)
	kept := f.session
	f.session = id
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte(body+"\n"), "").status, 200)
	expect(t, f.upload("uploads/a.txt", 0, 0, []byte(body), "text/plain").status, 200)
	f.session = kept
	if !live {
		f.sql(`UPDATE fleet_session_hosts SET live = false WHERE session_id = $1`, id)
	}
	at := time.Now().Add(-age)
	f.sql(`UPDATE fleet_session_files SET updated_at = $2 WHERE session_id = $1`, id, at)
	f.sql(`UPDATE store_blobs SET created_at = $2 WHERE key LIKE 'fleet/sessions/' || $1 || '/%'`, id, at)
	return id
}

func (f *filesAPI) setting(name string, value any) {
	f.t.Helper()
	f.sql(`INSERT INTO settings (name, value) VALUES ($1, to_jsonb($2::bigint))
		ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, name, value)
}

// left is how many blobs, upload states and objects of the session are left.
func (f *filesAPI) left(id string) (blobs, files, objects int) {
	f.t.Helper()
	blobs = f.count(`SELECT count(*) FROM store_blobs WHERE key LIKE 'fleet/sessions/' || $1 || '/%'`, id)
	files = f.count(`SELECT count(*) FROM fleet_session_files WHERE session_id = $1`, id)
	f.bucket.mu.Lock()
	defer f.bucket.mu.Unlock()
	for name := range f.bucket.kept {
		if len(name) > len("/b/t/fleet/sessions/")+36 && name[len("/b/t/fleet/sessions/"):][:36] == id {
			objects++
		}
	}
	return blobs, files, objects
}

func (f *filesAPI) retention() *fleet.Retention {
	return &fleet.Retention{Pool: f.pool, Blobs: f.blobs}
}

func (f *filesAPI) swept() []any {
	f.t.Helper()
	got := f.rotator("GET", "/machines/"+machineID+"/swept-sessions", "")
	expect(f.t, got.status, 200)
	return got.body["sessions"].([]any)
}

// An ended session past the age goes whole: its objects, blobs, upload states and chunks. A
// young one and a live old one stay. A second run deletes nothing more.
func TestTheRetentionDeletesAnOldEndedSessionWhole(t *testing.T) {
	f := newFilesAPI(t)
	ctx := context.Background()
	old := f.sessionWith(t, false, 40*24*time.Hour, "old")
	young := f.sessionWith(t, false, time.Hour, "young")
	liveOld := f.sessionWith(t, true, 40*24*time.Hour, "live")

	got, err := f.retention().Sweep(ctx)
	if err != nil {
		t.Fatal(err)
	}
	expect(t, got.Sessions, int64(1))
	expect(t, got.Blobs, int64(2))
	expect(t, got.Bytes, int64(len("old\n")+len("old")))
	blobs, files, objects := f.left(old)
	expect(t, blobs+files+objects, 0)
	expect(t, f.count(`SELECT count(*) FROM fleet_session_file_chunks c JOIN fleet_session_files s ON s.id = c.file_id
		WHERE s.session_id = $1`, old), 0)
	for _, id := range []string{young, liveOld} {
		blobs, files, objects := f.left(id)
		if blobs != 2 || files != 2 || objects != 2 {
			t.Fatalf("%s: blobs %d files %d objects %d", id, blobs, files, objects)
		}
	}
	// fleetd reads the swept session, so it does not send it again.
	expect(t, len(f.swept()), 1)
	expect(t, f.swept()[0], old)

	again, err := f.retention().Sweep(ctx)
	if err != nil {
		t.Fatal(err)
	}
	expect(t, again.Sessions, int64(0))
	expect(t, again.Blobs, int64(0))
	expect(t, len(f.swept()), 1)

	// A session swept and then uploaded again (it ran again) is listed no more.
	f.sql(`INSERT INTO fleet_session_files (session_id, machine_id, path, kind, media_type, updated_at)
		VALUES ($1, $2, 'transcript.jsonl', 'transcript', 'application/x-ndjson', now() + interval '1 minute')`, old, machineID)
	expect(t, len(f.swept()), 0)
}

// With the size limit only, the oldest ended sessions go until the fleet's bytes fit; a live
// session's bytes count, but it stays.
func TestTheRetentionKeepsTheFleetUnderItsSize(t *testing.T) {
	f := newFilesAPI(t)
	ctx := context.Background()
	live := f.sessionWith(t, true, 50*time.Hour, "aaaaaaaaa")
	first := f.sessionWith(t, false, 40*time.Hour, "bbbbbbbbb")
	second := f.sessionWith(t, false, 30*time.Hour, "ccccccccc")
	third := f.sessionWith(t, false, 20*time.Hour, "ddddddddd")
	// Each session holds 19 bytes: 76 in all. 50 keeps the live one and the newest.
	f.setting(fleet.AgeSetting, 0)
	f.setting(fleet.BytesSetting, 50)

	got, err := f.retention().Sweep(ctx)
	if err != nil {
		t.Fatal(err)
	}
	expect(t, got.Sessions, int64(2))
	expect(t, got.FleetBytes, int64(38))
	for id, want := range map[string]int{live: 2, first: 0, second: 0, third: 2} {
		if blobs, _, _ := f.left(id); blobs != want {
			t.Fatalf("%s: %d blobs, want %d", id, blobs, want)
		}
	}
}

// Both limits at 0 delete nothing; a null keeps the default.
func TestTheRetentionLimitsTurnOff(t *testing.T) {
	f := newFilesAPI(t)
	ctx := context.Background()
	old := f.sessionWith(t, false, 400*24*time.Hour, "old")
	f.setting(fleet.AgeSetting, 0)
	f.setting(fleet.BytesSetting, 0)
	got, err := f.retention().Sweep(ctx)
	if err != nil {
		t.Fatal(err)
	}
	expect(t, got.Sessions, int64(0))
	if blobs, _, _ := f.left(old); blobs != 2 {
		t.Fatalf("%d blobs left", blobs)
	}

	f.sql(`UPDATE settings SET value = 'null'::jsonb WHERE name = $1`, fleet.AgeSetting)
	limits, err := fleet.ReadLimits(ctx, f.pool)
	if err != nil {
		t.Fatal(err)
	}
	expect(t, limits, fleet.Limits{MaxAgeDays: fleet.DefaultMaxAgeDays, MaxTotalBytes: 0})
}

// The activity runs the sweep, and the swept list is the machine owner's only.
func TestTheRetentionActivityAndTheSweptRoute(t *testing.T) {
	f := newFilesAPI(t)
	old := f.sessionWith(t, false, 40*24*time.Hour, "old")
	env := (&testsuite.WorkflowTestSuite{}).NewTestActivityEnvironment()
	env.RegisterActivityWithOptions(f.retention().Activity, activity.RegisterOptions{Name: fleet.RetentionActivity})
	v, err := env.ExecuteActivity(fleet.RetentionActivity)
	if err != nil {
		t.Fatal(err)
	}
	var got fleet.Swept
	if err := v.Get(&got); err != nil {
		t.Fatal(err)
	}
	expect(t, got.Sessions, int64(1))
	expect(t, f.swept()[0], old)
	// Another credential reads no machine's swept sessions.
	expect(t, f.do("GET", rotatorBase+"/machines/"+machineID+"/swept-sessions", "", cookie(f.cookie)).status != 200, true)
	expect(t, f.rotator("GET", "/machines/"+machineID+"/swept-sessions?after=nope", "").status, 422)
}

// hookedBlobs is the test's blob store, which calls after once each blob is deleted, with how
// many it deleted so far.
type hookedBlobs struct {
	*blobstore.Blobs
	after   func(n int)
	deleted int
}

func (h *hookedBlobs) DeleteNamed(ctx context.Context, name string) (int64, bool, error) {
	size, found, err := h.Blobs.DeleteNamed(ctx, name)
	h.deleted++
	h.after(h.deleted)
	return size, found, err
}

// A session that turns live while its blobs are deleted, with an upload that commits then,
// stops there (#9751): the blob not yet deleted, the new chunk and every upload state stay, and
// the session is not on the swept list. The bytes deleted go on its swept row.
func TestTheRetentionStopsAtASessionThatTurnsLive(t *testing.T) {
	f := newFilesAPI(t)
	ctx := context.Background()
	old := f.sessionWith(t, false, 40*24*time.Hour, "old")
	hooked := &hookedBlobs{Blobs: f.blobs, after: func(n int) {
		if n != 1 {
			return
		}
		f.sql(`UPDATE fleet_session_hosts SET live = true WHERE session_id = $1`, old)
		kept := f.session
		f.session = old
		expect(t, f.upload("transcript.jsonl", 0, int64(len("old\n")), []byte("again\n"), "").status, 200)
		f.session = kept
	}}
	got, err := (&fleet.Retention{Pool: f.pool, Blobs: hooked}).Sweep(ctx)
	if err != nil {
		t.Fatal(err)
	}
	expect(t, got.Sessions, int64(0))
	expect(t, got.Blobs, int64(1))
	// The file (its key sorts first) went; the first chunk and the new one stay, as do both
	// upload states and the transcript's two chunk rows.
	blobs, files, objects := f.left(old)
	if blobs != 2 || files != 2 || objects != 2 {
		t.Fatalf("blobs %d files %d objects %d", blobs, files, objects)
	}
	expect(t, f.count(`SELECT count(*) FROM fleet_session_file_chunks c JOIN fleet_session_files s ON s.id = c.file_id
		WHERE s.session_id = $1`, old), 2)
	expect(t, f.count(`SELECT bytes FROM fleet_swept_sessions WHERE session_id = $1`, old), len("old"))
	expect(t, len(f.swept()), 0)
}

// A sweep heartbeats after each blob, so a session of many blobs, each slow to delete, outlives
// a heartbeat timeout shorter than the whole session's delete (#9751).
func TestTheRetentionHeartbeatsEachBlob(t *testing.T) {
	f := newFilesAPI(t)
	old := f.sessionWith(t, false, 40*24*time.Hour, "old")
	kept := f.session
	f.session = old
	for i := range 10 {
		expect(t, f.upload(fmt.Sprintf("uploads/more-%02d.txt", i), 0, 0, []byte("more"), "text/plain").status, 200)
	}
	f.session = kept
	f.sql(`UPDATE store_blobs SET created_at = now() - interval '40 days' WHERE key LIKE 'fleet/sessions/' || $1 || '/%'`, old)
	f.sql(`UPDATE fleet_session_files SET updated_at = now() - interval '40 days' WHERE session_id = $1`, old)
	// 12 blobs of 300 ms each take 3.6 s; the heartbeat timeout is 2 s.
	slow := &hookedBlobs{Blobs: f.blobs, after: func(int) { time.Sleep(300 * time.Millisecond) }}
	r := &fleet.Retention{Pool: f.pool, Blobs: slow}

	env := (&testsuite.WorkflowTestSuite{}).NewTestWorkflowEnvironment()
	env.RegisterActivityWithOptions(r.Activity, activity.RegisterOptions{Name: fleet.RetentionActivity})
	env.RegisterWorkflowWithOptions(func(ctx workflow.Context) (fleet.Swept, error) {
		ctx = workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
			StartToCloseTimeout: time.Minute,
			HeartbeatTimeout:    2 * time.Second,
			RetryPolicy:         &temporal.RetryPolicy{MaximumAttempts: 1},
		})
		var got fleet.Swept
		err := workflow.ExecuteActivity(ctx, fleet.RetentionActivity).Get(ctx, &got)
		return got, err
	}, workflow.RegisterOptions{Name: "shortHeartbeatRetention"})
	env.ExecuteWorkflow("shortHeartbeatRetention")
	if !env.IsWorkflowCompleted() || env.GetWorkflowError() != nil {
		t.Fatal(env.GetWorkflowError())
	}
	var got fleet.Swept
	if err := env.GetWorkflowResult(&got); err != nil {
		t.Fatal(err)
	}
	expect(t, got.Sessions, int64(1))
	expect(t, got.Blobs, int64(12))
}
