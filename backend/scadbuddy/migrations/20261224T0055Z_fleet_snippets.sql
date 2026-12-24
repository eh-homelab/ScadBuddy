-- A person's saved commands for the shells of fleet machines (#11495,
-- tools/go/core/internal/fleet/snippets.go). Each is its owner's alone: a command can hold a secret.
CREATE TABLE fleet_snippets (
  id uuid PRIMARY KEY,
  owner text NOT NULL,             -- the person's principal
  name text NOT NULL,
  note text NOT NULL DEFAULT '',
  command text NOT NULL,
  run_now boolean NOT NULL DEFAULT true, -- a pick runs it; false only fills it in
  uses bigint NOT NULL DEFAULT 0,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX fleet_snippets_name ON fleet_snippets (owner, lower(name));
