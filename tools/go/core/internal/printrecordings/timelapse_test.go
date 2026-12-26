package printrecordings

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/mock"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/testsuite"
)

func TestTheTimelapseSealOpensPythonsValuesAndNoOtherOnes(t *testing.T) {
	v := readSealVectors(t)
	key, _ := PresignKey(v.Secret)
	var req map[string]any
	nonce, err := openWith(key, v.SealedTimelapseRequest, []byte(timelapseRequestAAD), &req)
	if err != nil || !reflect.DeepEqual(req, v.Request) {
		t.Fatalf("timelapse request %v %v", req, err)
	}
	var answer map[string]any
	if err := openTimelapseAnswer(key, nonce, v.SealedTimelapseResponse, &answer); err != nil || !reflect.DeepEqual(answer, v.Response) {
		t.Fatalf("timelapse answer %v %v", answer, err)
	}
	if err := openTimelapseAnswer(key, nonce, v.SealedExportResponse, &answer); err == nil {
		t.Fatal("an export answer opened as a timelapse answer")
	}
	if _, err := openWith(key, v.SealedTimelapseRequest, []byte(exportRequestAAD), &req); err == nil {
		t.Fatal("a timelapse request opened as an export request")
	}
}

// fakeTimelapses is a signer that also starts timelapses.
type fakeTimelapses struct {
	fakeSigner
	started []string
	runs    []string
	fail    bool
}

func (f *fakeTimelapses) StartTimelapse(_ context.Context, id, run string) error {
	f.started = append(f.started, id)
	f.runs = append(f.runs, run)
	if f.fail {
		return errors.New("no Temporal")
	}
	return nil
}

const (
	run1 = "6a000000-0000-4000-8000-000000000001"
	run2 = "6a000000-0000-4000-8000-000000000002"
)

// pending is what the route writes before it starts a run.
func pending(t *testing.T, a *TimelapseActivities, id, run string) {
	t.Helper()
	if _, err := a.Pool.Exec(t.Context(), `UPDATE print_recordings SET timelapse_status = 'pending', timelapse_run_id = $2
		WHERE id = $1`, id, run); err != nil {
		t.Fatal(err)
	}
}

func runOf(t *testing.T, a *TimelapseActivities, id string) string {
	t.Helper()
	var run *string
	if err := a.Pool.QueryRow(t.Context(), `SELECT timelapse_run_id::text FROM print_recordings WHERE id = $1`, id).Scan(&run); err != nil {
		t.Fatal(err)
	}
	if run == nil {
		return ""
	}
	return *run
}

func refusedAs(t *testing.T, err error, kind string) {
	t.Helper()
	var refused *temporal.ApplicationError
	if !errors.As(err, &refused) || refused.Type() != kind || !refused.NonRetryable() {
		t.Fatalf("want a %s refusal, got %v", kind, err)
	}
}

