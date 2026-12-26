package labelprint

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

const testAttempt = "0123456789abcdef0123456789abcdef"

type failureRow struct {
	title, status, subject, principal string
	detail                            struct {
		Summary string
		Stages  []struct{ Name, Status string }
		Request struct {
			Source     string
			FailedStep string `json:"failed_step"`
			Labels     int
			Bytes      int
			Steps      []StepTime
		}
		Error struct{ Detail string }
	}
}

func failures(t *testing.T, s *Service) []failureRow {
	t.Helper()
	rows, err := s.Pool.Query(context.Background(),
		`SELECT title, status, subject, principal, detail FROM activity WHERE kind = 'label_print' ORDER BY created_at`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []failureRow
	for rows.Next() {
		var f failureRow
		var raw []byte
		if err := rows.Scan(&f.title, &f.status, &f.subject, &f.principal, &raw); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(raw, &f.detail); err != nil {
			t.Fatal(err)
		}
		out = append(out, f)
	}
	if rows.Err() != nil {
		t.Fatal(rows.Err())
	}
	return out
}

func stepsOf(f failureRow) string {
	names := make([]string, len(f.detail.Request.Steps))
	for i, st := range f.detail.Request.Steps {
		names[i] = st.Step
	}
	return strings.Join(names, " ")
}

// printWith serves one print request with the attempt's headers, on ctx.
func printWith(ctx context.Context, s *Service, headers map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequestWithContext(ctx, "POST", "/x", strings.NewReader(pdf))
	r.SetPathValue("queue", "S-EDCDU03-2x1")
	for name, value := range headers {
		r.Header.Set(name, value)
	}
	w := httptest.NewRecorder()
	s.servePrint(w, r)
	return w
}

var labelHeaders = map[string]string{attemptHeader: testAttempt, labelsHeader: "100", renderHeader: "1200"}

func TestAPrintThatTimesOutIsRecordedWithItsSteps(t *testing.T) {
	f := newFakeCUPS(t, twoQueues())
	f.setHangPrint(true)
	s := fakeService(f)
	s.Pool, s.PrintTimeout = testdb.New(t), 50*time.Millisecond
	if w := printWith(context.Background(), s, labelHeaders); w.Code != http.StatusBadGateway {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	got := failures(t, s)
	if len(got) != 1 {
		t.Fatalf("%d rows", len(got))
	}
	row, req := got[0], got[0].detail.Request
	if row.title != "Print 100 labels" || row.status != "failed" || row.subject != "S-EDCDU03-2x1" || row.principal != "browser" ||
		req.Labels != 100 || req.FailedStep != StepSend || req.Bytes != len(pdf) || req.Source != SourceWeb {
		t.Fatalf("row %+v", row)
	}
	if stepsOf(row) != "render upload check list_queues send" || req.Steps[0].MS != 1200 || req.Steps[4].MS < 50 {
		t.Fatalf("steps %+v", req.Steps)
	}
	if n := len(row.detail.Stages); n != 5 || row.detail.Stages[4].Status != "failed" || row.detail.Stages[0].Name != "Build the PDF (1.2 s)" {
		t.Fatalf("stages %+v", row.detail.Stages)
	}
	if !strings.Contains(row.detail.Error.Detail, "deadline exceeded") {
		t.Fatalf("error %q", row.detail.Error.Detail)
	}
}

func TestAPrintWhoseCallerLeftIsRecorded(t *testing.T) {
	f := newFakeCUPS(t, twoQueues())
	f.setHangPrint(true)
	s := fakeService(f)
	s.Pool, s.PrintTimeout = testdb.New(t), 400*time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(200*time.Millisecond, cancel)
	printWith(ctx, s, labelHeaders)
	got := failures(t, s)
	if len(got) != 1 || !strings.HasPrefix(got[0].detail.Error.Detail, "the caller or a proxy closed the request") {
		t.Fatalf("rows %+v", got)
	}
}

func TestAPrintThatWorksLeavesNoRecordAndBadHeadersRefuseNothing(t *testing.T) {
	f := newFakeCUPS(t, twoQueues())
	s := fakeService(f)
	s.Pool = testdb.New(t)
	for _, headers := range []map[string]string{labelHeaders, {attemptHeader: "x", labelsHeader: "-1", renderHeader: "soon"}, nil} {
		if w := printWith(context.Background(), s, headers); w.Code != http.StatusAccepted {
			t.Fatalf("%v: %d %s", headers, w.Code, w.Body)
		}
	}
	s.settling.Wait()
	if got := failures(t, s); len(got) != 0 {
		t.Fatalf("rows %+v", got)
	}
}

// waitForPrintJob waits until the fake server has the whole Print-Job.
func waitForPrintJob(t *testing.T, f *fakeCUPS) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); len(printJobs(f)) == 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("no Print-Job")
		}
	}
}

