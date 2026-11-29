package tagreads

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/devices"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// deviceReadHeld gives a device read the hold its upload left (#8251): its blob held as
// (device_call, <call id>). It answers the read's blob key and its call's id.
func (h *harness) deviceReadHeld(read string) (key, call string) {
	h.t.Helper()
	key = h.one("SELECT blob_key FROM device_reads WHERE id = $1::uuid", read).(string)
	call = h.one("SELECT call_id::text FROM device_reads WHERE id = $1::uuid", read).(string)
	h.exec("INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES ($1, 'device_call', $2)", key, call)
	return key, call
}

// A tag read made from a device read holds the read's own blob, so the bytes stay after the
// retention deletes the call and its hold (#8251). A MIFARE read and a UID-only read alike.
func TestADeviceReadUsedByATagReadKeepsItsBytes(t *testing.T) {
	h := newHarness(t)
	h.who = ada
	mifare := h.deviceRead(ada.Principal, uidA, block0A+" "+shared)
	uidOnly := h.deviceDump(ada.Principal, map[string]any{"uid": "04A1B2C3D4E5F6", "tech": "IsoDep",
		"blocks": []any{}, "records": []any{}})
	tag := h.one("INSERT INTO filament_tags (kind, tag_uid) VALUES ('other', '04A1B2C3D4E5F6') RETURNING id::text")
	for _, read := range []string{mifare, uidOnly} {
		key, call := h.deviceReadHeld(read)
		h.py.answer = `{"tag":{"id":"` + tag.(string) + `"},"spool":null,"decoded":null,"draft":null,"next":"bind_or_create"}`
		status, answer := h.post(map[string]any{"read_id": read})
		if status != http.StatusOK || answer["tag_read_id"] == nil {
			t.Fatalf("%s: %d %v", read, status, answer)
		}
		row := answer["tag_read_id"].(string)
		holds := func() any {
			return h.one("SELECT count(*) FROM blob_refs WHERE key = $1 AND holder_kind = 'tag_read' AND holder_id = $2", key, row)
		}
		if got := holds(); got != int64(1) {
			t.Fatalf("%s: the tag read holds %v", read, got)
		}
		h.exec("UPDATE device_calls SET ended_at = now() - interval '8 days' WHERE id = $1::uuid", call)
		swept, err := (&devices.CallRetention{Pool: h.pool, Keep: devices.DefaultRetention}).Sweep(t.Context())
		if err != nil || swept.Calls != 1 || swept.Holds != 1 {
			t.Fatalf("%s: %+v %v", read, swept, err)
		}
		if got := h.one("SELECT count(*) FROM blob_refs WHERE key = $1 AND holder_kind = 'device_call'", key); got != int64(0) {
			t.Errorf("%s: the call's hold stayed: %v", read, got)
		}
		if got := holds(); got != int64(1) {
			t.Errorf("%s: the tag read's hold went: %v", read, got)
		}
		// The history row keeps its device_read_id as a plain record, and names the held blob.
		if got := h.one("SELECT device_read_id::text FROM filament_tag_reads WHERE id = $1::uuid", row); got != read {
			t.Errorf("%s: device_read_id = %v", read, got)
		}
		if got := h.one("SELECT device_blob_key FROM filament_tag_reads WHERE id = $1::uuid", row); got != key {
			t.Errorf("%s: device_blob_key = %v, not %s", read, got, key)
		}
	}
}

// A device read posted again answers its first row and adds no second hold; a first row that
// lost its hold (one written before #8251) gets it again.
func TestARetriedDeviceTagReadHoldsOnce(t *testing.T) {
	h := newHarness(t)
	h.who = ada
	read := h.deviceRead(ada.Principal, uidA, block0A+" "+shared)
	key, _ := h.deviceReadHeld(read)
	holds := func() any {
		return h.one("SELECT count(*) FROM blob_refs WHERE key = $1 AND holder_kind = 'tag_read'", key)
	}
	var first any
	for i := range 3 {
		status, answer := h.post(map[string]any{"read_id": read})
		if status != http.StatusOK || answer["tag_read_id"] == nil {
			t.Fatalf("post %d: %d %v", i, status, answer)
		}
		if i == 0 {
			first = answer["tag_read_id"]
		} else if answer["tag_read_id"] != first {
			t.Fatalf("post %d answered %v, not %v", i, answer["tag_read_id"], first)
		}
		if got := holds(); got != int64(1) {
			t.Fatalf("post %d: %v holds", i, got)
		}
		if i == 1 {
			h.exec("DELETE FROM blob_refs WHERE key = $1 AND holder_kind = 'tag_read'", key)
		}
	}
	if got := h.one("SELECT count(*) FROM filament_tag_reads WHERE device_read_id = $1::uuid", read); got != int64(1) {
		t.Errorf("%v history rows", got)
	}
}

