package mjpeg

import (
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Config is what the server reads from its environment (docs/features/printer-cameras.md, "MJPEG").
type Config struct {
	// Listen is the address the server listens on.
	Listen string
	// ReadUser and ReadPass are the edge read user: a request must name them (HTTP Basic),
	// and the transcoder reads MediaMTX's RTSP with them.
	ReadUser, ReadPass string
	// RTSP is the edge MediaMTX's RTSP listener; a printer's path is under it.
	RTSP *url.URL
	// FFmpeg is the ffmpeg binary.
	FFmpeg string
	// FPS is the frames a second the transcoder writes.
	FPS int
	// Width is the frames' width in pixels; the height keeps the camera's aspect.
	Width int
	// Viewers is the most viewers of one printer at once.
	Viewers int
	// Printers is the most printers transcoded at once.
	Printers int
}

// Bounds of the settings, so a wrong value cannot turn the transcoder into a CPU or
// bandwidth sink (#10736: a reduced rate and size for LTE).
const (
	minFPS, maxFPS           = 1, 5
	minWidth, maxWidth       = 160, 1280
	minViewers, maxViewers   = 1, 64
	minPrinters, maxPrinters = 1, 32
)

// Timing is how long each step may take. Each value is a bound on one resource; Defaults
// says why it is what it is.
type Timing struct {
	// FirstFrame is how long a viewer waits for the first frame before the answer is 504:
	// MediaMTX's on-demand pull from the relay may take its 10 s
	// (sourceOnDemandStartTimeout), then ffmpeg waits for a key frame.
	FirstFrame time.Duration
	// Stall is how long the transcoder may write no frame before it is restarted.
	Stall time.Duration
	// Idle is how long a viewer may get no new frame before its answer ends. It is longer
	// than Stall, so a restart of the transcoder does not end its viewers.
	Idle time.Duration
	// Linger is how long a transcoder runs on after its last viewer leaves, so a page that
	// opens the stream again at once (the player's renewal, a reload) reuses it.
	Linger time.Duration
	// Lifetime is the longest one answer streams; the player opens a new one before it.
	Lifetime time.Duration
	// Write is how long one frame's write to a viewer may take.
	Write time.Duration
	// Restarts is how many transcoder starts in a row may fail before its viewers are told.
	Restarts int
	// Backoff is the wait before the first restart; it doubles up to MaxBackoff.
	Backoff, MaxBackoff time.Duration
	// Stop is how long ffmpeg has to exit after SIGTERM before it is killed.
	Stop time.Duration
}

// Defaults are the production timings.
var Defaults = Timing{
	FirstFrame: 20 * time.Second,
	Stall:      15 * time.Second,
	Idle:       30 * time.Second,
	Linger:     5 * time.Second,
	Lifetime:   15 * time.Minute,
	Write:      10 * time.Second,
	Restarts:   5,
	Backoff:    time.Second,
	MaxBackoff: 8 * time.Second,
	Stop:       3 * time.Second,
}

// Load is the Config from env (os.LookupEnv). A missing read user or a value out of its
// bounds is an error, so a wrong deployment stops at start.
func Load(env func(string) (string, bool)) (Config, error) {
	get := func(name, fallback string) string {
		if v, ok := env(name); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
		return fallback
	}
	var errs []error
	number := func(name string, fallback, low, high int) int {
		raw := get(name, strconv.Itoa(fallback))
		n, err := strconv.Atoi(raw)
		if err != nil || n < low || n > high {
			errs = append(errs, fmt.Errorf("%s must be a whole number from %d to %d, not %q", name, low, high, raw))
			return fallback
		}
		return n
	}
	c := Config{
		Listen:   get("SCADBUDDY_MJPEG_LISTEN", ":8890"),
		ReadUser: get("SCADBUDDY_CAMERA_EDGE_READ_USER", ""),
		FFmpeg:   get("SCADBUDDY_MJPEG_FFMPEG", "ffmpeg"),
		FPS:      number("SCADBUDDY_MJPEG_FPS", 4, minFPS, maxFPS),
		Width:    number("SCADBUDDY_MJPEG_WIDTH", 640, minWidth, maxWidth),
		Viewers:  number("SCADBUDDY_MJPEG_VIEWERS_PER_PRINTER", 8, minViewers, maxViewers),
		Printers: number("SCADBUDDY_MJPEG_PRINTERS", 4, minPrinters, maxPrinters),
	}
	// The password as it is: a space in it is part of it.
	if v, ok := env("SCADBUDDY_CAMERA_EDGE_READ_PASS"); ok {
		c.ReadPass = v
	}
	if c.ReadUser == "" || c.ReadPass == "" {
		errs = append(errs, errors.New("SCADBUDDY_CAMERA_EDGE_READ_USER and SCADBUDDY_CAMERA_EDGE_READ_PASS must be set"))
	}
	raw := get("SCADBUDDY_MJPEG_RTSP_URL", "rtsp://127.0.0.1:8554")
	rtsp, err := url.Parse(raw)
	if err != nil || rtsp.Scheme != "rtsp" || rtsp.Host == "" || rtsp.User != nil ||
		(rtsp.Path != "" && rtsp.Path != "/") || rtsp.RawQuery != "" {
		errs = append(errs, fmt.Errorf("SCADBUDDY_MJPEG_RTSP_URL must be an rtsp:// URL with no user, path or query, not %q", raw))
	} else {
		rtsp.Path = ""
		c.RTSP = rtsp
	}
	return c, errors.Join(errs...)
}

// source is the printer's path on the edge's RTSP listener, with the read user.
// The password is in ffmpeg's argv, as ffmpeg takes an RTSP password only in the URL. Only
// the processes of the MJPEG container can read /proc/<pid>/cmdline: the edge pod does not
// share its process namespace (eh-homelab/clusters applications/scadbuddy-camera/camera-edge.yaml).
func (c Config) source(printer string) string {
	u := *c.RTSP
	u.User = url.UserPassword(c.ReadUser, c.ReadPass)
	u.Path = "/" + printer
	return u.String()
}
