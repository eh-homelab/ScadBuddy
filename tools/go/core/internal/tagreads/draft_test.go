package tagreads

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bambutag"
)

// lookup stands in for Python's colour code route: it keeps each request and answers
// status and answer.
type lookup struct {
	got    []*http.Request
	status int
	answer string
}

func (l *lookup) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	l.got = append(l.got, r)
	if l.status != 0 {
		w.WriteHeader(l.status)
	}
	_, _ = io.WriteString(w, l.answer)
}

// tagReadRequest is the person's MIFARE read that a draft's lookup goes out from.
func tagReadRequest() *http.Request {
	r := httptest.NewRequest(http.MethodPost, Path, strings.NewReader(`{"uid":"9CC69CE3"}`))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Cookie", "session=s")
	return r
}

// #8271: the lookup is a GET of the tag's material ID and its colours, as the person.
func TestTheColourCodeLookupSendsTheTagsMaterialAndColours(t *testing.T) {
	py := &lookup{answer: `{"code":"14500","name":"Dual Red Blue","rgba":["#FF0000FF","#0000FFFF"],"fila_type":"PLA Silk","fila_id":"GFA05"}`}
	s := &Reads{Upstream: py}
	d := &draft{}
	s.withColourCode(tagReadRequest(), d, bambutag.Tag{MaterialID: ptr(" GFA05 "), Color: ptr("#FF0000FF"), SecondColor: ptr("#0000FFFF")})
	if len(py.got) != 1 {
		t.Fatalf("%d lookups", len(py.got))
	}
	got := py.got[0]
	if got.Method != http.MethodGet || got.URL.Path != colourCodesPath {
		t.Errorf("%s %s", got.Method, got.URL.Path)
	}
	q := got.URL.Query()
	if q.Get("fila_id") != "GFA05" || strings.Join(q["rgba"], ",") != "#FF0000FF,#0000FFFF" {
		t.Errorf("query %v", q)
	}
	if got.Header.Get("Cookie") != "session=s" || got.Header.Get("Content-Type") != "" {
		t.Errorf("headers %v", got.Header)
	}
	if body, _ := io.ReadAll(got.Body); len(body) != 0 {
		t.Errorf("body %q", body)
	}
	if d.Properties[colourCodeKey] != "14500" || d.ColourName == nil || *d.ColourName != "Dual Red Blue" {
		t.Errorf("draft %+v", d)
	}
}

// #8271: no material ID or no colour asks nothing; a refusal or an answer with no code adds
// nothing.
func TestTheDraftStandsWithoutAColourCode(t *testing.T) {
	for name, c := range map[string]struct {
		tag    bambutag.Tag
		status int
		answer string
		asks   int
	}{
		"no material ID": {tag: bambutag.Tag{Color: ptr("#000000FF")}},
		"no colour":      {tag: bambutag.Tag{MaterialID: ptr("GFA00")}},
		"a blank ID":     {tag: bambutag.Tag{MaterialID: ptr("  "), Color: ptr("#000000FF")}},
		"not found":      {tag: bambutag.Tag{MaterialID: ptr("GFA00"), Color: ptr("#000000FF")}, status: 404, answer: `{"detail":"no"}`, asks: 1},
		"the table gone": {tag: bambutag.Tag{MaterialID: ptr("GFA00"), Color: ptr("#000000FF")}, status: 503, answer: `{"detail":"no table"}`, asks: 1},
		"no code":        {tag: bambutag.Tag{MaterialID: ptr("GFA00"), Color: ptr("#000000FF")}, answer: `{"code":" ","name":"Black"}`, asks: 1},
		"not JSON":       {tag: bambutag.Tag{MaterialID: ptr("GFA00"), Color: ptr("#000000FF")}, answer: `<html>`, asks: 1},
	} {
		py := &lookup{status: c.status, answer: c.answer}
		d := &draft{}
		(&Reads{Upstream: py}).withColourCode(tagReadRequest(), d, c.tag)
		if len(py.got) != c.asks || d.Properties != nil || d.ColourName != nil {
			t.Errorf("%s: %d lookups, draft %+v", name, len(py.got), d)
		}
	}
}

// stalled is an upstream that answers only when the request's context ends, as the reverse
// proxy to Python does: a 502 then.
type stalled struct{}

func (stalled) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	select {
	case <-r.Context().Done():
		w.WriteHeader(http.StatusBadGateway)
	case <-time.After(time.Minute):
		_, _ = io.WriteString(w, `{"code":"14500"}`)
	}
}

// #9532: a stalled lookup holds the tag read no longer than its own budget; the draft stands
// without the code.
func TestAStalledColourCodeLookupGivesUpAtItsBudget(t *testing.T) {
	was := colourCodeBudget
	colourCodeBudget = 50 * time.Millisecond
	t.Cleanup(func() { colourCodeBudget = was })
	logs := captureLogs(t)
	d := &draft{}
	start := time.Now()
	(&Reads{Upstream: stalled{}}).withColourCode(tagReadRequest(), d, bambutag.Tag{MaterialID: ptr("GFA00"), Color: ptr("#000000FF")})
	if took := time.Since(start); took > 5*time.Second {
		t.Fatalf("the lookup took %s", took)
	}
	if d.Properties != nil || d.ColourName != nil {
		t.Errorf("draft %+v", d)
	}
	if !strings.Contains(logs.String(), "level=WARN msg=\"the Bambu colour code lookup did not answer in time") {
		t.Errorf("no timeout warning; logs %q", logs)
	}
}

// #9706: a tag read whose own request ends (the client went away) is not a lookup that ran
// past its budget, so it logs no timeout warning.
func TestACancelledTagReadLogsNoColourCodeTimeout(t *testing.T) {
	logs := captureLogs(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	d := &draft{}
	(&Reads{Upstream: stalled{}}).withColourCode(tagReadRequest().WithContext(ctx), d, bambutag.Tag{MaterialID: ptr("GFA00"), Color: ptr("#000000FF")})
	if d.Properties != nil || d.ColourName != nil {
		t.Errorf("draft %+v", d)
	}
	if strings.Contains(logs.String(), "level=WARN") {
		t.Errorf("warned on a cancelled tag read; logs %q", logs)
	}
}

// captureLogs sends the default logger, at every level, to the buffer it gives back until
// the test ends.
func captureLogs(t *testing.T) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	was := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(was) })
	return &buf
}
