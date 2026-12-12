-- #9991: a preset has a `kind`. A `filament` preset is what `filament_presets` held before;
-- a `process` preset holds print settings (layer height, walls, speeds) and the native
-- slicer reads it by its `sb-<id>` ref. A process preset is never bound to a spool type or
-- spool, never mirrored to Bambuddy and never fetched: it is `manual`, with no type and no
-- Bambuddy id.
--
-- `preset_kind` on each binding table is always 'filament'. Its composite foreign key to
-- `(id, kind)` is what keeps a process preset out of a binding. It is named
-- `<table>_filament_preset_id_fkey`, so `filament/types.py` `names_preset` maps its
-- violation to `PresetUnknownError`. The older single-column `preset_id` foreign keys stay.
--
-- A fork is of its base's kind: `(base_id, kind)` references `(id, kind)`. Postgres
-- foreign keys are MATCH SIMPLE, so the check is skipped when `base_id` is NULL.
ALTER TABLE filament_presets
    ADD COLUMN kind text NOT NULL DEFAULT 'filament' CHECK (kind IN ('filament', 'process')),
    ADD CONSTRAINT filament_presets_process_manual CHECK (
        kind = 'filament' OR (source = 'manual' AND type_id IS NULL AND bb_preset_id IS NULL)
    ),
    ADD CONSTRAINT filament_presets_id_kind UNIQUE (id, kind);

ALTER TABLE filament_presets
    ADD CONSTRAINT filament_presets_base_kind FOREIGN KEY (base_id, kind)
        REFERENCES filament_presets (id, kind);

ALTER TABLE filament_spool_type_presets
    ADD COLUMN preset_kind text NOT NULL DEFAULT 'filament' CHECK (preset_kind = 'filament'),
    ADD CONSTRAINT filament_spool_type_presets_filament_preset_id_fkey
        FOREIGN KEY (preset_id, preset_kind) REFERENCES filament_presets (id, kind);

ALTER TABLE filament_spool_presets
    ADD COLUMN preset_kind text NOT NULL DEFAULT 'filament' CHECK (preset_kind = 'filament'),
    ADD CONSTRAINT filament_spool_presets_filament_preset_id_fkey
        FOREIGN KEY (preset_id, preset_kind) REFERENCES filament_presets (id, kind);
