package sbfleet

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetchat"
)

// ChatContinue is r as fleetchat's Continuer: core's POST …/crud/fleet/continue (#8693),
// which writes the fixed text itself, starts the target's workflow that tells its live
// sessions from `rotator` (#9633), and answers at once. The body is the target, with
// seen_since and text when it has them.
func ChatContinue(r *Registry) fleetchat.Continuer { return chatContinue{r} }

type chatContinue struct{ r *Registry }

func (c chatContinue) Continue(ctx context.Context, t fleetchat.ContinueTarget) (fleetchat.Continued, error) {
	body := map[string]any{}
	switch {
	case t.MachineID != "":
		body["machine_id"] = t.MachineID
	case t.SessionID != "":
		body["session_id"] = t.SessionID
	default:
		body["all"] = t.All
	}
	if t.Text != "" {
		body["text"] = t.Text
	}
	if !t.SeenSince.IsZero() {
		body["seen_since"] = t.SeenSince.UTC().Format(time.RFC3339Nano)
	}
	var out fleetchat.Continued
	err := c.r.c.do(ctx, http.MethodPost, "/continue", body, &out)
	var status *statusError
	switch {
	case errors.Is(err, ErrUnknownSession):
		return fleetchat.Continued{}, fmt.Errorf("%w: %w", fleetchat.ErrUnknownTarget, err)
	case errors.As(err, &status) && status.reason == "unknown-machine":
		return fleetchat.Continued{}, fmt.Errorf("%w: %w", fleetchat.ErrUnknownTarget, err)
	case errors.As(err, &status) && status.status == http.StatusUnprocessableEntity:
		return fleetchat.Continued{}, fmt.Errorf("%w: %w", fleetchat.ErrBadContinueTarget, err)
	case err != nil:
		return fleetchat.Continued{}, err
	}
	return out, nil
}
