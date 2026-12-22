package observability

import (
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// prometheus is a fake Prometheus API: each path answers its body, and any other path fails
// the test.
func prometheus(t *testing.T, answers map[string]string) (*store, *url.URL) {
	t.Helper()
	return newStore(t, func(w http.ResponseWriter, r *http.Request) {
		// The form is read here, while the body is open, so a test reads it from r.Form.
		if err := r.ParseForm(); err != nil {
			t.Errorf("form: %v", err)
		}
		body, ok := answers[r.URL.Path]
		if !ok {
			t.Errorf("asked %s", r.URL.Path)
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(body))
	})
}

func TestAMetricListIsKeptInsideScadBuddy(t *testing.T) {
	prom, u := prometheus(t, map[string]string{
		"/prometheus/api/v1/label/__name__/values": `{"status":"success","data":["scadbuddy_events_published_total","http_server_request_duration_bucket","scadbuddy_jobs"]}`,
		"/prometheus/api/v1/metadata": `{"status":"success","data":{"scadbuddy_events_published_total":[{"type":"counter","help":"Events written.","unit":""}],
			"http_server_request_duration":[{"type":"histogram","help":"Duration of HTTP server requests.","unit":"seconds"}]}}`,
	})
	u.Path = "/prometheus"
	r := &Reader{Settings: Settings{Prometheus: u, PrometheusTenant: "anonymous"}}
	rec := serve(t, r, "/api/v1/observability/metrics?service=scadbuddy-core&prefix=scadbuddy_&limit=2&since=6h")
	if rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	q := prom.reqs[0].URL.Query()
	if q.Get("match[]") != `{job=~"^scadbuddy.*$", job="scadbuddy-core", __name__=~"scadbuddy_.*"}` || q.Get("limit") != "3" ||
		q.Get("start") != "1797832800" || q.Get("end") != "1797854400" || prom.reqs[0].Header.Get("X-Scope-OrgID") != "anonymous" {
		t.Fatalf("asked %v %v", q, prom.reqs[0].Header)
	}
	if prom.reqs[1].URL.Query().Get("limit_per_metric") != "1" {
		t.Fatalf("metadata %v", prom.reqs[1].URL.Query())
	}
	got := decode[MetricList](t, rec)
	if !got.More || len(got.Metrics) != 2 || got.Metrics[0].Name != "http_server_request_duration_bucket" ||
		got.Metrics[0].Type != "histogram" || got.Metrics[0].Unit != "seconds" || got.Metrics[1].Help != "Events written." {
		t.Fatalf("%+v", got)
	}
}

func TestAMetricReadAnswersItsLabelsRedacted(t *testing.T) {
	_, u := prometheus(t, map[string]string{
		"/api/v1/series": `{"status":"success","data":[
			{"__name__":"scadbuddy_jobs","job":"scadbuddy-core","state":"done","api_key":"k1","url":"https://x/?X-Amz-Signature=deadbeef"},
			{"__name__":"scadbuddy_jobs","job":"scadbuddy-core","state":"failed"},
			{"__name__":"scadbuddy_jobs","job":"bambuddy","state":"other"}]}`,
		"/api/v1/metadata": `{"status":"success","data":{"scadbuddy_jobs":[{"type":"gauge","help":"Jobs.","unit":""}]}}`,
	})
	r := &Reader{Settings: Settings{Prometheus: u}}
	rec := serve(t, r, "/api/v1/observability/metrics/scadbuddy_jobs")
	if rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	got := decode[Metric](t, rec)
	labels := map[string][]string{}
	for _, l := range got.Labels {
		labels[l.Name] = l.Values
	}
	if got.Series != 2 || got.Type != "gauge" || fmt.Sprint(labels["state"]) != "[done failed]" ||
		fmt.Sprint(labels["job"]) != "[scadbuddy-core]" || fmt.Sprint(labels["api_key"]) != "["+Redacted+"]" ||
		fmt.Sprint(labels["url"]) != "[https://x/?X-Amz-Signature="+Redacted+"]" {
		t.Fatalf("%+v", got)
	}

	_, empty := prometheus(t, map[string]string{"/api/v1/series": `{"status":"success","data":[]}`})
	r = &Reader{Settings: Settings{Prometheus: empty}}
	if rec := serve(t, r, "/api/v1/observability/metrics/scadbuddy_jobs"); rec.Code != http.StatusNotFound || reason(t, rec) != "metric_not_found" {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
}

func TestAMetricQueryIsBuiltFromFilters(t *testing.T) {
	prom, u := prometheus(t, map[string]string{
		"/api/v1/label/http_route/values":                `{"status":"success","data":["/api/v1/jobs","/api/v1/prints","/healthz"]}`,
		"/api/v1/label/http_response_status_code/values": `{"status":"success","data":["200","503"]}`,
		"/api/v1/query_range": `{"status":"success","data":{"resultType":"matrix","result":[
			{"metric":{"http_route":"/api/v1/prints"},"values":[[1797850800,"2"],[1797851100,"NaN"],[1797851400,"4"]]},
			{"metric":{"http_route":"/api/v1/jobs"},"values":[[1797850800,"1"]]},
			{"metric":{"job":"bambuddy"},"values":[[1797850800,"9"]]}]}}`,
	})
	r := &Reader{Settings: Settings{Prometheus: u}}
	rec := serve(t, r, "/api/v1/observability/metrics/http_server_request_duration_count/query?service=scadbuddy-core"+
		"&label=http_route%3D~%2Fapi%2F.*&label=http_response_status_code%21%3D200&fn=rate&range=10m&agg=sum&by=http_route&since=1h&limit=1")
	if rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if got := prom.reqs[0].URL.Query().Get("match[]"); got != `{job=~"^scadbuddy.*$", job="scadbuddy-core", __name__="http_server_request_duration_count"}` {
		t.Fatalf("the label's values asked with %s", got)
	}
	var ranged *http.Request
	for _, req := range prom.reqs {
		if req.URL.Path == "/api/v1/query_range" {
			ranged = req
		}
	}
	if ranged == nil {
		t.Fatal("no query")
	}
	if ranged.Method != http.MethodPost || ranged.URL.RawQuery != "" {
		t.Fatalf("the query went as %s ?%s, not a form", ranged.Method, ranged.URL.RawQuery)
	}
	q := ranged.PostForm
	want := `sum by (http_route) (rate(http_server_request_duration_count{job=~"^scadbuddy.*$", job="scadbuddy-core", ` +
		`http_route=~"^(?:/api/v1/jobs|/api/v1/prints)$", http_response_status_code!~"^(?:200)$"}[600s]))`
	if q.Get("query") != want || q.Get("step") != "30" || q.Get("start") != "1797850800" || q.Get("end") != "1797854400" {
		t.Fatalf("asked %v", q)
	}
	got := decode[MetricQueryAnswer](t, rec)
	shown := `sum by (http_route) (rate(http_server_request_duration_count{job=~"^scadbuddy.*$", job="scadbuddy-core", ` +
		`http_route=~"/api/.*", http_response_status_code!="200"}[600s]))`
	if got.Query != shown || got.StepSeconds != 30 || got.CutSeries != 1 || len(got.Series) != 1 {
		t.Fatalf("%+v", got)
	}
	s := got.Series[0]
	if s.Labels["http_route"] != "/api/v1/prints" || *s.Last != 4 || *s.Max != 4 {
		t.Fatalf("the series by labels: %+v", s)
	}
}

func TestAMetricQueryAnswersPointsAndASummary(t *testing.T) {
	prom, u := prometheus(t, map[string]string{
		"/api/v1/query_range": `{"status":"success","data":{"resultType":"matrix","result":[
			{"metric":{"job":"scadbuddy-core"},"values":[[1797850800,"2"],[1797851100,"NaN"],[1797851400,"+Inf"],[1797851700,"4"]]}]}}`,
		"/api/v1/query": `{"status":"success","data":{"resultType":"vector","result":[{"metric":{},"value":[1797854400,"0.25"]}]}}`,
	})
	r := &Reader{Settings: Settings{Prometheus: u}}
	got := decode[MetricQueryAnswer](t, serve(t, r, "/api/v1/observability/metrics/scadbuddy_jobs/query"))
	s := got.Series[0]
	if len(s.Points) != 4 || s.Points[1][1] != nil || s.Points[2][1] != nil || *s.Min != 2 || *s.Max != 4 || *s.Avg != 3 || *s.Last != 4 {
		t.Fatalf("%+v", s)
	}
	got = decode[MetricQueryAnswer](t, serve(t, r, "/api/v1/observability/metrics/http_server_request_duration_bucket/query?"+
		"fn=quantile&quantile=0.95&by=job&instant=true"))
	if got.Query != `histogram_quantile(0.95, sum by (le, job) (rate(http_server_request_duration_bucket{job=~"^scadbuddy.*$"}[300s])))` ||
		!got.Instant || got.StepSeconds != 0 || len(got.Series) != 1 || got.Series[0].Points != nil || *got.Series[0].Last != 0.25 {
		t.Fatalf("%+v", got)
	}
	// The instant query goes as a form too, at the window's end, so a long one fits.
	var instant *http.Request
	for _, req := range prom.reqs {
		if req.URL.Path == "/api/v1/query" {
			instant = req
		}
	}
	if instant == nil || instant.Method != http.MethodPost || instant.URL.RawQuery != "" {
		t.Fatalf("the instant query was not a form: %+v", instant)
	}
	if instant.PostForm.Get("query") != got.Query || instant.PostForm.Get("time") != strconv.FormatInt(now.Unix(), 10) {
		t.Fatalf("form %v", instant.PostForm)
	}
}

// A filter is judged on a value as answered, so it cannot test a guess at what redaction hides.
func TestALabelFilterIsJudgedOnRedactedValues(t *testing.T) {
	prom, u := prometheus(t, map[string]string{
		"/api/v1/label/url/values": `{"status":"success","data":["https://x/?X-Amz-Signature=deadbeef"]}`,
	})
	r := &Reader{Settings: Settings{Prometheus: u}}
	rec := serve(t, r, "/api/v1/observability/metrics/scadbuddy_jobs/query?label=url%3D~.*dead.*")
	got := decode[MetricQueryAnswer](t, rec)
	if rec.Code != http.StatusOK || len(got.Series) != 0 || len(prom.reqs) != 1 {
		t.Fatalf("%d %+v, %d asks", rec.Code, got, len(prom.reqs))
	}
	// The value as answered passes, and the store is asked for the raw value by name.
	prom, u = prometheus(t, map[string]string{
		"/api/v1/label/url/values": `{"status":"success","data":["https://x/?X-Amz-Signature=deadbeef"]}`,
		"/api/v1/query_range":      `{"status":"success","data":{"resultType":"matrix","result":[]}}`,
	})
	r = &Reader{Settings: Settings{Prometheus: u}}
	rec = serve(t, r, "/api/v1/observability/metrics/scadbuddy_jobs/query?label=url%3D~.*"+url.QueryEscape(regexp.QuoteMeta(Redacted)))
	if rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	var asked string
	for _, req := range prom.reqs {
		if req.URL.Path == "/api/v1/query_range" {
			asked = req.PostForm.Get("query")
		}
	}
	if !strings.Contains(asked, `url=~"^(?:https://x/\\?X-Amz-Signature=deadbeef)$"`) {
		t.Fatalf("the store was asked %s", asked)
	}
	if strings.Contains(rec.Body.String(), "deadbeef") || !strings.Contains(decode[MetricQueryAnswer](t, rec).Query, `url=~".*`) {
		t.Fatalf("the answer shows the raw value: %s", rec.Body)
	}
}

func TestAMetricQueryRefusesWhatItCannotBuild(t *testing.T) {
	_, u := newStore(t, func(http.ResponseWriter, *http.Request) { t.Error("asked the store") })
	r := &Reader{Settings: Settings{Prometheus: u}}
	for _, path := range []string{
		"/metrics/bad-name/query",
		"/metrics/1abc/query",
		"/metrics/m/query?service=bambuddy",
		"/metrics/m/query?label=noop",
		"/metrics/m/query?label=__name__%3Dx",
		"/metrics/m/query?label=api_key%3Dx",
		"/metrics/m/query?label=url%3Dhttps%3A%2F%2Fx%2F%3Ftoken%3Dabc",
		"/metrics/m/query?label=a%3D~%28",
		"/metrics/m/query?fn=sum_over_time",
		"/metrics/m/query?fn=rate&range=2h",
		"/metrics/m/query?fn=rate&range=0s",
		"/metrics/m/query?fn=quantile&quantile=0.9",
		"/metrics/m_bucket/query?fn=quantile&quantile=2",
		"/metrics/m_bucket/query?fn=quantile&quantile=0.9&agg=max",
		"/metrics/m/query?agg=topk",
		"/metrics/m/query?by=job",
		"/metrics/m/query?agg=sum&by=__name__",
		"/metrics/m/query?instant=yes",
		"/metrics/m/query?step=0s",
		"/metrics/m/query?limit=101",
		"/metrics/m/query?since=25h",
		"/metrics?prefix=a-b",
		"/metrics?limit=501",
		"/metrics/m?service=x",
	} {
		rec := serve(t, r, "/api/v1/observability"+path)
		if rec.Code != http.StatusUnprocessableEntity {
			t.Errorf("%s: %d %s", path, rec.Code, rec.Body)
		}
	}
	labels := make([]string, MatchersMax+1)
	for i := range labels {
		labels[i] = "label=a%3Db"
	}
	if rec := serve(t, r, "/api/v1/observability/metrics/m/query?"+strings.Join(labels, "&")); rec.Code != http.StatusUnprocessableEntity {
		t.Errorf("%d %s", rec.Code, rec.Body)
	}
}

func TestAFilterOnALabelOfManyValuesIsRefused(t *testing.T) {
	values := make([]string, LabelScanMax+1)
	for i := range values {
		values[i] = fmt.Sprintf("%q", fmt.Sprint(i))
	}
	_, u := prometheus(t, map[string]string{
		"/api/v1/label/pod/values": `{"status":"success","data":[` + strings.Join(values, ",") + `]}`,
	})
	r := &Reader{Settings: Settings{Prometheus: u}}
	if rec := serve(t, r, "/api/v1/observability/metrics/m/query?label=pod%3D1"); rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
}

func TestMetricsWithNoPrometheusAreUnset(t *testing.T) {
	r := &Reader{}
	for _, path := range []string{"/metrics", "/metrics/m", "/metrics/m/query"} {
		if rec := serve(t, r, "/api/v1/observability"+path); rec.Code != http.StatusServiceUnavailable || reason(t, rec) != "observability-unset" {
			t.Errorf("%s: %d %s", path, rec.Code, rec.Body)
		}
	}
}

func TestAStepKeepsARangeToPointsMax(t *testing.T) {
	for span, want := range map[string]int64{"1m": 1, "1h": 30, "24h": 720, "119s": 1, "121s": 2} {
		d, _ := time.ParseDuration(span)
		if got := int64(stepFor(d).Seconds()); got != want {
			t.Errorf("%s: step %d, want %d", span, got, want)
		}
	}
}

// A negative filter whose positive form passes no value keeps every series: no matcher is sent.
func TestANegativeFilterThatPassesNoValueKeepsEverySeries(t *testing.T) {
	prom, u := prometheus(t, map[string]string{
		"/api/v1/label/state/values": `{"status":"success","data":["done","failed"]}`,
		"/api/v1/query_range":        `{"status":"success","data":{"resultType":"matrix","result":[]}}`,
	})
	r := &Reader{Settings: Settings{Prometheus: u}}
	rec := serve(t, r, "/api/v1/observability/metrics/scadbuddy_jobs/query?label=state%21%3Dqueued")
	if rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	for _, req := range prom.reqs {
		if req.URL.Path == "/api/v1/query_range" {
			if got := req.PostForm.Get("query"); got != `scadbuddy_jobs{job=~"^scadbuddy.*$"}` {
				t.Fatalf("the store was asked %s", got)
			}
			return
		}
	}
	t.Fatal("no query")
}

// A quantile grouped by le groups by it once.
func TestAQuantileByLeGroupsByItOnce(t *testing.T) {
	got, issues := metricQuery("m_bucket", "", nil, url.Values{"fn": {"quantile"}, "quantile": {"0.5"}, "by": {"le", "job"}})
	if len(issues) != 0 || got != `histogram_quantile(0.5, sum by (le, job) (rate(m_bucket{job=~"^scadbuddy.*$"}[300s])))` {
		t.Fatalf("%s %v", got, issues)
	}
}

// A value past MaxValueRunes is judged whole, not as cut for the answer.
func TestAFilterJudgesALongValueWhole(t *testing.T) {
	long := strings.Repeat("a", MaxValueRunes) + "tail"
	prom, u := prometheus(t, map[string]string{
		"/api/v1/label/msg/values": `{"status":"success","data":["` + long + `"]}`,
		"/api/v1/query_range":      `{"status":"success","data":{"resultType":"matrix","result":[]}}`,
	})
	r := &Reader{Settings: Settings{Prometheus: u}}
	rec := serve(t, r, "/api/v1/observability/metrics/scadbuddy_jobs/query?label=msg%3D~.*tail")
	if rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	for _, req := range prom.reqs {
		if req.URL.Path == "/api/v1/query_range" {
			if !strings.Contains(req.PostForm.Get("query"), "tail)$") {
				t.Fatalf("the long value was not passed: %.80s", req.PostForm.Get("query"))
			}
			return
		}
	}
	t.Fatal("no query: the filter passed no value")
}
