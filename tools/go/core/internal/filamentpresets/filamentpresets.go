// Package filamentpresets is ScadBuddy's own filament and process presets in Go (#7204,
// #9991, area filament-presets): the list, one preset with its versions and current
// document, and the keys that changed between two versions, and the writes: copy, edit,
// restore, send again, delete (#10123), and a fork's fork, pull, detach and re-base. Bambu Studio's own
// process presets are listed, and one is copied as a process preset (systemcopy.go). A preset's document is a blob, read through
// internal/blobstore's OpenKey. Go writes no row here: each write is a Python activity on
// the library queue (filament/preset_writes.py, preset_fork_writes.py), which Go starts
// through a Starter and whose answer it reads back (writes.go, forkwrites.go).
package filamentpresets

import (
	"context"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	// Area names every route.
	Area = "filament-presets"

	listPath    = "/api/v1/filament/presets"
	detailPath  = listPath + "/{preset_id}"
	diffPath    = detailPath + "/diff"
	copyPath    = detailPath + "/copy"
	mirrorPath  = detailPath + "/mirror"
	restorePath = detailPath + "/restore"
	forkPath    = detailPath + "/fork"
	pullPath    = detailPath + "/pull"
	detachPath  = detailPath + "/detach"
	rebasePath  = detailPath + "/rebase"

	systemListPath = listPath + "/system"
	fromSystemPath = listPath + "/from-system"
)

// Public are the area's routes. newRouter serves them behind the one person-auth gate
// (internal/auth). POST …/bambuddy-import is no pattern here, so it still goes on to Python.
// The writes start their activity through starter. With a nil starter (a core with no
// Temporal) each write answers 503 writes_not_configured, and the reads serve as before.
func Public(pool *pgxpool.Pool, blobs Blobs, starter Starter) []auth.Public {
	route := func(method, path string, handler http.HandlerFunc) auth.Public {
		return auth.Public{
			Pattern: method + " " + path,
			Route:   auth.Route{Class: "api", Template: path},
			// Every answer of the handler, a problem too, is no-store. The gate's own refusals get it in main.go.
			Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				handler(w, r)
			}),
		}
	}
	writes := &writer{pool: pool, blobs: blobs, starter: starter}
	return []auth.Public{
		route(http.MethodGet, listPath, func(w http.ResponseWriter, r *http.Request) { serveList(w, r, pool, blobs) }),
		route(http.MethodGet, systemListPath, writes.systemList),
		route(http.MethodGet, detailPath, func(w http.ResponseWriter, r *http.Request) { serveDetail(w, r, pool, blobs) }),
		route(http.MethodGet, diffPath, func(w http.ResponseWriter, r *http.Request) { serveDiff(w, r, pool, blobs) }),
		route(http.MethodPost, fromSystemPath, writes.fromSystem),
		route(http.MethodPost, copyPath, writes.copy),
		route(http.MethodPatch, detailPath, writes.edit),
		route(http.MethodDelete, detailPath, writes.delete),
		route(http.MethodPost, mirrorPath, writes.mirror),
		route(http.MethodPost, restorePath, writes.restore),
		route(http.MethodPost, forkPath, writes.fork),
		route(http.MethodPost, pullPath, writes.pull),
		route(http.MethodPost, detachPath, writes.detach),
		route(http.MethodPost, rebasePath, writes.rebase),
	}
}

// The problem codes, in the extension `code` as the Python filament routes write it.
const (
	presetNotFound     = "preset_not_found"
	versionNotFound    = "version_not_found"
	documentMissing    = "document_missing"
	documentTooLarge   = "document_too_large"
	documentUnreadable = "document_unreadable"
	storeNotConfigured = "store_not_configured"
	storeUnavailable   = "store_unavailable"

	// The writes' codes: an activity failure's type (filament/preset_writes.py,
	// preset_mirror.py, preset_fork_writes.py), or Go's own check before the start.
	notManual           = "not_manual"
	versionMoved        = "version_moved"
	keyRefused          = "key_refused"
	keyInherited        = "key_inherited"
	notAFork            = "not_a_fork"
	baseMoved           = "base_moved"
	cycle               = "cycle"
	depthExceeded       = "depth_exceeded"
	sameBase            = "same_base"
	notAConflict        = "not_a_conflict"
	baseNotFound        = "base_not_found"
	typeNotFound        = "type_not_found"
	mirrorOff           = "mirror_off"
	notConfigured       = "not_configured"
	instanceChanged     = "instance_changed"
	notMirrored         = "not_mirrored"
	keyReused           = "idempotency_key_reused"
	invalidInput        = "invalid_input"
	writePending        = "preset_write_pending"
	writesNotConfigured = "writes_not_configured"
	// nameTaken is a new name that another preset of the same kind has (#10093).
	nameTaken = "name_taken"
	// The delete's codes (#10123): something names the preset, Bambuddy did not delete its
	// copy, a mirror run held the mirror's lock, or a write held a table lock too long.
	presetInUse    = "preset_in_use"
	bambuddyFailed = "bambuddy_failed"
	mirrorBusy     = "mirror_busy"
	presetBusy     = "preset_busy"

	// The process presets' codes (filament/process_presets.py) and a re-base across kinds.
	noSystemPresets      = "no_system_presets"
	systemPresetNotFound = "system_preset_not_found"
	kindMismatch         = "kind_mismatch"
)

