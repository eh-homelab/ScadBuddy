-- #8574 (design docs/superpowers/specs/2026-11-28-native-task-screens-design.md): a paired
-- phone reads and answers its owner's flow questions. core writes and reads these columns
-- (tools/go/core/internal/devices). `tasks_enabled` cuts one phone off without unpairing it;
-- `places` are the task places it follows (empty: every place); `front_at` is the last
-- heartbeat that said the app was in front, which the NFC calls' online rule reads.
ALTER TABLE devices ADD COLUMN tasks_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE devices ADD COLUMN places text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(places) <= 20);
ALTER TABLE devices ADD COLUMN front_at timestamptz;
