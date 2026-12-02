package fleet

import (
	"context"
	"testing"
	"time"

	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/testsuite"
)

// The workflow runs the clearing's one activity and answers how many texts it cleared; a failed
// try is tried again.
func TestTextExpiryWorkflowRunsTheActivity(t *testing.T) {
	env := (&testsuite.WorkflowTestSuite{}).NewTestWorkflowEnvironment()
	tries := 0
	env.RegisterActivityWithOptions(func(context.Context) (int64, error) {
		tries++
		if tries == 1 {
			return 0, context.DeadlineExceeded
		}
		return 3, nil
	}, activity.RegisterOptions{Name: TextExpiryActivity})
	env.ExecuteWorkflow(TextExpiryRun)
	if !env.IsWorkflowCompleted() || env.GetWorkflowError() != nil {
		t.Fatal(env.GetWorkflowError())
	}
	var got int64
	if err := env.GetWorkflowResult(&got); err != nil {
		t.Fatal(err)
	}
	if got != 3 || tries != 2 {
		t.Errorf("cleared %d in %d tries", got, tries)
	}
}

// The Schedule runs every 5 minutes, so a text stays at most that long past its expiry, and a
// run ends before the next tick.
func TestTextExpirySchedule(t *testing.T) {
	spec, action, policy := textExpirySchedule("q")
	if every := spec.Intervals[0].Every; every != 5*time.Minute {
		t.Errorf("every %v", every)
	}
	if action.ID != "scadbuddy-fleet-text-expiry-q" || action.Workflow != TextExpiryWorkflow || action.TaskQueue != "q" {
		t.Errorf("action %+v", action)
	}
	if action.WorkflowExecutionTimeout < 4*30*time.Second || action.WorkflowExecutionTimeout >= TextExpiryEvery {
		t.Errorf("timeout %v", action.WorkflowExecutionTimeout)
	}
	if policy.CatchupWindow != TextExpiryEvery {
		t.Errorf("catchup %v", policy.CatchupWindow)
	}
}
