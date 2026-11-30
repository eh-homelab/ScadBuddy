-- #8675: every delivery that reaches `POST /api/v1/payments/webhooks/{provider}` is kept,
-- so a lost or disputed event can be read back and replayed. This changes the intent of
-- `20261107T1610Z_payments_seam.sql` ("No body column: an event's payload is never
-- stored"): `payment_events` still has no body, but the raw delivery behind it is kept
-- here, sealed, for the stored setting `payment_webhook_retention_days` (30 by default).
--
-- The exact body bytes and every request header are one sealed payload
-- (`payments/deliveries.py`): sealed with `core/secrets.py` under the API's KEK, AAD
-- `payment_webhook_deliveries:<id>:<provider>`. The sealed bytes are a `webhook` blob in
-- the blob store, `payload_key`, held in `blob_refs` as (`payment_webhook_delivery`, <id>);
-- the row keeps only the wrapped data key. `payload_missing` says why a row has no payload:
-- no KEK, no content store (`store_backend` local), the store failed, the body was over
-- the route's 256 KiB limit, the provider is not connected, or too many unverified
-- deliveries came in the last hour. `pending` is a row whose payload is being stored: the
-- row is written first, in the transaction that counts the unverified ones under a lock,
-- so concurrent deliveries never pass the cap; a row left `pending` (the API stopped
-- before the store answered) keeps no payload.
CREATE TABLE payment_webhook_deliveries (
  id uuid PRIMARY KEY,
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]{0,39}$'),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- The body's length; NULL when it was refused as too large before it was read whole.
  body_bytes integer CHECK (body_bytes >= 0),
  -- `valid` once the provider's check held, `invalid` when it failed, `unchecked` when
  -- the delivery never got that far (not connected, no credential, the check's own call
  -- failed) or was refused after it for another reason that left the verdict unknown.
  signature text NOT NULL CHECK (signature IN ('valid', 'invalid', 'unchecked')),
  -- ScadBuddy's answer: the HTTP status, and the outcome (200) or the problem's name.
  answer_status smallint NOT NULL,
  answer text NOT NULL CHECK (answer ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- The provider's event id, once the signature held and the body was read.
  event_id text,
  payment_event_id bigint REFERENCES payment_events (id) ON DELETE SET NULL,
  payload_key text,
  dek_sealed bytea,
  kek_id text,
  payload_missing text CHECK (
    payload_missing IN (
      'pending', 'no_kek', 'no_store', 'store_failed', 'too_large', 'not_connected', 'limited'
    )
  ),
  CHECK (
    (payload_key IS NOT NULL AND dek_sealed IS NOT NULL AND kek_id IS NOT NULL
      AND payload_missing IS NULL)
    OR (payload_key IS NULL AND dek_sealed IS NULL AND kek_id IS NULL
      AND payload_missing IS NOT NULL)
  )
);
CREATE INDEX payment_webhook_deliveries_received ON payment_webhook_deliveries (received_at);
CREATE INDEX payment_webhook_deliveries_event ON payment_webhook_deliveries (payment_event_id)
  WHERE payment_event_id IS NOT NULL;

COMMENT ON TABLE payment_events IS
  'One row per provider event (#4957). No body column: the raw delivery, sealed, is in'
  ' payment_webhook_deliveries (#8675).';
