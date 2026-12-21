# Orders, quotes, pricing and job cost

## What it does

Customers with contacts and addresses; orders of line items, each pinning one template
commit and its inputs; quotes priced by hand, from a past print's archive, from a slice, or from the storefront's cached slice price (`backend/scadbuddy/orders/models.py:75`)
(each plate's grams and time at the price book's filaments and rates); a rough estimate
from a render's volume; payment requests, deposits and the balance; printing an item;
fulfilment, shipping and closing, with an audit line per order. The real cost and margin
of each order, a profit report, the parts each item uses (inventory items, see
[inventory.md](inventory.md)) and per-printer machine rates.
See README "Features" and the [orders spec](../superpowers/specs/2026-10-18-orders-design.md).

## How it works

Orders live in the API process. Every transition runs under the order's row lock in
`Lifecycle`. Slow steps (render an item, slice-quote it, print it, add an attachment) are
operation kinds on the `library` queue; printing an item starts a `PrintRun` on the print
worker and follows it from the event bus. The sequence is in
[workflows.md "Orders"](../architecture/workflows.md#orders).

| Step | Route | Core |
|---|---|---|
| Create order | `POST /api/v1/orders` (`backend/scadbuddy/api/orders.py:815`) | `Lifecycle.create_order` (`backend/scadbuddy/orders/lifecycle.py:859`) |
| Add item | `api/orders.py:1761` | `add_item` (`lifecycle.py:3616`) |
| Rough estimate | `GET /orders/estimate` (`api/orders.py:1075`) | `backend/scadbuddy/orders/estimate.py:150` |
| Slice quote | `POST /orders/{id}/items/{item}/quote` (`api/orders.py:2665`) | `quote_run` (`backend/scadbuddy/orders/quote.py:967`) |
| Accept quote, order | `api/orders.py:2821`, `:1431` | `accept_quote` (`lifecycle.py:4535`), `accept_order` (`:2826`) |
| Payment | `backend/scadbuddy/api/order_payments.py:68`, webhook `backend/scadbuddy/api/payment_webhooks.py:58` | `Payments.handle_webhook` (`backend/scadbuddy/payments/service.py:584`) |
| Print item | `POST /orders/{id}/items/{item}/print` (`api/orders.py:2882`) | `print_item` (`backend/scadbuddy/orders/printing.py:696`) |
| Fulfil, ship | `api/orders.py:3225`, `:3286` | `fulfil_items` (`lifecycle.py:5013`), `add_shipment` (`:5830`) |

A shipment's tracking number links to the carrier's tracking page when ScadBuddy knows the
carrier, by its name or by the number's form (#9411, `backend/scadbuddy/orders/tracking.py`
`CARRIERS`). The API answers the page as the shipment's `tracking_url`, and the order page,
the customer's order page and the "shipped" mail show it.

Pricing (`backend/scadbuddy/orders/pricing.py:104-172`): one filament line per slot
(grams × cost per kg), machine time at the printer's rate, setup per plate, labour per
item, markup, optional rounding, × quantity. The machine rate formula is in
`backend/scadbuddy/orders/machine_rate.py:1-21`. A built-in `order-fulfilment` flow can
print, wait and notify the customer (`backend/scadbuddy/orders/builtin_flow.py:46`).

The cost per kg comes from the price book. ScadBuddy updates the price book when a
spool, a spool type or a price setting changes. Each spool gives its own cost when it is
above 0, else its type's default price, else the global default. `price_book_spool_cost`
selects `average` or `newest`. A new cost less than 0.01 per kg from the book's keeps the
book's, so a change of less than a cent per kg (rounding, or a print from spools of one price) does not reprice a colour. A cost set by hand stays
until you click **Use spools' cost** on its row. The details are in
[spools-and-filament.md](spools-and-filament.md#the-price-book-follows-the-spools).

A filament line of a quote carries its price-book row, its grams and the cost per kg it was
priced at as fields (`filament_id`, `grams`, `cost_per_kg` on `QuoteLine`,
`backend/scadbuddy/orders/models.py`), not only in its label. An accepted quote keeps its
lines and price when the book moves later (`backend/tests/orders/test_quote.py`
`test_an_accepted_quote_keeps_its_price_after_the_book_moves`).

Storefront prices: a storefront variant's slice is keyed by what the slicer gets (the file's
sha256, the subject's kind, each slot's material, colour and preset, the shop slice profile,
the dialog's choices and the remembered setup: `orders/storefront/slice_price.py`
`price_key`). The key holds no cost, policy, currency or machine rate. A read prices the
stored plates with the price book and the live machine rate as they stand then
(`slice_price.py` `priced`), so a book change gives a new price at once, with no new slice
(`backend/tests/api/test_storefront_instant_price.py`
`test_the_price_follows_the_book_with_no_new_slice`). While the printer's status cannot be
read, the instant read answers the variant's last slice priced at today's book, marked
`last` (`test_with_the_printer_unread_the_instant_price_is_the_last_one_at_the_book`).

