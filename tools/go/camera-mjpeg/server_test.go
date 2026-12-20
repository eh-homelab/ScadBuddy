package mjpeg

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"image/jpeg"
	"io"
	"log/slog"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const (
	printerA = "0b5c6e6c-2f7a-4a43-9e83-3f0a6f1d2a10"
	printerB = "7d1e2f3a-4b5c-4d6e-8f70-819293a4b5c6"
	printerC = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"
)

// The helper process: the test binary run again as a fake ffmpeg (TestMain). Its mode,
// from MJPEG_FAKE, is what it writes to stdout.
func TestMain(m *testing.M) {
	if mode := os.Getenv("MJPEG_FAKE"); mode != "" {
		fakeTranscoder(mode)
		return
	}
	os.Exit(m.Run())
}

func fakeTranscoder(mode string) {
	frame := encodeJPEG(32, 24, 7)
	switch mode {
	case "frames":
		for {
			if _, err := os.Stdout.Write(frame); err != nil {
				os.Exit(0)
			}
			time.Sleep(20 * time.Millisecond)
		}
	case "one-then-silent":
		_, _ = os.Stdout.Write(frame)
		time.Sleep(time.Hour)
	case "silent":
		time.Sleep(time.Hour)
	case "fail":
		fmt.Fprintln(os.Stderr, "rtsp://reader:s3cr%2Ft@127.0.0.1:8554/x: 401 Unauthorized s3cr/t")
		os.Exit(1)
	case "ignore-term":
		signal.Ignore(syscall.SIGTERM)
		for {
			_, _ = os.Stdout.Write(frame)
			time.Sleep(20 * time.Millisecond)
		}
	}
}

// fakes counts and keeps the fake transcoders a hub starts.
type fakes struct {
	mu    sync.Mutex
	mode  map[string]string
	cmds  []*exec.Cmd
	start map[string]int
}

func (f *fakes) command(ctx context.Context, printer string) *exec.Cmd {
	f.mu.Lock()
	defer f.mu.Unlock()
	mode := f.mode[printer]
	if mode == "" {
		mode = "frames"
	}
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^$")
	cmd.Env = []string{"MJPEG_FAKE=" + mode}
	f.cmds = append(f.cmds, cmd)
	f.start[printer]++
	return cmd
}

func (f *fakes) starts(printer string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.start[printer]
}

func (f *fakes) all() []*exec.Cmd {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]*exec.Cmd(nil), f.cmds...)
}

var testTiming = Timing{
	FirstFrame: 2 * time.Second,
	Stall:      500 * time.Millisecond,
	Idle:       3 * time.Second,
	Linger:     100 * time.Millisecond,
	Lifetime:   time.Minute,
	Write:      2 * time.Second,
	Restarts:   2,
	Backoff:    20 * time.Millisecond,
	MaxBackoff: 50 * time.Millisecond,
	Stop:       500 * time.Millisecond,
}

func testConfig() Config {
	return Config{ReadUser: "reader", ReadPass: "s3cr/t", RTSP: &url.URL{Scheme: "rtsp", Host: "127.0.0.1:8554"},
		FFmpeg: "ffmpeg", FPS: 4, Width: 640, Viewers: 2, Printers: 2}
}

type rig struct {
	t      *testing.T
	fakes  *fakes
	hub    *Hub
	server *httptest.Server
}

func newRig(t *testing.T, timing Timing, modes map[string]string) *rig {
	t.Helper()
	f := &fakes{mode: modes, start: map[string]int{}}
	cfg := testConfig()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	hub := NewHub(cfg, timing, f.command, log)
	s := &Server{Hub: hub, Config: cfg, Timing: timing, Log: log}
	server := httptest.NewServer(s.Handler())
	t.Cleanup(func() {
		server.CloseClientConnections()
		server.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := hub.Close(ctx); err != nil {
			t.Errorf("the hub did not close: %v", err)
		}
	})
	return &rig{t: t, fakes: f, hub: hub, server: server}
}

func (r *rig) get(ctx context.Context, printer, user, pass string) *http.Response {
	r.t.Helper()
	req, _ := http.NewRequestWithContext(ctx, "GET", r.server.URL+"/"+printer+"/mjpeg", nil)
	if user != "" {
		req.SetBasicAuth(user, pass)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		r.t.Fatal(err)
	}
	return res
}

