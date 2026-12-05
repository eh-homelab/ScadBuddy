-- #8778 (Rulings D2, D3, D12, docs/superpowers/specs/2026-12-05-receive-by-rfid-design.md):
-- core's area `receive-scans` (tools/go/core/internal/receiving). A receive scan is one
-- streaming `nfc.read` that receives an invoice: the draft's lines (`draft`), or a confirmed
-- invoice's owed units (`owed`). An invoice has at most one open scan.
CREATE TABLE receive_scans (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    invoice_id  uuid NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
    mode        text NOT NULL CHECK (mode IN ('draft', 'owed')),
    run_id      uuid,
    device_id   uuid NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
    call_id     uuid REFERENCES device_calls (id) ON DELETE SET NULL,
    started_by  text NOT NULL,
    -- The starter's own caller kind (before a run_id makes the call a flow's): who may read
    -- the scan follows the devices read rule.
    caller_kind text NOT NULL CHECK (caller_kind IN ('person', 'assistant', 'flow')),
    created_at  timestamptz NOT NULL DEFAULT now(),
    ended_at    timestamptz,
    -- The device call's outcome once it has ended. When the call's retention deleted it
    -- first: `done` if the scan has a read, else `gone`.
    outcome     text,
    repeats     integer NOT NULL DEFAULT 0 CHECK (repeats >= 0),
    partials    integer NOT NULL DEFAULT 0 CHECK (partials >= 0),
    not_bambu   integer NOT NULL DEFAULT 0 CHECK (not_bambu >= 0),
    CHECK ((outcome IS NULL) = (ended_at IS NULL))
);
CREATE UNIQUE INDEX receive_scans_open ON receive_scans (invoice_id) WHERE ended_at IS NULL;
CREATE INDEX receive_scans_call ON receive_scans (call_id) WHERE call_id IS NOT NULL;

-- One row per invoice and tray UID (block 9): a spool's two tags, or one tag read twice, are
-- one row. The decoded fields live on the row, so the device call's retention loses nothing.
-- `lines` are the positions of the invoice's lines whose variant is the tag's; `choice` is
-- the line the person chose on the phone.
CREATE TABLE receive_reads (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    invoice_id     uuid NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
    scan_id        uuid NOT NULL REFERENCES receive_scans (id) ON DELETE CASCADE,
    seq            integer NOT NULL CHECK (seq > 0),
    at             timestamptz NOT NULL DEFAULT now(),
    tray_uid       text NOT NULL CHECK (tray_uid ~ '^[0-9A-F]{1,32}$'),
    tag_uid        text NOT NULL CHECK (tag_uid ~ '^[0-9A-F]{1,16}$'),
    tag_id         uuid,
    tag_read_id    uuid,
    device_read_id uuid REFERENCES device_reads (id) ON DELETE SET NULL,
    variant_id     text CHECK (char_length(variant_id) <= 64),
    colour         text CHECK (char_length(colour) <= 16),
    lines          integer[] NOT NULL DEFAULT '{}',
    choice         integer,
    UNIQUE (invoice_id, tray_uid),
    UNIQUE (invoice_id, seq)
);
CREATE INDEX receive_reads_scan ON receive_reads (scan_id);
CREATE INDEX receive_reads_device_read ON receive_reads (device_read_id) WHERE device_read_id IS NOT NULL;
