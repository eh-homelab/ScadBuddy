package pgxtrace

import (
	"context"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
)

// secret is a value the tests bind; no span and no measurement may hold it.
const secret = "hunter2-the-value"

// recorded is a tracer's spans and measurements, and the pool it traces.
type recorded struct {
	t      *testing.T
	spans  *tracetest.InMemoryExporter
	reader *sdkmetric.ManualReader
	traces *sdktrace.TracerProvider
	meters *sdkmetric.MeterProvider
	pool   *pgxpool.Pool
}

// record makes a pool of one connection to url, traced to memory.
func record(t *testing.T, url string) *recorded {
	t.Helper()
	r := &recorded{t: t, spans: tracetest.NewInMemoryExporter(), reader: sdkmetric.NewManualReader()}
	r.traces = sdktrace.NewTracerProvider(sdktrace.WithSyncer(r.spans))
	r.meters = sdkmetric.NewMeterProvider(sdkmetric.WithReader(r.reader))
	config, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	config.MaxConns = 1
	config.ConnConfig.Tracer = New(r.traces, r.meters)
	if r.pool, err = pgxpool.NewWithConfig(t.Context(), config); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(r.pool.Close)
	return r
}

// onPostgres is record against the test database, with an empty table things of the
// connection's own.
func onPostgres(t *testing.T) *recorded {
	t.Helper()
	url := os.Getenv("SCADBUDDY_TEST_DATABASE_URL")
	if url == "" {
		if os.Getenv("SCADBUDDY_TEST_POSTGRES_REQUIRED") != "" {
			t.Fatal("SCADBUDDY_TEST_DATABASE_URL is not set")
		}
		t.Skip("SCADBUDDY_TEST_DATABASE_URL is not set")
	}
	r := record(t, url)
	if _, err := r.pool.Exec(t.Context(), `CREATE TEMP TABLE things (name text PRIMARY KEY)`); err != nil {
		t.Fatal(err)
	}
	r.spans.Reset()
	return r
}

// request is a context inside a server's span, as a route's is.
func (r *recorded) request() context.Context {
	ctx, span := r.traces.Tracer("test").Start(r.t.Context(), "request")
	r.t.Cleanup(func() { span.End() })
	return ctx
}

// one is the span of this name; there must be exactly one.
func (r *recorded) one(name string) tracetest.SpanStub {
	r.t.Helper()
	var found []tracetest.SpanStub
	var names []string
	for _, s := range r.spans.GetSpans() {
		names = append(names, s.Name)
		if s.Name == name {
			found = append(found, s)
		}
	}
	if len(found) != 1 {
		r.t.Fatalf("%d spans %q among %q", len(found), name, names)
	}
	return found[0]
}

func (r *recorded) metrics() map[string]metricdata.Metrics {
	r.t.Helper()
	var rm metricdata.ResourceMetrics
	if err := r.reader.Collect(context.Background(), &rm); err != nil {
		r.t.Fatal(err)
	}
	out := map[string]metricdata.Metrics{}
	for _, sm := range rm.ScopeMetrics {
		for _, m := range sm.Metrics {
			out[m.Name] = m
		}
	}
	return out
}

// measured is the attributes of each series of db.client.operation.duration, by operation.
func (r *recorded) measured() map[string]map[string]string {
	r.t.Helper()
	data, ok := r.metrics()["db.client.operation.duration"].Data.(metricdata.Histogram[float64])
	if !ok {
		r.t.Fatal("no db.client.operation.duration")
	}
	out := map[string]map[string]string{}
	for _, point := range data.DataPoints {
		attrs := attributes(point.Attributes.ToSlice())
		out[attrs["db.operation.name"]] = attrs
	}
	return out
}

func attributes(kvs []attribute.KeyValue) map[string]string {
	out := map[string]string{}
	for _, kv := range kvs {
		out[string(kv.Key)] = kv.Value.Emit()
	}
	return out
}

func holds(t *testing.T, got map[string]string, want map[string]string) {
	t.Helper()
	for key, value := range want {
		if got[key] != value {
			t.Errorf("%s = %q, want %q", key, got[key], value)
		}
	}
}

func TestAQueryIsTracedByItsStatementAndMeasuredWithoutIt(t *testing.T) {
	r := onPostgres(t)
	const insert = `INSERT INTO things (name) VALUES ($1), ($2)`
	if _, err := r.pool.Exec(r.request(), insert, "a", "b"); err != nil {
		t.Fatal(err)
	}
	span := r.one("INSERT things")
	if span.SpanKind != trace.SpanKindClient || span.Status.Code != codes.Unset || !span.Parent.IsValid() {
		t.Errorf("kind %v, status %v, parent %v", span.SpanKind, span.Status, span.Parent.IsValid())
	}
	holds(t, attributes(span.Attributes), map[string]string{
		"db.system": "postgresql", "db.system.name": "postgresql", "db.statement": insert, "db.query.text": insert,
		"db.query.summary": "INSERT things", "db.operation.name": "INSERT", "db.collection.name": "things",
		"db.response.rows_affected": "2",
	})
	// A statement's text would make a series of each statement.
	got := r.measured()["INSERT"]
	want := map[string]string{"db.system.name": "postgresql", "db.operation.name": "INSERT", "db.collection.name": "things"}
	if len(got) != len(want) {
		t.Errorf("measured by %v", got)
	}
	holds(t, got, want)
}