// waitForNoFailures waits until the failed row is gone.
func waitForNoFailures(t *testing.T, s *Service) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); len(failures(t, s)) != 0; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("rows %+v", failures(t, s))
		}
	}
}

func report(t *testing.T, base string) {
	t.Helper()
	body := fmt.Sprintf(`{"attempt":%q,"queue":"S-EDCDU03-2x1","labels":100,"error":"504",
		"steps":[{"step":"render","ms":900},{"step":"print_request","ms":15000}]}`, testAttempt)
	if got := call(t, base, "POST", failuresPath, []byte(body)); got.status != http.StatusNoContent {
		t.Fatalf("%d %s", got.status, got.raw)
	}
}

// A proxy gives up, the browser reports the failure, and then the server accepts the job (#11435).
func TestAPrintAcceptedAfterTheProxyGaveUpLeavesNoRow(t *testing.T) {
	for _, closes := range []bool{false, true} {
		t.Run(fmt.Sprintf("the proxy closes the request %v", closes), func(t *testing.T) {
			f := newFakeCUPS(t, twoQueues())
			release := f.holdPrint()
			s := fakeService(f)
			s.Pool, s.PrintTimeout = testdb.New(t), 20*time.Second
			base := serveRoutes(t, s)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			answered := make(chan int, 1)
			go func() { answered <- printWith(ctx, s, labelHeaders).Code }()
			waitForPrintJob(t, f)
			if closes {
				cancel()
			}
			report(t, base)
			if got := failures(t, s); len(got) != 1 {
				t.Fatalf("the report's row %+v", got)
			}
			release()
			if code := <-answered; code != http.StatusAccepted {
				t.Fatalf("answered %d", code)
			}
			s.settling.Wait()
			if got := failures(t, s); len(got) != 0 {
				t.Fatalf("rows %+v", got)
			}
			report(t, base)
			if got := failures(t, s); len(got) != 0 {
				t.Fatalf("a report after the success wrote %+v", got)
			}
			if n := len(printJobs(f)); n != 1 {
				t.Fatalf("%d print jobs", n)
			}
		})
	}
}

