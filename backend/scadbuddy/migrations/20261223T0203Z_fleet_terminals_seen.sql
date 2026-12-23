-- When the pod that holds a live terminal last saw it open (#11247): it refreshes the row on
-- each re-check, and an open row not seen for a while is a dead pod's, which any pod closes.
ALTER TABLE fleet_terminals ADD COLUMN seen_at timestamptz NOT NULL DEFAULT now();
