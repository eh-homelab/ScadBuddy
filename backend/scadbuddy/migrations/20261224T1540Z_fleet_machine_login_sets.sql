-- The logins a locked fleet machine still rotates among (#11548; fleet_machine_logins,
-- tools/go/core/internal/secrets/fleet_machine_login.go). Empty: no rotation moves the machine, which
-- is what the lock meant before. With some, a rotation takes one of them and no other. An id names an
-- ai_credentials row with no foreign key, as credential_id does: one that is gone is never picked.
-- An unlocked machine has none.
ALTER TABLE fleet_machine_logins
    ADD COLUMN lock_to text[] NOT NULL DEFAULT '{}',
    ADD CONSTRAINT fleet_machine_logins_lock_to_check
        CHECK (cardinality(lock_to) <= 100 AND (locked OR cardinality(lock_to) = 0));
