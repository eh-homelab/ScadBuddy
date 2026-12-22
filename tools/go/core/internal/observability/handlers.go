package observability

import (
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// SpansMax is the most spans a trace answers; the rest are counted.
const SpansMax = 500

var inScope = regexp.MustCompile(Scope)

// anyValue is an OTLP attribute value as Tempo writes it in JSON.
type anyValue struct {
	StringValue *string  `json:"stringValue"`
	IntValue    *string  `json:"intValue"`
	BoolValue   *bool    `json:"boolValue"`
	DoubleValue *float64 `json:"doubleValue"`
	ArrayValue  *struct {
		Values []anyValue `json:"values"`
	} `json:"arrayValue"`
	KvlistValue *struct {
		Values []keyValue `json:"values"`
	} `json:"kvlistValue"`
}

type keyValue struct {
	Key   string   `json:"key"`
	Value anyValue `json:"value"`
}

// value is v for the answer, every string passed through Redact.
func (v anyValue) value() any {
	switch {
	case v.StringValue != nil:
		return Redact(*v.StringValue)
	case v.IntValue != nil:
		if n, err := strconv.ParseInt(*v.IntValue, 10, 64); err == nil {
			return n
		}
		return Redact(*v.IntValue)
	case v.BoolValue != nil:
		return *v.BoolValue
	case v.DoubleValue != nil:
		return *v.DoubleValue
	case v.ArrayValue != nil:
		out := make([]any, 0, len(v.ArrayValue.Values))
		for _, e := range v.ArrayValue.Values {
			out = append(out, e.value())
		}
		return out
	case v.KvlistValue != nil:
		return attributes(v.KvlistValue.Values)
	}
	return nil
}

// attributes are kvs for the answer: a secret key's value is Redacted.
func attributes(kvs []keyValue) map[string]any {
	out := make(map[string]any, len(kvs))
	for _, kv := range kvs {
		if SecretKey(kv.Key) {
			out[kv.Key] = Redacted
			continue
		}
		out[kv.Key] = kv.Value.value()
	}
	return out
}

func serviceOf(kvs []keyValue) string {
	for _, kv := range kvs {
		if kv.Key == "service.name" && kv.Value.StringValue != nil {
			return *kv.Value.StringValue
		}
	}
	return ""
}

func unixNano(s string) time.Time {
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return time.Time{}
	}
	return time.Unix(0, n).UTC()
}

func millis(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }

// TraceHit is one trace a search found.
type TraceHit struct {
	TraceID     string    `json:"trace_id"`
	RootService string    `json:"root_service,omitempty"`
	RootName    string    `json:"root_name,omitempty"`
	Start       time.Time `json:"start"`
	DurationMs  float64   `json:"duration_ms"`
	Spans       []HitSpan `json:"spans"`
	Matched     int       `json:"matched"`
}

// HitSpan is one span of a trace that matched the search.
type HitSpan struct {
	SpanID     string         `json:"span_id"`
	Name       string         `json:"name,omitempty"`
	Start      time.Time      `json:"start"`
	DurationMs float64        `json:"duration_ms"`
	Attributes map[string]any `json:"attributes"`
}

// TraceSearch is the answer of GET /api/v1/observability/traces.
type TraceSearch struct {
	Traces []TraceHit `json:"traces"`
	Query  string     `json:"query"`
	Since  time.Time  `json:"since"`
	Until  time.Time  `json:"until"`
	// More is true when the search found as many traces as limit: there may be more.
	More bool `json:"more"`
}

type tempoSearch struct {
	Traces []struct {
		TraceID           string `json:"traceID"`
		RootServiceName   string `json:"rootServiceName"`
		RootTraceName     string `json:"rootTraceName"`
		StartTimeUnixNano string `json:"startTimeUnixNano"`
		DurationMs        int64  `json:"durationMs"`
		SpanSets          []struct {
			Spans []struct {
				SpanID            string     `json:"spanID"`
				Name              string     `json:"name"`
				StartTimeUnixNano string     `json:"startTimeUnixNano"`
				DurationNanos     string     `json:"durationNanos"`
				Attributes        []keyValue `json:"attributes"`
			} `json:"spans"`
			Matched int `json:"matched"`
		} `json:"spanSets"`
	} `json:"traces"`
}

