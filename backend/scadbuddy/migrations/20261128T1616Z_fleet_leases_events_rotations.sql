-- The fleet's login rotator (spec 2026-11-26-fleet-session-registry-and-rotator-design §6.2,
-- #7984): what core's `fleet-rotator` lease, event and rotation routes record. The leases
-- themselves are columns of ai_credentials (leased_to, leased_at, lease_epoch, #7983).
--
-- credential ids name ai_credentials rows with no foreign key: that table is the agent's
-- schema (migrations_agent/), which the API applies after this one, and a deleted credential
-- must not take its history with it. Machine ids have no foreign key in the audit and the
-- events either, so a deleted machine keeps its history too.

-- One row per lease, reveal, write-back, release and rotation. Never a secret: detail names
-- the credential by its id and lease epoch only.
CREATE TABLE fleet_credential_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    machine_id text NOT NULL CHECK (machine_id ~ '^[0-9a-f]{64}$'),
    -- The caller: a `fleet` token's id, or the machine of a bootstrap proof.
    token_id text,
    proof_name text,
    action text NOT NULL CHECK (action IN ('lease', 'reveal', 'write_back', 'release',
                                           'rotation', 'rotation_check')),
    credential_id text,
    rotation_id uuid,
    lease_epoch bigint,
    outcome text NOT NULL CHECK (outcome IN ('ok', 'refused', 'error')),
    detail text NOT NULL DEFAULT '' CHECK (char_length(detail) <= 2000),
    at timestamptz NOT NULL DEFAULT now(),
    CHECK (num_nonnulls(token_id, proof_name) = 1)
);

CREATE INDEX fleet_credential_audit_machine ON fleet_credential_audit (machine_id, at DESC);
CREATE INDEX fleet_credential_audit_credential ON fleet_credential_audit (credential_id, at DESC)
    WHERE credential_id IS NOT NULL;

-- One row per transcript entry the machine service reported (§6.4): the entry's uuid is the
-- key, so an entry sent twice (a retry, two config dirs that share a transcript) changes the
-- pool once.
CREATE TABLE fleet_credential_events (
    entry_uuid uuid PRIMARY KEY,
    machine_id text NOT NULL CHECK (machine_id ~ '^[0-9a-f]{64}$'),
    credential_id text NOT NULL,
    session_id uuid NOT NULL,
    transcript_path text,
    kind text NOT NULL CHECK (kind IN ('rate_limit', 'permanent', 'transient', 'recovered')),
    category text,
    reason text NOT NULL DEFAULT '' CHECK (char_length(reason) <= 2000),
    resets_at timestamptz,
    reset_source text CHECK (reset_source IN ('epoch', 'text', 'default')),
    -- The cooldown the pool took, after the agent's bounds (one second to a day).
    cooldown_until timestamptz,
    occurred_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((kind = 'rate_limit') = (reset_source IS NOT NULL))
);

CREATE INDEX fleet_credential_events_credential ON fleet_credential_events (credential_id, created_at DESC);

-- A rotation (§6.6 step 7) and its check (§6.7): from which login to which, why, and each
-- told session's result. verified_at is set when one session passes.
CREATE TABLE fleet_rotations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    machine_id text NOT NULL REFERENCES fleet_machines ON DELETE CASCADE,
    config_dir text NOT NULL,
    from_credential_id text,
    to_credential_id text NOT NULL,
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 2000),
    rotated_at timestamptz NOT NULL DEFAULT now(),
    -- [{session_id, result: pending|passed|failed|no-answer|unreachable, detail?}]
    sessions jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(sessions) = 'array'),
    verified_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX fleet_rotations_machine ON fleet_rotations (machine_id, rotated_at DESC);
