-- #9433: the price book's bus events (20261201T1514Z_costing_bus.sql) are kept only as long
-- as core's `price_book` subscriber needs them, and a price setting's write publishes an
-- event in the writer's own transaction.
--
-- `spool.changed` and `spool_type.changed` carried `retention_seconds: 0`, which the log's
-- prune keeps for good (core/pg_events.py `prune_log`), so each ledger row left a row in
-- `events` for good. They now carry 30 days (2592000 s), and the rows already logged take it
-- too. The subscriber is their only reader, and it passes each within a poll while core runs.
CREATE OR REPLACE FUNCTION filament_spool_events_publish() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM scadbuddy_publish_event('spool.changed', jsonb_build_object(
    'spool_id', NEW.spool_id, 'event_id', NEW.id, 'event_kind', NEW.kind,
    'retention_seconds', 2592000));
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION filament_spool_types_publish() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
    AND OLD.cost_per_kg IS NOT DISTINCT FROM NEW.cost_per_kg
    AND OLD.material_id IS NOT DISTINCT FROM NEW.material_id
    AND OLD.subtype_id IS NOT DISTINCT FROM NEW.subtype_id
    AND OLD.brand_id IS NOT DISTINCT FROM NEW.brand_id
    AND OLD.rgba IS NOT DISTINCT FROM NEW.rgba
  THEN
    RETURN NULL;
  END IF;
  PERFORM scadbuddy_publish_event('spool_type.changed', jsonb_build_object(
    'type_id', NEW.id, 'retention_seconds', 2592000));
  RETURN NULL;
END
$$;

UPDATE events SET payload = jsonb_set(payload, '{retention_seconds}', '2592000')
WHERE kind IN ('spool.changed', 'spool_type.changed') AND payload->'retention_seconds' = '0';

-- `settings.changed` is published after the commit, at best effort (SettingsStore
-- `_changed`), so a lost one left a price setting unapplied until the next spool or type
-- event. A write of a setting the price book import reads (the names core's
-- `internal/pricebook` `priceSections` comment lists) now publishes `price_settings.changed`,
-- an opaque kind, in the writer's transaction; the subscriber starts an import on it.
CREATE FUNCTION settings_price_publish() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_name text := CASE TG_OP WHEN 'DELETE' THEN OLD.name ELSE NEW.name END;
BEGIN
  IF v_name NOT IN ('price_book_spool_cost', 'price_book_auto_update',
                    'filament_default_cost_per_kg', 'orders_currency') THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.value IS NOT DISTINCT FROM NEW.value THEN
    RETURN NULL;
  END IF;
  PERFORM scadbuddy_publish_event('price_settings.changed', jsonb_build_object(
    'name', v_name, 'retention_seconds', 2592000));
  RETURN NULL;
END
$$;

CREATE TRIGGER settings_price_publish
AFTER INSERT OR UPDATE OR DELETE ON settings
FOR EACH ROW EXECUTE FUNCTION settings_price_publish();
