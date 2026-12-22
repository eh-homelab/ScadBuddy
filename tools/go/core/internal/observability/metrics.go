package observability

import (
	"fmt"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	// MetricLimitDefault and MetricLimitMax bound the metric names one list answers.
	MetricLimitDefault, MetricLimitMax = 100, 500
	// SeriesSample is the most series a metric's read takes to answer its labels.
	SeriesSample = 200
	// LabelValuesMax is the most values a metric's read answers for one label.
	LabelValuesMax = 20
	// SeriesLimitDefault and SeriesLimitMax bound the series one query answers.
	SeriesLimitDefault, SeriesLimitMax = 20, 100
	// PointsMax is the most points one series of a range query answers: the step grows to keep it.
	PointsMax = 120
	// RangeDefault is a range function's window with no range; RangeMax is its longest.
	RangeDefault, RangeMax = 5 * time.Minute, time.Hour
	// MatchersMax is the most label filters one query takes, and ByMax the most labels it groups by.
	MatchersMax, ByMax = 10, 10
	// LabelScanMax is the most values of one label a filter is judged on.
	LabelScanMax = 200
	// metricScope keeps every PromQL selector to ScadBuddy's services: OTLP's service.name is the
	// series' job label.
	metricScope = `job=~"` + Scope + `"`
)