// frames reads n parts of a stream and checks each is a JPEG.
func frames(t *testing.T, res *http.Response, n int) {
	t.Helper()
	media, params, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if err != nil || media != "multipart/x-mixed-replace" {
		t.Fatalf("content type %q", res.Header.Get("Content-Type"))
	}
	parts := multipart.NewReader(res.Body, params["boundary"])
	for i := range n {
		part, err := parts.NextPart()
		if err != nil {
			t.Fatalf("part %d: %v", i, err)
		}
		body, _ := io.ReadAll(part)
		if part.Header.Get("Content-Type") != "image/jpeg" || part.Header.Get("Content-Length") != strconv.Itoa(len(body)) {
			t.Fatalf("part %d headers %v, %d bytes", i, part.Header, len(body))
		}
		if _, err := jpeg.DecodeConfig(bytes.NewReader(body)); err != nil {
			t.Fatalf("part %d is no JPEG: %v", i, err)
		}
	}
}

func eventually(t *testing.T, what string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatalf("waited 5 s for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func exited(cmd *exec.Cmd) bool {
	// Wait has returned once ProcessState is set; the process is then gone.
	return cmd.ProcessState != nil
}

func TestViewersOfOnePrinterShareOneTranscoder(t *testing.T) {
	r := newRig(t, testTiming, nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	one := r.get(ctx, printerA, "reader", "s3cr/t")
	two := r.get(ctx, printerA, "reader", "s3cr/t")
	for _, res := range []*http.Response{one, two} {
		if res.StatusCode != http.StatusOK {
			t.Fatalf("status %d", res.StatusCode)
		}
		if res.Header.Get("Cache-Control") != "no-store" || res.Header.Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("headers %v", res.Header)
		}
		frames(t, res, 3)
	}
	if got := r.fakes.starts(printerA); got != 1 {
		t.Fatalf("%d transcoders started for one printer, want 1", got)
	}
}

func TestTheLastViewerLeavingStopsTheTranscoder(t *testing.T) {
	r := newRig(t, testTiming, nil)
	ctx, cancel := context.WithCancel(context.Background())
	res := r.get(ctx, printerA, "reader", "s3cr/t")
	frames(t, res, 2)
	cmd := r.fakes.all()[0]
	cancel()
	res.Body.Close()
	eventually(t, "the transcoder to stop", func() bool { return r.hub.Transcoding() == 0 })
	eventually(t, "its process to exit", func() bool { return exited(cmd) })
	// A new viewer starts a new one.
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	frames(t, r.get(ctx2, printerA, "reader", "s3cr/t"), 1)
	if got := r.fakes.starts(printerA); got != 2 {
		t.Fatalf("%d starts, want 2", got)
	}
}

func TestAViewerBackWithinTheLingerKeepsTheTranscoder(t *testing.T) {
	timing := testTiming
	timing.Linger = 2 * time.Second
	r := newRig(t, timing, nil)
	ctx, cancel := context.WithCancel(context.Background())
	res := r.get(ctx, printerA, "reader", "s3cr/t")
	frames(t, res, 1)
	cancel()
	res.Body.Close()
	time.Sleep(100 * time.Millisecond)
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	frames(t, r.get(ctx2, printerA, "reader", "s3cr/t"), 1)
	if got := r.fakes.starts(printerA); got != 1 {
		t.Fatalf("%d starts, want 1", got)
	}
}

func TestTheServerBoundsViewersAndPrinters(t *testing.T) {
	r := newRig(t, testTiming, nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	for range 2 {
		res := r.get(ctx, printerA, "reader", "s3cr/t")
		frames(t, res, 1)
	}
	busy := r.get(ctx, printerA, "reader", "s3cr/t")
	if busy.StatusCode != http.StatusTooManyRequests || busy.Header.Get("Retry-After") == "" {
		t.Fatalf("a third viewer: %d %v", busy.StatusCode, busy.Header)
	}
	frames(t, r.get(ctx, printerB, "reader", "s3cr/t"), 1)
	full := r.get(ctx, printerC, "reader", "s3cr/t")
	if full.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("a third printer: %d", full.StatusCode)
	}
}

func TestTheServerRefusesWithoutTheReadUser(t *testing.T) {
	r := newRig(t, testTiming, nil)
	ctx := context.Background()
	for _, cred := range [][2]string{{"", ""}, {"reader", "wrong"}, {"other", "s3cr/t"}} {
		if res := r.get(ctx, printerA, cred[0], cred[1]); res.StatusCode != http.StatusUnauthorized {
			t.Errorf("%v: %d", cred, res.StatusCode)
		}
	}
	for _, path := range []string{"not-a-uuid", strings.ToUpper(printerA), "../" + printerA} {
		if res := r.get(ctx, url.PathEscape(path), "reader", "s3cr/t"); res.StatusCode != http.StatusNotFound {
			t.Errorf("%q: %d", path, res.StatusCode)
		}
	}
	if got := r.fakes.starts(printerA); got != 0 {
		t.Fatalf("a refused request started %d transcoders", got)
	}
}

func TestNoFirstFrameIsA504(t *testing.T) {
	timing := testTiming
	timing.FirstFrame = 300 * time.Millisecond
	timing.Stall = time.Minute
	r := newRig(t, timing, map[string]string{printerA: "silent"})
	res := r.get(context.Background(), printerA, "reader", "s3cr/t")
	if res.StatusCode != http.StatusGatewayTimeout {
		t.Fatalf("status %d", res.StatusCode)
	}
	eventually(t, "the silent transcoder to stop", func() bool { return r.hub.Transcoding() == 0 })
}

func TestASilentTranscoderIsRestarted(t *testing.T) {
	r := newRig(t, testTiming, map[string]string{printerA: "one-then-silent"})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	res := r.get(ctx, printerA, "reader", "s3cr/t")
	frames(t, res, 2)
	if got := r.fakes.starts(printerA); got < 2 {
		t.Fatalf("%d starts, want a restart after the stall", got)
	}
	first := r.fakes.all()[0]
	eventually(t, "the stalled process to exit", func() bool { return exited(first) })
}

func TestAFailingTranscoderEndsWithA502(t *testing.T) {
	r := newRig(t, testTiming, map[string]string{printerA: "fail"})
	res := r.get(context.Background(), printerA, "reader", "s3cr/t")
	if res.StatusCode != http.StatusBadGateway {
		t.Fatalf("status %d", res.StatusCode)
	}
	if got := r.fakes.starts(printerA); got != testTiming.Restarts+1 {
		t.Fatalf("%d starts, want %d", got, testTiming.Restarts+1)
	}
}

func TestCloseStopsEveryTranscoder(t *testing.T) {
	r := newRig(t, testTiming, map[string]string{printerB: "ignore-term"})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	resA := r.get(ctx, printerA, "reader", "s3cr/t")
	frames(t, resA, 1)
	frames(t, r.get(ctx, printerB, "reader", "s3cr/t"), 1)
	stop, cancelStop := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelStop()
	if err := r.hub.Close(stop); err != nil {
		t.Fatal(err)
	}
	for _, cmd := range r.fakes.all() {
		if !exited(cmd) {
			t.Fatalf("pid %d still runs", cmd.Process.Pid)
		}
	}
	// The stream ends with its transcoder.
	if _, err := io.Copy(io.Discard, bufio.NewReader(resA.Body)); err != nil && !errors.Is(err, context.Canceled) {
		t.Logf("stream ended: %v", err)
	}
	if res := r.get(ctx, printerC, "reader", "s3cr/t"); res.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("a viewer after Close: %d", res.StatusCode)
	}
}

