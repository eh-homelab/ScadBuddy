package devices

import (
	"net/http"
	"net/http/httptest"
	"testing"

	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
)

// #9077: each device route's server span is named by its route, with http.route, as main
// mounts them (the gate around each pattern), so a trace search tells the task list from
// the open calls. A request with no token is refused before any read, so no database is needed.
func TestDeviceRouteSpansCarryTheirRoute(t *testing.T) {
	exp := tracetest.NewInMemoryExporter()
	tp := sdktrace.NewTracerProvider(sdktrace.WithSyncer(exp))
	t.Cleanup(func() { _ = tp.Shutdown(t.Context()) })
	tel := &telemetry.Telemetry{Traces: tp}

	s := &Store{}
	gate := auth.NewGate(&auth.Resolver{}, auth.Off, nil)
	mux := http.NewServeMux()
	for _, p := range s.Public() {
		mux.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
	}
	h := tel.Server(mux)

	for _, c := range []struct{ method, path, want string }{
		{"GET", "/api/v1/devices/tasks", "GET /api/v1/devices/tasks"},
		{"GET", "/api/v1/devices/calls/open", "GET /api/v1/devices/calls/open"},
		{"POST", "/api/v1/devices/heartbeat", "POST /api/v1/devices/heartbeat"},
		{"GET", "/api/v1/devices/task?id=t1", "GET /api/v1/devices/task"},
		{"POST", "/api/v1/devices/calls/c1/result", "POST /api/v1/devices/calls/{id}/result"},
	} {
		exp.Reset()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(c.method, c.path, nil))
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s: status %d", c.method, c.path, w.Code)
		}
		spans := exp.GetSpans()
		if len(spans) != 1 {
			t.Fatalf("%s %s: %d spans", c.method, c.path, len(spans))
		}
		if spans[0].Name != c.want {
			t.Errorf("%s %s: span %q, want %q", c.method, c.path, spans[0].Name, c.want)
		}
		route := ""
		for _, kv := range spans[0].Attributes {
			if kv.Key == "http.route" {
				route = kv.Value.AsString()
			}
		}
		if route != c.want[len(c.method)+1:] {
			t.Errorf("%s %s: http.route %q", c.method, c.path, route)
		}
	}
}
