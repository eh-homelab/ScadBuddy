# Costing plumbing: one cost answer, spool events on the bus, a price book that follows

Date: 2026-12-01. Status: approved by the owner on 2026-12-01, with every change in scope
("ALL changes"): phase 1 is the plumbing, phase 2 moves every caller onto it.

## Intent

ScadBuddy answers "what does this material cost" in many places, by different rules.
The price book copies the cost of the highest-numbered spool that has a cost, and only
when a person runs the import. A type has whatever cost was typed or copied. Spool value
left is computed three times with different fallbacks and rounding. "Newest price point"
is chosen five times with different tie orders. Go and Python both do the cost-per-kg
arithmetic. "Later" below lists them.

The owner wants one way to gather price data, used everywhere. Phase 1 is the
plumbing: the one place that answers, the way Python reaches it (a Temporal Standalone
Activity), and the event that keeps the price book current. Phase 2 moves every caller
onto it and deletes each caller's own rule, one PR per caller group.

## Goals

1. One Go package, `tools/go/core/internal/costing`, answers the cost per kg of a
   filament by a configured method. Its rule, fallbacks and rounding are written once.
2. Go code calls it in-process. Python calls it as the Temporal Standalone Activity
   `inventory.Cost`, through the existing `InventoryCore` client.
3. Every spool ledger row publishes a bus event in the writer's transaction.
4. A durable subscriber in core reacts to those events by running the price-book import,
   and the import takes every cost from `inventory.Cost`. No person has to run it.
5. The method is a setting: `average` by default, `newest` as today.

6. Phase 2: every place listed in "Phase 2" reads its cost from `costing` and keeps no
   rule of its own.

## Non-goals

- Re-pricing an accepted quote. An accepted quote keeps its price (already true:
  nothing re-prices `order_item_quotes`), whatever a later cost change does.
- Pricing a quote by the specific spool that will print it. Quotes read the price book,
  which phase 1 keeps current. Job cost (phase 2) uses the spools that actually printed.

## Anti-goals

- A second event table, socket or channel. Spool events go on the existing bus
  (`events`, `scadbuddy_events`).
- A cost rule in Python. Python asks Go.
- Two copies of the book-row matching. The import keeps it, in one place.
- Overwriting a price a person set by hand.

## What exists, that this builds on

- **Publish in the writer's transaction:** the SQL function `scadbuddy_publish_event`
  (migration `20261126T0308Z_property_history_events.sql`) takes the event log's lock,
  inserts into `events` and sends the NOTIFY. A trigger calls it. A trigger-published
  kind is not in `core/events.py` or `bus/kinds.go`: it decodes as an `OpaqueEvent`,
  which is the only event that may carry `retention_seconds` (`entity_property.changed`
  and `handler_config.changed` work this way).
- **A durable subscriber:** `tools/go/core/internal/history` reads `events` from its row
  in `event_subscribers` (`FOR UPDATE SKIP LOCKED`, so one replica applies at a time),
  and `main.go` starts it on every replica.
- **Python to Go:** `backend/scadbuddy/inventory/core_client.py` `InventoryCore` starts
  `inventory.<Name>` on `SCADBUDDY_TEMPORAL_TASK_QUEUE_INVENTORY` as a standalone
  activity. Go registers them in `internal/inventory/activities/register.go`.
- **Go to Python:** core's workflow `LibraryRun` (`internal/libraryrun`) runs a Python
  activity on the `library` queue (used by `filamentpresets/writes.go` and
  `unknowntrays/resolve.go`).
- **Every spool change writes a ledger row:** Python `filament/ledger.py` `record` and
  Go `internal/inventory/store/spools.go` `record` are the only writers of
  `filament_spool_events`. Edits, cost edits included, write `edited` rows.
- **The import** (`orders/spool_import.py` `import_spools`): `spool_groups` groups the
  unarchived spools by effective material, subtype, brand and `#RRGGBBAA` (spools with
  no colour are grouped by colour name and skipped, `_skip_reason` `no_colour`);
  `_matches` finds each group's book row by its spool links first (`spool_ids`,
  `_linked`), then by identity; it inserts a row for a group with none, with its look,
  and keeps a person's look (`colour_source` `manual`). Today it prices each group at
  the cost of its highest-numbered priced spool (`max(priced)`).
