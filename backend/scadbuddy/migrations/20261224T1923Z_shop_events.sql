-- #11615 (epic #9516): the shop's tables raise events, with `scadbuddy_row_event`
-- (`*_row_events.sql`). The kinds are in `orders/event_kinds.py` and
-- `inventory/event_kinds.py`.

-- `scadbuddy_row_event` as `*_row_events.sql` made it, with a fifth argument for a part: the row
-- it belongs to, as {"table", "key": the part's column with that row's id, "facts": as the
-- second argument}. So a price's event names the offer's supplier, and a trigger narrowed to
-- that supplier fires on it.
CREATE OR REPLACE FUNCTION scadbuddy_row_event() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_kind text := TG_ARGV[0];
  v_quiet text[] := coalesce(string_to_array(TG_ARGV[2], ','), '{}') || '{updated_at}'::text[];
  v_part text := TG_ARGV[3];
  v_of jsonb := TG_ARGV[4]::jsonb;
  v_owner jsonb;
  v_old jsonb := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END;
  v_new jsonb := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END;
  v_row jsonb := coalesce(v_new, v_old);
  v_action text := CASE TG_OP WHEN 'INSERT' THEN 'created' WHEN 'DELETE' THEN 'deleted' ELSE 'updated' END;
  v_changed text[] := '{}';
  v_facts jsonb;
  v_id text := split_part(TG_ARGV[0], '.', 1) || '_id';
  v_thing text;
  v_waits event_outbox;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT coalesce(array_agg(n.key ORDER BY n.key), '{}') INTO v_changed FROM jsonb_each(v_new) n
      WHERE n.value IS DISTINCT FROM v_old -> n.key AND n.key <> ALL (v_quiet);
    IF v_changed = '{}' THEN
      RETURN NULL;
    END IF;
    IF v_part IS NOT NULL THEN
      NULL;
    ELSIF 'deleted_at' = ANY (v_changed) THEN
      v_action := CASE WHEN v_new ->> 'deleted_at' IS NULL THEN 'restored' ELSE 'deleted' END;
    ELSIF 'archived_at' = ANY (v_changed) THEN
      v_action := CASE WHEN v_new ->> 'archived_at' IS NULL THEN 'restored' ELSE 'archived' END;
    END IF;
  END IF;
  SELECT coalesce(jsonb_object_agg(f.key, v_row -> f.value), '{}') INTO v_facts
    FROM jsonb_each_text(TG_ARGV[1]::jsonb) f;
  IF v_facts ? 'status' AND TG_OP <> 'INSERT' AND 'status' <> ALL (v_changed) THEN
    v_facts := v_facts || '{"status": null}'::jsonb;
  END IF;
  IF v_part IS NOT NULL THEN
    v_action := 'updated';
    v_changed := ARRAY[v_part];
    IF v_of IS NOT NULL THEN
      EXECUTE format('SELECT to_jsonb(o) FROM %I o WHERE o.id = ($1 ->> $2)::uuid', v_of ->> 'table')
        INTO v_owner USING v_row, v_of ->> 'key';
      -- None when the owner is deleted, which its own event tells.
      SELECT v_facts || coalesce(jsonb_object_agg(f.key, v_owner -> f.value), '{}') INTO v_facts
        FROM jsonb_each_text(v_of -> 'facts') f WHERE v_owner IS NOT NULL;
    END IF;
  END IF;
  -- The row the event tells of. A kind that names another row than its table's (an invoice
  -- line's link) has one event for each of its rows.
  IF v_part IS NOT NULL OR TG_ARGV[1]::jsonb ->> v_id = 'id' THEN
    v_thing := v_kind || ':' || (v_facts ->> v_id);
    SELECT * INTO v_waits FROM event_outbox
      WHERE xact = pg_current_xact_id() AND thing = v_thing ORDER BY id DESC LIMIT 1;
    IF FOUND AND 'updated' IN (v_action, v_waits.fields ->> 'action') THEN
      IF v_action = 'updated' THEN
        v_action := v_waits.fields ->> 'action';
      END IF;
      IF v_action IN ('created', 'deleted') THEN
        v_changed := '{}';
      ELSE
        SELECT array_agg(DISTINCT c ORDER BY c) INTO v_changed
          FROM (SELECT unnest(v_changed) UNION
                SELECT jsonb_array_elements_text(v_waits.fields -> 'changed')) AS both_of(c);
      END IF;
      -- The later facts hold, but a status that this change left as it was stays told.
      IF v_facts -> 'status' = 'null' AND v_waits.fields ? 'status' THEN
        v_facts := v_facts - 'status';
      END IF;
      UPDATE event_outbox SET fields = fields || v_facts
          || jsonb_build_object('action', v_action, 'changed', to_jsonb(v_changed))
        WHERE id = v_waits.id;
      RETURN NULL;
    END IF;
  END IF;
  v_facts := v_facts || jsonb_build_object('action', v_action, 'changed', to_jsonb(v_changed),
    'retention_seconds', 2592000);
  IF current_setting('scadbuddy.visitor', true) = '1' THEN
    v_facts := v_facts || '{"visitor": true}'::jsonb;
  END IF;
  PERFORM scadbuddy_leave_event(v_kind, v_facts, v_thing);
  RETURN NULL;
END
$$;

-- Each line of an order's history is an event: `order_events` has a row for each thing that
-- happened to an order, from every writer. A line of a storefront visitor's cart, one not
-- submitted when the transaction commits, says `visitor`, so it starts no flow (#5282). A
-- customer's own step on a submitted order (the submit, an answer to a revision) starts them,
-- as `order.changed` does: the shop acts on it.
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
  PERFORM scadbuddy_leave_event('order.event', v_fields);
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
EXECUTE FUNCTION scadbuddy_row_event('supplier_offer.changed', '{"supplier_offer_id": "offer_id"}', '', 'prices',
  '{"table": "supplier_offers", "key": "offer_id", "facts": {"supplier_id": "supplier_id", "item_id": "item_id"}}');

CREATE CONSTRAINT TRIGGER invoices_event AFTER INSERT OR UPDATE OR DELETE ON invoices
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('invoice.changed',
  '{"invoice_id": "id", "supplier_id": "supplier_id", "status": "status"}');

CREATE CONSTRAINT TRIGGER invoice_lines_event AFTER INSERT OR UPDATE OR DELETE ON invoice_lines
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('invoice.changed', '{"invoice_id": "invoice_id"}', '', 'lines',
  '{"table": "invoices", "key": "invoice_id", "facts": {"supplier_id": "supplier_id"}}');

-- A receiving scan counts its reads in these columns while it runs.
CREATE CONSTRAINT TRIGGER receive_scans_event AFTER INSERT OR UPDATE OR DELETE ON receive_scans
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('invoice.changed', '{"invoice_id": "invoice_id"}',
  'repeats,partials,not_bambu', 'receiving',
  '{"table": "invoices", "key": "invoice_id", "facts": {"supplier_id": "supplier_id"}}');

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
