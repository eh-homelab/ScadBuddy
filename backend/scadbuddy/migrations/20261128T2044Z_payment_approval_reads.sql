-- #8676: an open (or failed) request of a provider that captures is read at the provider
-- by the housekeeping sweep (`Payments.read_approvals`) and by the storefront's return
-- page (`Payments.settle_return`), so an approval whose webhook never arrives is still
-- captured. `approval_tried_at` is the last read, `approval_reads` how many the sweep
-- made: its backoff doubles with each one, up to a day.
ALTER TABLE payment_requests
  ADD COLUMN approval_tried_at timestamptz,
  ADD COLUMN approval_reads integer NOT NULL DEFAULT 0;
CREATE INDEX payment_requests_approval_reads ON payment_requests (created_at)
  WHERE status IN ('open', 'failed') AND provider_ref IS NOT NULL;
