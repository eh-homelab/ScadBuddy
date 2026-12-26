package fleet

// The retention of fleet uploads (#9617). fleetd uploads every session's transcripts and files
// (files.go), and they grow with every session on every machine: on 2026-12-02 they were about
// half of the blob store when it reached store_max_total_bytes. The sweep deletes whole ended
// sessions, oldest last activity first: a session whose last upload is older than the setting
// AgeSetting, then more until the fleet's bytes are at most the setting BytesSetting. 0 turns a
// limit off, and so does no value: by default nothing is deleted, however old or large (#11410).
// With both limits off a sweep deletes nothing at all. A session's last activity is its newest blob or upload state; a session that a
// machine reports live is never deleted, but its bytes count. Each sweep first ends the live
// rows no machine sent within LiveFor (EndStaleLive, stale.go), so a session that ended with
// no ended row sent holds no bytes for good (#9634), and archives the sessions that ended
// ArchiveAfter ago (ArchiveEnded, auto_archive.go).
//
// A session goes in this order, so a sweep cut short and run again finishes it:
//  1. a row of fleet_swept_sessions, written only while no machine reports the session live. fleetd
//     still has the session on its machine; it reads its machine's swept sessions
//     (SweptRoutes) and sends no file of an ended one again.
//  2. each of its blobs, by its readable key under fleet/sessions/<session>/: the object, then
//     its store_blobs row (blobstore.DeleteNamed). Before each blob a query checks that no
//     machine reports the session live. The check is not part of the delete (the object's
//     delete cannot join a transaction), so a session that turns live between the two loses
//     the one blob being deleted, and the next check stops the sweep. The activity heartbeats
//     after each blob, so a session of many chunks outlives no heartbeat timeout.
//  3. its fleet_session_files rows, and with them their chunks (ON DELETE CASCADE), in one
//     statement that deletes them only while no machine reports the session live.
//
// A session that turns live during steps 2 and 3 stops there: what is left of it stays, with its
// upload states, so an upload that commits meanwhile keeps its row. The row of
// fleet_swept_sessions adds the bytes each sweep deleted of the session.
//
// A session swept before and with no upload since is swept again at the next run while
// anything of it is left (a commit that was running at step 1), whatever its age, while a limit
// is on. A session with an upload since (it ran again) takes the limits as any other.
//
// The recordings of machines' shells (#11495, shell.go) take the same limits, together with the
// sessions: the oldest goes first, whichever it is, and a shell that runs is never deleted. A
// shell's delete marks its row, deletes its blobs, then the row, so the sweep also finishes, with
// any limits, a delete that a person began and that broke off. Each sweep first ends the shells
// whose recorder went unheard for shellLostAfter, as lost.
//
// The sweep is one Temporal activity (RetentionActivity) in the workflow RetentionWorkflow, which
// a Temporal Schedule core keeps (EnsureRetentionSchedule) starts every RetentionEvery.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/temporalx"
)

const (
	// AgeSetting is the most days a session's uploads stay after its last activity; 0 keeps
	// them at any age, and so does no row or a JSON null.
	AgeSetting = "fleet_uploads_max_age_days"
	// BytesSetting is the most bytes the fleet's uploads take together; 0, no row and a JSON
	// null are no limit.
	BytesSetting = "fleet_uploads_max_total_bytes"

	// RetentionActivity is the sweep's activity.
	RetentionActivity = "fleet.sweep_uploads"
	// RetentionWorkflow is the workflow that the Schedule starts.
	RetentionWorkflow = "FleetUploadRetention"
	// RetentionEvery is the Schedule's interval.
	RetentionEvery = 30 * time.Minute
	// retentionBudget is how long one attempt deletes before it stops with what it did: the
	// next run goes on from there. It is under the activity's StartToCloseTimeout.
	retentionBudget = 8 * time.Minute
	// retentionBatch is how many sessions one read of their blob keys covers.
	retentionBatch = 100
	// retentionTimeout bounds a run: 2 attempts of 10 minutes and their backoff are under it,
	// and it is under RetentionEvery.
	retentionTimeout = 25 * time.Minute

	// sweptTableMigration adds fleet_swept_sessions. Until the API has applied it, the sweep
	// deletes nothing and SweptRoutes lists none.
	sweptTableMigration = "20261203T2312Z_fleet_swept_sessions"
)

