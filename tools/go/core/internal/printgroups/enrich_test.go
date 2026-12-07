package printgroups

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
)

// fillUnknown is an enricher that knows every unknown copy finished, with 3 g.
type fillUnknown struct {
	calls int
	err   error
}

func (f *fillUnknown) Enrich(_ context.Context, copies []Copy) error {
	f.calls++
	for i := range copies {
		if copies[i].Status == StatusUnknown {
			copies[i].Status = StatusCompleted
			copies[i].FilamentGrams = ptr(3.0)
		}
	}
	return f.err
}

func TestAnEnricherFillsWhatTheRecordsLack(t *testing.T) {
	a := newApp(t)
	a.stacks()
	e := &fillUnknown{}
	a.groups.Enricher = e
	var page Page[Group]
	if code := a.get("/api/v1/print-groups?by=file&library_file_id=6", &page); code != 200 || len(page.Items) != 1 {
		t.Fatalf("status %d %+v", code, page)
	}
	n := page.Items[0].Counts
	if e.calls != 1 || n.Unknown != 0 || n.Done != 1 || n.FilamentGrams == nil || *n.FilamentGrams != 3 {
		t.Fatalf("calls %d counts %+v", e.calls, n)
	}
}

func TestAFailedEnricherLeavesTheRecordsFacts(t *testing.T) {
	a := newApp(t)
	a.stacks()
	a.groups.Enricher = &fillUnknown{err: errors.New("bambuddy is down")}
	var page Page[Group]
	if code := a.get("/api/v1/print-groups?by=file&library_file_id=6", &page); code != 200 || len(page.Items) != 1 {
		t.Fatalf("status %d %+v", code, page)
	}
	if n := page.Items[0].Counts; n.Unknown != 1 || n.Done != 0 || n.FilamentGrams != nil {
		t.Fatalf("counts %+v", n)
	}
}

func TestWithNoEnricherNothingIsCalled(t *testing.T) {
	copies := []Copy{copyOf("a", 0, StatusUnknown)}
	if got := enrich(context.Background(), nil, copies); &got[0] != &copies[0] {
		t.Fatal("a nil enricher copied the slice")
	}
}

// The list's server span carries the read's counts, and its child spans name each step.
func TestTheListsSpansCarryTheCounts(t *testing.T) {
	a := newApp(t)
	a.stacks()
	a.template("broken", "Broken", "")
	a.exec(`UPDATE templates SET meta = NULL, meta_error = 'not storable (x)' WHERE template_id = 'broken'`)
	a.groups.Enricher = &fillUnknown{}
	exp := tracetest.NewInMemoryExporter()
	tp := sdktrace.NewTracerProvider(sdktrace.WithSyncer(exp))
	t.Cleanup(func() { _ = tp.Shutdown(t.Context()) })
	tel := &telemetry.Telemetry{Traces: tp}
	gate := auth.NewGate(&auth.Resolver{}, auth.Off, nil)
	mux := http.NewServeMux()
	for _, p := range a.groups.Public() {
		mux.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
	}
	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", "/api/v1/print-groups?by=family", nil)
	r.Header.Set(auth.RequestHeader, "1")
	tel.Server(mux).ServeHTTP(w, r)
	if w.Code != 200 {
		t.Fatalf("status %d %s", w.Code, w.Body.String())
	}
	names := map[string]bool{}
	attrs := map[string]any{}
	for _, s := range exp.GetSpans() {
		names[s.Name] = true
		if s.Name == "GET /api/v1/print-groups" {
			for _, kv := range s.Attributes {
				attrs[string(kv.Key)] = kv.Value.AsInterface()
			}
		}
	}
	for _, name := range []string{"GET /api/v1/print-groups", "print_groups.read", "print_groups.enrich", "print_groups.group"} {
		if !names[name] {
			t.Errorf("no span %q in %v", name, names)
		}
	}
	for key, want := range map[string]any{
		"scadbuddy.print_groups.copies":            int64(5),
		"scadbuddy.print_groups.groups":            int64(2),
		"scadbuddy.print_groups.capped":            false,
		"scadbuddy.print_groups.unknown":           int64(0),
		"scadbuddy.print_groups.family_unreadable": int64(1),
	} {
		if attrs[key] != want {
			t.Errorf("%s = %v, want %v", key, attrs[key], want)
		}
	}
}
