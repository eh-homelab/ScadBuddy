-- The relations indexes of 20261126T0218Z_inventory_class.sql (#8256, #8845). A dev or
-- test database that applied an earlier copy of that file has no relations_from: the
-- ledger is keyed by file id, so it never runs the file again. Here both indexes are made
-- only where they are missing; where they exist (prod), nothing changes.
CREATE INDEX IF NOT EXISTS relations_to ON relations (to_entity);
CREATE INDEX IF NOT EXISTS relations_from ON relations (from_entity);
