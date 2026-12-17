-- #10431: the printer model and nozzle keys of a Bambu Lab spool type that the system
-- presets sweep (`filament/system_presets.py`) has offered a Bambu Studio system preset
-- for. The sweep fills a key with no preset once; a key it offered stays as the person
-- leaves it, a deleted row included.
CREATE TABLE filament_system_preset_offers (
    type_id uuid NOT NULL REFERENCES filament_spool_types (id) ON DELETE CASCADE,
    printer_model text NOT NULL,
    nozzle_diameter text NOT NULL,
    offered_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (type_id, printer_model, nozzle_diameter)
);
