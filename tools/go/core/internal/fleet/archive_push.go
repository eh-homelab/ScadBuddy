package fleet

// The push of one session's files, which an archive (#11410) and a person's refresh ask for.
// Setting the archive mark on a session's row (files.go setArchived), or a refresh of a session,
// live or ended (files.go refresh), writes a row of fleet_archive_pushes. The machine's fleetd,
// which reads them (PushRoutes), compares that session's files with core's again, sends the
// unsent ones, ahead of the live sessions' once a newer full scan lists them, and answers how many
// of its files are not in the blob store. The person sees that answer beside the session: every file sent, some still on the
// machine alone, or no answer (a machine that is off, a fleetd that does not upload). The mark
// does not wait for the push: a machine that never comes back can still have its sessions
// archived.
//
// An unanswered row has no time limit, since core cannot tell a machine that is gone from one that
// was off for months. A person who forgets a machine deletes its rows with its sessions
// (secrets/fleet_forget.go).
//
// Clearing the mark (a person, `fleetd unarchive`, or the session running again) ends the push
// of an archived session (endArchivePush).

import (
	"context"
	"net/http"
	"regexp"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	// pushTableMigration adds fleet_archive_pushes. Until the API has applied it, an archive asks
	// for no push and PushRoutes lists none.
	pushTableMigration = "20261223T0204Z_fleet_archive_pushes"
	// pushSlow is how long a push may go without every file sent before the person's list counts
	// it (ended's unsent): fleetd reads the pushes at each upload pass, a pass a scan.
	pushSlow = 2 * time.Minute
	// pushFilesMax is the most files an answer may count.
	pushFilesMax = 1<<31 - 1
)

var (
	pushReady     atomic.Bool
	pushIDPattern = regexp.MustCompile(`^[1-9][0-9]{0,17}$`)
)

// pushTableReady is SweptTableReady for pushTableMigration.
func pushTableReady(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}) (bool, error) {
	return migrated(ctx, q, &pushReady, pushTableMigration)
}

// archivePush is where the push of a session stands on one machine: Files and Unsent
// are fleetd's last answer, null until it gives one.
type archivePush struct {
	AskedAt    crud.Time  `json:"asked_at"`
	AnsweredAt *crud.Time `json:"answered_at"`
	Files      *int64     `json:"files"`
	Unsent     *int64     `json:"unsent"`
}

// askPush asks the machine for the session's unsent files, in place of an earlier push.
func askPush(ctx context.Context, tx pgx.Tx, session, machineID string) error {
	ready, err := pushTableReady(ctx, tx)
	if err != nil || !ready {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM fleet_archive_pushes WHERE session_id = $1 AND machine_id = $2`,
		session, machineID); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO fleet_archive_pushes (session_id, machine_id) VALUES ($1, $2)`, session, machineID)
	return err
}

// endArchivePush ends the push of a session whose archive mark is about to be cleared. A session
// that is not archived keeps the push a refresh asked for. It locks the host's row before the
// push, in the order setArchived takes them.
func endArchivePush(ctx context.Context, tx pgx.Tx, session, machineID string) error {
	ready, err := pushTableReady(ctx, tx)
	if err != nil || !ready {
		return err
	}
	_, err = tx.Exec(ctx, `WITH h AS MATERIALIZED (SELECT session_id, machine_id FROM fleet_session_hosts
			WHERE session_id = $1 AND machine_id = $2 AND archived_at IS NOT NULL FOR UPDATE)
		DELETE FROM fleet_archive_pushes p USING h
		WHERE p.session_id = h.session_id AND p.machine_id = h.machine_id`, session, machineID)
	return err
}

// hostKey names a session's row on one machine.
type hostKey struct{ session, machine string }

// pushesOf is the push of each of the hosts that has one.
func pushesOf(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, hosts []hostKey) (map[hostKey]*archivePush, error) {
	out := map[hostKey]*archivePush{}
	if len(hosts) == 0 {
		return out, nil
	}
	ready, err := pushTableReady(ctx, q)
	if err != nil || !ready {
		return out, err
	}
	sessions, machines := make([]string, len(hosts)), make([]string, len(hosts))
	for i, h := range hosts {
		sessions[i], machines[i] = h.session, h.machine
	}
	rows, err := q.Query(ctx, `SELECT p.session_id::text, p.machine_id, p.asked_at, p.answered_at, p.files, p.unsent
		FROM fleet_archive_pushes p
		JOIN unnest($1::uuid[], $2::text[]) AS k (session_id, machine_id) USING (session_id, machine_id)`,
		sessions, machines)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var (
			k        hostKey
			p        archivePush
			asked    time.Time
			answered *time.Time
		)
		if err := rows.Scan(&k.session, &k.machine, &asked, &answered, &p.Files, &p.Unsent); err != nil {
			return nil, err
		}
		p.AskedAt, p.AnsweredAt = crud.Time(asked), crud.TimeOf(answered)
		out[k] = &p
	}
	return out, rows.Err()
}

