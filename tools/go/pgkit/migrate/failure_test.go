package migrate

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// files is a migration set of name, SQL pairs.
func files(pairs ...string) fstest.MapFS {
	out := fstest.MapFS{}
	for i := 0; i < len(pairs); i += 2 {
		out[pairs[i]+".sql"] = &fstest.MapFile{Data: []byte(pairs[i+1])}
	}
	return out
}

// tables are the tables of conn's schema, by name.
func tables(t *testing.T, conn *pgx.Conn) []string {
	t.Helper()
	rows, err := conn.Query(context.Background(),
		`SELECT tablename::text FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename`)
	if err != nil {
		t.Fatal(err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	return names
}

func want(t *testing.T, what string, got, want []string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("%s: %q, want %q", what, got, want)
	}
}

// beside is a second connection in conn's schema, as another process's.
func beside(t *testing.T, conn *pgx.Conn) *pgx.Conn {
	t.Helper()
	ctx := context.Background()
	var schema string
	if err := conn.QueryRow(ctx, `SELECT current_schema()::text`).Scan(&schema); err != nil {
		t.Fatal(err)
	}
	other, err := pgx.Connect(ctx, testURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = other.Close(ctx) })
	if _, err := other.Exec(ctx, "SET search_path TO "+pgx.Identifier{schema}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	return other
}

func sqlState(err error) string {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		return pg.Code
	}
	return ""
}

// A file that fails half way leaves nothing of itself, of the files before it, or of the
// ledger, so the corrected set applies whole on the next start.
func TestApply_AFailureHalfWayLeavesNothing(t *testing.T) {
	conn := connect(t)
	ctx := context.Background()
	broken := files("20260101T0000Z_one", "CREATE TABLE one (id int);",
		"20260102T0000Z_two", "CREATE TABLE two (id int); INSERT INTO two VALUES ('x');",
		"20260103T0000Z_three", "CREATE TABLE three (id int);")
	applied, err := Apply(ctx, conn, broken, "migrations", Options{})
	var failed *FileError
	if !errors.As(err, &failed) || failed.ID != "20260102T0000Z_two" || sqlState(err) != "22P02" {
		t.Fatalf("err=%T %v", err, err)
	}
	if !strings.HasPrefix(err.Error(), "20260102T0000Z_two: ") {
		t.Fatalf("the error does not name the file: %v", err)
	}
	want(t, "applied", applied, nil)
	want(t, "the tables", tables(t, conn), nil)

	broken["20260102T0000Z_two.sql"].Data = []byte("CREATE TABLE two (id int); INSERT INTO two VALUES (2);")
	applied, err = Apply(ctx, conn, broken, "migrations", Options{})
	if err != nil {
		t.Fatal(err)
	}
	want(t, "applied", applied, []string{"20260101T0000Z_one", "20260102T0000Z_two", "20260103T0000Z_three"})
	want(t, "the tables", tables(t, conn), []string{"migrations", "one", "three", "two"})
}

// An edited file stops the whole set, a new file that sorts before it too, and the error
// says what to do.
func TestApply_AnEditedFileStopsTheNewOnes(t *testing.T) {
	conn := connect(t)
	ctx := context.Background()
	const was, now = "CREATE TABLE b (id int);", "CREATE TABLE b (id bigint);"
	if _, err := Apply(ctx, conn, files("20260102T0000Z_b", was), "migrations", Options{}); err != nil {
		t.Fatal(err)
	}
	applied, err := Apply(ctx, conn, files("20260101T0000Z_a", "CREATE TABLE a (id int);", "20260102T0000Z_b", now,
		"20260103T0000Z_c", "CREATE TABLE c (id int);"), "migrations", Options{})
	var edited *ChecksumError
	if !errors.As(err, &edited) || edited.ID != "20260102T0000Z_b" || edited.Recorded != Checksum(was) || edited.Now != Checksum(now) {
		t.Fatalf("err=%T %v", err, err)
	}
	for _, part := range []string{"20260102T0000Z_b", Checksum(was)[:12], Checksum(now)[:12], "restore it"} {
		if !strings.Contains(err.Error(), part) {
			t.Errorf("%q does not say %q", err, part)
		}
	}
	want(t, "applied", applied, nil)
	want(t, "the tables", tables(t, conn), []string{"b", "migrations"})
}

// A ledger from before checksums takes each applied file's checksum without running it
// again; from then on an edit is refused.
func TestApply_ALedgerWithNoChecksumsTakesThem(t *testing.T) {
	conn := connect(t)
	ctx := context.Background()
	if _, err := conn.Exec(ctx, `CREATE TABLE migrations (id text PRIMARY KEY, version integer UNIQUE, story text,
		applied_at timestamptz NOT NULL DEFAULT now());
		INSERT INTO migrations (id) VALUES ('20260101T0000Z_a')`); err != nil {
		t.Fatal(err)
	}
	const sql = "CREATE TABLE a (id int);"
	applied, err := Apply(ctx, conn, files("20260101T0000Z_a", sql), "migrations", Options{})
	if err != nil {
		t.Fatal(err)
	}
	want(t, "applied", applied, nil)
	want(t, "the tables", tables(t, conn), []string{"migrations"})
	var recorded string
	if err := conn.QueryRow(ctx, `SELECT checksum FROM migrations`).Scan(&recorded); err != nil || recorded != Checksum(sql) {
		t.Fatalf("recorded %q %v", recorded, err)
	}
	var edited *ChecksumError
	if _, err := Apply(ctx, conn, files("20260101T0000Z_a", sql+" "), "migrations", Options{}); !errors.As(err, &edited) {
		t.Fatalf("err=%T %v", err, err)
	}
}

