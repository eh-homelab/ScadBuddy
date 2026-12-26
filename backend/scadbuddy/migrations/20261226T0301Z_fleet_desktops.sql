-- A person's saved remote desktops (#11898, tools/go/core/internal/fleet/desktops.go): where an RDP
-- or VNC desktop is and who signs in there, and never a password. Each is its owner's alone. A fleet
-- machine is in the list with no row; its row holds what the person changed.
CREATE TABLE fleet_desktop_connections (
  id uuid PRIMARY KEY,
  owner text NOT NULL,                 -- the person's principal
  machine_id text REFERENCES fleet_machines (id) ON DELETE CASCADE, -- NULL: a host the person typed
  name text NOT NULL,                  -- '': the machine's hostname
  protocol text NOT NULL CHECK (protocol IN ('rdp', 'vnc')),
  host text NOT NULL,                  -- '': the machine's own address
  port integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  username text NOT NULL DEFAULT '',
  domain text NOT NULL DEFAULT '',
  certificate text NOT NULL DEFAULT '', -- SHA-256 of the TLS certificate it had last, '' before the first
  uses bigint NOT NULL DEFAULT 0,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (machine_id IS NOT NULL OR (name <> '' AND host <> ''))
);
CREATE UNIQUE INDEX fleet_desktop_connections_name
  ON fleet_desktop_connections (owner, lower(name)) WHERE machine_id IS NULL;
CREATE UNIQUE INDEX fleet_desktop_connections_machine
  ON fleet_desktop_connections (owner, machine_id) WHERE machine_id IS NOT NULL;

-- The machine's address on its own network, as its fleetd reports it (#11900); '' until it does.
ALTER TABLE fleet_machines ADD COLUMN address text NOT NULL DEFAULT '';
