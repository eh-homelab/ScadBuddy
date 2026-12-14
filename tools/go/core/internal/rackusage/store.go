package rackusage

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// readTimeout is rack/usage.py STATEMENT_TIMEOUT_MS: a stuck read gives its connection back.
const readTimeout = 15 * time.Second

// pendingMaxAge is rack/usage.py PENDING_PICK_MAX_AGE: how long an open pick counts.
const pendingMaxAge = "3 days"

// Usage is rack/rank.py Usage: one serial's use. A serial with no rows is all zeros.
type Usage struct {
	Prints       int64
	PrintSeconds int64
	Grams        float64
	FirstSeenAt  *time.Time
	Pending      int64
	LastUsedAt   *time.Time
}

// SpoolUse is rack/usage.py SpoolUse: one spool's settled prints on one hotend.
type SpoolUse struct {
	SpoolID    *int64     `json:"spool_id"`
	Label      *string    `json:"label"`
	Material   *string    `json:"material"`
	Colour     *string    `json:"colour"`
	Prints     int64      `json:"prints"`
	Grams      float64    `json:"grams"`
	LastUsedAt *time.Time `json:"last_used_at"`
}

// readError hides a read's cause from the log (a database error's text can carry a serial,
// spec 2026-10-01 §7), and keeps it for errors.As, so a database that passes is still a 503.
type readError struct{ err error }

func (e readError) Error() string { return "the recorded hotend usage could not be read" }
func (e readError) Unwrap() error { return e.err }

// usageSQL is rack/usage.py RackUsageStore._usage's statement, word for word, inside a
// select that gives each sum Go's type.
const usageSQL = `SELECT serial, first_seen_at, prints::bigint, print_seconds::bigint, grams::float8,
	last_used_at, pending::bigint FROM (` +
	"SELECT s.serial, seen.first_seen_at, count(p.serial) AS prints," +
	" coalesce(sum(p.print_seconds), 0) AS print_seconds," +
	" coalesce(sum(p.grams), 0) AS grams," +
	" max(p.settled_at) AS last_used_at," +
	" (SELECT coalesce(sum(greatest(k.copies - (SELECT count(*)" +
	"   FROM rack_nozzle_prints AS done" +
	"   WHERE done.queue_item_id = k.queue_item_id AND done.group_id = k.group_id)" +
	"  - (SELECT count(*) FROM rack_nozzle_prints AS done" +
	"   WHERE done.lan_run_id = k.lan_run_id AND done.lan_subtask = k.lan_subtask" +
	"   AND done.group_id = k.group_id), 0)), 0)" +
	"  FROM rack_nozzle_picks AS k" +
	"  WHERE k.serial = s.serial AND k.picked_at > now() - $1::interval) AS pending" +
	" FROM unnest($2::text[]) AS s(serial)" +
	" LEFT JOIN rack_nozzle_seen AS seen ON seen.serial = s.serial" +
	" LEFT JOIN rack_nozzle_prints AS p ON p.serial = s.serial" +
	" GROUP BY s.serial, seen.first_seen_at" +
	`) AS u`