func status(t *testing.T, ctx context.Context, a *TimelapseActivities, id string) string {
	t.Helper()
	var s string
	if err := a.Pool.QueryRow(ctx, `SELECT timelapse_status FROM print_recordings WHERE id = $1`, id).Scan(&s); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestTheTimelapseRouteStartsOneAndRefusesWhatItCannotMake(t *testing.T) {
	pool := seed(t)
	path := listPath + "/" + done + "/timelapse"
	if code := send(t, pool, &fakeSigner{}, http.MethodPost, path, "", nil); code != 503 {
		t.Errorf("a signer that cannot start one: %d", code)
	}
	starter := &fakeTimelapses{}
	var problem map[string]any
	if code := send(t, pool, starter, http.MethodPost, listPath+"/"+open+"/timelapse", "", &problem); code != 409 || problem["reason"] != "recording_open" {
		t.Errorf("%d %v", code, problem)
	}
	if code := send(t, pool, starter, http.MethodPost, listPath+"/"+first+"/timelapse", "", &problem); code != 422 || problem["reason"] != "no_layers" {
		t.Errorf("%d %v", code, problem)
	}
	if code := send(t, pool, starter, http.MethodPost, listPath+"/"+gone+"/timelapse", "", &problem); code != 404 {
		t.Errorf("%d %v", code, problem)
	}
	if len(starter.started) != 0 {
		t.Fatal(starter.started)
	}
	var rec Recording
	if code := send(t, pool, starter, http.MethodPost, path, "", &rec); code != 202 || rec.TimelapseStatus != "pending" {
		t.Fatalf("%d %+v", code, rec)
	}
	// A made timelapse is answered as it is, unless it is asked for again.
	if _, err := pool.Exec(t.Context(), `UPDATE print_recordings SET timelapse_status = 'done' WHERE id = $1`, done); err != nil {
		t.Fatal(err)
	}
	if code := send(t, pool, starter, http.MethodPost, path, "", &rec); code != 200 || rec.TimelapseStatus != "done" {
		t.Fatalf("%d %+v", code, rec)
	}
	if code := send(t, pool, starter, http.MethodPost, path, `{"again":true}`, &rec); code != 202 || rec.TimelapseStatus != "pending" {
		t.Fatalf("%d %+v", code, rec)
	}
	if len(starter.started) != 2 || starter.started[0] != done || starter.runs[0] == starter.runs[1] {
		t.Fatal(starter.started, starter.runs)
	}
	// The run the route stored is the run it started; a second ask while it runs joins it.
	a := &TimelapseActivities{Pool: pool}
	if runOf(t, a, done) != starter.runs[1] {
		t.Fatal(runOf(t, a, done), starter.runs)
	}
	if code := send(t, pool, starter, http.MethodPost, path, `{"again":true}`, &rec); code != 202 || starter.runs[2] != starter.runs[1] {
		t.Fatalf("%d %v", code, starter.runs)
	}
	// A start that fails leaves no pending timelapse behind.
	if _, err := pool.Exec(t.Context(), `UPDATE print_recordings SET timelapse_status = 'failed' WHERE id = $1`, done); err != nil {
		t.Fatal(err)
	}
	starter.fail = true
	if code := send(t, pool, starter, http.MethodPost, path, "", &problem); code != 503 || problem["reason"] != "timelapse_not_started" {
		t.Fatalf("%d %v", code, problem)
	}
	send(t, pool, nil, http.MethodGet, listPath+"/"+done, "", &rec)
	if rec.TimelapseStatus != "failed" {
		t.Fatal(rec.TimelapseStatus)
	}
}

func TestThePlanIsTheVideosSegmentsAndTheLayerChanges(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	if _, err := pool.Exec(t.Context(), `INSERT INTO settings (name, value) VALUES ('camera_timelapse_fps', '24')`); err != nil {
		t.Fatal(err)
	}
	a := &TimelapseActivities{Pool: pool}
	// No route asked for this run: the plan refuses it and changes nothing.
	_, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run1})
	refusedAs(t, err, "not_pending")
	pending(t, a, done, run1)
	_, err = a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run2})
	refusedAs(t, err, "not_pending")
	plan, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run1})
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 12, 2, 10, 1, 0, 0, time.UTC)
	if plan.Dir != "camera/"+h2c+"/" || len(plan.Segments) != 1823 || plan.Segments[0].Name != "095928" ||
		plan.Segments[0].StartMS != time.Date(2026, 12, 2, 9, 59, 28, 0, time.UTC).UnixMilli() || plan.Segments[0].DurationMS != 4000 ||
		!reflect.DeepEqual(plan.Layers, []int64{at.UnixMilli(), at.Add(time.Minute).UnixMilli()}) || plan.FPS != 24 ||
		plan.Filename != "3DP-31B-598-2026-12-02-1000-timelapse.mp4" || plan.PrinterID != h2c || len(plan.TimelapseID) != 64 {
		t.Fatalf("%+v", plan)
	}
	if s := status(t, t.Context(), a, done); s != "running" {
		t.Fatal(s)
	}
	// A plan tried again for its own run passes.
	if _, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run1}); err != nil {
		t.Fatal(err)
	}
	// Each run makes its own file: "Make the timelapse again" is a new run.
	pending(t, a, done, run2)
	again, _ := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run2})
	if again.TimelapseID == plan.TimelapseID {
		t.Fatal("a second run reused the first run's file")
	}
	pending(t, a, first, run1)
	_, err = a.Plan(t.Context(), PlanAsk{RecordingID: first, RunID: run1})
	refusedAs(t, err, "no_footage")
}

func TestAPlanWaitsForItsTurnAndStaysPending(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	over := map[string]bool{}
	var asked []string
	var mu sync.Mutex
	a := &TimelapseActivities{Pool: pool, over: func(_ context.Context, id string) bool {
		mu.Lock()
		defer mu.Unlock()
		asked = append(asked, id)
		return over[id]
	}}
	set := func(n string) {
		t.Helper()
		if _, err := pool.Exec(t.Context(), `INSERT INTO settings (name, value) VALUES ('camera_timelapses_at_once', $1::jsonb)
			ON CONFLICT (name) DO UPDATE SET value = excluded.value`, n); err != nil {
			t.Fatal(err)
		}
	}
	waits := func() {
		t.Helper()
		_, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run1})
		var wait *temporal.ApplicationError
		if !errors.As(err, &wait) || wait.Type() != "no_turn" || wait.NonRetryable() || wait.NextRetryDelay() != turnRetry ||
			wait.Category() != temporal.ApplicationErrorCategoryBenign {
			t.Fatalf("want a retried no_turn, got %v", err)
		}
		if s := status(t, t.Context(), a, done); s != "pending" {
			t.Fatal(s)
		}
	}
	set("1")
	pending(t, a, done, run1)
	if _, err := pool.Exec(t.Context(), `UPDATE print_recordings SET timelapse_status = 'running', timelapse_run_id = $2
		WHERE id = $1`, first, run2); err != nil {
		t.Fatal(err)
	}
	waits()
	if len(asked) != 1 || asked[0] != "print-timelapse-"+first+"-"+run2 {
		t.Fatal(asked)
	}
	// A higher number takes effect at the next try, and asks Temporal about none.
	set("2")
	if _, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run1}); err != nil || len(asked) != 1 {
		t.Fatal(err, asked)
	}
	// A plan tried again keeps the turn it took, though the number is lower now.
	set("1")
	if _, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run1}); err != nil {
		t.Fatal(err)
	}
	// A running row whose workflow is over holds no turn.
	pending(t, a, done, run1)
	waits()
	over["print-timelapse-"+first+"-"+run2] = true
	if _, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run1}); err != nil {
		t.Fatal(err)
	}
	if s := status(t, t.Context(), a, done); s != "running" {
		t.Fatal(s)
	}
}

