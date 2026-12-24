-- #11567: a LAN-only printer's print can be linked to a file of ScadBuddy's own library, as
-- an archive can (#6394), and not only to a model. `linked_library_file_id` is that file;
-- `library_file_id` stays the file the print watcher kept from the printer. A linked record
-- names one target, a model or a file; an inbox or a dismissed one names none. No foreign
-- key: a purge of the file leaves the record, which is then shown in the inbox
-- (`print_watch/lan_store.py` `_GONE`).
ALTER TABLE print_lan_imports ADD COLUMN linked_library_file_id bigint;
ALTER TABLE print_lan_imports DROP CONSTRAINT print_lan_imports_check;
ALTER TABLE print_lan_imports ADD CONSTRAINT print_lan_imports_target_check
    CHECK (num_nonnulls(slug, linked_library_file_id) = (state = 'linked')::int);
CREATE INDEX print_lan_imports_linked_file ON print_lan_imports (linked_library_file_id)
    WHERE linked_library_file_id IS NOT NULL;
