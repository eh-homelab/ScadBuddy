-- TEMPORARY, never to merge: shows that the backend-migrations job fails on a broken migration.
CREATE TABLE fleet_ci_probe (session_id uuid NOT NULL REFERENCES fleet_sessions_misspelled (session_id));
