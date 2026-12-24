-- #8367: the columns of the retired bootstrap proof per fleet machine, which no replica has read
-- since 20261224T1520Z_retire_machine_proofs. Each machine's owner is the `fleet` access token that
-- registered it. A database that still holds a machine a proof registered fails here, and loses
-- nothing: forget that machine first (DELETE /api/v1/fleet/machines/{machine_id}).
ALTER TABLE fleet_machines DROP CONSTRAINT fleet_machines_one_owner;
ALTER TABLE fleet_machines ALTER COLUMN token_id SET NOT NULL;
ALTER TABLE fleet_machines DROP COLUMN proof_name;
ALTER TABLE service_credentials DROP COLUMN machine;
