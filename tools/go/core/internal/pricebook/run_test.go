package pricebook

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/libraryrun"
)

// Run: what it does after an import that fails, a full batch and an error, and what it logs.

// patience is how long a test waits for what Run must do; it is never waited out on a pass.
const patience = 10 * time.Second

// scripted is a libraryrun.Starter whose every import waits for the test's answer.
type scripted struct {
	calls   chan libraryrun.Write
	answers chan error
}

func (s *scripted) Run(ctx context.Context, w libraryrun.Write) (json.RawMessage, error) {
	select {
	case s.calls <- w:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	select {
	case err := <-s.answers:
		return json.RawMessage(`{}`), err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// next is the workflow id of the import Run starts next. The import waits for an answer.
func (s *scripted) next(t *testing.T) string {
	t.Helper()
	select {
	case w := <-s.calls:
		return w.WorkflowID
	case <-time.After(patience):
		t.Fatal("no import started")
		return ""
	}
}

func (s *scripted) wantNext(t *testing.T, seq int64) {
	t.Helper()
	if got := s.next(t); got != id(seq) {
		t.Fatalf("the import %s started, want %s", got, id(seq))
	}
}

// logged keeps the records written through slog's default logger.
type logged struct {
	mu      sync.Mutex
	records []slog.Record
}

func (l *logged) Enabled(context.Context, slog.Level) bool { return true }
func (l *logged) WithAttrs([]slog.Attr) slog.Handler       { return l }
func (l *logged) WithGroup(string) slog.Handler            { return l }
func (l *logged) Handle(_ context.Context, r slog.Record) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.records = append(l.records, r.Clone())
	return nil
}

// of is how many records of level say what.
func (l *logged) of(level slog.Level, what string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	n := 0
	for _, r := range l.records {
		if r.Level == level && strings.Contains(r.Message, what) {
			n++
		}
	}
	return n
}

func capture(t *testing.T) *logged {
	t.Helper()
	before, l := slog.Default(), &logged{}
	slog.SetDefault(slog.New(l))
	t.Cleanup(func() { slog.SetDefault(before) })
	return l
}

// running starts Run and gives what stops it and waits for its end.
func running(t *testing.T, pool *pgxpool.Pool, s *scripted, o Options) (stop func()) {
	t.Helper()
	life, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		Run(life, pool, s, o)
	}()
	stop = func() {
		t.Helper()
		cancel()
		select {
		case <-done:
		case <-time.After(patience):
			t.Fatal("Run did not end with its context")
		}
	}
	t.Cleanup(stop)
	return stop
}

func until(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(patience); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("never: " + what)
		}
	}
}

func scriptedStarter() *scripted {
	return &scripted{calls: make(chan libraryrun.Write), answers: make(chan error)}
}

const (
	importFailedLog = "the price book import failed"
	otherErrorLog   = "could not apply events"
	unmigratedLog   = "waits for the API's migrations"
)

var errImport = errors.New("the library worker is out of reach")

func TestRunImportsAFailedBatchAgainAndLogsItOnce(t *testing.T) {
	pool, logs, s := start(t), capture(t), scriptedStarter()
	before := cursor(t, pool)
	first := publish(t, pool, "spool.changed", `{"retention_seconds": 0}`)
	running(t, pool, s, Options{Poll: time.Millisecond})

	for range 3 {
		s.wantNext(t, first)
		s.answers <- errImport
	}
	s.wantNext(t, first)
	if n := logs.of(slog.LevelError, importFailedLog); n != 1 {
		t.Errorf("%d errors for one batch that failed 3 times, want 1", n)
	}
	if got := cursor(t, pool); got != before {
		t.Errorf("cursor %d after the failures, want %d", got, before)
	}
	// An event that comes while the batch fails makes it another batch, which is logged too.
	second := publish(t, pool, "spool.changed", `{"retention_seconds": 0}`)
	s.answers <- errImport
	s.wantNext(t, second)
	s.answers <- errImport
	s.wantNext(t, second)
	if n := logs.of(slog.LevelError, importFailedLog); n != 2 {
		t.Errorf("%d errors for two batches that failed, want 2", n)
	}
	s.answers <- nil
	until(t, "the cursor past the batch that went through", func() bool { return cursor(t, pool) == second })
	if n := logs.of(slog.LevelError, ""); n != 2 {
		t.Errorf("%d errors, want 2", n)
	}
}

func TestRunWaitsLongerAfterEachFailureInARow(t *testing.T) {
	const poll = 40 * time.Millisecond
	pool, s := start(t), scriptedStarter()
	capture(t)
	seq := publish(t, pool, "spool.changed", `{"retention_seconds": 0}`)
	running(t, pool, s, Options{Poll: poll})
	s.wantNext(t, seq)
	// After failures 1, 2 and 3 in a row: poll, 2 poll and 4 poll at the least.
	for failures := 1; failures <= 3; failures++ {
		at := time.Now()
		s.answers <- errImport
		s.wantNext(t, seq)
		if waited := time.Since(at); waited < backoff(poll, failures) {
			t.Errorf("after failure %d the next import started in %v, want at least %v", failures, waited, backoff(poll, failures))
		}
	}
}

