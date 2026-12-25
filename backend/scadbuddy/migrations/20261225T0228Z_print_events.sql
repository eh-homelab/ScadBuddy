-- #11617 (epic #9516): the tables of prints and of a printer's upkeep raise events, with
-- `scadbuddy_row_event` (`*_row_events.sql`). The kinds are in `print_watch/event_kinds.py`
-- and `printers/event_kinds.py`.

-- A print put in Bambuddy's queue. The row's later `gone` is ScadBuddy's own bookkeeping.
CREATE CONSTRAINT TRIGGER print_sends_event AFTER INSERT ON print_sends
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('print_send.queued',
  '{"print_send_id": "queue_item_id", "subject": "subject", "run_id": "run_id"}');

-- `step` is where the batch dialog stands.
CREATE CONSTRAINT TRIGGER print_batches_event AFTER INSERT OR UPDATE OR DELETE ON print_batches
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('print_batch.changed', '{"print_batch_id": "id", "status": "status"}',
  'step,queue_claims,queue_unanswered,queue_unsure_until');

CREATE CONSTRAINT TRIGGER print_batch_items_event AFTER INSERT OR UPDATE OR DELETE ON print_batch_items
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('print_batch.changed', '{"print_batch_id": "batch_id"}', '', 'items');

CREATE CONSTRAINT TRIGGER print_auto_imports_event AFTER INSERT OR UPDATE OR DELETE ON print_auto_imports
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('auto_import.changed',
  '{"auto_import_id": "archive_id", "state": "state", "slug": "slug"}', 'seen_at');

CREATE CONSTRAINT TRIGGER print_lan_imports_event AFTER INSERT OR UPDATE OR DELETE ON print_lan_imports
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('lan_import.changed',
  '{"lan_import_id": "id", "printer_id": "printer", "state": "state", "slug": "slug"}', 'seen_at,printer_key');

-- One row an archive. An import that replaces a row left by a forgotten one is an update.
CREATE CONSTRAINT TRIGGER print_imports_event AFTER INSERT OR UPDATE ON print_imports
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('print_import.recorded',
  '{"print_import_id": "archive_id", "subject": "subject", "slug": "slug"}');

-- The run an attachment belongs to, and the copies under way, are found out by ScadBuddy.
CREATE CONSTRAINT TRIGGER print_attachments_event AFTER INSERT OR UPDATE OR DELETE ON print_attachments
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('print_attachment.changed',
  '{"print_attachment_id": "id", "archive_id": "archive_id", "attachment_kind": "kind"}',
  'promoting,run_id,run_settled');

-- Not a storefront price's slice: a visitor's request starts those (#5282). No event for the
-- sweep's deletes of old rows.
CREATE CONSTRAINT TRIGGER native_slices_event AFTER INSERT OR UPDATE ON native_slices
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.subject NOT LIKE 'storefront\_price:%')
EXECUTE FUNCTION scadbuddy_row_event('slice.changed',
  '{"slice_id": "id", "library_file_id": "library_file_id", "plate_id": "plate_id", "status": "status"}',
  'input_sha256,warnings,started_at,finished_at,sliced_blob_key,failure');

CREATE CONSTRAINT TRIGGER printer_maintenance_events_event AFTER INSERT OR UPDATE OR DELETE ON printer_maintenance_events
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('printer_maintenance.changed',
  '{"printer_maintenance_id": "id", "printer_id": "printer", "task": "task", "performed_at": "performed_at", "origin": "origin"}');

CREATE CONSTRAINT TRIGGER printer_wear_replacements_event AFTER INSERT OR UPDATE OR DELETE ON printer_wear_replacements
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('part_replacement.changed',
  '{"part_replacement_id": "id", "printer_id": "printer", "part": "part", "replaced_at": "replaced_at"}');

CREATE CONSTRAINT TRIGGER printer_cost_profiles_event AFTER INSERT OR UPDATE OR DELETE ON printer_cost_profiles
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('printer.costs', '{"printer_id": "printer"}', '', 'machine_rate');

CREATE CONSTRAINT TRIGGER printer_maintenance_costs_event AFTER INSERT OR UPDATE OR DELETE ON printer_maintenance_costs
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('printer.costs', '{"printer_id": "printer"}', 'interval_read_at', 'maintenance');

CREATE CONSTRAINT TRIGGER printer_wear_parts_event AFTER INSERT OR UPDATE OR DELETE ON printer_wear_parts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('printer.costs', '{"printer_id": "printer"}', '', 'wear_parts');

CREATE CONSTRAINT TRIGGER printer_slot_presets_event AFTER INSERT OR UPDATE OR DELETE ON printer_slot_presets
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('printer.setup', '{"printer_id": "printer_id"}', '', 'slot_presets');

CREATE CONSTRAINT TRIGGER printer_kprofile_notes_event AFTER INSERT OR UPDATE OR DELETE ON printer_kprofile_notes
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('printer.setup', '{"printer_id": "printer_id"}', '', 'k_profile_notes');
