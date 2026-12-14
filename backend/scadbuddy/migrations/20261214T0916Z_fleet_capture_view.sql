-- #10356: a capture belongs to the view that asked for it, so two views of one pane (two tabs,
-- or a desktop and a phone of one person) each take every frame they asked for. A view's read
-- still takes its newest answered capture and deletes the row (tools/go/core/internal/fleet/tmux.go
-- capture). A capture from a client that sends no view id has none.
ALTER TABLE fleet_machine_commands ADD COLUMN view_id uuid;
ALTER TABLE fleet_machine_commands ADD CONSTRAINT fleet_machine_commands_view_check
    CHECK (view_id IS NULL OR kind = 'capture');

COMMENT ON COLUMN fleet_machine_commands.view_id IS
    'A capture''s view: the id the person''s page sent with its reads, or NULL when it sent none. '
    'A read takes only its own view''s captures.';
