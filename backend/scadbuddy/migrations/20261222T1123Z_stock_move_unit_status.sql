-- #11327: the status a unit's out move of a configured kind gave it. A kind's `unit_status`
-- can be changed later, so the replace check (`tools/go/core/internal/inventory/store`
-- `unitReplaceable`) reads the status the move gave, and the kind's for a move made before
-- this column.
ALTER TABLE stock_moves ADD COLUMN unit_status text;
