-- The camera relay's leader (#8717): the one relay pod that pulls the printers' cameras,
-- until `expires_at`. One row at most (`one`). The other relays read the leader's streams
-- from `address` (its pod IP) on 8554. Written only by core's
-- `POST /api/v1/internal/crud/camera-relay/lease` (tools/go/core/internal/camerarelay).
CREATE TABLE camera_relay_leases (
    one boolean PRIMARY KEY DEFAULT true CHECK (one),
    holder text NOT NULL,
    address inet NOT NULL,
    expires_at timestamptz NOT NULL
);
