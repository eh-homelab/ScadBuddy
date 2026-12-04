package blobstore

import (
	"context"
	"fmt"
	"net/http"
)

// DeleteNamed removes the blob that CommitNamed indexed under the readable key name: its
// object, then its row. Python's sweep never takes a named object (CommitNamed), so its
// caller deletes it here. It answers the row's size, or found false when no row names it. A
// call that failed after the object's DELETE leaves the row, and the next call deletes the
// object again (S3 answers a missing one 204 or 404) and then the row, so a retry is safe.
// The object stays while another row names it as its own or as its migrated copy.
func (b *Blobs) DeleteNamed(ctx context.Context, name string) (size int64, found bool, err error) {
	ref, found, err := b.row(ctx, name)
	if err != nil || !found {
		return 0, found, err
	}
	if ref.Backend == backendS3 {
		var shared bool
		if err := b.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM store_blobs WHERE key <> $1
			AND ((backend, backend_id) = ($2, $3) OR (migrated_backend, migrated_backend_id) = ($2, $3)))`,
			name, ref.Backend, ref.BackendID).Scan(&shared); err != nil {
			return 0, true, err
		}
		if !shared {
			if err := b.deleteObject(ctx, ref.BackendID); err != nil {
				return 0, true, err
			}
		}
	}
	tag, err := b.Pool.Exec(ctx, "DELETE FROM store_blobs WHERE key = $1 AND backend_id = $2", name, ref.BackendID)
	if err != nil {
		return 0, true, err
	}
	if tag.RowsAffected() == 0 {
		// Another call deleted it, or a commit replaced it meanwhile: the new row's object
		// stays, and the caller's next sweep finds it.
		return 0, false, nil
	}
	return ref.Size, true, nil
}

// deleteObject is a presigned DELETE of objectKey on the store's S3 backend.
func (b *Blobs) deleteObject(ctx context.Context, objectKey string) error {
	store, err := b.s3Store(ctx)
	if err != nil {
		return err
	}
	url, err := store.S3.presign(http.MethodDelete, objectKey, nil, readTTL, b.Now())
	if err != nil {
		return notConfigured(err.Error())
	}
	res, err := b.send(ctx, http.MethodDelete, url, nil, nil)
	if err != nil {
		return err
	}
	res.Body.Close()
	if res.StatusCode/100 != 2 && res.StatusCode != http.StatusNotFound {
		return unavailable(fmt.Sprintf("the S3 store answered %d to the blob's DELETE", res.StatusCode))
	}
	return nil
}