// unsentPushes is how many archived sessions of the person's machines (one machine's when
// machineID is not "") were asked for their files at least pushSlow ago and are not all sent.
func unsentPushes(ctx context.Context, pool *pgxpool.Pool, principal, machineID string) (int64, error) {
	ready, err := pushTableReady(ctx, pool)
	if err != nil || !ready {
		return 0, err
	}
	var n int64
	err = pool.QueryRow(ctx, `SELECT count(*) FROM fleet_archive_pushes p
		JOIN fleet_session_hosts h USING (session_id, machine_id)
		JOIN fleet_machines m ON m.id = p.machine_id
		JOIN personal_access_tokens k ON k.id = m.token_id
		WHERE k.principal = $1 AND ($2::text = '' OR p.machine_id = $2) AND h.archived_at IS NOT NULL
			AND p.unsent IS DISTINCT FROM 0 AND p.asked_at < now() - make_interval(secs => $3)`,
		principal, machineID, pushSlow.Seconds()).Scan(&n)
	return n, err
}

// PushRoutes are fleetd's side of the pushes, for the machine's own token:
//
//	GET …/fleet-rotator/machines/{machine_id}/archive-pushes?after=<id>&limit=<n>
//	PUT …/fleet-rotator/machines/{machine_id}/archive-pushes/{push_id} {files, unsent}
//
// The GET answers {pushes: [{id, session_id}], more}: the machine's sessions with a push whose
// files are not all sent, by id after `after`. It leaves out a session the retention swept after
// fleetd's last answer: a file fleetd cannot send keeps a push open, and fleetd would send the
// session's deleted uploads again. The PUT records fleetd's answer; a push that an
// unarchive, a new archive or a new refresh ended is 404 unknown-push.
func PushRoutes(pool *pgxpool.Pool) []crud.Route {
	return []crud.Route{
		{Method: "GET", Path: "/machines/{machine_id}/archive-pushes",
			Handle: func(r *http.Request, p crud.Params) (any, error) { return pushes(r, p, pool) }},
		{Method: "PUT", Path: "/machines/{machine_id}/archive-pushes/{push_id}", MaxBody: filesBodyMax,
			Handle: func(r *http.Request, p crud.Params) (any, error) { return answerPush(r, p, pool) }},
	}
}

type pushAsk struct {
	ID        int64  `json:"id"`
	SessionID string `json:"session_id"`
}

func pushes(r *http.Request, p crud.Params, pool *pgxpool.Pool) (any, error) {
	own, err := ownerOf(r)
	if err != nil {
		return nil, err
	}
	machineID, err := p.Match("machine_id", machinePattern)
	if err != nil {
		return nil, err
	}
	after, err := intParam(r, "after", 0, 0, 1<<62)
	if err != nil {
		return nil, err
	}
	limit, err := intParam(r, "limit", pageMax2, 1, 1000)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	list := []pushAsk{}
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if err := owns(ctx, tx, machineID, own); err != nil {
			return err
		}
		ready, err := pushTableReady(ctx, tx)
		if err != nil || !ready {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT p.id, p.session_id::text FROM fleet_archive_pushes p
			WHERE p.machine_id = $1 AND p.id > $2 AND p.unsent IS DISTINCT FROM 0
				AND NOT EXISTS (SELECT 1 FROM fleet_swept_sessions w
					WHERE w.session_id = p.session_id AND w.swept_at > p.answered_at)
			ORDER BY p.id LIMIT $3`, machineID, after, limit+1)
		if err != nil {
			return err
		}
		list, err = pgx.AppendRows(list, rows, pgx.RowToStructByPos[pushAsk])
		return err
	})
	if err != nil {
		return nil, err
	}
	more := int64(len(list)) > limit
	if more {
		list = list[:limit]
	}
	return map[string]any{"pushes": list, "more": more}, nil
}

func answerPush(r *http.Request, p crud.Params, pool *pgxpool.Pool) (any, error) {
	own, err := ownerOf(r)
	if err != nil {
		return nil, err
	}
	machineID, err := p.Match("machine_id", machinePattern)
	if err != nil {
		return nil, err
	}
	id, err := p.Match("push_id", pushIDPattern)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "files", "unsent")
	if err != nil {
		return nil, err
	}
	files, unsent := b.IntRange("files", 0, pushFilesMax), b.IntRange("unsent", 0, pushFilesMax)
	if unsent > files {
		b.Fail([]string{"unsent"}, "unsent is at most files")
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if err := owns(ctx, tx, machineID, own); err != nil {
			return err
		}
		gone := httpx.WithReason(http.StatusNotFound, "that push of the session is over", "unknown-push")
		ready, err := pushTableReady(ctx, tx)
		if err != nil {
			return err
		}
		if !ready {
			return gone
		}
		tag, err := tx.Exec(ctx, `UPDATE fleet_archive_pushes SET answered_at = now(), files = $3, unsent = $4
			WHERE id = $1::bigint AND machine_id = $2`, id, machineID, files, unsent)
		if err == nil && tag.RowsAffected() == 0 {
			return gone
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"files": files, "unsent": unsent}, nil
}
