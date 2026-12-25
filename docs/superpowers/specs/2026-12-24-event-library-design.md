# The event library, and an event for everything that happens

Epic: #9516. Issue: #11613, the base of its first group of parts. Date: 2026-12-24. Base:
main at `1bd5aafc`. It builds on the event kind registry
([spec](2026-12-14-event-kind-registry-triggers-design.md)).

## 1. Goal

The owner, 2026-12-24: "we need to raise events for all the things that happen in the system.
And build an event library."

- Each thing that happens raises an event, in the transaction that makes it happen.
- One list, the event library, describes every event: its name, what it means, the facts it
  carries, and whether a flow can start on it. The app shows it (#11614).
- A new table cannot leave this behind: a test fails until the table names its event.

"Event library" is read here as that list. Reading it as a code package for programs outside
ScadBuddy would lead to another design, and nothing in the ask points there.

## 2. What exists (measured on `1bd5aafc`)

- The bus is the `events` table plus a `NOTIFY` (`backend/scadbuddy/core/pg_events.py`, Go's
  `tools/go/core/internal/bus`). Typed kinds are models in `core/events.py`; any other valid
  kind passes as an opaque event.
- A migrated database has 344 tables. By `backend/tests/core/event_coverage.py`, 142 are
  plumbing, caches or parts of another row. Of the other 202, 49 raised an event before this
  change and 153 did not. Most of the 49 say only that a row changed.
- `emit` publishes after the commit from a queue in memory, so a process that stops first
  loses the event (#11622). A Postgres trigger that calls `scadbuddy_publish_event` cannot
  lose it, and no writer, Python's or Go's, can skip it (#9429).
- The registry (`core/event_kinds.py`) held only the kinds a flow can start on.

## 3. Design

### 3.1 The library

- `core/event_kinds.py` `EventKindSpec` gains `area` and `about`. It stays the one list of the
  kinds a flow can start on.
- `core/event_library.py` `BUS_KINDS` describes each other kind on the bus. A typed kind's
  facts are read from its model. `library()` joins both lists.
- Four kinds that a flow starts on are made from another bus kind (`render.finished` from
  `job.done`, `print.finished` and `print.failed` from `print.outcome`, `model.changed` from
  `version.committed`). The bus kind's entry names them in `starts`.
- Tests hold the list to what is raised: the typed kinds, the kinds that Postgres functions
  publish, and, through the shared vectors, the kinds that Go's `bus.Publish` and
  `bus.PublishIn` calls name.

### 3.2 `scadbuddy_row_event`

A trigger function for any table. Its arguments are the kind, a JSON object from fact name to
column, the columns whose change is no news, and, for a table that is part of another row, the
part's name.

- **Payload:** the named facts, `action`, `changed` and `retention_seconds` (30 days, as
  `spool.changed`). `changed` names columns. No value goes on the bus that the trigger does
  not name as a fact, and facts are ids and statuses: a reader reads the row through its API,
  as for every kind. A fact named `status` holds the status the row just got and is null when
  the status did not change, so a trigger that matches on it fires once.
- **When:** a deferred constraint trigger, so it runs at commit. An update that changes
  nothing, or only `updated_at` and the quiet columns, raises nothing.
- **How it reaches the log:** the trigger leaves the event in `event_outbox`, in the writer's
  transaction, and each API replica's bus moves the waiting events to the log in transactions
  of its own (`scadbuddy_relay_events`, `core/pg_events.py`). A trigger that published to the
  log itself would take the log's lock after the transaction's rows. Writers that publish
  first (`bus.HoldLog`, `hold_event_log`) take that lock before their rows, so the two would
  deadlock over a row both write.
- **One event for a row:** a customer's contact raises `customer.changed` with
  `changed: ["contacts"]`. The changes of a row and its parts in one transaction join in one
  event, in whatever order they were written: a merge that moves a customer's contacts and then
  archives it raises one `archived`. Two actions other than `updated` stay two events.
- **Visitors:** a transaction that a storefront visitor's request opens sets
  `scadbuddy.visitor`. Its events say `visitor: true`, and `flow_triggers/events.py` fires
  nothing on them: a visitor never starts the owner's flows (#5282).
- **Migrations** run in one transaction, in which a pending deferred trigger refuses a later
  `ALTER TABLE` of its table. `migrate` therefore sets constraints immediate.

### 3.3 Coverage

`backend/tests/core/event_coverage.py` puts each table in one of three lists: `RAISED` (the
kinds that announce it), `GAPS` (the issue that will add one) or `SILENT` (why it needs none).
`test_event_library.py` compares them with the migrated database, and each
`scadbuddy_row_event` trigger with its kind's facts. CI runs it for a change that only adds a
migration too (`.github/scripts/migration-tests.sh` finds it by its catalog query).

## 4. Add an event

1. In a new migration, one trigger on the table:

   ```sql
   CREATE CONSTRAINT TRIGGER suppliers_event AFTER INSERT OR UPDATE OR DELETE ON suppliers
   DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
   EXECUTE FUNCTION scadbuddy_row_event('supplier.changed', '{"supplier_id": "id"}');
   ```

2. In the feature's `event_kinds.py`, a `RowFacts` model with the same facts and a
   `row_event` entry. A flow can now start on it.
3. In `event_coverage.py`, move the table to `RAISED`.
4. Write the shared vectors again: `UPDATE_EVENT_STREAM_VECTORS=1 uv run --frozen pytest
   tests/test_event_stream_vectors.py`.

A table that is already a ledger, with a row per thing that happened (`filament_spool_events`,
`order_events`), raises one event per row and carries the row's kind as a fact.

## 5. Out of scope

- Events for the tables in `GAPS`: #11615 to #11621.
- Events that a crash can lose: #11622. A durable cursor for flow triggers: #11522.
- Activity as a projection of the log: the rest of #9516.
