package fleet

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// LiveFor is how long a live row stays live with no send from its machine (#9634). fleetd
// sends every live row again each --refresh (5 minutes by default), so a row past LiveFor is
// one whose machine stopped reporting it: a session that ended with no transcript to report
// as ended (an SDK session), one that ended while fleetd was down, or a machine that went
// away. fleetd's next send of a session still running makes its row live again. One running
// session is ended too: one whose latest send core refused with 422. fleetd sends such a row
// again only once it changes (internal/report), and a refused send moves no last_seen, so the
// row stays ended until the session's row changes and core takes it.
const LiveFor = 30 * time.Minute

// EndStaleLive ends each live row not sent within LiveFor, as a send of an ended session does:
// live false, no tmux pane, every other fact kept. It reads the database's clock, which wrote
// last_seen. One that a person asked to archive when it ends is archived (archive_ask.go), with no
// push of its files until its machine sends it as ended (askMissedPush). It answers how many it ended.
func EndStaleLive(ctx context.Context, db interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
	QueryRow(context.Context, string, ...any) pgx.Row
}) (int64, error) {
	asks, err := archiveAsks(ctx, db)
	if err != nil {
		return 0, err
	}
	archive := ""
	if asks {
		archive = `archived_by = CASE WHEN archive_asked_at IS NOT NULL THEN archive_asked_by END,
			archived_at = CASE WHEN archive_asked_at IS NOT NULL THEN now() END,`
	}
	tag, err := db.Exec(ctx, `UPDATE fleet_session_hosts SET live = false, tmux_pane = NULL, `+archive+`
			updated_at = now()
		WHERE live AND last_seen < now() - make_interval(secs => $1)`, LiveFor.Seconds())
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}
