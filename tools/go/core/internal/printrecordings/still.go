package printrecordings

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/stillurl"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

// A printer's camera still (#9925, spec 2026-12-05 G3, G4): a JPEG of ScadBuddy's own camera
// footage, with no Bambuddy in the path. The recorders hold the camera bucket's keys, so they
// make the JPEG (camera_still, backend/scadbuddy/camera/still.py): the first frame of the
// printer's newest indexed segment, sealed as camera_export is. Core's activity
// camera_still_keep starts it, reads the JPEG over the signed GET it answers, checks it
// against the recorder's hash, keeps it as the blob camera_still-<sha256> (blobstore.Put),
// and records it as a camera_stills row that holds the blob in blob_refs. A segment's still is
// made once (the row's segment_key), and a printer's rows older than stillKeep go, all but
// its newest, so their blobs go to the store's sweep.
//
// camera_still_keep is a standalone activity on core's library-run queue, one at a time per
// printer (its id), which each ask joins: the route POST …/camera/still, and the watch of
// task.changed (WatchTaskStills), which asks for a still when a task with a camera block
// opens, so the task's push can carry it (internal/notify waiting.go). Its input is the
// printer's id only; it reads the segment from camera_segments.
//
// A still is named by its blob key and media type ({name, mediaType}), never its bytes in
// JSON: GET …/camera/stills/{name} serves the bytes to a signed-in page, and
// GET …/camera/stills/{name}/signed to a signed URL with no session (#10852, a push notice's
// image; internal/stillurl).

const (
	stillPath     = "/api/v1/printers/{printer_id}/camera/still"
	stillFilePath = "/api/v1/printers/{printer_id}/camera/stills/{name}"
	// signedStillPath is stillFilePath for a signed URL (internal/stillurl Path).
	signedStillPath = stillFilePath + "/signed"
	taskStillPath   = "/api/v1/tasks/{task_id}/camera-still"
	// StillActivity is the recorders' activity (backend/scadbuddy/camera/activities.py).
	StillActivity = "camera_still"
	// KeepStillActivity is core's activity that makes and keeps one still.
	KeepStillActivity = "camera_still_keep"
	// StillKind is the still's blob kind (blobstore.Kinds has its limit).
	StillKind = "camera_still"
	// StillHolder is the still's holder kind in blob_refs, with the camera_stills row's id.
	StillHolder = "camera_still"
	// StillMediaType is every still's media type.
	StillMediaType = "image/jpeg"
	// maxStillBytes is the largest still core keeps (still.py MAX_STILL_BYTES).
	maxStillBytes = 4 << 20
	// stillFresh is how recent the newest segment's end must be: an older one is no picture of
	// the printer as it is.
	stillFresh = 2 * time.Minute
	// stillKeep is how long a printer's older stills are kept; its newest is always kept.
	stillKeep = 24 * time.Hour
	// stillWait is how long the route waits for a still before it answers 202.
	stillWait = 25 * time.Second
	// stillMakeTimeout bounds the recorders' camera_still: one frame of one segment.
	stillMakeTimeout = time.Minute
	// stillKeepTimeout bounds one try of camera_still_keep.
	stillKeepTimeout = 2 * time.Minute
	// stillURLLife is how long the recorder's GET of the JPEG holds: core reads it at once.
	stillURLLife = 5 * time.Minute
)

// Still is one kept still: its blob's key and media type, and when the camera saw it.
type Still struct {
	Name      string    `json:"name"`
	MediaType string    `json:"mediaType"`
	TakenAt   time.Time `json:"taken_at"`
}

// StillAsk is camera_still_keep's input: the printer only.
type StillAsk struct {
	PrinterID string `json:"printer_id"`
}

// ErrStillPending is a still that is still being made.
var ErrStillPending = errors.New("the still is still being made")

// StillMaker makes a printer's still, or joins the one being made: MakeStill waits for it
// (ErrStillPending past its wait), StartStill does not.
type StillMaker interface {
	MakeStill(ctx context.Context, printerID string) (Still, error)
	StartStill(ctx context.Context, printerID string) error
}

// stillPlain is camera_still's sealed request (activities.py StillInput).
type stillPlain struct {
	StillID  string `json:"still_id"`
	Dir      string `json:"dir"`
	Name     string `json:"name"`
	ExpiresS int    `json:"expires_s"`
	IssuedAt int64  `json:"issued_at"`
}

