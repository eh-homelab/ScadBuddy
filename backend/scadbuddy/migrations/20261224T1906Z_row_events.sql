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
  fields jsonb NOT NULL,
  -- The transaction that left it and the row it tells of: a second change of that row there
  -- joins this event (`scadbuddy_row_event`). Null when the event stands alone.
  xact xid8 NOT NULL DEFAULT pg_current_xact_id(),
  thing text
);
CREATE INDEX event_outbox_thing ON event_outbox (xact, thing) WHERE thing IS NOT NULL;

-- Leave an event for the log. The NOTIFY wakes the relay when the transaction commits.
CREATE FUNCTION scadbuddy_leave_event(kind text, fields jsonb, thing text DEFAULT NULL)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO event_outbox (kind, fields, thing) VALUES (kind, fields, thing);
  SELECT pg_notify('scadbuddy_event_outbox', '');
$$;

-- As before, but an event whose fields say when it happened (`at`) is logged at that time.
CREATE OR REPLACE FUNCTION scadbuddy_publish_event(kind text, fields jsonb) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
  v_id text := replace(gen_random_uuid()::text, '-', '');
  v_at timestamptz;
  v_payload jsonb;
  v_seq bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(5999710890064498260);  -- 0x5343414445564E54
  v_at := coalesce((fields ->> 'at')::timestamptz, clock_timestamp());
  v_payload := jsonb_build_object('id', v_id, 'at', v_at, 'kind', scadbuddy_publish_event.kind)
    || fields;
  INSERT INTO events (event_id, kind, at, payload)
  VALUES (v_id, scadbuddy_publish_event.kind, v_at, v_payload)
  RETURNING seq INTO v_seq;
  IF octet_length(v_payload::text) <= 4000 THEN
    PERFORM pg_notify('scadbuddy_events', v_payload::text);
  ELSE
    PERFORM pg_notify('scadbuddy_events',
      (v_payload - 'old' - 'new' || '{"values_in_log": true}'::jsonb)::text);
  END IF;
  RETURN v_seq;
END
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
-- The changes of one row and its parts in a transaction are one event, in whatever order they
-- were written: `changed` names them all, and an `updated` joins any other action. Two other
-- actions (archived, then restored) stay two events.
-- The event also carries `action` (created, updated, archived, restored, deleted), `changed`
-- (an update's column names, or the part's), `visitor` when a storefront visitor's request
-- wrote the row (the transaction set `scadbuddy.visitor` to 1), and 30 days of retention.
-- It never carries a value of a column that `facts` does not name.
--
-- Use it in a deferred constraint trigger: it then runs at commit, when `scadbuddy.visitor` is
-- set for the whole transaction.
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
