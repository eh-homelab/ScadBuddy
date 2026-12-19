// Package platedocs serves the plate document of an output and of a native library file
// (#6275, area plate-documents; spec docs/superpowers/specs/2026-11-14-web-bambu-studio-design.md
// §6.1): GET /api/v1/outputs/{id}/plate-document and GET /api/v1/library/files/{id}/plate-document,
// and GET /api/v1/plate-meshes/{name}, one part's mesh blob by the name its document gives
// (#6277), for the plate viewer.
//
// A document is a blob kept under its 3MF's sha256 (DocumentKeyPrefix), its parts' meshes
// blobs of their own, all kinds the sweep collects. A read touches the document and every
// mesh it names, so the sweep keeps them while they are read. When one of them is not there,
// the route runs the Python activity plate_document_make on the library queue through
// internal/libraryrun (backend/scadbuddy/library/plate_documents.py), which reads the 3MF and
// keeps them: an output saved before documents existed gets its document on its first read.
// Go reads no 3MF and writes no blob here. The area's edits (#6276) are edits.go.
package platedocs

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/libraryrun"
)

const (
	// Area names both routes.
	Area = "plate-documents"

	outputPath  = "/api/v1/outputs/{id}/plate-document"
	libraryPath = "/api/v1/library/files/{id}/plate-document"
	meshPath    = "/api/v1/plate-meshes/{name}"

	// DocumentKeyPrefix and a 3MF's sha256 are its document's blob key: Python's
	// plate_documents.document_key, whose DOCUMENT_VERSION is the "v1".
	DocumentKeyPrefix = "plate_document-v1-"
	// DocumentLimit bounds a document read. A document names its meshes and holds none.
	DocumentLimit = 32 << 20
	// MeshLimit bounds a mesh read: a one-object 3MF (Python's plate_document.mesh_blob).
	MeshLimit = 128 << 20
	// meshMediaType is Python's MESH_MEDIA_TYPE.
	meshMediaType = "model/3mf"

	makeActivity = "plate_document_make"
	// makeTimeout is the activity's start-to-close timeout: a large 3MF is read whole.
	makeTimeout = 120 * time.Second
)

// The routes' problem codes: the activity's failure types (plate_documents.py), and Go's own.
const (
	outputNotFound      = "output_not_found"
	outputHasNoModel    = "output_has_no_model"
	fileNotFound        = "library_file_not_found"
	unreadable3MF       = "unreadable_3mf"
	documentPending     = "document_pending"
	storeNotConfigured  = "store_not_configured"
	writesNotConfigured = "writes_not_configured"
	meshNotFound        = "mesh_not_found"
	meshTooLarge        = "mesh_too_large"
)

// meshName is Python's plate_document.mesh_name: the mesh kind and its bytes' sha256.
var meshName = regexp.MustCompile(`^plate_mesh-[0-9a-f]{64}$`)

var problems = map[string]struct {
	status int
	detail string
}{
	outputNotFound:      {http.StatusNotFound, "No output has that id."},
	outputHasNoModel:    {http.StatusConflict, "The output has no model file."},
	fileNotFound:        {http.StatusNotFound, "No library file has that id."},
	unreadable3MF:       {http.StatusUnprocessableEntity, "The file's objects cannot be read."},
	documentPending:     {http.StatusServiceUnavailable, "The plate document is not made yet. Read it again in a moment."},
	storeNotConfigured:  {http.StatusServiceUnavailable, "Plate documents need the S3 blob store, and this server has none."},
	writesNotConfigured: {http.StatusServiceUnavailable, "Making a plate document needs Temporal, and this server has no address for it."},
	meshNotFound:        {http.StatusNotFound, "No plate mesh has that name. Read the plate document again."},
	meshTooLarge:        {http.StatusUnprocessableEntity, "The plate mesh is larger than this server serves."},
}

// failureCodes are the activity's failure types that are a problem of their own. The others
// are a 500.
var failureCodes = map[string]bool{
	outputNotFound: true, outputHasNoModel: true, fileNotFound: true, unreadable3MF: true, storeNotConfigured: true,
}

// Sources finds the 3MF a document is made from.
type Sources interface {
	// OutputSHA is the sha256 of the output's model blob: found is false for no output,
	// and sha is "" for an output whose row names no model blob.
	OutputSHA(ctx context.Context, id string) (sha string, found bool, err error)
	// LibrarySHA is the sha256 of a library file that is not in the trash.
	LibrarySHA(ctx context.Context, id int64) (sha string, found bool, err error)
}

// Blobs is the blob store as the routes read it.
type Blobs interface {
	// Read is blob key's bytes, at most limit of them (ErrTooLarge past it); found is
	// false when no row or object names key.
	Read(ctx context.Context, key string, limit int64) (data []byte, found bool, err error)
	// Open is blob key's bytes as a stream, checked as they are read, and their size; the
	// errors and found are Read's.
	Open(ctx context.Context, key string, limit int64) (body io.ReadCloser, size int64, found bool, err error)
	// Touch marks each of keys read now and answers how many of them have a row.
	Touch(ctx context.Context, keys []string) (int, error)
}