// stillAnswer is camera_still's sealed answer.
type stillAnswer struct {
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Bytes  int64  `json:"bytes"`
}

// rowQuerier reads one row: a pool or a transaction.
type rowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// StillActivities is camera_still_keep.
type StillActivities struct {
	Pool        *pgxpool.Pool
	Blobs       *blobstore.Blobs
	Client      client.Client
	CameraQueue string
	Key         []byte
	// HTTP reads the recorder's JPEG; http.DefaultClient when nil.
	HTTP *http.Client

	// execute replaces camera_still's run on Temporal, and put the blob store's Put, for a test.
	execute func(ctx context.Context, id string, input map[string]any, out any) error
	put     func(ctx context.Context, kind, mediaType string, body []byte) (blobstore.Committed, error)
}

// StillRegistrar is the part of a worker RegisterStill needs.
type StillRegistrar interface {
	RegisterActivityWithOptions(a any, options activity.RegisterOptions)
}

// RegisterStill registers camera_still_keep.
func RegisterStill(w StillRegistrar, a *StillActivities) {
	w.RegisterActivityWithOptions(a.Keep, activityOptions(KeepStillActivity))
}

// newestSegment is the printer's newest segment that ended within stillFresh of now.
func newestSegment(ctx context.Context, q rowQuerier, printer string, now time.Time) (Segment, bool, error) {
	var s Segment
	err := q.QueryRow(ctx, `SELECT object_key, started_at, duration_ms FROM camera_segments
		WHERE printer_id = $1::uuid AND started_at + duration_ms * interval '1 millisecond' > $2::timestamptz
		ORDER BY started_at DESC, id DESC LIMIT 1`, printer, now.Add(-stillFresh)).Scan(&s.Key, &s.StartedAt, &s.DurationMS)
	if errors.Is(err, pgx.ErrNoRows) {
		return Segment{}, false, nil
	}
	return s, err == nil, err
}

const stillColumns = `blob_key, media_type, taken_at`

func scanStill(row pgx.Row) (Still, error) {
	var s Still
	err := row.Scan(&s.Name, &s.MediaType, &s.TakenAt)
	return s, err
}

