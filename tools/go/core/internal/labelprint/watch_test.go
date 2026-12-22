package labelprint

import (
	"context"
	"errors"
	"testing"
	"time"

	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/testsuite"
	"go.temporal.io/sdk/workflow"
)

func TestWatchPollsEveryIntervalAndContinuesAsNew(t *testing.T) {
	env := (&testsuite.WorkflowTestSuite{}).NewTestWorkflowEnvironment()
	var polls []time.Time
	env.RegisterActivityWithOptions(func(_ context.Context, in PollInput) (PollResult, error) {
		if in.Server != StoredServer {
			t.Errorf("server %q", in.Server)
		}
		polls = append(polls, env.Now())
		return PollResult{}, nil
	}, activity.RegisterOptions{Name: PollActivity})
	env.RegisterWorkflowWithOptions(Watch, workflow.RegisterOptions{Name: WatchWorkflow})
	env.ExecuteWorkflow(WatchWorkflow, WatchInput{Server: StoredServer})
	var next *workflow.ContinueAsNewError
	if !env.IsWorkflowCompleted() || !errors.As(env.GetWorkflowError(), &next) || next.WorkflowType.Name != WatchWorkflow {
		t.Fatalf("the watch ended with %v, want a continue as new", env.GetWorkflowError())
	}
	if len(polls) != PollsPerRun {
		t.Fatalf("%d polls, want %d", len(polls), PollsPerRun)
	}
	if gap := polls[1].Sub(polls[0]); gap != Every {
		t.Fatalf("polls %v apart, want %v", gap, Every)
	}
}

func TestWatchTriesAFailedPollAgain(t *testing.T) {
	env := (&testsuite.WorkflowTestSuite{}).NewTestWorkflowEnvironment()
	tries := 0
	env.RegisterActivityWithOptions(func(context.Context, PollInput) (PollResult, error) {
		tries++
		if tries <= 3 {
			return PollResult{}, ErrUnreachable
		}
		return PollResult{}, nil
	}, activity.RegisterOptions{Name: PollActivity})
	env.RegisterWorkflowWithOptions(Watch, workflow.RegisterOptions{Name: WatchWorkflow})
	env.ExecuteWorkflow(WatchWorkflow, WatchInput{Server: StoredServer, Every: time.Hour})
	var next *workflow.ContinueAsNewError
	if !errors.As(env.GetWorkflowError(), &next) {
		t.Fatalf("the watch ended with %v", env.GetWorkflowError())
	}
	if tries != PollsPerRun+3 {
		t.Fatalf("%d tries, want %d", tries, PollsPerRun+3)
	}
}

type recordingStarter struct {
	options []client.StartWorkflowOptions
	args    []any
}

func (r *recordingStarter) ExecuteWorkflow(_ context.Context, o client.StartWorkflowOptions, _ any, args ...any) (client.WorkflowRun, error) {
	r.options = append(r.options, o)
	r.args = append(r.args, args...)
	return nil, nil
}

func TestStartWatchIsOneRunPerServer(t *testing.T) {
	var r recordingStarter
	if err := StartWatch(context.Background(), &r, "label-printing", StoredServer); err != nil {
		t.Fatal(err)
	}
	o := r.options[0]
	if o.ID != "label-print-conditions-default" || o.TaskQueue != "label-printing" ||
		o.WorkflowIDConflictPolicy != enumspb.WORKFLOW_ID_CONFLICT_POLICY_USE_EXISTING {
		t.Fatalf("options %+v", o)
	}
	if in, ok := r.args[0].(WatchInput); !ok || in.Server != StoredServer {
		t.Fatalf("input %+v", r.args)
	}
}
