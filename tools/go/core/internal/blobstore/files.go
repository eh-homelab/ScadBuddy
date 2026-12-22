package blobstore

// CommitFile commits a presigned upload (BeginUpload) as a published directory of one file
// (PublishFile), the form Python keeps an attachment in (orders/attachments.py `_keep`: the
// blob attachment-<sha256>, whose one file is `file`), so Python's readers of such a blob
// read it as they read their own (#9283: an invoice's file).

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
)

// FileEntry is the name of the one file in a directory blob that CommitFile publishes
// (orders/attachments.py BLOB_FILE).
const FileEntry = "file"

// headBytes is how much of a committed file CommitFile hands its check.
const headBytes = 512

// FileUpload is an upload CommitFile committed: the blob key it is kept under, and the
// SHA-256, size and media type that begin signed in. Caller is the caller begin named, and
// Nonce the upload's own random id: no other upload has it.
type FileUpload struct {
	Key       string
	SHA256    string
	Size      int64
	MediaType string
	Caller    string
	Nonce     string
}

// CommitFile commits the upload id that BeginUpload gave a caller accept takes, of one of
// kinds: the staging object's size and SHA-256 are checked as it is spooled, check reads the
// file's first bytes with the media type begin signed in, and the bytes are published as the one file FileEntry of the blob
// key(sha256), unless the store holds that blob already (Claim). The staging object is then
// deleted. A commit sent again after its staging object went (a lost answer) checks the blob
// it published instead. A ticket accept refuses, or one of a kind not in kinds, is a 404
// upload_not_found; check's error is answered as it is, with the staging object kept.
func (b *Blobs) CommitFile(ctx context.Context, accept func(caller string) bool, kinds map[string]int64, id string,
	key func(sha256 string) string, check func(mediaType string, head []byte) error) (FileUpload, error) {
	if len(id) > 1024 || !uploadIDPattern.MatchString(id) {
		return FileUpload{}, unknownUpload()
	}
	t, err := openTicket(b.Keys, id)
	if err != nil || !accept(t.Caller) {
		return FileUpload{}, unknownUpload()
	}
	if _, ok := kinds[t.Kind]; !ok {
		return FileUpload{}, unknownUpload()
	}
	if !b.Now().Before(t.Expires.Add(commitGrace)) {
		return FileUpload{}, refused(http.StatusGone, "upload_expired", "the upload expired; ask for another")
	}
	store, err := b.s3Store(ctx)
	if err != nil {
		return FileUpload{}, err
	}
	done := FileUpload{Key: key(t.SHA256), SHA256: t.SHA256, Size: t.Size, MediaType: t.MediaType,
		Caller: t.Caller, Nonce: t.Nonce}
	staging := StagingKey(store.S3.Prefix, t.Nonce)
	file, found, err := b.spoolStaging(ctx, store.S3, staging, t)
	switch {
	case errors.Is(err, ErrBlobMismatch):
		return FileUpload{}, refused(http.StatusUnprocessableEntity, "upload_mismatch",
			"what was uploaded is not the size and sha256 asked for")
	case err != nil:
		return FileUpload{}, err
	case !found:
		return done, b.published(ctx, done, check)
	}
	defer func() {
		_ = file.Close()
		_ = os.Remove(file.Name())
	}()
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return FileUpload{}, err
	}
	head := make([]byte, headBytes)
	n, err := io.ReadFull(file, head)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, io.EOF) {
		return FileUpload{}, err
	}
	if err := check(t.MediaType, head[:n]); err != nil {
		return FileUpload{}, err
	}
	if err := b.publishOnce(ctx, done.Key, file); err != nil {
		return FileUpload{}, err
	}
	b.remove(ctx, store.S3, staging)
	return done, nil
}

// publishOnce publishes file as the blob key's FileEntry unless the store holds key already:
// the same bytes, since key names them. A publish that loses to another of the same key
// (ErrStale) finds that one's blob.
func (b *Blobs) publishOnce(ctx context.Context, key string, file io.ReadSeeker) error {
	if held, err := b.Claim(ctx, key); err != nil || held {
		return err
	}
	err := b.PublishFile(ctx, key, FileEntry, file)
	if !errors.Is(err, ErrStale) {
		return err
	}
	held, err := b.Claim(ctx, key)
	if err == nil && !held {
		return busy("another commit of the same bytes is still being stored; commit the upload again")
	}
	return err
}

// published is a commit whose staging object is gone: an earlier commit of the upload
// published the blob and deleted it. The blob's file is read and checked again, so a commit
// never takes bytes that check refuses. With no such blob, nothing was uploaded.
// A commit of bytes the store held before (another upload of the same file) passes here
// with no PUT, as place takes a content object it finds: the signed size and SHA-256 are
// the proof of the bytes, and both routes are signed-in back-office routes.
func (b *Blobs) published(ctx context.Context, done FileUpload, check func(mediaType string, head []byte) error) error {
	reading, cancel := context.WithTimeout(ctx, reuseWait(done.Size)+readTTL)
	defer cancel()
	data, found, err := b.ReadFile(reading, done.Key, FileEntry, done.Size)
	switch {
	case errors.Is(err, ErrTooLarge):
		return refused(http.StatusConflict, "upload_not_received", "nothing was uploaded for this upload")
	case err != nil:
		return err
	case !found || int64(len(data)) != done.Size:
		return refused(http.StatusConflict, "upload_not_received", "nothing was uploaded for this upload")
	}
	if sum := sha256.Sum256(data); hex.EncodeToString(sum[:]) != done.SHA256 {
		return refused(http.StatusConflict, "upload_not_received", "nothing was uploaded for this upload")
	}
	return check(done.MediaType, data[:min(len(data), headBytes)])
}
