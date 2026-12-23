package labelprint

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
)

const (
	// Area names the routes (#7170).
	Area = "label-printing"
	// DefaultServer is the cluster's own CUPS server, used when the setting has no value.
	DefaultServer = "http://cups.cups.svc:8631"
	// ServerSetting is the stored setting that names the CUPS server.
	ServerSetting = "filament_label_server_url"
	// MaxBody is the most bytes of a label PDF the print route takes.
	MaxBody = 8 << 20

	queuesPath     = "/api/v1/label-printing/queues"
	jobsPath       = queuesPath + "/{queue}/jobs"
	conditionsPath = "/api/v1/label-printing/conditions"
	failuresPath   = "/api/v1/label-printing/failures"
)

// Service is the area's routes. Server, when not nil, gives the CUPS server; nil
// means the stored setting, read from Pool. A nil HTTP is a client that uses no proxy.
type Service struct {
	Pool                      *pgxpool.Pool
	Server                    func(ctx context.Context) (*url.URL, error)
	HTTP                      *http.Client
	ListTimeout, PrintTimeout time.Duration
	// Now is the clock of the conditions route; nil is time.Now.
	Now func() time.Time

	// settling are the accepted prints whose failure row is being removed (settle).
	settling sync.WaitGroup
}

func (s *Service) now() time.Time {
	if s.Now == nil {
		return time.Now()
	}
	return s.Now()
}

// New is the Service over the pool, its requests traced as peer "cups". The list
// times out after 5 s and the print after 30 s.
func New(pool *pgxpool.Pool, tel *telemetry.Telemetry) *Service {
	return &Service{
		Pool:         pool,
		HTTP:         &http.Client{Transport: tel.Transport(httpx.Outside(directHTTP.Transport), "cups")},
		ListTimeout:  defaultListTimeout,
		PrintTimeout: defaultPrintTimeout,
	}
}

// Public are the area's routes, class "api". newRouter serves them behind the gate.
func (s *Service) Public() []auth.Public {
	return []auth.Public{
		{
			Pattern: "GET " + queuesPath,
			Route:   auth.Route{Class: "api", Template: queuesPath},
			Handler: http.HandlerFunc(s.serveQueues),
		},
		{
			Pattern: "POST " + jobsPath,
			Route:   auth.Route{Class: "api", Template: jobsPath},
			Handler: http.HandlerFunc(s.servePrint),
		},
		{
			Pattern: "GET " + conditionsPath,
			Route:   auth.Route{Class: "api", Template: conditionsPath},
			Handler: http.HandlerFunc(s.serveConditions),
		},
		{
			Pattern: "POST " + failuresPath,
			Route:   auth.Route{Class: "api", Template: failuresPath},
			Handler: http.HandlerFunc(s.serveFailure),
		},
	}
}

// errBadServer means the stored server URL breaks the rule of ParseServer.
// It never carries the stored value: the value may hold a secret.
var errBadServer = errors.New("the stored label server URL is not valid")

// ParseServer checks a CUPS server's URL: http or https, a host, no user, no query, no
// fragment, and a path of "/" or none. It is the rule of Python's label_printing.server_url.
func ParseServer(raw string) (*url.URL, error) {
	text := strings.TrimSpace(raw)
	u, err := url.Parse(text)
	if err != nil || strings.ContainsAny(text, "?#") {
		return nil, errBadServer
	}
	bad := (u.Scheme != "http" && u.Scheme != "https") || u.Opaque != "" || u.Hostname() == "" ||
		u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" ||
		(u.Path != "" && u.Path != "/")
	if !bad && u.Port() != "" {
		port, err := strconv.Atoi(u.Port())
		bad = err != nil || port > 65535
	}
	if bad {
		return nil, errBadServer
	}
	u.Path, u.RawPath = "", ""
	return u, nil
}

// server is the CUPS server to use: Server's, or the stored setting's.
func (s *Service) server(ctx context.Context) (*url.URL, error) {
	if s.Server != nil {
		return s.Server(ctx)
	}
	var value json.RawMessage
	err := s.Pool.QueryRow(ctx, `SELECT value FROM settings WHERE name = $1`, ServerSetting).Scan(&value)
	if errors.Is(err, pgx.ErrNoRows) {
		return ParseServer(DefaultServer)
	}
	if err != nil {
		return nil, err
	}
	var stored *string
	if err := json.Unmarshal(value, &stored); err != nil {
		return nil, errBadServer
	}
	if stored == nil {
		return ParseServer(DefaultServer)
	}
	return ParseServer(*stored)
}

func (s *Service) client(ctx context.Context) (*Client, error) {
	base, err := s.server(ctx)
	if err != nil {
		return nil, err
	}
	return &Client{Base: base, HTTP: s.HTTP, ListTimeout: s.ListTimeout, PrintTimeout: s.PrintTimeout}, nil
}

func (s *Service) serveQueues(w http.ResponseWriter, r *http.Request) {
	c, err := s.client(r.Context())
	if err != nil {
		fail(w, r, err)
		return
	}
	qs, err := c.Queues(r.Context())
	if err != nil {
		fail(w, r, err)
		return
	}
	if qs == nil {
		qs = []Queue{}
	}
	if err := httpx.WriteJSON(w, map[string]any{"queues": qs}); err != nil {
		fail(w, r, err)
	}
}

