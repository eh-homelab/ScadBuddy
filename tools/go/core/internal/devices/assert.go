package devices

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// The device answer assertion (#8574): how core tells Python's answer route that a paired
// phone answers a task as its owner. Python's copy, and the format, are
// backend/scadbuddy/auth/device_assertion.py; both are held to
// backend/tests/fixtures/device-assertion-vectors.json. An assertion is a bearer secret for 60
// seconds, one task and one route (its label is in the MAC): never log one.

const (
	// AssertionHeader carries the assertion to Python.
	AssertionHeader = "X-Scadbuddy-Device-Assertion"
	// AssertionKeyInfo is the HKDF label of the assertion's key under the KEK.
	AssertionKeyInfo = "scadbuddy:devices:task-answer:v1"
	// AssertionTTL is how long an assertion lives.
	AssertionTTL = 60 * time.Second
	// RouteAnswer, RoutePhoto, RouteImage and RoutePrinters are the routes' labels in the MAC:
	// an answer's assertion is no photo's.
	RouteAnswer = "device-answer"
	RoutePhoto  = "device-photo"
	RouteImage  = "device-image"
	// RoutePrinters is the printers' read (notices.go). It is of no task: its assertion names
	// assertedPrinters in the task's place.
	RoutePrinters    = "device-printers"
	assertedPrinters = "printers"
	// answerBodyMax is the answer route's own bound (api/tasks.py MAX_BODY_BYTES).
	answerBodyMax = 128 << 10
)

// Assertion is the assertion that device acts on task as owner through route (a Route label)
// until expiry, MACed under key.
func Assertion(key []byte, route, device, task, owner string, expiry time.Time) string {
	exp := strconv.FormatInt(expiry.Unix(), 10)
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(strings.Join([]string{route, device, task, owner, exp}, "\n")))
	return strings.Join([]string{device, task, base64.RawURLEncoding.EncodeToString([]byte(owner)), exp,
		hex.EncodeToString(mac.Sum(nil))}, ".")
}

func pythonUnavailable() error {
	return httpx.WithReason(http.StatusServiceUnavailable, "Answers from a device are not available here.",
		"device_answers_unavailable")
}

// forwarded are the headers of the device's request that go on to Python: tracing only.
var forwarded = []string{"Traceparent", "Tracestate"}

// passedBack are Python's answer headers that go back to the device. An image's
// Content-Disposition and nosniff stay with it, in case a browser ever reads the route.
var passedBack = []string{"Location", "Retry-After", "Idempotency-Key", "Content-Disposition",
	"X-Content-Type-Options"}

// python sends Python a request of the device's (method, path, body, contentType) as the
// device's owner for task through route: that route's assertion and the device's Idempotency-Key, and none of the
// device's own credentials or headers. It answers Python's status, body and headers as they
// are.
func (s *Store) python(r *http.Request, d Device, task, route, method, path, contentType string, body []byte) (*crud.Reply, error) {
	key := s.Keys.Derive(AssertionKeyInfo)
	if s.Upstream == nil || key == nil {
		return nil, pythonUnavailable()
	}
	out := r.Clone(r.Context())
	out.Method = method
	// A query (the photo route's ?task=, #9003) goes on as the caller wrote it.
	p, query, _ := strings.Cut(path, "?")
	out.URL = &url.URL{Path: p, RawPath: "", RawQuery: query}
	out.RequestURI = ""
	out.Header = http.Header{}
	for _, h := range forwarded {
		if v := r.Header.Get(h); v != "" {
			out.Header.Set(h, v)
		}
	}
	if k := r.Header.Get("Idempotency-Key"); k != "" {
		out.Header.Set("Idempotency-Key", k)
	}
	if contentType != "" {
		out.Header.Set("Content-Type", contentType)
	}
	out.Header.Set(auth.RequestHeader, "1")
	out.Header.Set(AssertionHeader, Assertion(key, route, d.ID, task, answerer(d), s.now().Add(AssertionTTL)))
	out.Body = io.NopCloser(bytes.NewReader(body))
	out.ContentLength = int64(len(body))
	out.Header.Set("Content-Length", strconv.Itoa(len(body)))
	rec := &recorder{header: http.Header{}}
	s.Upstream.ServeHTTP(rec, out)
	reply := &crud.Reply{Status: rec.status(), Body: rec.body.Bytes(), Headers: map[string]string{},
		MediaType: rec.header.Get("Content-Type")}
	if reply.MediaType == "" {
		reply.MediaType = "application/octet-stream"
	}
	for _, h := range passedBack {
		if v := rec.header.Get(h); v != "" {
			reply.Headers[h] = v
		}
	}
	return reply, nil
}

// taskAnswer is POST /api/v1/devices/task-answer?id=: the device's answer to a task it
// follows, given to Python's answer route, whose status and body come back unchanged.
func (s *Store) taskAnswer(r *http.Request, d Device) (any, error) {
	// In any state: a task answered on the web meanwhile gets Python's 409 not-open.
	t, err := s.taskFor(r.Context(), d, r.URL.Query().Get("id"), forDevice)
	if err != nil {
		return nil, err
	}
	body, err := io.ReadAll(r.Body)
	if err != nil {
		return nil, httpx.WithReason(http.StatusRequestEntityTooLarge, "An answer is at most 128 KiB.", "body_too_large")
	}
	return s.python(r, d, t.ID, RouteAnswer, http.MethodPost, "/api/v1/tasks/"+url.PathEscape(t.ID)+"/answer",
		"application/json", body)
}

// recorder keeps Python's answer.
type recorder struct {
	header http.Header
	code   int
	body   bytes.Buffer
}

func (r *recorder) Header() http.Header { return r.header }

func (r *recorder) WriteHeader(code int) {
	if r.code == 0 {
		r.code = code
	}
}

func (r *recorder) Write(b []byte) (int, error) {
	r.WriteHeader(http.StatusOK)
	return r.body.Write(b)
}

func (r *recorder) status() int {
	if r.code == 0 {
		return http.StatusOK
	}
	return r.code
}
