package camerafootage

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"sort"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"go.temporal.io/sdk/temporal"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

const (
	h2c = "7f6876fe-546e-432b-b155-9e4cb6a6eab7"
	h3c = "00000000-0000-4000-8000-000000000001"
)

// now is the sweep's clock in these tests.
var now = time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)

func at(s string) time.Time {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		panic(err)
	}
	return t
}

// bucket is a fake recorder over a map of objects. Delete answers a key it does not hold as
// deleted, as S3's DeleteObject does.
type bucket struct {
	objects map[string]Object
	// pageSize is a listing's page; 0 is Batch.
	pageSize int
	// fail names keys the bucket refuses to delete.
	fail map[string]bool
	// crash makes Delete delete, then fail as a recorder that died before it answered.
	crash bool
	// deletes are the key batches Delete was asked for, in order.
	deletes [][]string
	// beforeDelete runs at each Delete, before any object goes.
	beforeDelete func(keys []string)
	// refuse, when it answers an error, refuses the whole batch with it before any object goes.
	refuse func(keys []string) error
}

func (b *bucket) Delete(_ context.Context, keys []string) (Deleted, error) {
	b.deletes = append(b.deletes, slices.Clone(keys))
	if b.beforeDelete != nil {
		b.beforeDelete(keys)
	}
	if b.refuse != nil {
		if err := b.refuse(keys); err != nil {
			return Deleted{}, err
		}
	}
	out := Deleted{Deleted: []string{}, Errors: []KeyFailed{}}
	for _, k := range keys {
		if b.fail[k] {
			out.Errors = append(out.Errors, KeyFailed{Key: k, Code: "ClientError AccessDenied"})
			continue
		}
		delete(b.objects, k)
		out.Deleted = append(out.Deleted, k)
	}
	if b.crash {
		return Deleted{}, errors.New("camera_delete: the recorder died")
	}
	return out, nil
}

