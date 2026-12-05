-- The value a succeeded flow script ended with, when it encodes as JSON within the cap
-- (#8774 ruling T8-1): a page reads it instead of parsing `result`'s text.
ALTER TABLE workflow_runs ADD COLUMN result_value jsonb;
