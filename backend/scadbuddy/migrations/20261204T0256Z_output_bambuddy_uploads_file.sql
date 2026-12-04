-- A library file's upload rows by file (#9698): the primary key leads with output_id, so a
-- read by library_file_id alone (`bambuddy/uploads.py` `_library_copied_from`, which
-- `api/library_print.py` `choices_file` runs once per hop up a chain of copies) scanned the
-- whole table. No CONCURRENTLY: a migration runs in a transaction.
CREATE INDEX output_bambuddy_uploads_file ON output_bambuddy_uploads (library_file_id);
