-- #9097: a call's caller may cancel it while it is open (core's
-- `POST /api/v1/devices/calls/{id}/cancel`, tools/go/core/internal/devices/calls.go `cancel`),
-- which ends it with the outcome `cancelled`.
ALTER TABLE device_calls DROP CONSTRAINT device_calls_outcome_check;
ALTER TABLE device_calls ADD CONSTRAINT device_calls_outcome_check
    CHECK (outcome IN ('done', 'error', 'offline', 'timeout', 'denied', 'cancelled'));
