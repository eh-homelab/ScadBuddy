// Package observability is area observability (#10737): read-only searches of ScadBuddy's own
// traces, logs and metrics, from the cluster's Tempo, Loki and Prometheus API (Mimir), for the
// assistant. Its routes:
//
//	GET /api/v1/observability/traces               spans that match filters, by trace
//	GET /api/v1/observability/traces/{trace_id}    one trace's spans as a tree
//	GET /api/v1/observability/logs                 log lines that match filters
//	GET /api/v1/observability/metrics              metric names, with type and help
//	GET /api/v1/observability/metrics/{name}       one metric's labels and values seen
//	GET /api/v1/observability/metrics/{name}/query one metric's series, by filters
//
// A caller gives filters, never a query: the TraceQL, the LogQL and the PromQL are built here, so
// every search stays inside Scope, the services whose name matches it (a span's resource
// service.name, a log stream's service_name, a series' job). A trace's spans of other services
// are left out and counted. Each answer is bounded (the time window, the rows, the spans, the
// series and points, a value's length) and says when it was cut. Every attribute value, status
// message, log line and label value passes Redact before it is answered. Python has no handler
// for these paths.
package observability

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// Area is the area's name in SCADBUDDY_CORE_AREAS.
	Area = "observability"
	// Scope is the services a search may read: ScadBuddy's own, named scadbuddy-…, Temporal's
	// included (scadbuddy-temporal.frontend …). Tempo and Loki both read it as RE2.
	Scope = "^scadbuddy.*$"
	// UpstreamTimeout bounds one store request.
	UpstreamTimeout = 30 * time.Second
	// MaxAnswerBytes is the most of a store's answer that is read.
	MaxAnswerBytes = 32 << 20
	// problems is the problem types' prefix.
	problems = "https://scadbuddy.dev/problems/"
)

// Settings name the stores.
type Settings struct {
	// Tempo and Loki are the query frontends' base URLs; nil when unset.
	Tempo, Loki *url.URL
	// LokiTenant is sent as X-Scope-OrgID when set.
	LokiTenant string
	// Prometheus is the base URL of a Prometheus HTTP API (Mimir's ends in /prometheus); nil when
	// unset. PrometheusTenant is sent as X-Scope-OrgID when set.
	Prometheus       *url.URL
	PrometheusTenant string
}

// FromEnv reads SCADBUDDY_OBSERVABILITY_TEMPO_URL, SCADBUDDY_OBSERVABILITY_LOKI_URL,
// SCADBUDDY_OBSERVABILITY_LOKI_TENANT, SCADBUDDY_OBSERVABILITY_PROMETHEUS_URL and
// SCADBUDDY_OBSERVABILITY_PROMETHEUS_TENANT. A URL that is not http(s) with a host and no user,
// query or fragment is left out, with a warning.
func FromEnv(getenv func(string) string) Settings {
	return Settings{
		Tempo:            baseURL(getenv("SCADBUDDY_OBSERVABILITY_TEMPO_URL"), "SCADBUDDY_OBSERVABILITY_TEMPO_URL"),
		Loki:             baseURL(getenv("SCADBUDDY_OBSERVABILITY_LOKI_URL"), "SCADBUDDY_OBSERVABILITY_LOKI_URL"),
		LokiTenant:       strings.TrimSpace(getenv("SCADBUDDY_OBSERVABILITY_LOKI_TENANT")),
		Prometheus:       baseURL(getenv("SCADBUDDY_OBSERVABILITY_PROMETHEUS_URL"), "SCADBUDDY_OBSERVABILITY_PROMETHEUS_URL"),
		PrometheusTenant: strings.TrimSpace(getenv("SCADBUDDY_OBSERVABILITY_PROMETHEUS_TENANT")),
	}
}

func baseURL(raw, name string) *url.URL {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	u, err := url.Parse(strings.TrimRight(raw, "/"))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" ||
		u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		slog.Warn("observability: " + name + " is not an http(s) base URL; it is left out")
		return nil
	}
	return u
}

// Reader serves the routes.
type Reader struct {
	Settings Settings
	// Client makes the store requests; nil is one with UpstreamTimeout.
	Client *http.Client
	// Now is time.Now unless a test sets it.
	Now func() time.Time
}

// PublicAreas is the area's routes, for core's router, over core's own environment.
func PublicAreas(_ *pgxpool.Pool, _ *seal.Keys) map[string][]auth.Public {
	r := &Reader{Settings: FromEnv(os.Getenv)}
	return map[string][]auth.Public{Area: r.Routes()}
}

