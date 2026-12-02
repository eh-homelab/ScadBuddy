-- #9558: the run of the archive an attachment belongs to (Bambuddy's run id, `GET
-- /archives/{id}/runs`). A reprint of one file is a second run of the same archive, so
-- this tells the photos of two prints of it apart. NULL is "not assigned to a run". The
-- reads go by `archive_id`, so the index on `(archive_id, id)` serves them.
ALTER TABLE print_attachments ADD COLUMN IF NOT EXISTS run_id bigint;
-- False only on the rows made before `run_id`: the print detail route gives each one the
-- run whose window holds its `created_at` when exactly one does (`bambuddy/attachments.py`
-- `backfill_runs`), and then sets it. An upload's row, and a row whose run a PATCH set
-- (to none included), are true, so the backfill never overrides them.
ALTER TABLE print_attachments ADD COLUMN IF NOT EXISTS run_settled boolean NOT NULL DEFAULT false;
ALTER TABLE print_attachments ALTER COLUMN run_settled SET DEFAULT true;
