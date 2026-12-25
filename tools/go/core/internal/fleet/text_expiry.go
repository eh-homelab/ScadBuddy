package fleet

// The strict bound on an expired send's text or spawn's prompt and an expired capture's pane text (#9527, #9904). clearExpiredTexts runs on each spawn,
// send or capture, each list, each fleetd rescan poll and each Fleet page read, so with no fleetd running
// and no one on the Fleet page a text would stay. The activity TextExpiryActivity runs the same
// clearing in the workflow TextExpiryWorkflow, which a Temporal Schedule core keeps
// (EnsureTextExpirySchedule) starts every TextExpiryEvery. A send's text or a spawn's prompt expires
// commandMaxAge after it was asked, so it stays at most TextExpiryEvery past that, plus one
// run's time.

import (
	"context"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/temporalx"
)

const (
	// TextExpiryActivity is the clearing's activity.
	TextExpiryActivity = "fleet.clear_expired_texts"
	// TextExpiryWorkflow is the workflow that the Schedule starts.
	TextExpiryWorkflow = "FleetTextExpiry"
	// TextExpiryEvery is the Schedule's interval.
	TextExpiryEvery = 5 * time.Minute
	// textExpiryTimeout bounds a run: 4 attempts of 30 seconds and their backoff are under it,
	// and it is under TextExpiryEvery.
	textExpiryTimeout = 4 * time.Minute
)

// TextExpiry clears the text of every expired send and deletes every expired capture (#9904).
type TextExpiry struct {
	Pool *pgxpool.Pool
}

// Activity is the clearing as the Temporal activity TextExpiryActivity. It also closes the
// continue records their runs left running (CloseStaleContinues) and clears the prompt of each
// assistant's start that ended (clearStartPrompts), after the clearing; a failure of either is logged and does not fail the activity, so it never holds a text back. It answers
// how many rows it changed: the sends whose text it cleared and the captures it deleted.
func (e *TextExpiry) Activity(ctx context.Context) (int64, error) {
	n, err := clearTexts(ctx, e.Pool)
	if err != nil {
		return 0, err
	}
	if n > 0 {
		slog.InfoContext(ctx, "expired tmux sends' texts cleared and captures deleted", "rows", n)
	}
	if _, err := clearStartPrompts(ctx, e.Pool); err != nil {
		slog.WarnContext(ctx, "the prompts of the starts that ended could not be cleared", "error", err)
	}
	if err := CloseStaleContinues(ctx, e.Pool); err != nil {
		slog.WarnContext(ctx, "the stuck continue records could not be closed", "error", err)
	}
	return n, nil
}

// TextExpiryRun is the workflow TextExpiryWorkflow: the clearing's one activity. Temporal tries
// a failed run again with a backoff; the next tick of the Schedule is the last retry.
func TextExpiryRun(ctx workflow.Context) (int64, error) {
	ctx = workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		StartToCloseTimeout: 30 * time.Second,
		RetryPolicy: &temporal.RetryPolicy{
			InitialInterval:    5 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    30 * time.Second,
			MaximumAttempts:    4,
		},
	})
	var n int64
	err := workflow.ExecuteActivity(ctx, TextExpiryActivity).Get(ctx, &n)
	return n, err
}

// TextExpiryScheduleID is the Schedule's id for queue: one per queue, so a test's queue never
// moves another's.
func TextExpiryScheduleID(queue string) string { return "scadbuddy-fleet-text-expiry-" + queue }

func textExpirySchedule(queue string) (client.ScheduleSpec, *client.ScheduleWorkflowAction, client.SchedulePolicies) {
	return client.ScheduleSpec{Intervals: []client.ScheduleIntervalSpec{{Every: TextExpiryEvery}}},
		&client.ScheduleWorkflowAction{
			ID:                       TextExpiryScheduleID(queue),
			Workflow:                 TextExpiryWorkflow,
			TaskQueue:                queue,
			WorkflowExecutionTimeout: textExpiryTimeout,
		},
		client.SchedulePolicies{Overlap: enumspb.SCHEDULE_OVERLAP_POLICY_SKIP, CatchupWindow: TextExpiryEvery}
}

// EnsureTextExpirySchedule makes the Schedule, which also runs the clearing once now, or brings
// an existing one to this build's spec and action. An operator's pause stays.
func EnsureTextExpirySchedule(ctx context.Context, c client.Client, queue string) error {
	spec, action, policy := textExpirySchedule(queue)
	return temporalx.EnsureSchedule(ctx, c, TextExpiryScheduleID(queue), spec, action, policy)
}

// KeepTextExpirySchedule calls EnsureTextExpirySchedule until it succeeds or ctx ends, each try
// bounded by wait and wait apart.
func KeepTextExpirySchedule(ctx context.Context, c client.Client, queue string, wait time.Duration) {
	temporalx.KeepSchedule(ctx, "fleet text expiry", TextExpiryScheduleID(queue), wait, func(ctx context.Context) error {
		return EnsureTextExpirySchedule(ctx, c, queue)
	})
}

// WorkerRegistry is what RegisterTextExpiry needs of a Temporal worker.
type WorkerRegistry interface {
	RegisterWorkflowWithOptions(any, workflow.RegisterOptions)
	RegisterActivityWithOptions(any, activity.RegisterOptions)
}

// RegisterTextExpiry registers the workflow and its activity on w.
func RegisterTextExpiry(w WorkerRegistry, e *TextExpiry) {
	w.RegisterWorkflowWithOptions(TextExpiryRun, workflow.RegisterOptions{Name: TextExpiryWorkflow})
	w.RegisterActivityWithOptions(e.Activity, activity.RegisterOptions{Name: TextExpiryActivity})
}
