package platedocs

import (
	"context"
	"errors"
	"io"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
)

type pgSources struct{ pool *pgxpool.Pool }

func (s pgSources) OutputSHA(ctx context.Context, id string) (string, bool, error) {
	var sha *string
	err := s.pool.QueryRow(ctx, `SELECT b.sha256 FROM outputs o
		LEFT JOIN store_blobs b ON b.key = o.model_blob
		WHERE o.output_id = $1`, id).Scan(&sha)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil || sha == nil {
		return "", err == nil, err
	}
	return *sha, true, nil
}

func (s pgSources) LibrarySHA(ctx context.Context, id int64) (string, bool, error) {
	var sha string
	err := s.pool.QueryRow(ctx, `SELECT sha256 FROM library_files WHERE id = $1 AND deleted_at IS NULL`, id).Scan(&sha)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	return sha, err == nil, err
}

type store struct{ *blobstore.Blobs }

func (s store) Read(ctx context.Context, key string, limit int64) ([]byte, bool, error) {
	var size int64
	err := s.Pool.QueryRow(ctx, "SELECT size FROM store_blobs WHERE key = $1", key).Scan(&size)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if size > limit {
		return nil, false, ErrTooLarge
	}
	rc, found, err := s.Fetch(ctx, key)
	if err != nil || !found {
		return nil, false, err
	}
	defer rc.Close()
	// Read to the end: a wrong object is told only there (blobstore.ErrBlobMismatch).
	body, err := readAll(rc, limit)
	return body, err == nil, err
}

func (s store) Open(ctx context.Context, key string, limit int64) (io.ReadCloser, int64, bool, error) {
	var size int64
	err := s.Pool.QueryRow(ctx, "SELECT size FROM store_blobs WHERE key = $1", key).Scan(&size)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, 0, false, nil
	}
	if err != nil {
		return nil, 0, false, err
	}
	if size > limit {
		return nil, 0, false, ErrTooLarge
	}
	rc, found, err := s.Fetch(ctx, key)
	if err != nil || !found {
		return nil, 0, false, err
	}
	return rc, size, true, nil
}

func (s store) Touch(ctx context.Context, keys []string) (int, error) {
	tag, err := s.Pool.Exec(ctx, "UPDATE store_blobs SET touched_at = now() WHERE key = ANY($1)", keys)
	if err != nil {
		return 0, err
	}
	return int(tag.RowsAffected()), nil
}
