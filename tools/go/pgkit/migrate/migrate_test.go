package migrate

import (
	"context"
	"errors"
	"os"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5"
)

func testURL(t *testing.T) string {
	t.Helper()
	url := os.Getenv("PGKIT_TEST_DATABASE_URL")
	if url == "" {
		url = os.Getenv("SCADBUDDY_TEST_DATABASE_URL")
	}
	if url == "" {
		if os.Getenv("PGKIT_TEST_POSTGRES_REQUIRED") != "" || os.Getenv("SCADBUDDY_TEST_POSTGRES_REQUIRED") != "" {
			t.Fatalf("PGKIT_TEST_DATABASE_URL is not set")
		}
		t.Skip("PGKIT_TEST_DATABASE_URL is not set")
	}
	return url
}

func connect(t *testing.T) *pgx.Conn {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, testURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close(ctx) })
	// Isolate this test: a temp schema, dropped at the end.
	schema := "m" + t.Name()
	// schema name comes from test name; keep it identifier-safe.
	safe := make([]byte, 0, len(schema))
	for i := 0; i < len(schema); i++ {
		c := schema[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' {
			safe = append(safe, c)
		} else {
			safe = append(safe, '_')
		}
	}
	name := string(safe)
	if len(name) > 40 {
		name = name[:40]
	}
	q := pgx.Identifier{name}.Sanitize()
	if _, err := conn.Exec(ctx, "DROP SCHEMA IF EXISTS "+q+" CASCADE"); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, "CREATE SCHEMA "+q); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, "SET search_path TO "+q); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		c, err := pgx.Connect(context.Background(), testURL(t))
		if err != nil {
			return
		}
		_, _ = c.Exec(context.Background(), "DROP SCHEMA IF EXISTS "+q+" CASCADE")
		_ = c.Close(context.Background())
	})
	return conn
}

func TestApply_Basic(t *testing.T) {
	conn := connect(t)
	ctx := context.Background()
	mfs := fstest.MapFS{
		"20260101T0000Z_one.sql": &fstest.MapFile{Data: []byte("CREATE TABLE t1 (id int);")},
		"20260102T0000Z_two.sql": &fstest.MapFile{Data: []byte("CREATE TABLE t2 (id int); INSERT INTO t2 VALUES (1);")},
	}
	applied, err := Apply(ctx, conn, mfs, "migrations", Options{LockKey: 4242})
	if err != nil {
		t.Fatal(err)
	}
	if len(applied) != 2 || applied[0] != "20260101T0000Z_one" || applied[1] != "20260102T0000Z_two" {
		t.Fatalf("applied=%v", applied)
	}
	// Idempotent.
	applied, err = Apply(ctx, conn, mfs, "migrations", Options{LockKey: 4242})
	if err != nil {
		t.Fatal(err)
	}
	if len(applied) != 0 {
		t.Fatalf("reapplied=%v", applied)
	}
	var n int
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM t2").Scan(&n); err != nil || n != 1 {
		t.Fatalf("n=%d err=%v", n, err)
	}
}

func TestApply_OutOfOrderLateFile(t *testing.T) {
	conn := connect(t)
	ctx := context.Background()
	m1 := fstest.MapFS{
		"20260102T0000Z_b.sql": &fstest.MapFile{Data: []byte("CREATE TABLE t (id int);")},
	}
	if _, err := Apply(ctx, conn, m1, "migrations", Options{LockKey: 99}); err != nil {
		t.Fatal(err)
	}
	m2 := fstest.MapFS{
		"20260101T0000Z_a.sql": &fstest.MapFile{Data: []byte("INSERT INTO t VALUES (1);")},
		"20260102T0000Z_b.sql": &fstest.MapFile{Data: []byte("CREATE TABLE t (id int);")},
	}
	applied, err := Apply(ctx, conn, m2, "migrations", Options{LockKey: 99})
	if err != nil {
		t.Fatal(err)
	}
	if len(applied) != 1 || applied[0] != "20260101T0000Z_a" {
		t.Fatalf("applied=%v", applied)
	}
	var n int
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM t").Scan(&n); err != nil || n != 1 {
		t.Fatalf("n=%d err=%v", n, err)
	}
}

func TestApply_ChecksumMismatch(t *testing.T) {
	conn := connect(t)
	ctx := context.Background()
	m1 := fstest.MapFS{"20260101T0000Z_a.sql": &fstest.MapFile{Data: []byte("CREATE TABLE x(id int);")}}
	if _, err := Apply(ctx, conn, m1, "migrations", Options{LockKey: 7}); err != nil {
		t.Fatal(err)
	}
	m2 := fstest.MapFS{"20260101T0000Z_a.sql": &fstest.MapFile{Data: []byte("CREATE TABLE x(id bigint);")}}
	_, err := Apply(ctx, conn, m2, "migrations", Options{LockKey: 7})
	if err == nil {
		t.Fatal("expected error")
	}
	var ce *ChecksumError
	if !errorsAs(err, &ce) {
		t.Fatalf("err=%T %v", err, err)
	}
}

func TestApply_BadName(t *testing.T) {
	conn := connect(t)
	ctx := context.Background()
	mfs := fstest.MapFS{"not-a-migration.sql": &fstest.MapFile{Data: []byte("SELECT 1;")}}
	_, err := Apply(ctx, conn, mfs, "migrations", Options{})
	if err == nil {
		t.Fatal("expected error")
	}
	var ne *NameError
	if !errorsAs(err, &ne) {
		t.Fatalf("err=%T %v", err, err)
	}
}

func TestApply_LeavesUnknownLedgerRowsAlone(t *testing.T) {
	conn := connect(t)
	ctx := context.Background()
	m1 := fstest.MapFS{
		"20260101T0000Z_a.sql": &fstest.MapFile{Data: []byte("CREATE TABLE a(id int);")},
		"20260102T0000Z_b.sql": &fstest.MapFile{Data: []byte("CREATE TABLE b(id int);")},
	}
	if _, err := Apply(ctx, conn, m1, "migrations", Options{LockKey: 11}); err != nil {
		t.Fatal(err)
	}
	// Apply a set that doesn't include b (simulates older binary) - should not fail.
	m2 := fstest.MapFS{"20260101T0000Z_a.sql": &fstest.MapFile{Data: []byte("CREATE TABLE a(id int);")}}
	applied, err := Apply(ctx, conn, m2, "migrations", Options{LockKey: 11})
	if err != nil {
		t.Fatal(err)
	}
	if len(applied) != 0 {
		t.Fatalf("applied=%v", applied)
	}
}

func errorsAs(err error, target any) bool { return errors.As(err, target) }
