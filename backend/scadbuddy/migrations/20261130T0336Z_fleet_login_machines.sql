-- #9063: a fleet login that fleetd captured from one machine's config dir is bound to that
-- machine. Core's `POST /api/v1/internal/crud/fleet-rotator/machines/{machine_id}/logins`
-- writes the row with the credential; only that machine may lease, share, adopt, write back,
-- renew, release or record an event on the login. A login a person adds has no row here and
-- stays shared across machines (owner, 2026-11-28).
--
-- credential_id names an ai_credentials row with no foreign key, as fleet_login_uses does:
-- that table is the agent's schema, applied after this one. A row whose credential is gone
-- binds nothing; core deletes it at the machine's next capture of that account.
--
-- machine_id has no foreign key either, on purpose: a binding outlives its machine's row, so a
-- deleted machine's login never becomes one every machine may use (fail closed).
--
-- One login per (machine, account): a second capture of the account on the machine updates
-- the stored login, never adds a row. account_uuid is lower case.
CREATE TABLE fleet_login_machines (
    credential_id text PRIMARY KEY CHECK (char_length(credential_id) <= 64),
    machine_id text NOT NULL CHECK (char_length(machine_id) = 64),
    account_uuid text NOT NULL CHECK (char_length(account_uuid) <= 200 AND account_uuid = lower(account_uuid)),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (machine_id, account_uuid)
);
