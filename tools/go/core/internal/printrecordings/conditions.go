package printrecordings

// A print recording's conditions (#9261), kept in print_recording_conditions so a later sweep
// of the sensor readings never takes them. The API's report write keeps the printer's bed
// and chamber at the job's start and end (camera/recordings.py heaters_of), and each AMS
// unit's drying state at the start (start_drying_on). Once the
// recording ended, RunConditions keeps each AMS unit's humidity and temperature, from
// print_conditions_lead_seconds before the start to the end, read from
// filament_sensor_readings: the readings in that time, the value at the start, and the low,
// high and time-weighted mean over the print.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	conditionsPath = "/api/v1/prints/recordings/{recording_id}/conditions"
	// SettingConditionsLead is core/settings.py's print_conditions_lead_seconds.
	SettingConditionsLead = "print_conditions_lead_seconds"
	defaultConditionsLead = 24 * time.Hour
	maxConditionsLead     = 7 * 24 * time.Hour
	// MaxPoints is the most readings one series keeps; more are averaged in time buckets.
	MaxPoints = 500
)

// Heater is a heater as the report showed it, in degrees C; Target is null when it was off.
type Heater struct {
	Temp   *int `json:"temp"`
	Target *int `json:"target"`
}

// Drying is an AMS unit's drying state at a print's start.
type Drying struct {
	// DryingMinutesLeft is the minutes of drying the report gave; null when it did not dry.
	DryingMinutesLeft *int `json:"drying_minutes_left"`
	// LastDryingAt is the last time a report showed it drying, to within a minute; null
	// when no report did.
	LastDryingAt *time.Time `json:"last_drying_at"`
}

// Point is one reading of a series.
type Point struct {
	At    time.Time `json:"at"`
	Value float64   `json:"value"`
}

// Series is one AMS unit's humidity or temperature around a print.
type Series struct {
	// Unit is the sensor's unit, "%" or "°C".
	Unit string `json:"unit"`
	// AtStart is the newest reading at or before the start; null with none in the lead.
	AtStart *float64 `json:"at_start"`
	// Min, Max and Mean are over the print: the value at the start and each reading
	// during it, the mean weighted by how long each value held. Null with no value.
	Min  *float64 `json:"min"`
	Max  *float64 `json:"max"`
	Mean *float64 `json:"mean"`
	// Points are the readings from the lead's start to the end, oldest first.
	Points []Point `json:"points"`
}

// Unit is one AMS unit of the printer, by the report's AMS id.
type Unit struct {
	AmsID       int     `json:"ams_id"`
	Name        string  `json:"name"`
	Humidity    *Series `json:"humidity"`
	Temperature *Series `json:"temperature"`
}

// AMS is the AMS units' readings around a print.
type AMS struct {
	// From is the lead's start, To the recording's end.
	From  time.Time `json:"from"`
	To    time.Time `json:"to"`
	Units []Unit    `json:"units"`
}

// Conditions is a recording's conditions, as a person reads them.
type Conditions struct {
	RecordingID  string            `json:"recording_id"`
	StartedAt    time.Time         `json:"started_at"`
	EndedAt      *time.Time        `json:"ended_at"`
	StartHeaters map[string]Heater `json:"start_heaters"`
	EndHeaters   map[string]Heater `json:"end_heaters"`
	// StartDrying is each AMS unit's drying state at the start, by its AMS id as text; a
	// unit that neither dried nor had dried is left out. Null with no report at the start.
	StartDrying map[string]Drying `json:"start_drying"`
	// AMS is null until RunConditions kept it; AMSPending says it will.
	AMS        *AMS `json:"ams"`
	AMSPending bool `json:"ams_pending"`
}

