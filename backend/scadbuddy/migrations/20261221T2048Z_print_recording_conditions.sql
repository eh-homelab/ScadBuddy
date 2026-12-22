-- #9261: the conditions of a print recording, kept with it, so a later sweep of the sensor
-- readings never takes them. The report write (`camera/recordings.py`) keeps the printer's
-- heaters as the report showed them at the job's start and its end; core's conditions pass
-- (`tools/go/core/internal/printrecordings` `conditions.go`) keeps each AMS unit's humidity
-- and temperature once the recording ended.
CREATE TABLE print_recording_conditions (
    recording_id uuid PRIMARY KEY REFERENCES print_recordings (id) ON DELETE CASCADE,
    -- `{"bed": {"temp", "target"}, "chamber": {"temp", "target"}}`, a heater the report did
    -- not show left out; null for a job whose start or end no report write saw.
    start_heaters jsonb CHECK (start_heaters IS NULL OR jsonb_typeof(start_heaters) = 'object'),
    end_heaters jsonb CHECK (end_heaters IS NULL OR jsonb_typeof(end_heaters) = 'object'),
    -- The AMS units' readings from the lead before the start to the end; null until the pass
    -- has worked them out.
    ams jsonb CHECK (ams IS NULL OR jsonb_typeof(ams) = 'object'),
    ams_at timestamptz,
    CHECK ((ams IS NULL) = (ams_at IS NULL))
);
-- The pass reads the rows it owes.
CREATE INDEX print_recording_conditions_owed ON print_recording_conditions (recording_id)
    WHERE ams IS NULL;

-- Every recording kept so far is owed its AMS readings: the readings are not swept.
INSERT INTO print_recording_conditions (recording_id) SELECT id FROM print_recordings;
