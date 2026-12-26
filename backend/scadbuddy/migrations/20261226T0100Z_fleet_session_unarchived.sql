-- Core archives a session a day after it ended (#11820,
-- tools/go/core/internal/fleet/auto_archive.go). A person who clears the archive mark takes the
-- session out of that: this says when they did. A live send of the session clears it, so a session
-- that runs again is archived after its next end.
ALTER TABLE fleet_session_hosts ADD COLUMN unarchived_at timestamptz;