func TestPlansThatAskTogetherTakeOneTurn(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	a := &TimelapseActivities{Pool: pool, over: func(context.Context, string) bool { return false }}
	if _, err := pool.Exec(t.Context(), `INSERT INTO settings (name, value) VALUES ('camera_timelapses_at_once', '1')`); err != nil {
		t.Fatal(err)
	}
	pending(t, a, done, run1)
	pending(t, a, first, run2)
	var wg sync.WaitGroup
	for _, ask := range []PlanAsk{{RecordingID: done, RunID: run1}, {RecordingID: first, RunID: run2}} {
		wg.Go(func() { _ = a.takeTurn(t.Context(), ask) })
	}
	wg.Wait()
	got := []string{status(t, t.Context(), a, done), status(t, t.Context(), a, first)}
	if !reflect.DeepEqual(got, []string{"pending", "running"}) && !reflect.DeepEqual(got, []string{"running", "pending"}) {
		t.Fatal(got)
	}
}

func TestTheWorkflowTriesThePlanAgainUntilItHasATurn(t *testing.T) {
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	RegisterTimelapse(env, &TimelapseActivities{})
	env.RegisterActivityWithOptions(func(context.Context, AttachAsk) (Attached, error) { return Attached{}, nil },
		activityOptions(AttachActivity))
	// Two and a half hours of waiting: more than the other short steps may take. The test
	// environment stops at 10 tries of any activity, so each waits longer than turnRetry.
	tries := 0
	env.OnActivity(PlanActivity, mock.Anything, mock.Anything).Return(func(context.Context, PlanAsk) (TimelapsePlan, error) {
		if tries++; tries <= 5 {
			return TimelapsePlan{}, temporal.NewApplicationErrorWithOptions("all turns are taken", "no_turn",
				temporal.ApplicationErrorOptions{NextRetryDelay: 30 * time.Minute})
		}
		return TimelapsePlan{RecordingID: done}, nil
	})
	env.OnActivity(MakeActivity, mock.Anything, mock.Anything).Return(MadeTimelapse{}, nil).Once()
	env.OnActivity(DoneActivity, mock.Anything, mock.Anything).Return(nil).Once()
	env.ExecuteWorkflow(TimelapseWorkflowName, TimelapseInput{RecordingID: done, RunID: run1, LibraryQueue: "library"})
	if err := env.GetWorkflowError(); err != nil || tries != 6 {
		t.Fatal(err, tries)
	}
	env.AssertExpectations(t)
}

func TestThePlanClearsNoTimelapseItWasNotAskedFor(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	a := &TimelapseActivities{Pool: pool}
	sha := strings.Repeat("cd", 32)
	keep := `UPDATE print_recordings SET timelapse_status = $2, timelapse_run_id = $3, timelapse_sha256 = $4,
		timelapse_bytes = 10, timelapse_frames = 2, timelapse_parked = 1, timelapse_filename = 'x-timelapse.mp4' WHERE id = $1`
	kept := func(id string) bool {
		var got *string
		if err := pool.QueryRow(t.Context(), `SELECT timelapse_sha256 FROM print_recordings WHERE id = $1`, id).Scan(&got); err != nil {
			t.Fatal(err)
		}
		return got != nil && *got == sha
	}
	// A finished timelapse.
	if _, err := pool.Exec(t.Context(), keep, done, "done", run1, sha); err != nil {
		t.Fatal(err)
	}
	_, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run1})
	refusedAs(t, err, "not_pending")
	if !kept(done) || status(t, t.Context(), a, done) != "done" {
		t.Fatal("a plan wiped a finished timelapse")
	}
	// A deleted recording, though it is pending.
	if _, err := pool.Exec(t.Context(), keep, gone, "pending", run1, sha); err != nil {
		t.Fatal(err)
	}
	_, err = a.Plan(t.Context(), PlanAsk{RecordingID: gone, RunID: run1})
	refusedAs(t, err, "not_pending")
	if !kept(gone) || status(t, t.Context(), a, gone) != "pending" {
		t.Fatal("a plan moved a deleted recording")
	}
}

// timelapseRecorder answers as camera_timelapse does, with a GET of body at url.
func timelapseRecorder(t *testing.T, key []byte, url string, body []byte, asks *[]timelapsePlain) func(context.Context, string, map[string]any, any) error {
	return func(_ context.Context, _ string, input map[string]any, out any) error {
		var ask timelapsePlain
		nonce, err := openWith(key, input["sealed"].(string), []byte(timelapseRequestAAD), &ask)
		if err != nil {
			t.Fatalf("the recorder could not open core's request: %v", err)
		}
		*asks = append(*asks, ask)
		sum := sha256.Sum256(body)
		answer := map[string]any{"url": url, "expires_at": time.Now().Add(time.Hour), "built": true,
			"sha256": hex.EncodeToString(sum[:]), "bytes": len(body), "frames": 2, "parked": 1}
		sealed, err := sealWith(key, bytes.Repeat([]byte{9}, sealNonceBytes), answer, append([]byte(timelapseAnswerAAD), nonce...))
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(map[string]any{"v": 1, "sealed": sealed})
		return json.Unmarshal(raw, out)
	}
}

