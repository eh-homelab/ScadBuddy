// Package printbatch is core's workflow PrintBatch (#9479): a batch print's Queue all,
// one file after another. The API's route (backend/scadbuddy/api/print_batches.py
// post_batch_queue) starts it as print-batch-<batch id> on the queue of core's library-run
// worker, and a Queue all sent again while it runs joins it.
//
// Each step is a Python activity on the library queue, which the API process serves. Only
// that process holds the database secret (#5295), and a library run's start
// (api/library_print.py start_library_run) needs what only it has: the run record, the
// file's filament slots, the accepted analyzer fixes and the PrintRun Update that answers
// the run or its refusal. So Go writes no row and starts no PrintRun itself. The plan names
// the kept files with no started run, each file's step records its run, refusal or "no
// choices yet" on the batch, and the finish marks the batch queued once every kept file
// has a started run.
package printbatch

import (
	"time"

	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"
)

// WorkflowName is the workflow's type, which the API starts by name.
const WorkflowName = "PrintBatch"

// The Python activities of a run, on the library queue (backend/scadbuddy/api/print_batch_activities.py).
const (
	PlanActivity   = "print_batch_plan"
	FileActivity   = "print_batch_queue_file"
	FinishActivity = "print_batch_finish"
)

// InvalidInput is the type of a failure no retry can mend: an input with no batch or
// queue, or an activity that refuses its input.
const InvalidInput = "invalid_input"

// FileAttempts is how often a file's step is tried. A step that fails each time leaves the
// file as its last try recorded it (pending, when the start may have happened), for the
// next Queue all, and the run goes on with the next file.
const FileAttempts = 3

// FileTimeout is one try of a file's step: a library run's start waits for the PrintRun's
// answer, and may read the file's filament slots and run its accepted fixes' checks first.
const FileTimeout = 10 * time.Minute

// FileHeartbeat is how long a file's step may go without a heartbeat before Temporal tries
// it again. The Python activity heartbeats while it works, so a lost API pod costs this,
// not FileTimeout (#9573).
const FileHeartbeat = 30 * time.Second

// Input is the run's input: the batch, and the queue its activities run on.
type Input struct {
	BatchID      string `json:"batch_id"`
	LibraryQueue string `json:"library_queue"`
}

// BatchRef is the plan's and the finish's input.
type BatchRef struct {
	BatchID string `json:"batch_id"`
}

// FileRef is a file's step's input: the batch and the file's position in it.
type FileRef struct {
	BatchID  string `json:"batch_id"`
	Position int    `json:"position"`
}

// Plan is the plan's answer: the positions to send, in order.
type Plan struct {
	Positions []int `json:"positions"`
}

// Registrar is the part of a worker Register needs.
type Registrar interface {
	RegisterWorkflowWithOptions(w any, options workflow.RegisterOptions)
}

// Register registers the workflow under WorkflowName.
func Register(w Registrar) {
	w.RegisterWorkflowWithOptions(Workflow, workflow.RegisterOptions{Name: WorkflowName})
}

// Workflow plans the batch, sends each file in turn, then finishes it. A file whose step
// fails FileAttempts times is logged and left; the finish still runs.
func Workflow(ctx workflow.Context, in Input) error {
	if in.BatchID == "" || in.LibraryQueue == "" {
		return temporal.NewNonRetryableApplicationError("a batch id and a library queue are required", InvalidInput, nil)
	}
	// The plan and the finish read and write two rows: tried until the API answers, for
	// at most an hour.
	short := workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		TaskQueue:              in.LibraryQueue,
		StartToCloseTimeout:    time.Minute,
		ScheduleToCloseTimeout: time.Hour,
		RetryPolicy: &temporal.RetryPolicy{
			MaximumInterval:        time.Minute,
			NonRetryableErrorTypes: []string{InvalidInput},
		},
	})
	file := workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		TaskQueue:           in.LibraryQueue,
		StartToCloseTimeout: FileTimeout,
		HeartbeatTimeout:    FileHeartbeat,
		RetryPolicy: &temporal.RetryPolicy{
			MaximumAttempts:        FileAttempts,
			NonRetryableErrorTypes: []string{InvalidInput},
		},
	})
	batch := BatchRef{BatchID: in.BatchID}
	var plan Plan
	if err := workflow.ExecuteActivity(short, PlanActivity, batch).Get(ctx, &plan); err != nil {
		return err
	}
	for _, position := range plan.Positions {
		step := FileRef{BatchID: in.BatchID, Position: position}
		if err := workflow.ExecuteActivity(file, FileActivity, step).Get(ctx, nil); err != nil {
			workflow.GetLogger(ctx).Warn("a batch file's step failed; the next file goes on",
				"batch", in.BatchID, "position", position, "error", err)
		}
	}
	return workflow.ExecuteActivity(short, FinishActivity, batch).Get(ctx, nil)
}
