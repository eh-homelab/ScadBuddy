package devices

// The retention of device calls (#8251). A device's upload is held in blob_refs as
// (device_call, <call id>). The sweep deletes a call that ended more than the retention ago,
// with its device_reads row (ON DELETE CASCADE) and its holds, in one transaction. The blob
// store's sweep then collects the bytes after its grace. A consumer of a read holds the bytes
// under its own row: a tag read as (tag_read, <id>), a code scan as (code_scan, <id>). Each
// takes a share lock on the device_reads row before it writes its hold, so the sweep's delete of
// the call waits for that transaction. No consumer row has a foreign key to device_reads, so the read row goes with its call.
//
// The sweep is one Temporal activity (RetentionActivity) in the workflow RetentionWorkflow,
// which a Temporal Schedule core keeps (EnsureRetentionSchedule) starts every RetentionEvery.

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"
)

const (
	// RetentionEnv sets how long a call's rows and holds stay after the call ended.
	RetentionEnv = "SCADBUDDY_DEVICE_CALL_RETENTION"
	// DefaultRetention is Retention, the event log's retention_seconds of a device event: 7 days.
	DefaultRetention = Retention * time.Second
	// minRetention keeps a read for a consumer that posts it a moment after the call ended.
	minRetention = time.Hour
	// retentionBatch is how many calls one transaction deletes.
	retentionBatch = 500
	// batchTries bounds the tries of one batch that lost a deadlock or a serialization race, or
	// waited batchLockWait for a lock.
	batchTries = 3
	// batchLockWait is a batch's lock_timeout: the longest its delete waits for a consumer's
	// FOR SHARE lock on a read. It is under the activity's heartbeat timeout, and each try
	// heartbeats before it starts.
	batchLockWait = 20 * time.Second
	// beatEvery is how often a batch heartbeats while its statement runs.
	beatEvery = 15 * time.Second
	// RetentionMigration is the migration that adds filament_tag_reads.device_blob_key and
	// lets the keep trigger fill it. Until the API has applied it, the sweep deletes nothing
	// and a tag read writes no device_blob_key, so a core that starts first still serves.
	RetentionMigration = "20261128T2057Z_device_call_retention"

	// RetentionActivity is the sweep's activity.
	RetentionActivity = "devices.sweep_retention"
	// RetentionWorkflow is the workflow that the Schedule starts.
	RetentionWorkflow = "DeviceRetention"
	// RetentionEvery is the Schedule's interval.
	RetentionEvery = time.Hour
)

// RetentionFromEnv is RetentionEnv's value, else DefaultRetention. A value that is not a Go
// duration of at least an hour is an error, which stops the start.
func RetentionFromEnv(lookupEnv func(string) (string, bool)) (time.Duration, error) {
	raw, ok := lookupEnv(RetentionEnv)
	if !ok || strings.TrimSpace(raw) == "" {
		return DefaultRetention, nil
	}
	d, err := time.ParseDuration(strings.TrimSpace(raw))
	if err != nil || d < minRetention {
		return 0, fmt.Errorf("%s must be a Go duration of at least 1h (the default is 168h), not %q", RetentionEnv, raw)
	}
	return d, nil
}

// CallRetention deletes the device calls older than Keep.
type CallRetention struct {
	Pool *pgxpool.Pool
	Keep time.Duration
	// Now is the clock; nil is time.Now.
	Now func() time.Time
	// Batch is how many calls one transaction deletes; 0 is retentionBatch.
	Batch int
}

// Swept is what one sweep deleted.
type Swept struct {
	Calls int64 `json:"calls"`
	Reads int64 `json:"reads"`
	Holds int64 `json:"holds"`
}

// A batch is three statements in one transaction, so its locks come in a set order.
//
// lockCalls picks at most $2 calls that ended before $1 (or are still open with a deadline
// before $1) and locks them. A call another transaction holds locked (one being ended now) is
// skipped: the next sweep takes it. Each half reads its own partial index (device_calls_ended,
// device_calls_open) oldest first; a row both halves lock but the last LIMIT drops stays locked
// only until the batch commits.
const lockCalls = `WITH ended AS (SELECT id FROM device_calls WHERE ended_at IS NOT NULL AND ended_at < $1
	ORDER BY ended_at LIMIT $2 FOR UPDATE SKIP LOCKED),
lost AS (SELECT id FROM device_calls WHERE outcome IS NULL AND deadline < $1
	ORDER BY deadline LIMIT $2 FOR UPDATE SKIP LOCKED)
SELECT coalesce(array_agg(id::text), '{}') FROM
	(SELECT id FROM ended UNION SELECT id FROM lost LIMIT $2) old`

