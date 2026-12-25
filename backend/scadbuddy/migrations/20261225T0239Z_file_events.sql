-- #11618 (epic #9516): files, links and scans raise events, with `scadbuddy_row_event`
-- (`*_row_events.sql`). The kinds are in `print_library/event_kinds.py` and
-- `entities/event_kinds.py`.

-- Not a copy that a print run made (`print_subject`), which a sweep trashes again. A trashed
-- file's row goes long after its `deleted` event, so its DELETE raises none.
CREATE CONSTRAINT TRIGGER library_files_event AFTER INSERT OR UPDATE ON library_files
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.print_subject IS NULL)
EXECUTE FUNCTION scadbuddy_row_event('library_file.changed',
  '{"library_file_id": "id", "library_folder_id": "folder_id"}', 'blob_key,plates,has_thumbnail,made_by');

CREATE CONSTRAINT TRIGGER library_folders_event AFTER INSERT OR UPDATE OR DELETE ON library_folders
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('library_folder.changed',
  '{"library_folder_id": "id", "parent_id": "parent_id"}');

CREATE CONSTRAINT TRIGGER library_file_associations_event AFTER INSERT OR UPDATE OR DELETE ON library_file_associations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('library_file.linked',
  '{"library_file_id": "library_file_id", "target": "target", "relation": "relation"}');

CREATE CONSTRAINT TRIGGER library_copies_event AFTER INSERT OR UPDATE ON library_copies
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('library_copy.changed',
  '{"library_copy_id": "id", "direction": "direction", "status": "status"}',
  'run_id,request,error,started_at,finished_at');

CREATE CONSTRAINT TRIGGER assets_event AFTER INSERT OR UPDATE OR DELETE ON assets
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('asset.changed', '{"asset_id": "id", "asset_kind": "kind"}', 'last_used_at');

-- A scan that is decoded again is the same scan. Its place and its codes stay in its row.
CREATE CONSTRAINT TRIGGER code_scans_event AFTER INSERT ON code_scans
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('code_scan.recorded', '{"code_scan_id": "id", "source": "source"}');

CREATE CONSTRAINT TRIGGER entity_attachments_event AFTER INSERT OR UPDATE OR DELETE ON entity_attachments
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('attachment.changed',
  '{"attachment_id": "id", "entity_id": "entity_id", "order_id": "order_id", "attachment_kind": "kind", "role": "role"}');

CREATE CONSTRAINT TRIGGER entity_links_event AFTER INSERT OR UPDATE OR DELETE ON entity_links
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('link.changed', '{"link_id": "id", "entity_id": "entity_id"}', 'position');

-- One row a repository. A push that lands says `pushed_commit`, one that begins or stops
-- failing says `error`; its text stays in the row.
CREATE CONSTRAINT TRIGGER git_remote_pushes_event AFTER INSERT OR UPDATE ON git_remote_pushes
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('git_push.changed', '{"git_push_id": "repository"}',
  'attempted_at,pushed_at,refused_commit');

CREATE CONSTRAINT TRIGGER model_part_rules_event AFTER INSERT OR UPDATE OR DELETE ON model_part_rules
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('model_part_rule.changed',
  '{"model_part_rule_id": "slug", "slug": "slug"}', 'updated_by');

-- #11743: a relation that ends keeps its row, so `relation.changed` calls it an update. A flow
-- that waits for the end starts on this kind.
CREATE CONSTRAINT TRIGGER relations_ended AFTER UPDATE ON relations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL)
EXECUTE FUNCTION scadbuddy_row_event('relation.ended',
  '{"relation_id": "id", "relation_type_id": "type_id", "from_entity": "from_entity", "to_entity": "to_entity"}');