// Routes are the area's routes.
func (r *Reader) Routes() []auth.Public {
	route := func(pattern, template string, h http.HandlerFunc) auth.Public {
		return auth.Public{Pattern: pattern, Route: auth.Route{Class: "api", Template: template}, Handler: h}
	}
	return []auth.Public{
		route("GET /api/v1/observability/traces", "/api/v1/observability/traces", r.searchTraces),
		route("GET /api/v1/observability/traces/{trace_id}", "/api/v1/observability/traces/{trace_id}", r.getTrace),
		route("GET /api/v1/observability/logs", "/api/v1/observability/logs", r.searchLogs),
		route("GET /api/v1/observability/metrics", "/api/v1/observability/metrics", r.listMetrics),
		route("GET /api/v1/observability/metrics/{name}", "/api/v1/observability/metrics/{name}", r.getMetric),
		route("GET /api/v1/observability/metrics/{name}/query", "/api/v1/observability/metrics/{name}/query", r.queryMetric),
	}
}

func (r *Reader) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

func (r *Reader) client() *http.Client {
	if r.Client != nil {
		return r.Client
	}
	return defaultClient
}

var defaultClient = &http.Client{
	Timeout: UpstreamTimeout,
	Transport: &http.Transport{
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
		ResponseHeaderTimeout: UpstreamTimeout,
	},
	// A store never redirects a query; following one could leave the cluster.
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func problem(status int, detail, kind string) *httpx.Problem {
	return &httpx.Problem{Status: status, Detail: detail, Type: problems + kind,
		Extensions: []httpx.Field{{Key: "reason", Value: kind}}}
}

// unset is the 503 of a store with no URL.
func unset(store string) *httpx.Problem {
	return problem(http.StatusServiceUnavailable, "No "+store+" store is set up for this server.", "observability-unset")
}

// noSearch is a 404 from a store's search route: its URL names no such store (a wrong path
// prefix, say), so the answer is a refusal, never an empty result.
func noSearch(store string) *httpx.Problem {
	return problem(http.StatusBadGateway, "The "+store+" store has no search route at its URL.", "observability-refused")
}

// get asks base+path with query and decodes the JSON answer into out. A 404 is notFound; any
// other answer but 200 is a 502 that names the store and its status, never its body.
func (r *Reader) get(ctx context.Context, store string, base *url.URL, path string, query url.Values,
	header http.Header, out any) (notFound bool, p *httpx.Problem) {
	return r.ask(ctx, http.MethodGet, store, base, path, query, header, out)
}

// postForm is get with query sent as a form body, for a query too long for a URL.
func (r *Reader) postForm(ctx context.Context, store string, base *url.URL, path string, query url.Values,
	header http.Header, out any) (notFound bool, p *httpx.Problem) {
	return r.ask(ctx, http.MethodPost, store, base, path, query, header, out)
}

func (r *Reader) ask(ctx context.Context, method, store string, base *url.URL, path string, query url.Values,
	header http.Header, out any) (notFound bool, p *httpx.Problem) {
	u := *base
	u.Path = strings.TrimRight(u.Path, "/") + path
	var body io.Reader
	if method == http.MethodGet {
		u.RawQuery = query.Encode()
	} else {
		body = strings.NewReader(query.Encode())
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), body)
	if err != nil {
		return false, &httpx.Problem{Status: http.StatusInternalServerError, Detail: "the " + store + " request could not be built"}
	}
	for k, v := range header {
		req.Header[k] = v
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	req.Header.Set("Accept", "application/json")
	res, err := r.client().Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return false, &httpx.Problem{Status: http.StatusServiceUnavailable, Detail: "the request was cancelled"}
		}
		return false, problem(http.StatusBadGateway, "The "+store+" store did not answer.", "observability-unreachable")
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 1<<16))
		return true, nil
	}
	if res.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 1<<16))
		slog.WarnContext(ctx, "observability: a store refused a query", "store", store, "status", res.StatusCode)
		return false, problem(http.StatusBadGateway, fmt.Sprintf("The %s store answered %d.", store, res.StatusCode), "observability-refused")
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, MaxAnswerBytes)).Decode(out); err != nil {
		return false, problem(http.StatusBadGateway, "The "+store+" store's answer could not be read.", "observability-refused")
	}
	return false, nil
}
