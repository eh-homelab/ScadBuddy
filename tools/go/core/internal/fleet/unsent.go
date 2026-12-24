package fleet

// How many of each session's files are only on its machine (#11588). Core holds what was sent, never
// what is on the disk, so the machine's fleetd counts: after an upload pass it sends the sessions
// whose count changed since it last told core (UnsentRoutes). A session with every file in the blob
// store has no row, so a machine with thousands of sessions writes only the few that lack one. When
// the machine last told is kept apart, and a person sees it with each count: a machine that is off,
// an older fleetd or uploads that are off leave it old or empty, and then nothing is known.

import (
	"context"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	// unsentTableMigration adds fleet_unsent_counts and fleet_session_unsent. Until the API has
	// applied it, no count is known and fleetd's routes answer 503.
	unsentTableMigration = "20261224T1733Z_fleet_session_unsent"
	// unsentMax is the most sessions one write takes, and unsentBodyMax bounds its body.
	unsentMax     = 500
	unsentBodyMax = 128 << 10
)

var unsentReady atomic.Bool

// unsentTableReady is SweptTableReady for unsentTableMigration.
func unsentTableReady(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}) (bool, error) {
	return migrated(ctx, q, &unsentReady, unsentTableMigration)
}

// unsentCount is a session's files on one machine, how many of them core does not hold (Unsent),
// and how many of those fleetd does not send as they are (Held).
type unsentCount struct {
	SessionID string `json:"session_id"`
	Files     int64  `json:"files"`
	Unsent    int64  `json:"unsent"`
	Held      int64  `json:"held"`
}

// UnsentRoutes are fleetd's side of the counts, for the machine's own token or proof:
//
//	GET …/fleet-rotator/machines/{machine_id}/unsent-files?after=<session id>&limit=<n>
//	PUT …/fleet-rotator/machines/{machine_id}/unsent-files {sessions: [{session_id, files, unsent, held}], done}
//
// The GET answers {sessions, more}, the counts core holds, by session id after `after`: fleetd
// reads them at its start and sends only what differs. The PUT records the sessions it names and
// leaves the others; unsent 0 says that core holds every file of the session. `done` says that core
// now has every count, as of now: the last page of a write, or a write with no session, which says
// that nothing changed. It answers {unknown}: the ids of the sessions named that this machine has no
// row of yet, whose counts fleetd sends again.
func UnsentRoutes(pool *pgxpool.Pool) []crud.Route {
	return []crud.Route{
		{Method: "GET", Path: "/machines/{machine_id}/unsent-files",
			Handle: func(r *http.Request, p crud.Params) (any, error) { return unsentKept(r, p, pool) }},
		{Method: "PUT", Path: "/machines/{machine_id}/unsent-files", MaxBody: unsentBodyMax,
			Handle: func(r *http.Request, p crud.Params) (any, error) { return putUnsent(r, p, pool) }},
	}
}

// unsentTx runs do in a transaction once the caller owns the machine and the tables are there.
func unsentTx(r *http.Request, p crud.Params, pool *pgxpool.Pool, do func(pgx.Tx, string) error) error {
	own, err := ownerOf(r)
	if err != nil {
		return err
	}
	machineID, err := p.Match("machine_id", machinePattern)
	if err != nil {
		return err
	}
	ctx := r.Context()
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if err := owns(ctx, tx, machineID, own); err != nil {
			return err
		}
		ready, err := unsentTableReady(ctx, tx)
		if err != nil {
			return err
		}
		if !ready {
			return httpx.WithReason(http.StatusServiceUnavailable, "the API has not applied this route's migration yet", "not-migrated")
		}
		return do(tx, machineID)
	})
}

