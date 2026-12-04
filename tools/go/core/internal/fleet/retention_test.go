package fleet

import (
	"context"
	"testing"

	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/testsuite"
)

// The workflow runs the sweep's one activity and answers what it did; a failed try is tried
// again.
func TestRetentionWorkflowRunsTheActivity(t *testing.T) {
	env := (&testsuite.WorkflowTestSuite{}).NewTestWorkflowEnvironment()
	tries := 0
	env.RegisterActivityWithOptions(func(context.Context) (Swept, error) {
		tries++
		if tries == 1 {
			return Swept{}, context.DeadlineExceeded
		}
		return Swept{Sessions: 2, Bytes: 9}, nil
	}, activity.RegisterOptions{Name: RetentionActivity})
	env.ExecuteWorkflow(RetentionRun)
	if !env.IsWorkflowCompleted() || env.GetWorkflowError() != nil {
		t.Fatal(env.GetWorkflowError())
	}
	var got Swept
	if err := env.GetWorkflowResult(&got); err != nil {
		t.Fatal(err)
	}
	if got.Sessions != 2 || got.Bytes != 9 || tries != 2 {
		t.Errorf("swept %+v in %d tries", got, tries)
	}
}

// The Schedule runs every 30 minutes, one run at a time, and a run with its retry ends before
// the next tick.
func TestRetentionSchedule(t *testing.T) {
	spec, action, policy := retentionSchedule("q")
	if every := spec.Intervals[0].Every; every != RetentionEvery {
		t.Errorf("every %v", every)
	}
	if action.ID != "scadbuddy-fleet-upload-retention-q" || action.Workflow != RetentionWorkflow || action.TaskQueue != "q" {
		t.Errorf("action %+v", action)
	}
	if action.WorkflowExecutionTimeout < 2*retentionBudget || action.WorkflowExecutionTimeout >= RetentionEvery {
		t.Errorf("timeout %v", action.WorkflowExecutionTimeout)
	}
	if policy.CatchupWindow != RetentionEvery || policy.Overlap.String() != "Skip" {
		t.Errorf("policy %+v", policy)
	}
}
