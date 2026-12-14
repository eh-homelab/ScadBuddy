-- #7329 (camera phase 2, spec 2026-11-23 §6.4): a print recording is one job as the
-- printer's LAN report shows it, whoever started it. Its video is the camera footage of its
-- time range; no bytes are copied. `camera/recordings.py` writes the rows from the report
-- write (`printers/reports.py` `advance_in`).
CREATE TABLE print_recordings (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    printer_id uuid NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    started_at timestamptz NOT NULL,
    -- Null while the printer runs it.
    ended_at timestamptz CHECK (ended_at >= started_at),
    -- The report's `gcode_state` that ended it (`FINISH`, `FAILED`, `IDLE`), `REPLACED`
    -- when the report named another job, `MERGED` when a printer merge closed it;
    -- for a backfilled one (`20261214T0901Z_print_recordings_backfill.sql`), `BACKFILLED`
    -- when a record timed its end, else `UNKNOWN`.
    end_state text CHECK (end_state ~ '^[A-Z_]{1,32}$'),
    -- For display only: a reprint repeats it.
    subtask_name text NOT NULL DEFAULT '' CHECK (length(subtask_name) <= 500),
    task_id text CHECK (length(task_id) <= 100),
    source text NOT NULL CHECK (source IN ('report', 'backfill')),
    -- The produced video's bounds (spec §6.4a `print_video_produce`).
    frozen_at timestamptz,
    video_from timestamptz,
    video_to timestamptz,
    timelapse_status text NOT NULL DEFAULT 'none'
        CHECK (timelapse_status IN ('none', 'pending', 'running', 'done', 'failed')),
    -- A person deleted it: its footage is no longer in use.
    deleted_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (printer_id, started_at),
    CHECK ((frozen_at IS NULL) = (video_from IS NULL) AND (video_from IS NULL) = (video_to IS NULL)),
    CHECK (video_to >= video_from),
    CHECK (ended_at IS NOT NULL OR end_state IS NULL)
);
-- At most one open recording per printer.
CREATE UNIQUE INDEX print_recordings_open ON print_recordings (printer_id) WHERE ended_at IS NULL;

-- Each layer change seen while a recording was open: the first report that showed it.
CREATE TABLE print_recording_layers (
    recording_id uuid NOT NULL REFERENCES print_recordings (id) ON DELETE CASCADE,
    layer_num integer NOT NULL CHECK (layer_num >= 0),
    at timestamptz NOT NULL,
    PRIMARY KEY (recording_id, layer_num)
);

-- What a recording was found to be: a ScadBuddy print run, an order attempt
-- (`order_item_fulfilments`) or a Bambuddy archive. Stored when first found, so a later
-- read does not depend on a time match, and a pruned run only loses its link.
CREATE TABLE print_recording_links (
    recording_id uuid NOT NULL REFERENCES print_recordings (id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('print_run', 'order_attempt', 'archive')),
    ref text NOT NULL CHECK (length(ref) BETWEEN 1 AND 200),
    linked_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (recording_id, kind, ref)
);
CREATE INDEX print_recording_links_ref ON print_recording_links (kind, ref);
