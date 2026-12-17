-- #10641: which system filament each offer in `filament_system_preset_offers` was for
-- (`fila_id`), and the preset it wrote (`slicer_filament`, NULL when it wrote none). When a
-- type's material or subtype later names another system filament, the sweep offers that
-- filament's presets again (`filament/types.py` `SpoolTypeStore.offer_system_presets`). A row
-- made before this file names no filament and counts as offered for every one.
ALTER TABLE filament_system_preset_offers
    ADD COLUMN fila_id text,
    ADD COLUMN slicer_filament text;