func TestRedactTakesOutThePassword(t *testing.T) {
	got := redact("rtsp://reader:s3cr%2Ft@127.0.0.1:8554/x: 401 s3cr/t", "s3cr/t")
	if strings.Contains(got, "s3cr") {
		t.Fatalf("redacted: %s", got)
	}
}

func TestLoadChecksItsBounds(t *testing.T) {
	env := map[string]string{
		"SCADBUDDY_CAMERA_EDGE_READ_USER": "reader",
		"SCADBUDDY_CAMERA_EDGE_READ_PASS": "pass",
	}
	lookup := func(k string) (string, bool) { v, ok := env[k]; return v, ok }
	cfg, err := Load(lookup)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.FPS != 4 || cfg.Width != 640 || cfg.Listen != ":8890" || cfg.source(printerA) !=
		"rtsp://reader:pass@127.0.0.1:8554/"+printerA {
		t.Fatalf("defaults %+v %s", cfg, cfg.source(printerA))
	}
	for k, v := range map[string]string{
		"SCADBUDDY_MJPEG_FPS": "30", "SCADBUDDY_MJPEG_WIDTH": "1920",
		"SCADBUDDY_MJPEG_RTSP_URL": "rtsp://u:p@127.0.0.1:8554", "SCADBUDDY_CAMERA_EDGE_READ_PASS": "",
	} {
		old, had := env[k]
		env[k] = v
		if _, err := Load(lookup); err == nil {
			t.Errorf("%s=%q started", k, v)
		}
		if had {
			env[k] = old
		} else {
			delete(env, k)
		}
	}
}