// fleetKinds are the blob kinds of fleet uploads.
var fleetKinds = []string{blobstore.TranscriptKind, blobstore.FileKind}

// Limits are the two settings as the sweep reads them; 0 is a limit that is off.
type Limits struct {
	MaxAgeDays    int64 `json:"max_age_days"`
	MaxTotalBytes int64 `json:"max_total_bytes"`
}

// Off says whether both limits are off, so that uploads are kept forever.
func (l Limits) Off() bool { return l.MaxAgeDays <= 0 && l.MaxTotalBytes <= 0 }

// ReadLimits reads AgeSetting and BytesSetting now. A row that is not a whole number of at
// least 0 is logged and read as no limit: a bad value deletes nothing.
func ReadLimits(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}) (Limits, error) {
	l := Limits{}
	rows, err := q.Query(ctx, `SELECT name, value FROM settings WHERE name = ANY($1)`,
		[]string{AgeSetting, BytesSetting})
	if err != nil {
		return l, err
	}
	defer rows.Close()
	for rows.Next() {
		var (
			name string
			raw  []byte
		)
		if err := rows.Scan(&name, &raw); err != nil {
			return l, err
		}
		var v *int64
		if err := json.Unmarshal(raw, &v); err != nil || v != nil && *v < 0 {
			slog.WarnContext(ctx, "a fleet upload retention setting is not a whole number of at least 0; "+
				"no limit applies", "setting", name)
			continue
		}
		if v == nil {
			continue
		}
		switch name {
		case AgeSetting:
			l.MaxAgeDays = *v
		case BytesSetting:
			l.MaxTotalBytes = *v
		}
	}
	return l, rows.Err()
}

// Swept is what one sweep did.
type Swept struct {
	// Sessions and Bytes are the sessions it deleted and their blobs' bytes.
	Sessions int64 `json:"sessions"`
	Bytes    int64 `json:"bytes"`
	// Blobs is how many blobs it deleted.
	Blobs int64 `json:"blobs"`
	// FleetBytes is the fleet's bytes when it ended.
	FleetBytes int64 `json:"fleet_bytes"`
	// More is true when it stopped at its time budget with sessions still to delete.
	More bool `json:"more"`
	// EndedLive is how many live rows it ended for want of a send within LiveFor.
	EndedLive int64 `json:"ended_live"`
	// Archived is how many sessions it archived ArchiveAfter their end.
	Archived int64 `json:"archived"`
	// Shells is how many recorded shells it deleted; Bytes and Blobs count theirs too.
	Shells int64 `json:"shells"`
	// LostShells is how many running shells it ended for want of a send within shellLostAfter.
	LostShells int64 `json:"lost_shells"`
}

// Retention deletes the fleet uploads past the limits.
type Retention struct {
	Pool *pgxpool.Pool
	// Blobs deletes the sessions' blobs.
	Blobs interface {
		DeleteNamed(ctx context.Context, name string) (int64, bool, error)
	}
	// Meter records the sweep's metrics when not nil.
	Meter metric.MeterProvider
	// Now is the clock; nil is time.Now.
	Now func() time.Time
	// Budget is how long one sweep deletes; 0 is retentionBudget.
	Budget time.Duration
	// Heartbeat records the sweep's progress after each blob and each session; nil records
	// it as the activity's heartbeat when the sweep runs as one.
	Heartbeat func(ctx context.Context, progress Swept)

	metrics atomic.Pointer[retentionMetrics]
}

