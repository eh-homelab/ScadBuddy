# Inventory K3: purchasing in Go for every kind — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An invoice line of any kind is a real line. It has candidates, a confirm that
makes its stock in one Go transaction, links to what it made and to other entities, a price
point, a price sheet row, an amend path, and the agent tools. Each feature works the same
for a filament item and for any other item. Epic #6949, phase K3 (#9006).

**Architecture:** `scadbuddy-core` owns suppliers, offers, price points, invoices, invoice
lines, line links and the shopping list, as K1 made it own stock (design §6.1). One
migration renames the filament purchasing tables to their generic names, gives each spool
type an item of kind `filament` and each spool a unit, and moves the filament products and
price points into `supplier_offers` and `offer_price_points`. Every write is a Standalone
Activity `inventory.<Name>` on the queue `inventory`. Reads are internal CRUD routes. The
Python public routes under `/api/v1/filament/*` and `/api/v1/inventory/*` become
forwarders through `InventoryCore` (K1 Task 13). Confirm resolves the `receive` step of each
line's item and runs its handler: `receive.lot`, `receive.units`, `receive.service_term`
or `filament.receive`. The purchasing pages move to `/inventory/*`, with redirects from
`/filament/*`, and work for every kind. The agent's purchasing tools get generic names,
and the filament names stay as aliases for one release.

**Tech Stack:** Go 1.26 (`tools/go/core`, pgx v5, `go.temporal.io/sdk`), Postgres 18,
Python 3.12 (FastAPI forwarders, `temporalio`), React + TypeScript, the agent's TypeScript
tools, the `scadbuddy` plugin.

**Spec:** `docs/superpowers/specs/2026-11-25-inventory-kinds-and-handlers-design.md` (§3,
§4.1–4.4, §4.6, §6.1, §6.1a, §9 K3), and
`docs/superpowers/specs/2026-11-21-inventory-and-purchasing-design.md` (§6.5, §6.6 job cost,
§6.7, §11 parity table). The owner's rulings on #7068 (2026-11-25, rulings 1–9 and "full
parity") and #6949. The K1 plan `docs/superpowers/plans/2026-11-25-inventory-k1-base-model-go.md`
is the pattern: its Global Constraints apply here unless this plan says otherwise. Executors
read all three.

## What exists on main (read at `f890e3e58`, 2026-11-29)

- **Go.** `tools/go/core/internal/inventory/` (K1). Writes: `activities.Activities.write`
  → `store.Write` (idempotency in `crud_requests`, caller `inventory`, savepoint, a
  `*Refused` recorded) → `flow.Flow` step methods → handlers. Registered handlers
  (`handlers.Default`): `refuse`, `receive.lot`, `receive.units`, `consume.lot_fifo`,
  `count.lot`, `move.place`, `retire.default`, `cost.lot_fifo`, `cost.unit`.
  `receive.service_term`, `filament.receive` and `printer.receive` are in `Builtin()` but
  answer 409 `handler_not_built`. `store/items.go` `refusedSpecial` refuses the special type
  `filament_spool` in `Items.resolve` and in `store.Lock` (409 `filament_item_refused`).
  `store/stock_steps.go` `ReceiveLot` and `ReceiveUnits` always write `origin='manual'` and
  never `invoice_line_id`. `wire.ReceiveLot` and `wire.ReceiveUnits` have no line field.
  Read routes: `routes/reads.go` `Reads`. The `ordercosts` package writes
  `order_cost_entries`.
- **Python purchasing.** `filament/invoices.py` `InvoiceStore` (889 lines: `create`,
  `update`, `replace_lines`, `delete`, `set_file`, `candidates`, `confirm`, `_recompute`);
  `filament/invoice_money.py` (`spread`, `tax_per_line`, `allocate`, `price_per_pack`,
  `RECONCILE_TOLERANCE = 0.05`, 4 places half up); `filament/suppliers.py` `SuppliersStore`
  (suppliers, products, price points, `price_sheet`, `stats`, `link_bb_on`);
  `filament/shopping.py` `ShoppingStore` (with `add_for_empty_on`, called from
  `filament/ledger.py` `record`); `filament/cost_calc.py`; `filament/metrics_store.py`
  `MetricsStore.purchasing`; `inventory/offers.py` `OfferStore` (the only Python SQL that
  `tests/test_no_python_stock_writes.py` allows in `inventory/`). Routes:
  `api/filament_purchasing.py`, `api/filament.py` (`/metrics/purchasing`, `/cost-per-kg`),
  `api/inventory.py` (offers). Models: `filament/purchasing_models.py`, `inventory/models.py`.
- **Tables.** `filament_suppliers` (with `bb_supplier_id`, `bb_pushed`, `bb_seen`),
  `filament_supplier_products` (`type_id` NOT NULL, `pack_size int`), `filament_invoices`
  (file columns, `import_run_id`, `status draft|confirmed`), `filament_invoice_lines`
  (`type_id`, `supplier_product_id`, `proposed_type jsonb`, `update_spool_ids uuid[]`,
  `allocated_cost`, `tax_basis`, `colour_code`), `filament_price_points`,
  `filament_shopping_items`, `supplier_offers`, `offer_price_points` (its
  `invoice_line_id` already names `filament_invoice_lines`). `stock_lots` and `stock_units`
  have `invoice_line_id` and `origin` (`invoice_line` allowed). `filament_spools` has
  `invoice_line_id`. No `item_id` on `filament_spool_types`, no `unit_id` on
  `filament_spools`. No `invoices`, `invoice_lines`, `suppliers`, `invoice_line_links`.
  `order_item_sources` has no invoice column. The entity kinds `supplier` and `invoice`
  exist (`entities/registry.py` `KINDS`, Go `store/stock_entities.go` `entityKinds`);
  `invoice_line` does not.
- **Relations (K1).** `relation_types` seeds `covers` (from a term service unit to a unit
  or an item, handler `relation.covers`); `relations` exists. Go writes only
  `compatible_with` (`store/relations.go`).
- **Frontend.** `frontend/src/pages/filament/` (`InvoicesTab`, `InvoicePage`, `SuppliersTab`,
  `SupplierPage`, `ShoppingListTab`, `MetricsTab`), `frontend/src/components/filament/purchasing/`
  (`InvoiceLinesTable`, `invoiceLines.ts`, `PriceSheet`, `PricePanel`, `ProductsTable`,
  `AddProductSheet`, …, about 3,550 lines), `frontend/src/api/filamentPurchasing.ts`, mocks
  `frontend/src/mocks/features/filamentPurchasing.ts`, e2e `e2e/filament-purchasing.spec.ts`.
  `pages/inventory/ItemOffers.tsx` shows the newest price only. Routes in
  `frontend/src/App.tsx`.
