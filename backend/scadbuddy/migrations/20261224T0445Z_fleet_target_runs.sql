-- #8013 (spec 2026-11-26-fleet-session-registry-and-rotator-design §6.9): the GitHub Actions runs
-- that failed because a rotation target's credential reached its usage limit, and the re-run of
-- each. Core's `fleet-rotator` routes write it; no column holds a secret or a run's text.

-- The epoch of the credential that a rotation set, so that a limit found later cools the row only
-- while it still holds that secret. Null in a rotation recorded before this column.
ALTER TABLE fleet_target_rotations ADD COLUMN to_epoch integer;

-- The updated_at that GitHub gave the secret for that write. A job that starts between GitHub's
-- write and core's record (rotated_at) reads the new value, so a run is compared with this time.
-- Null in a rotation recorded before this column.
ALTER TABLE fleet_target_rotations ADD COLUMN secret_updated_at timestamptz;

-- One row per attempt of a run, since GitHub counts a re-run as the run's next attempt.
CREATE TABLE fleet_target_runs (
    target_id uuid NOT NULL REFERENCES fleet_rotation_targets ON DELETE CASCADE,
    repo text NOT NULL CHECK (char_length(repo) BETWEEN 1 AND 100),
    run_id bigint NOT NULL CHECK (run_id > 0),
    run_attempt integer NOT NULL CHECK (run_attempt > 0),
    -- The credential that the run's job read, by the job's start.
    credential_id text NOT NULL,
    reset_at timestamptz NOT NULL,
    -- When core let the worker re-run it: before the call, so that a worker that stops there re-runs
    -- nothing twice. Null again when the worker says that the call failed on the way.
    rerun_at timestamptz,
    -- What the re-run came to; null while it runs, or when the worker never learned it.
    outcome text CHECK (outcome IN ('passed', 'failed', 'limited', 'superseded', 'refused')),
    outcome_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (target_id, repo, run_id, run_attempt),
    CHECK ((outcome IS NULL) = (outcome_at IS NULL)),
    CHECK (outcome IS NULL OR rerun_at IS NOT NULL)
);

CREATE INDEX fleet_target_runs_recent ON fleet_target_runs (target_id, created_at DESC);

-- Selected repositories are for a "selected" organisation secret alone. The table's own CHECK says
-- so too, but is null, and so holds, for a repository secret, whose visibility is null.
ALTER TABLE fleet_rotation_targets ADD CONSTRAINT fleet_rotation_targets_selected
    CHECK (selected_repository_ids = '{}' OR visibility IS NOT DISTINCT FROM 'selected');