// Postgres's message for each of these failures quotes the value, and pgx hands the tracer
// the arguments: the trace says what failed and by which SQLSTATE, and no value.
func TestNoBoundValueIsRecorded(t *testing.T) {
	r := onPostgres(t)
	ctx := r.request()
	fails := func(what string, err error) {
		t.Helper()
		if err == nil {
			t.Fatalf("%s did not fail", what)
		}
	}
	if _, err := r.pool.Exec(ctx, `INSERT INTO things (name) VALUES ($1)`, secret); err != nil {
		t.Fatal(err)
	}
	_, err := r.pool.Exec(ctx, `UPDATE things SET name = $1::text::int::text`, secret)
	fails("a cast", err)
	_, err = r.pool.CopyFrom(ctx, pgx.Identifier{"things"}, []string{"name"}, pgx.CopyFromRows([][]any{{secret}}))
	fails("a copy of a name that exists", err)
	batch := &pgx.Batch{}
	batch.Queue(`SELECT name FROM things WHERE name = $1`, secret)
	batch.Queue(`INSERT INTO things (name) VALUES ($1)`, secret)
	fails("a batch", r.pool.SendBatch(ctx, batch).Close())

	for name, state := range map[string]string{"UPDATE things": "22P02", `COPY "things"`: "23505", "BATCH": "23505"} {
		span := r.one(name)
		if span.Status.Code != codes.Error || span.Status.Description != state {
			t.Errorf("%s: status %+v, want %s", name, span.Status, state)
		}
		holds(t, attributes(span.Attributes), map[string]string{"db.response.status_code": state, "error.type": state})
	}
	measured := r.measured()
	holds(t, measured["UPDATE"], map[string]string{"db.response.status_code": "22P02", "error.type": "22P02"})
	holds(t, measured["COPY"], map[string]string{"error.type": "23505"})
	holds(t, measured["BATCH"], map[string]string{"error.type": "23505"})

	for _, span := range r.spans.GetSpans() {
		said := []string{span.Name, span.Status.Description}
		for _, value := range attributes(span.Attributes) {
			said = append(said, value)
		}
		for _, event := range span.Events {
			said = append(said, event.Name)
			for _, value := range attributes(event.Attributes) {
				said = append(said, value)
			}
		}
		if slices.ContainsFunc(said, func(s string) bool { return strings.Contains(s, secret) }) {
			t.Errorf("the span %q holds a bound value: %q", span.Name, said)
		}
	}
	for operation, attrs := range measured {
		for key, value := range attrs {
			if strings.Contains(value, secret) {
				t.Errorf("%s is measured with a bound value in %s", operation, key)
			}
		}
	}
}

func TestABatchIsOneSpanWithAnEventForEachStatement(t *testing.T) {
	r := onPostgres(t)
	batch := &pgx.Batch{}
	batch.Queue(`INSERT INTO things (name) VALUES ($1)`, "a")
	batch.Queue(`SELECT $1::text::int`, "x")
	if err := r.pool.SendBatch(r.request(), batch).Close(); err == nil {
		t.Fatal("the batch did not fail")
	}
	span := r.one("BATCH")
	holds(t, attributes(span.Attributes), map[string]string{"db.operation.name": "BATCH", "db.operation.batch.size": "2"})
	if len(span.Events) != 2 || span.Events[0].Name != "INSERT things" || span.Events[1].Name != "SELECT" {
		t.Fatalf("events %+v", span.Events)
	}
	if state, failed := attributes(span.Events[0].Attributes)["db.response.status_code"]; failed {
		t.Errorf("the statement that succeeded has the SQLSTATE %s", state)
	}
	holds(t, attributes(span.Events[1].Attributes),
		map[string]string{"db.query.text": `SELECT $1::text::int`, "db.response.status_code": "22P02"})
}

func TestACopyIsCountedByItsTable(t *testing.T) {
	r := onPostgres(t)
	rows := [][]any{{"a"}, {"b"}, {"c"}}
	if _, err := r.pool.CopyFrom(r.request(), pgx.Identifier{"things"}, []string{"name"}, pgx.CopyFromRows(rows)); err != nil {
		t.Fatal(err)
	}
	holds(t, attributes(r.one(`COPY "things"`).Attributes), map[string]string{
		"db.operation.name": "COPY", "db.collection.name": `"things"`, "db.response.rows_affected": "3"})
	holds(t, r.measured()["COPY"], map[string]string{"db.collection.name": `"things"`})
}

