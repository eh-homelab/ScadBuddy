-- #11599: copy. A person asks fleetd to open a copy of a session's conversation in tmux, as a session
-- of its own, while the session goes on: the way into one that another program runs with no terminal
-- (tools/go/core/internal/fleet/tmux.go copy, spec 2026-12-01-fleet-tmux-sessions-design §5e).
ALTER TABLE fleet_machine_commands DROP CONSTRAINT fleet_machine_commands_kind_check;
ALTER TABLE fleet_machine_commands ADD CONSTRAINT fleet_machine_commands_kind_check
    CHECK (kind IN ('spawn', 'send', 'capture', 'adopt', 'restart', 'copy'));
ALTER TABLE fleet_machine_commands DROP CONSTRAINT fleet_machine_commands_check;
ALTER TABLE fleet_machine_commands ADD CONSTRAINT fleet_machine_commands_check
    CHECK ((kind IN ('send', 'capture', 'adopt', 'restart', 'copy')) = (session_id IS NOT NULL));

ALTER TABLE fleet_machine_commands ADD COLUMN copy_session_id uuid;
ALTER TABLE fleet_machine_commands ADD CONSTRAINT fleet_machine_commands_copy_check
    CHECK ((kind = 'copy') = (copy_session_id IS NOT NULL));
COMMENT ON COLUMN fleet_machine_commands.copy_session_id IS
    'A copy''s: the id core gave the new session, which Claude Code opens with --session-id.';
