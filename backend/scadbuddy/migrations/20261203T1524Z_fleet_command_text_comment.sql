-- #9540: only an enqueue (a spawn or a send) clears expired texts; the claim and the result
-- do not.
COMMENT ON COLUMN fleet_machine_commands.text IS
    'A send''s text until the claim; once the command has expired, core clears it at the next '
    'spawn or send, list, fleetd rescan poll or Fleet page read.';
