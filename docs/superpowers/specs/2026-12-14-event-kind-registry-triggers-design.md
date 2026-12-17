# Event kind registry and flow triggers on any registered kind

Issues: #10450 (register the ledger and costing kinds), #10449 (flow triggers accept any
registered kind). Epic: #9516 (events are the source of truth), whose design spec step
this registry seeds. Plan: `docs/superpowers/plans/2026-12-14-event-kind-registry-triggers.md`.
Date: 2026-12-14. Base: main at `5c587eefd`.

## 1. Goal

- One registry declares each event kind a flow trigger can name: its label, its payload
  model, the subjects a trigger can narrow it to, and the fields `match` may name.
- A flow trigger accepts any kind in the registry. A new kind is one registry entry. It
  needs no code in `flow_triggers`, the frontend or the agent.
- `spool.changed`, `spool_type.changed` and `price_settings.changed` are registry
  entries, so a flow can start on a spool ledger row, a spool type change or a price
  setting write.

## 2. What exists (measured on `5c587eefd`)

- Trigger kinds are the `EventKind` literal in `backend/scadbuddy/flow_triggers/models.py`.
  `SUBJECTS` and `MATCHABLE` in the same file say what each kind narrows to.
  `flow_triggers/events.py` `trigger_event` maps typed events only (`JobEvent`,
  `VersionCommitted`, `PrintOutcome`, `PrintBlocked`/`PrintUnblocked`, `OrderChanged`,
  `OrderItemChanged`). `trigger()` in `workflows/flow_tools.py` returns one typed class per
  kind and `None` for any other kind.
- Copies of the kind list: `frontend/src/components/flows/Triggers.tsx` (`EVENT_TEXT`,
  the kind select, `isOrderEvent`/`isBlockEvent`) and `agent/src/tools/flowTriggers.ts`
  (the zod `kind` enum, `subject.kind` enum and `match` shape).
- The three costing kinds are opaque bus events: Postgres triggers publish them through
  `scadbuddy_publish_event` (`20261201T1514Z_costing_bus.sql`,
  `20261205T1145Z_price_book_events_retention.sql`), with `retention_seconds` in the
  payload. `core/events.py` `decode_event` reads them as `OpaqueEvent`. Typed events are
  `extra="forbid"`, so they cannot carry `retention_seconds` (costing spec §3).
- Opaque events never reach the trigger listener: `InProcessEventBus.deliver` skips
  `add_listener` listeners for an `OpaqueEvent`, and `listen_for_triggers` uses
  `add_listener`.
- Go has no trigger kind list. `tools/go/core/internal/bus/kinds.go` lists typed kinds
  only. `internal/pricebook` reads the costing kinds by SQL from its cursor.
- `entities/registry.py` `KINDS` already names `spool`, `spool_type` and `location`
  (uuid ids).
- Each feature exports its list and nothing is listed by hand: `activity/kinds.py`
  `discover_kinds` reads each feature's `ACTIVITY_KINDS` through
  `core/components.py` `feature_exports`.

## 3. Design

### 3.1 The registry (`backend/scadbuddy/core/event_kinds.py`)

```python
@dataclass(frozen=True)
class EventKindSpec:
    kind: str                                  # "spool.changed"
    label: str                                 # "A spool's ledger changes"
    facts: type[BaseModel] | None              # payload model; None = built by trigger_event
    subjects: Mapping[str, str] = {}           # subject kind -> the fact that holds its id
    matchable: Mapping[str, frozenset[str]] = {}  # fact -> the values match may name
    requires_match: frozenset[str] = frozenset()  # facts a trigger's match must name
```

- `event_kinds() -> Mapping[str, EventKindSpec]` gathers every feature's `EVENT_KINDS`
  through `feature_exports("event_kinds", "EVENT_KINDS")`, once per process
  (`functools.cache`). A duplicate kind, a subject kind outside `SUBJECT_KINDS`, a
  `requires_match` fact not in `matchable`, or a `subjects`/`matchable` fact missing from
  `facts` raises `EventKindError`.
- `listen_for_triggers` calls `event_kinds()` before it adds its listener, so a bad entry
  stops the API at start, not on the NOTIFY thread or in a request.
- `SUBJECT_KINDS` (in the same module) maps each subject kind to its id check:
  `template` (slug, as today), `order` and `order_item` (`_ID`, as today), and `printer`,
  `spool`, `spool_type`, `location` (uuid, stored in lower case as `printer` is today,
  because the store compares `event->'subject'->>'id'` as text).
  `flow_triggers/models.py` `SubjectKind` and `Subject` read it.
- No module builds the catalog at import. `flow_triggers/models.py` reads the registry
  only inside validators and a callable `json_schema_extra`: `feature_exports` imports
  every feature, and `orders/builtin_flow.py` imports `flow_triggers.models`.
- The registry has no Activity fields. #9516's projector can add them to
  `EventKindSpec` later; the module docstring says so.

