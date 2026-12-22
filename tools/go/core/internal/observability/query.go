package observability

import (
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	// WindowDefault is how far back a search reads with no since.
	WindowDefault = time.Hour
	// WindowMax is the longest window one search reads.
	WindowMax = 24 * time.Hour
	// TraceLimitDefault and TraceLimitMax bound the traces one search answers.
	TraceLimitDefault, TraceLimitMax = 20, 100
	// SpansPerTraceMax is the most matching spans a search answers for one trace.
	SpansPerTraceMax = 10
	// LogLimitDefault and LogLimitMax bound the log lines one search answers.
	LogLimitDefault, LogLimitMax = 100, 1000
	// AttributesMax is the most attribute filters one trace search takes.
	AttributesMax = 10
	// TextMax is the longest filter text, in characters.
	TextMax = 200
)

var (
	// serviceName is a service a search may name: inside Scope, and a plain name.
	serviceName = regexp.MustCompile(`^scadbuddy[A-Za-z0-9._-]{0,80}$`)
	// attributeKey is an attribute filter's key, with an optional span. or resource. scope.
	attributeKey = regexp.MustCompile(`^(?:(span|resource)\.)?([A-Za-z_][A-Za-z0-9_.-]{0,99})$`)
	// hexID is a trace id as Tempo's search writes it: hex, its leading zeros sometimes dropped.
	hexID = regexp.MustCompile(`^[0-9a-fA-F]{1,32}$`)
	// levels are the spellings of each level a service may write, which Loki keeps as written
	// (Python's logging writes WARNING and CRITICAL, Go's slog WARN and ERROR).
	levels = map[string]string{
		"trace": "trace", "debug": "debug", "info": "info", "warn": "warn|warning", "warning": "warn|warning",
		"error": "error", "critical": "critical|fatal", "fatal": "critical|fatal",
	}
)

// window is the time a search reads.
type window struct{ since, until time.Time }

// readWindow reads since (an RFC 3339 time, or a Go duration before until such as 30m) and
// until (an RFC 3339 time; now when empty).
func readWindow(q url.Values, now time.Time) (window, []httpx.Issue) {
	var issues []httpx.Issue
	w := window{until: now}
	if s := q.Get("until"); s != "" {
		t, err := time.Parse(time.RFC3339, s)
		if err != nil {
			issues = append(issues, issue("until", "until is an RFC 3339 time"))
		} else {
			w.until = t
		}
	}
	w.since = w.until.Add(-WindowDefault)
	if s := q.Get("since"); s != "" {
		if d, err := time.ParseDuration(s); err == nil && d > 0 {
			w.since = w.until.Add(-d)
		} else if t, err := time.Parse(time.RFC3339, s); err == nil {
			w.since = t
		} else {
			issues = append(issues, issue("since", "since is an RFC 3339 time or a duration such as 30m"))
		}
	}
	if len(issues) == 0 {
		switch {
		case !w.since.Before(w.until):
			issues = append(issues, issue("since", "since is before until"))
		case w.until.Sub(w.since) > WindowMax:
			issues = append(issues, issue("since", fmt.Sprintf("a search reads at most %s", WindowMax)))
		}
	}
	return w, issues
}

func issue(field, msg string) httpx.Issue {
	return httpx.Issue{Loc: []string{"query", field}, Msg: msg}
}

