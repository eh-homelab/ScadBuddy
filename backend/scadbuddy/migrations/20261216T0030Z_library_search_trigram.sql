-- #7336: the ranked library search (Go core's area `library-search`,
-- `tools/go/core/internal/librarysearch`) scores native library files with pg_trgm's
-- `word_similarity` and `similarity`, and finds its candidates through these GIN indexes
-- (`<%` and `LIKE`). pg_trgm is a trusted extension, so a role with CREATE on the database
-- may create it (https://www.postgresql.org/docs/18/pgtrgm.html); the API connects as the
-- database's owner (eh-homelab/clusters `applications/scadbuddy/cnpg-cluster.yaml`
-- `initdb.owner`). Prod's image offered pg_trgm 1.6, uninstalled, on 2026-12-15
-- (`pg_available_extensions` on scadbuddy-db-1). `library_files_sha256` finds a hit's copies.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS library_files_name_trgm ON library_files USING gin (lower(name) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS library_folders_name_trgm ON library_folders USING gin (lower(name) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS library_files_sha256 ON library_files (sha256) WHERE deleted_at IS NULL;
