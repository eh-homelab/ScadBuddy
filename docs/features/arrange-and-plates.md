# Arrange and plates

## What it does

Lay several outputs or library files out on plates for one print: pick sources, choose a
plate and printer, and save the arranged result as a new output. The plate size and the
H2C's dual-nozzle usable area come from the printer profile.

## How it works

Arrange is the same `TemplatePipeline` workflow as a render, with `kind == "arrange"`: it
packs the chosen pieces with `allow_own=False` and writes an output
([workflows.md](../architecture/workflows.md#render-split-by-colour-3mf)). Packing is a
rectangle packer with a fixed gap. For the H2C's plate rules (usable area, prime-tower
keep-out) see the repo skill `.claude/skills/h2c-plate-layout`.

The plate viewer (#6277, spec `docs/superpowers/specs/2026-11-14-web-bambu-studio-design.md`
§4): `PlateEditor` draws a plate from its plate document (Go core's area `plate-documents`), each
part's mesh blob placed by its object's and its own transform, with the object list beside it in
print order. The list and the viewport share one selection: a click selects an object, a second
click its part, Alt selects a part, Shift adds or removes, and Shift with a drag draws a box over
objects (a plain drag turns the view). An object or part with its own settings carries a marker.
The host page turns capabilities on (`components/plate/capabilities.ts`); the library file
details turn on selection only, and show the old preview where core does not serve the area.
The object actions (#6279, `ObjectActions.tsx`, `usePlateActions.tsx`) are the toolbar's buttons
and each row's context menu: Delete (objects or parts), Duplicate… (a count, 1 to the save
route's `MAX_COPIES`), Split to objects and Split to parts (one object), Merge (two or more
objects, in print order) and Filament (one part's slot, from the document's slots in the plate's
spool colours). Only the actions the host grants show; an action the selection does not fit is
off. A row has the menu only when the host's `select` lets the selection hold that row, and
right-clicking a row outside the selection selects it first. Each action pushes one
operation of the save route (`backend/scadbuddy/render/plate_ops.py` `PlateOp`) onto the
unsaved edits, which Undo takes back. The plate, the list and the actions show the document as
those edits leave it (#10954, `plateModel.ts` `afterOps`): what a Delete, a Merge or a Split to
objects took is gone until Undo, and so is an object whose last part a Delete took; what they
make shows only after the save. A part of an object that an unsaved Split to parts names takes no
Delete or Filament, as the split may replace it. Delete is off while it would leave the document
no object, as the save route refuses that.

## Code

- UI: `frontend/src/components/ArrangeDialog.tsx:166`, `ArrangedPlates.tsx`,
  `ArrangeSourcePicker.tsx`, `frontend/src/lib/arrange.ts`; page `/edit/:outputId`
  (`frontend/src/App.tsx:115`).
- Route: `POST /api/v1/outputs/arrange` (`backend/scadbuddy/api/outputs.py:737`) →
  `RenderService.arrange` (`backend/scadbuddy/render/submit.py:460-485`).
- Packing: `backend/scadbuddy/workflows/arrange.py:223`, `packing.py:16` (`GAP_MM`).
- Plates: `backend/scadbuddy/api/plates.py:25`, `backend/scadbuddy/render/plate_profiles.py`.
- Plate viewer: `frontend/src/components/plate/` (`PlateEditor`, `PlateViewport`, `ObjectList`,
  `ObjectActions`, `usePlateActions`, `useSelection`, `usePendingOps`), `frontend/src/api/plateDocument.ts`; routes
  `GET /api/v1/{outputs/{id},library/files/{id}}/plate-document` and
  `GET /api/v1/plate-meshes/{name}` (`tools/go/core/internal/platedocs`).

## Data

- Outputs (each one's record is its `outputs` row, #7255, which also lists them, #7257;
  its bytes are blobs of kind `output`, #7256), blob keys `output-<job>-<i>`; library pieces read through
  `backend/scadbuddy/render/objects3mf.py`.

## Tests

- Backend: `backend/tests/test_arrange_packing.py`, `test_arrange_workflow.py`,
  `test_arrange_outputs.py`, `test_arrange_recolour.py`, `backend/tests/api/test_arrange_api.py`.

## Limits and known issues

- The 5 mm gap ignores Bambu's by-object clearance
  ([#6246](https://github.com/eh-homelab/ScadBuddy/issues/6246)); dragging with clearance
  halos is [#3772](https://github.com/eh-homelab/ScadBuddy/issues/3772).
- The packer reserves the prime tower's real footprint and its keep-out
  (`backend/scadbuddy/render/plate.py:238`, `backend/scadbuddy/render/plate_profiles.py:280`).
- Saving an arranged output waits on reading what a render worker just stored
  ([#2811](https://github.com/eh-homelab/ScadBuddy/issues/2811)).
