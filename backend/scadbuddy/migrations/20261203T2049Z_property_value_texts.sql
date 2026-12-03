-- #9517: an index for the lookup of a thing by an exact property value (#8470,
-- `codes/resolve.py` `resolve_value`, Go's `codes/resolve.go` `resolveValue`).
-- `property_value_texts` is a value's texts in the form two equal texts share: a string
-- value's text, or each string item of a list, with 8 to 14 digits as a GTIN-14 (padded with
-- leading zeros) and any other text in lower case (frontend `filamentSearch.ts`). A number or
-- a yes/no value has none. Both resolvers compare with
-- `property_value_texts(p.value) @> property_value_texts(to_jsonb(<text>))`, the expression
-- this index holds, so one index serves string values and lists alike.
CREATE FUNCTION property_value_texts(value jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT coalesce(array_agg(CASE WHEN t ~ '^[0-9]{8,14}$' THEN lpad(t, 14, '0') ELSE lower(t) END), '{}')
    FROM (
        SELECT value #>> '{}' AS t WHERE jsonb_typeof(value) = 'string'
        UNION ALL
        SELECT item #>> '{}'
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(value) = 'array' THEN value ELSE '[]' END) AS item
        WHERE jsonb_typeof(item) = 'string'
    ) AS texts
$$;

CREATE INDEX entity_properties_value_texts ON entity_properties USING gin (property_value_texts(value));
