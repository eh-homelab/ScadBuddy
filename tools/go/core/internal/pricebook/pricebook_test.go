package pricebook

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/libraryrun"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

var ctx = context.Background()

// fake is a libraryrun.Starter that records each Write, runs during (when set) as if the
// import were running, and answers fail (when set) for the next run.
type fake struct {
	mu     sync.Mutex
	writes []libraryrun.Write
	during func()
	fail   error
}

func (f *fake) Run(_ context.Context, w libraryrun.Write) (json.RawMessage, error) {
	f.mu.Lock()
	f.writes = append(f.writes, w)
	during, fail := f.during, f.fail
	f.during, f.fail = nil, nil
	f.mu.Unlock()
	if during != nil {
		during()
	}
	if fail != nil {
		return nil, fail
	}
	return json.RawMessage(`{"created": 0}`), nil
}

func (f *fake) ids() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []string{}
	for _, w := range f.writes {
		out = append(out, w.WorkflowID)
	}
	return out
}

// start is a pool whose price_book cursor stands at the end of the log.
func start(t *testing.T) *pgxpool.Pool {
	t.Helper()
	pool := testdb.New(t)
	if _, err := pool.Exec(ctx, `UPDATE event_subscribers SET seq = (SELECT coalesce(max(seq), 0) FROM events)
		WHERE name = 'price_book'`); err != nil {
		t.Fatal(err)
	}
	return pool
}

func publish(t *testing.T, pool *pgxpool.Pool, kind, fields string) int64 {
	t.Helper()
	var seq int64
	if err := pool.QueryRow(ctx, `SELECT scadbuddy_publish_event($1, $2::jsonb)`, kind, fields).Scan(&seq); err != nil {
		t.Fatal(err)
	}
	return seq
}

// ledgerRow inserts one spool's ledger row (a spool.changed event) and gives the event's seq.
func ledgerRow(t *testing.T, pool *pgxpool.Pool, spool string) int64 {
	t.Helper()
	if _, err := pool.Exec(ctx, `INSERT INTO filament_spool_events (spool_id, kind, source, delta_g)
		VALUES ($1::uuid, 'print_ended', 'print_actual', -3)`, spool); err != nil {
		t.Fatal(err)
	}
	var seq int64
	if err := pool.QueryRow(ctx, `SELECT max(seq) FROM events WHERE kind = 'spool.changed'`).Scan(&seq); err != nil {
		t.Fatal(err)
	}
	return seq
}

