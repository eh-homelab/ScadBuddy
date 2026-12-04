package printbatch

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/converter"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/testsuite"
	"go.temporal.io/sdk/workflow"
)

// steps is what the fake activities saw: each call's activity and position (-1 for the plan
// and the finish), and the queue each ran on.
type steps struct {
	calls      []string
	queues     []string
	tries      map[int]int
	heartbeats map[string]time.Duration
}

func batchEnv(t *testing.T, positions []int, fail func(position, try int) error) (*testsuite.TestWorkflowEnvironment, *steps) {
	t.Helper()
	env := (&testsuite.WorkflowTestSuite{}).NewTestWorkflowEnvironment()
	Register(env)
	seen := &steps{tries: map[int]int{}, heartbeats: map[string]time.Duration{}}
	env.RegisterActivityWithOptions(func(_ context.Context, in BatchRef) (Plan, error) {
		if in.BatchID != "b1" {
			t.Errorf("plan of %q", in.BatchID)
		}
		seen.calls = append(seen.calls, "plan")
		return Plan{Positions: positions}, nil
	}, activity.RegisterOptions{Name: PlanActivity})
	env.RegisterActivityWithOptions(func(_ context.Context, in FileRef) (map[string]any, error) {
		seen.tries[in.Position]++
		seen.calls = append(seen.calls, "file")
		if fail != nil {
			if err := fail(in.Position, seen.tries[in.Position]); err != nil {
				return nil, err
			}
		}
		return map[string]any{"status": "started"}, nil
	}, activity.RegisterOptions{Name: FileActivity})
	env.RegisterActivityWithOptions(func(_ context.Context, in BatchRef) (map[string]any, error) {
		seen.calls = append(seen.calls, "finish")
		return map[string]any{"queued": true}, nil
	}, activity.RegisterOptions{Name: FinishActivity})
	env.SetOnActivityStartedListener(func(info *activity.Info, _ context.Context, args converter.EncodedValues) {
		seen.queues = append(seen.queues, info.TaskQueue)
		seen.heartbeats[info.ActivityType.Name] = info.HeartbeatTimeout
	})
	return env, seen
}

func TestEachFileIsSentInOrderOnTheLibraryQueueThenTheBatchFinishes(t *testing.T) {
	var order []int
	env, seen := batchEnv(t, []int{0, 2, 5}, func(position, _ int) error {
		order = append(order, position)
		return nil
	})
	env.ExecuteWorkflow(WorkflowName, Input{BatchID: "b1", LibraryQueue: "library"})
	if err := env.GetWorkflowError(); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(order, []int{0, 2, 5}) {
		t.Errorf("order %v", order)
	}
	if !slices.Equal(seen.calls, []string{"plan", "file", "file", "file", "finish"}) {
		t.Errorf("calls %v", seen.calls)
	}
	for _, queue := range seen.queues {
		if queue != "library" {
			t.Errorf("queues %v", seen.queues)
		}
	}
}

// #9573: a file's step heartbeats, so a lost API pod costs FileHeartbeat, not FileTimeout.
func TestAFilesStepHasAShortHeartbeatTimeout(t *testing.T) {
	env, seen := batchEnv(t, []int{0}, nil)
	env.ExecuteWorkflow(WorkflowName, Input{BatchID: "b1", LibraryQueue: "library"})
	if err := env.GetWorkflowError(); err != nil {
		t.Fatal(err)
	}
	if got := seen.heartbeats[FileActivity]; got != FileHeartbeat || got <= 0 || got >= FileTimeout {
		t.Errorf("the file step's heartbeat timeout is %v, not %v", got, FileHeartbeat)
	}
}

func TestAFileThatKeepsFailingNeverStopsTheRest(t *testing.T) {
	env, seen := batchEnv(t, []int{0, 1, 2}, func(position, _ int) error {
		if position == 1 {
			return errors.New("the database went away")
		}
		return nil
	})
	env.ExecuteWorkflow(WorkflowName, Input{BatchID: "b1", LibraryQueue: "library"})
	if err := env.GetWorkflowError(); err != nil {
		t.Fatal(err)
	}
	if seen.tries[0] != 1 || seen.tries[2] != 1 {
		t.Errorf("tries %v", seen.tries)
	}
	if seen.tries[1] != FileAttempts {
		t.Errorf("the failing file was tried %d times, not %d", seen.tries[1], FileAttempts)
	}
	if seen.calls[len(seen.calls)-1] != "finish" {
		t.Errorf("calls %v", seen.calls)
	}
}

func TestAnInvalidInputIsNotTriedAgain(t *testing.T) {
	env, seen := batchEnv(t, []int{0}, func(int, int) error {
		return temporal.NewNonRetryableApplicationError("no such file", InvalidInput, nil)
	})
	env.ExecuteWorkflow(WorkflowName, Input{BatchID: "b1", LibraryQueue: "library"})
	if err := env.GetWorkflowError(); err != nil {
		t.Fatal(err)
	}
	if seen.tries[0] != 1 {
		t.Errorf("tries %v", seen.tries)
	}
}

func TestNothingToSendStillFinishes(t *testing.T) {
	env, seen := batchEnv(t, nil, nil)
	env.ExecuteWorkflow(WorkflowName, Input{BatchID: "b1", LibraryQueue: "library"})
	if err := env.GetWorkflowError(); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(seen.calls, []string{"plan", "finish"}) {
		t.Errorf("calls %v", seen.calls)
	}
}

func TestAnInputWithNoBatchOrQueueFails(t *testing.T) {
	for _, in := range []Input{{LibraryQueue: "library"}, {BatchID: "b1"}} {
		env, seen := batchEnv(t, nil, nil)
		env.ExecuteWorkflow(WorkflowName, in)
		var app *temporal.ApplicationError
		if err := env.GetWorkflowError(); !errors.As(err, &app) || app.Type() != InvalidInput {
			t.Errorf("%+v: %v", in, err)
		}
		if len(seen.calls) != 0 {
			t.Errorf("%+v: calls %v", in, seen.calls)
		}
	}
}

func TestRegisterNamesTheWorkflow(t *testing.T) {
	var named []string
	Register(registrar(func(_ any, o workflow.RegisterOptions) { named = append(named, o.Name) }))
	if !slices.Equal(named, []string{WorkflowName}) {
		t.Errorf("%v", named)
	}
}

type registrar func(any, workflow.RegisterOptions)

func (r registrar) RegisterWorkflowWithOptions(w any, o workflow.RegisterOptions) { r(w, o) }
