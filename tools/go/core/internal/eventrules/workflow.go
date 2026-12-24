package eventrules

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"time"

	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"
)

const (
	// WindowWorkflow and MatchActivity are the registered names.
	WindowWorkflow = "event_rules.window"
	MatchActivity  = "event_rules.match"
	// EventsSignal carries a []Event.
	EventsSignal = "events"
)

// WorkflowID is the id of rule's one workflow.
func WorkflowID(rule string) string { return "event-window-" + rule }

// WindowInput is the workflow's input. Held, Last and Owed are what a run hands its next one.
type WindowInput struct {
	Rule   string        `json:"rule"`
	Window time.Duration `json:"window"`
	Held   []Event       `json:"held,omitempty"`
	Last   int64         `json:"last,omitempty"`
	// Owed is that the last look failed, and none has followed it.
	Owed bool `json:"owed,omitempty"`
}

// MatchInput is the activity's input: the events of the window, oldest first.
type MatchInput struct {
	Rule   string  `json:"rule"`
	Events []Event `json:"events"`
}

// MatchResult is what one look found.
type MatchResult struct {
	New     int  `json:"new"`
	Shown   int  `json:"shown"`
	Changed bool `json:"changed"`
}

// Window is the workflow WindowWorkflow: a rule's memory of the last WindowInput.Window. The
// first event starts it (Temporal.Signal). It adds the events each signal brings, leaves out
// one it had (the subscriber sends a batch again when it could not move its cursor), runs
// MatchActivity over all it holds, and then forgets the events older than the window before the
// newest. It ends when no event came for a window's length. When the last look failed, it looks
// once more before it ends.
//
// Events that arrive late, after an outage, are matched before any is forgotten, so a batch
// that spans hours still gives its matches.
func Window(ctx workflow.Context, in WindowInput) error {
	signals := workflow.GetSignalChannel(ctx, EventsSignal)
	held, last, owed := in.Held, in.Last, in.Owed
	for {
		var batch []Event
		final := false
		if ok, _ := signals.ReceiveWithTimeout(ctx, in.Window, &batch); !ok {
			if err := ctx.Err(); err != nil {
				return err
			}
			if signals.Len() > 0 {
				continue // a signal came with the timer
			}
			if !owed {
				return nil
			}
			final = true
		}
		fresh := final
		for more := true; more; {
			for _, e := range batch {
				if e.Seq > last {
					held, last, fresh = append(held, e), e.Seq, true
				}
			}
			batch = nil
			more = signals.ReceiveAsync(&batch)
		}
		if fresh {
			look := workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
				StartToCloseTimeout: 30 * time.Second,
				// A look that fails for a whole window is given up, so a rule that cannot read one
				// match does not stop every later one: its events are held for the next look, and
				// when no event brings one, for the look before the workflow ends.
				ScheduleToCloseTimeout: in.Window,
				RetryPolicy: &temporal.RetryPolicy{
					InitialInterval: time.Second, BackoffCoefficient: 2, MaximumInterval: time.Minute,
				},
			})
			err := workflow.ExecuteActivity(look, MatchActivity, MatchInput{Rule: in.Rule, Events: held}).Get(ctx, nil)
			if err != nil {
				if temporal.IsCanceledError(err) {
					return err
				}
				workflow.GetLogger(ctx).Error("an event rule's look failed", "rule", in.Rule, "events", len(held), "error", err)
			}
			held, owed = within(held, in.Window), err != nil
			if final && signals.Len() == 0 {
				return nil
			}
		}
		if workflow.GetInfo(ctx).GetContinueAsNewSuggested() && signals.Len() == 0 {
			return workflow.NewContinueAsNewError(ctx, WindowWorkflow,
				WindowInput{Rule: in.Rule, Window: in.Window, Held: held, Last: last, Owed: owed})
		}
	}
}

// within are the events of the last window before the newest one.
func within(events []Event, window time.Duration) []Event {
	var newest time.Time
	for _, e := range events {
		if e.At.After(newest) {
			newest = e.At
		}
	}
	return slices.DeleteFunc(slices.Clone(events), func(e Event) bool { return e.At.Before(newest.Add(-window)) })
}

// Client is what Temporal needs of a Temporal client.
type Client interface {
	SignalWithStartWorkflow(ctx context.Context, workflowID, signalName string, signalArg any,
		options client.StartWorkflowOptions, workflow any, workflowArgs ...any) (client.WorkflowRun, error)
}

// Temporal is the Signaler of a Temporal server: Signal-With-Start on Queue, so the first
// event starts the rule's workflow and the next ones reach the one that runs.
type Temporal struct {
	Client Client
	Queue  string
}

// Signal is Signaler's.
func (t Temporal) Signal(ctx context.Context, rule Rule, events []Event) error {
	_, err := t.Client.SignalWithStartWorkflow(ctx, WorkflowID(rule.Name), EventsSignal, events, client.StartWorkflowOptions{
		TaskQueue:             t.Queue,
		WorkflowIDReusePolicy: enumspb.WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE,
	}, WindowWorkflow, WindowInput{Rule: rule.Name, Window: rule.Window})
	return err
}

// Activity is Look as the activity MatchActivity.
func (s *Offers) Activity(ctx context.Context, in MatchInput) (MatchResult, error) {
	got, err := s.Look(ctx, in.Rule, in.Events)
	if err != nil {
		slog.WarnContext(ctx, "an event rule could not look for matches", "rule", in.Rule, "error", err.Error())
		return MatchResult{}, err
	}
	if got.New > 0 || got.Changed {
		slog.InfoContext(ctx, "an event rule's offers changed", "rule", in.Rule, "events", len(in.Events),
			"new", got.New, "shown", got.Shown)
	}
	return got, nil
}

// Registry is what Register needs of a Temporal worker.
type Registry interface {
	RegisterWorkflowWithOptions(any, workflow.RegisterOptions)
	RegisterActivityWithOptions(any, activity.RegisterOptions)
}

// Register registers the workflow and its activity on w.
func Register(w Registry, s *Offers) {
	w.RegisterWorkflowWithOptions(Window, workflow.RegisterOptions{Name: WindowWorkflow})
	w.RegisterActivityWithOptions(s.Activity, activity.RegisterOptions{Name: MatchActivity})
}

func errNoRule(name string) error { return fmt.Errorf("eventrules: no rule %q", name) }
