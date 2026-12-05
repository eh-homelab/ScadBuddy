-- #9889: a flow's task may be tied to a print block, and it ends when that block ends; it may
-- also be a notice (spec docs/superpowers/specs/2026-12-05-queue-blocked-flows-design.md,
-- "Closing a task when its block ends" and "Notices").
--   block_id      the block (`<print run id>:<n>`) whose end ends the task
--   notify        the task is a notice: "Needs you", the bell, toasts and pushes list it
--   ended_reason  why an `ended` task ended, as its card says it
ALTER TABLE tasks ADD COLUMN block_id text
    CONSTRAINT tasks_block_id CHECK (length(block_id) BETWEEN 1 AND 200);
ALTER TABLE tasks ADD COLUMN notify boolean NOT NULL DEFAULT false;
ALTER TABLE tasks ADD COLUMN ended_reason text
    CONSTRAINT tasks_ended_reason CHECK (length(ended_reason) BETWEEN 1 AND 200);
ALTER TABLE tasks DROP CONSTRAINT tasks_state;
ALTER TABLE tasks ADD CONSTRAINT tasks_state
    CHECK (state IN ('open', 'answered', 'cancelled', 'expired', 'ended'));
CREATE INDEX tasks_block ON tasks (block_id) WHERE block_id IS NOT NULL;
CREATE INDEX tasks_open_notify ON tasks (created_at) WHERE state = 'open' AND notify;
