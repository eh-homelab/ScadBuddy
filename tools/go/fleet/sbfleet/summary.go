package sbfleet

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetchat"
)

// ChatSummaries is r as fleetchat's Summaries: core's PUT …/crud/fleet/sessions/{id}/summary
// (#8613), which trims and checks the text again and keeps it on the session. The body is the
// text alone; nil sends an empty text, which clears the summary.
func ChatSummaries(r *Registry) fleetchat.Summaries { return chatSummaries{r} }

type chatSummaries struct{ r *Registry }

func (c chatSummaries) SetSummary(ctx context.Context, sessionID string, text *string) (fleetchat.SummaryInfo, error) {
	body := map[string]string{"text": ""}
	if text != nil {
		body["text"] = *text
	}
	var out fleetchat.SummaryInfo
	err := c.r.c.do(ctx, http.MethodPut, "/sessions/"+url.PathEscape(sessionID)+"/summary", body, &out)
	var status *statusError
	if errors.As(err, &status) && status.status == http.StatusUnprocessableEntity {
		return fleetchat.SummaryInfo{}, fmt.Errorf("%w: %w", fleetchat.ErrBadSummary, err)
	}
	if err != nil {
		return fleetchat.SummaryInfo{}, err
	}
	return out, nil
}
