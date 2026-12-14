package printrecordings

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// exportRecorder answers as camera_export does: it opens the request under key and seals
// its answer, with url, to the request's nonce, or to another nonce when wrongNonce.
func exportRecorder(t *testing.T, key []byte, asks *[]exportPlain, wrongNonce func() bool) func(context.Context, string, map[string]any, any) error {
	return func(_ context.Context, _ string, input map[string]any, out any) error {
		var ask exportPlain
		nonce, err := openWith(key, input["sealed"].(string), []byte(exportRequestAAD), &ask)
		if err != nil {
			t.Fatalf("the recorder could not open core's request: %v", err)
		}
		*asks = append(*asks, ask)
		if wrongNonce != nil && wrongNonce() {
			nonce = make([]byte, sealNonceBytes)
		}
		answer := ExportURL{URL: "https://s3/b/x.mp4?sig", ExpiresAt: time.Now().Add(time.Hour), Bytes: 42}
		sealed, err := sealWith(key, bytes.Repeat([]byte{9}, sealNonceBytes), answer, append([]byte(exportAnswerAAD), nonce...))
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(map[string]any{"v": 1, "sealed": sealed})
		return json.Unmarshal(raw, out)
	}
}

var exportAsk = ExportAsk{
	RecordingID: done, ExportID: strings.Repeat("ab", 32), Dir: "rec/camera/" + h2c + "/",
	Names: []string{"a", "b"}, Filename: "x.mp4",
}

func TestTheExporterSealsItsAskAndOpensTheRecordersAnswer(t *testing.T) {
	key, _ := PresignKey(strings.Repeat("k", MinPresignSecret))
	var asks []exportPlain
	var ids []string
	e := &CameraExporter{Key: key, execute: func(ctx context.Context, id string, input map[string]any, out any) error {
		ids = append(ids, id)
		return exportRecorder(t, key, &asks, nil)(ctx, id, input, out)
	}}
	got, err := e.Export(context.Background(), exportAsk)
	if err != nil || got.URL != "https://s3/b/x.mp4?sig" || got.Bytes != 42 {
		t.Fatalf("%+v %v", got, err)
	}
	if len(asks) != 1 || asks[0].Dir != exportAsk.Dir || len(asks[0].Names) != 2 ||
		asks[0].ExpiresS != int(downloadLife/time.Second) || time.Since(time.Unix(asks[0].IssuedAt, 0)).Abs() > time.Minute {
		t.Fatalf("%+v", asks)
	}
	// One activity per set of segments, joined by every request for it.
	if ids[0] != "camera-export-"+exportAsk.ExportID[:40] {
		t.Fatal(ids)
	}
	// A poller without the key cannot answer in the recorders' place.
	forger, _ := PresignKey(strings.Repeat("f", MinPresignSecret))
	e = &CameraExporter{Key: key, execute: func(ctx context.Context, id string, input map[string]any, out any) error {
		var ask exportPlain
		nonce, _ := openWith(key, input["sealed"].(string), []byte(exportRequestAAD), &ask)
		sealed, _ := sealWith(forger, bytes.Repeat([]byte{9}, sealNonceBytes), ExportURL{URL: "https://evil"}, append([]byte(exportAnswerAAD), nonce...))
		raw, _ := json.Marshal(map[string]any{"v": 1, "sealed": sealed})
		return json.Unmarshal(raw, out)
	}}
	if _, err := e.Export(context.Background(), exportAsk); err == nil {
		t.Fatal("took a forged answer")
	}
}

func TestAnExportThatJoinedAnotherRequestsActivityStartsAgain(t *testing.T) {
	key, _ := PresignKey(strings.Repeat("k", MinPresignSecret))
	var asks []exportPlain
	var calls atomic.Int32
	// The first run is another request's: its answer opens under that request's nonce only.
	e := &CameraExporter{Key: key, execute: exportRecorder(t, key, &asks, func() bool { return calls.Add(1) == 1 })}
	got, err := e.Export(context.Background(), exportAsk)
	if err != nil || got.URL == "" || len(asks) != 2 {
		t.Fatalf("%+v %v %d", got, err, len(asks))
	}
}

func TestAnExportStillBuildingIsPending(t *testing.T) {
	key, _ := PresignKey(strings.Repeat("k", MinPresignSecret))
	e := &CameraExporter{Key: key, Wait: 20 * time.Millisecond,
		execute: func(ctx context.Context, _ string, _ map[string]any, _ any) error {
			<-ctx.Done()
			return ctx.Err()
		}}
	if _, err := e.Export(context.Background(), exportAsk); err != ErrExportPending {
		t.Fatal(err)
	}
}

