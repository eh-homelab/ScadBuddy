# Storefront and payments

## What it does

A public shop: published listings that a visitor can customize (colours, text, size)
with a live render and a firm price from a slice (or "priced by hand" when the shop cannot slice it), a cart, design requests, "print my model"
uploads, passwordless accounts, an order page, and payment through Stripe, PayPal or
Square. In the back office, **Sell on storefront** turns a model into a listing, and the
Storefront page edits, prepares and publishes listings. See README
["Storefront"](../../README.md#storefront-5284) and
["Payment webhooks"](../../README.md#payment-webhooks-4957).

## How it works

The storefront edge is its own process with no database, KEK or Temporal access. Every
call it makes is a `crud.storefront` route on the API's CRUD port. Payment webhooks are
served by the API, not the edge. Customer uploads are checked by the intake worker in a
sandbox before they are used. A render's price comes from slicing it through the back
office's quote path, as the `storefront_slice_price` operation on the `library` queue
(`backend/scadbuddy/orders/storefront/slice_price.py:1-4`, `backend/scadbuddy/orders/quote.py:872`);
the visitor's page asks `GET /api/store/v1/renders/{job_id}/estimate`
(`backend/scadbuddy/storefront/routes.py:196`), which answers `slice`, `pending` or `none`
(`backend/scadbuddy/orders/estimate.py:69-71`). Checkout charges that cached price as a
`storefront` quote.

A PayPal payment does not depend on its webhook alone (#8676). When PayPal sends the payer
back to `/o?token=<PayPal order>`, the page posts the token to `POST /api/store/v1/pay/return`.
The API reads that order at PayPal, records and captures an approval, and reads the capture
back. The page then says "received" only from that answer
(`backend/scadbuddy/payments/service.py` `settle_return`). The pay page does the same after
its PayPal buttons approve. The captures' housekeeping sweep also reads the open requests'
approvals with a backoff (`read_approvals`). Settings › Shop › Payments shows the webhook address
ScadBuddy expects. It warns when PayPal holds another one for the stored webhook id.

A provider payment shows the provider's own details on the back-office order page (#8685):
the capture or charge id, the PayPal order or Checkout Session, the payer, the status, gross,
fee and net, and the times (`frontend/src/components/orders/ProviderPayment.tsx`). With the
page's Advanced switch on, "Raw payload" shows the capture answers and webhook deliveries
behind the payment, read from the sealed store and masked
(`GET /api/v1/payments/order-payments/{id}/payloads`).

```mermaid
sequenceDiagram
    participant V as Visitor browser
    participant E as Storefront edge :8083
    participant API as API (CRUD :8082)
    participant R as Render worker
    participant I as Intake worker
    participant P as Payment provider
    V->>E: GET /api/store/v1/listings, POST /renders
    E->>API: /api/v1/internal/crud/storefront/… (service credential)
    API->>R: TemplatePipeline (render)
    V->>E: POST /draft/items, /draft/submit
    E->>API: submit_draft → order
    V->>E: POST /uploads (own model)
    API->>I: CustomerFileCheck (customer-files queue)
    V->>E: POST /pay/checkout
    E->>API: open provider page
    P->>API: POST /api/v1/payments/webhooks/{provider} (signed)
    V->>E: POST /pay/return (back from PayPal)
    E->>API: read the PayPal order, capture an approval
```

## Code

- Edge: `backend/scadbuddy/storefront/__main__.py:24-48`, `app.py`, `routes.py:83`
  (visitor routes `:117-760`), `settings.py:18-26` (what it refuses).
- CRUD side: `backend/scadbuddy/api/crud_storefront.py:208`, `backend/scadbuddy/orders/storefront/`
  (`listings.py:230`, `file_listings.py`, `renders.py`, `drafts.py`, `submit.py:138`, `accounts.py`,
  `mail.py`, `turnstile.py`, `prepare.py`, `intake.py`).
- Back office: `backend/scadbuddy/api/storefront.py:51`, `frontend/src/pages/StorefrontPage.tsx`,
  `frontend/src/components/storefront/ListingEditor.tsx:927`.
- Public UI: `frontend/src/storefront/` (router `App.tsx:86-97`, client
  `api/client.ts:67`); its OpenAPI is exported by
  `backend/scadbuddy/tools/export_openapi.py` `--storefront`.
- Payments: `backend/scadbuddy/payments/` (`registry.py:13-21`, `stripe.py`, `paypal.py`,
  `square.py`, `service.py:171`); webhook route `backend/scadbuddy/api/payment_webhooks.py:58`.
- Intake: `backend/scadbuddy/intake_worker/`, `backend/scadbuddy/workflows/staged_file.py`.

## Data

- Tables: `storefront_listings`, `storefront_renders`, `storefront_visitors`,
  `storefront_accounts`, `storefront_sessions`, `storefront_mail`, `storefront_uploads`,
  `storefront_order_links`, `payment_credentials`, `payment_requests`, `payment_events`.
- Blob keys: `listing-media-<sha256>`, `customer-preview-<sha256>`,
  `customer-file-<sha256>`; a file listing's held copy `listing-file-<sha256>` and its
  plate previews `listing-preview-<sha256>` (#6710, `file_listings.py`).
- Settings: `storefront_*` (`backend/scadbuddy/core/settings.py:279-361`); provider
  credentials are sealed rows, entered in Settings.

## Tests

- Backend: `backend/tests/storefront/` (the edge), `backend/tests/orders/storefront/`,
  `backend/tests/api/test_crud_storefront_*.py`, `backend/tests/payments/`,
  `backend/tests/intake_worker/`, `backend/tests/test_prepare_listing_workflow.py`,
  `test_staged_file_workflow.py`.
- e2e: `frontend/e2e/storefront.spec.ts`, `storefront-account.spec.ts`,
  `storefront-models.spec.ts`, `storefront-sell.spec.ts`, `storefront-admin.spec.ts`.

## Limits and known issues

- Customer model imports after the check are a later phase
  (`backend/scadbuddy/workflows/staged_file.py:17`;
  [#6133](https://github.com/eh-homelab/ScadBuddy/issues/6133)).
- The first read of a done render's preview on an API replica fetches its files from the
  blob store. While that runs, the read answers 503 `preview_not_ready` after a few seconds
  (`backend/scadbuddy/orders/storefront/renders.py` `preview_ready`); the edge asks again for
  10 s, and the viewer (`frontend/src/lib/previewLoader.ts`) asks again on a 502, 503 or 504
  with a backoff, so a slow store shows as loading, not as an error
  ([#6968](https://github.com/eh-homelab/ScadBuddy/issues/6968)). The app's own viewers use
  the same loader, so there any 502, 503 or 504 (a `database_unavailable` too) shows as
  loading for about 30 s before the failure shows.
- A published listing with no price (published before #6922, or whose price run ended with
  none) gets its run from the housekeeping sweep `housekeeping_warm_listings`
  (`backend/scadbuddy/orders/storefront/prepare.py` `warm_unpriced`, #7665): once per
  version of the listing, and again only past Temporal's retention. A listing whose run
  finds no price shows none before that.
- Venmo's pay page is off (`backend/scadbuddy/payments/venmo.py:48`;
  [#4960](https://github.com/eh-homelab/ScadBuddy/issues/4960)).
- A pipeline template is listed only when it declares its inputs (`model.json`
  `pipeline.inputs`). The shop sets them in the listing editor's Design block
  (`frontend/src/components/storefront/DesignBlock.tsx` and `DesignDialog.tsx`, #5701), or the
  assistant drafts them (`storefront_listing_draft`, `agent/src/tools/storefrontDraft.ts`); the
  customer never sets them (`backend/scadbuddy/orders/storefront/pipeline_inputs.py`). A render of several
  outputs has one price over all of them. The order page prints each output on its own, and
  the shop records the item's attempt by hand: the item's own print refuses a kit
  (`item_kit`, `backend/scadbuddy/orders/printing.py`). When the order holds fewer outputs
  than the render made, the page says to save the others from the model's recent renders
  (`kit_count`, `backend/scadbuddy/api/orders.py`;
  [#5701](https://github.com/eh-homelab/ScadBuddy/issues/5701)).
