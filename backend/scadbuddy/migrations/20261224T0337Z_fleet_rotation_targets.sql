-- #8011 (spec 2026-11-26-fleet-session-registry-and-rotator-design §6.9): the GitHub Actions
-- secrets that the fleet's login rotator keeps set to a usable Claude credential.
-- Core's `fleet-rotator` and person routes write both tables; no column holds a secret.
--
-- A machine's login is a rotation target too, but it has no row here: its lease
-- (ai_credentials.leased_to) or its shared use (fleet_login_uses) already says what it holds,
-- and core reads the target from them.
--
-- The credential ids name ai_credentials rows with no foreign key, as fleet_rotations does:
-- that table is the agent's schema, applied after this one.

-- One row per secret. repo is null for an organisation secret, which alone has a visibility.
-- workflows is a list of {repo, file}: the workflows that read the secret.
CREATE TABLE fleet_rotation_targets (
    id uuid PRIMARY KEY,
    owner text NOT NULL CHECK (char_length(owner) BETWEEN 1 AND 100),
    repo text CHECK (char_length(repo) BETWEEN 1 AND 100),
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
    visibility text CHECK (visibility IN ('all', 'private', 'selected')),
    selected_repository_ids bigint[] NOT NULL DEFAULT '{}',
    credential_kind text NOT NULL CHECK (credential_kind IN ('claude_oauth_token', 'anthropic_api_key')),
    workflows jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(workflows) = 'array'),
    -- A person turns a target on. Off, core reveals no credential for it.
    enabled boolean NOT NULL DEFAULT false,
    -- What the secret holds: the credential, its epoch when it was set (null: set it again),
    -- when, and the updated_at that GitHub gave the secret after that write.
    credential_id text,
    credential_epoch integer,
    set_at timestamptz,
    secret_updated_at timestamptz,
    -- A credential that core revealed for this target and whose write is not recorded yet.
    pending_credential_id text,
    pending_epoch integer,
    pending_reason text,
    -- The one worker that writes this target now.
    claimed_by text,
    claimed_until timestamptz,
    -- The GitHub App lost the repository or the organisation.
    broken_at timestamptz,
    broken_reason text,
    -- Someone else wrote or deleted the secret, so the rotator leaves it alone.
    overwritten_at timestamptz,
    last_error text,
    last_error_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((repo IS NULL) = (visibility IS NOT NULL)),
    CHECK (visibility = 'selected' OR selected_repository_ids = '{}'),
    CHECK ((pending_credential_id IS NULL) = (pending_epoch IS NULL)
        AND (pending_credential_id IS NULL) = (pending_reason IS NULL)),
    CHECK ((claimed_by IS NULL) = (claimed_until IS NULL)),
    CHECK ((broken_at IS NULL) = (broken_reason IS NULL))
);

-- GitHub compares an owner's, a repository's and a secret's name without case.
CREATE UNIQUE INDEX fleet_rotation_targets_secret
    ON fleet_rotation_targets (lower(owner), lower(coalesce(repo, '')), lower(name));

-- One row per write of a target's secret: from which credential to which, and why.
CREATE TABLE fleet_target_rotations (
    id uuid PRIMARY KEY,
    target_id uuid NOT NULL REFERENCES fleet_rotation_targets ON DELETE CASCADE,
    from_credential_id text,
    to_credential_id text NOT NULL,
    reason text NOT NULL,
    rotated_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX fleet_target_rotations_target ON fleet_target_rotations (target_id, rotated_at DESC, id DESC);
