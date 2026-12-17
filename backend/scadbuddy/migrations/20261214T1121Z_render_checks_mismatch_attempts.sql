-- #10256: how many times a check that failed as version_mismatch was begun again. Such a
-- retry uses up no attempt of `attempts`; this count is its own ceiling, so a render
-- worker that stays on another analysis version does not start a check of the file
-- for ever.
ALTER TABLE render_checks ADD COLUMN mismatch_attempts integer NOT NULL DEFAULT 0;
