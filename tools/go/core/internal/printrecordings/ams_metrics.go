package printrecordings

// The AMS units' sensors as metrics (#9261): at each collection, the newest humidity and
// temperature of each live AMS sensor, read from filament_location_sensors, which the
// API's report write keeps (filament/sensors.py capture_ams_on). Grafana's filament
// dashboard charts them (deploy/grafana/scadbuddy-filament.json, "AMS humidity").

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

const (
	amsScope = "github.com/eh-homelab/ScadBuddy/tools/go/core/internal/printrecordings"
	// amsFresh is how old a sensor's last reading may be and still be reported: the report
	// write stores an unchanged value again after filament/sensors.py SAME_VALUE_EVERY
	// (15 minutes), so a unit that still reports is never older than that.
	amsFresh = 20 * time.Minute
	// amsReadTimeout bounds one collection's read.
	amsReadTimeout = 5 * time.Second
)

// ObserveAMS registers the gauges scadbuddy.ams.humidity (%) and scadbuddy.ams.temperature
// (Cel), one series per AMS unit, with the attributes printer_id, printer (its name),
// ams_id and ams (the unit's place name). A sensor that is archived, unreachable or has no
// reading in amsFresh is left out, so a printer that is off shows no value rather than its
// last one. A read that fails reports nothing for that collection.
func ObserveAMS(mp metric.MeterProvider, pool *pgxpool.Pool) error {
	if mp == nil {
		return nil
	}
	m := mp.Meter(amsScope)
	humidity, err := m.Float64ObservableGauge("scadbuddy.ams.humidity", metric.WithUnit("%"),
		metric.WithDescription("An AMS unit's newest relative humidity."))
	if err != nil {
		return err
	}
	temperature, err := m.Float64ObservableGauge("scadbuddy.ams.temperature", metric.WithUnit("Cel"),
		metric.WithDescription("An AMS unit's newest temperature."))
	if err != nil {
		return err
	}
	_, err = m.RegisterCallback(func(ctx context.Context, o metric.Observer) error {
		ctx, cancel := context.WithTimeout(ctx, amsReadTimeout)
		defer cancel()
		readings, err := amsReadings(ctx, pool, time.Now().Add(-amsFresh))
		if err != nil {
			return err
		}
		for _, r := range readings {
			gauge := humidity
			if r.kind == "temperature" {
				gauge = temperature
			}
			o.ObserveFloat64(gauge, r.value, metric.WithAttributes(
				attribute.String("printer_id", r.printerID),
				attribute.String("printer", r.printer),
				attribute.Int("ams_id", r.amsID),
				attribute.String("ams", r.ams),
			))
		}
		return nil
	}, humidity, temperature)
	return err
}

type amsReading struct {
	printerID, printer, ams, kind string
	amsID                         int
	value                         float64
}

// amsReadings are the live AMS sensors' newest values read after since.
func amsReadings(ctx context.Context, pool *pgxpool.Pool, since time.Time) ([]amsReading, error) {
	rows, err := pool.Query(ctx, `SELECT s.printer_id::text, p.name, s.ams_id, l.name, s.kind, s.last_value
		FROM filament_location_sensors s
		JOIN printers p ON p.id = s.printer_id
		JOIN filament_locations l ON l.id = s.location_id
		WHERE s.source = 'ams' AND s.archived_at IS NULL AND s.reachable
			AND s.last_value IS NOT NULL AND s.last_at >= $1
		ORDER BY s.printer_id, s.ams_id, s.kind`, since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var found []amsReading
	for rows.Next() {
		var r amsReading
		if err := rows.Scan(&r.printerID, &r.printer, &r.amsID, &r.ams, &r.kind, &r.value); err != nil {
			return nil, err
		}
		found = append(found, r)
	}
	return found, rows.Err()
}
