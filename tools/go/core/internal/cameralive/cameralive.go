// Package cameralive is area camera-live-mjpeg (#10736): a printer's live camera as MJPEG,
// for a browser that plays no <video> (the Tesla browser while the car is in Drive). One
// route:
//
//	GET /api/v1/camera/live/{printer_id}/mjpeg
//
// It forwards the request to the printer's live edge pod, whose MJPEG server
// (tools/go/camera-mjpeg) answers multipart/x-mixed-replace JPEG frames, and streams the
// answer back. It runs as the WHEP and LL-HLS proxy in backend/scadbuddy/api/camera.py does:
// the session cookie (a scriptless GET: an <img> sends no header), 404 camera-not-recorded
// unless the printer is recorded (a yes kept for RecordedKept), the edge pods in rendezvous
// order with the next one only on a failed connect, the edge read user's password, and no
// header of the browser's passed on. Python has no handler for this route: without the area
// it answers 404, and the player shows the camera as unavailable.
package cameralive

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
)

const (
	// Area is the area's name in SCADBUDDY_CORE_AREAS.
	Area     = "camera-live-mjpeg"
	template = "/camera/live/{printer_id}/mjpeg"
	// RecordedKept is how long a "recorded" answer is kept, as api/camera.py
	// RECORDED_KEPT_S: recording turned off ends new live access within it.
	RecordedKept = 10 * time.Second
	// ConnectTimeout is how long a connect to one edge pod may take before the next one
	// is tried, as api/camera.py's connect timeout.
	ConnectTimeout = 2 * time.Second
	// FirstByteTimeout is how long the edge may take to answer: its MJPEG server waits up
	// to 20 s for the first frame (camera-mjpeg Defaults.FirstFrame), then answers.
	FirstByteTimeout = 30 * time.Second
	// IdleTimeout ends a stream that gets no bytes from the edge for this long; the edge
	// ends its own stream after 30 s with no frame (camera-mjpeg Defaults.Idle).
	IdleTimeout = 45 * time.Second
	// problems is the problem types' prefix, as api/camera.py PROBLEMS.
	problems = "https://scadbuddy.dev/problems/"
)

// Settings name the edge pods' MJPEG servers and the read user they take.
type Settings struct {
	// Edges are the edge pods' MJPEG base URLs, one per pod, in the pods' order (the same
	// order as SCADBUDDY_CAMERA_EDGE_WHEP_URL and _HLS_URL).
	Edges []*url.URL
	// User and Pass are the edge read user.
	User, Pass string
}

// FromEnv reads SCADBUDDY_CAMERA_EDGE_MJPEG_URL (a comma list) and
// SCADBUDDY_CAMERA_EDGE_READ_USER and _PASS. A URL that is not http(s) with a host and no
// user, query or fragment is left out, so a bad one cannot send the password elsewhere.
func FromEnv(getenv func(string) string) Settings {
	var s Settings
	for _, raw := range strings.Split(getenv("SCADBUDDY_CAMERA_EDGE_MJPEG_URL"), ",") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		u, err := url.Parse(strings.TrimRight(raw, "/"))
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" ||
			u.User != nil || u.RawQuery != "" || u.Fragment != "" {
			slog.Warn("cameralive: an edge MJPEG URL is not an http(s) base URL; it is left out")
			continue
		}
		s.Edges = append(s.Edges, u)
	}
	s.User = strings.TrimSpace(getenv("SCADBUDDY_CAMERA_EDGE_READ_USER"))
	s.Pass = getenv("SCADBUDDY_CAMERA_EDGE_READ_PASS")
	return s
}

// Recorded answers whether the printer (a canonical uuid) qualifies for recording.
type Recorded func(ctx context.Context, printer string) (bool, error)

// Live serves the route.
type Live struct {
	Settings Settings
	Recorded Recorded
	// Client makes the edge requests; nil is one with ConnectTimeout and FirstByteTimeout.
	Client *http.Client
	// Idle is IdleTimeout unless a test sets it.
	Idle time.Duration
	now  func() time.Time

	mu   sync.Mutex
	kept map[string]time.Time
}

// PublicAreas is the area's route, for core's router, over core's own environment.
func PublicAreas(pool *pgxpool.Pool, _ *seal.Keys) map[string][]auth.Public {
	live := &Live{Settings: FromEnv(os.Getenv), Recorded: StoreRecorded(pool)}
	return map[string][]auth.Public{Area: {{
		Pattern: "GET /api/v1" + template,
		Route:   auth.Route{Class: "api", Template: template, Scriptless: true},
		Handler: live,
	}}}
}

