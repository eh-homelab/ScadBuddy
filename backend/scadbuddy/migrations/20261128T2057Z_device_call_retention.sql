-- #8251: the retention of a paired device's calls. core's sweep
-- (tools/go/core/internal/devices/retention.go) deletes a `device_calls` row, its
-- `device_reads` row (ON DELETE CASCADE) and its uploads' `blob_refs` holds
-- (`device_call`, <call id>) in one transaction, once the call ended more than
-- SCADBUDDY_DEVICE_CALL_RETENTION ago (7 days by default). A call still open past its
-- deadline by that time goes too (its pod's timer was lost).

-- The sweep finds the ended calls by their end. `device_calls_open` finds the open ones.
CREATE INDEX device_calls_ended ON device_calls (ended_at) WHERE ended_at IS NOT NULL;

-- A tag read made from a device read now holds the device read's own blob, as
-- (`tag_read`, <tag read id>), so the bytes stay after the call's hold goes. The rows
-- written before this change get their hold here. A code scan holds its photo as
-- (`code_scan`, <id>) from its first write, so it needs nothing. core's sweep also writes
-- this hold for the tag reads of each call it deletes, so a row an older core wrote while
-- this migration ran is held too.
INSERT INTO blob_refs (key, holder_kind, holder_id)
SELECT r.blob_key, 'tag_read', t.id::text
FROM filament_tag_reads t
JOIN device_reads r ON r.id = t.device_read_id
ON CONFLICT DO NOTHING;

-- The history row names the device read's blob key itself, so the held bytes can be found
-- after the sweep deletes the `device_reads` row. core writes it with the row when it holds
-- the blob. A row without it (written before this change, or by an older core during a
-- deploy) gets it once: here, or from the sweep that deletes its read's call. So the keep
-- trigger now lets an update fill an empty device_blob_key, as it lets a tag merge move
-- tag_id; any other change or a delete is still refused.
ALTER TABLE filament_tag_reads ADD COLUMN device_blob_key text;
CREATE OR REPLACE FUNCTION filament_tag_reads_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE'
        AND (to_jsonb(NEW) - 'tag_id' - 'device_blob_key') = (to_jsonb(OLD) - 'tag_id' - 'device_blob_key')
        AND (OLD.device_blob_key IS NULL OR NEW.device_blob_key IS NOT DISTINCT FROM OLD.device_blob_key) THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'filament_tag_reads rows are never changed or deleted; a tag merge moves tag_id, and an empty device_blob_key may be filled once';
END $$;
UPDATE filament_tag_reads t SET device_blob_key = r.blob_key
FROM device_reads r WHERE r.id = t.device_read_id;
