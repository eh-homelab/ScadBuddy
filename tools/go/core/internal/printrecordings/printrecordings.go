// Package printrecordings is area print-recordings (#7329, camera phase 2): the print
// recordings that the API's report write keeps (backend/scadbuddy/camera/recordings.py),
// for a person: the list and one recording, its HLS playlist, the produce of its video
// (print_video_produce), its download as one MP4 (export.go), its timelapse (timelapse.go)
// and its delete, a printer's footage by time (the rewind), and a printer's camera still
// (still.go), with its signed URL for a push notice and a task's still (#10852), and its
// conditions (conditions.go, #9261). A
// recording is one job as the printer's LAN report showed it; its video is the camera
// footage of its time range. A deleted recording is not listed and reads as 404. Python has
// no handler for these paths.
package printrecordings

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// Area names the routes.
	Area     = "print-recordings"
	listPath = "/api/v1/prints/recordings"
	onePath  = "/api/v1/prints/recordings/{recording_id}"
	// DefaultLimit and MaxLimit bound a page of the list.
	DefaultLimit = 50
	MaxLimit     = 200
	readTimeout  = 15 * time.Second
)

// PublicAreas is the area's routes with no signer, for the area's names.
func PublicAreas(pool *pgxpool.Pool, keys *seal.Keys) map[string][]auth.Public {
	return Public(pool, keys, nil)
}

// Public is the area's routes, for core's router. The playlists sign their segments through
// signer; with none (a core with no Temporal) they answer 503 footage_not_configured.
//
// A printer's camera still (#9925, still.go) is made through signer too, when it is a
// StillMaker; its bytes are read from the blob store, which opens its secret key with keys.
func Public(pool *pgxpool.Pool, keys *seal.Keys, signer Signer) map[string][]auth.Public {
	route := func(method, path string, handle func(r *http.Request) (any, error), maxBody int64) auth.Public {
		return auth.Public{
			Pattern: method + " " + path,
			Route:   auth.Route{Class: "api", Template: path},
			Handler: crud.Serve(handle, maxBody),
		}
	}
	blobs := blobstore.New(pool, keys, os.LookupEnv, nil)
	// The still's bytes are an <img>'s, which sends no script header.
	image := route("GET", stillFilePath, func(r *http.Request) (any, error) { return stillFile(r, pool, blobs.OpenKey) }, 0)
	image.Route.Scriptless = true
	// A signed still URL (#10852) is its own credential: class public, so the gate asks for no
	// session in any mode, and the handler refuses a URL that is not signed for that still.
	signed := route("GET", signedStillPath, func(r *http.Request) (any, error) {
		return signedStillFile(r, pool, keys, blobs.OpenKey, time.Now())
	}, 0)
	signed.Route.Class, signed.Route.Scriptless = "public", true
	return map[string][]auth.Public{Area: {
		route("GET", listPath, func(r *http.Request) (any, error) { return list(r, pool) }, 0),
		route("GET", onePath, func(r *http.Request) (any, error) { return get(r, pool) }, 0),
		route("GET", conditionsPath, func(r *http.Request) (any, error) { return getConditions(r, pool) }, 0),
		route("DELETE", onePath, func(r *http.Request) (any, error) { return remove(r, pool) }, 0),
		route("POST", videoPath, func(r *http.Request) (any, error) { return produce(r, pool) }, 4096),
		route("GET", playlistPath, func(r *http.Request) (any, error) { return recordingPlaylist(r, pool, signer) }, 0),
		route("GET", footagePath, func(r *http.Request) (any, error) { return footage(r, pool) }, 0),
		route("GET", rewindPath, func(r *http.Request) (any, error) { return rewindPlaylist(r, pool, signer) }, 0),
		route("POST", downloadPath, func(r *http.Request) (any, error) { return download(r, pool, signer) }, 0),
		route("POST", timelapsePath, func(r *http.Request) (any, error) { return makeTimelapse(r, pool, signer) }, 4096),
		route("GET", stillPath, func(r *http.Request) (any, error) { return getStill(r, pool) }, 0),
		route("POST", stillPath, func(r *http.Request) (any, error) { return makeStill(r, signer) }, 0),
		route("GET", taskStillPath, func(r *http.Request) (any, error) { return taskStill(r, pool, keys, time.Now()) }, 0),
		image,
		signed,
	}}
}

// Link is one of print_recording_links: what the recording was found to be.
type Link struct {
	Kind string `json:"kind"`
	Ref  string `json:"ref"`
}

// Recording is one print_recordings row, as a person reads it.
type Recording struct {
	ID              string     `json:"id"`
	PrinterID       string     `json:"printer_id"`
	PrinterName     string     `json:"printer_name"`
	StartedAt       time.Time  `json:"started_at"`
	EndedAt         *time.Time `json:"ended_at"`
	EndState        *string    `json:"end_state"`
	SubtaskName     string     `json:"subtask_name"`
	TaskID          *string    `json:"task_id"`
	Source          string     `json:"source"`
	FrozenAt        *time.Time `json:"frozen_at"`
	VideoFrom       *time.Time `json:"video_from"`
	VideoTo         *time.Time `json:"video_to"`
	TimelapseStatus string     `json:"timelapse_status"`
	Layers          int64      `json:"layers"`
	Links           []Link     `json:"links"`
}

// Page is a page of the list, newest first.
type Page struct {
	Items      []Recording `json:"items"`
	NextCursor *string     `json:"next_cursor"`
}