func (r *Reader) searchTraces(w http.ResponseWriter, req *http.Request) {
	if r.Settings.Tempo == nil {
		httpx.WriteProblem(w, req, unset("trace"))
		return
	}
	q := req.URL.Query()
	win, issues := readWindow(q, r.now())
	limit, is := readLimit(q, TraceLimitDefault, TraceLimitMax)
	issues = append(issues, is...)
	query, is := traceQuery(q)
	issues = append(issues, is...)
	if len(issues) > 0 {
		httpx.WriteProblem(w, req, httpx.Invalid(issues...))
		return
	}
	var got tempoSearch
	missing, p := r.get(req.Context(), "trace", r.Settings.Tempo, "/api/search", url.Values{
		"q":     {query},
		"start": {strconv.FormatInt(win.since.Unix(), 10)},
		"end":   {strconv.FormatInt(win.until.Unix()+1, 10)},
		"limit": {strconv.Itoa(limit)},
		"spss":  {strconv.Itoa(SpansPerTraceMax)},
	}, nil, &got)
	if missing {
		p = noSearch("trace")
	}
	if p != nil {
		httpx.WriteProblem(w, req, p)
		return
	}
	out := TraceSearch{Traces: []TraceHit{}, Query: query, Since: win.since.UTC(), Until: win.until.UTC()}
	for _, t := range got.Traces {
		id, ok := readTraceID(t.TraceID)
		if !ok {
			continue
		}
		hit := TraceHit{TraceID: id, Start: unixNano(t.StartTimeUnixNano), DurationMs: float64(t.DurationMs), Spans: []HitSpan{}}
		// The root may be another service's span, such as a client's; its names are not answered.
		if inScope.MatchString(t.RootServiceName) {
			hit.RootService, hit.RootName = t.RootServiceName, Redact(t.RootTraceName)
		}
		for _, set := range t.SpanSets {
			hit.Matched += set.Matched
			for _, s := range set.Spans {
				d, _ := strconv.ParseInt(s.DurationNanos, 10, 64)
				hit.Spans = append(hit.Spans, HitSpan{SpanID: s.SpanID, Name: Redact(s.Name),
					Start: unixNano(s.StartTimeUnixNano), DurationMs: millis(time.Duration(d)), Attributes: attributes(s.Attributes)})
			}
		}
		out.Traces = append(out.Traces, hit)
	}
	out.More = len(got.Traces) >= limit
	_ = httpx.WriteJSON(w, out)
}

// TraceSpan is one span of a trace.
type TraceSpan struct {
	SpanID        string         `json:"span_id"`
	ParentSpanID  string         `json:"parent_span_id,omitempty"`
	Service       string         `json:"service"`
	Name          string         `json:"name"`
	Kind          string         `json:"kind,omitempty"`
	Start         time.Time      `json:"start"`
	DurationMs    float64        `json:"duration_ms"`
	Status        string         `json:"status,omitempty"`
	StatusMessage string         `json:"status_message,omitempty"`
	Attributes    map[string]any `json:"attributes"`
	Events        []SpanEvent    `json:"events,omitempty"`
}

// SpanEvent is one event of a span, such as an exception.
type SpanEvent struct {
	Name       string         `json:"name"`
	Time       time.Time      `json:"time"`
	Attributes map[string]any `json:"attributes,omitempty"`
}

// Trace is the answer of GET /api/v1/observability/traces/{trace_id}.
type Trace struct {
	TraceID string      `json:"trace_id"`
	Spans   []TraceSpan `json:"spans"`
	// Hidden counts the spans of services outside Scope, which are not answered.
	Hidden int `json:"hidden_spans"`
	// Cut counts the latest spans past SpansMax, which are not answered.
	Cut int `json:"cut_spans"`
}

