// Package camerafootage is the camera footage's retention (#7333, spec 2026-11-23 §6.6): the
// hourly sweep of unused segments past camera_footage_retention_seconds, the release of print
// recordings past camera_print_video_retention_seconds, and the daily orphan pass. Core decides
// what goes, from the index (camera_segments) and print_recordings; the recorders, which alone
// hold the camera bucket's keys (spec D10), delete the objects through the sealed activities of
// recorder.go. Each pass is one Temporal activity in a workflow that a Schedule core keeps
// starts (schedule.go).
package camerafootage

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/metric"
	"go.temporal.io/sdk/activity"
)

const (
	// SettingFootage and SettingVideo are core/settings.py's camera_footage_retention_seconds
	// and camera_print_video_retention_seconds: no row is the default (7 days, and keep), a
	// JSON null keeps all.
	SettingFootage = "camera_footage_retention_seconds"
	SettingVideo   = "camera_print_video_retention_seconds"
	// SettingLead and SettingTail are camera_print_lead_seconds and camera_print_tail_seconds.
	SettingLead = "camera_print_lead_seconds"
	SettingTail = "camera_print_tail_seconds"
	// DefaultFootage is camera_footage_retention_seconds' default.
	DefaultFootage = 7 * 24 * time.Hour
	defaultLead    = 30 * time.Second
	defaultTail    = 60 * time.Second
	// MinAge is the youngest a deleted segment is: the retentions' least value, and the age
	// under which a recorder refuses a delete (footage.py MIN_AGE_S).
	MinAge = 24 * time.Hour
	// clockMargin keeps the sweep's cutoff this far past MinAge, so a recorder whose clock is
	// behind core's never refuses a batch for a segment a moment too young.
	clockMargin  = 10 * time.Minute
	maxRetention = 3650 * 24 * time.Hour
	// RecordingsMigration adds print_recordings: until the API has applied it, no pass runs.
	RecordingsMigration = "20261214T0900Z_print_recordings"
	// passBudget is how long one pass deletes or lists; the next pass goes on.
	passBudget = 40 * time.Minute
	// timelapseHolder is the blob_refs holder kind of an attachment (orders/store.py
	// ATTACHMENT_HOLDER).
	timelapseHolder = "attachment"
)

// Sweep is the footage's retention over the index, deleting through Recorder.
type Sweep struct {
	Pool     *pgxpool.Pool
	Recorder Recorder
	// Meter records each pass's metrics when not nil.
	Meter metric.MeterProvider
	// Now is the clock; nil is time.Now.
	Now func() time.Time
	// Batch is how many segments one delete names; 0 is Batch.
	Batch int
	// Budget is how long one pass deletes or lists; 0 is passBudget.
	Budget time.Duration

	metrics atomic.Pointer[instruments]
}

// Swept is what one footage pass did.
type Swept struct {
	// Released is how many timelapse attachments of released recordings went.
	Released int64 `json:"released"`
	Objects  int64 `json:"objects"`
	Bytes    int64 `json:"bytes"`
	// Failed is how many keys were not deleted: the bucket did not delete them, or the
	// recorder refused their batch for good. The next pass tries them again.
	Failed int64 `json:"failed"`
}

// Orphans is what one orphan pass did.
type Orphans struct {
	Listed  int64 `json:"listed"`
	Found   int64 `json:"found"`
	Deleted int64 `json:"deleted"`
	Bytes   int64 `json:"bytes"`
}

type instruments struct {
	objects, bytes, released, found, orphans, orphanBytes metric.Int64Counter
}

