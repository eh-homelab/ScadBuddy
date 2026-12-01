package sbfleet

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetchat"
)

// ChatContinue is r as fleetchat's Continuer: core's POST …/crud/fleet/continue (#8693),
// which writes the fixed text itself and tells the target's live sessions from `rotator`.
// The body is the target alone.
func ChatContinue(r *Registry) fleetchat.Continuer { return chatContinue{r} }

type chatContinue struct{ r *Registry }

func (c chatContinue) Continue(ctx context.Context, t fleetchat.ContinueTarget) ([]fleetchat.Told, error) {
	var body any
	switch {
	case t.MachineID != "":
		body = map[string]string{"machine_id": t.MachineID}
	case t.SessionID != "":
		body = map[string]string{"session_id": t.SessionID}
	default:
		body = map[string]bool{"all": t.All}
	}
	var out struct {
		Told []fleetchat.Told `json:"told"`
	}
	err := c.r.c.do(ctx, http.MethodPost, "/continue", body, &out)
	var status *statusError
	switch {
	case errors.Is(err, ErrUnknownSession):
		return nil, fmt.Errorf("%w: %w", fleetchat.ErrUnknownTarget, err)
	case errors.As(err, &status) && status.reason == "unknown-machine":
		return nil, fmt.Errorf("%w: %w", fleetchat.ErrUnknownTarget, err)
	case errors.As(err, &status) && status.status == http.StatusUnprocessableEntity:
		return nil, fmt.Errorf("%w: %w", fleetchat.ErrBadContinueTarget, err)
	case err != nil:
		return nil, err
	}
	return out.Told, nil
}
