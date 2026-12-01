// Package pricebook is the price_book subscriber (#9301, costing design §4). It reads the
// event log from its durable cursor (event_subscribers, name price_book), as
// internal/history does. When a batch holds a spool.changed or spool_type.changed event, or
// a settings.changed event of a section in priceSections (or one that names no section),
// and the setting price_book_auto_update is on, it runs the Python
// activity price_book_import once through libraryrun, and moves the cursor past the batch
// only after the import succeeded. The cursor's row lock lets one replica apply at a time,
// so imports follow one another. A failed import moves no cursor: the next poll runs the
// batch again, and the import is idempotent.
//
// The transaction that holds the cursor's row lock while the import runs reads only the
// event log and the settings, with no lock but the cursor's: the import writes filaments
// and reads the spools in other connections, and must not wait for it. The subscriber holds
// one pool connection and its cursor transaction for the length of the import.
//
// Two imports can overlap after a wait timeout: an activity started late can still run while
// the next batch starts a new workflow id. Each import reads the spools as they are when it
// runs, so the next event corrects the book.
package pricebook

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/libraryrun"
)

// Activity is the Python activity that imports the price book from the spools.
const Activity = "price_book_import"

// SettingAutoUpdate names the setting that turns the import on and off.
const SettingAutoUpdate = "price_book_auto_update"

// The kinds that start an import. A settings.changed starts one only when its section is in
// priceSections, or it names none. Every other event only moves the cursor.
var importKinds = []string{"spool.changed", "spool_type.changed"}

// priceSections are the settings.changed sections (core/events.py SettingsSection) whose
// writes can hold price_book_spool_cost, price_book_auto_update,
// filament_default_cost_per_kg or orders_currency: SettingsStore.save publishes them all
// as connection.
var priceSections = []string{"connection"}

// MaxBackoff is the longest Run waits after failures in a row.
const MaxBackoff = 5 * time.Minute

// Options say which cursor to move and how. The zero value takes the defaults.
type Options struct {
	// Name is the subscriber's row in event_subscribers; "price_book" when empty.
	Name string
	// Batch is the most events one Apply reads; 500 when 0.
	Batch int
	// Poll is how long Run waits after a short batch or an error; 2 s when 0.
	Poll time.Duration
	// Timeout is the import's start-to-close timeout; 120 s when 0.
	Timeout time.Duration
	// AutoUpdate is SCADBUDDY_PRICE_BOOK_AUTO_UPDATE as ParseAutoUpdate reads it; nil is
	// none, and then the import is on. A settings row beats it.
	AutoUpdate *bool
}

func (o Options) withDefaults() Options {
	if o.Name == "" {
		o.Name = "price_book"
	}
	if o.Batch <= 0 {
		o.Batch = 500
	}
	if o.Poll <= 0 {
		o.Poll = 2 * time.Second
	}
	if o.Timeout <= 0 {
		o.Timeout = 120 * time.Second
	}
	return o
}

// ParseAutoUpdate reads SCADBUDDY_PRICE_BOOK_AUTO_UPDATE as pydantic reads a bool: one of
// 1, t, true, y, yes, on, 0, f, false, n, no, off, in any case, with no space around it.
// Empty is none (nil). Core checks it at its start, so a bad value refuses the start.
func ParseAutoUpdate(text string) (*bool, error) {
	if text == "" {
		return nil, nil
	}
	v, ok := pyBool(text)
	if !ok {
		return nil, fmt.Errorf("pricebook: %q is not a bool", truncate(text))
	}
	return &v, nil
}

func pyBool(text string) (bool, bool) {
	switch strings.ToLower(text) {
	case "1", "t", "true", "y", "yes", "on":
		return true, true
	case "0", "f", "false", "n", "no", "off":
		return false, true
	}
	return false, false
}

// importFailed is an Apply whose import failed: the batch ending at seq stays unread.
type importFailed struct {
	seq int64
	err error
}

func (e *importFailed) Error() string {
	return fmt.Sprintf("pricebook: the import of the batch to event %d failed: %v", e.seq, e.err)
}

func (e *importFailed) Unwrap() error { return e.err }

// Apply reads, in one transaction, at most Batch events past the cursor. When any of them
// starts an import and the import is on, it runs the import with the workflow id
// price-book-import:<the batch's last seq> and waits for it. It then moves the cursor past
// every event it read and commits. A failed import rolls back: the cursor stays. ran says
// whether an import ran; it is false when another replica holds the cursor.
func Apply(ctx context.Context, pool *pgxpool.Pool, run libraryrun.Starter, o Options) (ran bool, err error) {
	_, ran, err = apply(ctx, pool, run, o.withDefaults())
	return ran, err
}

