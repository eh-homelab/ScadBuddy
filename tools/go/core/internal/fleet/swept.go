package fleet

import (
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// SweptRoutes is fleetd's read of the sessions the retention swept (retention.go):
// GET …/fleet-rotator/machines/{machine_id}/swept-sessions?after=<session id>&limit=<n>.
// It answers {sessions: [id], more}: each session the machine has a row of whose uploads a
// sweep deleted, with no upload since, by id after `after`. fleetd sends no file of one of them
// again while the session has ended. The list is empty while both limits are off (Limits.Off):
// uploads are then kept forever, so fleetd sends what a sweep deleted earlier again. The
// machine's token or proof must own the machine.
func SweptRoutes(pool *pgxpool.Pool) []crud.Route {
	return []crud.Route{{Method: "GET", Path: "/machines/{machine_id}/swept-sessions",
		Handle: func(r *http.Request, p crud.Params) (any, error) { return swept(r, p, pool) }}}
}

func swept(r *http.Request, p crud.Params, pool *pgxpool.Pool) (any, error) {
	own, err := ownerOf(r)
	if err != nil {
		return nil, err
	}
	machineID, err := p.Match("machine_id", machinePattern)
	if err != nil {
		return nil, err
	}
	after := r.URL.Query().Get("after")
	if after != "" && !crud.IsUUID(after) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "after"}, Msg: "Input should be a session id"})
	}
	limit, err := intParam(r, "limit", 1000, 1, 10000)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	ids := []string{}
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if err := owns(ctx, tx, machineID, own); err != nil {
			return err
		}
		ready, err := SweptTableReady(ctx, tx)
		if err != nil || !ready {
			return err
		}
		limits, err := ReadLimits(ctx, tx)
		if err != nil || limits.Off() {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT w.session_id::text FROM fleet_swept_sessions w
			WHERE ($2 = '' OR w.session_id > $2::uuid)
			AND EXISTS (SELECT 1 FROM fleet_session_hosts h WHERE h.session_id = w.session_id AND h.machine_id = $1)
			AND NOT EXISTS (SELECT 1 FROM fleet_session_files f WHERE f.session_id = w.session_id
				AND f.updated_at > w.swept_at)
			ORDER BY w.session_id LIMIT $3`, machineID, after, limit+1)
		if err != nil {
			return err
		}
		ids, err = pgx.CollectRows(rows, pgx.RowTo[string])
		return err
	})
	if err != nil {
		return nil, err
	}
	more := int64(len(ids)) > limit
	if more {
		ids = ids[:limit]
	}
	return map[string]any{"sessions": ids, "more": more}, nil
}
