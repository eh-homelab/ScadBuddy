-- #9626: the store's caps and a worker's cache cap join what a render worker reads, so a
-- value saved in Settings reaches a running worker (`settings_store.py` `STORE_CAP_FIELDS`).
-- The body is `20261018T1712Z_render_settings_solid_concurrency.sql`'s with the three
-- names added.
CREATE OR REPLACE VIEW render_settings WITH (security_barrier) AS
SELECT name, value
FROM settings
WHERE name IN (
        'store_backend', 'bambuddy_url', 'bambuddy_render_api_key', 'library_folder_id',
        'store_s3_endpoint', 'store_s3_region', 'store_s3_bucket', 'store_s3_prefix',
        'store_s3_access_key_id', 'store_s3_secret_access_key', 'store_s3_path_style',
        'solid_concurrency', 'store_max_total_bytes', 'store_max_count', 'worker_cache_max_bytes'
    )
   OR (
       name = 'bambuddy_api_key'
       AND NOT EXISTS (
           SELECT 1
           FROM settings AS render
           WHERE render.name = 'bambuddy_render_api_key'
             AND render.value NOT IN ('null'::jsonb, '""'::jsonb)
       )
   );
