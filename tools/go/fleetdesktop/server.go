package desktop

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/coder/websocket"

	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
)

// PrincipalHeader names the person core checked. Each desktop is one person's.
const PrincipalHeader = "X-ScadBuddy-Principal"

// Boundary is the multipart boundary between frames.
const Boundary = "scadbuddyframe"

const (
	// stillWait bounds one still, and stillSettled is how long no frame follows its last one: longer
	// than the least time between two frames (pictures).
	stillWait    = 2 * time.Second
	stillSettled = 400 * time.Millisecond
)

const (
	openBodyMax  = 16 << 10
	eventMax     = 128 << 10 // TextMax characters, escaped
	socketPing   = 20 * time.Second
	sideMin      = 200
	sideMax      = 8192
	desktopsPath = "/desktops"
)

// Server is core's way to the desktops.
type Server struct {
	Hub *Hub
	Log *slog.Logger
}

// Handler is the routes: GET /healthz, and for the person PrincipalHeader names
//
//	POST   /desktops               open one: 201 with its Info, or a refusal's {reason, certificate}
//	GET    /desktops               {desktops: [Info]}
//	GET    /desktops/{id}          Info
//	DELETE /desktops/{id}          end it
//	GET    /desktops/{id}/picture  the picture, multipart/x-mixed-replace
//	GET    /desktops/{id}/still    one frame, image/jpeg
//	GET    /desktops/{id}/input    a WebSocket: event messages in, state messages out
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, "ok\n")
	})
	const one = desktopsPath + "/{id}"
	mux.HandleFunc("POST "+desktopsPath, s.person(desktopsPath, s.open))
	mux.HandleFunc("GET "+desktopsPath, s.person(desktopsPath, func(w http.ResponseWriter, _ *http.Request, owner string) {
		answer(w, http.StatusOK, map[string]any{"desktops": s.Hub.List(owner)})
	}))
	mux.HandleFunc("GET "+one, s.desktop(one, func(w http.ResponseWriter, _ *http.Request, d *Desktop) {
		answer(w, http.StatusOK, d.Info())
	}))
	mux.HandleFunc("DELETE "+one, s.desktop(one, func(w http.ResponseWriter, _ *http.Request, d *Desktop) {
		d.end(ReasonClosed)
		w.WriteHeader(http.StatusNoContent)
	}))
	mux.HandleFunc("GET "+one+"/picture", s.desktop(one+"/picture", s.picture))
	mux.HandleFunc("GET "+one+"/still", s.desktop(one+"/still", s.still))
	mux.HandleFunc("GET "+one+"/input", s.desktop(one+"/input", s.input))
	return mux
}

func (s *Server) person(route string, next func(http.ResponseWriter, *http.Request, string)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		telemetry.SetRoute(r.Context(), route)
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		// The header is worth what its sender is: a client whose certificate the server's CA signed (ServerTLS).
		if r.TLS == nil || len(r.TLS.VerifiedChains) == 0 {
			problem(w, http.StatusUnauthorized, "no-caller", "")
			return
		}
		owner := r.Header.Get(PrincipalHeader)
		if owner == "" {
			problem(w, http.StatusUnauthorized, "no-person", "")
			return
		}
		next(w, r, owner)
	}
}

func (s *Server) desktop(route string, next func(http.ResponseWriter, *http.Request, *Desktop)) http.HandlerFunc {
	return s.person(route, func(w http.ResponseWriter, r *http.Request, owner string) {
		d := s.Hub.Find(owner, r.PathValue("id"))
		if d == nil {
			problem(w, http.StatusNotFound, "unknown-desktop", "")
			return
		}
		next(w, r, d)
	})
}

