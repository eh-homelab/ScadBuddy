package testdb

import (
	"context"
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

func TestSetsAppliedInOrderNotMerged(t *testing.T) {
	url := testURL(t)
	ctx := context.Background()
	adminConn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer adminConn.Close(ctx)
	name := "pgkit_order_" + random()
	if _, err := adminConn.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		t.Fatal(err)
	}
	defer adminConn.Exec(ctx, "DROP DATABASE IF EXISTS "+name+" WITH (FORCE)") //nolint:errcheck

	dbURL := withDB(url, name)
	conn, err := pgx.Connect(ctx, dbURL)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)

	// Two sets with interleaved timestamps. They must be applied set-by-set in
	// the configured order (set A then set B), not merged/sorted globally.
	// Set A has t1 and t3; set B has t2. Merged global order would be t1,t2,t3.
	// Correct order is t1,t3,t2.
	setA := Set{
		FS: fstest.MapFS{
			"20260101T0000Z_one.sql":   &fstest.MapFile{Data: []byte("CREATE TABLE log(id serial, v text); INSERT INTO log(v) VALUES ('a1');")},
			"20260103T0000Z_three.sql": &fstest.MapFile{Data: []byte("INSERT INTO log(v) VALUES ('a3');")},
		},
		Ledger: "ledger_a",
	}
	setB := Set{
		FS: fstest.MapFS{
			"20260102T0000Z_two.sql": &fstest.MapFile{Data: []byte("INSERT INTO log(v) VALUES ('b2');")},
		},
		Ledger: "ledger_b",
	}
	d := &DB{cfg: Config{Sets: []Set{setA, setB}}}
	if err := d.migrate(ctx, dbURL, ""); err != nil {
		t.Fatal(err)
	}
	rows, err := conn.Query(ctx, "SELECT v FROM log ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			t.Fatal(err)
		}
		got = append(got, v)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 || got[0] != "a1" || got[1] != "a3" || got[2] != "b2" {
		t.Fatalf("got %v (want [a1 a3 b2])", got)
	}

	// Ledgers are separate.
	var n int
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM ledger_a").Scan(&n); err != nil || n != 2 {
		t.Fatalf("ledger_a=%d err=%v", n, err)
	}
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM ledger_b").Scan(&n); err != nil || n != 1 {
		t.Fatalf("ledger_b=%d err=%v", n, err)
	}
}
