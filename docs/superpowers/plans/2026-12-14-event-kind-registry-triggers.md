# Event kind registry and flow triggers on any registered kind: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One registry of event kinds that flow triggers read, so a trigger can name any registered kind, and the spool ledger and price kinds can start flows.

**Architecture:** `core/event_kinds.py` gathers each feature's `EVENT_KINDS` (the `feature_exports` pattern). Trigger validation, `trigger_event`, a new `bus_event()` host function, the OpenAPI catalog, the frontend and the agent read it. The costing kinds stay opaque on the bus; the registry validates their payloads.

**Tech Stack:** Python 3.12, pydantic v2, FastAPI, psycopg, Temporal Python SDK; React + TypeScript (frontend); TypeScript + zod (agent).

**Spec:** `docs/superpowers/specs/2026-12-14-event-kind-registry-triggers-design.md` (read it before your task).

**Issues:** #10450 (register the ledger and costing kinds) and #10449 (flow triggers accept any registered kind), sub-issues of epic #9516.

## Global Constraints

- Work only in `/home/elan/repos/eh-homelab/ScadBuddy/.claude/worktrees/event-registry-triggers` (branch `worktree-event-registry-triggers`). Commit there; do not push. Never amend, never `git stash`.
- Backend commands run from `backend/`: `uv run --frozen ruff check .`, `uv run --frozen ruff format --check .`, `uv run --frozen mypy`, and pytest on the files you changed only, serially (no `-n`): `SCADBUDDY_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/scadbuddy_test_e7ae uv run --frozen pytest <files>`. Full suites run in CI.
- No machine-wide kills (`pkill -f`, `killall`); stop only processes you started, by pid.
- No new route, table, migration, credential or database client. No change to `core/events.py`'s typed union, `tools/go/core/internal/bus/kinds.go`, `event-stream-vectors.json` or `internal/pricebook`.
- Comments and docs follow root `CLAUDE.md` "Writing docs and comments": no counts of things that change, no line numbers, no history words, no "currently" without a date.
- Never commit `backend/openapi.json`, `schema.d.ts` or `eventKinds.json`.
- Commit message ends with the two lines:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and
  `Claude-Session: https://claude.ai/code/session_01MAHUoLkAkcxY7bgSnTKvTW`.

## Review Focus

- A trigger stored before this change (each of the eight kinds, with its subject and `match`) reads, lists, patches and fires exactly as before.
- Every stored built-in flow (`printers/plate_clear_flow.py`, `orders/builtin_flow.py`) still passes `check_flow_script` with `stored=True`.
- A costing payload with an unknown extra key, or the `values_in_log` key, still fires.
- An `ams_reading` ledger row fires nothing and makes no store read.
- A spool or printer subject id given in upper case matches the lower-case id the event carries.

---

### Task 1: The registry and the existing kinds

**Files:**
- Create: `backend/scadbuddy/core/event_kinds.py`
- Create: `backend/scadbuddy/flow_triggers/event_kinds.py`
- Test: `backend/tests/core/test_event_kinds.py`

**Interfaces:**
- Produces:
  - `EventKindSpec` frozen dataclass: `kind: str`, `label: str`, `facts: type[BaseModel] | None`, `subjects: Mapping[str, str]` (default empty), `matchable: Mapping[str, frozenset[str]]` (default empty), `requires_match: frozenset[str]` (default empty).
  - `SUBJECT_KINDS: Mapping[str, Callable[[str], str]]`: each subject kind to a function that checks an id and returns its stored form (slug check for `template`; the existing `_ID` check for `order`, `order_item`; uuid parse to lower-case text for `printer`, `spool`, `spool_type`, `location`). Move the existing checks from `flow_triggers/models.py` `Subject`, do not copy them.
  - `class EventKindError(ValueError)`.
  - `def check_kinds(specs: Iterable[EventKindSpec]) -> dict[str, EventKindSpec]` (pure; raises `EventKindError`).
  - `@functools.cache def event_kinds() -> Mapping[str, EventKindSpec]` = `check_kinds(chain(*feature_exports("event_kinds", "EVENT_KINDS")))`.
  - `def catalog() -> list[dict[str, Any]]`: per kind `{"kind", "label", "subjects": [subject kinds], "matchable": {fact: sorted values}, "requires_match": sorted}`, sorted by kind.
  - `flow_triggers/event_kinds.py` `EVENT_KINDS: list[EventKindSpec]`: the eight kinds with `facts=None`, their subjects and matchable copied from today's `SUBJECTS`/`MATCHABLE`, labels from `frontend/src/components/flows/Triggers.tsx` `EVENT_TEXT`. Subject fact names: `template`→`slug`, `order`→`order_id`, `order_item`→`item_id`, `printer`→`printer`.

