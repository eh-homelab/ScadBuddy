package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/trace"
	"go.temporal.io/sdk/temporal"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/problem"
)

// fakeTemporal answers a Describe as the test says, and counts the calls.
type fakeTemporal struct {
	closed    bool
	completed bool
	detail    string
	err       error
	calls     int
	asked     [2]string
	// found is what Find answers for an id with no row: nil when Temporal knows no
	// activity of it.
	found *Closure
}

func (f *fakeTemporal) Closed(_ context.Context, id, workflowID string) (Closure, error) {
	f.calls++
	f.asked = [2]string{id, workflowID}
	c := Closure{State: Open}
	switch {
	case f.completed:
		c.State = Completed
	case f.closed:
		c.State = Failed
	}
	c.Detail, c.At = f.detail, time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	return c, f.err
}

func (f *fakeTemporal) Find(_ context.Context, operationID string) (Closure, bool, error) {
	f.calls++
	f.asked = [2]string{operationID, ""}
	if f.err != nil || f.found == nil {
		return Closure{}, false, f.err
	}
	return *f.found, true, nil
}

func TestAnOperationStartsRunsAndSucceedsWithItsWrite(t *testing.T) {
	pool := setup(t)
	ctx := context.Background()
	op := Operation{ID: "browser::k1", Kind: "inventory.Test", Subject: "item:x", Attempt: 1, Actor: Actor(browser)}
	if err := StartOperation(ctx, pool, op); err != nil {
		t.Fatal(err)
	}
	got, found, err := ReadOperation(ctx, pool, op.ID, nil)
	if err != nil || !found {
		t.Fatal(found, err)
	}
	if got.Status != "running" || got.Kind != "inventory.Test" || got.Subject != "item:x" || got.Result != nil || got.FinishedAt != nil {
		t.Fatalf("%+v", got)
	}

	runs := 0
	if _, err := Write(WithOperation(ctx, op.ID), pool, req(op.ID, `{}`), insert(ctx, &runs)); err != nil {
		t.Fatal(err)
	}
	got, _, err = ReadOperation(ctx, pool, op.ID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got.Status != "succeeded" || got.FinishedAt == nil || got.Error != nil {
		t.Fatalf("%+v", got)
	}
	var result map[string]any
	if err := json.Unmarshal(got.Result, &result); err != nil || result["n"] != 1.0 || result["word"] != "made" {
		t.Fatalf("result %s", got.Result)
	}
}

// TestAnOperationKeepsTheTraceOfItsFirstStart is #9489: the row keeps the starting span's
// traceparent, which Python's activity row reads; a later attempt in another trace leaves it.
func TestAnOperationKeepsTheTraceOfItsFirstStart(t *testing.T) {
	pool := setup(t)
	in := func(fill byte, sampled bool) context.Context {
		var config trace.SpanContextConfig
		for i := range config.TraceID {
			config.TraceID[i] = fill
		}
		for i := range config.SpanID {
			config.SpanID[i] = fill
		}
		if sampled {
			config.TraceFlags = trace.FlagsSampled
		}
		return trace.ContextWithSpanContext(context.Background(), trace.NewSpanContext(config))
	}
	op := Operation{ID: "traced", Kind: "inventory.Test", Attempt: 1, Actor: Actor(browser)}
	if err := StartOperation(in(0xab, true), pool, op); err != nil {
		t.Fatal(err)
	}
	op.Attempt = 2
	if err := StartOperation(in(0xcd, true), pool, op); err != nil {
		t.Fatal(err)
	}
	var attempt int
	var got *string
	if err := pool.QueryRow(context.Background(), `SELECT attempt, traceparent FROM inventory_operations
		WHERE id = 'traced'`).Scan(&attempt, &got); err != nil {
		t.Fatal(err)
	}
	want := "00-abababababababababababababababab-abababababababab-01"
	if attempt != 2 || got == nil || *got != want {
		t.Fatalf("attempt %d traceparent %v", attempt, got)
	}
	untraced := Operation{ID: "untraced", Kind: "inventory.Test", Attempt: 1, Actor: Actor(browser)}
	if err := StartOperation(in(0xef, false), pool, untraced); err != nil {
		t.Fatal(err)
	}
	if n := count(t, pool, `SELECT count(*) FROM inventory_operations WHERE id = 'untraced' AND traceparent IS NULL`); n != 1 {
		t.Fatalf("unsampled rows %d", n)
	}
}

func TestARefusedWriteFailsItsOperation(t *testing.T) {
	pool := setup(t)
	ctx := context.Background()
	op := Operation{ID: "k2", Kind: "inventory.Test", Attempt: 1, Actor: Actor(browser)}
	if err := StartOperation(ctx, pool, op); err != nil {
		t.Fatal(err)
	}
	_, err := Write(WithOperation(ctx, op.ID), pool, req(op.ID, `{}`), func(pgx.Tx) (int, any, error) {
		return 0, nil, &Refused{Status: 409, Code: "lot_empty", Detail: "no stock", Fields: map[string]any{"lot": "l1"}}
	})
	if err != nil {
		t.Fatal(err)
	}
	got, _, err := ReadOperation(ctx, pool, op.ID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got.Status != "failed" || got.Error == nil || got.Result != nil {
		t.Fatalf("%+v", got)
	}
	e := got.Error
	if e.Type != "https://scadbuddy.dev/problems/inventory/lot_empty" || e.Status != 409 || e.Title != "Conflict" ||
		e.Detail != "no stock" || e.Extensions["code"] != "lot_empty" || e.Extensions["lot"] != "l1" {
		t.Fatalf("%+v", e)
	}
	if _, ok := e.Extensions["type"]; ok {
		t.Fatalf("the type is in the extensions: %+v", e)
	}
}

func TestAnUnknownOperationIsNotFound(t *testing.T) {
	pool := setup(t)
	if _, found, err := ReadOperation(context.Background(), pool, "nope", nil); found || err != nil {
		t.Fatal(found, err)
	}
}

// An activity that Temporal knows but that has not written its row yet (its worker has not
// started it) is followed from Temporal (#9259).
func TestAnOperationWithNoRowReadsTemporal(t *testing.T) {
	pool := setup(t)
	ctx := context.Background()
	scheduled := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)

	// Scheduled or started: running.
	open := &fakeTemporal{found: &Closure{State: Open, Kind: "inventory.InvoiceCreate", Scheduled: scheduled}}
	got, found, err := ReadOperation(ctx, pool, "browser::slow", open)
	if err != nil || !found {
		t.Fatal(found, err)
	}
	if open.asked[0] != "browser::slow" {
		t.Fatalf("asked %v", open.asked)
	}
	if got.ID != "browser::slow" || got.Status != "running" || got.Kind != "inventory.InvoiceCreate" ||
		!got.CreatedAt.Equal(scheduled) || got.FinishedAt != nil || got.Error != nil || got.Result != nil {
		t.Fatalf("%+v", got)
	}

	// Not known to Temporal: not found.
	if _, found, err := ReadOperation(ctx, pool, "browser::slow", &fakeTemporal{}); found || err != nil {
		t.Fatal(found, err)
	}

	// No Temporal to ask: not found.
	if _, found, err := ReadOperation(ctx, pool, "browser::slow", nil); found || err != nil {
		t.Fatal(found, err)
	}

	// Temporal out of reach: ErrTemporalUnavailable, with the cause, and not found.
	cause := errors.New("unavailable")
	down := &fakeTemporal{err: cause}
	_, found, err = ReadOperation(ctx, pool, "browser::slow", down)
	if found || !errors.Is(err, ErrTemporalUnavailable) || !errors.Is(err, cause) || down.calls != 1 {
		t.Fatal(found, err, down.calls)
	}

	// Closed without a result: failed.
	at := scheduled.Add(time.Minute)
	failed := &fakeTemporal{found: &Closure{State: Failed, Kind: "inventory.Take", Detail: "activity timed out", At: at}}
	got, found, err = ReadOperation(ctx, pool, "browser::lost", failed)
	if err != nil || !found || got.Status != "failed" || got.Error == nil ||
		got.Error.Extensions["code"] != "inventory_activity_failed" || got.Error.Detail != "activity timed out" ||
		got.FinishedAt == nil || !got.FinishedAt.Equal(at) {
		t.Fatalf("%+v %v %v", got, found, err)
	}

	// Completed: the answer in the ledger.
	completed := &fakeTemporal{found: &Closure{State: Completed, Kind: "inventory.Test", At: at}}
	runs := 0
	if _, err := Write(ctx, pool, req("browser::done", `{}`), insert(ctx, &runs)); err != nil {
		t.Fatal(err)
	}
	got, found, err = ReadOperation(ctx, pool, "browser::done", completed)
	if err != nil || !found || got.Status != "succeeded" || got.Result == nil || got.Error != nil {
		t.Fatalf("%+v %v %v", got, found, err)
	}
	if _, err := Write(ctx, pool, req("browser::refused", `{}`), func(pgx.Tx) (int, any, error) {
		return 0, nil, &Refused{Status: 409, Code: "lot_empty", Detail: "no stock"}
	}); err != nil {
		t.Fatal(err)
	}
	got, _, err = ReadOperation(ctx, pool, "browser::refused", completed)
	if err != nil || got.Status != "failed" || got.Error == nil || got.Error.Extensions["code"] != "lot_empty" {
		t.Fatalf("%+v %v", got, err)
	}
	got, _, err = ReadOperation(ctx, pool, "browser::nothing", completed)
	if err != nil || got.Status != "failed" || got.Error.Extensions["code"] != "inventory_activity_failed" {
		t.Fatalf("%+v %v", got, err)
	}

	// The read writes nothing.
	if n := count(t, pool, `SELECT count(*) FROM inventory_operations`); n != 0 {
		t.Fatalf("%d rows", n)
	}
}

// #8498: a refusal raised as an error Temporal does not retry ends the row with the
// refusal's own problem, not 500 inventory_activity_failed.
func TestARefusalErrorEndsTheRowWithItsOwnProblem(t *testing.T) {
	pool := setup(t)
	ctx := context.Background()
	op := Operation{ID: "k3r", Kind: "inventory.Test", Attempt: 1, Actor: Actor(browser)}
	if err := StartOperation(ctx, pool, op); err != nil {
		t.Fatal(err)
	}
	refused := &problem.Refused{Status: 409, Code: "lot_empty", Detail: "the lot is empty"}
	if err := FailOperation(ctx, pool, op, fmt.Errorf("take: %w", RefusalError(refused))); err != nil {
		t.Fatal(err)
	}
	got, found, err := ReadOperation(ctx, pool, op.ID, nil)
	if err != nil || !found || got.Status != "failed" || got.Error == nil {
		t.Fatalf("%+v %v %v", got, found, err)
	}
	if got.Error.Status != 409 || got.Error.Type != problem.Base+"lot_empty" || got.Error.Detail != "the lot is empty" ||
		got.Error.Extensions["code"] != "lot_empty" {
		t.Fatalf("%+v", got.Error)
	}
}

func TestRefusalOfReadsOnlyARefusalError(t *testing.T) {
	refused := &problem.Refused{Status: 409, Code: "lot_empty", Detail: "the lot is empty"}
	if body := refusalOf(RefusalError(refused)); body == nil || body["status"] != 409 || body["code"] != "lot_empty" {
		t.Fatalf("%v", body)
	}
	for _, cause := range []error{
		errors.New("connection refused"),
		temporal.NewNonRetryableApplicationError("bad key", "bad_key", nil),
		temporal.NewNonRetryableApplicationError("other", "bad_key", nil, map[string]any{"code": "lot_empty"}),
	} {
		if body := refusalOf(cause); body != nil {
			t.Fatalf("%v: %v", cause, body)
		}
	}
}

func TestNoteErrorKeepsTheOperationRunning(t *testing.T) {
	pool := setup(t)
	ctx := context.Background()
	op := Operation{ID: "k3", Kind: "inventory.Test", Attempt: 1, Actor: Actor(browser)}
	if err := StartOperation(ctx, pool, op); err != nil {
		t.Fatal(err)
	}
	if err := NoteError(ctx, pool, op, errors.New("connection refused")); err != nil {
		t.Fatal(err)
	}
	// A standalone activity has no workflow: its row's workflow_id is NULL, and its own note
	// still matches it (runOf, #8628, #8643).
	var status, lastError string
	var attempt int
	var workflowID *string
	if err := pool.QueryRow(ctx, `SELECT status, attempt, last_error, workflow_id FROM inventory_operations WHERE id = $1`, op.ID).
		Scan(&status, &attempt, &lastError, &workflowID); err != nil {
		t.Fatal(err)
	}
	if status != "running" || attempt != 1 || lastError != "connection refused" || workflowID != nil {
		t.Fatal(status, attempt, lastError, workflowID)
	}
	op.Attempt = 2
	if err := StartOperation(ctx, pool, op); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT status, attempt FROM inventory_operations WHERE id = $1`, op.ID).
		Scan(&status, &attempt); err != nil {
		t.Fatal(err)
	}
	if status != "running" || attempt != 2 {
		t.Fatal(status, attempt)
	}
	// And its own failure ends it.
	if err := FailOperation(ctx, pool, op, errors.New("final")); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT status, last_error FROM inventory_operations WHERE id = $1`, op.ID).
		Scan(&status, &lastError); err != nil {
		t.Fatal(err)
	}
	if status != "failed" || lastError != "final" {
		t.Fatal(status, lastError)
	}
}

