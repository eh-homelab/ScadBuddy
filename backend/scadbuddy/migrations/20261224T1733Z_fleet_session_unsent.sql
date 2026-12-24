-- How many of a fleet session's files its machine holds that ScadBuddy does not (#11588). fleetd
-- counts them after an upload pass and sends the sessions whose count changed
-- (tools/go/core/internal/fleet/unsent.go); the Fleet page shows them.

-- When each machine last told its counts. A machine with no row never did, so nothing is known of
-- its sessions; one with an old row says how old its counts are.
CREATE TABLE fleet_unsent_counts (
    machine_id text PRIMARY KEY REFERENCES fleet_machines ON DELETE CASCADE,
    counted_at timestamptz NOT NULL
);

-- A row per session with a file on the machine that is not in the blob store. A session of a machine
-- that told its counts and with no row here has every file there.
CREATE TABLE fleet_session_unsent (
    session_id uuid NOT NULL,
    machine_id text NOT NULL,
    -- The session's files on the machine, and how many are not in the blob store.
    files integer NOT NULL,
    unsent integer NOT NULL CHECK (unsent > 0 AND unsent <= files),
    -- How many of the unsent ones fleetd does not send as they are: too large, refused by core, or of
    -- an ended session whose uploads the retention deleted.
    held integer NOT NULL CHECK (held >= 0 AND held <= unsent),
    PRIMARY KEY (session_id, machine_id),
    FOREIGN KEY (session_id, machine_id) REFERENCES fleet_session_hosts (session_id, machine_id) ON DELETE CASCADE
);

CREATE INDEX fleet_session_unsent_machine ON fleet_session_unsent (machine_id, session_id);
