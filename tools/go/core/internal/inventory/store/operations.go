package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.temporal.io/sdk/temporal"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/activity"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/problem"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/publish"
)

// The record of each inventory activity (R-K1-22, design §6.1a "Visibility"), as the
// agent's ai_operations is: a row in inventory_operations that Go alone writes, and the
// notice inventory_operation.changed on the bus after each change, from which Python's
// activity index writes the Activities tab's row.

const (
	// OperationChanged is the notice's kind (Python's InventoryOperationEvent).
	OperationChanged = "inventory_operation.changed"
	// staleAfter is how long a running row waits before a read asks Temporal about it.
	staleAfter = 60 * time.Second
	// lastErrorMax is the most characters of an attempt's error that the row keeps.
	lastErrorMax = 2000
	// requestRetention is how long crud_requests keeps the caller inventory's answers
	// (crud/idempotency.py RETENTION_BY_CALLER). Both tests read testdata/retention.json.
	requestRetention = 7 * 24 * time.Hour
	// operationRetention is how long a finished row stays. It is longer than
	// requestRetention: while the ledger keeps a key, a replay of the key and a read of
	// its operation still find the row. The API prunes crud_requests on a schedule, so a
	// key can stay a little past requestRetention. The extra day covers that.
	operationRetention = requestRetention + 24*time.Hour
	// pruneBatch is the most finished rows that one start deletes.
	pruneBatch = 1000
)

// Operation is one attempt of an activity: its id (the idempotency key), its name, what it
// acts on (item:<id>, lot:<id>, unit:<id>, item_kind:<id>, printer:<id>), the workflow that
// runs it (empty for a standalone activity), the attempt (from 1), and who it is by.
type Operation struct {
	ID, Kind, Subject, WorkflowID string
	Attempt                       int
	Actor                         Actor
}

type operationKey struct{}

// WithOperation is ctx with the operation id that Write ends (FinishOperation) in the
// write's own transaction.
func WithOperation(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, operationKey{}, id)
}

// OperationFrom is the operation id WithOperation put in ctx, and whether there is one.
func OperationFrom(ctx context.Context) (string, bool) {
	id, ok := ctx.Value(operationKey{}).(string)
	return id, ok
}

// StartOperation writes op as running, in a short transaction of its own, and sends the
// notice. A running row of the id and kind takes this attempt only when the row's attempt is
// an earlier one; its last_error stays. A start of the same or an earlier attempt (another
// activity that reuses the key while the first runs) leaves the row to the first, with its
// workflow_id (#8567). That also holds when the first run's workflow closed before it wrote
// the row's end: the row keeps that workflow, so a stale read asks Temporal about it and
// answers that run's end (failed when it closed without a result, else from its answer in
// crud_requests, failed with none), until the new run's write ends the row (#8575, #8628). A
// finished row is never opened again: a replay or a reuse of its key
// changes nothing and sends nothing. A running row of another kind (its key reused on
// another write, which runs as another activity) is left as it is, too. Before it writes,
// the start prunes the finished rows past the retention (pruneOperations), as the agent's
// insertOperation prunes ai_operations.
func StartOperation(ctx context.Context, pool *pgxpool.Pool, op Operation) error {
	var actor any
	if len(op.Actor) > 0 {
		actor = string(op.Actor)
	}
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if err := pruneOperations(ctx, tx, op.ID); err != nil {
			return err
		}
		// traceparent is the starting span's, kept from the first attempt (#9489): the
		// activity row's trace link (Python's ingest_inventory_operation_in).
		tag, err := tx.Exec(ctx, `INSERT INTO inventory_operations
			(id, kind, subject, status, workflow_id, attempt, actor, traceparent)
			VALUES ($1, $2, $3, 'running', NULLIF($4, ''), $5, $6::jsonb, $7)
			ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, subject = EXCLUDED.subject,
				status = 'running', workflow_id = EXCLUDED.workflow_id, attempt = EXCLUDED.attempt,
				actor = EXCLUDED.actor, updated_at = clock_timestamp(),
				traceparent = coalesce(inventory_operations.traceparent, EXCLUDED.traceparent)
			WHERE inventory_operations.status = 'running' AND inventory_operations.kind = EXCLUDED.kind
				AND inventory_operations.attempt < EXCLUDED.attempt`,
			op.ID, op.Kind, op.Subject, op.WorkflowID, op.Attempt, actor, activity.Traceparent(ctx))
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		return notifyOperation(ctx, tx, op.ID)
	})
}

