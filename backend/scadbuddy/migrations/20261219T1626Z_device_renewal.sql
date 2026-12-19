-- #10853 (design: docs/superpowers/specs/2026-11-27-devices-design.md, "Token renewal"):
-- a device renews its idle-expired token by signing a challenge with a key that never leaves
-- the phone. core writes these rows (tools/go/core/internal/devices/renew.go).

-- The device's public key, an ECDSA P-384 SubjectPublicKeyInfo in DER (120 bytes). NULL for a
-- device paired by an app that sent none: it cannot renew.
ALTER TABLE devices ADD COLUMN public_key bytea CHECK (octet_length(public_key) <= 200);

-- A renewal challenge, and once spent, the record of the renewal or its refusal. Only the
-- SHA-256 of the challenge and of each token is stored. A challenge is single-use, expires
-- 2 minutes after it was made, and is bound to the device and to the token it was asked with.
CREATE TABLE device_renewals (
    challenge_hash bytea PRIMARY KEY CHECK (octet_length(challenge_hash) = 32),
    device_id      uuid NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
    token_hash     bytea NOT NULL CHECK (octet_length(token_hash) = 32),
    created_at     timestamptz NOT NULL DEFAULT now(),
    expires_at     timestamptz NOT NULL,
    spent_at       timestamptz,
    outcome        text CHECK (outcome IN ('renewed', 'refused')),
    new_token_hash bytea CHECK (octet_length(new_token_hash) = 32),
    CHECK ((outcome IS NULL) = (spent_at IS NULL)),
    CHECK ((outcome IS NOT DISTINCT FROM 'renewed') = (new_token_hash IS NOT NULL))
);
-- The rate limit counts a token's challenges in the last hour.
CREATE INDEX device_renewals_token ON device_renewals (token_hash, created_at);
CREATE INDEX device_renewals_device ON device_renewals (device_id, created_at);
