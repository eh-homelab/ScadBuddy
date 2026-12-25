-- #11811: which way of reading a chunk made its texts (tools/go/core/internal/fleet/search.go
-- searchTextVersion). Core reads a chunk of an older version again.
ALTER TABLE fleet_transcript_text_chunks ADD COLUMN version integer NOT NULL DEFAULT 0;
