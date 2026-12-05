-- #9948: Activity's label for core's fleet continue, the ai_operations kind `fleet_continue`
-- (tools/go/core/internal/fleet/continue_target.go `ContinueOperationKind`), which Activity
-- shows as `agent.fleet_continue`. Core writes the rows; the agent declares no such kind, so its
-- kinds upsert at start (`POST …/crud/agent/activity-kinds`) sets this row's retired_at. A
-- retired row still labels its rows (backend/scadbuddy/activity/kinds.py `load_agent_kinds`).
INSERT INTO ai_activity_kinds (key, label, facets)
VALUES ('agent.fleet_continue', 'Fleet continue', '[]'::jsonb)
ON CONFLICT (key) DO NOTHING;
