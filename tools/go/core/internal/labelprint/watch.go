package labelprint

import (
	"context"
	"log/slog"
	"time"

	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"
)

// The poll of the label printers' conditions (#9037): one long-running workflow per print
// server on core's own queue (temporalx.Config.LabelPrintingQueue), which runs the activity
// PollActivity, sleeps Every, and continues as new after PollsPerRun polls.
const (
	// WatchWorkflow and PollActivity are the registered names.
	WatchWorkflow = "label_print.watch_conditions"
	PollActivity  = "label_print.poll_conditions"
	// StoredServer is the server key of the stored server setting (ServerSetting): the one
	// server a deployment has.
	StoredServer = "default"
	// Every is the wait between two polls when the input names none.
	Every = time.Minute
	// PollsPerRun is how many polls one run makes before it continues as new, so its history
	// stays small.
	PollsPerRun = 60
)

// WatchID is the workflow id of server's watch: one per server.
func WatchID(server string) string { return "label-print-conditions-" + server }

// WatchInput is the workflow's input.
type WatchInput struct {
	Server string        `json:"server"`
	Every  time.Duration `json:"every,omitempty"`
}

// PollInput is the activity's input.
type PollInput struct {
	Server string `json:"server"`
}

// PollResult is what one poll found.
type PollResult struct {
	Conditions int  `json:"conditions"`
	Changed    bool `json:"changed"`
}

// pollOptions try a failed read again with a backoff and no limit of attempts: a CUPS server
// that does not answer keeps the stored set until no poll has seen a condition for StaleAfter,
// when Poll drops it (DropStale).
var pollOptions = workflow.ActivityOptions{
	StartToCloseTimeout: 30 * time.Second,
	RetryPolicy: &temporal.RetryPolicy{
		InitialInterval:    5 * time.Second,
		BackoffCoefficient: 2,
		MaximumInterval:    time.Minute,
	},
}

// Watch is the workflow WatchWorkflow.
func Watch(ctx workflow.Context, in WatchInput) error {
	every := in.Every
	if every <= 0 {
		every = Every
	}
	ctx = workflow.WithActivityOptions(ctx, pollOptions)
	for range PollsPerRun {
		var got PollResult
		if err := workflow.ExecuteActivity(ctx, PollActivity, PollInput{Server: in.Server}).Get(ctx, &got); err != nil {
			return err
		}
		if err := workflow.Sleep(ctx, every); err != nil {
			return err
		}
		if workflow.GetInfo(ctx).GetContinueAsNewSuggested() {
			break
		}
	}
	return workflow.NewContinueAsNewError(ctx, WatchWorkflow, in)
}

// Activity is the poll as the activity PollActivity, on the activity's clock.
func (s *Service) Activity(ctx context.Context, in PollInput) (PollResult, error) {
	n, changed, err := s.Poll(ctx, in.Server, time.Now())
	if err != nil {
		slog.WarnContext(ctx, "the label printers' conditions could not be read; the stored set stays, less the conditions older than StaleAfter",
			"server", in.Server, "error", err)
		return PollResult{}, err
	}
	if changed {
		slog.InfoContext(ctx, "the label printers' conditions changed", "server", in.Server, "conditions", n)
	}
	return PollResult{Conditions: n, Changed: changed}, nil
}

// Registry is what RegisterWatch needs of a Temporal worker.
type Registry interface {
	RegisterWorkflowWithOptions(any, workflow.RegisterOptions)
	RegisterActivityWithOptions(any, activity.RegisterOptions)
}

// RegisterWatch registers the workflow and its activity on w.
func RegisterWatch(w Registry, s *Service) {
	w.RegisterWorkflowWithOptions(Watch, workflow.RegisterOptions{Name: WatchWorkflow})
	w.RegisterActivityWithOptions(s.Activity, activity.RegisterOptions{Name: PollActivity})
}

// Starter is what StartWatch needs of a Temporal client.
type Starter interface {
	ExecuteWorkflow(context.Context, client.StartWorkflowOptions, any, ...any) (client.WorkflowRun, error)
}

// StartWatch starts server's watch on queue, or leaves the one that runs: a fixed id with
// USE_EXISTING, so every replica's start is the same one run.
func StartWatch(ctx context.Context, c Starter, queue, server string) error {
	_, err := c.ExecuteWorkflow(ctx, client.StartWorkflowOptions{
		ID:                       WatchID(server),
		TaskQueue:                queue,
		WorkflowIDConflictPolicy: enumspb.WORKFLOW_ID_CONFLICT_POLICY_USE_EXISTING,
		WorkflowIDReusePolicy:    enumspb.WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE,
	}, WatchWorkflow, WatchInput{Server: server})
	return err
}

// KeepWatch calls StartWatch until it succeeds or ctx ends, each try bounded by wait and wait
// apart. A Temporal out of reach at the start does not stop core.
func KeepWatch(ctx context.Context, c Starter, queue string, wait time.Duration) {
	for {
		try, cancel := context.WithTimeout(ctx, wait)
		err := StartWatch(try, c, queue, StoredServer)
		cancel()
		if err == nil {
			slog.InfoContext(ctx, "the label printers' conditions watch runs", "workflow", WatchID(StoredServer))
			return
		}
		slog.WarnContext(ctx, "the label printers' conditions watch could not be started; trying again", "error", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}
