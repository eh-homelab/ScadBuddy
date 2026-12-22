-- #9261: when each AMS unit last dried, and its drying state at a print's start. The report
-- write (`camera/recordings.py` `note_drying_on`) keeps `last_drying_at` while the unit's
-- report gives minutes of drying left; a recording's start keeps each unit's state then.
CREATE TABLE ams_unit_drying (
    printer_id uuid NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    ams_id integer NOT NULL,
    -- The last report time at which the unit dried, kept to within a minute.
    last_drying_at timestamptz NOT NULL,
    PRIMARY KEY (printer_id, ams_id)
);

-- `{"<ams_id>": {"drying_minutes_left", "last_drying_at"}}`, a unit with neither left out;
-- null for a recording that no report write opened with it.
ALTER TABLE print_recording_conditions
    ADD COLUMN start_drying jsonb
        CHECK (start_drying IS NULL OR jsonb_typeof(start_drying) = 'object');
