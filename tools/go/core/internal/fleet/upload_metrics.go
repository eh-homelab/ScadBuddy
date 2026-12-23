package fleet

// Each machine's ended sessions as a metric, by what core holds of them, so that it shows when
// fleetd's backfill stands still and how many sessions a sweep deleted have not come back.
// Grafana's fleet dashboard charts it (deploy/grafana/scadbuddy-fleet.json).

import (
	"context"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

const (
	// endedEvery is how long one read of the ended sessions is reported: every replica reads
	// them, over every session of every machine.
	endedEvery = 5 * time.Minute
	// endedReadTimeout bounds one read.
	endedReadTimeout = 10 * time.Second
)

// endedStates are the values of the attribute state: stored, core holds bytes of the session's
// transcript; deleted, it holds none and a retention sweep deleted the session's uploads (#9617);
// no_transcript, the machine named no transcript; unsent, the machine has one that core never held.
var endedStates = []string{"stored", "deleted", "no_transcript", "unsent"}

const endedSessions = `SELECT hostname, state, count(*) FROM (
	SELECT m.hostname, CASE
		WHEN EXISTS (SELECT 1 FROM fleet_session_files f WHERE f.session_id = h.session_id
			AND f.path = 'transcript.jsonl' AND f.uploaded_bytes > 0) THEN 'stored'
		WHEN EXISTS (SELECT 1 FROM fleet_swept_sessions w WHERE w.session_id = h.session_id) THEN 'deleted'
		WHEN h.transcript_path IS NULL THEN 'no_transcript'
		ELSE 'unsent' END AS state
	FROM fleet_session_hosts h JOIN fleet_machines m ON m.id = h.machine_id
	WHERE NOT h.live) e
	GROUP BY 1, 2`

type endedCount struct {
	machine, state string
	sessions       int64
}

// ObserveUploads registers the gauge scadbuddy.fleet.uploads.sessions: the ended sessions, by
// machine (its host name) and state (endedStates), read at most once per endedEvery. A machine
// with an ended session has every state, 0 included. A read that fails reports nothing for that
// collection and is tried at the next.
func ObserveUploads(mp metric.MeterProvider, pool *pgxpool.Pool) error {
	if mp == nil {
		return nil
	}
	m := mp.Meter("github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet")
	gauge, err := m.Int64ObservableGauge("scadbuddy.fleet.uploads.sessions", metric.WithUnit("{session}"),
		metric.WithDescription("Ended fleet sessions by machine and state: stored, deleted (by the retention, and not back), no_transcript or unsent."))
	if err != nil {
		return err
	}
	var (
		mu     sync.Mutex
		readAt time.Time
		counts []endedCount
	)
	_, err = m.RegisterCallback(func(ctx context.Context, o metric.Observer) error {
		mu.Lock()
		defer mu.Unlock()
		if readAt.IsZero() || time.Since(readAt) >= endedEvery {
			ctx, cancel := context.WithTimeout(ctx, endedReadTimeout)
			defer cancel()
			read, err := endedCounts(ctx, pool)
			if err != nil {
				return err
			}
			counts, readAt = read, time.Now()
		}
		for _, c := range counts {
			o.ObserveInt64(gauge, c.sessions, metric.WithAttributes(
				attribute.String("machine", c.machine), attribute.String("state", c.state)))
		}
		return nil
	}, gauge)
	return err
}

// endedCounts reads endedSessions, with a 0 for each state a machine has no session in. Before
// the API's migration of the swept sessions it is empty.
func endedCounts(ctx context.Context, pool *pgxpool.Pool) ([]endedCount, error) {
	if ready, err := SweptTableReady(ctx, pool); err != nil || !ready {
		return nil, err
	}
	rows, err := pool.Query(ctx, endedSessions)
	if err != nil {
		return nil, err
	}
	of := map[string]map[string]int64{}
	var machine, state string
	var n int64
	if _, err := pgx.ForEachRow(rows, []any{&machine, &state, &n}, func() error {
		if of[machine] == nil {
			of[machine] = map[string]int64{}
		}
		of[machine][state] = n
		return nil
	}); err != nil {
		return nil, err
	}
	var out []endedCount
	for machine, states := range of {
		for _, state := range endedStates {
			out = append(out, endedCount{machine, state, states[state]})
		}
	}
	return out, nil
}
