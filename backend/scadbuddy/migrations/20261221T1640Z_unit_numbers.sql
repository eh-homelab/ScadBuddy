-- A number for every unit (#8419): a unit's code is U-<number>. The owner's answer to Q1
-- of the inventory design (2026-11-28): units get a code and lots do not. A spool's unit
-- has a number too, but its code is its spool's S-<number>, and its U-<number> resolves
-- to nothing (codes/resolve.py PREFIXES).
CREATE SEQUENCE stock_unit_numbers_seq AS integer;

ALTER TABLE stock_units ADD COLUMN number integer;

UPDATE stock_units u SET number = n.rn
FROM (SELECT id, row_number() OVER (ORDER BY received_at, id) AS rn FROM stock_units) n
WHERE u.id = n.id;

SELECT setval('stock_unit_numbers_seq', (SELECT coalesce(max(number), 0) FROM stock_units) + 1, false);

ALTER TABLE stock_units
    ALTER COLUMN number SET DEFAULT nextval('stock_unit_numbers_seq'),
    ALTER COLUMN number SET NOT NULL,
    ADD CONSTRAINT stock_units_number_key UNIQUE (number);
ALTER SEQUENCE stock_unit_numbers_seq OWNED BY stock_units.number;