// StoreRecorded is Recorded over the printers' rows, as CameraStore._sources
// (backend/scadbuddy/camera/store.py) decides it: a physical printer with recording on, a LAN
// link with its access code and pinned certificate, and a report whose ipcam.rtsp_url is an
// rtsps:// URL with a port from 1 to 65535 (322 when it names none).
func StoreRecorded(pool *pgxpool.Pool) Recorded {
	return func(ctx context.Context, printer string) (bool, error) {
		rows, err := pool.Query(ctx, `SELECT r.report->'ipcam'->>'rtsp_url' FROM printers p
			JOIN printer_reports r ON r.printer_id = p.id
			WHERE p.kind = 'physical' AND p.camera_recording AND p.lan_host IS NOT NULL
			AND p.access_code_sealed IS NOT NULL AND p.lan_cert_sha256 IS NOT NULL
			AND p.id = $1::uuid`, printer)
		if err != nil {
			return false, err
		}
		defer rows.Close()
		for rows.Next() {
			var raw *string
			if err := rows.Scan(&raw); err != nil {
				return false, err
			}
			if raw != nil && cameraURL(*raw) {
				return true, nil
			}
		}
		return false, rows.Err()
	}
}

// cameraURL is models.py rtsp_url and the port check of CameraStore._sources.
func cameraURL(raw string) bool {
	if !strings.HasPrefix(raw, "rtsps://") {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	port := u.Port()
	if port == "" {
		return true
	}
	n, err := strconv.Atoi(port)
	return err == nil && n >= 1 && n <= 65535
}

// PrinterUUID is printer_id as Python's str(uuid.UUID(printer_id)) writes it (lower case,
// hyphenated), or "" when it is no uuid: it takes the forms uuid.UUID takes, an "urn:uuid:"
// prefix, braces and hyphens anywhere, but only hex digits besides.
func PrinterUUID(id string) string {
	s := strings.ReplaceAll(strings.ReplaceAll(id, "urn:", ""), "uuid:", "")
	s = strings.ReplaceAll(strings.Trim(s, "{}"), "-", "")
	if len(s) != 32 {
		return ""
	}
	if _, err := hex.DecodeString(s); err != nil {
		return ""
	}
	s = strings.ToLower(s)
	return s[:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:]
}

// EdgeOrder is the edge pods in the order they serve printer, as api/camera.py edge_order:
// the highest sha256 of the printer and the index first.
func EdgeOrder(printer string, count int) []int {
	type ranked struct {
		index  int
		digest [32]byte
	}
	order := make([]ranked, count)
	for i := range count {
		order[i] = ranked{i, sha256.Sum256(fmt.Appendf(nil, "%s\n%d", printer, i))}
	}
	slices.SortStableFunc(order, func(a, b ranked) int {
		return -strings.Compare(string(a.digest[:]), string(b.digest[:]))
	})
	out := make([]int, count)
	for i, r := range order {
		out[i] = r.index
	}
	return out
}

func problem(status int, detail, kind string) *httpx.Problem {
	p := &httpx.Problem{Status: status, Detail: detail, Type: problems + kind}
	p.Headers = map[string]string{"Cache-Control": "no-store"}
	return p
}

// recorded answers the canonical uuid, or a 404 problem.
func (l *Live) recorded(ctx context.Context, id string) (string, *httpx.Problem) {
	printer := PrinterUUID(id)
	if printer == "" {
		return "", problem(http.StatusNotFound, "no recorded printer "+id, "camera-not-recorded")
	}
	now := time.Now
	if l.now != nil {
		now = l.now
	}
	l.mu.Lock()
	until, ok := l.kept[printer]
	l.mu.Unlock()
	if ok && now().Before(until) {
		return printer, nil
	}
	yes, err := l.Recorded(ctx, printer)
	if err != nil {
		slog.ErrorContext(ctx, "cameralive: the recorded check failed", "printer_id", printer, "error", err.Error())
		return "", &httpx.Problem{Status: http.StatusInternalServerError, Detail: "the camera check failed"}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.kept == nil {
		l.kept = map[string]time.Time{}
	}
	if !yes {
		delete(l.kept, printer)
		return "", problem(http.StatusNotFound, "printer "+id+" is not recorded", "camera-not-recorded")
	}
	l.kept[printer] = now().Add(RecordedKept)
	return printer, nil
}

func (l *Live) client() *http.Client {
	if l.Client != nil {
		return l.Client
	}
	return defaultClient
}

var defaultClient = &http.Client{
	Transport: &http.Transport{
		Proxy:                 nil,
		DialContext:           (&net.Dialer{Timeout: ConnectTimeout}).DialContext,
		ResponseHeaderTimeout: FirstByteTimeout,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       90 * time.Second,
		DisableCompression:    true,
	},
	// A redirect from the edge is not followed: it would carry the password elsewhere.
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// ServeHTTP is GET /api/v1/camera/live/{printer_id}/mjpeg.
func (l *Live) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	s := l.Settings
	if len(s.Edges) == 0 || s.User == "" || s.Pass == "" {
		httpx.WriteProblem(w, r, problem(http.StatusServiceUnavailable, "No live camera edge is set up.", "camera-edge-unset"))
		return
	}
	printer, p := l.recorded(ctx, r.PathValue("printer_id"))
	if p != nil {
		httpx.WriteProblem(w, r, p)
		return
	}
	// The stream outlives the request's own deadline; its end is the browser's leave, the
	// edge's end or IdleTimeout with no bytes.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var res *http.Response
	for _, index := range EdgeOrder(printer, len(s.Edges)) {
		target := s.Edges[index].JoinPath(printer, "mjpeg")
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
		if err != nil {
			httpx.WriteProblem(w, r, problem(http.StatusBadGateway, "The live camera edge did not answer.", "camera-edge-unreachable"))
			return
		}
		req.SetBasicAuth(s.User, s.Pass)
		res, err = l.client().Do(req)
		if err == nil {
			break
		}
		if ctx.Err() != nil {
			return
		}
		// The error's kind only: its text names the edge's URL.
		if notConnected(err) {
			slog.InfoContext(ctx, "a live camera edge did not connect; trying the printer's next one",
				"printer_id", printer, "edge", index)
			continue
		}
		slog.WarnContext(ctx, "the live camera edge did not answer", "printer_id", printer, "edge", index)
		httpx.WriteProblem(w, r, problem(http.StatusBadGateway, "The live camera edge did not answer.", "camera-edge-unreachable"))
		return
	}
	if res == nil {
		slog.WarnContext(ctx, "no live camera edge connected", "printer_id", printer)
		httpx.WriteProblem(w, r, problem(http.StatusBadGateway, "The live camera edge did not answer.", "camera-edge-unreachable"))
		return
	}
	defer res.Body.Close()
	if p := edgeProblem(ctx, printer, res); p != nil {
		httpx.WriteProblem(w, r, p)
		return
	}
	h := w.Header()
	h.Set("Content-Type", res.Header.Get("Content-Type"))
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	telemetry.Streaming(ctx)
	l.copy(ctx, cancel, w, res.Body)
}

// edgeProblem is the browser's problem for an edge answer that is not a stream, or nil.
func edgeProblem(ctx context.Context, printer string, res *http.Response) *httpx.Problem {
	switch res.StatusCode {
	case http.StatusOK:
		if !mjpegType(res.Header.Get("Content-Type")) {
			slog.WarnContext(ctx, "the live camera edge answered no MJPEG stream", "printer_id", printer)
			return problem(http.StatusBadGateway, "The live camera edge answered no stream.", "camera-edge-refused")
		}
		return nil
	case http.StatusUnauthorized, http.StatusForbidden:
		slog.WarnContext(ctx, "the live camera edge refused the API's read user", "printer_id", printer, "status", res.StatusCode)
		return problem(http.StatusBadGateway, "The live camera edge refused the API.", "camera-edge-refused")
	case http.StatusTooManyRequests:
		p := problem(http.StatusTooManyRequests, "This printer's camera has as many MJPEG viewers as it serves.", "camera-live-busy")
		p.Headers["Retry-After"] = "5"
		return p
	case http.StatusServiceUnavailable:
		p := problem(http.StatusServiceUnavailable, "The live camera edge serves as many cameras as it can.", "camera-live-busy")
		p.Headers["Retry-After"] = "5"
		return p
	case http.StatusGatewayTimeout:
		return problem(http.StatusGatewayTimeout, "No frame came from the camera.", "camera-live-no-frame")
	default:
		slog.WarnContext(ctx, "the live camera edge failed", "printer_id", printer, "status", res.StatusCode)
		return problem(http.StatusBadGateway, "The live camera edge failed.", "camera-edge-unreachable")
	}
}

// mjpegType is a multipart/x-mixed-replace type with a boundary, the only one passed on.
func mjpegType(value string) bool {
	media, params, err := mime.ParseMediaType(value)
	return err == nil && media == "multipart/x-mixed-replace" && params["boundary"] != ""
}

// copy streams body to w, flushing each read, until either side ends or no byte comes for
// the idle time.
func (l *Live) copy(ctx context.Context, cancel context.CancelFunc, w http.ResponseWriter, body io.Reader) {
	idle := l.Idle
	if idle == 0 {
		idle = IdleTimeout
	}
	watchdog := time.AfterFunc(idle, cancel)
	defer watchdog.Stop()
	rc := http.NewResponseController(w)
	buf := make([]byte, 32<<10)
	for {
		n, err := body.Read(buf)
		if n > 0 {
			watchdog.Reset(idle)
			_ = rc.SetWriteDeadline(time.Now().Add(idle))
			if _, werr := w.Write(buf[:n]); werr != nil {
				return
			}
			if rc.Flush() != nil {
				return
			}
		}
		if err != nil {
			if !errors.Is(err, io.EOF) && ctx.Err() == nil {
				slog.InfoContext(ctx, "a live MJPEG stream from the edge ended", "error", err.Error())
			}
			return
		}
	}
}

// notConnected is a failure before the edge took the request, so another edge may.
func notConnected(err error) bool {
	var op *net.OpError
	return errors.As(err, &op) && op.Op == "dial"
}
