package blobstore

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// LayoutKind is the kind of a file laid out for a printer (#10278,
// backend/scadbuddy/bambuddy/shared_layouts.py): the print workers keep each layout here, so
// a worker reads the layout another worker made. No row of blob_refs holds one: Python's
// content sweep removes a layout nothing read for its grace (store/content_models.py
// SWEPT_KINDS), and the next print lays the file out again.
const LayoutKind = "layout"

// LayoutCallers are the callers that may keep and read a layout; any other caller of the area
// is refused kind_not_allowed (TestARefusedLayout). The print worker's pod reaches the API
// and not the store: its egress policy names the API's pods, Temporal, Bambuddy, the
// printers' LAN and the tracing endpoint, and no public address (eh-homelab/clusters
// applications/scadbuddy/networkpolicy-print.yaml, read on 2026-12-13). So its layouts'
// bytes pass through these routes, and it gets no presigned URL of the store.
var LayoutCallers = map[string]bool{"print": true}

// layoutMax is the most bytes one layout holds, and layoutSlots how many keeps spool a body
// at once: keepLayout spools the body to a file under os.TempDir before it takes a commit's
// slot (hold), so layoutSlots × layoutMax is what layouts add there to the commits' own
// stageSlots × uploadMax. The layout of a four-part sculpt of 726,038 triangles is 8.9 MB
// (measured on 2026-12-13: the length of `ChildLayouts.laid_out`'s answer for the repaired
// file of #10237, for an H2C). A layout larger than layoutMax stays its worker's own.
const (
	layoutMax   = 64 << 20
	layoutSlots = 2
)

// LayoutSHA256Header names the SHA-256 of a layout's bytes, in hex: the caller's on a keep,
// the row's on a read.
const LayoutSHA256Header = "X-Layout-Sha256"

const layoutMediaType = "application/octet-stream"

// LayoutKey is the content index's key of the layout that name names: the one row of its
// object. name is the print worker's layout_key
// (backend/scadbuddy/bambuddy/layout_child.py), 64 hex digits.
func LayoutKey(name string) string { return "print-layout-" + name }

func noLayout() error {
	return refused(http.StatusNotFound, "layout_not_found", "no layout is kept under this name")
}

// noSpool is the refusal of a keep whose body core could not spool (a full or broken
// os.TempDir). Its reason is its own, not store_busy: a slot comes free within a try or
// two, a disk does not, so the worker holds its keeps off instead of sending the bytes
// again (backend/scadbuddy/bambuddy/shared_layouts.py `_FINAL`).
func noSpool() error {
	return refused(http.StatusServiceUnavailable, "spool_unavailable",
		"core had no room to spool the layout; send it later")
}

// layoutOf is the name a layout's route was asked for, or the refusal of a caller that is
// not one of LayoutCallers.
func layoutOf(r *http.Request, p crud.Params) (string, error) {
	if !LayoutCallers[crud.ServiceOf(r).Caller] {
		return "", refused(http.StatusUnprocessableEntity, "kind_not_allowed",
			"this service may not keep or read a layout")
	}
	return p.Match("name", sha256Pattern)
}