// lockReads then locks those calls' reads, in full, before the sweep writes a hold or a tag
// read: a consumer takes FOR SHARE on the read before it writes those rows, so both lock in the
// same order, and a consumer cannot deadlock with the sweep.
const lockReads = `SELECT id FROM device_reads WHERE call_id = ANY($1::text[]::uuid[]) FOR UPDATE`

// sweepBatch then deletes the calls $1, their reads and their holds. The reads CTE counts the
// reads on purpose: they go by the call's ON DELETE CASCADE, which no RETURNING can see. The
// kept CTE writes each tag read's hold of its device read's blob, as (tag_read, <tag read id>;
// the holder kind of internal/tagreads, which imports this package), in case the row has none:
// one written before the migration's insert triggers, which hold the blob of every tag read
// inserted since, from any writer. The named CTE fills such a row's empty device_blob_key,
// which the keep trigger allows once. A tag read that holds and names the blob already is not
// changed.
const sweepBatch = `WITH reads AS (SELECT count(*) AS n FROM device_reads WHERE call_id = ANY($1::text[]::uuid[])),
kept AS (INSERT INTO blob_refs (key, holder_kind, holder_id)
	SELECT r.blob_key, 'tag_read', t.id::text FROM filament_tag_reads t
	JOIN device_reads r ON r.id = t.device_read_id WHERE r.call_id = ANY($1::text[]::uuid[])
	ON CONFLICT DO NOTHING RETURNING 1),
named AS (UPDATE filament_tag_reads t SET device_blob_key = r.blob_key FROM device_reads r
	WHERE r.id = t.device_read_id AND r.call_id = ANY($1::text[]::uuid[]) AND t.device_blob_key IS NULL RETURNING 1),
holds AS (DELETE FROM blob_refs WHERE holder_kind = '` + Holder + `'
	AND holder_id = ANY($1::text[]) RETURNING 1),
calls AS (DELETE FROM device_calls WHERE id = ANY($1::text[]::uuid[]) RETURNING 1)
SELECT (SELECT count(*) FROM calls), (SELECT n FROM reads), (SELECT count(*) FROM holds)`

// Sweep deletes every call older than the retention, a batch per transaction, until a batch
// is not full. Each committed batch stands, so a sweep that fails part way and runs again
// deletes only what is left.
func (r *CallRetention) Sweep(ctx context.Context) (Swept, error) {
	now := time.Now
	if r.Now != nil {
		now = r.Now
	}
	batch := r.Batch
	if batch <= 0 {
		batch = retentionBatch
	}
	cutoff := now().UTC().Add(-r.Keep)
	var total Swept
	applied, err := MigrationApplied(ctx, r.Pool, RetentionMigration)
	if err != nil {
		return total, err
	}
	if !applied {
		slog.WarnContext(ctx, "the device retention waits for the API's migration", "migration", RetentionMigration)
		return total, nil
	}
	for {
		got, err := r.batch(ctx, cutoff, batch, total)
		if err != nil {
			return total, err
		}
		total.Calls += got.Calls
		total.Reads += got.Reads
		total.Holds += got.Holds
		heartbeat(ctx, total)
		if got.Calls < int64(batch) {
			return total, nil
		}
	}
}

// Querier is what MigrationApplied reads with: a pool or a transaction.
type Querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// MigrationApplied says whether the API's ledger, scadbuddy_migrations, lists the migration id.
func MigrationApplied(ctx context.Context, q Querier, id string) (bool, error) {
	var applied bool
	err := q.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM scadbuddy_migrations WHERE id = $1)", id).Scan(&applied)
	return applied, err
}

// heartbeat records the sweep's progress when it runs as the activity.
func heartbeat(ctx context.Context, total Swept) {
	if activity.IsActivity(ctx) {
		activity.RecordHeartbeat(ctx, total)
	}
}

// beating heartbeats with total every beatEvery until stop is called, so a long statement does
// not pass the activity's heartbeat timeout and start a second attempt beside it.
func beating(ctx context.Context, total Swept) (stop func()) {
	if !activity.IsActivity(ctx) {
		return func() {}
	}
	done := make(chan struct{})
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		tick := time.NewTicker(beatEvery)
		defer tick.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-tick.C:
				heartbeat(ctx, total)
			}
		}
	}()
	return func() {
		close(done)
		<-ended
	}
}

