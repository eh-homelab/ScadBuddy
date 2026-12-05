-- #8778 (Ruling D1, docs/superpowers/specs/2026-12-05-receive-by-rfid-design.md): an `nfc.read`
-- with args `{stream: true}` runs until the person ends it, up to `devices.StreamMaxTimeout`
-- seconds, and keeps one `device_reads` row per tag it read (core's
-- `POST /api/v1/devices/call-read`, tools/go/core/internal/devices/stream.go). Each such row
-- has its place in the call, `seq`, from 1. A single read's row keeps `seq` NULL, and its call
-- still keeps at most one.
ALTER TABLE device_calls DROP CONSTRAINT device_calls_timeout_s_check;
ALTER TABLE device_calls ADD CONSTRAINT device_calls_timeout_s_check CHECK (timeout_s BETWEEN 1 AND 1800);

ALTER TABLE device_reads ADD COLUMN seq integer CHECK (seq > 0);
DROP INDEX device_reads_call;
CREATE UNIQUE INDEX device_reads_call ON device_reads (call_id) WHERE seq IS NULL;
CREATE UNIQUE INDEX device_reads_call_seq ON device_reads (call_id, seq) WHERE seq IS NOT NULL;