type tempoTrace struct {
	Trace struct {
		ResourceSpans []struct {
			Resource struct {
				Attributes []keyValue `json:"attributes"`
			} `json:"resource"`
			ScopeSpans []struct {
				Spans []struct {
					SpanID            string `json:"spanId"`
					ParentSpanID      string `json:"parentSpanId"`
					Name              string `json:"name"`
					Kind              string `json:"kind"`
					StartTimeUnixNano string `json:"startTimeUnixNano"`
					EndTimeUnixNano   string `json:"endTimeUnixNano"`
					Status            struct {
						Code    string `json:"code"`
						Message string `json:"message"`
					} `json:"status"`
					Attributes []keyValue `json:"attributes"`
					Events     []struct {
						Name         string     `json:"name"`
						TimeUnixNano string     `json:"timeUnixNano"`
						Attributes   []keyValue `json:"attributes"`
					} `json:"events"`
				} `json:"spans"`
			} `json:"scopeSpans"`
		} `json:"resourceSpans"`
	} `json:"trace"`
}

// spanID is an OTLP JSON span id (base64, as Tempo writes it) as hex.
func spanID(s string) string {
	if s == "" {
		return ""
	}
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return s
	}
	return hex.EncodeToString(b)
}

// trimEnum is an OTLP enum's name without its prefix: SPAN_KIND_SERVER is server.
func trimEnum(s, prefix string) string {
	if len(s) > len(prefix) && s[:len(prefix)] == prefix {
		s = s[len(prefix):]
	}
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + 'a' - 'A'
		}
	}
	return string(b)
}

func (r *Reader) getTrace(w http.ResponseWriter, req *http.Request) {
	if r.Settings.Tempo == nil {
		httpx.WriteProblem(w, req, unset("trace"))
		return
	}
	id, ok := readTraceID(req.PathValue("trace_id"))
	if !ok {
		httpx.WriteProblem(w, req, httpx.Invalid(httpx.Issue{Loc: []string{"path", "trace_id"}, Msg: "trace_id is up to 32 hex digits"}))
		return
	}
	notFound := problem(http.StatusNotFound, "No trace of ScadBuddy's has this id.", "trace_not_found")
	var got tempoTrace
	missing, p := r.get(req.Context(), "trace", r.Settings.Tempo, "/api/v2/traces/"+id, nil, nil, &got)
	if missing {
		httpx.WriteProblem(w, req, notFound)
		return
	}
	if p != nil {
		httpx.WriteProblem(w, req, p)
		return
	}
	out := Trace{TraceID: id, Spans: []TraceSpan{}}
	for _, rs := range got.Trace.ResourceSpans {
		service := serviceOf(rs.Resource.Attributes)
		for _, ss := range rs.ScopeSpans {
			if !inScope.MatchString(service) {
				out.Hidden += len(ss.Spans)
				continue
			}
			for _, s := range ss.Spans {
				start, end := unixNano(s.StartTimeUnixNano), unixNano(s.EndTimeUnixNano)
				span := TraceSpan{SpanID: spanID(s.SpanID), ParentSpanID: spanID(s.ParentSpanID), Service: service,
					Name: Redact(s.Name), Kind: trimEnum(s.Kind, "SPAN_KIND_"), Start: start, DurationMs: millis(end.Sub(start)),
					Status: trimEnum(s.Status.Code, "STATUS_CODE_"), StatusMessage: Redact(s.Status.Message), Attributes: attributes(s.Attributes)}
				for _, e := range s.Events {
					span.Events = append(span.Events, SpanEvent{Name: Redact(e.Name), Time: unixNano(e.TimeUnixNano), Attributes: attributes(e.Attributes)})
				}
				out.Spans = append(out.Spans, span)
			}
		}
	}
	if len(out.Spans) == 0 {
		httpx.WriteProblem(w, req, notFound)
		return
	}
	sort.SliceStable(out.Spans, func(i, j int) bool { return out.Spans[i].Start.Before(out.Spans[j].Start) })
	if len(out.Spans) > SpansMax {
		out.Cut = len(out.Spans) - SpansMax
		out.Spans = out.Spans[:SpansMax]
	}
	_ = httpx.WriteJSON(w, out)
}