// readLimit reads limit, from 1 to max; def when empty.
func readLimit(q url.Values, def, max int) (int, []httpx.Issue) {
	s := q.Get("limit")
	if s == "" {
		return def, nil
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 1 || n > max {
		return 0, []httpx.Issue{issue("limit", fmt.Sprintf("limit is 1 to %d", max))}
	}
	return n, nil
}

// readText reads a free-text filter of at most TextMax characters.
func readText(q url.Values, field string) (string, []httpx.Issue) {
	s := q.Get(field)
	if len([]rune(s)) > TextMax {
		return "", []httpx.Issue{issue(field, fmt.Sprintf("%s is at most %d characters", field, TextMax))}
	}
	return s, nil
}

// readService reads service, a name inside Scope.
func readService(q url.Values) (string, []httpx.Issue) {
	s := q.Get("service")
	if s != "" && !serviceName.MatchString(s) {
		return "", []httpx.Issue{issue("service", "service is one of ScadBuddy's own, named scadbuddy…")}
	}
	return s, nil
}

// readTraceID reads a trace id: 1 to 32 hex digits, answered as 32 lower-case ones.
func readTraceID(s string) (string, bool) {
	if !hexID.MatchString(s) {
		return "", false
	}
	return strings.Repeat("0", 32-len(s)) + strings.ToLower(s), true
}

// traceQuery is the TraceQL of a trace search. Every string is a Go-quoted literal, which
// TraceQL's lexer reads with strconv.Unquote.
func traceQuery(q url.Values) (string, []httpx.Issue) {
	var issues []httpx.Issue
	conds := []string{"resource.service.name =~ " + strconv.Quote(Scope)}
	service, is := readService(q)
	issues = append(issues, is...)
	if service != "" {
		conds = append(conds, "resource.service.name = "+strconv.Quote(service))
	}
	name, is := readText(q, "name")
	issues = append(issues, is...)
	if name != "" && secretShaped(name) {
		issues = append(issues, issue("name", "a name that holds a secret cannot be searched"))
	} else if name != "" {
		conds = append(conds, "name = "+strconv.Quote(name))
	}
	switch q.Get("status") {
	case "":
	case "error", "ok", "unset":
		conds = append(conds, "status = "+q.Get("status"))
	default:
		issues = append(issues, issue("status", "status is error, ok or unset"))
	}
	if s := q.Get("min_duration_ms"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 0 || n > 86_400_000 {
			issues = append(issues, issue("min_duration_ms", "min_duration_ms is 0 to 86400000"))
		} else {
			conds = append(conds, fmt.Sprintf("duration >= %dms", n))
		}
	}
	attrs := q["attribute"]
	if len(attrs) > AttributesMax {
		issues = append(issues, issue("attribute", fmt.Sprintf("at most %d attribute filters", AttributesMax)))
		attrs = nil
	}
	for _, a := range attrs {
		key, value, ok := strings.Cut(a, "=")
		m := attributeKey.FindStringSubmatch(key)
		if ok && m != nil && SecretKey(m[2]) {
			// A match on a secret's value would tell whether a guess is right.
			issues = append(issues, issue("attribute", "an attribute whose key names a secret cannot be searched"))
			continue
		}
		if !ok || m == nil || len([]rune(value)) > TextMax {
			issues = append(issues, issue("attribute", "an attribute filter is key=value, the key letters, digits, _ . and -, with an optional span. or resource. before it"))
			continue
		}
		if secretShaped(value) {
			issues = append(issues, issue("attribute", "an attribute value that holds a secret cannot be searched"))
			continue
		}
		conds = append(conds, attributeCond(m[1], m[2], value))
	}
	// select adds each matching span's name, which a search answer leaves out otherwise.
	return "{ " + strings.Join(conds, " && ") + " } | select(name)", issues
}

// secretShaped is whether redaction changes s: a match on it would tell whether a guessed secret
// is right, though the answer shows it redacted.
func secretShaped(s string) bool { return redact(s) != s }

// attributeCond is the TraceQL of attribute key = value in scope (span, resource, or either when
// empty). TraceQL's lexer reads a - in a bare name as minus, so a key that holds one is quoted
// (`span."key"`; the key is letters, digits, _ . and - only, so it needs no escape). With no
// scope, TraceQL's .key matches a span's or its resource's attribute; a quoted name takes a
// scope, so it is asked of both.
func attributeCond(scope, key, value string) string {
	v := strconv.Quote(value)
	if !strings.Contains(key, "-") {
		return scope + "." + key + " = " + v
	}
	if scope != "" {
		return scope + `."` + key + `" = ` + v
	}
	return `(span."` + key + `" = ` + v + ` || resource."` + key + `" = ` + v + `)`
}

// logQuery is the LogQL of a log search. Strings are Go-quoted, as LogQL reads them.
func logQuery(q url.Values) (string, []httpx.Issue) {
	var issues []httpx.Issue
	selector := []string{"service_name=~" + strconv.Quote(Scope)}
	service, is := readService(q)
	issues = append(issues, is...)
	if service != "" {
		selector = append(selector, "service_name="+strconv.Quote(service))
	}
	query := "{" + strings.Join(selector, ", ") + "}"
	contains, is := readText(q, "contains")
	issues = append(issues, is...)
	if contains != "" {
		query += " |= " + strconv.Quote(contains)
	}
	if s := q.Get("level"); s != "" {
		level, ok := levels[strings.ToLower(s)]
		if !ok {
			issues = append(issues, issue("level", "level is trace, debug, info, warn, error or critical"))
		} else {
			// Loki keeps the level as the service wrote it: ERROR from one, error from another.
			query += " | detected_level=~" + strconv.Quote("(?i)^(?:"+level+")$")
		}
	}
	if s := q.Get("trace_id"); s != "" {
		id, ok := readTraceID(s)
		if !ok {
			issues = append(issues, issue("trace_id", "trace_id is up to 32 hex digits"))
		} else {
			query += " | trace_id=" + strconv.Quote(id)
		}
	}
	return query, issues
}
