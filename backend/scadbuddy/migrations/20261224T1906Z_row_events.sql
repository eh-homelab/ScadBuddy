-- #11613 (epic #9516): one trigger function that raises an event for a row's change, so a
-- table joins the bus with a CREATE TRIGGER and an entry in its feature's `event_kinds.py`
-- (docs/superpowers/specs/2026-12-24-event-library-design.md).
--
-- A row's event waits in `event_outbox`, written in the writer's own transaction, so no
-- writer, Python's or Go's, can skip it and a rolled-back change raises nothing.
-- `scadbuddy_relay_events` then moves it to the log. The writer never takes the log's lock:
-- some writers take that lock before their rows (`core/pg_events.py` "Lock order"), and a
-- trigger that took it at commit, after its rows, would deadlock with one of them.
CREATE TABLE event_outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  kind text NOT NULL,
  fields jsonb NOT NULL
);

-- Leave an event for the log. The NOTIFY wakes the relay when the transaction commits.
CREATE FUNCTION scadbuddy_leave_event(kind text, fields jsonb) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO event_outbox (kind, fields) VALUES (kind, fields);
  SELECT pg_notify('scadbuddy_event_outbox', '');
$$;

-- Move the oldest `most` waiting events to the log, and return how many moved. The log's lock
-- comes first, so two relays take turns. Each event keeps the time it was left at.
CREATE FUNCTION scadbuddy_relay_events(most integer) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  v_event record;
  v_moved integer := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(5999710890064498260);
  FOR v_event IN
    WITH moved AS (
      DELETE FROM event_outbox WHERE id IN (SELECT id FROM event_outbox ORDER BY id LIMIT most)
      RETURNING *)
    SELECT * FROM moved ORDER BY id
  LOOP
    PERFORM scadbuddy_publish_event(v_event.kind, v_event.fields || jsonb_build_object('at', v_event.at));
    v_moved := v_moved + 1;
  END LOOP;
  RETURN v_moved;
END
$$;

-- `scadbuddy_row_event(kind, facts, quiet, part)` leaves an event of `kind` for a row's change:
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
-- other writes, so a row and its parts are one event.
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
  PERFORM scadbuddy_leave_event(v_kind, v_facts);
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
