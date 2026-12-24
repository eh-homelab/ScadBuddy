package eventrules

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Subscriber is the row in event_subscribers.
const Subscriber = "event_rules"

// MaxBackoff is the longest Run waits after failures in a row.
const MaxBackoff = 5 * time.Minute

// Signaler gives a rule's workflow the events it wants, and starts it when it does not run.
type Signaler interface {
	Signal(ctx context.Context, rule Rule, events []Event) error
}

// Options say how the subscriber reads. The zero value takes the defaults.
type Options struct {
	// Batch is the most events one Apply reads; 500 when 0.
	Batch int
	// Poll is how long Run waits after a short batch or an error; 2 s when 0.
	Poll time.Duration
	// Timeout bounds each signal; 30 s when 0.
	Timeout time.Duration
}

func (o Options) withDefaults() Options {
	if o.Batch <= 0 {
		o.Batch = 500
	}
	if o.Poll <= 0 {
		o.Poll = 2 * time.Second
	}
	if o.Timeout <= 0 {
		o.Timeout = 30 * time.Second
	}
	return o
}

// LockKey is the session advisory lock (pg_try_advisory_lock(hashtextextended(key, 0))) that
// one replica at a time holds while it applies, as pricebook.LockKey is.
func LockKey() string { return "event_subscribers:" + Subscriber }

// errNoSubscriber is an Apply before the migration made the subscriber's row.
var errNoSubscriber = fmt.Errorf("eventrules: event_subscribers has no subscriber %q", Subscriber)

// Apply reads at most Batch events past the cursor, signals each rule's workflow with those it
// wants, and then moves the cursor past the batch. A signal that fails leaves the cursor where
// it was, so the batch is sent again: a workflow drops an event it had (Window). It gives how
// many events the cursor passed; 0 when another replica holds the lock.
//
// It holds no transaction while it signals: each read and the cursor's move are statements of
// their own.
func Apply(ctx context.Context, pool *pgxpool.Pool, to Signaler, rules []Rule, o Options) (read int, err error) {
	o = o.withDefaults()
	conn, err := pool.Acquire(ctx)
	if err != nil {
		return 0, err
	}
	defer conn.Release()
	var held bool
	if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock(hashtextextended($1, 0))`, LockKey()).Scan(&held); err != nil {
		return 0, err
	}
	if !held {
		return 0, nil // another replica applies
	}
	defer func() {
		if _, err := conn.Exec(context.WithoutCancel(ctx), `SELECT pg_advisory_unlock(hashtextextended($1, 0))`, LockKey()); err != nil {
			// The session's end gives the lock back: the pool drops a closed connection.
			_ = conn.Conn().Close(context.WithoutCancel(ctx))
		}
	}()
	var cursor int64
	err = conn.QueryRow(ctx, `SELECT seq FROM event_subscribers WHERE name = $1`, Subscriber).Scan(&cursor)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, errNoSubscriber
	}
	if err != nil {
		return 0, err
	}
	batch, last, read, err := readBatch(ctx, conn, cursor, o.Batch, kinds(rules))
	if err != nil || read == 0 {
		return 0, err
	}
	for _, rule := range rules {
		var events []Event
		for _, e := range batch {
			if taken, ok := rule.take(e); ok {
				events = append(events, taken)
			}
		}
		if len(events) == 0 {
			continue
		}
		wait, cancel := context.WithTimeout(ctx, o.Timeout)
		err := to.Signal(wait, rule, events)
		cancel()
		if err != nil {
			return 0, fmt.Errorf("eventrules: signal the rule %s of the batch to event %d: %w", rule.Name, last, err)
		}
	}
	// Only from the cursor this apply read: the lock keeps every other apply out, so a cursor
	// that moved meanwhile is a fault, and the batch is read again.
	tag, err := conn.Exec(ctx, `UPDATE event_subscribers SET seq = $2, updated_at = clock_timestamp()
		WHERE name = $1 AND seq = $3`, Subscriber, last, cursor)
	if err != nil {
		return 0, err
	}
	if tag.RowsAffected() == 0 {
		return 0, fmt.Errorf("eventrules: the cursor of %q moved from %d while the lock was held", Subscriber, cursor)
	}
	return read, nil
}

// readBatch reads the next limit events after cursor: how many there are, the last one's seq,
// and those of kinds.
func readBatch(ctx context.Context, conn *pgxpool.Conn, cursor int64, limit int, kinds []string) (out []row, last int64, read int, err error) {
	res, err := conn.Query(ctx, `WITH batch AS (SELECT seq, kind, at, payload FROM events WHERE seq > $1 ORDER BY seq LIMIT $2),
		whole AS (SELECT count(*)::int AS n, coalesce(max(seq), 0) AS last FROM batch)
		SELECT w.n, w.last, b.seq, b.kind, b.at, b.payload
		FROM whole w LEFT JOIN batch b ON b.kind = ANY($3) ORDER BY b.seq`, cursor, limit, kinds)
	if err != nil {
		return nil, 0, 0, err
	}
	defer res.Close()
	for res.Next() {
		var seq *int64
		var kind *string
		var at *time.Time
		var payload []byte
		if err := res.Scan(&read, &last, &seq, &kind, &at, &payload); err != nil {
			return nil, 0, 0, err
		}
		if seq == nil {
			continue
		}
		e := row{seq: *seq, kind: *kind, at: at.UTC()}
		if err := json.Unmarshal(payload, &e.payload); err != nil {
			return nil, 0, 0, fmt.Errorf("eventrules: event %d: %w", *seq, err)
		}
		out = append(out, e)
	}
	return out, last, read, res.Err()
}

// unmigrated is an Apply error that the API's migrations have not run yet.
func unmigrated(err error) bool {
	var pg *pgconn.PgError
	return errors.Is(err, errNoSubscriber) || errors.As(err, &pg) && (pg.Code == "42P01" || pg.Code == "42703")
}

// backoff is how long Run waits after failures Applies failed in a row: Poll, doubling with
// each failure after the first, at most MaxBackoff.
func backoff(poll time.Duration, failures int) time.Duration {
	wait := poll
	for i := 1; i < failures && wait < MaxBackoff; i++ {
		wait *= 2
	}
	return min(wait, MaxBackoff)
}

// Run applies until ctx ends: at once while a batch comes back full, else after Poll. Every
// replica runs it, and one at a time applies (LockKey). Before the API's migrations have made
// the cursor it says so once. Any other error is logged, and the next Apply waits backoff.
func Run(ctx context.Context, pool *pgxpool.Pool, to Signaler, rules []Rule, o Options) {
	o = o.withDefaults()
	waiting := false
	failures := 0
	for {
		read, err := Apply(ctx, pool, to, rules, o)
		wait := o.Poll
		switch {
		case ctx.Err() != nil:
			return
		case err == nil:
			waiting, failures = false, 0
			if read >= o.Batch {
				continue
			}
		case unmigrated(err):
			failures = 0
			if !waiting {
				slog.WarnContext(ctx, "the event rules' subscriber waits for the API's migrations",
					"subscriber", Subscriber, "error", err.Error())
				waiting = true
			}
		default:
			waiting = false
			failures++
			wait = backoff(o.Poll, failures)
			slog.ErrorContext(ctx, "the event rules' subscriber could not apply events",
				"subscriber", Subscriber, "failures", failures, "error", err.Error())
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}