- **Go reads settings** with `SELECT value FROM settings WHERE name = $1`
  (`labelprint/routes.go`). The bus already carries `settings.changed` with the names.

## Approaches considered

- **A. Go answers the cost; the Go subscriber starts the existing Python import, which
  asks Go for each cost (chosen).** The cost rule moves to Go. The book-row matching,
  look and links stay in the one place that has them. The import becomes the first
  Python caller of `inventory.Cost`.
- **B. The Go subscriber writes the book itself.** The reviewer found that this needs a
  second copy of `_matches` (links first, recoloured rows, colourless groups) and of the
  insert's look. Two copies would disagree and make duplicate rows. Rejected.
- **C. A shared Python module for the cost rule.** Rejected: no new Python logic, and
  Go already owns purchasing.

## Design

### 1. `internal/costing` (Go)

```go
type Method string // "average" | "newest"

type Query struct {
    SpoolIDs []uuid.UUID // the spools of one group, or one spool
    Method   Method      // empty: the setting price_book_spool_cost
    Keep     *string     // the book's cost; nil: none (JSON `keep`, omitted when nil)
}

type Answer struct {
    CostPerKg *string // a decimal string, 4 places; nil when no spool gives a cost
    Currency  string  // the shop's
    Method    Method
    Source    string  // "spools" | "spool" | "type" | "default"
    Priced    int     // how many spools gave a cost
}

func Cost(ctx context.Context, db Querier, q Query) (Answer, error)
func Costs(ctx context.Context, db Querier, qs []Query) ([]Answer, error) // one read
```

The caller names the spools. The grouping stays where it is (Python `spool_groups`), so
the rule for "which spools are one filament" is not written twice.

- **Each spool's cost (the owner's rule of 2026-12-01):** its own `cost_per_kg` when it
  is above 0, else its type's default price (`filament_spool_types.cost_per_kg`), else
  the setting `filament_default_cost_per_kg`. A $0 spool (a gift) is real on its invoice
  and its spool row, and costing falls back for it, so a gift never prices a colour at
  0. Archived spools are left out. Every unarchived spool now has a cost.
- **`average`:** the mean cost per kg weighted by each spool's `grams_left`. A spool
  with no `grams_left`, or 0, weighs 0. When every weight is 0, the plain mean.
- **`newest`:** the cost of the highest-numbered spool that has a cost (today's rule).
- **`Source`:** `spool`, `type` or `default` for one spool; `spools` for several.
  `CostPerKg` is nil only when the chain ends with no value (no spool, type or setting
  cost); the import then leaves that row's cost alone.
- **Rounding:** 4 places, half-even, once, at the end (the `cost_per_kg` columns are
  `numeric(12,4)`).
- **`Keep`:** when the rounded cost is less than `KeepTolerance` (0.01 per kg, an exact
  `big.Rat` compare) from `Keep`, `CostPerKg` is `Keep` unchanged. The import sends each
  matched book row's cost as `Keep`, so a change of less than a cent per kg (rounding, or a
  print from spools of one price) does not reprice a colour. The storefront slice key holds no
  cost (plan phase 2 item 1), so a cost that moves keeps every storefront slice.
- **`Currency`:** the setting `orders_currency` when its row holds a non-empty string, as
  `store.ShopCurrency` reads it; else the shop default; else `USD`.

### 2. `inventory.Cost` (the activity)

- Registered in `register.go` as `inventory.Cost`. It takes `{"queries": [Query…]}`
  and answers `{"answers": [Answer…]}` in the same order, from one database read
  (`Costs`). It reads only: no idempotency key, no `crud_requests` row.