// A feed whose linger has stopped it takes no viewer: Join starts a new feed rather than
// add a viewer that would get the stopping feed's end.
func TestAStoppingFeedTakesNoViewer(t *testing.T) {
	r := newRig(t, testTiming, map[string]string{printerA: "ignore-term"})
	f, _, release, err := r.hub.Join(printerA)
	if err != nil {
		t.Fatal(err)
	}
	eventually(t, "the feed's first frame", func() bool { f.mu.Lock(); defer f.mu.Unlock(); return f.seq > 0 })
	release()
	eventually(t, "the linger to stop the feed", func() bool { return f.ctx.Err() != nil })
	if _, ok := f.add(testConfig().Viewers); ok {
		t.Fatal("a stopping feed took a viewer")
	}
	next, since, release2, err := r.hub.Join(printerA)
	if err != nil {
		t.Fatalf("a viewer after the linger: %v", err)
	}
	defer release2()
	if next == f {
		t.Fatal("Join handed out the stopping feed")
	}
	// The stopping feed had frames; the new feed's viewer must wait from 0, not from them.
	if since != 0 {
		t.Fatalf("the new feed's viewer waits from frame %d, not 0", since)
	}
}

// A transcoder that is still stopping counts against Config.Printers until its process
// has exited.
func TestAStoppingTranscoderCountsAgainstThePrinters(t *testing.T) {
	timing := testTiming
	timing.Stop = 2 * time.Second
	r := newRig(t, timing, map[string]string{printerA: "ignore-term"})
	f, _, release, err := r.hub.Join(printerA)
	if err != nil {
		t.Fatal(err)
	}
	release()
	eventually(t, "the linger to stop the feed", func() bool { return f.ctx.Err() != nil })
	_, _, releaseA, err := r.hub.Join(printerA)
	if err != nil {
		t.Fatalf("printer A again: %v", err)
	}
	defer releaseA()
	if _, _, _, err := r.hub.Join(printerB); !errors.Is(err, ErrFull) {
		t.Fatalf("printer B while A's old transcoder stops: %v, want ErrFull", err)
	}
	// The old transcoder leaves the count only once its process has exited.
	eventually(t, "the old transcoder to end", func() bool { return r.hub.Transcoding() == 1 })
	eventually(t, "printer B to be taken", func() bool {
		_, _, releaseB, err := r.hub.Join(printerB)
		if err == nil {
			releaseB()
		}
		return err == nil
	})
}

// A viewer that comes after the feed's last frame waits for a new one: a stalled feed
// answers 504, not its old frame.
func TestALaterViewerGetsNoOldFrame(t *testing.T) {
	timing := testTiming
	timing.FirstFrame = 300 * time.Millisecond
	timing.Stall = 5 * time.Second
	r := newRig(t, timing, map[string]string{printerA: "one-then-silent"})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	frames(t, r.get(ctx, printerA, "reader", "s3cr/t"), 1)
	late := r.get(ctx, printerA, "reader", "s3cr/t")
	defer late.Body.Close()
	if late.StatusCode != http.StatusGatewayTimeout {
		t.Fatalf("a later viewer of a stalled feed: %d, want 504", late.StatusCode)
	}
}
