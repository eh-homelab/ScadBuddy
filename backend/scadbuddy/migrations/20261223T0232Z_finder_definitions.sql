-- #9505: the finder's definitions that a person edited (design
-- docs/superpowers/specs/2026-12-02-finder-design.md). A row stands in place of the seed of
-- the same id (tools/go/core/internal/find/definition.go `Seeds`); its delete brings the seed
-- back. scadbuddy-core writes the rows (internal/find/store.go).
CREATE TABLE finder_definitions (
  id text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9_.]{0,63}$'),
  body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by jsonb NOT NULL
);

-- One row per `finder_definition.changed` event, written only by the history subscriber
-- (tools/go/core/internal/history). `old` is NULL for a first edit, `new` for a reset.
CREATE TABLE finder_definition_history (
  event_seq bigint PRIMARY KEY,
  definition_id text NOT NULL,
  old jsonb,
  new jsonb,
  at timestamptz NOT NULL,
  actor jsonb NOT NULL
);
CREATE INDEX finder_definition_history_definition
  ON finder_definition_history (definition_id, event_seq);

-- Each change is an event in the writer's transaction, as an entity property's is
-- (20261126T0308Z_property_history_events). A reset needs `scadbuddy.actor`.
CREATE FUNCTION finder_definitions_publish() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_id text;
  v_old jsonb;
  v_new jsonb;
  v_actor jsonb := scadbuddy_actor();
BEGIN
  IF TG_OP <> 'INSERT' THEN
    v_id := OLD.id;
    v_old := OLD.body;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    v_id := NEW.id;
    v_new := NEW.body;
    v_actor := coalesce(v_actor, NEW.updated_by);
  END IF;
  IF v_old IS NOT DISTINCT FROM v_new THEN
    RETURN NULL;
  END IF;
  PERFORM scadbuddy_publish_event('finder_definition.changed', jsonb_build_object(
    'definition_id', v_id, 'old', v_old, 'new', v_new,
    'actor', scadbuddy_event_actor(v_actor), 'retention_seconds', 0));
  RETURN NULL;
END
$$;

CREATE TRIGGER finder_definitions_publish
AFTER INSERT OR UPDATE OR DELETE ON finder_definitions
FOR EACH ROW EXECUTE FUNCTION finder_definitions_publish();
