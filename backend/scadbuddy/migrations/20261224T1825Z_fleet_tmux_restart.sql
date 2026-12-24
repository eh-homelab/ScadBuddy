-- #11598: restart. A person asks fleetd to open a session's conversation again in tmux, one that
-- ended or one that still runs in a terminal (tools/go/core/internal/fleet/tmux.go restart, spec
-- 2026-12-01-fleet-tmux-sessions-design §5c). It holds what an adopt does.
ALTER TABLE fleet_machine_commands DROP CONSTRAINT fleet_machine_commands_kind_check;
ALTER TABLE fleet_machine_commands ADD CONSTRAINT fleet_machine_commands_kind_check
    CHECK (kind IN ('spawn', 'send', 'capture', 'adopt', 'restart'));
ALTER TABLE fleet_machine_commands DROP CONSTRAINT fleet_machine_commands_check;
ALTER TABLE fleet_machine_commands ADD CONSTRAINT fleet_machine_commands_check
    CHECK ((kind IN ('send', 'capture', 'adopt', 'restart')) = (session_id IS NOT NULL));
ALTER TABLE fleet_machine_commands DROP CONSTRAINT fleet_machine_commands_stop_work_check;
ALTER TABLE fleet_machine_commands ADD CONSTRAINT fleet_machine_commands_stop_work_check
    CHECK (NOT stop_work OR kind IN ('adopt', 'restart'));

COMMENT ON COLUMN fleet_machine_commands.stop_work IS
    'An adopt''s or a restart''s: the person confirmed that work running in the session may stop. Without '
    'it fleetd reopens only an idle session or one that ended.';
