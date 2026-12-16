package testdb

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"io"
	"io/fs"
	"net/url"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/migrate"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Set is one migration set: an fs.FS of <yyyymmdd>T<hhmm>Z_<slug>.sql files
// applied into a named ledger table.
type Set struct {
	FS     fs.FS
	Ledger string
	// LockKey is the advisory lock key for this set. Zero derives one from Ledger.
	LockKey int64
}

// Config configures a DB.
type Config struct {
	// Env is the name of the environment variable holding the Postgres URL.
	Env string
	// RequiredEnv, when set and non-empty in the environment, makes a missing
	// database URL a failure instead of a skip.
	RequiredEnv string
	// Sets are the migration sets applied in order.
	Sets []Set
	// AfterMigrate runs on the template database after migrations. It can be used
	// to clear logs or seed data. Nil means no-op.
	AfterMigrate func(ctx context.Context, conn *pgx.Conn) error
}

// DB manages a migrated template database for a package's tests.
type DB struct {
	cfg      Config
	once     sync.Once
	template string
	buildErr error
}

// New creates a DB. It does not connect until first use.
func New(cfg Config) *DB { return &DB{cfg: cfg} }

// New creates a pool on a fresh copy of the migrated template database, dropped
// when the test ends. It skips when the configured URL env var is empty (or fails
// when RequiredEnv is set).
func (d *DB) New(t *testing.T) *pgxpool.Pool {
	t.Helper()
	return d.NewWith(t, nil)
}

// NewWith is like New but configures the pool before connecting.
func (d *DB) NewWith(t *testing.T, configure func(*pgxpool.Config)) *pgxpool.Pool {
	t.Helper()
	server := d.server(t)
	d.once.Do(func() { d.template, d.buildErr = d.build(server, true) })
	if d.buildErr != nil {
		t.Fatal(d.buildErr)
	}
	name := "pgkit_test_" + random()
	ctx := context.Background()
	if err := admin(ctx, server, "CREATE DATABASE "+name+" TEMPLATE "+d.template); err != nil {
		t.Fatal(err)
	}
	cfg, err := pgxpool.ParseConfig(withDB(server, name))
	if err != nil {
		t.Fatal(err)
	}
	if configure != nil {
		configure(cfg)
	}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		pool.Close()
		if err := admin(ctx, server, "DROP DATABASE IF EXISTS "+name+" WITH (FORCE)"); err != nil {
			t.Error(err)
		}
	})
	return pool
}

// Migrated creates a fresh database migrated from nothing, returns a pool on it,
// and a function that applies the remaining migrations (those with id >= before).
// If before is empty, all migrations are applied and rest is a no-op. It is slower
// than New; use it for tests that need to observe migration effects.
func (d *DB) Migrated(t *testing.T, before string) (pool *pgxpool.Pool, rest func()) {
	t.Helper()
	server := d.server(t)
	ctx := context.Background()
	name := "pgkit_test_" + random()
	if err := admin(ctx, server, "CREATE DATABASE "+name); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := admin(ctx, server, "DROP DATABASE IF EXISTS "+name+" WITH (FORCE)"); err != nil {
			t.Error(err)
		}
	})
	if err := d.migrate(ctx, withDB(server, name), before); err != nil {
		t.Fatal(err)
	}
	pool, err := pgxpool.New(ctx, withDB(server, name))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool, func() {
		t.Helper()
		if err := d.migrate(ctx, withDB(server, name), ""); err != nil {
			t.Fatal(err)
		}
	}
}

// Main runs tests and drops the template database after.
func (d *DB) Main(m *testing.M) {
	code := m.Run()
	if d.template != "" {
		_ = admin(context.Background(), os.Getenv(d.cfg.Env), "DROP DATABASE IF EXISTS "+d.template+" WITH (FORCE)")
	}
	os.Exit(code)
}

func (d *DB) server(t *testing.T) string {
	t.Helper()
	server := os.Getenv(d.cfg.Env)
	if server == "" {
		if d.cfg.RequiredEnv != "" && os.Getenv(d.cfg.RequiredEnv) != "" {
			t.Fatalf("%s is not set", d.cfg.Env)
		}
		t.Skipf("%s is not set", d.cfg.Env)
	}
	return server
}

func (d *DB) build(server string, runAfter bool) (string, error) {
	name := "pgkit_template_" + random()
	ctx := context.Background()
	if err := admin(ctx, server, "CREATE DATABASE "+name); err != nil {
		return "", err
	}
	dbURL := withDB(server, name)
	if err := d.migrate(ctx, dbURL, ""); err != nil {
		return name, err
	}
	if runAfter && d.cfg.AfterMigrate != nil {
		conn, err := pgx.Connect(ctx, dbURL)
		if err != nil {
			return name, err
		}
		err = d.cfg.AfterMigrate(ctx, conn)
		_ = conn.Close(ctx)
		if err != nil {
			return name, err
		}
	}
	return name, nil
}

