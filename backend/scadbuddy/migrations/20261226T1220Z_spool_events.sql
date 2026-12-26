-- #11616 (epic #9516): what surrounds the spool ledger raises events, with `scadbuddy_row_event`
-- (`*_row_events.sql`). The kinds are in `filament/event_kinds.py`. They change nothing that
-- the event rules (tools/go/core `internal/eventrules`) read.

-- `scadbuddy_row_event` as `*_shop_events.sql` made it, and a fact may be a constant: a value
-- that starts with `=` is the rest of it, not a column. So one kind serves the small tables of
-- the filament catalogue and says which of them changed.
CREATE OR REPLACE FUNCTION scadbuddy_row_event() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_kind text := TG_ARGV[0];
  v_quiet text[] := coalesce(string_to_array(TG_ARGV[2], ','), '{}') || '{updated_at}'::text[];
  v_part text := TG_ARGV[3];
  v_of jsonb := TG_ARGV[4]::jsonb;
  v_owner jsonb;
  v_old jsonb := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END;
  v_new jsonb := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END;
  v_row jsonb := coalesce(v_new, v_old);
  v_action text := CASE TG_OP WHEN 'INSERT' THEN 'created' WHEN 'DELETE' THEN 'deleted' ELSE 'updated' END;
  v_changed text[] := '{}';
  v_facts jsonb;
  v_id text := split_part(TG_ARGV[0], '.', 1) || '_id';
  v_thing text;
  v_waits event_outbox;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT coalesce(array_agg(n.key ORDER BY n.key), '{}') INTO v_changed FROM jsonb_each(v_new) n
      WHERE n.value IS DISTINCT FROM v_old -> n.key AND n.key <> ALL (v_quiet);
    IF v_changed = '{}' THEN
      RETURN NULL;
    END IF;
    IF v_part IS NOT NULL THEN
      NULL;
    ELSIF 'deleted_at' = ANY (v_changed) THEN
      v_action := CASE WHEN v_new ->> 'deleted_at' IS NULL THEN 'restored' ELSE 'deleted' END;
    ELSIF 'archived_at' = ANY (v_changed) THEN
      v_action := CASE WHEN v_new ->> 'archived_at' IS NULL THEN 'restored' ELSE 'archived' END;
    END IF;
  END IF;
  SELECT coalesce(jsonb_object_agg(f.key,
      CASE WHEN f.value LIKE '=%' THEN to_jsonb(substr(f.value, 2)) ELSE v_row -> f.value END), '{}') INTO v_facts
    FROM jsonb_each_text(TG_ARGV[1]::jsonb) f;
  IF v_facts ? 'status' AND TG_OP <> 'INSERT' AND 'status' <> ALL (v_changed) THEN
    v_facts := v_facts || '{"status": null}'::jsonb;
  END IF;
  IF v_part IS NOT NULL THEN
    v_action := 'updated';
    v_changed := ARRAY[v_part];
    IF v_of IS NOT NULL THEN
      EXECUTE format('SELECT to_jsonb(o) FROM %I o WHERE o.id = ($1 ->> $2)::uuid', v_of ->> 'table')
        INTO v_owner USING v_row, v_of ->> 'key';
      -- None when the owner is deleted, which its own event tells.
      SELECT v_facts || coalesce(jsonb_object_agg(f.key, v_owner -> f.value), '{}') INTO v_facts
        FROM jsonb_each_text(v_of -> 'facts') f WHERE v_owner IS NOT NULL;
    END IF;
  END IF;
  -- The row the event tells of. A kind that names another row than its table's (an invoice
  -- line's link) has one event for each of its rows.
  IF v_part IS NOT NULL OR TG_ARGV[1]::jsonb ->> v_id = 'id' THEN
    v_thing := v_kind || ':' || (v_facts ->> v_id);
    SELECT * INTO v_waits FROM event_outbox
      WHERE xact = pg_current_xact_id() AND thing = v_thing ORDER BY id DESC LIMIT 1;
    IF FOUND AND 'updated' IN (v_action, v_waits.fields ->> 'action') THEN
      IF v_action = 'updated' THEN
        v_action := v_waits.fields ->> 'action';
      END IF;
      IF v_action IN ('created', 'deleted') THEN
        v_changed := '{}';
      ELSE
        SELECT array_agg(DISTINCT c ORDER BY c) INTO v_changed
          FROM (SELECT unnest(v_changed) UNION
                SELECT jsonb_array_elements_text(v_waits.fields -> 'changed')) AS both_of(c);
      END IF;
      -- The later facts hold, but a status that this change left as it was stays told.
      IF v_facts -> 'status' = 'null' AND v_waits.fields ? 'status' THEN
        v_facts := v_facts - 'status';
      END IF;
      UPDATE event_outbox SET fields = fields || v_facts
          || jsonb_build_object('action', v_action, 'changed', to_jsonb(v_changed))
        WHERE id = v_waits.id;
      RETURN NULL;
    END IF;
  END IF;
  v_facts := v_facts || jsonb_build_object('action', v_action, 'changed', to_jsonb(v_changed),
    'retention_seconds', 2592000);
  IF current_setting('scadbuddy.visitor', true) = '1' THEN
    v_facts := v_facts || '{"visitor": true}'::jsonb;
  END IF;
  PERFORM scadbuddy_leave_event(v_kind, v_facts, v_thing);
  RETURN NULL;