// historySQL is rack/usage.py RackUsageStore._spool_history's statement, word for word,
// inside a select that gives each sum Go's type.
const historySQL = `SELECT serial, spool_id::bigint, label, material, colour, prints::bigint,
	grams::float8, last_used_at FROM (` +
	"SELECT u.serial, u.spool_id," +
	" (array_agg(u.label ORDER BY u.settled_at DESC))[1] AS label," +
	" (array_agg(u.material ORDER BY u.settled_at DESC))[1] AS material," +
	" (array_agg(u.colour ORDER BY u.settled_at DESC))[1] AS colour," +
	" count(DISTINCT u.print_key) AS prints," +
	" coalesce(sum(u.grams), 0) AS grams," +
	" max(u.settled_at) AS last_used_at" +
	" FROM (SELECT p.serial, p.settled_at, p.archive_id::text AS print_key," +
	"  s.spool_id, s.label, s.material, s.colour, s.grams" +
	"  FROM rack_nozzle_prints AS p JOIN rack_nozzle_pick_spools AS s" +
	"  ON s.queue_item_id = p.queue_item_id AND s.group_id = p.group_id" +
	"  WHERE p.serial = ANY($1::text[])" +
	" UNION ALL" +
	" SELECT p.serial, p.settled_at, p.lan_run_id || '/' || p.lan_subtask," +
	"  s.spool_id, s.label, s.material, s.colour, s.grams" +
	"  FROM rack_nozzle_prints AS p JOIN rack_nozzle_pick_spools AS s" +
	"  ON s.lan_run_id = p.lan_run_id AND s.lan_subtask = p.lan_subtask" +
	"  AND s.group_id = p.group_id" +
	"  WHERE p.serial = ANY($1::text[])) AS u" +
	" GROUP BY u.serial, u.spool_id," +
	"  CASE WHEN u.spool_id IS NULL THEN u.label END" +
	" ORDER BY u.serial, prints DESC, last_used_at DESC" +
	`) AS h ORDER BY serial, prints DESC, last_used_at DESC`

// errNoPrinter is a registry id no printer has.
var errNoPrinter = errors.New("no printer has this id")

// nozzleBlock is the printer's stored report's device.nozzle, nil with no report. It is
// errNoPrinter when the registry holds no such printer.
func nozzleBlock(ctx context.Context, pool *pgxpool.Pool, printer string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, readTimeout)
	defer cancel()
	var block []byte
	err := pool.QueryRow(ctx, `SELECT r.report->'device'->'nozzle' FROM printers AS p
		LEFT JOIN printer_reports AS r ON r.printer_id = p.id WHERE p.id = $1::uuid`, printer).Scan(&block)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errNoPrinter
	}
	if err != nil {
		return nil, readError{err}
	}
	return block, nil
}

// unique is the non-empty serials once each, sorted, as usage.py's reads take them.
func unique(serials []string) []string {
	out := []string{}
	for _, s := range serials {
		if s != "" && !slices.Contains(out, s) {
			out = append(out, s)
		}
	}
	slices.Sort(out)
	return out
}

// readUsage is RackUsageStore.usage and .spool_history for the serials.
func readUsage(ctx context.Context, pool *pgxpool.Pool, serials []string) (map[string]Usage, map[string][]SpoolUse, error) {
	usage, history := map[string]Usage{}, map[string][]SpoolUse{}
	serials = unique(serials)
	if len(serials) == 0 {
		return usage, history, nil
	}
	ctx, cancel := context.WithTimeout(ctx, readTimeout)
	defer cancel()
	rows, err := pool.Query(ctx, usageSQL, pendingMaxAge, serials)
	if err != nil {
		return nil, nil, readError{err}
	}
	for rows.Next() {
		var serial string
		var u Usage
		if err := rows.Scan(&serial, &u.FirstSeenAt, &u.Prints, &u.PrintSeconds, &u.Grams, &u.LastUsedAt, &u.Pending); err != nil {
			rows.Close()
			return nil, nil, readError{err}
		}
		u.FirstSeenAt, u.LastUsedAt = utc(u.FirstSeenAt), utc(u.LastUsedAt)
		usage[serial] = u
	}
	if err := rows.Err(); err != nil {
		return nil, nil, readError{err}
	}
	rows, err = pool.Query(ctx, historySQL, serials)
	if err != nil {
		return nil, nil, readError{err}
	}
	defer rows.Close()
	for rows.Next() {
		var serial string
		var s SpoolUse
		if err := rows.Scan(&serial, &s.SpoolID, &s.Label, &s.Material, &s.Colour, &s.Prints, &s.Grams, &s.LastUsedAt); err != nil {
			return nil, nil, readError{err}
		}
		s.LastUsedAt = utc(s.LastUsedAt)
		history[serial] = append(history[serial], s)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, readError{err}
	}
	return usage, history, nil
}

func utc(t *time.Time) *time.Time {
	if t == nil {
		return nil
	}
	u := t.UTC()
	return &u
}
