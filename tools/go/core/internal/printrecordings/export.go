package printrecordings

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5/pgxpool"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// A print video's download (#10490, spec §6.4): the recorders remux the video's segments into
// one MP4 in the camera bucket (backend/scadbuddy/camera/export.py, the activity
// camera_export) and answer a presigned GET of it. Core holds no bucket key (spec D10).

const (
	downloadPath = "/api/v1/prints/recordings/{recording_id}/video.mp4"
	// ExportActivity is the recorders' activity (backend/scadbuddy/camera/activities.py).
	ExportActivity = "camera_export"
	// downloadLife is how long the download's URL holds.
	downloadLife = time.Hour
	// exportWait is how long the route waits for the export before it answers 202.
	exportWait = 20 * time.Second
	// exportTimeout bounds one export, from its schedule to its close: the longest export,
	// maxExportSegments' 27 hours, is about 24 GB at the stream's 2 Mbit/s, copied once.
	exportTimeout = 3 * time.Hour
	// exportBeat is the recorder's longest gap between heartbeats.
	exportBeat = 2 * time.Minute
	// maxExportSegments is the most segments one export names (camera/activities.py
	// ExportInput.names, presign.py MAX_KEYS): about 27 hours of video.
	maxExportSegments = 20000
	// exportTries is how many activities one request starts at most: a run it joined that
	// another request started answers under that request's seal.
	exportTries = 3
)

// ErrExportPending is an export that is still being built.
var ErrExportPending = errors.New("the export is still being built")

// ExportAsk is one export: the segments <Dir><name>.mp4, in order.
type ExportAsk struct {
	RecordingID string
	// ExportID is the SHA-256 of the segments' keys, each followed by a NUL.
	ExportID string
	Dir      string
	Names    []string
	Filename string
}

// ExportURL is the export's download.
type ExportURL struct {
	URL       string    `json:"url"`
	ExpiresAt time.Time `json:"expires_at"`
	Bytes     int64     `json:"bytes"`
	Filename  string    `json:"filename,omitempty"`
}

// Exporter makes a recording's MP4 and signs a GET of it.
type Exporter interface {
	Export(ctx context.Context, ask ExportAsk) (ExportURL, error)
}

// exportPlain is camera_export's sealed request (activities.py ExportInput).
type exportPlain struct {
	RecordingID string   `json:"recording_id"`
	ExportID    string   `json:"export_id"`
	Dir         string   `json:"dir"`
	Names       []string `json:"names"`
	Filename    string   `json:"filename"`
	ExpiresS    int      `json:"expires_s"`
	IssuedAt    int64    `json:"issued_at"`
}

// CameraExporter runs camera_export as a standalone activity on the recorders' camera
// queue, one activity per set of segments at a time, which every request for it joins.
type CameraExporter struct {
	Client client.Client
	Queue  string
	Key    []byte
	// Wait is how long Export waits before ErrExportPending; exportWait when zero.
	Wait time.Duration

	// execute replaces the activity's run on Temporal, for a test.
	execute func(ctx context.Context, id string, input map[string]any, out any) error
}

// Export answers the export's URL, or ErrExportPending while it is built.
func (e *CameraExporter) Export(ctx context.Context, ask ExportAsk) (ExportURL, error) {
	wait := e.Wait
	if wait == 0 {
		wait = exportWait
	}
	waiting, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	run := e.execute
	if run == nil {
		run = e.runActivity
	}
	id := "camera-export-" + ask.ExportID[:40]
	for range exportTries {
		plain := exportPlain{
			RecordingID: ask.RecordingID, ExportID: ask.ExportID, Dir: ask.Dir, Names: ask.Names,
			Filename: ask.Filename, ExpiresS: int(downloadLife / time.Second), IssuedAt: time.Now().Unix(),
		}
		sealed, nonce, err := sealExportRequest(e.Key, plain)
		if err != nil {
			return ExportURL{}, fmt.Errorf("seal camera_export: %w", err)
		}
		var envelope struct {
			V      int    `json:"v"`
			Sealed string `json:"sealed"`
		}
		if err := run(waiting, id, map[string]any{"v": 1, "sealed": sealed}, &envelope); err != nil {
			if waiting.Err() != nil && ctx.Err() == nil {
				return ExportURL{}, ErrExportPending
			}
			return ExportURL{}, err
		}
		var out ExportURL
		if err := openExportAnswer(e.Key, nonce, envelope.Sealed, &out); err == nil {
			return out, nil
		}
		// Another request's run, or an answer forged by a poller without the key: start
		// again, which finds the export built.
	}
	return ExportURL{}, errors.New("camera_export answered no request of this one")
}

