import type { Operation } from './registry.js'

// The openapi coverage allowlist (spec §5.1: "A CI check fails when an
// operation in backend/openapi.json has neither a tool nor an explicit
// allowlist entry"). test/coverage.test.ts enforces it.

/** Backend operations deliberately left without a tool, each with the reason. */
export const NOT_A_TOOL: readonly { operation: Operation; reason: string }[] = [
  ...(
    [
      'POST /api/v1/filament/invoices/{invoice_id}/file',
      'GET /api/v1/filament/invoices/{invoice_id}/file',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      "A multipart upload and a binary download. The assistant gets an invoice's file in the import session's first message, as an image or a PDF document block (#6267), not through a tool.",
  })),
  {
    operation: 'PUT /api/v1/filament/types/{type_id}/cost-per-kg',
    reason:
      "The UI's one-field cost action (#7703, spec 6.3b): it sets only the cost and skips the required-properties check, so linking a type to the price book still works on an incomplete type. The assistant sets a type's cost with filament_type_upsert, whose required-property handling is #7703's agent-tools step.",
  },
  {
    operation: 'GET /api/v1/print-imports/library-files/{file_id}',
    reason:
      "The Import print dialog's check, on focus, that its chosen library file still stands (#7335). The assistant imports with import_print, which gets the same refusals and the replacement from the import itself.",
  },
  {
    operation: 'POST /api/v1/filament/labels',
    reason:
      "The labels file (#7157, R-7157-10, #7216): the answer is a PDF, a PNG or a ZIP of PNGs, a binary file that the assistant cannot read as text. The download tools' pattern (outputs.ts `binary`) embeds base64, which images and files never travel as (#2479), or links a GET, and this is a POST. The Labels page downloads it; the assistant reads the codes with filament_printer_labels and the sizes with filament_label_templates.",
  },
  {
    operation: 'POST /api/v1/filament/tags/reads',
    reason:
      "The phone page's own Web NFC reading (#7273): the browser reads the tag. An agent reads a tag through nfc_read, which queues a job that the phone page runs.",
  },
  {
    operation: 'POST /api/v1/filament/tags/backups',
    reason:
      "The phone page backs a tag up right before it writes, in the same tap (#7273 G7). An agent's write is backed up by the page when it runs the nfc_write job.",
  },
  {
    operation: 'POST /api/v1/filament/spools/{spool_id}/tag-records',
    reason:
      "One step of the phone page's write in one tap (#7273 G7): read and back up, the records, the write, the read-back check. The browser holds the tag, so an agent writes through nfc_write, which the page runs.",
  },
  {
    operation: 'POST /api/v1/filament/spools/{spool_id}/tag-written',
    reason:
      "One step of the phone page's write in one tap (#7273 G7): read and back up, the records, the write, the read-back check. The browser holds the tag, so an agent writes through nfc_write, which the page runs.",
  },
  {
    operation: 'POST /api/v1/filament/tags/{tag_id}/backups/{backup_id}/restore',
    reason:
      "One step of the phone page's restore of a tag backup (#7273 G7): the records to write back, after a fresh backup. The browser holds the tag and the page checks the read-back itself (R6), so an agent writes through nfc_write, which the page runs.",
  },
  ...(
    [
      'GET /api/v1/filament/nfc-jobs',
      'POST /api/v1/filament/nfc-jobs/{job_id}/claim',
      'POST /api/v1/filament/nfc-jobs/{job_id}/result',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      "The phone page's side of an agent's NFC job (#7273 G4): it lists the pending jobs, arms one when the person taps Arm, and posts what the tag held. The agent creates and waits on jobs with nfc_read and nfc_write.",
  })),
  {
    operation: 'GET /api/v1/filament/spools/{spool_id}/presets',
    reason: "A spool's effective slicer presets (#6262); the assistant reads them in filament_spool_get's answer, and the Filament page shows them on the spool.",
  },
  {
    operation: 'GET /api/v1/filament/sync/reset-links',
    reason:
      "The dry run of a reset of the Bambuddy links (#6773), for Settings' confirm dialog. The assistant reads the links' instance in filament_sync_status, and filament_sync_reset_links with `expect_kept: true` keeps the links when the configured Bambuddy is proven the same one (409 `proof_changed` otherwise, #6845), so it needs no dry run.",
  },
  {
    operation: 'GET /api/v1/filament/spools/{spool_id}/k-values',
    reason: "A spool's effective pressure-advance values (#6262); the assistant reads them in filament_spool_get's answer, and the Filament page shows them on the spool.",
  },
  {
    operation: 'GET /api/v1/storefront/slice-profile/options',
    reason: "The materials and filament types the Storefront settings control offers for the shop's slice profile (#6153, #6574). The assistant reads the profile through get_settings; the shop sets it in Settings, Storefront pricing.",
  },
  {
    operation: 'GET /api/v1/storefront/listings',
    reason: "The shop edits listings on the Storefront page (#5282, spec 2026-11-02 §5.3); the assistant drafts and publishes through storefront_listing_draft and storefront_listing_publish (#6131).",
  },
  {
    operation: 'PUT /api/v1/storefront/listings/order',
    reason: "The shop edits listings on the Storefront page (#5282, spec 2026-11-02 §5.3); the assistant drafts and publishes through storefront_listing_draft and storefront_listing_publish (#6131).",
  },
  {
    operation: 'PUT /api/v1/storefront/listings/{listing_id}',
    reason: "The shop edits listings on the Storefront page (#5282, spec 2026-11-02 §5.3); the assistant drafts and publishes through storefront_listing_draft and storefront_listing_publish (#6131).",
  },
  {
    operation: 'GET /api/v1/storefront/listings/{listing_id}',
    reason: "The Storefront page's editor reads one listing at its own address (#6157); an agent tool follows with #5283.",
  },
  {
    operation: 'POST /api/v1/storefront/listings/{listing_id}/move',
    reason: "The Storefront page's \"Move to top\" and \"Move to position…\" (#6157); an agent tool follows with #5283.",
  },
  {
    operation: 'PUT /api/v1/storefront/listings/{listing_id}/media',
    reason: "The Storefront page's pictures and a model media's \"Storefront…\" dialog (#6213); an agent tool follows with #5283.",
  },
  {
    operation: 'POST /api/v1/storefront/listings/{listing_id}/pictures',
    reason: "A picture the shop uploads to a file listing (#6710 spec 2026-11-21 §5.4), a multipart image from the listing editor; the editor's file listing UI comes in a later PR of #6710.",
  },
  {
    operation: 'GET /api/v1/storefront/listings/{listing_id}/plates/{plate}.png',
    reason: "A file listing's plate picture as image bytes (#6710 spec 2026-11-21 §9.3), for the listing editor's pictures; a tool gains nothing from a PNG the editor shows.",
  },
  {
    operation: 'GET /api/v1/storefront/listings/{listing_id}/prepare',
    reason: "The Storefront editor's \"Prepare every colour combination\" shows the count and the progress (#6237); a back-office action, as publish is on the page.",
  },
  {
    operation: 'POST /api/v1/storefront/listings/{listing_id}/prepare',
    reason: "The Storefront editor's \"Prepare every colour combination\" (#6237): a person starts a run of up to storefront_prepare_cap renders, a few at a time, from the page.",
  },
  {
    operation: 'POST /api/v1/storefront/listings/{listing_id}/unpublish',
    reason: "The shop edits listings on the Storefront page (#5282, spec 2026-11-02 §5.3); the assistant drafts and publishes through storefront_listing_draft and storefront_listing_publish (#6131).",
  },
  {
    operation: 'DELETE /api/v1/storefront/listings/{listing_id}',
    reason: "The shop edits listings on the Storefront page (#5282, spec 2026-11-02 §5.3); the assistant drafts and publishes through storefront_listing_draft and storefront_listing_publish (#6131).",
  },
  {
    operation: 'GET /api/v1/inventory/suppliers',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'POST /api/v1/inventory/suppliers',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'GET /api/v1/inventory/suppliers/stats',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'GET /api/v1/inventory/suppliers/{supplier_id}',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'PATCH /api/v1/inventory/suppliers/{supplier_id}',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'GET /api/v1/inventory/suppliers/{supplier_id}/price-sheet',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'GET /api/v1/inventory/items/{item_id}/prices',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'DELETE /api/v1/inventory/prices/{price_id}',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'GET /api/v1/inventory/invoices',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'POST /api/v1/inventory/invoices',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'GET /api/v1/inventory/invoices/{invoice_id}',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'PATCH /api/v1/inventory/invoices/{invoice_id}',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'DELETE /api/v1/inventory/invoices/{invoice_id}',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'PUT /api/v1/inventory/invoices/{invoice_id}/lines',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'GET /api/v1/inventory/invoices/{invoice_id}/candidates',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  {
    operation: 'POST /api/v1/inventory/invoices/{invoice_id}/confirm',
    reason: "The generic purchasing routes of every item (#9006, K3): the assistant buys and confirms filament through the filament_supplier_*, filament_price_*, filament_invoice_* tools, which reach the same Go writes; a generic tool comes with the purchasing UI.",
  },
  ...(
    [
      'POST /api/v1/inventory/invoices/{invoice_id}/amend',
      'GET /api/v1/inventory/invoices/review',
      'POST /api/v1/filament/invoices/{invoice_id}/amend',
      'GET /api/v1/filament/invoices/review',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      "The amend of a confirmed invoice and the back-fill's review (#9006, K3 plan Task 10, spec §6.7): the back-fill is a flow (#8774) that proposes each amend to a person, and the generic invoice_* tools of K3 layer 9 bring the assistant's tool.",
  })),
  ...(
    [
      'PUT /api/v1/inventory/invoice-lines/{line_id}/links',
      'GET /api/v1/inventory/invoice-lines/{line_id}/links',
      'GET /api/v1/inventory/entities/{ref}/invoice-lines',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      "An invoice line's links to any entity and an entity's \"bought on\" list (#9006, K3 plan Task 11, spec §6.7): the generic invoice_* tools of K3 layer 9 bring the assistant's tool.",
  })),
  ...(
    [
      'GET /api/v1/inventory/shopping-list',
      'POST /api/v1/inventory/shopping-list',
      'DELETE /api/v1/inventory/shopping-list',
      'PATCH /api/v1/inventory/shopping-list/{shopping_id}',
      'DELETE /api/v1/inventory/shopping-list/{shopping_id}',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      "The shopping list for every item (#9006, K3 plan Task 12, spec §6.5): the filament_shopping_* tools reach its filament rows, and the generic shopping_* tools of K3 layer 9 bring the assistant's tool.",
  })),
  ...(['GET /api/v1/inventory/metrics/purchasing', 'GET /api/v1/inventory/cost-per-unit'] as const).map((operation) => ({
    operation,
    reason:
      "The purchasing metrics and the cost per unit for every item (#9006, K3 plan Task 13): filament_purchasing_metrics and filament_cost_per_kg reach their filament form, and the generic tools of K3 layer 9 bring the assistant's tool.",
  })),
  {
    operation: 'GET /api/v1/inventory/invoices/{invoice_id}/file',
    reason: "An invoice's file is a PDF or photo for people, uploaded and viewed on the invoice's page (#9006, K3); the assistant's invoice tools read the invoice without its bytes.",
  },
  {
    operation: 'POST /api/v1/inventory/invoices/{invoice_id}/file',
    reason: "An invoice's file is a PDF or photo for people, uploaded and viewed on the invoice's page (#9006, K3); the assistant's invoice tools read the invoice without its bytes.",
  },
  {
    operation: 'GET /api/v1/inventory/offers/{offer_id}',
    reason: "An offer by id, and restoring an archived one, are the Inventory page's (#9006, K3); the assistant lists offers with inventory_offer_list and edits them with inventory_offer_upsert.",
  },
  {
    operation: 'POST /api/v1/inventory/offers/{offer_id}/restore',
    reason: "An offer by id, and restoring an archived one, are the Inventory page's (#9006, K3); the assistant lists offers with inventory_offer_list and edits them with inventory_offer_upsert.",
  },
  {
    operation: 'GET /api/v1/inventory/kinds/{kind_id}/schema/history',
    reason: "A kind's schema history is an audit view for people, on the kind's page (#6949, K1); the assistant reads the current schema with inventory_kind_list.",
  },
  {
    operation: 'GET /api/v1/parts/rules/{slug}',
    reason: "The model rules in Inventory, under the Hardware and AMS part kinds (#5543, #7067, job cost spec §11): a new item takes its rule, and order_item_parts_set changes an item's parts.",
  },
  {
    operation: 'PUT /api/v1/parts/rules/{slug}',
    reason: "The model rules in Inventory, under the Hardware and AMS part kinds (#5543, #7067, job cost spec §11): a new item takes its rule, and order_item_parts_set changes an item's parts.",
  },
  {
    operation: 'GET /api/v1/print/library-copies',
    reason: "The Library page's list of recent copies between the libraries (#5355); an agent follows the copy it started with get_library_copy.",
  },
  {
    operation: "POST /api/v1/orders/{order_id}/items/{item_id}/revisions/{revision_id}/answer",
    reason: "The customer's answer to a design revision (#5280, spec 2026-11-02 §4.3): the shop records it by hand in phase 1 and the customer gives it on the storefront in phase 4; an agent never answers for the customer.",
  },
  {
    operation: 'POST /api/v1/orders/{order_id}/items/{item_id}/accept-for-customer',
    reason:
      "A person's \"Accept for the customer\" on a storefront order (#5283, spec 2026-11-02 §6.1): the shop's signed-in staff say why the customer did not accept themselves. The lifecycle refuses any actor but a browser (`customer_accepts`), so an agent never accepts for the customer.",
  },
  {
    operation: "POST /api/v1/orders/{order_id}/attachments/{attachment_id}/to-model",
    reason: "A person's choice in the Revisions panel (#5280, spec 2026-11-02 §4.6); add_model_media adds the agent's own photos.",
  },
  {
    operation: "GET /api/v1/model-facets",
    reason: "The Models page's filter counts beside a page of the list (#2290); list_models takes the same search and filters and says how many they select.",
  },
  {
    operation: "GET /api/v1/auth/delegated",
    reason: "A delegation link's sign-in (#4975, spec 2026-11-01 §7.4): opened by the browser the agent drives, the link browser_sign_in_link mints; never a call.",
  },
  {
    operation: "GET /api/v1/auth/access-tokens",
    reason: "A person's access tokens (#4975, spec 2026-11-01 §7.5): only the person who mints them lists, mints or revokes them; never an agent.",
  },
  {
    operation: "POST /api/v1/auth/access-tokens",
    reason: "A person's access tokens (#4975, spec 2026-11-01 §7.5): only the person who mints them lists, mints or revokes them; never an agent.",
  },
  {
    operation: "DELETE /api/v1/auth/access-tokens/{token_id}",
    reason: "A person's access tokens (#4975, spec 2026-11-01 §7.5): only the person who mints them lists, mints or revokes them; never an agent.",
  },
  {
    operation: "GET /api/v1/auth/session",
    reason: "The page's first read: whether this browser is signed in (#4975, spec 2026-11-01 §5.1). The agent acts for its turn's owner, not a browser.",
  },
  {
    operation: "GET /api/v1/auth/login",
    reason: "A person's own sign-in through the identity provider (#4975, spec 2026-11-01 §5.1); a browser navigation, never an agent's call.",
  },
  {
    operation: "GET /api/v1/auth/callback",
    reason: "A person's own sign-in through the identity provider (#4975, spec 2026-11-01 §5.1); a browser navigation, never an agent's call.",
  },
  {
    operation: "GET /api/v1/auth/break-glass",
    reason: "Break-glass sign-in (#4975, spec 2026-11-01 §9.3): a one-time link minted in the pod and opened by a person; never an agent's call.",
  },
  {
    operation: "POST /api/v1/auth/logout",
    reason: "A person's own signed-in sessions (#4975, spec 2026-11-01 §5.2); the agent has no session of its own and must not sign a person out.",
  },
  {
    operation: "GET /api/v1/auth/sessions",
    reason: "A person's own signed-in sessions (#4975, spec 2026-11-01 §5.2); the agent has no session of its own and must not sign a person out.",
  },
  {
    operation: "DELETE /api/v1/auth/sessions/{session_id}",
    reason: "A person's own signed-in sessions (#4975, spec 2026-11-01 §5.2); the agent has no session of its own and must not sign a person out.",
  },
  {
    operation: "POST /api/v1/auth/sessions/revoke-all",
    reason: "A person's own signed-in sessions (#4975, spec 2026-11-01 §5.2); the agent has no session of its own and must not sign a person out.",
  },
  {
    operation: "GET /api/v1/auth/config",
    reason: "The login's configuration (#4975, spec 2026-11-01 §9.2): who may sign in to ScadBuddy is the owner's to set, never an agent's.",
  },
  {
    operation: "PUT /api/v1/auth/config",
    reason: "The login's configuration (#4975, spec 2026-11-01 §9.2): who may sign in to ScadBuddy is the owner's to set, never an agent's.",
  },
  {
    operation: "POST /api/v1/auth/config/test",
    reason: "The login's configuration (#4975, spec 2026-11-01 §9.2): who may sign in to ScadBuddy is the owner's to set, never an agent's.",
  },
  {
    operation: "GET /api/v1/auth/service-credentials",
    reason: "The services' credentials (#4975, spec 2026-11-01 §7.2): an agent must never mint, rotate or revoke the credentials it and the workers present.",
  },
  {
    operation: "POST /api/v1/auth/service-credentials/rotate",
    reason: "The services' credentials (#4975, spec 2026-11-01 §7.2): an agent must never mint, rotate or revoke the credentials it and the workers present.",
  },
  {
    operation: "DELETE /api/v1/auth/service-credentials/{credential_id}",
    reason: "The services' credentials (#4975, spec 2026-11-01 §7.2): an agent must never mint, rotate or revoke the credentials it and the workers present.",
  },
  ...([
    'DELETE /api/v1/auth/service-credentials/pods/{pod_uid}',
    'GET /api/v1/auth/service-callers',
    'PUT /api/v1/auth/service-callers/{caller}/suspension',
    'DELETE /api/v1/auth/service-callers/{caller}/suspension',
  ] as const).map((operation) => ({
    operation,
    reason:
      "Revoking a pod's credentials and suspending a caller (#5494, spec 2026-11-05 §6.5): a person's answer to " +
      'a compromised service; an agent must never revoke or suspend the credentials it and the workers present.',
  })),
  {
    operation: 'POST /api/v1/auth/service-token',
    reason:
      "The service-token exchange (#5494, spec 2026-11-05 §6.2): the agent's own credential source " +
      '(`api/serviceCredential.ts` `ExchangeCredential`) calls it with its proof; never a tool.',
  },
  {
    operation: 'POST /api/v1/payments/webhooks/{provider}',
    reason: "A payment provider's call, signed with its own secret (#4957); never an agent's.",
  },
  ...(
    [
      'GET /api/v1/payments/webhook-deliveries',
      'GET /api/v1/payments/webhook-deliveries/{delivery_id}',
      'GET /api/v1/payments/webhook-deliveries/{delivery_id}/body',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      "The kept payment webhook deliveries (#8675): a payer's details, opened with the KEK, for a person to inspect or replay. An agent may read them only when a person sets payment_webhook_readers, and the body is raw bytes, which no tool carries (#2479).",
  })),
  {
    operation: 'POST /api/v1/payments/bank/webhook',
    reason: "Plaid's call for the linked bank account, signed with its own key (#4961); never an agent's.",
  },
  ...(
    [
      'GET /api/v1/payments/providers',
      'PUT /api/v1/payments/providers/{provider}',
      'DELETE /api/v1/payments/providers/{provider}',
      'POST /api/v1/payments/providers/{provider}/default',
    ] as const
  ).map((operation) => ({
    operation,
    reason: "Settings → Payments (#4957): a person connects, disconnects and chooses a provider; its credentials are never an agent's.",
  })),
  {
    operation: 'GET /api/v1/payments/providers/{provider}/webhook',
    reason: 'Settings → Payments (#8676): the webhook address the provider holds, beside the one ScadBuddy expects, for the person who fixes it at the provider.',
  },
  ...(
    [
      'GET /api/v1/storefront/mail',
      'GET /api/v1/storefront/mail/password',
      'PUT /api/v1/storefront/mail/password',
      'DELETE /api/v1/storefront/mail/password',
    ] as const
  ).map((operation) => ({
    operation,
    reason: "Settings → Storefront mail (#5283): a person sets the shop's SMTP password and reads the server's state; the password is sealed and never an agent's.",
  })),
  ...(
    [
      'GET /api/v1/payments/bank',
      'PUT /api/v1/payments/bank/keys',
      'DELETE /api/v1/payments/bank/keys',
      'POST /api/v1/payments/bank/link-token',
      'POST /api/v1/payments/bank/link',
      'DELETE /api/v1/payments/bank/link',
      'POST /api/v1/payments/bank/reconnected',
    ] as const
  ).map((operation) => ({
    operation,
    reason: "Settings → Payments' bank account (#4961): a person links it in Plaid Link in their own browser; the Plaid keys and the link are never an agent's.",
  })),
  ...(
    [
      'GET /api/v1/orders/{order_id}/bank-deposits',
      'POST /api/v1/orders/{order_id}/bank-deposits/{transaction_id}/record',
      'POST /api/v1/orders/{order_id}/bank-deposits/{transaction_id}/dismiss',
    ] as const
  ).map((operation) => ({
    operation,
    reason: "The order page's suggested bank deposits (#4961): a suggestion is never recorded by itself, and only the shop confirms or dismisses one there.",
  })),
  ...(
    [
      'POST /api/v1/orders/{order_id}/payment-requests/{request_id}/cancel',
      'POST /api/v1/orders/{order_id}/payment-requests/{request_id}/link',
    ] as const
  ).map((operation) => ({
    operation,
    reason: "The order page's (#4957): a person cancels a request or retries its link; the agent opens one with order_request_payment.",
  })),
  {
    operation: 'POST /api/v1/orders/{order_id}/messages/{message_id}/mark-sent',
    reason: "Only a person says a message whose outcome is unknown reached the customer (#5660), on the order page.",
  },
  {
    operation: 'GET /api/v1/orders/{order_id}/events',
    reason:
      "The order page's audit line (#4249); order_get carries the status, and the agent's own calls are in " +
      'Activity.',
  },
  ...(['DELETE /api/v1/orders/{order_id}/time-entries/{entry_id}', 'DELETE /api/v1/orders/{order_id}/cost-entries/{entry_id}'] as const).map(
    (operation) => ({
      operation,
      reason:
        "Removing a time or cost entry (#5326) is the order page's: a person corrects the job's cost record, " +
        'on the audit line. The agent records entries with order_time_add and order_cost_add, and reads them in ' +
        'order_costs.',
    }),
  ),
  {
    operation: 'GET /api/v1/activity/facets',
    reason: "The UI's filter bar; activity_list's own filters say the same.",
  },
  {
    operation: 'GET /api/v1/fonts/glyphs',
    reason:
      "The font field's note, as the user types, of characters the chosen font cannot draw (#2358). A render " +
      'already reports the same characters as a missing-glyph warning, which render_model returns to an agent.',
  },
  {
    operation: 'GET /api/v1/print/library/names',
    reason:
      "Settings' Remembered choices labels its library-file rows by name (#2349). An agent reads a file's name " +
      'with the library listing tools.',
  },
  {
    operation: 'GET /api/v1/prints/{archive_id}/timelapse/frames',
    reason:
      "The print page's timelapse stills and probe, read after the detail so it need not wait on Bambuddy's " +
      'ffmpeg (#2360). An agent watches the timelapse itself through get_print_timelapse.',
  },
  {
    operation: 'GET /api/v1/prints/{archive_id}/timelapse/frames/{index}',
    reason:
      "One timelapse still as a JPEG (#2512), the print page's poster and seek strip. An agent watches the " +
      'timelapse itself through get_print_timelapse.',
  },
  {
    operation: 'POST /api/v1/commands/{workflow_id}/updates/{update_id}',
    reason:
      'Follows a command the backend answered 202 `accepting` (#2795, spec 2026-10-13). The command tools ' +
      "(render_model, print_output and every Operation route) follow it themselves through `answeredFollowing`; " +
      'it is not an action of its own.',
  },
  {
    operation: 'GET /api/v1/tasks',
    reason:
      "The questions flows ask (#7364), for the screens that show and answer them; it has no answers. The " +
      'assistant reads what a run waits on with get_flow_run, and answers with answer_flow_question.',
  },
  {
    operation: 'POST /api/v1/workflow-runs/{run_id}/decide',
    reason:
      "A flow's outward calls are approved by the browser user on the Workflows page only (spec §6.6, plan 6 " +
      'Ruling 6); the route refuses an agent-authored request.',
  },
  {
    operation: 'POST /api/v1/workflow-runs/{run_id}/grant/approve',
    reason: 'A run grant is approved by the browser user only (amendment §3.2); the route refuses an agent-authored request.',
  },
  {
    operation: 'POST /api/v1/workflow-runs/{run_id}/grant/decline',
    reason: 'A run grant is approved by the browser user only (amendment §3.2); the route refuses an agent-authored request.',
  },
  {
    operation: 'POST /api/v1/flow-triggers/{trigger_id}/grant/approve',
    reason:
      "A trigger's standing grant is approved by the browser user only (amendment §12.4); the route refuses an " +
      'agent-authored request.',
  },
  {
    operation: 'POST /api/v1/flow-triggers/{trigger_id}/grant/decline',
    reason:
      "A trigger's standing grant is approved by the browser user only (amendment §12.4); the route refuses an " +
      'agent-authored request.',
  },
  {
    operation: 'GET /api/v1/flow-grant-requests',
    reason:
      'The grants waiting for a decision, for the bell and the Activity page\'s "Needs you" (#6399). Only a person ' +
      'decides a grant; the assistant reads a run\'s grant with get_flow_run and a trigger\'s with get_flow_trigger.',
  },
  {
    operation: 'GET /api/v1/workflow-runs/{run_id}/proposals/{call_id}',
    reason:
      "A parent's narrowing beside the call it narrows, for the person to compare before approving it by " +
      'its hash (#2482); browser only, the route refuses an agent-authored request.',
  },
  {
    operation: 'DELETE /api/v1/workflow-runs/{run_id}',
    reason:
      "Forgets a flow run: its payload key, workflow and row (#1057). A person's decision on the Workflows " +
      'page; the route refuses an agent-authored request.',
  },
  {
    operation: 'GET /api/v1/workflow-script/host-functions',
    reason:
      "The flow editor's completion and hover (#2487). An agent has the same host functions in " +
      "register_flow's description, and check_flow_script's problems name a wrong call.",
  },
  {
    operation: 'POST /api/v1/workflow-script/host-functions',
    reason:
      "The flow editor's completion and hover for a flow with inputs (#2651). An agent reads `inputs()` in " +
      "register_flow's description, and check_flow_script types it against the schema it is given.",
  },
  {
    operation: 'GET /api/v1/workflow-runs/{run_id}/images/{name}',
    reason:
      "A flow run's images as the run page's thumbnails (#2477). A flow hands them to a session by " +
      'reference (`flow_image`, as the `images` of `agent` or `ask_session`), so no tool fetches them.',
  },
  {
    operation: 'GET /api/v1/print/library/{file_id}/objects',
    reason:
      "The Arrange dialog's list of a library file's objects, with a count each (#1863). The arrange " +
      'tool names a whole file (`library_file_id`, part omitted), which places every object at its own count.',
  },
  {
    operation: 'GET /api/v1/models/{slug}/ui/{path}',
    reason:
      "Serves a template's own UI module and assets to the browser (#425). An agent reads the `ui` " +
      'declaration from get_model and has no page to mount a module in.',
  },
  {
    operation: 'GET /api/v1/models/{slug}/versions/{commit}/ui/{path}',
    reason: 'The same UI files at a pinned revision, for the browser (#425).',
  },
  {
    operation: 'GET /api/v1/model-records/copy-status',
    reason:
      "The last run of the copy of the templates' files to rows (#7317), at an API start or in a " +
      "housekeeping sweep: an operator's check after a deploy. The copy runs by itself, so an agent has " +
      'nothing to act on; the templates it copied are in the model tools.',
  },
  {
    operation: 'PUT /api/v1/settings',
    reason:
      'The one write path for every stored setting (#322): the Bambuddy URL and API key and the Google Fonts ' +
      'key, which are entered in the Settings UI only and never pass through an agent (spec §8.6, credential ' +
      'leakage), and the runtime settings (render concurrency and timeouts, queue caps, upload and library ' +
      'limits, retention, log level), which decide how the server runs for everyone and are an operator ' +
      'decision made in Settings, and the asset allowlist fetch_asset is held to (#844), which an agent must ' +
      'not widen for itself, and the print watcher (#4699), which reads Bambuddy and the printers by itself, so ' +
      'the route refuses a change of it by anyone but a person (403 `person_only`, `api/settings.py` ' +
      '`PRINT_WATCH`). Reading them all, with their sources, is get_settings.',
  },
  {
    operation: 'DELETE /api/v1/settings/remembered',
    reason:
      "Forget all drops every model's and printer's remembered choices at once; a bulk reset of shared " +
      'preferences, confirmed in the Settings UI only. An agent forgets one entry through its own tool.',
  },
  {
    operation: 'DELETE /api/v1/settings/remembered/projects/{project_id}',
    reason:
      "Forgets the printer and nozzle a project last printed on (#599), Settings housekeeping: the next print " +
      'into that project records it again, so an agent has nothing to gain by clearing it. Reading it is ' +
      'get_remembered_choices.',
  },
  {
    operation: 'POST /api/v1/settings/register-sidebar',
    reason: "One-time setup that edits Bambuddy's own sidebar; an operator action in Settings, not an agent task.",
  },
  {
    operation: 'GET /api/v1/settings/git-remote',
    reason:
      "Settings' view of how far the off-box git remote is behind the model and flow history (#4974): an " +
      'operator concern whose remote and credential are set in Settings only. Each push is automatic, so an ' +
      'agent has nothing to act on; the remote URL itself is in get_settings.',
  },
  {
    operation: 'GET /api/v1/outputs/{output_id}/files/{name}',
    reason: 'binary download; the agent reads `bom` and `files` from GET /outputs/{id}',
  },
  {
    operation: 'POST /api/v1/outputs/{output_id}/backfill',
    reason:
      'Re-renders an output saved before Arrange so Arrange can use it (#902); the History and Print ' +
      'dialogs ask the user first, so the arrange tool names such outputs and leaves the re-render to the user.',
  },
  {
    operation: 'POST /api/v1/models/{slug}/inputs/migrate',
    reason:
      'the host migrates inputs as it opens a preset or output; the agent reads inputs already migrated',
  },
  // #274: template media. An agent reads `media` (ids, captions, order) from the model record;
  // workspace_save (#2329) saves an item's file into the workspace, and add_model_media adds one.
  ...(
    [
      'GET /api/v1/models/{slug}/media/{item_id}/poster',
      'GET /api/v1/models/{slug}/media/{item_id}/thumbnail',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      'Serves an image or video file to the browser; an agent gets the item list from the model record ' +
      'and has no use for the bytes.',
  })),
  ...(
    [
      'PATCH /api/v1/models/{slug}/media/{item_id}',
      'PUT /api/v1/models/{slug}/media/order',
      'PUT /api/v1/models/{slug}/media/cover',
      'DELETE /api/v1/models/{slug}/media/{item_id}',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      "Captioning, reordering, choosing the cover of and removing a template's media happen on the edit page " +
      '(#279, #722); the plan adds no agent tools in the gallery epic (#273, decision 7).',
  })),
  // #185: the source editor's go-to-definition opens the file a definition is in. The
  // model-directory reader is also get_source_file's route (#252), so only the library one stays here.
  // #951: a model README's relative images, for the browser's Markdown view.
  {
    operation: 'GET /api/v1/models/{slug}/images/{path}',
    reason:
      "Serves the image files beside a model to the browser, so a README's relative `![](thumbnail.png)` " +
      'shows (#951). The bytes are only useful to an <img>; an agent reads the README itself through ' +
      'get_source_file and sees the image path in it.',
  },
  {
    operation: 'POST /api/v1/print/filament-profiles/preview',
    reason:
      "The print dialog's preview of a profile against the process preset its choices resolve to (#717). An " +
      'agent reads profiles with get_filament_profiles and applies one through print_output, whose run ' +
      'warns (profile-not-applied) when one cannot apply.',
  },
  ...(
    [
      'GET /api/v1/print/library/{file_id}/thumbnail',
      'GET /api/v1/print/library/{file_id}/plates/{index}/thumbnail',
    ] as const
  ).map((operation) => ({
    operation,
    reason: "Serves Bambuddy's image of a library file to the browser; an agent has no use for the bytes (#313).",
  })),
  ...(
    [
      'GET /api/v1/farm/library/{file_id}/thumbnail',
      'GET /api/v1/farm/archives/{archive_id}/thumbnail',
      'GET /api/v1/farm/library/{file_id}/plates/{plate}/thumbnail',
      'GET /api/v1/farm/archives/{archive_id}/plates/{plate}/thumbnail',
      'GET /api/v1/farm/printers/{printer_id}/cover',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      "Serves Bambuddy's picture of a queue item or a printer's job to the Prints page (#3742); list_print_queue " +
      'and get_printers_now give its URL as `picture`, and an agent has no use for the bytes.',
  })),
  ...(['GET /api/v1/print/models/{slug}/projects', 'PUT /api/v1/print/models/{slug}/project'] as const).map(
    (operation) => ({
      operation,
      reason:
        "The project each model (and preset) was last filed in (#1660), which the Customize page's Project " +
        'picker follows and Generate checks. An agent meets it through browser_generate, which refuses to file ' +
        'elsewhere until it names the project; get_remembered_choices lists them as `model_projects`.',
    }),
  ),
  ...(
    [
      'POST /api/v1/prints/{archive_id}/attachments',
      'PATCH /api/v1/prints/{archive_id}/attachments/{attachment_id}',
      'DELETE /api/v1/prints/{archive_id}/attachments/{attachment_id}',
      'POST /api/v1/prints/{archive_id}/attachments/{attachment_id}/promote',
      'GET /api/v1/prints/{archive_id}/attachments/{attachment_id}/file',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      "A print's own photos and videos of the finished object (#309): taken with the person's camera " +
      'and added on the print detail page, which the agent has no file of; get_print lists them under ' +
      '`media.attachments`. Captioning, removing and promoting them land UI-first with the upload.',
  })),
  ...(
    [
      'GET /api/v1/orders/{order_id}/attachments',
      'GET /api/v1/orders/{order_id}/attachments/{attachment_id}/content',
      'GET /api/v1/orders/{order_id}/attachments/{attachment_id}/thumbnail',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      "An order's files (#4251) as the order page shows them: order_get lists them under `attachments` and " +
      "each item's `delivered_attachment_id`, and the bytes and thumbnails are for the page to draw. The agent " +
      'adds, edits and removes them with order_attach, order_attachment_update and order_attachment_delete (#4722).',
  })),
  {
    operation: 'GET /api/v1/orders/{order_id}/sources/{source_id}/preview',
    reason:
      "A storefront customer's file preview (#6133, spec 2026-11-13 §7): untrusted bytes the intake check made, " +
      "for the order page's \"Customer's models\" panel to draw. The agent reads each file's check and facts " +
      'from order_get (`sources`); it has no use for the bytes.',
  },
  {
    operation: 'GET /api/v1/orders/{order_id}/sources/{source_id}/download',
    reason:
      "A presigned GET of a customer's staged file (#6133, spec 2026-11-13 §11), for a person to download in " +
      'the browser. The agent never opens a customer file: the intake worker checks it, and the import ' +
      '(#6133 PR 5) copies it into the library.',
  },
  {
    operation: 'GET /api/v1/orders/{order_id}/items/{item_id}/quotes/{quote_id}/plates/{plate}/thumbnail',
    reason:
      "A slice quote's plate image from its sliced file (#4673), which the item's print setups draw. The " +
      "agent reads each setup's plates, time, grams and choices from order_get; it has no use for the bytes.",
  },
  {
    operation: 'POST /api/v1/orders/{order_id}/items/{item_id}/render',
    reason:
      "The order page's Slice… renders an item with a design and no output first, so the print dialog has an " +
      "output to open on (#6324). The agent's order_item_quote `slice` needs no dialog: its run renders the " +
      'item itself when it has no matching output.',
  },
  ...(
    [
      'GET /api/v1/print/outputs/{output_id}/preview-slices/{job_id}/toolpath',
      'GET /api/v1/print/library/{file_id}/preview-slices/{job_id}/toolpath',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      "The background slice's toolpath (#2072): binary float32 segments the plate preview draws as its " +
      'Speed, Movement and Layers views. It is for drawing, not reading; get the slice\'s grams, time and ' +
      'filament changes from the print check.',
  })),
  ...(
    [
      'POST /api/v1/print/outputs/{output_id}/preview-slice',
      'POST /api/v1/print/library/{file_id}/preview-slice',
      'GET /api/v1/print/outputs/{output_id}/preview-slices/{job_id}',
      'GET /api/v1/print/library/{file_id}/preview-slices/{job_id}',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      "The print dialog's background reslice (#2169), which shows grams, time and the nozzle plan beside " +
      'the choices while a person changes them. An agent prints through print_output, whose run slices ' +
      'anyway, and reads the plan from the print check.',
  })),
  ...(
    [
      'POST /api/v1/print/batches',
      'GET /api/v1/print/batches',
      'GET /api/v1/print/batches/{batch_id}',
      'PUT /api/v1/print/batches/{batch_id}/step',
      'PUT /api/v1/print/batches/{batch_id}/items/{position}',
      'POST /api/v1/print/batches/{batch_id}/queue',
      'DELETE /api/v1/print/batches/{batch_id}',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      "The Library page's stepped batch-print dialog (#2672), whose state is the step a person is on so a " +
      'reload resumes it. Queue all only starts each file\'s ordinary library run; an agent prints several ' +
      'library files by calling print_output with each library_file_id, which makes the same refusals.',
  })),
  {
    operation: 'POST /api/v1/print/printers/{printer_id}/trays/{ams_id}/{tray_id}/spool',
    reason:
      'Records which ScadBuddy spool is in an untagged tray (#2164, #6262): its tray place first, then, for a ' +
      "spool linked to Bambuddy's, Bambuddy's assignment. Sent only on a person's own answer to the print " +
      "dialog's question; an agent cannot see which spool is physically in the tray.",
  },
  {
    operation: 'GET /api/v1/print/printers/{printer_id}/camera/stream',
    reason:
      "The Prints page's live camera view (#981): an MJPEG stream that never ends, for an <img>. An agent " +
      'reads the camera a frame at a time through get_printer_camera.',
  },
  ...(
    [
      'GET /api/v1/camera/live/{printer_id}/hls/{name}',
      'POST /api/v1/camera/live/{printer_id}/whep',
      'PATCH /api/v1/camera/live/{printer_id}/whep/{session}',
      'DELETE /api/v1/camera/live/{printer_id}/whep/{session}',
    ] as const
  ).map((operation) => ({
    operation,
    reason:
      "The camera dialog's live view (#7330): a WebRTC (WHEP) exchange and an LL-HLS stream that never ends, " +
      "proxied to the live edge for the browser's player. An agent reads the camera a frame at a time through " +
      'get_printer_camera.',
  })),
  {
    operation: 'PUT /api/v1/printers/{printer_id}/lan',
    reason:
      "A printer's LAN access code is a device credential, written only in Settings > Printers, as the Bambuddy " +
      'key and the settings are (#4340 review I1): a tool would put it in the model\'s context, the transcript ' +
      'and any flow script that called it. The agent sends the user there (list_printers, get_printer).',
  },
  {
    operation: 'GET /api/v1/print/printers/{printer_id}/rack-usage',
    reason:
      "Settings' Hotend usage table (#1298). An agent already sees each rack position's prints, " +
      "print time and open picks in the print check's rack options, for the hotends that job could use. " +
      "It also answers each hotend's serial (#2170), which is for the Settings page and stays out of a model's context.",
  },
  {
    operation: 'DELETE /api/v1/printers/{printer_id}/machine-rate/events/{event_id}',
    reason:
      "Deleting a maintenance event (#5774) is a person's correction on the Settings machine-rate page. The spec " +
      "gives the agent no delete tool (2026-11-17-machine-rate-actuals §5): it adds and updates events only.",
  },
  {
    operation: 'POST /api/v1/printers/{printer_id}/machine-rate/import',
    reason:
      "Settings' \"Read from Bambuddy\" button (#5774 PR 3). The spec gives the agent no import tool " +
      '(2026-11-17-machine-rate-actuals §5): machine_rate_get already reads the log after its live task read, ' +
      'and the housekeeping sweep reads it on its Schedule (§3.7).',
  },
  {
    operation: 'DELETE /api/v1/hosted-plugins/{name}',
    reason:
      "Deleting a hosted plugin deletes its versions and its package, so it leaves every feed and the assistant (spec " +
      "2026-11-21 §6.3). The spec gives the assistant no tool for it (§6.2): it is a person's, in Settings → Tools & " +
      'plugins → Hosted plugins.',
  },
  {
    operation: 'POST /api/v1/hosted-plugins/{name}/files/moves',
    reason:
      "A rename in the Hosted plugins editor's file tree. The spec gives the assistant no move tool (2026-11-21 §6.2): " +
      'it writes the new path with hosted_plugin_file_write and deletes the old one with hosted_plugin_file_delete.',
  },
  {
    operation: 'GET /api/v1/hosted-plugins/{name}/versions',
    reason:
      "A hosted plugin's published versions, newest first, for the Versions list in Settings → Tools & plugins → " +
      'Hosted plugins (#6937). The spec gives the assistant no versions tool (2026-11-21 §6.2): an offer always ' +
      "takes the plugin's latest_version (§6.3), which the plugin's own read answers.",
  },
]

