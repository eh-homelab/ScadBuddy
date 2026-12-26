package telemetry

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"syscall"
	"testing"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	sdklog "go.opentelemetry.io/otel/sdk/log"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"

	shared "github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
)

// recording is the spans and metrics the mount records until the test ends.
type recording struct {
	t      *testing.T
	spans  *tracetest.SpanRecorder
	reader *sdkmetric.ManualReader
}

func record(t *testing.T) *recording {
	t.Helper()
	r := &recording{t: t, spans: tracetest.NewSpanRecorder(), reader: sdkmetric.NewManualReader()}
	t.Cleanup(Use(sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(r.spans)),
		sdkmetric.NewMeterProvider(sdkmetric.WithReader(r.reader))))
	return r
}

// last is the span that ended last.
func (r *recording) last() sdktrace.ReadOnlySpan {
	r.t.Helper()
	ended := r.spans.Ended()
	if len(ended) == 0 {
		r.t.Fatal("no span ended")
	}
	return ended[len(ended)-1]
}

func attributes(kvs []attribute.KeyValue) map[string]string {
	out := map[string]string{}
	for _, kv := range kvs {
		out[string(kv.Key)] = kv.Value.Emit()
	}
	return out
}

// counted is a counter's values by the attribute key.
func (r *recording) counted(name, key string) map[string]int64 {
	r.t.Helper()
	out := map[string]int64{}
	for _, m := range r.metrics() {
		if sum, ok := m.Data.(metricdata.Sum[int64]); ok && m.Name == name {
			for _, point := range sum.DataPoints {
				out[attributes(point.Attributes.ToSlice())[key]] += point.Value
			}
		}
	}
	return out
}

func (r *recording) metrics() []metricdata.Metrics {
	r.t.Helper()
	var rm metricdata.ResourceMetrics
	if err := r.reader.Collect(context.Background(), &rm); err != nil {
		r.t.Fatal(err)
	}
	var out []metricdata.Metrics
	for _, sm := range rm.ScopeMetrics {
		out = append(out, sm.Metrics...)
	}
	return out
}

// A write that never reaches the library shows as refused or failed, not as sent.
func TestAnUnsentWritesAttemptsAreToldApart(t *testing.T) {
	r := record(t)
	Queued(QueuedWriteBack)
	Queued(QueuedUploadFailed)
	Queued(QueuedUploadFailed)
	for i, c := range []struct {
		result string
		file   int
		status codes.Code
	}{{RetryFailed, 0, codes.Error}, {RetryRefused, 0, codes.Error}, {RetrySent, 7, codes.Unset}} {
		_, retry := StartRetry(t.Context(), i+1)
		retry.End(c.result, c.file)
		span := r.last()
		got := attributes(span.Attributes())
		if span.Name() != "unsent.retry" || span.Status().Code != c.status || got["bambuddy_fs.unsent.result"] != c.result ||
			got["bambuddy_fs.unsent.attempt"] != string(rune('1'+i)) {
			t.Errorf("%s: %s %+v %v", c.result, span.Name(), span.Status(), got)
		}
		if _, sent := got["bambuddy_fs.file.id"]; sent != (c.file != 0) {
			t.Errorf("%s: %v", c.result, got)
		}
	}
	if got := r.counted("bambuddy_fs.unsent.uploads", "result"); got["ok"] != 1 || got["failed"] != 1 || got["refused"] != 1 {
		t.Errorf("uploads %v", got)
	}
	if got := r.counted("bambuddy_fs.unsent.queued", "reason"); got["write_back"] != 1 || got["upload_failed"] != 2 {
		t.Errorf("queued %v", got)
	}
}

// The operation that starts a refresh answers at once: the refresh goes on past its
// context, in its trace.
func TestARefreshOutlivesTheOperationThatStartedIt(t *testing.T) {
	r := record(t)
	ctx, cancel := context.WithCancel(t.Context())
	ctx, op := StartOp(ctx, "readdir", FolderID(4))
	background, refresh := StartRefresh(ctx, 4)
	op.End(0)
	cancel()
	if err := background.Err(); err != nil {
		t.Fatalf("the refresh ends with its operation: %v", err)
	}
	refresh.End(RefreshFailed)
	ended := r.spans.Ended()
	if len(ended) != 2 || ended[1].Name() != "listing.refresh" || ended[1].Status().Code != codes.Error ||
		ended[1].Parent().SpanID() != ended[0].SpanContext().SpanID() {
		t.Fatalf("spans %v", ended)
	}
	_, refresh = StartRefresh(t.Context(), 4)
	refresh.End(RefreshOK)
	if s := r.last(); s.Status().Code != codes.Unset {
		t.Errorf("status %+v", s.Status())
	}
	if got := r.counted("bambuddy_fs.listing.refreshes", "result"); got["ok"] != 1 || got["failed"] != 1 {
		t.Errorf("refreshes %v", got)
	}
}

