package mjpeg

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

var (
	// ErrBusy is a printer that already has Config.Viewers viewers.
	ErrBusy = errors.New("this printer's camera has as many MJPEG viewers as it serves")
	// ErrFull is a new printer while Config.Printers printers are transcoded.
	ErrFull = errors.New("as many printers are transcoded as the edge serves")
	// ErrClosed is a viewer after the server began to stop.
	ErrClosed = errors.New("the MJPEG server is stopping")
)

// Command is the transcoder's process for one printer: ffmpeg, which writes JPEGs to its
// stdout. Hub sets its Stdout, Stderr, Cancel and WaitDelay.
type Command func(ctx context.Context, printer string) *exec.Cmd

// Hub runs one transcoder per watched printer and hands its frames to the printer's
// viewers. A transcoder starts with its printer's first viewer and stops Timing.Linger
// after its last one leaves, or when the Hub closes; it is ended by its own process only.
type Hub struct {
	cfg     Config
	timing  Timing
	command Command
	log     *slog.Logger

	mu    sync.Mutex
	feeds map[string]*feed
	// running counts the transcoders whose process may still run: a feed that is
	// stopping counts until its process has exited, so Config.Printers bounds processes.
	running int
	closed  bool
	wg      sync.WaitGroup
}

// NewHub is a hub over cfg. command nil is ffmpeg as FFmpegCommand builds it.
func NewHub(cfg Config, timing Timing, command Command, log *slog.Logger) *Hub {
	if command == nil {
		command = FFmpegCommand(cfg)
	}
	if log == nil {
		log = slog.Default()
	}
	return &Hub{cfg: cfg, timing: timing, command: command, log: log, feeds: map[string]*feed{}}
}

// FFmpegArgs are ffmpeg's arguments for printer: the edge's RTSP path over TCP, every
// frame decoded on one thread, then Config.FPS frames a second scaled to Config.Width,
// written as JPEGs to stdout. The socket timeout ends a silent source.
func FFmpegArgs(cfg Config, printer string) []string {
	return append([]string{
		"-hide_banner", "-nostdin", "-nostats", "-loglevel", "error",
		"-threads", "1",
		"-rtsp_transport", "tcp",
		"-timeout", "10000000",
		"-i", cfg.source(printer),
	}, OutputArgs(cfg)...)
}

// OutputArgs are ffmpeg's arguments after its input: what it writes.
func OutputArgs(cfg Config) []string {
	return []string{
		"-an", "-sn", "-dn",
		"-vf", fmt.Sprintf("fps=%d,scale=%d:-2:flags=bilinear", cfg.FPS, cfg.Width),
		"-filter_threads", "1",
		"-threads", "1",
		"-pix_fmt", "yuvj420p",
		"-c:v", "mjpeg", "-q:v", "7",
		"-f", "image2pipe", "pipe:1",
	}
}

// FFmpegCommand runs cfg.FFmpeg with FFmpegArgs, with an empty environment.
func FFmpegCommand(cfg Config) Command {
	return func(ctx context.Context, printer string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, cfg.FFmpeg, FFmpegArgs(cfg, printer)...)
		cmd.Env = []string{}
		return cmd
	}
}

// Join adds a viewer of printer: its feed, the number of the feed's newest frame when the
// viewer was counted (0 for a feed Join starts), so its first frame is a newer one, and the
// release the viewer must call once.
func (h *Hub) Join(printer string) (*feed, uint64, func(), error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return nil, 0, nil, ErrClosed
	}
	if f := h.feeds[printer]; f != nil {
		if seq, ok := f.add(h.cfg.Viewers); ok {
			return f, seq, h.release(f), nil
		}
		if !f.over() {
			return nil, 0, nil, ErrBusy
		}
		// A feed that is stopping takes no viewer; a new one replaces it.
	}
	if h.running >= h.cfg.Printers {
		return nil, 0, nil, ErrFull
	}
	f := h.start(printer)
	if _, ok := f.add(h.cfg.Viewers); !ok {
		return nil, 0, nil, ErrBusy
	}
	// The new feed's first frame may already be out: the viewer waits from 0, so it gets it.
	return f, 0, h.release(f), nil
}

// release is the call a viewer of f makes once, when it goes.
func (h *Hub) release(f *feed) func() {
	var once sync.Once
	return func() { once.Do(func() { f.leave(h.timing.Linger) }) }
}

// Transcoding is how many transcoders run now, a stopping one included.
func (h *Hub) Transcoding() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.running
}

