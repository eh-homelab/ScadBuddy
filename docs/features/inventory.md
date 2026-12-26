# Inventory

## What it does

The **Inventory** section holds everything the shop keeps. Filament spools stay on the
Filament section's pages until K5 (#9006, R-K3-6). It covers:

- item kinds, a tree of what things are (build plate, AMS part, hardware and more);
- items, the catalogue entries, with key-value properties, files and links (#7026);
- supplier offers for an item, each with a history of pack prices;
- purchasing for every kind of good, filament included: suppliers, invoices and their lines,
  the confirm that receives their stock, amends, line links and one shopping list (#9006, K3);
- stock in lots (counted) or in units (one by one), changed only by moves;
- a job's parts: an order item takes its parts from the lots when it is fulfilled, and job
  cost reads what they cost.

This is phase 2 of the inventory and purchasing design (#7067, epic #6949). Phase K1 (#6949)
moved its base model into Go: the kinds, items, lots, units and moves. The K1 design is
[the kinds and handlers spec](../superpowers/specs/2026-11-25-inventory-kinds-and-handlers-design.md).
Its plan rulings are cited as R-K1-n. The phase 2 design is
[the inventory spec](../superpowers/specs/2026-11-21-inventory-and-purchasing-design.md)
(§6.4 to §6.6 and §9). The plan is
the phase 2 plan, `docs/superpowers/plans/2026-11-23-inventory-phase-2-item-core.md`
(on the `docs/7067-inventory-core-plan` branch). The plan's rulings are cited as R-P2-n (the controller) and "Ruling n" (the owner).

## How it works

Since K1, scadbuddy-core (Go) writes the kinds, items, lots, units and moves
(`tools/go/core/internal/inventory`, area `inventory`). The Python API is a forwarder. It reads
over core's CRUD routes (`SCADBUDDY_CORE_CRUD_URL`; unset, a read is 503
`inventory_unavailable`) and writes by starting a Temporal standalone activity on the queue
`inventory`. Since K3 (#9006) Go also owns the suppliers, offers, price points and invoices;
Python keeps the reads that job cost needs (`stock.py`). The routes are `backend/scadbuddy/api/inventory.py`
and `inventory_stock.py`. The code is `backend/scadbuddy/inventory/`, registered as
`InventoryComponent` (`backend/scadbuddy/inventory/component.py:26`).

### A write is an activity

Each write is one activity of core's worker, named `inventory.<Name>` (19 names, listed in
`tools/go/core/README.md`, "The inventory worker"). The activity id is
`inventory.<Name>:<scoped key>` (Python `core_client.activity_id`, Go `store.ActivityID`; both
run the vectors in `tools/go/core/internal/inventory/store/testdata/activity_ids.json`). The key
is the request's `Idempotency-Key`. Go keeps it in `crud_requests` under the caller
`inventory`, so an activity that runs twice writes once (R-K1-2). A route waits 15 s for the
activity. If it is not done, the route answers 202 with `OperationAccepted`, and the
frontend follows `GET /api/v1/inventory/operations/{id}` (R-K1-24; the agent tool is
`inventory_operation_get`). The 202's `id` is the scoped key, not the activity id. The
activity writes its `inventory_operations` row only when a worker starts it. With no row,
the read (`store.ReadOperation`) asks Temporal for the activity of that key under each
activity type (`temporalx.Checker.Find`, #9259). An activity that is scheduled or started
reads `running`, and a closed one reads its end, as a stale row does. A key that
Temporal does not know reads 404 `operation_not_found`, as does any key with no row while Temporal is not configured. A key with no row while Temporal is out of reach reads 503 `inventory_unavailable`, because the activity may still run, and the frontend's follow reads it again. A repeat with the same key is never an error. If Temporal
cannot start the activity, the route answers 503 and nothing was written.

An offer write is an activity too (#9006 K3): `inventory.OfferCreate`, `OfferUpdate`,
`OfferArchive`, `OfferRestore` and `PriceAdd`, keyed by the sender's `Idempotency-Key` as every
inventory write is (#8437). The agent's `offer_upsert` and `price_add`
send one key per write of a call, the same on each retry of that call.

Go writes one `inventory_operations` row for each activity in its own transaction. It then
sends `inventory_operation.changed` on `scadbuddy_events`. This is a typed event kind with
no log row (NOTIFY only; `tools/go/core/internal/bus/event.go`,
`backend/scadbuddy/agent_changes/hub.py`). Python's `ActivityIndex.ingest_inventory_operation`
turns it into an `activity` row (R-K1-22). An attempt that fails with an error stays
`running` while Temporal retries it. An error that Temporal does not retry (a bad actor, a
type the retry policy names as non-retryable, or any error on the policy's last attempt)
ends the row `failed` with `inventory_activity_failed`, since no attempt follows to end it
(`tools/go/core/internal/inventory/activities/record.go` `final`, #8256, #8497).

A finished row (`succeeded` or `failed`) stays 8 days after its end. Then the next start of
an activity deletes it (`tools/go/core/internal/inventory/store/operations.go`
`pruneOperations`, #8438). A `running` row is never deleted. The 8 days are longer than the
7 days that `crud_requests` keeps an `inventory` key, so a replay of the key and a read of
its operation still find the row. The `activity` row stays after its source row is gone.

### The class and the steps

A kind answers a **class** with four keys (`tools/go/core/internal/inventory/model/class.go`,
design §3): `nature` (`physical` or `service`), `role` (`consumable` or `durable`), `counting`
(`lot` or `unit`) and `billing` (`term`, `hourly` or `flat`). A child kind may answer a key
its parent left open. It may not change a key its parent set (`class_changed`). A durable
thing is counted by unit (`class_invalid`). An item of a kind whose class is open is refused
(`class_open`). A kind also names at most one special type. The Go catalog has two: `filament_spool` and
`printer`. The handlers of `printer` are `handler_not_built` in K1, so the seeded `printer`
kind keeps `special_type` NULL until K6 (R-K1-7).

A kind, an item and a unit can set `steps`: which handler runs each step (receive, count,
consume, and so on). The registry resolves the steps from the class defaults down to the
unit (`internal/inventory/handlers`, `handlers.yaml`). Go ported each default from phase 2
(R-K1-1). A step whose handler K1 does not build is 409 `handler_not_built`; a step with a
missing required parameter marks the kind or item incomplete (`incomplete_steps`), and
calling it is 409 `step_incomplete` (R-K1-8). The parameter history starts in K1: Go
publishes `handler_config.changed` and a subscriber writes `handler_config_history`
(R-K1-13).

A term service (a warranty, a service plan) has instances (#9006, K3). `POST
/inventory/items/{item_id}/terms` (agent tool `inventory_term_receive`) runs the item's
receive step, `receive.service_term`: it writes one unit in stock from `starts_at` to the
item's `term_months` later, with a `receive` move, and one `covers` relation from the unit to
each `unit:<id>` or `item:<id>` of `covers`. A target of another kind is 422
`relation_target_refused`, and nothing is written. A lots or units call on a term item, and a
terms call on another item, is 409 `wrong_counting`. The term's end and its notices are K2.

The new problem codes replace phase 2's (R-K1-23): `item_not_counted` became
`step_not_applicable`, `wrong_tracking` became `wrong_counting`, and a consume of a durable
is `handler_not_built`. `unit_installed` stays. Since K3 (#9006) Go makes filament items and
their offers, so it answers no `filament_item_refused`; Python answers it only from its stock
reads (`inventory/stock.py` `_item`). A filament item's receive step is `filament.receive`
(`handlers/filament_receive.go`): `receive.units`, then one spool per unit in the same
transaction, of the item's spool type, at its label grams, with `cost_per_kg` the unit's cost
over those grams (`store/spools.go` `CreateSpool`, a port of `filament/spools.py`
`create_on` and its `created` event). `store/spools.go` `AdoptSpool` and
`store/spool_types.go` `CreateSpoolType` are the other spool writes an invoice confirm
makes; `TestTheGoSpoolMatchesThePythonSpool` holds them to the rows Python's confirm wrote
(`store/testdata/confirm_spools.json`).

The public contract only grew (R-K1-6). Kinds and items gain the class keys, `special_type`,
`steps` and `incomplete_steps`. `tracking`, `life_basis`, `life_hours`, `life_months` and
`compatible_with` stay, and Go derives `tracking` and `life_basis` from the class. The model
kinds are found by name under the parent `printer` (R-K1-11).

### Kinds and tracking

An item kind is a row in `item_kinds` (`backend/scadbuddy/migrations/20261124T0323Z_inventory_core.sql:13`).
A kind has a parent, a unit of measure (`uom`), a service-life basis (`none`, `hours` or
`months`), a `saleable` flag and an `attribute_schema`. The schema documents and types the
properties of its items. It never restricts them (spec §6.3a). A child kind inherits its
parent's keys; its own subschema for a key wins (`inventory/kinds.py:1-5`).

Each kind has a `number` from the sequence `item_kinds_number_seq`
(`20261126T0218Z_inventory_class.sql`, step 1a). Its code is `K-<number>`, which
`GET /api/v1/codes/{code}` resolves (`codes/resolve.py` `PREFIXES`). An item has its own
code, `I-<number>` (#7169), which the same route resolves. A unit has the code
`U-<number>` (#8419; `stock_units.number`, from `stock_unit_numbers_seq`), and the route
gives its name (its own, else its item's, then its serial) and marks it archived once it is
retired, scrapped, sold or ended. A spool's unit has no unit code: the unit's read answers the
spool's `S-<number>` as its `code`, and its `U-<number>` resolves to nothing. A lot has no
code. A kind's number is never reused. The kinds that existed before that migration keep their text ids and got numbers
in `created_at`, then `id` order. A kind made without an id, and a model kind that Go makes
for a new `compatible_with` code, get the id `k<number>`. The seeded kinds keep their text
ids. An id of `k` and digits must be `'k' || number` (`item_kinds_made_id_check`), so a person
cannot choose one (`KindInput`, 422; owner, 2026-11-27).

`tracking` says how a kind's items are counted:

| Tracking | Meaning | Stock |
|---|---|---|
| `lot` | counted stock | lots and moves |
| `unit` | one by one | units and moves |
| `filament` | spools with a gram ledger | units, each with its spool (`filament.receive`, #9006 K3); Python's stock reads refuse it (Ruling 9, `FilamentItemRefused`, `inventory/stock.py`) |
| `none` | not counted | none; a receive or a count is 409 `step_not_applicable`, and a use is 409 `handler_not_built` (a service's consume step is `consume.service`, which K1 does not build; phase 2 answered `item_not_counted` to all three) (Ruling 1, spec §6.4) |

The migration seeds the built-in kinds (`20261124T0323Z_inventory_core.sql:189`): filament,
printer, part (with nozzle, hotend, belt, build plate, AMS part and hardware under it),
consumable (with desiccant, packaging and lubricant), equipment (with dry bin and tool),
printed part, assembly, service and spool part. A built-in kind cannot change its tracking, its class or its special type, and neither can a
kind with items (409 `kind_in_use`, Go `store/kinds.go`). A kind with items keeps its
`uom` too (#7536). Kinds are rows, never a list in code (spec §4). A kind archives and
restores; it never deletes. It archives only once its items and child kinds are archived
(409 `kind_in_use`), and it restores only under a live parent (409 `kind_archived`), so no
live kind sits under an archived one (#7464).

An item's property schema is its kind's `attribute_schema`. So `GET` and `PUT
/entity-kinds/item/property-schema` answer 409 `schema_owned_by_item_kind` (R-P2-5, R-P2-6;
`backend/scadbuddy/entities/problems.py:124`).

### Items and properties

An item (`items`) has a kind, a name, a maker, a `compatible_with` list, a low-stock level,
a service life, a `saleable` override (null takes the kind's), a note and an archive time.
The name is unique per kind among unarchived items (index `items_kind_name`). A person's
edit is recorded in `edited_fields`, so an import skips it. The list takes `limit` (1 to
5000, default 1000; R-P2-17) and filters by kind (a kind and its descendants), search text,
low stock, compatible printer (`compatible`), `has_offer` and `cost_unknown`. It pages by
`after`, the last item id read (keyset by lower(name), then id; an id it cannot find is 409
`cursor_stale`), and answers `total`, how many items the filters select with `after` aside,
read in the page's snapshot (#11028, #11035).

An item moves to another kind in place with `POST /inventory/items/{item_id}/kind` (the
activity `inventory.ItemKindChange`, `store/items.go` `ChangeKind`, #9289). It keeps its id,
number, lots, units, moves, offers, invoice links and properties. The new kind must have the
same tracking and uom (422 `kind_counting_differs`), the same special type (422
`kind_special_differs`) and the same nature, role and billing (422 `kind_class_differs`: the
stock handlers are chosen by the class), and the item must meet its schema (422
`missing_required_properties`). Its steps are resolved over the new kind's chain.

An item's attributes are entity properties, files and links (`entities/`): the item, lot and
unit are entity kinds (`entities/registry.py`). `part` is not (R-P2-18).
A unit's change to `sold` is 409 `not_saleable` when its item is not for sale: the item's
`saleable`, else its kind's (`store/stock_steps.go` `SetUnitStatus`, #8222).

### Offers and price points

An offer (`supplier_offers`) is one item at one supplier, with a SKU, a link and a pack size.
A SKU is unique per supplier and item, not per supplier, so one SKU may cover several items,
such as a bundle (D13). The supplier is a `suppliers` row.
Since K3 (#9006) a spool type is an item, and its offers are the filament products of
`/filament/suppliers/{id}/products`. Only filament offers reach Bambuddy (D16).

A price point (`offer_price_points`) is a pack price in any ISO currency (R-7067-11, Ruling 11).
It has a date and a source (`invoice` with its invoice line, or `manual`). A manual point
comes from `inventory.PriceAdd`; an invoice confirm writes an `invoice` point for each line
with an offer (`tools/go/core/internal/inventory/store/confirm.go`). The newest by date, then
by when it was written, then by id, in any currency, is the offer's price
(`tools/go/core/internal/costing/prices.go` `NewestPrices`; #9301); a personal line's point is
never one (see "A personal line"). Its price per unit and per
kg are worked out exactly and rounded once, to four places, half to even (`costing.PerUnit`,
`costing.PerKg`). Python reads the newest points through `inventory.Cost` with `offers`
(`backend/scadbuddy/inventory/pricer.py`): the spool page's suppliers and the price per kg
that the Bambuddy sync pushes as a supplier link's `quoted_price_per_kg`. When Go does not
answer, the spool page lists its suppliers with no prices and `prices_unknown` set, and the
sync pushes the spool's other fields but no supplier list.
A view that shows no prices reads the spool with `prices=false`, which does not ask Go (#11793).

Routes: `POST /inventory/offers`, `PATCH /inventory/offers/{id}`, `POST
.../archive`, `GET/POST /inventory/offers/{id}/prices`, `GET /inventory/items/{id}/offers`
and `GET /inventory/suppliers/{id}/offers` (`api/inventory.py`).
The item page's offer row has "Edit" (#8586): the SKU, link, pack size, pack unit and note,
sent as a `PATCH` of the changed fields only. An emptied link or note is sent as null, which
clears it.

### Purchasing

Since K3 (#9006; plan `docs/superpowers/plans/2026-11-29-inventory-k3-purchasing-go.md`) one
purchasing model serves every kind. Go owns the suppliers, offers, price points, invoices,
invoice lines and line links (`tools/go/core/internal/inventory/store`). Each write is a
Standalone Activity `inventory.<Name>` on the queue `inventory`; each read is a core CRUD
route. `api/inventory_purchasing.py` serves `/api/v1/inventory/suppliers`, `/invoices`,
`/invoice-lines`, `/prices` and an item's price history. `api/filament_purchasing.py` keeps
the `/api/v1/filament/*` contract.

**One line model** (ruling 6 of #7068). Every line has the same fields: `kind` (`stock`,
`expense`, `asset` or `personal`), an `item_id` of any kind or a `proposed_item`, an `offer_id`,
`quantity` (the packs billed), `pack_size` (the offer's, else 1), `received_units` (by
default `quantity × pack_size`), `owed_units` (a back-order, 0 by default), `adopt_ids`,
`colour_code` and `received_at`. No field is for filament only. The price paid stays fixed and
is spread over the units received plus the units owed (ruling 4, #8778): 10 billed and 11
received gives each unit `allocated_cost / 11`, and the line shows one free unit; 3 billed, 1
received and 2 owed gives each unit `allocated_cost / 3`, and the owed units are received
later at that cost (`POST …/invoices/{invoice_id}/lines/{line_id}/receive-owed`). Tax and shipping are spread over the lines by value, at four places, by the largest
remainder (`internal/inventory/money`).

**A personal line** (#9290). A private purchase on a business receipt is a line of kind
`personal`. It counts in the invoice's total, so the invoice still reconciles. It keeps the tax
it is charged (its own line tax, or its share of the receipt-wide tax), and it takes no
shipping: the shipping goes onto the other lines only, or is shared among the lines when every
line is personal (`store/invoice_lines.go` `allocate`). An amend without `respread` whose new
lines are all personal is refused when the invoice has a business line and the amend leaves
shipping that no confirmed line holds (409 `invoice_personal_shipping`, with `shipping`,
`store/amend.go` `spreadNew`); a respread puts that shipping on the business lines. It names no item, offer or proposed
item, adopts nothing and owes nothing (422 `bad_input`). The confirm makes nothing of it: no
stock, no item, no offer and no price point. It takes no links (409 `line_personal`) and has no
candidates. The purchasing metrics leave it out: spend is the invoice's total less its personal
lines' `allocated_cost`, the spend by kind skips it, and the price series skip a price point of
a personal line. Such a point (an expense line marked personal keeps its own) sets no offer's
price: an offer's newest price, its and its item's price history, a supplier's price sheet and
costing's newest price leave it out (`costing.NotPersonal`). A supplier's stats leave it out of `spend`. The receiving matcher and the
invoice import's receive skip it, as they skip an expense line.

A confirmed invoice's expense line becomes personal, and a personal line an expense again,
through `POST /inventory/invoices/{invoice_id}/lines/{line_id}/kind` with `{"kind": "personal"}`
or `{"kind": "expense"}` and an `Idempotency-Key` (`inventory.InvoiceLineKind`,
`store/line_kind.go`). The line keeps its amounts, item and offer, and no other line or stock
changes. A line with links is refused (409 `line_linked`, with `links`), a stock or asset line
too (409 `line_made_stock`, with `kind`), and a draft (409 `invoice_not_confirmed`: a draft's
line kind changes in its lines).

The same route makes a confirmed expense line `stock` or `asset` (#9291). The body names the
line's `item_id`, and may name `adopt_ids` (lots, units or spools that no invoice line has, as a
confirm's adopt) and `received_at` (a date, today when absent; more than a day ahead is 422
`bad_input`). The line then receives or adopts its stock as a confirm of a stock or asset line
does (`store/confirm.go` `Confirmer.stock`): it is the provenance (`invoice_line_id`) of what it
adopts or receives, its `allocated_cost` is their cost basis, and an adopted unit, lot or spool
made by hand takes that cost. No other line's allocation changes and no money moves. A line with
no price point gets its offer and price point as at confirm. A line that already names an item
keeps it (another item is 422 `bad_input`). A line with links is 409 `line_linked`, a stock,
asset or personal line 409 `line_not_expense` (with `kind`), and a draft 409
`invoice_not_confirmed`; an item or a row the confirm would refuse answers the confirm's own
code (`invoice_line_refused`, `step_not_applicable`, `wrong_counting`).

The invoice page offers "Mark as personal" and "Mark as business expense" on such a line, and
"Make it stock…" on an expense line (`MakeStockDialog`: stock or asset, the item, the stock to
adopt from the candidates, or for a filament item the spools on no invoice line that
`SpoolMatchPicker` offers as the confirm does, once the page has read the spools, and the day,
which the server takes as today in UTC when it is left empty). The assistant's `invoice_line_kind_set` makes the same
changes; it is an outward tool, so the person approves each call.

**The invoice's file** (#9283). The page sends an invoice's file straight to the blob store,
as an entity attachment goes. Core's `POST /inventory/invoices/{invoice_id}/file/uploads`
(`{name, size, sha256, media_type}`: a PDF, or a JPEG, PNG or WebP photo) answers a presigned
PUT of a staging object. The page PUTs the bytes and sends a PUT the store did not answer, or
answered with a 5xx, again on the same URL until it expires; after a 4xx refusal, "Try again" asks
for a new upload. `…/file/uploads/{upload_id}/commit` checks the bytes' size and SHA-256, reads
their type from them, and keeps them as the blob `attachment-<sha256>`, in the form the API's
multipart `POST …/invoices/{id}/file` keeps them. It then runs `inventory.InvoiceSetFile` under
a key of the upload's own, so a commit sent again records the file once and gets the first
answer. The draft and its file are one action: the Invoices tab opens the draft only once its
file is stored, and "Try again" sends the same create and the same upload. A draft with no file
says on its page that the file is still to upload, and offers the upload. Where core does not
serve the route (a 404 with no reason), and for another photo type, the page sends the file to
the multipart route.

**Candidates.** `GET /inventory/invoices/{id}/candidates` lists, per line, the items it could
be (by offer SKU, `mpn`, name or colour code) and the stock it could adopt. A special type may
register an adopt matcher: `filament_spool`'s finds spools by material and colour (R-K3-13).

**Confirm** (`inventory.InvoiceConfirm`, `store/confirm.go`). In one transaction, each stock
line makes its proposed item (and its offer at the supplier), then runs its item's `receive`
step: `receive.lot`, `receive.units`, `receive.service_term` or `filament.receive`. A line with
`adopt_ids` costs that stock instead. An expense or asset line receives nothing, and a
personal line makes nothing. Each line
with an offer gets an `invoice` price point. A total more than 0.05 off the lines plus
shipping, or one bad line, refuses the whole confirm; the refusal names the line's position,
and the invoice stays a draft. A second confirm answers the first result and makes nothing.
A good that is not filament is made only at this confirm, which a person runs (ruling 9).
After it, the API starts a profile fetch for each new spool type with a `tdfp_id` (R-K3-15),
except a Bambu Lab type with a Bambu Studio system filament id (see the invoice import below).

**A line that costs 0** (#9301, `store/zero_cost.go`). A gift or a free sample stays 0 on the invoice and on its stock,
so the invoice adds up to what was paid. The confirm body's `zero_cost` gives, for each line
whose `line_total` is 0 and that names or proposes an item, `offer_value_minor`: what one pack of its offer
is worth, which becomes the line's `invoice` price point instead of 0. A spool type's line
also gives `type_cost_per_kg`, which becomes the type's `cost_per_kg` (the type's `filament_id` names the price book row of its
identity, else null, and the price book import prices that row; each unarchived spool of the type that has no cost of its own gets an `edited` event). Without them the
confirm is 409 `zero_cost_line_needs_value`, with `positions` and `type_cost_positions`; an
entry that fits no such line, or two lines of one type with different type costs, is 422
`bad_input` with `positions`. The invoice page's confirm dialog asks for both values up
front, prefilled from the offer's newest price and the type's cost (else the worth over the
pack's label kilograms), and the agent's `invoice_confirm` asks the person. The amend body
takes the same `zero_cost` for each $0 line the amend adds, or that has an offer and whose
`line_total` its respread changes, with the same refusals; the amend dialog asks for the lines its 409 names.

**Amend** (`inventory.InvoiceAmend`, `store/amend.go`; `POST /inventory/invoices/{id}/amend`).
A confirmed invoice takes new lines and its full header again. Without `respread`, the
confirmed lines keep their `allocated_cost`, and only the new tax and shipping go to the new
lines. With `respread`, every line is allocated again, and the answer lists each lot, unit and
spool whose unit cost changed, for "Re-cost past uses". An amend that does not reconcile is
refused. `GET /inventory/invoices/review` lists the confirmed invoices to complete: a header
off its lines by more than the tolerance, or a note that starts `Not filament:`. The
built-in flow `invoice-backfill` amends the invoices on that list
([Back-fill with the flow](#back-fill-with-the-flow)).

**Links** (`inventory.LineLinkSet`, `store/line_links.go`; `PUT
/inventory/invoice-lines/{id}/links`). A line links to any entity, each link with a share of
its cost (equal shares when no link gives one). Only a confirmed expense line writes consumer
rows (ruling 3): a printer, or a unit that is a printer, gets a maintenance event; an order or
an order item gets a material cost entry, a closed order's too, with an `order_events` row. A
link change replaces the row it wrote in the same transaction. A stock or asset line's links
are references only. `GET /inventory/entities/{ref}/invoice-lines` is an entity's "Bought on"
list. The "Bought on" column of an item's lots, and a unit's page, read the invoice of each
line in one request, `GET /inventory/invoice-lines/invoices?ids=…` (#9222). A purchase recorded with an invoice line points at that line's cost entry and writes no
second one.

### Import with the flow

An invoice draft with a PDF has an "Import" button (#8774,
`frontend/src/components/inventory/purchasing/InvoiceFlowImport.tsx`). It starts the built-in
flow `invoice-import` (`backend/scadbuddy/inventory/invoice_import_flow.py`) with a grant of
`invoice_confirm` for this invoice, one call, and of `invoice_receive_owed` for this invoice
(the receive of owed units, #8778). "Import with the assistant" stays beside it as
the fallback. Both are hidden while a flow run or a session holds the import. "Import" is
off while the page holds line or header edits it has not saved yet (`InvoiceFlowImport`
`unsaved`), so the run reads the lines on screen and a late save of the page cannot write
over the lines the run writes.

1. **The claim.** The flow calls `invoice_import_claim`, so no second import runs on the
   draft. A live holder ends the run `import_running`. The claim comes before the read, so
   the draft's `import_run_id` names the run whatever its end, and the invoice page explains
   that end after a reload too (Ruling T10-1).
2. **The read.** The flow calls `invoice_proposal`. Go's route `POST
   /inventory/invoices/{id}/proposal` (`tools/go/core/internal/invoiceproposal`) has the
   intake worker read the PDF's text (`invoice_text_read`, pypdfium2 in the intake sandbox),
   parses it (`tools/go/core/internal/invoiceparse`, one parser for each supplier, chosen by
   the text, not by the draft's supplier) and answers lines that a draft takes. The parse
   checks each line and the totals, and answers `does_not_add_up` on a miss. The route writes
   nothing. A read that does not answer in time is 503 `proposal_pending`, which the flow's
   tool call tries again; the script asks once (`PROPOSAL_TRIES`). So a slow read ends the
   run `assistant` with `proposal_pending` within one tool call: at most a read tool's
   attempts times `_TOOL_TIMEOUT` (`backend/scadbuddy/workflows/flow_tools.py`
   `_call_tool`), a few minutes.
3. **The questions.** The flow asks a person only where a choice exists: a Bambu colour the
   table lacks (its name and hex), a supplier that differs from the draft's, an item that a
   line matches more than once or a part line that matches none (its line kind, item kind
   and name), the stock that a line adopts when it has costed or archived candidates, the pack worth and cost per kg of a line that costs 0,
   and a last confirm task. Uncosted candidates of the line's item are adopted with no
   question, oldest first, and the confirm task lists them. Every question but the colour's
   is asked with `people_only`, so an assistant that the setting `flow_answerers` admits
   cannot answer it: the confirm task is the grant's only gate before `invoice_confirm`.
4. **The writes.** The flow writes the header and the lines with `invoice_upsert`, then
   `invoice_confirm` after the confirm task's yes. The grant admits that one call. The
   header's shipping is the printed shipping plus the tax on shipping, and its tax is the
   printed tax less the tax on shipping, so the tax on shipping is spread with the shipping
   and counted once, and the header's tax is the sum of the lines' taxes (Ruling T4-1).
5. **The end.** The run's `result_value.outcome` is `confirmed`, `left_as_draft`,
   `assistant` (with a `reason`; a scan (`no_text`) and a file no parser reads (`no_parser`) go there; a photo goes to the assistant from the page),
   `import_running` (with the holder's `run_id` for a run or `session_id` for a session; both are null when the holder is a session the caller may not see) or `duplicate`. Its lines
   carry `variant_id` and `refill`, which #8778 uses to join a tag's variant to a line; the
   import itself does not use them.

An order-level discount, a coupon, a gift card or store credit makes the invoice
`unsupported`. The flow needs the intake Deployments and an S3 blob store; with a local
store the proposal is `unread` with the reason `store_not_s3`, and the invoice goes to the assistant. A proposal
that returns a spool type with a Bambu filament id gets the image's presets after the
confirm (the `library` activity `invoice_fila_presets`). So does a new Bambu Lab type with
no id whose material and subtype name a Bambu Studio system filament (`Bambu PLA Basic` is
`GFA00`; `backend/scadbuddy/filament/bambu_system.py`, #10431). The confirm starts no 3DFP
fetch for such a type when the image has a preset of its id for a printer model and nozzle to
fetch for; when it has none, the type keeps its 3DFP fetch (#10634). When that check cannot
read the types, the printers or the image, every new type keeps its fetch; a type that then
gets both keeps the fetch's preset at each printer model and nozzle the fetch wrote, and the
system presets at the rest, whichever ends first (#10658). A Bambu Lab type no
system filament fits gets no system presets and keeps its fetch. The activity's answer
(`FilaPresetsDone.gaps`) and the API's log name each such type with the reason, and the
type's page lists each printer model and nozzle it has no preset for. Any other Bambu Lab type gets them too, from the
housekeeping sweep `housekeeping_offer_system_presets` on both Schedules
(`backend/scadbuddy/filament/system_presets.py`): a type made by hand, a type that was there
before, and a printer of a new model, each within the prune interval. The sweep writes a
printer model and nozzle once per system filament, only where the type has no preset, and
records it in `filament_system_preset_offers` with that filament, so a preset a person sets or
deletes stays as they left it. When a type's material or subtype changes to name another system
filament, the sweep offers that filament's presets: a key the sweep filled and no one changed
since takes the new preset, and an empty key gets it. A key offered before the sweep recorded
the filament (#10641) counts as offered for every filament until the sweep finds it holding the
preset of the type's current filament; it then records that filament, so a later change
replaces that preset too (#10655).

### Back-fill with the flow

The built-in flow `invoice-backfill` (#9868,
`backend/scadbuddy/inventory/invoice_backfill_flow.py`) completes the confirmed invoices that
`invoice_review` lists. It takes no inputs. For each
invoice, in the list's order:

1. **The read.** The flow reads the PDF with `invoice_proposal`. Go's proposal route reads a
   confirmed invoice as it reads a draft, and writes nothing.
2. **The new lines.** Each confirmed line takes one line of the PDF with the same SKU (else
   the same description), the line of its subtotal first (`missing_lines`). The PDF's other
   lines are the new lines. They go after the invoice's last line.
3. **The checks.** The flow skips the invoice, with its reason, when no parser reads the PDF
   (the proposal's `reason`), when the PDF names another supplier (`supplier_mismatch`), when
   it adds no line (`nothing_to_add`), when it is in another currency (`currency_mismatch`),
   or when the confirmed lines and the new lines are off the PDF's subtotal by more than the
   tolerance (`lines_do_not_match`).
4. **The questions.** The flow asks a person what the import asks of the new lines: a colour
   the table lacks, an item that a line matches more than once, a part line that matches no
   item, the stock a line adopts, and the values of a line that costs 0. It reads the
   candidates with `invoice_candidates`' `new_lines`. Then it shows one confirm task with the
   new lines and the full header. Every question but the colour's is for people only.
5. **The amend.** After a yes, the flow calls `invoice_amend` once, with the new lines, the
   full header (the tax on shipping moved into the shipping, as the import's header write
   does) and no `respread`, so the confirmed lines keep their cost. The tool is `outward`
   and the run has no grant, so a person approves each amend too.
6. **The mark.** After an amend, the flow takes `Not filament:` and the spaces after it off
   the start of the invoice's note with `invoice_upsert`, which takes a confirmed invoice's
   note. It reads the note again just before that write, so an edit made while a person
   answered the questions is kept. The rest of the note stays, and a note with nothing left
   becomes null. The review
   then lists the invoice only when its header is still off its lines.

The run's `result_value.invoices` has one entry for each listed invoice: `outcome`
`amended` (with the positions it `added`), `skipped`, `declined` (no on the confirm task),
`denied` (the amend's approval), `refused` (the amend's refusal, such as 409
`invoice_not_reconciled`), `failed`, or `unknown`, with a `reason`. A refused amend, or a
failure of one invoice, ends that invoice's part only. An amend with no answer is not sent
again: the flow reads the invoice, and the outcome is `amended` when the new lines stand at the
positions the amend gave them, each with its SKU (else its description) and its subtotal, else
`unknown`.
When the note's read or write fails, the outcome stays `amended` and the `reason` is
`note_kept:` with the failure's text; the invoice stays on the list, and a later run skips it
with `nothing_to_add`.

### Receive by RFID

A Bambu spool in a box carries a tag. The phone reads each tag through the box (the owner,
2026-12-04, #8778), so nobody opens a spool to count it. "Receive by RFID" is a button of
`InvoiceFlowImport.tsx` beside "Import". It starts the same built-in flow with the input
`receive` (`backend/scadbuddy/inventory/invoice_import_flow.py`; design:
`docs/superpowers/specs/2026-12-05-receive-by-rfid-design.md`) and the run grant described
in "Import with the flow". A draft shows the button when it has a PDF or lines. A confirmed
invoice shows it when a line owes units. The button is hidden while a run of the flow is open
on the invoice.

1. **The phone.** The run lists the person's phones (`device_list`). One callable phone is
   used with no question. Several phones are an enum. With none, the run asks the person to
   open the ScadBuddy app, and lists again.
2. **The scan.** `receive_scan_start` starts one streaming `nfc.read` call on that phone
   (`tools/go/core/README.md` "Receive scans"). The person taps each spool and presses Done.
   The phone sends each read to core. Core answers the phone at once: "Matched: line N",
   "Already read", "Tap it again", "Not a Bambu tag", "Received before" or "Not on this
   invoice". The phone shows the tally ("N of M spools matched") after each read. The page
   shows it again after the run ends ("The end"). The run waits with `receive_scan_get` and
   reads every read once at the end. A tag joins a line by its variant id (`SameVariant`, which
   ignores a zero pad in the colour part). Nothing else of the tag is compared.
3. **The questions.** The run asks a person only where the tags leave a choice. Each question
   is `people_only`. A tag on no line asks which line it belongs to, or to leave it out.
   Tags beyond a line's room ask whether the extra units come free (K3 free units) or are
   left out, the last taps first; in owed mode they are left out with no question. A tag
   whose variant is on a spool's line and on a refill's line asks which it is (at the tap on
   the phone, else a count per variant after the scan, in tap order). A tag bound to a costed
   or archived spool asks whether that spool joins the line. A spool of another item than its
   line's is left out, and the summary names it. A line's room is the units the delivery
   brings: a draft line's `received_units`, else its billed units; an owed line's
   `owed_units`.
4. **The walk.** The run walks the lines the tags did not fill, one at a time: how many came
   and, on a draft, how many are back-ordered. The rest is short. In owed mode, what did not
   come stays owed. When a line is under, it offers "Scan again" first (a run scans at most
   `SCAN_TRIES` times). It does not walk expense lines.
5. **The writes.** On a draft, the run writes the lines once, asks one summary task, and
   calls `invoice_confirm` once. Then it binds each new tag to a spool its line made
   (`filament_spool_bind_tag`; a failed bind is tried once more and listed). On a confirmed
   invoice, the run counts only the reads at or after its first scan began, so a tag of an
   earlier delivery is not received twice. It receives each line's count with
   `invoice_receive_owed`. A line with no unit counted is skipped and the run goes on.

**Owed units.** A back-order is a line's `owed_units`. The confirm costs each unit over the
units received plus the units owed, and receives `received_units` only. Later, `POST
…/invoices/{invoice_id}/lines/{line_id}/receive-owed` (agent tool `invoice_receive_owed`) or the
flow's owed mode receives units at that cost. It refuses more than the line owes (409
`more_than_owed`). The lines editor has a "Units owed" field. An expense line owes none.
The page's "Receive by RFID" does not receive owed units that have no tag, such as a
back-ordered part: the assistant tool `invoice_receive_owed` receives them, with the
person's approval.

**The end.** In a receive run, the run's `result_value` carries `bound`, `unbound`,
`label_spool_ids`, `owed`, `scan` and `counted` (null in draft mode). In owed mode,
`counted` is the run's own `{matched, expected}` over the reads it used. `scan` is core's
tally, which counts every read of the invoice, an earlier delivery's too. The page shows
`counted` when it has it. The outcomes are `confirmed`, `received` and `left_as_draft`, each with an optional `reason`,
and `assistant` (reason `no_item_kind`). The page states these reasons: `nothing_came`,
`not_confirmed`, `no_device`, `scan_stopped`, `scan_held`, `lines_unread`,
`line_not_received` and `no_item_kind`. Core refuses a start while another run's scan is
open on the invoice (409 `scan_held`), so two runs do not share a scan (core test
`TestAnotherRunsStartIsScanHeld`). On a confirmed invoice, the page reads the run that
`import_run_id` names and shows the stored end of a receive with its date. The lines
table, not the stored end, says what is still owed.

**Labels.** The flow prints no label. The end links the spools it made to the Labels page,
which keeps its remembered choices.

**An old app.** An app from before the stream fails the call with `bad_args`. The run then
asks the person to update the app.

**The tools.** The tools are `receive_scan_start` and `receive_scan_get`; `agent/CLAUDE.md`
says how they work.

### The shopping list

Since K3 (#9006, plan Task 12) there is one shopping list for every item
(`/api/v1/inventory/shopping-list`; Go `store/shopping.go`, table `shopping_items`). A row names
an item (and maybe one of its offers) or free text, a quantity in packs and a status
(`pending` or `purchased`). A row keeps its text when its item is renamed or archived. An
item's save sets `shopping_auto_add`. Then a use, a retire or a count that leaves the item at
or under its `low_stock` adds one pending row in the same Go transaction, unless a pending
row of the item is there. It orders nothing. A spool that runs out still adds its type's row
in Python (`filament/shopping.py` `add_for_empty_on`, R-K3-7), and the undo of its archive takes
that row off while it is pending, unless the spool is still empty (`remove_for_undo_on`). `/api/v1/filament/shopping-list`
keeps its contract and shows the free text rows and the rows of filament items only.

### Purchasing metrics and the cost per unit

Since K3 (#9006, plan Task 13) Go reads the purchasing metrics for every item
(`/api/v1/inventory/metrics/purchasing`; Go `store/purchasing_metrics.go`): each item's price
per unit at each supplier, one series per currency and pack unit (with the price per kg for a
filament item), the confirmed invoices' totals per supplier, month and currency, and their
lines' allocated cost per item kind. `/api/v1/inventory/cost-per-unit` works out what a price,
tax and shipping come to per unit of a pack, in the shop's currency; with `uom` `g` it is per
kg. A cost of 10^8 or more is 422 `cost_too_high`. `/api/v1/filament/metrics/purchasing` and
`/api/v1/filament/cost-per-kg` keep their contract over these
(`filament/purchasing_projection.py`).

### Lots, units and moves

A **lot** (`stock_lots`) is a batch of a `lot` item: a received quantity, an `on_hand` that
the moves derive, a unit cost, a cost currency and an origin. `on_hand` may go below zero
(spec §6.6). A **unit** (`stock_units`) is one thing of a `unit` item: a serial, a status
(a row of `stock_unit_statuses`: `in_stock`, `in_service`, `retired`, `scrapped`, `sold`,
`ended`, `returned`, and any an out move kind adds), a cost and a service life.
Install, value over life and printers as units are phase 4 (#7069); the columns exist.

Since #6949 K1 (Task 16) Python writes no stock row. scadbuddy-core (Go) writes every lot,
unit and move, and the orders reach it through Temporal workflows
(`backend/scadbuddy/workflows/order_stock.py`: `FulfilOrderItem` calls `inventory.Take` and
`inventory.GiveBack`, `RecostLot` calls `inventory.Recost`, `MergePrinter` calls
`inventory.Repoint`). `backend/tests/test_no_python_stock_writes.py` keeps it so. The rules
below are phase 2's, which Go ported; the Python names in them (`StockStore`, `take`,
`lock_items`, `count_item`, `_open_lots`) are phase 2's code. It lives now only in
`backend/tests/support/python_stock.py`, the tests' stand-in for Go; `inventory/stock.py`
keeps `estimate_unit_cost` and `PartsMoved`. The line numbers below are in that file unless
they name another.

A **move** (`stock_moves`) is the only thing that changes stock. Its `qty` is signed. Its
kinds are `receive`, `use`, `return`, `adjust`, `produce`, `transfer`, `sell`, `retire`,
`scrap` and `break_down`; phase 2 writes the first four and the unit ones, and a break down
(#9288) writes `break_down`. A move holds a lot or a unit, never
both (`stock_moves_one_holder`).

A lot's or unit's `received_at` is the day it came (#7915). A lot receive and a unit receive
take it (`received_at`, the receive's own time when absent; the forms' "Arrived on"), and
`PATCH …/lots/{id}` and `PATCH …/units/{id}` move it later, with its `receive` move, so the
move list and FIFO read the real date (Go `store.SetReceivedAt`); a unit's spool's `created`
event moves with it (`moveSpoolCreated`, #10948). A date after another of the lot's or unit's
moves, or of the spool's events, is 422 `bad_input`, and so is a `received_at` more than
`store.ReceivedAhead` (a day) after now, at receive and at edit. The item page's lot table ("Edit date") and the unit
page's details form edit it as a day, sent as the start of that day where the person is.

A unit's `printer_id` names the registry printer the unit is (spec 2026-11-21 §6.4), for a
printer kept as a unit. `PATCH …/units/{id}` takes it, and null clears it (Go
`store.SetUnitPrinter`; an unknown printer is 404 `printer_not_found`). A unit put in service
in a printer does not get it: that printer stays on the unit's `use` move's `entity`, so a
nozzle never reads as the printer it is fitted in (#10937). The unit page shows the field only
for a unit of a kind under `printer`, or one that already names a printer.

- **FIFO.** `StockStore.take` takes from the lots in receive order (`stock_lots_fifo`;
  `inventory/stock.py:108` `_fifo`). A move that names a lot takes that lot first. If the lot
  holds less, the rest spills FIFO into the other lots. A named lot with nothing on hand is
  409 `lot_empty` (R-P2-14). A shortfall goes on the newest lot at its cost and sets
  `needs_review`. An item with no lot opens a zero-cost `adjustment` lot of unknown cost
  (`_open_lots`).
- **Snapshots.** A move keeps the unit cost it had when it was written (D14). A later change
  of a lot's cost moves no past move. The `stock_moves_amount` check holds
  `amount_minor = round(qty * unit_cost_minor, 6)` (R-P2-1). Money is in the shop currency
  (`orders_currency`), in minor units, unrounded (`numeric(20,6)`).
- **Reversal.** `give_back` writes one `return` for each `use` of an order item that no
  `return` names yet: the same lot, the same quantity, the use's own cost. Only a return
  names a move it reverses, and each move is reversed once (`reverses_move_id` is unique
  and checked). A second call writes nothing (`python_stock.py:427` `give_back`).
- **Count.** `count_item` zeroes the negative lots first. Then it takes the difference FIFO,
  or adds it to the newest lot. No lot keeps an offsetting negative balance (R-P2-15).
  A lot's own count (`POST /inventory/lots/{id}/adjust`) writes one `adjust` move of the
  difference at that lot's cost, and none when the count matches; the other lots keep their
  stock. The item page's lot row has "Count" for it (#8586), with a note that is required.
- **Re-cost.** `POST /inventory/lots/{id}/recost` ("Re-cost past uses") rewrites the cost
  of every `use`, `return` and `adjust` move of the lot to the lot's cost now. It answers
  each order item whose parts cost changed, with both figures (R-P2-31; `recost_lot`,
  `python_stock.py:305`). It is tier `write` (Ruling 8). The orders layer audits it as
  `item.parts_recosted`.
- **Break down (#9288).** `POST /inventory/lots/{id}/break-down` ("Break a lot down into its
  contents", activity `inventory.BreakDown`) turns a lot of a kit into lots of what it holds.
  The body names each content's `item_id` and `qty`, and optionally a `cost_share` on every
  content; with no share, each content weighs by its quantity, and a share on some contents
  only is 422 `bad_input`. `qty` is the part of the lot to break down
  (the whole lot when omitted). The source leaves stock as one `break_down` move at its own
  cost. Each content gets a new lot of origin `break_down` with a `break_down` move in, at
  its share of that cost, in the source's currency, with the source's receive date. Each unit
  cost has six places; the content of least quantity with a share above 0 takes what the
  others' rounding leaves, so the moves net to zero when that rest over its quantity has at
  most six places. A new
  lot names its source in `source_lot_id` and carries no `invoice_line_id`, so the invoice
  line's stock reads stay on the source lot; a lot read answers the source's line as
  `source_invoice_line_id`. A content that is the source's item, a duplicate, or one counted
  in units is refused 422 `bad_input` or 409 `wrong_counting`, and one whose class is not
  counted 409 `step_not_applicable`; more than the lot holds is 422
  `bad_quantity`, and an empty lot is 409 `lot_empty` (`store/break_down.go`). A unit source
  is not broken down.
- **Kinds of move (#7925).** A move's `kind` is a row of `stock_move_kinds`
  (`GET /inventory/move-kinds`, with every status a unit can take, `stock_unit_statuses`).
  A `system` kind is one the code writes (`receive`, `use`, `return`, `adjust`, `produce`,
  `transfer`, `sell`, `retire`, `scrap`, `break_down`). The others are recorded through the
  move routes, and two are built in: `returned` (out: stock goes back to its supplier; a unit
  takes the status `returned`) and `replaced` (in: a replacement arrives). People add more
  (`POST /inventory/move-kinds`, `PATCH`, `…/archive`, `…/restore`; activities
  `inventory.MoveKindCreate` to `…MoveKindRestore`): an `effect` `in` or `out`, a `tracking`
  (`lot`, `unit` or both), the item kinds it applies to (`kind_ids`, with their
  descendants), the `unit_status` an out kind that tracks units gives a unit (a new status
  is made; any other kind takes none), and
  `fields`, a JSON Schema of a move's `details` in the subset an item kind's
  `attribute_schema` takes. `POST /inventory/lots/{id}/moves` (`inventory.LotMove`) takes
  `qty` of a lot out (all of it when absent) at the lot's cost; `POST
  /inventory/units/{id}/moves` (`inventory.UnitMove`) takes a unit in stock out (-1 at its
  cost) and gives it the kind's status; `POST /inventory/items/{id}/moves`
  (`inventory.ItemMove`) brings a new lot or new units in, of origin `move`. Stock an in move
  replaces (`replaces_lot_id`, `replaces_unit_ids`, the item's own) gives the new stock its
  cost and place, so a like-for-like swap keeps the stock's value; the move names it in
  `replaces_lot_id` or `replaces_unit_id`. Only stock that left with an out move of a
  configured kind is replaced, and only once: the replaced lot or unit is locked `FOR UPDATE`,
  and an in move may replace at most what left the lot and no move has replaced yet (a move a
  reversal names counts for neither). `at` back-dates a move, never before the stock's
  last move. The refusals: 409 `move_kind_system`, `move_kind_archived`, `wrong_effect`,
  `move_kind_not_applicable`, `unit_not_in_stock`, `not_replaceable` (more of the lot than is
  left to replace, a unit whose newest move is not an out move of a configured kind, or a unit
  whose status was changed after it left: another status than the one its move gave it, which
  the move keeps (`stock_moves.unit_status`); for a move that kept none, a built-in status
  other than the one its kind gives),
  `already_replaced` (a unit replaced since it last left); 422 `bad_move_details`, `bad_input` (a
  replacement dated before the unit left)
  (`store/move_kinds.go`).
- **The open lock and the lock order.** Two callers that both find no lot must not both open
  one. Every lot insert (`receive_in`, `_open_lots`) first takes a transaction advisory lock
  on the item (`_open_lock`, `python_stock.py:666`). `lock_items` takes, for each item in
  `item_id` order: the item row `FOR SHARE`, the open lock, then the item's lots `FOR UPDATE`
  in FIFO order. `take` locks the lots in the same order; it relies on its caller's
  `lock_items` for the open lock first. So no receive or count adds a lot
  under a caller that holds `lock_items` (R-P2-32), and a bulk fulfil of several items takes
  no lock out of order (R-P2-28).
- **Bounds.** No input reaches SQL unchecked (R-P2-16). A quantity or an amount past
  `numeric(20,6)` is 422 `bad_quantity` (a fulfil answers 409, an estimate 422; R-P2-30).
  An `each` item takes whole numbers only.

Routes: `GET/POST /inventory/items/{id}/lots`, `GET/PATCH /inventory/lots/{id}`, `POST
.../adjust`, `POST .../recost`, `POST .../break-down`, `POST .../moves`, `POST /inventory/items/{id}/use`, `.../count`, `.../moves`, the same for
units with `POST /inventory/units/{id}/status` and `.../moves`, `GET /inventory/moves`, and the kinds of move under
`/inventory/move-kinds`
(`api/inventory_stock.py`).

### Unknown and foreign costs

A lot's cost is *unknown* when nobody gave one (`cost_unknown`, unit cost 0). A lot received
at a cost in a currency other than the shop's opens with its cost unknown in the shop's
currency, as a part in another currency was uncosted before (R-7067-11). The lot keeps what
the person entered:

- `cost_currency` is the currency the lot was bought in (NULL means the shop's);
- `foreign_unit_cost_minor` is one unit's cost in that currency (R-P2-11, R-P2-12;
  `receive_in`, `python_stock.py:146`). `set_lot_cost` keeps both, for provenance.

The parts migration does the same for a foreign part (R-P2-22). A move of a `cost_unknown`
lot is `cost_unknown`, and so is a foreign lot's take (R-P2-19). A part's unit cost
averages the known lots only, and `cost_unknown` is set when a lot is unknown. The UI shows
"unknown", never 0 (R-P2-35). A person sets the cost on the lot page; that clears the flag
for later moves, and "Re-cost past uses" carries it to the past ones.

### Job cost's `parts` figure

An order item's parts are in `order_item_parts` (now by `item_id`); a model's rule gives
them to a new item (`model_part_rules`). When `accept_fulfilment` or `fulfil_items` makes
an item `fulfilled`, it takes each part from the lots (`parts.used`). `unfulfil_item` gives
each use back at its own cost (`parts.returned`). No cost entry is written (see
[orders-and-quotes.md](orders-and-quotes.md)).

Job cost reads the moves. `PartsMoved` (`inventory/stock.py:186`) is `-sum(amount_minor)`
of the known-cost `use` and `return` moves, and `unknown` is true for a `use` of unknown
cost that no `return` names (R-P2-19). The figure is `Margin.parts_minor` (on `ItemCost` too)
(`backend/scadbuddy/orders/costs.py:183`). Job cost and the profit report share one reader
(R-P2-31). The quote estimate prices parts at what a FIFO take would cost now
(`estimate_unit_cost`, Ruling 10); it returns the cost of the known share and
`parts_unknown` (R-P2-29), and it is 0 and unknown outside the shop currency (R-P2-33).
The filament precedence in job cost (D7) is phase 3.

### Nothing reaches Bambuddy (D16)

Only filament reaches Bambuddy. Inventory code never calls it. One check protects the
suppliers: `bb_sync_plan._suppliers()` keeps a supplier only if Bambuddy has an id for it,
or it has a filament product (archived ones count), a filament invoice (a spool's purchase
source, Decision 14), or an open create intent (`filament/bb_sync_plan.py:1664`; R-P2-8 to
R-P2-10). A supplier made for item offers, or from `parts.supplier`, never reaches
Bambuddy. This is the one change phase 2 makes to the filament sync, because spec §6.5 states
the rule. Phase 2 changes no filament table.

### The `/parts` aliases are gone

The `/parts` row routes (`GET/POST /parts`, `PATCH /parts/{id}`, and its `stock`, `adjust` and
`moves`), the alias class and the agent's stock tool were removed (#6949, K1 5/7,
R-K1-17). The agent tool `part_list` keeps only its `order_id` form. To list every part, use
`inventory_item_list` with `kind=hardware` and with `kind=ams_part`. To receive stock, use
`inventory_lot_receive`. The parts kinds are `hardware` and `ams_part`, and the agent tool
`part_stock_add` is gone. Kept: `GET /orders/{id}/parts`, `PUT /orders/{id}/items/{item}/parts`,
the rule routes `GET`/`PUT /parts/rules/{slug}` and the tool `order_item_parts_set`.

Still to do: drop `parts_retired` and `part_stock_moves_retired` after a prod check (Ruling 6;
the pack data of a part with no supplier stays only there, R-P2-25). The `part_id` reads in
`PartStore` go with them.

### The migrations

`20261124T0323Z_inventory_core.sql` makes the tables below and seeds the kinds.
K1 adds `20261126T0218Z_inventory_class.sql` (the class columns, `item_kinds.number`,
`relation_types`, `relations`, `handler_config_history`, `inventory_operations` and
`inventory_k1_report`), `20261126T0253Z_inventory_service_caller.sql` and
`20261127T0555Z_service_callers_inventory_and_rotator.sql` (the caller `inventory`),
`20261126T0308Z_property_history_events.sql` (the history events; the subscriber is
`tools/go/core/internal/history`) and `20261127T0521Z_order_items_parts_workflow.sql`
(`order_items.parts_workflow_id`).
`20261124T0918Z_parts_to_items.sql` moves the parts (see
[data.md](../architecture/data.md)). It runs in one transaction under `LOCK TABLE ...
IN EXCLUSIVE MODE` (R-P2-20): an old pod fails on its next fulfil after the rename. A part
keeps its id as its item id when that is a uuid. Each part becomes an item of kind
`hardware` (Ruling 2) with an opening lot at its unit cost. Its stock moves become
`stock_moves`. A part with a supplier gets an offer and a price point (Rulings 4 and 5). The
`part:` cost entries that the moves replace are deleted (Ruling 3). A costed use whose cost
entry a person had removed converts at cost 0 (R-P2-21). A `part` entity that names no part
stops the migration (R-P2-24).

## The agent tools

`agent/src/tools/inventory.ts` has the `inventory_*` tools below. Each of their answers but `inventory_operation_get`'s has a `ui_path` beside an id
(`agent/src/tools/inventoryLinks.ts`; the vectors are shared with the frontend in
`test-fixtures/inventory/ui-paths.json`). Their reads are `read`; each of their writes is `write`,
including `inventory_lot_recost` (Ruling 8). None reaches Bambuddy.
`agent/src/tools/purchasing.ts` has the purchasing tools: their reads are `read` and their writes `write`, except `invoice_confirm`, `invoice_amend` and `invoice_receive_owed` (below); the answers of the tools in its `LINKS` carry a `ui_path`.

| Family | Tools |
|---|---|
| Kinds | `inventory_kind_list`, `inventory_kind_upsert` |
| Items | `inventory_item_list`, `inventory_item_get`, `inventory_item_upsert`, `inventory_item_archive`, `inventory_item_change_kind` |
| Suppliers | `supplier_list`, `supplier_upsert`, `supplier_stats` |
| Offers and prices | `offer_list`, `offer_upsert`, `price_list`, `price_add`, `price_delete`, `price_sheet` |
| Invoices | `invoice_list`, `invoice_get`, `invoice_candidates`, `invoice_upsert`, `invoice_confirm`, `invoice_amend`, `invoice_receive_owed`, `invoice_line_links_set`, `invoice_delete`, `invoice_review`, `invoice_proposal`, `invoice_import_claim` |
| Shopping list | `shopping_list`, `shopping_add`, `shopping_update`, `shopping_remove` |
| Purchasing reads | `purchasing_metrics`, `cost_per_unit` |
| Lots | `inventory_lot_receive`, `inventory_lot_update`, `inventory_lot_recost`, `inventory_lot_break_down` |
| Units | `inventory_unit_receive`, `inventory_term_receive`, `inventory_unit_update`, `inventory_unit_status` |
| Moves | `inventory_move_list`, `inventory_move_use`, `inventory_move_count`, `inventory_move_record`, `inventory_move_kind_list`, `inventory_move_kind_upsert` |
| Operations | `inventory_operation_get` (reads a write that answered 202 "still working") |

`invoice_confirm`, `invoice_amend` and `invoice_receive_owed` are `outward`: they make stock and
costs, so a person approves each call. The built-in invoice import flow's grant
(`backend/scadbuddy/api/flows.py` `BUILTIN_GRANT_TOOLS`) admits `invoice_confirm` and
`invoice_receive_owed`. The `purchasing` skill (`plugins/scadbuddy/skills/purchasing/SKILL.md`)
and the invoice import's first message (`agent/src/filament/invoiceImportPrompt.ts`) use these
tools for lines of any kind.

`invoice_proposal` is `read`: it asks Go's proposal route what an invoice's PDF says and writes nothing
([Import with the flow](#import-with-the-flow)). `invoice_import_claim` is `write`: it runs
only inside a flow run, takes the run's id from the call (never from its input) and sets the
draft's `import_run_id` to it. While another run or a live assistant session holds the import,
it writes nothing and answers `import_running` with the holder.

`order_item_parts_set` sets an order item's parts by item.

## The UI

The sidebar entry is **Inventory**. The routes are in `frontend/src/App.tsx:149-151` and
[frontend.md](../architecture/frontend.md); the code is `frontend/src/pages/inventory/`.

- `/inventory` (`InventoryPage`): a kind tree on the left, the items on the right, with
  search, "Low stock only", "Show archived" and a New item form. The model part rules are
  on this page too.
- `/inventory/kinds` (`KindsPage`): the kind tree, with add, edit, archive and restore, and
  an editor for a kind's keys.
- `/inventory/move-kinds` (`MoveKindsPage`, #7925): the kinds of move people record, with add,
  edit, archive and restore. A new kind's id is made from its name (`moveKinds.ts` `idFrom`),
  and its effect is chosen only then. Its item kinds are ticked from the unarchived lot and
  unit kinds, plus an archived one the kind already names, marked "(archived)" so it can be
  unticked. The details a move asks for are edited with the item
  kinds' key table. The kinds ScadBuddy writes are named under the list. The Inventory page
  links it as "Kinds of move".
- Moves of a configured kind (#7925, `MoveForms.tsx`): a lot row's "Record a move" (a lot with
  stock on hand) and a unit page's "Record a move" (a unit in stock) take stock out by an out kind; the Stock section's
  "Bring in" brings a lot or units in by an in kind, for new stock or for the lot or the units
  it replaces (a unit that left stock). Each form offers only the kinds that apply
  (`moveKinds.ts` `kindsFor`: the effect, the tracking and the item kinds) and asks for the
  kind's details with the fields of its `fields` schema (`DefinedFields`). No button shows
  while no kind applies.
- `/inventory/items/:id` (`ItemPage`): the item's details, its Offers (`ItemOffers`, with
  "Add price"), its Stock (`ItemStock`: receive, use, count, units and their status, the
  moves table), and the Files, links and properties panel.
- An item's page shows its code, `I-<number>`, and has a "Print label" link. Each row of the
  kind tree has one too. Both open the label page with the item or kind chosen (#7169), as a
  saved spool type's page does for its type. A unit's page shows its code and has a "Print
  label" link to `?units=<id>`; a spool's unit has neither link nor unit label (#8419).
- `/inventory/units/:id` (`UnitPage`) and `/inventory/lots/:id` (`LotPage`): a lot's path
  opens its item's page at the lot's row, where its cost, "Re-cost past uses" and its
  result show.
- `/orders/parts` redirects to `/inventory?kind=hardware` (`PARTS_KIND`,
  `frontend/src/App.tsx:158`). The parts are the lot items under `hardware` and `ams_part`
  (`PART_KINDS`, `frontend/src/lib/inventoryLinks.ts`), which inventory K1 put under
  `consumable`.

The mock is `frontend/src/mocks/features/inventory.ts`.

## Code

- Backend: `backend/scadbuddy/inventory/` (`models.py`, `core_client.py`, `activity.py`,
  `kinds.py`, `purchasing_models.py`, `stock.py`, `problems.py`, `component.py`); routes
  `api/inventory.py`, `api/inventory_purchasing.py`,
  `api/inventory_stock.py`, `api/inventory_operations.py`, `api/parts.py`. Order stock:
  `backend/scadbuddy/workflows/order_stock.py`.
- Go: `tools/go/core/internal/inventory/` (`model`, `handlers`, `store`, `flow`, `activities`,
  `routes`, `modeldata`), `internal/temporalx`, `internal/history`.
- Agent: `agent/src/tools/inventory.ts`, `inventoryLinks.ts`, `purchasing.ts`.
- Invoice import: `backend/scadbuddy/inventory/invoice_import_flow.py`, `tools/go/core/internal/invoiceparse`, `internal/invoiceproposal`, `internal/invoicefiles`.
- Invoice back-fill: `backend/scadbuddy/inventory/invoice_backfill_flow.py`.
- Frontend: `frontend/src/pages/inventory/`, `frontend/src/lib/inventoryLinks.ts`.

## Data

K3 renames the filament purchasing tables and adds the line links
(`20261129T2151Z_inventory_purchasing.sql`; see [data.md](../architecture/data.md)). Eight new tables (`20261124T0323Z_inventory_core.sql`): `item_kinds`, `items`,
`supplier_offers`, `offer_price_points`, `stock_lots`, `stock_units`, `stock_moves`, and the
map `part_item_map` that the second migration adds. The full list, with the retired
`parts_retired` and `part_stock_moves_retired`, is in
[data.md](../architecture/data.md).

## Tests

- Backend: `backend/tests/inventory/` (`test_kinds.py`, `test_items.py`,
  `test_stock.py`, `test_schema.py`) and the parts and job cost tests under
  `backend/tests/`.
- Backend, order stock: `backend/tests/workflows/test_order_stock.py` (needs Temporal) replays
  the recorded histories in `backend/tests/fixtures/order_stock_histories/` (how to record
  them: `backend/CLAUDE.md`). `backend/tests/test_no_python_stock_writes.py` keeps Python
  from writing a stock table.
- Go: `go test ./...` in `tools/go/core` (needs `SCADBUDDY_TEST_DATABASE_URL`). The proof
  that the real model data resolves is `internal/inventory/modeldata`
  ([`docs/inventory-model/`](../inventory-model/README.md)).
- e2e: `frontend/e2e/inventory-core.spec.ts` with `E2E_INVENTORY_CORE=1` on the e2e stack's
  `core` service (`e2e-stack/CLAUDE.md`); `hot-path-e2e.yml` runs it on dispatch.
- Agent: `agent/test/inventory.test.ts`, `agent/test/inventoryLinks.test.ts`,
  `agent/test/purchasing.test.ts`.
- Frontend: `frontend/src/pages/inventory/*.test.tsx`, `frontend/src/mocks/features/inventory.test.ts`.

## Orders and stock

Three Python workflows on the queue `library` cross to Go (`backend/scadbuddy/workflows/order_stock.py`;
R-K1-27 to R-K1-32): `FulfilOrderItem` (fulfil, accept and unfulfil: commit the order change,
then Go's `Take` or `GiveBack`, then record `parts.used` or `parts.returned`), `RecostLot`
(Go's `Recost`, then the cost events) and `MergePrinter` (Go's `Repoint`, then the merge). A
route starts the workflow first and waits 15 s; then it answers 202 and the item shows "stock
still settling". A refusal in a Python commit step fails the workflow, so the same id can start
again (R-K1-32). A closed stock workflow that holds its item is taken over: the waiting workflow's step restarts it, at most 3 times (`TAKEOVERS`, `backend/scadbuddy/orders/stock_activities.py`).
There is no outbox, no sweep and no manual retry.

## Limits and known issues

- Spool parts (#7278) wait for phase 3 (#7068). `spool_part` stays seeded (Ruling 7).
- The `inventory_moves` view and spool cost in job cost are phase 3 (#7068). Install and value over life are phase 4 (#7069). Production is
  phase 5 (#7070). Selling from stock is phase 6 (#7071).
- `model_part_rules` become model-owned recipes in phase 5 (#7070). Phase 2 repoints the
  rules in place.