// pruneOperations deletes at most pruneBatch rows that finished (succeeded or failed) more
// than operationRetention ago. It never deletes a running row. It never deletes the row of
// keep, the id that the start writes, so an old finished row of that id stays finished. No
// write changes a finished row, so its updated_at is its end, and the index
// inventory_operations_status finds the rows. The delete skips a row that another start
// deletes at the same time, and does not wait for it.
func pruneOperations(ctx context.Context, tx pgx.Tx, keep string) error {
	_, err := tx.Exec(ctx, `DELETE FROM inventory_operations WHERE id IN (
		SELECT id FROM inventory_operations
		WHERE status IN ('succeeded', 'failed')
			AND updated_at < now() - make_interval(secs => $1)
			AND finished_at < now() - make_interval(secs => $1)
			AND id <> $2
		LIMIT $3 FOR UPDATE SKIP LOCKED)`,
		operationRetention.Seconds(), keep, pruneBatch)
	return err
}

// FinishOperation ends the operation id with the answer a, in tx, the write's own
// transaction: succeeded, or failed with the problem when a.Status is 400 or more. So the
// row's end commits with the stock write, or not at all. The notice goes at the commit. An
// id with no running row (an activity started with no record, or a finished one) changes
// nothing and sends nothing.
func FinishOperation(ctx context.Context, tx pgx.Tx, id string, a Answer) error {
	status, problem := "succeeded", []byte(nil)
	if a.Status >= 400 {
		status, problem = "failed", a.Body
	}
	tag, err := tx.Exec(ctx, `UPDATE inventory_operations SET status = $2, problem = $3::jsonb,
		finished_at = clock_timestamp(), updated_at = clock_timestamp()
		WHERE id = $1 AND status = 'running'`,
		id, status, nullJSON(problem))
	if err != nil || tag.RowsAffected() == 0 {
		return err
	}
	return notifyOperation(ctx, tx, id)
}

// NoteError records that an attempt failed with an infrastructure error: the row stays
// running, Temporal retries the activity, and the row keeps the error and the attempt. An
// attempt older than the row's (one that timed out and failed while a later one runs)
// changes nothing (#8567), and so does an attempt of another workflow that reuses the key
// (#8575; see runOf).
func NoteError(ctx context.Context, pool *pgxpool.Pool, op Operation, cause error) error {
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE inventory_operations SET last_error = $2, attempt = $3,
			updated_at = clock_timestamp() WHERE id = $1 AND status = 'running'`+runOf,
			op.ID, lastError(cause), op.Attempt, op.WorkflowID)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		return notifyOperation(ctx, tx, op.ID)
	})
}

// RefusalError is the refusal r raised as an error that Temporal does not retry, for a step
// that refuses after its Write rolled back. Its details hold r's problem, which
// FailOperation records as the row's problem (#8498).
func RefusalError(r *problem.Refused) error {
	return temporal.NewNonRetryableApplicationError(r.Error(), r.Code, nil, r.Body())
}

// FailOperation ends the operation op as failed: its attempt failed with an error that
// Temporal does not retry, so no later attempt ends the row (#8256). The row keeps the
// error and the attempt. Its problem is the refusal's own when cause is a RefusalError
// (#8498), else the one ReadOperation answers for an activity that Temporal closed without
// a result: 500 inventory_activity_failed. As NoteError, it changes nothing for an older
// attempt or another workflow's run (#8575).
func FailOperation(ctx context.Context, pool *pgxpool.Pool, op Operation, cause error) error {
	text := lastError(cause)
	answer := refusalOf(cause)
	if answer == nil {
		answer = (&problem.Refused{Status: 500, Code: "inventory_activity_failed", Detail: text}).Body()
	}
	body, err := httpx.Marshal(answer)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE inventory_operations SET status = 'failed', problem = $2::jsonb,
			last_error = $5, attempt = $3, finished_at = clock_timestamp(), updated_at = clock_timestamp()
			WHERE id = $1 AND status = 'running'`+runOf, op.ID, string(body), op.Attempt, op.WorkflowID, text)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		return notifyOperation(ctx, tx, op.ID)
	})
}

// refusalOf is the problem a RefusalError carries in cause, or nil when cause is not one.
func refusalOf(cause error) map[string]any {
	var app *temporal.ApplicationError
	if !errors.As(cause, &app) || !app.HasDetails() {
		return nil
	}
	var body map[string]any
	if app.Details(&body) != nil {
		return nil
	}
	if code, _ := body["code"].(string); code == "" || code != app.Type() {
		return nil
	}
	return body
}

