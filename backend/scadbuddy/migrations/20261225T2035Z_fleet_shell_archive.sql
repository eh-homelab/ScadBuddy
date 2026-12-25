-- Archive for a machine's recorded shells, and for a session that still runs (#11802,
-- tools/go/core/internal/fleet/shell.go and files.go).

-- ScadBuddy's archive mark on a shell that does not run: it leaves the Fleet page's list and
-- keeps its recording. The people who may read the shell set and clear it.
ALTER TABLE fleet_shells ADD COLUMN archived_at timestamptz;
ALTER TABLE fleet_shells ADD COLUMN archived_by text;

-- A person asked, while the session ran on this machine, to archive it once it ends there. Core
-- sets archived_at when the row ends. The ask stays beside the mark, so that a machine which was
-- only away, and whose session still runs in the same process, does not lose it.
ALTER TABLE fleet_session_hosts ADD COLUMN archive_asked_at timestamptz;
ALTER TABLE fleet_session_hosts ADD COLUMN archive_asked_by text;
