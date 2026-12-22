package observability

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

var now = time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)

// userinfo is "<scheme>://<user>:<word>@", built in parts so no URL with a password is written out.
func userinfo(scheme, user, word string) string { return scheme + "://" + user + ":" + word + "@" }

// store is a fake Tempo, Loki or Prometheus API: it records each request and answers with answer.
type store struct {
	srv  *httptest.Server
	reqs []*http.Request
}

func newStore(t *testing.T, answer func(w http.ResponseWriter, r *http.Request)) (*store, *url.URL) {
	t.Helper()
	s := &store{}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.reqs = append(s.reqs, r)
		answer(w, r)
	}))
	t.Cleanup(s.srv.Close)
	u, _ := url.Parse(s.srv.URL)
	return s, u
}

func serve(t *testing.T, r *Reader, path string) *httptest.ResponseRecorder {
	t.Helper()
	r.Now = func() time.Time { return now }
	mux := http.NewServeMux()
	for _, p := range r.Routes() {
		mux.Handle(p.Pattern, p.Handler)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	return rec
}

func decode[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil {
		t.Fatalf("%s: %v", rec.Body, err)
	}
	return v
}

func reason(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	return decode[struct {
		Reason string `json:"reason"`
	}](t, rec).Reason
}

func TestATraceSearchIsBuiltFromFiltersAndKeptInsideScadBuddy(t *testing.T) {
	tempo, u := newStore(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"traces":[
			{"traceID":"c4618","rootServiceName":"bambuddy-fs","rootTraceName":"GET /other","startTimeUnixNano":"1797846508844000000","durationMs":46,
			 "spanSets":[{"matched":1,"spans":[{"spanID":"914b9baf7d86a43d","name":"pgxpool.acquire","startTimeUnixNano":"1797846508844000000","durationNanos":"1831820",
			   "attributes":[{"key":"service.name","value":{"stringValue":"scadbuddy-core"}},{"key":"http.request.header.authorization","value":{"stringValue":"Bearer abc"}},
			   {"key":"url.full","value":{"stringValue":"https://x/?X-Amz-Signature=deadbeef"}},{"key":"http.response.status_code","value":{"intValue":"503"}}]}]}]}]}`))
	})
	r := &Reader{Settings: Settings{Tempo: u}}
	rec := serve(t, r, `/api/v1/observability/traces?service=scadbuddy-core&name=GET%20%2Fx%22&status=error&min_duration_ms=250`+
		`&attribute=span.http.route=%2Fapi&attribute=k8s.pod.name=p&limit=5&since=30m`)
	if rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	q := tempo.reqs[0].URL.Query()
	want := `{ resource.service.name =~ "^scadbuddy.*$" && resource.service.name = "scadbuddy-core" && name = "GET /x\"" && status = error` +
		` && duration >= 250ms && span.http.route = "/api" && .k8s.pod.name = "p" } | select(name)`
	if tempo.reqs[0].URL.Path != "/api/search" || q.Get("q") != want || q.Get("limit") != "5" || q.Get("spss") != "10" ||
		q.Get("start") != "1797852600" || q.Get("end") != "1797854401" {
		t.Fatalf("asked Tempo %s %v", tempo.reqs[0].URL.Path, q)
	}
	got := decode[TraceSearch](t, rec)
	if len(got.Traces) != 1 {
		t.Fatalf("%+v", got)
	}
	hit := got.Traces[0]
	if hit.TraceID != "000000000000000000000000000c4618" || hit.RootService != "" || hit.RootName != "" {
		t.Fatalf("a root outside ScadBuddy is named: %+v", hit)
	}
	attrs := hit.Spans[0].Attributes
	if attrs["http.request.header.authorization"] != Redacted || attrs["url.full"] != "https://x/?X-Amz-Signature="+Redacted ||
		attrs["http.response.status_code"] != float64(503) || hit.Spans[0].Name != "pgxpool.acquire" || hit.Spans[0].DurationMs != 1.831 {
		t.Fatalf("span %+v", hit.Spans[0])
	}
}

func TestATraceSearchRefusesWhatItCannotBuild(t *testing.T) {
	_, u := newStore(t, func(http.ResponseWriter, *http.Request) { t.Error("asked Tempo") })
	r := &Reader{Settings: Settings{Tempo: u}}
	for _, path := range []string{
		"?service=bambuddy",
		"?service=scadbuddy%22%20||%20true",
		"?status=bad",
		"?min_duration_ms=-1",
		"?attribute=noequals",
		"?attribute=a%20b=1",
		"?limit=0",
		"?limit=101",
		"?since=25h",
		"?since=yesterday",
		"?since=2026-12-21T13:00:00Z",
		"?name=" + strings.Repeat("a", TextMax+1),
		"?attribute=http.request.header.authorization=Bearer%20x",
		"?attribute=span.db.password=x",
		"?attribute=url.full=https%3A%2F%2Fx%2F%3Ftoken%3Dabc",
		"?name=Bearer%20abcdefghij",
		"?" + strings.Repeat("attribute=a=1&", AttributesMax) + "attribute=a=1",
	} {
		if rec := serve(t, r, "/api/v1/observability/traces"+path); rec.Code != http.StatusUnprocessableEntity {
			t.Errorf("%s: %d %s", path, rec.Code, rec.Body)
		}
	}
}

func TestATraceSearchQuotesAKeyThatHoldsADash(t *testing.T) {
	tempo, u := newStore(t, func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"traces":[]}`)) })
	r := &Reader{Settings: Settings{Tempo: u}}
	rec := serve(t, r, "/api/v1/observability/traces?attribute=span.http.request.header.x-request-id=a&attribute=x-y=b")
	if rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	want := `{ resource.service.name =~ "^scadbuddy.*$" && span."http.request.header.x-request-id" = "a"` +
		` && (span."x-y" = "b" || resource."x-y" = "b") } | select(name)`
	if got := tempo.reqs[0].URL.Query().Get("q"); got != want {
		t.Fatalf("asked Tempo %s", got)
	}
}

