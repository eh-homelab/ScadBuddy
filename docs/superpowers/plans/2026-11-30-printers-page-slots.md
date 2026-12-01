# Printers page and slot dialog Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `/printers` page with one card per printer, where a click on an AMS slot opens one dialog that sets the slot from a spool or a preset in at most three clicks (eh-homelab/ScadBuddy#8948).

**Architecture:** The Python slot routes (`backend/scadbuddy/api/printer_slots.py`) take the printer model from the printer row and give each slot its nozzle, extruder, tag state, linked spool and a preset-mismatch flag. One new Python read lists the preset choices for a slot (the slicer's system presets and ScadBuddy's own, from the native catalogue). The frontend adds `pages/PrintersPage.tsx`, a slot dialog in `components/printers/`, and removes the slot form from Settings → Printers.

**Tech Stack:** Python 3.12, FastAPI, pydantic, pytest; React 19, Vite, vitest, msw, Playwright; the agent's TypeScript tools (zod, vitest).

**Spec:** `docs/superpowers/specs/2026-11-30-printers-page-slots-design.md`

## Global Constraints

- Simplified Technical English (ASD-STE100) in every UI string, comment, docstring, route description and doc: short sentences, active voice, one idea per sentence.
- Root `CLAUDE.md` "Writing docs and comments": no counts of things that change, no line numbers, no "only/every/never/always/the one" without a check that enforces it, no history in comments, no "currently/now/today" without a date and how it was measured.
- Generated API files (`backend/openapi.json`, `frontend/src/api/schema.d.ts`, `agent/src/api/schema.d.ts`) are gitignored. Never commit them. Run `pnpm gen:api` in `frontend/` and `agent/` before a local typecheck or vitest run.
- No new setting. If one becomes needed, its label and help go in `backend/scadbuddy/core/setting_docs.py`.
- A test's result must not depend on runner speed or the date. Use msw `delay` with a held promise, or fake timers, never a real wait budget.
- Load the `frontend-design:frontend-design` skill before Task 7, Task 8 and Task 9 (every UI task).
- New routes go in Go (#7667), except the ruled exception of the spec: the preset-choices read is a Python route beside the other slot routes, because only the Python API holds the slicer profile tree (`slicing/catalogue.py`). The slot routes have no Go copy (checked: `tools/go/core` has no `/printers/{id}/trays` or `/ams` route), so no Go change goes with them.
- No new database client, no migration. The per-spool memory uses the existing spool presets (`PUT /filament/spools/{spool_id}/presets`).
- Control goes over ScadBuddy's own LAN link only (#7641). No new Bambuddy read or write.
- Manual checks against a live printer or Bambuddy are GET-only.
- Local runs: only the changed test files, one file at a time; lint and typecheck. No full suites, and no local Postgres, Docker, Temporal or Playwright. A backend test marked `requires_postgres` (every module under `backend/tests/api/`, and `tests/filament/test_rfid_slots.py`) is written and left to CI; the step says so. Backend commands use the image's uv: `uvx uv@0.13.10 run --frozen …` in `backend/`.
- Never stash, amend or force push. Commit once per task with a conventional-commit title. The PR body says `Fixes #8948`.
- Every external fact gets a link; every measured fact says where and how (#259).

## Review Focus

- **Several printers of different models.** Each card reads its own `GET /printers/{id}/ams` and its own preset choices. A spool's suggestion on an H2C card must not show on a P1S card. Pinned by Task 2 (`test_the_view_takes_each_printers_model`), Task 4 (`test_choices_fit_the_printers_model`) and Task 7 (`shows one card per printer, each with its own model and slots`).
- **One nozzle against two.** A one-nozzle printer reports a second, empty `nozzles` entry (`bambuddy/extruders.py` `two_nozzles`). Its card shows one nozzle and its slots name no side. Pinned by Task 2 (`test_a_one_nozzle_printer_has_one_nozzle_and_extruder_0`) and Task 7 (`names no side on a one-nozzle printer`).
- **A printer with no LAN link.** `GET /printers/{id}/ams` answers 409 `not_lan_linked`. The card shows the printer and one line that says why there are no slots, with a link to Settings → Printers, and no error alert. Pinned by Task 7 (`says why a printer with no LAN link shows no slots`).
- **A stale `/ams` read while a configure is in flight.** A read that started before the configure answered must not replace the configured slot when it lands late. Pinned by Task 6 (`a read that started before a write answered does not land`) and Task 8 (`keeps the configured slot when an older read lands late`).
- **A spool whose type has no preset for this model and nozzle, and the remember toggle off.** The dialog shows no "suggested" row, offers the list and Advanced, and with the toggle off writes no spool preset. Pinned by Task 4 (`test_a_spool_with_no_preset_for_the_key_has_no_suggestion`) and Task 8 (`offers the list with no suggestion`, `with the toggle off writes no spool preset`).

An RFID slot is covered by Task 2 (`test_a_tagged_tray_is_rfid`) and Task 9 (`shows a tagged slot's values and asks nothing`).

---

## File Structure

Backend:
- Modify `backend/scadbuddy/printers/ams_slots.py`: `preset_model`, `configure_values(printer_model=…)`, new view fields (`SlotView`, `AmsView`, `NozzleView`), the preset-choice models and the pure `preset_choices` function.
- Modify `backend/scadbuddy/api/printer_slots.py`: `get_printer_ams` fills the new fields; `configure_printer_slot` passes the row's model; new route `get_printer_slot_preset_choices`.
- Modify `backend/scadbuddy/filament/rfid_slots.py`: `reconcile_slots` passes the row's model.
- Modify `backend/scadbuddy/bambuddy/catalogue.py` (`PresetChoice` temperatures) and `backend/scadbuddy/slicing/catalogue.py` (`_row`, `_own_choices`, `_own_flattens_over` fill them).
- Tests: `backend/tests/printers/test_ams_slots.py`, `backend/tests/slicing/test_catalogue.py` (both run locally), `backend/tests/api/test_printer_slots.py`, `backend/tests/filament/test_rfid_slots.py` (both Postgres: CI).

Agent:
- Modify `agent/src/tools/printerSlots.ts`, `agent/test/printerSlots.test.ts`.

Frontend:
- Modify `frontend/src/api/client.ts` (`slotPresetChoices`), `frontend/src/api/types.ts` (new type exports).
- Create `frontend/src/components/printers/usePrinterAms.ts` (+ test): one printer's AMS read, live, with write supersede.
- Create `frontend/src/components/printers/presetMemory.ts` (+ test): the remember-for-this-spool write.
- Create `frontend/src/pages/PrintersPage.tsx` (+ test), `frontend/src/components/printers/PrinterCard.tsx`, `frontend/src/components/printers/SlotSwatch.tsx`.
- Create `frontend/src/components/printers/SlotDialog.tsx` (+ test), `frontend/src/components/printers/SlotActions.tsx`.
- Modify `frontend/src/App.tsx`, `frontend/src/components/AppShell.tsx` (route and nav), `frontend/src/components/prints/NowPrinting.tsx` (link to the card), `frontend/src/components/filament/IdentifySpool.tsx` (`initialSearch`), `frontend/src/components/settings/Printers.tsx` (link in place of the slot form).
- Delete `frontend/src/components/settings/PrinterAmsSlots.tsx` and its test.
- Modify mocks `frontend/src/mocks/features/printerAmsSlots.ts`, `frontend/src/mocks/features/printers.ts`.
- Create `frontend/e2e/printers-page.spec.ts`.

Docs:
- Modify `docs/features/spools-and-filament.md` (the AMS slots section and its code and test lists), `docs/architecture/frontend.md` (routes table and sidebar sentence), `frontend/CLAUDE.md` (one layout entry).

---

### Task 1: The slot configure takes the printer's model from its row

**Files:**
- Modify: `backend/scadbuddy/printers/ams_slots.py` (`configure_values`, new `preset_model`)
- Modify: `backend/scadbuddy/api/printer_slots.py` (`configure_printer_slot`)
- Modify: `backend/scadbuddy/filament/rfid_slots.py` (`reconcile_slots`)
- Test: `backend/tests/printers/test_ams_slots.py`, `backend/tests/api/test_printer_slots.py`, `backend/tests/filament/test_rfid_slots.py`

**Interfaces:**
- Produces: `preset_model(row: PrinterRow) -> str | None` in `printers/ams_slots.py`: `bambuddy/filaments3mf.py` `model_key(row.model)` ("Bambu Lab H2C", "H2C" and "O1C" give "H2C"; `None` or blank gives `None`).
- Produces: `configure_values(..., *, printer: UUID, printer_model: str | None, spool=..., presets=..., k_values=..., catalogue=...)`. `printer_model` is a required keyword. With `None`, no spool preset is taken (`preset_for` is not called), so the body's preset id, else the material's generic id, is sent.

- [ ] **Step 1: Write the failing unit tests** in `tests/printers/test_ams_slots.py`:

```python
def test_preset_model_reads_the_row() -> None:
    assert s.preset_model(row(model="Bambu Lab H2C")) == "H2C"
    assert s.preset_model(row(model="O1C")) == "H2C"
    assert s.preset_model(row(model=None)) is None

def test_a_spool_preset_of_another_model_is_not_taken(catalogue: Catalogue) -> None:
    # The spool has a preset for "H2C" 0.4 only; the printer is a "P1S".
    params, sent = s.configure_values(SlotConfigureBody(), status_04(), tray(), 0, 0,
        printer=PRINTER, printer_model="P1S", spool=pla_spool(), presets=[h2c_04_basic()],
        catalogue=catalogue)
    assert sent.preset_id == "GFL99"  # the material's generic, not GFA00

def test_no_model_takes_no_spool_preset(catalogue: Catalogue) -> None:
    _, sent = s.configure_values(..., printer_model=None, presets=[h2c_04_basic()], catalogue=catalogue)
    assert sent.preset_id == "GFL99"
```

`row(**fields)` builds a `PrinterRow` (add the helper in the test file). `status_04`, `tray`, `pla_spool`, `h2c_04_basic` are small helpers in the same file: a one-nozzle 0.4 status, an AMS 0 tray, a PLA `m.Spool` with temperatures, an `EffectivePreset(printer_model="H2C", nozzle_diameter="0.4", slicer_filament="Bambu PLA Basic @BBL H2C", …)`.

- [ ] **Step 2: Run them and see them fail**

Run: `cd backend && uvx uv@0.13.10 run --frozen pytest tests/printers/test_ams_slots.py -q`
Expected: FAIL (`preset_model` not defined; `printer_model` unexpected keyword).

- [ ] **Step 3: Implement** `preset_model` and the `printer_model` keyword. Replace `PRINTER_MODEL` in `configure_values` with `printer_model`; drop the `PRINTER_MODEL` import from `ams_slots.py`. `configure_printer_slot` passes `printer_model=sc.preset_model(row)`. `reconcile_slots` in `rfid_slots.py` takes the model from the `row` it loops over: `preset_for(presets, model, nozzle)` with `model = sc.preset_model(row)`, a `None` model counts `no_preset`, and `configure_values` gets `printer_model=model`. Drop its `PRINTER_MODEL` import. Update the docstring of `configure_values` to name the row's model.

- [ ] **Step 4: Run the unit tests and see them pass**

Run: `cd backend && uvx uv@0.13.10 run --frozen pytest tests/printers/test_ams_slots.py -q`
Expected: PASS.

- [ ] **Step 5: Update the Postgres tests (left to CI)**
  - `tests/api/test_printer_slots.py`: `lan_printer` creates the row with `PrinterCreate(serial=SERIAL, name="H2C", model="H2C")`, and takes `model: str | None = "H2C"`. Add `test_configure_takes_the_spool_preset_of_the_rows_model`: a printer with `model="P1S"` and a spool with only an H2C 0.4 preset sends `tray_info_idx == "GFL99"`.
  - `tests/filament/test_rfid_slots.py`: the fixture's `INSERT INTO printers` sets `model` `'H2C'`. Add `test_a_printer_with_no_model_is_no_preset`: the same override tag on a printer whose model is null counts `report.no_preset == 1` and sends nothing.
  These modules are `requires_postgres`; CI runs them.

- [ ] **Step 6: Lint and type-check**

Run: `cd backend && uvx uv@0.13.10 run --frozen ruff check . && uvx uv@0.13.10 run --frozen ruff format --check . && uvx uv@0.13.10 run --frozen mypy`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add backend/scadbuddy/printers/ams_slots.py backend/scadbuddy/api/printer_slots.py backend/scadbuddy/filament/rfid_slots.py backend/tests/printers/test_ams_slots.py backend/tests/api/test_printer_slots.py backend/tests/filament/test_rfid_slots.py
git commit -m "feat(printers): the slot configure takes the printer model from its row (#8948)"
```

---

### Task 2: The AMS view names each slot's nozzle, tag, spool and preset mismatch

**Files:**
- Modify: `backend/scadbuddy/printers/ams_slots.py` (`SlotView`, `AmsView`, new `NozzleView`, new `nozzle_views`, new `slot_mismatch`)
- Modify: `backend/scadbuddy/api/printer_slots.py` (`get_printer_ams`, its `description`)
- Test: `backend/tests/printers/test_ams_slots.py`, `backend/tests/api/test_printer_slots.py`

**Interfaces:**
- Consumes: `preset_model` (Task 1); `nozzle_of`, `slot_extruder`; `bambuddy/extruders.py` `two_nozzles`, `LEFT`; `filament.inventory.trays(printer_uuid, seen_trays(status))` (`TrayHolder.spool`, `found_by`); `effective_presets_of`; `preset_for`; `slot_ids`; `_catalogue`.
- Produces on `SlotView` (all with defaults, so old clients still parse):
  - `extruder: int | None = None` (`slot_extruder`)
  - `nozzle_diameter: str | None = None` (`nozzle_of`)
  - `rfid: bool = False`: the report gives the tray a tag key (`SeenTray.tray_uuid` or `tag_uid` not `None`)
  - `remain: int | None = None` (`SeenTray.remain`)
  - `spool_id: UUID | None = None`, `spool_number: int | None = None`, `spool_grams_left: float | None = None` (the `TrayHolder` spool)
  - `spool_preset_id: str | None = None`: the tray id (`SlotIds.tray_info_idx`) of the linked spool's preset for the printer's model and the slot's nozzle
  - `preset_mismatch: bool = False`: `spool_preset_id` is set and differs from the slot's `preset_id`
- Produces on `AmsView`: `printer_model: str | None = None` (`preset_model(row)`), `nozzles: list[NozzleView] = []`.
- Produces `class NozzleView(BaseModel): extruder: int; diameter: str | None; nozzle_type: str | None` and `nozzle_views(status: PrinterStatus) -> list[NozzleView]`: extruder 0 alone on a one-nozzle printer, extruders 0 and 1 when `two_nozzles(status)`; blank strings become `None`.
- Produces `slot_mismatch(slot_preset: str | None, spool_preset: str | None) -> bool`.

- [ ] **Step 1: Write the failing unit tests** in `tests/printers/test_ams_slots.py`:

```python
def test_a_two_nozzle_printer_has_both_nozzles() -> None:
    views = s.nozzle_views(two_nozzle_status(right="0.4", left="0.6"))
    assert [(v.extruder, v.diameter) for v in views] == [(0, "0.4"), (1, "0.6")]

def test_a_one_nozzle_printer_has_one_nozzle_and_extruder_0() -> None:
    status = one_nozzle_status("0.4")  # a second, empty `nozzles` entry, as Bambuddy reports
    assert [(v.extruder, v.diameter) for v in s.nozzle_views(status)] == [(0, "0.4")]
    assert s.slot_extruder(status, 0, 2) == 0 and s.nozzle_of(status, 0, 2) == "0.4"

def test_a_slot_mismatch_needs_a_spool_preset() -> None:
    assert s.slot_mismatch("GFA00", "GFG00") is True
    assert s.slot_mismatch("GFA00", "GFA00") is False
    assert s.slot_mismatch("GFA00", None) is False
    assert s.slot_mismatch(None, "GFA00") is True
```

- [ ] **Step 2: Run them and see them fail**

Run: `cd backend && uvx uv@0.13.10 run --frozen pytest tests/printers/test_ams_slots.py -q`
Expected: FAIL (`nozzle_views`, `slot_mismatch` not defined).

- [ ] **Step 3: Implement** the models and the two functions in `ams_slots.py`. In `get_printer_ams`, read `filament.inventory.trays(UUID(row.id), seen_trays(status))` in the same `asyncio.gather` as the saved presets and places, and `effective_presets_of` for the linked spools in one transaction. Build the catalogue (`_catalogue(slicing)`) only when some linked spool has a preset for the key (`preset_for(presets, model, nozzle)` not `None`); with no catalogue (no slicer profiles) `spool_preset_id` stays `None`. Add `slicing: SlicingDep` to the route. Extend the route `description` with the new fields, one sentence each.

- [ ] **Step 4: Run the unit tests and see them pass**

Run: `cd backend && uvx uv@0.13.10 run --frozen pytest tests/printers/test_ams_slots.py -q`
Expected: PASS.

- [ ] **Step 5: Add the API tests (Postgres, left to CI)** in `tests/api/test_printer_slots.py`:
  - `test_the_view_names_each_slots_nozzle_and_extruder`: on `idle()` (AMS 0 on the left, 0.4; AMS 1 on the right, 0.6), `units[0]["slots"][0]` has `extruder == 1`, `nozzle_diameter == "0.4"`; `units[1]["slots"][0]` has `extruder == 0`, `nozzle_diameter == "0.6"`; `view["nozzles"]` lists both; `view["printer_model"] == "H2C"`.
  - `test_the_view_takes_each_printers_model`: a second printer (another serial) with `model="P1S"` answers `printer_model == "P1S"`; the same linked spool (H2C 0.4 preset only) gives `spool_preset_id is None` there and `"GFA00"` on the H2C (use the `catalogue` fixture).
  - `test_a_tagged_tray_is_rfid`: a report whose AMS 0 slot 0 has a non-zero `tray_uuid` gives `rfid is True`; a tray with zeros gives `False`.
  - `test_the_view_names_the_linked_spool_and_a_mismatch`: link a PLA spool with an H2C 0.4 `BASIC` preset to AMS 0 slot 0 (`PUT /api/v1/printers/{id}/trays/0/0/spool`) on a tray that reports `GFG00`; the slot has `spool_id`, `spool_number`, `spool_preset_id == "GFA00"`, `preset_mismatch is True`.
  - Change `test_the_view_reads_the_stored_report_and_sends_nothing` only as far as the new fixture model needs.

- [ ] **Step 6: Lint and type-check** (the Task 1 Step 6 commands). Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add backend/scadbuddy/printers/ams_slots.py backend/scadbuddy/api/printer_slots.py backend/tests/printers/test_ams_slots.py backend/tests/api/test_printer_slots.py
git commit -m "feat(printers): the AMS view names each slot's nozzle, tag, spool and preset mismatch (#8948)"
```

---

### Task 3: Catalogue rows carry their nozzle temperatures

**Files:**
- Modify: `backend/scadbuddy/bambuddy/catalogue.py` (`PresetChoice`)
- Modify: `backend/scadbuddy/slicing/catalogue.py` (`_row`, `_own_flattens_over`, `_own_choices`, the `_flattens` value)
- Test: `backend/tests/slicing/test_catalogue.py`

**Interfaces:**
- Produces on `PresetChoice`: `nozzle_temp_min: int | None = None`, `nozzle_temp_max: int | None = None`, from the flattened preset's first `nozzle_temperature_range_low` and `nozzle_temperature_range_high` values as integers (`None` when absent or not a whole number). Bambuddy's catalogue rows keep `None`.
- `_own_flattens_over` returns `(ok, filament_id, low, high)`, and the `_flattens` cache value keeps the two temperatures, so ScadBuddy's own rows carry them too.

- [ ] **Step 1: Write the failing tests** in `tests/slicing/test_catalogue.py`:

```python
def test_a_filament_row_carries_its_nozzle_range(profiles: Profiles) -> None:
    row = next(c for c in native_catalogue(profiles).filament if c.name == "Bambu PLA Basic @BBL H2C")
    assert (row.nozzle_temp_min, row.nozzle_temp_max) == (expected_low, expected_high)

async def test_an_own_row_carries_its_nozzle_range(profiles: Profiles) -> None: ...
```

Read `expected_low` and `expected_high` from the test tree (`tests/slicing/conftest.py` `PROFILES`) once while you write the test, and write them in as numbers. The own-row test follows the file's existing own-preset test setup (`with_own` over a document that sets `nozzle_temperature_range_low: ["200"]`, `…_high: ["240"]`) and asserts `(200, 240)`.

- [ ] **Step 2: Run them and see them fail**

Run: `cd backend && uvx uv@0.13.10 run --frozen pytest tests/slicing/test_catalogue.py -q`
Expected: FAIL (no attribute `nozzle_temp_min`).

- [ ] **Step 3: Implement** the two fields and fill them in `_row` and `_own_choices`. One helper `_temp(value: str | list[str] | None) -> int | None` beside `_first`.

- [ ] **Step 4: Run the tests and see them pass** (Step 2 command). Expected: PASS.

- [ ] **Step 5: Lint and type-check** (Task 1 Step 6). Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add backend/scadbuddy/bambuddy/catalogue.py backend/scadbuddy/slicing/catalogue.py backend/tests/slicing/test_catalogue.py
git commit -m "feat(slicing): catalogue rows carry their nozzle temperatures (#8948)"
```

---

### Task 4: The preset choices of a slot

**Files:**
- Modify: `backend/scadbuddy/printers/ams_slots.py` (models `SlotPresetChoice`, `SlotPresetChoices`; functions `fits_printer`, `preset_choices`)
- Modify: `backend/scadbuddy/api/printer_slots.py` (route `get_printer_slot_preset_choices`)
- Test: `backend/tests/printers/test_ams_slots.py`, `backend/tests/api/test_printer_slots.py`

**Interfaces:**
- Consumes: `preset_model`, `nozzle_of`, `slot_extruder` (Tasks 1 and 2); `PresetChoice` temperatures (Task 3); `slot_ids`; `preset_for`; `effective_presets`; `filament.catalog.resolve("materials", name)` (`m.Material.nozzle_temp_min`, `nozzle_temp_max`); `slicing/own_presets.py` `sb_id`.
- Produces the route `GET /printers/{printer_id}/trays/{ams_id}/{tray_id}/preset-choices`, query `spool_id: UUID | None`, `material: str | None` (1 to 32 printable characters). It takes the LAN row and the stored report (`_reach`: 404, 409 `not_lan_linked`), checks the slot (`known_slot`), sends nothing and is a read (no nudge). 404 for an unknown spool. Response model:

```python
PresetSourceKind = Literal["scadbuddy", "system"]

class SlotPresetChoice(BaseModel):
    slicer_filament: str          # the catalogue ref id: a preset name, or `sb-<id>`
    name: str
    source: PresetSourceKind      # `sb-<id>` refs are "scadbuddy"
    preset_id: str                # the row's filament_id: the slot's tray_info_idx
    material: str | None          # filament_type
    nozzle_temp_min: int | None   # the preset's, else the material catalogue's
    nozzle_temp_max: int | None
    suggested: bool = False

class SlotPresetChoices(BaseModel):
    printer_model: str | None
    nozzle_diameter: str | None
    extruder: int | None
    #: False when the image has no slicer profiles: no choices, and the dialog offers Advanced.
    available: bool
    #: The chosen spool's preset for this model and nozzle, when the catalogue knows it.
    suggested: SlotPresetChoice | None = None
    choices: list[SlotPresetChoice]
```

- Produces `fits_printer(row: PresetChoice, model: str, nozzle: str) -> bool`: true when `compatible_printers` is empty, or one entry ends with `f" {nozzle} nozzle"` and `model_key` of the rest equals `model`.
- Produces `preset_choices(catalogue: Catalogue, *, model: str | None, nozzle: str | None, material: str | None, spool_preset: m.EffectivePreset | None, material_temps: Mapping[str, tuple[int | None, int | None]]) -> tuple[SlotPresetChoice | None, list[SlotPresetChoice]]`. Rules:
  - No model or no nozzle: `(None, [])`.
  - A row needs a `filament_id`, and must `fits_printer`. With `material`, its `filament_type` must match it, compared without case.
  - The order: ScadBuddy's own rows, then system rows, each by name.
  - `suggested`: the row whose ref id is `spool_preset.slicer_filament` (also by setting id, as `slot_ids` reads one), with `suggested=True`, put first in `choices` whatever the material filter, and not listed twice. `None` when `spool_preset` is `None` or the catalogue does not resolve it.
  - A row with no temperatures takes `material_temps[filament_type.upper()]` when present.
- The route builds `material_temps` with one `filament.catalog.resolve("materials", …)` per distinct `filament_type` in the answer, and `spool_preset` with `preset_for(effective_presets(conn, spool_id), model, nozzle)`.

- [ ] **Step 1: Write the failing unit tests** in `tests/printers/test_ams_slots.py` (a hand-built `Catalogue` with an H2C 0.4 PLA row, an H2C 0.6 PLA row, a P1S 0.4 PLA row, an H2C 0.4 PETG row, one `sb-…` own row with empty `compatible_printers`, and one row with no `filament_id`):

```python
def test_choices_fit_the_printers_model() -> None:
    _, rows = s.preset_choices(CAT, model="P1S", nozzle="0.4", material=None, spool_preset=None, material_temps={})
    assert [r.name for r in rows] == ["My PLA", "Bambu PLA Basic @BBL P1S"]

def test_choices_fit_the_slots_nozzle() -> None:
    _, rows = s.preset_choices(CAT, model="H2C", nozzle="0.6", ...)
    assert "Bambu PLA Basic @BBL H2C 0.6 nozzle" in [r.name for r in rows]
    assert "Bambu PLA Basic @BBL H2C" not in [r.name for r in rows]

def test_choices_take_the_material_and_drop_rows_with_no_filament_id() -> None:
    _, rows = s.preset_choices(CAT, model="H2C", nozzle="0.4", material="petg", ...)
    assert [r.material for r in rows] == ["PETG"]

def test_the_spools_preset_is_suggested_first() -> None:
    suggested, rows = s.preset_choices(CAT, model="H2C", nozzle="0.4", material="PETG",
        spool_preset=preset("Bambu PLA Basic @BBL H2C"), material_temps={})
    assert suggested is not None and suggested.suggested and rows[0] == suggested
    assert [r.name for r in rows].count("Bambu PLA Basic @BBL H2C") == 1

def test_a_spool_with_no_preset_for_the_key_has_no_suggestion() -> None:
    suggested, rows = s.preset_choices(CAT, model="P1S", nozzle="0.4", material=None,
        spool_preset=None, material_temps={})
    assert suggested is None and not any(r.suggested for r in rows)

def test_no_model_or_no_nozzle_has_no_choices() -> None:
    assert s.preset_choices(CAT, model=None, nozzle="0.4", ...) == (None, [])
    assert s.preset_choices(CAT, model="H2C", nozzle=None, ...) == (None, [])

def test_a_row_with_no_temperatures_takes_the_materials() -> None:
    _, rows = s.preset_choices(CAT, ..., material_temps={"PLA": (190, 230)})
    own = next(r for r in rows if r.source == "scadbuddy")
    assert (own.nozzle_temp_min, own.nozzle_temp_max) == (190, 230)
```

- [ ] **Step 2: Run them and see them fail**

Run: `cd backend && uvx uv@0.13.10 run --frozen pytest tests/printers/test_ams_slots.py -q`
Expected: FAIL (`preset_choices` not defined).

- [ ] **Step 3: Implement** the models, `fits_printer`, `preset_choices` and the route. The route's `description` says what it reads and every refusal, in the style of the file's other descriptions. Its summary: "The presets that fit an AMS slot".

- [ ] **Step 4: Run the unit tests and see them pass** (Step 2 command). Expected: PASS.

- [ ] **Step 5: Add the API tests (Postgres, left to CI)** in `tests/api/test_printer_slots.py`, with the `catalogue` fixture extended by rows as needed:
  - `test_preset_choices_read_the_slots_nozzle_and_the_rows_model`: AMS 1 slot 0 on `idle()` answers `nozzle_diameter == "0.6"`, `extruder == 0`, `printer_model == "H2C"`, and only 0.6 rows; `scripted.published == []`.
  - `test_preset_choices_suggest_the_spools_preset`: with `spool_id` of a `preset_spool(client, BASIC)`, `suggested["slicer_filament"] == BASIC` and `choices[0]["suggested"] is True`.
  - `test_preset_choices_with_no_slicer_profiles_are_unavailable`: `_catalogue` patched to `None` answers 200, `available is False`, `choices == []`.
  - `test_preset_choices_refuse_a_printer_with_no_lan_link`: 409 `not_lan_linked`; an unknown spool is 404.

- [ ] **Step 6: Lint and type-check** (Task 1 Step 6). Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add backend/scadbuddy/printers/ams_slots.py backend/scadbuddy/api/printer_slots.py backend/tests/printers/test_ams_slots.py backend/tests/api/test_printer_slots.py
git commit -m "feat(printers): the preset choices of an AMS slot (#8948)"
```

---

### Task 5: The agent reads a slot's preset choices

**Files:**
- Modify: `agent/src/tools/printerSlots.ts`
- Test: `agent/test/printerSlots.test.ts`

**Interfaces:**
- Consumes: the route of Task 4.
- Produces the tool `printer_slot_preset_choices`, `risk: 'read'`, `routes: ['GET /api/v1/printers/{printer_id}/trays/{ams_id}/{tray_id}/preset-choices']`, input `{ printer_id, ams_id, tray_id, spool_id?: uuid, material?: string (1..32) }`. Its description says it sends nothing and names the fields of the answer. The coverage check (`agent/test/coverage.test.ts`) then needs no allowlist entry.

- [ ] **Step 1: Write the failing test** `it('reads a slot’s preset choices with the spool and material as query')`: an msw handler on `${BASE}/trays/1/0/preset-choices` records `url.searchParams`; the tool answers the handler's body; the params are `spool_id` and `material` as sent, and the path fields are not in the query.

- [ ] **Step 2: Run it and see it fail**

Run: `cd agent && pnpm gen:api && pnpm exec vitest run test/printerSlots.test.ts`
Expected: FAIL (no tool `printer_slot_preset_choices`).

- [ ] **Step 3: Implement** the tool beside `printer_ams_get`, in the same shape.

- [ ] **Step 4: Run the test, then the coverage test, and see them pass**

Run: `cd agent && pnpm exec vitest run test/printerSlots.test.ts && pnpm exec vitest run test/coverage.test.ts`
Expected: PASS.

- [ ] **Step 5: Lint and type-check**

Run: `cd agent && pnpm lint && pnpm exec tsc --noEmit -p .`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add agent/src/tools/printerSlots.ts agent/test/printerSlots.test.ts
git commit -m "feat(agent): read an AMS slot's preset choices (#8948)"
```

---

### Task 6: The frontend's AMS read, preset choices and mocks

**Files:**
- Modify: `frontend/src/api/client.ts` (`slotPresetChoices`), `frontend/src/api/types.ts` (`NozzleView`, `SlotPresetChoice`, `SlotPresetChoices`)
- Create: `frontend/src/components/printers/usePrinterAms.ts`, `frontend/src/components/printers/usePrinterAms.test.tsx`
- Modify: `frontend/src/mocks/features/printerAmsSlots.ts`, `frontend/src/mocks/features/printers.ts`

**Interfaces:**
- Produces `api.slotPresetChoices(id: string, ams: number, tray: number, query: { spool_id?: string; material?: string }) => Promise<SlotPresetChoices>`.
- Produces `usePrinterAms(printerId: string): PrinterAms` in `usePrinterAms.ts`:

```ts
export type AmsRead =
  | { state: 'loading' }
  | { state: 'ready'; view: AmsView }
  | { state: 'no-lan'; detail: string }   // 409 `not_lan_linked`
  | { state: 'failed'; detail: string }
export interface PrinterAms {
  read: AmsRead
  /** Reads again in the background. */
  refresh: () => void
  /** Shows `view` at once; a read that started before this call does not land. Then reads again. */
  wrote: (view: AmsView) => void
}
```

  It reads on mount, on a `printers` signal of kind `printer.report` or `printer.changed` whose `data.printer_id` is this printer (no sooner than `NOW_SIGNAL_MS` after the last read, as `usePrintersNow` does), on `'resync'`, when the tab shows again, and every `NOW_POLL_MS` while shown. Each read carries a generation; `wrote` raises it, so an older read's answer is dropped.
- Produces in the mocks:
  - `printerAmsSlots.ts`: one AMS state per printer id (`amsFor(id)`), seeded with today's H2C units for any id; `setMockAms(id, { units, nozzles })`; `ONE_NOZZLE_UNITS` (one AMS, four slots, every slot `extruder: 0`, `nozzle_diameter: '0.4'`); the view's `printer_model` is the printers mock row's `model` with a leading "Bambu Lab " taken off; `nozzles` defaults to the H2C's two (extruder 0 `0.4`, extruder 1 `0.4`); the H2C seed's AMS-A slot 0 is `rfid: true`, slot 1 links spool S-3 with `preset_mismatch: true` and `spool_preset_id: 'GFA00'`.
  - A handler for `GET /api/v1/printers/:id/trays/:ams/:tray/preset-choices`: `lanRefusal` first; rows from a fixed list filtered by model, nozzle and `material` as the backend's rules say; `setMockPresetChoices(rows)`, `setMockSuggested(slicerFilament | null)`, `setMockPresetsUnavailable(on)`.
  - `printers.ts`: `setMockPrinterModel(id: string, model: string | null)`, which emits `printer.changed`.

- [ ] **Step 1: Write the failing tests** in `usePrinterAms.test.tsx` (render a probe component through `renderPage` or `renderHook` with the msw server):
  - `it('reads the AMS of the printer it names')`: `read.state` becomes `'ready'` with the mock's units.
  - `it('says no-lan for a printer with no LAN link')`: a printer row with `lan_linked` false gives `{ state: 'no-lan' }` with the mock's 409 text.
  - `it('reads again on a report of its own printer only')`: emit `printer.report` for another id: no read; for this id: one read after `NOW_SIGNAL_MS` (fake timers).
  - `it('a read that started before a write answered does not land')`: hold the next `GET /ams` answer behind a promise (`server.use` with an awaited gate), call `refresh()`, call `wrote(configuredView)`, release the old answer: `read.view` is still `configuredView`; the read `wrote` starts then lands.

- [ ] **Step 2: Run them and see them fail**

Run: `cd frontend && pnpm gen:api && pnpm exec vitest run src/components/printers/usePrinterAms.test.tsx`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement** the client call, the types, the hook and the mocks. The mocks' test `mocks/features.test.ts` keeps one route in one feature module: the preset-choices route lives in `printerAmsSlots.ts` only.

- [ ] **Step 4: Run the hook test, then the mocks' test, and see them pass**

Run: `cd frontend && pnpm exec vitest run src/components/printers/usePrinterAms.test.tsx && pnpm exec vitest run src/mocks/features.test.ts`
Expected: PASS.

- [ ] **Step 5: Lint and type-check**

Run: `cd frontend && pnpm lint && pnpm exec tsc -p tsconfig.app.json --noEmit`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/api/client.ts frontend/src/api/types.ts frontend/src/components/printers/usePrinterAms.ts frontend/src/components/printers/usePrinterAms.test.tsx frontend/src/mocks/features/printerAmsSlots.ts frontend/src/mocks/features/printers.ts
git commit -m "feat(printers): the frontend's AMS read and preset choices (#8948)"
```

---

### Task 7: The Printers page and its cards

Load `frontend-design:frontend-design` first.

**Files:**
- Create: `frontend/src/pages/PrintersPage.tsx`, `frontend/src/pages/PrintersPage.test.tsx`
- Create: `frontend/src/components/printers/PrinterCard.tsx`, `frontend/src/components/printers/SlotSwatch.tsx`
- Modify: `frontend/src/App.tsx` (lazy route `printers`), `frontend/src/components/AppShell.tsx` (`NAV` item after Prints: `{ to: '/printers', label: 'Printers', end: true, icon: <a lucide icon not used by another item> }`; the Prints item keeps `PrinterIcon`)
- Modify: `frontend/src/components/prints/NowPrinting.tsx` (`PrinterCard` links to `/printers#printer-<registry id>`), `frontend/src/components/prints/NowPrinting.test.tsx`

**Interfaces:**
- Consumes: `usePrintersNow` (`NowPrinting.tsx`), `usePrinterAms` (Task 6).
- Produces `PrinterCard({ card, onSlot }: { card: NowCard; onSlot: (target: SlotTarget) => void })` with the element id `printer-<card.printer.id>` and `aria-labelledby` its name heading, and `SlotSwatch({ slot, nozzleLabel, onOpen, disabled })`.
- Produces `interface SlotTarget { printerId: string; printerName: string; view: AmsView; unit: AmsUnitView; slot: SlotView }` (in `PrinterCard.tsx`, exported), which Task 8 consumes.

Behaviour:
- The page lists `usePrintersNow().cards`, one `PrinterCard` each, with the strip's loading and error states. With no printers it says so and links to Settings → Printers.
- A card shows the name, the activity badge (reuse `NowPrinting.tsx`'s `ACTIVITY` by exporting it), the link label (`PATH_LABEL`), the model (`view.printer_model`), each nozzle from `view.nozzles` ("Right 0.4 mm", "Left 0.6 mm" with two; "Nozzle 0.4 mm" with one), and each unit with its label or `unit` name and its slot swatches.
- A swatch shows the colour, the material, the preset name, and the remaining filament (`spool_grams_left` as grams, else `remain` as a percent, else nothing), and on a printer with two nozzles the side it feeds. An empty slot shows "Empty". A `preset_mismatch` slot shows a warning mark with an accessible name "Preset does not match the spool".
- `no-lan`: one line "ScadBuddy has no LAN link to this printer, so it cannot read its slots." and a link "Link it in Settings → Printers" to `/settings/printing#printers`. No alert role.
- `failed`: the detail in an alert. While `view.printing` or `view.ams_busy` or not `connected`, swatches still open the dialog (Task 8 disables the writes).
- The `/prints` strip card gets a link "Slots" (accessible name `Slots of <name>`) to `/printers#printer-<id>`. The Printers page scrolls the hash's card into view once its card is drawn.

- [ ] **Step 1: Write the failing tests** in `PrintersPage.test.tsx` (`renderPage(<PrintersPage />)` with the mocks; link rows with `setLanLinked`):
  - `it('shows one card per printer, each with its own model and slots')`: link the H2C row and Garage (`setLanLinked`; Garage is the mock row `00000000-0000-4000-8000-0000000000aa`, `GARAGE` in the test); `setMockPrinterModel(GARAGE, 'P1S')`; `setMockAms(GARAGE, { units: ONE_NOZZLE_UNITS, nozzles: [{ extruder: 0, diameter: '0.4', nozzle_type: null }] })`. The H2C card names "H2C", "Right 0.4 mm" and "Left 0.4 mm"; the Garage card names "P1S" and "Nozzle 0.4 mm".
  - `it('names no side on a one-nozzle printer')`: the Garage swatches have no "Right" or "Left" text.
  - `it('says why a printer with no LAN link shows no slots')`: the unlinked card holds the line and the link, has no swatch and no `role="alert"`.
  - `it('marks a slot whose preset does not match its spool')`: the H2C AMS-A slot 2 swatch has the warning's accessible name.
  - `it('shows the remaining filament')`: a slot with `spool_grams_left: 640` shows "640 g"; one with only `remain: 35` shows "35%".
  - In `NowPrinting.test.tsx`: `it('links each printer to its card on the Printers page')`: the link's `href` is `/printers#printer-<id>`.

- [ ] **Step 2: Run them and see them fail**

Run: `cd frontend && pnpm exec vitest run src/pages/PrintersPage.test.tsx`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement** the page, the card, the swatch, the route, the nav item and the strip link. The page's `<h1>` is "Printers".

- [ ] **Step 4: Run the tests and see them pass**

Run: `cd frontend && pnpm exec vitest run src/pages/PrintersPage.test.tsx && pnpm exec vitest run src/components/prints/NowPrinting.test.tsx && pnpm exec vitest run src/components/AppShell.test.tsx`
Expected: PASS.

- [ ] **Step 5: Lint and type-check** (Task 6 Step 5). Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/pages/PrintersPage.tsx frontend/src/pages/PrintersPage.test.tsx frontend/src/components/printers/PrinterCard.tsx frontend/src/components/printers/SlotSwatch.tsx frontend/src/App.tsx frontend/src/components/AppShell.tsx frontend/src/components/prints/NowPrinting.tsx frontend/src/components/prints/NowPrinting.test.tsx
git commit -m "feat(printers): a Printers page with a card per printer (#8948)"
```

---

### Task 8: The slot dialog: spool, preset, Advanced, suggestion and memory

Load `frontend-design:frontend-design` first.

**Files:**
- Create: `frontend/src/components/printers/SlotDialog.tsx`, `frontend/src/components/printers/SlotDialog.test.tsx`
- Create: `frontend/src/components/printers/presetMemory.ts`, `frontend/src/components/printers/presetMemory.test.ts`
- Modify: `frontend/src/components/filament/IdentifySpool.tsx` (prop `initialSearch?: string`)
- Modify: `frontend/src/api/filament.ts` (`getSpoolPresets`)
- Modify: `frontend/src/pages/PrintersPage.tsx` (opens the dialog from `onSlot`)

**Interfaces:**
- Consumes: `SlotTarget` (Task 7); `api.slotPresetChoices`, `PrinterAms.wrote` (Task 6); `api.configureSlot`, `api.setSlotPreset`, `api.clearSlotPreset`; `usePrinterCommand` and `stopped`, `Said` from `components/settings/usePrinterCommand.tsx`; `IdentifySpool`; `setSpoolPresets` from `api/filament.ts`.
- Produces `getSpoolPresets(id: string) => Promise<EffectivePreset[]>` in `api/filament.ts` (`GET /filament/spools/{spool_id}/presets`, which exists).
- Produces `SlotDialog({ target, onClose, onWrote }: { target: SlotTarget | null; onClose: () => void; onWrote: (view: AmsView) => void })`.
- Produces `IdentifySpool`'s `initialSearch`: the hand way opens with it as its search when no code was scanned (`scanned ?? initialSearch ?? ''`).
- Produces `rememberSpoolPreset(spoolId: string, key: { printer_model: string; nozzle_diameter: string }, choice: Pick<SlotPresetChoice, 'slicer_filament' | 'name'>): Promise<void>` in `presetMemory.ts`: it reads the spool's presets, keeps its own rows (`overridden` true) as `PresetInput`s, puts the chosen row in place of the row of the same key or adds it, and sends the whole list with `setSpoolPresets`.

Behaviour (the RFID view and the slot actions are Task 9):
- The dialog's title names the slot and the printer ("AMS-A slot 2 on 3DP-31B-598"). Two ways: "Choose a spool" (first) and "Choose a preset".
- **Spool way:** `IdentifySpool` with `initialSearch` the slot's material. Once a spool is named, the dialog reads `slotPresetChoices({ spool_id })` and shows the suggested row first with a "Suggested" badge. "Set slot" sends `configureSlot({ spool_id })` when the chosen row is the suggested one or none is chosen, else `{ spool_id, preset_id, preset_name }` (the spool's temperatures stay the server's).
- **Preset way:** the list from `slotPresetChoices({ material })`, with the slot's material as the filter and a "Show every material" switch that drops it. "Set slot" sends `{ material: row.material ?? slot.material, colour: slot.colour, preset_id, preset_name: row.name, nozzle_temp_min, nozzle_temp_max }`. With no slot colour, the way shows a colour field, and "Set slot" stays off until it holds a colour.
- **Advanced** (closed): today's free-text fields (`ConfigureForm` of the deleted `PrinterAmsSlots.tsx`), sent as today.
- No model (`printer_model` null), no nozzle, or `available` false: the list says why in one line and Advanced opens.
- **Remember for this spool:** shown with a spool named and a chosen row that is not the suggested one (or no suggestion). On by default. After the configure answers, with the switch on, `rememberSpoolPreset(spoolId, { printer_model, nozzle_diameter }, row)`. A failed write says so beside the configure's message; the configure stands.
- After an answer: `setSlotPreset` (or `clearSlotPreset`) as the deleted form did; then `onWrote(view with the slot's sent values)`, which calls `PrinterAms.wrote`. A `stopped` follow and a `mayHaveRun` error keep today's handling.
- Writes are off while `!view.connected || view.printing || view.ams_busy`, with one line that says why.
- From a closed dialog to a set slot: click the swatch, click a row (a spool or a preset), click "Set slot". No other confirm.

- [ ] **Step 1: Write the failing tests** in `SlotDialog.test.tsx` (render `PrintersPage` with linked mocks, open a swatch):
  - `it('sets a slot from a spool in three clicks')`: swatch, a spool row in the picker, "Set slot": the mock's sent configure body is `{ spool_id }`; the swatch then shows the sent preset name.
  - `it('opens the spool picker with the slot material as the search')`: the picker's search box holds "PETG" for AMS-A slot 2.
  - `it('shows the spool preset first and marks it suggested')`: with `setMockSuggested('Bambu PLA Basic @BBL H2C')`, the first row is that one with "Suggested".
  - `it('offers the list with no suggestion')`: with `setMockSuggested(null)`, no row has "Suggested", and the remember switch shows once a row is chosen.
  - `it('sets a slot from a preset with its temperatures')`: preset way, a row with 200/240: body has `preset_id`, `preset_name`, `nozzle_temp_min: 200`, `nozzle_temp_max: 240`, the slot's colour.
  - `it('remembers a preset that differs from the suggestion')`: spool S-3, a non-suggested row, switch on: one `PUT /filament/spools/<id>/presets` whose rows keep S-3's own rows and hold the chosen row under `('H2C', '0.4')`.
  - `it('with the toggle off writes no spool preset')`: the same with the switch off: no `PUT …/presets`.
  - `it('keeps the configured slot when an older read lands late')`: hold the next `GET /ams` answer, trigger a `printer.report` read, set the slot, release the old answer: the swatch shows the new preset name.
  - `it('opens Advanced when the printer has no model')`: `setMockPrinterModel(H2C, null)`: the line says the printer has no model, and the Advanced fields show.
  - In `presetMemory.test.ts`: `it('replaces the row of the same key and keeps the other own rows')`, `it('adds a row for a new key')`, `it('sends no type row')`.
  - In `IdentifySpool`'s test file (`components/filament/IdentifySpool.test.tsx`): `it('opens the hand way with initialSearch as its search')`.

- [ ] **Step 2: Run them and see them fail**

Run: `cd frontend && pnpm exec vitest run src/components/printers/SlotDialog.test.tsx`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement** `presetMemory.ts`, the `initialSearch` prop, `SlotDialog.tsx`, and its mount in `PrintersPage.tsx`. Move `ConfigureForm` and its helpers from `PrinterAmsSlots.tsx` into `SlotDialog.tsx` as the Advanced part; Task 10 deletes the old file.

- [ ] **Step 4: Run the tests and see them pass** (one file at a time)

Run: `cd frontend && pnpm exec vitest run src/components/printers/SlotDialog.test.tsx && pnpm exec vitest run src/components/printers/presetMemory.test.ts && pnpm exec vitest run src/components/filament/IdentifySpool.test.tsx`
Expected: PASS.

- [ ] **Step 5: Lint and type-check** (Task 6 Step 5). Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/components/printers/SlotDialog.tsx frontend/src/components/printers/SlotDialog.test.tsx frontend/src/components/printers/presetMemory.ts frontend/src/components/printers/presetMemory.test.ts frontend/src/components/filament/IdentifySpool.tsx frontend/src/components/filament/IdentifySpool.test.tsx frontend/src/api/filament.ts frontend/src/pages/PrintersPage.tsx
git commit -m "feat(printers): a slot dialog that sets a slot from a spool or a preset (#8948)"
```

---

### Task 9: The RFID view, the one-click fix and the slot actions

Load `frontend-design:frontend-design` first.

**Files:**
- Create: `frontend/src/components/printers/SlotActions.tsx`
- Modify: `frontend/src/components/printers/SlotDialog.tsx`, `frontend/src/components/printers/PrinterCard.tsx` (the unit's label rename)
- Test: `frontend/src/components/printers/SlotDialog.test.tsx`, `frontend/src/pages/PrintersPage.test.tsx`

**Interfaces:**
- Consumes: `api.slotCommand`, `api.setAmsLabel`, `api.clearAmsLabel`, `usePrinterCommand`, `PrinterAms.refresh`.
- Produces `SlotActions({ target, onDone }: { target: SlotTarget; onDone: (said: { text: string; warn: boolean }) => void })`: Load (when `loadable`, `filled` and not `loaded`), Unload (when `loaded`), Read the tag again (when `refreshable`), Reset. Each asks once inline ("Unload AMS-A slot 1 on 3DP-31B-598?" with Confirm and Cancel), then sends under one key. The texts and the reset's kept-preset sentence are the deleted form's (`ASKS`, the reset branch of `AmsBody.send`).

Behaviour:
- **A slot with `rfid` true** shows the values the tag gave (material, colour, preset name, temperatures) and no spool or preset way. "Read the tag again" and Unload (and Load when it can) stay.
- **A slot with `preset_mismatch`** shows a warning line naming the spool's preset and the slot's, and the button "Use the spool's preset", which sends `configureSlot({ spool_id: slot.spool_id })` at once (one click from the open dialog).
- Every other dialog shows `SlotActions` below the ways.
- The card's unit heading has a rename button that opens an inline field; Save sends `setAmsLabel`, an empty field sends `clearAmsLabel`; the answer's `place_problem` text is the deleted `UnitBlock`'s.

- [ ] **Step 1: Write the failing tests**
  - `SlotDialog.test.tsx`: `it('shows a tagged slot’s values and asks nothing')`: AMS-A slot 1 (`rfid: true`) shows its material and preset name, no "Choose a spool", no "Choose a preset", and "Read the tag again".
  - `it('uses the spool preset in one click')`: on AMS-A slot 2 (`preset_mismatch`), "Use the spool's preset" sends `{ spool_id }` with no other field.
  - `it('asks before it unloads and sends once')`: Unload, Confirm: one `POST …/unload` and its `Idempotency-Key`.
  - `it('turns the writes off while the printer prints')`: `setAmsPrinting(true)`: "Set slot" and every action are off, with the line why.
  - `PrintersPage.test.tsx`: `it('renames an AMS unit on its card')`: the mock records the label; the heading shows it.

- [ ] **Step 2: Run them and see them fail**

Run: `cd frontend && pnpm exec vitest run src/components/printers/SlotDialog.test.tsx`
Expected: FAIL on the new cases.

- [ ] **Step 3: Implement** `SlotActions.tsx`, the RFID view, the fix button and the rename.

- [ ] **Step 4: Run the tests and see them pass**

Run: `cd frontend && pnpm exec vitest run src/components/printers/SlotDialog.test.tsx && pnpm exec vitest run src/pages/PrintersPage.test.tsx`
Expected: PASS.

- [ ] **Step 5: Lint and type-check** (Task 6 Step 5). Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/components/printers/SlotActions.tsx frontend/src/components/printers/SlotDialog.tsx frontend/src/components/printers/SlotDialog.test.tsx frontend/src/components/printers/PrinterCard.tsx frontend/src/pages/PrintersPage.test.tsx
git commit -m "feat(printers): tag slots, the one-click preset fix and the slot actions on the card (#8948)"
```

---

### Task 10: Settings → Printers points at the Printers page; e2e and docs

**Files:**
- Modify: `frontend/src/components/settings/Printers.tsx`, `frontend/src/components/settings/Printers.test.tsx`
- Delete: `frontend/src/components/settings/PrinterAmsSlots.tsx`, `frontend/src/components/settings/PrinterAmsSlots.test.tsx`
- Create: `frontend/e2e/printers-page.spec.ts`
- Modify: `docs/features/spools-and-filament.md`, `docs/architecture/frontend.md`, `frontend/CLAUDE.md`, the header comment of `frontend/src/mocks/features/printerAmsSlots.ts`

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Change the Settings test first** in `Printers.test.tsx`: the case `shows the K-profiles and AMS slots on a LAN-linked printer with no Bambuddy link (#7276)` now expects the K-profiles button and a link "AMS slots are on the Printers page" with `href` `/printers#printer-<id>`, and no "AMS slots" button.

- [ ] **Step 2: Run it and see it fail**

Run: `cd frontend && pnpm exec vitest run src/components/settings/Printers.test.tsx`
Expected: FAIL (no such link).

- [ ] **Step 3: Implement**: in `Printers.tsx`, replace `{row.lan_linked && <PrinterAmsSlots row={row} />}` with that link; delete `PrinterAmsSlots.tsx` and its test. Check that no import of it is left: `grep -rn "PrinterAmsSlots" frontend/src` prints nothing.

- [ ] **Step 4: Run the Settings test and see it pass** (Step 2 command). Expected: PASS.

- [ ] **Step 5: Write the e2e spec** `frontend/e2e/printers-page.spec.ts` (msw-backed; `test.skip(!!process.env.E2E_BASE_URL, …)` as `e2e/printers.spec.ts` does): link the H2C over the LAN in Settings → Printers, open "Printers" from the sidebar, open AMS-A slot 3, pick a spool, "Set slot", and see the swatch name the spool's preset; then open the "Slots" link from the `/prints` strip and see the H2C card in view. Playwright does not run locally; CI's `frontend-e2e` runs it. Run `pnpm exec tsc -p tsconfig.app.json --noEmit` and `pnpm lint` so a type error does not fail every e2e shard.

- [ ] **Step 6: Update the docs**
  - `docs/features/spools-and-filament.md`: the AMS slots paragraph says the slots are on the Printers page (`/printers`, `frontend/src/pages/PrintersPage.tsx`), one card per printer, the slot dialog (`components/printers/SlotDialog.tsx`) with its spool and preset ways, Advanced, the suggestion, the warning with its one-click fix, and "Remember for this spool" (the spool's own presets). It names the preset-choices read (`GET /printers/{id}/trays/{ams}/{tray}/preset-choices`, `printer_slots.py` `get_printer_slot_preset_choices`), why it is Python (the slicer profile tree), and that the slot routes take the printer model from its row (`ams_slots.py` `preset_model`). Replace the mentions of "Settings, AMS slots" with the Printers page, and swap `PrinterAmsSlots.test.tsx` in the test list for the new test files. Keep the existing `file:line` references only where the paragraph does not change; new text names files and symbols only.
  - `docs/architecture/frontend.md`: a `/printers` row in the back-office routes table (`PrintersPage`, the spools page as its feature doc), and Printers in the sidebar sentence.
  - `frontend/CLAUDE.md`: one layout entry for the Printers page: `pages/PrintersPage.tsx`, `components/printers/` (`usePrinterAms`, `SlotDialog`, `SlotActions`, `presetMemory`), mocks `mocks/features/printerAmsSlots.ts` (`setMockAms`, `setMockPresetChoices`, `setMockSuggested`, `setMockPresetsUnavailable`), e2e `e2e/printers-page.spec.ts`.
  - The header comment of `mocks/features/printerAmsSlots.ts`: one state per printer and the new setters.

- [ ] **Step 7: Check the docs**

Run: `npx markdownlint-cli2@0.20.0 docs/features/spools-and-filament.md docs/architecture/frontend.md frontend/CLAUDE.md`
Expected: no errors.

- [ ] **Step 8: Commit**

```bash
git add -A frontend/src/components/settings frontend/e2e/printers-page.spec.ts frontend/src/mocks/features/printerAmsSlots.ts docs/features/spools-and-filament.md docs/architecture/frontend.md frontend/CLAUDE.md
git commit -m "feat(printers): Settings points at the Printers page; e2e and docs (#8948)"
```

---

## Rulings this plan makes where the spec is silent

- **No LAN link, no slots.** The spec says such a printer "shows its slots read-only". Its slots come only from a LAN report, and the owner ruled out new Bambuddy reads (2026-11-23). So the card shows no swatches, only the line why and a link to Settings → Printers.
- **The model key.** The row's `model` is free text ("H2C", "Bambu Lab H2C", a VP's "O1C"). `preset_model` keys it with `filaments3mf.py` `model_key`. A row with no model gets no suggestion and no preset list; the dialog opens Advanced.
- **The RFID reconcile follows the slot routes.** `rfid_slots.py` calls `configure_values` too, so it takes the row's model as well. This keeps the goal "nothing assumes the H2C" for every slot write.
- **`rfid`** means the report gives the tray a tag key, not that an SB spool was found by its tag.
- **The warning is the server's.** `GET /ams` computes `spool_preset_id` and `preset_mismatch`, so the swatch needs no extra read per slot.
- **The preset-choices answer** is slot-scoped (the nozzle and model come from the server). Rows without a `filament_id` are left out, as a slot cannot take them. Temperatures come from the flattened preset, else from the material catalogue.
- **A spool and a preset together** send the spool's temperatures (the server's), not the preset's.
- **The remember switch** is not itself a stored setting: it is on each time, as the spec says. Its write replaces the spool's own preset list (read, change one key, write), after the configure answers.
- **Confirms.** "Set slot" is the confirm of a configure (the third click). Load, Unload, Read the tag again and Reset keep one inline confirm, as the Settings form asked before every printer write.
- **The agent** gets a read tool for the new route, so the coverage check needs no allowlist entry.
- **K profiles** stay in Settings → Printers; the spec moves only the slot form.

## Pre-flight rulings (2026-11-30)

- F1: a printer with no LAN link shows no slots (already ruled above); the PR body names it as a ruled change from the spec.
- F2: Task 3's own-row test is written in full (helper `_spool_with_own_preset`) and asserts the range `(200, 240)`.
- F3: Task 3's expected temperatures are the numbers in `tests/slicing/conftest.py` `PROFILES`.
- F4: Task 8's late-read test drives the read with `refresh()`, not a `printer.report` event, so no real wait runs.
- F5: one helper in `ams_slots.py` picks the spool's preset for a model and nozzle and maps it through the catalogue and `slot_ids`; `get_printer_ams` (Task 2) and `preset_choices` (Task 4) both use it. Task 2 adds it.
- F6: every `INSERT INTO printers` in `test_rfid_slots.py` sets `model` to `'H2C'`, with a null-model case beside them.
- F7: Task 6's labels are 1-based; a mismatch slot keeps both the spool and the preset ways.
- F8: Task 7's remaining-filament test sets its own units with `setMockAms`.
- F9: `NowPrinting.tsx` exports `ACTIVITY` and `PATH_LABEL`; the new `PrinterCard` file keeps its name.
- F10: "move" in Tasks 8 and 9 means copy; Task 10 deletes the old file.
- F11: the docs keep no new line numbers; a sentence a task rewrites drops its `file:line` references.
- F12: `...` in the test sketches stands for full calls the implementer writes.

## Build rulings (2026-11-30)

Each is also on eh-homelab/ScadBuddy#8948.

- A linked slot that the printer report does not list gets no nozzle, so it gets no suggestion (Task 2).
- The test fixture `Bambu PLA Basic @base` gains the nozzle range 190 to 250 °C in the shape its siblings use, because it had none (Task 3).
- The dialog offers the spool's preset as the suggestion even when it does not fit the printer and nozzle, so the mismatch fix is one click. A spool preset stored as a bare filament id flags a mismatch but gives no suggestion (Task 4).
- A failed AMS read keeps the last good view. The hook shows "loading" when its printer changes. A read is dropped only when it is older than the last write or the last read that landed. The hook ignores the realtime `resync` signal, as `usePrintersNow` does (Task 6).
- A deep link scrolls to its printer once more when that card's first read ends, even if the person scrolled meanwhile (Task 7).
- A printer that leaves the list closes its dialog and drops its view, although the strip keeps such a printer as a stale card today (Task 8).
- The dialog stays open after a write and shows "Done". Advanced has no "From a spool" select. "Remember for this spool" is a read-modify-write after the configure answers, so two tabs at once can lose one change (Task 8).
- A slot whose spool came from a tag never flags a preset mismatch, on the server and in the dialog (Task 9).
- The slot commands get "Clear saved preset", so the reset message points at a control that exists (Task 9).
- The AMS view reads only the spools on its own printer's trays. The spool way filters the presets by the spool's material, unless that material is missing or "Unknown" (final review).
- 2026-12-01 (#9219): "Remember for this spool" keeps its read-modify-write. No spool presets route takes a version, an ETag or one key, in Python or in Go. A second read just before the PUT does not make the window smaller: the window is one round trip either way. A true fix needs a server precondition on `PUT /filament/spools/{spool_id}/presets`, or a route that writes one key.
- 2026-12-01 (#9219): a slot whose spool has an open override binding is not `rfid`. ScadBuddy configures that slot from the spool's own preset (`backend/scadbuddy/filament/rfid_slots.py` `reconcile_slots`), so the slot shows a mismatch when its preset is not the spool's, and the dialog offers the preset choice. "Use the spool's preset" and "Remember for this spool" agree with the reconcile. A one-off preset that is not the spool's is set again to the spool's preset by the next reconcile pass, as the override binding says.
- 2026-12-01 (#9219): when the catalogue read fails, the AMS view still answers, with no spool preset and no mismatch for each slot, and logs a warning.
