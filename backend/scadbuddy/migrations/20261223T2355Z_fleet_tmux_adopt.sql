-- Adopt: a person asks fleetd to bring a live session that fleet did not start into tmux, so it
-- can be seen and typed into from the Fleet page (tools/go/core/internal/fleet/tmux.go adopt,
-- spec 2026-12-01-fleet-tmux-sessions-design). It names a session, as a send does, and the tmux
-- session to open it in, as a spawn does.
ALTER TABLE fleet_machine_commands DROP CONSTRAINT fleet_machine_commands_kind_check;
ALTER TABLE fleet_machine_commands ADD CONSTRAINT fleet_machine_commands_kind_check
    CHECK (kind IN ('spawn', 'send', 'capture', 'adopt'));
ALTER TABLE fleet_machine_commands DROP CONSTRAINT fleet_machine_commands_check;
ALTER TABLE fleet_machine_commands ADD CONSTRAINT fleet_machine_commands_check
    CHECK ((kind IN ('send', 'capture', 'adopt')) = (session_id IS NOT NULL));

ALTER TABLE fleet_machine_commands ADD COLUMN stop_work boolean NOT NULL DEFAULT false;
ALTER TABLE fleet_machine_commands ADD CONSTRAINT fleet_machine_commands_stop_work_check
    CHECK (NOT stop_work OR kind = 'adopt');

COMMENT ON COLUMN fleet_machine_commands.stop_work IS
    'An adopt''s: the person confirmed that work running in the session may stop. Without it fleetd '
    'reopens only an idle session.';
