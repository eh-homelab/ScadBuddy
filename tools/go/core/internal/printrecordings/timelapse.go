package printrecordings

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/api/serviceerror"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// A print's timelapse (#7331, spec 2026-11-23 §6.4a, §6.5): one frame per layer change, at
// the toolhead's park where the footage shows one, as an H.264 MP4. The route starts the
// workflow PrintTimelapse on core's library-run queue, one run per recording at a time:
//
//   - print_timelapse_plan (here): once fewer than camera_timelapses_at_once timelapses run,
//     the status becomes running and the last run's file is cleared; until then the
//     timelapse stays pending;
//   - print_timelapse_make (here): it rebuilds the plan from the database (the video's
//     segments, the layer changes and the frame rate) and checks it (checkPlan); the
//     recorders make the file (camera_timelapse, backend/scadbuddy/camera/activities.py,
//     sealed as camera_export is), and core keeps it as the blob attachment-<sha256>, the
//     bytes checked against the recorder's hash, then records the file on the recording's
//     row (timelapse_sha256 and the rest). The signed URL is opened and used inside the
//     activity, so it never reaches a history;
//   - print_timelapse_attach (Python, the library queue, camera/timelapse_attach.py): the
//     recording's attachment of role timelapse, and a copy on each linked order attempt that
//     holds no copy of a Bambuddy archive's timelapse;
//   - print_timelapse_done (here): the status becomes done, and print.timelapse.produced is
//     published in the same transaction.
//
// Any Temporal client of the namespace can start an activity, the render worker that runs
// template Python among them, so each step takes only the recording's id and the run's id,
// and reads the rest from the rows core wrote: a step never seals, attaches or publishes a
// value from its input (docs/security/trust-boundaries.md). The run's id is the one the
// route stored on the row (timelapse_run_id) when it set the status pending; only the route
// sets pending, the plan moves only a kept recording's pending run to running, and the
// make, attach and done steps refuse a recording whose timelapse is not running under the
// input's run id; print_timelapse_failed marks that run's pending or running timelapse failed.
// The id binds a step to its run; it is no secret from a client that can read the
// workflow's history. A run that fails marks the status failed (print_timelapse_failed).

const (
	timelapsePath = "/api/v1/prints/recordings/{recording_id}/timelapse"
	// TimelapseWorkflowName is the workflow's type.
	TimelapseWorkflowName = "PrintTimelapse"
	// TimelapseActivity is the recorders' activity (backend/scadbuddy/camera/activities.py).
	TimelapseActivity = "camera_timelapse"
	PlanActivity      = "print_timelapse_plan"
	MakeActivity      = "print_timelapse_make"
	AttachActivity    = "print_timelapse_attach"
	DoneActivity      = "print_timelapse_done"
	FailedActivity    = "print_timelapse_failed"
	// SettingFPS is core/settings.py's camera_timelapse_fps.
	SettingFPS = "camera_timelapse_fps"
	defaultFPS = 30
	// SettingAtOnce is core/settings.py's camera_timelapses_at_once.
	SettingAtOnce = "camera_timelapses_at_once"
	defaultAtOnce = 3
	maxAtOnce     = 16
	// turnLock serializes the plans that take a turn.
	turnLock = "camera_timelapse_turn"
	// turnRetry is how long a plan that found no turn free waits before it asks again.
	turnRetry = 15 * time.Second
	// turnWait bounds the wait for a turn.
	turnWait = 7 * 24 * time.Hour
	// timelapseTimeout bounds one make: the recorders decode the windows after each layer
	// change of a print of up to MaxVideo.
	timelapseTimeout = 48 * time.Hour
	timelapseBeat    = 2 * time.Minute
	// makeWait bounds a make with its retries. A stop of core or of a recorder has no bound of
	// its own: each deploy stops core, and a rollout of the recorders stops each in turn, several
	// times in a long make (#11627, #11656).
	makeWait     = 72 * time.Hour
	makeRetry    = 30 * time.Second
	makeRetryMax = 10 * time.Minute
	// recorderTries is how often the recorders may answer that they cannot make the file before
	// the timelapse fails.
	recorderTries = 3
	// brokenTries is how many of a make's tries may break (brokenTryError) before the timelapse
	// fails, so one that breaks each time gives its turn to the next. With makeRetry's waits they
	// outlast an hour without the camera bucket.
	brokenTries = 12
	// recorderBroke is the type of a recorder's answer that its try broke
	// (activities.py RECORDER_BROKE).
	recorderBroke = "recorder_broke"
	// timelapseQueueSuffix makes the timelapses' own queue from the recorders' camera queue
	// (activities.py TIMELAPSE_QUEUE_SUFFIX): each recorder takes one timelapse at a time from
	// it, so one that is free takes the next (#11758).
	timelapseQueueSuffix = "-timelapse"
	// timelapseStartWait is how long a request waits for a free recorder before the make seals
	// a fresh one: a recorder refuses a request older than presign_seal.py MAX_SKEW_S.
	timelapseStartWait = 4 * time.Minute
	// refusalPause is the wait between such answers: a recorder short of memory may make the
	// next one.
	refusalPause = time.Minute
	// beatEvery is how often the make heartbeats while the recorders work.
	beatEvery = 30 * time.Second
	// timelapseURLLife is how long the recorder's GET of the file holds: core reads it at once.
	timelapseURLLife = 15 * time.Minute
	// maxTimelapseBytes is the largest file core keeps (activities.py MAX_TIMELAPSE_BYTES).
	maxTimelapseBytes = 256 << 20
	// maxLayers is the most layer changes one timelapse takes (activities.py MAX_LAYERS).
	maxLayers = 20000
	// attachmentFile is the file name inside an attachment blob (orders/attachments.py BLOB_FILE).
	attachmentFile = "file"
)