func TestTheMakeRebuildsItsPlanAndKeepsTheRecordersFile(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	key, _ := PresignKey(strings.Repeat("k", MinPresignSecret))
	body := []byte("an mp4 of two frames")
	served := body
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(served) }))
	defer server.Close()
	var asks []timelapsePlain
	var kept []string
	a := &TimelapseActivities{Pool: pool, Key: key, HTTP: server.Client(),
		execute: timelapseRecorder(t, key, server.URL+"/t.mp4?X-Amz-Signature=s", body, &asks),
		publish: func(_ context.Context, blobKey, name string, file io.ReadSeeker) error {
			data, _ := io.ReadAll(file)
			kept = append(kept, blobKey+" "+name+" "+string(data))
			return nil
		}}
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestActivityEnvironment()
	env.RegisterActivityWithOptions(a.Make, activityOptions(MakeActivity))
	// No run began this timelapse: the make refuses it and asks the recorders nothing.
	if _, err := env.ExecuteActivity(MakeActivity, MakeAsk{RecordingID: done, RunID: run1}); err == nil || len(asks) != 0 {
		t.Fatalf("%v %d", err, len(asks))
	}
	pending(t, a, done, run1)
	plan, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run1})
	if err != nil {
		t.Fatal(err)
	}
	// Another run's make is refused and asks the recorders nothing.
	if _, err := env.ExecuteActivity(MakeActivity, MakeAsk{RecordingID: done, RunID: run2}); err == nil || len(asks) != 0 {
		t.Fatalf("%v %d", err, len(asks))
	}
	// A forged plan beside the ids is not read: the make rebuilds its plan from the database.
	forged := map[string]any{"recording_id": done, "run_id": run1, "dir": "secrets/", "fps": 1000,
		"segments": []map[string]any{{"name": "../../other"}}}
	got, err := env.ExecuteActivity(MakeActivity, forged)
	if err != nil {
		t.Fatal(err)
	}
	var made MadeTimelapse
	if err := got.Get(&made); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(body)
	sha := hex.EncodeToString(sum[:])
	if made.SHA256 != sha || made.Bytes != int64(len(body)) || made.Frames != 2 || made.Parked != 1 {
		t.Fatalf("%+v", made)
	}
	if len(kept) != 1 || kept[0] != "attachment-"+sha+" file "+string(body) {
		t.Fatal(kept)
	}
	if len(asks) != 1 || asks[0].Dir != plan.Dir || asks[0].FPS != plan.FPS || asks[0].TimelapseID != plan.TimelapseID ||
		len(asks[0].Segments) != len(plan.Segments) || asks[0].Filename != plan.Filename {
		t.Fatalf("%+v", asks)
	}
	// The record the later steps read.
	var rowSHA, rowName string
	var rowBytes int64
	if err := pool.QueryRow(t.Context(), `SELECT timelapse_sha256, timelapse_bytes, timelapse_filename
		FROM print_recordings WHERE id = $1`, done).Scan(&rowSHA, &rowBytes, &rowName); err != nil {
		t.Fatal(err)
	}
	if rowSHA != sha || rowBytes != int64(len(body)) || rowName != plan.Filename {
		t.Fatal(rowSHA, rowBytes, rowName)
	}
	// Bytes that are not the ones the recorder hashed are never kept.
	served = []byte("other bytes")
	if _, err := env.ExecuteActivity(MakeActivity, MakeAsk{RecordingID: done, RunID: run1}); err == nil || len(kept) != 1 {
		t.Fatalf("%v %v", err, kept)
	}
}

// The recorder's real keys: a prefix that ends in "camera", then dated folders and a name
// with microseconds (uploads.py object_key). The read and keep of the file heartbeat too
// (#10626).
func TestAMakeOfRealSegmentKeysHeartbeatsWhileItKeepsTheFile(t *testing.T) {
	pool := seed(t)
	footageSeedAt(t, pool, "scadbuddy-camera/", "YYYY/MM/DD/HH24MISS.US")
	key, _ := PresignKey(strings.Repeat("k", MinPresignSecret))
	body := []byte("an mp4 of two frames")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(body) }))
	defer server.Close()
	var asks []timelapsePlain
	var keeping atomic.Bool
	beat := make(chan struct{})
	var once sync.Once
	a := &TimelapseActivities{Pool: pool, Key: key, HTTP: server.Client(), beat: time.Millisecond,
		execute: timelapseRecorder(t, key, server.URL+"/t.mp4", body, &asks),
		publish: func(ctx context.Context, _, _ string, _ io.ReadSeeker) error {
			keeping.Store(true)
			select {
			case <-beat:
				return nil
			case <-time.After(5 * time.Second):
				return errors.New("no heartbeat while the file was kept")
			}
		},
		record: func(context.Context, ...any) {
			if keeping.Load() {
				once.Do(func() { close(beat) })
			}
		}}
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestActivityEnvironment()
	env.RegisterActivityWithOptions(a.Make, activityOptions(MakeActivity))
	pending(t, a, done, run1)
	plan, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run1})
	if err != nil {
		t.Fatal(err)
	}
	if plan.Dir != "scadbuddy-camera/camera/"+h2c+"/" || plan.Segments[0].Name != "2026/12/02/095928.000000" {
		t.Fatalf("%s %+v", plan.Dir, plan.Segments[0])
	}
	if _, err := env.ExecuteActivity(MakeActivity, MakeAsk{RecordingID: done, RunID: run1}); err != nil {
		t.Fatal(err)
	}
	if len(asks) != 1 || asks[0].Dir != plan.Dir || asks[0].Segments[0].Name != plan.Segments[0].Name {
		t.Fatalf("%+v", asks)
	}
}

