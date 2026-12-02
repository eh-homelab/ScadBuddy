-- #8071 (plan docs/superpowers/plans/2026-12-02-material-filters.md): the use flags of a
-- material, as boolean keys of the `material` schema. The material filters read them
-- (`frontend/src/components/filament/materialFilters.ts`). A key the schema already has
-- keeps its own definition. The write is the migration's (`updated_by` NULL), and a schema
-- that has every key is left as it is.
INSERT INTO entity_property_schemas (kind, schema)
VALUES ('material', '{"type": "object", "properties": {}}')
ON CONFLICT (kind) DO NOTHING;

UPDATE entity_property_schemas
SET schema = jsonb_set(schema, '{properties}', '{
    "fibre_reinforced": {
      "type": "boolean",
      "title": "Fibre-reinforced",
      "description": "Filled with carbon, glass or another fibre (CF, GF)."
    },
    "flame_retardant": {
      "type": "boolean",
      "title": "Flame retardant",
      "description": "Made to resist burning. Give the rating, such as UL 94 V-0, in a note."
    },
    "esd_safe": {
      "type": "boolean",
      "title": "ESD safe",
      "description": "Dissipates static charge, for electronics."
    },
    "soluble": {
      "type": "boolean",
      "title": "Soluble",
      "description": "Dissolves in water or another solvent, as support material does."
    },
    "food_contact": {
      "type": "boolean",
      "title": "Food contact",
      "description": "The maker states the filament is safe for food contact."
    },
    "uv_resistant": {
      "type": "boolean",
      "title": "UV resistant",
      "description": "Keeps its strength and colour in sunlight."
    }
  }'::jsonb || coalesce(schema -> 'properties', '{}'::jsonb)),
  updated_at = clock_timestamp(),
  updated_by = NULL
WHERE kind = 'material'
  AND NOT coalesce(schema -> 'properties', '{}'::jsonb) ?& ARRAY['fibre_reinforced',
    'flame_retardant', 'esd_safe', 'soluble', 'food_contact', 'uv_resistant'];
