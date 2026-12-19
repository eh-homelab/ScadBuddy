package mjpeg

import (
	"bytes"
	"context"
	"image/jpeg"
	"io"
	"log/slog"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"testing"
	"time"
)

// TestRealFFmpegWritesScaledFrames runs ffmpeg with the production output arguments over
// a generated 1280x720 source at 15 fps, and checks the stream's frames: JPEGs Width wide,
// at about FPS a second.
func TestRealFFmpegWritesScaledFrames(t *testing.T) {
	bin, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("no ffmpeg on PATH")
	}
	cfg := testConfig()
	cfg.FFmpeg, cfg.FPS, cfg.Width = bin, 4, 320
	command := func(ctx context.Context, _ string) *exec.Cmd {
		args := append([]string{"-hide_banner", "-nostdin", "-loglevel", "error", "-re",
			"-f", "lavfi", "-i", "testsrc=size=1280x720:rate=15"}, OutputArgs(cfg)...)
		return exec.CommandContext(ctx, bin, args...)
	}
	timing := testTiming
	timing.FirstFrame, timing.Stall, timing.Idle = 10*time.Second, 10*time.Second, 10*time.Second
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	hub := NewHub(cfg, timing, command, log)
	server := httptest.NewServer((&Server{Hub: hub, Config: cfg, Timing: timing, Log: log}).Handler())
	defer server.Close()
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := hub.Close(ctx); err != nil {
			t.Error(err)
		}
	}()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", server.URL+"/"+printerA+"/mjpeg", nil)
	req.SetBasicAuth(cfg.ReadUser, cfg.ReadPass)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	_, params, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("%d %q", res.StatusCode, res.Header.Get("Content-Type"))
	}
	parts := multipart.NewReader(res.Body, params["boundary"])
	var first time.Time
	const n = 9
	for i := range n {
		part, err := parts.NextPart()
		if err != nil {
			t.Fatalf("part %d: %v", i, err)
		}
		body, _ := io.ReadAll(part)
		img, err := jpeg.DecodeConfig(bytes.NewReader(body))
		if err != nil {
			t.Fatalf("part %d: %v", i, err)
		}
		if img.Width != 320 || img.Height != 180 {
			t.Fatalf("part %d is %dx%d, want 320x180", i, img.Width, img.Height)
		}
		if i == 0 {
			first = time.Now()
		}
	}
	// n-1 frames at 4 a second take 2 s; at the source's 15 they would take about 0.5 s.
	if took := time.Since(first); took < 1500*time.Millisecond {
		t.Fatalf("%d frames came in %s: more than %d a second", n-1, took, cfg.FPS)
	}
}
