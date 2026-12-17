package testdb

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/testdb"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Env names the Postgres server the tests use, as the backend's tests do.
const Env = "SCADBUDDY_TEST_DATABASE_URL"

// RequiredEnv makes a missing server a failure, for CI.
const RequiredEnv = "SCADBUDDY_TEST_POSTGRES_REQUIRED"

var db = testdb.New(testdb.Config{
	Env:         Env,
	RequiredEnv: RequiredEnv,
	Sets: []testdb.Set{
		{FS: os.DirFS(migrationsDir("migrations")), Ledger: "scadbuddy_migrations"},
		{FS: os.DirFS(migrationsDir("migrations_agent")), Ledger: "ai_migrations"},
	},
	AfterMigrate: func(ctx context.Context, conn *pgx.Conn) error {
		// The migrations publish history events (#6949: the property history's
		// back-fill, the item kinds' schemas). A test starts with the log as it
		// was before them: empty, from seq 1, behind the history subscriber's cursor.
		_, err := conn.Exec(ctx, "TRUNCATE events RESTART IDENTITY")
		return err
	},
})

func migrationsDir(name string) string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Join(filepath.Dir(file), "../../../../../backend/scadbuddy", name)
}

// New is a pool on a fresh copy of the migrated database, dropped when the test ends.
func New(t *testing.T) *pgxpool.Pool {
	t.Helper()
	return db.New(t)
}

// NewWith is New, its pool's config first given to configure (a tracer, say).
func NewWith(t *testing.T, configure func(*pgxpool.Config)) *pgxpool.Pool {
	t.Helper()
	return db.NewWith(t, configure)
}

// Migrated is a pool on a database of its own, migrated from nothing as the API migrates
// one: its event log keeps what the migrations published, which New's template drops. With
// before set (a migration file's id), it stops at the first file whose id is not less than
// before, and rest applies the remaining files, so a test can seed rows that an older build
// wrote. It is slower than New; it is for a test of what the migrations write.
func Migrated(t *testing.T, before string) (pool *pgxpool.Pool, rest func()) {
	t.Helper()
	return db.Migrated(t, before)
}

// Main runs a package's tests and drops the template database after them.
func Main(m *testing.M) { db.Main(m) }
