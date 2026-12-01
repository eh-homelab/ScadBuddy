-- #9389: a flow trigger's write publishes `needs_you.changed` only when it changes what
-- `GET /flow-grant-requests` shows of the trigger. `live_since`, `updated_at` and
-- `updated_by` are left out: the route shows no `live_since`, and an edit that changes
-- only the edit time changes nothing a "Needs you" list shows. The test is over the row as
-- JSON, so a column added later counts, and the agent's tests, whose `flow_triggers` has
-- no `live_since` (`agent/test/fixtures/backend-flow-migrations/`), apply this file too.
DROP TRIGGER needs_you_flow_triggers ON flow_triggers;

CREATE CONSTRAINT TRIGGER needs_you_flow_triggers
AFTER UPDATE ON flow_triggers
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN ((to_jsonb(OLD) - ARRAY['live_since', 'updated_at', 'updated_by'])
      IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['live_since', 'updated_at', 'updated_by']))
EXECUTE FUNCTION scadbuddy_needs_you_trigger();
