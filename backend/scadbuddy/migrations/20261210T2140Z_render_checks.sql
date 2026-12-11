-- #10216: the mesh checks of a saved output, run in the background after the save.
-- One row per model file (its sha256) and analysis version, so the same bytes are
-- checked and announced once, whichever output holds them.
CREATE TABLE render_checks (
    sha256      text        NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    version     text        NOT NULL,
    -- An output that holds the file: the one the notice opens. NULL once that output
    -- is deleted, until another output of the same file takes the row.
    output_id   text        REFERENCES outputs (output_id) ON DELETE SET NULL,
    -- pending: the check runs. clean: nothing at or above the configured severity.
    -- open: a notice waits. dismissed: a person closed the notice. failed: no result.
    state       text        NOT NULL DEFAULT 'pending'
                CHECK (state IN ('pending', 'clean', 'open', 'dismissed', 'failed')),
    severity    text        CHECK (severity IN ('error', 'warning', 'info')),
    errors      integer     NOT NULL DEFAULT 0,
    warnings    integer     NOT NULL DEFAULT 0,
    suggestions integer     NOT NULL DEFAULT 0,
    -- The first plate with a finding that the notice counts.
    plate       integer     NOT NULL DEFAULT 1,
    detail      text,
    -- How many times the check was begun: a failed check is begun again a few times.
    attempts    integer     NOT NULL DEFAULT 1,
    created_at  timestamptz NOT NULL DEFAULT now(),
    checked_at  timestamptz,
    PRIMARY KEY (sha256, version)
);
CREATE INDEX render_checks_output ON render_checks (output_id);
CREATE INDEX render_checks_waiting ON render_checks (created_at)
    WHERE state IN ('open', 'pending');
