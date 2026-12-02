package sbfleet

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetchat"
)

// Continue posts the target, with its text and its seen_since in UTC when set, to core's POST …/crud/fleet/continue and reads the started
// workflow and its count.
func TestContinue(t *testing.T) {
	r, f := newRegistry(t, 200, `{"workflow_id":"fleet-continue-all","sessions":42}`)
	c := ChatContinue(r)
	for target, want := range map[fleetchat.ContinueTarget]string{
		{All: true}:                      `{"all":true}`,
		{MachineID: rotMachine}:          `{"machine_id":"` + rotMachine + `"}`,
		{SessionID: sid}:                 `{"session_id":"` + sid + `"}`,
		{SessionID: sid, Text: "Go on."}: `{"session_id":"` + sid + `","text":"Go on."}`,
		{All: true, SeenSince: time.Date(2026, 12, 1, 10, 0, 0, 0, time.FixedZone("x", 3600))}: `{"all":true,"seen_since":"2026-12-01T09:00:00Z"}`,
	} {
		told, err := c.Continue(context.Background(), target)
		if err != nil {
			t.Fatal(err)
		}
		got := f.last(t)
		if got.Method != "POST" || got.Path != base+"/continue" || got.Auth != "Bearer tok" || got.Body != want {
			t.Errorf("core saw %+v; want body %s", got, want)
		}
		if told.WorkflowID != "fleet-continue-all" || told.Sessions != 42 {
			t.Errorf("told %+v", told)
		}
	}
}

// Core's refusals map to fleetchat's: unknown machine or session, a bad target, and too soon
// with its retry time.
func TestContinueErrors(t *testing.T) {
	ctx := context.Background()
	for name, c := range map[string]struct {
		status int
		body   string
		want   error
	}{
		"unknown machine": {404, problem(404, "unknown-machine"), fleetchat.ErrUnknownTarget},
		"unknown session": {404, problem(404, "unknown-session"), fleetchat.ErrUnknownTarget},
		"bad target":      {422, `{"detail":"the request did not match the expected shape","errors":[]}`, fleetchat.ErrBadContinueTarget},
	} {
		r, _ := newRegistry(t, c.status, c.body)
		if _, err := ChatContinue(r).Continue(ctx, fleetchat.ContinueTarget{All: true}); !errors.Is(err, c.want) {
			t.Errorf("%s: got %v; want %v", name, err, c.want)
		}
	}
	r, _ := newRegistry(t, 429, `{"status":429,"detail":"too soon","reason":"continue-too-soon","retry_at":"2026-11-30T12:00:30.5Z"}`)
	_, err := ChatContinue(r).Continue(ctx, fleetchat.ContinueTarget{All: true})
	var soon *fleetchat.TooSoonError
	if !errors.As(err, &soon) || !soon.RetryAt.Equal(time.Date(2026, 11, 30, 12, 0, 30, 5e8, time.UTC)) {
		t.Fatalf("got %v; want a TooSoonError", err)
	}
	r, _ = newRegistry(t, 403, `{"detail":"These routes belong to another service.","reason":"wrong_caller"}`)
	if _, err := ChatContinue(r).Continue(ctx, fleetchat.ContinueTarget{All: true}); err == nil ||
		errors.Is(err, fleetchat.ErrBadContinueTarget) || errors.Is(err, fleetchat.ErrUnknownTarget) {
		t.Fatalf("got %v", err)
	}
}