func TestAStaleRunningRowReadsTemporal(t *testing.T) {
	pool := setup(t)
	ctx := context.Background()
	op := Operation{ID: "k4", Kind: "inventory.Take", WorkflowID: "order_item:oi1:parts:1", Attempt: 1, Actor: Actor(browser)}
	if err := StartOperation(ctx, pool, op); err != nil {
		t.Fatal(err)
	}

	// A fresh running row is answered as it is: Temporal is not asked.
	temporal := &fakeTemporal{closed: true, detail: "activity timed out"}
	got, _, err := ReadOperation(ctx, pool, op.ID, temporal)
	if err != nil || got.Status != "running" || temporal.calls != 0 {
		t.Fatalf("%+v %v %d", got, err, temporal.calls)
	}

	if _, err := pool.Exec(ctx, `UPDATE inventory_operations SET updated_at = now() - interval '61 seconds'`); err != nil {
		t.Fatal(err)
	}
	got, _, err = ReadOperation(ctx, pool, op.ID, temporal)
	if err != nil {
		t.Fatal(err)
	}
	if temporal.asked != [2]string{"k4", "order_item:oi1:parts:1"} {
		t.Fatalf("asked %v", temporal.asked)
	}
	if got.Status != "failed" || got.Error == nil || got.Error.Extensions["code"] != "inventory_activity_failed" ||
		got.Error.Detail != "activity timed out" || got.FinishedAt == nil {
		t.Fatalf("%+v %+v", got, got.Error)
	}
	// The read writes nothing.
	if n := count(t, pool, `SELECT count(*) FROM inventory_operations WHERE status = 'running'`); n != 1 {
		t.Fatalf("%d running", n)
	}

	// An activity still open, or a Temporal out of reach, leaves the row running.
	for _, f := range []*fakeTemporal{{closed: false}, {err: errors.New("unavailable")}} {
		got, _, err = ReadOperation(ctx, pool, op.ID, f)
		if err != nil || got.Status != "running" || got.Error != nil {
			t.Fatalf("%+v %v", got, err)
		}
	}
}