- [ ] **Step 1: Write the failing tests** in `test_event_kinds.py`:
  - `test_the_existing_kinds_are_registered`: `set(event_kinds())` ⊇ the eight kinds; for each, `set(spec.subjects)` and `dict(spec.matchable)` equal literal expected values copied from today's `SUBJECTS` and `MATCHABLE` in `flow_triggers/models.py` (literals, because Task 2 deletes those names).
  - `test_a_duplicate_kind_raises`, `test_an_unknown_subject_kind_raises`, `test_requires_match_outside_matchable_raises`, `test_a_subject_fact_missing_from_facts_raises` (a `facts` model without the named field), each with `pytest.raises(EventKindError)` on `check_kinds([...])`.
  - `test_uuid_subjects_are_lower_case`: `SUBJECT_KINDS["spool"]("0A1B…")` returns lower case; a non-uuid raises `ValueError`.
  - `test_catalog_shape`: `catalog()` entry for `order_item.changed` has `subjects == ["order", "order_item"]` and `matchable["status"]` sorted.
- [ ] **Step 2:** Run them; expect import errors.
- [ ] **Step 3:** Implement the two modules. The docstring of `core/event_kinds.py` says #9516's Activity projector may add fields to `EventKindSpec`.
- [ ] **Step 4:** Run the tests, ruff and mypy; expect pass.
- [ ] **Step 5:** Commit `feat(flows): an event kind registry with the existing trigger kinds (#10449)`.

### Task 2: Trigger timing reads the registry

**Files:**
- Modify: `backend/scadbuddy/flow_triggers/models.py` (`EventKind`, `SubjectKind`, `Subject`, `SUBJECTS`, `MATCHABLE`, `EventTiming`, `TriggerCreate`/`TriggerUpdate` wherever the event is validated)
- Modify: every reader of `SUBJECTS`/`MATCHABLE`/`EventKind` from `flow_triggers.models` (`grep -rn "SUBJECTS\|MATCHABLE\|EventKind" backend/scadbuddy backend/tests`), including `flow_triggers/events.py` and `api/flow_triggers.py`
- Modify: `flow_triggers/events.py` `listen_for_triggers` (call `event_kinds()` first)
- Test: `backend/tests/test_flow_trigger_models.py`, `backend/tests/api/test_flow_triggers.py`

**Interfaces:**
- Consumes: Task 1's `event_kinds()`, `SUBJECT_KINDS`, `catalog()`.
- Produces: `EventTiming.kind: str`; `SubjectKind = str` checked against `SUBJECT_KINDS`; `def check_timing(timing: EventTiming) -> None` (raises `ValueError` with "unknown event kind" and the other spec §3.6 messages), called on write only from `TriggerCreate`/`TriggerUpdate` validators. `EventTiming` model config `json_schema_extra` is a callable that sets `schema["x-sb-event-kinds"] = catalog()`.

- [ ] **Step 1: Write the failing tests:**
  - `test_create_refuses_an_unknown_kind` (API: POST with `kind: "nope.changed"` → 422 naming "unknown event kind").
  - `test_create_refuses_a_subject_the_kind_lacks` and `test_create_refuses_a_match_value_outside_its_set`.
  - `test_a_stored_trigger_of_an_unregistered_kind_still_reads`: insert a row with `event.kind = "gone.kind"` straight into `flow_triggers` (the way existing store tests insert), then GET by id and list both answer 200.
  - `test_each_existing_kind_keeps_its_subjects_and_match`: a create for each of the eight kinds with today's valid subject and match still answers 201.
  - `test_upper_case_printer_id_is_stored_lower_case`.
  - `test_openapi_carries_the_catalog`: `app.openapi()["components"]["schemas"]["EventTiming"]["x-sb-event-kinds"]` contains `print.blocked`.