func TestARebuiltPlanOutsideItsBoundsIsRefused(t *testing.T) {
	good := TimelapsePlan{RecordingID: done, PrinterID: h2c, TimelapseID: strings.Repeat("ab", 32), Dir: "rec/camera/" + h2c + "/",
		Segments: []TimelapseSegment{{Name: "2026/12/02/095928.000000", StartMS: 1, DurationMS: 4000}}, Layers: []int64{1}, FPS: 30,
		Filename: "x-timelapse.mp4"}
	if err := checkPlan(good); err != nil {
		t.Fatal(err)
	}
	// A camera prefix may end in "camera" or be one (#10626).
	for _, dir := range []string{"camera/" + h2c + "/", "camera/camera/" + h2c + "/",
		"scadbuddy-camera/camera/" + h2c + "/", "a/camera/b/camera/" + h2c + "/", "x/camera/notes/camera/" + h2c + "/"} {
		p := good
		p.Dir = dir
		if err := checkPlan(p); err != nil {
			t.Errorf("%s: %v", dir, err)
		}
	}
	for name, change := range map[string]func(p *TimelapsePlan){
		"another printer's folder": func(p *TimelapsePlan) { p.Dir = "rec/camera/" + other + "/" },
		"a folder off the camera":  func(p *TimelapsePlan) { p.Dir = "rec/secrets/" },
		"inside another printer's": func(p *TimelapsePlan) { p.Dir = "camera/" + other + "/camera/" + h2c + "/" },
		"a deeper one's":           func(p *TimelapsePlan) { p.Dir = "rec/camera/" + other + "/x/camera/" + h2c + "/" },
		"an absolute folder":       func(p *TimelapsePlan) { p.Dir = "/camera/" + h2c + "/" },
		"an empty folder name":     func(p *TimelapsePlan) { p.Dir = "rec//camera/" + h2c + "/" },
		"a name that ends camera":  func(p *TimelapsePlan) { p.Dir = "reccamera/" + h2c + "/" },
		"a backslash":              func(p *TimelapsePlan) { p.Dir = "rec\\x/camera/" + h2c + "/" },
		"a name with ..":           func(p *TimelapsePlan) { p.Segments[0].Name = "../x" },
		"a name with a slash out":  func(p *TimelapsePlan) { p.Segments[0].Name = "/etc/x" },
		"too many layers":          func(p *TimelapsePlan) { p.Layers = make([]int64, maxLayers+1) },
		"no layers":                func(p *TimelapsePlan) { p.Layers = nil },
		"a frame rate of 0":        func(p *TimelapsePlan) { p.FPS = 0 },
		"a frame rate over 120":    func(p *TimelapsePlan) { p.FPS = 121 },
		"a short id":               func(p *TimelapsePlan) { p.TimelapseID = "ab" },
		"an id that is not hex":    func(p *TimelapsePlan) { p.TimelapseID = strings.Repeat("zz", 32) },
	} {
		p := good
		p.Segments = append([]TimelapseSegment{}, good.Segments...)
		change(&p)
		if err := checkPlan(p); err == nil {
			t.Errorf("%s: passed", name)
		}
	}
}

func TestTheWorkflowPlansMakesAttachesThenSaysItIsDone(t *testing.T) {
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	RegisterTimelapse(env, &TimelapseActivities{})
	env.RegisterActivityWithOptions(func(context.Context, AttachAsk) (Attached, error) { return Attached{}, nil },
		activityOptions(AttachActivity))
	env.OnActivity(PlanActivity, mock.Anything, PlanAsk{RecordingID: done, RunID: run1}).Return(TimelapsePlan{RecordingID: done}, nil)
	env.OnActivity(MakeActivity, mock.Anything, MakeAsk{RecordingID: done, RunID: run1}).Return(MadeTimelapse{}, nil)
	env.OnActivity(AttachActivity, mock.Anything, AttachAsk{RecordingID: done, RunID: run1}).Return(Attached{AttachmentID: "att-1"}, nil)
	env.OnActivity(DoneActivity, mock.Anything, DoneAsk{RecordingID: done, RunID: run1}).Return(nil)
	env.ExecuteWorkflow(TimelapseWorkflowName, TimelapseInput{RecordingID: done, RunID: run1, LibraryQueue: "library"})
	if err := env.GetWorkflowError(); err != nil {
		t.Fatal(err)
	}
	env.AssertExpectations(t)
}