func answer(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func problem(w http.ResponseWriter, status int, reason Reason, certificate string) {
	body := map[string]string{"reason": string(reason)}
	if certificate != "" {
		body["certificate"] = certificate
	}
	answer(w, status, body)
}

// hostPattern is a DNS name or an IP address. deskview gets the name only for TLS and the login.
var (
	hostPattern        = regexp.MustCompile(`^(?i:[a-z0-9_]([a-z0-9_.-]{0,251}[a-z0-9_])?|[0-9a-f:.]{2,45})$`)
	certificatePattern = regexp.MustCompile(`^([0-9a-f]{64})?$`)
	noControls         = regexp.MustCompile(`^[^\x00-\x1f\x7f]*$`)
)

func (o Open) valid() bool {
	_, quality := pictures[o.Quality]
	return quality && (o.Protocol == RDP || o.Protocol == VNC) && hostPattern.MatchString(o.Host) &&
		o.Port >= 1 && o.Port <= 65535 && len(o.Username) <= 256 && len(o.Domain) <= 256 && len(o.Password) <= 1024 &&
		noControls.MatchString(o.Username) && noControls.MatchString(o.Domain) && noControls.MatchString(o.Password) &&
		certificatePattern.MatchString(o.Certificate) &&
		o.Width >= sideMin && o.Width <= sideMax && o.Height >= sideMin && o.Height <= sideMax
}

func (s *Server) open(w http.ResponseWriter, r *http.Request, owner string) {
	in := struct {
		Protocol    Protocol `json:"protocol"`
		Host        string   `json:"host"`
		Port        int      `json:"port"`
		Username    string   `json:"username"`
		Domain      string   `json:"domain"`
		Password    string   `json:"password"`
		Certificate string   `json:"certificate"`
		Width       int      `json:"width"`
		Height      int      `json:"height"`
		Quality     Quality  `json:"quality"`
	}{Width: 1280, Height: 800, Quality: Balanced}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, openBodyMax))
	dec.DisallowUnknownFields()
	if dec.Decode(&in) != nil {
		problem(w, http.StatusUnprocessableEntity, "bad-request", "")
		return
	}
	o := Open{Owner: owner, Protocol: in.Protocol, Host: in.Host, Port: in.Port, Username: in.Username, Domain: in.Domain,
		Password: in.Password, Certificate: in.Certificate, Width: in.Width, Height: in.Height, Quality: in.Quality}
	if !o.valid() {
		problem(w, http.StatusUnprocessableEntity, "bad-request", "")
		return
	}
	d, err := s.Hub.Open(r.Context(), o)
	var refused *Refusal
	switch {
	case errors.As(err, &refused):
		status := http.StatusBadGateway
		switch refused.Reason {
		case ReasonAddress:
			status = http.StatusForbidden
		case ReasonBusy, ReasonRestarting:
			status = http.StatusServiceUnavailable
		case ReasonNoAnswer:
			status = http.StatusGatewayTimeout
		}
		problem(w, status, refused.Reason, refused.Certificate)
	case err != nil:
		s.Log.ErrorContext(r.Context(), "desktop: the client did not start", "error", err.Error())
		problem(w, http.StatusInternalServerError, ReasonFailed, "")
	default:
		answer(w, http.StatusCreated, d.Info())
	}
}

// picture streams the frames until the viewer leaves or the desktop ends.
//
// A browser shows a part of a multipart stream once the part after it has begun: Chromium once that
// part's headers are there, not only the boundary. So each frame goes out with the boundary and the
// headers of the next one, which cannot name its length: a desktop that then stands still shows its
// last frame.
func (s *Server) picture(w http.ResponseWriter, r *http.Request, d *Desktop) {
	defer d.watch()()
	ctx := r.Context()
	w.Header().Set("Content-Type", "multipart/x-mixed-replace; boundary="+Boundary)
	w.WriteHeader(http.StatusOK)
	telemetry.Streaming(ctx)
	rc := http.NewResponseController(w)
	write := func(parts ...[]byte) bool {
		_ = rc.SetWriteDeadline(time.Now().Add(d.hub.Limits.Write))
		for _, p := range parts {
			if _, err := w.Write(p); err != nil {
				return false
			}
		}
		return rc.Flush() == nil
	}
	begin := []byte("--" + Boundary + "\r\nContent-Type: image/jpeg\r\n\r\n")
	if !write(begin) {
		return
	}
	next := append([]byte("\r\n"), begin...)
	var last []byte
	repeat := time.NewTimer(d.hub.Limits.Repeat)
	defer repeat.Stop()
	for seq := uint64(0); ; {
		frame, at, changed, over := d.next(seq)
		if over != "" {
			return
		}
		if frame == nil {
			select {
			case <-changed:
				continue
			case <-ctx.Done():
				return
			case <-repeat.C:
				if frame = last; frame == nil {
					repeat.Reset(d.hub.Limits.Repeat)
					continue
				}
			}
		}
		last, seq = frame, at
		if !write(frame, next) {
			return
		}
		repeat.Reset(d.hub.Limits.Repeat)
	}
}

