-- #9288: a lot broken down into lots of its contents (a kit into its parts). The source
-- lot leaves stock with a `break_down` move, and each content's lot has origin
-- `break_down`, its own `break_down` move and the lot it came from (`source_lot_id`). A
-- content lot names no invoice line: the line's stock stays the source lot, so the
-- line's received quantity and its re-cost read what the line bought.
ALTER TABLE stock_lots ADD COLUMN source_lot_id uuid REFERENCES stock_lots (id);
ALTER TABLE stock_lots DROP CONSTRAINT stock_lots_origin_check;
ALTER TABLE stock_lots ADD CONSTRAINT stock_lots_origin_check
    CHECK (origin IN ('invoice_line', 'production_run', 'opening', 'adjustment', 'manual', 'break_down'));
ALTER TABLE stock_lots ADD CONSTRAINT stock_lots_source
    CHECK ((origin = 'break_down') = (source_lot_id IS NOT NULL));
CREATE INDEX stock_lots_source ON stock_lots (source_lot_id) WHERE source_lot_id IS NOT NULL;

ALTER TABLE stock_moves DROP CONSTRAINT stock_moves_kind_check;
ALTER TABLE stock_moves ADD CONSTRAINT stock_moves_kind_check CHECK (kind IN (
    'receive', 'use', 'return', 'adjust', 'produce', 'transfer', 'sell', 'retire', 'scrap', 'break_down'
));