### 3.2 The kinds that exist

- `flow_triggers/event_kinds.py` holds the eight existing kinds with `facts=None`. Their
  `subjects` and `matchable` move there from `SUBJECTS` and `MATCHABLE`, and their labels
  from the frontend's `EVENT_TEXT`. `trigger_event` keeps building their facts, and
  `trigger()` keeps returning their typed classes. Behaviour for these kinds does not
  change.
- `SUBJECTS` and `MATCHABLE` are removed; every reader uses the registry.

### 3.3 The costing kinds (#10450)

`filament/event_kinds.py`:

| kind | facts | subjects | matchable | requires_match |
|---|---|---|---|---|
| `spool.changed` | `spool_id: UUID`, `event_id: UUID`, `event_kind: filament.models.EventKind` | `spool` → `spool_id` | `event_kind`: every ledger kind but `ams_reading` | `event_kind` |
| `spool_type.changed` | `type_id: UUID \| None` | `spool_type` → `type_id` | none | none |
| `price_settings.changed` | `name: str` | none | `name`: the setting names `settings_price_publish` publishes | none |

- Decision (#10450 item 3): the payload stays ids only. A flow reads the spool, the row or
  the setting with its tools. The bus rows stay small, and the migrations and the price
  book do not change.
- Decision (#10450 item 4): `ams_reading` is the most frequent ledger kind. While a
  printer runs, `filament/capture.py` `_reading_due` books one each time a tray's percent
  or tray changes. A `spool.changed` trigger must name `event_kind` in `match`, and
  `ams_reading` is not a value it may name, so no trigger fires on it, and §3.5 skips it
  before any database read. The 60 fires per hour cap (`MAX_EVENT_FIRES_PER_HOUR`) still
  applies to the rest.
- Each facts model sets `extra="ignore"`, so a key a later migration adds, or the
  `values_in_log` key of a payload over 4000 bytes, does not fail validation.
- Decision (#10450 item 2): the kinds stay opaque on the bus, with `retention_seconds` in
  the payload, as today. The registry validates the payload when a trigger reads it, so
  `core/events.py`, `bus/kinds.go`, `event-stream-vectors.json` and `internal/pricebook`
  do not change.
- `spool_type.changed` with `type_id` null (the costing migration's first event) fires
  only triggers with no subject.
- The `price_settings.changed` names come from one constant in Python that a test
  checks against the names in `settings_price_publish`, the latest migration that
  defines it.

### 3.4 Delivery

- `add_listener(listener, *, opaque: bool = False)` on the `EventBus` Protocol,
  `InProcessEventBus`, `PgNotifyEventBus` (which hands off to its `local` bus) and the
  worker bus in `crud/print.py` (whose `add_listener` raises). With `opaque=True` the
  listener also gets `OpaqueEvent`s and is typed `Callable[[AnyEvent], None]`. Every other
  listener keeps today's behaviour. Test fakes with `add_listener`
  (`tests/activity/test_inventory_operations.py`, `tests/tasks/test_block_end.py`) take the
  keyword.
- `listen_for_triggers` listens with `opaque=True`. `trigger_event` and `fire_event` take
  `AnyEvent`; `TriggerEvent.kind` and `PRINT_KINDS` are typed `str`.
- An event published while the bus is disconnected fires nothing: the bus publishes
  `BusResync` and replays nothing into listeners. This holds for every kind today.

### 3.5 `trigger_event` for a registered payload kind

- For an `OpaqueEvent` whose kind has a registry entry with `facts`: validate the payload
  without the envelope (`id`, `at`, `kind`, `topics`, `retention_seconds`) against
  `facts`. A payload that fails logs a warning with the kind and the event id, and fires
  nothing.
- `facts` of the `TriggerEvent` = `{"kind": kind, **model.model_dump(mode="json")}`.
  `subjects` = each `subjects` entry whose fact is not null. `key` = `event:<event id>`, so
  a replay or a second replica starts no second run (`fire_workflow_id`,
  `REJECT_DUPLICATE`).
- When a `requires_match` fact holds a value outside its `matchable` set (such as
  `event_kind: ams_reading`), `trigger_event` returns `None`: no trigger can match it, so
  `fire_event` makes no store read.
- An opaque event of a kind with no entry fires nothing, as today.

### 3.6 Trigger timing (#10449)

- `EventTiming.kind` is a `str`. The registry checks run on write only (`TriggerCreate`
  and `TriggerUpdate`, through a validation context or a write-only validator). They
  refuse a kind not in the registry ("unknown event kind"), a subject kind not in that
  kind's `subjects`, a `match` fact not in its `matchable`, a value outside the fact's
  set, and a `match` that leaves out a `requires_match` fact. `MAX_MATCH_VALUES` stays.
  Subject id format and the `match` shape are checked on read as today.
- A stored `Trigger` reads any `kind`, so get, list, PATCH, `state_hash` and the fire
  activity keep working for a trigger whose kind has left the registry. Such a trigger
  never fires: no event of that kind is built. `store.py` `_event_triggers_each` keeps
  skipping rows that fail to read.
- The JSON schema of `EventTiming` carries the catalog as `x-sb-event-kinds`: each kind's
  `kind`, `label`, `subjects` (kinds), `matchable` and `requires_match`.

### 3.7 `trigger()` in a flow

- `trigger()` does not change. Adding a class with `kind: str` to its return union breaks
  every stored flow that narrows on `ev["kind"]` (measured by the spec review with the
  pinned harness's `code_mode_type_check`: `ev["commit"]` after
  `ev["kind"] == "model.changed"` fails with `invalid-key`). `printers/plate_clear_flow.py`
  and `orders/builtin_flow.py` use that pattern, and `fire.py` re-checks each stored
  script before every run.
- A new host function `bus_event() -> BusEvent | None` and class
  `BusEvent(kind: str, facts: dict[str, Any])` in `workflows/flow_tools.py`, listed in
  `HOST_FUNCTIONS` and `HOST_FUNCTION_NAMES`. It returns the run's event when its kind has
  no typed class in `trigger()`, else `None`. The subject ids are facts (`spool_id`,
  `type_id`), so `BusEvent` has no `subjects`: the run receives facts only.
- `bus_event()` does not read the registry. It runs in the Temporal workflow sandbox,
  where `event_kinds()` would import every feature.

### 3.8 The catalog in the frontend and the agent

- `frontend/scripts/gen-api.mjs` and the agent's `gen:api` write
  `src/api/eventKinds.json` from `x-sb-event-kinds` on
  `components.schemas.EventTiming`, as the frontend writes `settingDocs.json` from
  `SettingsView.docs`. Both paths go in `.gitignore` beside `settingDocs.json`. No new
  route: the owner's rule is no new Python route, and the registry is Python.
- Frontend `Triggers.tsx`: the kind select, its labels, the subject choices and the
  `match` choices come from `eventKinds.json`. A kind with `requires_match` shows that
  field as required. `triggerText` renders any `match` fact, not only `status` and
  `reason`. `spool` and `location` subjects reuse the `x-sb-widget` `entity` picker
  (`inputsForm.tsx`, `lib/flowsForSubject.ts`). `spool_type` has no entity picker, so the
  UI offers "Any" only for it; the API still takes an id. Load `frontend-design` for this
  change.
- Agent `flowTriggers.ts`: the `kind`, `subject.kind` and `match` schemas come from
  `eventKinds.json` (imported `with { type: 'json' }` under NodeNext; `z.enum` takes a
  non-empty tuple). The server stays the validator. The `trigger()` description in
  `agent/src/tools/flows.ts` names `bus_event()`.

### 3.9 Grants and safety

- Grants, the overlap rule and the rate cap work as for every kind today. A flow that a
  ledger event starts runs only with its trigger's standing grant.
- No new route, table, credential or database client.

## 4. Tests

- Registry: discovery, duplicate kind, unknown subject kind, `requires_match` outside
  `matchable`, a fact named in `subjects` but missing from `facts`.
- `EventTiming`: unknown kind, a missing required `match`, `ams_reading` refused, a
  legacy kind still valid with the same subjects and match; a stored trigger of an
  unregistered kind still reads (get and list answer 200).
- `trigger_event`: each costing kind builds facts, subjects and key; an invalid payload
  fires nothing; an unregistered opaque kind fires nothing; `ams_reading` returns `None`
  with no store read; a payload with an extra key still builds.
- Every stored built-in flow (`plate_clear_flow`, the orders built-in flow) still passes
  `check_flow_script` with `stored=True`.
- Delivery: an `opaque=True` listener gets an `OpaqueEvent`; a default listener does not.
- Store and fire (Postgres): a ledger insert of kind `loaded` fires a `spool.changed`
  trigger with `match: {event_kind: [loaded]}`; an `ams_reading` insert fires none.
- `price_settings.changed` names match the latest `settings_price_publish`.
- `bus_event()` returns `BusEvent` for `spool.changed` and `None` for `model.changed`;
  `trigger()` returns `None` for `spool.changed`.
- Frontend `Triggers.test.tsx` and agent `flowTriggers.test.ts` read the catalog.
- `gen-api` writes `eventKinds.json`.

## 5. Docs

- `docs/features/flows.md`: an "Event kinds" part on the registry, `BusEvent`, the
  costing kinds and the `ams_reading` rule.
- `docs/architecture/` pages, `backend/CLAUDE.md` and the module docstring of
  `flow_triggers/events.py`, where they name `SUBJECTS`, `MATCHABLE` or the kind list.

## 6. Out of scope

- The Activity projector and the rest of #9516.
- Typed bus events for the costing kinds, or richer payloads.
- A Go copy of the registry. The new Python is the registry and trigger code, not a route
  or a worker; Python owns the trigger code and Go has none, so the rule that new routes
  and workers go in Go does not apply.
