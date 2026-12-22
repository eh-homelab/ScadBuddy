// Package invoicefiles is the intake worker's area invoice-files (#8774): a presigned GET of
// an invoice's file, so the worker reads the PDF's text in its sandbox. Caller intake, one
// route:
//
//	POST /api/v1/internal/crud/intake/invoice-files/{invoice_id}/read {sha256}
//
// The answer is {url, size, sha256, media_type, entry} (test-fixtures/inventory/invoice-text-wire.json
// file_read; backend/scadbuddy/intake_worker/invoice_wire.py InvoiceFileRead). The URL, size
// and SHA-256 are the blob's: a blob of kind piece (the API's multipart upload keeps an
// invoice's file so, orders/attachments.py keep_file) is a zip, and entry names the zip
// entry that holds the file (PieceEntry), which the worker reads out. The URL is good
// for URLTTL and only for the blob whose SHA-256 the worker named: a file the invoice no
// longer has is 409 file_changed. Each refusal carries its code in the problem's reason, which
// the worker maps (intake_worker/activities.py _read_invoice_file). The URL is a bearer
// credential. The URL is in the answer's body only; the route logs nothing. Python has no
// handler for this route; without the area the worker's read is a missing route.
package invoicefiles

import (
	"errors"
	"net/http"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/problem"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
)

const (
	// Caller is the intake worker's CRUD caller.
	Caller = "intake"
	// Area is the area's name in SCADBUDDY_CORE_AREAS.
	Area = "invoice-files"
	// URLTTL is how long the presigned GET may start.
	URLTTL  = 5 * time.Minute
	bodyMax = 1 << 10
	// PieceEntry is the zip entry of a piece blob that holds the invoice's file
	// (orders/attachments.py BLOB_FILE).
	PieceEntry = "file"
)

var sha256Pattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// Answer is the read's answer: a presigned GET of the invoice's blob, with the size and
// SHA-256 of that blob. Entry is the zip entry that holds the file when the blob is a piece,
// and empty when the blob is the file's own bytes.
type Answer struct {
	URL       string `json:"url"`
	Size      int64  `json:"size"`
	SHA256    string `json:"sha256"`
	MediaType string `json:"media_type"`
	Entry     string `json:"entry,omitempty"`
}

type files struct {
	pool  *pgxpool.Pool
	blobs *blobstore.Blobs
}

// Routes are the area's routes, over the blob store in process.
func Routes(pool *pgxpool.Pool, blobs *blobstore.Blobs) []crud.Route {
	f := &files{pool: pool, blobs: blobs}
	return []crud.Route{{Method: "POST", Path: "/invoice-files/{invoice_id}/read", Handle: f.read, MaxBody: bodyMax}}
}

func (f *files) read(r *http.Request, p crud.Params) (any, error) {
	id, err := p.UUID("invoice_id")
	if err != nil {
		return nil, err
	}
	body, err := crud.ReadBody(r, "sha256")
	if err != nil {
		return nil, err
	}
	sha := body.Match("sha256", 64, 64, sha256Pattern)
	if err := body.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	file, err := store.InvoiceFileGet(ctx, f.pool, id)
	var refusal *problem.Refused
	if errors.As(err, &refusal) {
		// invoice_not_found or invoice_file_not_found, as the store words them.
		return nil, httpx.WithReason(refusal.Status, refusal.Detail, refusal.Code)
	}
	if err != nil {
		return nil, err
	}
	ref, found, err := f.blobs.Ref(ctx, file.Key)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, noFile()
	}
	if ref.SHA256 != sha {
		return nil, httpx.WithReason(http.StatusConflict,
			"the invoice's file is not the one asked for", "file_changed")
	}
	url, _, err := f.blobs.PresignGet(ctx, file.Key, URLTTL)
	switch {
	case errors.Is(err, blobstore.ErrNotConfigured):
		// A store or a row that is not S3 is a fixed state, so a conflict that the worker
		// does not retry. The detail names which.
		return nil, httpx.WithReason(http.StatusConflict, notS3Detail(err), "store_not_s3")
	case errors.Is(err, blobstore.ErrBlobNotFound):
		return nil, noFile()
	case err != nil:
		return nil, err
	}
	answer := Answer{URL: url, Size: ref.Size, SHA256: ref.SHA256, MediaType: file.MediaType}
	if ref.Kind == "piece" {
		answer.Entry = PieceEntry
	}
	return answer, nil
}

// notS3Detail says why the store presigns no URL, in words of its own: never the error's
// text, which may name the store's settings.
func notS3Detail(err error) string {
	switch {
	case errors.Is(err, blobstore.ErrNotS3):
		return "the store presigns no URL: store_backend is not s3"
	case errors.Is(err, blobstore.ErrOtherBackend):
		return "the store presigns no URL: the invoice's file is on another backend than s3"
	default:
		return "the store presigns no URL: its s3 settings are not fully set"
	}
}

// noFile is an invoice whose file key names no blob.
func noFile() error {
	return httpx.WithReason(http.StatusNotFound, "the invoice's file is not in the store", "invoice_file_not_found")
}