var (
	// metricName is a PromQL metric name, or the start of one.
	metricName = regexp.MustCompile(`^[A-Za-z_:][A-Za-z0-9_:]{0,199}$`)
	// labelName is a label name; a query may not filter or group by one that starts with __.
	labelName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,99}$`)
	// matcher is a label filter: key, then =, !=, =~ or !~, then the value.
	matcher = regexp.MustCompile(`^([A-Za-z_][A-Za-z0-9_]{0,99})(=~|!~|!=|=)(.*)$`)
	// rangeFns are the range functions a query may apply; quantile is histogram_quantile's.
	rangeFns = map[string]bool{"rate": true, "increase": true, "delta": true, "avg_over_time": true,
		"max_over_time": true, "min_over_time": true, "quantile": true}
	aggs = map[string]bool{"sum": true, "avg": true, "max": true, "min": true, "count": true}
)

// metricMatch is the series selector of name (or of every name when empty) for a list or a read:
// in Scope, of service when set, and of names starting with prefix when set.
func metricMatch(service, name, prefix string) string {
	conds := []string{metricScope}
	if service != "" {
		conds = append(conds, "job="+strconv.Quote(service))
	}
	if name != "" {
		conds = append(conds, "__name__="+strconv.Quote(name))
	}
	if prefix != "" {
		conds = append(conds, "__name__=~"+strconv.Quote(regexp.QuoteMeta(prefix)+".*"))
	}
	return "{" + strings.Join(conds, ", ") + "}"
}

// MetricInfo is one metric a list found.
type MetricInfo struct {
	Name string `json:"name"`
	Type string `json:"type,omitempty"`
	Help string `json:"help,omitempty"`
	Unit string `json:"unit,omitempty"`
}

// MetricList is the answer of GET /api/v1/observability/metrics.
type MetricList struct {
	Metrics []MetricInfo `json:"metrics"`
	Since   time.Time    `json:"since"`
	Until   time.Time    `json:"until"`
	// More is true when there are more names than limit.
	More bool `json:"more"`
}

type promAnswer[T any] struct {
	Data     T        `json:"data"`
	Warnings []string `json:"warnings"`
}

type metadata map[string][]struct {
	Type string `json:"type"`
	Help string `json:"help"`
	Unit string `json:"unit"`
}

// suffixes are the series a histogram, a summary or a counter writes beside its metadata's name.
var suffixes = []string{"_bucket", "_count", "_sum", "_total", "_created"}

func (m metadata) of(name string) (string, string, string, bool) {
	for _, n := range append([]string{name}, trimmed(name)...) {
		if e := m[n]; len(e) > 0 {
			return e[0].Type, e[0].Help, e[0].Unit, true
		}
	}
	return "", "", "", false
}

func trimmed(name string) []string {
	var out []string
	for _, s := range suffixes {
		if base, ok := strings.CutSuffix(name, s); ok && base != "" {
			out = append(out, base)
		}
	}
	return out
}

func (r *Reader) promHeader() http.Header {
	h := http.Header{}
	if r.Settings.PrometheusTenant != "" {
		h.Set("X-Scope-OrgID", r.Settings.PrometheusTenant)
	}
	return h
}

func (r *Reader) listMetrics(w http.ResponseWriter, req *http.Request) {
	if r.Settings.Prometheus == nil {
		httpx.WriteProblem(w, req, unset("metric"))
		return
	}
	q := req.URL.Query()
	win, issues := readWindow(q, r.now())
	limit, is := readLimit(q, MetricLimitDefault, MetricLimitMax)
	issues = append(issues, is...)
	service, is := readService(q)
	issues = append(issues, is...)
	prefix := q.Get("prefix")
	if prefix != "" && !metricName.MatchString(prefix) {
		issues = append(issues, issue("prefix", "prefix is the start of a metric name: letters, digits, _ and :"))
	}
	if len(issues) > 0 {
		httpx.WriteProblem(w, req, httpx.Invalid(issues...))
		return
	}
	var names promAnswer[[]string]
	missing, p := r.get(req.Context(), "metric", r.Settings.Prometheus, "/api/v1/label/__name__/values", url.Values{
		"match[]": {metricMatch(service, "", prefix)},
		"start":   {strconv.FormatInt(win.since.Unix(), 10)},
		"end":     {strconv.FormatInt(win.until.Unix(), 10)},
		"limit":   {strconv.Itoa(limit + 1)},
	}, r.promHeader(), &names)
	if missing {
		p = noSearch("metric")
	}
	if p != nil {
		httpx.WriteProblem(w, req, p)
		return
	}
	sort.Strings(names.Data)
	out := MetricList{Metrics: []MetricInfo{}, Since: win.since.UTC(), Until: win.until.UTC()}
	if len(names.Data) > limit {
		out.More, names.Data = true, names.Data[:limit]
	}
	// The metadata is read whole, one entry a name: the help text the services wrote, a name's
	// type and unit. A store that does not answer it still answers the names.
	var meta promAnswer[metadata]
	if _, p := r.get(req.Context(), "metric", r.Settings.Prometheus, "/api/v1/metadata",
		url.Values{"limit_per_metric": {"1"}}, r.promHeader(), &meta); p != nil {
		meta.Data = nil
	}
	for _, n := range names.Data {
		if !metricName.MatchString(n) {
			continue
		}
		info := MetricInfo{Name: n}
		if t, h, u, ok := meta.Data.of(n); ok {
			info.Type, info.Help, info.Unit = t, Redact(h), u
		}
		out.Metrics = append(out.Metrics, info)
	}
	_ = httpx.WriteJSON(w, out)
}

// MetricLabel is one label of a metric's series, with values seen.
type MetricLabel struct {
	Name   string   `json:"name"`
	Values []string `json:"values"`
	// More is true when the label had more values than LabelValuesMax.
	More bool `json:"more"`
}

// Metric is the answer of GET /api/v1/observability/metrics/{name}.
type Metric struct {
	MetricInfo
	Labels []MetricLabel `json:"labels"`
	// Series is how many series the read took; Sampled is true when there were more than SeriesSample.
	Series  int       `json:"series"`
	Sampled bool      `json:"sampled"`
	Since   time.Time `json:"since"`
	Until   time.Time `json:"until"`
}

func readMetricName(req *http.Request) (string, *httpx.Problem) {
	name := req.PathValue("name")
	if !metricName.MatchString(name) {
		return "", httpx.Invalid(httpx.Issue{Loc: []string{"path", "name"}, Msg: "name is a metric name: letters, digits, _ and :"})
	}
	return name, nil
}

// usable is a label a query may filter or group by.
func usable(label string) bool {
	return labelName.MatchString(label) && !strings.HasPrefix(label, "__")
}

func (r *Reader) getMetric(w http.ResponseWriter, req *http.Request) {
	if r.Settings.Prometheus == nil {
		httpx.WriteProblem(w, req, unset("metric"))
		return
	}
	name, p := readMetricName(req)
	if p != nil {
		httpx.WriteProblem(w, req, p)
		return
	}
	q := req.URL.Query()
	win, issues := readWindow(q, r.now())
	service, is := readService(q)
	issues = append(issues, is...)
	if len(issues) > 0 {
		httpx.WriteProblem(w, req, httpx.Invalid(issues...))
		return
	}
	var series promAnswer[[]map[string]string]
	missing, p := r.get(req.Context(), "metric", r.Settings.Prometheus, "/api/v1/series", url.Values{
		"match[]": {metricMatch(service, name, "")},
		"start":   {strconv.FormatInt(win.since.Unix(), 10)},
		"end":     {strconv.FormatInt(win.until.Unix(), 10)},
		"limit":   {strconv.Itoa(SeriesSample + 1)},
	}, r.promHeader(), &series)
	if missing {
		p = noSearch("metric")
	}
	if p != nil {
		httpx.WriteProblem(w, req, p)
		return
	}
	notFound := problem(http.StatusNotFound, "No series of ScadBuddy's has this name in the window.", "metric_not_found")
	out := Metric{MetricInfo: MetricInfo{Name: name}, Labels: []MetricLabel{}, Since: win.since.UTC(), Until: win.until.UTC()}
	if len(series.Data) > SeriesSample {
		out.Sampled, series.Data = true, series.Data[:SeriesSample]
	}
	values := map[string]map[string]bool{}
	for _, s := range series.Data {
		if s["__name__"] != name || !inScope.MatchString(s["job"]) {
			continue
		}
		out.Series++
		for k, v := range s {
			if k == "__name__" {
				continue
			}
			if values[k] == nil {
				values[k] = map[string]bool{}
			}
			values[k][labelValue(k, v)] = true
		}
	}
	if out.Series == 0 {
		httpx.WriteProblem(w, req, notFound)
		return
	}
	for k, vs := range values {
		l := MetricLabel{Name: k, Values: make([]string, 0, len(vs))}
		for v := range vs {
			l.Values = append(l.Values, v)
		}
		sort.Strings(l.Values)
		if len(l.Values) > LabelValuesMax {
			l.More, l.Values = true, l.Values[:LabelValuesMax]
		}
		out.Labels = append(out.Labels, l)
	}
	sort.Slice(out.Labels, func(i, j int) bool { return out.Labels[i].Name < out.Labels[j].Name })
	// The metadata is kept under the name the service gave, which a histogram's or a counter's
	// series extend; a store that does not answer it still answers the labels.
	for _, n := range append([]string{name}, trimmed(name)...) {
		var meta promAnswer[metadata]
		if _, p := r.get(req.Context(), "metric", r.Settings.Prometheus, "/api/v1/metadata", url.Values{"metric": {n}, "limit_per_metric": {"1"}}, r.promHeader(), &meta); p != nil {
			break
		}
		if t, h, u, ok := meta.Data.of(n); ok {
			out.Type, out.Help, out.Unit = t, Redact(h), u
			break
		}
	}
	_ = httpx.WriteJSON(w, out)
}

// labelValue is v for the answer: a secret key's value is Redacted, and every value passes Redact.
func labelValue(key, v string) string {
	if SecretKey(key) {
		return Redacted
	}
	return Redact(v)
}

// labelFilter is one label filter of a query: key, op (=, !=, =~ or !~) and value; re is a
// regex filter's value, anchored.
type labelFilter struct {
	key, op, value string
	re             *regexp.Regexp
}

// readFilters reads a query's label filters.
func readFilters(q url.Values) ([]labelFilter, []httpx.Issue) {
	var issues []httpx.Issue
	labels := q["label"]
	if len(labels) > MatchersMax {
		return nil, []httpx.Issue{issue("label", fmt.Sprintf("at most %d label filters", MatchersMax))}
	}
	var out []labelFilter
	for _, l := range labels {
		m := matcher.FindStringSubmatch(l)
		switch {
		case m == nil || !usable(m[1]) || len([]rune(m[3])) > TextMax:
			issues = append(issues, issue("label", "a label filter is key=value, key!=value, key=~regex or key!~regex; the key letters, digits and _, not __name__"))
		case SecretKey(m[1]):
			issues = append(issues, issue("label", "a label whose key names a secret cannot be filtered"))
		case secretShaped(m[3]):
			issues = append(issues, issue("label", "a label value that holds a secret cannot be filtered"))
		default:
			f := labelFilter{key: m[1], op: m[2], value: m[3]}
			if m[2] == "=~" || m[2] == "!~" {
				re, err := regexp.Compile("^(?:" + m[3] + ")$")
				if err != nil {
					issues = append(issues, issue("label", "a label regex is RE2"))
					continue
				}
				f.re = re
			}
			out = append(out, f)
		}
	}
	return out, issues
}

// filterValue is v as a filter judges it: labelValue before the cut to MaxValueRunes, so a
// value past the cut is judged whole.
func filterValue(key, v string) string {
	if SecretKey(key) {
		return Redacted
	}
	return redact(v)
}

// matches says whether a label value, as a filter judges it (filterValue), passes the filter's
// positive form (= or =~).
func (f labelFilter) matches(shown string) bool {
	if f.re == nil {
		return shown == f.value
	}
	return f.re.MatchString(shown)
}

// resolve is the filter as a PromQL matcher over the label's raw values in the window. The
// filter is judged on each value as answered, redacted, so a filter cannot test a guess at a
// value the answer hides: the store is asked for the raw values the filter passes, by name.
// none is true when a positive filter passes no value, so the query can answer nothing.
func (r *Reader) resolve(req *http.Request, f labelFilter, name, service string, win window) (string, bool, *httpx.Problem) {
	var values promAnswer[[]string]
	missing, p := r.get(req.Context(), "metric", r.Settings.Prometheus, "/api/v1/label/"+f.key+"/values", url.Values{
		"match[]": {metricMatch(service, name, "")},
		"start":   {strconv.FormatInt(win.since.Unix(), 10)},
		"end":     {strconv.FormatInt(win.until.Unix(), 10)},
		"limit":   {strconv.Itoa(LabelScanMax + 1)},
	}, r.promHeader(), &values)
	if missing {
		p = noSearch("metric")
	}
	if p != nil {
		return "", false, p
	}
	if len(values.Data) > LabelScanMax {
		return "", false, httpx.Invalid(issue("label", fmt.Sprintf(
			"%s has more than %d values in the window: name a service or a shorter window", f.key, LabelScanMax)))
	}
	var passed []string
	if f.matches("") {
		passed = append(passed, "")
	}
	for _, v := range values.Data {
		if v != "" && f.matches(filterValue(f.key, v)) {
			passed = append(passed, regexp.QuoteMeta(v))
		}
	}
	negative := strings.HasPrefix(f.op, "!")
	switch {
	case len(passed) == 0 && negative:
		return "", false, nil
	case len(passed) == 0:
		return "", true, nil
	}
	op := "=~"
	if negative {
		op = "!~"
	}
	return f.key + op + strconv.Quote("^(?:"+strings.Join(passed, "|")+")$"), false, nil
}

// metricQuery is the PromQL of a query of name: the selector of Scope, service and matchers,
// then the range function, the quantile and the aggregate q names. Strings are Go-quoted, as
// PromQL reads them.
func metricQuery(name, service string, matchers []string, q url.Values) (string, []httpx.Issue) {
	var issues []httpx.Issue
	conds := []string{metricScope}
	if service != "" {
		conds = append(conds, "job="+strconv.Quote(service))
	}
	for _, m := range matchers {
		if m != "" {
			conds = append(conds, m)
		}
	}
	expr := name + "{" + strings.Join(conds, ", ") + "}"

	rng := RangeDefault
	if s := q.Get("range"); s != "" {
		d, err := time.ParseDuration(s)
		if err != nil || d < time.Second || d > RangeMax {
			issues = append(issues, issue("range", fmt.Sprintf("range is a duration from 1s to %s", RangeMax)))
		} else {
			rng = d
		}
	}
	by := q["by"]
	if len(by) > ByMax {
		issues = append(issues, issue("by", fmt.Sprintf("at most %d labels to group by", ByMax)))
		by = nil
	}
	for _, b := range by {
		if !usable(b) {
			issues = append(issues, issue("by", "a label to group by is letters, digits and _, not __name__"))
		}
	}
	agg := q.Get("agg")
	if agg != "" && !aggs[agg] {
		issues = append(issues, issue("agg", "agg is sum, avg, max, min or count"))
	}
	if len(by) > 0 && agg == "" && q.Get("fn") != "quantile" {
		issues = append(issues, issue("by", "by groups an agg: name agg too"))
	}
	window := "[" + promDuration(rng) + "]"
	switch fn := q.Get("fn"); {
	case fn == "":
	case !rangeFns[fn]:
		issues = append(issues, issue("fn", "fn is rate, increase, delta, avg_over_time, max_over_time, min_over_time or quantile"))
	case fn == "quantile":
		phi, err := strconv.ParseFloat(q.Get("quantile"), 64)
		if err != nil || phi < 0 || phi > 1 {
			issues = append(issues, issue("quantile", "quantile is 0 to 1, such as 0.95"))
		}
		if !strings.HasSuffix(name, "_bucket") {
			issues = append(issues, issue("fn", "quantile reads a histogram's _bucket series"))
		}
		if agg != "" && agg != "sum" {
			issues = append(issues, issue("agg", "a quantile sums its buckets: agg is sum or none"))
		}
		group := []string{"le"}
		for _, b := range by {
			if b != "le" {
				group = append(group, b)
			}
		}
		return fmt.Sprintf("histogram_quantile(%s, sum by (%s) (rate(%s%s)))",
			strconv.FormatFloat(phi, 'g', -1, 64), strings.Join(group, ", "), expr, window), issues
	default:
		expr = fn + "(" + expr + window + ")"
	}
	if agg != "" {
		if len(by) > 0 {
			expr = agg + " by (" + strings.Join(by, ", ") + ") (" + expr + ")"
		} else {
			expr = agg + "(" + expr + ")"
		}
	}
	return expr, issues
}

// stepFor is the shortest step, in whole seconds, that keeps a range of span to PointsMax points.
func stepFor(span time.Duration) time.Duration {
	secs := (int64(span/time.Second) + PointsMax - 1) / PointsMax
	return time.Duration(max(secs, 1)) * time.Second
}

// promDuration is d in PromQL's form: whole seconds.
func promDuration(d time.Duration) string { return strconv.FormatInt(int64(d/time.Second), 10) + "s" }

// Series is one series a query answered.
type Series struct {
	Labels map[string]string `json:"labels"`
	// Last, Min, Max and Avg are over the series' finite values; nil when it has none.
	Last *float64 `json:"last"`
	Min  *float64 `json:"min"`
	Max  *float64 `json:"max"`
	Avg  *float64 `json:"avg"`
	// Points are [unix seconds, value] pairs, a value null where it is not finite. An instant
	// query answers none.
	Points [][2]any `json:"points,omitempty"`
}

// MetricQueryAnswer is the answer of GET /api/v1/observability/metrics/{name}/query.
type MetricQueryAnswer struct {
	// Query is the PromQL with the caller's own label filters. The store is asked the same
	// query with each filter resolved to the raw values it passed (Reader.resolve), which the
	// answer never shows.
	Query   string    `json:"query"`
	Instant bool      `json:"instant"`
	Since   time.Time `json:"since"`
	Until   time.Time `json:"until"`
	// StepSeconds is a range query's step: the asked one, or longer to keep PointsMax.
	StepSeconds int64    `json:"step_seconds,omitempty"`
	Series      []Series `json:"series"`
	// Series are by their max, largest first, then by labels. CutSeries counts the series past
	// limit, which are not answered.
	CutSeries int `json:"cut_series"`
}

type promResult struct {
	Data struct {
		Result []struct {
			Metric map[string]string `json:"metric"`
			Value  [2]any            `json:"value"`
			Values [][2]any          `json:"values"`
		} `json:"result"`
	} `json:"data"`
}

// sample reads a [time, "value"] pair as Prometheus writes it.
func sample(p [2]any) (float64, float64, bool) {
	t, ok := p[0].(float64)
	s, ok2 := p[1].(string)
	if !ok || !ok2 {
		return 0, 0, false
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0, 0, false
	}
	return t, v, true
}

func (r *Reader) queryMetric(w http.ResponseWriter, req *http.Request) {
	if r.Settings.Prometheus == nil {
		httpx.WriteProblem(w, req, unset("metric"))
		return
	}
	name, p := readMetricName(req)
	if p != nil {
		httpx.WriteProblem(w, req, p)
		return
	}
	q := req.URL.Query()
	win, issues := readWindow(q, r.now())
	limit, is := readLimit(q, SeriesLimitDefault, SeriesLimitMax)
	issues = append(issues, is...)
	service, is := readService(q)
	issues = append(issues, is...)
	filters, is := readFilters(q)
	issues = append(issues, is...)
	// The query is checked once before any filter is resolved, so a bad query asks the store
	// nothing.
	_, is = metricQuery(name, service, nil, q)
	issues = append(issues, is...)
	instant := false
	switch q.Get("instant") {
	case "", "false":
	case "true":
		instant = true
	default:
		issues = append(issues, issue("instant", "instant is true or false"))
	}
	step := stepFor(win.until.Sub(win.since))
	if s := q.Get("step"); s != "" {
		d, err := time.ParseDuration(s)
		if err != nil || d < time.Second {
			issues = append(issues, issue("step", "step is a duration of 1s or more"))
		} else if d = d.Truncate(time.Second); d > step {
			step = d
		}
	}
	if len(issues) > 0 {
		httpx.WriteProblem(w, req, httpx.Invalid(issues...))
		return
	}
	matchers := make([]string, 0, len(filters))
	none := false
	for _, f := range filters {
		m, empty, p := r.resolve(req, f, name, service, win)
		if p != nil {
			httpx.WriteProblem(w, req, p)
			return
		}
		none = none || empty
		matchers = append(matchers, m)
	}
	query, _ := metricQuery(name, service, matchers, q)
	shown := make([]string, 0, len(filters))
	for _, f := range filters {
		shown = append(shown, f.key+f.op+strconv.Quote(f.value))
	}
	shownQuery, _ := metricQuery(name, service, shown, q)
	out := MetricQueryAnswer{Query: shownQuery, Instant: instant, Since: win.since.UTC(), Until: win.until.UTC(), Series: []Series{}}
	if !instant {
		out.StepSeconds = int64(step / time.Second)
	}
	if none {
		_ = httpx.WriteJSON(w, out)
		return
	}
	var got promResult
	path, params := "/api/v1/query_range", url.Values{
		"query": {query},
		"start": {strconv.FormatInt(win.since.Unix(), 10)},
		"end":   {strconv.FormatInt(win.until.Unix(), 10)},
		"step":  {strconv.FormatInt(int64(step/time.Second), 10)},
	}
	if instant {
		path, params = "/api/v1/query", url.Values{"query": {query}, "time": {strconv.FormatInt(win.until.Unix(), 10)}}
	}
	// A resolved filter can name many values, so the query goes as a form body, not in the URL.
	missing, p := r.postForm(req.Context(), "metric", r.Settings.Prometheus, path, params, r.promHeader(), &got)
	if missing {
		p = noSearch("metric")
	}
	if p != nil {
		httpx.WriteProblem(w, req, p)
		return
	}
	for _, res := range got.Data.Result {
		// An aggregate that keeps job keeps it in Scope; one that drops it is of the scoped series.
		if job, ok := res.Metric["job"]; ok && !inScope.MatchString(job) {
			continue
		}
		s := Series{Labels: map[string]string{}}
		for k, v := range res.Metric {
			s.Labels[k] = labelValue(k, v)
		}
		points := res.Values
		if instant {
			points = [][2]any{res.Value}
		}
		var n int
		var sum float64
		for _, pt := range points {
			t, v, ok := sample(pt)
			if !ok {
				continue
			}
			finite := !math.IsNaN(v) && !math.IsInf(v, 0)
			if !instant {
				if finite {
					s.Points = append(s.Points, [2]any{int64(t), v})
				} else {
					s.Points = append(s.Points, [2]any{int64(t), nil})
				}
			}
			if !finite {
				continue
			}
			if s.Min == nil || v < *s.Min {
				s.Min = &v
			}
			if s.Max == nil || v > *s.Max {
				s.Max = &v
			}
			s.Last = &v
			n++
			sum += v
		}
		if n > 0 {
			avg := sum / float64(n)
			s.Avg = &avg
		}
		out.Series = append(out.Series, s)
	}
	// The largest series come first, so a cut keeps them; a series with no finite value comes last.
	sort.SliceStable(out.Series, func(i, j int) bool {
		a, b := out.Series[i], out.Series[j]
		if (a.Max == nil) != (b.Max == nil) {
			return b.Max == nil
		}
		if a.Max != nil && *a.Max != *b.Max {
			return *a.Max > *b.Max
		}
		return labelKey(a.Labels) < labelKey(b.Labels)
	})
	if len(out.Series) > limit {
		out.CutSeries, out.Series = len(out.Series)-limit, out.Series[:limit]
	}
	_ = httpx.WriteJSON(w, out)
}

func labelKey(labels map[string]string) string {
	keys := make([]string, 0, len(labels))
	for k := range labels {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, k := range keys {
		b.WriteString(k + "=" + labels[k] + "\x00")
	}
	return b.String()
}