// TimelapseStarter starts a recording's timelapse run, or joins the one that runs.
type TimelapseStarter interface {
	StartTimelapse(ctx context.Context, recordingID, runID string) error
}

// TimelapseInput is the workflow's input: RunID is the row's timelapse_run_id.
type TimelapseInput struct {
	RecordingID  string `json:"recording_id"`
	RunID        string `json:"run_id"`
	LibraryQueue string `json:"library_queue"`
}

// PlanAsk is the plan's input: the run's id makes the file's id, so a run made again makes
// a new file. Every step's input names the run, as the route stored it.
type PlanAsk struct {
	RecordingID string `json:"recording_id"`
	RunID       string `json:"run_id"`
}

// MakeAsk is the make's input: the recording and the run, nothing the make trusts beyond them.
type MakeAsk struct {
	RecordingID string `json:"recording_id"`
	RunID       string `json:"run_id"`
}

// TimelapseSegment is one segment of the video, <Dir><Name>.mp4.
type TimelapseSegment struct {
	Name       string `json:"name"`
	StartMS    int64  `json:"start_ms"`
	DurationMS int64  `json:"duration_ms"`
}

// TimelapsePlan is what the recorders need to make the file.
type TimelapsePlan struct {
	RecordingID string             `json:"recording_id"`
	PrinterID   string             `json:"printer_id"`
	TimelapseID string             `json:"timelapse_id"`
	Dir         string             `json:"dir"`
	Segments    []TimelapseSegment `json:"segments"`
	Layers      []int64            `json:"layers"`
	FPS         int                `json:"fps"`
	Filename    string             `json:"filename"`
}

// MadeTimelapse is the kept file, as the make recorded it on the recording's row.
type MadeTimelapse struct {
	SHA256 string `json:"sha256"`
	Bytes  int64  `json:"bytes"`
	Frames int    `json:"frames"`
	Parked int    `json:"parked"`
}

// AttachAsk is the Python attach step's input (timelapse_attach.py AttachInput): it reads
// the file from the recording's row.
type AttachAsk struct {
	RecordingID string `json:"recording_id"`
	RunID       string `json:"run_id"`
}

// Attached is its answer.
type Attached struct {
	AttachmentID string   `json:"attachment_id"`
	Attempts     []string `json:"attempts"`
}

// DoneAsk is the done step's input: it reads the file and its attachment from the rows.
type DoneAsk struct {
	RecordingID string `json:"recording_id"`
	RunID       string `json:"run_id"`
}

// FailedAsk is the failed step's input.
type FailedAsk struct {
	RecordingID string `json:"recording_id"`
	RunID       string `json:"run_id"`
}

// timelapsePlain is camera_timelapse's sealed request (activities.py TimelapseInput).
type timelapsePlain struct {
	RecordingID string             `json:"recording_id"`
	TimelapseID string             `json:"timelapse_id"`
	Dir         string             `json:"dir"`
	Segments    []TimelapseSegment `json:"segments"`
	Layers      []int64            `json:"layers"`
	FPS         int                `json:"fps"`
	Filename    string             `json:"filename"`
	ExpiresS    int                `json:"expires_s"`
	IssuedAt    int64              `json:"issued_at"`
}

// timelapseAnswer is camera_timelapse's sealed answer.
type timelapseAnswer struct {
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Bytes  int64  `json:"bytes"`
	Frames int    `json:"frames"`
	Parked int    `json:"parked"`
}

func refuse(msg, kind string) error {
	return temporal.NewNonRetryableApplicationError(msg, kind, nil)
}

// TimelapseActivities are the workflow's Go steps.
type TimelapseActivities struct {
	Pool        *pgxpool.Pool
	Blobs       *blobstore.Blobs
	Client      client.Client
	CameraQueue string
	Key         []byte
	// HTTP reads the recorder's file; http.DefaultClient when nil.
	HTTP *http.Client

	// execute replaces camera_timelapse's run on Temporal, publish the blob store's
	// PublishFile, over runOver, and beat beatEvery, for a test.
	over    func(ctx context.Context, workflowID string) bool
	execute func(ctx context.Context, id string, input map[string]any, out any) error
	publish func(ctx context.Context, key, name string, file io.ReadSeeker) error
	beat    time.Duration
	// pause replaces refusalPause, for a test.
	pause time.Duration
	// record replaces activity.RecordHeartbeat in tests: the test environment throttles
	// heartbeats at the SDK's 30 s default, whatever the worker options say.
	record func(ctx context.Context, details ...any)
}

func activityOptions(name string) activity.RegisterOptions {
	return activity.RegisterOptions{Name: name}
}

// TimelapseRegistrar is the part of a worker RegisterTimelapse needs.
type TimelapseRegistrar interface {
	RegisterWorkflowWithOptions(w any, options workflow.RegisterOptions)
	RegisterActivityWithOptions(a any, options activity.RegisterOptions)
}

// RegisterTimelapse registers the workflow and its Go activities.
func RegisterTimelapse(w TimelapseRegistrar, a *TimelapseActivities) {
	w.RegisterWorkflowWithOptions(TimelapseWorkflow, workflow.RegisterOptions{Name: TimelapseWorkflowName})
	w.RegisterActivityWithOptions(a.Plan, activityOptions(PlanActivity))
	w.RegisterActivityWithOptions(a.Make, activityOptions(MakeActivity))
	w.RegisterActivityWithOptions(a.Done, activityOptions(DoneActivity))
	w.RegisterActivityWithOptions(a.Failed, activityOptions(FailedActivity))
}

