-- The folders of a fleet machine in which fleetd keeps a `claude remote-control` server running
-- (#11803, epic #11754; tools/go/core/internal/fleet/remote_folders.go). A person writes the list on
-- the Fleet page; fleetd reads it with its rescan poll and reports the state of each folder's server.
CREATE TABLE fleet_remote_folders (
    id uuid PRIMARY KEY,
    machine_id text NOT NULL REFERENCES fleet_machines (id) ON DELETE CASCADE,
    dir text NOT NULL CHECK (char_length(dir) <= 4096),
    -- Remote Control's --spawn: each new session in the folder itself, or in a git worktree of its own.
    mode text NOT NULL DEFAULT 'same-dir' CHECK (mode IN ('same-dir', 'worktree')),
    -- The person (a principal) who last set the folder.
    set_by text NOT NULL,
    -- What fleetd last reported, null until it did.
    state text CHECK (state IN ('starting', 'connected', 'waiting-for-person', 'waiting-for-idle',
        'other-server', 'failed')),
    reason text CHECK (reason ~ '^[a-z0-9-]{1,64}$'),
    reported_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (machine_id, dir)
);

-- No event holds the folder's path.
CREATE CONSTRAINT TRIGGER fleet_remote_folders_event AFTER INSERT OR UPDATE OR DELETE ON fleet_remote_folders
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('remote_folder.changed',
  '{"remote_folder_id": "id", "machine_id": "machine_id", "state": "state"}', 'reported_at,reason');
