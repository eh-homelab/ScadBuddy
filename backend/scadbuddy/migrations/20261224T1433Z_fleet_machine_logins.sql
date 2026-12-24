-- A person's say over the Claude login of a fleet machine (#11537, #11538;
-- tools/go/core/internal/secrets/fleet_machine_login.go). A machine with no row is unlocked, and no
-- person chose a login for it.
--
-- locked: no rotation moves the machine to another login. Core refuses it, whatever fleetd asks.
--
-- A choice is a number on the row, as a rescan is (#9297): choosing moves choice_seq on, fleetd reads
-- the row on its poll, moves the machine's config dirs to credential_id, and sets choice_done_seq to
-- the seq it ran, with what came of each config dir in results. It is pending while
-- choice_seq > choice_done_seq. It is one move, not a rule: a later rotation may move an unlocked
-- machine on.
--
-- credential_id names an ai_credentials row with no foreign key, as fleet_login_uses does: that
-- table is the agent's schema, applied after this one.
CREATE TABLE fleet_machine_logins (
    machine_id text PRIMARY KEY REFERENCES fleet_machines (id) ON DELETE CASCADE,
    locked boolean NOT NULL DEFAULT false,
    -- When a person last locked or unlocked the machine, and who (a principal).
    locked_at timestamptz,
    locked_by text,
    credential_id text CHECK (char_length(credential_id) <= 64),
    choice_seq bigint NOT NULL DEFAULT 0 CHECK (choice_seq >= 0),
    choice_done_seq bigint NOT NULL DEFAULT 0,
    chosen_at timestamptz,
    chosen_by text,
    ran_at timestamptz,
    -- [{config_dir, result}] of the last choice fleetd ran.
    results jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (choice_done_seq BETWEEN 0 AND choice_seq),
    CHECK ((choice_seq = 0) = (credential_id IS NULL))
);