- Python: `InventoryCore.costs(queries) -> list[CostAnswer]`. It starts the activity
  with a fresh id per call (`inventory.Cost:<uuid4>`), so it never attaches to another
  call; `start_to_close` 10 s, `schedule_to_close` 30 s; it waits for the result. Go or
  Temporal out of reach is the client's existing 503 `inventory_unavailable`.

### 3. Spool events on the bus

A new migration:

- A trigger `AFTER INSERT ON filament_spool_events FOR EACH ROW` calls
  `scadbuddy_publish_event('spool.changed', {"spool_id", "event_id", "event_kind",
  "retention_seconds": 0})` for **every** ledger kind. The owner wants spool events on
  the bus, and `average` depends on grams, which uses and weighings change. A retry
  that inserts nothing (`ON CONFLICT DO NOTHING`) fires no trigger.
- A trigger `AFTER INSERT OR UPDATE ON filament_spool_types FOR EACH ROW` (an update
  only when the cost, material, subtype, brand or colour changed) publishes
  `spool_type.changed` `{"type_id", "retention_seconds": 0}`. A spool with no cost of
  its own takes its type's. A `type_id` of null means "every group" (the migration's
  first event, below).
- Both are opaque kinds, as the existing trigger kinds are: they are not added to
  `core/events.py` or `bus/kinds.go`, because a typed event cannot carry
  `retention_seconds`.