func getConditions(r *http.Request, pool *pgxpool.Pool) (any, error) {
	id := strings.ToLower(r.PathValue("recording_id"))
	if !crud.IsUUID(id) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"path", "recording_id"}, Msg: "Input should be a valid UUID"})
	}
	ctx, cancel := context.WithTimeout(r.Context(), readTimeout)
	defer cancel()
	c := Conditions{RecordingID: id}
	var start, end, drying, ams []byte
	var owed *bool
	err := pool.QueryRow(ctx, `SELECT r.started_at, r.ended_at, c.start_heaters, c.end_heaters, c.start_drying, c.ams,
			c.recording_id IS NOT NULL AND c.ams IS NULL
		FROM print_recordings r LEFT JOIN print_recording_conditions c ON c.recording_id = r.id
		WHERE r.id = $1::uuid AND r.deleted_at IS NULL`, id).
		Scan(&c.StartedAt, &c.EndedAt, &start, &end, &drying, &ams, &owed)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, httpx.WithReason(http.StatusNotFound, "no print recording has this id", "recording_not_found")
	}
	if err != nil {
		return nil, err
	}
	c.AMSPending = owed != nil && *owed
	for _, f := range []struct {
		raw []byte
		to  any
	}{{start, &c.StartHeaters}, {end, &c.EndHeaters}, {drying, &c.StartDrying}, {ams, &c.AMS}} {
		if f.raw != nil {
			if err := json.Unmarshal(f.raw, f.to); err != nil {
				return nil, err
			}
		}
	}
	return c, nil
}

// ConditionsOptions say how RunConditions passes. The zero value takes the defaults.
type ConditionsOptions struct {
	// Batch is the most recordings one pass keeps; 20 when 0.
	Batch int
	// Poll is how long RunConditions waits after a short pass; 30 s when 0.
	Poll time.Duration
}

// RunConditions keeps the AMS readings of each ended recording that is owed them, until ctx
// ends: at once while a pass comes back full, else after Poll. Every replica runs it; a row
// one replica holds is skipped by the others (FOR UPDATE SKIP LOCKED). Before the API's
// migration has made the table, it logs that once and waits.
func RunConditions(ctx context.Context, pool *pgxpool.Pool, o ConditionsOptions) {
	if o.Batch <= 0 {
		o.Batch = 20
	}
	if o.Poll <= 0 {
		o.Poll = 30 * time.Second
	}
	waiting := false
	for {
		kept, err := KeepConditions(ctx, pool, o.Batch, time.Now())
		var pg *pgconn.PgError
		var failures KeepFailures
		switch {
		case err == nil || ctx.Err() != nil:
			waiting = false
		case errors.As(err, &failures):
			// KeepConditions logged each failure.
			waiting = false
		case errors.As(err, &pg) && pg.Code == "42P01":
			if !waiting {
				slog.WarnContext(ctx, "the print conditions pass waits for the API's migrations", "error", err.Error())
				waiting = true
			}
		default:
			slog.ErrorContext(ctx, "the print conditions pass failed", "error", err.Error())
		}
		// A full pass reads on at once, failures or not: they are passed over (KeepConditions).
		if ctx.Err() == nil && kept >= o.Batch {
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(o.Poll):
		}
	}
}

// KeepConditions keeps the AMS readings of at most batch ended recordings owed them, oldest
// end first, each in a transaction of its own, and says how many it kept. now is when they
// were kept. A recording whose keep fails is logged and passed over: the pass reads the owed
// recordings after it, a page of batch at a time, until it has kept batch or none is left, so
// failing recordings hold back none after them. The failures come back as one KeepFailures.
func KeepConditions(ctx context.Context, pool *pgxpool.Pool, batch int, now time.Time) (int, error) {
	kept := 0
	var failed []error
	var after *owedRecording
	for kept < batch {
		page, err := owedPage(ctx, pool, after, batch)
		if err != nil {
			return kept, errors.Join(append(failed, err)...)
		}
		for _, o := range page {
			if ctx.Err() != nil {
				return kept, ctx.Err()
			}
			done, err := keepOne(ctx, pool, o.id, now)
			if err != nil {
				slog.ErrorContext(ctx, "a print recording's conditions could not be kept", "recording_id", o.id, "error", err.Error())
				failed = append(failed, fmt.Errorf("recording %s: %w", o.id, err))
				continue
			}
			if done {
				kept++
				if kept >= batch {
					break
				}
			}
		}
		if len(page) < batch {
			break
		}
		after = &page[len(page)-1]
	}
	if len(failed) > 0 {
		return kept, KeepFailures{errs: failed}
	}
	return kept, nil
}

// KeepFailures is the recordings whose keep failed in one pass; each was logged when it failed.
type KeepFailures struct{ errs []error }

func (k KeepFailures) Error() string   { return errors.Join(k.errs...).Error() }
func (k KeepFailures) Unwrap() []error { return k.errs }