// A tag read from a device read waits for a retention sweep that is deleting the read's call
// (its share lock on the read). When the sweep commits first, the history row is written
// without a hold of the read's blob, which nothing else holds now.
func TestADeviceTagReadAfterTheSweepHoldsNoBlobOfTheRead(t *testing.T) {
	h := newHarness(t)
	h.who = ada
	read, key, call := h.uidOnlyDeviceRead()
	got := h.postWhileSwept(read, call)
	if got.err != nil || got.status != http.StatusOK || got.body["tag_read_id"] == nil {
		t.Fatalf("%d %v %v", got.status, got.body, got.err)
	}
	if n := h.one("SELECT count(*) FROM blob_refs WHERE key = $1", key); n != int64(0) {
		t.Errorf("the swept read's blob has %v holds", n)
	}
}

// A second post of a device read whose first row has no hold (one written before #8251), made
// while the sweep deletes the read's call, answers the first row and writes no hold either.
func TestASecondDeviceTagReadAfterTheSweepHoldsNoBlobOfTheRead(t *testing.T) {
	h := newHarness(t)
	h.who = ada
	read, key, call := h.uidOnlyDeviceRead()
	status, first := h.post(map[string]any{"read_id": read})
	if status != http.StatusOK || first["tag_read_id"] == nil {
		t.Fatalf("first post: %d %v", status, first)
	}
	h.exec("DELETE FROM blob_refs WHERE key = $1 AND holder_kind = 'tag_read'", key)
	got := h.postWhileSwept(read, call)
	if got.err != nil || got.status != http.StatusOK || got.body["tag_read_id"] != first["tag_read_id"] {
		t.Fatalf("second post: %d %v %v, not %v", got.status, got.body, got.err, first["tag_read_id"])
	}
	if n := h.one("SELECT count(*) FROM blob_refs WHERE key = $1", key); n != int64(0) {
		t.Errorf("the swept read's blob has %v holds", n)
	}
	if n := h.one("SELECT count(*) FROM filament_tag_reads WHERE device_read_id = $1::uuid", read); n != int64(1) {
		t.Errorf("%v history rows", n)
	}
}

// uidOnlyDeviceRead is a UID-only device read of a known tag, with its call's hold, and the
// Python answer that names that tag. It answers the read's id, its blob key and its call's id.
func (h *harness) uidOnlyDeviceRead() (read, key, call string) {
	h.t.Helper()
	read = h.deviceDump(ada.Principal, map[string]any{"uid": "04A1B2C3D4E5F6", "tech": "IsoDep",
		"blocks": []any{}, "records": []any{}})
	tag := h.one("INSERT INTO filament_tags (kind, tag_uid) VALUES ('other', '04A1B2C3D4E5F6') RETURNING id::text")
	h.py.answer = `{"tag":{"id":"` + tag.(string) + `"},"spool":null,"decoded":null,"draft":null,"next":"bind_or_create"}`
	key, call = h.deviceReadHeld(read)
	return read, key, call
}

// sweptAnswer is a post's answer, or the error that stopped it.
type sweptAnswer struct {
	status int
	body   map[string]any
	err    error
}