func TestATraceCountsTheSpansPastSpansMax(t *testing.T) {
	var spans []string
	for i := range SpansMax + 3 {
		spans = append(spans, fmt.Sprintf(`{"spanId":"%s","name":"s","startTimeUnixNano":"%d","endTimeUnixNano":"%d"}`,
			base64.StdEncoding.EncodeToString([]byte{byte(i >> 8), byte(i)}), 1000+i, 2000+i))
	}
	_, u := newStore(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"trace":{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"scadbuddy"}}]},` +
			`"scopeSpans":[{"spans":[` + strings.Join(spans, ",") + `]}]}]}}`))
	})
	got := decode[Trace](t, serve(t, &Reader{Settings: Settings{Tempo: u}}, "/api/v1/observability/traces/abc"))
	if len(got.Spans) != SpansMax || got.Cut != 3 || got.Spans[SpansMax-1].Start.UnixNano() != int64(1000+SpansMax-1) {
		t.Fatalf("%d spans, cut %d", len(got.Spans), got.Cut)
	}
}

func TestATraceShowsOnlyScadBuddysSpansInOrder(t *testing.T) {
	dial := "dial " + userinfo("postgres", "app", "hunter2") + "db/x"
	tempo, u := newStore(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"trace":{"resourceSpans":[
			{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"bambuddy"}}]},"scopeSpans":[{"spans":[{"spanId":"AQ==","name":"other"}]}]},
			{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"scadbuddy-core"}}]},"scopeSpans":[{"spans":[
				{"spanId":"kUubr32GpD0=","parentSpanId":"c9KIo8h6B2o=","name":"pgxpool.acquire","kind":"SPAN_KIND_INTERNAL","startTimeUnixNano":"2000","endTimeUnixNano":"1502000",
				 "status":{"code":"STATUS_CODE_ERROR","message":"` + dial + `"},
				 "events":[{"name":"exception","timeUnixNano":"3000","attributes":[{"key":"exception.message","value":{"stringValue":"token=abc123 for a@b.example"}}]}]},
				{"spanId":"c9KIo8h6B2o=","name":"GET /x","kind":"SPAN_KIND_SERVER","startTimeUnixNano":"1000","endTimeUnixNano":"2001000",
				 "attributes":[{"key":"tags","value":{"arrayValue":{"values":[{"stringValue":"sbsvc_abcdef"},{"boolValue":true}]}}}]}]}]}]}}`))
	})
	r := &Reader{Settings: Settings{Tempo: u}}
	rec := serve(t, r, "/api/v1/observability/traces/ABC")
	if rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if tempo.reqs[0].URL.Path != "/api/v2/traces/00000000000000000000000000000abc" {
		t.Fatalf("asked %s", tempo.reqs[0].URL.Path)
	}
	got := decode[Trace](t, rec)
	if got.Hidden != 1 || len(got.Spans) != 2 || got.Spans[0].Name != "GET /x" || got.Spans[1].ParentSpanID != got.Spans[0].SpanID ||
		got.Spans[1].SpanID != "914b9baf7d86a43d" || got.Spans[1].Kind != "internal" || got.Spans[1].Status != "error" || got.Spans[1].DurationMs != 1.5 {
		t.Fatalf("%+v", got)
	}
	if got.Spans[1].StatusMessage != "dial postgres://"+Redacted+"@db/x" ||
		got.Spans[1].Events[0].Attributes["exception.message"] != "token="+Redacted+" for [email]" {
		t.Fatalf("not redacted: %+v", got.Spans[1])
	}
	if tags := got.Spans[0].Attributes["tags"].([]any); tags[0] != "sbsvc_"+Redacted || tags[1] != true {
		t.Fatalf("tags %v", tags)
	}
}

