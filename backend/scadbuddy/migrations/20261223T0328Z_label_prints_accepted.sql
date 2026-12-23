-- #11435: the label prints CUPS accepted, by the source_id a failed `label_print` activity row
-- of the same attempt would have (`tools/go/core/internal/labelprint/failures.go` `rowID`). A
-- browser's report that a proxy gave up can come after the print worked, and to another pod: a
-- report of an attempt that is here writes no row. Core deletes a row a day after `accepted_at`.
CREATE TABLE label_prints_accepted (
    id          text PRIMARY KEY,
    accepted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX label_prints_accepted_at ON label_prints_accepted (accepted_at);
