-- #9505: the finder says why a hit matched with the field's name, such as "type GTIN". A
-- property's `title` is that short name; its `description` is a sentence for a form. Only a
-- key the schema has and that has no title gets one, so a person's edit stays.
UPDATE entity_property_schemas s SET schema = named.schema, updated_at = clock_timestamp()
FROM (
  SELECT kind, jsonb_set(schema, '{properties}', (
    SELECT jsonb_object_agg(p.key, CASE
      WHEN t.title IS NULL OR jsonb_typeof(p.value) <> 'object' OR p.value ? 'title' THEN p.value
      ELSE p.value || jsonb_build_object('title', t.title) END)
    FROM jsonb_each(schema -> 'properties') AS p
    LEFT JOIN (VALUES
      ('spool_type', 'mpn', 'MPN'),
      ('spool_type', 'gtin', 'GTIN'),
      ('spool_type', 'asin', 'ASIN'),
      ('spool', 'lot_number', 'lot number')
    ) AS t (kind, key, title) ON t.kind = entity_property_schemas.kind AND t.key = p.key
  )) AS schema
  FROM entity_property_schemas
  WHERE kind IN ('spool_type', 'spool') AND jsonb_typeof(schema -> 'properties') = 'object'
    AND schema -> 'properties' <> '{}'
) AS named
WHERE s.kind = named.kind AND s.schema IS DISTINCT FROM named.schema;
