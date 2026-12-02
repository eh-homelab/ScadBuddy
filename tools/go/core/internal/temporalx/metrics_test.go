package temporalx

import (
	"context"
	"slices"
	"testing"
	"time"

	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	"go.temporal.io/sdk/client"
)

// collect reads the reader's metrics of the SDK's scope, by name.
func collect(t *testing.T, reader *sdkmetric.ManualReader) map[string]metricdata.Metrics {
	t.Helper()
	var rm metricdata.ResourceMetrics
	if err := reader.Collect(context.Background(), &rm); err != nil {
		t.Fatal(err)
	}
	found := map[string]metricdata.Metrics{}
	for _, sm := range rm.ScopeMetrics {
		if sm.Scope.Name != MeterScope {
			continue
		}
		for _, m := range sm.Metrics {
			found[m.Name] = m
		}
	}
	return found
}

func TestOptionsHaveNoMetricsHandlerWithoutAMeter(t *testing.T) {
	opts, err := options(Config{Address: "127.0.0.1:1", Namespace: DefaultNamespace}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if opts.MetricsHandler != nil {
		t.Fatalf("MetricsHandler = %T, want nil (the SDK's noop)", opts.MetricsHandler)
	}
}

func TestOptionsSendTheSDKsMetricsToTheMeter(t *testing.T) {
	reader := sdkmetric.NewManualReader()
	opts, err := options(Config{Address: "127.0.0.1:1", Namespace: DefaultNamespace}, nil,
		sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader)))
	if err != nil {
		t.Fatal(err)
	}
	if opts.MetricsHandler == nil {
		t.Fatal("MetricsHandler is nil with a meter provider")
	}
	opts.MetricsHandler.Timer("temporal_request_latency").Record(250 * time.Millisecond)
	opts.MetricsHandler.Counter("temporal_request").Inc(1)

	found := collect(t, reader)
	latency, ok := found["temporal_request_latency"].Data.(metricdata.Histogram[float64])
	if !ok {
		t.Fatalf("temporal_request_latency = %#v, want a float64 histogram", found["temporal_request_latency"])
	}
	if unit := found["temporal_request_latency"].Unit; unit != "s" {
		t.Errorf("unit = %q, want s", unit)
	}
	point := latency.DataPoints[0]
	if point.Sum != 0.25 {
		t.Errorf("sum = %v, want 0.25 (seconds)", point.Sum)
	}
	if !slices.Equal(point.Bounds, latencyBuckets) {
		t.Errorf("bounds = %v, want %v", point.Bounds, latencyBuckets)
	}
	if latency.Temporality != metricdata.CumulativeTemporality {
		t.Errorf("temporality = %v, want cumulative", latency.Temporality)
	}
	requests, ok := found["temporal_request"].Data.(metricdata.Sum[int64])
	if !ok || !requests.IsMonotonic {
		t.Errorf("temporal_request = %#v, want a monotonic int64 sum", found["temporal_request"])
	}
}

// A client that cannot reach Temporal still records its failed request: the SDK's own
// metrics reach the meter through the options Client uses.
func TestClientRecordsTheSDKsMetrics(t *testing.T) {
	reader := sdkmetric.NewManualReader()
	opts, err := options(Config{Address: "127.0.0.1:1", Namespace: DefaultNamespace}, nil,
		sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader)))
	if err != nil {
		t.Fatal(err)
	}
	opts.ConnectionOptions.GetSystemInfoTimeout = time.Second
	c, err := client.NewLazyClient(opts)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if _, err := c.DescribeWorkflowExecution(ctx, "nothing", ""); err == nil {
		t.Fatal("a describe against 127.0.0.1:1 succeeded")
	}
	found := collect(t, reader)
	for _, name := range []string{"temporal_request", "temporal_request_failure", "temporal_request_latency"} {
		if _, ok := found[name]; !ok {
			t.Errorf("the SDK recorded no %s", name)
		}
	}
}