func TestAPrintAcceptedAfterCoresTimeoutLeavesNoRow(t *testing.T) {
	f := newFakeCUPS(t, twoQueues())
	release := f.holdPrint()
	s := fakeService(f)
	s.Pool, s.PrintTimeout = testdb.New(t), 300*time.Millisecond
	if w := printWith(context.Background(), s, labelHeaders); w.Code != http.StatusBadGateway {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if got := failures(t, s); len(got) != 1 || got[0].detail.Request.FailedStep != StepSend {
		t.Fatalf("the timeout's row %+v", got)
	}
	release()
	waitForNoFailures(t, s)
	s.settling.Wait()
}

func TestAnAcceptedPrintLeavesAnotherAttemptsRow(t *testing.T) {
	f := newFakeCUPS(t, twoQueues())
	s := fakeService(f)
	s.Pool = testdb.New(t)
	report(t, serveRoutes(t, s))
	other := map[string]string{attemptHeader: strings.Repeat("f", 32), labelsHeader: "1"}
	if w := printWith(context.Background(), s, other); w.Code != http.StatusAccepted {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	s.settling.Wait()
	if got := failures(t, s); len(got) != 1 {
		t.Fatalf("rows %+v", got)
	}
}

func TestPrintSavedRecordsItsFailure(t *testing.T) {
	f := newFakeCUPS(t, zebraQueues())
	s := savedService(t, f, map[string]string{QueueSetting: `"Gone"`})
	a := NewAttempt(SourcePhone, 1)
	a.Principal = "user:a"
	a.Begin(StepRender)
	if _, err := s.PrintSaved(context.Background(), []byte(pdf), a); err == nil {
		t.Fatal("printed")
	}
	got := failures(t, s)
	if len(got) != 1 || got[0].title != "Print 1 label" || got[0].principal != "user:a" ||
		got[0].subject != "Gone" || stepsOf(got[0]) != "render check list_queues" {
		t.Fatalf("rows %+v", got)
	}
}

func TestTheBrowsersReportIsKeptOnceAndYieldsToCores(t *testing.T) {
	f := newFakeCUPS(t, twoQueues())
	f.setPrintReply(0x0506, "Not accepting jobs.")
	s := fakeService(f)
	s.Pool = testdb.New(t)
	base := serveRoutes(t, s)
	report := []byte(fmt.Sprintf(`{"attempt":%q,"queue":"S-EDCDU03-2x1","labels":100,"error":"504",
		"steps":[{"step":"render","ms":900},{"step":"print_request","ms":30000}]}`, testAttempt))
	send := func() {
		t.Helper()
		if got := call(t, base, "POST", failuresPath, report); got.status != http.StatusNoContent {
			t.Fatalf("%d %s", got.status, got.raw)
		}
	}
	send()
	got := failures(t, s)
	if len(got) != 1 || got[0].detail.Request.FailedStep != StepRequest || got[0].detail.Error.Detail != "504" ||
		got[0].detail.Summary != `Failed at "Print request" after 30.0 s.` {
		t.Fatalf("the report's row %+v", got)
	}
	printWith(context.Background(), s, labelHeaders)
	if got = failures(t, s); len(got) != 1 || got[0].detail.Request.FailedStep != StepSend {
		t.Fatalf("core's record did not replace the report: %+v", got)
	}
	send()
	if got = failures(t, s); len(got) != 1 || got[0].detail.Request.FailedStep != StepSend {
		t.Fatalf("a later report replaced core's record: %+v", got)
	}
}

func TestAnotherCallersAttemptIDDoesNotReachARow(t *testing.T) {
	s := &Service{Pool: testdb.New(t)}
	for _, principal := range []string{"user:a", "user:b"} {
		s.record(context.Background(), &Attempt{ID: testAttempt, Principal: principal, Source: SourceWeb, Queue: "Q",
			Labels: 1, Steps: []StepTime{{Step: StepRender, MS: 1}}}, "error of "+principal, false)
	}
	got := failures(t, s)
	if len(got) != 2 || got[0].principal != "user:a" || got[0].detail.Error.Detail != "error of user:a" ||
		got[1].principal != "user:b" {
		t.Fatalf("rows %+v", got)
	}
}

// routesAs serves the routes to principal, a signed-in person.
func routesAs(t *testing.T, s *Service, principal string) string {
	t.Helper()
	mux := http.NewServeMux()
	for _, p := range s.Public() {
		mux.Handle(p.Pattern, p.Handler)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mux.ServeHTTP(w, r.WithContext(auth.WithCaller(r.Context(), auth.Caller{Kind: auth.KindPerson, Principal: principal})))
	}))
	t.Cleanup(server.Close)
	return server.URL
}

func TestAReportWithAnotherCallersAttemptIDLeavesThatCallersRow(t *testing.T) {
	s := &Service{Pool: testdb.New(t)}
	post := func(principal, failure string) {
		t.Helper()
		body := fmt.Sprintf(`{"attempt":%q,"queue":"Q","labels":1,"error":%q,"steps":[{"step":"render","ms":1}]}`, testAttempt, failure)
		if got := call(t, routesAs(t, s, principal), "POST", failuresPath, []byte(body)); got.status != http.StatusNoContent {
			t.Fatalf("%d %s", got.status, got.raw)
		}
	}
	post("user:a", "the error of a")
	before := failures(t, s)
	if len(before) != 1 || before[0].principal != "user:a" || before[0].detail.Error.Detail != "the error of a" {
		t.Fatalf("a's row %+v", before)
	}
	post("user:b", "the error of b")
	after := failures(t, s)
	if len(after) != 2 || !reflect.DeepEqual(after[0], before[0]) ||
		after[1].principal != "user:b" || after[1].detail.Error.Detail != "the error of b" {
		t.Fatalf("rows %+v", after)
	}
}

func TestABadReportIs422(t *testing.T) {
	s := fakeService(newFakeCUPS(t, twoQueues()))
	base := serveRoutes(t, s)
	for _, body := range []string{
		``, `{}`,
		`{"attempt":"x","queue":"Q","labels":1,"steps":[{"step":"render","ms":1}]}`,
		`{"attempt":"` + testAttempt + `","queue":"Q","labels":0,"steps":[{"step":"render","ms":1}]}`,
		`{"attempt":"` + testAttempt + `","queue":"Q","labels":1,"steps":[]}`,
		`{"attempt":"` + testAttempt + `","queue":"Q","labels":1,"steps":[{"step":"send","ms":1}]}`,
		`{"attempt":"` + testAttempt + `","queue":"Q","labels":1,"steps":[{"step":"render","ms":-1}]}`,
	} {
		wantProblem(t, call(t, base, "POST", failuresPath, []byte(body)), 422, "label_failure_invalid")
	}
}
