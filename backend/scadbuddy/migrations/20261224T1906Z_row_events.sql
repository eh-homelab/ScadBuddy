-- #11613 (epic #9516): one trigger function that raises an event for a row's change, so a
-- table joins the bus with a CREATE TRIGGER and an entry in its feature's `event_kinds.py`
-- (docs/superpowers/specs/2026-12-24-event-library-design.md).
--
-- `scadbuddy_row_event(kind, facts, quiet, part)` publishes `kind` (`scadbuddy_publish_event`)
-- in the writer's own transaction, so no writer, Python's or Go's, can skip it:
--   facts  a JSON object, each fact's name to the column that holds it: ids and statuses.
--          It names the row's own id as `<thing>_id`, the kind being `<thing>.<what>`. A fact
--          named `status` holds the status the row just got, and null when it kept its own.
--   quiet  a comma-separated list of columns whose change alone is no news.
--   part   the name of a part of another row (a customer's `contacts`), else left out. The
--          facts then name that row, and the event is an update of it.
-- The event also carries `action` (created, updated, archived, restored, deleted), `changed`
-- (an update's column names, or the part's), `visitor` when a storefront visitor's request
-- wrote the row (the transaction set `scadbuddy.visitor` to 1), and 30 days of retention.
-- It never carries a value of a column that `facts` does not name.
--
-- Use it in a deferred constraint trigger: it then runs at commit, after the transaction's
-- other writes, so the event log's lock is the last lock it takes and cannot deadlock with a
-- row another publisher holds (`core/pg_events.py` "Lock order").
CREATE FUNCTION scadbuddy_row_event() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_kind text := TG_ARGV[0];
  v_quiet text[] := coalesce(string_to_array(TG_ARGV[2], ','), '{}') || '{updated_at}'::text[];
  v_part text := TG_ARGV[3];
  v_old jsonb := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END;
  v_new jsonb := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END;
  v_row jsonb := coalesce(v_new, v_old);
  v_action text := CASE TG_OP WHEN 'INSERT' THEN 'created' WHEN 'DELETE' THEN 'deleted' ELSE 'updated' END;
  v_changed text[] := '{}';
  v_facts jsonb;
  v_key text;
  v_told text := coalesce(current_setting('scadbuddy.row_events', true), '');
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
  -- A part tells of its row once in a transaction, and not when the row's own event does.
  -- The list stops growing at 8000 characters; a part past it may tell again.
  v_key := '|' || v_kind || ':' || (v_facts ->> (split_part(v_kind, '.', 1) || '_id')) || '|';
  IF v_part IS NOT NULL THEN
    IF strpos(v_told, v_key) > 0 THEN
      RETURN NULL;
    END IF;
    v_action := 'updated';
    v_changed := ARRAY[v_part];
  END IF;
  IF length(v_told) < 8000 THEN
    PERFORM set_config('scadbuddy.row_events', v_told || v_key, true);
  END IF;
  v_facts := v_facts || jsonb_build_object('action', v_action, 'changed', to_jsonb(v_changed),
    'retention_seconds', 2592000);
  IF current_setting('scadbuddy.visitor', true) = '1' THEN
    v_facts := v_facts || '{"visitor": true}'::jsonb;
  END IF;
  PERFORM scadbuddy_publish_event(v_kind, v_facts);
  RETURN NULL;
END
$$;

-- A customer, with its contacts and addresses (`orders/event_kinds.py`).
CREATE CONSTRAINT TRIGGER customers_event AFTER INSERT OR UPDATE OR DELETE ON customers
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('customer.changed', '{"customer_id": "id"}');

CREATE CONSTRAINT TRIGGER customer_contacts_event AFTER INSERT OR UPDATE OR DELETE ON customer_contacts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('customer.changed', '{"customer_id": "customer_id"}', '', 'contacts');

CREATE CONSTRAINT TRIGGER customer_addresses_event AFTER INSERT OR UPDATE OR DELETE ON customer_addresses
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('customer.changed', '{"customer_id": "customer_id"}', '', 'addresses');
