-- #7331: the timelapse file a run of core's workflow PrintTimelapse kept
-- (`tools/go/core/internal/printrecordings/timelapse.go`). Core's make step writes it once the
-- blob `attachment-<sha256>` is kept; the API's attach step and core's done step read it here,
-- never from their activity input, which any Temporal client can send. A new run clears it.
-- `timelapse_run_id` is the run the route set `pending` for: every step of the workflow names
-- it, and a step of any other run is refused.
ALTER TABLE print_recordings
    ADD COLUMN timelapse_run_id uuid,
    ADD COLUMN timelapse_sha256 text CHECK (timelapse_sha256 ~ '^[0-9a-f]{64}$'),
    ADD COLUMN timelapse_bytes bigint CHECK (timelapse_bytes > 0),
    ADD COLUMN timelapse_frames integer CHECK (timelapse_frames >= 0),
    ADD COLUMN timelapse_parked integer CHECK (timelapse_parked >= 0),
    ADD COLUMN timelapse_filename text CHECK (timelapse_filename ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.mp4$'),
    ADD CONSTRAINT print_recordings_timelapse_file CHECK (
        (timelapse_sha256 IS NULL) = (timelapse_bytes IS NULL)
        AND (timelapse_sha256 IS NULL) = (timelapse_frames IS NULL)
        AND (timelapse_sha256 IS NULL) = (timelapse_parked IS NULL)
        AND (timelapse_sha256 IS NULL) = (timelapse_filename IS NULL)
    );
