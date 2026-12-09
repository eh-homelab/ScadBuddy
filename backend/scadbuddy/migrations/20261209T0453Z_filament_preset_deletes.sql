-- #10123: a person deletes a filament or process preset that nothing uses. A delete is
-- soft: the row stays with `deleted_at` (and `deleted_by`, who deleted it), its versions and
-- their blobs stay, and every list and read leaves it out (`filament/preset_writes.py`
-- `delete_preset`). `delete_commit` is the presets' repository commit that removed the
-- preset's file (`filament/preset_history.py`), NULL until git has taken it.
ALTER TABLE filament_presets
    ADD COLUMN deleted_at timestamptz,
    ADD COLUMN deleted_by text,
    ADD COLUMN delete_commit text;

-- A deleted 3DFP preset no longer holds its type's key: a new fetch makes a new preset.
DROP INDEX filament_presets_fetched;
CREATE UNIQUE INDEX filament_presets_fetched ON filament_presets
    (type_id, printer_model, nozzle_diameter) WHERE source = '3dfp' AND deleted_at IS NULL;

-- A binding may not name a deleted preset. The check runs after the row is written, when
-- the generated `preset_id` holds its value, and takes the preset row's key-share lock, so a
-- delete that holds the row waits it out and a binding made meanwhile sees the delete. Its
-- error is the one a missing preset gives (SQLSTATE 23503, a `*_preset_id_fkey`
-- constraint), which `filament/types.py` `names_preset` maps to an unknown preset.
CREATE FUNCTION filament_preset_binding_live() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.preset_id IS NULL THEN
        RETURN NULL;
    END IF;
    PERFORM 1 FROM filament_presets
        WHERE id = NEW.preset_id AND deleted_at IS NOT NULL
        FOR KEY SHARE;
    IF FOUND THEN
        RAISE EXCEPTION 'filament preset sb-% is deleted', NEW.preset_id
            USING ERRCODE = 'foreign_key_violation',
                  CONSTRAINT = TG_TABLE_NAME || '_preset_id_fkey';
    END IF;
    RETURN NULL;
END
$$;

CREATE TRIGGER filament_spool_type_presets_live_preset
    AFTER INSERT OR UPDATE OF slicer_filament ON filament_spool_type_presets
    FOR EACH ROW EXECUTE FUNCTION filament_preset_binding_live();
CREATE TRIGGER filament_spool_presets_live_preset
    AFTER INSERT OR UPDATE OF slicer_filament ON filament_spool_presets
    FOR EACH ROW EXECUTE FUNCTION filament_preset_binding_live();
