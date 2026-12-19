-- #10866: a spawn may carry a prompt, which core keeps in text as it keeps a send's text.
COMMENT ON COLUMN fleet_machine_commands.text IS
    'A send''s text or a spawn''s prompt until the claim, or a capture''s pane text from its result '
    'until the person''s read, which deletes the row. Once the command has expired, core clears a '
    'send''s text and a spawn''s prompt and deletes a capture at the next spawn, send or capture, '
    'list, fleetd rescan poll or Fleet page read, and at the text expiry Schedule''s next run.';
