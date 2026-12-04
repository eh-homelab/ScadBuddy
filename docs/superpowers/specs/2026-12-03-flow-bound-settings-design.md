# Flow-bound slicer settings

Status: design, approved 2026-12-03. Related:
[#9134](https://github.com/eh-homelab/ScadBuddy/issues/9134) (print tuning epic),
[#717](https://github.com/eh-homelab/ScadBuddy/issues/717) (filament profiles),
[#9094](https://github.com/eh-homelab/ScadBuddy/issues/9094) (the print dialog does not
name the effective preset),
[#9188](https://github.com/eh-homelab/ScadBuddy/issues/9188) (calibration suite per filament
type). Specs: [print tuning](2026-11-30-print-tuning-design.md),
[filament profiles](2026-10-13-filament-profiles-design.md),
[flow grants and git](2026-10-11-flow-grants-and-git-design.md),
[print flow](2026-09-24-print-flow-design.md).

## Intent

A dynamic slicer setting gets its value from a ScadBuddy flow. The slicer calls the flow,
gets the value, and uses it.

This is like the Dynamic tab of PancakeSlicer, where a setting has a formula such as
`= 1.125 × nozzle`. Here, the right-hand side is a flow. A flow can do anything that a
flow can do: read the 3MF, call the agent, or prompt a person.

Example: choose `bed_temperature` from the materials on the WHOLE plate that touch the
bed (z = 0). The flow reads the plate's objects and does the math.

This also serves the agentic print tuning work (benchy tuning, epic
[#9134](https://github.com/eh-homelab/ScadBuddy/issues/9134)).

## Design

### Binding

- In the Dynamic tab, the user binds a setting to a flow, for example
  `bed_temperature = flow bed-contact`.
- One flow can be bound to several keys.

### Resolution at slice time

- At slice time, the host runs the bound flows in order.
- A flow that covers several keys runs only once.
- The flow is an ordinary flow. `inputs()` gives it the slice context:
  - the printer,
  - the slots and their materials,
  - the presets,
  - the values resolved so far, including the results of earlier flows.
- The flow returns a single value, or a `{key: value}` map. Both can have an optional
  `reason`.

### Access

- The flow runs with a client scoped to that one run.
- The flow can read the plate's 3MF only if a grant allows it.

### Display and record

- The resolved value shows ✦ and its source, for example:
  "65 °C, from flow bed-contact v2: only PETG touches the bed".
- The print records the value and its source.

### Failure and prompts

- If a flow fails, the slice stops. The dialog shows the flow's error.
- Prompts work as in any flow. The UI prompt library is `prompt(...)` and
  `wait_for_human(...)`.

## Non-goals

- Bindings on the tuning layers of
  [#9134](https://github.com/eh-homelab/ScadBuddy/issues/9134).
- Saved answers.
- Timeout defaults.
- An automatic tuning loop.

The benchy tuning agent can call the same flows later.

## Approaches considered

1. **A flow per setting.** Chosen.
2. **A flow that writes profile versions ahead of time.** Dropped. It does not react to
   each plate.
3. **Formula-only bindings, as in PancakeSlicer.** Dropped. A formula cannot read
   geometry.

## Left to the builder

- Check how the "bed contact" of `analyze_geometry` handles painted bottom faces.
- Support material that prints in another filament also touches the bed. Support it.

## Where this lands in the code

Surveyed on `origin/main` at `2e7d94fec` (2026-12-03). Line numbers are as of that commit.

### Dynamic tab

- No Dynamic tab and no dynamic settings exist in the frontend or backend (a grep for
  `dynamic`, `Pancake` and `tuning_profile` over `frontend/src`, `backend/scadbuddy`,
  `agent/src` and `tools/go` finds nothing).
- The closest place is Advanced's "Slicer settings" section in
  `frontend/src/components/PrintPicker.tsx` (the `PrintSection` with `id="slicer"`, about
  line 3135). It holds `SlicerSettingsEditor` and `FilamentSettingsEditor`
  (`frontend/src/components/print/SlicerSettingsEditor.tsx`). The section ids are in
  `frontend/src/components/print/printSections.ts` `SectionId`.

### Settings resolution on a print

- The request: `backend/scadbuddy/bambuddy/print_run.py` `PrintRunRequest` (line 335),
  with `part_settings`, `process_overrides` and `filament_settings`.
- The merge: `plan_run` (line 4015). `process_overrides` is built at about line 4312:
  profiles, then the template's `print_settings`, supports, tower, sequence, then
  `request.overrides()` last. Filament settings per slot go to `filament_overrides`
  (about line 4304), native slicer only.
- The print workflow: `backend/scadbuddy/workflows/printing.py` `PrintRunWorkflow.run`
  (line 807) runs `print_check`, then `_print` runs the activity `print_plan`
  (line 1030, `workflows/print_activities.py` line 459).
- The preview slice and the check: `backend/scadbuddy/api/printing.py`
  `/outputs/{output_id}/check` (line 1563) and `/outputs/{output_id}/preview-slice`
  (line 1655).
- The record: `PrintRunResult` (`print_run.py` line 670) keeps `process_overrides`,
  `filament_settings` and `request` (`RecordedChoices`, line 641). The print record
  (`backend/scadbuddy/api/print_history.py` `PrintRecord`, line 401) reads them. A field
  for bound values and their sources goes beside them.
- Remembered choices: `backend/scadbuddy/library/settings_store.py` `ModelPrintChoices`
  (line 356).
- The repo rule: any slicer key goes through the one generic `process_overrides`; no
  per-key field (root `CLAUDE.md` "PR conventions"). A binding is by key, so it keeps
  the rule.

### The flow runner

- Start: `backend/scadbuddy/api/flows.py` `start_flow_run` (line 763) takes `RunCreate`
  (line 221: `grant`, `inputs`, `order_id`) and an idempotency key.
  `backend/scadbuddy/flows/launch.py` `start_execution` (line 53) starts
  `ProjectWorkflow` (id `flow-<run_id>`) on the projects queue.
- Inputs: `inputs()` exists only when the flow declares an inputs schema.
  `backend/scadbuddy/workflows/flow_tools.py` `inputs_tool` (line 1852) validates the
  run's inputs against that schema (`flows/inputs.py` `inputs_model`).
- Return value: `backend/scadbuddy/workflows/project.py` `ProjectWorkflow.execute`
  (line 230 on) gets one string from the harness's code-mode driver:
  `output:\n<stdout>\nresult: <repr of the JSON-native final value>`, or
  `Script error (...)`. It is stored as `Run.result` (`flows/models.py`), cut at
  `RESULT_MAX` (4096). There is no structured result field.
- Run-scoped client: `backend/scadbuddy/auth/run_tokens.py` mints a token per run. The
  run's host calls send it in `x-scadbuddy-run-token`.
- Grants: `backend/scadbuddy/flows/grants.py` `GrantRule`; `HostFn` is
  `queue_print`, `arrange` or `tool`. Only `outward` tools are gated
  (`flow_tools.py` `_run_tool`, line 1465). A `read` tool, such as
  `get_output_plates`, runs without a grant.
- Prompts: `flow_tools.py` `wait_for_human` (line 157) and `prompt` (line 271). They
  open a task and wait on a callback. A run waits as long as the task does.

### Geometry

- `backend/scadbuddy/render/geometry.py` `analyze_geometry` (line 836). Bed contact is
  downward faces within `BED_TOLERANCE_MM` of `bed_z`, the lowest vertex of the plate
  (about line 948). The result has only a total `bed_contact_area_mm2` and a footprint.
  `PartGeometry` (line 193) has no contact area per part.
- Each part is one closed solid per colour, numbered by extruder
  (`analyze_3mf`, line 1065). The analysis does not read painted faces of a 3MF.
- Support material is not in the 3MF mesh. The slicer makes it.
- Routes: `GET /api/v1/outputs/{output_id}/geometry` (`api/outputs.py`, about line 1595)
  and the library view (`bambuddy/library_view.py`, line 381). Agent tools:
  `agent/src/tools/outputs.ts` `get_output_plates` (line 263) and `analyze_geometry`
  (line 364).

### Go core and #9134

- `tools/go/core` has no print, flow or tuning code. Requests for those areas go on to
  the Python API.
- #9134 has a spec only (`2026-11-30-print-tuning-design.md`). It plans the resolver as a
  Go route in `tools/go/core`. No tuning-profile code exists.