// postWhileSwept starts the sweep's delete of call in a transaction, posts read, waits until
// the post waits on the read's lock, then commits the sweep and answers the post.
func (h *harness) postWhileSwept(read, call string) sweptAnswer {
	t := h.t
	t.Helper()
	ctx := context.Background()
	tx, err := h.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx) //nolint:errcheck // a no-op after the commit
	if _, err := tx.Exec(ctx, "DELETE FROM blob_refs WHERE holder_kind = 'device_call' AND holder_id = $1", call); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, "DELETE FROM device_calls WHERE id = $1::uuid", call); err != nil {
		t.Fatal(err)
	}
	type answer = sweptAnswer
	done := make(chan answer, 1)
	go func() {
		raw, _ := json.Marshal(map[string]any{"read_id": read})
		res, err := http.Post(h.url, "application/json", bytes.NewReader(raw))
		if err != nil {
			done <- answer{err: err}
			return
		}
		defer res.Body.Close()
		var body map[string]any
		_ = json.NewDecoder(res.Body).Decode(&body)
		done <- answer{status: res.StatusCode, body: body}
	}()
	for deadline := time.Now().Add(20 * time.Second); ; {
		waiting := h.one(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()
			AND wait_event_type = 'Lock' AND query LIKE '%FOR SHARE%'`)
		if waiting != int64(0) {
			break
		}
		select {
		case got := <-done:
			t.Fatalf("the tag read did not wait for the sweep: %d %v %v", got.status, got.body, got.err)
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("the tag read never waited on the device read's lock")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	return <-done
}

// A core that serves before the API has applied the retention's migration (no
// device_blob_key column yet) still records a device tag read and its hold. Once the
// migration is applied, a second post of the read names the blob.
func TestADeviceTagReadBeforeTheRetentionMigration(t *testing.T) {
	pool, rest := testdb.Migrated(t, devices.RetentionMigration)
	h := newHarnessOn(t, pool)
	h.who = ada
	read, key, _ := h.uidOnlyDeviceRead()
	status, answer := h.post(map[string]any{"read_id": read})
	if status != http.StatusOK || answer["tag_read_id"] == nil {
		t.Fatalf("before the migration: %d %v", status, answer)
	}
	row := answer["tag_read_id"].(string)
	if n := h.one("SELECT count(*) FROM blob_refs WHERE key = $1 AND holder_kind = 'tag_read' AND holder_id = $2",
		key, row); n != int64(1) {
		t.Fatalf("the tag read holds its device blob %v times", n)
	}
	rest()
	// The migration's backfill names it; a second post finds it named and changes nothing.
	if got := h.one("SELECT device_blob_key FROM filament_tag_reads WHERE id = $1::uuid", row); got != key {
		t.Errorf("after the migration: device_blob_key = %v", got)
	}
	status, answer = h.post(map[string]any{"read_id": read})
	if status != http.StatusOK || answer["tag_read_id"] != row {
		t.Fatalf("after the migration: %d %v", status, answer)
	}
}

// The migration 20261128T2057Z_device_call_retention gives a tag read written before #8251
// from a device read the hold of that read's blob, as (tag_read, <id>). A tag read with no
// device read gets none, and a hold already in place is kept once.
func TestTheRetentionMigrationHoldsAnOlderDeviceTagRead(t *testing.T) {
	pool, rest := testdb.Migrated(t, "20261128T2057Z_device_call_retention")
	ctx := context.Background()
	one := func(q string, args ...any) string {
		t.Helper()
		var v string
		if err := pool.QueryRow(ctx, q, args...).Scan(&v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	tag := one("INSERT INTO filament_tags (kind, tag_uid) VALUES ('other', '04A1B2C3D4E5F6') RETURNING id::text")
	device := one(`INSERT INTO devices (owner, name, model, app_version, capabilities)
		VALUES ('user:test#ada', 'Phone', 'Pixel', '1.0', ARRAY['nfc.read']) RETURNING id::text`)
	deviceRead := func(key string) string {
		t.Helper()
		return one(`WITH c AS (INSERT INTO device_calls (device_id, caller, caller_kind, method, timeout_s, deadline, outcome, ended_at)
			VALUES ($1::uuid, 'user:test#ada', 'person', 'nfc.read', 60, now(), 'done', now()) RETURNING id)
		INSERT INTO device_reads (device_id, call_id, kind, uid, blob_key, media_type)
			SELECT $1::uuid, id, 'nfc', '04A1B2C3D4E5F6', $2, 'application/json' FROM c RETURNING id::text`, device, key)
	}
	tagRead := func(read any) string {
		t.Helper()
		return one(`INSERT INTO filament_tag_reads (tag_id, source, uid, device_read_id)
			VALUES ($1::uuid, 'app', '04A1B2C3D4E5F6', $2::uuid) RETURNING id::text`, tag, read)
	}
	older := tagRead(deviceRead("tag_dump-older"))
	held := tagRead(deviceRead("tag_dump-held"))
	if _, err := pool.Exec(ctx, "INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES ('tag_dump-held', 'tag_read', $1)",
		held); err != nil {
		t.Fatal(err)
	}
	inline := tagRead(nil)
	rest()
	holds := func(id string) []string {
		t.Helper()
		rows, err := pool.Query(ctx, "SELECT key FROM blob_refs WHERE holder_kind = 'tag_read' AND holder_id = $1 ORDER BY key", id)
		if err != nil {
			t.Fatal(err)
		}
		keys, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			t.Fatal(err)
		}
		return keys
	}
	if got := holds(older); !slices.Equal(got, []string{"tag_dump-older"}) {
		t.Errorf("the older tag read holds %v", got)
	}
	if got := holds(held); !slices.Equal(got, []string{"tag_dump-held"}) {
		t.Errorf("the held tag read holds %v", got)
	}
	if got := holds(inline); len(got) != 0 {
		t.Errorf("the inline tag read holds %v", got)
	}
	// The migration also names each row's device blob, and leaves an inline row's empty.
	for id, want := range map[string]*string{older: ptr("tag_dump-older"), held: ptr("tag_dump-held"), inline: nil} {
		var got *string
		if err := pool.QueryRow(ctx, "SELECT device_blob_key FROM filament_tag_reads WHERE id = $1::uuid", id).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if (got == nil) != (want == nil) || (got != nil && *got != *want) {
			t.Errorf("tag read %s: device_blob_key %v, not %v", id, got, want)
		}
	}
}
