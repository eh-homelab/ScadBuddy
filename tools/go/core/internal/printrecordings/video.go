package printrecordings

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	playlistPath = "/api/v1/prints/recordings/{recording_id}/index.m3u8"
	videoPath    = "/api/v1/prints/recordings/{recording_id}/video"
	footagePath  = "/api/v1/prints/footage/{printer_id}"
	rewindPath   = "/api/v1/prints/footage/{printer_id}/index.m3u8"
	// MaxRewind is the longest range the rewind playlist covers.
	MaxRewind = 6 * time.Hour
	// MaxVideo is the longest print video a playlist names: a recording longer than this
	// plays its first MaxVideo.
	MaxVideo = 72 * time.Hour
	// MaxVideoEdge is how far a produced video may start before its print or end after it:
	// the lead and tail settings' highest value (secondsSetting).
	MaxVideoEdge = time.Hour
	// MaxFootageWindow is the longest range the footage spans cover.
	MaxFootageWindow = 7 * 24 * time.Hour
	// settle is how long after a recording's end plus tail its playlist stays EVENT, so the
	// last segments are indexed before it says ENDLIST.
	settle = 15 * time.Second
	// SettingLead and SettingTail are core/settings.py's camera_print_lead_seconds and
	// camera_print_tail_seconds (spec §6.6, D4).
	SettingLead = "camera_print_lead_seconds"
	SettingTail = "camera_print_tail_seconds"
	defaultLead = 30
	defaultTail = 60
	mpegURL     = "application/vnd.apple.mpegurl"
)

// secondsSetting reads an integer setting from its row, else def: a row that is no integer
// in [0, 3600] is logged and ignored, as SettingsStore.read ignores one.
func secondsSetting(ctx context.Context, pool *pgxpool.Pool, name string, def int) (time.Duration, error) {
	var raw []byte
	err := pool.QueryRow(ctx, `SELECT value FROM settings WHERE name = $1`, name).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return time.Duration(def) * time.Second, nil
	}
	if err != nil {
		return 0, err
	}
	// A pointer, so a JSON null, which leaves an int at 0 with no error, is no integer.
	var v *int
	if json.Unmarshal(raw, &v) != nil || v == nil || *v < 0 || *v > 3600 {
		slog.WarnContext(ctx, "ignoring a stored setting this version refuses", "setting", name)
		return time.Duration(def) * time.Second, nil
	}
	return time.Duration(*v) * time.Second, nil
}

// window is a recording's playlist range and whether it may still grow.
type window struct {
	printer  string
	from, to time.Time
	open     bool
}

// recordingWindow is the recording's video range: its frozen bounds once produced, else
// [started_at - lead, ended_at + tail], open while it prints or its tail is still coming.
func recordingWindow(ctx context.Context, pool *pgxpool.Pool, id string, now time.Time) (window, error) {
	var w window
	var started time.Time
	var ended, from, to *time.Time
	err := pool.QueryRow(ctx, `SELECT printer_id::text, started_at, ended_at, video_from, video_to
		FROM print_recordings WHERE id = $1::uuid AND deleted_at IS NULL`, id).
		Scan(&w.printer, &started, &ended, &from, &to)
	if errors.Is(err, pgx.ErrNoRows) {
		return w, notFound()
	}
	if err != nil {
		return w, err
	}
	if from != nil && to != nil {
		w.from, w.to = *from, *to
		return w, nil
	}
	lead, err := secondsSetting(ctx, pool, SettingLead, defaultLead)
	if err != nil {
		return w, err
	}
	tail, err := secondsSetting(ctx, pool, SettingTail, defaultTail)
	if err != nil {
		return w, err
	}
	w.from = started.Add(-lead)
	if ended == nil {
		w.to, w.open = now, true
	} else {
		w.to = ended.Add(tail)
		w.open = now.Before(w.to.Add(settle))
	}
	if w.to.Sub(w.from) > MaxVideo {
		w.to = w.from.Add(MaxVideo)
	}
	return w, nil
}

func notFound() error {
	return httpx.WithReason(http.StatusNotFound, "no print recording has this id", "recording_not_found")
}

func unsigned() error {
	return httpx.WithReason(http.StatusServiceUnavailable,
		"This server cannot sign camera footage: core has no Temporal for the recorders' camera queue.",
		"footage_not_configured")
}

