package printrecordings

import (
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// seedSensors gives the H2C two AMS units' sensors, unit 0 humidity and temperature, unit 1
// humidity on an archived sensor and a live one, with readings around done
// (2026-12-02 10:00 to 12:00).
func seedSensors(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	exec(t, pool, `INSERT INTO filament_locations (id, name, kind_id, printer_id, ams_id)
		SELECT v.id::uuid, v.name, (SELECT id FROM filament_location_kinds WHERE ams ORDER BY sort_order LIMIT 1), $1, v.ams
		FROM (VALUES ('20000000-0000-4000-8000-000000000001', 'AMS-A', 0),
			('20000000-0000-4000-8000-000000000002', 'AMS-HT', 128)) v (id, name, ams)`, h2c)
	exec(t, pool, `INSERT INTO filament_location_sensors
		(id, location_id, source, kind, printer_id, ams_id, name, unit, archived_at) VALUES
		('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'ams', 'humidity', $1, 0, 'AMS-A humidity', '%', NULL),
		('30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001', 'ams', 'temperature', $1, 0, 'AMS-A temperature', '°C', NULL),
		('30000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000002', 'ams', 'humidity', $1, 128, 'AMS-HT humidity', '%', now()),
		('30000000-0000-4000-8000-000000000004', '20000000-0000-4000-8000-000000000002', 'ams', 'humidity', $1, 128, 'AMS-HT humidity', '%', NULL)`, h2c)
	exec(t, pool, `INSERT INTO filament_sensor_readings (sensor_id, at, value) VALUES
		-- before the lead (24 h): only the newest counts, as the value at the lead's start
		('30000000-0000-4000-8000-000000000001', '2026-11-30T08:00:00Z', 40),
		('30000000-0000-4000-8000-000000000001', '2026-11-30T09:00:00Z', 30),
		-- in the lead, before the start
		('30000000-0000-4000-8000-000000000001', '2026-12-02T09:30:00Z', 20),
		-- during the print: 20 % holds 30 min, 14 % for 60 min, 18 % for the last 30 min
		('30000000-0000-4000-8000-000000000001', '2026-12-02T10:30:00Z', 14),
		('30000000-0000-4000-8000-000000000001', '2026-12-02T11:30:00Z', 18),
		-- after the end
		('30000000-0000-4000-8000-000000000001', '2026-12-02T13:00:00Z', 50),
		('30000000-0000-4000-8000-000000000002', '2026-12-02T10:40:00Z', 44.5),
		('30000000-0000-4000-8000-000000000003', '2026-12-02T10:10:00Z', 12),
		('30000000-0000-4000-8000-000000000004', '2026-12-02T11:10:00Z', 11)`)
}

func exec(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) {
	t.Helper()
	if _, err := pool.Exec(t.Context(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

func f(v float64) *float64 { return &v }

func at(s string) time.Time {
	v, err := time.Parse(time.RFC3339, s)
	if err != nil {
		panic(err)
	}
	return v
}

func TestAnEndedRecordingKeepsEachAMSUnitsReadings(t *testing.T) {
	pool := seed(t)
	seedSensors(t, pool)
	exec(t, pool, `INSERT INTO print_recording_conditions (recording_id, start_heaters, end_heaters, start_drying)
		VALUES ($1, '{"bed": {"temp": 31, "target": 65}}', '{"bed": {"temp": 64, "target": null}}',
			'{"0": {"drying_minutes_left": null, "last_drying_at": "2026-12-01T21:30:00+00:00"},
			  "128": {"drying_minutes_left": 40, "last_drying_at": "2026-12-02T00:00:00+00:00"}}'),
			($2, NULL, NULL, NULL)`, done, open)

	var before Conditions
	if code := call(t, pool, "/api/v1/prints/recordings/"+done+"/conditions", &before); code != http.StatusOK {
		t.Fatalf("status %d", code)
	}
	if before.AMS != nil || !before.AMSPending || *before.StartHeaters["bed"].Target != 65 || before.EndHeaters["bed"].Target != nil {
		t.Fatalf("before the pass: %+v", before)
	}
	dried, drying := before.StartDrying["0"], before.StartDrying["128"]
	if len(before.StartDrying) != 2 || dried.DryingMinutesLeft != nil || !dried.LastDryingAt.Equal(at("2026-12-01T21:30:00Z")) ||
		*drying.DryingMinutesLeft != 40 || !drying.LastDryingAt.Equal(at("2026-12-02T00:00:00Z")) {
		t.Fatalf("the drying at the start: %+v", before.StartDrying)
	}

	kept, err := KeepConditions(t.Context(), pool, 20, at("2026-12-03T00:00:00Z"))
	if err != nil || kept != 1 {
		t.Fatalf("kept %d, %v; the open recording is not owed yet", kept, err)
	}
	var c Conditions
	call(t, pool, "/api/v1/prints/recordings/"+done+"/conditions", &c)
	if c.AMSPending || c.AMS == nil {
		t.Fatalf("after the pass: %+v", c)
	}
	if !c.AMS.From.Equal(at("2026-12-01T10:00:00Z")) || !c.AMS.To.Equal(at("2026-12-02T12:00:00Z")) {
		t.Fatalf("window %s to %s", c.AMS.From, c.AMS.To)
	}
	if len(c.AMS.Units) != 2 {
		t.Fatalf("units %+v", c.AMS.Units)
	}
	a, ht := c.AMS.Units[0], c.AMS.Units[1]
	if a.AmsID != 0 || a.Name != "AMS-A" || ht.AmsID != 128 || ht.Temperature != nil {
		t.Fatalf("units %+v %+v", a, ht)
	}
	h := a.Humidity
	want := []Point{{at("2026-12-01T10:00:00Z"), 30}, {at("2026-12-02T09:30:00Z"), 20},
		{at("2026-12-02T10:30:00Z"), 14}, {at("2026-12-02T11:30:00Z"), 18}}
	if h.Unit != "%" || len(h.Points) != len(want) {
		t.Fatalf("humidity %+v", h)
	}
	for i := range want {
		if !h.Points[i].At.Equal(want[i].At) || h.Points[i].Value != want[i].Value {
			t.Fatalf("point %d: %+v, want %+v", i, h.Points[i], want[i])
		}
	}
	// (20*30 + 14*60 + 18*30) / 120 = 16.5
	if *h.AtStart != 20 || *h.Min != 14 || *h.Max != 20 || *h.Mean != 16.5 {
		t.Fatalf("humidity stats %v %v %v %v", *h.AtStart, *h.Min, *h.Max, *h.Mean)
	}
	temp := a.Temperature
	if temp.AtStart != nil || *temp.Min != 44.5 || *temp.Mean != 44.5 || temp.Unit != "°C" {
		t.Fatalf("temperature %+v", temp)
	}
	// The archived sensor and the live one of the HT are one series.
	if len(ht.Humidity.Points) != 2 || *ht.Humidity.Min != 11 || *ht.Humidity.Max != 12 {
		t.Fatalf("HT humidity %+v", ht.Humidity)
	}

	again, err := KeepConditions(t.Context(), pool, 20, time.Now())
	if err != nil || again != 0 {
		t.Fatalf("a second pass kept %d, %v", again, err)
	}
}

func TestASensorArchivedBeforeTheWindowIsLeftOut(t *testing.T) {
	pool := seed(t)
	seedSensors(t, pool)
	exec(t, pool, `INSERT INTO filament_locations (id, name, kind_id, printer_id, ams_id)
		SELECT '20000000-0000-4000-8000-000000000003', 'AMS-B',
			(SELECT id FROM filament_location_kinds WHERE ams ORDER BY sort_order LIMIT 1), $1, 1`, h2c)
	exec(t, pool, `INSERT INTO filament_location_sensors
		(id, location_id, source, kind, printer_id, ams_id, name, unit, archived_at) VALUES
		('30000000-0000-4000-8000-000000000005', '20000000-0000-4000-8000-000000000003', 'ams', 'humidity', $1, 1,
			'AMS-B humidity', '%', '2026-11-01T00:00:00Z')`, h2c)
	exec(t, pool, `INSERT INTO filament_sensor_readings (sensor_id, at, value)
		VALUES ('30000000-0000-4000-8000-000000000005', '2026-10-31T00:00:00Z', 33)`)
	exec(t, pool, `INSERT INTO print_recording_conditions (recording_id) VALUES ($1)`, done)
	if _, err := KeepConditions(t.Context(), pool, 20, time.Now()); err != nil {
		t.Fatal(err)
	}
	var c Conditions
	call(t, pool, "/api/v1/prints/recordings/"+done+"/conditions", &c)
	for _, u := range c.AMS.Units {
		if u.AmsID == 1 {
			t.Fatalf("a unit archived a month before the print is listed: %+v", u)
		}
	}
	if len(c.AMS.Units) != 2 {
		t.Fatalf("units %+v", c.AMS.Units)
	}
}

func TestTheLeadIsASetting(t *testing.T) {
	pool := seed(t)
	seedSensors(t, pool)
	exec(t, pool, `INSERT INTO settings (name, value) VALUES ($1, '0')`, SettingConditionsLead)
	exec(t, pool, `INSERT INTO print_recording_conditions (recording_id) VALUES ($1)`, done)
	if _, err := KeepConditions(t.Context(), pool, 20, time.Now()); err != nil {
		t.Fatal(err)
	}
	var c Conditions
	call(t, pool, "/api/v1/prints/recordings/"+done+"/conditions", &c)
	h := c.AMS.Units[0].Humidity
	if !c.AMS.From.Equal(at("2026-12-02T10:00:00Z")) || len(h.Points) != 3 || *h.AtStart != 20 {
		t.Fatalf("with no lead: from %s, %+v", c.AMS.From, h)
	}
}

func TestConditionsOfAnUnknownOrDeletedRecording(t *testing.T) {
	pool := seed(t)
	for _, id := range []string{gone, "10000000-0000-4000-8000-0000000000ff"} {
		if code := call(t, pool, "/api/v1/prints/recordings/"+id+"/conditions", nil); code != http.StatusNotFound {
			t.Fatalf("%s: status %d", id, code)
		}
	}
	var c Conditions
	if code := call(t, pool, "/api/v1/prints/recordings/"+first+"/conditions", &c); code != http.StatusOK {
		t.Fatalf("status %d", code)
	}
	if c.AMS != nil || c.AMSPending || c.StartHeaters != nil || c.StartDrying != nil {
		t.Fatalf("a recording with no conditions row: %+v", c)
	}
}

func TestDownsampleAveragesSpansOfTime(t *testing.T) {
	start := at("2026-12-02T00:00:00Z")
	var points []Point
	for i := range 10 {
		points = append(points, Point{At: start.Add(time.Duration(i) * time.Minute), Value: float64(i)})
	}
	got := downsample(points, 5)
	if len(got) != 5 || got[0].Value != 0.5 || got[4].Value != 8.5 || !got[1].At.Equal(start.Add(2*time.Minute)) {
		t.Fatalf("%+v", got)
	}
}

// seedFailing makes the other printer's recording end first, with one NaN reading, which
// JSON cannot hold, so its keep fails on every pass; first and done end after it. All three
// are owed their conditions.
func seedFailing(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	seedSensors(t, pool)
	exec(t, pool, `UPDATE print_recordings SET started_at = '2026-11-30T10:00:00Z', ended_at = '2026-11-30T11:00:00Z',
		end_state = 'FINISH' WHERE id = $1`, open)
	exec(t, pool, `INSERT INTO filament_locations (id, name, kind_id, printer_id, ams_id)
		SELECT '20000000-0000-4000-8000-000000000009', 'AMS-Z',
			(SELECT id FROM filament_location_kinds WHERE ams ORDER BY sort_order LIMIT 1), $1, 0`, other)
	exec(t, pool, `INSERT INTO filament_location_sensors (id, location_id, source, kind, printer_id, ams_id, name, unit)
		VALUES ('30000000-0000-4000-8000-000000000009', '20000000-0000-4000-8000-000000000009', 'ams', 'humidity', $1, 0,
			'AMS-Z humidity', '%')`, other)
	exec(t, pool, `INSERT INTO filament_sensor_readings (sensor_id, at, value)
		VALUES ('30000000-0000-4000-8000-000000000009', '2026-11-30T10:30:00Z', 'NaN')`)
	exec(t, pool, `INSERT INTO print_recording_conditions (recording_id) VALUES ($1), ($2), ($3)`, open, first, done)
}

func TestARecordingWhoseKeepFailsHoldsBackNoneAfterIt(t *testing.T) {
	pool := seed(t)
	seedFailing(t, pool)

	for pass := range 2 {
		kept, err := KeepConditions(t.Context(), pool, 20, time.Now())
		if err == nil || !strings.Contains(err.Error(), open) {
			t.Fatalf("pass %d: the failing recording is not named: %v", pass, err)
		}
		if want := []int{2, 0}[pass]; kept != want {
			t.Fatalf("pass %d kept %d, want %d", pass, kept, want)
		}
	}
	var c Conditions
	call(t, pool, "/api/v1/prints/recordings/"+done+"/conditions", &c)
	if c.AMS == nil || c.AMSPending {
		t.Fatalf("the recording after the failing one: %+v", c)
	}
}

// A batch of 1, so the failing recording fills the first page: the pass reads on past it.
func TestMoreFailingRecordingsThanTheBatchHoldBackNone(t *testing.T) {
	pool := seed(t)
	seedFailing(t, pool)
	for pass, want := range []int{1, 1, 0} {
		kept, err := KeepConditions(t.Context(), pool, 1, time.Now())
		var failures KeepFailures
		if !errors.As(err, &failures) || !strings.Contains(err.Error(), open) {
			t.Fatalf("pass %d: the failing recording is not named: %v", pass, err)
		}
		if kept != want {
			t.Fatalf("pass %d kept %d, want %d", pass, kept, want)
		}
	}
	for _, id := range []string{first, done} {
		var c Conditions
		call(t, pool, "/api/v1/prints/recordings/"+id+"/conditions", &c)
		if c.AMS == nil || c.AMSPending {
			t.Fatalf("recording %s after the failing one: %+v", id, c)
		}
	}
}

func TestAUnitIsNamedByThePlaceOfItsNewestReading(t *testing.T) {
	pool := seed(t)
	seedSensors(t, pool)
	// AMS-A's place was archived and made again; its temperature sensor hangs off the new
	// place and has the unit's newest reading, its humidity sensor off the old one.
	exec(t, pool, `UPDATE filament_locations SET archived_at = now() WHERE id = '20000000-0000-4000-8000-000000000001'`)
	exec(t, pool, `INSERT INTO filament_locations (id, name, kind_id, printer_id, ams_id)
		SELECT '20000000-0000-4000-8000-000000000008', 'AMS-A (new)',
			(SELECT id FROM filament_location_kinds WHERE ams ORDER BY sort_order LIMIT 1), $1, 0`, h2c)
	exec(t, pool, `UPDATE filament_location_sensors SET location_id = '20000000-0000-4000-8000-000000000008'
		WHERE id = '30000000-0000-4000-8000-000000000002'`)
	exec(t, pool, `INSERT INTO filament_sensor_readings (sensor_id, at, value)
		VALUES ('30000000-0000-4000-8000-000000000002', '2026-12-02T11:50:00Z', 40)`)
	exec(t, pool, `INSERT INTO print_recording_conditions (recording_id) VALUES ($1)`, done)
	if _, err := KeepConditions(t.Context(), pool, 20, time.Now()); err != nil {
		t.Fatal(err)
	}
	var c Conditions
	call(t, pool, "/api/v1/prints/recordings/"+done+"/conditions", &c)
	if name := c.AMS.Units[0].Name; name != "AMS-A (new)" {
		t.Fatalf("unit 0 is named %q", name)
	}
}

func TestAUnitWhoseSensorsReadAtOneTimeIsNamedByItsLiveSensor(t *testing.T) {
	pool := seed(t)
	seedSensors(t, pool)
	// AMS-A's humidity sensor was archived with its place and made again on the new place,
	// and both have a reading at the unit's newest time (#11304).
	exec(t, pool, `UPDATE filament_locations SET archived_at = now() WHERE id = '20000000-0000-4000-8000-000000000001'`)
	exec(t, pool, `UPDATE filament_location_sensors SET archived_at = now() WHERE id = '30000000-0000-4000-8000-000000000001'`)
	exec(t, pool, `INSERT INTO filament_locations (id, name, kind_id, printer_id, ams_id)
		SELECT '20000000-0000-4000-8000-000000000008', 'AMS-A (new)',
			(SELECT id FROM filament_location_kinds WHERE ams ORDER BY sort_order LIMIT 1), $1, 0`, h2c)
	exec(t, pool, `INSERT INTO filament_sensor_readings (sensor_id, at, value)
		VALUES ('30000000-0000-4000-8000-000000000001', '2026-12-02T11:50:00Z', 41)`)
	// One live sensor sorts before the archived one by id, the other after it.
	for _, sensor := range []string{"30000000-0000-4000-8000-000000000000", "30000000-0000-4000-8000-000000000009"} {
		exec(t, pool, `INSERT INTO filament_location_sensors (id, location_id, source, kind, printer_id, ams_id, name, unit)
			VALUES ($2, '20000000-0000-4000-8000-000000000008', 'ams', 'humidity', $1, 0, 'AMS-A humidity', '%')`, h2c, sensor)
		exec(t, pool, `INSERT INTO filament_sensor_readings (sensor_id, at, value) VALUES
			($1, '2026-12-02T11:50:00Z', 40)`, sensor)
		exec(t, pool, `DELETE FROM print_recording_conditions WHERE recording_id = $1`, done)
		exec(t, pool, `INSERT INTO print_recording_conditions (recording_id) VALUES ($1)`, done)
		if _, err := KeepConditions(t.Context(), pool, 20, time.Now()); err != nil {
			t.Fatal(err)
		}
		var c Conditions
		call(t, pool, "/api/v1/prints/recordings/"+done+"/conditions", &c)
		if name := c.AMS.Units[0].Name; name != "AMS-A (new)" {
			t.Fatalf("with the live sensor %s, unit 0 is named %q", sensor, name)
		}
		exec(t, pool, `DELETE FROM filament_sensor_readings WHERE sensor_id = $1`, sensor)
		exec(t, pool, `DELETE FROM filament_location_sensors WHERE id = $1`, sensor)
	}
}

// A lead row that is no number of seconds up to 7 days is the default day, a JSON null and a
// number too large for a Duration among them.
func TestAConditionsLeadThisVersionRefusesIsTheDefault(t *testing.T) {
	pool := seed(t)
	for value, want := range map[string]time.Duration{
		"3600": time.Hour, "0": 0, "604800": maxConditionsLead,
		"null": defaultConditionsLead, `"3600"`: defaultConditionsLead, "1.5": defaultConditionsLead,
		"-1": defaultConditionsLead, "604801": defaultConditionsLead, "18446744074": defaultConditionsLead,
	} {
		exec(t, pool, `INSERT INTO settings (name, value) VALUES ($1, $2::jsonb)
			ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, SettingConditionsLead, value)
		var got time.Duration
		if err := pgx.BeginFunc(t.Context(), pool, func(tx pgx.Tx) (err error) {
			got, err = conditionsLead(t.Context(), tx)
			return err
		}); err != nil || got != want {
			t.Errorf("%s: %s %v, want %s", value, got, err, want)
		}
	}
}