// Replicas that start together apply each file once: the second waits for the first, then
// reads its ledger.
func TestApply_TwoAtOnceApplyEachFileOnce(t *testing.T) {
	first := connect(t)
	second := beside(t, first)
	set := files("20260101T0000Z_a", "CREATE TABLE a (id int); SELECT pg_sleep(0.2);")
	type result struct {
		applied []string
		err     error
	}
	results := make(chan result, 2)
	for _, conn := range []*pgx.Conn{first, second} {
		go func() {
			applied, err := Apply(context.Background(), conn, set, "migrations", Options{})
			results <- result{applied, err}
		}()
	}
	var applied []string
	for range 2 {
		r := <-results
		if r.err != nil {
			t.Error(r.err)
		}
		applied = append(applied, r.applied...)
	}
	want(t, "applied by both", applied, []string{"20260101T0000Z_a"})
}

// A migration held up by another process gives up at its lock timeout and applies nothing.
func TestApply_GivesUpAtTheLockTimeout(t *testing.T) {
	conn := connect(t)
	other := beside(t, conn)
	ctx := context.Background()
	if _, err := other.Exec(ctx, `SELECT pg_advisory_lock($1)`, LockKey("migrations")); err != nil {
		t.Fatal(err)
	}
	set := files("20260101T0000Z_a", "CREATE TABLE a (id int);")
	applied, err := Apply(ctx, conn, set, "migrations", Options{LockTimeoutMS: 50})
	if sqlState(err) != "55P03" {
		t.Fatalf("err=%T %v", err, err)
	}
	want(t, "applied", applied, nil)
	want(t, "the tables", tables(t, conn), nil)
	if _, err := other.Exec(ctx, `SELECT pg_advisory_unlock($1)`, LockKey("migrations")); err != nil {
		t.Fatal(err)
	}
	if applied, err = Apply(ctx, conn, set, "migrations", Options{LockTimeoutMS: 50}); err != nil || len(applied) != 1 {
		t.Fatalf("applied=%v err=%v", applied, err)
	}
}

// The statement timeout bounds a migration, and the connection's own statements after it
// run without one.
func TestApply_BoundsAStatementAndNotTheConnection(t *testing.T) {
	conn := connect(t)
	ctx := context.Background()
	_, err := Apply(ctx, conn, files("20260101T0000Z_a", "SELECT pg_sleep(30);"), "migrations", Options{StatementTimeoutMS: 500})
	var failed *FileError
	if !errors.As(err, &failed) || sqlState(err) != "57014" {
		t.Fatalf("err=%T %v", err, err)
	}
	if _, err := Apply(ctx, conn, files("20260101T0000Z_a", "CREATE TABLE a (id int);"), "migrations", Options{StatementTimeoutMS: 5000}); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"statement_timeout", "lock_timeout"} {
		var after, reset string
		if err := conn.QueryRow(ctx, `SELECT setting, reset_val FROM pg_settings WHERE name = $1`, name).Scan(&after, &reset); err != nil {
			t.Fatal(err)
		}
		if after != reset {
			t.Errorf("%s is %s after Apply, %s before", name, after, reset)
		}
	}
}

// unreadable is a migration set one of whose files cannot be read.
type unreadable struct {
	fstest.MapFS
	name string
}

func (u unreadable) ReadFile(name string) ([]byte, error) {
	if name == u.name {
		return nil, &fs.PathError{Op: "open", Path: name, Err: fs.ErrPermission}
	}
	return u.MapFS.ReadFile(name)
}

// A set that cannot be read whole is an error, not a shorter set.
func TestLoad_ASetThatCannotBeReadIsAnError(t *testing.T) {
	set := files("20260101T0000Z_a", "A", "20260102T0000Z_b", "B")
	if got, err := Load(unreadable{set, "20260102T0000Z_b.sql"}); !errors.Is(err, fs.ErrPermission) || got != nil {
		t.Errorf("%v %v", got, err)
	}
	if got, err := Load(os.DirFS(filepath.Join(t.TempDir(), "gone"))); !errors.Is(err, fs.ErrNotExist) || got != nil {
		t.Errorf("%v %v", got, err)
	}
}

func TestLoad_PassesOverADirectoryAndNamesABadFile(t *testing.T) {
	set := files("20260101T0000Z_a", "A", "archive/notes", "B")
	got, err := Load(set)
	if err != nil || len(got) != 1 || got[0].ID != "20260101T0000Z_a" {
		t.Fatalf("%+v %v", got, err)
	}
	set["20260101T0000Z_Upper.sql"] = &fstest.MapFile{Data: []byte("C")}
	var bad *NameError
	if _, err := Load(set); !errors.As(err, &bad) || !strings.Contains(err.Error(), "20260101T0000Z_Upper.sql") {
		t.Fatalf("err=%T %v", err, err)
	}
}