- `retention_seconds: 0` keeps them forever, so the ledger can later be rebuilt from
  the bus (the owner's direction of 2026-11-30). The rows are small (ids only).
- Cost of the lock: each ledger insert now holds the event log's advisory lock until
  its commit, as every property write already does. Ledger writes are per plate, per
  weighing, per tray change and per edit, not per report.

### 4. The `price_book` subscriber (Go)

- `internal/pricebook`, a copy of `internal/history`'s cursor loop under the
  `event_subscribers` name `price_book`. `main.go` starts it on every replica beside
  `history.Run`.
- It reads `spool.changed`, `spool_type.changed` and `settings.changed` events after
  its cursor. `settings.changed` names only a section, not the settings, so it counts
  when its section is `connection` (the section `SettingsStore.save` publishes, which
  holds every price setting) or it names none. The print dialog's sections only move the
  cursor.
- After a failed import or another error it waits the poll interval, doubling with each
  failure in a row up to 5 min; a success starts the count again.
- When a batch holds any of them, and `price_book_auto_update` is on, it runs the
  import through `LibraryRun` (`libraryrun.Starter.Run`, which waits for the result) as
  the Python activity `price_book_import`, with the workflow id
  `price-book-import:<the batch's last seq>`. It moves its cursor in the same
  transaction that holds the cursor's row lock, only after the run succeeded. The row
  lock lets one replica apply at a time, so runs follow one another, and each run reads
  the spools after every event of its batch committed. A failed run moves no cursor:
  the next poll runs the batch again (the import is idempotent).
- **First start:** the migration inserts the `price_book` row with its cursor at the
  current `max(seq)`, so it replays nothing, and publishes one `spool_type.changed`
  with no `type_id` after it. That event starts one import, so every row moves to
  `average` once at deploy.
- With `price_book_auto_update` off it moves its cursor and starts nothing. Turning it
  on is a `settings.changed` event, which starts one import.

### 5. The import (Python, changed)

- `import_spools` keeps its grouping, matching, look and links.
- For the cost, it sends every priced group's spool ids to `InventoryCore.costs` in one
  call and uses each answer. A nil answer leaves the row's cost alone. The report shows
  the method and, as today, the min and max of the group's spool costs.
- The `price_book_import` activity runs it on the `library` queue, in the API process,
  as `system:price-book` (the actor). `POST /orders/price-book/import-spools` and the
  agent's `price_book_import_spools` run the same code.
- **A price set by hand stays.** A new column `filaments.cost_source` (`import` or
  `manual`, default `import`; the migration sets a row no import linked, with no
  `spool_colour` and no `spool_ids`, to `manual`, and every other row to `import`). A person's edit
  of `cost_per_kg` (`orders/store.py` `update_filament`, `insert_filament` from the book
  UI and `price_book_set`) sets `manual`. The import never changes the cost of a
  `manual` row; its report lists those rows as `kept_manual`. A book edit can send
  `cost_source: "import"` to hand the row back, as `colour_source` does today.
- The import is the only automatic writer of the book (phase 2 item 5, #9301). A type
  save writes no row: it only looks up the row of the type's identity and sets
  `filament_id`, or nulls it. After the groups, in the same transaction, the import's type
  pass links every unarchived type to its identity's row, makes a row for a priced type
  the book lacks, and prices a row that only priced types hold by a `costing` type query
  (`TypeIDs`) in a second `costs` call after the groups' call; a core that refuses it leaves the types linked and not priced. A row spools matched is priced by its
  spools.

### 6. Settings

In `backend/scadbuddy/core/settings.py` and `core/setting_docs.py`, applied `live`:

- `price_book_spool_cost`: `average` (default) or `newest`.
- `price_book_auto_update`: on by default.

Go reads both by name.

## Tests

- Go `costing`: average weighted by grams, all weights 0, a $0 spool, a spool with no
  cost and a type cost, archived spools left out, `newest`, a single spool with no cost
  (default), rounding.
- Go `pricebook`: a batch with spool events starts one import; events during an open
  run start one more run after it ends; a batch with none starts nothing; the setting
  off starts nothing; the first start starts one.
- The migration: a ledger insert publishes one `spool.changed`; an `ON CONFLICT` retry
  publishes none; a type cost update publishes one `spool_type.changed`, an unrelated
  type edit none.
- Python: `InventoryCore.costs` starts `inventory.Cost` with a fresh id and returns the
  answers (a fake Temporal client, as the client's existing tests do). `import_spools`
  uses the answers, leaves a nil answer's row alone, and keeps a `manual` row.

## Zero-cost invoice lines (the owner's rule of 2026-12-01)

An invoice line may cost $0 (a gift, a free sample). It stays $0 on the invoice and on
its spools, so the invoice adds up to what was paid. The invoice confirm (Go
`store/confirm.go`, the invoice page in the frontend, the agent's
`filament_invoice_confirm`) prompts for two values for each $0 line:

- **The offer value**: what the pack is worth. The confirm writes it as the line's offer
  price point (source `invoice`), not $0, so "newest price" and the purchasing metrics
  never read a gift as the price.
- **The type's default price per kg**: prefilled with the offer value over the type's
  label grams, or the type's current cost when it has one. The confirm sets it on the
  type. Costing uses it as the spool's fallback.

A confirm of an invoice with a $0 line and no values answers 409
`zero_cost_line_needs_value`, with each such line's position, so the page and the agent
know what to ask. This is the first PR of phase 2.

## Phase 2: move every caller

Each item is one PR after phase 1. Each moves its callers onto `costing` (Go in-process,
Python through `InventoryCore.costs`, the browser through an API route that calls it)
and deletes its own rule. `costing` grows the query each one needs (a price point, an
item or lot, a use's cost), with its rule written once there:

- quotes and estimates (`orders/pricing.py`, `estimate.py`, `storefront/slice_price.py`);
- order job cost (`orders/costs.py`), then the spools that actually printed (from the
  ledger's `print_started` and `print_ended` rows);
- spool value left (`filament/spools.py` `summary`, `metrics_store.py`,
  `inventory.py` `summary`);
- the "newest price point" choosers and the cost-per-kg arithmetic copies;
- the type-to-book links (item 5: removed; the import's type pass and a `costing` type
  query replace them);
- the frontend helpers and mocks;
- general inventory items and lots;
- the ledger as a projection of the bus events.

## Calls made in this design (check these)

- The subscriber starts the Python import instead of writing the book (approach A).
- Every ledger kind publishes, not only cost changes.
- Spool events are kept forever.
- A hand-set book cost stays until a person hands it back (`cost_source`).
- One import at deploy, and one on each setting change.

## Calls left to the builder

- The activity's exact timeouts, within the bounds above.
- How the subscriber batches (the history subscriber's defaults are fine).
- The names of the new Python types.