/**
 * Tools whose backend routes are in open PRs, so they are not in
 * backend/openapi.json on main yet. Listed so the gap is visible. An entry
 * must not outlive its route landing: test/coverage.test.ts fails as soon as
 * one of these operations appears in the spec, until it gets its tool (or a
 * NOT_A_TOOL entry) and leaves this list.
 */
export const PENDING_ROUTES: readonly { operation: string; pr: number; tool: string; reason: string }[] = [
  // Empty: #320's and #324's routes have merged and have their tools.
]

const CAPABILITIES_READ =
  "Settings → Tools & plugins' view for the user; an agent learns its own tools from the tool list it is offered"
const CAPABILITIES_WRITE =
  "A settings write the user makes from the UI in Settings → Tools & plugins; the page's own assistant reaches it only through the browser bridge (#4208)"

/**
 * The agent service's own routes that an agent needs a tool for (spec 2026-10-01 §6.6,
 * plan 5b Task 10): each names its tool, or gives the reason it has none.
 * test/coverage.test.ts checks every tool exists and every route is served. Only the
 * pending-input routes are listed so far; the agent's other routes predate the check.
 */
export const AGENT_ROUTES: readonly { route: string; tool?: string; reason?: string }[] = [
  { route: 'GET /api/v1/ai/pending-input', tool: 'pending_input_list' },
  { route: 'GET /api/v1/ai/sessions/{id}/pending-input', tool: 'sessions_pending_input' },
  {
    route: 'GET /api/v1/ai/pending-input/changes',
    reason:
      "The badge's wake-up (#815): an event stream that says only that pending_input_list may have changed, " +
      'for a browser tab to re-read; an agent reads pending_input_list itself.',
  },
  {
    route: 'POST /api/v1/ai/pending-input/{request_id}',
    reason:
      'Browser-only for `answer` kinds (only the user answers a question); an `approval` is decided through ' +
      'sessions_approve / sessions_deny, which take every approval id, durable ones included.',
  },
  {
    route: 'GET /api/v1/ai/flow-runs/{id}/queue',
    reason:
      "A flow run's queue is the person's (spec 2026-10-11 §4.2): no grant decides it. The starter session " +
      'is sent the calls waiting for it in an escalation turn and answers with escalation_respond.',
  },
  {
    route: 'POST /api/v1/ai/filament/invoice-import',
    reason:
      "The invoice page's Import button (#6267): it starts the import session, with the invoice's file attached to its first " +
      'message. An assistant that is already in a session reads and edits invoices with the filament_invoice_* tools.',
  },
  // Web Push (#815 §3, routes/push.ts).
  ...['GET /api/v1/ai/push/key', 'PUT /api/v1/ai/push/subscription', 'DELETE /api/v1/ai/push/subscription'].map((route) => ({
    route,
    reason:
      "A browser's own push subscription, made by the page once the person grants notifications from a click; " +
      'an agent reaches the person through request_user_attention, which the push announces.',
  })),
  ...['GET /api/v1/ai/settings/push-services', 'PUT /api/v1/ai/settings/push-services'].map((route) => ({
    route,
    reason:
      'Which push services the agent may POST to, a person\'s setting in Settings → Assistant → Notifications; ' +
      'an agent must not widen where the service sends requests.',
  })),
  // Notification channels (#815 §3, routes/notifyChannels.ts).
  ...[
    'GET /api/v1/ai/notify/channels',
    'POST /api/v1/ai/notify/channels',
    'PUT /api/v1/ai/notify/channels/{id}',
    'DELETE /api/v1/ai/notify/channels/{id}',
    'POST /api/v1/ai/notify/channels/{id}/test',
  ].map((route) => ({
    route,
    reason:
      "Where the assistant's notifications go (ntfy, Home Assistant), set by the person in Settings → Assistant → " +
      "Notifications; an agent must not choose where the service sends, or read the channels' tokens.",
  })),
  // Settings → Tools & plugins (#2171).
  ...['GET /api/v1/ai/capabilities', 'GET /api/v1/ai/capabilities/{source}', 'GET /api/v1/ai/capabilities/{source}/items/{item}'].map(
    (route) => ({ route, reason: CAPABILITIES_READ }),
  ),
  ...[
    'PUT /api/v1/ai/capabilities/{source}',
    'PUT /api/v1/ai/capabilities/{source}/items/{item}',
    'DELETE /api/v1/ai/capabilities/{source}/items/{item}',
    // A ScadBuddy tool's loading (#838).
    'PUT /api/v1/ai/capabilities/{source}/items/{item}/loading',
    'DELETE /api/v1/ai/capabilities/{source}/items/{item}/loading',
  ].map((route) => ({ route, reason: CAPABILITIES_WRITE })),
  // The marketplace feed (#6933, routes/pluginFeeds.ts).
  ...[
    'GET /api/v1/ai/plugin-feeds/{feed}/marketplace.json',
    'GET /api/v1/ai/plugin-feeds/{feed}/plugins/{name}/versions/{version}/{file}',
    'GET /api/v1/ai/plugin-feeds/{feed}/plugins/{name}/archives/{file}',
  ].map(
    (route) => ({
      route,
      reason:
        'A Claude Code marketplace feed for sessions outside ScadBuddy, fetched by `/plugin marketplace add` and ' +
        '`/plugin install` on the /mcp auth; an assistant reads packages with the plugin package routes, not a catalog.',
    }),
  ),
  {
    route: 'GET /api/v1/ai/plugin-feeds/{feed}',
    reason: "Settings → MCP access' view of the feed and its setup snippet, for the person to copy into Claude Code.",
  },
  ...['PUT /api/v1/ai/plugin-feeds/{feed}/packages/{name}', 'DELETE /api/v1/ai/plugin-feeds/{feed}/packages/{name}'].map((route) => ({
    route,
    reason:
      "Settings → MCP access' choice of which packages the feed lists to every outside client (#6936): a settings write from the " +
      'ScadBuddy UI only, as installing and approving a package are.',
  })),
  {
    route: 'POST /api/v1/ai/capabilities/{source}/refresh',
    reason: "Connects to the plugin with its stored secret to list its tools for the Settings page, at the user's click in the UI",
  },
]
