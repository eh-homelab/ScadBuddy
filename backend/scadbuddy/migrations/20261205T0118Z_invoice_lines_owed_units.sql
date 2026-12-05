-- #8778 (Ruling D7, docs/superpowers/specs/2026-12-05-receive-by-rfid-design.md §4.3): a
-- back-order. `owed_units` are units billed, not yet received, and still coming. A line's
-- unit cost is its allocated cost over `received_units` plus `owed_units`, and
-- `POST /api/v1/inventory/invoices/{invoice_id}/lines/{line_id}/receive-owed` receives the
-- owed units later at that cost (tools/go/core/internal/inventory/store/owed.go).
-- `received_units` 0 is allowed only when `owed_units` is above 0: nothing came yet, all of
-- it is coming.
ALTER TABLE invoice_lines
    ADD COLUMN owed_units numeric(20,6) NOT NULL DEFAULT 0 CHECK (owed_units >= 0);

-- The K3 migration (20261129T2151Z_inventory_purchasing.sql) wrote `received_units > 0` as a
-- column CHECK, which Postgres named invoice_lines_received_units_check.
ALTER TABLE invoice_lines DROP CONSTRAINT invoice_lines_received_units_check;
ALTER TABLE invoice_lines ADD CONSTRAINT invoice_lines_received_units_check
    CHECK (received_units >= 0);
ALTER TABLE invoice_lines ADD CONSTRAINT invoice_lines_received_or_owed
    CHECK (received_units IS NULL OR received_units > 0 OR owed_units > 0);
