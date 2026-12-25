-- #9454: core names a spawn's session, as it names a copy's, so the page and the assistant can open
-- it once it shows in the registry (tools/go/core/internal/fleet/tmux.go enqueueSpawn). A spawn
-- from before this has none.
ALTER TABLE fleet_machine_commands DROP CONSTRAINT fleet_machine_commands_copy_check;
ALTER TABLE fleet_machine_commands ADD CONSTRAINT fleet_machine_commands_copy_check
    CHECK (CASE kind WHEN 'copy' THEN copy_session_id IS NOT NULL WHEN 'spawn' THEN true
        ELSE copy_session_id IS NULL END);
COMMENT ON COLUMN fleet_machine_commands.copy_session_id IS
    'A copy''s or a spawn''s: the id core gave the new session, which Claude Code opens with --session-id.';
