package temporalx

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	activitypb "go.temporal.io/api/activity/v1"
	commonpb "go.temporal.io/api/common/v1"
	enumspb "go.temporal.io/api/enums/v1"
	failurepb "go.temporal.io/api/failure/v1"
	"go.temporal.io/api/serviceerror"
	workflowpb "go.temporal.io/api/workflow/v1"
	"go.temporal.io/api/workflowservice/v1"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/converter"
	"go.temporal.io/sdk/interceptor"
	"go.temporal.io/sdk/testsuite"
	"go.temporal.io/sdk/worker"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
)

// workflows answers a DescribeWorkflowExecution of the workflow wf-1.
type workflows struct {
	client.Client
	status enumspb.WorkflowExecutionStatus
	closed time.Time
	err    error
}

func (w workflows) DescribeWorkflowExecution(ctx context.Context, id, run string) (*workflowservice.DescribeWorkflowExecutionResponse, error) {
	if _, bounded := ctx.Deadline(); !bounded || id != "wf-1" || run != "" {
		return nil, errors.New("not the bounded question about wf-1's latest run")
	}
	if w.err != nil {
		return nil, w.err
	}
	return &workflowservice.DescribeWorkflowExecutionResponse{WorkflowExecutionInfo: &workflowpb.WorkflowExecutionInfo{
		Status: w.status, CloseTime: timestamppb.New(w.closed)}}, nil
}

// An operation a workflow runs is over when its workflow is. Only an end that Temporal tells
// is one: a workflow still going, and one that went on as a new run, are open.
func TestClosedReadsTheWorkflowThatRunsAnOperation(t *testing.T) {
	at := time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC)
	for status, state := range map[enumspb.WorkflowExecutionStatus]string{
		enumspb.WORKFLOW_EXECUTION_STATUS_RUNNING:          store.Open,
		enumspb.WORKFLOW_EXECUTION_STATUS_CONTINUED_AS_NEW: store.Open,
		enumspb.WORKFLOW_EXECUTION_STATUS_COMPLETED:        store.Completed,
		enumspb.WORKFLOW_EXECUTION_STATUS_FAILED:           store.Failed,
		enumspb.WORKFLOW_EXECUTION_STATUS_TIMED_OUT:        store.Failed,
		enumspb.WORKFLOW_EXECUTION_STATUS_CANCELED:         store.Failed,
		enumspb.WORKFLOW_EXECUTION_STATUS_TERMINATED:       store.Failed,
	} {
		got, err := Checker{Client: workflows{status: status, closed: at}}.Closed(t.Context(), "inventory.A:op", "wf-1")
		if err != nil || got.State != state {
			t.Errorf("%s: %+v %v, want %s", status, got, err, state)
		}
		if state != store.Open && !got.At.Equal(at) {
			t.Errorf("%s: closed at %v", status, got.At)
		}
		if state == store.Failed && got.Detail != "the workflow wf-1 ended "+status.String() {
			t.Errorf("%s: %q", status, got.Detail)
		}
	}
	got, err := Checker{Client: workflows{err: serviceerror.NewNotFound("gone")}}.Closed(t.Context(), "x", "wf-1")
	if err != nil || got.State != store.Failed || got.Detail != "Temporal has no workflow wf-1" {
		t.Errorf("a workflow Temporal does not know: %+v %v", got, err)
	}
}

// A Temporal that does not answer says nothing about the operation: Closed is an error, not
// a failed operation.
func TestClosedIsAnErrorWhenTemporalDoesNotAnswer(t *testing.T) {
	broken := serviceerror.NewUnavailable("temporal is out of reach")
	if got, err := (Checker{Client: workflows{err: broken}}).Closed(t.Context(), "x", "wf-1"); !errors.Is(err, broken) || got != (store.Closure{}) {
		t.Errorf("a workflow: %+v %v", got, err)
	}
	c := Checker{Client: fakeClient{answers: describes{
		"x": func() (*client.ActivityExecutionDescription, error) { return nil, broken }}}}
	if got, err := c.Closed(t.Context(), "x", ""); !errors.Is(err, broken) || got != (store.Closure{}) {
		t.Errorf("an activity: %+v %v", got, err)
	}
}

func TestClosedTellsWhyAnActivityFailed(t *testing.T) {
	at := time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC)
	for _, status := range []enumspb.ActivityExecutionStatus{
		enumspb.ACTIVITY_EXECUTION_STATUS_FAILED, enumspb.ACTIVITY_EXECUTION_STATUS_TIMED_OUT,
		enumspb.ACTIVITY_EXECUTION_STATUS_CANCELED, enumspb.ACTIVITY_EXECUTION_STATUS_TERMINATED,
	} {
		for message, detail := range map[string]string{
			"the spool is gone": "the spool is gone",
			"":                  "the activity ended " + status.String(),
		} {
			d := &client.ActivityExecutionDescription{}
			d.Status, d.CloseTime = status, at
			d.RawResponse = &workflowservice.DescribeActivityExecutionResponse{
				Info: &activitypb.ActivityExecutionInfo{LastFailure: &failurepb.Failure{Message: message}}}
			c := Checker{Client: fakeClient{answers: describes{
				"x": func() (*client.ActivityExecutionDescription, error) { return d, nil }}}}
			got, err := c.Closed(t.Context(), "x", "")
			if err != nil || got.State != store.Failed || got.Detail != detail || !got.At.Equal(at) {
				t.Errorf("%s with %q: %+v %v", status, message, got, err)
			}
		}
	}
}

// An activity a worker of a traced client runs is a span of the trace that asked for it.
func TestAnActivityContinuesItsCallersTrace(t *testing.T) {
	spans, tracer := spanRecorder(t)
	opts, err := options(Config{Address: "127.0.0.1:1", Namespace: DefaultNamespace}, tracer, nil)
	if err != nil {
		t.Fatal(err)
	}
	var tracing []interceptor.WorkerInterceptor
	for _, i := range opts.Interceptors {
		tracing = append(tracing, i.(interceptor.WorkerInterceptor))
	}
	const caller, parent = "0af7651916cd43dd8448eb211c80319c", "b7ad6b7169203331"
	header, err := converter.GetDefaultDataConverter().ToPayload(map[string]string{"traceparent": "00-" + caller + "-" + parent + "-01"})
	if err != nil {
		t.Fatal(err)
	}
	var suite testsuite.WorkflowTestSuite
	suite.SetHeader(&commonpb.Header{Fields: map[string]*commonpb.Payload{"_tracer-data": header}})
	env := suite.NewTestActivityEnvironment()
	env.SetWorkerOptions(worker.Options{Interceptors: tracing})
	env.RegisterActivityWithOptions(func(context.Context) error { return nil }, activity.RegisterOptions{Name: "inventory.A"})
	if _, err := env.ExecuteActivity("inventory.A"); err != nil {
		t.Fatal(err)
	}
	ended := spans.Ended()
	if len(ended) != 1 || !strings.Contains(ended[0].Name(), "inventory.A") {
		t.Fatalf("spans %v", ended)
	}
	if got := ended[0]; got.SpanContext().TraceID().String() != caller || got.Parent().SpanID().String() != parent {
		t.Errorf("trace %s, parent %s", got.SpanContext().TraceID(), got.Parent().SpanID())
	}
}
