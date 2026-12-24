-- #8367: a fleet machine proves itself with a person's `fleet` access token (#8041) alone. The
-- bootstrap proof per machine, the file `fleet-rotator.<machine>` (#8003), is retired: the API
-- issues no credential for one, and neither the API nor core reads service_credentials.machine
-- or fleet_machines.proof_name.
--
-- A `fleet-rotator` credential now always means the in-cluster worker (#8194), whose proof is its
-- ServiceAccount, and core lets it open a target's login. So none exchanged for a bootstrap
-- secret may live on: each is revoked here, and the CHECK refuses a new one, also from a replica
-- of the version before. NOT VALID: the revoked rows stay until they are forgotten, and until then no
-- UPDATE may touch one (none does: every UPDATE of the table picks live rows).
UPDATE service_credentials SET revoked_at = now()
    WHERE caller = 'fleet-rotator' AND proof = 'bootstrap' AND revoked_at IS NULL;
ALTER TABLE service_credentials
    ADD CONSTRAINT service_credentials_no_rotator_secret
    CHECK (NOT (caller = 'fleet-rotator' AND proof = 'bootstrap')) NOT VALID;