// fakeExporter is a signer that also exports; pending answers ErrExportPending.
type fakeExporter struct {
	fakeSigner
	asks    []ExportAsk
	pending bool
}

func (f *fakeExporter) Export(_ context.Context, ask ExportAsk) (ExportURL, error) {
	f.asks = append(f.asks, ask)
	if f.pending {
		return ExportURL{}, ErrExportPending
	}
	return ExportURL{URL: "https://s3/b/" + ask.ExportID + ".mp4?sig", Bytes: 7}, nil
}

func TestTheDownloadIsTheProducedVideoAsOneMP4(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	mp4 := listPath + "/" + done + "/video.mp4"
	if code := send(t, pool, &fakeSigner{}, http.MethodPost, mp4, "", nil); code != 503 {
		t.Errorf("a signer that cannot export: %d", code)
	}
	exporter := &fakeExporter{}
	var got ExportURL
	if code := send(t, pool, exporter, http.MethodPost, mp4, "", &got); code != 200 {
		t.Fatal(code)
	}
	ask := exporter.asks[0]
	// The recording's range with lead and tail: 09:59:28 to 12:00:56, every 4 s.
	if ask.Dir != "camera/"+h2c+"/" || ask.Names[0] != "095928" || ask.Names[len(ask.Names)-1] != "120056" ||
		len(ask.Names) != 1823 || ask.Filename != "3DP-31B-598-2026-12-02-1000.mp4" || ask.RecordingID != done {
		t.Fatalf("%s %s %d %s", ask.Dir, ask.Filename, len(ask.Names), ask.RecordingID)
	}
	h := sha256.New()
	for _, name := range ask.Names {
		h.Write([]byte(ask.Dir + name + ".mp4"))
		h.Write([]byte{0})
	}
	if ask.ExportID != hex.EncodeToString(h.Sum(nil)) || got.URL != "https://s3/b/"+ask.ExportID+".mp4?sig" {
		t.Fatalf("%s %+v", ask.ExportID, got)
	}
	// A produced video is its frozen bounds: another set of segments, another export.
	if code := send(t, pool, exporter, http.MethodPost, listPath+"/"+done+"/video", `{"from":"2026-12-02T10:00:00Z","to":"2026-12-02T10:01:00Z"}`, nil); code != 200 {
		t.Fatal(code)
	}
	send(t, pool, exporter, http.MethodPost, mp4, "", &got)
	if len(exporter.asks[1].Names) != 15 || exporter.asks[1].ExportID == ask.ExportID {
		t.Fatalf("%+v", exporter.asks[1])
	}
	exporter.pending = true
	var building map[string]any
	if code := send(t, pool, exporter, http.MethodPost, mp4, "", &building); code != 202 || building["status"] != "building" {
		t.Fatalf("%d %v", code, building)
	}
}

func TestADownloadNeedsAnEndedRecordingWithFootage(t *testing.T) {
	pool := seed(t)
	exporter := &fakeExporter{}
	var problem map[string]any
	if code := send(t, pool, exporter, http.MethodPost, listPath+"/"+open+"/video.mp4", "", &problem); code != 409 || problem["reason"] != "recording_open" {
		t.Errorf("%d %v", code, problem)
	}
	if code := send(t, pool, exporter, http.MethodPost, listPath+"/"+done+"/video.mp4", "", &problem); code != 404 || problem["reason"] != "no_footage" {
		t.Errorf("%d %v", code, problem)
	}
	if code := send(t, pool, exporter, http.MethodPost, listPath+"/"+gone+"/video.mp4", "", &problem); code != 404 || problem["reason"] != "recording_not_found" {
		t.Errorf("%d %v", code, problem)
	}
	if len(exporter.asks) != 0 {
		t.Fatal(exporter.asks)
	}
}

func TestAFilenameIsSafe(t *testing.T) {
	at := time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)
	for name, want := range map[string]string{
		"3DP-31B-598":           "3DP-31B-598-2026-12-02-1000.mp4",
		`My "H2C" / ü`:          "My-H2C-2026-12-02-1000.mp4",
		"":                      "print-2026-12-02-1000.mp4",
		"---":                   "print-2026-12-02-1000.mp4",
		strings.Repeat("a", 90): strings.Repeat("a", 60) + "-2026-12-02-1000.mp4",
	} {
		if got := downloadName(name, at); got != want {
			t.Errorf("%q: %q", name, got)
		}
	}
}
