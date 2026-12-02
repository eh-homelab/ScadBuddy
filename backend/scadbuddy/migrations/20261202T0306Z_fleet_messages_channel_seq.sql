-- A channel's messages by seq (#9465): the Fleet page reads each channel's newest message and
-- pages a channel back by seq (core `internal/fleet/chat.go`). No CONCURRENTLY: a migration
-- runs in a transaction, and fleet_messages takes writes only from fleet chat's sends, which
-- wait for the build.
CREATE INDEX fleet_messages_channel_seq ON fleet_messages (channel, seq) WHERE channel IS NOT NULL;