type owedRecording struct {
	id    string
	ended time.Time
}

// owedPage reads at most n ended recordings owed their conditions, oldest end first, after
// the one named (none: from the start).
func owedPage(ctx context.Context, pool *pgxpool.Pool, after *owedRecording, n int) ([]owedRecording, error) {
	var end *time.Time
	var id *string
	if after != nil {
		end, id = &after.ended, &after.id
	}
	rows, err := pool.Query(ctx, `SELECT c.recording_id::text, r.ended_at
		FROM print_recording_conditions c JOIN print_recordings r ON r.id = c.recording_id
		WHERE c.ams IS NULL AND r.ended_at IS NOT NULL
			AND ($2::timestamptz IS NULL OR (r.ended_at, c.recording_id) > ($2::timestamptz, $3::uuid))
		ORDER BY r.ended_at, c.recording_id LIMIT $1`, n, end, id)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (owedRecording, error) {
		var o owedRecording
		return o, row.Scan(&o.id, &o.ended)
	})
}

// keepOne keeps one recording's AMS readings, unless another replica holds its row or has
// kept them since the list was read.
func keepOne(ctx context.Context, pool *pgxpool.Pool, id string, now time.Time) (bool, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	var printer string
	var start, end time.Time
	err = tx.QueryRow(ctx, `SELECT r.printer_id::text, r.started_at, r.ended_at
		FROM print_recording_conditions c JOIN print_recordings r ON r.id = c.recording_id
		WHERE c.recording_id = $1::uuid AND c.ams IS NULL AND r.ended_at IS NOT NULL
		FOR UPDATE OF c SKIP LOCKED`, id).Scan(&printer, &start, &end)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	lead, err := conditionsLead(ctx, tx)
	if err != nil {
		return false, err
	}
	ams, err := readAMS(ctx, tx, printer, start, end, lead)
	if err != nil {
		return false, err
	}
	if _, err := tx.Exec(ctx, `UPDATE print_recording_conditions SET ams = $2, ams_at = $3
		WHERE recording_id = $1::uuid`, id, ams, now); err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}

// conditionsLead reads print_conditions_lead_seconds: no row, or one that is no integer from
// 0 to 7 days of seconds, is the default.
func conditionsLead(ctx context.Context, tx pgx.Tx) (time.Duration, error) {
	var raw []byte
	err := tx.QueryRow(ctx, `SELECT value FROM settings WHERE name = $1`, SettingConditionsLead).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return defaultConditionsLead, nil
	}
	if err != nil {
		return 0, err
	}
	// A pointer, so a JSON null, which leaves an int at 0 with no error, is no integer. The limit
	// is compared in seconds: a large number of them overflows a Duration.
	var v *int64
	if json.Unmarshal(raw, &v) != nil || v == nil || *v < 0 || *v > int64(maxConditionsLead/time.Second) {
		return defaultConditionsLead, nil
	}
	return time.Duration(*v) * time.Second, nil
}