// A failure with no SQLSTATE is named by its kind.
func TestAQueryThatRunsOutOfTimeIsATimeout(t *testing.T) {
	r := onPostgres(t)
	ctx, cancel := context.WithTimeout(r.request(), 500*time.Millisecond)
	defer cancel()
	if _, err := r.pool.Exec(ctx, `SELECT pg_sleep(30)`); err == nil {
		t.Fatal("the query did not run out of time")
	}
	span := r.one("SELECT")
	if span.Status.Code != codes.Error || span.Status.Description != "timeout" {
		t.Errorf("status %+v", span.Status)
	}
	holds(t, r.measured()["SELECT"], map[string]string{"error.type": "timeout"})
}

// A request that waits for a connection shows the wait; a background loop's query has no
// request to show it in.
func TestTheWaitForAConnectionIsASpanOfItsRequest(t *testing.T) {
	r := onPostgres(t)
	held, err := r.pool.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer held.Release()
	for _, span := range r.spans.GetSpans() {
		if span.Name == "pgxpool.acquire" {
			t.Fatal("an acquire outside a request is a span")
		}
	}
	ctx, cancel := context.WithTimeout(r.request(), 50*time.Millisecond)
	defer cancel()
	if _, err := r.pool.Exec(ctx, `SELECT 1`); err == nil {
		t.Fatal("a pool of one gave a second connection")
	}
	wait := r.one("pgxpool.acquire")
	if wait.Status.Code != codes.Error || wait.Status.Description != "timeout" {
		t.Errorf("status %+v", wait.Status)
	}
	holds(t, attributes(wait.Attributes), map[string]string{"error.type": "timeout"})

	held.Release()
	r.spans.Reset()
	if _, err := r.pool.Exec(r.request(), `SELECT 1`); err != nil {
		t.Fatal(err)
	}
	if wait := r.one("pgxpool.acquire"); wait.Status.Code != codes.Unset {
		t.Errorf("status %+v of an acquire that got its connection", wait.Status)
	}
}

// The failed connect's own error names the host and the user.
func TestAConnectThatFailsNamesNoHost(t *testing.T) {
	r := record(t, "postgresql://someone@127.0.0.1:1/private")
	if _, err := r.pool.Exec(r.request(), `SELECT 1`); err == nil {
		t.Fatal("127.0.0.1:1 answered")
	}
	wait := r.one("pgxpool.acquire")
	if wait.Status.Code != codes.Error || wait.Status.Description != "transport" {
		t.Errorf("status %+v", wait.Status)
	}
	for key, value := range attributes(wait.Attributes) {
		if strings.Contains(value, "127.0.0.1") || strings.Contains(value, "someone") || strings.Contains(value, "private") {
			t.Errorf("%s = %q", key, value)
		}
	}
}

func TestThePoolsStateIsObserved(t *testing.T) {
	r := onPostgres(t)
	if err := ObservePool(nil, r.pool, "none"); err != nil {
		t.Fatalf("with metrics off: %v", err)
	}
	if err := ObservePool(r.meters, r.pool, "things"); err != nil {
		t.Fatal(err)
	}
	connections := func() map[string]int64 {
		sum, ok := r.metrics()["db.client.connection.count"].Data.(metricdata.Sum[int64])
		if !ok {
			t.Fatal("no db.client.connection.count")
		}
		out := map[string]int64{}
		for _, point := range sum.DataPoints {
			attrs := attributes(point.Attributes.ToSlice())
			holds(t, attrs, map[string]string{"db.client.connection.pool.name": "things"})
			out[attrs["db.client.connection.state"]] = point.Value
		}
		return out
	}
	total := func(name string) int64 {
		sum, ok := r.metrics()[name].Data.(metricdata.Sum[int64])
		if !ok || len(sum.DataPoints) != 1 {
			t.Fatalf("%s: %+v", name, r.metrics()[name].Data)
		}
		return sum.DataPoints[0].Value
	}
	if got := connections(); got["used"] != 0 || got["idle"] != 1 {
		t.Errorf("at rest: %v", got)
	}
	held, err := r.pool.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer held.Release()
	if got := connections(); got["used"] != 1 || got["idle"] != 0 {
		t.Errorf("with one held: %v", got)
	}
	canceled := total("pgxpool.acquire.canceled")
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if _, err := r.pool.Acquire(ctx); err == nil {
		t.Fatal("a pool of one gave a second connection")
	}
	if got := total("pgxpool.acquire.canceled"); got != canceled+1 {
		t.Errorf("canceled %d, want %d", got, canceled+1)
	}
	if got := total("db.client.connection.max"); got != 1 {
		t.Errorf("at most %d", got)
	}
}

// With both signals off a traced connection works as an untraced one.
func TestATracerWithNothingToRecordToLetsQueriesThrough(t *testing.T) {
	config := onPostgres(t).pool.Config()
	config.ConnConfig.Tracer = New(nil, nil)
	pool, err := pgxpool.NewWithConfig(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	batch := &pgx.Batch{}
	batch.Queue(`SELECT 2`)
	if err := pool.SendBatch(t.Context(), batch).Close(); err != nil {
		t.Fatal(err)
	}
	var one int
	if err := pool.QueryRow(t.Context(), `SELECT 1`).Scan(&one); err != nil || one != 1 {
		t.Fatalf("%d %v", one, err)
	}
}