END
$$;

-- The places spools are kept in. Bambuddy's sync writes its own columns, which are no news.
CREATE CONSTRAINT TRIGGER filament_locations_event AFTER INSERT OR UPDATE OR DELETE ON filament_locations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('spool_location.changed',
  '{"spool_location_id": "id", "parent_id": "parent_id", "printer_id": "printer_id"}',
  'sort_order,bb_location_id,bb_pushed,bb_seen,bb_seen_at');

-- The lists that a spool type is described with.
CREATE CONSTRAINT TRIGGER filament_brands_event AFTER INSERT OR UPDATE OR DELETE ON filament_brands
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_catalog.changed',
  '{"filament_catalog_id": "id", "list": "=brand"}', 'sort_order');

CREATE CONSTRAINT TRIGGER filament_categories_event AFTER INSERT OR UPDATE OR DELETE ON filament_categories
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_catalog.changed',
  '{"filament_catalog_id": "id", "list": "=category"}', 'sort_order');

CREATE CONSTRAINT TRIGGER filament_effects_event AFTER INSERT OR UPDATE OR DELETE ON filament_effects
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_catalog.changed',
  '{"filament_catalog_id": "id", "list": "=effect"}', 'sort_order');

CREATE CONSTRAINT TRIGGER filament_insert_materials_event AFTER INSERT OR UPDATE OR DELETE ON filament_insert_materials
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_catalog.changed',
  '{"filament_catalog_id": "id", "list": "=insert_material"}', 'sort_order');

CREATE CONSTRAINT TRIGGER filament_insert_types_event AFTER INSERT OR UPDATE OR DELETE ON filament_insert_types
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_catalog.changed',
  '{"filament_catalog_id": "id", "list": "=insert_type"}', 'sort_order,bb_catalog_id,bb_pushed,bb_seen,bb_seen_at');

CREATE CONSTRAINT TRIGGER filament_materials_event AFTER INSERT OR UPDATE OR DELETE ON filament_materials
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_catalog.changed',
  '{"filament_catalog_id": "id", "list": "=material"}', 'sort_order');

CREATE CONSTRAINT TRIGGER filament_subtypes_event AFTER INSERT OR UPDATE OR DELETE ON filament_subtypes
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_catalog.changed',
  '{"filament_catalog_id": "id", "list": "=subtype"}', 'sort_order');

CREATE CONSTRAINT TRIGGER filament_location_kinds_event AFTER INSERT OR UPDATE OR DELETE ON filament_location_kinds
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_catalog.changed',
  '{"filament_catalog_id": "id", "list": "=location_kind"}', 'sort_order');

