# pgkit

Small Postgres building blocks for ScadBuddy Go services.

This module is `github.com/eh-homelab/ScadBuddy/tools/go/pgkit` and is meant to be
imported by other Go modules. It depends only on `github.com/jackc/pgx/v5` and the
standard library (no dependency on `tools/go/core` or ScadBuddy's schema).

## Packages

### `pgkit/seal`

Envelope encryption for secrets at rest, compatible with ScadBuddy's sealed format
(`backend/scadbuddy/core/secrets.py` / `agent/src/secrets.ts`).

- `seal.Load` / `seal.FromBase64` / `seal.NewKEK` load a KEK (32 random bytes,
  base64-encoded, e.g. `openssl rand -base64 32`).
- `seal.SealSecret` / `seal.OpenSecret` seal a secret under a fresh data key, and the
  data key under the KEK (AAD `"v2|<context>"`; v1 opens for compatibility).
- `seal.LoadKeys` / `Keys.Opener` / `Keys.Derive` support key rotation and HKDF
  derivation from the current KEK.
- Subject/payload helpers (`SealPayload`, `OpenPayload`, `SubjectOf`, ...) seal
  workflow payloads per subject.
- Canonical JSON / hashing (`Canonical`, `InputHash`, `ResponseHash`) match the
  agent's approval/gate hashing.

```go
kek, err := seal.Load(os.Getenv(seal.Variable))
if err != nil { /* handle */ }
env := seal.SealSecret(kek, "secret-value", "settings:my_key")
plain, err := seal.OpenSecret(kek, env, "settings:my_key")
```

### `pgkit/migrate`

A generic Postgres migration runner for timestamped SQL files.

- Migrations are `*.sql` files named `<yyyymmdd>T<hhmm>Z_<slug>.sql` (UTC). A bad name
  is an error.
- `migrate.Apply` applies files not yet in the ledger, in id order, in one transaction
  under `pg_advisory_xact_lock`.
- Each file runs with the simple query protocol (multi-statement files work). A
  SHA-256 checksum of the file bytes is recorded; a changed checksum for an applied
  file is refused. A ledger row for a file not present in the set is left alone.
- `Options` configure `lock_timeout`/`statement_timeout` and the advisory lock key.

```go
files := os.DirFS("/path/to/migrations")
applied, err := migrate.Apply(ctx, conn, files, "my_migrations", migrate.Options{})
```

### `pgkit/testdb`

A generic test helper that gives each test a fresh database migrated from a template.

- `testdb.New(testdb.Config{...})` creates a package-level DB. Configure the database
  URL env var, an optional "required" env var, and one or more migration sets
  (`fs.FS` + ledger table name, applied in order).
- `db.New(t)` / `db.NewWith(t, configure)` creates a migrated template database once
  per package (`sync.Once`), then creates a fresh `CREATE DATABASE ... TEMPLATE ...`
  per test and drops it with `DROP DATABASE ... WITH (FORCE)` in `t.Cleanup`.
- When the URL env var is empty the test is skipped; when the required env var is set
  it fails instead.
- `db.Migrated(t, before)` creates a fresh database migrated only up to `before` and
  returns a `rest()` function that applies the remaining migrations (for data-migration
  tests).
- `db.Main(m)` runs tests and drops the template database.

```go
var db = testdb.New(testdb.Config{
	Env:         "MY_TEST_DATABASE_URL",
	RequiredEnv: "MY_TEST_POSTGRES_REQUIRED",
	Sets: []testdb.Set{
		{FS: os.DirFS("migrations"), Ledger: "my_migrations"},
	},
})

func TestMain(m *testing.M) { db.Main(m) }

func TestSomething(t *testing.T) {
	pool := db.New(t)
	// use pool...
}
```

## License

Apache-2.0, same as ScadBuddy (see the repository `LICENSE`).
