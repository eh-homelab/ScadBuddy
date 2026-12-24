package main

import (
	"maps"
	"testing"
	"time"

	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/upload"
)

// The uploads' metrics carry only kind, state and result, and a state with nothing in it reads 0
// once it is empty again.
func TestTheUploadsMetrics(t *testing.T) {
	reader := sdkmetric.NewManualReader()
	out := &tel{}
	out.uploadInstruments(sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader)).Meter(scope))
	start := time.Now().Unix()
	out.uploaded(true, 7, true)
	out.uploaded(false, 5, false)
	ended := upload.Standing{Files: map[upload.State]int{upload.Waiting: 3}, Sessions: map[upload.State]int{upload.Waiting: 2}}
	out.uploadsStand(upload.Standing{}, ended)
	delete(ended.Sessions, upload.Waiting)
	out.uploadsStand(upload.Standing{}, ended)

	var rm metricdata.ResourceMetrics
	if err := reader.Collect(t.Context(), &rm); err != nil {
		t.Fatal(err)
	}
	got := map[string]int64{}
	for _, s := range rm.ScopeMetrics {
		for _, m := range s.Metrics {
			var points []metricdata.DataPoint[int64]
			switch d := m.Data.(type) {
			case metricdata.Gauge[int64]:
				points = d.DataPoints
			case metricdata.Sum[int64]:
				points = d.DataPoints
			}
			for _, p := range points {
				name := m.Name
				for _, kv := range p.Attributes.ToSlice() {
					name += " " + string(kv.Key) + "=" + kv.Value.AsString()
				}
				got[name] = p.Value
			}
		}
	}
	const last = "fleetd.uploads.last_success kind=live"
	if got[last] < start {
		t.Errorf("%s = %d, want at least %d", last, got[last], start)
	}
	delete(got, last)
	want := map[string]int64{
		"fleetd.uploads.bytes kind=live":                 7,
		"fleetd.uploads.writes kind=live result=ok":      1,
		"fleetd.uploads.writes kind=ended result=failed": 1,
	}
	for _, kind := range []string{"live", "ended"} {
		for _, state := range upload.States {
			want["fleetd.uploads.files kind="+kind+" state="+string(state)] = 0
			want["fleetd.uploads.sessions kind="+kind+" state="+string(state)] = 0
		}
	}
	want["fleetd.uploads.files kind=ended state=waiting"] = 3
	if !maps.Equal(got, want) {
		t.Errorf("got %v\nwant %v", got, want)
	}
}
