package fleet

import (
	"encoding/json"
	"testing"
	"time"
)

// Once a rotation is over, a pending session that was told (it has an at) reads as no-answer,
// and a pending session that was never told (no at) reads as unreachable. A result past
// pending does not change.
func TestCloseStaleSplitsPendingByAt(t *testing.T) {
	raw := []byte(`[
		{"session_id": "told", "result": "pending", "at": "2026-11-28T12:00:05Z"},
		{"session_id": "never", "result": "pending", "at": null},
		{"session_id": "passed", "result": "passed", "at": "2026-11-28T12:00:05Z"}]`)
	created := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)

	out, err := CloseStale(raw, created, created.Add(continueMaxAge+checkGrace+time.Second))
	if err != nil {
		t.Fatal(err)
	}
	var sessions []toldSession
	if err := json.Unmarshal(out, &sessions); err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, s := range sessions {
		got[s.SessionID] = s.Result
	}
	want := map[string]string{"told": "no-answer", "never": "unreachable", "passed": "passed"}
	for id, result := range want {
		if got[id] != result {
			t.Errorf("session %s: got %q, want %q", id, got[id], result)
		}
	}

	// A rotation that is not over yet reads as stored.
	same, err := CloseStale(raw, created, created.Add(continueMaxAge+checkGrace))
	if err != nil {
		t.Fatal(err)
	}
	if string(same) != string(raw) {
		t.Errorf("a rotation still open changed: %s", same)
	}
}