func (s *Sweep) instruments() *instruments {
	if m := s.metrics.Load(); m != nil {
		return m
	}
	m := &instruments{}
	if s.Meter != nil {
		meter := s.Meter.Meter("github.com/eh-homelab/ScadBuddy/tools/go/core/internal/camerafootage")
		m.objects, _ = meter.Int64Counter("scadbuddy.camera.footage.deleted.objects", metric.WithUnit("{object}"),
			metric.WithDescription("Camera segments the footage sweep deleted, objects and index rows."))
		m.bytes, _ = meter.Int64Counter("scadbuddy.camera.footage.deleted.bytes", metric.WithUnit("By"),
			metric.WithDescription("Bytes of camera segments the footage sweep deleted."))
		m.released, _ = meter.Int64Counter("scadbuddy.camera.footage.released.timelapses", metric.WithUnit("{attachment}"),
			metric.WithDescription("Timelapse attachments of print recordings that are no longer kept."))
		m.found, _ = meter.Int64Counter("scadbuddy.camera.footage.orphans.found", metric.WithUnit("{object}"),
			metric.WithDescription("Camera objects older than a day with no index row."))
		m.orphans, _ = meter.Int64Counter("scadbuddy.camera.footage.orphans.deleted", metric.WithUnit("{object}"),
			metric.WithDescription("Orphan camera objects the orphan pass deleted."))
		m.orphanBytes, _ = meter.Int64Counter("scadbuddy.camera.footage.orphans.deleted.bytes", metric.WithUnit("By"),
			metric.WithDescription("Bytes of orphan camera objects the orphan pass deleted."))
	}
	s.metrics.CompareAndSwap(nil, m)
	return s.metrics.Load()
}

func add(ctx context.Context, c metric.Int64Counter, n int64) {
	if c != nil && n > 0 {
		c.Add(ctx, n)
	}
}

func (s *Sweep) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC()
	}
	return time.Now().UTC()
}

func (s *Sweep) budget() time.Duration {
	if s.Budget > 0 {
		return s.Budget
	}
	return passBudget
}

func heartbeat(ctx context.Context, progress any) {
	if activity.IsActivity(ctx) {
		activity.RecordHeartbeat(ctx, progress)
	}
}

// retention reads a retention row: no row is def, a JSON null keeps all (nil). A value that is
// no number of seconds from a day to ten years is logged and keeps all, so a bad row never
// deletes footage.
func retention(ctx context.Context, q querier, name string, def *time.Duration) (*time.Duration, error) {
	var raw []byte
	err := q.QueryRow(ctx, `SELECT value FROM settings WHERE name = $1`, name).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return def, nil
	}
	if err != nil {
		return nil, err
	}
	if raw == nil || strings.TrimSpace(string(raw)) == "null" {
		return nil, nil
	}
	var seconds float64
	if json.Unmarshal(raw, &seconds) != nil {
		slog.WarnContext(ctx, "ignoring a stored setting this version refuses; keeping all footage", "setting", name)
		return nil, nil
	}
	d := time.Duration(seconds * float64(time.Second))
	if d < MinAge || d > maxRetention {
		slog.WarnContext(ctx, "ignoring a stored setting this version refuses; keeping all footage", "setting", name)
		return nil, nil
	}
	return &d, nil
}

// seconds reads lead or tail: no row, or one that is no integer in [0, 3600], is def, as
// printrecordings' playlists read them.
func seconds(ctx context.Context, q querier, name string, def time.Duration) (time.Duration, error) {
	var raw []byte
	err := q.QueryRow(ctx, `SELECT value FROM settings WHERE name = $1`, name).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return def, nil
	}
	if err != nil {
		return 0, err
	}
	// A pointer, so a JSON null, which leaves an int at 0 with no error, is no integer.
	var v *int
	if json.Unmarshal(raw, &v) != nil || v == nil || *v < 0 || *v > 3600 {
		slog.WarnContext(ctx, "ignoring a stored setting this version refuses", "setting", name)
		return def, nil
	}
	return time.Duration(*v) * time.Second, nil
}

type querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func migrated(ctx context.Context, q querier) (bool, error) {
	var applied bool
	err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM scadbuddy_migrations WHERE id = $1)`,
		RecordingsMigration).Scan(&applied)
	return applied, err
}

func secondsOf(d *time.Duration) *float64 {
	if d == nil {
		return nil
	}
	v := d.Seconds()
	return &v
}

// release deletes the timelapse attachments, and their blob holds, of the print recordings
// that are no longer kept: deleted, or ended longer ago than $1 seconds before $2 (null: none
// expires). An order attempt's copy of a timelapse is its own attachment, on its own subject,
// so it stays. The blob store's sweep takes the bytes once nothing holds them.
const release = `WITH released AS (
	SELECT 'print_recording:' || id::text AS subject FROM print_recordings
	WHERE deleted_at IS NOT NULL
	   OR ($1::double precision IS NOT NULL AND ended_at < $2::timestamptz - make_interval(secs => $1))),
gone AS (DELETE FROM entity_attachments a USING released r
	WHERE a.subject = r.subject AND a.role = 'timelapse' RETURNING a.id),
holds AS (DELETE FROM blob_refs b USING gone g
	WHERE b.holder_kind = '` + timelapseHolder + `' AND b.holder_id = g.id RETURNING 1)
SELECT (SELECT count(*) FROM gone), (SELECT count(*) FROM holds)`

// unused picks the printer $1's oldest $7 segments that started before $2, are not among the
// ids $8 and that no kept recording uses (#7333's contract with phase 2). A recording is kept while it is not deleted
// and, with a print-video retention of $4 seconds, has not ended more than that before $3. It
// uses a segment that overlaps it: a frozen one [video_from, video_to], any other
// [started_at - $5 s, coalesce(ended_at, infinity) + $6 s].
const unused = `SELECT s.id, s.object_key, s.bytes FROM camera_segments s
WHERE s.printer_id = $1::uuid AND s.started_at < $2 AND s.id <> ALL($8::bigint[])
AND NOT EXISTS (SELECT 1 FROM print_recordings r WHERE r.printer_id = s.printer_id
	AND r.deleted_at IS NULL
	AND ($4::double precision IS NULL OR r.ended_at IS NULL
		OR r.ended_at >= $3::timestamptz - make_interval(secs => $4))
	AND CASE WHEN r.frozen_at IS NOT NULL THEN s.started_at < r.video_to
			AND s.started_at + s.duration_ms * interval '1 millisecond' > r.video_from
		ELSE s.started_at + s.duration_ms * interval '1 millisecond' > r.started_at - make_interval(secs => $5)
			AND (r.ended_at IS NULL OR s.started_at <= r.ended_at + make_interval(secs => $6)) END)
