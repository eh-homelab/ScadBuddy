-- #9301, costing plumbing design §3 and §4: a spool's ledger rows and a spool type's cost
-- changes are events on the bus, published by a trigger in the writer's own transaction
-- (`scadbuddy_publish_event`, 20261126T0308Z_property_history_events.sql), so no writer can
-- skip one. The `price_book` subscriber in scadbuddy-core reads them from its cursor in
-- `event_subscribers`. Both kinds carry `retention_seconds: 0`, so the log's prune keeps them.

-- A price book row's cost is either the import's answer or a person's. The import never
-- changes the cost of a `manual` row.
ALTER TABLE filaments
  ADD COLUMN cost_source text NOT NULL DEFAULT 'import' CHECK (cost_source IN ('import', 'manual'));

-- A row no import ever linked to spools was priced by a person, so its cost stays theirs.
UPDATE filaments SET cost_source = 'manual'
WHERE spool_colour IS NULL AND cardinality(spool_ids) = 0
  AND NOT EXISTS (SELECT 1 FROM filament_spool_types t WHERE t.filament_id = filaments.id);

-- One event per ledger row. A retry that inserts nothing (ON CONFLICT DO NOTHING) fires no trigger.
CREATE FUNCTION filament_spool_events_publish() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM scadbuddy_publish_event('spool.changed', jsonb_build_object(
    'spool_id', NEW.spool_id, 'event_id', NEW.id, 'event_kind', NEW.kind,
    'retention_seconds', 0));
  RETURN NULL;
END
$$;

CREATE TRIGGER filament_spool_events_publish
AFTER INSERT ON filament_spool_events
FOR EACH ROW EXECUTE FUNCTION filament_spool_events_publish();

-- A spool type's insert, and an update of what its cost depends on.
CREATE FUNCTION filament_spool_types_publish() RETURNS trigger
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
    'type_id', NEW.id, 'retention_seconds', 0));
  RETURN NULL;
END
$$;

CREATE TRIGGER filament_spool_types_publish
AFTER INSERT OR UPDATE ON filament_spool_types
FOR EACH ROW EXECUTE FUNCTION filament_spool_types_publish();

-- First start: the cursor stands at the log as it is now, so the subscriber replays nothing,
-- and one `spool_type.changed` with no `type_id` follows it. That event starts one import
-- of every group. The lock keeps another publisher out until this commits.
SELECT pg_advisory_xact_lock(5999710890064498260);
INSERT INTO event_subscribers (name, seq) SELECT 'price_book', coalesce(max(seq), 0) FROM events;
SELECT scadbuddy_publish_event('spool_type.changed',
  jsonb_build_object('type_id', NULL, 'retention_seconds', 0));
