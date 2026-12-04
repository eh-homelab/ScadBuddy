# Flow-bound slicer settings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A slicer setting in the print dialog's Dynamic tab gets its value from a ScadBuddy flow that runs at slice time, and the print records the value and its source.

**Architecture:** The print request carries an ordered list of bindings (`bound_settings`). `PrintRunWorkflow` resolves them after `print_check` and before `print_plan`: it starts each bound flow once, with the slice context as its inputs, waits for the run to end, and reads the run's structured result. `plan_run` lays the resolved values over every other source of that key. The result records each value with its flow, version, run and reason. The flow reads the plate only through a new host function that a grant must allow.

**Tech Stack:** Python 3.12 (FastAPI, pydantic, Temporal Python SDK, temporal-agent-harness code mode), Postgres migrations, React + TypeScript (vitest, Playwright on msw mocks), the agent's TypeScript tools.

**Spec:** [`docs/superpowers/specs/2026-12-03-flow-bound-settings-design.md`](../specs/2026-12-03-flow-bound-settings-design.md)

## Global Constraints

- Any slicer key goes through the generic `process_overrides` (or `filament_settings` per slot). No allowlist of keys, no named field per setting (root `CLAUDE.md` "PR conventions", decision on #2998).
- A new print option is also a remembered choice (#6219): bindings are remembered per file.
- One flow can be bound to several keys. A flow that covers several keys runs only once.
- Bound flows run in the order the user listed them. A later flow sees the values of earlier flows.
- Return value: a single value, or a `{key: value}` map, with an optional `reason`.
- The flow reads the plate's 3MF only if a grant allows it.
- Display: ✦, the value, and its source, in the form `65 °C, from flow bed-contact v2: only PETG touches the bed`.
- If a flow fails, the slice stops and the dialog shows the flow's error.
- `prompt(...)` and `wait_for_human(...)` work in a bound flow as in any flow.
- Non-goals: bindings on #9134 tuning layers, saved answers, timeout defaults, an automatic tuning loop.
- New migration files only: `backend/scadbuddy/migrations/$(date -u +%Y%m%dT%H%MZ)_<slug>.sql`. Never edit a merged one (root `CLAUDE.md` "Migrations").
- A workflow code change that alters the command order is behind `workflow.patched(<marker>)`.
- Never commit `backend/openapi.json` or `schema.d.ts`; run `pnpm gen:api` before frontend tests.
- Docs and comments follow root `CLAUDE.md` "Writing docs and comments" (no counts, no line numbers, no "currently").

## Review Focus

1. **A flow returns a key it is not bound to.** Expect a refusal that names the key and the flow, not a silent override of an unbound setting. Test: Task 3 `test_map_with_unbound_key_is_refused`.
2. **A key is both edited by hand in `process_overrides` and bound.** Expect a 422 that names the key, not a silent winner. Test: Task 3 `test_key_both_edited_and_bound_is_refused`.
3. **A flow waits on a prompt for a long time.** Expect the print run to keep waiting with a small history, and a cancel of the print to cancel the flow run. Tests: Task 6 `test_long_wait_keeps_history_small` and `test_cancel_while_flow_waits_cancels_flow_run`.
4. **The same print request is retried (idempotency).** Expect the same flow runs, not new ones. Test: Task 6 `test_retry_reuses_flow_runs`.
5. **The flow's final value is not JSON-native, or is over the value cap.** Expect a clear "flow returned no value" refusal, not a crash or a truncated parse. Tests: Task 2 `test_value_of_truncated_output_is_none` and `test_run_value_over_cap_is_not_kept`, Task 3 `test_no_value_is_refused`.

---

## File structure

| File | Responsibility |
|---|---|
| `backend/scadbuddy/render/geometry.py` (modify) | Bed contact area per part |
| `backend/scadbuddy/flows/result_value.py` (create) | Parse a run's final value from the harness output |
| `backend/scadbuddy/flows/models.py`, `workflows/flow_models.py`, `workflows/project.py`, flow store (modify) | Store `Run.value` |
| `backend/scadbuddy/bambuddy/bound_settings.py` (create) | Binding models, request checks, answer parsing, merge |
| `backend/scadbuddy/bambuddy/slice_context.py` (create) | The slice context model and its builder; flow eligibility |
| `backend/scadbuddy/workflows/flow_tools.py`, `flows/grants.py` (modify) | Host function `plate()` behind grant rule `fn: "plate"` |
| `backend/scadbuddy/workflows/bound_flows.py` (create) | Activities that start and read bound flow runs |
| `backend/scadbuddy/workflows/printing.py`, `bambuddy/print_run.py` (modify) | Resolve step; merge into the plan; record |
| `frontend/src/components/print/DynamicSettings.tsx` (create) | The Dynamic tab |
| `frontend/src/components/print/BoundValue.tsx` (create) | The ✦ value-and-source line |
| `agent/src/tools/print.ts` (modify) | `print_output` passes `bound_settings` |

---

### Task 1: Bed contact per part

The example flow needs the materials that touch the bed. Today `analyze_geometry` gives one total.

**Files:**
- Modify: `backend/scadbuddy/render/geometry.py` (`PartGeometry`, the contact block in `analyze_geometry`)
- Test: `backend/tests/test_geometry.py`

**Interfaces:**
- Produces: `PartGeometry.bed_contact_area_mm2: float = 0.0`. Sum over parts equals `GeometryAnalysis.bed_contact_area_mm2`. Bump `ANALYSIS_VERSION` so cached analyses are recomputed.

- [ ] **Step 1: Write the failing tests**

```python
def test_bed_contact_is_split_by_part():
    # Two 10x10 mm boxes side by side on z=0, plus a 10x10 box stacked on part 0 at z=10.
    analysis = analyze_geometry([box(part=0, x=0), box(part=1, x=20), box(part=2, x=0, z=10)])
    by_part = {p.part: p.bed_contact_area_mm2 for p in analysis.parts}
    assert by_part[0] == pytest.approx(100.0)
    assert by_part[1] == pytest.approx(100.0)
    assert by_part[2] == 0.0
    assert sum(by_part.values()) == pytest.approx(analysis.bed_contact_area_mm2)

def test_analysis_version_moved():
    assert ANALYSIS_VERSION == <previous value> + 1
```

Use the box helper the file already has for meshes, or add one that builds a `ColourPart`.

- [ ] **Step 2: Run it to see it fail**

Run: `cd backend && uv run --frozen pytest tests/test_geometry.py -k "bed_contact_is_split or analysis_version" -v`
Expected: FAIL (`PartGeometry` has no `bed_contact_area_mm2`).

- [ ] **Step 3: Implement.** Add the field to `PartGeometry`. In the per-part loop, set it from `areas[contact].sum()`. Bump `ANALYSIS_VERSION`. Extend the module docstring's *Bed contact* paragraph by one sentence: the area is also given per part.

- [ ] **Step 4: Run `tests/test_geometry.py` and `tests/test_geometry_cache.py`**

Expected: PASS.

- [ ] **Step 5: Measure the two open points of the spec ("Left to the builder") and write down what you find**

  - Painted bottom faces: import a 3MF that has painted faces (a Bambu Studio 3MF with `paint_color` on bottom triangles; take one from `test-fixtures/` if present, else make one in Bambu Studio). Call `GET /api/v1/print/library/{id}/plates` and the library geometry. Record whether the painted colour shows as its own part. If not, add a test that pins the current behaviour (`test_painted_bottom_counts_as_base_part`), and file an issue that links #9134.
  - Support in another filament: the mesh has no support. The slice context (Task 4) carries the resolved `support_filament` and `support_interface_filament` and `enable_support`, so the flow can count that slot as on the bed. Note this in the example flow (Task 9).

- [ ] **Step 6: Commit**

```bash
git add backend/scadbuddy/render/geometry.py backend/tests/test_geometry.py
git commit -m "feat(geometry): bed contact area per part (#9134)"
```

---

### Task 2: A run's structured result value

A flow returns its final value. Today the run keeps only a string (`result: <repr>`), cut at `RESULT_MAX`.

**Files:**
- Create: `backend/scadbuddy/flows/result_value.py`
- Create: `backend/scadbuddy/migrations/<UTC>_workflow_runs_result_value.sql` (`ALTER TABLE workflow_runs ADD COLUMN result_value jsonb;`)
- Modify: `backend/scadbuddy/workflows/flow_models.py` (`ProjectionWrite.value`), `backend/scadbuddy/workflows/project.py` (`ProjectWorkflow.execute`), the flow store's projection write and `get_run`, `backend/scadbuddy/flows/models.py` (`Run.value`)
- Test: `backend/tests/flows/test_result_value.py`, `backend/tests/flows/test_flow_routes.py`

**Interfaces:**
- Produces: `result_value(output: str) -> tuple[bool, Any]` returns `(True, value)` when the output has a `result: ` line, else `(False, None)`.
- Produces: `Run.value: Any | None` and `Run.has_value: bool` (False for a failed run, a run before this change, or an output the parser could not read).
- Produces: `MAX_VALUE_BYTES = 16384`. A value whose JSON is larger is not stored (`has_value` False).

- [ ] **Step 1: Write the failing tests**

```python
def test_value_of_map():
    assert result_value("result: {'bed_temperature': 65, 'reason': 'PETG'}") == (True, {"bed_temperature": 65, "reason": "PETG"})

def test_value_after_stdout():
    assert result_value("output:\nhello\nresult: 65") == (True, 65)

def test_value_none_and_bool():
    assert result_value("result: None") == (True, None)
    assert result_value("result: True") == (True, True)

def test_script_error_has_no_value():
    assert result_value("Script error (boom)") == (False, None)

def test_value_of_truncated_output_is_none():
    assert result_value("result: {'a': '" + "x" * 5000) == (False, None)
```

And in `test_flow_routes.py`: `test_run_value_over_cap_is_not_kept` — a run whose script ends in `{"a": "x" * 20000}` (JSON over `MAX_VALUE_BYTES`) reads back with `has_value is False` and `value is None`, and its `result` is still cut at `RESULT_MAX`.

And in `test_flow_routes.py`: `test_run_read_has_value` — a run whose script ends in `{"bed_temperature": 65}` reads back with `value == {"bed_temperature": 65}` and `has_value is True`.

- [ ] **Step 2: Run them to see them fail**

Run: `cd backend && uv run --frozen pytest tests/flows/test_result_value.py -v`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement `result_value`.** Take the text after the last line that starts with `result: `. Parse it with `ast.literal_eval` (the harness writes `repr` of JSON-native data, `code_mode/driver.py` `_render`). Return `(False, None)` on `ValueError` or `SyntaxError`.

- [ ] **Step 4: Wire it.** In `ProjectWorkflow.execute`, parse the full `output` before it is cut and send `value` and `has_value` in the `ProjectionWrite`. This adds no command, so no patch marker. Store the value as `{"v": value}` in `result_value`, so a `None` value is kept; `NULL` means no value, and `has_value` is `result_value IS NOT NULL`.

- [ ] **Step 5: Run `tests/flows/` and `tests/test_migrations*.py`**

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add backend/scadbuddy/flows/result_value.py backend/scadbuddy/migrations/ backend/scadbuddy/workflows/ backend/scadbuddy/flows/ backend/tests/flows/
git commit -m "feat(flows): keep a run's final value as JSON"
```

---

### Task 3: Bindings, request checks and answer parsing

**Files:**
- Create: `backend/scadbuddy/bambuddy/bound_settings.py`
- Modify: `backend/scadbuddy/bambuddy/print_run.py` (`PrintRunRequest.bound_settings` and its validator)
- Test: `backend/tests/bambuddy/test_bound_settings.py`

**Interfaces:**
- Produces:

```python
class SettingBinding(BaseModel):
    keys: list[str]                       # min 1; any Bambu Studio key
    flow_id: str                          # a flow definition id
    grant: GrantSpec | None = None        # may hold a rule with fn "plate" (Task 5)

class BoundSource(BaseModel):
    key: str
    value: ProcessValue
    flow_id: str
    flow_name: str
    version: int
    run_id: str
    reason: str | None = None

class BoundFlowError(Exception):       # message is what the dialog shows
    ...

def binding_problems(bindings: list[SettingBinding], process_overrides: Mapping[str, Any],
                     filament_settings: Mapping[int, Mapping[str, Any]]) -> list[str]
def parse_answer(binding: SettingBinding, value: Any) -> tuple[dict[str, ProcessValue], str | None]
def sources_of(binding: SettingBinding, run: Run, values: dict[str, ProcessValue], reason: str | None) -> list[BoundSource]
```

- Produces: `PrintRunRequest.bound_settings: list[SettingBinding] | None = None`.

Answer shapes (`parse_answer`):

| The flow's final value | Meaning |
|---|---|
| a scalar or a list | the value of the binding's one key |
| a dict that has one of the binding's keys | a map; a `reason` entry is the reason |
| `{"values": {k: v}, "reason": s}` | a map |
| `{"value": v, "reason": s}` | the binding's one key, with a reason |

The rows are tried in this order. So a binding of a slicer key named `value`, `values` or `reason` reads a dict that has that key as a map, never as a wrapper. Every value is normalised to `ProcessValue` (`str | list[str]`, `bambuddy/models.py`), so `65` becomes `"65"`.

- [ ] **Step 1: Write the failing tests**

```python
def test_single_value_for_one_key():
    assert parse_answer(SettingBinding(keys=["bed_temperature"], flow_id="f"), 65) == ({"bed_temperature": "65"}, None)

def test_single_value_with_reason():
    b = SettingBinding(keys=["bed_temperature"], flow_id="f")
    assert parse_answer(b, {"value": 65, "reason": "only PETG touches the bed"}) == ({"bed_temperature": "65"}, "only PETG touches the bed")

def test_map_for_several_keys():
    b = SettingBinding(keys=["a", "b"], flow_id="f")
    assert parse_answer(b, {"a": 1, "b": 2, "reason": "r"}) == ({"a": "1", "b": "2"}, "r")

def test_bound_key_named_value_is_a_map():
    assert parse_answer(SettingBinding(keys=["value"], flow_id="f"), {"value": 3, "reason": "r"}) == ({"value": "3"}, "r")

def test_single_value_for_several_keys_is_refused():
    with pytest.raises(BoundFlowError, match="returned one value for 2 keys"):
        parse_answer(SettingBinding(keys=["a", "b"], flow_id="f"), 1)

def test_map_with_unbound_key_is_refused():
    with pytest.raises(BoundFlowError, match="'c'"):
        parse_answer(SettingBinding(keys=["a"], flow_id="f"), {"a": 1, "c": 2})

def test_map_missing_a_bound_key_is_refused():
    with pytest.raises(BoundFlowError, match="'b'"):
        parse_answer(SettingBinding(keys=["a", "b"], flow_id="f"), {"a": 1})

def test_no_value_is_refused():
    with pytest.raises(BoundFlowError, match="returned no value"):
        parse_answer(SettingBinding(keys=["a"], flow_id="f"), NO_VALUE)

def test_key_bound_twice_is_refused():
    bs = [SettingBinding(keys=["a"], flow_id="f"), SettingBinding(keys=["a"], flow_id="g")]
    assert binding_problems(bs, {}, {}) == ["'a' is bound to two flows."]

def test_key_both_edited_and_bound_is_refused():
    assert binding_problems([SettingBinding(keys=["a"], flow_id="f")], {"a": 1}, {}) == \
        ["'a' is set by hand and bound to a flow; keep one."]

def test_request_refuses_bad_bindings():
    with pytest.raises(ValidationError, match="bound to two flows"):
        PrintRunRequest.model_validate({**MINIMAL_REQUEST, "bound_settings": [
            {"keys": ["a"], "flow_id": "f"}, {"keys": ["a"], "flow_id": "g"}]})
```

`NO_VALUE` is a sentinel the module exports for a run with `has_value` False. A value is checked with the same normaliser `process_overrides` uses (`bambuddy/process_overrides.py`), so a bound value of a shape the slicer cannot take is refused the same way.

- [ ] **Step 2: Run them to see them fail**

Run: `cd backend && uv run --frozen pytest tests/bambuddy/test_bound_settings.py -v`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement** the models and functions in `bound_settings.py`, and the `PrintRunRequest` field with a `model_validator(mode="after")` that raises on `binding_problems`. A key is a filament key when the slicer's filament key set has it (`slicing/presets.py`); otherwise it is a process key. Do not add a list of keys of your own.

- [ ] **Step 4: Run `tests/bambuddy/test_bound_settings.py` and `tests/test_print_workflow.py`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/scadbuddy/bambuddy/bound_settings.py backend/scadbuddy/bambuddy/print_run.py backend/tests/bambuddy/test_bound_settings.py
git commit -m "feat(print): bindings of slicer settings to flows (#9134)"
```

---

### Task 4: The slice context and flow eligibility

**Files:**
- Create: `backend/scadbuddy/bambuddy/slice_context.py`
- Modify: `backend/scadbuddy/api/flows.py` (list filter `?for=slice`)
- Test: `backend/tests/bambuddy/test_slice_context.py`, `backend/tests/flows/test_flow_routes.py`

**Interfaces:**
- Produces:

```python
class SliceSlot(BaseModel):
    slot_id: int
    material: str | None          # filament type, such as "PETG"
    subtype: str | None           # such as "Silk"
    spool_id: int | None
    colour: str | None
    filament_preset: str | None

class SliceContext(BaseModel):
    printer: dict[str, Any]       # id, name, model, nozzle diameters
    slots: list[SliceSlot]
    presets: dict[str, Any]       # printer, process, filaments by slot id
    resolved: dict[str, ProcessValue]   # process keys so far, earlier flows included
    resolved_filament: dict[int, dict[str, ProcessValue]]
    source: dict[str, Any]        # {"kind": "output"|"library", "id": ..., "plate_id": ...}

SLICE_INPUT = "slice"
def accepts_slice(inputs_schema: dict[str, Any] | None) -> bool
def slice_context(checked: Checked, input: PrintRunInput) -> SliceContext
```

- A flow can be bound only when `accepts_slice(definition.inputs_schema)`: the schema has a top-level property `slice` of type `object`. The host starts it with `inputs={"slice": context.model_dump()}`.
- `GET /api/v1/workflows?for=slice` lists only those flows (the Dynamic tab's picker).

- [ ] **Step 1: Write the failing tests**

```python
def test_accepts_slice():
    assert accepts_slice({"type": "object", "properties": {"slice": {"type": "object"}}})
    assert not accepts_slice(None)
    assert not accepts_slice({"type": "object", "properties": {"slice": {"type": "string"}}})

def test_context_has_slots_and_resolved():
    ctx = slice_context(checked_fixture(), run_input_fixture(process_overrides={"layer_height": 0.16}))
    assert [s.material for s in ctx.slots] == ["PLA", "PETG"]
    assert ctx.resolved["layer_height"] == "0.16"
    assert ctx.source == {"kind": "output", "id": "out-1", "plate_id": 1}
```

Route test: `test_list_flows_for_slice` — of two flows, only the one with a `slice` object input is listed.

- [ ] **Step 2: Run them to see them fail.** `uv run --frozen pytest tests/bambuddy/test_slice_context.py -v` → FAIL.

- [ ] **Step 3: Implement.** Build `resolved` from the same parts `plan_run` merges for `process_overrides` (profiles, template `print_settings`, supports, tower, sequence, request), so the flow sees what would print. Factor that merge in `print_run.py` into `base_process_overrides(...) -> dict[str, ProcessValue]` and call it from both places. That refactor keeps behaviour: `tests/test_print_workflow.py` must stay green.

- [ ] **Step 4: Run `tests/bambuddy/`, `tests/flows/test_flow_routes.py`, `tests/test_print_workflow.py`.** Expected: PASS.

- [ ] **Step 5: Commit** (`feat(print): slice context for bound flows`).

---

### Task 5: Read the plate, only with a grant

Read-tier tools run without a grant today (`flow_tools.py` `_run_tool`). The spec asks for a grant to read the plate's 3MF, so the plate read is a host function of its own, gated. A bound run (a run whose inputs hold `slice`) also needs that grant for any `tool(...)` call whose arguments name the slice's source (its `output_id` or `library_file_id`), so `tool("get_output_plates", …)`, `tool("analyze_geometry", …)` or `tool("download_3mf", …)` cannot read the plate around the gate. This checks the arguments, not a list of tool names.

The gate does not cover other names for the same bytes: a library copy of the output (another `library_file_id`), a blob key or a download URL that a flow got from another call, or a Bambuddy archive of an earlier print of the plate. Step 5 lists them in `docs/features/flows.md`.

**Files:**
- Modify: `backend/scadbuddy/flows/grants.py` (`HostFn` gets `"plate"`; `_BOUNDS` allows no bound but `max_calls` for it)
- Modify: `backend/scadbuddy/workflows/flow_tools.py` (new host function `plate`, in `SCRIPT_TOOLS`)
- Modify: `frontend/src/components/flows/GrantEditor.tsx` (the new `fn` in its picker)
- Test: `backend/tests/flows/test_grant_gate.py`, `backend/tests/flows/test_agent_host_functions.py`

**Interfaces:**
- Consumes: `SliceContext.source` (Task 4), passed in the run's inputs.
- Produces: `source_named(args: dict[str, Any], source: dict[str, Any]) -> bool` in `flow_tools.py`: True when any value under `output_id` or `library_file_id` in `args` (at any depth) equals the source's id. `_run_tool` calls it in a bound run before a read call, and fails that call with `NoApprovalError` when there is no `plate` rule.
- Produces: the gate's three answers: no `plate` rule → fail at once; a `plate` rule in a grant that is only requested (an agent's) → wait for the person's decision on the grant, as an outward call waits; an approved one → read.
- Produces: host function `async def plate() -> PlateRead`, where `PlateRead` has `objects` (from `get_output_plates` / `GET /print/library/{id}/plates`, the source's plate only), `geometry` (`GeometryAnalysis` with per-part bed contact, Task 1) and `slots` (part → slot). It reads `inputs().slice.source`. It fails with `NoApprovalError` when the run's grant has no rule with `fn: "plate"`; with a `plate` rule in a grant that is only requested (an agent's), it waits for the person's decision on the grant, under the run's approval timeout, and a denial fails it with `NoApprovalError`.

- [ ] **Step 1: Write the failing tests**

```python
async def test_plate_without_grant_fails(flow_env):
    run = await flow_env.run(SCRIPT_CALLING_PLATE, inputs={"slice": CONTEXT}, grant=None)
    assert run.status == "failed"
    assert "plate" in run.result and "grant" in run.result

async def test_tool_read_of_the_source_needs_the_plate_grant(flow_env):
    run = await flow_env.run('tool("get_output_plates", {"output_id": "out-1"})',
                             inputs={"slice": CONTEXT}, grant=None)   # CONTEXT.source.id == "out-1"
    assert run.status == "failed" and "plate" in run.result

async def test_tool_read_of_another_output_is_not_gated(flow_env):
    run = await flow_env.run('tool("get_output_plates", {"output_id": "out-2"})',
                             inputs={"slice": CONTEXT}, grant=None)
    assert run.status == "succeeded"

async def test_plate_waits_for_an_agent_grant(flow_env):
    run = flow_env.start(SCRIPT_RETURNING_PLATE_CONTACT, inputs={"slice": CONTEXT},
                         grant=grant_spec(rules=[{"fn": "plate"}]), started_by=AGENT)
    assert (await flow_env.wait_for_status(run, "waiting")).waiting_on[0].fn == "plate"
    await flow_env.approve_grant(run)
    assert (await flow_env.result(run)).status == "succeeded"

async def test_plate_with_grant_reads_bed_contact(flow_env):
    grant = grant_spec(rules=[{"fn": "plate"}])
    run = await flow_env.run(SCRIPT_RETURNING_PLATE_CONTACT, inputs={"slice": CONTEXT}, grant=grant)
    assert run.value == {"1": pytest.approx(100.0), "2": 0.0}
```

- [ ] **Step 2: Run them to see them fail.** `uv run --frozen pytest tests/flows/test_grant_gate.py -k plate -v` → FAIL.

- [ ] **Step 3: Implement** `plate()` with `_send` to the two existing routes and the grant check of `_grant_verdict` (`GrantCall("plate", None, {}, ...)`). It adds a host function name, so `HOST_FUNCTION_NAMES` changes and `offers_host_functions` covers the rolling update.

- [ ] **Step 4: Run `tests/flows/` and the frontend `GrantEditor.test.tsx`.** Expected: PASS.

- [ ] **Step 5: Document the gaps.** In `docs/features/flows.md` ("Bound to a setting", Task 9 writes that section; create its heading here), list the read paths the gate does not cover, as above, and link an issue that tracks them.

- [ ] **Step 6: Commit** (`feat(flows): plate() host function behind a grant`).

---

### Task 6: Resolve the bound flows in the print run

**Files:**
- Create: `backend/scadbuddy/workflows/bound_flows.py`
- Modify: `backend/scadbuddy/workflows/printing.py` (`PrintRunWorkflow.run`, `_print`), `backend/scadbuddy/workflows/print_activities.py` (`print_plan` input), `backend/scadbuddy/bambuddy/print_run.py` (`plan_run` takes resolved values), the worker's activity list
- Test: `backend/tests/test_print_bound_flows.py`

**Interfaces:**
- Consumes: `SettingBinding`, `parse_answer`, `sources_of`, `BoundFlowError` (Task 3); `slice_context` (Task 4); `Run.value` (Task 2).
- Produces:

```python
BOUND_PATCH = "print-bound-flows"

class BoundStart(BaseModel):
    print_run_id: str; index: int; binding: SettingBinding; context: SliceContext; started_by: dict[str, Any]
class BoundRead(BaseModel):
    run_id: str
    status: Literal["running", "waiting", "succeeded", "failed"]
    value: Any; has_value: bool; error: str | None; flow_name: str; version: int

@activity.defn(name="bound_flow_start")  async def bound_flow_start(start: BoundStart) -> str      # run id
@activity.defn(name="bound_flow_wait")   async def bound_flow_wait(run_id: str) -> BoundRead  # returns only when the run has ended
@activity.defn(name="bound_flow_cancel") async def bound_flow_cancel(run_id: str) -> None

class BoundResolution(BaseModel):
    process: dict[str, ProcessValue]
    filament: dict[int, dict[str, ProcessValue]]
    sources: list[BoundSource]
```

- `PlanInput` gets `bound: BoundResolution | None = None`. `plan_run(..., bound: BoundResolution | None = None)` lays `bound.process` over the merged `process_overrides` (after `request.overrides()`), and `bound.filament` over `filament_overrides` per slot (native slicer only, refused on Bambuddy's slicer as `FILAMENT_SETTINGS_REFUSAL` does).
- The idempotency key of each start is `f"print-{print_run_id}-{index}"`, so a retry of the activity or of the request reuses the run.
- The run is started as the print's starter (`started_by`) with `binding.grant`, under the rule of `RunCreate.grant`: a grant from the browser is approved as sent; a grant from an agent (`print_output`, Task 9) is only requested until a person approves it on the flow run's page. While it is requested, `plate()` and a gated `tool(...)` read wait for that decision, under the run's approval timeout; a denial fails them with `NoApprovalError`, and the slice stops (`bound-flow-failed`).

Workflow loop (behind `workflow.patched(BOUND_PATCH)`, only when `input.request.bound_settings`):

```
resolved = context.resolved (copy)
for index, binding in enumerate(bindings):
    run_id = await execute_activity(bound_flow_start, BoundStart(..., context with resolved))
    read = await execute_activity(bound_flow_wait, run_id,
                                  start_to_close_timeout=1 h, heartbeat_timeout=30 s,
                                  retry_policy=RetryPolicy(maximum_attempts=0))   # no limit
    if read.status == "failed": refuse with read.error
    values, reason = parse_answer(binding, read.value if read.has_value else NO_VALUE)  # BoundFlowError → refuse
    merge values into resolved; append sources
```

`bound_flow_wait` reads the run every 5 s, heartbeats every 10 s, and returns when the status is `succeeded` or `failed`. A flow that waits days on a prompt costs the print run's history a fixed number of events per binding: an attempt that times out at 1 h is retried, and Temporal records only the last attempt. So no polling loop and no timer grows the history toward its event limit, and no `continue_as_new` is needed.

A refusal is `PrintRunError` with problem type `bound-flow-failed` and detail `Flow <name> v<version> failed: <error>`. On cancel of the print while a flow run is open, call `bound_flow_cancel` in a `finally` shielded from the cancel.

- [ ] **Step 1: Write the failing tests** (time-skipping Temporal env, fake API, as `tests/test_print_workflow.py` does)

```python
async def test_bound_value_reaches_the_slice(env):
    result = await env.print(bound_settings=[{"keys": ["bed_temperature"], "flow_id": FLOW_65}])
    assert env.sliced_process_overrides()["bed_temperature"] == "65"
    assert result.bound_settings[0].model_dump().items() >= {"key": "bed_temperature", "value": "65", "flow_name": "bed-contact", "version": 2}.items()

async def test_one_flow_for_two_keys_runs_once(env):
    await env.print(bound_settings=[{"keys": ["a", "b"], "flow_id": FLOW_AB}])
    assert env.flow_starts(FLOW_AB) == 1

async def test_later_flow_sees_earlier_value(env):
    await env.print(bound_settings=[{"keys": ["a"], "flow_id": FLOW_A_IS_1},
                                   {"keys": ["b"], "flow_id": FLOW_B_IS_A_PLUS_1}])
    assert env.sliced_process_overrides()["b"] == "2"  # FLOW_B_IS_A_PLUS_1 parses "1" from slice.resolved

async def test_failed_flow_stops_the_slice(env):
    with pytest.raises(PrintRefused) as err:
        await env.print(bound_settings=[{"keys": ["a"], "flow_id": FLOW_RAISES}])
    assert err.value.type == "bound-flow-failed"
    assert "boom" in err.value.detail
    assert env.slices == 0

async def test_prompt_waits_then_resolves(env):
    task = env.start_print(bound_settings=[{"keys": ["a"], "flow_id": FLOW_PROMPTS}])
    await env.answer_task({"a": 7})
    assert (await task).bound_settings[0].value == "7"

async def test_cancel_while_flow_waits_cancels_flow_run(env): ...
async def test_retry_reuses_flow_runs(env): ...      # same request key twice → one flow start
async def test_long_wait_keeps_history_small(env):
    task = env.start_print(bound_settings=[{"keys": ["a"], "flow_id": FLOW_PROMPTS}])
    await env.skip(days=3)          # the wait activity times out and retries many times
    await env.answer_task({"a": 7})
    await task
    assert env.history_length() < 200
async def test_no_bindings_adds_no_commands(env):    # replay of a recorded history without the patch
    await env.replay("print_run_history.json")
```

- [ ] **Step 2: Run them to see them fail.** `cd backend && uv run --frozen pytest tests/test_print_bound_flows.py -v` → FAIL.

- [ ] **Step 3: Implement** the activities (they call the API's `start_flow_run` and run read through the print worker's CRUD client with its service credential; add CRUD routes if the worker has none for flows, per root `CLAUDE.md` "Database access"), the loop, and the `plan_run` parameter.

- [ ] **Step 4: Run `tests/test_print_bound_flows.py`, `tests/test_print_workflow.py`, `tests/test_print_native_workflow.py`, `tests/test_slice_replay.py`.** Expected: PASS.

- [ ] **Step 5: Commit** (`feat(print): run bound flows at slice time (#9134)`).

---

### Task 7: Record, remember and print again

**Files:**
- Modify: `backend/scadbuddy/bambuddy/print_run.py` (`PrintRunResult.bound_settings: list[BoundSource] | None`, `RecordedChoices.bound_settings: list[SettingBinding] | None`)
- Modify: `backend/scadbuddy/api/print_history.py` (`PrintRecord.bound_settings` lists the sources; `PrintAgainSeed.bound_settings: list[SettingBinding] | None` carries the bindings, not the values)
- Modify: `backend/scadbuddy/library/settings_store.py` (`ModelPrintChoices.bound_settings`, with its remember toggle as the other choices)
- Test: `backend/tests/api/test_print_history.py` (or the file that tests `PrintRecord`), `backend/tests/test_settings_store*.py`

- [ ] **Step 1: Write the failing tests**

```python
def test_print_record_lists_bound_sources(client, recorded_run_with_bound):
    body = client.get(f"/api/v1/prints/{ARCHIVE_ID}").json()
    assert body["bound_settings"] == [{"key": "bed_temperature", "value": "65", "flow_id": "f", "flow_name": "bed-contact",
                                       "version": 2, "run_id": "r", "reason": "only PETG touches the bed"}]

def test_print_again_sends_bindings_not_values(client, recorded_run_with_bound):
    again = client.get(f"/api/v1/prints/{ARCHIVE_ID}").json()["print_again"]["seed"]
    assert again["bound_settings"] == [{"keys": ["bed_temperature"], "flow_id": "f", "grant": None}]
    assert "bed_temperature" not in (again.get("process_overrides") or {})

def test_bindings_are_remembered(store):
    store.set_library_choices(1, ModelPrintChoices(bound_settings=[SettingBinding(keys=["a"], flow_id="f")]))
    assert store.library_choices(1).bound_settings[0].flow_id == "f"
```

A stored grant is not remembered: its `expires_at` passes. The dialog asks again (Task 8).

- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the touched test files and `tests/test_print_workflow.py`.** Expected: PASS.
- [ ] **Step 5: Commit** (`feat(print): record and remember bound settings`).

---

### Task 8: The Dynamic tab and the ✦ line

**Files:**
- Create: `frontend/src/components/print/DynamicSettings.tsx`, `DynamicSettings.test.tsx`
- Create: `frontend/src/components/print/BoundValue.tsx`, `BoundValue.test.tsx`
- Modify: `frontend/src/components/PrintPicker.tsx` (the `slicer` section: a "Dynamic" tab beside "Any setting, by key"; the request body; remembered choices; the refusal), `frontend/src/components/print/QueuedPanel.tsx` (bound sources), the print record page, `frontend/src/mocks/` (flows `?for=slice`, a run result with `bound_settings`, a `bound-flow-failed` refusal)
- Test: the files above

**Interfaces:**
- Consumes: `GET /api/v1/workflows?for=slice` (Task 4), `bound_settings` on the request, result and record (Tasks 3, 7), problem type `bound-flow-failed` (Task 6).
- Produces: `DynamicSettings({ value, flows, onChange, disabled })`; `boundText(source: BoundSource, unit?: string): string`.

`boundText` copy (exact): `` `${value}${unit ? ' ' + unit : ''}, from flow ${flow_name} v${version}` `` plus `` `: ${reason}` `` when there is a reason. The ✦ is drawn before it, with `aria-label="From a flow"`.

- [ ] **Step 1: Write the failing tests**

```ts
it('names the value and its source', () => {
  expect(boundText({ key: 'bed_temperature', value: '65', flow_name: 'bed-contact', version: 2,
    reason: 'only PETG touches the bed', flow_id: 'f', run_id: 'r' }, '°C'))
    .toBe('65 °C, from flow bed-contact v2: only PETG touches the bed')
})

it('binds a key to a flow', async () => {
  const onChange = vi.fn()
  render(<DynamicSettings value={[]} flows={[{ id: 'f', name: 'bed-contact', version: 2 }]} onChange={onChange} />)
  await user.type(screen.getByLabelText('Setting key'), 'bed_temperature')
  await user.selectOptions(screen.getByLabelText('Flow'), 'f')
  await user.click(screen.getByRole('button', { name: 'Bind' }))
  expect(onChange).toHaveBeenCalledWith([{ keys: ['bed_temperature'], flow_id: 'f', grant: null }])
})

it('adds a key to a flow already bound', ...)          // one entry, keys ['a', 'b']
it('asks for the plate grant with a checkbox', ...)    // "May read the plate's 3MF" → grant.rules [{fn:'plate'}], expires in 1 day
it('shows the flow error when the print is refused', ...) // PrintPicker: detail of bound-flow-failed shown
```

- [ ] **Step 2: Run them to see them fail.** `cd frontend && pnpm gen:api && pnpm exec vitest run src/components/print/DynamicSettings.test.tsx src/components/print/BoundValue.test.tsx` → FAIL.
- [ ] **Step 3: Implement.** Order in the list is the run order; give each row up and down buttons. A key typed in the Dynamic tab that is also in "Any setting, by key" shows the Task 3 message under it and disables Print.
- [ ] **Step 4: Run `pnpm lint && pnpm typecheck && pnpm test` for the touched files.** Expected: PASS.
- [ ] **Step 5: Commit** (`feat(print): Dynamic tab binds settings to flows`).

---

### Task 9: Agent tool, docs and the end-to-end check

**Files:**
- Modify: `agent/src/tools/print.ts` (`print_output` input `bound_settings`, and its phrase in the approval text)
- Modify: `docs/features/print-dialog-and-slicing.md`, `docs/features/flows.md` (a "Bound to a setting" section: the `slice` input, the answer shapes, `plate()` and its grant)
- Create: `frontend/e2e/print-dynamic.spec.ts`
- Create: `backend/tests/fixtures/flows/bed_contact.py` (the example flow; used by a Task 6 style test)
- Test: `agent/test/` tool test beside the existing `print_output` one; the e2e spec

- [ ] **Step 1: Write the failing tests**
  - Agent: `print_output` with `bound_settings` sends it in the body and its approval phrase says `bed_temperature from flow bed-contact`.
  - Backend: `test_bed_contact_flow_picks_petg_temperature` — a plate where only the PETG part touches the bed, PLA in slot 1 at 55 °C and PETG in slot 2 at 70 °C, resolves `bed_temperature` to 70 with reason `only PETG touches the bed`. With `enable_support` true and `support_filament` = slot 1, it resolves to the higher of both and says so.
  - e2e (mocks): open the dialog, Advanced → Slicer settings → Dynamic, bind `bed_temperature` to `bed-contact`, tick the plate grant, Print; the queued panel shows `✦ 65 °C, from flow bed-contact v2: only PETG touches the bed`. A second test: the mock refuses with `bound-flow-failed`; the dialog shows the error and nothing is queued.
- [ ] **Step 2: Run them to see them fail.** `cd agent && pnpm exec vitest run <file>`; `cd backend && uv run --frozen pytest tests/test_print_bound_flows.py -k bed_contact`; `cd frontend && pnpm exec playwright test e2e/print-dynamic.spec.ts`.
- [ ] **Step 3: Implement** the tool field, the example flow, and the docs.
- [ ] **Step 4: Run the three commands again.** Expected: PASS. Then run the full suites the lanes need: `cd backend && uv run --frozen pytest -n auto`, `cd frontend && pnpm lint && pnpm typecheck && pnpm test`, `cd agent && pnpm test`.
- [ ] **Step 5: Commit** (`feat(print): bound settings in print_output, docs and e2e (#9134)`).

---

## Open questions (decided in the plan; the owner may change them)

- **Return value.** The flow's final value is parsed from the harness output into a new `workflow_runs.result_value` (Task 2), because a run has no structured result today.
- **`inputs()`.** It exists only with an inputs schema, so a bindable flow declares an object input named `slice` (Task 4).
- **Grant.** Read tools run without a grant today, so the plate read is a new host function `plate()` with grant `fn: "plate"` (Task 5). In a bound run, a `tool(...)` call whose arguments name the slice's source needs the same grant. Other runs and other sources are not changed. Other names for the same bytes (a library copy, a blob key, an archive) are not gated; Task 5 lists them. An agent's grant waits for a person, as `RunCreate.grant` does.
- **Preview slice and check.** The plan runs bound flows only in the print run, not in the dialog's background preview slice or `/check`. The preview shows the binding with "set at slice time".
- **Filament keys.** A bound filament key gets one value for every printed slot, native slicer only.
- **Python vs. Go.** #9134's spec puts its resolver in `tools/go/core`. The print path, the flow runner and the plan are Python, so this plan stays in Python.
