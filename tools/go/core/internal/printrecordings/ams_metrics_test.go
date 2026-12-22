package printrecordings

import (
	"sort"
	"testing"

	"go.opentelemetry.io/otel/attribute"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

// Only a live, reachable sensor read within amsFresh is a series: the stale temperature,
// the archived humidity and the unreachable one are left out.
func TestTheAMSGaugesReportEachLiveUnitsNewestReading(t *testing.T) {
	pool := seed(t)
	seedSensors(t, pool)
	exec(t, pool, `UPDATE filament_location_sensors SET last_value = v.value, last_at = now() - v.age, reachable = v.reachable
		FROM (VALUES ('30000000-0000-4000-8000-000000000001'::uuid, 18.0, interval '1 minute', true),
			('30000000-0000-4000-8000-000000000002'::uuid, 44.5, interval '30 minutes', true),
			('30000000-0000-4000-8000-000000000003'::uuid, 12.0, interval '1 minute', true),
			('30000000-0000-4000-8000-000000000004'::uuid, 11.0, interval '1 minute', true)) v (id, value, age, reachable)
		WHERE filament_location_sensors.id = v.id`)
	exec(t, pool, `INSERT INTO filament_location_sensors
		(id, location_id, source, kind, printer_id, ams_id, name, unit, last_value, last_at, reachable) VALUES
		('30000000-0000-4000-8000-000000000005', '20000000-0000-4000-8000-000000000002', 'ams', 'temperature', $1, 128, 'AMS-HT temperature', '°C', 30, now(), false)`, h2c)

	reader := sdkmetric.NewManualReader()
	if err := ObserveAMS(sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader)), pool); err != nil {
		t.Fatal(err)
	}
	var rm metricdata.ResourceMetrics
	if err := reader.Collect(t.Context(), &rm); err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, scope := range rm.ScopeMetrics {
		for _, m := range scope.Metrics {
			gauge, ok := m.Data.(metricdata.Gauge[float64])
			if !ok {
				t.Fatalf("%s is %T", m.Name, m.Data)
			}
			for _, p := range gauge.DataPoints {
				ams, _ := p.Attributes.Value(attribute.Key("ams"))
				id, _ := p.Attributes.Value(attribute.Key("ams_id"))
				printer, _ := p.Attributes.Value(attribute.Key("printer"))
				printerID, _ := p.Attributes.Value(attribute.Key("printer_id"))
				if printerID.AsString() != h2c {
					t.Errorf("printer_id = %q", printerID.AsString())
				}
				got = append(got, m.Name+" "+m.Unit+" "+printer.AsString()+" "+ams.AsString()+" "+id.Emit()+" "+
					attribute.Float64Value(p.Value).Emit())
			}
		}
	}
	sort.Strings(got)
	want := []string{
		"scadbuddy.ams.humidity % 3DP-31B-598 AMS-A 0 18",
		"scadbuddy.ams.humidity % 3DP-31B-598 AMS-HT 128 11",
	}
	if len(got) != len(want) {
		t.Fatalf("got %q, want %q", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("got %q, want %q", got[i], want[i])
		}
	}
}