-- A colour that a catalogue sync writes has `synced_at`: a sync can write thousands, and
-- `filament_colour_sync.changed` tells of it. A person's own has none.
CREATE CONSTRAINT TRIGGER filament_colours_event AFTER INSERT OR UPDATE ON filament_colours
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (NEW.synced_at IS NULL)
EXECUTE FUNCTION scadbuddy_row_event('filament_catalog.changed',
  '{"filament_catalog_id": "id", "list": "=colour"}', 'sort_order,source,synced_at,bb_colour_id');

CREATE CONSTRAINT TRIGGER filament_colour_syncs_event AFTER INSERT OR UPDATE ON filament_colour_syncs
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_colour_sync.changed',
  '{"filament_colour_sync_id": "id", "source": "source", "state": "state"}',
  'pages_read,pages_total,total,added,updated,unchanged,kept,skipped,error,db_last_modified,finished_at,operation_id');

-- `spool_type.changed` tells of a new type and of what its cost depends on, and the price book
-- imports at each. The rest of a type is `spool_type.edited`, so an import starts for none of it.
-- The import itself writes `filament_id`.
CREATE CONSTRAINT TRIGGER filament_spool_types_event AFTER UPDATE ON filament_spool_types
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.cost_per_kg IS NOT DISTINCT FROM NEW.cost_per_kg AND OLD.material_id IS NOT DISTINCT FROM NEW.material_id
  AND OLD.subtype_id IS NOT DISTINCT FROM NEW.subtype_id AND OLD.brand_id IS NOT DISTINCT FROM NEW.brand_id
  AND OLD.rgba IS NOT DISTINCT FROM NEW.rgba)
EXECUTE FUNCTION scadbuddy_row_event('spool_type.edited', '{"spool_type_id": "id"}', 'filament_id,item_id,bb_filament_id,bb_pushed,bb_seen,bb_seen_at');

CREATE CONSTRAINT TRIGGER filament_spool_type_presets_event AFTER INSERT OR UPDATE OR DELETE ON filament_spool_type_presets
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('spool_type.edited', '{"spool_type_id": "type_id"}', '', 'presets');

CREATE CONSTRAINT TRIGGER filament_spool_type_k_values_event AFTER INSERT OR UPDATE OR DELETE ON filament_spool_type_k_values
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('spool_type.edited', '{"spool_type_id": "type_id"}', '', 'k_values');

-- What a preset's copy in Bambuddy looks like is no news; that it could not be made is.
CREATE CONSTRAINT TRIGGER filament_presets_event AFTER INSERT OR UPDATE OR DELETE ON filament_presets
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_preset.changed',
  '{"filament_preset_id": "id", "type_id": "type_id"}',
  'blob_key,sha256,fetch_run_id,bb_preset_id,bb_updated_at,bb_instance,mirrored_sha256,mirror_error_at,mirror_create_floor,own_keys,base_version,deleted_by,delete_commit');

CREATE CONSTRAINT TRIGGER filament_profile_fetches_event AFTER INSERT OR UPDATE ON filament_profile_fetches
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_profile_fetch.changed',
  '{"filament_profile_fetch_id": "id", "type_id": "type_id", "status": "status"}',
  'targets,files,bambuddy_before,bambuddy_made,import_lease_until,missing,k_values,notes,error,finished_at');

-- A sensor's readings arrive all the time. Its alert opens and closes, also when it sends no
-- notification.
CREATE CONSTRAINT TRIGGER filament_location_sensors_event AFTER INSERT OR UPDATE OR DELETE ON filament_location_sensors
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('location_sensor.changed',
  '{"location_sensor_id": "id", "location_id": "location_id", "sensor_kind": "kind"}',
  'last_value,last_at,alert_open,alert_clear_since');

CREATE CONSTRAINT TRIGGER filament_location_sensors_alert_started AFTER UPDATE ON filament_location_sensors
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (NOT OLD.alert_open AND NEW.alert_open)
EXECUTE FUNCTION scadbuddy_row_event('location_sensor.alert_started',
  '{"location_sensor_id": "id", "location_id": "location_id", "sensor_kind": "kind"}');

CREATE CONSTRAINT TRIGGER filament_location_sensors_alert_ended AFTER UPDATE ON filament_location_sensors
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.alert_open AND NOT NEW.alert_open)
EXECUTE FUNCTION scadbuddy_row_event('location_sensor.alert_ended',
  '{"location_sensor_id": "id", "location_id": "location_id", "sensor_kind": "kind"}');

