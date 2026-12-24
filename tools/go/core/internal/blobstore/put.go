package blobstore

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
)

// Put stores body as a blob of kind, for a Go handler in core that took the bytes itself
// (#8155; the page PUTs its own scan photo through area scan's presigned upload, #8162, and
// a caller that holds the bytes, such as the agent's label draft, sends them to core). It is put with the row written as a commit writes it
// (record): the kind's limit is checked first, then put spools the bytes, holds the
// object's stage lock shared, reuses an object of the same bytes or stores them with the
// store's caps checked (stage), and refuses a content object that is not body (409
// store_object_mismatch). The object is PUT typed mediaType and private, as a commit's is.
// Its refusals are the area's (*httpx.Problem with a reason).
func (b *Blobs) Put(ctx context.Context, kind, mediaType string, body []byte) (Committed, error) {
	limit, ok := Kinds[kind]
	if !ok {
		return Committed{}, refused(http.StatusUnprocessableEntity, "kind_not_allowed",
			fmt.Sprintf("no blob of kind %q may be stored", kind))
	}
	size := int64(len(body))
	if size > limit {
		return Committed{}, refused(http.StatusRequestEntityTooLarge, "upload_too_large",
			fmt.Sprintf("a %s blob is at most %d bytes, not %d", kind, limit, size))
	}
	store, err := b.s3Store(ctx)
	if err != nil {
		return Committed{}, err
	}
	file, done, err := spool(body)
	if err != nil {
		return Committed{}, err
	}
	defer done()
	var committed Committed
	_, err = b.put(ctx, store, kind, mediaType, file, func(ctx context.Context, ref Ref) (bool, error) {
		committed = Committed{Key: IndexKey(kind, ref.SHA256), SHA256: ref.SHA256, Size: ref.Size}
		return true, b.record(ctx, committed.Key, ref)
	})
	if err != nil {
		return Committed{}, err
	}
	return committed, nil
}

// PutNamed stores body as a blob of kind, one of kinds with its limit, at the readable key name
// (<prefix>/<name>), indexed under name as CommitNamed indexes an upload, for a Go handler in core
// that took the bytes itself: a recorded shell's parts (#11495). Bytes at that key
// already are replaced, so a caller that must not lose them checks first.
// The caller deletes it (DeleteNamed): Python's sweep never takes a named object.
func (b *Blobs) PutNamed(ctx context.Context, kinds map[string]int64, kind, mediaType, name string, body []byte) (Ref, error) {
	limit, ok := kinds[kind]
	size := int64(len(body))
	switch {
	case !ok:
		return Ref{}, refused(http.StatusUnprocessableEntity, "kind_not_allowed",
			fmt.Sprintf("no blob of kind %q may be stored", kind))
	case size > limit:
		return Ref{}, refused(http.StatusRequestEntityTooLarge, "upload_too_large",
			fmt.Sprintf("a %s blob is at most %d bytes, not %d", kind, limit, size))
	}
	store, err := b.s3Store(ctx)
	if err != nil {
		return Ref{}, err
	}
	file, done, err := spool(body)
	if err != nil {
		return Ref{}, err
	}
	defer done()
	sha, _, err := digest(file)
	if err != nil {
		return Ref{}, err
	}
	release, err := b.hold(ctx, sha)
	if err != nil {
		return Ref{}, err
	}
	defer release()
	if err := b.room(ctx, store, size); err != nil {
		return Ref{}, err
	}
	ref, err := b.putObject(ctx, store, store.S3.Prefix+"/"+name, kind, mediaType, sha, size, file)
	if err != nil {
		return Ref{}, err
	}
	return ref, b.record(ctx, name, ref)
}

// spool is data in a temporary file, for put; done closes and removes it.
func spool(data []byte) (*os.File, func(), error) {
	f, err := os.CreateTemp("", "blob-put-*")
	if err != nil {
		return nil, nil, err
	}
	done := func() {
		_ = f.Close()
		_ = os.Remove(f.Name())
	}
	if _, err := io.Copy(f, bytes.NewReader(data)); err != nil {
		done()
		return nil, nil, err
	}
	return f, done, nil
}