ORDER BY s.started_at LIMIT $7`

type segment struct {
	id    int64
	key   string
	bytes int64
}

// Footage is one sweep pass: the release, then, with a footage retention, the unused segments
// past it, per printer, oldest first, a batch at a time: the recorder deletes the objects, then
// the pass deletes the rows of the keys it answered as deleted. A crash between the two leaves
// rows whose objects are gone; the next pass sends their keys again, which the bucket deletes
// again, and then deletes the rows. A key the bucket did not delete is left out of the rest of
// the pass, so the pass never spins on it and goes on to the printer's later segments. A batch
// the recorder refuses for good ends that printer's turn only.
func (s *Sweep) Footage(ctx context.Context) (Swept, error) {
	var out Swept
	ok, err := migrated(ctx, s.Pool)
	if err != nil || !ok {
		if err == nil {
			slog.WarnContext(ctx, "the camera footage sweep waits for the API's migration", "migration", RecordingsMigration)
		}
		return out, err
	}
	now := s.now()
	stop := now.Add(s.budget())
	m := s.instruments()
	def := DefaultFootage
	keep, err := retention(ctx, s.Pool, SettingFootage, &def)
	if err != nil {
		return out, err
	}
	video, err := retention(ctx, s.Pool, SettingVideo, nil)
	if err != nil {
		return out, err
	}
	lead, err := seconds(ctx, s.Pool, SettingLead, defaultLead)
	if err != nil {
		return out, err
	}
	tail, err := seconds(ctx, s.Pool, SettingTail, defaultTail)
	if err != nil {
		return out, err
	}
	var holds int64
	if err := s.Pool.QueryRow(ctx, release, secondsOf(video), now).Scan(&out.Released, &holds); err != nil {
		return out, err
	}
	add(ctx, m.released, out.Released)
	if keep == nil {
		return out, nil
	}
	cutoff := now.Add(-*keep)
	if latest := now.Add(-MinAge - clockMargin); cutoff.After(latest) {
		cutoff = latest
	}
	batch := s.Batch
	if batch <= 0 || batch > Batch {
		batch = Batch
	}
	rows, err := s.Pool.Query(ctx, `SELECT id::text FROM printers ORDER BY id`)
	if err != nil {
		return out, err
	}
	printers, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return out, err
	}
	for _, printer := range printers {
		// kept are the ids of this printer's keys that this pass did not delete. Never nil:
		// pgx sends a nil slice as NULL, and "<> ALL(NULL)" leaves out every row.
		kept := []int64{}
		for s.now().Before(stop) {
			heartbeat(ctx, out)
			rows, err := s.Pool.Query(ctx, unused, printer, cutoff, now, secondsOf(video),
				lead.Seconds(), tail.Seconds(), batch, kept)
			if err != nil {
				return out, err
			}
			segs, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (segment, error) {
				var g segment
				return g, row.Scan(&g.id, &g.key, &g.bytes)
			})
			if err != nil {
				return out, err
			}
			if len(segs) == 0 {
				break
			}
			gone, bytes, failed, left, err := s.deleteSegments(ctx, segs)
			out.Objects += gone
			out.Bytes += bytes
			out.Failed += failed
			add(ctx, m.objects, gone)
			add(ctx, m.bytes, bytes)
			if err != nil && final(err) {
				// A refusal that a repeat would meet again, such as invalid_input for a key
				// under another prefix: the other printers' footage still goes.
				slog.WarnContext(ctx, "the recorder refused a camera footage batch; skipping the printer this pass",
					"printer", printer, "keys", len(segs), "error", err.Error())
				out.Failed += int64(len(segs))
				break
			}
			if err != nil {
				return out, err
			}
			if len(segs) < batch {
				break
			}
			kept = append(kept, left...)
		}
	}
	if out.Objects > 0 || out.Released > 0 || out.Failed > 0 {
		slog.InfoContext(ctx, "camera footage swept", "objects", out.Objects, "bytes", out.Bytes,
			"failed", out.Failed, "released_timelapses", out.Released)
	}
	return out, nil
}

// deleteSegments deletes the segments' objects, then the rows of those the recorder deleted.
// left are the ids of the segments it did not delete.
func (s *Sweep) deleteSegments(ctx context.Context, segs []segment) (gone, bytes, failed int64, left []int64, err error) {
	keys := make([]string, len(segs))
	byKey := make(map[string]segment, len(segs))
	for i, g := range segs {
		keys[i] = g.key
		byKey[g.key] = g
	}
	answer, err := s.Recorder.Delete(ctx, keys)
	if err != nil {
		return 0, 0, 0, nil, err
	}
	var ids []int64
	for _, key := range answer.Deleted {
		if g, ok := byKey[key]; ok {
			ids = append(ids, g.id)
			bytes += g.bytes
			delete(byKey, key)
		}
	}
	failed = int64(len(answer.Errors))
	for _, g := range byKey {
		left = append(left, g.id)
	}
	if len(ids) == 0 {
		return 0, 0, failed, left, nil
	}
	tag, err := s.Pool.Exec(ctx, `DELETE FROM camera_segments WHERE id = ANY($1::bigint[])`, ids)
	if err != nil {
		return 0, 0, failed, left, err
	}
	return tag.RowsAffected(), bytes, failed, left, nil
}
