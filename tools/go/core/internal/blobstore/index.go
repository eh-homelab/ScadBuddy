package blobstore

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// The S3 backend's name in store_blobs.backend (store/s3.py `S3ContentBackend.backend`).
const backendS3 = "s3"

// ObjectKey is the S3 object of kind's blob of sha256 (store/s3.py `object_key`).
func ObjectKey(prefix, kind, sha256 string) string { return prefix + "/" + kind + "/" + sha256 }

// StagingKey is an upload's staging object, the only key its presigned PUT may write: the
// storefront's staging area's form (store/s3.py `staging_key`, `prefix/staging/<32 hex>`),
// named by the ticket's random nonce. No store_blobs row names it, and Python's
// `sweep_unrecorded` takes content keys only, so no sweep removes it while the upload is
// live; the commit deletes it, and one left behind (an upload never committed, or a PUT
// sent again after the commit) goes with the storefront's backstop
// (orders/storefront/staged_files.py `sweep_staged`), once it is `ORPHAN_AGE` (a day)
// old and no storefront_uploads row names it: past the URL's 15 minutes and the
// commit's hour.
func StagingKey(prefix, nonce string) string { return prefix + "/staging/" + nonce }

// IndexKey is the content index's key of kind's blob of sha256
// (store/content_models.py `content_index_key`).
func IndexKey(kind, sha256 string) string { return kind + "-" + sha256 }

// objectLock is the advisory lock's text of the objects of sha256 on backend
// (store/index.py `object_lock_name`, #7477): a stager holds it shared from before its
// upload until its row commits, and a removal of an object no row names holds it
// exclusively, so neither the blob sweep nor a failed save's release removes an object a
// commit is indexing.
func objectLock(backend, sha256 string) string { return "blob-object:" + backend + ":" + sha256 }

// Ref is an object of the store (store/content_models.py BlobRef).
type Ref struct {
	SHA256    string
	Kind      string
	Backend   string
	BackendID string
	Size      int64
}

// keepCopy is store/index.py `_KEEP_COPY`: a row that goes on naming the same object keeps
// its migrated copy and its verification; one that names another object drops them.
const keepCopy = `migrated_backend = CASE WHEN (sha256, backend, backend_id) = ($2, $3, $4) THEN migrated_backend END,
 migrated_backend_id = CASE WHEN (sha256, backend, backend_id) = ($2, $3, $4) THEN migrated_backend_id END,
 migrated_error = CASE WHEN (sha256, backend, backend_id) = ($2, $3, $4) THEN migrated_error END,
 migrated_error_at = CASE WHEN (sha256, backend, backend_id) = ($2, $3, $4) THEN migrated_error_at END,
 verified_at = CASE WHEN (sha256, backend, backend_id) = ($2, $3, $4) THEN verified_at END`

// putIn points key at ref in tx, as store/index.py `BlobIndex.put_in` does with no slug,
// meta {} and no reuse: the row's own lock first, then an update that keeps an `output`
// mark, or an insert. It answers the object the key named before, nil for none.
func putIn(ctx context.Context, tx pgx.Tx, key string, ref Ref) (*Ref, error) {
	for {
		var before Ref
		err := tx.QueryRow(ctx,
			"SELECT sha256, kind, backend, backend_id, size FROM store_blobs WHERE key = $1 FOR UPDATE",
			key).Scan(&before.SHA256, &before.Kind, &before.Backend, &before.BackendID, &before.Size)
		switch {
		case err == nil:
			_, err = tx.Exec(ctx, "UPDATE store_blobs SET "+keepCopy+`,
 sha256 = $2, backend = $3, backend_id = $4, kind = $5, size = $6, slug = NULL,
 meta = '{}'::jsonb || jsonb_strip_nulls(jsonb_build_object('output', store_blobs.meta -> 'output')),
 touched_at = now() WHERE key = $1`,
				key, ref.SHA256, ref.Backend, ref.BackendID, ref.Kind, ref.Size)
			if err != nil {
				return nil, err
			}
			return &before, nil
		case !errors.Is(err, pgx.ErrNoRows):
			return nil, err
		}
		var tag pgconn.CommandTag
		tag, err = tx.Exec(ctx, `INSERT INTO store_blobs (sha256, kind, backend, backend_id, size, slug, meta, key)
 VALUES ($1, $2, $3, $4, $5, NULL, '{}'::jsonb, $6) ON CONFLICT (key) DO NOTHING`,
			ref.SHA256, ref.Kind, ref.Backend, ref.BackendID, ref.Size, key)
		if err != nil {
			return nil, err
		}
		if tag.RowsAffected() == 1 {
			return nil, nil
		}
		// Another put made the key meanwhile: lock its row and update it.
	}
}

// index writes key's row in tx as the commit does: putIn, then the mark store/index.py
// `BlobIndex.mark_verified_in` sets. Every commit has read the object and found its size
// and SHA-256 before it indexes.
func index(ctx context.Context, tx pgx.Tx, key string, ref Ref) (*Ref, error) {
	before, err := putIn(ctx, tx, key, ref)
	if err != nil {
		return before, err
	}
	_, err = tx.Exec(ctx, `UPDATE store_blobs SET verified_at = now() WHERE key = $1 AND sha256 = $2
 AND kind = $3 AND backend = $4 AND backend_id = $5 AND size = $6`,
		key, ref.SHA256, ref.Kind, ref.Backend, ref.BackendID, ref.Size)
	return before, err
}

