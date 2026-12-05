package fleetchat

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// A person's continue (spec 2026-11-26-fleet-session-registry-and-rotator-design §6.8): every
// live session, one machine's, or one session is told the fixed continue message from the
// virtual sender `rotator`. The request names only the target: the host writes the text, so no
// caller of the route can post text of its own.

// ContinueTextMax is the most characters a continue's own text may have.
const ContinueTextMax = 4000

// continueBodyMax bounds a continue's body: a target, a time and the text in UTF-8.
const continueBodyMax = 4*ContinueTextMax + 1<<10

var (
	// ErrNoContinue says that the host gave the Service no Continuer.
	ErrNoContinue = errors.New("this fleet cannot send continue messages")
	// ErrUnknownTarget says that the target names no machine or session the host knows.
	ErrUnknownTarget = errors.New("no machine or session has that id")
	// ErrBadContinueTarget says that the host refused the target's shape.
	ErrBadContinueTarget = errors.New("the target must be exactly one of all, machine_id or session_id, with at most seen_since and a text that is not empty")
)

// TooSoonError says that the target's last continue is still running or was too recent;
// RetryAt is when it may be continued again.
type TooSoonError struct{ RetryAt time.Time }

// tooSoonDetail is the text of a TooSoonError and the detail of the handler's 429.
const tooSoonDetail = "this target's last continue is still running or was less than a minute ago"

func (e *TooSoonError) Error() string {
	return tooSoonDetail + "; try again at " + e.RetryAt.UTC().Format(time.RFC3339)
}

// Continuer sends the continue message.
type Continuer interface {
	// Continue starts telling the target's live sessions the continue message, and answers
	// how many it tells: ErrUnknownTarget, ErrBadContinueTarget or a *TooSoonError when the
	// host refuses. It answers once the send is started, not once it is done.
	Continue(ctx context.Context, t ContinueTarget) (Continued, error)
}

// ContinueTarget is exactly one of All, MachineID or SessionID. A SeenSince that is not zero
// keeps only the sessions last seen at or after it. A Text that is not empty is told in place
// of the host's default continue text.
type ContinueTarget struct {
	All       bool
	MachineID string
	SessionID string
	SeenSince time.Time
	Text      string
}

// Continued is a started continue: the host's id of the send (ScadBuddy core's Temporal
// workflow) and how many live sessions it tells.
type Continued struct {
	WorkflowID string `json:"workflow_id"`
	Sessions   int    `json:"sessions"`
}

// WithContinue gives the Service the Continuer, and so NewContinueHandler's sends.
func (s *Service) WithContinue(c Continuer) *Service {
	s.continuer = c
	return s
}

// ContinueSessions starts sending the continue message to t's live sessions.
func (s *Service) ContinueSessions(ctx context.Context, t ContinueTarget) (Continued, error) {
	if s.continuer == nil {
		return Continued{}, ErrNoContinue
	}
	return s.continuer.Continue(ctx, t)
}

// NewContinueHandler serves POST of ContinueSessions. The body is a JSON object with exactly
// one of "all": true, "machine_id" (64 hex characters) or "session_id" (a UUID), an optional
// "seen_since" (an RFC 3339 time: only the sessions last seen at or after it are told), an
// optional "text" (1 to ContinueTextMax characters, not all space: told in place of the
// default text), and no other field: anything else is a 422, a body that is not one JSON object a 400, a Content-Type other
// than application/json a 415 (so no cross-site page can send one). It takes no query
// (400), and any other method is a 405. The answer is {"workflow_id", "sessions"}: the send
// is started, and it tells that many sessions. An unknown
// machine or session is a 404, a target whose last continue still runs or was less than a
// minute ago a 429 with
// Retry-After and retry_at, and a source error a 502 that names no detail (it is logged).
func NewContinueHandler(svc *Service) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			problem(w, http.StatusMethodNotAllowed, "only POST sends the continue message")
			return
		}
		if r.URL.RawQuery != "" {
			problem(w, http.StatusBadRequest, "the continue takes no query parameters")
			return
		}
		// A cross-site page cannot send this type without a CORS preflight, which this server
		// never answers, so no web page a person opens can send a continue or its text.
		if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
			problem(w, http.StatusUnsupportedMediaType, "the continue's body must be sent as application/json")
			return
		}
		t, status, detail := readTarget(http.MaxBytesReader(w, r.Body, continueBodyMax))
		if status != 0 {
			problem(w, status, detail)
			return
		}
		started, err := svc.ContinueSessions(r.Context(), t)
		var soon *TooSoonError
		switch {
		case errors.Is(err, ErrNoContinue):
			problem(w, http.StatusServiceUnavailable, err.Error())
			return
		case errors.Is(err, ErrUnknownTarget):
			problem(w, http.StatusNotFound, ErrUnknownTarget.Error())
			return
		case errors.Is(err, ErrBadContinueTarget):
			problem(w, http.StatusUnprocessableEntity, ErrBadContinueTarget.Error())
			return
		case errors.As(err, &soon):
			wait := max(1, int(math.Ceil(time.Until(soon.RetryAt).Seconds())))
			w.Header().Set("Retry-After", strconv.Itoa(wait))
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusTooManyRequests)
			_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusTooManyRequests,
				"detail": tooSoonDetail, "reason": "continue-too-soon",
				"retry_at": soon.RetryAt.UTC().Format(time.RFC3339Nano)})
			return
		case err != nil:
			slog.WarnContext(r.Context(), "fleetchat: the continue failed", "err", err)
			problem(w, http.StatusBadGateway, "the continue could not be sent")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(started)
	})
}

// readTarget reads a continue's body: a status and detail when it is refused.
func readTarget(body io.Reader) (ContinueTarget, int, string) {
	raw, err := io.ReadAll(body)
	if err != nil {
		return ContinueTarget{}, http.StatusRequestEntityTooLarge, "the body is too large"
	}
	var in struct {
		All       *bool      `json:"all"`
		MachineID *string    `json:"machine_id"`
		SessionID *string    `json:"session_id"`
		SeenSince *time.Time `json:"seen_since"`
		Text      *string    `json:"text"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		var syntax *json.SyntaxError
		var kind *json.UnmarshalTypeError
		if errors.As(err, &syntax) || errors.As(err, &kind) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return ContinueTarget{}, http.StatusBadRequest, "the body must be one JSON object"
		}
		return ContinueTarget{}, http.StatusUnprocessableEntity, ErrBadContinueTarget.Error()
	}
	if dec.More() {
		return ContinueTarget{}, http.StatusBadRequest, "the body must be one JSON object"
	}
	given := 0
	var t ContinueTarget
	if in.All != nil {
		given++
		t.All = *in.All
	}
	if in.MachineID != nil {
		given++
		t.MachineID = *in.MachineID
	}
	if in.SessionID != nil {
		given++
		t.SessionID = *in.SessionID
	}
	if in.SeenSince != nil {
		t.SeenSince = *in.SeenSince
	}
	if in.Text != nil {
		t.Text = *in.Text
	}
	switch {
	case given != 1, in.All != nil && !t.All,
		in.Text != nil && (strings.TrimSpace(t.Text) == "" || utf8.RuneCountInString(t.Text) > ContinueTextMax),
		in.MachineID != nil && !machineText.MatchString(t.MachineID),
		in.SessionID != nil && !uuidText.MatchString(t.SessionID):
		return ContinueTarget{}, http.StatusUnprocessableEntity, ErrBadContinueTarget.Error()
	}
	return t, 0, ""
}
