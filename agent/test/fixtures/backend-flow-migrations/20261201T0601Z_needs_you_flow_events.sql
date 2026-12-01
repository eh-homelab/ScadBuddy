-- #9258: a "Needs you" list publishes `needs_you.changed` (`core/events.py` `NeedsYouChanged`)
-- when a write may change what it lists, so the page reads it on that event, not on a timer.
-- Triggers publish it, so every writer announces it, Python's and Go's alike. This file holds
-- the publish and the flow grants' triggers (the agent's tests apply it, from their copy in
-- `agent/test/fixtures/backend-flow-migrations/`); `*_needs_you_filament_events.sql` the rest.
--
-- Each trigger is a deferred constraint trigger: it runs at commit, after the transaction's
-- other writes, so the event log's lock (`scadbuddy_publish_event`) is the last lock it takes
-- and cannot deadlock with a row another publisher holds (`core/pg_events.py` "Lock order").
-- A transaction publishes at most one event per list (`scadbuddy_needs_you_changed`).

-- Publish `needs_you.changed` for `source` once in the current transaction.
CREATE FUNCTION scadbuddy_needs_you_changed(source text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('scadbuddy.needs_you_' || source, true) = '1' THEN
    RETURN;
  END IF;
  PERFORM set_config('scadbuddy.needs_you_' || source, '1', true);
  PERFORM scadbuddy_publish_event('needs_you.changed', jsonb_build_object('source', source));
END
$$;

-- The flow grants waiting for a decision (`GET /flow-grant-requests`): a run's grant or a
-- trigger's standing grant that is or was `requested` and not revoked.
CREATE FUNCTION scadbuddy_needs_you_grant() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP <> 'INSERT' AND OLD.status = 'requested' AND OLD.revoked_at IS NULL)
     OR (TG_OP <> 'DELETE' AND NEW.status = 'requested' AND NEW.revoked_at IS NULL) THEN
    PERFORM scadbuddy_needs_you_changed('flow_grants');
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER needs_you_flow_grants
AFTER INSERT OR UPDATE OR DELETE ON flow_grants
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION scadbuddy_needs_you_grant();

CREATE CONSTRAINT TRIGGER needs_you_flow_trigger_grants
AFTER INSERT OR UPDATE OR DELETE ON flow_trigger_grants
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION scadbuddy_needs_you_grant();

-- A run's status decides whether its requested grant is listed (a finished run's is not).
CREATE FUNCTION scadbuddy_needs_you_run() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM flow_grants g WHERE g.run_id = NEW.id
             AND g.status = 'requested' AND g.revoked_at IS NULL) THEN
    PERFORM scadbuddy_needs_you_changed('flow_grants');
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER needs_you_workflow_runs
AFTER UPDATE OF status ON workflow_runs
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION scadbuddy_needs_you_run();

-- A trigger with a requested standing grant is listed as it is now.
CREATE FUNCTION scadbuddy_needs_you_trigger() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM flow_trigger_grants g WHERE g.trigger_id = NEW.id
             AND g.status = 'requested' AND g.revoked_at IS NULL) THEN
    PERFORM scadbuddy_needs_you_changed('flow_grants');
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER needs_you_flow_triggers
AFTER UPDATE ON flow_triggers
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION scadbuddy_needs_you_trigger();