func (b *bucket) List(_ context.Context, after string) (Listing, error) {
	size := b.pageSize
	if size <= 0 {
		size = Batch
	}
	keys := make([]string, 0, len(b.objects))
	for k := range b.objects {
		if k > after {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	var out Listing
	for i, k := range keys {
		if i == size {
			next := keys[i-1]
			out.Next = &next
			break
		}
		out.Objects = append(out.Objects, b.objects[k])
	}
	return out, nil
}

func key(printer string, start time.Time) string {
	return "rec/camera/" + printer + "/" + start.UTC().Format("2006/01/02/150405.000000") + ".mp4"
}

type harness struct {
	t      *testing.T
	pool   *pgxpool.Pool
	bucket *bucket
	sweep  *Sweep
}

func newHarness(t *testing.T) *harness {
	pool := testdb.New(t)
	if _, err := pool.Exec(t.Context(), `INSERT INTO printers (id, serial, name)
		VALUES ($1, '31B', '3DP-31B-598'), ($2, '32X', '3DP-32X-898')`, h2c, h3c); err != nil {
		t.Fatal(err)
	}
	b := &bucket{objects: map[string]Object{}}
	return &harness{t: t, pool: pool, bucket: b,
		sweep: &Sweep{Pool: pool, Recorder: b, Now: func() time.Time { return now }}}
}

func (h *harness) exec(sql string, args ...any) {
	h.t.Helper()
	if _, err := h.pool.Exec(h.t.Context(), sql, args...); err != nil {
		h.t.Fatal(err)
	}
}

func (h *harness) setting(name, value string) {
	h.t.Helper()
	h.exec(`INSERT INTO settings (name, value) VALUES ($1, $2::jsonb)
		ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, name, value)
}

// segment indexes a segment of printer starting at start, and puts its object unless missing.
func (h *harness) segment(printer string, start time.Time, missing bool) string {
	h.t.Helper()
	k := key(printer, start)
	h.exec(`INSERT INTO camera_segments (printer_id, started_at, duration_ms, object_key, bytes,
		init_bytes, init_sha256, recorder) VALUES ($1, $2, 4991, $3, 1000, 48, $4, 'rec-a')`,
		printer, start, k, fmt.Sprintf("%064d", 0))
	if !missing {
		h.bucket.objects[k] = Object{Key: k, Bytes: 1000, Modified: start.Add(5 * time.Second)}
	}
	return k
}

func (h *harness) indexed() []string {
	h.t.Helper()
	rows, err := h.pool.Query(h.t.Context(), `SELECT object_key FROM camera_segments ORDER BY object_key`)
	if err != nil {
		h.t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			h.t.Fatal(err)
		}
		out = append(out, k)
	}
	return out
}

func (h *harness) held() []string {
	out := make([]string, 0, len(h.bucket.objects))
	for k := range h.bucket.objects {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func sorted(keys ...string) []string {
	out := slices.Clone(keys)
	sort.Strings(out)
	return out
}

// recording adds a print recording of printer: ended may be "" (still printing), frozen ""
// (not produced), deleted false.
func (h *harness) recording(printer, started, ended, videoFrom, videoTo string, deleted bool) string {
	h.t.Helper()
	var id string
	err := h.pool.QueryRow(h.t.Context(), `INSERT INTO print_recordings (printer_id, started_at, ended_at,
		end_state, source, frozen_at, video_from, video_to, deleted_at)
		VALUES ($1, $2, NULLIF($3, '')::timestamptz, CASE WHEN $3 = '' THEN NULL ELSE 'FINISH' END, 'report',
		CASE WHEN $4 = '' THEN NULL ELSE now() END, NULLIF($4, '')::timestamptz, NULLIF($5, '')::timestamptz,
		CASE WHEN $6 THEN now() ELSE NULL END) RETURNING id::text`,
		printer, started, ended, videoFrom, videoTo, deleted).Scan(&id)
	if err != nil {
		h.t.Fatal(err)
	}
	return id
}

func TestASegmentAKeptRecordingCoversIsKept(t *testing.T) {
	h := newHarness(t)
	h.setting(SettingFootage, "172800") // 2 days
	h.setting(SettingVideo, "432000")   // 5 days
	// Frozen to [08:00, 09:00] on 2026-12-10, though it ran 07:00 to 10:00: only its video counts.
	h.recording(h2c, "2026-12-10T07:00:00Z", "2026-12-10T10:00:00Z", "2026-12-10T08:00:00Z", "2026-12-10T09:00:00Z", false)
	// Ended, not produced: [started - 30 s, ended + 60 s].
	h.recording(h2c, "2026-12-11T10:00:00Z", "2026-12-11T11:00:00Z", "", "", false)
	// Deleted: covers nothing.
	h.recording(h2c, "2026-12-12T08:00:00Z", "2026-12-12T09:00:00Z", "", "", true)
	// Ended 2026-12-01, more than 5 days ago: expired, covers nothing.
	h.recording(h2c, "2026-12-01T10:00:00Z", "2026-12-01T11:00:00Z", "", "", false)
	// Still printing on the other printer since 2026-12-11: everything after its start.
	h.recording(h3c, "2026-12-11T06:00:00Z", "", "", "", false)
	// Each segment lasts 4.991 s: one is used when it overlaps a range, as the player and the
	// producer pick them (printrecordings/playlist.go segmentsIn).
	kept := []string{
		h.segment(h2c, at("2026-12-10T07:59:57Z"), false), // starts before the video, runs into it
		h.segment(h2c, at("2026-12-10T08:00:00Z"), false),
		h.segment(h2c, at("2026-12-10T08:59:59Z"), false),
		h.segment(h2c, at("2026-12-11T09:59:26Z"), false), // runs into the lead
		h.segment(h2c, at("2026-12-11T09:59:31Z"), false), // in the lead
		h.segment(h2c, at("2026-12-11T11:00:59Z"), false), // in the tail
		h.segment(h3c, at("2026-12-11T05:59:26Z"), false), // runs into the open one's lead
		h.segment(h3c, at("2026-12-11T05:59:30Z"), false), // in the open one's lead
		h.segment(h3c, at("2026-12-12T00:00:00Z"), false),
		h.segment(h2c, at("2026-12-13T00:00:00Z"), false), // younger than 2 days
	}
	gone := []string{
		h.segment(h2c, at("2026-12-10T07:30:00Z"), false), // in the run, outside the frozen video
		h.segment(h2c, at("2026-12-10T07:59:55Z"), false), // ends just before the video
		h.segment(h2c, at("2026-12-10T09:00:01Z"), false),
		h.segment(h2c, at("2026-12-11T09:59:25Z"), false), // ends before the lead
		h.segment(h2c, at("2026-12-11T11:01:01Z"), false), // after the tail
		h.segment(h2c, at("2026-12-12T08:30:00Z"), false), // the deleted recording's
		h.segment(h2c, at("2026-12-01T10:30:00Z"), false), // the expired recording's
		h.segment(h3c, at("2026-12-11T05:59:25Z"), false), // ends before the open one's lead
	}
	got, err := h.sweep.Footage(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(h.indexed(), sorted(kept...)) || !reflect.DeepEqual(h.held(), sorted(kept...)) {
		t.Fatalf("indexed %v\nheld %v\nwant %v", h.indexed(), h.held(), sorted(kept...))
	}
	if got.Objects != int64(len(gone)) || got.Bytes != 1000*int64(len(gone)) {
		t.Fatalf("%+v", got)
	}
}

func TestEmptyKeepsAllAndNoRowIsSevenDays(t *testing.T) {
	h := newHarness(t)
	old := h.segment(h2c, at("2026-12-06T11:00:00Z"), false)
	recent := h.segment(h2c, at("2026-12-07T13:00:00Z"), false)
	h.setting(SettingFootage, "null")
	if _, err := h.sweep.Footage(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(h.bucket.deletes) != 0 || len(h.indexed()) != 2 {
		t.Fatalf("an empty retention deleted %v", h.bucket.deletes)
	}
	h.exec(`DELETE FROM settings WHERE name = $1`, SettingFootage)
	if _, err := h.sweep.Footage(t.Context()); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(h.indexed(), []string{recent}) || !reflect.DeepEqual(h.held(), []string{recent}) {
		t.Fatalf("the default 7 days left %v; want only %v gone", h.indexed(), old)
	}
}

func TestObjectsGoFirstThenTheirRowsInBatchesOldestFirst(t *testing.T) {
	h := newHarness(t)
	h.setting(SettingFootage, "86400")
	var keys []string
	for i := range 5 {
		keys = append(keys, h.segment(h2c, at("2026-12-10T10:00:00Z").Add(time.Duration(i)*5*time.Second), false))
	}
	h.sweep.Batch = 2
	h.bucket.beforeDelete = func(asked []string) {
		// Every row is still indexed while its object is deleted.
		indexed := h.indexed()
		for _, k := range asked {
			if !slices.Contains(indexed, k) {
				t.Errorf("row of %s gone before its object", k)
			}
		}
	}
	if _, err := h.sweep.Footage(t.Context()); err != nil {
		t.Fatal(err)
	}
	want := [][]string{keys[0:2], keys[2:4], keys[4:5]}
	if !reflect.DeepEqual(h.bucket.deletes, want) {
		t.Fatalf("batches %v, want %v", h.bucket.deletes, want)
	}
	if len(h.indexed()) != 0 {
		t.Fatalf("left %v", h.indexed())
	}
}

func TestACrashBetweenTheBucketAndTheIndexIsMendedByTheNextPass(t *testing.T) {
	h := newHarness(t)
	h.setting(SettingFootage, "86400")
	k := h.segment(h2c, at("2026-12-10T10:00:00Z"), false)
	h.bucket.crash = true
	if _, err := h.sweep.Footage(t.Context()); err == nil {
		t.Fatal("a recorder that died answered")
	}
	if len(h.held()) != 0 || !reflect.DeepEqual(h.indexed(), []string{k}) {
		t.Fatalf("held %v indexed %v", h.held(), h.indexed())
	}
	// The row names an object that is gone: the next pass sends it again and drops the row.
	h.bucket.crash = false
	got, err := h.sweep.Footage(t.Context())
	if err != nil || got.Objects != 1 || len(h.indexed()) != 0 {
		t.Fatalf("%+v %v %v", got, err, h.indexed())
	}
}

func TestAMissingObjectIsNoErrorAndAFailedOneKeepsItsRow(t *testing.T) {
	h := newHarness(t)
	h.setting(SettingFootage, "86400")
	missing := h.segment(h2c, at("2026-12-10T10:00:00Z"), true)
	refused := h.segment(h2c, at("2026-12-10T10:00:05Z"), false)
	h.bucket.fail = map[string]bool{refused: true}
	got, err := h.sweep.Footage(t.Context())
	if err != nil || got.Objects != 1 || got.Failed != 1 {
		t.Fatalf("%+v %v", got, err)
	}
	if !reflect.DeepEqual(h.indexed(), []string{refused}) {
		t.Fatalf("indexed %v; %s should be gone", h.indexed(), missing)
	}
	// The failed key is not asked again in the pass: one delete, not a loop over it.
	if len(h.bucket.deletes) != 1 {
		t.Fatalf("deletes %v", h.bucket.deletes)
	}
}

// #10571: a key the bucket keeps failing to delete stays the printer's oldest, so a pass that
// stopped at it never reached the printer's later segments.
func TestAKeyThatKeepsFailingDoesNotHoldBackTheLaterSegments(t *testing.T) {
	h := newHarness(t)
	h.setting(SettingFootage, "86400")
	var keys []string
	for i := range 4 {
		keys = append(keys, h.segment(h2c, at("2026-12-10T10:00:00Z").Add(time.Duration(i)*5*time.Second), false))
	}
	h.sweep.Batch = 2
	h.bucket.fail = map[string]bool{keys[0]: true}
	got, err := h.sweep.Footage(t.Context())
	if err != nil || got.Objects != 3 || got.Failed != 1 {
		t.Fatalf("%+v %v", got, err)
	}
	if want := [][]string{keys[0:2], keys[2:4]}; !reflect.DeepEqual(h.bucket.deletes, want) {
		t.Fatalf("batches %v, want %v", h.bucket.deletes, want)
	}
	if !reflect.DeepEqual(h.indexed(), []string{keys[0]}) {
		t.Fatalf("indexed %v", h.indexed())
	}
}

// #10586: the keys a pass did not delete build up across its batch rounds, so a failing key
// in a later batch never brings back one from an earlier batch.
func TestFailingKeysOfEveryBatchStayLeftOut(t *testing.T) {
	h := newHarness(t)
	h.setting(SettingFootage, "86400")
	var keys []string
	for i := range 6 {
		keys = append(keys, h.segment(h2c, at("2026-12-10T10:00:00Z").Add(time.Duration(i)*5*time.Second), false))
	}
	h.sweep.Batch = 2
	h.bucket.fail = map[string]bool{keys[0]: true, keys[2]: true}
	got, err := h.sweep.Footage(t.Context())
	if err != nil || got.Objects != 4 || got.Failed != 2 {
		t.Fatalf("%+v %v", got, err)
	}
	if want := [][]string{keys[0:2], keys[2:4], keys[4:6]}; !reflect.DeepEqual(h.bucket.deletes, want) {
		t.Fatalf("batches %v, want %v", h.bucket.deletes, want)
	}
	if want := []string{keys[0], keys[2]}; !reflect.DeepEqual(h.indexed(), want) {
		t.Fatalf("indexed %v, want %v", h.indexed(), want)
	}
}

// #10571: a batch the recorder refuses for good ends that printer's turn, not the pass.
func TestARefusedBatchSkipsOnlyItsPrinter(t *testing.T) {
	h := newHarness(t)
	h.setting(SettingFootage, "86400")
	// h3c's id sorts first, so its batch is sent first.
	refused := h.segment(h3c, at("2026-12-10T10:00:00Z"), false)
	kept := h.segment(h2c, at("2026-12-10T10:00:00Z"), false)
	h.bucket.refuse = func(keys []string) error {
		if slices.Contains(keys, refused) {
			return temporal.NewNonRetryableApplicationError("a key outside the camera prefix", "invalid_input", nil)
		}
		return nil
	}
	got, err := h.sweep.Footage(t.Context())
	if err != nil || got.Objects != 1 || got.Failed != 1 {
		t.Fatalf("%+v %v", got, err)
	}
	if !reflect.DeepEqual(h.indexed(), []string{refused}) {
		t.Fatalf("indexed %v; %s should be gone", h.indexed(), kept)
	}
}

func TestNoSegmentYoungerThanADayAndAMarginIsAsked(t *testing.T) {
	h := newHarness(t)
	h.setting(SettingFootage, "86400")
	young := h.segment(h2c, now.Add(-MinAge-5*time.Minute), false)
	if _, err := h.sweep.Footage(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(h.bucket.deletes) != 0 || !reflect.DeepEqual(h.indexed(), []string{young}) {
		t.Fatalf("deletes %v", h.bucket.deletes)
	}
}

func TestAReleasedRecordingLosesItsTimelapseButNotAnotherEntitysCopy(t *testing.T) {
	h := newHarness(t)
	h.setting(SettingVideo, "86400")
	deleted := h.recording(h2c, "2026-12-14T06:00:00Z", "2026-12-14T07:00:00Z", "", "", true)
	expired := h.recording(h2c, "2026-12-11T10:00:00Z", "2026-12-11T11:00:00Z", "", "", false)
	kept := h.recording(h2c, "2026-12-14T09:00:00Z", "2026-12-14T10:00:00Z", "", "", false)
	attach := func(id, subject, role string) {
		h.exec(`WITH e AS (INSERT INTO entities (kind, ref) VALUES (split_part($2, ':', 1), split_part($2, ':', 2))
			ON CONFLICT (kind, ref) DO UPDATE SET kind = EXCLUDED.kind RETURNING id)
			INSERT INTO entity_attachments (id, entity_id, subject, kind, role, filename, media_type, size_bytes,
				sha256, blob_key, created_by)
			SELECT $1, e.id, $2, 'video', $3, 'timelapse.mp4', 'video/mp4', 10, $4, 'attachment-x', '{}'::jsonb FROM e`,
			id, subject, role, fmt.Sprintf("%064d", 0))
		h.exec(`INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES ('attachment-x', 'attachment', $1)`, id)
	}
	attach("a-deleted", "print_recording:"+deleted, "timelapse")
	attach("a-expired", "print_recording:"+expired, "timelapse")
	attach("a-photo", "print_recording:"+expired, "finished")
	attach("a-kept", "print_recording:"+kept, "timelapse")
	attach("a-copy", "print_archive:77", "timelapse")
	got, err := h.sweep.Footage(t.Context())
	if err != nil || got.Released != 2 {
		t.Fatalf("%+v %v", got, err)
	}
	rows, err := h.pool.Query(t.Context(), `SELECT a.id FROM entity_attachments a
		JOIN blob_refs b ON b.holder_kind = 'attachment' AND b.holder_id = a.id ORDER BY a.id`)
	if err != nil {
		t.Fatal(err)
	}
	var left []string
	for rows.Next() {
		var id string
		_ = rows.Scan(&id)
		left = append(left, id)
	}
	rows.Close()
	if !reflect.DeepEqual(left, []string{"a-copy", "a-kept", "a-photo"}) {
		t.Fatalf("left %v", left)
	}
	var holds int
	_ = h.pool.QueryRow(t.Context(), `SELECT count(*) FROM blob_refs`).Scan(&holds)
	if holds != 3 {
		t.Fatalf("holds %d", holds)
	}
}

func TestTheOrphanPassDeletesOnlyOldObjectsWithNoRow(t *testing.T) {
	h := newHarness(t)
	h.bucket.pageSize = 2
	indexed := h.segment(h2c, at("2026-12-10T10:00:00Z"), false)
	orphan := key(h2c, at("2026-12-10T10:00:05Z"))
	h.bucket.objects[orphan] = Object{Key: orphan, Bytes: 700, Modified: at("2026-12-10T10:00:10Z")}
	gone := key(h3c, at("2026-12-09T10:00:00Z")) // a deleted printer's: its rows went with it
	h.bucket.objects[gone] = Object{Key: gone, Bytes: 300, Modified: at("2026-12-09T10:00:10Z")}
	young := key(h2c, now.Add(-time.Hour))
	h.bucket.objects[young] = Object{Key: young, Bytes: 1, Modified: now.Add(-time.Hour)}
	late := key(h2c, at("2026-12-10T11:00:00Z")) // old start, uploaded an hour ago
	h.bucket.objects[late] = Object{Key: late, Bytes: 1, Modified: now.Add(-time.Hour)}
	// Past OrphanAge by less than clockMargin: a recorder whose clock runs ahead of core's
	// may still count it younger than its MIN_AGE_S and refuse the whole batch.
	edge := key(h2c, now.Add(-OrphanAge-5*time.Minute))
	h.bucket.objects[edge] = Object{Key: edge, Bytes: 1, Modified: now.Add(-OrphanAge - 5*time.Minute)}
	got, err := h.sweep.Orphans(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if got.Listed != 6 || got.Found != 2 || got.Deleted != 2 || got.Bytes != 1000 {
		t.Fatalf("%+v", got)
	}
	if !reflect.DeepEqual(h.held(), sorted(indexed, young, late, edge)) {
		t.Fatalf("held %v", h.held())
	}
}

func TestARetentionRowThisVersionRefusesKeepsAll(t *testing.T) {
	h := newHarness(t)
	h.segment(h2c, at("2026-12-01T10:00:00Z"), false)
	for _, bad := range []string{`"7d"`, "3600", "-1"} {
		h.setting(SettingFootage, bad)
		if _, err := h.sweep.Footage(t.Context()); err != nil {
			t.Fatal(err)
		}
		if len(h.bucket.deletes) != 0 {
			t.Fatalf("%s deleted %v", bad, h.bucket.deletes)
		}
	}
}

// A lead or tail row that is no number of seconds is the default, a JSON null among them: read
// as 0, it would delete the footage just before and after a kept print.
func TestALeadOrTailRowThisVersionRefusesIsTheDefault(t *testing.T) {
	for _, bad := range []string{"null", `"30"`, "1.5", "-1", "3601"} {
		t.Run(bad, func(t *testing.T) {
			h := newHarness(t)
			h.setting(SettingFootage, "86400")
			h.setting(SettingLead, bad)
			h.setting(SettingTail, bad)
			h.recording(h2c, "2026-12-10T10:00:00Z", "2026-12-10T11:00:00Z", "", "", false)
			h.segment(h2c, at("2026-12-10T09:59:00Z"), false)
			lead := h.segment(h2c, at("2026-12-10T09:59:40Z"), false)
			tail := h.segment(h2c, at("2026-12-10T11:00:50Z"), false)
			h.segment(h2c, at("2026-12-10T11:01:30Z"), false)
			if _, err := h.sweep.Footage(t.Context()); err != nil {
				t.Fatal(err)
			}
			if want := sorted(lead, tail); !reflect.DeepEqual(h.indexed(), want) || !reflect.DeepEqual(h.held(), want) {
				t.Fatalf("kept %v, want %v", h.indexed(), want)
			}
		})
	}
}

// The index rows go only once the bucket answered, and a pass whose index cannot be written says
// so: the rows stay for the next pass, which asks for their keys again.
func TestAnIndexThatCannotBeWrittenFailsThePass(t *testing.T) {
	h := newHarness(t)
	h.setting(SettingFootage, "86400")
	k := h.segment(h2c, at("2026-12-10T10:00:00Z"), false)
	h.exec(`CREATE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'read only'; END $$`)
	h.exec(`CREATE TRIGGER refuse BEFORE DELETE ON camera_segments FOR EACH ROW EXECUTE FUNCTION refuse_delete()`)
	if got, err := h.sweep.Footage(t.Context()); err == nil || got.Objects != 0 || got.Bytes != 0 {
		t.Fatalf("%+v %v", got, err)
	}
	if !reflect.DeepEqual(h.indexed(), []string{k}) {
		t.Fatalf("indexed %v", h.indexed())
	}
	h.exec(`DROP TRIGGER refuse ON camera_segments`)
	if got, err := h.sweep.Footage(t.Context()); err != nil || got.Objects != 1 || got.Bytes != 1000 || len(h.indexed()) != 0 {
		t.Fatalf("the next pass: %+v %v, indexed %v", got, err, h.indexed())
	}
}

// A pass ends at its budget, between two batches, and the next one takes what it left.
func TestAPassEndsAtItsBudget(t *testing.T) {
	h := newHarness(t)
	h.setting(SettingFootage, "86400")
	for i := range 3 {
		h.segment(h2c, at("2026-12-10T10:00:00Z").Add(time.Duration(i)*time.Minute), false)
	}
	clock := now
	h.sweep.Now = func() time.Time { return clock }
	h.sweep.Budget, h.sweep.Batch = time.Minute, 1
	h.bucket.beforeDelete = func([]string) { clock = clock.Add(40 * time.Second) }
	if got, err := h.sweep.Footage(t.Context()); err != nil || got.Objects != 2 || len(h.indexed()) != 1 {
		t.Fatalf("%+v %v, left %v", got, err, h.indexed())
	}
	if got, err := h.sweep.Footage(t.Context()); err != nil || got.Objects != 1 || len(h.indexed()) != 0 {
		t.Fatalf("the next pass: %+v %v", got, err)
	}
}

// An object is an orphan only by a key the recorders write: another file under the bucket's
// prefix is never asked for.
func TestTheOrphanPassLeavesOtherFilesAlone(t *testing.T) {
	h := newHarness(t)
	old := at("2026-12-01T10:00:00Z")
	keep := []string{
		"rec/camera/" + h2c + "/2026/12/01/100000.000000.mp4.part",
		"rec/camera/" + h2c + "/2026/13/01/100000.000000.mp4",
		"rec/camera/printer/2026/12/01/100000.000000.mp4",
		"rec/exports/" + h2c + "/video.mp4",
	}
	for _, k := range append(slices.Clone(keep), key(h2c, old)) {
		h.bucket.objects[k] = Object{Key: k, Bytes: 10, Modified: old}
	}
	got, err := h.sweep.Orphans(t.Context())
	if err != nil || got.Listed != 5 || got.Found != 1 || got.Deleted != 1 || got.Bytes != 10 {
		t.Fatalf("%+v %v", got, err)
	}
	if want := sorted(keep...); !reflect.DeepEqual(h.held(), want) {
		t.Fatalf("held %v, want %v", h.held(), want)
	}
}
