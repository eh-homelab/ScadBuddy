-- #9297: a person asks a machine's fleetd to look at its config dirs' logins again, with no
-- restart. A request moves rescan_seq on; fleetd reads the row, runs the rescan, and sets
-- rescan_done_seq to the seq it ran. A request is pending while rescan_seq > rescan_done_seq.
-- rescan_requested_by is the person who asked (a principal), for the audit only.
ALTER TABLE fleet_machines
    ADD COLUMN rescan_seq bigint NOT NULL DEFAULT 0 CHECK (rescan_seq >= 0),
    ADD COLUMN rescan_requested_at timestamptz,
    ADD COLUMN rescan_requested_by text,
    ADD COLUMN rescan_done_seq bigint NOT NULL DEFAULT 0,
    ADD COLUMN rescan_ran_at timestamptz,
    ADD CONSTRAINT fleet_machines_rescan_done CHECK (rescan_done_seq BETWEEN 0 AND rescan_seq);