func TestRunReadsOnAtOnceAfterAFullBatch(t *testing.T) {
	pool, logs, s := start(t), capture(t), scriptedStarter()
	seqs := []int64{}
	for range 3 {
		seqs = append(seqs, publish(t, pool, "spool.changed", `{"retention_seconds": 0}`))
	}
	// With a Poll of an hour, only a full batch brings on the next read.
	stop := running(t, pool, s, Options{Batch: 1, Poll: time.Hour})
	for _, seq := range seqs {
		s.wantNext(t, seq)
		s.answers <- nil
	}
	until(t, "the cursor at the log's end", func() bool { return cursor(t, pool) == seqs[2] })
	// It waits out Poll now, and its context's end ends the wait.
	stop()
	if n := logs.of(slog.LevelError, ""); n != 0 {
		t.Errorf("%d errors, want none", n)
	}
}

func TestRunSaysOnceThatItWaitsForTheMigrations(t *testing.T) {
	pool, logs, s := start(t), capture(t), scriptedStarter()
	forget := func() {
		t.Helper()
		if _, err := pool.Exec(ctx, `DELETE FROM event_subscribers WHERE name = 'price_book'`); err != nil {
			t.Fatal(err)
		}
	}
	// Each Apply takes one connection of the pool, and only Run uses the pool while this waits.
	applies := func(n int64) {
		t.Helper()
		from := pool.Stat().AcquireCount()
		until(t, "more applies", func() bool { return pool.Stat().AcquireCount() >= from+n })
	}
	forget()
	running(t, pool, s, Options{Poll: time.Millisecond})
	applies(5)
	if n := logs.of(slog.LevelWarn, unmigratedLog); n != 1 {
		t.Errorf("%d warnings while the subscriber has no row, want 1", n)
	}
	// Once the row is there, it imports; without it again, it says so again.
	seq := publish(t, pool, "spool.changed", `{"retention_seconds": 0}`)
	if _, err := pool.Exec(ctx, `INSERT INTO event_subscribers (name, seq) VALUES ('price_book', $1)`, seq-1); err != nil {
		t.Fatal(err)
	}
	s.wantNext(t, seq)
	s.answers <- nil
	until(t, "the cursor past the batch", func() bool { return cursor(t, pool) == seq })
	forget()
	until(t, "a second warning", func() bool { return logs.of(slog.LevelWarn, unmigratedLog) == 2 })
	applies(5)
	if n := logs.of(slog.LevelWarn, unmigratedLog); n != 2 {
		t.Errorf("%d warnings for two waits, want 2", n)
	}
	if n := logs.of(slog.LevelError, ""); n != 0 {
		t.Errorf("%d errors, want none", n)
	}
}

// Another error, here a cursor that something else moved while the lock was held, is logged
// each time, and the batch is read again from the cursor as it stands.
func TestRunLogsAnyOtherErrorEachTime(t *testing.T) {
	pool, logs, s := start(t), capture(t), scriptedStarter()
	first := publish(t, pool, "spool.changed", `{"retention_seconds": 0}`)
	second := publish(t, pool, "spool.changed", `{"retention_seconds": 0}`)
	move := func(seq int64) {
		t.Helper()
		if _, err := pool.Exec(ctx, `UPDATE event_subscribers SET seq = $1 WHERE name = 'price_book'`, seq); err != nil {
			t.Fatal(err)
		}
	}
	running(t, pool, s, Options{Poll: time.Millisecond})
	for i, to := range []int64{first, first - 1} {
		s.wantNext(t, second)
		if n := logs.of(slog.LevelError, otherErrorLog); n != i {
			t.Errorf("%d errors after %d moved cursors", n, i)
		}
		move(to)
		s.answers <- nil
	}
	s.wantNext(t, second)
	if n := logs.of(slog.LevelError, otherErrorLog); n != 2 {
		t.Errorf("%d errors after 2 moved cursors", n)
	}
	if got := cursor(t, pool); got != first-1 {
		t.Errorf("cursor %d, want %d, where it was moved", got, first-1)
	}
	s.answers <- nil
	until(t, "the cursor past the batch", func() bool { return cursor(t, pool) == second })
}

func TestRunEndsWithItsContextDuringAnImportAndLogsNoFailure(t *testing.T) {
	pool, logs, s := start(t), capture(t), scriptedStarter()
	before := cursor(t, pool)
	seq := publish(t, pool, "spool.changed", `{"retention_seconds": 0}`)
	stop := running(t, pool, s, Options{Poll: time.Hour})
	s.wantNext(t, seq)
	stop()
	if n := logs.of(slog.LevelError, ""); n != 0 {
		t.Errorf("%d errors for an import that the shutdown ended, want none", n)
	}
	if got := cursor(t, pool); got != before {
		t.Errorf("cursor %d, want %d", got, before)
	}
	// The lock came back with it: the next replica imports the batch.
	f := &fake{}
	if !mustApply(t, pool, f, Options{}) {
		t.Error("the lock was not given back")
	}
	wantIDs(t, f.ids(), id(seq))
}
