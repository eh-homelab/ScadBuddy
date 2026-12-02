package temporalx

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
)

// EnsureSchedule makes the Schedule id, which also runs its action once now, or brings an
// existing one to spec, action and policy. An operator's pause stays.
func EnsureSchedule(ctx context.Context, c client.Client, id string, spec client.ScheduleSpec,
	action *client.ScheduleWorkflowAction, policy client.SchedulePolicies) error {
	_, err := c.ScheduleClient().Create(ctx, client.ScheduleOptions{
		ID:                 id,
		Spec:               spec,
		Action:             action,
		Overlap:            policy.Overlap,
		CatchupWindow:      policy.CatchupWindow,
		TriggerImmediately: true,
	})
	if !errors.Is(err, temporal.ErrScheduleAlreadyRunning) {
		return err
	}
	return c.ScheduleClient().GetHandle(ctx, id).Update(ctx, client.ScheduleUpdateOptions{
		DoUpdate: func(in client.ScheduleUpdateInput) (*client.ScheduleUpdate, error) {
			s := in.Description.Schedule
			s.Spec, s.Action, s.Policy = &spec, action, &policy
			return &client.ScheduleUpdate{Schedule: &s}, nil
		},
	})
}

// KeepSchedule calls ensure until it succeeds or ctx ends, each try bounded by wait and wait
// apart. A Temporal out of reach at the start does not stop core. what names the Schedule in
// the log.
func KeepSchedule(ctx context.Context, what, id string, wait time.Duration, ensure func(context.Context) error) {
	for {
		try, cancel := context.WithTimeout(ctx, wait)
		err := ensure(try)
		cancel()
		if err == nil {
			slog.InfoContext(ctx, "the "+what+" schedule is in place", "schedule", id)
			return
		}
		slog.WarnContext(ctx, "the "+what+" schedule could not be made; trying again", "error", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}
