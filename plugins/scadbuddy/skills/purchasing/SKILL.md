---
name: purchasing
description: Buy and cost goods of any kind in ScadBuddy - suppliers, their offers and prices, invoices and their lines, the shopping list - and import a purchase invoice (a PDF or an image) into it. Use when asked to import, read, confirm or amend an invoice, to add what was bought (filament, hardware, parts, tools, a printer, a service or a fee), to match an invoice line to stock that already exists, to link a line to a printer or an order, or to read prices and spend.
---

# Purchasing and invoice import

ScadBuddy (SB) keeps one purchasing model for every kind of good (#9006, inventory phase K3).
A supplier sells offers. An offer is one SKU of one item, of any kind, with its pack size and
its price points. An invoice has lines, and every line has the same fields, whatever its
item's kind. Confirming an invoice receives the stock of every line in one transaction.

Sources, relative to the root of
[eh-homelab/ScadBuddy](https://github.com/eh-homelab/ScadBuddy):

- `docs/superpowers/specs/2026-11-21-inventory-and-purchasing-design.md` ("inventory spec"):
  §6.5 suppliers, offers and the shopping list, §6.6 job cost, §6.7 invoices, confirm, amend
  and links.
- `docs/superpowers/plans/2026-11-29-inventory-k3-purchasing-go.md` ("K3 plan"): the Global
  Constraints (rulings 3, 4, 6 and 9 of #7068) and the rulings R-K3-1 to R-K3-10; the later
  rulings are on [#9006](https://github.com/eh-homelab/ScadBuddy/issues/9006).
- `docs/features/inventory.md`, section "Purchasing": what the person sees.
- `backend/scadbuddy/api/inventory_purchasing.py` and `backend/scadbuddy/api/inventory.py`
  (the offers): every route named below, all under `/api/v1/inventory`.
- `agent/src/tools/purchasing.ts`: the tools.
- `plugins/scadbuddy/skills/filament/SKILL.md`, sections "Find or add the 3DFP id" and
  "Profiles": the steps that only a filament line has.

## The tools

- Suppliers: `supplier_list`, `supplier_upsert`, `supplier_stats`.
- Offers and prices: `offer_list`, `offer_upsert`, `price_list`, `price_add`, `price_delete`,
  `price_sheet`.
- Invoices: `invoice_list`, `invoice_get`, `invoice_candidates`, `invoice_upsert`,
  `invoice_confirm`, `invoice_amend`, `invoice_line_links_set`, `invoice_line_kind_set`, `invoice_delete`,
  `invoice_review`, `invoice_receive_owed` (the units of a back-ordered line that have come; a
  line's `owed_units` is what is billed and not yet received; it needs the person's approval,
  receives at most `owed_units` (409 `more_than_owed` otherwise) and costs each unit as the confirm
  did, over the units received plus the units owed). Receive by RFID is the invoice page's
  button and the built-in flow's `receive` input, not an assistant tool: do not call
  `receive_scan_start` outside a flow run.
- The shopping list: `shopping_list`, `shopping_add`, `shopping_update`, `shopping_remove`.
- Reads: `purchasing_metrics` (price per unit and spend, by supplier, month and kind) and
  `cost_per_unit` (what a price, tax and shipping come to per unit; per kg with `uom` `g`).

## The line

Every line has these fields (K3 plan, Global Constraints, "One line model"):

- `kind`: `stock` (the default) for goods you keep in stock, `expense` for a cost that is
  used up (a repair, a fee, a service), `asset` for equipment, or `personal` for a private
  purchase on a business receipt. A personal line counts in the invoice's total but not in
  spend or the metrics, takes no shipping, and names no item. A person marks a confirmed
  expense line personal on the invoice page. A confirmed expense line that was stock after
  all (a part, a warranty bought with a repair) becomes `stock` or `asset` with
  `invoice_line_kind_set` and its `item_id`: it receives its units new, or adopts the
  `adopt_ids` the person names (stock they received by hand; `invoice_candidates` lists it),
  at the line's own cost. It needs the person's approval, as `invoice_receive_owed` does.
- `item_id`, an item of any kind, or `proposed_item`, an item the confirm makes. Give
  `offer_id` too when the supplier has an offer of the item (`offer_list` with
  `supplier_id`).
- `quantity`: the packs billed. `pack_size` is the offer's, else 1. `received_units` is what
  came, when it is not `quantity × pack_size`. The price paid stays fixed and is spread over
  everything received, so 10 billed and 11 received gives each unit `allocated_cost / 11`
  (inventory spec §6.7, ruling 4).
- `adopt_ids`: lots, units or spools that the line takes instead of new stock.
- `colour_code`, `sku`, `line_tax`, `line_subtotal`, `received_at`.

The confirm resolves the `receive` step of each line's item and runs its handler: a lot for
an item that tracks lots, units for an item that tracks units, a term for a service, and
spools for a filament item. A filament line is no special case: only its item's handler
differs (K3 plan, Global Constraints, "No `if kind == filament`").

## Import an invoice

The person presses "Import with the assistant" on an invoice draft that has a file. The
agent route `POST /api/v1/ai/filament/invoice-import` starts the session. Its first message
holds the invoice file, as an image or a PDF document block, and the draft's id. The route
refuses a confirmed invoice (409), an invoice with no file (422), and an invoice that a live
session already imports (409 with that session's id). The draft's `import_run_id` is the
session id. A session that is idle waits for the person; it is not finished.

Read the file in the first message. Do not look for it with a tool.

Tools, in the order you use them:

1. `invoice_get`: the draft as it stands. For a PDF, you may call `invoice_proposal` next: it
   answers the lines ScadBuddy's own reader found in the PDF's text (`outcome` `read`), with
   each line's proposed spool type, and writes nothing. Use its lines as a start and check them
   against the file. When it answers `unread`, read the file yourself.
2. `filament_bambu_colour`, for a filament line from Bambu Lab, with the five-digit `code` of
   its SKU: `name`, `rgba`, `fila_type`, `fila_id`. A 404 means the table does not have the
   code: look the colour up in the catalog (step 3) before you ask the person. A 503 means
   this install has no table. Never invent an RGBA.
3. `filament_catalog_list` with kind `colours` and `q`, for a filament line that makes a new
   spool type: the maker and the colour name, as `polymaker galaxy black`. For a Bambu Lab
   line, only when step 2 gave no colour. When exactly one row fits the line by maker, name
   and material, take its `rgba` as it is (a translucent row keeps its alpha) and its
   `extra_colours`. Ask the person only when no row fits or more than one does (#6912).
4. `invoice_candidates`: per line, the `items` it could be (by the supplier's offer SKU, the
   item's `mpn`, the item's name in the description, or the line's `colour_code`), and the
   stock it could `adopt`: lots and units of those items that no invoice line received, and
   for a filament item the spools of its material and colour, uncosted first.
5. `invoice_upsert`: write the draft (the header and every line). Edit the draft you were
   given. Never make a second invoice.
6. `invoice_confirm`: only after the person says yes to a summary of what it makes and
   adopts. It needs approval.

### Rules

1. **Diff before you create.** Call `invoice_candidates` first.
   - An item that matches is the line's `item_id`. Make a `proposed_item` only when none
     matches.
   - Stock with no cost that matches a line is that purchase. Put it in `adopt_ids`.
   - Offer uncosted candidates first, then costed ones. A costed spool with no invoice line
     is often one that the Bambuddy import costed: offer to adopt it, show the person its
     old cost per kg and the new one, and adopt it only when the person says yes. The
     confirm replaces its cost (#6700).
   - Never offer stock that has an invoice line: it belongs to another invoice. The confirm
     refuses it.
   - When it is ambiguous, ask the person. Do not guess.
2. **Nothing that is not filament is made without the person's yes** (ruling 9). A
   `proposed_item` is made only at the confirm, which the person approves. Name each
   proposed item, its kind and its quantity in the summary.
3. **Cost per unit** is (line subtotal + that line's tax + that line's share of shipping) ÷
   the units received. Shipping is shared over the lines by value. The confirm computes it
   (`tools/go/core/internal/inventory/money`); show the person the same number. Use the tax
   that the invoice prints for each line. When it prints only a total tax, the rate is total
   tax ÷ subtotal.
4. **No SKU on the invoice:** use the product name as the SKU. Never borrow a SKU from
   another invoice.
5. **A filament line of another brand than Bambu Lab** that makes a new spool type gets its
   3dfilamentprofiles.com id (`tdfp_id`) from `filament_tdfp_search`, never from a web
   search. Follow the filament skill's "Find or add the 3DFP id". The confirm starts the
   preset fetch for each new type with a `tdfp_id`, except a Bambu Lab type whose material
   and subtype name a Bambu Studio system filament that the image has a preset of, which
   takes Bambu Studio's system presets instead (the filament skill's "Profiles").
6. **Link an expense line** to what it was for (a printer, a unit, an order) with
   `invoice_line_links_set`, after the person says which. A confirmed expense line's link
   writes a maintenance event for a printer, or a material cost entry for an order. A stock
   or an asset line's links are references only (ruling 3).
7. **Never confirm for the person.** Show the totals, what each line makes or adopts, and
   wait for a yes.
8. If the person corrects a line in the chat or on the page, read the draft again with
   `invoice_get`, then edit the same draft.
9. **A line that costs 0** (a gift, a free sample) stays 0 on the invoice and on its stock.
   The confirm, and an amend that adds such a line, needs two values for it in `zero_cost`
   (#9301), and refuses without them (409 `zero_cost_line_needs_value`, with the lines in
   `positions` and the spool-type lines in `type_cost_positions`). Ask the person for each:
   - what one pack is worth (`offer_value_minor`, in minor units: 12.50 USD is 1250). It
     becomes the offer's price point, so prices never read the gift as free. Offer the
     offer's newest price, if it has one.
   - for a spool type, the type's price per kg (`type_cost_per_kg`). Offer the type's
     current cost, else the pack's worth over its label kg. It becomes the type's cost,
     which costing uses for a spool that cost 0.

   Never make the values up.

### Check at the end

- The lines add up to the invoice's total, within the confirm tolerance (0.05). The confirm
  refuses a larger difference (409).
- No line's stock is missing a cost.
- Every new filament type has a colour, and each gap in its presets is reported to the
  person (the filament skill's "Profiles").

## Amend a confirmed invoice

`invoice_amend` adds lines to a confirmed invoice and takes the full header again
(`subtotal`, `tax`, `shipping`, `total`; inventory spec §6.7).

- Without `respread`, the confirmed lines keep their `allocated_cost`. Only the new header
  tax and shipping that no line holds yet are spread, over the new lines.
- With `respread: true`, every line is allocated again. `changed` lists each lot, unit and
  spool whose unit cost moved. Ask the person before you re-cost their past uses with
  `inventory_lot_recost`.
- An amend that does not reconcile is refused, and nothing is written.

`invoice_review` lists the confirmed invoices to complete: a header off its lines by more
than the tolerance, or a note that starts `Not filament:` (the lines that an older import
kept out of a filament invoice). Propose each amend to the person; amend only on a yes.

## Where a fact comes from

- The tolerance, the money rules and the confirm's handlers are the Go code and its tests:
  `tools/go/core/internal/inventory/money`, `tools/go/core/internal/inventory/store/confirm.go`
  and `amend.go`, and the K3 plan's Tasks 4, 8 and 10. A line that costs 0 is
  `store/zero_cost.go` and its tests (`activities/confirm_test.go`, `TestAZeroCost*`;
  `activities/amend_test.go`, `TestAnAmendedZeroCost*`).
- The candidate rule ("uncosted", a costed spool with no invoice line) is the K3 plan's
  ruling R-K3-13 on [#9006](https://github.com/eh-homelab/ScadBuddy/issues/9006).
