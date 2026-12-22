-- #9603: a person links a print to the native library file it was printed from. The link is
-- an association of that file (`print_library/associations.py`), said from the file's side:
-- the file is the `source_of` the print, whose target is `archive:<archive id>`. Go core's
-- area `print-library-file` writes it (`tools/go/core/internal/printgroups/libraryfile.go`).
-- A print target takes no other relation, and one print has at most one such row.
ALTER TABLE library_file_associations DROP CONSTRAINT IF EXISTS library_file_associations_target_check;
ALTER TABLE library_file_associations ADD CONSTRAINT library_file_associations_target_check
    CHECK (target ~ '^model:.+$' OR target ~ '^library:[0-9]+$' OR target ~ '^archive:[0-9]+$');
-- Only a file target fills `target_file_id`.
ALTER TABLE library_file_associations DROP CONSTRAINT IF EXISTS library_file_associations_check;
ALTER TABLE library_file_associations ADD CONSTRAINT library_file_associations_check
    CHECK ((target_file_id IS NULL) = (target NOT LIKE 'library:%'));
ALTER TABLE library_file_associations DROP CONSTRAINT IF EXISTS library_file_associations_print_relation;
ALTER TABLE library_file_associations ADD CONSTRAINT library_file_associations_print_relation
    CHECK (target NOT LIKE 'archive:%' OR relation = 'source_of');
CREATE UNIQUE INDEX IF NOT EXISTS library_file_associations_print_source
    ON library_file_associations (target) WHERE target LIKE 'archive:%';

-- A print that no link names any more has no page: its library file link goes with its last
-- `print_links` row (a model's delete, a library file's purge).
CREATE OR REPLACE FUNCTION library_file_associations_forget_print() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM print_links WHERE archive_id = OLD.archive_id) THEN
        DELETE FROM library_file_associations WHERE target = 'archive:' || OLD.archive_id;
    END IF;
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS print_links_forget_library_file ON print_links;
CREATE TRIGGER print_links_forget_library_file AFTER DELETE ON print_links
    FOR EACH ROW EXECUTE FUNCTION library_file_associations_forget_print();