type retentionMetrics struct {
	sessions, shells, bytes metric.Int64Counter
	ended                   metric.Int64Counter
	fleet                   metric.Int64Gauge
}

func (r *Retention) instruments() *retentionMetrics {
	if m := r.metrics.Load(); m != nil {
		return m
	}
	m := &retentionMetrics{}
	if r.Meter != nil {
		meter := r.Meter.Meter("github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet")
		m.sessions, _ = meter.Int64Counter("scadbuddy.fleet.uploads.swept.sessions", metric.WithUnit("{session}"),
			metric.WithDescription("Ended fleet sessions whose uploads the retention sweep deleted."))
		m.shells, _ = meter.Int64Counter("scadbuddy.fleet.uploads.swept.shells", metric.WithUnit("{shell}"),
			metric.WithDescription("Ended shells whose recordings the retention sweep deleted."))
		m.ended = shellsEnded(meter)
		m.bytes, _ = meter.Int64Counter("scadbuddy.fleet.uploads.swept.bytes", metric.WithUnit("By"),
			metric.WithDescription("Bytes of fleet uploads the retention sweep deleted."))
		m.fleet, _ = meter.Int64Gauge("scadbuddy.fleet.uploads.bytes", metric.WithUnit("By"),
			metric.WithDescription("Bytes of fleet uploads (transcripts, session files and shells' recordings) when the last sweep ended."))
	}
	r.metrics.CompareAndSwap(nil, m)
	return r.metrics.Load()
}

// sweptSession is one session's uploads as the sweep reads them.
type sweptSession struct {
	id    string
	bytes int64
	last  time.Time
	live  bool
	// swept is true when a sweep started on it and nothing was uploaded since.
	swept bool
	// shell says id is a recorded shell's; swept is then true when its delete began.
	shell bool
}

// listShells is every recorded shell as listSessions gives the sessions. Its bytes are its
// blobs', with those a send or a merge cut short left behind.
const listShells = `SELECT s.id::text, coalesce((SELECT sum(b.size) FROM store_blobs b WHERE b.kind = $1
		AND starts_with(b.key, 'fleet/shells/' || s.id || '/')), 0)::bigint,
	coalesce(s.ended_at, s.seen_at, s.opened_at),
	s.deleted_at IS NULL AND s.ended_at IS NULL AND (s.started_at IS NOT NULL OR s.opened_at >= now() - $2::interval),
	s.deleted_at IS NOT NULL
FROM fleet_shells s`

// sweptShells reads listShells, after it ends the shells that went unheard for shellLostAfter.
// Before the API's migration there are none.
func (r *Retention) sweptShells(ctx context.Context) (all []sweptSession, lost int64, err error) {
	if ready, err := shellsReady(ctx, r.Pool); err != nil || !ready {
		return nil, 0, err
	}
	gone, err := queryAll(ctx, r.Pool, pgx.RowToStructByPos[struct{ ID, Machine string }], `UPDATE fleet_shells
		SET ended_at = seen_at, end_reason = 'lost' WHERE started_at IS NOT NULL AND ended_at IS NULL AND seen_at < now() - $1::interval
		RETURNING id::text, machine_id`, seconds(shellLostAfter))
	if err != nil {
		return nil, 0, err
	}
	for _, s := range gone {
		shellTold(ctx, r.Pool, s.ID, s.Machine, "ended")
	}
	all, err = queryAll(ctx, r.Pool, func(row pgx.CollectableRow) (sweptSession, error) {
		s := sweptSession{shell: true}
		return s, row.Scan(&s.id, &s.bytes, &s.last, &s.live, &s.swept)
	}, listShells, blobstore.ShellKind, seconds(shellStartWithin))
	return all, int64(len(gone)), err
}

