package tagreads

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// DumpPath is the route of a tag's raw dump (#8271): the tag_dump blob its raw_blob names.
const DumpPath = "/api/v1/filament/tags/{id}/dump"

// dumpOf answers the tag's raw dump as the blob store holds it: the JSON of a dump
// (format scadbuddy.mifare_classic_1k.v1), the block data as hex. It reads only the key the
// tag's raw_blob names, and only a blob of kind tag_dump, so the route opens no other blob.
// A dump larger than dumpMax is an error.
// 404 tag_not_found for no tag, 404 no_dump for a tag with no dump.
func (s *Reads) dumpOf(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := strings.ToLower(r.PathValue("id"))
	if !crud.IsUUID(id) {
		httpx.WriteProblem(w, r, problem(http.StatusNotFound, "tag_not_found", "no tag "+r.PathValue("id")))
		return
	}
	var key *string
	err := s.Pool.QueryRow(ctx, `SELECT raw_blob FROM filament_tags WHERE id = $1::uuid`, id).Scan(&key)
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteProblem(w, r, problem(http.StatusNotFound, "tag_not_found", "no tag "+id))
		return
	}
	if err != nil {
		dumpFailed(w, r, err)
		return
	}
	noDump := problem(http.StatusNotFound, "no_dump", "the tag has no raw dump: no complete read of it was stored")
	if key == nil || *key == "" {
		httpx.WriteProblem(w, r, noDump)
		return
	}
	rc, ref, err := s.Blobs.OpenKey(ctx, *key)
	if errors.Is(err, blobstore.ErrBlobNotFound) {
		httpx.WriteProblem(w, r, noDump)
		return
	}
	if errors.Is(err, blobstore.ErrNotConfigured) {
		httpx.WriteProblem(w, r, problem(http.StatusServiceUnavailable, "store_not_configured",
			"the blob store is not configured"))
		return
	}
	if err != nil {
		dumpFailed(w, r, err)
		return
	}
	defer rc.Close()
	if ref.Kind != dumpKind {
		httpx.WriteProblem(w, r, noDump)
		return
	}
	body, err := io.ReadAll(io.LimitReader(rc, dumpMax+1))
	if err == nil && (len(body) > dumpMax || !json.Valid(body)) {
		err = errors.New("the stored dump is not a dump's JSON")
	}
	if err != nil {
		dumpFailed(w, r, err)
		return
	}
	w.Header().Set("Content-Type", mediaType)
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(body)
}

// dumpFailed logs err and answers a 500.
func dumpFailed(w http.ResponseWriter, r *http.Request, err error) {
	if r.Context().Err() == nil {
		slog.ErrorContext(r.Context(), "a tag's raw dump could not be read", "error", err)
	}
	httpx.WriteProblem(w, r, &httpx.Problem{Status: http.StatusInternalServerError, Detail: "the tag's raw dump could not be read"})
}
