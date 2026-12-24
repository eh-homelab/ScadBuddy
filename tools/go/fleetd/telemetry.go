package main

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/metric"
	metricnoop "go.opentelemetry.io/otel/metric/noop"
	"go.opentelemetry.io/otel/trace"
	tracenoop "go.opentelemetry.io/otel/trace/noop"

	shared "github.com/eh-homelab/ScadBuddy/tools/go/telemetry"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/report"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/upload"
)

// telemetryDefaultEndpoint is the homelab's collector, as for bambuddy-fs
// (eh-homelab/clusters#2221).
const telemetryDefaultEndpoint = "https://otlp.internal.nullreference.io"

const (
	serviceName = "fleetd"
	scope       = "github.com/eh-homelab/ScadBuddy/tools/go/fleetd"
)

// telemetryConfig is the command line's say: --otel-endpoint and --no-telemetry.
type telemetryConfig struct {
	Endpoint string
	Disabled bool
}

// loggedKeys are the only log attributes sent over OTLP: ids and counts. A path, a remote
// or an error's text stays on stderr.
var loggedKeys = map[string]bool{"session": true, "sessions": true, "sent": true, "failed": true,
	"config_dirs": true, "version": true}

// tel records fleetd's spans and metrics. Its span and metric attributes are counts and
// results only: never a path, a token, a remote or a session's facts.
type tel struct {
	shared   *shared.Telemetry
	tracer   trace.Tracer
	writes   metric.Int64Counter
	sessions metric.Int64Gauge
	ended    metric.Int64Gauge
	// The uploads' (#8612), each by kind: live or ended.
	uploadFiles, uploadSessions metric.Int64Gauge
	uploadWrites, uploadBytes   metric.Int64Counter
	uploadLast                  metric.Int64Gauge
}

// startTelemetry starts the shared setup and the slog default (text on stderr; with logs
// on, each record over OTLP with loggedKeys only). A bad OTEL_* setting turns telemetry
// off and never stops the service.
func startTelemetry(cfg telemetryConfig, stderr io.Writer) (*tel, func(time.Duration)) {
	text := slog.NewTextHandler(stderr, nil)
	slog.SetDefault(slog.New(text))
	t, err := shared.Start(shared.Options{ServiceName: serviceName, DefaultEndpoint: telemetryDefaultEndpoint,
		Endpoint: cfg.Endpoint, Disabled: cfg.Disabled})
	if err != nil {
		slog.Warn("fleetd: telemetry is off", "err", err)
		t = &shared.Telemetry{}
	}
	setLogger(t, text)
	var tp trace.TracerProvider = tracenoop.NewTracerProvider()
	if p := t.Tracer(); p != nil {
		tp = p
	}
	var mp metric.MeterProvider = metricnoop.NewMeterProvider()
	if p := t.Meter(); p != nil {
		mp = p
	}
	m := mp.Meter(scope)
	writes, _ := m.Int64Counter("fleetd.registry.writes",
		metric.WithDescription("Registry writes (machine and sessions) by result: ok or failed."))
	sessions, _ := m.Int64Gauge("fleetd.sessions",
		metric.WithDescription("Live Claude Code sessions found at the last scan."))
	endedSessions, _ := m.Int64Gauge("fleetd.sessions.ended",
		metric.WithDescription("Ended Claude Code sessions found at the last scan (#8612)."))
	out := &tel{shared: t, tracer: tp.Tracer(scope), writes: writes, sessions: sessions, ended: endedSessions}
	out.uploadInstruments(m)
	return out, func(within time.Duration) {
		ctx, cancel := context.WithTimeout(context.Background(), within)
		defer cancel()
		t.Shutdown(ctx)
	}
}

// uploadInstruments makes the uploads' instruments.
func (t *tel) uploadInstruments(m metric.Meter) {
	t.uploadFiles, _ = m.Int64Gauge("fleetd.uploads.files",
		metric.WithDescription("Session files at the end of the last upload pass, by kind (live or ended) and state (sent, waiting, refused or swept)."))
	t.uploadSessions, _ = m.Int64Gauge("fleetd.uploads.sessions",
		metric.WithDescription("Sessions with files at the end of the last upload pass, by kind (live or ended) and state (sent, waiting, refused or swept)."))
	t.uploadWrites, _ = m.Int64Counter("fleetd.uploads.writes",
		metric.WithDescription("Uploads of a transcript's chunk or a file, by kind (live or ended) and result: ok or failed."))
	t.uploadBytes, _ = m.Int64Counter("fleetd.uploads.bytes", metric.WithUnit("By"),
		metric.WithDescription("Bytes of the uploads core took, by kind (live or ended)."))
	t.uploadLast, _ = m.Int64Gauge("fleetd.uploads.last_success", metric.WithUnit("s"),
		metric.WithDescription("Unix time of the last upload core took, by kind (live or ended)."))
}