// sweepShell deletes one shell unless it runs again: a recorder that comes back after its shell
// was ended as lost.
func (r *Retention) sweepShell(ctx context.Context, id string, beat func(bytes, blobs int64)) (bytes, blobs int64, deleted bool, err error) {
	var machine string
	err = r.Pool.QueryRow(ctx, `UPDATE fleet_shells SET deleted_at = coalesce(deleted_at, now()) WHERE id = $1
		AND (deleted_at IS NOT NULL OR ended_at IS NOT NULL OR started_at IS NULL) RETURNING machine_id`, id).Scan(&machine)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, 0, false, nil
	}
	if err != nil {
		return 0, 0, false, err
	}
	bytes, blobs, err = deleteShell(ctx, r.Pool, r.Blobs, id, beat)
	if err == nil {
		shellTold(ctx, r.Pool, id, machine, "deleted")
	}
	return bytes, blobs, err == nil, err
}

// listSessions is every session with an upload state or a fleet blob, oldest last activity
// first, with its blobs' bytes, whether a machine reports it live and whether a sweep started
// on it with no upload since.
const listSessions = `WITH b AS (
	SELECT split_part(key, '/', 3) AS session, sum(size)::bigint AS bytes, max(created_at) AS at
	FROM store_blobs WHERE kind = ANY($1) AND key LIKE 'fleet/sessions/%' GROUP BY 1),
f AS (SELECT session_id::text AS session, max(updated_at) AS at FROM fleet_session_files GROUP BY 1),
s AS (SELECT coalesce(b.session, f.session) AS session, coalesce(b.bytes, 0) AS bytes,
	greatest(b.at, f.at) AS at FROM b FULL JOIN f ON f.session = b.session)
SELECT s.session, s.bytes, s.at,
	EXISTS (SELECT 1 FROM fleet_session_hosts h WHERE h.session_id = s.session::uuid AND h.live),
	EXISTS (SELECT 1 FROM fleet_swept_sessions w WHERE w.session_id = s.session::uuid
		AND (s.at IS NULL OR s.at <= w.swept_at))
FROM s WHERE s.session ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
ORDER BY s.at, s.session`