// playlistOf builds the playlist of the printer's footage in w, signed by signer.
func playlistOf(ctx context.Context, pool *pgxpool.Pool, signer Signer, w window) (*crud.Reply, error) {
	if signer == nil {
		return nil, unsigned()
	}
	read, cancel := context.WithTimeout(ctx, readTimeout)
	segs, err := segmentsIn(read, pool, w.printer, w.from, w.to)
	cancel()
	if err != nil {
		return nil, err
	}
	keys := make([]string, len(segs))
	for i, s := range segs {
		keys[i] = s.Key
	}
	urls, err := signer.Sign(ctx, keys)
	if err != nil {
		slog.WarnContext(ctx, "the camera footage could not be signed", "error", err.Error())
		return nil, httpx.WithReason(http.StatusServiceUnavailable,
			"The recorders did not sign the footage; try again.", "footage_unsigned")
	}
	return &crud.Reply{Status: http.StatusOK, MediaType: mpegURL,
		Body: []byte(Playlist(segs, urls, w.open))}, nil
}

func recordingPlaylist(r *http.Request, pool *pgxpool.Pool, signer Signer) (any, error) {
	id := strings.ToLower(r.PathValue("recording_id"))
	if !crud.IsUUID(id) {
		return nil, notFound()
	}
	read, cancel := context.WithTimeout(r.Context(), readTimeout)
	w, err := recordingWindow(read, pool, id, time.Now())
	cancel()
	if err != nil {
		return nil, err
	}
	return playlistOf(r.Context(), pool, signer, w)
}

// timeQuery reads an RFC 3339 time from the query, else def.
func timeQuery(r *http.Request, name string, def time.Time) (time.Time, error) {
	raw := r.URL.Query().Get(name)
	if raw == "" {
		return def, nil
	}
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return t, invalid(name, "Input should be an RFC 3339 time")
	}
	return t, nil
}

func printerOf(r *http.Request) (string, error) {
	id := strings.ToLower(r.PathValue("printer_id"))
	if !crud.IsUUID(id) {
		return "", httpx.Invalid(httpx.Issue{Loc: []string{"path", "printer_id"}, Msg: "Input should be a valid UUID"})
	}
	return id, nil
}

// rewindPlaylist is the printer's footage from `from` to `to` (now when left out): an
// EVENT playlist that grows while `to` is open, at most MaxRewind long.
func rewindPlaylist(r *http.Request, pool *pgxpool.Pool, signer Signer) (any, error) {
	printer, err := printerOf(r)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	from, err := timeQuery(r, "from", time.Time{})
	if err != nil {
		return nil, err
	}
	if from.IsZero() {
		return nil, invalid("from", "Field required")
	}
	to, err := timeQuery(r, "to", time.Time{})
	if err != nil {
		return nil, err
	}
	open := to.IsZero() || to.After(now)
	if open {
		to = now
	}
	if !to.After(from) {
		return nil, invalid("to", "to must be after from")
	}
	if open && to.Sub(from) > MaxRewind {
		to, open = from.Add(MaxRewind), false
	}
	if to.Sub(from) > MaxRewind {
		return nil, invalid("to", "a range is at most 6 hours")
	}
	return playlistOf(r.Context(), pool, signer, window{printer: printer, from: from, to: to, open: open})
}

// Footage is where a printer has footage in a range.
type Footage struct {
	PrinterID string    `json:"printer_id"`
	From      time.Time `json:"from"`
	To        time.Time `json:"to"`
	Spans     []Span    `json:"spans"`
}

// footage is the spans of the printer's footage in [from, to] (the last day when left out).
func footage(r *http.Request, pool *pgxpool.Pool) (any, error) {
	printer, err := printerOf(r)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	to, err := timeQuery(r, "to", now)
	if err != nil {
		return nil, err
	}
	from, err := timeQuery(r, "from", to.Add(-24*time.Hour))
	if err != nil {
		return nil, err
	}
	if !to.After(from) || to.Sub(from) > MaxFootageWindow {
		return nil, invalid("from", "a range is after its start and at most 7 days")
	}
	ctx, cancel := context.WithTimeout(r.Context(), readTimeout)
	defer cancel()
	segs, err := segmentsIn(ctx, pool, printer, from, to)
	if err != nil {
		return nil, err
	}
	return Footage{PrinterID: printer, From: from, To: to, Spans: spans(segs)}, nil
}

// VideoAsk is a produce's body: the video's bounds, else the recording's own range.
type VideoAsk struct {
	From *time.Time `json:"from"`
	To   *time.Time `json:"to"`
}

