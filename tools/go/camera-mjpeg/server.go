// Package mjpeg is the camera live edge's MJPEG server (#10736): a printer's live camera as
// multipart/x-mixed-replace JPEG frames, which a browser shows in an <img>. The Tesla
// browser blocks <video> while the car is in Drive, and both other live transports (WebRTC,
// LL-HLS) play in a <video>.
//
// It runs in the edge pod beside MediaMTX. One ffmpeg per watched printer reads the
// printer's edge path over RTSP on 127.0.0.1 (deploy/camera/mediamtx-edge.yml), so the
// MJPEG viewers share the edge's one on-demand pull from the relay with the WebRTC and
// LL-HLS viewers, and writes Config.FPS JPEGs a second, Config.Width wide. Every viewer of
// the printer gets the newest frame; a slow one skips frames. Only scadbuddy-core reaches
// it (GET /api/v1/camera/live/{printer_id}/mjpeg), with the edge read user's password.
package mjpeg

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
)

// Boundary is the multipart boundary between frames.
const Boundary = "scadbuddyframe"

// ContentType is a stream's media type.
const ContentType = "multipart/x-mixed-replace; boundary=" + Boundary

// printerID is a printer as the edge names its path: Python's str(uuid.UUID(...)).
var printerID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// Server answers the MJPEG streams over a Hub.
type Server struct {
	Hub    *Hub
	Config Config
	Timing Timing
	Log    *slog.Logger
}

// Handler is the server's routes: GET /healthz (no password) and GET /{printer}/mjpeg.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write([]byte("ok\n"))
	})
	mux.HandleFunc("GET /{printer}/mjpeg", s.stream)
	return mux
}

func (s *Server) authorized(r *http.Request) bool {
	user, pass, ok := r.BasicAuth()
	if !ok {
		return false
	}
	// Both compared whole, whatever the first one gave.
	u := subtle.ConstantTimeCompare([]byte(user), []byte(s.Config.ReadUser))
	p := subtle.ConstantTimeCompare([]byte(pass), []byte(s.Config.ReadPass))
	return u&p == 1
}

func refuse(w http.ResponseWriter, status int, text string, headers map[string]string) {
	for k, v := range headers {
		w.Header().Set(k, v)
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(text + "\n"))
}

func (s *Server) stream(w http.ResponseWriter, r *http.Request) {
	telemetry.SetRoute(r.Context(), "/{printer}/mjpeg")
	if !s.authorized(r) {
		refuse(w, http.StatusUnauthorized, "the edge read user is required", nil)
		return
	}
	printer := r.PathValue("printer")
	if !printerID.MatchString(printer) {
		refuse(w, http.StatusNotFound, "no such printer path", nil)
		return
	}
	feed, release, err := s.Hub.Join(printer)
	switch {
	case errors.Is(err, ErrBusy):
		refuse(w, http.StatusTooManyRequests, err.Error(), map[string]string{"Retry-After": "5"})
		return
	case err != nil:
		refuse(w, http.StatusServiceUnavailable, err.Error(), map[string]string{"Retry-After": "5"})
		return
	}
	defer release()
	ctx := r.Context()

	// The first frame is one made after the viewer came, so a feed that has stalled
	// answers 504 rather than its last frame.
	first := time.NewTimer(s.Timing.FirstFrame)
	defer first.Stop()
	frame, seq, err := waitFrame(ctx, feed, feed.current(), first.C)
	switch {
	case ctx.Err() != nil:
		return
	case errors.Is(err, errTimedOut):
		refuse(w, http.StatusGatewayTimeout, "no frame came from the camera", nil)
		return
	case err != nil:
		s.Log.Warn("mjpeg: the printer's transcoder failed", "printer", printer, "error", err.Error())
		refuse(w, http.StatusBadGateway, "the camera's transcoder failed", nil)
		return
	}

	h := w.Header()
	h.Set("Content-Type", ContentType)
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	telemetry.Streaming(ctx)
	rc := http.NewResponseController(w)
	end := time.NewTimer(s.Timing.Lifetime)
	defer end.Stop()
	for {
		_ = rc.SetWriteDeadline(time.Now().Add(s.Timing.Write))
		if err := writePart(w, frame); err != nil {
			return
		}
		if err := rc.Flush(); err != nil {
			return
		}
		idle := time.NewTimer(s.Timing.Idle)
		frame, seq, err = waitFrame(ctx, feed, seq, idle.C, end.C)
		idle.Stop()
		if err != nil {
			if ctx.Err() == nil && !errors.Is(err, errTimedOut) && !errors.Is(err, ErrClosed) {
				s.Log.Info("mjpeg: a stream ended", "printer", printer, "error", err.Error())
			}
			return
		}
	}
}

var errTimedOut = errors.New("timed out")

// waitFrame is the feed's first frame after seq, waiting until ctx ends, the feed ends or
// any of stop fires (errTimedOut).
func waitFrame(ctx context.Context, f *feed, seq uint64, stop ...<-chan time.Time) ([]byte, uint64, error) {
	for {
		frame, at, next, err := f.after(seq)
		if err != nil || frame != nil {
			return frame, at, err
		}
		var first, second <-chan time.Time
		if len(stop) > 0 {
			first = stop[0]
		}
		if len(stop) > 1 {
			second = stop[1]
		}
		select {
		case <-next:
		case <-ctx.Done():
			return nil, seq, ctx.Err()
		case <-first:
			return nil, seq, errTimedOut
		case <-second:
			return nil, seq, errTimedOut
		}
	}
}

// writePart writes one frame as a part of the multipart stream.
func writePart(w http.ResponseWriter, frame []byte) error {
	head := fmt.Sprintf("--%s\r\nContent-Type: image/jpeg\r\nContent-Length: %s\r\n\r\n",
		Boundary, strconv.Itoa(len(frame)))
	if _, err := w.Write([]byte(head)); err != nil {
		return err
	}
	if _, err := w.Write(frame); err != nil {
		return err
	}
	_, err := w.Write([]byte("\r\n"))
	return err
}