// Sweep deletes the sessions past the limits, oldest last activity first, until both hold, its
// budget ends, or ctx ends. Each session it finished stays deleted when a later one fails.
func (r *Retention) Sweep(ctx context.Context) (Swept, error) {
	var out Swept
	now := time.Now
	if r.Now != nil {
		now = r.Now
	}
	budget := r.Budget
	if budget <= 0 {
		budget = retentionBudget
	}
	stop := now().Add(budget)
	heartbeat := r.Heartbeat
	if heartbeat == nil {
		heartbeat = func(ctx context.Context, progress Swept) {
			if activity.IsActivity(ctx) {
				activity.RecordHeartbeat(ctx, progress)
			}
		}
	}
	ended, err := EndStaleLive(ctx, r.Pool)
	if err != nil {
		return out, err
	}
	out.EndedLive = ended
	if ended > 0 {
		slog.InfoContext(ctx, "ended the live fleet session rows that no machine sent within LiveFor",
			"rows", ended, "live_for", LiveFor)
	}
	archived, asked, err := ArchiveEnded(ctx, r.Pool)
	if err != nil {
		return out, err
	}
	out.Archived = archived
	if archived > 0 {
		slog.InfoContext(ctx, "archived the fleet sessions that ended a while ago",
			"sessions", archived, "asked_for_files", asked, "after", ArchiveAfter)
	}
	ready, err := SweptTableReady(ctx, r.Pool)
	if err != nil || !ready {
		if err == nil {
			slog.WarnContext(ctx, "the fleet upload retention waits for the API's migration", "migration", sweptTableMigration)
		}
		return out, err
	}
	limits, err := ReadLimits(ctx, r.Pool)
	if err != nil {
		return out, err
	}
	rows, err := r.Pool.Query(ctx, listSessions, fleetKinds)
	if err != nil {
		return out, err
	}
	all, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (sweptSession, error) {
		var s sweptSession
		var at *time.Time
		err := row.Scan(&s.id, &s.bytes, &at, &s.live, &s.swept)
		if at != nil {
			s.last = *at
		}
		return s, err
	})
	if err != nil {
		return out, err
	}
	shells, lost, err := r.sweptShells(ctx)
	if err != nil {
		return out, err
	}
	out.LostShells = lost
	if lost > 0 {
		slog.InfoContext(ctx, "ended the shells whose recorder went unheard", "shells", lost, "for", shellLostAfter)
	}
	all = append(all, shells...)
	slices.SortStableFunc(all, func(a, b sweptSession) int {
		// One with no time comes last, as listSessions orders them.
		if a.last.IsZero() != b.last.IsZero() {
			return -a.last.Compare(b.last)
		}
		return a.last.Compare(b.last)
	})
	for _, s := range all {
		out.FleetBytes += s.bytes
	}
	if limits.Off() {
		// Only a shell's delete that a person began is still to finish.
		all = slices.DeleteFunc(all, func(s sweptSession) bool { return !s.shell || !s.swept })
	}
	cutoff := now().Add(-time.Duration(limits.MaxAgeDays) * 24 * time.Hour)
	var victims []sweptSession
	left := out.FleetBytes
	for _, s := range all {
		if s.live {
			continue
		}
		old := limits.MaxAgeDays > 0 && s.last.Before(cutoff)
		over := limits.MaxTotalBytes > 0 && left > limits.MaxTotalBytes
		if !old && !over && !s.swept {
			continue
		}
		victims = append(victims, s)
		left -= s.bytes
	}
	if limits.MaxTotalBytes > 0 && left > limits.MaxTotalBytes {
		slog.WarnContext(ctx, "the live fleet sessions and running shells alone hold more than the fleet upload limit",
			"setting", BytesSetting, "limit", limits.MaxTotalBytes, "bytes", left)
	}
	for start := 0; start < len(victims); start += retentionBatch {
		batch := victims[start:min(start+retentionBatch, len(victims))]
		keys, err := r.keysOf(ctx, batch)
		if err != nil {
			return out, err
		}
		for _, s := range batch {
			if now().After(stop) {
				out.More = true
				return out, nil
			}
			if err := ctx.Err(); err != nil {
				return out, err
			}
			beat := func(bytes, blobs int64) {
				so := out
				so.Bytes += bytes
				so.Blobs += blobs
				so.FleetBytes -= bytes
				heartbeat(ctx, so)
			}
			var (
				bytes, blobs int64
				deleted      bool
			)
			if s.shell {
				bytes, blobs, deleted, err = r.sweepShell(ctx, s.id, beat)
			} else {
				bytes, blobs, deleted, err = r.deleteSession(ctx, s.id, keys[s.id], beat)
			}
			if err != nil {
				return out, fmt.Errorf("sweeping the fleet session or shell %s: %w", s.id, err)
			}
			out.Blobs += blobs
			out.Bytes += bytes
			out.FleetBytes -= bytes
			switch {
			case deleted && s.shell:
				out.Shells++
			case deleted:
				out.Sessions++
			}
			heartbeat(ctx, out)
		}
	}
	return out, nil
}