// apply is Apply that also says how many events the cursor passed.
func apply(ctx context.Context, pool *pgxpool.Pool, run libraryrun.Starter, o Options) (read int, ran bool, err error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return 0, false, err
	}
	defer tx.Rollback(ctx) // a no-op after the commit
	var cursor int64
	err = tx.QueryRow(ctx, `SELECT seq FROM event_subscribers WHERE name = $1 FOR UPDATE SKIP LOCKED`,
		o.Name).Scan(&cursor)
	if errors.Is(err, pgx.ErrNoRows) {
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM event_subscribers WHERE name = $1)`,
			o.Name).Scan(&exists); err != nil {
			return 0, false, err
		}
		if !exists {
			return 0, false, &noSubscriber{name: o.Name}
		}
		return 0, false, nil // another replica applies
	}
	if err != nil {
		return 0, false, err
	}
	var last int64
	var starts bool
	err = tx.QueryRow(ctx, `WITH batch AS (SELECT seq, kind, payload FROM events WHERE seq > $1 ORDER BY seq LIMIT $2)
		SELECT count(*), coalesce(max(seq), 0), coalesce(bool_or(kind = ANY($3)
			OR kind = 'settings.changed' AND (payload->>'section' IS NULL OR payload->>'section' = ANY($4))), false)
		FROM batch`,
		cursor, o.Batch, importKinds, priceSections).Scan(&read, &last, &starts)
	if err != nil {
		return 0, false, err
	}
	if read == 0 {
		return 0, false, nil
	}
	if starts {
		on, err := autoUpdate(ctx, tx, o.AutoUpdate)
		if err != nil {
			return 0, false, err
		}
		if on {
			wait, cancel := context.WithTimeout(ctx, o.Timeout+libraryrun.WaitMargin)
			_, err := run.Run(wait, libraryrun.Write{WorkflowID: fmt.Sprintf("price-book-import:%d", last),
				Activity: Activity, Input: jsonv.Object{}, Timeout: o.Timeout})
			cancel()
			if err != nil {
				return 0, false, &importFailed{seq: last, err: err}
			}
			ran = true
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE event_subscribers SET seq = $2, updated_at = clock_timestamp() WHERE name = $1`,
		o.Name, last); err != nil {
		return 0, ran, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, ran, err
	}
	return read, ran, nil
}

// autoUpdate is the setting price_book_auto_update: its row, else env, else on. A row that
// is no bool is logged and ignored, as SettingsStore.read ignores one: env, else on, stands.
func autoUpdate(ctx context.Context, tx pgx.Tx, env *bool) (bool, error) {
	fallback := true
	if env != nil {
		fallback = *env
	}
	var raw []byte
	err := tx.QueryRow(ctx, `SELECT value FROM settings WHERE name = $1`, SettingAutoUpdate).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return fallback, nil
	}
	if err != nil {
		return false, err
	}
	if v, ok := jsonBool(raw); ok {
		return v, nil
	}
	slog.WarnContext(ctx, "ignoring a stored setting this version refuses",
		"setting", SettingAutoUpdate, "value", truncate(string(raw)))
	return fallback, nil
}

// jsonBool reads a stored bool as pydantic's lax mode reads one: a JSON bool, a string
// ParseAutoUpdate takes, or the number 0 or 1.
func jsonBool(raw []byte) (bool, bool) {
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return false, false
	}
	switch t := v.(type) {
	case bool:
		return t, true
	case string:
		return pyBool(t)
	case float64:
		switch t {
		case 0:
			return false, true
		case 1:
			return true, true
		}
	}
	return false, false
}

// truncate cuts a value short for a log line or an error.
func truncate(s string) string {
	if len(s) > 64 {
		return s[:64] + "..."
	}
	return s
}

// unmigrated is an Apply error that the API's migrations have not run yet: a table or
// column of the event log is missing, or the subscriber has no row.
func unmigrated(err error) bool {
	var pg *pgconn.PgError
	if errors.As(err, &pg) && (pg.Code == "42P01" || pg.Code == "42703") {
		return true
	}
	var none *noSubscriber
	return errors.As(err, &none)
}

// noSubscriber is an Apply of a name event_subscribers has no row for.
type noSubscriber struct{ name string }

func (n *noSubscriber) Error() string {
	return fmt.Sprintf("pricebook: event_subscribers has no subscriber %q", n.name)
}

// backoff is how long Run waits after the given number of failed Applies in a row: Poll,
// doubling with each failure after the first, at most MaxBackoff.
func backoff(poll time.Duration, failures int) time.Duration {
	wait := poll
	for i := 1; i < failures && wait < MaxBackoff; i++ {
		wait *= 2
	}
	return min(wait, MaxBackoff)
}

// Run applies until ctx ends: at once while a batch comes back full, else after Poll. Before
// the API's migrations have made the cursor, it logs that once, at warn, until an Apply ends
// any other way. A failed import is logged once per batch (its last seq), at error, until an
// Apply ends any other way. Any other error is logged each time. After a failed import or
// another error, Run waits backoff(Poll, the failures in a row) before the next Apply; a
// success, or migrations not run yet, starts the count again. Every replica that has the library run's starter runs it (main.go starts it only
// there); the cursor's row lock lets one apply at a time.
func Run(ctx context.Context, pool *pgxpool.Pool, run libraryrun.Starter, o Options) {
	o = o.withDefaults()
	waiting := false
	// failed is the seq of the batch whose failed import was logged, while failedSet holds.
	var failed int64
	failedSet := false
	failures := 0
	for {
		read, _, err := apply(ctx, pool, run, o)
		if !unmigrated(err) {
			waiting = false
		}
		var bad *importFailed
		if !errors.As(err, &bad) {
			failedSet = false
		}
		switch {
		case err == nil || ctx.Err() != nil:
		case unmigrated(err):
			if !waiting {
				slog.WarnContext(ctx, "the price book subscriber waits for the API's migrations",
					"subscriber", o.Name, "error", err.Error())
				waiting = true
			}
		case bad != nil:
			if !failedSet || failed != bad.seq {
				slog.ErrorContext(ctx, "the price book import failed; the subscriber runs it again",
					"subscriber", o.Name, "seq", bad.seq, "error", err.Error())
				failed, failedSet = bad.seq, true
			}
		default:
			slog.ErrorContext(ctx, "the price book subscriber could not apply events",
				"subscriber", o.Name, "error", err.Error())
		}
		wait := o.Poll
		if err != nil && !unmigrated(err) && ctx.Err() == nil {
			failures++
			wait = backoff(o.Poll, failures)
		} else {
			failures = 0
		}
		if err == nil && read >= o.Batch {
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}