func TestTheOperationReadsAsPythonsOperation(t *testing.T) {
	pool := setup(t)
	ctx := context.Background()
	op := Operation{ID: "k5", Kind: "inventory.Test", Subject: "lot:l", Attempt: 1, Actor: Actor(browser)}
	if err := StartOperation(ctx, pool, op); err != nil {
		t.Fatal(err)
	}
	got, _, err := ReadOperation(ctx, pool, op.ID, nil)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"id", "kind", "subject", "status", "result", "error", "created_at", "finished_at"} {
		if _, ok := fields[k]; !ok {
			t.Fatalf("no %s in %s", k, raw)
		}
	}
	if len(fields) != 8 {
		t.Fatalf("%s", raw)
	}
}

func TestTheShopCurrencyIsTheSettingOrTheFallback(t *testing.T) {
	pool := setup(t)
	ctx := context.Background()
	for _, c := range []struct{ row, want string }{
		{"", "USD"},
		{`null`, "USD"},
		{`"EUR"`, "EUR"},
	} {
		if _, err := pool.Exec(ctx, `DELETE FROM settings WHERE name = 'orders_currency'`); err != nil {
			t.Fatal(err)
		}
		if c.row != "" {
			if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ('orders_currency', $1::jsonb)`, c.row); err != nil {
				t.Fatal(err)
			}
		}
		got, err := ShopCurrency(ctx, pool, "USD")
		if err != nil || got != c.want {
			t.Fatalf("%s: %q %v", c.row, got, err)
		}
	}
}

func TestACompletedActivityWhoseRowRunsReadsItsLedger(t *testing.T) {
	pool := setup(t)
	ctx := context.Background()
	stale := func(id string) {
		t.Helper()
		if err := StartOperation(ctx, pool, Operation{ID: id, Kind: "inventory.Test", Attempt: 1, Actor: Actor(browser)}); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE inventory_operations SET updated_at = now() - interval '2 minutes' WHERE id = $1`, id); err != nil {
			t.Fatal(err)
		}
	}
	completed := &fakeTemporal{completed: true}
	// The write committed with no record of its end (a record that failed to start).
	runs := 0
	stale("done")
	if _, err := Write(ctx, pool, req("done", `{}`), insert(ctx, &runs)); err != nil {
		t.Fatal(err)
	}
	got, _, err := ReadOperation(ctx, pool, "done", completed)
	if err != nil || got.Status != "succeeded" || got.Result == nil || got.Error != nil {
		t.Fatalf("%+v %v", got, err)
	}
	// A refusal in the ledger.
	stale("refused")
	if _, err := Write(ctx, pool, req("refused", `{}`), func(pgx.Tx) (int, any, error) {
		return 0, nil, &Refused{Status: 409, Code: "lot_empty", Detail: "no stock"}
	}); err != nil {
		t.Fatal(err)
	}
	got, _, err = ReadOperation(ctx, pool, "refused", completed)
	if err != nil || got.Status != "failed" || got.Error == nil || got.Error.Extensions["code"] != "lot_empty" || got.Result != nil {
		t.Fatalf("%+v %v", got, err)
	}
	// Nothing in the ledger.
	stale("lost")
	got, _, err = ReadOperation(ctx, pool, "lost", completed)
	if err != nil || got.Status != "failed" || got.Error.Extensions["code"] != "inventory_activity_failed" {
		t.Fatalf("%+v %v", got, err)
	}
}

