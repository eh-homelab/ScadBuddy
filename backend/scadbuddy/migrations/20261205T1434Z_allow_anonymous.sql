-- #9412: what an anonymous caller may do moves from the `anonymous` entry of
-- `person_routes_also_allow` to its own setting, `allow_anonymous`. A list that held
-- `anonymous` let an anonymous caller through every person route core served, so it becomes
-- `allow_anonymous` = ["all"], which keeps that access, and the entry is dropped from the
-- list (the rest stays). An `allow_anonymous` row already stored is left as it is. A row
-- with no `anonymous` entry, a value that is not a list, or no row, stays as it is. A second
-- run changes nothing. `person_routes_anonymous_as` stays: the principal it names is the
-- one an anonymous caller acts as.
INSERT INTO settings (name, value, updated_at)
SELECT 'allow_anonymous', '["all"]'::jsonb, now()
FROM settings
WHERE name = 'person_routes_also_allow'
  AND jsonb_typeof(value) = 'array'
  AND value ? 'anonymous'
ON CONFLICT (name) DO NOTHING;
UPDATE settings
SET value = (
        SELECT coalesce(jsonb_agg(entry ORDER BY entry), '[]'::jsonb)
        FROM jsonb_array_elements(value) AS entry
        WHERE entry <> '"anonymous"'::jsonb
    ),
    updated_at = now()
WHERE name = 'person_routes_also_allow'
  AND jsonb_typeof(value) = 'array'
  AND value ? 'anonymous';
