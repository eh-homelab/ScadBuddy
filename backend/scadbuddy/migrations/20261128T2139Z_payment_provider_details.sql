-- #8685: a provider payment keeps the provider's own details (its ids, the payer, the
-- status, gross, fee and net, the times, the invoice and custom ids, Stripe's receipt link),
-- shown on the order page. `orders/models.py` `PaymentDetails` is the document; a later
-- answer fills or replaces a field and never empties one (`OrderStore.add_details`). A
-- request keeps what its capture answer said until the payment it pays is recorded,
-- which then starts from it.
ALTER TABLE order_payments ADD COLUMN provider_details jsonb
  CHECK (provider_details IS NULL OR jsonb_typeof(provider_details) = 'object');
ALTER TABLE payment_requests ADD COLUMN provider_details jsonb
  CHECK (provider_details IS NULL OR jsonb_typeof(provider_details) = 'object');

-- Each answer a provider gave a call ScadBuddy made for a payment (the calls the ``call`` CHECK allows),
-- kept as the webhook deliveries are (`payments/deliveries.py`, #8675): the HTTP status
-- and what ScadBuddy made of it here; the response headers and exact body one sealed
-- payload under the API's KEK, AAD `payment_provider_answers:<id>:<provider>`, a `webhook`
-- blob held in `blob_refs` as (`payment_provider_answer`, <id>). `payload_missing` says
-- why a row keeps none: no KEK, no content store, the store failed, or the provider never
-- answered. Deleted with the deliveries past `payment_webhook_retention_days`.
CREATE TABLE payment_provider_answers (
  id uuid PRIMARY KEY,
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]{0,39}$'),
  payment_request_id text REFERENCES payment_requests (id) ON DELETE SET NULL,
  call text NOT NULL CHECK (call IN ('capture')),
  answered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- The provider's HTTP status; NULL when it never answered.
  answer_status smallint,
  answer text NOT NULL CHECK (answer ~ '^[a-z][a-z0-9_]{0,63}$'),
  body_bytes integer CHECK (body_bytes >= 0),
  payload_key text,
  dek_sealed bytea,
  kek_id text,
  payload_missing text CHECK (payload_missing IN ('no_kek', 'no_store', 'store_failed', 'no_answer')),
  CHECK (
    (payload_key IS NOT NULL AND dek_sealed IS NOT NULL AND kek_id IS NOT NULL
      AND payload_missing IS NULL)
    OR (payload_key IS NULL AND dek_sealed IS NULL AND kek_id IS NULL
      AND payload_missing IS NOT NULL)
  )
);
CREATE INDEX payment_provider_answers_answered ON payment_provider_answers (answered_at);
CREATE INDEX payment_provider_answers_request ON payment_provider_answers (payment_request_id)
  WHERE payment_request_id IS NOT NULL;