func TestATraceOfOtherServicesOnlyIsNotFound(t *testing.T) {
	answers := map[string]string{
		"/api/v2/traces/00000000000000000000000000000001": `{"trace":{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"bambuddy"}}]},"scopeSpans":[{"spans":[{"spanId":"AQ=="}]}]}]}}`,
	}
	_, u := newStore(t, func(w http.ResponseWriter, r *http.Request) {
		if a, ok := answers[r.URL.Path]; ok {
			_, _ = w.Write([]byte(a))
			return
		}
		http.NotFound(w, r)
	})
	r := &Reader{Settings: Settings{Tempo: u}}
	for _, id := range []string{"1", "2"} {
		if rec := serve(t, r, "/api/v1/observability/traces/"+id); rec.Code != http.StatusNotFound || reason(t, rec) != "trace_not_found" {
			t.Errorf("%s: %d %s", id, rec.Code, rec.Body)
		}
	}
	if rec := serve(t, r, "/api/v1/observability/traces/xyz"); rec.Code != http.StatusUnprocessableEntity {
		t.Errorf("a bad id: %d", rec.Code)
	}
}

func TestALogSearchIsBuiltFromFiltersAndKeptInsideScadBuddy(t *testing.T) {
	loki, u := newStore(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"data":{"result":[
			{"stream":{"service_name":"bambuddy"},"values":[["3000","not ours"]]},
			{"stream":{"service_name":"scadbuddy-core","detected_level":"ERROR","trace_id":"d305","k8s_pod_name":"p1"},"values":[["1000","say \"hi\" old"],["4000","say \"hi\" Authorization: Bearer eyJhbGciOi.eyJzdWIiOi.c2ln"],["5000","x token=say \"hi\""]]},
			{"stream":{"service_name":"scadbuddy","detected_level":"info","pod":"p2"},"values":[["2000","say \"hi\" set __Host-scadbuddy_session=abc; path=/"]]}]}}`))
	})
	r := &Reader{Settings: Settings{Loki: u, LokiTenant: "fake"}}
	rec := serve(t, r, "/api/v1/observability/logs?service=scadbuddy-core&contains=say%20%22hi%22&level=Warning&trace_id=D305&limit=2&since=2026-12-21T11:00:00Z&until=2026-12-21T11:30:00Z")
	if rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	req := loki.reqs[0]
	q := req.URL.Query()
	want := `{service_name=~"^scadbuddy.*$", service_name="scadbuddy-core"} |= "say \"hi\"" | detected_level=~"(?i)^(?:warn|warning)$" | trace_id="0000000000000000000000000000d305"`
	if req.URL.Path != "/loki/api/v1/query_range" || q.Get("query") != want || q.Get("limit") != "2" || q.Get("direction") != "backward" ||
		q.Get("start") != "1797850800000000000" || q.Get("end") != "1797852600000000000" || req.Header.Get("X-Scope-OrgID") != "fake" {
		t.Fatalf("asked Loki %s %v %v", req.URL.Path, q, req.Header)
	}
	got := decode[LogSearch](t, rec)
	if len(got.Lines) != 2 || !got.More {
		t.Fatalf("%+v", got)
	}
	if l := got.Lines[0]; l.Service != "scadbuddy-core" || l.Level != "ERROR" || l.Line != `say "hi" Authorization: Bearer `+Redacted || l.TraceID != "d305" || l.Pod != "p1" {
		t.Fatalf("newest %+v", l)
	}
	if l := got.Lines[1]; l.Line != `say "hi" set __Host-scadbuddy_session=`+Redacted+"; path=/" || l.Pod != "p2" {
		t.Fatalf("next %+v", l)
	}
}

func TestAStoreThatIsUnsetOrRefusesSaysSo(t *testing.T) {
	r := &Reader{}
	for _, path := range []string{"/api/v1/observability/traces", "/api/v1/observability/traces/1", "/api/v1/observability/logs"} {
		if rec := serve(t, r, path); rec.Code != http.StatusServiceUnavailable || reason(t, rec) != "observability-unset" {
			t.Errorf("%s: %d %s", path, rec.Code, rec.Body)
		}
	}
	_, u := newStore(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte("parse error near the hidden part"))
	})
	r = &Reader{Settings: Settings{Tempo: u, Loki: u}}
	for _, path := range []string{"/api/v1/observability/traces", "/api/v1/observability/logs"} {
		rec := serve(t, r, path)
		if rec.Code != http.StatusBadGateway || reason(t, rec) != "observability-refused" || strings.Contains(rec.Body.String(), "hidden part") {
			t.Errorf("%s: %d %s", path, rec.Code, rec.Body)
		}
	}
}

func TestASearchRouteThatAnswers404IsARefusalNotAnEmptyResult(t *testing.T) {
	_, u := newStore(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNotFound) })
	r := &Reader{Settings: Settings{Tempo: u, Loki: u}}
	for _, path := range []string{"/api/v1/observability/traces", "/api/v1/observability/logs"} {
		if rec := serve(t, r, path); rec.Code != http.StatusBadGateway || reason(t, rec) != "observability-refused" {
			t.Errorf("%s: %d %s", path, rec.Code, rec.Body)
		}
	}
	// A trace read's 404 stays "no such trace".
	if rec := serve(t, r, "/api/v1/observability/traces/1"); rec.Code != http.StatusNotFound || reason(t, rec) != "trace_not_found" {
		t.Errorf("trace: %d %s", rec.Code, rec.Body)
	}
}

func TestFromEnvKeepsOnlyPlainBaseURLs(t *testing.T) {
	env := map[string]string{
		"SCADBUDDY_OBSERVABILITY_TEMPO_URL":   "http://tempo.tempo.svc:3200/",
		"SCADBUDDY_OBSERVABILITY_LOKI_URL":    userinfo("http", "user", "pw") + "loki:3100",
		"SCADBUDDY_OBSERVABILITY_LOKI_TENANT": " fake ",
	}
	s := FromEnv(func(k string) string { return env[k] })
	if s.Tempo == nil || s.Tempo.String() != "http://tempo.tempo.svc:3200" || s.Loki != nil || s.LokiTenant != "fake" {
		t.Fatalf("%+v", s)
	}
}

func TestRedact(t *testing.T) {
	for in, want := range map[string]string{
		"Authorization: Basic dXNlcjpwdw==":           "Authorization: Basic " + Redacted,
		`{"password": "hunter2", "n": 1}`:             `{"password": "` + Redacted + `", "n": 1}`,
		"api_key=abc&x=1":                             "api_key=" + Redacted + "&x=1",
		"input_tokens=1200 max_tokens=5":              "input_tokens=1200 max_tokens=5",
		"key sk-ant-api03-abcDEF_12":                  "key sk-ant-" + Redacted,
		"push ghp_" + strings.Repeat("a", 36) + " ok": "push " + Redacted + " ok",
		"sbsvc_0123456789abcdef.AbC-_x":               "sbsvc_" + Redacted,
		`{\"db_password\": \"hunter2\"}`:              `{\"db_password\": \"` + Redacted + `\"}`,
		"x-api-key: k1 access_code=12345678":          "x-api-key: " + Redacted + " access_code=" + Redacted,
		`"completion_tokens": 30`:                     `"completion_tokens": 30`,
		userinfo("redis", "", "pw") + "cache:6379":    "redis://" + Redacted + "@cache:6379",
		"https://tok@github.com/x":                    "https://" + Redacted + "@github.com/x",
		"key AK" + "IAABCDEFGHIJKLMNOP here":          "key " + Redacted + " here",
		"a basic setup":                               "a basic setup",
		"sbpat_xyz and sbmcp_q-1":                     "sbpat_" + Redacted + " and sbmcp_" + Redacted,
		"mail someone@example.com now":                "mail [email] now",
		userinfo("amqp", "guest", "guest") + "mq":     "amqp://" + Redacted + "@mq",
		"plain text":                                  "plain text",
	} {
		if got := Redact(in); got != want {
			t.Errorf("Redact(%q) = %q, want %q", in, got, want)
		}
	}
	long := strings.Repeat("é", MaxValueRunes+5)
	if got := Redact(long); got != strings.Repeat("é", MaxValueRunes)+"…[5 more characters]" {
		t.Errorf("a long value is cut to %d runes", len([]rune(got)))
	}
	for key, secret := range map[string]bool{
		"http.request.header.authorization": true, "http.request.header.cookie": true,
		"db.password": true, "aws.access_key": true, "gen_ai.usage.input_tokens": false, "session.id": false,
		"http.request.header.x-auth-token": true, "client.api_key": true, "http.route": false,
	} {
		if SecretKey(key) != secret {
			t.Errorf("SecretKey(%q) = %v", key, !secret)
		}
	}
}

func TestALogSearchFindsTextPastTheCut(t *testing.T) {
	long := strings.Repeat("a", MaxValueRunes+100) + " psycopg.OperationalError"
	_, u := newStore(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"data":{"result":[{"stream":{"service_name":"scadbuddy"},"values":[["1000","` + long + `"]]}]}}`))
	})
	got := decode[LogSearch](t, serve(t, &Reader{Settings: Settings{Loki: u}}, "/api/v1/observability/logs?contains=psycopg.OperationalError"))
	if len(got.Lines) != 1 || got.Lines[0].Line != Redact(long) {
		t.Fatalf("a match past the cut is left out: %d lines", len(got.Lines))
	}
}

func TestALogSearchDoesNotMatchWhatRedactionHides(t *testing.T) {
	_, u := newStore(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"data":{"result":[{"stream":{"service_name":"scadbuddy-core"},"values":[["1000","login password=hunter2"]]}]}}`))
	})
	r := &Reader{Settings: Settings{Loki: u}}
	got := decode[LogSearch](t, serve(t, r, "/api/v1/observability/logs?contains=hunter&limit=1"))
	if len(got.Lines) != 0 || got.More {
		t.Fatalf("a guess at a redacted secret is answered: %+v", got)
	}
}
