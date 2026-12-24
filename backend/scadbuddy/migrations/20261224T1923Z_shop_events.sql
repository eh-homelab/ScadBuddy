-- #11615 (epic #9516): the shop's tables raise events, with `scadbuddy_row_event`
-- (`*_row_events.sql`). The kinds are in `orders/event_kinds.py` and
-- `inventory/event_kinds.py`.

-- Each line of an order's history is an event: `order_events` has a row for each thing that
-- happened to an order, from every writer. A line of a storefront visitor's cart, one not
-- submitted when the transaction commits, says `visitor`, so it starts no flow (#5282).
CREATE FUNCTION order_events_publish() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_fields jsonb := jsonb_build_object('order_id', NEW.order_id, 'event_id', NEW.id,
    'event_kind', NEW.kind, 'item_id', NEW.detail ->> 'item_id', 'retention_seconds', 2592000);
BEGIN
  IF EXISTS (SELECT 1 FROM orders WHERE id = NEW.order_id AND source = 'storefront'
             AND submitted_at IS NULL) THEN
    v_fields := v_fields || '{"visitor": true}'::jsonb;
  END IF;
  PERFORM scadbuddy_publish_event('order.event', v_fields);
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER order_events_event AFTER INSERT ON order_events
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION order_events_publish();

-- The columns that only Bambuddy's sync writes are no news of the supplier.
CREATE CONSTRAINT TRIGGER suppliers_event AFTER INSERT OR UPDATE OR DELETE ON suppliers
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('supplier.changed', '{"supplier_id": "id"}',
  'bb_supplier_id,bb_pushed,bb_seen,bb_seen_at');

CREATE CONSTRAINT TRIGGER supplier_offers_event AFTER INSERT OR UPDATE OR DELETE ON supplier_offers
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('supplier_offer.changed',
  '{"supplier_offer_id": "id", "supplier_id": "supplier_id", "item_id": "item_id"}');

CREATE CONSTRAINT TRIGGER offer_price_points_event AFTER INSERT OR UPDATE OR DELETE ON offer_price_points
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('supplier_offer.changed', '{"supplier_offer_id": "offer_id"}', '', 'prices');

CREATE CONSTRAINT TRIGGER invoices_event AFTER INSERT OR UPDATE OR DELETE ON invoices
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('invoice.changed',
  '{"invoice_id": "id", "supplier_id": "supplier_id", "status": "status"}');

CREATE CONSTRAINT TRIGGER invoice_lines_event AFTER INSERT OR UPDATE OR DELETE ON invoice_lines
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('invoice.changed', '{"invoice_id": "invoice_id"}', '', 'lines');

-- A receiving scan counts its reads in these columns while it runs.
CREATE CONSTRAINT TRIGGER receive_scans_event AFTER INSERT OR UPDATE OR DELETE ON receive_scans
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('invoice.changed', '{"invoice_id": "invoice_id"}',
  'repeats,partials,not_bambu', 'receiving');

CREATE CONSTRAINT TRIGGER invoice_line_links_event AFTER INSERT OR UPDATE OR DELETE ON invoice_line_links
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('invoice_line.linked', '{"invoice_line_id": "line_id", "entity_id": "entity_id"}');

CREATE CONSTRAINT TRIGGER items_event AFTER INSERT OR UPDATE OR DELETE ON items
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('item.changed', '{"item_id": "id", "item_kind_id": "kind_id"}');

CREATE CONSTRAINT TRIGGER item_kinds_event AFTER INSERT OR UPDATE OR DELETE ON item_kinds
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('item_kind.changed', '{"item_kind_id": "id"}');

-- `stock_moves` is a ledger: a row per move. A later correction of a move's cost is no move.
CREATE CONSTRAINT TRIGGER stock_moves_event AFTER INSERT ON stock_moves
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('stock_move.recorded',
  '{"stock_move_id": "id", "item_id": "item_id", "move_kind": "kind", "lot_id": "lot_id", "unit_id": "unit_id", "order_id": "order_id"}');

CREATE CONSTRAINT TRIGGER stock_units_event AFTER INSERT OR UPDATE OR DELETE ON stock_units
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('stock_unit.changed',
  '{"stock_unit_id": "id", "item_id": "item_id", "status": "status"}', 'cost_minor,cost_unknown');

CREATE CONSTRAINT TRIGGER stock_move_kinds_event AFTER INSERT OR UPDATE OR DELETE ON stock_move_kinds
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('stock_move_kind.changed', '{"stock_move_kind_id": "id"}');

CREATE CONSTRAINT TRIGGER relations_event AFTER INSERT OR UPDATE OR DELETE ON relations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('relation.changed',
  '{"relation_id": "id", "relation_type_id": "type_id", "from_entity": "from_entity", "to_entity": "to_entity"}');

CREATE CONSTRAINT TRIGGER relation_types_event AFTER INSERT OR UPDATE OR DELETE ON relation_types
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('relation_type.changed', '{"relation_type_id": "id"}');

CREATE CONSTRAINT TRIGGER shopping_items_event AFTER INSERT OR UPDATE OR DELETE ON shopping_items
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('shopping_item.changed',
  '{"shopping_item_id": "id", "item_id": "item_id", "status": "status"}');