// runOf limits an end or a note to the row's own run: the row's attempt is this one or an
// earlier one ($3), and its workflow is this one ($4; empty for a standalone activity). Two
// standalone activities that reuse a key both have no workflow, so it does not tell them
// apart.
const runOf = ` AND attempt <= $3 AND workflow_id IS NOT DISTINCT FROM NULLIF($4, '')`

// lastError is cause's text, at most lastErrorMax characters.
func lastError(cause error) string {
	text := []rune(cause.Error())
	if len(text) > lastErrorMax {
		text = text[:lastErrorMax]
	}
	return string(text)
}

func notifyOperation(ctx context.Context, tx pgx.Tx, id string) error {
	return publish.Notify(ctx, tx, OperationChanged, map[string]any{"operation_id": id})
}

func nullJSON(raw []byte) any {
	if raw == nil {
		return nil
	}
	return string(raw)
}

// The states of an activity (or of the workflow that runs it) as Temporal tells them.
const (
	// Open is still running, or waiting for its next attempt.
	Open = "open"
	// Failed is closed without a result: failed, timed out, cancelled or terminated, or not
	// known to Temporal.
	Failed = "failed"
	// Completed is closed with a result.
	Completed = "completed"
)

// ActivityID is the Temporal id of a public write's standalone activity: its type
// (inventory.<Name>, the operation's kind) and the operation id, the scoped
// Idempotency-Key. Python's scadbuddy.inventory.core_client.activity_id starts the activity
// under it; testdata/activity_ids.json holds the cases both sides test.
func ActivityID(kind, operationID string) string {
	return kind + ":" + operationID
}

// Closure is what Temporal tells of an activity: its state, the last failure's message (for
// Failed) and the close time. Find also tells the activity's type (the operation's kind) and
// when it was scheduled.
type Closure struct {
	State, Detail, Kind string
	At, Scheduled       time.Time
}

// ErrTemporalUnavailable is a read of an operation with no row that could not ask Temporal.
// The activity may still run, so the read does not answer not found.
var ErrTemporalUnavailable = errors.New("store: Temporal could not be asked about the operation")

// Temporal tells the state of an inventory activity.
type Temporal interface {
	// Closed tells the state of an activity that its row says is running: the activity id
	// (ActivityID), or the workflow that runs it when workflowID is not empty.
	Closed(ctx context.Context, id, workflowID string) (Closure, error)
	// Find tells the state of the standalone activity of operationID, which has no row:
	// its kind is not known, so Find asks for the activity of each kind. It is false when
	// Temporal knows no activity of the id.
	Find(ctx context.Context, operationID string) (Closure, bool, error)
}

// ReadOperation is the operation id as Python's Operation, and whether there is one. A row
// running for more than staleAfter is checked with temporal (when not nil). An activity that
// Temporal closed without a result is answered as failed with inventory_activity_failed. One
// that completed is answered from its answer in crud_requests (succeeded with the result, or
// failed with the problem), since its record's end was not written; with no answer there, it
// is failed too. The read writes nothing; Temporal is the source, and no row is repaired. A
// Temporal out of reach leaves the row as it reads.
//
// An id with no row is asked of temporal too (when not nil), because the activity writes its
// row only when a worker starts it, and a write answers 202 before that when the worker is
// slow (#9259). An activity that Temporal has scheduled or started reads running; a closed one
// reads its end as a stale row does. An id that Temporal does not know is not found. A
// Temporal out of reach is ErrTemporalUnavailable, since the activity may still run.
func ReadOperation(ctx context.Context, q Querier, id string, temporal Temporal) (wire.Operation, bool, error) {
	var op wire.Operation
	var workflowID *string
	var problemBody, result []byte
	var stale bool
	var ledgerStatus *int
	err := q.QueryRow(ctx, `SELECT o.id, o.kind, o.subject, o.status, o.workflow_id, o.problem,
			o.created_at, o.finished_at,
			o.status = 'running' AND o.updated_at < now() - make_interval(secs => $2),
			r.status, r.body
		FROM inventory_operations o
		LEFT JOIN crud_requests r ON r.caller = $3 AND r.key = o.id
		WHERE o.id = $1`, id, staleAfter.Seconds(), Caller).
		Scan(&op.ID, &op.Kind, &op.Subject, &op.Status, &workflowID, &problemBody,
			&op.CreatedAt, &op.FinishedAt, &stale, &ledgerStatus, &result)
	if errors.Is(err, pgx.ErrNoRows) {
		if temporal == nil {
			return wire.Operation{}, false, nil
		}
		return readUnrecorded(ctx, q, id, temporal)
	}
	if err != nil {
		return wire.Operation{}, false, err
	}
	if op.Status == "succeeded" && result != nil {
		op.Result = result
	}
	if problemBody != nil {
		if op.Error, err = printRunError(problemBody); err != nil {
			return wire.Operation{}, false, err
		}
	}
	if !stale || temporal == nil {
		return op, true, nil
	}
	// A workflow's step is described by its workflow; a standalone activity by the id
	// Python started it under.
	asked := op.ID
	if deref(workflowID) == "" {
		asked = ActivityID(op.Kind, op.ID)
	}
	c, err := temporal.Closed(ctx, asked, deref(workflowID))
	if err != nil {
		slog.WarnContext(ctx, "could not ask Temporal about a running inventory activity",
			"operation_id", op.ID, "error", err.Error())
		return op, true, nil
	}
	if c.State == Open {
		return op, true, nil
	}
	return closedOperation(op, c, ledgerStatus, result)
}

