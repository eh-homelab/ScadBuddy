-- #9275: every entry the assistant parks on a person (an approval, a question, an attention
-- request) opens a task too, so the Tasks page and the phone list it. Such a task has no flow
-- run: `source` says where it comes from, and `source_id` is the entry's request id. The
-- agent opens and closes them through core's area `pending-tasks`
-- (tools/go/core/internal/pendingtasks); an answer goes back through the agent's respond path.
--   input_hash   an approval's input hash, sent back with the decision
--   responder    the person who answered, as the agent's respond takes them
--   relayed_at   when the agent took the answer (NULL: not yet)
ALTER TABLE tasks ALTER COLUMN run_id DROP NOT NULL;
ALTER TABLE tasks ADD COLUMN source text NOT NULL DEFAULT 'flow'
    CONSTRAINT tasks_source CHECK (source IN ('flow', 'pending_input'));
ALTER TABLE tasks ADD COLUMN source_id text
    CONSTRAINT tasks_source_id CHECK (length(source_id) BETWEEN 1 AND 2048);
ALTER TABLE tasks ADD COLUMN input_hash text
    CONSTRAINT tasks_input_hash CHECK (input_hash ~ '^[0-9a-f]{64}$');
ALTER TABLE tasks ADD COLUMN responder text
    CONSTRAINT tasks_responder CHECK (length(responder) BETWEEN 1 AND 200);
ALTER TABLE tasks ADD COLUMN relayed_at timestamptz;
ALTER TABLE tasks ADD CONSTRAINT tasks_source_run CHECK (
    (source = 'flow' AND run_id IS NOT NULL AND source_id IS NULL)
    OR (source = 'pending_input' AND run_id IS NULL AND source_id IS NOT NULL));
CREATE UNIQUE INDEX tasks_source_id ON tasks (source_id) WHERE source = 'pending_input';
CREATE INDEX tasks_unrelayed ON tasks (updated_at)
    WHERE source = 'pending_input' AND state = 'answered' AND relayed_at IS NULL;
