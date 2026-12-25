-- #11773: what the assistant asked for on the fleet and a person approved
-- (tools/go/core/internal/fleet/assistant_actions.go). A row is written as the action starts, so
-- one approval runs once. It holds no text a person or the assistant wrote, and goes after a week.
CREATE TABLE fleet_assistant_actions (
    approval_id uuid PRIMARY KEY,
    tool text NOT NULL,
    acted_as text NOT NULL,
    state text NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'done', 'unknown')),
    result jsonb,
    started_at timestamptz NOT NULL DEFAULT now(),
    ended_at timestamptz,
    CHECK ((state = 'done') = (result IS NOT NULL))
);
CREATE INDEX fleet_assistant_actions_started ON fleet_assistant_actions (started_at);
COMMENT ON TABLE fleet_assistant_actions IS
    'Fleet actions the assistant asked for, by the approval that released each (ai_approvals.id).';
COMMENT ON COLUMN fleet_assistant_actions.acted_as IS 'The person who approved it, whom it acted for.';
