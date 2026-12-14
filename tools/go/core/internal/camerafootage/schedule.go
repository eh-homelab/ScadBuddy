package camerafootage

import (
	"context"
	"log/slog"
	"time"

	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/temporalx"
)

const (
	// FootageActivity and OrphansActivity are the passes as activities on core's
	// camera-footage queue.
	FootageActivity = "camerafootage.sweep"
	OrphansActivity = "camerafootage.orphans"
	// FootageWorkflow and OrphansWorkflow are the workflows their Schedules start.
	FootageWorkflow = "CameraFootageSweep"
	OrphansWorkflow = "CameraFootageOrphans"
	// FootageEvery and OrphansEvery are the Schedules' intervals.
	FootageEvery = time.Hour
	OrphansEvery = 24 * time.Hour
	// runTimeout bounds a run: its attempts, of passBudget and a margin each, and their backoff.
	runTimeout       = 3 * time.Hour
	attemptTimeout   = passBudget + 10*time.Minute
	heartbeatTimeout = 5 * time.Minute
)

// FootageScheduleID and OrphansScheduleID are the Schedules' ids for queue: one per queue, so
// a test's queue never moves another's.
func FootageScheduleID(queue string) string { return "scadbuddy-camera-footage-" + queue }
func OrphansScheduleID(queue string) string { return "scadbuddy-camera-orphans-" + queue }

// FootageActivityRun is the sweep pass as the activity FootageActivity.
func (s *Sweep) FootageActivityRun(ctx context.Context) (Swept, error) {
	got, err := s.Footage(ctx)
	if err != nil {
		slog.WarnContext(ctx, "a camera footage pass ended before it was done; the next one goes on",
			"error", err.Error(), "objects", got.Objects, "bytes", got.Bytes)
	}
	return got, err
}

// OrphansActivityRun is the orphan pass as the activity OrphansActivity.
func (s *Sweep) OrphansActivityRun(ctx context.Context) (Orphans, error) {
	got, err := s.Orphans(ctx)
	if err != nil {
		slog.WarnContext(ctx, "a camera orphan pass ended before it was done; the next one goes on",
			"error", err.Error(), "found", got.Found, "deleted", got.Deleted)
	}
	return got, err
}

func passOptions(ctx workflow.Context) workflow.Context {
	return workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		StartToCloseTimeout: attemptTimeout,
		HeartbeatTimeout:    heartbeatTimeout,
		RetryPolicy: &temporal.RetryPolicy{
			InitialInterval:        30 * time.Second,
			BackoffCoefficient:     2,
			MaximumInterval:        5 * time.Minute,
			MaximumAttempts:        3,
			NonRetryableErrorTypes: []string{"invalid_input"},
		},
	})
}

// FootageRun is the workflow FootageWorkflow: the sweep pass's one activity.
func FootageRun(ctx workflow.Context) (Swept, error) {
	var got Swept
	err := workflow.ExecuteActivity(passOptions(ctx), FootageActivity).Get(ctx, &got)
	return got, err
}

// OrphansRun is the workflow OrphansWorkflow: the orphan pass's one activity.
func OrphansRun(ctx workflow.Context) (Orphans, error) {
	var got Orphans
	err := workflow.ExecuteActivity(passOptions(ctx), OrphansActivity).Get(ctx, &got)
	return got, err
}

func schedule(id, workflowName, queue string, every time.Duration) (client.ScheduleSpec, *client.ScheduleWorkflowAction, client.SchedulePolicies) {
	return client.ScheduleSpec{Intervals: []client.ScheduleIntervalSpec{{Every: every}}},
		&client.ScheduleWorkflowAction{
			ID:                       id,
			Workflow:                 workflowName,
			TaskQueue:                queue,
			WorkflowExecutionTimeout: runTimeout,
		},
		client.SchedulePolicies{Overlap: enumspb.SCHEDULE_OVERLAP_POLICY_SKIP, CatchupWindow: every}
}

// EnsureSchedules makes both Schedules, each of which also runs its pass once now, or brings
// existing ones to this build's spec and action. An operator's pause stays.
func EnsureSchedules(ctx context.Context, c client.Client, queue string) error {
	spec, action, policy := schedule(FootageScheduleID(queue), FootageWorkflow, queue, FootageEvery)
	if err := temporalx.EnsureSchedule(ctx, c, FootageScheduleID(queue), spec, action, policy); err != nil {
		return err
	}
	spec, action, policy = schedule(OrphansScheduleID(queue), OrphansWorkflow, queue, OrphansEvery)
	return temporalx.EnsureSchedule(ctx, c, OrphansScheduleID(queue), spec, action, policy)
}

// KeepSchedules calls EnsureSchedules until it succeeds or ctx ends, each try bounded by wait
// and wait apart. A Temporal out of reach at the start does not stop core.
func KeepSchedules(ctx context.Context, c client.Client, queue string, wait time.Duration) {
	temporalx.KeepSchedule(ctx, "camera footage", FootageScheduleID(queue), wait, func(ctx context.Context) error {
		return EnsureSchedules(ctx, c, queue)
	})
}

// Registry is what Register needs of a Temporal worker.
type Registry interface {
	RegisterWorkflowWithOptions(any, workflow.RegisterOptions)
	RegisterActivityWithOptions(any, activity.RegisterOptions)
}

// Register registers both workflows and their activities on w.
func Register(w Registry, s *Sweep) {
	w.RegisterWorkflowWithOptions(FootageRun, workflow.RegisterOptions{Name: FootageWorkflow})
	w.RegisterWorkflowWithOptions(OrphansRun, workflow.RegisterOptions{Name: OrphansWorkflow})
	w.RegisterActivityWithOptions(s.FootageActivityRun, activity.RegisterOptions{Name: FootageActivity})
	w.RegisterActivityWithOptions(s.OrphansActivityRun, activity.RegisterOptions{Name: OrphansActivity})
}