// ErrTooLarge is a blob past Read's limit.
var ErrTooLarge = errors.New("platedocs: the blob is larger than its limit")

// Public are the area's routes. A nil starter (a core with no Temporal) serves the documents
// already kept and answers 503 writes_not_configured for one that is not, and for every edit.
func Public(sources Sources, blobs Blobs, starter libraryrun.Starter) []auth.Public {
	h := &handler{sources: sources, blobs: blobs, starter: starter}
	return append([]auth.Public{
		{
			Pattern: "GET " + outputPath,
			Route:   auth.Route{Class: "api", Template: outputPath},
			Handler: http.HandlerFunc(h.output),
		},
		{
			Pattern: "GET " + libraryPath,
			Route:   auth.Route{Class: "api", Template: libraryPath},
			Handler: http.HandlerFunc(h.library),
		},
		{
			Pattern: "GET " + meshPath,
			Route:   auth.Route{Class: "api", Template: meshPath},
			Handler: http.HandlerFunc(h.mesh),
		},
	}, editPublic(starter)...)
}

// Store is the routes' Sources and Blobs over core's database and blob store.
func Store(pool *pgxpool.Pool, blobs *blobstore.Blobs) (Sources, Blobs) {
	return pgSources{pool}, store{blobs}
}

type handler struct {
	sources Sources
	blobs   Blobs
	starter libraryrun.Starter
}

func (h *handler) output(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	id := r.PathValue("id")
	sha, found, err := h.sources.OutputSHA(r.Context(), id)
	switch {
	case err != nil:
		failed(w, r, err)
	case !found:
		writeCode(w, r, outputNotFound, "")
	case sha == "":
		writeCode(w, r, outputHasNoModel, "")
	default:
		h.serve(w, r, sha, jsonv.Member{Key: "output_id", Value: id})
	}
}

func (h *handler) library(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeCode(w, r, fileNotFound, "")
		return
	}
	sha, found, err := h.sources.LibrarySHA(r.Context(), id)
	switch {
	case err != nil:
		failed(w, r, err)
	case !found:
		writeCode(w, r, fileNotFound, "")
	default:
		h.serve(w, r, sha, jsonv.Member{Key: "library_file_id", Value: json.Number(strconv.FormatInt(id, 10))})
	}
}

// mesh answers one part's mesh blob, touched so the sweep keeps it while it is read. Its name
// is its bytes' sha256, so the answer never changes and the browser keeps it.
func (h *handler) mesh(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if !meshName.MatchString(name) {
		writeCode(w, r, meshNotFound, "")
		return
	}
	body, size, found, err := h.blobs.Open(r.Context(), name, MeshLimit)
	switch {
	case errors.Is(err, ErrTooLarge):
		writeCode(w, r, meshTooLarge, "")
		return
	case err != nil:
		failed(w, r, err)
		return
	case !found:
		writeCode(w, r, meshNotFound, "")
		return
	}
	defer body.Close()
	if _, err := h.blobs.Touch(r.Context(), []string{name}); err != nil {
		failed(w, r, err)
		return
	}
	w.Header().Set("Content-Type", meshMediaType)
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	if wrote, err := sendChecked(w, body); err != nil {
		if !wrote {
			w.Header().Del("Content-Length")
			w.Header().Del("Cache-Control")
			failed(w, r, err)
			return
		}
		slog.WarnContext(r.Context(), "a plate mesh's answer was cut short", "error", err.Error())
	}
}

// sendChecked copies body to w and holds each chunk back until the next read succeeds, so a
// read that fails at the end (blobstore.ErrBlobMismatch is told only there) sends none of the
// last chunk: the answer falls short of its Content-Length, and the browser keeps no wrong
// bytes. wrote says whether any byte was sent.
func sendChecked(w io.Writer, body io.Reader) (wrote bool, err error) {
	buf := make([]byte, 64<<10)
	var held []byte
	for {
		n, err := body.Read(buf)
		if err != nil && err != io.EOF {
			return wrote, err
		}
		if len(held) > 0 {
			if _, err := w.Write(held); err != nil {
				return true, err
			}
			wrote = true
		}
		held = append(held[:0], buf[:n]...)
		if err == io.EOF {
			if len(held) > 0 {
				_, err := w.Write(held)
				return true, err
			}
			return wrote, nil
		}
	}
}

