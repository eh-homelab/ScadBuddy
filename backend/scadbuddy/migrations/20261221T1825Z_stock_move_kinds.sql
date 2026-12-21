-- #7925: the kinds of stock move and the unit statuses are rows, configured at runtime.
-- A `system` kind is one the code writes (a receive, a use, a count's adjust...): no
-- person records or edits it. Any other kind is recorded through the move routes: `out`
-- takes stock (from a lot, or a unit in stock, which takes the kind's `unit_status`), and
-- `in` brings new stock (a lot, or units of origin `move`). `fields` is a JSON Schema of
-- the move's `details`, checked as a kind's `attribute_schema` is. `kind_ids` limits the
-- kind to those item kinds and their descendants; null is every kind.
CREATE TABLE stock_unit_statuses (
    id text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9_]{0,39}$'),
    label text NOT NULL CHECK (label <> '' AND length(label) <= 100),
    builtin boolean NOT NULL DEFAULT false
);
INSERT INTO stock_unit_statuses (id, label, builtin) VALUES
    ('in_stock', 'In stock', true),
    ('in_service', 'In service', true),
    ('retired', 'Retired', true),
    ('scrapped', 'Scrapped', true),
    ('sold', 'Sold', true),
    ('ended', 'Ended', true),
    ('returned', 'Returned to supplier', true);

CREATE TABLE stock_move_kinds (
    id text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9_]{0,39}$'),
    label text NOT NULL CHECK (label <> '' AND length(label) <= 100),
    effect text CHECK (effect IN ('in', 'out')),
    tracking text[] NOT NULL DEFAULT '{lot,unit}'
        CHECK (cardinality(tracking) > 0 AND tracking <@ '{lot,unit}'),
    kind_ids text[],
    fields jsonb NOT NULL DEFAULT '{"type": "object"}',
    unit_status text REFERENCES stock_unit_statuses (id),
    builtin boolean NOT NULL DEFAULT false,
    system boolean NOT NULL DEFAULT false,
    archived_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    -- A kind a person records says what it does to stock; a unit it takes leaves stock.
    CONSTRAINT stock_move_kinds_effect CHECK (system OR effect IS NOT NULL),
    CONSTRAINT stock_move_kinds_unit_status CHECK (
        system OR effect = 'in' OR NOT ('unit' = ANY (tracking)) OR unit_status IS NOT NULL),
    CONSTRAINT stock_move_kinds_unit_status_out CHECK (
        unit_status IS NULL OR unit_status NOT IN ('in_stock', 'in_service'))
);
INSERT INTO stock_move_kinds (id, label, builtin, system) VALUES
    ('receive', 'Received', true, true),
    ('use', 'Used', true, true),
    ('return', 'Returned', true, true),
    ('adjust', 'Counted', true, true),
    ('produce', 'Made', true, true),
    ('transfer', 'Moved', true, true),
    ('sell', 'Sold', true, true),
    ('retire', 'Retired', true, true),
    ('scrap', 'Scrapped', true, true),
    ('break_down', 'Broken down', true, true);
INSERT INTO stock_move_kinds (id, label, effect, fields, unit_status, builtin) VALUES
    ('returned', 'Returned to supplier', 'out', '{
        "type": "object",
        "properties": {
            "reference": {"type": "string", "title": "Order or RMA number", "maxLength": 200},
            "supplier_id": {"type": "string", "title": "Supplier", "format": "uuid"},
            "outcome": {"type": "string", "title": "Outcome", "enum": ["replacement", "refund"]}
        }
    }', 'returned', true),
    ('replaced', 'Replacement received', 'in', '{
        "type": "object",
        "properties": {
            "reference": {"type": "string", "title": "Order or RMA number", "maxLength": 200}
        }
    }', NULL, true);

ALTER TABLE stock_units DROP CONSTRAINT stock_units_status_check;
ALTER TABLE stock_units ADD CONSTRAINT stock_units_status_fkey
    FOREIGN KEY (status) REFERENCES stock_unit_statuses (id);
ALTER TABLE stock_units DROP CONSTRAINT stock_units_origin_check;
ALTER TABLE stock_units ADD CONSTRAINT stock_units_origin_check
    CHECK (origin IN ('invoice_line', 'production_run', 'opening', 'adjustment', 'manual', 'move'));
ALTER TABLE stock_lots DROP CONSTRAINT stock_lots_origin_check;
ALTER TABLE stock_lots ADD CONSTRAINT stock_lots_origin_check
    CHECK (origin IN ('invoice_line', 'production_run', 'opening', 'adjustment', 'manual', 'break_down', 'move'));

-- A move's details are its kind's fields; a move that brings in stock may name the lot or
-- the unit it replaces, whose cost it takes.
ALTER TABLE stock_moves DROP CONSTRAINT stock_moves_kind_check;
ALTER TABLE stock_moves ADD CONSTRAINT stock_moves_kind_fkey
    FOREIGN KEY (kind) REFERENCES stock_move_kinds (id);
ALTER TABLE stock_moves
    ADD COLUMN details jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(details) = 'object'),
    ADD COLUMN replaces_lot_id uuid REFERENCES stock_lots (id),
    ADD COLUMN replaces_unit_id uuid REFERENCES stock_units (id);
CREATE INDEX stock_moves_replaces_lot ON stock_moves (replaces_lot_id) WHERE replaces_lot_id IS NOT NULL;
CREATE INDEX stock_moves_replaces_unit ON stock_moves (replaces_unit_id) WHERE replaces_unit_id IS NOT NULL;
