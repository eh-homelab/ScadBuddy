-- #9617: the retention of fleet uploads. Core's sweep (tools/go/core/internal/fleet/retention.go)
-- deletes a whole ended session's uploads (its transcript chunks, its files, their blobs and
-- their fleet_session_files rows) once they pass the settings fleet_uploads_max_age_days or
-- fleet_uploads_max_total_bytes. fleetd still has the session on its machine and would send it
-- all again, so the sweep records the session here first. fleetd reads
-- GET .../fleet-rotator/machines/{machine_id}/swept-sessions and sends no file of a swept
-- session while it has ended. An upload after swept_at takes the session off that list.
CREATE TABLE fleet_swept_sessions (
    session_id uuid PRIMARY KEY,
    swept_at timestamptz NOT NULL DEFAULT now(),
    -- The bytes of the session's blobs the last sweep deleted.
    bytes bigint NOT NULL DEFAULT 0 CHECK (bytes >= 0)
);
