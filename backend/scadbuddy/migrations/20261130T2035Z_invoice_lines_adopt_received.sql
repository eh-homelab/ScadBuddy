-- #9009: a line adopts at most the units it received (ruling 4), not the units it bills.
-- `received_units` null means `quantity × pack_size`. A line with 10 billed and 11 received
-- may adopt 11 rows.
--
-- A row written under the old bound can adopt more than it received. The check skips such
-- rows, so the API still starts, and a write to one of them is refused. The warning gives
-- their count.
ALTER TABLE invoice_lines DROP CONSTRAINT invoice_lines_adopt_ids;
ALTER TABLE invoice_lines ADD CONSTRAINT invoice_lines_adopt_ids
    CHECK (cardinality(adopt_ids) <= coalesce(received_units, quantity * pack_size)) NOT VALID;

DO $$
BEGIN
    ALTER TABLE invoice_lines VALIDATE CONSTRAINT invoice_lines_adopt_ids;
EXCEPTION WHEN check_violation THEN
    RAISE WARNING 'invoice_lines_adopt_ids: % lines adopt more units than they received',
        (SELECT count(*) FROM invoice_lines
         WHERE cardinality(adopt_ids) > coalesce(received_units, quantity * pack_size));
END
$$;
