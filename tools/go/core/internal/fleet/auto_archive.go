package fleet

// The archive of a session that ended a while ago (#11820). Nothing on a machine says that a
// session was archived in Claude, and Claude archives one by itself when its process ends, so core
// goes by the end: a row that is not live and was last seen ArchiveAfter ago is archived by the
// next sweep (retention.go), whoever ended it and wherever.
//
// An archive first asks for what is missing. The machine counts the files that core does not hold
// (unsent.go). When that count is newer than the row and names no file that fleetd can send, core
// has the session; else the machine is asked for its files, as a person's archive asks (archive_push.go).
//
// A person's unarchive keeps the session out (unarchived_at) until it runs again.

import (
	"context"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// ArchiveAfter is how long after a session's last live send the sweep archives it.
	ArchiveAfter = 24 * time.Hour
	// autoArchiveBatch is the most sessions one sweep archives, so a fleet with thousands of old
	// ones does not ask its machines for all their files at once.
	autoArchiveBatch = 500
	// autoArchivedBy is archived_by of a session that core archived; a person's holds their principal.
	autoArchivedBy = "fleet"
	// unarchivedMigration adds unarchived_at. Until the API has applied it, nothing is archived here:
	// a person's unarchive could not be told from a session that was never archived.
	unarchivedMigration = "20261226T0100Z_fleet_session_unarchived"
)

var (
	unarchivedReady atomic.Bool
	// archiveBatch is SetArchiveBatch's; 0 is autoArchiveBatch.
	archiveBatch atomic.Int64
)

// SetArchiveBatch sets the most sessions that one sweep archives, for a test, and answers the
// function that puts autoArchiveBatch back.
func SetArchiveBatch(n int64) (restore func()) {
	archiveBatch.Store(n)
	return func() { archiveBatch.Store(0) }
}

func keepsUnarchived(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}) (bool, error) {
	return migrated(ctx, q, &unarchivedReady, unarchivedMigration)
}

// ArchiveEnded archives up to autoArchiveBatch of the sessions that ended ArchiveAfter ago, the
// oldest first, and asks their machines for the files that core may lack. A row another
// transaction holds waits for the next sweep. It answers how many it archived and how many
// of them it asked for.
func ArchiveEnded(ctx context.Context, pool *pgxpool.Pool) (archived, asked int64, err error) {
	ready, err := keepsUnarchived(ctx, pool)
	if err != nil || !ready {
		return 0, 0, err
	}
	batch := archiveBatch.Load()
	if batch == 0 {
		batch = autoArchiveBatch
	}
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		// A session whose uploads the retention deleted since it ran is not asked for: its files
		// would come back.
		rows, err := tx.Query(ctx, `WITH due AS MATERIALIZED (
				SELECT h.session_id, h.machine_id, h.last_seen, h.updated_at FROM fleet_session_hosts h
				WHERE NOT h.live AND h.archived_at IS NULL AND h.unarchived_at IS NULL
					AND h.last_seen < now() - make_interval(secs => $1)
				ORDER BY h.last_seen, h.session_id, h.machine_id LIMIT $2 FOR UPDATE SKIP LOCKED),
			done AS (UPDATE fleet_session_hosts h SET archived_at = now(), archived_by = $3, updated_at = now()
				FROM due WHERE h.session_id = due.session_id AND h.machine_id = due.machine_id)
			SELECT k.session_id::text, k.machine_id,
				(c.counted_at IS NULL OR c.counted_at < k.updated_at OR u.unsent > u.held)
				AND NOT EXISTS (SELECT 1 FROM fleet_swept_sessions w
					WHERE w.session_id = k.session_id AND w.swept_at > k.last_seen)
			FROM due k `+uploadsJoin, ArchiveAfter.Seconds(), batch, autoArchivedBy)
		if err != nil {
			return err
		}
		var (
			sessions, machines []string
			session, machine   string
			ask                *bool
		)
		tag, err := pgx.ForEachRow(rows, []any{&session, &machine, &ask}, func() error {
			if ask != nil && *ask {
				sessions, machines = append(sessions, session), append(machines, machine)
			}
			return nil
		})
		if err != nil {
			return err
		}
		archived, asked = tag.RowsAffected(), int64(len(sessions))
		if asked == 0 {
			return nil
		}
		if _, err := tx.Exec(ctx, `DELETE FROM fleet_archive_pushes p
			USING unnest($1::uuid[], $2::text[]) AS k (session_id, machine_id)
			WHERE p.session_id = k.session_id AND p.machine_id = k.machine_id`, sessions, machines); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO fleet_archive_pushes (session_id, machine_id)
			SELECT * FROM unnest($1::uuid[], $2::text[])`, sessions, machines)
		return err
	})
	if err != nil {
		return 0, 0, err
	}
	return archived, asked, nil
}
