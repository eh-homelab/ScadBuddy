-- #8070 (plan docs/superpowers/plans/2026-12-01-catalog-source-confidence.md): a source and
-- confidence level for each catalog value and colour.

-- A property's detail: the value's unit, its test method (ISO 527, ISO 178 …) and its basis
-- (where the value comes from). `PATCH /entities/{ref}/properties` sets it
-- (`entities/properties.py` `apply_on`); a merge copies it (`entities/registry.py` `repoint_entity`).
ALTER TABLE entity_properties
  ADD COLUMN unit text CHECK (length(unit) BETWEEN 1 AND 32),
  ADD COLUMN method text CHECK (length(method) BETWEEN 1 AND 100),
  ADD COLUMN basis text CHECK (basis IN ('datasheet', 'measured', 'approximate'));

-- A new value clears its old detail, unless the same write gives a new one. Every writer
-- follows it, Go's item writes and the row routes' `properties` included, which send values
-- only.
CREATE FUNCTION entity_properties_clear_detail() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.value IS DISTINCT FROM OLD.value
     AND (NEW.unit, NEW.method, NEW.basis) IS NOT DISTINCT FROM (OLD.unit, OLD.method, OLD.basis)
  THEN
    NEW.unit := NULL;
    NEW.method := NULL;
    NEW.basis := NULL;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER entity_properties_clear_detail
BEFORE UPDATE ON entity_properties
FOR EACH ROW EXECUTE FUNCTION entity_properties_clear_detail();

-- How a catalog colour's hex is known. `official`, `measured` and `corrected` are exact;
-- `approximate` is not. `vendor_rgba` is the maker's own hex, kept beside a corrected one.
ALTER TABLE filament_colours
  ADD COLUMN rgba_basis text NOT NULL DEFAULT 'approximate'
    CHECK (rgba_basis IN ('official', 'measured', 'corrected', 'approximate')),
  ADD COLUMN vendor_rgba text CHECK (vendor_rgba ~ '^#[0-9A-F]{8}$');

-- A row a sync still owns takes its source's basis (`colour_catalog.py` `BASIS_OF_SOURCE`):
-- Bambu Studio's colour codes are Bambu's own table; filamentcolors.xyz measures each swatch
-- with a colorimeter (https://filamentcolors.xyz/about/). Bambuddy's rows and a person's
-- stay `approximate`.
UPDATE filament_colours
SET rgba_basis = CASE source WHEN 'bambu' THEN 'official' ELSE 'measured' END
WHERE synced_at IS NOT NULL AND source IN ('bambu', 'filamentcolors');

-- The usual datasheet values of a material, as number keys of the `material` schema. A key
-- the schema already has keeps its own definition. The write is the migration's
-- (`updated_by` NULL), and a schema that has every key is left as it is.
INSERT INTO entity_property_schemas (kind, schema)
VALUES ('material', '{"type": "object", "properties": {}}')
ON CONFLICT (kind) DO NOTHING;

UPDATE entity_property_schemas
SET schema = jsonb_set(schema, '{properties}', '{
    "tensile_strength": {
      "type": "number",
      "title": "Tensile strength",
      "description": "Usual unit MPa. Usual test ISO 527 (ASTM D638)."
    },
    "elongation_at_break": {
      "type": "number",
      "title": "Elongation at break",
      "description": "Usual unit %. Usual test ISO 527 (ASTM D638)."
    },
    "flexural_strength": {
      "type": "number",
      "title": "Flexural strength",
      "description": "Usual unit MPa. Usual test ISO 178 (ASTM D790)."
    },
    "flexural_modulus": {
      "type": "number",
      "title": "Flexural modulus",
      "description": "Usual unit MPa. Usual test ISO 178 (ASTM D790)."
    },
    "heat_deflection_temp": {
      "type": "number",
      "title": "Heat deflection temperature",
      "description": "Usual unit °C. Usual test ISO 75; give the load in the method, such as ISO 75 at 0.45 MPa."
    },
    "impact_strength": {
      "type": "number",
      "title": "Impact strength",
      "description": "Usual unit kJ/m². Usual test ISO 179 (Charpy)."
    }
  }'::jsonb || coalesce(schema -> 'properties', '{}'::jsonb)),
  updated_at = clock_timestamp(),
  updated_by = NULL
WHERE kind = 'material'
  AND NOT coalesce(schema -> 'properties', '{}'::jsonb) ?& ARRAY['tensile_strength',
    'elongation_at_break', 'flexural_strength', 'flexural_modulus', 'heat_deflection_temp',
    'impact_strength'];