func (e *CameraExporter) runActivity(ctx context.Context, id string, input map[string]any, out any) error {
	handle, err := e.Client.ExecuteActivity(ctx, client.StartActivityOptions{
		ID:                     id,
		TaskQueue:              e.Queue,
		ScheduleToCloseTimeout: exportTimeout,
		StartToCloseTimeout:    exportTimeout,
		HeartbeatTimeout:       exportBeat,
		// One attempt: a retry would send the same sealed request again, which may be past its
		// skew; the browser's next POST starts a fresh, freshly sealed run.
		RetryPolicy:              &temporal.RetryPolicy{MaximumAttempts: 1},
		ActivityIDConflictPolicy: enumspb.ACTIVITY_ID_CONFLICT_POLICY_USE_EXISTING,
		ActivityIDReusePolicy:    enumspb.ACTIVITY_ID_REUSE_POLICY_ALLOW_DUPLICATE,
	}, ExportActivity, input)
	if err != nil {
		return fmt.Errorf("start camera_export: %w", err)
	}
	if err := handle.Get(ctx, out); err != nil {
		return fmt.Errorf("camera_export: %w", err)
	}
	return nil
}

// Export is a CameraExporter's over the signer's client, queue and key.
func (s *CameraSigner) Export(ctx context.Context, ask ExportAsk) (ExportURL, error) {
	return (&CameraExporter{Client: s.Client, Queue: s.Queue, Key: s.Key}).Export(ctx, ask)
}

// downloadName is the file's name: the printer's name in safe characters, then the print's
// start (UTC).
func downloadName(printer string, started time.Time) string {
	var b strings.Builder
	dash := false
	for _, r := range printer {
		if r < unicode.MaxASCII && (unicode.IsLetter(r) || unicode.IsDigit(r) || r == '.' || r == '_' || r == '-') {
			b.WriteRune(r)
			dash = false
		} else if !dash {
			b.WriteByte('-')
			dash = true
		}
	}
	name := strings.TrimFunc(b.String(), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
	if len(name) > 60 {
		name = strings.TrimRightFunc(name[:60], func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
	}
	if name == "" {
		name = "print"
	}
	return name + "-" + started.UTC().Format("2006-01-02-1504") + ".mp4"
}

// download is the produced video (or the recording's range) as one MP4: 200 with its URL,
// 202 while the recorders build it, 409 recording_open while the video may still grow.
func download(r *http.Request, pool *pgxpool.Pool, signer Signer) (any, error) {
	exporter, ok := signer.(Exporter)
	if !ok {
		return nil, unsigned()
	}
	id := strings.ToLower(r.PathValue("recording_id"))
	if !crud.IsUUID(id) {
		return nil, notFound()
	}
	ctx := r.Context()
	w, err := recordingWindow(ctx, pool, id, time.Now())
	if err != nil {
		return nil, err
	}
	if w.open {
		return nil, httpx.WithReason(http.StatusConflict,
			"The print's video is still being recorded.", "recording_open")
	}
	rec, err := scan(pool.QueryRow(ctx, `SELECT `+columns+fromSQL+` AND r.id = $1::uuid`, id))
	if err != nil {
		return nil, err
	}
	segs, err := segmentsIn(ctx, pool, w.printer, w.from, w.to)
	if err != nil {
		return nil, err
	}
	if len(segs) == 0 {
		return nil, httpx.WithReason(http.StatusNotFound, "This print's video has no footage.", "no_footage")
	}
	if len(segs) > maxExportSegments {
		return nil, httpx.WithReason(http.StatusUnprocessableEntity,
			"This video is too long to download as one file.", "video_too_long")
	}
	marker := "camera/" + w.printer + "/"
	at := strings.Index(segs[0].Key, marker)
	if at < 0 {
		return nil, fmt.Errorf("segment key %q is not under %q", segs[0].Key, marker)
	}
	ask := ExportAsk{RecordingID: id, Dir: segs[0].Key[:at+len(marker)], Filename: downloadName(rec.PrinterName, rec.StartedAt)}
	h := sha256.New()
	for _, s := range segs {
		name, found := strings.CutPrefix(s.Key, ask.Dir)
		name, mp4 := strings.CutSuffix(name, ".mp4")
		if !found || !mp4 {
			return nil, fmt.Errorf("segment key %q is not a %s<name>.mp4", s.Key, ask.Dir)
		}
		ask.Names = append(ask.Names, name)
		h.Write([]byte(s.Key))
		h.Write([]byte{0})
	}
	ask.ExportID = hex.EncodeToString(h.Sum(nil))
	got, err := exporter.Export(ctx, ask)
	if errors.Is(err, ErrExportPending) {
		return &crud.Reply{Status: http.StatusAccepted, Value: map[string]string{"status": "building"}}, nil
	}
	if err != nil {
		slog.WarnContext(ctx, "the print video could not be exported", "error", err.Error())
		return nil, httpx.WithReason(http.StatusServiceUnavailable,
			"The recorders did not make the video file; try again.", "export_failed")
	}
	got.Filename = ask.Filename
	return got, nil
}
