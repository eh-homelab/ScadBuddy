-- #9182: validate the CHECK invoice_lines_adopt_ids when it is NOT VALID. While a line
-- still adopts more units than it received, the CHECK stays NOT VALID and a warning says
-- so. The API tries again at each start (render/pg_store.py validate_adopt_check), so the
-- CHECK covers the whole table once those lines are fixed. This migration changes no data.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = 'invoice_lines'::regclass
                     AND conname = 'invoice_lines_adopt_ids' AND NOT convalidated) THEN
        RETURN;
    END IF;
    ALTER TABLE invoice_lines VALIDATE CONSTRAINT invoice_lines_adopt_ids;
EXCEPTION WHEN check_violation THEN
    RAISE WARNING 'invoice_lines_adopt_ids: a line adopts more units than it received; the CHECK stays NOT VALID';
END
$$;
