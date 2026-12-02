package rotator

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"
)

// A call that a sent call enqueues while the outbox is full is kept, and each warning names a
// call that is really dropped: it is gone from the outbox after the flush.
func TestAFullOutboxDropsTheCallItNamesWhileFlushing(t *testing.T) {
	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	r := &Rotator{o: Options{Now: func() time.Time { return now }}}
	nop := func(context.Context) error { return nil }
	for i := range outboxMax - 1 {
		r.outbox = append(r.outbox, &item{what: fmt.Sprintf("waiting %d", i), send: nop, first: now, next: now.Add(time.Hour)})
	}
	// The one due call, the newest, enqueues another while it is sent.
	r.enqueue("due", func(context.Context) error {
		r.enqueue("enqueued while flushing", nop)
		return nil
	})
	r.flushOnce(context.Background())
	r.enqueue("one more", nop)

	if len(r.outbox) != outboxMax {
		t.Fatalf("%d calls queued, want %d", len(r.outbox), outboxMax)
	}
	queued := map[string]bool{}
	for _, it := range r.outbox {
		queued[it.what] = true
	}
	if !queued["enqueued while flushing"] || !queued["one more"] {
		t.Fatalf("a new call was dropped:\n%s", logs.String())
	}
	var named []string
	for _, line := range strings.Split(logs.String(), "\n") {
		if i := strings.Index(line, "what="); i >= 0 && strings.Contains(line, "the oldest is dropped") {
			named = append(named, strings.Trim(line[i+len("what="):], `"`))
		}
	}
	if len(named) != 1 || named[0] != "waiting 0" || queued["waiting 0"] {
		t.Fatalf("named as dropped %q, want only \"waiting 0\", gone from the outbox:\n%s", named, logs.String())
	}
}
