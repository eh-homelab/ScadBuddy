-- Camera stills captured by the recorder and pinned on open flow tasks (#9925).

CREATE TABLE IF NOT EXISTS camera_still_blobs (
    printer_id UUID NOT NULL REFERENCES printers(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    media_type TEXT NOT NULL CHECK (media_type IN ('image/jpeg', 'image/png', 'image/webp')),
    bytes BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (printer_id, name)
);

CREATE INDEX IF NOT EXISTS idx_camera_still_blobs_created_at
    ON camera_still_blobs (created_at);

CREATE TABLE IF NOT EXISTS camera_stills (
    printer_id UUID PRIMARY KEY REFERENCES printers(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    media_type TEXT NOT NULL CHECK (media_type IN ('image/jpeg', 'image/png', 'image/webp')),
    taken_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (printer_id, name) REFERENCES camera_still_blobs (printer_id, name) ON DELETE CASCADE
);

ALTER TABLE tasks
    ADD COLUMN IF NOT EXISTS still_printer_id UUID,
    ADD COLUMN IF NOT EXISTS still_name TEXT,
    ADD COLUMN IF NOT EXISTS still_media_type TEXT;

ALTER TABLE tasks
    DROP CONSTRAINT IF EXISTS tasks_still_complete;

ALTER TABLE tasks
    ADD CONSTRAINT tasks_still_complete CHECK (
        (still_name IS NULL AND still_media_type IS NULL)
        OR (still_printer_id IS NOT NULL AND still_name IS NOT NULL AND still_media_type IN ('image/jpeg', 'image/png', 'image/webp'))
    );

CREATE INDEX IF NOT EXISTS idx_tasks_open_still
    ON tasks (still_printer_id, still_name)
    WHERE state = 'open' AND still_name IS NOT NULL;