- [ ] **Step 2:** Run; expect failures.
- [ ] **Step 3:** Implement. Delete `SUBJECTS`, `MATCHABLE` and the `EventKind` literal; keep `MAX_MATCH_VALUES`, the match shape checks and subject id checks on read. `_from_slug` keeps working.
- [ ] **Step 4:** Run the changed test files plus `tests/test_flow_trigger_events.py`, `tests/test_flow_trigger_store.py`, `tests/test_flow_trigger_fire.py`, `tests/test_flow_trigger_reconcile.py`; ruff; mypy. Expect pass.
- [ ] **Step 5:** Commit `feat(flows): a trigger's kind is any registered kind (#10449)`.

### Task 3: The costing kinds

**Files:**
- Create: `backend/scadbuddy/filament/event_kinds.py`
- Test: `backend/tests/filament/test_event_kinds.py`

**Interfaces:**
- Consumes: Task 1's `EventKindSpec`.
- Produces: `EVENT_KINDS` with `spool.changed`, `spool_type.changed`, `price_settings.changed` exactly as spec §3.3's table; facts models `SpoolChangedFacts(spool_id: UUID, event_id: UUID, event_kind: filament.models.EventKind)`, `SpoolTypeChangedFacts(type_id: UUID | None)`, `PriceSettingsChangedFacts(name: str)`, each `model_config = ConfigDict(extra="ignore", frozen=True)`; `PRICE_SETTING_NAMES: frozenset[str] = {"price_book_spool_cost", "price_book_auto_update", "filament_default_cost_per_kg", "orders_currency"}`.

- [ ] **Step 1: Write the failing tests:**
  - `test_the_costing_kinds_are_registered` (the three kinds in `event_kinds()`; `spool.changed` `requires_match == {"event_kind"}`).
  - `test_ams_reading_is_not_matchable`: `"ams_reading" not in matchable["event_kind"]` and the rest == `set(get_args(filament.models.EventKind)) - {"ams_reading"}`.
  - `test_price_setting_names_match_the_migration`: parse the `IN (...)` list of `settings_price_publish` from the newest migration file under `backend/scadbuddy/migrations/` that defines that function; equal to `PRICE_SETTING_NAMES`.
  - `test_facts_ignore_extra_keys`: `SpoolChangedFacts.model_validate({..., "values_in_log": True, "new_key": 1})` succeeds.
- [ ] **Step 2:** Run; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests, Task 1's tests, ruff, mypy; expect pass.
- [ ] **Step 5:** Commit `feat(filament): register spool.changed, spool_type.changed and price_settings.changed (#10450)`.

### Task 4: Opaque delivery and `trigger_event` for registered payload kinds

**Files:**
- Modify: `backend/scadbuddy/core/events.py` (`EventBus` Protocol, `InProcessEventBus.add_listener`/`deliver`, `Listener` typing)
- Modify: `backend/scadbuddy/core/pg_events.py` (`PgNotifyEventBus.add_listener` passes `opaque` to `local`)
- Modify: `backend/scadbuddy/crud/print.py` (worker bus `add_listener` signature)
- Modify: `backend/scadbuddy/flow_triggers/events.py` (`trigger_event`, `fire_event`, `TriggerEvent.kind`, `PRINT_KINDS`, `listen_for_triggers`, module docstring)
- Modify: test fakes `backend/tests/activity/test_inventory_operations.py`, `backend/tests/tasks/test_block_end.py`
- Test: `backend/tests/test_event_bus.py`, `backend/tests/test_flow_trigger_events.py`, `backend/tests/filament/test_spool_flow_triggers.py` (new)

**Interfaces:**
- Consumes: Tasks 1 to 3.
- Produces: `add_listener(listener, *, opaque: bool = False)`; `trigger_event(event: AnyEvent) -> TriggerEvent | None` per spec §3.5 (envelope keys stripped: `id`, `at`, `kind`, `topics`, `retention_seconds`; `key = f"event:{event.id}"`; facts `{"kind": kind, **dump}`; subjects from non-null subject facts; `requires_match` early `None`; invalid payload logs a warning naming kind and event id and returns `None`).

