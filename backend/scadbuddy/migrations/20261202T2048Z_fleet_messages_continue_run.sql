-- #9633: a person's continue runs as a Temporal workflow per target (core
-- `internal/fleet/continue_target.go`). Its activity tags each message it writes with the
-- workflow run's id, so a retried activity finds the messages of its run and does not tell a
-- session twice. NULL for every other message. No CONCURRENTLY: a migration runs in a
-- transaction, and fleet_messages takes writes only from fleet chat's sends, which wait for the
-- build.
ALTER TABLE fleet_messages ADD COLUMN continue_run text CHECK (char_length(continue_run) <= 200);
CREATE INDEX fleet_messages_continue_run ON fleet_messages (continue_run) WHERE continue_run IS NOT NULL;
