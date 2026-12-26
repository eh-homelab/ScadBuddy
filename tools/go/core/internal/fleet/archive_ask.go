package fleet

// Archiving a session that still runs (#11802). The archive mark puts away a finished session, so
// a plain archive of a live one is refused (files.go setArchived). With `when_ended` the person's
// ask is kept on the session's row instead (archive_asked_at, archive_asked_by), and the row is
// archived when it ends: by its machine's send of the ended session (registry.go putSession), or
// because its machine stopped sending it (stale.go). It ends no process.
//
// The ask stays beside the mark. When a row that was archived becomes live again, the same process
// means that its machine was only away, and the ask still stands; another process means that the
// session was opened again and is back in use, which ends the ask as it clears the mark. An
// unarchive ends it too.

import (
	"context"
	"net/http"
	"sync/atomic"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// archiveAskMigration adds the columns of the ask, and the archive mark of a shell. Until the API
// has applied it, an ask and a shell's archive are 503 not-migrated.
const archiveAskMigration = "20261225T2035Z_fleet_shell_archive"

var archiveAskReady atomic.Bool

func archiveAsks(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}) (bool, error) {
	return migrated(ctx, q, &archiveAskReady, archiveAskMigration)
}

func notMigrated() error {
	return httpx.WithReason(http.StatusServiceUnavailable, "the API has not applied this route's migration yet", "not-migrated")
}

// sameRun is the SQL that a live send of row h, with the process ($3, $4), goes on with the run that a
// person asked about: the row was not archived since, or it is the same process again.
const sameRun = `(h.archived_at IS NULL OR (h.pid, h.proc_start) IS NOT DISTINCT FROM ($3, $4))`

// askMissedPush asks for the unsent files of a session that the sweep archived for an ask while its
// machine was away (stale.go), once that machine sends the session as ended.
func askMissedPush(ctx context.Context, tx pgx.Tx, session, machineID string) error {
	ready, err := pushTableReady(ctx, tx)
	if err != nil || !ready {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO fleet_archive_pushes (session_id, machine_id)
		SELECT session_id, machine_id FROM fleet_session_hosts
		WHERE session_id = $1 AND machine_id = $2 AND archived_at IS NOT NULL AND archive_asked_at IS NOT NULL
		ON CONFLICT (session_id, machine_id) DO NOTHING`, session, machineID)
	return err
}