// aged writes a row of id with the status, changed ago (and finished ago, unless running).
func aged(t *testing.T, pool *pgxpool.Pool, id, status, ago string) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), `INSERT INTO inventory_operations
		(id, kind, status, created_at, updated_at, finished_at)
		VALUES ($1, 'inventory.Test', $2::text, now() - $3::interval, now() - $3::interval,
			CASE WHEN $2::text = 'running' THEN NULL ELSE now() - $3::interval END)`,
		id, status, ago); err != nil {
		t.Fatal(err)
	}
}

func operationIDs(t *testing.T, pool *pgxpool.Pool) []string {
	t.Helper()
	rows, err := pool.Query(context.Background(), `SELECT id FROM inventory_operations ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	return ids
}

func TestAStartPrunesFinishedOperationsPastTheRetention(t *testing.T) {
	pool := setup(t)
	ctx := context.Background()
	aged(t, pool, "old-failed", "failed", "9 days")
	aged(t, pool, "old-running", "running", "30 days")
	aged(t, pool, "old-succeeded", "succeeded", "9 days")
	// Past the ledger's 7 days, but inside the retention: it stays.
	aged(t, pool, "ledger-gone", "succeeded", "7 days 12 hours")
	aged(t, pool, "recent", "succeeded", "1 hour")
	op := Operation{ID: "new", Kind: "inventory.Test", Attempt: 1, Actor: Actor(browser)}
	if err := StartOperation(ctx, pool, op); err != nil {
		t.Fatal(err)
	}
	got := operationIDs(t, pool)
	want := []string{"ledger-gone", "new", "old-running", "recent"}
	if len(got) != len(want) {
		t.Fatalf("rows %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("rows %v, want %v", got, want)
		}
	}
}

func TestAStartKeepsTheOldFinishedRowOfItsOwnKey(t *testing.T) {
	pool := setup(t)
	ctx := context.Background()
	aged(t, pool, "replayed", "succeeded", "9 days")
	op := Operation{ID: "replayed", Kind: "inventory.Test", Attempt: 1, Actor: Actor(browser)}
	if err := StartOperation(ctx, pool, op); err != nil {
		t.Fatal(err)
	}
	if n := count(t, pool, `SELECT count(*) FROM inventory_operations
		WHERE id = 'replayed' AND status = 'succeeded' AND finished_at < now() - interval '8 days'`); n != 1 {
		t.Fatalf("the replayed key's row changed: %d", n)
	}
}

// TestAFailedOperationReadsAsItsGoldenFile: a refused write's operation reads as
// testdata/operation_failed.json, which backend/tests/inventory/test_go_answers.py validates
// with Python's Operation model (#8569). The times are set, so the file stays the same.
func TestAFailedOperationReadsAsItsGoldenFile(t *testing.T) {
	pool := setup(t)
	ctx := context.Background()
	op := Operation{ID: "browser:op:golden", Kind: "inventory.Take", Subject: "lot:l1", Attempt: 1, Actor: Actor(browser)}
	if err := StartOperation(ctx, pool, op); err != nil {
		t.Fatal(err)
	}
	_, err := Write(WithOperation(ctx, op.ID), pool, req(op.ID, `{}`), func(pgx.Tx) (int, any, error) {
		return 0, nil, &Refused{Status: 409, Code: "lot_empty", Detail: "no stock", Fields: map[string]any{"lot": "l1"}}
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE inventory_operations SET created_at = '2026-11-26T12:00:00Z',
		finished_at = '2026-11-26T12:00:00Z' WHERE id = $1`, op.ID); err != nil {
		t.Fatal(err)
	}
	got, _, err := ReadOperation(ctx, pool, op.ID, nil)
	if err != nil {
		t.Fatal(err)
	}
	got.CreatedAt = got.CreatedAt.UTC()
	if got.FinishedAt != nil {
		at := got.FinishedAt.UTC()
		got.FinishedAt = &at
	}
	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	file, err := os.ReadFile("testdata/operation_failed.json")
	if err != nil {
		t.Fatal(err)
	}
	var have, want any
	if err := json.Unmarshal(raw, &have); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(file, &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(have, want) {
		t.Fatalf("the read differs from testdata/operation_failed.json:\nread:\n%s\nfile:\n%s", raw, file)
	}
}

func TestAStaleAttemptLeavesTheRowToTheLaterOne(t *testing.T) {
	pool := setup(t)
	ctx := context.Background()
	op := Operation{ID: "k-stale", Kind: "inventory.Test", Attempt: 1, Actor: Actor(browser)}
	if err := StartOperation(ctx, pool, op); err != nil {
		t.Fatal(err)
	}
	op.Attempt = 2
	if err := StartOperation(ctx, pool, op); err != nil {
		t.Fatal(err)
	}
	// Attempt 1 timed out and fails while attempt 2 runs.
	stale := op
	stale.Attempt = 1
	if err := NoteError(ctx, pool, stale, errors.New("late")); err != nil {
		t.Fatal(err)
	}
	if err := FailOperation(ctx, pool, stale, errors.New("late and final")); err != nil {
		t.Fatal(err)
	}
	var status string
	var attempt int
	var lastError *string
	if err := pool.QueryRow(ctx, `SELECT status, attempt, last_error FROM inventory_operations WHERE id = $1`, op.ID).
		Scan(&status, &attempt, &lastError); err != nil {
		t.Fatal(err)
	}
	if status != "running" || attempt != 2 || lastError != nil {
		t.Fatal(status, attempt, lastError)
	}
}

func TestAReusedKeyLeavesTheRowToTheFirstRun(t *testing.T) {
	pool := setup(t)
	ctx := context.Background()
	first := Operation{ID: "k-reused", Kind: "inventory.Test", Attempt: 1, WorkflowID: "wf-first", Actor: Actor(browser)}
	if err := StartOperation(ctx, pool, first); err != nil {
		t.Fatal(err)
	}
	second := first
	second.WorkflowID = "wf-second"
	if err := StartOperation(ctx, pool, second); err != nil {
		t.Fatal(err)
	}
	// The second run's error and failure are not the first run's (#8575).
	if err := NoteError(ctx, pool, second, errors.New("second's error")); err != nil {
		t.Fatal(err)
	}
	if err := FailOperation(ctx, pool, second, errors.New("second's failure")); err != nil {
		t.Fatal(err)
	}
	var workflowID, status string
	var lastError *string
	if err := pool.QueryRow(ctx, `SELECT workflow_id, status, last_error FROM inventory_operations WHERE id = $1`, first.ID).
		Scan(&workflowID, &status, &lastError); err != nil {
		t.Fatal(err)
	}
	if workflowID != "wf-first" || status != "running" || lastError != nil {
		t.Fatalf("workflow_id %q, status %q, last_error %v; want wf-first, running, none", workflowID, status, lastError)
	}
	// The first run's own failure ends the row.
	if err := FailOperation(ctx, pool, first, errors.New("first's failure")); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT status FROM inventory_operations WHERE id = $1`, first.ID).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "failed" {
		t.Fatalf("status %q, want failed", status)
	}
}