const columns = `r.id::text, r.printer_id::text, p.name, r.started_at, r.ended_at, r.end_state,
	r.subtask_name, r.task_id, r.source, r.frozen_at, r.video_from, r.video_to, r.timelapse_status,
	(SELECT count(*) FROM print_recording_layers l WHERE l.recording_id = r.id),
	COALESCE((SELECT jsonb_agg(jsonb_build_object('kind', k.kind, 'ref', k.ref) ORDER BY k.kind, k.ref)
		FROM print_recording_links k WHERE k.recording_id = r.id), '[]'::jsonb)`

const fromSQL = ` FROM print_recordings r JOIN printers p ON p.id = r.printer_id WHERE r.deleted_at IS NULL`

func scan(row pgx.Row) (Recording, error) {
	var rec Recording
	err := row.Scan(&rec.ID, &rec.PrinterID, &rec.PrinterName, &rec.StartedAt, &rec.EndedAt, &rec.EndState,
		&rec.SubtaskName, &rec.TaskID, &rec.Source, &rec.FrozenAt, &rec.VideoFrom, &rec.VideoTo,
		&rec.TimelapseStatus, &rec.Layers, &rec.Links)
	return rec, err
}

func invalid(name, msg string) error {
	return httpx.Invalid(httpx.Issue{Loc: []string{"query", name}, Msg: msg})
}

func list(r *http.Request, pool *pgxpool.Pool) (any, error) {
	query := r.URL.Query()
	printer := strings.ToLower(query.Get("printer_id"))
	if printer != "" && !crud.IsUUID(printer) {
		return nil, invalid("printer_id", "Input should be a valid UUID")
	}
	linkKind, linkRef, err := linkFilter(query.Get("link"))
	if err != nil {
		return nil, err
	}
	limit, given, err := crud.QueryInt(r, "limit", 1, MaxLimit)
	if err != nil {
		return nil, err
	}
	if !given {
		limit = DefaultLimit
	}
	var after *cursor
	if raw := query.Get("cursor"); raw != "" {
		c, err := decodeCursor(raw)
		if err != nil {
			return nil, invalid("cursor", "not a cursor this route gave")
		}
		after = &c
	}
	ctx, cancel := context.WithTimeout(r.Context(), readTimeout)
	defer cancel()
	sql := `SELECT ` + columns + fromSQL + ` AND ($1 = '' OR r.printer_id = $1::uuid)
		AND ($2::timestamptz IS NULL OR (r.started_at, r.id) < ($2, $3::uuid))
		AND ($5 = '' OR EXISTS (SELECT 1 FROM print_recording_links k
			WHERE k.recording_id = r.id AND k.kind = $5 AND k.ref = $6))
		ORDER BY r.started_at DESC, r.id DESC LIMIT $4`
	var at *time.Time
	var id *string
	if after != nil {
		at, id = &after.At, &after.ID
	}
	rows, err := pool.Query(ctx, sql, printer, at, id, limit+1, linkKind, linkRef)
	if err != nil {
		return nil, err
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Recording, error) { return scan(row) })
	if err != nil {
		return nil, err
	}
	page := Page{Items: items}
	if int64(len(items)) > limit {
		page.Items = items[:limit]
		last := page.Items[limit-1]
		next := encodeCursor(cursor{At: last.StartedAt, ID: last.ID})
		page.NextCursor = &next
	}
	if page.Items == nil {
		page.Items = []Recording{}
	}
	return page, nil
}

func get(r *http.Request, pool *pgxpool.Pool) (any, error) {
	id := strings.ToLower(r.PathValue("recording_id"))
	if !crud.IsUUID(id) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"path", "recording_id"}, Msg: "Input should be a valid UUID"})
	}
	ctx, cancel := context.WithTimeout(r.Context(), readTimeout)
	defer cancel()
	rec, err := scan(pool.QueryRow(ctx, `SELECT `+columns+fromSQL+` AND r.id = $1::uuid`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, httpx.WithReason(http.StatusNotFound, "no print recording has this id", "recording_not_found")
	}
	if err != nil {
		return nil, err
	}
	return rec, nil
}

// linkKinds are print_recording_links' kinds, which the list's link filter takes.
var linkKinds = map[string]bool{"print_run": true, "order_attempt": true, "archive": true}

// linkFilter reads the list's link filter, "<kind>:<ref>": the recordings linked to that
// print run, order attempt or Bambuddy archive. Empty is no filter.
func linkFilter(raw string) (kind, ref string, err error) {
	if raw == "" {
		return "", "", nil
	}
	kind, ref, ok := strings.Cut(raw, ":")
	if !ok || !linkKinds[kind] || ref == "" || len(ref) > 200 {
		return "", "", invalid("link", "expected <kind>:<ref>, kind print_run, order_attempt or archive")
	}
	return kind, ref, nil
}

// cursor is the last row of a page: the next page starts after it.
type cursor struct {
	At time.Time
	ID string
}

func encodeCursor(c cursor) string {
	return base64.RawURLEncoding.EncodeToString([]byte(c.At.UTC().Format(time.RFC3339Nano) + "|" + c.ID))
}

func decodeCursor(raw string) (cursor, error) {
	data, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		return cursor{}, err
	}
	at, id, ok := strings.Cut(string(data), "|")
	if !ok || !crud.IsUUID(id) {
		return cursor{}, errors.New("not a cursor")
	}
	t, err := time.Parse(time.RFC3339Nano, at)
	if err != nil {
		return cursor{}, err
	}
	return cursor{At: t, ID: id}, nil
}