// A name that is not there answers a lookup; the same errno fails any other operation.
func TestAnOperationsErrnoIsItsResult(t *testing.T) {
	r := record(t)
	for _, c := range []struct {
		op     string
		errno  syscall.Errno
		result string
		failed bool
	}{
		{"lookup", 0, "ok", false}, {"lookup", syscall.ENOENT, "ENOENT", false}, {"lookup", syscall.EIO, "EIO", true},
		{"open", syscall.ENOENT, "ENOENT", true}, {"write", syscall.ENOSPC, "ENOSPC", true},
		{"write", syscall.Errno(9999), "errno_9999", true},
	} {
		_, op := StartOp(t.Context(), c.op, FileID(7))
		op.Set(Bytes(3))
		op.End(c.errno)
		span := r.last()
		got := attributes(span.Attributes())
		if span.Name() != "fuse."+c.op || got["bambuddy_fs.bytes"] != "3" || (span.Status().Code == codes.Error) != c.failed {
			t.Errorf("%s %v: %s %+v %v", c.op, c.errno, span.Name(), span.Status(), got)
		}
		if c.failed && (span.Status().Description != c.result || got["error.type"] != c.result) {
			t.Errorf("%s %v: %+v %v", c.op, c.errno, span.Status(), got)
		}
	}
	if got := r.counted("bambuddy_fs.fuse.operations", "result"); got["ok"] != 1 || got["ENOENT"] != 2 || got["errno_9999"] != 1 {
		t.Errorf("operations %v", got)
	}
	// A handler that did no work ends no operation.
	var none *Op
	none.Set(Bytes(1))
	none.End(syscall.EIO)
	if got := r.counted("bambuddy_fs.fuse.operations", "op"); got["write"] != 2 || got[""] != 0 {
		t.Errorf("operations %v", got)
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type timeout struct{ error }

func (timeout) Timeout() bool   { return true }
func (timeout) Temporary() bool { return false }

// An error's own text names the host and the file; the span and the measurement say only
// which kind of failure it was.
func TestARequestWithNoAnswerIsNamedByItsKind(t *testing.T) {
	r := record(t)
	const private = "https://library.example/secret.3mf"
	for want, failure := range map[string]error{
		"canceled":  context.Canceled,
		"timeout":   timeout{errors.New("dial " + private + ": i/o timeout")},
		"transport": errors.New("dial " + private + ": connection refused"),
	} {
		client := Transport(roundTrip(func(*http.Request) (*http.Response, error) { return nil, failure }))
		req := httptest.NewRequest("GET", private, nil)
		if _, err := client.RoundTrip(req); !errors.Is(err, failure) {
			t.Fatalf("%s: %v", want, err)
		}
		span := r.last()
		got := attributes(span.Attributes())
		if span.Status().Code != codes.Error || span.Status().Description != want || got["error.type"] != want {
			t.Errorf("%s: %+v %v", want, span.Status(), got)
		}
		// This request has no Call: it is unknown, not its URL.
		if span.Name() != "scadbuddy.unknown" || got["url.template"] != "unknown" {
			t.Errorf("%s: %s %v", want, span.Name(), got)
		}
		for key, value := range got {
			if strings.Contains(value, "example") || strings.Contains(value, "secret") {
				t.Errorf("%s = %q", key, value)
			}
		}
	}
}

// A download cut off half way is a failure, though it was answered 200, and counts the
// bytes that came.
func TestADownloadCutOffHalfWayIsAFailure(t *testing.T) {
	r := record(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", "10")
		_, _ = w.Write([]byte("1234"))
	}))
	defer server.Close()
	ctx := WithCall(t.Context(), Call{Op: "download", Route: "/library/{file_id}/file", Transfer: Download})
	req, err := http.NewRequestWithContext(ctx, "GET", server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := (&http.Client{Transport: Transport(nil)}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadAll(resp.Body); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("%v", err)
	}
	if len(r.spans.Ended()) != 0 {
		t.Fatal("the span ended before its body was closed")
	}
	_ = resp.Body.Close()
	_ = resp.Body.Close()
	if n := len(r.spans.Ended()); n != 1 {
		t.Fatalf("%d spans", n)
	}
	span := r.last()
	got := attributes(span.Attributes())
	if span.Status().Code != codes.Error || got["error.type"] != "transport" || got["http.response.status_code"] != "200" ||
		got["http.response.body.size"] != "4" {
		t.Errorf("%+v %v", span.Status(), got)
	}
	if got := r.counted("bambuddy_fs.transfer.bytes", "direction"); got["download"] != 4 {
		t.Errorf("transferred %v", got)
	}
}

// slog.With and WithGroup keep a path off OTLP as a record's own attributes do, and stderr
// still has each of them, by its group.
func TestALoggersOwnAttributesKeepAPathToStderr(t *testing.T) {
	exp := &records{}
	lp := sdklog.NewLoggerProvider(sdklog.WithProcessor(sdklog.NewSimpleProcessor(exp)))
	t.Cleanup(func() { _ = lp.Shutdown(context.Background()) })
	var stderr bytes.Buffer
	logger := slog.New((&shared.Telemetry{Logs: lp}).LogHandler(&stderrLines{out: log.New(&stderr, "", 0)}, ServiceName,
		func(a slog.Attr) bool { return loggedKeys[a.Key] }))

	logger.With("folder", 4, "path", "/home/someone/a b.3mf").WithGroup("write").With("file", 7).
		Warn("queued", "err", errors.New(""), slog.Group("unsent", "path", "/home/someone/c", "files", 2))
	logger.Debug("not on stderr")

	const want = `WARN queued folder=4 path="/home/someone/a b.3mf" write.file=7 write.err="" ` +
		"write.unsent.path=/home/someone/c write.unsent.files=2\n"
	if stderr.String() != want {
		t.Errorf("stderr %q, want %q", stderr.String(), want)
	}
	exp.mu.Lock()
	defer exp.mu.Unlock()
	if len(exp.all) == 0 || exp.all[0].Body().AsString() != "queued" {
		t.Fatalf("%d records reached OTLP", len(exp.all))
	}
	sent := map[string]string{}
	exp.all[0].WalkAttributes(func(kv attribute.KeyValue) bool {
		sent[string(kv.Key)] = kv.Value.Emit()
		return true
	})
	if sent["folder"] != "4" || !strings.Contains(sent["write"], "7") {
		t.Errorf("sent %v", sent)
	}
	for key, value := range sent {
		if strings.Contains(value, "someone") {
			t.Errorf("%s holds the path: %q", key, value)
		}
	}
}

// The gauges read the mount's state when they are collected.
func TestTheQueueAndTheCacheAreObserved(t *testing.T) {
	r := record(t)
	prev := gauges.Load()
	t.Cleanup(func() { gauges.Store(prev) })
	unsent := int64(1)
	Observe(Gauges{CacheBytes: func() int64 { return 100 }, UnsentEntries: func() int64 { return unsent },
		UnsentBytes: func() int64 { return 10 * unsent }})
	read := func() map[string]int64 {
		out := map[string]int64{}
		for _, m := range r.metrics() {
			if gauge, ok := m.Data.(metricdata.Gauge[int64]); ok {
				out[m.Name] = gauge.DataPoints[0].Value
			}
		}
		return out
	}
	if got := read(); got["bambuddy_fs.cache.bytes"] != 100 || got["bambuddy_fs.unsent.entries"] != 1 || got["bambuddy_fs.unsent.bytes"] != 10 {
		t.Errorf("%v", got)
	}
	unsent = 3
	if got := read(); got["bambuddy_fs.unsent.entries"] != 3 || got["bambuddy_fs.unsent.bytes"] != 30 {
		t.Errorf("%v", got)
	}
}

// The mount's stop flushes within its time and puts back the recorder it replaced.
func TestStopPutsBackWhatWasThere(t *testing.T) {
	r := record(t)
	stop, err := Start(Config{Endpoint: "http://127.0.0.1:1"})
	if err != nil {
		t.Fatal(err)
	}
	stop(10 * time.Millisecond)
	_, op := StartOp(t.Context(), "mkdir")
	op.End(0)
	if len(r.spans.Ended()) != 1 {
		t.Error("the recorder before Start gets nothing after stop")
	}
}