// LogLine is one log line a search found.
type LogLine struct {
	Time    time.Time `json:"time"`
	Service string    `json:"service"`
	Level   string    `json:"level,omitempty"`
	Line    string    `json:"line"`
	TraceID string    `json:"trace_id,omitempty"`
	SpanID  string    `json:"span_id,omitempty"`
	Pod     string    `json:"pod,omitempty"`
}

// LogSearch is the answer of GET /api/v1/observability/logs.
type LogSearch struct {
	Lines []LogLine `json:"lines"`
	Query string    `json:"query"`
	Since time.Time `json:"since"`
	Until time.Time `json:"until"`
	// More is true when the search found as many lines as limit: there may be more, older.
	More bool `json:"more"`
}

type lokiAnswer struct {
	Data struct {
		Result []struct {
			Stream map[string]string `json:"stream"`
			Values [][2]string       `json:"values"`
		} `json:"result"`
	} `json:"data"`
}

func firstOf(labels map[string]string, keys ...string) string {
	for _, k := range keys {
		if v := labels[k]; v != "" {
			return v
		}
	}
	return ""
}

func (r *Reader) searchLogs(w http.ResponseWriter, req *http.Request) {
	if r.Settings.Loki == nil {
		httpx.WriteProblem(w, req, unset("log"))
		return
	}
	q := req.URL.Query()
	win, issues := readWindow(q, r.now())
	limit, is := readLimit(q, LogLimitDefault, LogLimitMax)
	issues = append(issues, is...)
	query, is := logQuery(q)
	issues = append(issues, is...)
	if len(issues) > 0 {
		httpx.WriteProblem(w, req, httpx.Invalid(issues...))
		return
	}
	header := http.Header{}
	if r.Settings.LokiTenant != "" {
		header.Set("X-Scope-OrgID", r.Settings.LokiTenant)
	}
	var got lokiAnswer
	missing, p := r.get(req.Context(), "log", r.Settings.Loki, "/loki/api/v1/query_range", url.Values{
		"query":     {query},
		"start":     {strconv.FormatInt(win.since.UnixNano(), 10)},
		"end":       {strconv.FormatInt(win.until.UnixNano(), 10)},
		"limit":     {strconv.Itoa(limit)},
		"direction": {"backward"},
	}, header, &got)
	if missing {
		p = noSearch("log")
	}
	if p != nil {
		httpx.WriteProblem(w, req, p)
		return
	}
	out := LogSearch{Lines: []LogLine{}, Query: query, Since: win.since.UTC(), Until: win.until.UTC()}
	for _, s := range got.Data.Result {
		service := s.Stream["service_name"]
		if !inScope.MatchString(service) {
			continue
		}
		for _, v := range s.Values {
			full := redact(v[1])
			// A line that holds contains only before redaction is left out, so a search cannot
			// tell whether a guessed secret is in a line. The whole line is searched, not its cut.
			if contains := q.Get("contains"); contains != "" && !strings.Contains(full, contains) {
				continue
			}
			out.Lines = append(out.Lines, LogLine{Time: unixNano(v[0]), Service: service,
				Level: firstOf(s.Stream, "detected_level", "level", "severity_text"), Line: cut(full),
				TraceID: s.Stream["trace_id"], SpanID: s.Stream["span_id"], Pod: firstOf(s.Stream, "k8s_pod_name", "pod")})
		}
	}
	sort.SliceStable(out.Lines, func(i, j int) bool { return out.Lines[i].Time.After(out.Lines[j].Time) })
	// Counted after the lines left out above, so more says nothing of them either.
	out.More = len(out.Lines) >= limit
	if len(out.Lines) > limit {
		out.Lines = out.Lines[:limit]
	}
	_ = httpx.WriteJSON(w, out)
}
