-- An insert's empty weight from weighing an empty spool (#7300).
--
-- A reading is of a new spool (`new_spool`, #7280: `derived_g` is the reading less the
-- label weight) or of a spool whose filament is used up (`empty_spool`: `derived_g` is the
-- reading itself). A spool keeps at most one row of each kind. An insert's `derived` weight
-- is the mean of its `new_spool` rows, a `weighed_empty` one the mean of its `empty_spool`
-- rows (`filament/insert_weights.py`). An empty spool's reading needs no label weight.
ALTER TABLE filament_insert_weight_readings
    ADD COLUMN kind text NOT NULL DEFAULT 'new_spool'
        CHECK (kind IN ('new_spool', 'empty_spool')),
    ALTER COLUMN label_weight_g DROP NOT NULL,
    DROP CONSTRAINT filament_insert_weight_readings_spool_id_key,
    ADD CONSTRAINT filament_insert_weight_readings_spool_kind_key UNIQUE (spool_id, kind);
