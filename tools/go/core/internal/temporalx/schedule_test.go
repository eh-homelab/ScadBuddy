package temporalx

import (
	"context"
	"errors"
	"testing"
	"time"

	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
)

func spanRecorder(t *testing.T) (*tracetest.SpanRecorder, *sdktrace.TracerProvider) {
	t.Helper()
	spans := tracetest.NewSpanRecorder()
	tracer := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(spans))
	t.Cleanup(func() { _ = tracer.Shutdown(context.Background()) })
	return spans, tracer
}

// schedules is a Temporal with the one Schedule there, when it is not nil.
type schedules struct {
	client.Client
	there   *client.Schedule
	made    []client.ScheduleOptions
	refusal error
}

func (s *schedules) ScheduleClient() client.ScheduleClient { return fakeSchedules{s: s} }

type fakeSchedules struct {
	client.ScheduleClient
	s *schedules
}

func (f fakeSchedules) Create(_ context.Context, o client.ScheduleOptions) (client.ScheduleHandle, error) {
	if f.s.refusal != nil {
		return nil, f.s.refusal
	}
	if f.s.there != nil {
		return nil, temporal.ErrScheduleAlreadyRunning
	}
	f.s.made = append(f.s.made, o)
	return nil, nil
}

func (f fakeSchedules) GetHandle(context.Context, string) client.ScheduleHandle {
	return fakeSchedule{s: f.s}
}

type fakeSchedule struct {
	client.ScheduleHandle
	s *schedules
}

func (f fakeSchedule) Update(_ context.Context, o client.ScheduleUpdateOptions) error {
	next, err := o.DoUpdate(client.ScheduleUpdateInput{Description: client.ScheduleDescription{Schedule: *f.s.there}})
	if err != nil {
		return err
	}
	f.s.there = next.Schedule
	return nil
}

func every(d time.Duration) client.ScheduleSpec {
	return client.ScheduleSpec{Intervals: []client.ScheduleIntervalSpec{{Every: d}}}
}

func TestANewScheduleRunsOnceAtOnce(t *testing.T) {
	c := &schedules{}
	action := &client.ScheduleWorkflowAction{ID: "sweep", Workflow: "Sweep", TaskQueue: "q"}
	policy := client.SchedulePolicies{Overlap: enumspb.SCHEDULE_OVERLAP_POLICY_SKIP, CatchupWindow: time.Minute}
	if err := EnsureSchedule(t.Context(), c, "sweep", every(time.Hour), action, policy); err != nil {
		t.Fatal(err)
	}
	if len(c.made) != 1 {
		t.Fatalf("%d schedules made", len(c.made))
	}
	made := c.made[0]
	if made.ID != "sweep" || !made.TriggerImmediately || made.Action != action || made.Overlap != policy.Overlap ||
		made.CatchupWindow != policy.CatchupWindow || made.Spec.Intervals[0].Every != time.Hour {
		t.Fatalf("%+v", made)
	}
}

// A release that changes a schedule's times changes the one that is there. One an operator
// paused stays paused, with the note that says why.
func TestAScheduleThatIsThereIsBroughtUpToDateAndStaysPaused(t *testing.T) {
	old := every(24 * time.Hour)
	c := &schedules{there: &client.Schedule{
		Spec: &old, Action: &client.ScheduleWorkflowAction{Workflow: "Old"}, Policy: &client.SchedulePolicies{},
		State: &client.ScheduleState{Paused: true, Note: "while the printer moves"},
	}}
	action := &client.ScheduleWorkflowAction{ID: "sweep", Workflow: "Sweep", TaskQueue: "q"}
	policy := client.SchedulePolicies{Overlap: enumspb.SCHEDULE_OVERLAP_POLICY_BUFFER_ONE, CatchupWindow: time.Minute}
	if err := EnsureSchedule(t.Context(), c, "sweep", every(time.Hour), action, policy); err != nil {
		t.Fatal(err)
	}
	got := c.there
	if got.Spec.Intervals[0].Every != time.Hour || got.Action != action || *got.Policy != policy {
		t.Errorf("not up to date: %+v %+v %+v", got.Spec, got.Action, got.Policy)
	}
	if got.State == nil || !got.State.Paused || got.State.Note != "while the printer moves" {
		t.Errorf("the pause is lost: %+v", got.State)
	}
}

func TestAScheduleTemporalRefusesIsAnErrorAndChangesNothing(t *testing.T) {
	refusal := errors.New("no namespace")
	there := &client.Schedule{}
	c := &schedules{there: there, refusal: refusal}
	err := EnsureSchedule(t.Context(), c, "sweep", every(time.Hour), &client.ScheduleWorkflowAction{}, client.SchedulePolicies{})
	if !errors.Is(err, refusal) || c.there != there {
		t.Fatalf("%v", err)
	}
}

// A Temporal that is away at the start is asked again until it answers, and a try that hangs
// is given up for the next one.
func TestKeepScheduleTriesUntilItIsMade(t *testing.T) {
	tries := 0
	KeepSchedule(t.Context(), "sweep", "sweep", time.Millisecond, func(ctx context.Context) error {
		tries++
		switch tries {
		case 1:
			return errors.New("away")
		case 2:
			select {
			case <-ctx.Done():
			case <-time.After(10 * time.Second):
				t.Error("a try that hangs is never given up")
			}
			return ctx.Err()
		}
		return nil
	})
	if tries != 3 {
		t.Fatalf("%d tries", tries)
	}
}

func TestKeepScheduleStopsWithItsContext(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	tries := make(chan struct{}, 2)
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		KeepSchedule(ctx, "sweep", "sweep", time.Hour, func(context.Context) error {
			tries <- struct{}{}
			return errors.New("away")
		})
	}()
	<-tries
	cancel()
	select {
	case <-stopped:
	case <-time.After(10 * time.Second):
		t.Fatal("it goes on after its context")
	}
	if len(tries) != 0 {
		t.Fatal("it tried again after its context")
	}
}
