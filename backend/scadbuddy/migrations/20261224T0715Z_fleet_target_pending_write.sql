-- A rotation target's unrecorded write (#11527): the core server alone reads and writes it
-- (tools/go/core/internal/secrets/fleet_targets_github.go).

-- pending_at is when core last revealed the pending credential, and pending_seen_at the updated_at
-- that GitHub gave the secret just before, null when it did not exist. A later updated_at that is
-- neither pending_seen_at nor soon after pending_at is someone else's write. pending_at is null when
-- nothing is pending, and after a person resumed the target over what its secret holds.
ALTER TABLE fleet_rotation_targets ADD COLUMN pending_at timestamptz;
ALTER TABLE fleet_rotation_targets ADD COLUMN pending_seen_at timestamptz;
ALTER TABLE fleet_rotation_targets ADD CONSTRAINT fleet_rotation_targets_pending_at CHECK (
    (pending_at IS NULL OR pending_credential_id IS NOT NULL)
    AND (pending_seen_at IS NULL OR pending_at IS NOT NULL));
