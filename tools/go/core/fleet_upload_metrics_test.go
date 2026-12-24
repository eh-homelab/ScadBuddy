package main

import (
	"maps"
	"testing"
	"time"

	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
)

// The gauge counts each machine's ended sessions once, by what core holds of them: a session the
// retention deleted is "deleted" until its transcript is back, and a live session is none.
func TestTheUploadsGaugeCountsEndedSessionsByState(t *testing.T) {
	f := newFilesAPI(t)
	f.setting(fleet.AgeSetting, 30)
	f.sessionWith(t, false, time.Hour, "stored")
	f.sessionWith(t, true, time.Hour, "live")
	gone := f.sessionWith(t, false, 40*24*time.Hour, "gone")
	back := f.sessionWith(t, false, 40*24*time.Hour, "back")
	if _, err := f.retention().Sweep(t.Context()); err != nil {
		t.Fatal(err)
	}
	f.sql(`INSERT INTO fleet_session_files (session_id, machine_id, path, kind, media_type, uploaded_bytes)
		VALUES ($1, $2, 'transcript.jsonl', 'transcript', 'application/x-ndjson', 5)`, back, machineID)
	for _, path := range []any{nil, "/home/dev/.claude/projects/p/s.jsonl"} {
		id := uuid()
		expect(t, f.rotator("PUT", onMachine+id, sessionBody()).status, 200)
		f.sql(`UPDATE fleet_session_hosts SET live = false, transcript_path = $2 WHERE session_id = $1`, id, path)
	}
	expect(t, f.count(`SELECT count(*) FROM fleet_swept_sessions WHERE session_id IN ($1, $2)`, gone, back), 2)
	// The test's own session is live or not as newFilesAPI left it: it is not counted.
	f.sql(`UPDATE fleet_session_hosts SET live = true WHERE session_id = $1`, f.session)

	reader := sdkmetric.NewManualReader()
	if err := fleet.ObserveUploads(sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader)), f.pool); err != nil {
		t.Fatal(err)
	}
	var rm metricdata.ResourceMetrics
	if err := reader.Collect(t.Context(), &rm); err != nil {
		t.Fatal(err)
	}
	got := map[string]int64{}
	for _, s := range rm.ScopeMetrics {
		for _, m := range s.Metrics {
			expect(t, m.Name, "scadbuddy.fleet.uploads.sessions")
			for _, p := range m.Data.(metricdata.Gauge[int64]).DataPoints {
				machine, _ := p.Attributes.Value("machine")
				state, _ := p.Attributes.Value("state")
				if machine.AsString() == "" {
					t.Error("a point names no machine")
				}
				got[state.AsString()] += p.Value
			}
		}
	}
	want := map[string]int64{"stored": 2, "deleted": 1, "no_transcript": 1, "unsent": 1}
	if !maps.Equal(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}