var problems = map[string]struct {
	status int
	detail string
}{
	presetNotFound:     {http.StatusNotFound, "No filament preset has that id."},
	versionNotFound:    {http.StatusNotFound, "The preset has no such version."},
	documentMissing:    {http.StatusConflict, "The store has lost this version's document."},
	documentTooLarge:   {http.StatusConflict, "This version's document is larger than 1 MiB."},
	documentUnreadable: {http.StatusConflict, "This version's document cannot be read."},
	storeNotConfigured: {http.StatusServiceUnavailable, "The blob store is not an S3 store."},
	storeUnavailable:   {http.StatusServiceUnavailable, "The blob store is out of reach."},

	notManual:           {http.StatusConflict, "Only a manual preset can be edited: copy it first."},
	versionMoved:        {http.StatusConflict, "The preset has a newer version than the one edited."},
	keyRefused:          {http.StatusUnprocessableEntity, "That key cannot be set or unset."},
	keyInherited:        {http.StatusUnprocessableEntity, "The fork does not own that key, so it cannot unset it."},
	notAFork:            {http.StatusConflict, "The preset is not a fork."},
	baseMoved:           {http.StatusConflict, "The base has a newer version than the one pulled."},
	cycle:               {http.StatusConflict, "That base would make a cycle of forks."},
	depthExceeded:       {http.StatusConflict, "A chain of forks is at its longest."},
	sameBase:            {http.StatusConflict, "The fork already has that base."},
	notAConflict:        {http.StatusUnprocessableEntity, "That key is not a conflict of the pull."},
	baseNotFound:        {http.StatusNotFound, "No filament preset has the base's id."},
	typeNotFound:        {http.StatusNotFound, "No spool type has that id."},
	mirrorOff:           {http.StatusConflict, "The filament preset mirror is off."},
	notConfigured:       {http.StatusConflict, "No Bambuddy is configured."},
	instanceChanged:     {http.StatusConflict, "The Bambuddy URL changed: reset the links before a send."},
	notMirrored:         {http.StatusConflict, "This preset is not sent to Bambuddy: a Bambuddy preset is Bambuddy's own, and a process preset stays in ScadBuddy."},
	keyReused:           {http.StatusUnprocessableEntity, "This Idempotency-Key was used for another request."},
	invalidInput:        {http.StatusUnprocessableEntity, "The request is not a valid write."},
	writePending:        {http.StatusServiceUnavailable, "The write has not answered yet, and it may still run. Send it again with the same Idempotency-Key."},
	writesNotConfigured: {http.StatusServiceUnavailable, "Preset writes need Temporal, and this server has no address for it."},
	nameTaken:           {http.StatusConflict, "Another preset of the same kind has this name: choose another name."},
	presetInUse:         {http.StatusConflict, "Something uses this preset: a spool type, a spool, an AMS slot, a fork, a remembered print choice or an open order's quote. used_by lists them."},
	bambuddyFailed:      {http.StatusBadGateway, "Bambuddy did not delete the preset's copy. Nothing was deleted."},
	mirrorBusy:          {http.StatusConflict, "The Bambuddy mirror is sending presets: try the delete again."},
	presetBusy:          {http.StatusConflict, "A write to a table that names presets held up the delete: try the delete again."},

	noSystemPresets:      {http.StatusServiceUnavailable, "This server has no Bambu Studio presets to copy from."},
	systemPresetNotFound: {http.StatusNotFound, "Bambu Studio has no process preset of that name."},
	kindMismatch:         {http.StatusConflict, "The base is a preset of another kind."},
}

// mirrorPendingDetail is the 503 detail of a send again: it takes no key, so it names none.
const mirrorPendingDetail = "The send did not finish in time and may still run. Read the preset, then send it again."

func writeCode(w http.ResponseWriter, r *http.Request, code string) {
	writeCodeDetail(w, r, code, "")
}

// writeCodeDetail is code's problem with detail in place of its own ("" keeps its own), and
// the extra extensions after code.
func writeCodeDetail(w http.ResponseWriter, r *http.Request, code, detail string, extra ...httpx.Field) {
	p := problems[code]
	if detail == "" {
		detail = p.detail
	}
	problem := &httpx.Problem{
		Status: p.status, Detail: detail,
		Extensions: append([]httpx.Field{{Key: "code", Value: code}}, extra...),
	}
	if code == keyReused {
		problem.Type = keyReusedProblem
	}
	httpx.WriteProblem(w, r, problem)
}

func failed(w http.ResponseWriter, r *http.Request, err error) {
	httpx.WriteProblem(w, r, crud.ProblemOf(r, err))
}

func answer(w http.ResponseWriter, r *http.Request, v any) {
	answerStatus(w, r, http.StatusOK, v)
}

func answerStatus(w http.ResponseWriter, r *http.Request, status int, v any) {
	if err := httpx.WriteJSONStatus(w, status, v); err != nil {
		failed(w, r, err)
	}
}

// logRead logs why the request's document was not read (logDocument).
func logRead(r *http.Request, code string, err error) {
	logDocument(r.Context(), "a filament preset's document was not read", code, err, "path", r.URL.Path)
}

// logDocument logs a document read that failed with err for code store_unavailable or
// document_unreadable, with attrs first. A read whose context has ended is not logged: its
// request has gone. The store's errors never name a URL.
func logDocument(ctx context.Context, msg, code string, err error, attrs ...any) {
	if err == nil || ctx.Err() != nil || code != storeUnavailable && code != documentUnreadable {
		return
	}
	slog.WarnContext(ctx, msg, append(attrs, "code", code, "error", err.Error())...)
}

// positive is a positive integer in its plain spelling: no sign, no leading zero.
var positive = regexp.MustCompile(`^[1-9][0-9]*$`)

// presetID is the path's preset_id, or false when it is no positive int64.
func presetID(r *http.Request) (int64, bool) {
	s := r.PathValue("preset_id")
	if !positive.MatchString(s) {
		return 0, false
	}
	id, err := strconv.ParseInt(s, 10, 64)
	return id, err == nil
}