func (d *DB) migrate(ctx context.Context, dbURL, before string) error {
	conn, err := pgx.Connect(ctx, dbURL)
	if err != nil {
		return err
	}
	defer conn.Close(ctx)
	// Apply sets in order. Within a set, files are applied in id order. The
	// sets are kept separate (not merged) so cross-set ordering matches the
	// caller's configured sequence.
	for _, set := range d.cfg.Sets {
		files, err := migrate.Load(set.FS)
		if err != nil {
			return err
		}
		for _, f := range files {
			if before != "" && f.ID >= before {
				break
			}
			sub, err := subFS(set.FS, []migrate.File{f})
			if err != nil {
				return err
			}
			if _, err := migrate.Apply(ctx, conn, sub, set.Ledger, migrate.Options{LockKey: set.LockKey}); err != nil {
				return err
			}
		}
		// Ensure the ledger exists even when this set applied nothing.
		appliedAny := false
		for _, f := range files {
			if before == "" || f.ID < before {
				appliedAny = true
				break
			}
		}
		if !appliedAny {
			empty, err := subFS(set.FS, nil)
			if err != nil {
				return err
			}
			if _, err := migrate.Apply(ctx, conn, empty, set.Ledger, migrate.Options{LockKey: set.LockKey}); err != nil {
				return err
			}
		}
	}
	return nil
}

type mapFS map[string][]byte

func (m mapFS) Open(name string) (fs.File, error) {
	b, err := m.ReadFile(name)
	if err != nil {
		return nil, err
	}
	return &mapFile{name: name, b: b}, nil
}
func (m mapFS) ReadFile(name string) ([]byte, error) {
	b, ok := m[name]
	if !ok {
		return nil, &fs.PathError{Op: "read", Path: name, Err: fs.ErrNotExist}
	}
	out := make([]byte, len(b))
	copy(out, b)
	return out, nil
}
func (m mapFS) ReadDir(name string) ([]fs.DirEntry, error) {
	if name != "." {
		return nil, &fs.PathError{Op: "readdir", Path: name, Err: fs.ErrNotExist}
	}
	entries := make([]fs.DirEntry, 0, len(m))
	for n, b := range m {
		nb := b
		entries = append(entries, mapDirEntry{name: n, size: len(nb)})
	}
	sortDirEntries(entries)
	return entries, nil
}

func sortDirEntries(entries []fs.DirEntry) {
	// small local sort to avoid extra imports
	for i := 1; i < len(entries); i++ {
		for j := i; j > 0 && entries[j].Name() < entries[j-1].Name(); j-- {
			entries[j], entries[j-1] = entries[j-1], entries[j]
		}
	}
}

type mapFile struct {
	name string
	b    []byte
	off  int
}

func (f *mapFile) Stat() (fs.FileInfo, error) {
	return mapFileInfo{name: f.name, size: len(f.b)}, nil
}
func (f *mapFile) Read(p []byte) (int, error) {
	if f.off >= len(f.b) {
		return 0, io.EOF
	}
	n := copy(p, f.b[f.off:])
	f.off += n
	return n, nil
}
func (f *mapFile) Close() error { return nil }

type mapFileInfo struct {
	name string
	size int
}

func (i mapFileInfo) Name() string       { return i.name }
func (i mapFileInfo) Size() int64        { return int64(i.size) }
func (i mapFileInfo) Mode() fs.FileMode  { return 0444 }
func (i mapFileInfo) ModTime() time.Time { return time.Time{} }
func (i mapFileInfo) IsDir() bool        { return false }
func (i mapFileInfo) Sys() any           { return nil }

type mapDirEntry struct {
	name string
	size int
}

func (d mapDirEntry) Name() string               { return d.name }
func (d mapDirEntry) IsDir() bool                { return false }
func (d mapDirEntry) Type() fs.FileMode          { return 0 }
func (d mapDirEntry) Info() (fs.FileInfo, error) { return mapFileInfo(d), nil }

func subFS(src fs.FS, files []migrate.File) (fs.FS, error) {
	m := mapFS{}
	for _, f := range files {
		name := f.ID + ".sql"
		b, err := fs.ReadFile(src, name)
		if err != nil {
			return nil, err
		}
		m[name] = b
	}
	// When before filtered everything out, we still need to ensure the ledger
	// exists so subsequent rest() applies work. Apply on an empty FS would return
	// "no files" style? No - Load of empty dir returns empty slice; Apply will
	// create ledger and apply nothing. That is what we want.
	// But Apply also reads the dir: our empty mapFS has no entries, which is fine.
	return m, nil
}

func admin(ctx context.Context, server, sqlStmt string) error {
	conn, err := pgx.Connect(ctx, server)
	if err != nil {
		return err
	}
	defer conn.Close(ctx)
	_, err = conn.Exec(ctx, sqlStmt, pgx.QueryExecModeSimpleProtocol)
	return err
}

func withDB(server, database string) string {
	u, err := url.Parse(server)
	if err != nil {
		panic(err)
	}
	u.Path = "/" + database
	return u.String()
}

func random() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// Ensure compile-time interface checks.
var (
	_ fs.FS         = mapFS{}
	_ fs.ReadFileFS = mapFS{}
	_ fs.ReadDirFS  = mapFS{}
)