// readAMS reads the printer's AMS sensors from start - lead to end, and the newest reading of
// each before that. An archived sensor counts unless it was archived before start - lead. Sensors of one AMS id and kind are one series.
func readAMS(ctx context.Context, tx pgx.Tx, printer string, start, end time.Time, lead time.Duration) (AMS, error) {
	from := start.Add(-lead)
	rows, err := tx.Query(ctx, `SELECT s.ams_id, s.kind, coalesce(s.unit, ''), l.name, r.at, r.value
		FROM filament_location_sensors s JOIN filament_locations l ON l.id = s.location_id
		CROSS JOIN LATERAL (
			(SELECT at, value FROM filament_sensor_readings
				WHERE sensor_id = s.id AND at < $2 ORDER BY at DESC LIMIT 1)
			UNION ALL
			(SELECT at, value FROM filament_sensor_readings
				WHERE sensor_id = s.id AND at >= $2 AND at <= $3)) r
		WHERE s.source = 'ams' AND s.printer_id = $1::uuid
			AND (s.archived_at IS NULL OR s.archived_at >= $2)
		ORDER BY s.ams_id, s.kind, r.at, s.archived_at IS NULL, s.id`, printer, from, end)
	if err != nil {
		return AMS{}, err
	}
	type key struct {
		ams  int
		kind string
	}
	type group struct {
		unit, place string
		// placeAt is when the reading whose sensor named place was taken.
		placeAt time.Time
		before  *Point
		points  []Point
	}
	groups := map[key]*group{}
	var units []int
	err = func() error {
		defer rows.Close()
		for rows.Next() {
			var k key
			var unit, place string
			var p Point
			if err := rows.Scan(&k.ams, &k.kind, &unit, &place, &p.At, &p.Value); err != nil {
				return err
			}
			g := groups[k]
			if g == nil {
				g = &group{}
				groups[k] = g
				if _, seen := groups[key{k.ams, otherKind(k.kind)}]; !seen {
					units = append(units, k.ams)
				}
			}
			g.unit, g.place, g.placeAt = unit, place, p.At
			if p.At.Before(from) {
				if g.before == nil || p.At.After(g.before.At) {
					g.before = &p
				}
				continue
			}
			g.points = append(g.points, p)
		}
		return rows.Err()
	}()
	if err != nil {
		return AMS{}, err
	}
	sort.Ints(units)
	out := AMS{From: from, To: end, Units: []Unit{}}
	for _, id := range units {
		u := Unit{AmsID: id}
		// The unit's name is the place of its newest reading, humidity's on a tie: a unit's
		// sensors can hang off different places (an archived place and its replacement).
		// Of one kind's readings at the same time, a live sensor's comes last (the ORDER BY), so
		// its place names the unit.
		var namedAt time.Time
		for _, f := range []struct {
			kind string
			to   **Series
		}{{"humidity", &u.Humidity}, {"temperature", &u.Temperature}} {
			kind, to := f.kind, f.to
			g := groups[key{id, kind}]
			if g == nil {
				continue
			}
			if u.Name == "" || g.placeAt.After(namedAt) {
				u.Name, namedAt = g.place, g.placeAt
			}
			points := g.points
			if g.before != nil {
				points = append([]Point{{At: from, Value: g.before.Value}}, points...)
			}
			s := seriesOf(points, start, end)
			s.Unit = g.unit
			*to = &s
		}
		out.Units = append(out.Units, u)
	}
	return out, nil
}

func otherKind(kind string) string {
	if kind == "humidity" {
		return "temperature"
	}
	return "humidity"
}

// seriesOf works a series out of its points, oldest first, for a print from start to end.
func seriesOf(points []Point, start, end time.Time) Series {
	s := Series{Points: downsample(points, MaxPoints)}
	var during []Point
	for _, p := range points {
		switch {
		case !p.At.After(start):
			v := p.Value
			s.AtStart = &v
		case !p.At.After(end):
			during = append(during, p)
		}
	}
	held := during
	if s.AtStart != nil {
		held = append([]Point{{At: start, Value: *s.AtStart}}, during...)
	}
	if len(held) == 0 {
		return s
	}
	lo, hi := math.Inf(1), math.Inf(-1)
	var sum, weight float64
	for i, p := range held {
		lo, hi = math.Min(lo, p.Value), math.Max(hi, p.Value)
		until := end
		if i+1 < len(held) {
			until = held[i+1].At
		}
		w := until.Sub(p.At).Seconds()
		sum += p.Value * w
		weight += w
	}
	mean := held[len(held)-1].Value
	if weight > 0 {
		mean = sum / weight
	}
	mean = math.Round(mean*10) / 10
	s.Min, s.Max, s.Mean = &lo, &hi, &mean
	return s
}

// downsample keeps points as they are when they are at most max, else the mean of each of
// max equal spans of time, at the span's first point.
func downsample(points []Point, max int) []Point {
	if len(points) <= max {
		return append([]Point{}, points...)
	}
	first, last := points[0].At, points[len(points)-1].At
	span := last.Sub(first) / time.Duration(max)
	if span <= 0 {
		return append([]Point{}, points[:max]...)
	}
	var out []Point
	var sum float64
	var n int
	var at time.Time
	bucket := -1
	flush := func() {
		if n > 0 {
			out = append(out, Point{At: at, Value: math.Round(sum/float64(n)*10) / 10})
		}
	}
	for _, p := range points {
		b := min(int(p.At.Sub(first)/span), max-1)
		if b != bucket {
			flush()
			bucket, sum, n, at = b, 0, 0, p.At
		}
		sum += p.Value
		n++
	}
	flush()
	return out
}
