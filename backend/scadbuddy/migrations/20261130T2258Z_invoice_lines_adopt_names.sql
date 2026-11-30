-- #9175: name each line that adopts more units than it received. The CHECK
-- invoice_lines_adopt_ids stays NOT VALID while such a line exists, and it refuses every
-- update of that line (the API answers 409 invoice_line_over_adopted). The warning gives
-- each line's id and its invoice's id. This migration changes no data.
DO $$
DECLARE
    line record;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = 'invoice_lines'::regclass
                     AND conname = 'invoice_lines_adopt_ids' AND NOT convalidated) THEN
        RETURN;
    END IF;
    FOR line IN
        SELECT id, invoice_id, cardinality(adopt_ids) AS adopted,
               coalesce(received_units, quantity * pack_size) AS received
        FROM invoice_lines
        WHERE cardinality(adopt_ids) > coalesce(received_units, quantity * pack_size)
        ORDER BY invoice_id, position
    LOOP
        RAISE WARNING 'invoice_lines_adopt_ids: line % of invoice % adopts % rows but receives %',
            line.id, line.invoice_id, line.adopted, line.received;
    END LOOP;
END
$$;