// produce is print_video_produce (spec §6.4a): it freezes the recording's video to [from,
// to] (by default [started_at - lead, ended_at + tail]) and publishes print.video.produced
// in the same transaction. A produce with no bounds of a produced recording, or with the
// bounds it has, changes nothing and publishes nothing. A recording still printing is 409
// recording_open.
func produce(r *http.Request, pool *pgxpool.Pool) (any, error) {
	id := strings.ToLower(r.PathValue("recording_id"))
	if !crud.IsUUID(id) {
		return nil, notFound()
	}
	var ask VideoAsk
	if r.ContentLength != 0 {
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()
		// A chunked request has no length; an empty one is the default bounds too.
		if err := dec.Decode(&ask); err != nil && !(r.ContentLength < 0 && errors.Is(err, io.EOF)) {
			return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body"}, Msg: "not a video's bounds"})
		}
	}
	ctx := r.Context()
	lead, err := secondsSetting(ctx, pool, SettingLead, defaultLead)
	if err != nil {
		return nil, err
	}
	tail, err := secondsSetting(ctx, pool, SettingTail, defaultTail)
	if err != nil {
		return nil, err
	}
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if err := bus.HoldLog(ctx, tx); err != nil {
			return err
		}
		var printer string
		var started time.Time
		var ended, frozenFrom, frozenTo *time.Time
		err := tx.QueryRow(ctx, `SELECT printer_id::text, started_at, ended_at, video_from, video_to
			FROM print_recordings WHERE id = $1::uuid AND deleted_at IS NULL FOR UPDATE`, id).
			Scan(&printer, &started, &ended, &frozenFrom, &frozenTo)
		if errors.Is(err, pgx.ErrNoRows) {
			return notFound()
		}
		if err != nil {
			return err
		}
		if ended == nil {
			return httpx.WithReason(http.StatusConflict, "The print is still running.", "recording_open")
		}
		if frozenFrom != nil && ask.From == nil && ask.To == nil {
			return nil
		}
		videoFrom, videoTo := started.Add(-lead), ended.Add(tail)
		if ask.From != nil {
			videoFrom = *ask.From
		}
		if ask.To != nil {
			videoTo = *ask.To
		}
		if !videoTo.After(videoFrom) || videoTo.Sub(videoFrom) > MaxVideo {
			return invalid("to", "a video ends after it starts and is at most 72 hours")
		}
		if videoFrom.Before(started.Add(-MaxVideoEdge)) {
			return invalid("from", "a video starts at most an hour before its print")
		}
		if videoTo.After(ended.Add(MaxVideoEdge)) {
			return invalid("to", "a video ends at most an hour after its print")
		}
		if frozenFrom != nil && frozenFrom.Equal(videoFrom) && frozenTo.Equal(videoTo) {
			return nil
		}
		if _, err := tx.Exec(ctx, `UPDATE print_recordings SET frozen_at = now(), video_from = $2,
			video_to = $3 WHERE id = $1::uuid`, id, videoFrom, videoTo); err != nil {
			return err
		}
		segs, err := segmentsIn(ctx, tx, printer, videoFrom, videoTo)
		if err != nil {
			return err
		}
		var duration int64
		for _, s := range segs {
			duration += s.DurationMS
		}
		_, err = bus.PublishIn(ctx, tx, "print.video.produced",
			httpx.Field{Key: "recording_id", Value: id},
			httpx.Field{Key: "printer_id", Value: printer},
			httpx.Field{Key: "video_from", Value: videoFrom.UTC().Format(time.RFC3339Nano)},
			httpx.Field{Key: "video_to", Value: videoTo.UTC().Format(time.RFC3339Nano)},
			httpx.Field{Key: "segments", Value: int64(len(segs))},
			httpx.Field{Key: "duration_ms", Value: duration},
			httpx.Field{Key: "gaps", Value: max(int64(len(spans(segs)))-1, 0)},
		)
		return err
	})
	if err != nil {
		return nil, err
	}
	return scan(pool.QueryRow(ctx, `SELECT `+columns+fromSQL+` AND r.id = $1::uuid`, id))
}

// remove deletes a recording: it is no longer listed or served, and its footage falls to
// the unused-footage rule (spec §6.6). A second delete is the same 204.
func remove(r *http.Request, pool *pgxpool.Pool) (any, error) {
	id := strings.ToLower(r.PathValue("recording_id"))
	if !crud.IsUUID(id) {
		return nil, notFound()
	}
	tag, err := pool.Exec(r.Context(), `UPDATE print_recordings SET deleted_at = COALESCE(deleted_at, now())
		WHERE id = $1::uuid`, id)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, notFound()
	}
	return &crud.Reply{Status: http.StatusNoContent}, nil
}
