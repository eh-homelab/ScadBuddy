package printrecordings

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/mock"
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
	fail    bool
}

func (f *fakeTimelapses) StartTimelapse(_ context.Context, id string) error {
	f.started = append(f.started, id)
	if f.fail {
		return errors.New("no Temporal")
	}
	return nil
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
	if len(starter.started) != 2 || starter.started[0] != done {
		t.Fatal(starter.started)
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
	plan, err := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: "run-1"})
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
	// Each run makes its own file: "Make the timelapse again" is a new run.
	again, _ := a.Plan(t.Context(), PlanAsk{RecordingID: done, RunID: "run-2"})
	if again.TimelapseID == plan.TimelapseID {
		t.Fatal("a second run reused the first run's file")
	}
	_, err = a.Plan(t.Context(), PlanAsk{RecordingID: first, RunID: "run-1"})
	var refused *temporal.ApplicationError
	if !errors.As(err, &refused) || refused.Type() != "no_footage" || !refused.NonRetryable() {
		t.Fatalf("%v", err)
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

func TestTheMakeKeepsTheRecordersFileAsAnAttachmentBlob(t *testing.T) {
	key, _ := PresignKey(strings.Repeat("k", MinPresignSecret))
	body := []byte("an mp4 of two frames")
	served := body
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(served) }))
	defer server.Close()
	var asks []timelapsePlain
	var kept []string
	a := &TimelapseActivities{Key: key, HTTP: server.Client(),
		execute: timelapseRecorder(t, key, server.URL+"/t.mp4?X-Amz-Signature=s", body, &asks),
		publish: func(_ context.Context, blobKey, name string, file io.ReadSeeker) error {
			data, _ := io.ReadAll(file)
			kept = append(kept, blobKey+" "+name+" "+string(data))
			return nil
		}}
	plan := TimelapsePlan{RecordingID: done, PrinterID: h2c, TimelapseID: strings.Repeat("cd", 32), Dir: "camera/" + h2c + "/",
		Segments: []TimelapseSegment{{Name: "a", StartMS: 1, DurationMS: 4000}}, Layers: []int64{2}, FPS: 30, Filename: "x-timelapse.mp4"}
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestActivityEnvironment()
	env.RegisterActivityWithOptions(a.Make, activityOptions(MakeActivity))
	got, err := env.ExecuteActivity(MakeActivity, plan)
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
	if len(asks) != 1 || asks[0].FPS != 30 || asks[0].TimelapseID != plan.TimelapseID || asks[0].Filename != plan.Filename {
		t.Fatalf("%+v", asks)
	}
	// Bytes that are not the ones the recorder hashed are never kept.
	served = []byte("other bytes")
	if _, err := env.ExecuteActivity(MakeActivity, plan); err == nil || len(kept) != 1 {
		t.Fatalf("%v %v", err, kept)
	}
}

func TestTheWorkflowPlansMakesAttachesThenSaysItIsDone(t *testing.T) {
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	a := &TimelapseActivities{}
	RegisterTimelapse(env, a)
	env.RegisterActivityWithOptions(func(context.Context, AttachAsk) (Attached, error) { return Attached{}, nil },
		activityOptions(AttachActivity))
	plan := TimelapsePlan{RecordingID: done, PrinterID: h2c, Filename: "x-timelapse.mp4"}
	made := MadeTimelapse{SHA256: strings.Repeat("ab", 32), Bytes: 10, Frames: 2, Parked: 1}
	env.OnActivity(PlanActivity, mock.Anything, mock.Anything).Return(plan, nil)
	env.OnActivity(MakeActivity, mock.Anything, plan).Return(made, nil)
	env.OnActivity(AttachActivity, mock.Anything, AttachAsk{RecordingID: done, SHA256: made.SHA256, Size: 10,
		Filename: plan.Filename, Frames: 2, Parked: 1}).Return(Attached{AttachmentID: "att-1"}, nil)
	env.OnActivity(DoneActivity, mock.Anything, DoneAsk{RecordingID: done, PrinterID: h2c, AttachmentID: "att-1", Made: made}).Return(nil)
	env.ExecuteWorkflow(TimelapseWorkflowName, TimelapseInput{RecordingID: done, LibraryQueue: "library"})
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
	env.OnActivity(FailedActivity, mock.Anything, done).Return(nil).Once()
	env.ExecuteWorkflow(TimelapseWorkflowName, TimelapseInput{RecordingID: done, LibraryQueue: "library"})
	if env.GetWorkflowError() == nil {
		t.Fatal("the workflow passed")
	}
	env.AssertExpectations(t)
}

func TestDoneAndFailedWriteTheStatusAndTheEvent(t *testing.T) {
	pool := seed(t)
	a := &TimelapseActivities{Pool: pool}
	ctx := t.Context()
	if err := a.Failed(ctx, done); err != nil || status(t, ctx, a, done) != "none" {
		t.Fatal("failed moved a timelapse no run had begun", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE print_recordings SET timelapse_status = 'running' WHERE id = $1`, done); err != nil {
		t.Fatal(err)
	}
	if err := a.Failed(ctx, done); err != nil || status(t, ctx, a, done) != "failed" {
		t.Fatal(err)
	}
	made := MadeTimelapse{SHA256: strings.Repeat("ab", 32), Bytes: 10, Frames: 2, Parked: 1}
	if err := a.Done(ctx, DoneAsk{RecordingID: done, PrinterID: h2c, AttachmentID: "5d0c1f2e-7a3b-4c6d-8e9f-0a1b2c3d4e5f", Made: made}); err != nil {
		t.Fatal(err)
	}
	if s := status(t, ctx, a, done); s != "done" {
		t.Fatal(s)
	}
	var payload map[string]any
	if err := pool.QueryRow(ctx, `SELECT payload FROM events WHERE kind = 'print.timelapse.produced'`).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	if payload["recording_id"] != done || payload["frames"] != float64(2) || payload["parked"] != float64(1) || payload["printer_id"] != h2c {
		t.Fatal(payload)
	}
}