// makeOptions is how the workflow runs the make; stop names the errors that no try mends.
func makeOptions(stop []string) workflow.ActivityOptions {
	return workflow.ActivityOptions{
		StartToCloseTimeout:    timelapseTimeout,
		ScheduleToCloseTimeout: makeWait,
		HeartbeatTimeout:       timelapseBeat,
		RetryPolicy: &temporal.RetryPolicy{InitialInterval: makeRetry, MaximumInterval: makeRetryMax,
			NonRetryableErrorTypes: stop},
	}
}

// TimelapseWorkflow plans, makes, attaches and marks the timelapse done; any failure marks
// it failed.
func TimelapseWorkflow(ctx workflow.Context, in TimelapseInput) error {
	if !crud.IsUUID(in.RecordingID) || !crud.IsUUID(in.RunID) || in.LibraryQueue == "" {
		return refuse("a recording id, a run id and a library queue are required", "invalid_input")
	}
	stop := []string{"invalid_input", "recording_open", "no_footage", "no_layers", "video_too_long", "not_running", "not_pending"}
	short := workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		StartToCloseTimeout:    time.Minute,
		ScheduleToCloseTimeout: time.Hour,
		RetryPolicy:            &temporal.RetryPolicy{MaximumInterval: time.Minute, NonRetryableErrorTypes: stop},
	})
	// The plan waits for its turn (camera_timelapses_at_once), so the wait is not in the make's
	// time limit.
	planning := workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		StartToCloseTimeout:    time.Minute,
		ScheduleToCloseTimeout: turnWait,
		RetryPolicy:            &temporal.RetryPolicy{MaximumInterval: time.Minute, NonRetryableErrorTypes: stop},
	})
	making := workflow.WithActivityOptions(ctx, makeOptions(stop))
	attach := workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		TaskQueue:              in.LibraryQueue,
		StartToCloseTimeout:    5 * time.Minute,
		ScheduleToCloseTimeout: time.Hour,
		RetryPolicy:            &temporal.RetryPolicy{MaximumInterval: time.Minute, NonRetryableErrorTypes: stop},
	})
	id, run := in.RecordingID, in.RunID
	err := workflow.ExecuteActivity(planning, PlanActivity, PlanAsk{RecordingID: id, RunID: run}).Get(ctx, nil)
	if err == nil {
		err = workflow.ExecuteActivity(making, MakeActivity, MakeAsk{RecordingID: id, RunID: run}).Get(ctx, nil)
	}
	if err == nil {
		err = workflow.ExecuteActivity(attach, AttachActivity, AttachAsk{RecordingID: id, RunID: run}).Get(ctx, nil)
	}
	if err == nil {
		err = workflow.ExecuteActivity(short, DoneActivity, DoneAsk{RecordingID: id, RunID: run}).Get(ctx, nil)
	}
	if err != nil {
		workflow.GetLogger(ctx).Warn("the timelapse failed", "recording", in.RecordingID, "error", err)
		if failed := workflow.ExecuteActivity(short, FailedActivity, FailedAsk{RecordingID: id, RunID: run}).Get(ctx, nil); failed != nil {
			workflow.GetLogger(ctx).Warn("the timelapse's failure was not recorded", "error", failed)
		}
	}
	return err
}

// intSetting reads an integer setting in [lo, hi] from its row, else def.
func intSetting(ctx context.Context, pool *pgxpool.Pool, name string, def, lo, hi int) (int, error) {
	var raw []byte
	err := pool.QueryRow(ctx, `SELECT value FROM settings WHERE name = $1`, name).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return def, nil
	}
	if err != nil {
		return 0, err
	}
	var v int
	if json.Unmarshal(raw, &v) != nil || v < lo || v > hi {
		slog.WarnContext(ctx, "ignoring a stored setting this version refuses", "setting", name)
		return def, nil
	}
	return v, nil
}

// Plan is print_timelapse_plan: the run's plan, checked; a kept recording's timelapse that
// the route set pending for this run becomes running once a turn is free, and the last run's
// file is cleared. With no turn free it stays pending and the plan is tried again. A plan
// tried again finds its run running and passes; any other recording is not_pending.
func (a *TimelapseActivities) Plan(ctx context.Context, ask PlanAsk) (TimelapsePlan, error) {
	if !crud.IsUUID(ask.RecordingID) || !crud.IsUUID(ask.RunID) {
		return TimelapsePlan{}, refuse("a recording id and a run id are required", "invalid_input")
	}
	if err := a.takeTurn(ctx, ask); err != nil {
		return TimelapsePlan{}, err
	}
	return a.buildPlan(ctx, ask)
}