// Close refuses new viewers, stops every transcoder and waits for their processes, at most
// until ctx ends.
func (h *Hub) Close(ctx context.Context) error {
	h.mu.Lock()
	h.closed = true
	for _, f := range h.feeds {
		f.cancel()
	}
	h.mu.Unlock()
	done := make(chan struct{})
	go func() {
		h.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// start makes printer's feed and runs its transcoder; it replaces a feed of printer that
// is stopping. Called with h.mu held.
func (h *Hub) start(printer string) *feed {
	ctx, cancel := context.WithCancel(context.Background())
	f := &feed{printer: printer, ctx: ctx, cancel: cancel, next: make(chan struct{})}
	h.feeds[printer] = f
	h.running++
	h.wg.Add(1)
	go func() {
		defer h.wg.Done()
		err := h.run(f)
		f.finish(err)
		h.mu.Lock()
		h.running--
		if h.feeds[printer] == f {
			delete(h.feeds, printer)
		}
		h.mu.Unlock()
	}()
	return f
}

// run starts the transcoder again after it ends, while the feed is wanted, until
// Timing.Restarts starts in a row end with no frame.
func (h *Hub) run(f *feed) error {
	h.log.Info("mjpeg: transcoder starts", "printer", f.printer)
	defer h.log.Info("mjpeg: transcoder stopped", "printer", f.printer)
	failures := 0
	wait := h.timing.Backoff
	for {
		framed, err := h.attempt(f)
		if f.ctx.Err() != nil {
			return nil
		}
		if framed {
			failures, wait = 0, h.timing.Backoff
		}
		failures++
		h.log.Warn("mjpeg: transcoder ended; starting it again", "printer", f.printer,
			"error", err.Error(), "failures", failures)
		if failures > h.timing.Restarts {
			return err
		}
		select {
		case <-f.ctx.Done():
			return nil
		case <-time.After(wait):
		}
		wait = min(2*wait, h.timing.MaxBackoff)
	}
}

// attempt runs the transcoder once, until its output ends, it writes no frame for
// Timing.Stall, or the feed is stopped. It answers whether a frame came.
func (h *Hub) attempt(f *feed) (bool, error) {
	ctx, cancel := context.WithCancel(f.ctx)
	defer cancel()
	cmd := h.command(ctx, f.printer)
	stderr := &tail{limit: 2048}
	cmd.Stderr = stderr
	// SIGTERM to ffmpeg's own pid, then SIGKILL after Timing.Stop (os/exec closes the
	// pipes then too, so a read never outlives it).
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = h.timing.Stop
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return false, err
	}
	if err := cmd.Start(); err != nil {
		return false, fmt.Errorf("the transcoder did not start: %w", err)
	}
	stalled := false
	var stallMu sync.Mutex
	stall := time.AfterFunc(h.timing.Stall, func() {
		stallMu.Lock()
		stalled = true
		stallMu.Unlock()
		cancel()
	})
	framed := false
	frames := NewFrameReader(stdout)
	var readErr error
	for {
		frame, err := frames.Next()
		if err != nil {
			readErr = err
			break
		}
		stall.Reset(h.timing.Stall)
		framed = true
		f.publish(frame)
	}
	stall.Stop()
	if !errors.Is(readErr, io.EOF) {
		// A broken stream: stop the process before Wait, which closes its pipe.
		cancel()
	}
	waitErr := cmd.Wait()
	stallMu.Lock()
	defer stallMu.Unlock()
	switch {
	case stalled:
		return framed, fmt.Errorf("no frame for %s", h.timing.Stall)
	case errors.Is(readErr, ErrNotJPEG):
		return framed, readErr
	case waitErr != nil:
		return framed, fmt.Errorf("the transcoder: %w: %s", waitErr, redact(stderr.String(), h.cfg.ReadPass))
	case !errors.Is(readErr, io.EOF) && !isClosedPipe(readErr):
		return framed, fmt.Errorf("the transcoder's output: %w", readErr)
	default:
		return framed, errors.New("the transcoder's output ended")
	}
}

func isClosedPipe(err error) bool {
	return err != nil && strings.Contains(err.Error(), "file already closed")
}

// redact takes the read password out of ffmpeg's text, which names its input URL on an
// error, as it is and as a URL writes it.
func redact(text, secret string) string {
	if secret == "" {
		return text
	}
	for _, form := range []string{secret, url.QueryEscape(secret), url.PathEscape(secret),
		strings.TrimPrefix(url.UserPassword("u", secret).String(), "u:")} {
		if form != "" {
			text = strings.ReplaceAll(text, form, "***")
		}
	}
	return strconv.Quote(strings.TrimSpace(text))
}

// tail keeps the last limit bytes written to it.
type tail struct {
	mu    sync.Mutex
	limit int
	buf   []byte
}

func (t *tail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if over := len(t.buf) - t.limit; over > 0 {
		t.buf = t.buf[over:]
	}
	return len(p), nil
}

func (t *tail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(t.buf)
}

// feed is one printer's transcoder output: the newest frame, and its viewers.
type feed struct {
	printer string
	ctx     context.Context
	cancel  context.CancelFunc

	mu      sync.Mutex
	frame   []byte
	seq     uint64
	next    chan struct{}
	viewers int
	linger  *time.Timer
	ended   bool
	err     error
}

// add counts a viewer unless the feed has max already, or is stopping or has ended. It
// answers the number of the feed's newest frame, read under the same lock.
func (f *feed) add(max int) (uint64, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.ended || f.ctx.Err() != nil || f.viewers >= max {
		return 0, false
	}
	f.viewers++
	if f.linger != nil {
		f.linger.Stop()
		f.linger = nil
	}
	return f.seq, true
}

// leave counts a viewer out; the last one stops the transcoder after linger.
func (f *feed) leave(linger time.Duration) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.viewers--
	if f.viewers > 0 || f.ended {
		return
	}
	// The check and the stop are under one lock, so add sees either a viewer counted
	// before the stop or a stopped feed, never a viewer of a feed about to stop.
	var timer *time.Timer
	timer = time.AfterFunc(linger, func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.viewers == 0 && f.linger == timer {
			f.linger = nil
			f.cancel()
		}
	})
	f.linger = timer
}

func (f *feed) over() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.ended || f.ctx.Err() != nil
}

func (f *feed) publish(frame []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.frame, f.seq = frame, f.seq+1
	close(f.next)
	f.next = make(chan struct{})
}

func (f *feed) finish(err error) {
	f.cancel()
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ended, f.err = true, err
	close(f.next)
}

// after is the newest frame when it is newer than seq; else a channel closed at the next
// frame or the feed's end. A feed that has ended answers its error (ErrClosed when it was
// stopped).
func (f *feed) after(seq uint64) ([]byte, uint64, <-chan struct{}, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.seq > seq {
		return f.frame, f.seq, nil, nil
	}
	if f.ended {
		if f.err == nil {
			return nil, seq, nil, ErrClosed
		}
		return nil, seq, nil, f.err
	}
	return nil, seq, f.next, nil
}