// keysOf is the fleet blob keys of the sessions, by session.
func (r *Retention) keysOf(ctx context.Context, batch []sweptSession) (map[string][]string, error) {
	ids := make([]string, len(batch))
	for i, s := range batch {
		ids[i] = s.id
	}
	rows, err := r.Pool.Query(ctx, `SELECT split_part(key, '/', 3), key FROM store_blobs
		WHERE kind = ANY($1) AND key LIKE 'fleet/sessions/%' AND split_part(key, '/', 3) = ANY($2)
		ORDER BY key`, fleetKinds, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	keys := map[string][]string{}
	for rows.Next() {
		var id, key string
		if err := rows.Scan(&id, &key); err != nil {
			return nil, err
		}
		keys[id] = append(keys[id], key)
	}
	return keys, rows.Err()
}

// deleteSession deletes one session's uploads, in the order the package comment gives, and
// calls beat after each blob with what it deleted so far. deleted is false when a machine
// reports the session live, at the start or between two steps: what is left then stays.
func (r *Retention) deleteSession(ctx context.Context, id string, keys []string,
	beat func(bytes, blobs int64)) (bytes, blobs int64, deleted bool, err error) {
	tag, err := r.Pool.Exec(ctx, `INSERT INTO fleet_swept_sessions (session_id)
		SELECT $1::uuid WHERE NOT EXISTS (SELECT 1 FROM fleet_session_hosts WHERE session_id = $1::uuid AND live)
		ON CONFLICT (session_id) DO UPDATE SET swept_at = now()`, id)
	if err != nil || tag.RowsAffected() == 0 {
		return 0, 0, false, err
	}
	live := false
	for _, key := range keys {
		if err = r.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_session_hosts
			WHERE session_id = $1::uuid AND live)`, id).Scan(&live); err != nil || live {
			break
		}
		size, found, derr := r.Blobs.DeleteNamed(ctx, key)
		if derr != nil {
			err = derr
			break
		}
		if found {
			bytes += size
			blobs++
		}
		beat(bytes, blobs)
	}
	if err == nil && !live {
		err = r.Pool.QueryRow(ctx, `WITH l AS (SELECT EXISTS (SELECT 1 FROM fleet_session_hosts
			WHERE session_id = $1::uuid AND live) AS live),
		d AS (DELETE FROM fleet_session_files WHERE session_id = $1::uuid AND NOT (SELECT live FROM l))
		SELECT live FROM l`, id).Scan(&live)
	}
	if blobs > 0 && (live || err != nil) {
		// Its files' rows stay, so the search would still find what the deleted blobs said.
		if ferr := forgetTexts(ctx, r.Pool, id); ferr != nil && err == nil {
			err = ferr
		}
	}
	// fleet_swept_sessions.bytes is the bytes of the session's blobs that sweeps deleted,
	// summed over every sweep of it: this adds this sweep's, also when it stopped early.
	if bytes > 0 {
		if _, uerr := r.Pool.Exec(ctx, `UPDATE fleet_swept_sessions SET bytes = bytes + $2 WHERE session_id = $1::uuid`,
			id, bytes); uerr != nil && err == nil {
			err = uerr
		}
	}
	return bytes, blobs, err == nil && !live, err
}

// Activity is the sweep as the Temporal activity RetentionActivity.
func (r *Retention) Activity(ctx context.Context) (Swept, error) {
	got, err := r.Sweep(ctx)
	m := r.instruments()
	if m.sessions != nil {
		m.sessions.Add(ctx, got.Sessions)
		m.shells.Add(ctx, got.Shells)
		m.ended.Add(ctx, got.LostShells, metric.WithAttributes(attribute.String("outcome", "lost")))
		m.bytes.Add(ctx, got.Bytes)
	}
	if err != nil {
		slog.WarnContext(ctx, "a fleet upload retention attempt failed; what it deleted stays deleted",
			"error", err.Error(), "sessions", got.Sessions, "shells", got.Shells, "bytes", got.Bytes)
		return got, err
	}
	if m.fleet != nil {
		m.fleet.Record(ctx, got.FleetBytes)
	}
	if got.Sessions > 0 || got.Shells > 0 || got.More {
		slog.InfoContext(ctx, "fleet sessions and shells past the upload retention deleted", "sessions", got.Sessions, "shells", got.Shells,
			"bytes", got.Bytes, "blobs", got.Blobs, "fleet_bytes", got.FleetBytes, "more", got.More)
	}
	return got, nil
}

// RetentionRun is the workflow RetentionWorkflow: the sweep's one activity. Temporal tries a
// failed sweep again with a backoff; the next tick of the Schedule is the last retry.
func RetentionRun(ctx workflow.Context) (Swept, error) {
	ctx = workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		StartToCloseTimeout: 10 * time.Minute,
		HeartbeatTimeout:    time.Minute,
		RetryPolicy: &temporal.RetryPolicy{
			InitialInterval:    30 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    2 * time.Minute,
			MaximumAttempts:    2,
		},
	})
	var got Swept
	err := workflow.ExecuteActivity(ctx, RetentionActivity).Get(ctx, &got)
	return got, err
}

// RetentionScheduleID is the Schedule's id for queue: one per queue, so a test's queue never
// moves another's.
func RetentionScheduleID(queue string) string { return "scadbuddy-fleet-upload-retention-" + queue }

func retentionSchedule(queue string) (client.ScheduleSpec, *client.ScheduleWorkflowAction, client.SchedulePolicies) {
	return client.ScheduleSpec{Intervals: []client.ScheduleIntervalSpec{{Every: RetentionEvery}}},
		&client.ScheduleWorkflowAction{
			ID:                       RetentionScheduleID(queue),
			Workflow:                 RetentionWorkflow,
			TaskQueue:                queue,
			WorkflowExecutionTimeout: retentionTimeout,
		},
		client.SchedulePolicies{Overlap: enumspb.SCHEDULE_OVERLAP_POLICY_SKIP, CatchupWindow: RetentionEvery}
}

// EnsureRetentionSchedule makes the Schedule, which also runs the sweep once now, or brings an
// existing one to this build's spec and action. An operator's pause stays.
func EnsureRetentionSchedule(ctx context.Context, c client.Client, queue string) error {
	spec, action, policy := retentionSchedule(queue)
	return temporalx.EnsureSchedule(ctx, c, RetentionScheduleID(queue), spec, action, policy)
}

// KeepRetentionSchedule calls EnsureRetentionSchedule until it succeeds or ctx ends, each try
// bounded by wait and wait apart.
func KeepRetentionSchedule(ctx context.Context, c client.Client, queue string, wait time.Duration) {
	temporalx.KeepSchedule(ctx, "fleet upload retention", RetentionScheduleID(queue), wait, func(ctx context.Context) error {
		return EnsureRetentionSchedule(ctx, c, queue)
	})
}

// RegisterRetention registers the workflow and its activity on w.
func RegisterRetention(w WorkerRegistry, r *Retention) {
	w.RegisterWorkflowWithOptions(RetentionRun, workflow.RegisterOptions{Name: RetentionWorkflow})
	w.RegisterActivityWithOptions(r.Activity, activity.RegisterOptions{Name: RetentionActivity})
}

// sweptReady is set once the API has applied sweptTableMigration.
var sweptReady atomic.Bool

// SweptTableReady says whether the API's ledger lists sweptTableMigration; once it does, it is
// not read again.
func SweptTableReady(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}) (bool, error) {
	return migrated(ctx, q, &sweptReady, sweptTableMigration)
}

// ForgetMigrations has the checks it names read the API's ledger again, for a test that takes one of
// their migrations out of it. A yes is kept for the whole process, so a test that calls it must
// not call t.Parallel().
func ForgetMigrations() {
	for _, ready := range []*atomic.Bool{&archiveAskReady, &remoteFoldersReady, &unsentReady} {
		ready.Store(false)
	}
}

// migrated says whether the API's ledger lists the migration id. ready keeps a yes, so the
// ledger is not read again after one.
func migrated(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, ready *atomic.Bool, id string) (bool, error) {
	if ready.Load() {
		return true, nil
	}
	var applied bool
	err := q.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM scadbuddy_migrations WHERE id = $1)", id).Scan(&applied)
	if applied {
		ready.Store(true)
	}
	return applied, err
}