// kept is the answer to a layout's keep.
type kept struct {
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// layoutSlot takes one of layoutSlots, waiting at most slotWait (SlotWait when set); then a
// 503 store_busy, which the caller sends again. release gives it back.
func (b *Blobs) layoutSlot(ctx context.Context) (release func(), err error) {
	b.layoutOnce.Do(func() { b.layoutSpools = make(chan struct{}, layoutSlots) })
	wait := b.SlotWait
	if wait <= 0 {
		wait = slotWait
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case b.layoutSpools <- struct{}{}:
		return func() { <-b.layoutSpools }, nil
	case <-timer.C:
		return nil, busy("every layout slot stayed busy; send the layout again")
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// keepLayout is PUT /layouts/{name}: the request's body is the layout that name names. Once
// one of layoutSlots is free, the body is spooled to a temporary file and hashed as it
// arrives, checked against the SHA-256 the caller names (LayoutSHA256Header), then stored as
// Put stores a blob (put: the object's stage lock, the store's caps, an object of the same
// bytes reused) and indexed under LayoutKey. Sent again, or by two workers at once, it
// stores the same object and writes the same row; two workers that laid one file out to
// different bytes each keep a whole layout, and the later one stands.
func (b *Blobs) keepLayout(r *http.Request, p crud.Params) (any, error) {
	name, err := layoutOf(r, p)
	if err != nil {
		return nil, err
	}
	want := r.Header.Get(LayoutSHA256Header)
	if !sha256Pattern.MatchString(want) {
		return nil, httpx.Invalid(httpx.Issue{
			Loc: []string{"header", LayoutSHA256Header},
			Msg: fmt.Sprintf("String should match pattern '%s'", sha256Pattern),
		})
	}
	ctx := r.Context()
	store, err := b.s3Store(ctx)
	if err != nil {
		return nil, err
	}
	release, err := b.layoutSlot(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	file, err := os.CreateTemp("", "blob-layout-*")
	if err != nil {
		// A full or broken /tmp passes: a 503, never a bare 500.
		slog.WarnContext(ctx, "could not spool a layout", "err", err)
		return nil, noSpool()
	}
	defer func() {
		_ = file.Close()
		_ = os.Remove(file.Name())
	}()
	sum := sha256.New()
	spooled := &sink{w: file}
	size, err := io.Copy(io.MultiWriter(spooled, sum), r.Body)
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		return nil, refused(http.StatusRequestEntityTooLarge, "upload_too_large",
			fmt.Sprintf("a layout is at most %d bytes", int64(layoutMax)))
	case spooled.err != nil:
		slog.WarnContext(ctx, "could not spool a layout", "err", spooled.err)
		return nil, noSpool()
	case err != nil:
		return nil, refused(http.StatusBadRequest, "upload_cut_short", "the layout's body ended before its length")
	}
	if got := hex.EncodeToString(sum.Sum(nil)); got != want || size != r.ContentLength {
		return nil, refused(http.StatusUnprocessableEntity, "upload_mismatch",
			"what was sent is not the size and sha256 named")
	}
	var ref Ref
	_, err = b.put(ctx, store, LayoutKind, layoutMediaType, file, func(ctx context.Context, stored Ref) (bool, error) {
		ref = stored
		return true, b.record(ctx, LayoutKey(name), stored)
	})
	if err != nil {
		return nil, err
	}
	return kept{SHA256: ref.SHA256, Size: ref.Size}, nil
}

// readLayout is GET /layouts/{name}: the bytes of the layout kept under name, with their
// SHA-256 (LayoutSHA256Header) and length, which the caller checks. Core checks them too as
// they stream (OpenKey): an object that is not the row's bytes ends the answer short. The
// read marks the layout as wanted now, so the content sweep leaves it for another grace.
func (b *Blobs) readLayout(r *http.Request, p crud.Params) (any, error) {
	name, err := layoutOf(r, p)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	key := LayoutKey(name)
	var kind string
	err = b.Pool.QueryRow(ctx,
		"UPDATE store_blobs SET touched_at = now() WHERE key = $1 RETURNING kind", key).Scan(&kind)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && kind != LayoutKind) {
		return nil, noLayout()
	}
	if err != nil {
		return nil, err
	}
	body, ref, err := b.OpenKey(ctx, key)
	var problem *httpx.Problem
	switch {
	case errors.Is(err, ErrBlobNotFound):
		// The row went with the sweep since the update, or its object is gone.
		return nil, noLayout()
	case errors.Is(err, ErrNotConfigured):
		return nil, notConfigured("layouts need store_backend s3")
	case errors.As(err, &problem):
		return nil, problem
	case err != nil:
		slog.WarnContext(ctx, "could not read a layout", "err", err)
		return nil, unavailable("the layout could not be read from the store")
	}
	return crud.Stream(func(w http.ResponseWriter) {
		defer body.Close()
		w.Header().Set("Content-Type", layoutMediaType)
		w.Header().Set("Content-Length", strconv.FormatInt(ref.Size, 10))
		w.Header().Set(LayoutSHA256Header, ref.SHA256)
		w.WriteHeader(http.StatusOK)
		if _, err := io.Copy(w, body); err != nil {
			// Past the status line: the answer ends short, which the caller reads as no layout.
			slog.InfoContext(ctx, "a layout's read ended short", "err", err)
			panic(http.ErrAbortHandler)
		}
	}), nil
}
