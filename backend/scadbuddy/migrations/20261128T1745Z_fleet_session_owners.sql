-- #8612: a registry session is no fleet chat agent, and it is one person's.
--
-- A session's rows referred to fleet_agents, so every session the registry kept was an agent of
-- fleet chat, with a handle and a last_seen. fleetd now sends every ended session of a machine
-- (thousands each), which would fill fleet chat's agents, their liveness and the handle space.
-- A session is now a row of fleet_session_owners: the registry makes it at a session's first
-- PUT, and makes its fleet_agents row only for a live session. fleet_agents stays fleet chat's.
--
-- principal is the person whose machine wrote the session first: a fleet token's principal, or
-- `bootstrap-proof` for the machines bootstrap proofs registered (the deployment's own proofs,
-- no person's; #8367 retires them). A machine of another
-- principal is refused the session (403 session-of-another-person), and its files are read by
-- that principal's readers only, wherever the session moved since.
CREATE TABLE fleet_session_owners (
    session_id uuid PRIMARY KEY,
    principal text NOT NULL CHECK (length(principal) BETWEEN 1 AND 512),
    created_at timestamptz NOT NULL DEFAULT now()
);

-- The sessions the registry has: each one's first host's owner.
INSERT INTO fleet_session_owners (session_id, principal, created_at)
SELECT DISTINCT ON (h.session_id) h.session_id,
    CASE WHEN m.token_id IS NULL THEN 'bootstrap-proof' ELSE COALESCE(k.principal, 'machine:' || m.id) END,
    h.created_at
FROM fleet_session_hosts h
JOIN fleet_machines m ON m.id = h.machine_id
LEFT JOIN personal_access_tokens k ON k.id = m.token_id
ORDER BY h.session_id, h.created_at
ON CONFLICT DO NOTHING;

ALTER TABLE fleet_session_hosts DROP CONSTRAINT fleet_session_hosts_session_id_fkey;
ALTER TABLE fleet_session_hosts ADD CONSTRAINT fleet_session_hosts_session_id_fkey
    FOREIGN KEY (session_id) REFERENCES fleet_session_owners ON DELETE CASCADE;

ALTER TABLE fleet_session_files DROP CONSTRAINT fleet_session_files_session_id_fkey;
ALTER TABLE fleet_session_files ADD CONSTRAINT fleet_session_files_session_id_fkey
    FOREIGN KEY (session_id) REFERENCES fleet_session_owners ON DELETE CASCADE;
