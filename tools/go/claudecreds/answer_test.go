package claudecreds

import (
	"path/filepath"
	"testing"
	"time"
)

// An answer is an assistant entry with no API error: the post-rotation check's pass (#7990).
func TestParseAnswer(t *testing.T) {
	for _, c := range []struct {
		file string
		ok   bool
	}{
		{"assistant.jsonl", true},
		{"user.jsonl", false},
		{"rate_limit_usage_limit.jsonl", false},
		{"server_error.jsonl", false},
		{"billing_error.jsonl", false},
	} {
		ev, ok := ParseAnswer(fixture(t, c.file))
		if ok != c.ok {
			t.Fatalf("%s: ok %v, want %v", c.file, ok, c.ok)
		}
		if ok && (ev.Kind != KindAnswer || ev.UUID != "00000000-0000-4000-8000-000000000005" ||
			!ev.Timestamp.Equal(time.Date(2026, 10, 17, 19, 51, 28, 847e6, time.UTC)) ||
			ev.SessionID != "11111111-1111-4111-8111-111111111111") {
			t.Fatalf("answer %+v", ev)
		}
	}
}

// Only a Tail with Answers set returns answers, beside the credential events.
func TestTailReturnsAnswersOnlyWhenAsked(t *testing.T) {
	path := filepath.Join(t.TempDir(), "s.jsonl")
	appendFile(t, path, line(fixture(t, "user.jsonl")))
	plain, asked := newTail(t, path), newTail(t, path)
	asked.Answers = true
	wantCats(t, poll(t, plain))
	wantCats(t, poll(t, asked))
	appendFile(t, path, line(fixture(t, "assistant.jsonl")), line(fixture(t, "rate_limit_usage_limit.jsonl")))
	wantCats(t, poll(t, plain), "rate_limit")
	events, err := asked.Poll()
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 2 || events[0].Kind != KindAnswer || events[1].Kind != KindRateLimit {
		t.Fatalf("events %+v", events)
	}
}