// takeTurn moves the run's timelapse from pending to running while fewer than
// camera_timelapses_at_once others run, over all the recorders; else it answers no_turn,
// which is tried again. A running row whose workflow is over (one terminated by hand marks
// no failure) holds no turn.
func (a *TimelapseActivities) takeTurn(ctx context.Context, ask PlanAsk) error {
	atOnce, err := intSetting(ctx, a.Pool, SettingAtOnce, defaultAtOnce, 1, maxAtOnce)
	if err != nil {
		return err
	}
	over, err := a.overRuns(ctx, atOnce)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, a.Pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, turnLock); err != nil {
			return err
		}
		var status string
		err := tx.QueryRow(ctx, `SELECT timelapse_status FROM print_recordings
			WHERE id = $1::uuid AND deleted_at IS NULL AND timelapse_run_id = $2::uuid
			AND (timelapse_status = 'pending' OR (timelapse_status = 'running' AND timelapse_sha256 IS NULL))
			FOR UPDATE`, ask.RecordingID, ask.RunID).Scan(&status)
		if errors.Is(err, pgx.ErrNoRows) {
			return refuse("no timelapse of this recording waits for this run", "not_pending")
		}
		if err != nil || status == "running" {
			return err
		}
		var running int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM print_recordings WHERE timelapse_status = 'running'
			AND timelapse_run_id IS NOT NULL AND NOT (timelapse_run_id = ANY($1::uuid[]))`, over).Scan(&running); err != nil {
			return err
		}
		if running >= atOnce {
			return temporal.NewApplicationErrorWithOptions(
				fmt.Sprintf("%d timelapses are being made, of at most %d at once", running, atOnce), "no_turn",
				temporal.ApplicationErrorOptions{NextRetryDelay: turnRetry, Category: temporal.ApplicationErrorCategoryBenign})
		}
		_, err = tx.Exec(ctx, `UPDATE print_recordings SET timelapse_status = 'running', timelapse_sha256 = NULL,
			timelapse_bytes = NULL, timelapse_frames = NULL, timelapse_parked = NULL, timelapse_filename = NULL
			WHERE id = $1::uuid`, ask.RecordingID)
		return err
	})
}

// overRuns names the running timelapses whose workflow is over, read only when the running
// ones fill every turn.
func (a *TimelapseActivities) overRuns(ctx context.Context, atOnce int) ([]string, error) {
	rows, err := a.Pool.Query(ctx, `SELECT id::text AS recording_id, timelapse_run_id::text AS run_id
		FROM print_recordings WHERE timelapse_status = 'running' AND timelapse_run_id IS NOT NULL`)
	if err != nil {
		return nil, err
	}
	running, err := pgx.CollectRows(rows, pgx.RowToStructByName[struct{ RecordingID, RunID string }])
	if err != nil {
		return nil, err
	}
	over := []string{}
	if len(running) < atOnce {
		return over, nil
	}
	isOver := a.over
	if isOver == nil {
		isOver = a.runOver
	}
	// Asked at once: one after another, they could take longer than the plan's attempt may.
	ended := make([]bool, len(running))
	var asks sync.WaitGroup
	for i, r := range running {
		asks.Go(func() { ended[i] = isOver(ctx, timelapseWorkflowID(r.RecordingID, r.RunID)) })
	}
	asks.Wait()
	for i, r := range running {
		if ended[i] {
			over = append(over, r.RunID)
		}
	}
	return over, nil
}

// runOver says whether Temporal knows the workflow is over. One it cannot answer for is not.
func (a *TimelapseActivities) runOver(ctx context.Context, workflowID string) bool {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	d, err := a.Client.DescribeWorkflowExecution(ctx, workflowID, "")
	if err != nil {
		var gone *serviceerror.NotFound
		return errors.As(err, &gone)
	}
	return d.GetWorkflowExecutionInfo().GetStatus() != enumspb.WORKFLOW_EXECUTION_STATUS_RUNNING
}

// timelapseWorkflowID is the PrintTimelapse run's workflow id.
func timelapseWorkflowID(recordingID, runID string) string {
	return "print-timelapse-" + recordingID + "-" + runID
}

// buildPlan is the run's plan from the database, checked by checkPlan.
func (a *TimelapseActivities) buildPlan(ctx context.Context, ask PlanAsk) (TimelapsePlan, error) {
	if !crud.IsUUID(ask.RecordingID) || !crud.IsUUID(ask.RunID) {
		return TimelapsePlan{}, refuse("a recording id and a run id are required", "invalid_input")
	}
	w, err := recordingWindow(ctx, a.Pool, ask.RecordingID, time.Now())
	if err != nil {
		var problem *httpx.Problem
		if errors.As(err, &problem) {
			return TimelapsePlan{}, refuse("no print recording has this id", "invalid_input")
		}
		return TimelapsePlan{}, err
	}
	if w.open {
		return TimelapsePlan{}, refuse("the print's video is still being recorded", "recording_open")
	}
	rec, err := scan(a.Pool.QueryRow(ctx, `SELECT `+columns+fromSQL+` AND r.id = $1::uuid`, ask.RecordingID))
	if err != nil {
		return TimelapsePlan{}, err
	}
	segs, err := segmentsIn(ctx, a.Pool, w.printer, w.from, w.to)
	if err != nil {
		return TimelapsePlan{}, err
	}
	if len(segs) == 0 {
		return TimelapsePlan{}, refuse("this print's video has no footage", "no_footage")
	}
	if len(segs) > maxExportSegments {
		return TimelapsePlan{}, refuse("this video is too long for a timelapse", "video_too_long")
	}
	rows, err := a.Pool.Query(ctx, `SELECT at FROM print_recording_layers WHERE recording_id = $1::uuid
		ORDER BY layer_num LIMIT $2`, ask.RecordingID, maxLayers)
	if err != nil {
		return TimelapsePlan{}, err
	}
	ats, err := pgx.CollectRows(rows, pgx.RowTo[time.Time])
	if err != nil {
		return TimelapsePlan{}, err
	}
	if len(ats) == 0 {
		return TimelapsePlan{}, refuse("this print has no layer changes", "no_layers")
	}
	fps, err := intSetting(ctx, a.Pool, SettingFPS, defaultFPS, 1, 120)
	if err != nil {
		return TimelapsePlan{}, err
	}
	marker := "camera/" + w.printer + "/"
	at := strings.Index(segs[0].Key, marker)
	if at < 0 {
		return TimelapsePlan{}, fmt.Errorf("segment key %q is not under %q", segs[0].Key, marker)
	}
	plan := TimelapsePlan{RecordingID: ask.RecordingID, PrinterID: w.printer, Dir: segs[0].Key[:at+len(marker)], FPS: fps,
		Filename: strings.TrimSuffix(downloadName(rec.PrinterName, rec.StartedAt), ".mp4") + "-timelapse.mp4"}
	h := sha256.New()
	for _, s := range segs {
		name, found := strings.CutPrefix(s.Key, plan.Dir)
		name, mp4 := strings.CutSuffix(name, ".mp4")
		if !found || !mp4 {
			return TimelapsePlan{}, fmt.Errorf("segment key %q is not a %s<name>.mp4", s.Key, plan.Dir)
		}
		plan.Segments = append(plan.Segments, TimelapseSegment{Name: name, StartMS: s.StartedAt.UnixMilli(), DurationMS: s.DurationMS})
		h.Write([]byte(s.Key))
		h.Write([]byte{0})
	}
	for _, t := range ats {
		plan.Layers = append(plan.Layers, t.UnixMilli())
		_ = binary.Write(h, binary.BigEndian, t.UnixMilli())
	}
	_ = binary.Write(h, binary.BigEndian, int64(fps))
	h.Write([]byte(ask.RunID))
	plan.TimelapseID = hex.EncodeToString(h.Sum(nil))
	if err := checkPlan(plan); err != nil {
		return TimelapsePlan{}, refuse(err.Error(), "invalid_input")
	}
	return plan, nil
}

// checkPlan holds a plan to what camera_timelapse may be asked: the printer's own folder
// under the camera prefix, segment names in it, the layer and frame rate bounds, and an id
// of 64 hex digits. Core does not know the prefix, so the folder is checked by its shape:
// `<prefix>/camera/<printer>/` (uploads.py object_key), the prefix empty or relative
// folders with no printer's camera folder among them.
func checkPlan(p TimelapsePlan) error {
	if !crud.IsUUID(p.PrinterID) || !cameraFolder(p.Dir, p.PrinterID) {
		return errors.New("the plan's folder is not the printer's camera folder")
	}
	if len(p.Segments) == 0 || len(p.Segments) > maxExportSegments {
		return errors.New("the plan's segments are out of bounds")
	}
	for _, s := range p.Segments {
		if s.Name == "" || strings.HasPrefix(s.Name, "/") || strings.Contains(s.Name, "..") || strings.Contains(s.Name, "\\") {
			return errors.New("a segment's name is not under the printer's folder")
		}
	}
	if len(p.Layers) == 0 || len(p.Layers) > maxLayers {
		return errors.New("the plan's layer changes are out of bounds")
	}
	if p.FPS < 1 || p.FPS > 120 {
		return errors.New("the plan's frame rate is out of bounds")
	}
	if id, err := hex.DecodeString(p.TimelapseID); err != nil || len(id) != sha256.Size {
		return errors.New("the plan's id is not 64 hex digits")
	}
	return nil
}

// cameraFolder says whether dir is `<prefix>/camera/<printer>/` for a prefix that is empty
// or holds folders only, none of them `camera/<a printer>/`.
func cameraFolder(dir, printer string) bool {
	head, found := strings.CutSuffix(dir, "camera/"+printer+"/")
	if !found || strings.Contains(dir, "..") || strings.Contains(dir, "\\") {
		return false
	}
	if head == "" {
		return true
	}
	if !strings.HasSuffix(head, "/") || strings.HasPrefix(head, "/") || strings.Contains(head, "//") {
		return false
	}
	parts := strings.Split(strings.TrimSuffix(head, "/"), "/")
	for i := 0; i+1 < len(parts); i++ {
		if parts[i] == "camera" && crud.IsUUID(parts[i+1]) {
			return false
		}
	}
	return true
}

// timelapseRunning refuses a recording whose timelapse the run does not make.
func timelapseRunning(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, id, run string, lock bool) error {
	if !crud.IsUUID(id) || !crud.IsUUID(run) {
		return refuse("a recording id and a run id are required", "invalid_input")
	}
	sql := `SELECT timelapse_status FROM print_recordings
		WHERE id = $1::uuid AND deleted_at IS NULL AND timelapse_run_id = $2::uuid`
	if lock {
		sql += ` FOR UPDATE`
	}
	var status string
	err := q.QueryRow(ctx, sql, id, run).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && status != "running") {
		return refuse("this run is not making this recording's timelapse", "not_running")
	}
	return err
}

// brokenTryError is a try that a retry may mend, or may not: a recorder's error on the way
// (recorderBroke), or core's read or keep of the made file. A stop of core or of a recorder is
// none.
type brokenTryError struct{ error }

func (e brokenTryError) Unwrap() error { return e.error }

// Make is print_timelapse_make: makeFile, failed for good once brokenTries of its tries broke.
// The count goes from one try to the next in the activity's heartbeats.
func (a *TimelapseActivities) Make(ctx context.Context, ask MakeAsk) (MadeTimelapse, error) {
	var broken int
	if activity.HasHeartbeatDetails(ctx) && activity.GetHeartbeatDetails(ctx, &broken) != nil {
		broken = 0
	}
	made, err := a.makeFile(ctx, ask, broken)
	var broke brokenTryError
	if ctx.Err() != nil || !errors.As(err, &broke) {
		return made, err
	}
	if broken++; broken >= brokenTries {
		return MadeTimelapse{}, refuse("the timelapse could not be made: "+broke.Error(), "timelapse_failed")
	}
	a.heartbeat(ctx, broken)
	return MadeTimelapse{}, broke.error
}

// makeFile has the recorders make the file of the plan it rebuilds, keeps it and records it on
// the recording's row. broken is what its heartbeats carry.
func (a *TimelapseActivities) makeFile(ctx context.Context, ask MakeAsk, broken int) (MadeTimelapse, error) {
	if !crud.IsUUID(ask.RecordingID) {
		return MadeTimelapse{}, refuse("a recording id is required", "invalid_input")
	}
	if err := timelapseRunning(ctx, a.Pool, ask.RecordingID, ask.RunID, false); err != nil {
		return MadeTimelapse{}, err
	}
	plan, err := a.buildPlan(ctx, PlanAsk(ask))
	if err != nil {
		return MadeTimelapse{}, err
	}
	run := a.execute
	if run == nil {
		run = a.runTimelapse
	}
	id := "camera-timelapse-" + plan.TimelapseID[:40]
	var answer timelapseAnswer
	opened := false
	refused := 0
	for tries := 0; tries < exportTries; {
		plain := timelapsePlain{RecordingID: plan.RecordingID, TimelapseID: plan.TimelapseID, Dir: plan.Dir,
			Segments: plan.Segments, Layers: plan.Layers, FPS: plan.FPS, Filename: plan.Filename,
			ExpiresS: int(timelapseURLLife / time.Second), IssuedAt: time.Now().Unix()}
		sealed, nonce, err := sealFresh(a.Key, plain, timelapseRequestAAD)
		if err != nil {
			return MadeTimelapse{}, fmt.Errorf("seal camera_timelapse: %w", err)
		}
		var envelope struct {
			V      int    `json:"v"`
			Sealed string `json:"sealed"`
		}
		if err := a.beating(ctx, broken, func(ctx context.Context) error {
			return run(ctx, id, map[string]any{"v": 1, "sealed": sealed}, &envelope)
		}); err != nil {
			if noRecorderFree(err) {
				slog.InfoContext(ctx, "no recorder is free for the timelapse; asking again", "recording", ask.RecordingID)
				continue
			}
			var answered *temporal.ApplicationError
			if errors.As(err, &answered) && answered.Type() == recorderBroke {
				return MadeTimelapse{}, brokenTryError{err}
			}
			why, isRefusal := recorderRefusal(err)
			if !isRefusal {
				return MadeTimelapse{}, err
			}
			if refused++; refused >= recorderTries {
				return MadeTimelapse{}, refuse("the recorders could not make the timelapse: "+why, "timelapse_failed")
			}
			if err := a.beating(ctx, broken, a.pauseAfterRefusal); err != nil {
				return MadeTimelapse{}, err
			}
			continue
		}
		tries++
		if openTimelapseAnswer(a.Key, nonce, envelope.Sealed, &answer) == nil {
			opened = true
			break
		}
		// Another run's answer: start again, which finds the file made.
	}
	if !opened {
		return MadeTimelapse{}, errors.New("camera_timelapse answered no request of this one")
	}
	if answer.Bytes <= 0 || answer.Bytes > maxTimelapseBytes || len(answer.SHA256) != 64 {
		return MadeTimelapse{}, refuse("the recorder's timelapse is not a file core keeps", "invalid_input")
	}
	publish := a.publish
	if publish == nil {
		publish = a.Blobs.PublishFile
	}
	// The read and the keep of a file of up to maxTimelapseBytes heartbeat too.
	if err := a.beating(ctx, broken, func(ctx context.Context) error {
		file, err := a.fetch(ctx, answer)
		if err != nil {
			return err
		}
		defer func() {
			_ = file.Close()
			_ = os.Remove(file.Name())
		}()
		// The key is the bytes' hash: a blob there already is these bytes.
		if err := publish(ctx, "attachment-"+answer.SHA256, attachmentFile, file); err != nil && !errors.Is(err, blobstore.ErrStale) {
			return fmt.Errorf("keep the timelapse: %w", err)
		}
		return nil
	}); err != nil {
		return MadeTimelapse{}, brokenTryError{err}
	}
	made := MadeTimelapse{SHA256: answer.SHA256, Bytes: answer.Bytes, Frames: answer.Frames, Parked: answer.Parked}
	tag, err := a.Pool.Exec(ctx, `UPDATE print_recordings SET timelapse_sha256 = $2, timelapse_bytes = $3,
		timelapse_frames = $4, timelapse_parked = $5, timelapse_filename = $6
		WHERE id = $1::uuid AND timelapse_status = 'running' AND timelapse_run_id = $7::uuid AND deleted_at IS NULL`,
		ask.RecordingID, made.SHA256, made.Bytes, made.Frames, made.Parked, plan.Filename, ask.RunID)
	if err != nil {
		return MadeTimelapse{}, err
	}
	if tag.RowsAffected() == 0 {
		return MadeTimelapse{}, refuse("no run is making this recording's timelapse", "not_running")
	}
	return made, nil
}

// pauseAfterRefusal waits refusalPause, or less for a test.
func (a *TimelapseActivities) pauseAfterRefusal(ctx context.Context) error {
	wait := refusalPause
	if a.pause > 0 {
		wait = a.pause
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(wait):
		return nil
	}
}

// noRecorderFree says whether no recorder started the request within timelapseStartWait.
func noRecorderFree(err error) bool {
	var late *temporal.TimeoutError
	return errors.As(err, &late) && late.TimeoutType() == enumspb.TIMEOUT_TYPE_SCHEDULE_TO_START
}

// recorderRefusal is a recorder's own answer that it could not make the file
// (activities.py `timelapse_failed`, `invalid_input`), not a stop or a lost recorder.
func recorderRefusal(err error) (string, bool) {
	var refused *temporal.ApplicationError
	if !errors.As(err, &refused) || (refused.Type() != "timelapse_failed" && refused.Type() != "invalid_input") {
		return "", false
	}
	return refused.Message(), true
}

// heartbeat records a heartbeat that carries the make's broken tries.
func (a *TimelapseActivities) heartbeat(ctx context.Context, broken int) {
	record := activity.RecordHeartbeat
	if a.record != nil {
		record = a.record
	}
	record(ctx, broken)
}

// beating runs call while the activity heartbeats every beatEvery.
func (a *TimelapseActivities) beating(ctx context.Context, broken int, call func(context.Context) error) error {
	done := make(chan error, 1)
	go func() { done <- call(ctx) }()
	every := beatEvery
	if a.beat > 0 {
		every = a.beat
	}
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		select {
		case err := <-done:
			return err
		case <-tick.C:
			a.heartbeat(ctx, broken)
		}
	}
}

// fetch reads the recorder's file into a temporary file and checks it against its hash.
func (a *TimelapseActivities) fetch(ctx context.Context, answer timelapseAnswer) (*os.File, error) {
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
		return nil, errors.New("the timelapse could not be read from the camera bucket")
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("the camera bucket answered %d for the timelapse", resp.StatusCode)
	}
	file, err := os.CreateTemp("", "timelapse-*.mp4")
	if err != nil {
		return nil, err
	}
	sum := sha256.New()
	n, err := io.Copy(io.MultiWriter(file, sum), io.LimitReader(resp.Body, maxTimelapseBytes+1))
	if err == nil && (n != answer.Bytes || hex.EncodeToString(sum.Sum(nil)) != answer.SHA256) {
		err = errors.New("the timelapse read is not the file the recorder made")
	}
	if err == nil {
		_, err = file.Seek(0, io.SeekStart)
	}
	if err != nil {
		_ = file.Close()
		_ = os.Remove(file.Name())
		return nil, err
	}
	return file, nil
}

// timelapseStart is how camera_timelapse is started; queue is the recorders' camera queue.
func timelapseStart(id, queue string) client.StartActivityOptions {
	return client.StartActivityOptions{
		ID:                     id,
		TaskQueue:              queue + timelapseQueueSuffix,
		ScheduleToStartTimeout: timelapseStartWait,
		ScheduleToCloseTimeout: timelapseTimeout,
		StartToCloseTimeout:    timelapseTimeout,
		HeartbeatTimeout:       timelapseBeat,
		// One attempt: a retry would send the same sealed request again, which a recorder refuses
		// once it is past its skew, and that refusal would hide why the first one failed. The
		// make's next try seals a fresh one (#11627).
		RetryPolicy:              &temporal.RetryPolicy{MaximumAttempts: 1},
		ActivityIDConflictPolicy: enumspb.ACTIVITY_ID_CONFLICT_POLICY_USE_EXISTING,
		ActivityIDReusePolicy:    enumspb.ACTIVITY_ID_REUSE_POLICY_ALLOW_DUPLICATE,
	}
}

func (a *TimelapseActivities) runTimelapse(ctx context.Context, id string, input map[string]any, out any) error {
	handle, err := a.Client.ExecuteActivity(ctx, timelapseStart(id, a.CameraQueue), TimelapseActivity, input)
	if err != nil {
		return fmt.Errorf("start camera_timelapse: %w", err)
	}
	if err := handle.Get(ctx, out); err != nil {
		return fmt.Errorf("camera_timelapse: %w", err)
	}
	return nil
}

// Done is print_timelapse_done: for a running timelapse whose file the make recorded and the
// attach step attached, the status becomes done and the event is published.
func (a *TimelapseActivities) Done(ctx context.Context, ask DoneAsk) error {
	if !crud.IsUUID(ask.RecordingID) {
		return refuse("a recording id is required", "invalid_input")
	}
	return pgx.BeginFunc(ctx, a.Pool, func(tx pgx.Tx) error {
		if err := bus.HoldLog(ctx, tx); err != nil {
			return err
		}
		if err := timelapseRunning(ctx, tx, ask.RecordingID, ask.RunID, true); err != nil {
			return err
		}
		var printer, attachment string
		var sha *string
		var frames, parked *int64
		err := tx.QueryRow(ctx, `SELECT r.printer_id::text, r.timelapse_sha256, r.timelapse_frames, r.timelapse_parked,
			COALESCE((SELECT a.id::text FROM entity_attachments a WHERE a.subject = 'print_recording:' || r.id::text
				AND a.role = 'timelapse' AND a.sha256 = r.timelapse_sha256 ORDER BY a.created_at DESC LIMIT 1), '')
			FROM print_recordings r WHERE r.id = $1::uuid`, ask.RecordingID).Scan(&printer, &sha, &frames, &parked, &attachment)
		if err != nil {
			return err
		}
		if sha == nil || attachment == "" {
			// Retried: the attach step may still be committing.
			return temporal.NewApplicationError("the timelapse is not kept and attached yet", "not_attached")
		}
		if _, err := tx.Exec(ctx, `UPDATE print_recordings SET timelapse_status = 'done' WHERE id = $1::uuid`, ask.RecordingID); err != nil {
			return err
		}
		_, err = bus.PublishIn(ctx, tx, "print.timelapse.produced",
			httpx.Field{Key: "recording_id", Value: ask.RecordingID},
			httpx.Field{Key: "printer_id", Value: printer},
			httpx.Field{Key: "attachment_id", Value: attachment},
			httpx.Field{Key: "sha256", Value: *sha},
			httpx.Field{Key: "frames", Value: *frames},
			httpx.Field{Key: "parked", Value: *parked},
		)
		return err
	})
}

// Failed is print_timelapse_failed: the run's own timelapse, pending or running, is failed.
func (a *TimelapseActivities) Failed(ctx context.Context, ask FailedAsk) error {
	if !crud.IsUUID(ask.RecordingID) || !crud.IsUUID(ask.RunID) {
		return refuse("a recording id and a run id are required", "invalid_input")
	}
	_, err := a.Pool.Exec(ctx, `UPDATE print_recordings SET timelapse_status = 'failed'
		WHERE id = $1::uuid AND timelapse_run_id = $2::uuid AND timelapse_status IN ('pending', 'running')`,
		ask.RecordingID, ask.RunID)
	return err
}

// StartTimelapse starts the PrintTimelapse run of the recording and run on WorkflowQueue, or
// joins it.
func (s *CameraSigner) StartTimelapse(ctx context.Context, recordingID, runID string) error {
	if s.WorkflowQueue == "" || s.LibraryQueue == "" {
		return errors.New("core runs no timelapse worker")
	}
	_, err := s.Client.ExecuteWorkflow(ctx, client.StartWorkflowOptions{
		ID:                       timelapseWorkflowID(recordingID, runID),
		TaskQueue:                s.WorkflowQueue,
		WorkflowIDConflictPolicy: enumspb.WORKFLOW_ID_CONFLICT_POLICY_USE_EXISTING,
		WorkflowIDReusePolicy:    enumspb.WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE,
	}, TimelapseWorkflowName, TimelapseInput{RecordingID: recordingID, RunID: runID, LibraryQueue: s.LibraryQueue})
	return err
}

// timelapseAsk is the route's body.
type timelapseAsk struct {
	Again bool `json:"again"`
}

// makeTimelapse is POST …/timelapse: 202 with the recording once a run is started or
// joined, 200 with it when its timelapse is made and not asked for again.
func makeTimelapse(r *http.Request, pool *pgxpool.Pool, signer Signer) (any, error) {
	starter, ok := signer.(TimelapseStarter)
	if !ok {
		return nil, httpx.WithReason(http.StatusServiceUnavailable,
			"This server cannot make timelapses: core has no Temporal for the recorders' camera queue.",
			"timelapse_not_configured")
	}
	id := strings.ToLower(r.PathValue("recording_id"))
	if !crud.IsUUID(id) {
		return nil, notFound()
	}
	var ask timelapseAsk
	if r.ContentLength != 0 {
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()
		if err := dec.Decode(&ask); err != nil {
			return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body"}, Msg: "not a timelapse's ask"})
		}
	}
	ctx := r.Context()
	w, err := recordingWindow(ctx, pool, id, time.Now())
	if err != nil {
		return nil, err
	}
	if w.open {
		return nil, httpx.WithReason(http.StatusConflict, "The print's video is still being recorded.", "recording_open")
	}
	rec, err := scan(pool.QueryRow(ctx, `SELECT `+columns+fromSQL+` AND r.id = $1::uuid`, id))
	if err != nil {
		return nil, err
	}
	if rec.Layers == 0 {
		return nil, httpx.WithReason(http.StatusUnprocessableEntity,
			"This print has no layer changes to make a timelapse of.", "no_layers")
	}
	if rec.TimelapseStatus == "done" && !ask.Again {
		return rec, nil
	}
	// A new run, unless one is pending or running: then this ask joins it.
	var run string
	err = pool.QueryRow(ctx, `UPDATE print_recordings SET timelapse_status = 'pending', timelapse_run_id = gen_random_uuid()
		WHERE id = $1::uuid AND deleted_at IS NULL AND timelapse_status NOT IN ('pending', 'running')
		RETURNING timelapse_run_id::text`, id).Scan(&run)
	if errors.Is(err, pgx.ErrNoRows) {
		err = pool.QueryRow(ctx, `SELECT timelapse_run_id::text FROM print_recordings
			WHERE id = $1::uuid AND deleted_at IS NULL AND timelapse_status IN ('pending', 'running')
			AND timelapse_run_id IS NOT NULL`, id).Scan(&run)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, notFound()
	}
	if err != nil {
		return nil, err
	}
	if err := starter.StartTimelapse(ctx, id, run); err != nil {
		slog.WarnContext(ctx, "the timelapse could not be started", "error", err.Error())
		_, _ = pool.Exec(ctx, `UPDATE print_recordings SET timelapse_status = 'failed'
			WHERE id = $1::uuid AND timelapse_status = 'pending' AND timelapse_run_id = $2::uuid`, id, run)
		return nil, httpx.WithReason(http.StatusServiceUnavailable,
			"The timelapse could not be started; try again.", "timelapse_not_started")
	}
	rec, err = scan(pool.QueryRow(ctx, `SELECT `+columns+fromSQL+` AND r.id = $1::uuid`, id))
	if err != nil {
		return nil, err
	}
	return &crud.Reply{Status: http.StatusAccepted, Value: rec}, nil
}
