-- #11193: the store's measured usage per backend, so a cap check, a scrape and the usage
-- route read one row instead of aggregating every row of store_blobs. store/index.py
-- `BlobIndex.usage` and Go core's blobstore `usage` measure it and keep it here.
CREATE TABLE store_usage (
    backend text PRIMARY KEY,
    count bigint NOT NULL,
    bytes bigint NOT NULL,
    by_kind jsonb NOT NULL,
    measured_at timestamptz NOT NULL
);