func (s *Service) servePrint(w http.ResponseWriter, r *http.Request) {
	a := attemptOf(r)
	a.Begin(StepUpload)
	doc, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxBody))
	if err != nil {
		s.RecordFailure(r.Context(), a, err)
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			problem(w, r, http.StatusRequestEntityTooLarge, "A label PDF is at most 8 MiB.", "label_too_large")
			return
		}
		fail(w, r, err)
		return
	}
	a.Bytes = len(doc)
	a.Begin(StepCheck)
	if !bytes.HasPrefix(doc, []byte("%PDF-")) {
		s.RecordFailure(r.Context(), a, errors.New("the body is not a PDF"))
		problem(w, r, http.StatusUnsupportedMediaType, "The body is not a PDF.", "label_not_pdf")
		return
	}
	opts, ok := options(r.URL.Query())
	if !ok {
		s.RecordFailure(r.Context(), a, errors.New("a job option is not valid"))
		problem(w, r, http.StatusUnprocessableEntity,
			"media_type is Saved, Thermal or Direct; darkness is -1 or 1 to 30; print_rate is Default or 1 to 12.",
			"label_option_invalid")
		return
	}
	_, job, err := s.send(r.Context(), r.PathValue("queue"), doc, a, func(Queue) Options { return opts })
	if err != nil {
		s.RecordFailure(r.Context(), a, err)
		fail(w, r, err)
		return
	}
	if err := httpx.WriteJSONStatus(w, http.StatusAccepted, job); err != nil {
		fail(w, r, err)
	}
}

// send prints doc on queue with the options opts gives for it, once the server lists the
// queue (ErrQueueUnknown otherwise). It answers the queue as listed and the job, and times
// its steps on a.
func (s *Service) send(ctx context.Context, queue string, doc []byte, a *Attempt, opts func(Queue) Options) (Queue, Job, error) {
	a.Queue = queue
	a.Begin(StepQueues)
	if !ValidQueue(queue) {
		return Queue{}, Job{}, ErrQueueUnknown
	}
	c, err := s.client(ctx)
	if err != nil {
		return Queue{}, Job{}, err
	}
	qs, err := c.Queues(ctx)
	if err != nil {
		return Queue{}, Job{}, err
	}
	at := slices.IndexFunc(qs, func(q Queue) bool { return q.Name == queue })
	if at < 0 {
		return Queue{}, Job{}, ErrQueueUnknown
	}
	a.Begin(StepSend)
	id := rowID(a.principal(ctx), a.ID)
	job, err := c.Print(ctx, queue, doc, opts(qs[at]), func(job Job) {
		slog.InfoContext(ctx, "the label server accepted a job after the print timed out", "queue", queue, "job_id", job.ID)
		s.settle(ctx, id)
	})
	if err != nil {
		return Queue{}, Job{}, err
	}
	if a.reported {
		s.settle(ctx, id)
	}
	slog.InfoContext(ctx, "label job", "queue", queue, "job_id", job.ID, "bytes", len(doc),
		"caller", auth.CallerOf(ctx).Kind)
	return qs[at], job, nil
}

var (
	darkness  = regexp.MustCompile(`^([1-9]|[12][0-9]|30)$`)
	printRate = regexp.MustCompile(`^([1-9]|1[0-2])$`)
)

// options reads the query's job options. A missing value, or the PPD's default choice, is "".
func options(q url.Values) (Options, bool) {
	var o Options
	switch v := q.Get("media_type"); v {
	case "", "Saved":
	case "Thermal", "Direct":
		o.MediaType = v
	default:
		return o, false
	}
	switch v := q.Get("darkness"); {
	case v == "" || v == "-1":
	case darkness.MatchString(v):
		o.Darkness = v
	default:
		return o, false
	}
	switch v := q.Get("print_rate"); {
	case v == "" || v == "Default":
	case printRate.MatchString(v):
		o.PrintRate = v
	default:
		return o, false
	}
	return o, true
}

func problem(w http.ResponseWriter, r *http.Request, status int, detail, reason string) {
	httpx.WriteProblem(w, r, httpx.WithReason(status, detail, reason))
}

// ProblemOf is the problem an error of the area answers as (design R8): an unknown queue
// 422 label_queue_unknown, no saved queue 409 label_queue_unset, saved job options that
// break the print route's rule 409 label_options_invalid, a refusal 502
// label_print_refused, a server out of reach 502 label_server_unreachable. Any other error
// is answered as it is.
func ProblemOf(r *http.Request, err error) error {
	var refused *RefusedError
	switch {
	case errors.Is(err, ErrQueueUnknown):
		return httpx.WithReason(http.StatusUnprocessableEntity, "The label print server has no such queue.", "label_queue_unknown")
	case errors.Is(err, ErrNoQueue):
		return httpx.WithReason(http.StatusConflict,
			"No label queue is saved. Choose one on the Labels page.", "label_queue_unset")
	case errors.Is(err, errBadOptions):
		return httpx.WithReason(http.StatusConflict,
			"The saved label job options are not valid. Save them again on the Labels page.", "label_options_invalid")
	case errors.As(err, &refused):
		p := httpx.WithReason(http.StatusBadGateway, refused.Message, "label_print_refused")
		p.Extensions = append(p.Extensions, httpx.Field{Key: "ipp_status", Value: refused.Status})
		return p
	case errors.Is(err, errBadServer), errors.Is(err, ErrUnreachable):
		slog.WarnContext(r.Context(), "the label print server is out of reach", "path", r.URL.Path, "error", err.Error())
		return httpx.WithReason(http.StatusBadGateway, "The label print server did not answer.", "label_server_unreachable")
	}
	return err
}

// fail answers an error as ProblemOf maps it.
func fail(w http.ResponseWriter, r *http.Request, err error) {
	httpx.WriteProblem(w, r, crud.ProblemOf(r, ProblemOf(r, err)))
}
