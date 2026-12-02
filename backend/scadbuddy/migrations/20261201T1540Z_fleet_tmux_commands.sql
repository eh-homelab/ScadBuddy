-- #9413 (spec 2026-12-01-fleet-tmux-sessions-design): Remote Control after a rotation, and a
-- person's spawn and send to a machine's tmux sessions.

-- The tmux pane a live session runs in (TMUX_PANE in its process's environment), as fleetd
-- reports it. Null: not in tmux, or not reported. fleetd finds the pane again at each send.
ALTER TABLE fleet_session_hosts
    ADD COLUMN tmux_pane text CHECK (tmux_pane ~ '^%[0-9]{1,9}$');

-- What fleetd typed into each live session of the rotated dir: one {session_id, result, at}
-- per session, result sent, not-in-tmux or failed. The continue's check stays in sessions.
ALTER TABLE fleet_rotations
    ADD COLUMN remote_control jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(remote_control) = 'array');

-- A person's command to one machine's fleetd: spawn (a new tmux session in dir) or send (text
-- to a session's tmux pane). fleetd claims a pending command once, runs it, and reports the
-- result. text is a send's text: the claim clears it; once the command has expired, the next
-- command write (any machine) or the next list of its machine clears it. text_length and
-- text_sha256 stay for the record. requested_by is the person (a principal).
CREATE TABLE fleet_machine_commands (
    id uuid PRIMARY KEY,
    machine_id text NOT NULL REFERENCES fleet_machines ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('spawn', 'send')),
    session_id uuid,
    dir text CHECK (char_length(dir) <= 4096),
    tmux_session text CHECK (tmux_session ~ '^[A-Za-z0-9_-]{1,64}$'),
    text text,
    text_length integer,
    text_sha256 text CHECK (text_sha256 ~ '^[0-9a-f]{64}$'),
    requested_by text NOT NULL,
    requested_at timestamptz NOT NULL DEFAULT now(),
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'claimed', 'done', 'failed')),
    claimed_at timestamptz,
    done_at timestamptz,
    reason text CHECK (reason ~ '^[a-z0-9-]{1,64}$'),
    CHECK ((kind = 'send') = (session_id IS NOT NULL)),
    CHECK ((kind = 'spawn') = (dir IS NOT NULL))
);

CREATE INDEX fleet_machine_commands_machine ON fleet_machine_commands (machine_id, requested_at DESC);
CREATE INDEX fleet_machine_commands_pending ON fleet_machine_commands (machine_id) WHERE state = 'pending';