-- Tags. A tag's UID stays in its row.
CREATE CONSTRAINT TRIGGER filament_tags_event AFTER INSERT OR UPDATE OR DELETE ON filament_tags
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_tag.changed', '{"filament_tag_id": "id", "tag_kind": "kind"}',
  'raw_blob,last_seen_at,last_seen_source,last_seen_records,chip,max_ndef_bytes,writable,chip_read_at');

CREATE CONSTRAINT TRIGGER filament_tag_uids_event AFTER INSERT OR UPDATE OR DELETE ON filament_tag_uids
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_tag.changed', '{"filament_tag_id": "tag_id"}', 'source,added_at,added_by', 'uids');

CREATE CONSTRAINT TRIGGER filament_tag_backups_event AFTER INSERT ON filament_tag_backups
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_tag.changed', '{"filament_tag_id": "tag_id"}', '', 'backups');

CREATE CONSTRAINT TRIGGER filament_tag_reads_event AFTER INSERT ON filament_tag_reads
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_tag.read',
  '{"filament_tag_id": "tag_id", "read_id": "id", "source": "source", "printer_id": "printer_id"}');

CREATE CONSTRAINT TRIGGER filament_nfc_jobs_event AFTER INSERT OR UPDATE ON filament_nfc_jobs
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_tag_job.changed',
  '{"filament_tag_job_id": "id", "job_kind": "kind", "state": "state"}', 'armed_by,result,expires_at');

-- One row: whether ScadBuddy, not the printer, says what an unread slot holds.
CREATE FUNCTION filament_rfid_state_publish() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM scadbuddy_leave_event('rfid_override.changed', jsonb_build_object('state',
    CASE WHEN NOT NEW.override_mode THEN 'off' WHEN NEW.blocked THEN 'blocked' ELSE 'on' END,
    'retention_seconds', 2592000));
  RETURN NULL;
END
$$;

CREATE TRIGGER filament_rfid_state_event AFTER UPDATE ON filament_rfid_state
FOR EACH ROW WHEN (OLD.override_mode IS DISTINCT FROM NEW.override_mode
  OR (NEW.override_mode AND OLD.blocked IS DISTINCT FROM NEW.blocked))
EXECUTE FUNCTION filament_rfid_state_publish();

CREATE CONSTRAINT TRIGGER label_sheets_event AFTER INSERT OR UPDATE OR DELETE ON label_sheets
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('label_sheet.changed', '{"label_sheet_id": "id"}', 'name_key');

-- The price book's rows. Which spools a row stands for changes with each new spool.
CREATE CONSTRAINT TRIGGER filaments_event AFTER INSERT OR UPDATE OR DELETE ON filaments
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('filament_price.changed', '{"filament_price_id": "id"}',
  'spool_ids,spool_colour,cost_source,colour_source');

-- A pass of the Bambuddy sync runs every few minutes, so only a change is told: the first one
-- that fails after one that did not, and the first that works again.
CREATE FUNCTION filament_bb_sync_passes_publish() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_fails boolean := NEW.error IS NOT NULL OR NEW.failed > 0;
  v_failed boolean;
BEGIN
  SELECT error IS NOT NULL OR failed > 0 INTO v_failed FROM filament_bb_sync_passes
    WHERE id <> NEW.id AND skipped IS NULL ORDER BY ended_at DESC, id DESC LIMIT 1;
  IF v_fails IS DISTINCT FROM coalesce(v_failed, false) THEN
    PERFORM scadbuddy_leave_event('filament_sync.changed', jsonb_build_object('pass_id', NEW.id,
      'outcome', CASE WHEN v_fails THEN 'failing' ELSE 'working' END, 'retention_seconds', 2592000));
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER filament_bb_sync_passes_event AFTER INSERT ON filament_bb_sync_passes
FOR EACH ROW WHEN (NEW.skipped IS NULL) EXECUTE FUNCTION filament_bb_sync_passes_publish();
