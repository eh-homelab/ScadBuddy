-- #9989: each version of a filament preset is one commit in the git repository
-- `data/presets` (`filament/preset_history.py`). `commit` is that commit's sha, NULL until
-- `commit_pending` has committed the version, after the write's transaction; `message` is
-- the version's stored commit message, NULL when its commit uses the default one
-- (`preset_history.default_message`).
ALTER TABLE filament_preset_versions ADD COLUMN commit text, ADD COLUMN message text;

-- What `commit_pending` reads: the versions with no commit yet, each preset's in
-- version order.
CREATE INDEX filament_preset_versions_uncommitted ON filament_preset_versions
    (preset_id, version) WHERE commit IS NULL;

-- The HEAD the last writer left the presets repository at, as `flows_repo_head` is for
-- flows (#2503). Every API replica commits to the one repository on the NFS share; a
-- writer holds the advisory lock `library/repo_lock.py` `presets_coordinator` takes,
-- waits until git shows this HEAD, commits, and records its own commit here before
-- releasing. One row.
CREATE TABLE presets_repo_head (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    head text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