- [ ] **Step 1: Write the failing tests:**
  - `test_an_opaque_listener_gets_opaque_events` and `test_a_default_listener_does_not` (`InProcessEventBus.deliver(OpaqueEvent(...))`).
  - `test_spool_changed_builds_a_trigger_event`: facts include `spool_id`, `event_kind`; `subjects == {"spool": <lower uuid>}`; `key == "event:<id>"`.
  - `test_ams_reading_builds_nothing_and_reads_no_store`: `trigger_event` returns `None`; `fire_event` with a store fake whose `event_triggers` raises is never called.
  - `test_an_invalid_payload_builds_nothing` (missing `spool_id`; `caplog` has the warning) and `test_an_unregistered_opaque_kind_builds_nothing`.
  - `test_spool_type_changed_null_type_has_no_subject`.
  - Postgres (`pg` fixture, `test_spool_flow_triggers.py`): `test_a_loaded_row_fires_a_spool_changed_trigger`: store a `spool.changed` trigger with `match: {event_kind: [loaded]}`, insert a `filament_spool_events` row of kind `loaded` through the ledger code the costing tests use (`tests/filament/test_spool_bus_events.py` shows how), decode the published event, and check `fire_event` returns one started workflow id with a fake Temporal client (follow `tests/test_flow_trigger_events.py`'s fakes). `test_an_ams_reading_row_fires_nothing` likewise.
- [ ] **Step 2:** Run; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the changed tests plus `tests/test_pg_event_bus.py`, `tests/filament/test_spool_bus_events.py`, `tests/test_flow_trigger_fire.py`, `tests/tasks/test_block_end.py`, `tests/activity/test_inventory_operations.py`; ruff; mypy. Expect pass.
- [ ] **Step 5:** Commit `feat(flows): flow triggers fire on registered opaque kinds such as spool.changed (#10449, #10450)`.

### Task 5: `bus_event()` in a flow

**Files:**
- Modify: `backend/scadbuddy/workflows/flow_tools.py` (`BusEvent`, `bus_event`, `HOST_FUNCTIONS`), and wherever `HOST_FUNCTION_NAMES` is defined (`grep -rn HOST_FUNCTION_NAMES backend/scadbuddy`)
- Test: `backend/tests/flows/test_trigger_function.py`

**Interfaces:**
- Consumes: the run's event dict (`RunFlow.event`), as `trigger()` reads it.
- Produces: `class BusEvent(BaseModel): kind: str; facts: dict[str, Any]`; `async def bus_event() -> BusEvent | None`: `None` when there is no event or when `trigger()` has a typed class for its kind (derive that set from the same match `trigger()` uses, defined once); else `BusEvent(kind=event["kind"], facts={k: v for k, v in event.items() if k != "kind"})`. No registry read.

- [ ] **Step 1: Write the failing tests:** `test_bus_event_returns_spool_changed`, `test_bus_event_is_none_for_a_typed_kind` (`model.changed`), `test_trigger_is_none_for_spool_changed`, `test_stored_builtin_flows_still_type_check` (run `check_script` with `stored=True` on the sources of `printers/plate_clear_flow.py` and `orders/builtin_flow.py` the way their registration does), `test_a_script_reading_bus_event_type_checks` (`ev = await bus_event(); if ev is not None and ev.kind == "spool.changed": ev.facts["spool_id"]` passes `check_script`; use attribute or key access as the stubs render `BaseModel`, matching how existing tests read `trigger()` results).
- [ ] **Step 2:** Run; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests and `tests/flows/`'s typecheck tests, ruff, mypy; expect pass.
- [ ] **Step 5:** Commit `feat(flows): bus_event() gives a flow the event of a kind with no typed class (#10449)`.

### Task 6: The catalog in gen-api and the agent

**Files:**
- Modify: `frontend/scripts/gen-api.mjs`, the agent's gen script (`agent/scripts/` or `scripts/gen-api.mjs`; read `agent/package.json` `gen:api`), `.gitignore` (or `frontend/.gitignore`/`agent/.gitignore`, wherever `settingDocs.json` is listed)
- Modify: `agent/src/tools/flowTriggers.ts`, `agent/src/tools/flows.ts` (`trigger()` description names `bus_event()`)
- Test: `agent/test/flowTriggers.test.ts`, and the gen-api test if one exists (`grep -rln settingDocs frontend agent --include=*.test.*`)

**Interfaces:**
- Consumes: Task 2's `x-sb-event-kinds` on `components.schemas.EventTiming`.
- Produces: `frontend/src/api/eventKinds.json` and `agent/src/api/eventKinds.json`: the catalog array verbatim. Type `EventKindEntry = { kind: string; label: string; subjects: string[]; matchable: Record<string, string[]>; requires_match: string[] }`. A gen run with no `x-sb-event-kinds` fails loudly.

- [ ] **Step 1: Write the failing tests:** agent `flowTriggers.test.ts`: the tool schema accepts `kind: "spool.changed"` with `match: {event_kind: ["loaded"]}` and `subject: {kind: "spool", id}`; it refuses `kind: "nope"`; the enum equals the kinds in `eventKinds.json`.
- [ ] **Step 2:** `cd agent && pnpm gen:api && pnpm exec vitest run test/flowTriggers.test.ts`; expect failure.
- [ ] **Step 3:** Implement (JSON import `with { type: 'json' }`; `z.enum(kinds as [string, ...string[]])`; `match` as a record of string arrays; `subject.kind` an enum of every subject kind in the catalog).
- [ ] **Step 4:** `cd agent && pnpm lint && pnpm typecheck && pnpm exec vitest run test/flowTriggers.test.ts`; `cd frontend && pnpm gen:api && test -s src/api/eventKinds.json`. Expect pass.
- [ ] **Step 5:** Commit `feat(agent): flow trigger kinds come from the event kind catalog (#10449)`.

### Task 7: The trigger form reads the catalog

**Files:**
- Modify: `frontend/src/components/flows/Triggers.tsx` (`EVENT_TEXT`, `isOrderEvent`/`isBlockEvent`, the kind select, subject choices, `match` choices, `triggerText`)
- Test: `frontend/src/components/flows/Triggers.test.tsx`

**Interfaces:**
- Consumes: Task 6's `src/api/eventKinds.json` and `EventKindEntry`.
- Produces: no new exports.

Load the `frontend-design` skill first. Keep today's layout and controls for the existing kinds.

- [ ] **Step 1: Write the failing tests:** the kind select lists `spool.changed` with its catalog label; choosing it shows the `event_kind` match field as required and leaves out `ams_reading`; saving without a value is blocked; a `spool` subject uses the entity picker from `inputsForm.tsx`; a `spool_type` subject offers "Any" only; `triggerText` renders `event_kind: loaded`; an existing `order_item.changed` trigger still renders and edits as before.
- [ ] **Step 2:** `cd frontend && pnpm gen:api && pnpm exec vitest run src/components/flows/Triggers.test.tsx`; expect failure.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `pnpm lint && pnpm typecheck && pnpm exec vitest run src/components/flows/Triggers.test.tsx`; expect pass.
- [ ] **Step 5:** Commit `feat(web): the trigger form offers every registered event kind (#10449)`.

### Task 8: Docs

**Files:**
- Modify: `docs/features/flows.md` (an "Event kinds" part: the registry, `bus_event()`, the costing kinds, the `ams_reading` rule, and the file refs list), `backend/CLAUDE.md` (where it names `MATCHABLE`), `docs/architecture/*.md` pages that name `SUBJECTS`, `MATCHABLE` or the kind list (`grep -rn "MATCHABLE\|SUBJECTS\|EventKind" docs backend/CLAUDE.md`)

- [ ] **Step 1:** Edit the docs; each fact names its file and symbol, no counts, no line numbers.
- [ ] **Step 2:** `npx markdownlint-cli2@0.20.0 <changed .md files>` from the repo root (config `.markdownlint-cli2.jsonc`); expect no errors.
- [ ] **Step 3:** Commit `docs(flows): event kinds, bus_event() and the costing kinds (#10449, #10450)`.
