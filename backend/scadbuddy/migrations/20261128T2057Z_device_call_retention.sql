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
-- after the sweep deletes the `device_reads` row. core writes it with the row. The rows
-- written before this change get it here: filling a new column changes no recorded fact, so
-- the keep trigger is off for this one statement only.
ALTER TABLE filament_tag_reads ADD COLUMN device_blob_key text;
ALTER TABLE filament_tag_reads DISABLE TRIGGER filament_tag_reads_keep;
UPDATE filament_tag_reads t SET device_blob_key = r.blob_key
FROM device_reads r WHERE r.id = t.device_read_id;
ALTER TABLE filament_tag_reads ENABLE TRIGGER filament_tag_reads_keep;
