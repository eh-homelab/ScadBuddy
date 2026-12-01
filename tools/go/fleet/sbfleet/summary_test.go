package sbfleet

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetchat"
)

// SetSummary puts the text alone to core's PUT …/crud/fleet/sessions/{id}/summary; nil sends
// an empty text, which clears it.
func TestChatSummaries(t *testing.T) {
	r, f := newRegistry(t, 200, `{"session_id":"`+sid+`","summary":"Working on #8613.","summary_updated_at":"2026-12-01T11:00:00.5Z"}`)
	text := "Working on #8613."
	info, err := ChatSummaries(r).SetSummary(context.Background(), sid, &text)
	if err != nil {
		t.Fatal(err)
	}
	got := f.last(t)
	if got.Method != "PUT" || got.Path != base+"/sessions/"+sid+"/summary" || got.Auth != "Bearer tok" ||
		got.Body != `{"text":"Working on #8613."}` {
		t.Fatalf("core saw %+v", got)
	}
	if info.SessionID != sid || info.Summary == nil || *info.Summary != text ||
		info.SummaryUpdatedAt == nil || !info.SummaryUpdatedAt.Equal(time.Date(2026, 12, 1, 11, 0, 0, 5e8, time.UTC)) {
		t.Fatalf("read %+v", info)
	}
	if _, err := ChatSummaries(r).SetSummary(context.Background(), sid, nil); err != nil {
		t.Fatal(err)
	}
	if got := f.last(t); got.Body != `{"text":""}` {
		t.Fatalf("a clear sent %s", got.Body)
	}
}

func TestChatSummariesErrors(t *testing.T) {
	text := "x"
	for name, c := range map[string]struct {
		status int
		body   string
		want   error
	}{
		"unknown session": {404, problem(404, "unknown-session"), ErrUnknownSession},
		"a bad summary":   {422, `{"detail":"the request did not match the expected shape","errors":[]}`, fleetchat.ErrBadSummary},
	} {
		r, _ := newRegistry(t, c.status, c.body)
		if _, err := ChatSummaries(r).SetSummary(context.Background(), sid, &text); !errors.Is(err, c.want) {
			t.Errorf("%s: got %v; want %v", name, err, c.want)
		}
	}
}

// The view carries each session's summary.
func TestChatRegistryCarriesTheSummary(t *testing.T) {
	session := strings.Replace(sessionJSON, `"handle":"0a1b2c3d",`,
		`"handle":"0a1b2c3d","summary":"Reviewing.","summary_updated_at":"2026-12-01T11:00:00Z",`, 1)
	if session == sessionJSON {
		t.Fatal("the fixture did not change")
	}
	r, _ := newRegistry(t, 200, `{"sessions":[`+session+`],"more":false}`)
	list, _, err := ChatRegistry(r).Sessions(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].Summary == nil || *list[0].Summary != "Reviewing." || list[0].SummaryUpdatedAt == nil {
		t.Fatalf("read %+v", list)
	}
}
