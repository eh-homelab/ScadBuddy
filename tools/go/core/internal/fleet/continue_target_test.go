package fleet

import (
	"context"
	"errors"
	"testing"
	"time"

	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/api/serviceerror"
	workflowpb "go.temporal.io/api/workflow/v1"
	"go.temporal.io/api/workflowservice/v1"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/testsuite"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// runContinue runs the workflow with an activity that answers told, failing its first fails
// tries, and answers the workflow's result, the activity's tries and how long the run held
// its id on the test clock.
func runContinue(t *testing.T, told, fails int) (int, int, time.Duration) {
	t.Helper()
	env := (&testsuite.WorkflowTestSuite{}).NewTestWorkflowEnvironment()
	tries := 0
	var target string
	env.RegisterActivityWithOptions(func(_ context.Context, in ContinueInput) (int, error) {
		tries++
		target = in.Target
		if tries <= fails {
			return 0, errors.New("the database did not answer")
		}
		return told, nil
	}, activity.RegisterOptions{Name: ContinueActivity})
	start := env.Now()
	env.ExecuteWorkflow(ContinueRun, ContinueInput{Target: "machine:abc"})
	if !env.IsWorkflowCompleted() || env.GetWorkflowError() != nil {
		t.Fatal(env.GetWorkflowError())
	}
	if target != "machine:abc" {
		t.Errorf("the activity's target %q", target)
	}
	var got int
	if err := env.GetWorkflowResult(&got); err != nil {
		t.Fatal(err)
	}
	return got, tries, env.Now().Sub(start)
}

// A continue that told sessions holds its id until a minute after its start: that is the
// once-a-minute limit.
func TestAContinueHoldsItsTargetForAMinute(t *testing.T) {
	got, tries, held := runContinue(t, 792, 0)
	if got != 792 || tries != 1 {
		t.Errorf("told %d in %d tries", got, tries)
	}
	if held < continueTargetEvery || held > continueTargetEvery+time.Second {
		t.Errorf("held the target %v; want %v", held, continueTargetEvery)
	}
}

// A continue that told no session ends at once.
func TestAContinueThatToldNoOneEndsAtOnce(t *testing.T) {
	got, _, held := runContinue(t, 0, 0)
	if got != 0 || held >= continueTargetEvery {
		t.Errorf("told %d, held %v", got, held)
	}
}

// A failed try is tried again; the minute counts from the run's start, not the last try.
func TestAContinueTriesAgain(t *testing.T) {
	got, tries, held := runContinue(t, 3, 2)
	if got != 3 || tries != 3 {
		t.Errorf("told %d in %d tries", got, tries)
	}
	if held < continueTargetEvery || held > continueTargetEvery+time.Second {
		t.Errorf("held %v", held)
	}
}

// startClient is a Temporal client whose start and describe the test sets.
type startClient struct {
	client.Client
	options  client.StartWorkflowOptions
	workflow any
	args     []any
	running  bool
	since    time.Time
	// closing closes the open run as it is described; reopening, with closing, opens a new run
	// at once, so every start is refused and every describe reports a closed run.
	// describeFails is how many describes fail.
	closing       bool
	reopening     bool
	describeFails int
	starts        int
}

func (c *startClient) ExecuteWorkflow(_ context.Context, o client.StartWorkflowOptions, w any, args ...any) (client.WorkflowRun, error) {
	c.options, c.workflow, c.args = o, w, args
	c.starts++
	if c.running {
		return nil, serviceerror.NewWorkflowExecutionAlreadyStarted("running", "", "run")
	}
	return startedRun{}, nil
}

// startedRun is a started workflow run whose run id is "run-1".
type startedRun struct{ client.WorkflowRun }

func (startedRun) GetRunID() string { return "run-1" }

func (c *startClient) DescribeWorkflowExecution(_ context.Context, id, _ string) (*workflowservice.DescribeWorkflowExecutionResponse, error) {
	if c.describeFails > 0 {
		c.describeFails--
		return nil, serviceerror.NewUnavailable("temporal did not answer")
	}
	status := enumspb.WORKFLOW_EXECUTION_STATUS_RUNNING
	if c.closing {
		c.running = c.reopening
		status = enumspb.WORKFLOW_EXECUTION_STATUS_COMPLETED
	}
	return &workflowservice.DescribeWorkflowExecutionResponse{WorkflowExecutionInfo: &workflowpb.WorkflowExecutionInfo{
		StartTime: timestamppb.New(c.since),
		Status:    status,
	}}, nil
}

// testNow is the clock of the start tests' refusals.
var testNow = time.Date(2026, 12, 2, 20, 40, 30, 0, time.UTC)

// The start is one workflow per target that refuses a second start while it runs and allows
// one after it closed.
func TestTheContinueStartIsOnePerTarget(t *testing.T) {
	c := &startClient{}
	id, run, err := TemporalContinues{Client: c, Queue: "fleet", now: func() time.Time { return testNow }}.Start(context.Background(), ContinueInput{Target: "session:abc"})
	if err != nil || id != "fleet-continue-session:abc" || run != "run-1" {
		t.Fatalf("start: %q %q %v", id, run, err)
	}
	o := c.options
	if o.ID != id || o.TaskQueue != "fleet" || c.workflow != ContinueWorkflow ||
		o.WorkflowIDConflictPolicy != enumspb.WORKFLOW_ID_CONFLICT_POLICY_FAIL ||
		o.WorkflowIDReusePolicy != enumspb.WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE ||
		!o.WorkflowExecutionErrorWhenAlreadyStarted || o.WorkflowExecutionTimeout < continueTargetEvery {
		t.Errorf("options %+v, workflow %v", o, c.workflow)
	}
	if in, ok := c.args[0].(ContinueInput); !ok || in.Target != "session:abc" {
		t.Errorf("input %#v", c.args)
	}
}

// A start while the target's run is open is a *ContinueRunning whose RetryAt is the run's
// start plus a minute.
func TestAContinueStartWhileOneRunsIsRefused(t *testing.T) {
	since := time.Date(2026, 12, 2, 20, 40, 0, 0, time.UTC)
	c := &startClient{running: true, since: since}
	_, _, err := TemporalContinues{Client: c, Queue: "fleet", now: func() time.Time { return testNow }}.Start(context.Background(), ContinueInput{Target: "all"})
	var running *ContinueRunning
	if !errors.As(err, &running) || !running.RetryAt.Equal(since.Add(time.Minute)) {
		t.Fatalf("got %v; want a ContinueRunning at %v", err, since.Add(time.Minute))
	}
	if c.starts != 1 {
		t.Errorf("%d starts; want 1", c.starts)
	}
}

// A run that closes between the refused start and its describe is no refusal: the start is
// tried once more, and it starts (#9647).
func TestAContinueStartTriesAgainWhenTheRunClosed(t *testing.T) {
	c := &startClient{running: true, closing: true}
	id, _, err := TemporalContinues{Client: c, Queue: "fleet", now: func() time.Time { return testNow }}.Start(context.Background(), ContinueInput{Target: "all"})
	if err != nil || id != "fleet-continue-all" || c.starts != 2 {
		t.Fatalf("start: %q %v in %d starts", id, err, c.starts)
	}
}

// A describe that fails is tried again with the start once; a run still open is then the
// refusal, and a second failure is the error.
func TestAContinueStartTriesAgainWhenTheDescribeFails(t *testing.T) {
	since := time.Date(2026, 12, 2, 20, 40, 0, 0, time.UTC)
	c := &startClient{running: true, since: since, describeFails: 1}
	_, _, err := TemporalContinues{Client: c, Queue: "fleet", now: func() time.Time { return testNow }}.Start(context.Background(), ContinueInput{Target: "all"})
	var running *ContinueRunning
	if !errors.As(err, &running) || !running.RetryAt.Equal(since.Add(time.Minute)) || c.starts != 2 {
		t.Fatalf("got %v in %d starts; want a ContinueRunning at %v", err, c.starts, since.Add(time.Minute))
	}

	c = &startClient{running: true, describeFails: 2}
	_, _, err = TemporalContinues{Client: c, Queue: "fleet", now: func() time.Time { return testNow }}.Start(context.Background(), ContinueInput{Target: "all"})
	if err == nil || errors.As(err, &running) || c.starts != 2 {
		t.Fatalf("got %v in %d starts; want the describe's error", err, c.starts)
	}
}

// A start refused twice, with a closed run described both times, is a refusal whose RetryAt
// is the answer's time, not the closed run's start plus a minute, which has passed (#9910).
// A run held open past its minute is answered the same way.
func TestAContinueStartRefusedTwiceAnswersNoPastRetryAt(t *testing.T) {
	since := testNow.Add(-10 * time.Minute)
	for _, c := range []*startClient{
		{running: true, since: since, closing: true, reopening: true},
		{running: true, since: since},
	} {
		_, _, err := TemporalContinues{Client: c, Queue: "fleet", now: func() time.Time { return testNow }}.Start(
			context.Background(), ContinueInput{Target: "all"})
		var running *ContinueRunning
		if !errors.As(err, &running) || !running.RetryAt.Equal(testNow) {
			t.Fatalf("closing %v: got %v; want a ContinueRunning at %v", c.closing, err, testNow)
		}
	}
}

// A run whose activity fails for good finishes its record failed; a run with no record (started
// before records) runs no such activity.
func TestAFailedContinueFinishesItsRecordFailed(t *testing.T) {
	for _, op := range []string{"op-1", ""} {
		env := (&testsuite.WorkflowTestSuite{}).NewTestWorkflowEnvironment()
		env.RegisterActivityWithOptions(func(context.Context, ContinueInput) (int, error) {
			return 0, temporal.NewNonRetryableApplicationError("the database did not answer", "db", nil)
		}, activity.RegisterOptions{Name: ContinueActivity})
		var failed []string
		env.RegisterActivityWithOptions(func(_ context.Context, in ContinueInput) error {
			failed = append(failed, in.OperationID)
			return nil
		}, activity.RegisterOptions{Name: ContinueFailedActivity})
		env.ExecuteWorkflow(ContinueRun, ContinueInput{Target: "all", OperationID: op})
		if !env.IsWorkflowCompleted() || env.GetWorkflowError() == nil {
			t.Fatalf("%q: the run did not fail", op)
		}
		if want := map[string]int{"op-1": 1, "": 0}[op]; len(failed) != want || (want == 1 && failed[0] != op) {
			t.Errorf("%q: the failed activity ran for %v", op, failed)
		}
	}
}