Attempt media: with Bambuddy linked, an attempt that names an archive gets the archive's
latest finish photo and its timelapse as attachments with no click. The `AttemptMedia`
workflow imports them (`backend/scadbuddy/workflows/attempt_media.py`, `orders/archives.py`
`mirror_attempt`). Four starters start it: a hand attempt, a heard print outcome, a read
of the attempt's archives and the housekeeping sweep `housekeeping_import_attempt_media`. A medium larger than the upload limit is recorded in
`order_attempt_media_refusals`, and no import tries it again until the limit is higher.
A medium an archive does not offer an hour after it completed (a printer with timelapse
off) is recorded in `order_attempt_media_not_offered`, and the sweep leaves it out (#7453).
The order page's row shows what is attached, says to attach a refused medium by hand, and
offers a copy only for what is still missing ([orders spec §8.2](../superpowers/specs/2026-10-18-orders-design.md#82-archives)).

### Print and update the quote (#9090)

An accepted item's Print dialog compares its setup with the accepted quote's. When they
differ, Print would be refused `requote_needed`, so the dialog offers **Print and update the
quote…** in its place (`frontend/src/components/PrintPicker.tsx` `runRequoteQuote`). The
first press records a slice quote of the dialog's setup, as "Quote again with these
settings" does (#9091). That quote request is the dialog's background slice request, so the
quote takes the slice the dialog already made (`backend/scadbuddy/bambuddy/preview.py`).
The dialog then shows the accepted quote's grams, time and price beside the new quote's
(`frontend/src/components/orders/RequoteConfirm.tsx`), and the price policy. The second
press prints from the new quote: `POST /orders/{id}/items/{item}/quotes/{quote}/print`
(`api/orders.py` `print_requoted_item`) runs the operation `order_item_print`. Its check
(`orders/operations.py` `item_print_check`) checks the quote as its accept would
(`Lifecycle.check_settings_requote`) and checks the print against that quote
(`printing.py` `print_check` `quote_id`). Its run accepts the quote with the policy
(`Lifecycle.accept_requote_to_print`, which does nothing when the quote is accepted
already), then prints the quote's own slice. A print refused after the accept leaves the
new quote accepted. The agent's `order_item_print` takes the same step with `quote_id` and
`price_policy`.

The price policy is the stored setting `order_requote_price` (Settings › Shop › Orders), and
the dialog lets the person pick the other one for this print:

- `absorb` (the default): the item keeps the customer's agreed price. The new quote becomes
  the accepted quote with the agreed quote's unit price and total, its own cost, and
  `absorbed_minor`, what its slice priced over the agreed total (`store.py`
  `price_requote`). Job cost and profit use the new cost. Its lines stay the slice's, so
  they add up to the quoted price, not to the total; the quote view says so beside them.
- `update_charge`: the new quote's own price is the item's charge. The customer is not
  told: the dialog says so and links to the order page's customer card, where the shop
  sends the order link or a mail.

Either way the accept records `quote.requote_priced` with the agreed, quoted and charged
totals (`Lifecycle._price_requote`). The quote accept route takes `price_policy` too, and a
settings re-quote accepted with none takes the stored setting; a policy on any other quote
is refused `price_not_requote`. Below the thin-margin threshold (`orders_thin_margin_percent`),
or below cost, the dialog warns, as the quote warnings do, and does not block. An item in
production (an earlier attempt failed) takes the same path, a library file item included.
The check before the 202 refuses `print_in_flight` while a print of the item is in flight
(`Lifecycle.check_settings_requote`).

### Duplicate customers (#8701)

A storefront order sent without an account makes a new customer, whatever its email
(`Lifecycle.submit_order`): a typed email proves nothing, so it never links or changes an
existing customer. The same person can then be two customers. A customer's page lists
"Possible duplicates", the customers not archived that share an email contact with it
(`frontend/src/components/orders/CustomerDuplicates.tsx`), and "Merge into this customer"
asks, then moves the other customer's orders, contacts, addresses and storefront accounts to
this one and archives it with `customers.merged_into`. Core serves both routes (area
`customer-merge`, `tools/go/core/internal/customers`; its package comment has the locks);
where core does not serve the area, the page shows no list. A merged customer's page links
the customer it went into. The merged customer's entity properties, files and links stay
on it.

## Parts and job cost

An attempt's filament cost comes first from the spools that printed it (#9301). The order
page, the orders list's margins, the profit report and the unit-cost history ask Go
(`inventory.Cost`, one use query per spool and grams of each attempt's LAN run, at the
short deadline `COST_READ_SCHEDULE_TO_CLOSE` in `backend/scadbuddy/inventory/core_client.py`).
The order page and the history make one call. The profit report makes one call a batch,
and the list's `margin_state` scan one call a page. After Go is out of reach the read makes
no more calls: it waits on Go at most once. After Go refuses a call's queries, it asks each
attempt alone. Only orders in the shop's currency
are asked for. An attempt qualifies when every ledger use of its run has ended and the
uses' grams are its `actual_grams`; a use of 0 g costs nothing and is not asked for. Its
`filament_basis` is then `spools`. Else the quote's price per gram prices its grams
(`quote`), else the price book (`book`). Go out of reach falls back and marks the filament
estimated; the read does not fail. A print through Bambuddy's queue books no ledger use,
so it takes the fallback. The rule is in `backend/scadbuddy/orders/costs.py`, "Prints".

Since #7067 a part is an inventory item (kind `hardware` for every migrated part), not a
`parts` row (`backend/scadbuddy/migrations/20261124T0918Z_parts_to_items.sql:1-10`). An order
item's parts are rows of `order_item_parts` by `item_id`. A model's rule copies them to a new
item (`Lifecycle.add_item`). When an item becomes `fulfilled`, scadbuddy-core's `inventory.Take`
takes each part from its lots FIFO; `unfulfil_item` gives each use back at its own cost
(`inventory.GiveBack`). Both run in the `FulfilOrderItem` workflow
(`backend/scadbuddy/workflows/order_stock.py`, #6949 K1 Task 16).

Job cost has a `parts` part, `Margin.parts_minor`, which `ItemCost` inherits (`backend/scadbuddy/orders/costs.py:183`).
It is read from `stock_moves`, not from cost entries: the migration deleted the `part:` cost
entries that the moves replace (Ruling 3). A `use` of unknown cost that nothing returned
makes the figure unknown (R-P2-19). The profit report reads the same figure (R-P2-31). The
quote estimate prices parts at what a FIFO take would cost now and returns `parts_unknown`
(R-P2-29). More in [inventory.md](inventory.md).

## Code

- UI: `frontend/src/pages/OrdersPage.tsx`, `OrderPage.tsx`, `ProfitPage.tsx`,
  `CustomersPage.tsx`; `frontend/src/components/orders/`. Parts and the model part rules are in
  the Inventory area, `frontend/src/pages/inventory/` (#7067); `/orders/parts` redirects to
  `/inventory?kind=hardware`, the parts' kind (`PARTS_KIND`, `frontend/src/lib/inventoryLinks.ts`;
  `frontend/src/App.tsx:158`).
- Routes: `backend/scadbuddy/api/orders.py:187`, `order_payments.py`, `order_attachments.py`,
  `order_messages.py`, `order_purchases.py`, `order_sources.py`, `order_bank_deposits.py`,
  `customers.py`, `parts.py`, `machine_rates.py`.
- Core: `backend/scadbuddy/orders/` (`lifecycle.py:627`, `quote.py`, `pricing.py`,
  `costs.py:731`, `operations.py:1140-1214`, `integrations.py` — the only seam to Bambuddy).
- Agent tools: `agent/src/tools/orders.ts` (68 tools); customer messages through a bound
  plugin, `agent/src/orders/messaging.ts`.

## Data

- Tables: `customers`, `customer_contacts`, `customer_addresses`, `orders`, `order_items`,
  `order_item_quotes`, `order_item_revisions`, `order_item_fulfilments`,
  `order_attempt_media_refusals` (an attempt's media the import refused as too large),
  `order_attempt_media_not_offered` (an attempt's media its archives did not offer an hour
  after they completed; the sweep skips them),
  `order_shipments`,
  `order_events`, `order_payments`, `order_charges`, `entity_attachments` (an order's files, the rows with an `order_id`), `order_messages`,
  `order_time_entries`, `order_cost_entries`, `order_item_parts` and `model_part_rules` (by `item_id` since #7067; the parts are `items` and their stock `stock_lots` and `stock_moves`, see [inventory.md](inventory.md)), `filaments` (the price book),
  `printer_cost_profiles`, `payment_*`, `bank_*`.
- Blob keys: `quote-<sha256>`, `attachment-<sha256>`.
- Settings: `orders_currency`, `pricing_*`, `orders_tax_percent`, `rough_estimate_factor`,
  `orders_deposit_policy` (`backend/scadbuddy/core/settings.py:235-324`), `order_requote_price`
  (a settings re-quote's price policy, `core/settings.py` `order_requote_price`).

## Tests

- Backend: `backend/tests/orders/` (pricing, quote, lifecycle, printing, costs, deposits),
  `backend/tests/api/test_orders*.py`, `test_order_*.py`, `test_price_book*.py`,
  `backend/tests/payments/`, `backend/tests/flows/test_order_fulfilment_flow.py`.
- e2e: `frontend/e2e/orders.spec.ts`.

## Limits and known issues

- An item's spools are filled from ScadBuddy's own spools; while Bambuddy is linked, its
  tray assignments only place spools no registry printer reports
  (`backend/scadbuddy/orders/spools.py:215-221`).
- Machine-rate actuals come from logged maintenance events and part replacements
  (`backend/scadbuddy/orders/machine_rate.py:22-28`); a row prices by its actual only once
  it has enough of them.