// spool makes a spool (its type's insert publishes a spool_type.changed) and gives its id.
func spool(t *testing.T, pool *pgxpool.Pool) string {
	t.Helper()
	var id string
	if err := pool.QueryRow(ctx,
		`WITH m AS (INSERT INTO filament_materials (name) VALUES ('PLA ' || gen_random_uuid()) RETURNING id),
		t AS (INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g)
			SELECT 'T' || gen_random_uuid(), id, '#FF0000FF', 1000 FROM m RETURNING id)
		INSERT INTO filament_spools (type_id, grams_left) SELECT id, 500 FROM t RETURNING id::text`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func cursor(t *testing.T, pool *pgxpool.Pool) int64 {
	t.Helper()
	var seq int64
	if err := pool.QueryRow(ctx, `SELECT seq FROM event_subscribers WHERE name = 'price_book'`).Scan(&seq); err != nil {
		t.Fatal(err)
	}
	return seq
}

func mustApply(t *testing.T, pool *pgxpool.Pool, run libraryrun.Starter, o Options) bool {
	t.Helper()
	ran, err := Apply(ctx, pool, run, o)
	if err != nil {
		t.Fatal(err)
	}
	return ran
}

func wantIDs(t *testing.T, got []string, want ...string) {
	t.Helper()
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("runs %v, want %v", got, want)
	}
}

func id(seq int64) string { return fmt.Sprintf("price-book-import:%d", seq) }

func TestASpoolEventRunsOneImport(t *testing.T) {
	pool := start(t)
	s := spool(t, pool)
	if _, err := pool.Exec(ctx, `UPDATE event_subscribers SET seq = (SELECT max(seq) FROM events) WHERE name = 'price_book'`); err != nil {
		t.Fatal(err)
	}
	seq := ledgerRow(t, pool, s)
	f := &fake{}
	if !mustApply(t, pool, f, Options{}) {
		t.Fatal("no import ran")
	}
	wantIDs(t, f.ids(), id(seq))
	w := f.writes[0]
	input, err := json.Marshal(w.Input)
	if err != nil {
		t.Fatal(err)
	}
	if w.Activity != "price_book_import" || string(input) != "{}" || w.Timeout != 120*time.Second {
		t.Errorf("write %+v, input %s", w, input)
	}
	if got := cursor(t, pool); got != seq {
		t.Errorf("cursor %d, want %d", got, seq)
	}
	if mustApply(t, pool, f, Options{}) {
		t.Error("an Apply with no new event ran an import")
	}
	wantIDs(t, f.ids(), id(seq))
}

func TestABatchOfManyEventsRunsOneImport(t *testing.T) {
	pool := start(t)
	var last int64
	for i := 0; i < 5; i++ {
		publish(t, pool, "spool.changed", `{"spool_id": null, "retention_seconds": 0}`)
		publish(t, pool, "spool_type.changed", `{"type_id": null, "retention_seconds": 0}`)
		last = publish(t, pool, "settings.changed", `{"section": "connection"}`)
	}
	f := &fake{}
	mustApply(t, pool, f, Options{})
	wantIDs(t, f.ids(), id(last))
	if got := cursor(t, pool); got != last {
		t.Errorf("cursor %d, want %d", got, last)
	}
}

func TestOtherKindsOnlyMoveTheCursor(t *testing.T) {
	pool := start(t)
	publish(t, pool, "entity_property.changed", `{}`)
	last := publish(t, pool, "printer.changed", `{}`)
	f := &fake{}
	if mustApply(t, pool, f, Options{}) {
		t.Error("ran an import for other kinds")
	}
	wantIDs(t, f.ids())
	if got := cursor(t, pool); got != last {
		t.Errorf("cursor %d, want %d", got, last)
	}
}

func TestAnUnrelatedSettingsSectionOnlyMovesTheCursor(t *testing.T) {
	pool := start(t)
	publish(t, pool, "settings.changed", `{"section": "print_options"}`)
	last := publish(t, pool, "settings.changed", `{"section": "model_choices"}`)
	f := &fake{}
	if mustApply(t, pool, f, Options{}) {
		t.Error("ran an import for a section that holds no price setting")
	}
	wantIDs(t, f.ids())
	if got := cursor(t, pool); got != last {
		t.Errorf("cursor %d, want %d", got, last)
	}
}

func TestASettingsEventWithNoSectionRunsAnImport(t *testing.T) {
	pool := start(t)
	last := publish(t, pool, "settings.changed", `{}`)
	f := &fake{}
	if !mustApply(t, pool, f, Options{}) {
		t.Error("a settings.changed with no section ran no import")
	}
	wantIDs(t, f.ids(), id(last))
}

func TestBackoffDoublesToItsCap(t *testing.T) {
	poll := 2 * time.Second
	for failures, want := range map[int]time.Duration{0: poll, 1: poll, 2: 4 * time.Second, 3: 8 * time.Second,
		8: 256 * time.Second, 9: MaxBackoff, 100: MaxBackoff} {
		if got := backoff(poll, failures); got != want {
			t.Errorf("backoff(%v, %d) = %v, want %v", poll, failures, got, want)
		}
	}
}

func TestTheSettingOffRunsNothingButMovesTheCursor(t *testing.T) {
	for _, row := range []string{`false`, `"off"`, `0`} {
		pool := start(t)
		if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ('price_book_auto_update', $1::jsonb)`,
			row); err != nil {
			t.Fatal(err)
		}
		last := publish(t, pool, "spool.changed", `{"retention_seconds": 0}`)
		f := &fake{}
		if mustApply(t, pool, f, Options{}) {
			t.Errorf("row %s: ran an import", row)
		}
		wantIDs(t, f.ids())
		if got := cursor(t, pool); got != last {
			t.Errorf("row %s: cursor %d, want %d", row, got, last)
		}
	}
}

func TestTheEnvironmentTurnsItOffWhenThereIsNoRow(t *testing.T) {
	off := false
	pool := start(t)
	publish(t, pool, "spool.changed", `{"retention_seconds": 0}`)
	f := &fake{}
	if mustApply(t, pool, f, Options{AutoUpdate: &off}) {
		t.Error("ran an import with the environment's false")
	}
	if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ('price_book_auto_update', 'true')`); err != nil {
		t.Fatal(err)
	}
	last := publish(t, pool, "settings.changed", `{"section": "connection"}`)
	if !mustApply(t, pool, f, Options{AutoUpdate: &off}) {
		t.Error("a true row did not beat the environment's false")
	}
	wantIDs(t, f.ids(), id(last))
}

func TestABadRowTakesTheEnvironmentsValue(t *testing.T) {
	off := false
	for _, row := range []string{`null`, `"maybe"`, `{}`} {
		pool := start(t)
		if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ('price_book_auto_update', $1::jsonb)`,
			row); err != nil {
			t.Fatal(err)
		}
		publish(t, pool, "spool.changed", `{"retention_seconds": 0}`)
		f := &fake{}
		if mustApply(t, pool, f, Options{AutoUpdate: &off}) {
			t.Errorf("row %s: ran an import, want the environment's false", row)
		}
		pool2 := start(t)
		if _, err := pool2.Exec(ctx, `INSERT INTO settings (name, value) VALUES ('price_book_auto_update', $1::jsonb)`,
			row); err != nil {
			t.Fatal(err)
		}
		publish(t, pool2, "spool.changed", `{"retention_seconds": 0}`)
		if !mustApply(t, pool2, f, Options{}) {
			t.Errorf("row %s: ran no import, want the default on", row)
		}
	}
}

func TestAFailedImportKeepsTheCursor(t *testing.T) {
	pool := start(t)
	before := cursor(t, pool)
	seq := publish(t, pool, "spool.changed", `{"retention_seconds": 0}`)
	f := &fake{fail: &libraryrun.Failure{Type: "inventory_unavailable", Message: "Go is out of reach"}}
	ran, err := Apply(ctx, pool, f, Options{})
	if err == nil || ran {
		t.Fatalf("ran %v, err %v; want a failure", ran, err)
	}
	if got := cursor(t, pool); got != before {
		t.Errorf("cursor %d, want %d", got, before)
	}
	mustApply(t, pool, f, Options{})
	wantIDs(t, f.ids(), id(seq), id(seq))
	if got := cursor(t, pool); got != seq {
		t.Errorf("cursor %d, want %d", got, seq)
	}
}

func TestEventsDuringARunAreTheNextBatch(t *testing.T) {
	pool := start(t)
	s := spool(t, pool)
	first := ledgerRow(t, pool, s)
	var second int64
	f := &fake{}
	f.during = func() { second = ledgerRow(t, pool, s) }
	mustApply(t, pool, f, Options{})
	if got := cursor(t, pool); got != first {
		t.Errorf("cursor %d, want %d", got, first)
	}
	mustApply(t, pool, f, Options{})
	wantIDs(t, f.ids(), id(first), id(second))
	if got := cursor(t, pool); got != second {
		t.Errorf("cursor %d, want %d", got, second)
	}
}

func TestAHeldCursorRunsNothing(t *testing.T) {
	pool := start(t)
	publish(t, pool, "spool.changed", `{"retention_seconds": 0}`)
	other, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Release()
	if _, err := other.Exec(ctx, `SELECT pg_advisory_lock(hashtextextended($1, 0))`, LockKey("price_book")); err != nil {
		t.Fatal(err)
	}
	f := &fake{}
	if mustApply(t, pool, f, Options{}) {
		t.Error("ran an import while another replica holds the cursor")
	}
	if _, err := other.Exec(ctx, `SELECT pg_advisory_unlock(hashtextextended($1, 0))`, LockKey("price_book")); err != nil {
		t.Fatal(err)
	}
	if !mustApply(t, pool, f, Options{}) {
		t.Error("ran no import once the lock was free")
	}
}

// #9433: the import runs with no transaction open: the cursor's row is not locked and no
// session is idle in a transaction while it waits.
func TestTheImportRunsOutsideATransaction(t *testing.T) {
	pool := start(t)
	publish(t, pool, "spool.changed", `{"retention_seconds": 0}`)
	f := &fake{}
	var open int
	var lockErr error
	f.during = func() {
		lockErr = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			_, err := tx.Exec(ctx, `SELECT seq FROM event_subscribers WHERE name = 'price_book' FOR UPDATE NOWAIT`)
			return err
		})
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND state LIKE 'idle in transaction%'`).Scan(&open); err != nil {
			t.Error(err)
		}
	}
	if !mustApply(t, pool, f, Options{}) {
		t.Fatal("no import ran")
	}
	if lockErr != nil || open != 0 {
		t.Errorf("during the import: lock %v, %d sessions idle in a transaction", lockErr, open)
	}
}