func TestAWorkflowThatFailsMarksTheTimelapseFailed(t *testing.T) {
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	RegisterTimelapse(env, &TimelapseActivities{})
	env.RegisterActivityWithOptions(func(context.Context, AttachAsk) (Attached, error) { return Attached{}, nil },
		activityOptions(AttachActivity))
	env.OnActivity(PlanActivity, mock.Anything, mock.Anything).Return(TimelapsePlan{},
		temporal.NewNonRetryableApplicationError("no footage", "no_footage", nil))
	env.OnActivity(FailedActivity, mock.Anything, FailedAsk{RecordingID: done, RunID: run1}).Return(nil).Once()
	env.ExecuteWorkflow(TimelapseWorkflowName, TimelapseInput{RecordingID: done, RunID: run1, LibraryQueue: "library"})
	if env.GetWorkflowError() == nil {
		t.Fatal("the workflow passed")
	}
	env.AssertExpectations(t)
}

func TestAMakeOutlivesARolloutOfTheRecorders(t *testing.T) {
	// A retry of the recorder's activity would repeat a sealed request past its skew.
	if tries := timelapseStart("id", "camera").RetryPolicy.MaximumAttempts; tries != 1 {
		t.Fatal(tries)
	}
	// Temporal counts no tries of the make: its time bounds them, more than one whole make.
	if o := makeOptions(nil); o.RetryPolicy.MaximumAttempts != 0 || o.ScheduleToCloseTimeout <= o.StartToCloseTimeout {
		t.Fatalf("%+v %+v", o, o.RetryPolicy)
	}
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	RegisterTimelapse(env, &TimelapseActivities{})
	env.RegisterActivityWithOptions(func(context.Context, AttachAsk) (Attached, error) { return Attached{}, nil },
		activityOptions(AttachActivity))
	env.OnActivity(PlanActivity, mock.Anything, mock.Anything).Return(TimelapsePlan{RecordingID: done}, nil)
	// Three recorders stopped in turn, then core at some deploys (the test environment stops at 10
	// tries of any activity).
	tries := 0
	env.OnActivity(MakeActivity, mock.Anything, mock.Anything).Return(func(context.Context, MakeAsk) (MadeTimelapse, error) {
		if tries++; tries <= 9 {
			return MadeTimelapse{}, errors.New("camera_timelapse: the recorder stopped")
		}
		return MadeTimelapse{}, nil
	})
	env.OnActivity(DoneActivity, mock.Anything, mock.Anything).Return(nil).Once()
	began := env.Now()
	env.ExecuteWorkflow(TimelapseWorkflowName, TimelapseInput{RecordingID: done, RunID: run1, LibraryQueue: "library"})
	if err := env.GetWorkflowError(); err != nil || tries != 10 {
		t.Fatal(err, tries)
	}
	if waited := env.Now().Sub(began); waited < 30*time.Minute {
		t.Fatal(waited)
	}
	env.AssertExpectations(t)
}

func TestAMakeFailsOnlyOnTheRecordersOwnAnswer(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	key, _ := PresignKey(strings.Repeat("k", MinPresignSecret))
	var answer error
	runs := 0
	a := &TimelapseActivities{Pool: pool, Key: key, pause: time.Millisecond, execute: func(context.Context, string, map[string]any, any) error {
		runs++
		return fmt.Errorf("camera_timelapse: %w", answer)
	}}
	pending(t, a, done, run1)
	if _, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run1}); err != nil {
		t.Fatal(err)
	}
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestActivityEnvironment()
	env.RegisterActivityWithOptions(a.Make, activityOptions(MakeActivity))
	try := func() *temporal.ApplicationError {
		t.Helper()
		runs = 0
		_, err := env.ExecuteActivity(MakeActivity, MakeAsk{RecordingID: done, RunID: run1})
		var failed *temporal.ApplicationError
		if !errors.As(err, &failed) {
			t.Fatal(err)
		}
		return failed
	}
	// The recorder cannot make it: asked again, each time freshly sealed, then failed for good.
	answer = temporal.NewApplicationError("no layer change has footage after it", "timelapse_failed")
	if got := try(); got.Type() != "timelapse_failed" || !got.NonRetryable() || runs != recorderTries ||
		!strings.Contains(got.Message(), "no layer change has footage") {
		t.Fatal(got, runs)
	}
	// A recorder that stopped is no answer: the activity is tried again.
	answer = errors.New("activity heartbeat timeout")
	if got := try(); got.NonRetryable() || runs != 1 {
		t.Fatal(got, runs)
	}
}

