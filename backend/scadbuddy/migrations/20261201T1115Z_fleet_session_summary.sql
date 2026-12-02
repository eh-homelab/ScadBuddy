-- #8613: a session's summary, one or two sentences of what it is working on. The session sets
-- it through fleet chat (core's PUT …/crud/fleet/sessions/{session_id}/summary), and the person
-- who owns the session edits or clears it (PUT /api/v1/fleet/sessions/{session_id}/summary).
-- fleetd never writes it. It is one text per session id, so it is a column of
-- fleet_session_owners, not of a machine's row. Plain text: core trims it and refuses every
-- control character but a newline; NULL is no summary.
ALTER TABLE fleet_session_owners
    ADD COLUMN summary text CHECK (char_length(summary) BETWEEN 1 AND 500),
    ADD COLUMN summary_updated_at timestamptz;