// Keep is camera_still_keep: the still of the printer's newest segment, made by the
// recorders once per segment and kept here. A printer with no recent footage is no_footage.
func (a *StillActivities) Keep(ctx context.Context, ask StillAsk) (Still, error) {
	printer := strings.ToLower(ask.PrinterID)
	if !crud.IsUUID(printer) {
		return Still{}, refuse("a printer id is required", "invalid_input")
	}
	seg, found, err := newestSegment(ctx, a.Pool, printer, time.Now())
	if err != nil {
		return Still{}, err
	}
	if !found {
		return Still{}, refuse("the printer's camera has no recent footage", "no_footage")
	}
	kept, err := scanStill(a.Pool.QueryRow(ctx, `SELECT `+stillColumns+` FROM camera_stills WHERE segment_key = $1`, seg.Key))
	if err == nil {
		return kept, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return Still{}, err
	}
	marker := "camera/" + printer + "/"
	at := strings.Index(seg.Key, marker)
	name, mp4 := strings.CutSuffix(seg.Key[max(at, 0)+len(marker):], ".mp4")
	if at < 0 || !mp4 || name == "" || strings.Contains(name, "..") {
		return Still{}, fmt.Errorf("segment key %q is not a %s<name>.mp4", seg.Key, marker)
	}
	sum := sha256.Sum256([]byte(seg.Key))
	stillID := hex.EncodeToString(sum[:])
	answer, err := a.make(ctx, stillPlain{StillID: stillID, Dir: seg.Key[:at+len(marker)], Name: name})
	if err != nil {
		return Still{}, err
	}
	body, err := a.fetch(ctx, answer)
	if err != nil {
		return Still{}, err
	}
	put := a.put
	if put == nil {
		put = a.Blobs.Put
	}
	committed, err := put(ctx, StillKind, StillMediaType, body)
	if err != nil {
		return Still{}, fmt.Errorf("keep the still: %w", err)
	}
	var still Still
	err = pgx.BeginFunc(ctx, a.Pool, func(tx pgx.Tx) error {
		// A still that lost the race for its segment leaves the blob just put unheld; the
		// blob sweep removes it. The row read below is the winner's.
		if _, err := tx.Exec(ctx, `INSERT INTO camera_stills (printer_id, segment_key, blob_key, media_type, sha256, bytes, taken_at)
			VALUES ($1::uuid, $2, $3, $4, $5, $6, $7) ON CONFLICT (segment_key) DO NOTHING`,
			printer, seg.Key, committed.Key, StillMediaType, committed.SHA256, committed.Size, seg.StartedAt); err != nil {
			return err
		}
		var id string
		if err := tx.QueryRow(ctx, `SELECT id::text, `+stillColumns+` FROM camera_stills WHERE segment_key = $1`,
			seg.Key).Scan(&id, &still.Name, &still.MediaType, &still.TakenAt); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES ($1, $2, $3)
			ON CONFLICT DO NOTHING`, still.Name, StillHolder, id); err != nil {
			return err
		}
		// The printer's older stills go, all but its newest; the row's trigger drops each hold.
		_, err := tx.Exec(ctx, `DELETE FROM camera_stills WHERE printer_id = $1::uuid AND made_at < $2::timestamptz
			AND id <> (SELECT id FROM camera_stills WHERE printer_id = $1::uuid ORDER BY taken_at DESC, id DESC LIMIT 1)`,
			printer, time.Now().Add(-stillKeep))
		return err
	})
	if err != nil {
		return Still{}, err
	}
	return still, nil
}

// make runs camera_still for the request, sealed fresh for each try.
func (a *StillActivities) make(ctx context.Context, plain stillPlain) (stillAnswer, error) {
	run := a.execute
	if run == nil {
		run = a.runStill
	}
	id := "camera-still-make-" + plain.StillID[:40]
	for range exportTries {
		plain.ExpiresS, plain.IssuedAt = int(stillURLLife/time.Second), time.Now().Unix()
		sealed, nonce, err := sealFresh(a.Key, plain, stillRequestAAD)
		if err != nil {
			return stillAnswer{}, fmt.Errorf("seal camera_still: %w", err)
		}
		var envelope struct {
			V      int    `json:"v"`
			Sealed string `json:"sealed"`
		}
		if err := run(ctx, id, map[string]any{"v": 1, "sealed": sealed}, &envelope); err != nil {
			return stillAnswer{}, err
		}
		var answer stillAnswer
		if openStillAnswer(a.Key, nonce, envelope.Sealed, &answer) == nil {
			if answer.Bytes <= 0 || answer.Bytes > maxStillBytes || len(answer.SHA256) != 64 {
				return stillAnswer{}, refuse("the recorder's still is not a file core keeps", "invalid_input")
			}
			return answer, nil
		}
		// Another ask's run, or an answer forged by a poller without the key: start again,
		// which finds the still made.
	}
	return stillAnswer{}, errors.New("camera_still answered no request of this one")
}

func (a *StillActivities) runStill(ctx context.Context, id string, input map[string]any, out any) error {
	handle, err := a.Client.ExecuteActivity(ctx, client.StartActivityOptions{
		ID:                     id,
		TaskQueue:              a.CameraQueue,
		ScheduleToCloseTimeout: stillMakeTimeout,
		StartToCloseTimeout:    stillMakeTimeout,
		// One attempt: a retry would send the same sealed request again; camera_still_keep's
		// own retry seals a fresh one.
		RetryPolicy:              &temporal.RetryPolicy{MaximumAttempts: 1},
		ActivityIDConflictPolicy: enumspb.ACTIVITY_ID_CONFLICT_POLICY_USE_EXISTING,
		ActivityIDReusePolicy:    enumspb.ACTIVITY_ID_REUSE_POLICY_ALLOW_DUPLICATE,
	}, StillActivity, input)
	if err != nil {
		return fmt.Errorf("start camera_still: %w", err)
	}
	if err := handle.Get(ctx, out); err != nil {
		return fmt.Errorf("camera_still: %w", err)
	}
	return nil
}

// fetch reads the recorder's JPEG and checks it against its hash and size.
func (a *StillActivities) fetch(ctx context.Context, answer stillAnswer) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, answer.URL, nil)
	if err != nil {
		return nil, errors.New("the recorder's URL is not one core reads")
	}
	h := a.HTTP
	if h == nil {
		h = http.DefaultClient
	}
	resp, err := h.Do(req)
	if err != nil {
		// The URL is signed: never log or return it.
		return nil, errors.New("the still could not be read from the camera bucket")
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("the camera bucket answered %d for the still", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxStillBytes+1))
	if err != nil {
		return nil, errors.New("the still could not be read from the camera bucket")
	}
	sum := sha256.Sum256(body)
	if int64(len(body)) != answer.Bytes || hex.EncodeToString(sum[:]) != answer.SHA256 {
		return nil, errors.New("the still read is not the file the recorder made")
	}
	return body, nil
}

// keepStillOptions are camera_still_keep's: one per printer at a time, which each ask joins.
func keepStillOptions(queue, printer string) client.StartActivityOptions {
	return client.StartActivityOptions{
		ID:                     "camera-still-keep-" + printer,
		TaskQueue:              queue,
		ScheduleToCloseTimeout: 3 * stillKeepTimeout,
		StartToCloseTimeout:    stillKeepTimeout,
		RetryPolicy: &temporal.RetryPolicy{
			MaximumAttempts:        3,
			NonRetryableErrorTypes: []string{"invalid_input", "no_footage"},
		},
		ActivityIDConflictPolicy: enumspb.ACTIVITY_ID_CONFLICT_POLICY_USE_EXISTING,
		ActivityIDReusePolicy:    enumspb.ACTIVITY_ID_REUSE_POLICY_ALLOW_DUPLICATE,
	}
}

// startKeep starts camera_still_keep for the printer on WorkflowQueue, or joins it.
func (s *CameraSigner) startKeep(ctx context.Context, printer string) (client.ActivityHandle, error) {
	if s.WorkflowQueue == "" {
		return nil, errors.New("core runs no still worker")
	}
	return s.Client.ExecuteActivity(ctx, keepStillOptions(s.WorkflowQueue, printer), KeepStillActivity, StillAsk{PrinterID: printer})
}

// MakeStill makes the printer's still, or joins the one being made, and waits stillWait.
func (s *CameraSigner) MakeStill(ctx context.Context, printer string) (Still, error) {
	handle, err := s.startKeep(ctx, printer)
	if err != nil {
		return Still{}, err
	}
	waiting, cancel := context.WithTimeout(ctx, stillWait)
	defer cancel()
	var still Still
	if err := handle.Get(waiting, &still); err != nil {
		if waiting.Err() != nil && ctx.Err() == nil {
			return Still{}, ErrStillPending
		}
		return Still{}, err
	}
	return still, nil
}

// StartStill starts the printer's still, or joins the one being made, and does not wait.
func (s *CameraSigner) StartStill(ctx context.Context, printer string) error {
	_, err := s.startKeep(ctx, printer)
	return err
}

// latestStill is the printer's newest still, found false when it has none.
func latestStill(ctx context.Context, q rowQuerier, printer string) (Still, bool, error) {
	s, err := scanStill(q.QueryRow(ctx, `SELECT `+stillColumns+` FROM camera_stills WHERE printer_id = $1::uuid
		ORDER BY taken_at DESC, id DESC LIMIT 1`, printer))
	if errors.Is(err, pgx.ErrNoRows) {
		return Still{}, false, nil
	}
	return s, err == nil, err
}

// getStill is GET …/camera/still: the printer's newest still, 404 no_still when it has none.
func getStill(r *http.Request, pool *pgxpool.Pool) (any, error) {
	printer, err := printerOf(r)
	if err != nil {
		return nil, err
	}
	still, found, err := latestStill(r.Context(), pool, printer)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, httpx.WithReason(http.StatusNotFound, "This printer has no camera still yet.", "no_still")
	}
	return still, nil
}

// makeStill is POST …/camera/still: 200 with the still of the printer's newest footage, 202
// while the recorders make it, 409 no_footage when the camera has no recent footage.
func makeStill(r *http.Request, signer Signer) (any, error) {
	maker, ok := signer.(StillMaker)
	if !ok {
		return nil, httpx.WithReason(http.StatusServiceUnavailable,
			"This server cannot make camera stills: core has no Temporal for the recorders' camera queue.",
			"still_not_configured")
	}
	printer, err := printerOf(r)
	if err != nil {
		return nil, err
	}
	still, err := maker.MakeStill(r.Context(), printer)
	var failed *temporal.ApplicationError
	switch {
	case err == nil:
		return still, nil
	case errors.Is(err, ErrStillPending):
		return &crud.Reply{Status: http.StatusAccepted, Value: map[string]string{"status": "making"}}, nil
	case errors.As(err, &failed) && failed.Type() == "no_footage":
		return nil, httpx.WithReason(http.StatusConflict,
			"The printer's camera has no recent footage: ScadBuddy is not recording it now.", "no_footage")
	}
	slog.WarnContext(r.Context(), "the camera still was not made", "error", err.Error())
	return nil, httpx.WithReason(http.StatusServiceUnavailable,
		"The recorders did not make the still; try again.", "still_failed")
}

// stillOpener opens a blob by its key (blobstore.Blobs.OpenKey).
type stillOpener func(ctx context.Context, key string) (io.ReadCloser, blobstore.Ref, error)

// stillFile is GET …/camera/stills/{name}: the bytes of one of the printer's stills.
func stillFile(r *http.Request, pool *pgxpool.Pool, open stillOpener) (any, error) {
	printer, err := printerOf(r)
	if err != nil {
		return nil, err
	}
	return serveStill(r.Context(), pool, open, printer, r.PathValue("name"))
}

// signedStillFile is GET …/camera/stills/{name}/signed (#10852): the same bytes for a signed
// URL (internal/stillurl), with no session, so a push notice's image loads whether or not the
// browser sends its cookie with that fetch. The signature is checked before any read: a bad,
// expired or other still's URL is 403 still_link_refused and says nothing of the still.
func signedStillFile(r *http.Request, pool *pgxpool.Pool, keys *seal.Keys, open stillOpener, now time.Time) (any, error) {
	printer, err := printerOf(r)
	if err != nil {
		return nil, err
	}
	name := r.PathValue("name")
	query := r.URL.Query()
	switch err := stillurl.Check(keys, printer, name, query.Get("expires"), query.Get("signature"), now); {
	case errors.Is(err, stillurl.ErrNoKey):
		return nil, httpx.WithReason(http.StatusServiceUnavailable,
			"Signed still links need SCADBUDDY_SECRET_KEY_FILE.", "not_configured")
	case err != nil:
		return nil, httpx.WithReason(http.StatusForbidden, "This still link is not valid or has expired.",
			"still_link_refused")
	}
	return serveStill(r.Context(), pool, open, printer, name)
}

// serveStill is the bytes of the printer's still name, 404 still_not_found when no row of the
// printer's names it.
func serveStill(ctx context.Context, pool *pgxpool.Pool, open stillOpener, printer, name string) (any, error) {
	gone := httpx.WithReason(http.StatusNotFound, "This printer has no such still.", "still_not_found")
	var mediaType string
	err := pool.QueryRow(ctx, `SELECT media_type FROM camera_stills WHERE printer_id = $1::uuid AND blob_key = $2
		LIMIT 1`, printer, name).Scan(&mediaType)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, gone
	}
	if err != nil {
		return nil, err
	}
	stream, ref, err := open(ctx, name)
	switch {
	case errors.Is(err, blobstore.ErrBlobNotFound):
		return nil, gone
	case errors.Is(err, blobstore.ErrNotConfigured):
		return nil, httpx.WithReason(http.StatusServiceUnavailable, "Camera stills need store_backend s3.", "not_configured")
	case err != nil:
		return nil, err
	}
	defer func() { _ = stream.Close() }()
	if ref.Kind != StillKind {
		return nil, gone
	}
	body, err := io.ReadAll(io.LimitReader(stream, maxStillBytes+1))
	if err != nil || len(body) > maxStillBytes {
		return nil, httpx.WithReason(http.StatusServiceUnavailable, "The still could not be read.", "store_unavailable")
	}
	// The name is the bytes' hash, so a browser may keep them; only for its own user.
	headers := map[string]string{"X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=86400, immutable"}
	return &crud.Reply{Status: http.StatusOK, MediaType: mediaType, Headers: headers, Body: body}, nil
}

// TaskStill is a task's camera still (#10852): the still its push carries, and the signed URL
// that loads it with no session ("" when core holds no KEK).
type TaskStill struct {
	PrinterID string    `json:"printer_id"`
	Name      string    `json:"name"`
	MediaType string    `json:"mediaType"`
	TakenAt   time.Time `json:"taken_at"`
	URL       string    `json:"url,omitempty"`
}

// taskStillSince is internal/notify waiting.go stillSince: how much older than its task a
// still may be.
const taskStillSince = 2 * time.Minute

// taskStill is GET /api/v1/tasks/{task_id}/camera-still (#10852): the still of the printer of
// the task's first camera block, made at most taskStillSince before the task opened, as
// GET …/push/waiting picks it for the task's push (internal/notify waiting.go), with its signed
// URL. 404 no_still while the task has no such still (no camera block, or none made yet).
func taskStill(r *http.Request, pool *pgxpool.Pool, keys *seal.Keys, now time.Time) (any, error) {
	task := r.PathValue("task_id")
	if task == "" || len(task) > 200 {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"path", "task_id"}, Msg: "a task id"})
	}
	var still TaskStill
	err := pool.QueryRow(r.Context(), `SELECT s.printer_id::text, s.blob_key, s.media_type, s.taken_at FROM tasks t
		JOIN LATERAL (SELECT lower(b->'camera'->>'printer') AS printer
			FROM jsonb_array_elements(CASE WHEN jsonb_typeof(t.context) = 'array' THEN t.context ELSE '[]'::jsonb END)
				WITH ORDINALITY AS e(b, n)
			WHERE jsonb_typeof(b) = 'object' AND jsonb_typeof(b->'camera') = 'object'
			ORDER BY n LIMIT 1) c ON true
		JOIN LATERAL (SELECT cs.printer_id, cs.blob_key, cs.media_type, cs.taken_at FROM camera_stills cs
			WHERE cs.printer_id::text = c.printer AND cs.made_at >= t.created_at - $2::interval
			ORDER BY cs.taken_at DESC, cs.id DESC LIMIT 1) s ON true
		WHERE t.id = $1`, task, taskStillSince).Scan(&still.PrinterID, &still.Name, &still.MediaType, &still.TakenAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, httpx.WithReason(http.StatusNotFound, "This task has no camera still yet.", "no_still")
	}
	if err != nil {
		return nil, err
	}
	still.URL = stillurl.Sign(keys, still.PrinterID, still.Name, now)
	return still, nil
}

// TaskStillWaiter is the bus's subscribe side, as WatchTaskStills uses it.
type TaskStillWaiter interface {
	Subscribe(o bus.Options) (*bus.Sub, error)
}

// cameraPrinters are the printers the camera blocks of a task's context name
// (backend/scadbuddy/tasks/widgets.py camera_printers): each block one key, camera, whose
// printer is a registry id.
func cameraPrinters(context []byte) []string {
	var blocks []map[string]json.RawMessage
	if json.Unmarshal(context, &blocks) != nil {
		return nil
	}
	var found []string
	for _, block := range blocks {
		raw, ok := block["camera"]
		if len(block) != 1 || !ok {
			continue
		}
		var camera struct {
			Printer string `json:"printer"`
		}
		if json.Unmarshal(raw, &camera) != nil {
			continue
		}
		printer := strings.ToLower(camera.Printer)
		if crud.IsUUID(printer) && !contains(found, printer) {
			found = append(found, printer)
		}
	}
	return found
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// WatchTaskStills asks for a still of each printer a task's camera blocks name when the task
// opens (task.changed, state open), until ctx ends. Each replica watches, and each ask joins
// the printer's camera_still_keep, so the printer gets one still. An event missed while the
// process was away asks for none: the task's push goes without a still (waiting.go).
func WatchTaskStills(ctx context.Context, hub TaskStillWaiter, pool *pgxpool.Pool, maker StillMaker) {
	sub, err := hub.Subscribe(bus.Options{
		Transport: "task-stills",
		Limit:     256,
		Overflow:  bus.DropOldest,
		Keep: func(n *bus.Notice) bool {
			return n.Event != nil && n.Event.Kind == "task.changed" && n.Event.Text("state") == "open"
		},
	})
	if err != nil {
		slog.WarnContext(ctx, "the task stills watch did not start", "error", err.Error())
		return
	}
	defer sub.Close()
	for {
		it, ok := sub.Next(ctx, 0)
		if !ok {
			continue
		}
		if it.End {
			return
		}
		if it.Notice == nil {
			continue
		}
		askTaskStills(ctx, pool, maker, it.Notice.Event.Text("task_id"))
	}
}

// askTaskStills asks for a still of each printer the open task's camera blocks name.
func askTaskStills(ctx context.Context, pool *pgxpool.Pool, maker StillMaker, task string) {
	var raw []byte
	err := pool.QueryRow(ctx, `SELECT context FROM tasks WHERE id = $1 AND state = 'open'`, task).Scan(&raw)
	if err != nil {
		if !errors.Is(err, pgx.ErrNoRows) {
			slog.WarnContext(ctx, "the task's camera blocks were not read", "error", err.Error())
		}
		return
	}
	for _, printer := range cameraPrinters(raw) {
		if err := maker.StartStill(ctx, printer); err != nil {
			slog.WarnContext(ctx, "the task's camera still was not asked for", "error", err.Error())
		}
	}
}
