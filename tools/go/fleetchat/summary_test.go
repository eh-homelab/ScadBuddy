package fleetchat

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type summaryCall struct {
	session string
	text    *string
}

type fakeSummaries struct {
	calls []summaryCall
	err   error
}

func (f *fakeSummaries) SetSummary(_ context.Context, sessionID string, text *string) (SummaryInfo, error) {
	f.calls = append(f.calls, summaryCall{sessionID, text})
	if f.err != nil {
		return SummaryInfo{}, f.err
	}
	at := time.Date(2026, 12, 1, 11, 0, 0, 0, time.UTC)
	return SummaryInfo{SessionID: sessionID, Summary: text, SummaryUpdatedAt: &at}, nil
}

func newSummaryHarness(t *testing.T, sums Summaries) *harness {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	h := &harness{ctx: ctx, store: newFakeStore(), bus: newFakeBus()}
	svc := NewService(h.store, h.bus, DefaultConfig()).WithSummaries(sums)
	srv, _ := newServer(ctx, svc, "fleetchat-test", "0", false)
	st, ct := mcp.NewInMemoryTransports()
	ss, err := srv.Connect(ctx, st, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ss.Close() })
	h.client, err = mcp.NewClient(&mcp.Implementation{Name: "test", Version: "0"}, nil).Connect(ctx, ct, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = h.client.Close() })
	return h
}

func TestSetSummaryTool(t *testing.T) {
	sums := &fakeSummaries{}
	h := newSummaryHarness(t, sums)
	res, err := h.client.ListTools(h.ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(res.Tools, func(tool *mcp.Tool) bool { return tool.Name == "fleet_set_summary" }) {
		t.Fatal("fleet_set_summary is not listed with a summaries host")
	}
	text := h.mustCall(t, "fleet_set_summary", map[string]any{"session_id": sidA, "text": "  Working on #8613.\nTests next. \n"})
	var got SummaryInfo
	if err := json.Unmarshal([]byte(text), &got); err != nil {
		t.Fatalf("%v: %s", err, text)
	}
	if got.SessionID != sidA || got.Summary == nil || *got.Summary != "Working on #8613.\nTests next." || got.SummaryUpdatedAt == nil {
		t.Fatalf("answer %s", text)
	}
	if len(sums.calls) != 1 || sums.calls[0].session != sidA || *sums.calls[0].text != "Working on #8613.\nTests next." {
		t.Fatalf("calls %+v", sums.calls)
	}
	if _, ok := h.store.agents[sidA]; !ok {
		t.Error("fleet_set_summary did not touch the caller")
	}

	// An empty or blank text clears it.
	h.mustCall(t, "fleet_set_summary", map[string]any{"session_id": sidA, "text": " \n "})
	if len(sums.calls) != 2 || sums.calls[1].text != nil {
		t.Fatalf("a blank text is no clear: %+v", sums.calls)
	}

	for name, args := range map[string]map[string]any{
		"a bad session id": {"session_id": "nope", "text": "x"},
		"too long":         {"session_id": sidA, "text": strings.Repeat("a", MaxSummary+1)},
		"a tab":            {"session_id": sidA, "text": "a\tb"},
		"an ESC":           {"session_id": sidA, "text": "\x1b[31mred"},
		"a C1":             {"session_id": sidA, "text": "a\u0085b"},
	} {
		if res := h.call(t, "fleet_set_summary", args); !res.IsError {
			t.Errorf("%s: no tool error", name)
		}
	}
	if len(sums.calls) != 2 {
		t.Fatalf("a refused text reached the host: %+v", sums.calls)
	}
	h.mustCall(t, "fleet_set_summary", map[string]any{"session_id": sidA, "text": strings.Repeat("é", MaxSummary)})

	sums.err = errors.New("no fleet session has that id")
	if res := h.call(t, "fleet_set_summary", map[string]any{"session_id": sidA, "text": "x"}); !res.IsError {
		t.Error("the host's refusal is no tool error")
	}
}

func TestSetSummaryNeedsAHost(t *testing.T) {
	svc := NewService(newFakeStore(), newFakeBus(), DefaultConfig())
	if _, err := svc.SetSummary(context.Background(), sidA, "x"); !errors.Is(err, ErrNoSummaries) {
		t.Fatalf("got %v; want ErrNoSummaries", err)
	}
}

// fleet_sessions and the sessions view carry each session's summary as data.
func TestSessionsCarryTheSummary(t *testing.T) {
	now := time.Now().UTC()
	sessions := registrySessions(now)
	sessions[0].Summary = ptr("Reviewing the fleet page.")
	sessions[0].SummaryUpdatedAt = ptr(now)
	h := newRegistryHarness(t, &fakeRegistry{sessions: sessions}, now)
	text := h.mustCall(t, "fleet_sessions", map[string]any{"session_id": sidA})
	_, body, _ := strings.Cut(text, "\n")
	var page struct {
		Sessions []map[string]any `json:"sessions"`
	}
	if err := json.Unmarshal([]byte(body), &page); err != nil {
		t.Fatal(err)
	}
	if page.Sessions[0]["summary"] != "Reviewing the fleet page." || page.Sessions[0]["summary_updated_at"] == nil {
		t.Fatalf("no summary in %s", body)
	}
}
