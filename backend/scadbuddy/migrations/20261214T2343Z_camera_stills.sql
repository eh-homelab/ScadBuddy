-- #9925: a printer's camera stills. core makes each one (tools/go/core/internal/printrecordings
-- `still.go`): the recorders' `camera_still` takes the first frame of one segment, and core
-- keeps the JPEG as a `camera_still` blob, held in `blob_refs` as (`camera_still`, <id>) while
-- its row lives. A row is one segment's still, so a still of a segment is made once. The
-- image bytes are never in this table.
CREATE TABLE camera_stills (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    printer_id  uuid NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    segment_key text NOT NULL UNIQUE,
    blob_key    text NOT NULL,
    media_type  text NOT NULL CHECK (media_type = 'image/jpeg'),
    sha256      text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    bytes       integer NOT NULL CHECK (bytes > 0),
    -- The segment's start: when the camera saw the frame.
    taken_at    timestamptz NOT NULL,
    made_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX camera_stills_printer_taken ON camera_stills (printer_id, taken_at DESC, id DESC);

-- A row that goes (core's prune, or its printer's delete) lets its blob go to the sweep.
CREATE FUNCTION camera_stills_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM blob_refs WHERE holder_kind = 'camera_still' AND holder_id = OLD.id::text;
    RETURN OLD;
END
$$;
CREATE TRIGGER camera_stills_release AFTER DELETE ON camera_stills
    FOR EACH ROW EXECUTE FUNCTION camera_stills_release();