// #9433: a price setting's write publishes price_settings.changed in its own transaction
// (the settings trigger, *_price_book_events_retention.sql), which starts an import.
func TestAPriceSettingWriteRunsAnImport(t *testing.T) {
	pool := start(t)
	if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ('price_book_spool_cost', '"newest"')
		ON CONFLICT (name) DO UPDATE SET value = CASE WHEN settings.value = '"newest"' THEN '"average"'::jsonb
			ELSE '"newest"'::jsonb END`); err != nil {
		t.Fatal(err)
	}
	var last int64
	if err := pool.QueryRow(ctx, `SELECT max(seq) FROM events WHERE kind = 'price_settings.changed'`).Scan(&last); err != nil {
		t.Fatal(err)
	}
	f := &fake{}
	if !mustApply(t, pool, f, Options{}) {
		t.Fatal("a price setting's write ran no import")
	}
	wantIDs(t, f.ids(), id(last))
}

func TestTheMigrationsFirstEventRunsOneImport(t *testing.T) {
	pool, _ := testdb.Migrated(t, "")
	var first int64
	if err := pool.QueryRow(ctx, `SELECT seq FROM events WHERE kind = 'spool_type.changed' AND payload->'type_id' = 'null'
		AND seq > (SELECT seq FROM event_subscribers WHERE name = 'price_book')`).Scan(&first); err != nil {
		t.Fatal(err)
	}
	var last int64
	if err := pool.QueryRow(ctx, `SELECT max(seq) FROM events`).Scan(&last); err != nil {
		t.Fatal(err)
	}
	f := &fake{}
	for {
		ran, err := Apply(ctx, pool, f, Options{})
		if err != nil {
			t.Fatal(err)
		}
		if !ran && cursor(t, pool) == last {
			break
		}
	}
	if len(f.ids()) != 1 {
		t.Fatalf("runs %v, want one", f.ids())
	}
	if got := cursor(t, pool); got != last {
		t.Errorf("cursor %d, want %d", got, last)
	}
}

func TestParseAutoUpdate(t *testing.T) {
	for text, want := range map[string]bool{"true": true, "TRUE": true, "1": true, "yes": true, "on": true,
		"t": true, "y": true, "false": false, "0": false, "no": false, "off": false, "f": false, "n": false, "Off": false} {
		got, err := ParseAutoUpdate(text)
		if err != nil || got == nil || *got != want {
			t.Errorf("%q: %v %v, want %v", text, got, err, want)
		}
	}
	if got, err := ParseAutoUpdate(""); got != nil || err != nil {
		t.Errorf("empty: %v %v, want none", got, err)
	}
	// Pydantic refuses these.
	for _, bad := range []string{" yes ", "2", "True ", "enabled"} {
		if _, err := ParseAutoUpdate(bad); err == nil {
			t.Errorf("%q: no error", bad)
		}
	}
}