// readUnrecorded is the operation id that has no row, as Temporal tells it (see ReadOperation).
func readUnrecorded(ctx context.Context, q Querier, id string, temporal Temporal) (wire.Operation, bool, error) {
	c, found, err := temporal.Find(ctx, id)
	if err != nil {
		slog.WarnContext(ctx, "could not ask Temporal about an inventory operation with no record",
			"operation_id", id, "error", err.Error())
		return wire.Operation{}, false, fmt.Errorf("%w: %w", ErrTemporalUnavailable, err)
	}
	if !found {
		return wire.Operation{}, false, nil
	}
	op := wire.Operation{ID: id, Kind: c.Kind, Status: "running", CreatedAt: c.Scheduled}
	if op.CreatedAt.IsZero() {
		op.CreatedAt = time.Now().UTC()
	}
	if c.State == Open {
		return op, true, nil
	}
	var ledgerStatus *int
	var result []byte
	err = q.QueryRow(ctx, `SELECT status, body FROM crud_requests WHERE caller = $1 AND key = $2`,
		Caller, id).Scan(&ledgerStatus, &result)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return wire.Operation{}, false, err
	}
	return closedOperation(op, c, ledgerStatus, result)
}

// closedOperation is op whose activity Temporal closed (c), with the answer in crud_requests
// (ledgerStatus and result; nil when there is none): succeeded with the result, failed with
// the problem, or failed with inventory_activity_failed.
func closedOperation(op wire.Operation, c Closure, ledgerStatus *int, result []byte) (wire.Operation, bool, error) {
	var err error
	if !c.At.IsZero() {
		op.FinishedAt = &c.At
	}
	switch {
	case c.State == Completed && ledgerStatus != nil && *ledgerStatus < 400:
		op.Status, op.Result = "succeeded", result
		return op, true, nil
	case c.State == Completed && ledgerStatus != nil:
		op.Status = "failed"
		op.Error, err = printRunError(result)
		return op, err == nil, err
	case c.State == Completed:
		c.Detail = "the activity completed with no answer in the ledger"
	}
	failed := &problem.Refused{Status: 500, Code: "inventory_activity_failed", Detail: c.Detail}
	body, err := httpx.Marshal(failed.Body())
	if err != nil {
		return wire.Operation{}, false, err
	}
	if op.Error, err = printRunError(body); err != nil {
		return wire.Operation{}, false, err
	}
	op.Status = "failed"
	return op, true, nil
}

// printRunError is a problem body as PrintRunError: type, status, title and detail, and
// every other member in extensions.
func printRunError(body []byte) (*wire.PrintRunError, error) {
	var members map[string]any
	if err := json.Unmarshal(body, &members); err != nil {
		return nil, err
	}
	e := &wire.PrintRunError{Type: "about:blank", Extensions: map[string]any{}}
	for k, v := range members {
		switch k {
		case "type":
			e.Type, _ = v.(string)
		case "status":
			n, _ := v.(float64)
			e.Status = int(n)
		case "title":
			e.Title, _ = v.(string)
		case "detail":
			e.Detail, _ = v.(string)
		default:
			e.Extensions[k] = v
		}
	}
	return e, nil
}
