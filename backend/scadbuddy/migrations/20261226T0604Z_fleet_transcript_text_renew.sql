-- #11811: the chunks that core still has to renew (tools/go/core/internal/fleet/search.go renew), so a run
-- finds them, or finds none, without a read of the whole table.
CREATE INDEX fleet_transcript_text_chunks_renew_idx ON fleet_transcript_text_chunks (file_id, generation, byte_offset)
    WHERE version < 1 AND indexed_at IS NOT NULL;