// uploadKind is the kind attribute of the uploads' metrics.
func uploadKind(live bool) attribute.KeyValue {
	if live {
		return attribute.String("kind", "live")
	}
	return attribute.String("kind", "ended")
}

// uploaded records one upload's end (upload.Options.Wrote).
func (t *tel) uploaded(live bool, bytes int64, ok bool) {
	ctx, kind, result := context.Background(), uploadKind(live), "failed"
	if ok {
		result = "ok"
		t.uploadBytes.Add(ctx, bytes, metric.WithAttributes(kind))
		t.uploadLast.Record(ctx, time.Now().Unix(), metric.WithAttributes(kind))
	}
	t.uploadWrites.Add(ctx, 1, metric.WithAttributes(kind, attribute.String("result", result)))
}

// uploadsStand records where the files stand after a pass (upload.Options.Stands), every state
// each time, so that one with none left reads 0.
func (t *tel) uploadsStand(live, ended upload.Standing) {
	ctx := context.Background()
	for _, state := range upload.States {
		at := attribute.String("state", string(state))
		for _, s := range []struct {
			kind attribute.KeyValue
			of   upload.Standing
		}{{uploadKind(true), live}, {uploadKind(false), ended}} {
			t.uploadFiles.Record(ctx, int64(s.of.Files[state]), metric.WithAttributes(s.kind, at))
			t.uploadSessions.Record(ctx, int64(s.of.Sessions[state]), metric.WithAttributes(s.kind, at))
		}
	}
}

// setLogger makes slog's default text, plus, with logs on, the OTLP copy with loggedKeys
// only. The log package's lines (net/http's ErrorLog) go to text alone: SetDefaultLogger
// keeps them off OTLP, which slog.SetDefault alone would not.
func setLogger(t *shared.Telemetry, text slog.Handler) {
	t.SetDefaultLogger(text, serviceName, func(a slog.Attr) bool { return loggedKeys[a.Key] })
}

// transport wraps a transport in a CLIENT span per request (method, status, the API's host;
// never the URL's path).
func (t *tel) transport(peer string) func(http.RoundTripper) http.RoundTripper {
	return func(base http.RoundTripper) http.RoundTripper { return t.shared.Transport(base, peer) }
}

// backlog runs one turn of the ended sessions' rows that wait since the start
// (report.Reporter.Backlog) in a `fleetd.backlog` span, with its counts.
func (t *tel) backlog(ctx context.Context, do func(context.Context) (sent, failed int)) {
	ctx, span := t.tracer.Start(ctx, "fleetd.backlog")
	defer span.End()
	sent, failed := do(ctx)
	span.SetAttributes(attribute.Int("fleetd.sent", sent), attribute.Int("fleetd.failed", failed))
	t.writes.Add(ctx, int64(sent), metric.WithAttributes(attribute.String("result", "ok")))
	t.writes.Add(ctx, int64(failed), metric.WithAttributes(attribute.String("result", "failed")))
}

// scan runs one scan in a `fleetd.scan` span, with its counts.
func (t *tel) scan(ctx context.Context, do func(context.Context) (report.Result, error)) {
	ctx, span := t.tracer.Start(ctx, "fleetd.scan")
	defer span.End()
	res, err := do(ctx)
	span.SetAttributes(attribute.Int("fleetd.sessions", res.Sessions),
		attribute.Int("fleetd.sessions.ended", res.Ended), attribute.Int("fleetd.sent", res.Sent),
		attribute.Int("fleetd.failed", res.Failed))
	t.sessions.Record(ctx, int64(res.Sessions))
	t.ended.Record(ctx, int64(res.Ended))
	t.writes.Add(ctx, int64(res.Sent), metric.WithAttributes(attribute.String("result", "ok")))
	t.writes.Add(ctx, int64(res.Failed), metric.WithAttributes(attribute.String("result", "failed")))
	if err != nil {
		// The status is the error's kind, never its text, which can quote a path.
		span.SetStatus(codes.Error, fmt.Sprintf("%T", err))
	}
}
