package migrate

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash/fnv"
	"io/fs"
	"regexp"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

// NameRE is the migration file name: <yyyymmdd>T<hhmm>Z_<slug>.sql (UTC).
var NameRE = regexp.MustCompile(`^(\d{8}T\d{4}Z_[a-z0-9_]+)\.sql$`)

const (
	DefaultLockTimeoutMS      = 10_000
	DefaultStatementTimeoutMS = 60_000
)

// File is one migration, read from an fs.FS.
type File struct {
	ID       string
	SQL      string
	Checksum string
}

// Options configures Apply.
type Options struct {
	// LockTimeoutMS bounds the wait for the advisory lock and for table locks.
	// Zero uses DefaultLockTimeoutMS.
	LockTimeoutMS int
	// StatementTimeoutMS bounds each statement. Zero uses DefaultStatementTimeoutMS.
	StatementTimeoutMS int
	// LockKey is the advisory lock key. Zero derives one from the ledger table name.
	LockKey int64
}

// ChecksumError is an applied file whose SQL no longer matches its recorded checksum.
type ChecksumError struct {
	ID       string
	Recorded string
	Now      string
}

func (e *ChecksumError) Error() string {
	r, n := e.Recorded, e.Now
	if len(r) > 12 {
		r = r[:12] + "…"
	}
	if len(n) > 12 {
		n = n[:12] + "…"
	}
	return fmt.Sprintf("migration %s was applied with different SQL (recorded sha256 %s, now %s): merged migration files must never be edited; restore it and add a new file instead", e.ID, r, n)
}

// NameError is a file in the migration set whose name is not a migration id.
type NameError struct{ Name string }

func (e *NameError) Error() string {
	return fmt.Sprintf("%s is not a migration: files must be named <yyyymmdd>T<hhmm>Z_<slug>.sql (UTC, slug in [a-z0-9_])", e.Name)
}

// Apply applies migration files from migrations not yet in ledgerTable, in id order,
// in one transaction under pg_advisory_xact_lock. It records each file's SHA-256
// checksum and refuses a changed checksum of an applied file. A ledger row for a file
// not in migrations is left alone. conn is used for the whole operation.
func Apply(ctx context.Context, conn *pgx.Conn, migrations fs.FS, ledgerTable string, opts Options) ([]string, error) {
	files, err := Load(migrations)
	if err != nil {
		return nil, err
	}
	lockTimeout := opts.LockTimeoutMS
	if lockTimeout <= 0 {
		lockTimeout = DefaultLockTimeoutMS
	}
	statementTimeout := opts.StatementTimeoutMS
	if statementTimeout <= 0 {
		statementTimeout = DefaultStatementTimeoutMS
	}
	lockKey := opts.LockKey
	if lockKey == 0 {
		lockKey = LockKey(ledgerTable)
	}
	quoted := pgx.Identifier{ledgerTable}.Sanitize()

	tx, err := conn.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx) //nolint:errcheck

	if _, err := tx.Exec(ctx, fmt.Sprintf("SET LOCAL lock_timeout = %d", lockTimeout)); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, fmt.Sprintf("SET LOCAL statement_timeout = %d", statementTimeout)); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", lockKey); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS `+quoted+` (`+
		`id text PRIMARY KEY, version integer UNIQUE, story text, checksum text,`+
		` applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `ALTER TABLE `+quoted+` ADD COLUMN IF NOT EXISTS checksum text`); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, `SELECT id, checksum FROM `+quoted)
	if err != nil {
		return nil, err
	}
	recorded := map[string]*string{}
	for rows.Next() {
		var id string
		var checksum *string
		if err := rows.Scan(&id, &checksum); err != nil {
			rows.Close()
			return nil, err
		}
		recorded[id] = checksum
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()

	var applied []string
	for _, f := range files {
		if got, ok := recorded[f.ID]; ok {
			if got == nil {
				if _, err := tx.Exec(ctx, `UPDATE `+quoted+` SET checksum = $1 WHERE id = $2`, f.Checksum, f.ID); err != nil {
					return nil, err
				}
			} else if *got != f.Checksum {
				return nil, &ChecksumError{ID: f.ID, Recorded: *got, Now: f.Checksum}
			}
			continue
		}
		if _, err := tx.Exec(ctx, f.SQL, pgx.QueryExecModeSimpleProtocol); err != nil {
			return nil, &FileError{ID: f.ID, Err: err}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO `+quoted+` (id, checksum) VALUES ($1, $2)`, f.ID, f.Checksum); err != nil {
			return nil, err
		}
		applied = append(applied, f.ID)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return applied, nil
}

// FileError is a migration file that failed to apply.
type FileError struct {
	ID  string
	Err error
}

func (e *FileError) Error() string { return e.ID + ": " + e.Err.Error() }
func (e *FileError) Unwrap() error { return e.Err }

// Load reads and validates migration files from migrations, in id order.
func Load(migrations fs.FS) ([]File, error) {
	entries, err := fs.ReadDir(migrations, ".")
	if err != nil {
		return nil, err
	}
	out := make([]File, 0, len(entries))
	for _, e := range entries {
		name := e.Name()
		m := NameRE.FindStringSubmatch(name)
		if m == nil {
			// Ignore directories; refuse non-matching files.
			if e.IsDir() {
				continue
			}
			return nil, &NameError{Name: name}
		}
		b, err := fs.ReadFile(migrations, name)
		if err != nil {
			return nil, err
		}
		sum := sha256.Sum256(b)
		out = append(out, File{ID: m[1], SQL: string(b), Checksum: hex.EncodeToString(sum[:])})
	}
	slices.SortFunc(out, func(a, b File) int { return strings.Compare(a.ID, b.ID) })
	return out, nil
}

// Checksum is the SHA-256 hex digest of SQL as UTF-8 bytes.
func Checksum(sql string) string {
	sum := sha256.Sum256([]byte(sql))
	return hex.EncodeToString(sum[:])
}

// LockKey derives a stable advisory lock key from a ledger table name.
func LockKey(ledgerTable string) int64 {
	h := fnv.New64a()
	_, _ = h.Write([]byte("pgkit/migrate:"))
	_, _ = h.Write([]byte(ledgerTable))
	v := h.Sum64()
	// Keep it in signed int64 range for pg_advisory_xact_lock(bigint).
	return int64(v & 0x7fffffffffffffff)
}

var ErrNoFiles = errors.New("no migration files")