- **Agent.** `agent/src/tools/filamentPurchasing.ts` (`filament_supplier_*`,
  `filament_product_*`, `filament_price_*`, `filament_invoice_*`, `filament_shopping_*`),
  `agent/src/tools/filament.ts` (`filament_purchasing_metrics`, `filament_cost_per_kg`),
  `agent/src/tools/inventory.ts` (`inventory_offer_*`). No tool has an alias today.
  `agent/src/tools/coverage.ts` must list every OpenAPI operation. The invoice import is
  `agent/src/routes/invoiceImport.ts` with `agent/src/filament/invoiceImportPrompt.ts`.
  Skill `plugins/scadbuddy/skills/filament/SKILL.md` "Import an invoice" and "A line that is
  not filament (#7648)"; `plugins/scadbuddy/.claude-plugin/plugin.json` version.

## Global Constraints

- Every K1 Global Constraint holds: SQL only in `internal/inventory/store/`; every write a
  Standalone Activity with the activity id as the key, `USE_EXISTING` and
  `ALLOW_DUPLICATE_FAILED_ONLY`, a 15 s wait, then 202 `OperationAccepted`; a refusal is an
  answer `{status, body}`, never a failure; money `numeric` in minor units on the wire as
  plain decimal strings; migrations are new files only; generated API files never
  committed.
- **One line model (ruling 6).** No line column, route field, handler branch or UI field
  exists for filament only. `colour_code` is a line column for every kind.
- **No `if kind == filament`** in the confirm, the candidates or a default handler
  (design §2). A filament line differs only because its item's `receive` step resolves to
  `filament.receive`.
- **Billed apart from received (ruling 4).** `quantity` counts packs billed; `pack_size`
  is the offer's, else 1; `received_units` defaults to `quantity × pack_size`. The price
  paid stays fixed and is spread over everything received.
- **Only expense lines write consumer rows (ruling 3).** Links on `stock` and `asset` lines
  are references.
- **Nothing that is not filament is made without the person's yes (ruling 9).** A
  `proposed_item` is made only at confirm, which a person runs.
- **Only filament reaches Bambuddy (D16).** The Bambuddy sync reads only offers and price
  points whose item has the special type `filament_spool`, and suppliers that have one such
  offer or a `bb_supplier_id`.
- **Money rules are Python's, ported.** `spread` is the largest remainder at 0.0001, ties
  to the lowest index; `tax_per_line` and `allocate` as `invoice_money.py`;
  `RECONCILE_TOLERANCE = 0.05`. Go does it with `math/big` (`big.Rat`) or in SQL `numeric`;
  no decimal dependency. Task 6 holds the cases.
- **The filament names last one release.** `/filament/invoices/:id` and the other
  `/filament/*` purchasing paths redirect; the `filament_*` purchasing tools stay as
  aliases; `/api/v1/filament/*` purchasing routes stay as forwarders with the same
  pydantic contract.
- Each layer runs, for the trees it touches, the K1 commands (`go vet`, `go test -race`,
  `gofmt -l`, ruff, mypy, `pnpm lint`, `pnpm typecheck`, and the changed tests only on the
  owner's machine, full suites in CI).
- Commits: conventional titles ending `(#9006, K3 n/9)`. PR bodies: `Part of #6949`,
  `Fixes #9006` on the last layer only. Every external fact links its source; every
  measured fact says where and how (#259). Docs and comments in Simplified Technical
  English, under the root CLAUDE.md "Writing docs and comments" rules.

## Review Focus

1. **A confirm run twice, or retried after a lost answer.** A second start attaches or
   reads the stored answer; a confirm that Temporal runs twice makes each lot, unit, spool,
   price point and consumer row once. Test: Task 8 `TestAConfirmRunTwiceMakesStockOnce`.
2. **A mixed invoice where one line fails.** A filament line, a lot line, a unit line, a
   term service line and an expense line; the unit line names an archived item. Nothing is
   written, the invoice stays a draft, and the refusal names the line's position. Test:
   Task 8 `TestOneBadLineConfirmsNothing`.
3. **More or fewer received than billed.** 10 billed, 11 received: each unit costs
   `allocated_cost / 11` and the line shows one free unit; 10 billed, 9 received costs
   `allocated_cost / 9`. A filament line spreads the same rule over grams. Test: Task 8
   `TestReceivedApartFromBilled`.
4. **An amend after the spools were used.** Adding an H2C line to a confirmed filament
   invoice does not change the filament lines' `allocated_cost` or their spools'
   `cost_per_kg`; "Re-spread over all lines" changes them and lists each changed lot, unit
   and spool for "Re-cost past uses". Test: Task 10 `TestAnAmendLeavesConfirmedLinesAlone`,
   `TestReSpreadReportsWhatChanged`.
5. **A link changed after confirm.** Moving an expense line's link from printer A to
   printer B deletes A's maintenance row and writes B's in one transaction; a closed order's
   cost entry is replaced and its activity log says so. Test: Task 11
   `TestALinkMoveReplacesTheConsumerRow`.

---

## Layers

| Layer | Branch | What | Deploys |
|---|---|---|---|
| 0 | `docs/6949-k3-plan` | This plan | — |
| 1 | `feat/6949-k3-1-service-term` (base main) | `receive.service_term` and the `covers` relation: the one K2 part K3 needs | alone |
| 2 | `feat/6949-k3-2-purchasing-migration` (on 1) | The migration: generic tables, the one line model, spool types as items, spools as units, compatibility views | with 3–5 |
| 3 | `feat/6949-k3-3-suppliers-offers` (on 2) | Go suppliers, offers, price points, price sheet; filament items allowed | with 2, 4, 5 |
| 4 | `feat/6949-k3-4-invoices-confirm` (on 3) | Go invoices, lines, money, candidates, confirm with `filament.receive` | with 2, 3, 5 |
| 5 | `feat/6949-k3-5-forwarders` (on 4) | Python forwarders for every purchasing route; the Python stores go | with 2–4 |
| 6 | `feat/6949-k3-6-amend-links` (on 5) | Amend, re-spread, line links and their consumer rows, order purchases | alone |
| 7 | `feat/6949-k3-7-shopping-metrics` (on 6) | Shopping list for every item, purchasing metrics, cost per unit | alone |
| 8 | `feat/6949-k3-8-purchasing-ui` (on 7) | The purchasing pages at `/inventory/*` for every kind; price panel per offer | alone |
| 9 | `feat/6949-k3-9-agent-docs` (on 8) | Generic agent tools and aliases, the `purchasing` skill, the import prompt, docs | alone |

Layers 2–5 deploy together (as K1's 3–6 did): the migration renames tables that the old
Python stores name. Layers 2–4 are opened ready but are merged only as a group, bottom up,
once 5 is green; the last of them to merge is 5 (memory: no auto-merge on stacked PRs).
Old API pods during the roll read and write through the compatibility views (Task 3).

**Not in K3 (decided, #9006):** the Filament section's move into Inventory (spools, types,
catalog, the "Item types" list, parity rows 1, 2 type page, 4–8, 10, 14, 16, 17, 39, 48:
K5); materials and subtypes as kinds (row 10: K5, with the catalog UI); the other
`filament_spool` handlers (K4); the forecast (row 36, follow-up); the invoice import as a
flow (row 31: #8774, which K3's tools serve). The back-fill of the confirmed invoices
(row 32) is a flow on #8774's engine; K3 gives it the review query and the amend it calls
(Task 10), and #8774 or a follow-up issue adds the flow.

---

## Layer 1 — `feat/6949-k3-1-service-term`

### Task 1: `receive.service_term` and the `covers` relation

The one K2 part that K3 needs (#9006 "K2"): a term service line (a protection plan, a
warranty) must make its instance at confirm. Life (`life.term`), the term end
(`retire.term_end`), signals and the schedule stay in K2.

**Files:**
- Create: `tools/go/core/internal/inventory/handlers/service_term.go`
- Modify: `handlers/registry.go` (`Default` registers it), `handlers/steps.go`,
  `store/stock_steps.go`, `store/relations.go`, `wire/stock.go`
- Test: `handlers/service_term_test.go`, `store/stock_test.go` (or the existing stock
  test file the K1 split made), `activities/testdata/answers/ReceiveTerm.json`

**Interfaces:**
- Produces: `wire.ReceiveTerm{StartsAt time.Time; CostMinor *Decimal; Covers []string /* entity ids */; Name string; InvoiceLineID *string}`;
  `handlers.ReceiveIn.Term *wire.ReceiveTerm`; `(Stock) ReceiveTerm(ctx, tx, item wire.Item, in wire.ReceiveTerm, months int, by Actor) (wire.Unit, error)`;
  `(Stock) Cover(ctx, tx, unitID string, to []string, by Actor) error`; activity
  `inventory.ReceiveTerm` (body `wire.ReceiveTerm`, path param `item_id`, answer 201
  `{units: [wire.Unit]}`).

- [ ] **Step 1: Write the failing tests**

```go
func TestATermStartsAndEndsByItsMonths(t *testing.T) {
	// item "AppleCare-like plan", kind service_plan (service, term), steps receive params term_months=24
	// ReceiveTerm{StartsAt: 2026-11-25}
	// want one unit, status in_stock, starts_at 2026-11-25, ends_at 2028-11-25, one receive move qty 1
}
func TestATermCoversWhatItNames(t *testing.T) {
	// Covers: [printer unit entity id] → one relations row, type covers, from the new unit's entity
}
func TestCoversRefusesAThingItsRuleRefuses(t *testing.T) {
	// Covers: [a supplier entity] → 422 relation_target_refused, nothing written
}
func TestATermOnAPhysicalItemIsRefused(t *testing.T) {
	// ReceiveTerm on a hardware item → 409 step_not_applicable (its receive is receive.units)
}
```

- [ ] **Step 2: Run** `cd tools/go/core && go test ./internal/inventory/... -run 'Term|Covers'` — FAIL (`ReceiveTerm` undefined).
- [ ] **Step 3: Implement.** `receiveTerm` (`receive.service_term`) needs `in.Term`, else
  `wrongCounting`; reads `term_months` from `in.Choice.Params`; `ends_at = starts_at +
  term_months` months (`time.AddDate(0, months, 0)`). `Cover` checks each target against
  `relation_types.to_rule` of `covers` and inserts one open `relations` row per target. The
  activity goes in `activities/register.go` with the others.
- [ ] **Step 4: Run** the tests and `go test -race ./internal/inventory/...` with `-update`
  once for the golden, then without — PASS. `TestTheCatalogIsTheProof` still passes.
- [ ] **Step 5: Python forwarder and tool.** `POST /api/v1/inventory/items/{id}/terms`
  (`api/inventory_stock.py` `receive_term`, model `TermInput`/`UnitList`) forwards
  `ReceiveTerm`; agent tool `inventory_term_receive` in `agent/src/tools/inventory.ts`;
  tests `backend/tests/api/test_inventory_stock.py::test_a_term_is_forwarded`,
  `agent/test/inventory.test.ts` "inventory_term_receive sends a key".
- [ ] **Step 6: Commit** `feat(inventory): receive a service term and what it covers (#9006, K3 1/9)`.

---

## Layer 2 — `feat/6949-k3-2-purchasing-migration`

### Task 2: The purchasing migration

**Files:**
- Create: `backend/scadbuddy/migrations/<UTC>_inventory_purchasing.sql`
- Modify: `entities/registry.py` `KINDS` (`supplier` → `suppliers`, `invoice` →
  `invoices`, new `invoice_line` → `invoice_lines`), Go `store/stock_entities.go`
  `entityKinds` (the same three)
- Test: `backend/tests/inventory/test_purchasing_migration.py`

**What the migration does, in this order, in one transaction:**

1. `ALTER TABLE … RENAME`: `filament_suppliers` → `suppliers`, `filament_invoices` →
   `invoices`, `filament_invoice_lines` → `invoice_lines`, `filament_shopping_items` →
   `shopping_items`. Indexes and constraints are renamed to match. Every foreign key follows
   the rename by itself.
2. **Spool types become items.** `filament_spool_types.item_id uuid UNIQUE REFERENCES
   items`. For each type, one `items` row of kind `filament`: name the type's display name
   (`filament/types.py` `display_name` rule, ported to SQL in the migration), manufacturer
   the brand's name, `archived_at` the type's. Then `item_id` is set NOT NULL.
3. **Spools become units.** `filament_spools.unit_id uuid UNIQUE REFERENCES stock_units`.
   For each spool, one `stock_units` row of the type's item: `origin` `invoice_line` when
   `invoice_line_id` is set, else `opening`; `invoice_line_id` copied; `cost_minor =
   cost_per_kg × label_weight_g / 1000` in minor units (cost unknown when `cost_per_kg` is
   null); `received_at` the spool's `created_at`; `status` from the spool (`retired` when
   archived, else `in_stock`). One `receive` move per unit at that cost. Then NOT NULL.
4. **Products become offers.** Each `filament_supplier_products` row becomes a
   `supplier_offers` row with the same id: `item_id` the type's item, `pack_size`,
   `sku`, `url` = `product_url` (a value that fails the `^https?://` CHECK goes to
   `note`, and the report counts it), `note`, `archived_at`. Each `filament_price_points`
   row becomes an `offer_price_points` row with the same id. Then both old tables are
   dropped.
5. **The one line model** on `invoice_lines`: add `kind text NOT NULL DEFAULT 'stock'
   CHECK (kind IN ('stock','expense','asset'))`, `item_id uuid REFERENCES items`,
   `offer_id uuid REFERENCES supplier_offers`, `pack_size numeric(20,6) NOT NULL DEFAULT 1
   CHECK > 0`, `received_units numeric(20,6) CHECK > 0`, `proposed_item jsonb`,
   `adopt_ids uuid[] NOT NULL DEFAULT '{}'`, `received_at date`. Back-fill: `item_id` from
   `type_id`'s item, `offer_id` from `supplier_product_id`, `proposed_item` from
   `proposed_type` (as `{"kind": "filament", "spool_type": <proposed_type>}`), `adopt_ids`
   from the units of `update_spool_ids`, `pack_size` from the product. Then drop
   `type_id`, `supplier_product_id`, `proposed_type`, `update_spool_ids`; the CHECK
   `cardinality(adopt_ids) <= quantity * pack_size` replaces the old one.
6. `invoice_line_links (id uuid PK, line_id uuid NOT NULL REFERENCES invoice_lines ON
   DELETE CASCADE, entity_id uuid NOT NULL REFERENCES entities, share numeric(20,6) CHECK
   (share > 0), maintenance_event_id uuid REFERENCES printer_maintenance_events ON DELETE
   SET NULL, cost_entry_id text REFERENCES order_cost_entries ON DELETE SET NULL,
   created_at, created_by jsonb NOT NULL, UNIQUE (line_id, entity_id))`.
7. `order_item_sources.invoice_line_id uuid REFERENCES invoice_lines`.
8. `shopping_items`: add `item_id uuid REFERENCES items` (from `type_id`'s item),
   `offer_id uuid REFERENCES supplier_offers`, rename `quantity_spools` → `quantity_packs`;
   drop `type_id`. `items.shopping_auto_add boolean NOT NULL DEFAULT false`; a filament item
   whose type was on the auto-add rule (`filament_shopping_auto_add_empty`) keeps it through
   the setting, which stays the toggle for "a spool ran out" (§6.5).
9. **Compatibility views** for one release, so an old API pod keeps working during the
   roll: `filament_suppliers`, `filament_invoices`, `filament_shopping_items` as `SELECT *`
   views (auto-updatable); `filament_invoice_lines`, `filament_supplier_products` and
   `filament_price_points` as read-only views of the old columns (an old pod's write to
   them fails, which is the K1 rollout note's behaviour, #8439). Each view's comment says
   "drop after K3's release" and the follow-up issue that drops them.
10. `inventory_k3_report (rule text, count int, detail jsonb)`, as K1's report: types made
    items, spools made units, spools with no cost, product URLs moved to the note,
    products made offers, lines back-filled, lines whose `update_spool_ids` named a missing
    spool.

- [ ] **Step 1: Write the failing tests** (`test_purchasing_migration.py`, migrating a
  database seeded before the file, as `test_purchasing_migrations.py` does):
  `test_every_spool_type_has_its_item`, `test_every_spool_has_a_unit_at_its_cost`,
  `test_a_product_keeps_its_id_as_an_offer`, `test_a_price_point_keeps_its_line`,
  `test_a_confirmed_line_names_its_item_and_offer`,
  `test_update_spool_ids_become_adopt_ids`, `test_a_bad_product_url_goes_to_the_note_and_the_report`,
  `test_the_old_names_read_through_the_views`, `test_the_migration_never_stops`
  (a type with no brand, a spool with no type, a product of an archived type).
- [ ] **Step 2: Run** `cd backend && uv run --frozen pytest tests/inventory/test_purchasing_migration.py` — FAIL.
- [ ] **Step 3: Write the migration.** The Go `internal/testdb` template picks it up by
  itself.
- [ ] **Step 4: Run** the test, `tests/inventory/test_schema.py`, and `cd tools/go/core &&
  go test ./internal/inventory/...` — PASS.
- [ ] **Step 5: Commit** `feat(inventory): one purchasing model for every kind (#9006, K3 2/9)`.

Layer 2 alone breaks the Python stores (they name dropped columns). Its CI is green only
with layer 5; until then the PR is open and says so in its body.

---

## Layer 3 — `feat/6949-k3-3-suppliers-offers`

### Task 3: Filament items are allowed; offers for every item

**Files:**
- Modify: `store/items.go` (`refusedSpecial` loses `filament_spool`; the `filament_spool`
  special's own `RequiresProperties` stays the check), `store/stock.go` `Lock`
- Create: `store/purchasing.go` (suppliers), `store/offers.go`, `store/prices.go`,
  `wire/purchasing.go`, `routes/purchasing.go`, `activities/purchasing.go`
- Test: `store/offers_test.go`, `store/suppliers_test.go`, `routes/purchasing_test.go`,
  `activities/testdata/answers/*.json`

**Interfaces:**
- Produces (wire, same JSON as the pydantic models they replace): `wire.Supplier`
  (`pm.Supplier`), `wire.SupplierStats`, `wire.Offer` (`inventory/models.py` `Offer`, plus
  `type_id` for a filament item, read from `filament_spool_types.item_id`, so
  `pm.SupplierProduct` is a projection of it), `wire.PricePoint`, `wire.PriceSheetRow`
  (`change_pct`, `price_per_unit` per the item's `uom`; `price_per_kg` for a filament item).
- Activities: `inventory.SupplierCreate`, `SupplierUpdate`, `OfferCreate`, `OfferUpdate`,
  `OfferArchive`, `OfferRestore`, `PriceAdd`, `PriceDelete` (manual only, else 409
  `price_from_invoice`).
- Read routes: `GET /suppliers`, `/suppliers/{id}`, `/suppliers/stats`,
  `/suppliers/{id}/offers`, `/suppliers/{id}/price-sheet`, `/items/{id}/offers`,
  `/offers/{id}`, `/offers/{id}/prices`, `/items/{id}/prices`.

- [ ] **Step 1: Write the failing tests.**
  `TestAFilamentItemTakesAnOffer`, `TestAnOfferSkuMayCoverSeveralItems` (one SKU, two
  items: two offers), `TestAnArchivedSupplierRefusesAnOffer` (409 `supplier_archived`),
  `TestThePriceSheetComparesNewestWithPrevious` (two points, `change_pct` = −10.0),
  `TestAFilamentRowShowsPricePerKg` and `TestAHardwareRowShowsPricePerEach`,
  `TestAnInvoicePriceCannotBeDeleted`, `TestStatsCountEveryKind` (spend is the sum of
  confirmed `allocated_cost`; units received per kind; grams only on filament rows),
  `TestAnOfferWriteRunTwiceWritesOnce`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** the store, routes and activities. `stats` grams come from the
  filament columns through the units' spools; port `SuppliersStore.stats`' consumed grams
  query as it is. Supplier archive calls the Bambuddy forget: write the same
  `filament_bb_sync` row `bb_sync_models.forget_sync` writes, in the activity's transaction
  (read `filament/bb_sync_models.py` `forget_sync` and port its one statement).
- [ ] **Step 4: Run** `go test -race ./internal/inventory/...` — PASS.
- [ ] **Step 5: Commit** `feat(inventory): suppliers, offers and price points in Go for every item (#9006, K3 3/9)`.

---

## Layer 4 — `feat/6949-k3-4-invoices-confirm`

### Task 4: Invoice money in Go

**Files:** Create `tools/go/core/internal/inventory/money/money.go`; Test `money/money_test.go`.

**Interfaces:** `Spread(total *big.Rat, weights []*big.Rat) ([]*big.Rat, error)`,
`TaxPerLine(subtotals []*big.Rat, given []*big.Rat /* nil = not given */, tax *big.Rat) ([]*big.Rat, string, error)`,
`Allocate(totals []*big.Rat, shipping *big.Rat) []*big.Rat`, `Difference(total *big.Rat, totals []*big.Rat, shipping *big.Rat) *big.Rat`,
`PricePerPack(lineTotal *big.Rat, qty, pack *big.Rat) *big.Rat`, `Tolerance` = 0.05,
errors `ErrMixedLineTax`, `ErrInvoiceMath`.

- [ ] **Step 1: Write the failing test** `TestMoneyMatchesPython`: a table read from
  `money/testdata/cases.json`, which a new Python test
  `backend/tests/filament/test_invoice_money.py::test_write_go_cases` writes from
  `invoice_money.py` over the cases of that file (largest remainder, ties to the lowest
  index, all-zero weights, mixed line tax, receipt-wide `"receipt-wide 8.3%"`, a zero
  subtotal sum). Go must give the same strings.
- [ ] **Step 2–4:** FAIL, implement, PASS.
- [ ] **Step 5: Commit** `feat(inventory): invoice money in Go (#9006, K3 4a/9)`.

### Task 5: Invoices and lines

**Files:** Create `store/invoices.go`, `store/invoice_lines.go`, `wire/invoices.go`;
Modify `routes/purchasing.go`, `activities/purchasing.go`. Test `store/invoices_test.go`.

**Interfaces:**
- `wire.Invoice`, `wire.InvoiceDetail`, `wire.InvoiceLine` (the one line model of Task 2:
  `kind`, `item_id`, `offer_id`, `pack_size`, `quantity`, `received_units`,
  `proposed_item`, `adopt_ids`, `colour_code`, plus read fields `billed_units`,
  `free_units` = received − billed when > 0, `short_units`, `unit_cost`, `made` (lot, unit
  and spool refs), `links`). `pm.InvoiceLine`'s filament fields (`type_id`,
  `supplier_product_id`, `proposed_type`, `update_spool_ids`, `spool_ids`) are projections
  the Python forwarder adds for one release (Task 9).
- `wire.ProposedItem{KindID string; Name string; Manufacturer string; Properties map[string]any; SpoolType json.RawMessage /* the filament form: pm.SpoolTypeCreate */; Offer *wire.OfferInput}`.
- Activities: `inventory.InvoiceCreate` (an `import_run_id` already used answers that
  invoice, 200), `InvoiceUpdate` (a confirmed invoice takes `note` only;
  `if_import_run_id` compare-and-set), `InvoiceLinesReplace` (drafts only), `InvoiceDelete`
  (drafts only; removes the `blob_refs` hold), `InvoiceSetFile`.
- Reads: `GET /invoices?supplier_id&status`, `/invoices/{id}`.

- [ ] **Step 1: Failing tests** — port the cases of `backend/tests/filament/test_invoices.py`
  and `test_invoices_race.py` one for one, by name (`TestADuplicateNumberIsRefused`,
  `TestAConfirmedInvoiceTakesOnlyANote`, `TestASupplierChangeDropsTheLinesOffers`, …), and
  add `TestALineOfAnyKindIsStored` (a hardware line, `kind=stock`, `pack_size=50`,
  `quantity=2`: `billed_units` 100) and `TestAProposedItemNeedsItsKindsFields` (a
  `proposed_item` of kind `filament` without `spool_type` is 422 `bad_proposed_item`).
- [ ] **Step 2–4:** FAIL, implement (`_recompute` ported: every line write recomputes tax
  and allocation with Task 4), PASS.
- [ ] **Step 5: Commit** `feat(inventory): invoices and the one line model in Go (#9006, K3 4b/9)`.

### Task 6: Candidates for every line

**Files:** Create `store/candidates.go`; Test `store/candidates_test.go`.

**Interfaces:** `GET /invoices/{id}/candidates` → `[]wire.LineCandidates{Position int; Items []wire.ItemMatch{ItemID, OfferID, By /* "sku"|"mpn"|"name"|"colour" */}; Adopt []wire.Adoptable{UnitID|LotID, SpoolID *string, Costed bool, Archived bool}}`.

The match order (§6.7): the supplier's offer SKU, then the item's `mpn` property, then the
item name (case-insensitive, whole words), then, for a line with a `colour_code`, the items
whose `rgba` property matches the code's colour (`colour_codes` lookup, as today). Adoptable
stock is every lot or unit of the line's item (or of a matched item) with no
`invoice_line_id`, uncosted first; for a filament item that is today's
`(material_id, rgba)` spool match, now read from the item's units and their spools. No kind
branch: the colour match runs for any item with an `rgba` property.

- [ ] **Step 1: Failing tests** — port `test_invoice_candidates.py` by name, plus
  `TestAHardwareLineFindsItsItemBySku`, `TestAnMpnMatchesWhenTheSkuDoesNot`,
  `TestReamsReceivedByHandAreAdoptable`, `TestStockOnAnotherLineIsNotAdoptable`.
- [ ] **Step 2–4:** FAIL, implement, PASS.
- [ ] **Step 5: Commit** `feat(inventory): candidates for every invoice line (#9006, K3 4c/9)`.

### Task 7: `filament.receive`

**Files:** Create `handlers/filament_receive.go`, `store/spools.go` (the spool writes
confirm needs, ported), `store/spool_types.go` (the type create confirm needs, ported);
Test `handlers/filament_receive_test.go`, `store/spools_parity_test.go`.

`filament.receive` is `receive.units`, then one spool row per unit, in the same
transaction (`handlers.yaml`). It ports exactly the writes these Python paths make, and no
more: `filament/spools.py` `create_on` (the `filament_spools` insert, `_check`, and
`ledger.record(... "created" ...)`), `update_on` for an adopted spool (the `edited` event
with `ref_kind="invoice_line"`), and `filament/types.py` `create_on` (with
`resolve_or_add` for brand, material and subtype). The read of `ledger.record` decides which
of its branches a `created` and an `edited` event reach; only those are ported. The
spool's `cost_per_kg` is the unit's `cost_minor` over its received grams (label grams until
#7681's first weighing, §6.7), written by this handler; a person's later edit of
`cost_per_kg` stays a Python spool write until K4.

**Interfaces:** `(Stock) CreateSpool(ctx, tx, unit wire.Unit, typeID string, gramsLeft *Decimal, costPerKg *Decimal, ref Ref, by Actor) (spoolID string, error)`;
`(Stock) AdoptSpool(ctx, tx, spoolID string, lineID string, costPerKg *Decimal, by Actor) error`;
`(Stock) CreateSpoolType(ctx, tx, body json.RawMessage) (typeID, itemID string, err error)`.

- [ ] **Step 1: Failing tests.** `TestASpoolLineMakesUnitsAndSpools` (2 spools: 2 units,
  2 spools, 2 `created` events with `ref_kind invoice_line`, each `cost_per_kg` =
  allocated/2/label kg). `TestTheGoSpoolMatchesThePythonSpool`: Python's
  `backend/tests/filament/test_invoice_confirm.py::test_write_go_spool_golden` confirms a
  fixture invoice with Python's confirm on main's code and writes the spool and event rows
  (ids and times blanked) to `store/testdata/confirm_spools.json`; Go's confirm of the same
  fixture must write the same rows. The golden is written once, in this task, before Task 9
  deletes Python's confirm.
- [ ] **Step 2–4:** FAIL, implement, register `filament.receive` in `handlers.Default`,
  PASS.
- [ ] **Step 5: Commit** `feat(inventory): filament.receive makes spools as units (#9006, K3 4d/9)`.

### Task 8: One confirm for every line

**Files:** Create `store/confirm.go`, `activities/confirm.go`; Modify
`store/stock_steps.go` (`ReceiveLot`, `ReceiveUnits` take `Origin` and `InvoiceLineID`),
`wire/stock.go`; Test `store/confirm_test.go`, `activities/confirm_test.go`.

**Interfaces:** activity `inventory.InvoiceConfirm` (path `invoice_id`, empty body) →
`wire.InvoiceDetail` plus `new_type_ids []string` (the Python forwarder starts the
profile fetches for them after the answer, as `api/filament_purchasing.py` does today).

The confirm, in one transaction:
1. Lock the header `FOR UPDATE`; a confirmed invoice answers it as it is (200, no
   writes). Refuse: no lines, archived supplier, a currency other than the shop's,
   `|difference| > 0.05` (`invoice_not_reconciled`, with `difference`).
2. Lock the adopted rows in one sorted statement (no deadlock between two confirms).
3. For each line by position: make its `proposed_item` (an item, or for kind `filament`
   a spool type and its item, through Task 7) or use its `item_id`; find or make its offer
   (the named one, else by `upper(sku or description)`, else a new one; over 128 chars
   refuses); then by `kind`:
   - `stock` and `asset`: run the item's `receive` step through `flow.Flow.Receive` with
     `Origin: invoice_line`, the line id, and the line's received count: `receive.lot` →
     one lot of `received_units` at `allocated_cost / received_units`;
     `receive.units` and `filament.receive` → `received_units − len(adopt_ids)` units at
     `allocated_cost / received_units` each; `receive.service_term` → one instance, its
     `starts_at` the line's `received_at` or the invoice date, covering the line's links
     (Task 1 `Cover`). Adopted rows take the line's unit cost and `invoice_line_id`, and
     are not received again.
   - `expense`: no stock; its links write consumer rows (Task 11's code, which this task
     calls through `store.WriteConsumers`; in this layer it writes none, Task 11 fills it).
   - write one `offer_price_points` row, source `invoice`, `price_per_pack(line_total,
     quantity, pack_size)`, the invoice's currency and date, unless the line has no offer
     (an expense line with no item).
4. Set `status='confirmed', confirmed_at`.
A refusal from any step rolls back everything and answers with the line's `position`.

- [ ] **Step 1: Failing tests.** The Review Focus tests 1–3 here:
  `TestAConfirmRunTwiceMakesStockOnce`, `TestOneBadLineConfirmsNothing`,
  `TestReceivedApartFromBilled`. Then the parity test the owner asked for (#7068, "full
  parity"): `TestTheSameInvoiceFlowForFilamentAndHardware` runs one table of steps (create
  draft, set lines, read candidates, adopt one, confirm, read the price sheet, read the
  line's `made`) on a filament item and on a hardware item and checks the same shape of
  answer for each. Then `TestAMixedInvoiceIsOneTransaction` (the proof's §5.1 invoice: two
  spools, 5 reams, 50 NTAG, a label printer, its 24-month plan covering it), and the
  ported cases of `test_invoice_confirm.py` by name.
- [ ] **Step 2–4:** FAIL, implement, PASS. Update `docs/inventory-model/README.md` §5.1 only
  if the Go run differs from its diagram (it must not).
- [ ] **Step 5: Commit** `feat(inventory): one confirm for every invoice line (#9006, K3 4e/9)`.

---

## Layer 5 — `feat/6949-k3-5-forwarders`

### Task 9: Every purchasing route forwards to Go; the Python stores go

**Files:**
- Modify: `api/filament_purchasing.py`, `api/filament.py` (`/metrics/purchasing` stays
  Python until Task 13; `/cost-per-kg` until Task 13), `api/inventory.py` (offers),
  `filament/component.py`, `inventory/component.py`, `filament/purchasing_models.py` (the
  filament projections), `filament/spools.py` `detail` (reads its invoice line through the
  renamed tables), `filament/bb_sync_plan.py`, `bb_sync_results.py`, `bambuddy_pull.py`
  (`suppliers`, and offers whose item is `filament_spool` only, D16), `filament/metrics_store.py`
  (`_read` joins the renamed tables)
- Delete: `filament/invoices.py`, `filament/suppliers.py` (keep `link_bb_on` as a Go
  activity `inventory.SupplierLinkBambuddy` called by the pull), `inventory/offers.py`
- Modify: `tests/test_no_python_stock_writes.py` (no Python file in `inventory/` or
  `filament/` writes a purchasing table; the list of tables grows by `suppliers`,
  `supplier_offers`, `offer_price_points`, `invoices`, `invoice_lines`,
  `invoice_line_links`)
- Test: `backend/tests/api/test_filament_purchasing.py` (kept, now against the
  forwarders, with Go in the test stack as K1 Task 13 set up), `backend/tests/api/test_inventory.py`

Each route: parse, `forward(inventory, "<Activity>", <pydantic model>, key=…, subject=…)`
or `inventory.core.read(…)`, then the filament projection for the `/filament/*` paths
(`type_id` from the item, `supplier_product_id` = `offer_id`, `proposed_type` =
`proposed_item.spool_type`, `update_spool_ids` = the adopted units' spools, `spool_ids` =
the made units' spools). The file upload stays in Python (the blob API, #7958): it stores
the blob, then forwards `InvoiceSetFile` with the key. After a confirm, Python starts the
profile fetches for `new_type_ids` and runs `nudge_after_write`, as today.

- [ ] **Step 1:** Run the kept API tests against the forwarders — FAIL where a store is
  gone.
- [ ] **Step 2:** Implement the forwarders; delete the stores.
- [ ] **Step 3:** Run `test_filament_purchasing.py`, `test_inventory.py`,
  `test_spool_detail.py`, `test_bb_sync_plan.py`, `test_bb_sync_results.py`,
  `test_bambuddy_pull*.py`, `test_no_python_stock_writes.py` — PASS. Add
  `test_a_hardware_offer_never_reaches_bambuddy`.
- [ ] **Step 4:** Job cost before and after (ruling 5): run the read of
  `orders/costs.py` over the last 30 days' orders on a copy of prod's data shape (the
  fixture in `backend/tests/fixtures/`) before and after layers 2–5; the PR body shows the
  table. No order's cost may change, because spool `cost_per_kg` is unchanged.
- [ ] **Step 5: Commit** `refactor(inventory): purchasing routes forward to Go (#9006, K3 5/9)`.

---

## Layer 6 — `feat/6949-k3-6-amend-links`

### Task 10: Amend and re-spread

**Files:** Create `store/amend.go`; Modify `activities/purchasing.go`; Python
`api/filament_purchasing.py` + `api/inventory_purchasing.py` (new `/inventory/invoices/{id}/amend`);
Test `store/amend_test.go`.

**Interfaces:** activity `inventory.InvoiceAmend` (body `{subtotal, tax, shipping, lines:
[new InvoiceLineIn], respread: bool}`) → `wire.InvoiceDetail` plus `changed: [{kind:
"lot"|"unit"|"spool", id, old_unit_cost, new_unit_cost}]`. Read route
`GET /invoices/review` (the back-fill review query of §6.7: header subtotal or tax off the
lines by more than the tolerance, or the note starts `Not filament:`).

Without `respread`: confirmed lines keep `allocated_cost`; only the new header tax and
shipping that no line holds yet are spread, over the new lines only; the reconcile runs
again; the new lines confirm as Task 8 does. With `respread`: every line is re-allocated,
each changed lot, unit and spool gets its new unit cost (spool `cost_per_kg` too), and
`changed` lists them for "Re-cost past uses" (K1's `inventory.Recost`). Each amend writes one
activity entry with the old and new allocation per line (an `inventory_operations` result).

- [ ] **Step 1: Failing tests** `TestAnAmendLeavesConfirmedLinesAlone` (the Micro Center
  case of §6.7: $171.12 filament confirmed, then an H2C line, full header; the filament
  spools' `cost_per_kg` unchanged), `TestReSpreadReportsWhatChanged`,
  `TestAnAmendThatDoesNotReconcileIsRefused`, `TestTheReviewListsTheNotFilamentInvoices`.
- [ ] **Step 2–4:** FAIL, implement, PASS.
- [ ] **Step 5: Commit** `feat(inventory): amend a confirmed invoice (#9006, K3 6a/9)`.

### Task 11: Line links and their consumer rows; order purchases

**Files:** Create `store/line_links.go`; Modify `store/confirm.go` (`WriteConsumers`),
`backend/scadbuddy/orders/` purchase record (`order_purchase_record` route) to take
`invoice_line_id`; Test `store/line_links_test.go`,
`backend/tests/orders/test_purchases.py::test_a_purchase_with_a_line_writes_no_second_entry`.

**Interfaces:** activities `inventory.LineLinkSet` (body `{line_id, links: [{entity_id,
share?}]}`, replaces the line's links) ; read `GET /invoice-lines/{id}/links`,
`GET /entities/{id}/invoice-lines` (the "bought on" read for any entity page).

Who reads a share (§6.7), by the linked entity's kind, only for a confirmed `expense` line:
a printer or a printer's unit → a `printer_maintenance_events` row (task = the line's
description, `consumables` = the share); an order or an order item → an
`order_cost_entries` row, kind `material`, source `invoice_line:<id>` (through
`internal/ordercosts`); anything else → none. A link change deletes the row it wrote and
writes the new one in the same transaction; a closed order's entry is replaced and an
`order_events` row records it. Shares default to equal, by `money.Spread`. A purchase
recorded with a line points its `cost_entry_id` at the line's entry and writes no second
one.

- [ ] **Step 1: Failing tests** `TestALinkMoveReplacesTheConsumerRow`,
  `TestAStockLineLinkWritesNoConsumer`, `TestSharesSplitTheLine` ($10 over 3: 3.3334,
  3.3333, 3.3333), `TestAClosedOrdersEntryIsReplacedAndLogged`.
- [ ] **Step 2–4:** FAIL, implement, forward (`PUT /inventory/invoice-lines/{id}/links`),
  PASS.
- [ ] **Step 5: Commit** `feat(inventory): invoice line links to any entity (#9006, K3 6b/9)`.

---

## Layer 7 — `feat/6949-k3-7-shopping-metrics`

### Task 12: Shopping list for every item

**Files:** Create `store/shopping.go`; Modify `filament/shopping.py` (only
`add_for_empty_on` stays, on the renamed `shopping_items`, because it runs inside the spool
ledger's transaction; R-K3-7); the routes `/inventory/shopping-list` and the
`/filament/shopping-list` forwarders.

**Interfaces:** activities `inventory.ShoppingAdd`, `ShoppingUpdate`, `ShoppingRemove`,
`ShoppingClear`; read `GET /shopping-list?status`. A row names an item (and optionally an
offer) or free text; a filament row's text is read from its item's spool type. When a
`use`, `retire` or `count` move leaves an item with `shopping_auto_add` at or under its
`low_stock`, the same Go transaction adds one pending row, unless one is pending
(advisory lock on the item, as `add_for_empty_on` does).

- [ ] **Step 1: Failing tests** port `test_shopping.py`; add
  `TestLowStockAddsOneRow`, `TestAPendingRowIsNotAddedTwice`,
  `TestAFilamentRowReadsItsText`.
- [ ] **Step 2–4:** FAIL, implement, PASS. `test_shopping_auto.py` (the spool rule) still
  passes on Python's kept path.
- [ ] **Step 5: Commit** `feat(inventory): one shopping list for every item (#9006, K3 7a/9)`.

### Task 13: Purchasing metrics and cost per unit

**Files:** Create `store/purchasing_metrics.go`; Modify `api/filament.py`
(`/metrics/purchasing`, `/cost-per-kg` forward), new `/inventory/metrics/purchasing`,
`/inventory/cost-per-unit`; Delete `filament/cost_calc.py`, the purchasing half of
`metrics_store.py`.

**Interfaces:** read `GET /metrics/purchasing?since&until` → price per unit of measure per
item per supplier per currency, and spend by month, supplier and kind (the filament form
keeps `price_per_kg`); `GET /cost-per-unit?price&tax&shipping&quantity&pack_size&uom`
(per kg is the form for `uom=g`; `CostTooHigh` at 10^8).

- [ ] **Step 1: Failing tests** port `test_filament_metrics.py` purchasing cases and
  `test_cost_calc.py`; add `TestSpendGroupsByKind`.
- [ ] **Step 2–4:** FAIL, implement, PASS.
- [ ] **Step 5: Commit** `feat(inventory): purchasing metrics and cost per unit for every item (#9006, K3 7b/9)`.

---

## Layer 8 — `feat/6949-k3-8-purchasing-ui`

Load `frontend-design:frontend-design` before this layer (memory).

### Task 14: The purchasing pages at `/inventory/*`

**Files:**
- Move: `pages/filament/{InvoicesTab,InvoicePage,SuppliersTab,SupplierPage,ShoppingListTab}.tsx`
  and `components/filament/purchasing/` → `pages/inventory/purchasing/` and
  `components/inventory/purchasing/`; the purchasing half of `MetricsTab` →
  `pages/inventory/purchasing/PurchasingMetrics.tsx`
- Create: `frontend/src/api/purchasing.ts` (generic client; `filamentPurchasing.ts` goes)
- Modify: `App.tsx` (routes `/inventory/invoices`, `/inventory/invoices/:id`,
  `/inventory/suppliers`, `/inventory/suppliers/:id`, `/inventory/shopping-list`,
  `/inventory/metrics/purchasing`; each `/filament/…` purchasing path redirects with its
  id), `pages/filament/tabs.ts` (the purchasing tabs link out),
  `test-fixtures/filament/ui-paths.json`, the mocks (`mocks/features/purchasing.ts`
  replaces `filamentPurchasing.ts`), `e2e/filament-purchasing.spec.ts` →
  `e2e/purchasing.spec.ts`
- Test: `InvoiceLinesTable.test.tsx`, `invoiceLines.test.ts`, `PricePanel.test.tsx`,
  `e2e/purchasing.spec.ts`

What changes for the person:
- **The line editor** takes any item: an item picker (search over every kind), "New item"
  (opens the kind's fields; a filament kind opens today's spool type fields), the line
  `kind` (Stock, Expense, Asset), packs billed, pack size (from the offer), units received
  (defaults to billed; a difference shows "1 free" or "1 short"), and the adopt picker
  (today's `SpoolMatchPicker`, generalised to lots and units). No column is filament only.
- **A confirmed line** lists what it made (lots, units, spools, the term instance) with
  links, its unit cost, and its links to other entities, which can still change.
- **Candidates** show per line, as today, for every kind.
- **Amend** on a confirmed invoice: add lines, re-enter the header, choose "Keep confirmed
  lines" or "Re-spread over all lines"; the result lists what changed with "Re-cost past
  uses".
- **The supplier page** lists every offer of any kind with "Add product" for any item, and
  the price sheet for every offer.
- **The item page** (`ItemOffers.tsx`) gets the price panel per offer (history, per pack
  and per unit of measure, sparkline, "Use as default cost"), parity row 2's price part.
- **A lot, unit or spool page** shows "Bought on" its line, with unit cost (row 29).
- **The shopping list** takes any item.

- [ ] **Step 1: Failing tests.** `InvoiceLinesTable.test.tsx`: "a hardware line picks its
  item and shows billed 100 for 2 packs of 50"; "units received 11 for 10 billed shows 1
  free"; "a confirmed hardware line lists its lot". `e2e/purchasing.spec.ts`: the parity
  scenario of Task 8 in the browser, once for filament and once for hardware, against the
  mocks; "the old invoice path redirects".
- [ ] **Step 2–4:** FAIL, implement, PASS: `pnpm lint && pnpm typecheck && pnpm test &&
  pnpm exec playwright test e2e/purchasing.spec.ts`.
- [ ] **Step 5: Commit** `feat(inventory): the purchasing pages for every item (#9006, K3 8/9)`.

---

## Layer 9 — `feat/6949-k3-9-agent-docs`

### Task 15: Generic agent tools, aliases, the skill and the import prompt

**Files:**
- Create: `agent/src/tools/purchasing.ts` (`supplier_list`, `supplier_upsert`,
  `supplier_stats`, `offer_list`, `offer_upsert`, `price_list`, `price_add`,
  `price_delete`, `price_sheet`, `invoice_list`, `invoice_get`, `invoice_candidates`,
  `invoice_upsert`, `invoice_confirm`, `invoice_amend`, `invoice_line_links_set`,
  `invoice_delete`, `invoice_review`, `shopping_list`, `shopping_add`, `shopping_update`,
  `shopping_remove`, `purchasing_metrics`, `cost_per_unit`), each on the
  `/api/v1/inventory/*` route, each write with `keyed(callKey, …)`
- Modify: `agent/src/tools/filamentPurchasing.ts` (each `filament_*` purchasing tool is an
  alias: the same handler, its description starts "Alias of `<name>` for one release"),
  `agent/src/tools/filament.ts` (`filament_purchasing_metrics`, `filament_cost_per_kg`
  aliases), `agent/src/tools/inventory.ts` (`inventory_offer_*` become aliases of
  `offer_*`), `agent/src/tools/index.ts`, `agent/src/tools/coverage.ts`,
  `agent/src/filament/invoiceImportPrompt.ts` (the generic tools; any kind; "a good that is
  not filament is made only at the person's yes")
- Create: `plugins/scadbuddy/skills/purchasing/SKILL.md` (the invoice import for every
  item, candidates, confirm, amend, links); Modify `plugins/scadbuddy/skills/filament/SKILL.md`
  ("Import an invoice" points at the `purchasing` skill; the #7648 section goes);
  `plugins/scadbuddy/.claude-plugin/plugin.json` version bump
- Test: `agent/test/purchasing.test.ts` ("every alias calls its tool's route",
  "invoice_confirm sends one key", "the prompt names no filament-only tool"),
  `agent/test/coverage.test.ts`

- [ ] **Steps:** failing tests, implement, `cd agent && pnpm lint && pnpm typecheck &&
  pnpm exec vitest run test/purchasing.test.ts test/coverage.test.ts`, commit
  `feat(agent): purchasing tools for every item; filament names are aliases (#9006, K3 9a/9)`.

### Task 16: Docs

**Files:** `docs/features/inventory.md` (Purchasing section: the one line model, confirm,
amend, links, shopping, metrics), `docs/features/spools-and-filament.md` (purchasing points
at it), `docs/architecture/data.md` (the renamed tables), `tools/go/core/README.md`
("Where it differs" for each ported route), the spec §11 table's "Phase" column for the
rows K3 closed (dated), and a follow-up issue that drops the compatibility views and the
aliases after one release.

- [ ] **Steps:** write, run `markdownlint-cli2` on the changed files, commit
  `docs(inventory): purchasing for every item (#9006, K3 9b/9)`.

---

## Parity table: where each purchasing row of spec §11 lands

| Row | Feature | K3 task |
|---|---|---|
| 2 (price part) | Price panel per offer, history, "Use as default cost" | 3, 14 |
| 3 | Cost per unit of measure | 13 |
| 18 | Suppliers list with stats for every kind | 3, 14 |
| 19 | Supplier page: every offer, "Add product" for any item | 3, 14 |
| 20 | One offer table | 2, 3 |
| 21 | One price point table; invoice source for every item | 2, 8 |
| 22 | Price sheet for every offer | 3, 14 |
| 23 | Invoices list at `/inventory/invoices` | 14 |
| 24 | Invoice file for every invoice | 9, 14 |
| 25 | Invoice page | 5, 14 |
| 26 | Lines editor, one line model | 2, 5, 14 |
| 27 | Candidates for every line | 6, 14 |
| 28 | One confirm | 7, 8 |
| 29 | Links to what a line made; "Bought on" | 5, 11, 14 |
| 30 | File preview | 14 |
| 31 | Invoice import | 15 (tools and prompt); the flow is #8774 |
| 32 | Amend; back-fill | 10 (amend, review query); the back-fill flow is #8774 or its follow-up |
| 34 | Purchasing metrics | 13, 14 |
| 38 | Shopping list | 2, 12, 14 |
| 46 | Agent tools | 15 |
| 47 | The skill | 15 |

## Rulings (R-K3-n, made in this plan; recorded on #9006)

- **R-K3-1. K2 part first.** K3 needs from K2 only `receive.service_term` and writing a
  `covers` relation (Task 1). `life.term`, `retire.term_end`, `unit_uses`, the handler
  cache and the schedule stay in K2. A term instance made in K3 has no life value until K2.
- **R-K3-2. Rename, with views for one release.** The tables keep their ids and are
  renamed; compatibility views cover the roll (Task 2 step 9), as #6960 did for phase 1.
- **R-K3-3. Every spool is a unit now.** The migration gives each spool a unit, and
  `filament.receive` makes new ones. Until K4, the spool row stays the source for grams,
  place and archive; the unit holds what was bought (cost paid, line, received date). A
  filament unit's status is read from its spool. Nothing else writes a filament unit until
  K4.
- **R-K3-4. `cost_per_kg` stays the job cost's source.** It is written from the unit cost at
  confirm and amend; a person's edit stays theirs. So no order's job cost moves in K3
  (Task 9 step 4).
- **R-K3-5. Materials and subtypes stay filament catalog rows in K3.** Making them kinds
  (ruling 6, row 10) goes with the catalog UI in K5; the filament item's kind is `filament`.
- **R-K3-6. The purchasing pages move in K3; the rest of Filament moves in K5.** Purchasing
  is not the spool workflow, and the owner's complaint is about invoice lines and price
  sheets.
- **R-K3-7. The spool auto-add stays Python until K4.** It runs inside the spool ledger's
  transaction; the item `low_stock` auto-add is Go (Task 12).
- **R-K3-8. Tool aliases are the same handler under the old name** for one release; a
  follow-up issue removes them with the views.
- **R-K3-9. The file upload stays in Python** (the blob API, #7958); Go records the key.
- **R-K3-10. Secure defaults.** No new caller, role or grant: Go uses the `inventory`
  caller. Every write takes an `Idempotency-Key`. A product URL that is not `http(s)` is
  never served as a link (it goes to the note).

## Self-review

- **Spec coverage.** §9 K3: suppliers (3), offers (3), price points (3, 8), invoices (5),
  the one line model (2, 5), `filament.receive` (7), the Python confirm as a forwarder in the
  same deploy (9). §6.5: renames (2), SKU per item (3), Bambuddy rule (9), shopping list
  (12). §6.7: confirm (8), billed and received (8), links and consumers (11), order
  purchases (11), links after confirm (11), amend (10), import tools (15), renamed paths and
  tools (9, 14, 15). The import and back-fill flows are #8774's (stated above).
- **Type names.** `wire.ReceiveTerm`, `Stock.ReceiveTerm`, `Stock.Cover`,
  `wire.ProposedItem`, `wire.LineCandidates`, `Stock.CreateSpool`, `Stock.AdoptSpool`,
  `Stock.CreateSpoolType`, `store.WriteConsumers`, `money.Spread`, `money.TaxPerLine`,
  `money.Allocate`, `inventory.InvoiceConfirm`, `inventory.InvoiceAmend`,
  `inventory.LineLinkSet` are spelt the same in every task.
- **Proportion.** Signatures, test names and values only; the bodies are the
  implementer's.
