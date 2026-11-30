-- #8693: a person's continue on the fleet server (`POST /api/continue`, core's
-- `POST /api/v1/internal/crud/fleet/continue`) is allowed once a minute per target. Core keeps
-- the last allowed continue of each target here and checks it under the fleet's send lock, so
-- every fleet server replica shares the limit.
--
-- target is `all`, `machine:<machine id>` or `session:<session id>`.
CREATE TABLE fleet_continue_limits (
    target text PRIMARY KEY CHECK (char_length(target) <= 80),
    told_at timestamptz NOT NULL
);
