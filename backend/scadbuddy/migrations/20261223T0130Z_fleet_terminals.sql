CREATE TABLE fleet_terminal_controls (
  machine_id text PRIMARY KEY REFERENCES fleet_machines(id) ON DELETE CASCADE,
  pod text NOT NULL,            -- the relay address of the pod holding the control socket
  connection_id uuid NOT NULL,  -- which socket: a reconnect replaces the row
  connected_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE fleet_terminals (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL,
  machine_id text NOT NULL REFERENCES fleet_machines(id) ON DELETE CASCADE,
  requested_by text NOT NULL,
  browser_pod text NOT NULL,
  secret_sha256 bytea NOT NULL,
  secret_used boolean NOT NULL DEFAULT false,
  opened_at timestamptz NOT NULL DEFAULT now(),
  attached_at timestamptz,
  closed_at timestamptz,
  close_reason text
);
CREATE INDEX fleet_terminals_open ON fleet_terminals (machine_id) WHERE closed_at IS NULL;
CREATE INDEX fleet_terminals_open_by ON fleet_terminals (requested_by) WHERE closed_at IS NULL;
