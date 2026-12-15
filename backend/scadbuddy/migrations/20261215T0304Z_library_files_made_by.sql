-- #8734: the operation that made a library file, so a retried upload or copy finds the
-- file an earlier attempt made instead of making a second one.
ALTER TABLE library_files ADD COLUMN made_by text;
CREATE UNIQUE INDEX library_files_made_by ON library_files (made_by) WHERE made_by IS NOT NULL;