func unsentKept(r *http.Request, p crud.Params, pool *pgxpool.Pool) (any, error) {
	after, err := crud.QueryUUID(r, "after", true)
	if err != nil {
		return nil, err
	}
	limit, err := intParam(r, "limit", unsentMax, 1, 1000)
	if err != nil {
		return nil, err
	}
	list := []unsentCount{}
	err = unsentTx(r, p, pool, func(tx pgx.Tx, machineID string) error {
		rows, err := tx.Query(r.Context(), `SELECT session_id::text, files, unsent, held FROM fleet_session_unsent
			WHERE machine_id = $1 AND ($2::uuid IS NULL OR session_id > $2) ORDER BY session_id LIMIT $3`,
			machineID, after, limit+1)
		if err != nil {
			return err
		}
		list, err = pgx.AppendRows(list, rows, pgx.RowToStructByPos[unsentCount])
		return err
	})
	if err != nil {
		return nil, err
	}
	more := int64(len(list)) > limit
	if more {
		list = list[:limit]
	}
	return map[string]any{"sessions": list, "more": more}, nil
}

func putUnsent(r *http.Request, p crud.Params, pool *pgxpool.Pool) (any, error) {
	b, err := crud.ReadBody(r, "sessions", "done")
	if err != nil {
		return nil, err
	}
	var (
		ids                 []string
		files, unsent, held []int64
	)
	seen := map[string]bool{}
	for _, n := range b.Objects("sessions", false, unsentMax, "session_id", "files", "unsent", "held") {
		c := unsentCount{SessionID: n.UUID("session_id"), Files: n.IntRange("files", 0, pushFilesMax),
			Unsent: n.IntRange("unsent", 0, pushFilesMax), Held: n.IntRange("held", 0, pushFilesMax)}
		if c.Unsent > c.Files {
			n.Fail([]string{"unsent"}, "unsent is at most files")
		}
		if c.Held > c.Unsent {
			n.Fail([]string{"held"}, "held is at most unsent")
		}
		if c.SessionID != "" && seen[c.SessionID] {
			n.Fail([]string{"session_id"}, "a session is named once")
		}
		seen[c.SessionID] = true
		n.Done()
		ids, files, unsent, held = append(ids, c.SessionID), append(files, c.Files), append(unsent, c.Unsent), append(held, c.Held)
	}
	done := b.RequiredBool("done")
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	unknown := []string{}
	err = unsentTx(r, p, pool, func(tx pgx.Tx, machineID string) error {
		if len(ids) > 0 {
			if _, err := tx.Exec(ctx, `DELETE FROM fleet_session_unsent u
				USING unnest($2::uuid[], $3::bigint[]) AS k (session_id, unsent)
				WHERE u.machine_id = $1 AND u.session_id = k.session_id AND k.unsent = 0`, machineID, ids, unsent); err != nil {
				return err
			}
			rows, err := tx.Query(ctx, `WITH k AS (
					SELECT * FROM unnest($2::uuid[], $3::bigint[], $4::bigint[], $5::bigint[]) AS k (session_id, files, unsent, held)
					WHERE k.unsent > 0),
				put AS (INSERT INTO fleet_session_unsent (session_id, machine_id, files, unsent, held)
					SELECT k.session_id, h.machine_id, k.files, k.unsent, k.held
					FROM k JOIN fleet_session_hosts h ON h.session_id = k.session_id AND h.machine_id = $1
					ON CONFLICT (session_id, machine_id) DO UPDATE
						SET files = excluded.files, unsent = excluded.unsent, held = excluded.held
					RETURNING session_id)
				SELECT session_id::text FROM k WHERE session_id NOT IN (SELECT session_id FROM put)`,
				machineID, ids, files, unsent, held)
			if err != nil {
				return err
			}
			if unknown, err = pgx.AppendRows(unknown, rows, pgx.RowTo[string]); err != nil {
				return err
			}
		}
		if !done {
			return nil
		}
		_, err := tx.Exec(ctx, `INSERT INTO fleet_unsent_counts (machine_id, counted_at) VALUES ($1, now())
			ON CONFLICT (machine_id) DO UPDATE SET counted_at = excluded.counted_at`, machineID)
		return err
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"unknown": unknown}, nil
}

// sessionUploads is what a person sees of a session's files on one machine. CountedAt is when the
// machine last told its counts, null when it never did: nothing is known then. Files is null when
// every file was in the blob store at that time, since only the sessions that lack one keep a count.
type sessionUploads struct {
	CountedAt *crud.Time `json:"counted_at"`
	Files     *int64     `json:"files"`
	Unsent    int64      `json:"unsent"`
	Held      int64      `json:"held"`
}

// uploadsOf is the sessionUploads of each of the hosts; none before the API's migration.
func uploadsOf(ctx context.Context, pool *pgxpool.Pool, hosts []hostKey) (map[hostKey]*sessionUploads, error) {
	out := map[hostKey]*sessionUploads{}
	if len(hosts) == 0 {
		return out, nil
	}
	ready, err := unsentTableReady(ctx, pool)
	if err != nil || !ready {
		return out, err
	}
	sessions, machines := make([]string, len(hosts)), make([]string, len(hosts))
	for i, h := range hosts {
		sessions[i], machines[i] = h.session, h.machine
	}
	rows, err := pool.Query(ctx, `SELECT k.session_id::text, k.machine_id, `+uploadsColumns+`
		FROM unnest($1::uuid[], $2::text[]) AS k (session_id, machine_id) `+uploadsJoin, sessions, machines)
	if err != nil {
		return nil, err
	}
	var (
		k hostKey
		u uploadsRow
	)
	_, err = pgx.ForEachRow(rows, append([]any{&k.session, &k.machine}, u.targets()...), func() error {
		out[k] = u.uploads()
		return nil
	})
	return out, err
}

// uploadsColumns are an uploadsRow's, and uploadsJoin the tables they are in, for a query whose k
// names a session_id and a machine_id.
const (
	uploadsColumns = `c.counted_at, u.files, u.unsent, u.held`
	uploadsJoin    = `LEFT JOIN fleet_unsent_counts c ON c.machine_id = k.machine_id
		LEFT JOIN fleet_session_unsent u ON u.session_id = k.session_id AND u.machine_id = k.machine_id`
)

type uploadsRow struct {
	counted             *time.Time
	files, unsent, held *int64
}

func (r *uploadsRow) targets() []any { return []any{&r.counted, &r.files, &r.unsent, &r.held} }

func (r *uploadsRow) uploads() *sessionUploads {
	out := &sessionUploads{CountedAt: crud.TimeOf(r.counted)}
	if r.unsent != nil {
		files := *r.files
		out.Files, out.Unsent, out.Held = &files, *r.unsent, *r.held
	}
	return out
}

// uploads is the sessionUploads of each session that core has as live on the person's machines, for
// the Fleet page's list, whose rows come from the fleet server: {uploads: [{session_id, machine_id,
// uploads}]}. The ended sessions' are on their own rows (ended).
func (f *Files) uploads(r *http.Request) (any, error) {
	ctx := r.Context()
	principal, err := person(ctx)
	if err != nil {
		return nil, err
	}
	type row struct {
		SessionID string          `json:"session_id"`
		MachineID string          `json:"machine_id"`
		Uploads   *sessionUploads `json:"uploads"`
	}
	list := []row{}
	ready, err := unsentTableReady(ctx, f.Pool)
	if err != nil {
		return nil, err
	}
	if ready {
		rows, err := f.Pool.Query(ctx, `SELECT k.session_id::text, k.machine_id, `+uploadsColumns+`
			FROM fleet_session_hosts k JOIN fleet_machines m ON m.id = k.machine_id
			JOIN personal_access_tokens t ON t.id = m.token_id `+uploadsJoin+`
			WHERE k.live AND t.principal = $1 ORDER BY k.session_id, k.machine_id`, principal)
		if err != nil {
			return nil, err
		}
		if list, err = pgx.AppendRows(list, rows, func(c pgx.CollectableRow) (row, error) {
			var (
				one row
				u   uploadsRow
			)
			err := c.Scan(append([]any{&one.SessionID, &one.MachineID}, u.targets()...)...)
			one.Uploads = u.uploads()
			return one, err
		}); err != nil {
			return nil, err
		}
	}
	return map[string]any{"uploads": list}, nil
}