// usageLock, with the backend's name after it, is the advisory lock one usage measurement
// holds at a time (store/index.py `USAGE_LOCK`, #11193).
const usageLock = "scadbuddy:store_usage"

// usageWorkMem is the memory one measurement may sort and hash in before it spills to
// disk (store/index.py `USAGE_WORK_MEM`).
const usageWorkMem = "64MB"

// usage is the distinct objects on backend and their bytes, and when they were measured,
// from the snapshot in store_usage (store/index.py `BlobIndex.usage`, #11193). With maxAge 0 it measures now,
// after any measurement another process runs. With maxAge it answers a snapshot that
// recent; an older one is measured again under a try-lock, and while another process holds
// it the last snapshot answers. With no snapshot yet it waits for that process and answers
// what it kept. With no store_usage table yet (noTable) every call measures.
func usage(ctx context.Context, pool *pgxpool.Pool, backend string, maxAge time.Duration) (count, total int64, measuredAt time.Time, err error) {
	lock := usageLock + ":" + backend
	if maxAge > 0 {
		var kept bool
		var age time.Duration
		if count, total, measuredAt, age, kept, err = keptUsage(ctx, pool, backend); err != nil {
			return 0, 0, time.Time{}, err
		}
		if kept && age <= maxAge {
			return count, total, measuredAt, nil
		}
		measured := false
		err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			var held bool
			if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))`, lock).Scan(&held); err != nil || !held {
				return err
			}
			measured = true
			count, total, measuredAt, err = measureUsage(ctx, tx, backend)
			return err
		})
		if err != nil || measured || kept {
			return count, total, measuredAt, err
		}
	}
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, lock); err != nil {
			return err
		}
		if maxAge > 0 {
			// There was no snapshot above, so one here was kept during the wait: it answers
			// whatever its age, or every waiter would measure in turn.
			var kept bool
			if count, total, measuredAt, _, kept, err = keptUsage(ctx, tx, backend); err != nil || kept {
				return err
			}
		}
		count, total, measuredAt, err = measureUsage(ctx, tx, backend)
		return err
	})
	return count, total, measuredAt, err
}

// keptUsage is the backend's snapshot in store_usage, when it was measured and its age, if
// there is one
// (store/index.py `_kept_usage`). It reads in a transaction of its own, a savepoint in a
// caller's: a missing table must not abort that one.
func keptUsage(ctx context.Context, db interface {
	Begin(context.Context) (pgx.Tx, error)
}, backend string) (count, total int64, measuredAt time.Time, age time.Duration, kept bool, err error) {
	var seconds float64
	err = pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT count, bytes, measured_at, extract(epoch FROM now() - measured_at)::float8
 FROM store_usage WHERE backend = $1`, backend).Scan(&count, &total, &measuredAt, &seconds)
	})
	if errors.Is(err, pgx.ErrNoRows) || noTable(err) {
		return 0, 0, time.Time{}, 0, false, nil
	}
	return count, total, measuredAt, time.Duration(seconds * float64(time.Second)), err == nil, err
}

// measureUsage aggregates backend's rows of store_blobs and keeps the result in store_usage
// (store/index.py `_measure_usage`). The caller holds usageLock, so the clock read here,
// before the aggregate, orders the measurements as they ran (a transaction's now() is its
// start, which can come before an earlier measurement's).
func measureUsage(ctx context.Context, tx pgx.Tx, backend string) (count, total int64, measuredAt time.Time, err error) {
	if err := tx.QueryRow(ctx, `SELECT clock_timestamp() FROM set_config('work_mem', $1, true)`, usageWorkMem).Scan(&measuredAt); err != nil {
		return 0, 0, time.Time{}, err
	}
	rows, err := tx.Query(ctx, `SELECT kind, count(*), coalesce(sum(size), 0)::bigint FROM (
 SELECT backend_id, min(kind) AS kind, max(size) AS size FROM store_blobs
 WHERE backend = $1 GROUP BY backend_id) AS objects GROUP BY kind`, backend)
	if err != nil {
		return 0, 0, time.Time{}, err
	}
	byKind := map[string]int64{}
	for rows.Next() {
		var kind string
		var n, b int64
		if err := rows.Scan(&kind, &n, &b); err != nil {
			rows.Close()
			return 0, 0, time.Time{}, err
		}
		count, total, byKind[kind] = count+n, total+b, b
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, 0, time.Time{}, err
	}
	// In a savepoint: without the table the measurement still answers.
	err = pgx.BeginFunc(ctx, tx, func(keep pgx.Tx) error {
		_, err := keep.Exec(ctx, `INSERT INTO store_usage (backend, count, bytes, by_kind, measured_at)
 VALUES ($1, $2, $3, $4, $5) ON CONFLICT (backend) DO UPDATE SET count = EXCLUDED.count,
 bytes = EXCLUDED.bytes, by_kind = EXCLUDED.by_kind, measured_at = EXCLUDED.measured_at`,
			backend, count, total, byKind, measuredAt)
		return err
	})
	if noTable(err) {
		err = nil
	}
	return count, total, measuredAt, err
}

// noTable is whether err says a table does not exist: core can serve before the API has
// applied the migration that makes store_usage, and then each usage is measured.
func noTable(err error) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && pg.Code == "42P01"
}