// serve answers the document of the 3MF of sha256 sha, made first through the activity
// with source as its input when it or a mesh it names is not kept.
func (h *handler) serve(w http.ResponseWriter, r *http.Request, sha string, source jsonv.Member) {
	key := DocumentKeyPrefix + strings.ToLower(sha)
	body, whole, err := h.current(r.Context(), key)
	if err == nil && !whole {
		if h.starter == nil {
			writeCode(w, r, writesNotConfigured, "")
			return
		}
		if !h.make(w, r, key, source) {
			return
		}
		body, whole, err = h.current(r.Context(), key)
		if err == nil && !whole {
			// Made, then swept or lost before this read: rare, and a read again makes it.
			writeCode(w, r, documentPending, "")
			return
		}
	}
	if err != nil {
		failed(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if _, err := w.Write(body); err != nil {
		slog.WarnContext(r.Context(), "a plate document's answer was cut short", "error", err.Error())
	}
}

// current is the kept document of key and whether it and every mesh it names are kept, each
// of them touched.
func (h *handler) current(ctx context.Context, key string) ([]byte, bool, error) {
	body, found, err := h.blobs.Read(ctx, key, DocumentLimit)
	if err != nil || !found {
		return nil, false, err
	}
	keys, err := meshKeys(body)
	if err != nil {
		return nil, false, err
	}
	keys = append([]string{key}, keys...)
	kept, err := h.blobs.Touch(ctx, keys)
	if err != nil {
		return nil, false, err
	}
	return body, kept == len(keys), nil
}

// meshKeys are the distinct mesh blobs a document names, in the order it names them.
func meshKeys(body []byte) ([]string, error) {
	var doc struct {
		Parts map[string]struct {
			Mesh struct {
				Name string `json:"name"`
			} `json:"mesh"`
		} `json:"parts"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	keys := []string{}
	for _, part := range doc.Parts {
		if name := part.Mesh.Name; name != "" && !seen[name] {
			seen[name] = true
			keys = append(keys, name)
		}
	}
	return keys, nil
}

// make runs the activity, which keeps the document of key; false when it answered a problem.
func (h *handler) make(w http.ResponseWriter, r *http.Request, key string, source jsonv.Member) bool {
	// One run per document: two reads of one file, by any source, join it.
	write := libraryrun.Write{
		WorkflowID: "plate-document-" + strings.TrimPrefix(key, "plate_document-"),
		Activity:   makeActivity,
		Input:      jsonv.Object{source},
		Timeout:    makeTimeout,
	}
	ctx, cancel := context.WithTimeout(r.Context(), makeTimeout+libraryrun.WaitMargin)
	defer cancel()
	result, err := h.starter.Run(ctx, write)
	if err != nil {
		var f *libraryrun.Failure
		switch {
		case !errors.As(err, &f):
			slog.WarnContext(r.Context(), "a plate document's make did not answer", "workflow_id", write.WorkflowID, "error", err.Error())
			writeCode(w, r, documentPending, "")
		case f.Type == libraryrun.TimeoutFailure:
			writeCode(w, r, documentPending, "")
		case f.Type == unreadable3MF:
			writeCode(w, r, unreadable3MF, f.Message)
		case failureCodes[f.Type]:
			writeCode(w, r, f.Type, "")
		default:
			slog.ErrorContext(r.Context(), "a plate document's make failed", "workflow_id", write.WorkflowID,
				"type", f.Type, "message", f.Message)
			httpx.WriteProblem(w, r, &httpx.Problem{Status: http.StatusInternalServerError, Detail: "Making the plate document failed."})
		}
		return false
	}
	var out struct {
		Key string `json:"key"`
	}
	if err := json.Unmarshal(result, &out); err != nil || out.Key == "" {
		slog.ErrorContext(r.Context(), "a plate document's make answered no key", "workflow_id", write.WorkflowID, "bytes", len(result))
		httpx.WriteProblem(w, r, &httpx.Problem{Status: http.StatusInternalServerError, Detail: "Making the plate document failed."})
		return false
	}
	if out.Key != key {
		// The output's model changed between this route's read and the activity's: the
		// document made is the new model's, which the next read serves.
		slog.InfoContext(r.Context(), "a plate document's make answered another key", "want", key, "got", out.Key)
		writeCode(w, r, documentPending, "")
		return false
	}
	return true
}

func failed(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, blobstore.ErrNotConfigured):
		writeCode(w, r, storeNotConfigured, "")
	default:
		slog.ErrorContext(r.Context(), "a plate document read failed", "error", err.Error())
		httpx.WriteProblem(w, r, &httpx.Problem{Status: http.StatusInternalServerError, Detail: "Reading the plate document failed."})
	}
}

// writeCode is code's problem with detail in place of its own ("" keeps its own).
func writeCode(w http.ResponseWriter, r *http.Request, code, detail string) {
	p := problems[code]
	if detail == "" {
		detail = p.detail
	}
	httpx.WriteProblem(w, r, &httpx.Problem{
		Status: p.status, Detail: detail,
		Extensions: []httpx.Field{{Key: "code", Value: code}},
	})
}

// readAll reads rc to its end, at most limit bytes (ErrTooLarge past it).
func readAll(rc io.Reader, limit int64) ([]byte, error) {
	body, err := io.ReadAll(io.LimitReader(rc, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(body)) > limit {
		return nil, ErrTooLarge
	}
	return body, nil
}
