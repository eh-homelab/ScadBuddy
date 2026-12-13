-- #9904: a read-only view of a session's tmux pane. A capture is a command of the same queue: a
-- person asks for it (gated as a send), fleetd claims it and reports the pane's text
-- (`tmux capture-pane -p -e`) in text with its result, and the person's next read takes the text
-- and deletes the row. An unread capture is deleted at its expiry (clearExpiredTexts,
-- tools/go/core/internal/fleet/tmux.go).
ALTER TABLE fleet_machine_commands DROP CONSTRAINT fleet_machine_commands_kind_check;
ALTER TABLE fleet_machine_commands ADD CONSTRAINT fleet_machine_commands_kind_check
    CHECK (kind IN ('spawn', 'send', 'capture'));
ALTER TABLE fleet_machine_commands DROP CONSTRAINT fleet_machine_commands_check;
ALTER TABLE fleet_machine_commands ADD CONSTRAINT fleet_machine_commands_check
    CHECK ((kind IN ('send', 'capture')) = (session_id IS NOT NULL));

-- The person's reads find their own capture of a session.
CREATE INDEX fleet_machine_commands_capture ON fleet_machine_commands (session_id, requested_by)
    WHERE kind = 'capture';

COMMENT ON COLUMN fleet_machine_commands.text IS
    'A send''s text until the claim, or a capture''s pane text from its result until the person''s '
    'read, which deletes the row. Once the command has expired, core clears a send''s text and '
    'deletes a capture at the next spawn, send or capture, list, fleetd rescan poll or Fleet page '
    'read, and at the text expiry Schedule''s next run.';