// batch deletes one batch. Each try heartbeats with total, the sweep's progress so far, before
// it starts and while it runs, and waits at most batchLockWait for a lock: a try that loses a
// deadlock or a serialization race, or times out on a lock (55P03), is tried again.
func (r *CallRetention) batch(ctx context.Context, cutoff time.Time, size int, total Swept) (Swept, error) {
	var got Swept
	var err error
	stop := beating(ctx, total)
	defer stop()
	for range batchTries {
		heartbeat(ctx, total)
		err = pgx.BeginFunc(ctx, r.Pool, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, fmt.Sprintf("SET LOCAL lock_timeout = %d", batchLockWait.Milliseconds())); err != nil {
				return err
			}
			got = Swept{}
			var ids []string
			if err := tx.QueryRow(ctx, lockCalls, cutoff, size).Scan(&ids); err != nil || len(ids) == 0 {
				return err
			}
			if _, err := tx.Exec(ctx, lockReads, ids); err != nil {
				return err
			}
			return tx.QueryRow(ctx, sweepBatch, ids).Scan(&got.Calls, &got.Reads, &got.Holds)
		})
		var pg *pgconn.PgError
		if errors.As(err, &pg) && (pg.Code == "40P01" || pg.Code == "40001" || pg.Code == "55P03") {
			continue
		}
		return got, err
	}
	return got, err
}

// Activity is the sweep as the Temporal activity RetentionActivity.
func (r *CallRetention) Activity(ctx context.Context) (Swept, error) {
	got, err := r.Sweep(ctx)
	if err != nil {
		if cause := ctx.Err(); cause != nil {
			// A large backlog can outlast one attempt (its deadline), or the attempt can be
			// cancelled (a lost heartbeat, a drain); its committed batches stand, and the next
			// attempt goes on from there.
			slog.WarnContext(ctx, "a device retention attempt ended before it was done; the next attempt goes on",
				"cause", cause.Error(), "calls", got.Calls, "reads", got.Reads, "holds", got.Holds)
		}
		return got, err
	}
	if got.Calls > 0 {
		slog.InfoContext(ctx, "device calls past their retention deleted",
			"calls", got.Calls, "reads", got.Reads, "holds", got.Holds)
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
			InitialInterval:    10 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    2 * time.Minute,
			MaximumAttempts:    4,
		},
	})
	var got Swept
	err := workflow.ExecuteActivity(ctx, RetentionActivity).Get(ctx, &got)
	return got, err
}

// retentionTimeout bounds a run: 4 attempts of 10 minutes and their backoff are under it.
const retentionTimeout = 50 * time.Minute

// RetentionScheduleID is the Schedule's id for queue: one per queue, so a test's queue never
// moves another's.
func RetentionScheduleID(queue string) string { return "scadbuddy-device-retention-" + queue }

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

// EnsureRetentionSchedule makes the Schedule, which also runs the sweep once now, or brings
// an existing one to this build's spec and action. An operator's pause stays.
func EnsureRetentionSchedule(ctx context.Context, c client.Client, queue string) error {
	spec, action, policy := retentionSchedule(queue)
	_, err := c.ScheduleClient().Create(ctx, client.ScheduleOptions{
		ID:                 RetentionScheduleID(queue),
		Spec:               spec,
		Action:             action,
		Overlap:            policy.Overlap,
		CatchupWindow:      policy.CatchupWindow,
		TriggerImmediately: true,
	})
	if !errors.Is(err, temporal.ErrScheduleAlreadyRunning) {
		return err
	}
	handle := c.ScheduleClient().GetHandle(ctx, RetentionScheduleID(queue))
	return handle.Update(ctx, client.ScheduleUpdateOptions{
		DoUpdate: func(in client.ScheduleUpdateInput) (*client.ScheduleUpdate, error) {
			s := in.Description.Schedule
			s.Spec, s.Action, s.Policy = &spec, action, &policy
			return &client.ScheduleUpdate{Schedule: &s}, nil
		},
	})
}

// KeepRetentionSchedule calls EnsureRetentionSchedule until it succeeds or ctx ends, each try
// bounded by wait and wait apart. A Temporal out of reach at the start does not stop core.
func KeepRetentionSchedule(ctx context.Context, c client.Client, queue string, wait time.Duration) {
	for {
		try, cancel := context.WithTimeout(ctx, wait)
		err := EnsureRetentionSchedule(try, c, queue)
		cancel()
		if err == nil {
			slog.InfoContext(ctx, "the device retention schedule is in place", "schedule", RetentionScheduleID(queue))
			return
		}
		slog.WarnContext(ctx, "the device retention schedule could not be made; trying again", "error", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

// Registry is what RegisterRetention needs of a Temporal worker.
type Registry interface {
	RegisterWorkflowWithOptions(any, workflow.RegisterOptions)
	RegisterActivityWithOptions(any, activity.RegisterOptions)
}

// RegisterRetention registers the workflow and its activity on w.
func RegisterRetention(w Registry, r *CallRetention) {
	w.RegisterWorkflowWithOptions(RetentionRun, workflow.RegisterOptions{Name: RetentionWorkflow})
	w.RegisterActivityWithOptions(r.Activity, activity.RegisterOptions{Name: RetentionActivity})
}