// A request no recorder started in time is sealed again, however often: it uses up no try, and
// a recorder never sees one past its skew (#11758).
func TestAMakeSealsAFreshRequestWhileNoRecorderIsFree(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	key, _ := PresignKey(strings.Repeat("k", MinPresignSecret))
	waits := recorderTries + exportTries + 1
	sealed := map[any]bool{}
	a := &TimelapseActivities{Pool: pool, Key: key, pause: time.Millisecond,
		execute: func(_ context.Context, _ string, input map[string]any, _ any) error {
			sealed[input["sealed"]] = true
			if len(sealed) <= waits {
				return fmt.Errorf("camera_timelapse: %w", temporal.NewTimeoutError(enumspb.TIMEOUT_TYPE_SCHEDULE_TO_START, nil))
			}
			return errors.New("the recorder stopped")
		}}
	pending(t, a, done, run1)
	if _, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run1}); err != nil {
		t.Fatal(err)
	}
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestActivityEnvironment()
	env.RegisterActivityWithOptions(a.Make, activityOptions(MakeActivity))
	_, err := env.ExecuteActivity(MakeActivity, MakeAsk{RecordingID: done, RunID: run1})
	if err == nil || !strings.Contains(err.Error(), "the recorder stopped") || len(sealed) != waits+1 {
		t.Fatal(err, len(sealed))
	}
	start := timelapseStart("id", "camera")
	// The recorders' queue (test_presign.py) and their skew (presign_seal.py MAX_SKEW_S, 300 s).
	if start.TaskQueue != "camera-timelapse" || start.ScheduleToStartTimeout <= 0 || start.ScheduleToStartTimeout >= 300*time.Second {
		t.Fatal(start.TaskQueue, start.ScheduleToStartTimeout)
	}
}

// A run of refusals waits between them, not after the last one, and a make that is stopped
// waits no longer (#11656).
func TestAMakePausesBetweenARecordersRefusals(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	key, _ := PresignKey(strings.Repeat("k", MinPresignSecret))
	const pause = 50 * time.Millisecond
	a := &TimelapseActivities{Pool: pool, Key: key, pause: pause}
	pending(t, a, done, run1)
	if _, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run1}); err != nil {
		t.Fatal(err)
	}
	// It ends the make's wait only if the make waits after its last refusal.
	ctx, stop := context.WithTimeout(t.Context(), 10*time.Second)
	defer stop()
	var refusals []time.Time
	a.execute = func(context.Context, string, map[string]any, any) error {
		if refusals = append(refusals, time.Now()); len(refusals) == recorderTries {
			a.pause = time.Hour
		}
		return temporal.NewApplicationError("out of memory", "timelapse_failed")
	}
	_, err := a.makeFile(ctx, MakeAsk{RecordingID: done, RunID: run1}, 0)
	refusedAs(t, err, "timelapse_failed")
	if len(refusals) != recorderTries {
		t.Fatal(len(refusals))
	}
	for i := 1; i < len(refusals); i++ {
		if waited := refusals[i].Sub(refusals[i-1]); waited < pause {
			t.Errorf("asked again after %s, want at least %s", waited, pause)
		}
	}
	// Stopped during an hour's pause.
	a.execute = func(context.Context, string, map[string]any, any) error {
		stop()
		return temporal.NewApplicationError("out of memory", "timelapse_failed")
	}
	if _, err := a.makeFile(ctx, MakeAsk{RecordingID: done, RunID: run1}, 0); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

// A make that breaks each time ends, so its turn goes to the next; a stop between counts for
// nothing, and an hour without the camera bucket is outlived.
func TestAMakeThatBreaksEachTimeFailsInTheEnd(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	key, _ := PresignKey(strings.Repeat("k", MinPresignSecret))
	body := []byte("an mp4 of two frames")
	var asks []timelapsePlain
	makes := timelapseRecorder(t, key, "http://camera.invalid/t.mp4", body, &asks)
	var beat []any
	a := &TimelapseActivities{Pool: pool, Key: key, record: func(_ context.Context, details ...any) { beat = details }}
	a.HTTP = &http.Client{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
		return nil, errors.New("no bucket")
	})}
	pending(t, a, done, run1)
	if _, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: run1}); err != nil {
		t.Fatal(err)
	}
	// try is one try of the activity: it is given the last heartbeat of the one before.
	try := func(run func(context.Context, string, map[string]any, any) error) *temporal.ApplicationError {
		t.Helper()
		a.execute = run
		var suite testsuite.WorkflowTestSuite
		env := suite.NewTestActivityEnvironment()
		env.RegisterActivityWithOptions(a.Make, activityOptions(MakeActivity))
		if beat != nil {
			env.SetHeartbeatDetails(beat[0])
		}
		_, err := env.ExecuteActivity(MakeActivity, MakeAsk{RecordingID: done, RunID: run1})
		var failed *temporal.ApplicationError
		if !errors.As(err, &failed) {
			t.Fatal(err)
		}
		return failed
	}
	recorderBreaks := func(context.Context, string, map[string]any, any) error {
		return fmt.Errorf("camera_timelapse: %w", temporal.NewApplicationError("the recorder's make broke: ClientError", recorderBroke))
	}
	stops := func(context.Context, string, map[string]any, any) error {
		return fmt.Errorf("camera_timelapse: %w", temporal.NewTimeoutError(enumspb.TIMEOUT_TYPE_HEARTBEAT, nil))
	}
	// A heartbeat this version does not read counts as none.
	beat = []any{"making"}
	var waits time.Duration
	for i := 1; i < brokenTries; i++ {
		waits += min(makeRetry<<(i-1), makeRetryMax)
		// The recorder breaks at some tries, core's read of the made file at the others.
		run := recorderBreaks
		if i%2 == 0 {
			run = makes
		}
		if got := try(run); got.NonRetryable() {
			t.Fatal(i, got)
		}
		if got := try(stops); got.NonRetryable() {
			t.Fatal(i, got)
		}
	}
	if got := try(recorderBreaks); !got.NonRetryable() || got.Type() != "timelapse_failed" || !strings.Contains(got.Message(), "ClientError") {
		t.Fatal(got)
	}
	if waits < time.Hour {
		t.Fatal(waits)
	}
}

