-- A send's text is cleared by the claim, or, once the command has expired, by core's
-- clearExpiredTexts (tools/go/core/internal/fleet/tmux.go), which each command write, each list
-- of a machine's commands, each fleetd rescan poll and each Fleet page read runs (#9525). The
-- index keeps that update to the rows that still hold a text.
CREATE INDEX fleet_machine_commands_text_held ON fleet_machine_commands (requested_at)
    WHERE text IS NOT NULL;

COMMENT ON COLUMN fleet_machine_commands.text IS
    'A send''s text until the claim; once the command has expired, core clears it at the next '
    'command write, list, fleetd rescan poll or Fleet page read.';
