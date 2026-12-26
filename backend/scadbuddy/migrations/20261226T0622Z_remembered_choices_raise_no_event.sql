-- #11751: the remembered choices (`library/settings_store.py` `REMEMBERED_ROWS`) are rows of
-- `settings` too, and the print dialog writes them as it prints. They are not settings that a
-- person changed, so they raise no `setting.changed`. A test holds the two lists equal
-- (`tests/auth/test_access_events.py`). A deleted row has no NEW, hence the second trigger.
DROP TRIGGER settings_event ON settings;

CREATE CONSTRAINT TRIGGER settings_event AFTER INSERT OR UPDATE ON settings
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (NEW.name NOT IN ('print_options', 'printer_print_options', 'model_print_options',
  'printer_rack_algorithms', 'printer_rack_algorithm_versions', 'model_projects', 'spool_picker'))
EXECUTE FUNCTION scadbuddy_row_event('setting.changed', '{"setting_id": "name"}');

CREATE CONSTRAINT TRIGGER settings_deleted_event AFTER DELETE ON settings
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.name NOT IN ('print_options', 'printer_print_options', 'model_print_options',
  'printer_rack_algorithms', 'printer_rack_algorithm_versions', 'model_projects', 'spool_picker'))
EXECUTE FUNCTION scadbuddy_row_event('setting.changed', '{"setting_id": "name"}');