// roundTrip is an http.RoundTripper of a function.
type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// A slow Temporal is asked about each running timelapse at once: one after another, the plan's
// attempt could run out of time (#11667).
func TestTheRunningTimelapsesAreAskedAboutAtOnce(t *testing.T) {
	pool := seed(t)
	if _, err := pool.Exec(t.Context(), `INSERT INTO print_recordings
		(id, printer_id, started_at, ended_at, end_state, source, timelapse_status, timelapse_run_id)
		SELECT gen_random_uuid(), $1, at, at + interval '1 hour', 'FINISH', 'report', 'running', gen_random_uuid()
		FROM generate_series(timestamptz '2026-11-01', '2026-11-01'::timestamptz + make_interval(days => $2 - 1), interval '1 day') at`,
		h2c, maxAtOnce); err != nil {
		t.Fatal(err)
	}
	// Each answer waits until each question is asked.
	var asked sync.WaitGroup
	asked.Add(maxAtOnce)
	all := make(chan struct{})
	go func() {
		asked.Wait()
		close(all)
	}()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	a := &TimelapseActivities{Pool: pool, over: func(ctx context.Context, _ string) bool {
		asked.Done()
		select {
		case <-all:
			return true
		case <-ctx.Done():
			return false
		}
	}}
	over, err := a.overRuns(ctx, maxAtOnce)
	if err != nil || len(over) != maxAtOnce {
		t.Fatal(err, len(over))
	}
}

func TestDoneAndFailedWriteTheStatusAndTheEvent(t *testing.T) {
	pool := seed(t)
	a := &TimelapseActivities{Pool: pool}
	ctx := t.Context()
	if err := a.Failed(ctx, FailedAsk{RecordingID: done, RunID: run1}); err != nil || status(t, ctx, a, done) != "none" {
		t.Fatal("failed moved a timelapse no run had begun", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE print_recordings SET timelapse_status = 'running', timelapse_run_id = $2 WHERE id = $1`, done, run1); err != nil {
		t.Fatal(err)
	}
	// Another run cannot fail this one.
	if err := a.Failed(ctx, FailedAsk{RecordingID: done, RunID: run2}); err != nil || status(t, ctx, a, done) != "running" {
		t.Fatal("another run failed this one", err)
	}
	if err := a.Failed(ctx, FailedAsk{RecordingID: done, RunID: run1}); err != nil || status(t, ctx, a, done) != "failed" {
		t.Fatal(err)
	}
	sha := strings.Repeat("ab", 32)
	// Nothing kept yet: the done step refuses, whatever its caller says.
	if err := a.Done(ctx, DoneAsk{RecordingID: done, RunID: run1}); err == nil || status(t, ctx, a, done) != "failed" {
		t.Fatal("done passed with no kept file", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE print_recordings SET timelapse_status = 'running', timelapse_sha256 = $2,
		timelapse_bytes = 10, timelapse_frames = 2, timelapse_parked = 1, timelapse_filename = 'x-timelapse.mp4'
		WHERE id = $1`, done, sha); err != nil {
		t.Fatal(err)
	}
	// Kept, but not attached yet: refused too.
	if err := a.Done(ctx, DoneAsk{RecordingID: done, RunID: run1}); err == nil || status(t, ctx, a, done) != "running" {
		t.Fatal("done passed with no attachment", err)
	}
	attachment := "5d0c1f2e-7a3b-4c6d-8e9f-0a1b2c3d4e5f"
	if _, err := pool.Exec(ctx, `INSERT INTO entities (kind, ref) VALUES ('print_recording', $1)`, done); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO entity_attachments (id, subject, entity_id, kind, role, filename,
		media_type, size_bytes, sha256, blob_key, caption, created_by)
		SELECT $1, 'print_recording:' || $2, e.id, 'video', 'timelapse', 'x-timelapse.mp4', 'video/mp4', 10, $3,
		'attachment-' || $3, '', '{"kind": "provider"}'::jsonb FROM entities e WHERE e.kind = 'print_recording' AND e.ref = $2`,
		attachment, done, sha); err != nil {
		t.Fatal(err)
	}
	// Another run's done step is refused.
	if err := a.Done(ctx, DoneAsk{RecordingID: done, RunID: run2}); err == nil || status(t, ctx, a, done) != "running" {
		t.Fatal("another run's done passed", err)
	}
	if err := a.Done(ctx, DoneAsk{RecordingID: done, RunID: run1}); err != nil {
		t.Fatal(err)
	}
	if s := status(t, ctx, a, done); s != "done" {
		t.Fatal(s)
	}
	var payload map[string]any
	if err := pool.QueryRow(ctx, `SELECT payload FROM events WHERE kind = 'print.timelapse.produced'`).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	if payload["recording_id"] != done || payload["frames"] != float64(2) || payload["parked"] != float64(1) ||
		payload["printer_id"] != h2c || payload["attachment_id"] != attachment || payload["sha256"] != sha {
		t.Fatal(payload)
	}
}