// still is the desktop as it is now.
func (s *Server) still(w http.ResponseWriter, r *http.Request, d *Desktop) {
	defer d.watch()()
	ctx, cancel := context.WithTimeout(r.Context(), stillWait)
	defer cancel()
	d.mu.Lock()
	seq, have := d.seq, d.frame
	d.mu.Unlock()
	// A desktop nobody watched may have changed since its last frame, and what comes first may be a
	// change that waited since then. So the newest frame counts, once no other follows it. A desktop
	// that did not change sends none, and its last frame is what it shows.
	settled := time.NewTimer(stillWait)
	defer settled.Stop()
wait:
	for {
		frame, at, changed, over := d.next(seq)
		if over != "" {
			problem(w, http.StatusNotFound, "unknown-desktop", "")
			return
		}
		if frame != nil {
			have, seq = frame, at
			settled.Reset(stillSettled)
			continue
		}
		select {
		case <-changed:
		case <-settled.C:
			break wait
		case <-ctx.Done():
			break wait
		}
	}
	if have == nil {
		problem(w, http.StatusGatewayTimeout, ReasonNoAnswer, "")
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Content-Length", strconv.Itoa(len(have)))
	_, _ = w.Write(have)
}

// state is what the input socket tells the browser.
type state struct {
	Type   string `json:"type"`
	State  string `json:"state"`
	Reason Reason `json:"reason,omitempty"`
	Width  int    `json:"width,omitempty"`
	Height int    `json:"height,omitempty"`
}

// input takes the person's events until either side ends. It tells the browser the desktop's
// size, at first and when it changes, and why the desktop ended.
func (s *Server) input(w http.ResponseWriter, r *http.Request, d *Desktop) {
	// Core checked the browser's Origin; its own handshake names none.
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(eventMax)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	// Keys held by a browser that went away stay down on the desktop otherwise.
	defer d.do(event{Type: "release"})
	go func() {
		defer cancel()
		s.tell(ctx, conn, d)
	}()
	for {
		kind, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		e, err := parseEvent(data)
		if kind != websocket.MessageText || err != nil {
			_ = conn.Close(websocket.StatusPolicyViolation, "not an input message")
			return
		}
		if e.Type == "text" {
			if n := d.Missing(e.Text); n > 0 {
				// Never a part of a text: a password or a command with a letter gone is worse than none.
				_ = send(ctx, conn, map[string]any{"type": "text-refused", "missing": n})
				continue
			}
		}
		d.do(e)
	}
}

func send(ctx context.Context, conn *websocket.Conn, body any) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	return conn.Write(ctx, websocket.MessageText, data)
}

func (s *Server) tell(ctx context.Context, conn *websocket.Conn, d *Desktop) {
	ping := time.NewTicker(socketPing)
	defer ping.Stop()
	var width, height int
	for {
		d.mu.Lock()
		w, h, over, changed := d.width, d.height, d.ended, d.changed
		d.mu.Unlock()
		if over != "" {
			_ = send(ctx, conn, state{Type: "state", State: "ended", Reason: over})
			_ = conn.Close(websocket.StatusNormalClosure, string(over))
			return
		}
		if w != width || h != height {
			width, height = w, h
			if send(ctx, conn, state{Type: "state", State: "open", Width: w, Height: h}) != nil {
				return
			}
		}
		select {
		case <-changed:
		case <-ping.C:
			wait, stop := context.WithTimeout(ctx, socketPing)
			err := conn.Ping(wait)
			stop()
			if err != nil {
				return
			}
		case <-ctx.Done():
			return
		}
	}
}
