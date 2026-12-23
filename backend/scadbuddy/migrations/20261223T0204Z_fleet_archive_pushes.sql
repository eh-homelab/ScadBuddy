-- Archiving a fleet session asks its machine to send the session's unsent files first (#11410).
-- Core writes a row when the archive mark is set (tools/go/core/internal/fleet/archive_push.go);
-- the machine's fleetd reads the rows with files left to send, sends those files before the other
-- ended sessions', and answers how many of the session's files are not in the blob store yet.
CREATE TABLE fleet_archive_pushes (
    -- Each archive writes a new id, so an answer to an earlier one changes nothing.
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    session_id uuid NOT NULL,
    machine_id text NOT NULL,
    asked_at timestamptz NOT NULL DEFAULT now(),
    -- The last answer: the session's files on the machine, and how many are not sent.
    answered_at timestamptz,
    files integer CHECK (files >= 0),
    unsent integer CHECK (unsent >= 0 AND unsent <= files),
    UNIQUE (session_id, machine_id),
    FOREIGN KEY (session_id, machine_id) REFERENCES fleet_session_hosts (session_id, machine_id) ON DELETE CASCADE,
    CHECK ((answered_at IS NULL) = (files IS NULL) AND (files IS NULL) = (unsent IS NULL))
);

CREATE INDEX fleet_archive_pushes_machine ON fleet_archive_pushes (machine_id, id);
