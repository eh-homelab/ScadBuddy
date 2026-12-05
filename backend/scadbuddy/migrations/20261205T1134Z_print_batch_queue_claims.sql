-- #9754: Queue all claims the batch's row before it calls Temporal, so neither Queue all
-- nor a delete holds a pool connection while Temporal answers. `queue_claims` counts the
-- claims; a delete reads it before its describe and deletes only while it is unchanged.
-- `queue_unanswered` holds the claims whose start has not been answered, and
-- `queue_unsure_until` ends the newest claim's window. It is cleared once no claim is
-- unanswered; while it is in the future a start may still land, so a delete refuses.
ALTER TABLE print_batches
    ADD COLUMN queue_claims bigint NOT NULL DEFAULT 0,
    ADD COLUMN queue_unanswered bigint[] NOT NULL DEFAULT '{}',
    ADD COLUMN queue_unsure_until timestamptz;

-- #9762: when a file's step choices were saved. Queue all remembers them for the file,
-- and its printer's plate, only over a remembered value older than this.
ALTER TABLE print_batch_items ADD COLUMN chosen_at timestamptz;
