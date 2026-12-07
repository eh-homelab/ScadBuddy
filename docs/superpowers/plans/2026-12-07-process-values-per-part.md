# Process values per part, defaulted per slot (#9992) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A ScadBuddy filament preset holds process values under `process_overrides`; a native slice writes them onto that slot's parts (keys Bambu Studio takes per part) or print-wide (the most careful value of the plate's slots), under every value a person or a template sets, with a remembered "Apply filament process values" switch in the print dialog.

**Architecture:** The values are applied at slice time, in `workflows/slicing_activities.py` `slice_prepare`, which already holds the laid-out copy and builds the preset files: `slicing/presets.py` splits `process_overrides` out of each own filament document before it flattens it, `slicing/process_values.py` sorts the values into per-part and print-wide ones, `render/bambu3mf.py` `with_part_defaults` writes the per-part ones into a new input 3MF, and the print-wide ones go into the process file under the plan's `process_overrides`. The plan carries one new flag, `SlicePlan.filament_process_values`, set by `plan_run` from the request; the slice key carries the values. Editing uses dotted keys `process_overrides.<key>` through the existing `set`/`unset`, and the fork rules see the map as one key per sub-key.

**Tech Stack:** Python 3.12 (Pydantic, Temporal activities, xml/zip handling in `render/bambu3mf.py`), Go (`tools/go/core/internal/filamentpresets`), TypeScript (agent tools, React frontend, msw mocks, Playwright), the e2e stack (`e2e-stack/`).

**Spec:** `docs/superpowers/specs/2026-12-06-preset-forks-design.md` (G8, "Process values per part (G8)", "Slicer backends", "Testing", "What the owner decided"). Epic #9993. Builds on #9991 (`docs/superpowers/plans/2026-12-06-process-presets.md`, branch `feat/process-values-per-part` at d6d7c5aaa) and #9990 (`docs/superpowers/plans/2026-12-06-preset-forks-and-pulls.md`).

## Global Constraints

- Any Bambu Studio key may be a filament process value: no allowlist, no field per setting (#2998, root CLAUDE.md "PR conventions"). The host-side keys (`process_overrides.HOST_SIDE_KEYS`), credential keys and `PART_STRUCTURE_KEYS` are dropped, as for every other process value.
- `process_overrides` is a ScadBuddy key: it never reaches Bambuddy (the mirror), a Bambu Studio filament file, or a slicer process file as a key.
- Order, lowest first. Per part: the process preset, the slot's filament values, then every value the plan or the copy sets (the template's and the dialog's). Print-wide: the process preset, the filament values (most careful of the plate's slots), the plan's `process_overrides`. The spec: "what a person sets in the dialog wins over both".
- The switch "Apply filament process values" is on by default and is a remembered choice (#6219). Off, no filament process value reaches the slice.
- Native slicer only (`slicer_backend` `native`). On Bambuddy's slicer the dialog says the values are not applied, and nothing is sent.
- No workflow's commands change. `SliceWorkflowInput.plan` gains a field with a default, so recorded histories decode as before (`tests/fixtures/slice_workflow_histories/` replay unchanged).
- New routes are Go (#7667). Python changes are activities and the slice path. A changed Python rule with a Go copy changes the copy and its vectors (`preset-fork-vectors.json`).
- Bambu Studio facts cite the source at the pinned tag (`Dockerfile` `BAMBU_STUDIO_VERSION`, 02.09.02.62 on 2026-12-06).
- `backend/openapi.json` and both `schema.d.ts` are generated and never committed. Run `pnpm gen:api` before a frontend or agent test.
- Every UI task loads `frontend-design:frontend-design` first.
- Docs and comments follow the root CLAUDE.md "Writing docs and comments": no counts, no line numbers, no "currently" without a date, no unenforced "only/every/never", no history in comments.
- A test's result never depends on runner speed or the date. Local runs: only the changed tests, serially. Full suites in CI.

## What exists today

Checked on `feat/process-values-per-part` at d6d7c5aaa, 2026-12-06.

- **Own filament documents on the slice.** `slicing/presets.py` `_resolve` → `own_flat(slot, ref, id, profiles)` reads `profiles.own.documents([id], kind)` and calls `profiles.flatten_over(kind, name, strip_credentials(doc))`. Flatten takes text values only, so a map value fails the preset. `slicing/catalogue.py` `_own_flattens_over` flattens the same documents for the native catalogue. An own preset's built file digest goes into `PresetFiles.from_bambuddy["filament_<n>"]`, and `native_preset_key` appends it.
- **The slice.** `slice_prepare` reads the copy (`_input`), checks `copy_sha256`, holds it, records `prepared(slice_id, sha)`, answers a reuse by `reusable(sha, preset_key)`, runs `build_presets`, checks `native_preset_key(...) == input.preset_key` (else "A preset Bambuddy holds changed…"), puts `machine.json`, `process.json`, `filament_N.json` as `slice` blobs and `_minted` mints the input's and the files' GET URLs. `slicing/start.py` `native_slice_key` and `NativeSliceKeys.key` build presets to key a slice before it starts.
- **Per-part settings.** `bambuddy/part_settings.py` (`PartSettings`, `overrides_of` → `render/bambu3mf.py` `PartOverrides`), written into the copy by `source.file_to_print(..., part_settings=...)` in `print_run.plan_run` before the filament presets are resolved. `bambu3mf.set_part_settings` replaces a printed part's `<metadata>` for the slot; `_printed_parts`, `_each_part`, `_check_written`, `printed_part_slots`.
- **Bambu Studio** at v02.09.02.62: a part (`ModelVolume`) takes only `PrintRegionConfig` keys: `PrintObject.cpp` `region_config_from_model_volume` applies the object's then the volume's config through `apply_to_print_region_config`, which copies only keys `PrintRegionConfig` has and skips the feature-filament keys (`wall_filament`, `sparse_infill_filament`, `solid_infill_filament`); `PrintObject::object_config_from_model_object` reads `PrintObjectConfig` from the object only. `PrintConfig.hpp`: `PrintObjectConfig`, `PrintRegionConfig`, `PrintConfig` (with `GCodeConfig`, `MachineEnvelopeConfig`). `bbs_3mf.cpp` `_add_model_config_file_to_archive` writes `<part id=…>` with the sub-object id in the object's model file. Examples: `outer_wall_speed`, `bridge_flow`, `wall_loops` are region keys; `layer_height`, `elefant_foot_compensation`, `seam_position` object keys; `initial_layer_speed`, `default_acceleration` print keys.
- **Editing.** `filament/preset_writes.py` `PresetEditInput.set: dict[str, str | list[str]]`, `unset`, key pattern `^[A-Za-z0-9_.-]{1,128}$` (dots allowed), `key_refused` for `name`, `_scadbuddy`, credential keys. Go `writes.go` `editFields` checks the same. `filament/preset_forks.py` (`merge`, `own_of`, `fork_changes`, `conflicts`, `pulled`, `rebased_own`) works on top-level keys; Go `forks.go` `ForkChanges` and `diff.go` `ChangedKeys` copy them, held by `tests/fixtures/preset-fork-vectors.json`.
- **Mirror.** `filament/preset_mirror.py` `_mirror_locked` reads the version blob and sends it whole.
- **Remembered choices.** `library/settings_store.py` `ModelPrintChoices` (`force_colour_match: bool | None`, None is on); `PrintRunRequest` (`print_run.py`), `RecordedChoices.of`, `SliceQuoteRequest` (`orders/quote.py`), `QUOTED_SETUP` (`orders/printing.py`), `runs.py` `run_key`'s optional list.
- **From-system** (#9991): `POST /filament/presets/from-system` and `GET …/system` take `kind=process` only (Go `systemcopy.go`, Python `filament/process_presets.py`).
- **e2e stack.** `e2e-stack/compose.yaml` `core` serves `SCADBUDDY_CORE_AREAS: inventory,inventory:read`; `run.sh` `run_once` runs the once-a-run specs on the first mode's stack, which may be `unset` (no Bambuddy).

## Rulings

Each ends with its cost if wrong.

1. **Applied at slice time.** `slice_prepare` applies the values, not `plan_run`: the copy is written before the presets are resolved, and the prepare already holds the copy and builds the files. The background slice, the run and a quote all pass there. Cost: the copy filed in the library (`print_library/copies.py`) does not show the filament values; the sliced file does.
2. **One plan flag.** `SlicePlan.filament_process_values: bool = False` (False reads old plans and histories unchanged). `plan_run` sets it to `native_slicing and request.filament_process_values is not False`. Values are found only for `local` `sb-` filament refs. Cost: none.
3. **The request field.** `PrintRunRequest.filament_process_values: bool | None = None` (None and True are on), in `run_key`'s optional list, `RecordedChoices`, `SliceQuoteRequest`, `QUOTED_SETUP` and `ModelPrintChoices` (`bool | None`, dropped when None). The dialog sends `false` only when off. Not in `PrintOptions` (Bambuddy's queue fields) or `PrintChoices` (dumped whole into run keys). Cost: none.
4. **The document's shape.** `process_overrides` is a JSON object `{key: str | list[str]}`. `split_process_values(doc)` takes it out before any flatten (the slice and the native catalogue). A value of another shape is a `ProfileError` naming the preset and the key. Cost: a hand-made bad document fails its slice with a 422, not silently.
5. **Per-part keys are `PrintRegionConfig`'s.** Generated module `backend/scadbuddy/slicing/part_keys.py` (`BAMBU_STUDIO_VERSION`, `SOURCE`, `PART_KEYS: frozenset[str]`) from `backend/scripts/generate_part_keys.py`, which parses `PrintConfig.hpp` at the tag (the `generate_plate_profiles.py` precedent). A `requires_slicer_profiles` test fails when the image's version differs, so a bump regenerates it; the bump workflow's PR checklist names the step. The feature-filament keys are never part keys. Cost: a list one version behind until the bump PR passes.
6. **Object keys go print-wide.** A `PrintObjectConfig` key is not written on objects; it takes the plate's careful value with the print keys. Cost: an object of one slot cannot have its own layer height from its filament (owner question 1).
7. **Per part: a default, not an override.** `set_part_defaults` adds a key to a printed part of the slot only when neither the part nor its object states it, and when the plan's `process_overrides` does not set it. So the copy's own part settings (template #5626, dialog #5571) and every plan override win. Cost: a template's `print_settings` key also beats the filament's.
8. **"Most careful".** `slicing/process_values.py` `CAREFUL`, by key suffix: lowest for `_speed`, `_acceleration`, `_jerk`, `_flow`, `_flow_ratio`; largest for `_compensation`. An order applies only when every slot's value parses as a number (one trailing `%`, the same on all or on none). A list compares position by position when the lengths agree, else no order. A key with no order takes the slot with the largest printed volume on the plate (`slot_volumes`); with no volumes, or a tie, the lowest slot. Cost: a key the table misses takes the larger slot's value.
9. **The slice key.** `from_bambuddy["process"]` keeps the digest of the process file without the filament layer, so today's keys hold and the start-time key needs no 3MF. `native_preset_key` appends `/filament_values_<n>=k=json,…` per slot, only when the flag is on and the slot has values. The copy's sha and this key make the reuse key, so the volumes are covered. Cost: none.
10. **The input 3MF.** When per-part defaults apply, `slice_prepare` puts `with_part_defaults(copy, defaults)` as a new `slice` blob, holds it and mints its URL as `input_3mf`. `prepared(slice_id, sha)` keeps the copy's sha. Cost: one more blob per slice with values.
11. **Edits by dotted key.** `set`/`unset` take `process_overrides.<key>` (`<key>` `[A-Za-z0-9_]{1,111}`, so the whole stays within 128). A bare `process_overrides` is `key_refused`; a credential or host-side sub-key is `key_refused`; on a process preset any `process_overrides.` key is `invalid_input` (Python; Go has no kind). Cost: none.
12. **Forks per sub-key.** The fork rules run on a flat view (`flat(doc)`: each sub-key as `process_overrides.<key>`; `nested(flat)` back, no empty map). `own_keys` hold dotted keys. Python `fork_changes`, `merge`, `own_of`, `pulled`, `rebased_own` and Go `ForkChanges` flatten; the version diff (`ChangedKeys`) stays whole-key and the page expands it. Cost: a fork pulled by an older build sees the map as one key (none deployed).
13. **Never outside.** `preset_mirror` sends `for_outside(doc)` (no `process_overrides`). The filament file never holds it (Ruling 4). Cost: a change of process values only re-sends an equal document to Bambuddy once.
14. **The dialog's baselines.** `PrintCheck` lays the filament per-part values into `slot_part_settings` and adds `filament_process_values` and `filament_print_wide`, so "Slicer settings" and the part settings compare with what the slice uses; a value equal to it is not sent. Cost: none.
15. **Bambuddy's backend.** The switch is shown disabled with `FILAMENT_VALUES_OFF_TEXT` while `own_process_presets_applied` (#9991) is false. Cost: none.
16. **The e2e seed works without Bambuddy.** `from-system` takes `kind: "filament"` too (route and activity only; no UI or agent tool here), so the spec makes its first preset from a Bambu system filament preset in both modes. Core's areas in `compose.yaml` gain `filament-presets`. Cost: a new API path for filament presets (owner question 2).
17. **The built-in order flow is unchanged.** It sends no switch, so its prints apply the values. Cost: a model remembered off still applies them when the built-in flow prints it without a quote.
18. **Part settings outside `PrintRegionConfig`.** The dialog's existing part settings write any key onto parts, and Bambu Studio ignores an object or print key there. Out of scope: file a `pr-feedback`-style issue in Task 1. Cost: none here.

## Review Focus

1. **A dialog value equal to the process preset's value while a filament value differs.** Expected: the person's value wins on the slice (it is sent, since the baseline is the filament's). Tests: Task 9 `test_the_check_baselines_carry_the_filament_values`; Task 12 `sends a print-wide value equal to the process but not to the filament`.
2. **Two slots of one preset, or a fork and its base, on one plate.** Expected: each slot's parts take that slot's document; print-wide takes the careful value. Tests: Task 4 `test_print_wide_takes_the_lowest_speed_of_the_slots`; Task 7 `test_each_slot_gets_its_own_presets_part_values`.
3. **A painted file or a file whose parts cannot be read.** Expected: per-part values are skipped with a warning on the slice; print-wide values still apply; no refusal. Tests: Task 5 `test_slot_volumes_of_a_painted_file_is_none`; Task 7 `test_a_painted_copy_takes_print_wide_values_only`.
4. **A value that is not a number for an ordered key** (`"auto"`, mixed `%`). Expected: no order; the largest slot's value. Test: Task 4 `test_a_value_that_is_no_number_takes_the_largest_slot`.
5. **A process value changed after a slice.** Expected: the next print slices again, never reusing the old file. Test: Task 6 `test_a_changed_process_value_changes_the_key`.

---

### Task 1: The per-part key list

**Files:**
- Create: `backend/scripts/generate_part_keys.py`, `backend/scadbuddy/slicing/part_keys.py` (generated), `backend/tests/slicing/test_part_keys.py`
- Modify: `.github/workflows/bambu-studio-bump.yml` (the PR body's checklist gains: "Regenerate `slicing/part_keys.py`: `uv run --frozen python scripts/generate_part_keys.py <version>`")

**Interfaces:**
- Produces: `part_keys.BAMBU_STUDIO_VERSION: Final[str]`, `part_keys.SOURCE: Final[str]` (the `PrintConfig.hpp` URL at the tag), `part_keys.PART_KEYS: Final[frozenset[str]]`.
- `generate_part_keys.region_keys(header: str) -> list[str]`: the option names inside `PRINT_CONFIG_CLASS_DEFINE(PrintRegionConfig, …)` up to its closing `)`, `((ConfigOption…, name))` including `ConfigOptionEnum<…>` and nullable options, `//` comment lines skipped, less `wall_filament`, `sparse_infill_filament`, `solid_infill_filament`. `main(argv)` takes a version (fetches `https://raw.githubusercontent.com/bambulab/BambuStudio/v<version>/src/libslic3r/PrintConfig.hpp`) or a local path plus `--version`, and writes the module sorted, one key per line, with a header naming the source and `region_config_from_model_volume`.

- [ ] **Step 1: Failing tests:** `test_region_keys_reads_the_region_class_only` (a header excerpt with an object class, a region class holding a commented-out option, an enum option and a nullable one, and a print class → only the region's live names); `test_region_keys_skips_the_feature_filament_keys`; `test_part_keys_hold_region_keys_only` (`{"outer_wall_speed", "bridge_flow", "wall_loops", "sparse_infill_density"} <= PART_KEYS`; none of `layer_height`, `elefant_foot_compensation`, `initial_layer_speed`, `wall_filament`); `test_part_keys_match_the_image` (`requires_slicer_profiles`: `Profiles.installed(...).version == part_keys.BAMBU_STUDIO_VERSION`).
- [ ] **Step 2: Run; they fail** — `cd backend && uv run --frozen pytest tests/slicing/test_part_keys.py -v`.
- [ ] **Step 3: Implement** the script; run it for `02.09.02.62` and commit the module.
- [ ] **Step 4: Run; they pass.** `uv run --frozen mypy`, `ruff check`.
- [ ] **Step 5:** File an issue: "fix(print): part settings take only Bambu Studio's per-part keys" (Ruling 18), linking `part_keys.py`.
- [ ] **Step 6: Commit** — `feat(slicing): the keys Bambu Studio takes per part, generated at the pinned tag (#9992)`.

### Task 2: Fork rules and edit checks over process values (Python and Go)

**Files:**
- Modify: `backend/scadbuddy/filament/preset_forks.py`, `backend/tests/filament/test_preset_fork_vectors.py` (new cases), `backend/tests/fixtures/preset-fork-vectors.json` (rewritten), `tools/go/core/internal/filamentpresets/forks.go`, `writes.go` (`editFields`), `forks_test.go`, `writes_test.go`
- Test: `backend/tests/filament/test_preset_forks.py`

**Interfaces:**
- Produces (Python): `PROCESS_OVERRIDES: Final = "process_overrides"`, `PROCESS_PREFIX: Final = "process_overrides."`, `flat(doc: Mapping[str, Any]) -> dict[str, Any]`, `nested(doc: Mapping[str, Any]) -> dict[str, Any]`. `merge`, `own_of`, `fork_changes`, `pulled`, `rebased_own` work over `flat` and answer `nested`; `fork_changes` and `conflicts` name dotted keys.
- Produces (Go): `Flat(doc jsonv.Object) jsonv.Object` (same rule, member order sorted as Python's); `ForkChanges` compares `Flat(StripCredentials(·))`. `editFields`: `process_overrides` bare → `keyRefused`; `process_overrides.<sub>` with `sub` not matching `^[A-Za-z0-9_]{1,111}$`, or `IsCredential(sub)` → `keyRefused`.

- [ ] **Step 1: Failing tests:** `test_flat_and_nested_round_trip` (`nested(flat(d)) == d`; an empty map leaves no key); `test_a_fork_owns_one_process_value` (base `{"process_overrides": {"outer_wall_speed": "200", "bridge_flow": "1"}}`, own `{"process_overrides.outer_wall_speed": "150"}` → merged keeps `bridge_flow` "1" and 150); `test_a_base_change_of_another_process_value_is_no_conflict`; `test_a_base_change_of_an_owned_process_value_is_a_conflict` (name `process_overrides.outer_wall_speed`); the vectors gain these cases (`UPDATE_PRESET_FORK_VECTORS=1`). Go: `TestForkChangesFlattensProcessValues` (reads the vectors), `TestEditFieldsRefusesABareProcessOverrides`, `TestEditFieldsRefusesACredentialSubKey`.
- [ ] **Step 2: Run; they fail** — `uv run --frozen pytest tests/filament/test_preset_forks.py tests/filament/test_preset_fork_vectors.py -v`; `cd tools/go && go test ./core/internal/filamentpresets/`.
- [ ] **Step 3: Implement** both sides; rewrite the vectors.
- [ ] **Step 4: Run; they pass.** Also `tests/filament/test_preset_fork_writes.py`, `go vet ./core/...`.
- [ ] **Step 5: Commit** — `feat(filament): fork rules see each process value as its own key (#9992)`.

### Task 3: Edits, the mirror and the catalogue with process values

**Files:**
- Modify: `backend/scadbuddy/filament/preset_writes.py` (apply dotted keys; refuse on a process preset), `backend/scadbuddy/filament/preset_mirror.py` (`for_outside`), `backend/scadbuddy/slicing/own_presets.py` (`split_process_values`), `backend/scadbuddy/slicing/catalogue.py` (`_own_flattens_over` splits first), `backend/scadbuddy/filament/process_presets.py` and Go `systemcopy.go` (`kind` `filament` or `process`, Ruling 16)
- Test: `backend/tests/filament/test_preset_writes.py`, `test_preset_mirror.py`, `test_process_presets.py`, `backend/tests/slicing/test_own_presets.py`, `test_catalogue.py`; Go `systemcopy_test.go`

**Interfaces:**
- Produces: `own_presets.split_process_values(doc: Mapping[str, Any], *, where: str) -> tuple[dict[str, Any], dict[str, ProcessValue]]` (the document without the key; the values less host-side, credential, `PART_STRUCTURE_KEYS` and the feature-filament keys; `ProfileError` for a value not a string or list of strings). `preset_mirror.for_outside(doc: Mapping[str, Any]) -> dict[str, Any]`. An edit setting `process_overrides.k` writes `doc["process_overrides"]["k"]`; unsetting the last sub-key removes the map. A from-system filament copy is `{name, inherits, compatible_printers}` over `Profiles.filament`, and is mirrored as any manual preset.

- [ ] **Step 1: Failing tests:** `test_an_edit_sets_and_unsets_a_process_value` (new version's document holds the map; unset of the last drops it); `test_a_process_preset_refuses_process_values` (`invalid_input`); `test_the_mirror_never_sends_process_values` (fake Bambuddy's received body has no `process_overrides`); `test_split_process_values_drops_reserved_keys` (`post_process`, `extruder`, `wall_filament` dropped); `test_split_process_values_refuses_a_map_value`; `test_the_catalogue_offers_a_preset_with_process_values`; `test_from_system_copies_a_filament_preset`; Go `TestFromSystemTakesFilament`.
- [ ] **Step 2: Run; they fail** — the Test files above, as in Task 1 (`uv run --frozen pytest <files> -v`; `pnpm exec vitest run <files>` after `pnpm gen:api`); a missing name is the expected failure.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass**, with `tests/filament/test_profile_fill.py` unchanged.
- [ ] **Step 5: Commit** — `feat(filament): a filament preset's process values are edited by key and never leave ScadBuddy (#9992)`.

### Task 4: Per-part and print-wide values

**Files:**
- Create: `backend/scadbuddy/slicing/process_values.py`, `backend/tests/slicing/test_process_values.py`

**Interfaces:**
- Consumes: Task 1 `PART_KEYS`.
- Produces: `Order = Literal["lowest", "largest"]`; `CAREFUL: Final[tuple[tuple[str, Order], ...]]` (suffix, order; Ruling 8); `careful_order(key: str) -> Order | None`; `per_part(values: Mapping[int, Mapping[str, ProcessValue]]) -> dict[int, dict[str, ProcessValue]]` (each slot's `PART_KEYS` keys); `print_wide(values: Mapping[int, Mapping[str, ProcessValue]], volumes: Mapping[int, float] | None) -> dict[str, ProcessValue]` (the rest, one value per key over the slots that set it).

- [ ] **Step 1: Failing tests:** `test_per_part_keeps_region_keys_only`; `test_print_wide_takes_the_lowest_speed_of_the_slots` (`initial_layer_speed` 30 and 50 → "30"); `test_print_wide_takes_the_largest_compensation` (`elefant_foot_compensation` 0.1, 0.15 → "0.15"); `test_lists_compare_position_by_position` (`["100","200"]`, `["150","150"]` → `["100","150"]`); `test_a_value_that_is_no_number_takes_the_largest_slot` (`"auto"` vs "40", volumes `{1: 5.0, 2: 9.0}` → slot 2's); `test_mixed_percent_has_no_order`; `test_no_volumes_takes_the_lowest_slot`; `test_a_key_only_one_slot_sets_is_that_slots`.
- [ ] **Step 2: Run; they fail** — the Test files above, as in Task 1 (`uv run --frozen pytest <files> -v`; `pnpm exec vitest run <files>` after `pnpm gen:api`); a missing name is the expected failure.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `mypy`.
- [ ] **Step 5: Commit** — `feat(slicing): sort filament process values into per-part and print-wide ones (#9992)`.

### Task 5: Writing part defaults and reading slot volumes

**Files:**
- Modify: `backend/scadbuddy/render/bambu3mf.py`
- Test: `backend/tests/test_print_models.py` (beside the `set_part_settings` tests)

**Interfaces:**
- Produces: `set_part_defaults(model_settings: str, defaults: PartOverrides, *, skip: Collection[str] = ()) -> str` (Ruling 7: a key goes on a printed part of the slot only when the part, its object and `skip` lack it; `_check_written` as `set_part_settings`); `with_part_defaults(payload: bytes, defaults: PartOverrides, *, skip: Collection[str] = ()) -> bytes` (`PartSettingsUnwritableError` as `with_part_settings`); `slot_volumes(payload: bytes, plate_id: int | None) -> dict[int, float] | None` (each slot's summed absolute mesh volume of its printed parts on the plate, every plate for None; a part's mesh is the object with the part's id in its object's model file; None for a painted file, a file past the read caps, or one with no `model_settings.config`).

- [ ] **Step 1: Failing tests:** `test_part_defaults_fill_only_unset_keys` (a part with `outer_wall_speed` keeps it; its sibling of the slot gets the default); `test_an_objects_own_value_beats_the_default`; `test_skipped_keys_are_not_written`; `test_defaults_go_only_to_the_slots_parts`; `test_slot_volumes_sum_each_slots_parts` (a written two-colour plate of known cubes → expected mm³ within 1e-6); `test_slot_volumes_of_a_painted_file_is_none`.
- [ ] **Step 2: Run; they fail** — the Test files above, as in Task 1 (`uv run --frozen pytest <files> -v`; `pnpm exec vitest run <files>` after `pnpm gen:api`); a missing name is the expected failure.
- [ ] **Step 3: Implement** over `_printed_parts`, `_each_part` and `render/geometry.py`'s signed-volume formula.
- [ ] **Step 4: Run; they pass.**
- [ ] **Step 5: Commit** — `feat(render): write a slot's part defaults and read each slot's printed volume (#9992)`.

### Task 6: Presets and the slice key

**Files:**
- Modify: `backend/scadbuddy/bambuddy/dispatch.py` (`SlicePlan.filament_process_values`), `backend/scadbuddy/slicing/presets.py` (`own_flat`, `_resolve`, `build_presets`, `PresetFiles`, `native_preset_key`), `backend/scadbuddy/slicing/start.py` (`native_slice_key`, `NativeSliceKeys`)
- Test: `backend/tests/slicing/test_presets.py`, `test_slice_keys.py`

**Interfaces:**
- Consumes: Task 3 `split_process_values`.
- Produces: `SlicePlan.filament_process_values: bool = False` (a comment: native only; `slice_request` never sends it); `own_flat(...) -> tuple[Flat, dict[str, ProcessValue]]`; `PresetFiles.filament_process_values: dict[int, dict[str, ProcessValue]]` (slot from 1, only with the flag on and values set); `native_preset_key(plan, plate_id, version, from_bambuddy=None, filament_values=None)` appends Ruling 9's segment after the filament overrides and before `/flatten=`.

- [ ] **Step 1: Failing tests:** `test_an_own_filament_file_holds_no_process_values`; `test_the_files_carry_each_slots_values_when_on`; `test_the_files_carry_none_when_off`; `test_a_changed_process_value_changes_the_key`; `test_a_plan_without_values_keys_as_before` (the key string of a fixture plan equals today's literal); `test_the_start_key_matches_the_prepare_key`.
- [ ] **Step 2: Run; they fail** — the Test files above, as in Task 1 (`uv run --frozen pytest <files> -v`; `pnpm exec vitest run <files>` after `pnpm gen:api`); a missing name is the expected failure.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass**, and `tests/slicing/test_values.py`, `tests/test_slice_replay.py` unchanged.
- [ ] **Step 5: Commit** — `feat(slicing): a filament preset's process values key the native slice (#9992)`.

### Task 7: The prepare applies them

**Files:**
- Modify: `backend/scadbuddy/workflows/slicing_activities.py` (`slice_prepare`, `_minted`)
- Test: `backend/tests/api/test_slice_workflow.py`

**Interfaces:**
- Consumes: Tasks 4 to 6.
- Produces: with `files.filament_process_values` set, `slice_prepare` reads the copy's bytes, computes `per_part` and `print_wide(values, slot_volumes(copy, plate))`; writes `with_part_defaults(copy, per_part, skip=plan.process_overrides.keys())` as a `slice` blob `input.3mf`, held, used as `input_3mf`; and rebuilds `process.json` with the print-wide values applied (`apply_overrides`) only for keys `plan.process_overrides` lacks, under the host-safe filter. `slot_volumes` None or `PartSettingsUnwritableError` skips per-part values and adds the warning `FILAMENT_PARTS_SKIPPED` = "The filament presets' per-part process values were not applied: this file's parts cannot be read." to the slice's warnings.

- [ ] **Step 1: Failing tests:** `test_each_slot_gets_its_own_presets_part_values` (the minted input's `model_settings.config` parts of slot 1 hold slot 1's `outer_wall_speed`, slot 2's slot 2's); `test_the_dialogs_part_setting_wins` (a copy with slot 1's part setting keeps it); `test_a_plan_override_beats_the_filament_value` (per part and print-wide); `test_print_wide_values_go_into_the_process_file`; `test_off_applies_nothing` (input key is the copy's; process file unchanged); `test_a_painted_copy_takes_print_wide_values_only`; `test_a_reuse_keeps_the_copys_sha`.
- [ ] **Step 2: Run; they fail** — the Test files above, as in Task 1 (`uv run --frozen pytest <files> -v`; `pnpm exec vitest run <files>` after `pnpm gen:api`); a missing name is the expected failure.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass**, with `tests/test_slice_replay.py` unchanged.
- [ ] **Step 5: Commit** — `feat(slicing): a native slice applies the filament presets' process values (#9992)`.

### Task 8: The request, the run and the remembered choice

**Files:**
- Modify: `backend/scadbuddy/bambuddy/print_run.py` (`PrintRunRequest`, `RecordedChoices`, `plan_run`), `bambuddy/runs.py` (`run_key`), `orders/quote.py` (`SliceQuoteRequest` and its run request), `orders/printing.py` (`QUOTED_SETUP`), `library/settings_store.py` (`ModelPrintChoices`), `api/print_history.py` (Print again opens on it), `docs/features/print-dialog-and-slicing.md`
- Test: `backend/tests/api/test_print_runs.py`, `backend/tests/api/test_order_quote.py`, `backend/tests/api/test_print_history.py`, `backend/tests/test_library_choices_store.py`

**Interfaces:**
- Produces: `PrintRunRequest.filament_process_values: bool | None = None`; `RecordedChoices.filament_process_values: bool | None = None`; `ModelPrintChoices.filament_process_values: bool | None = None`; `SliceQuoteRequest.filament_process_values: bool | None = None`.

- [ ] **Step 1: Failing tests:** `test_a_native_plan_applies_filament_values_by_default`; `test_off_leaves_them_out_of_the_plan`; `test_bambuddys_slicer_never_sets_the_flag`; `test_the_run_key_is_unchanged_without_the_field` (a request without it keys as today); `test_a_remembered_off_round_trips`; `test_a_quote_carries_the_switch_to_its_print`; `test_print_again_opens_on_the_switch`.
- [ ] **Step 2: Run; they fail** — the Test files above, as in Task 1 (`uv run --frozen pytest <files> -v`; `pnpm exec vitest run <files>` after `pnpm gen:api`); a missing name is the expected failure.
- [ ] **Step 3: Implement** and add the switch to the feature page (the native slicer section).
- [ ] **Step 4: Run; they pass.**
- [ ] **Step 5: Commit** — `feat(print): the print's "Apply filament process values" choice (#9992)`.

### Task 9: The check's baselines

**Files:**
- Modify: `backend/scadbuddy/bambuddy/print_run.py` (`PrintCheck`, `_part_baselines`), `backend/scadbuddy/slicing/process_values.py` (`slot_process_values`)
- Test: `backend/tests/api/test_print_part_settings.py`

**Interfaces:**
- Produces: `async def slot_process_values(refs: Sequence[PresetRef], profiles: Profiles) -> dict[int, dict[str, ProcessValue]]`; `SlotProcessValues(BaseModel)`: `slot: int`, `ref: str`, `name: str`, `per_part: dict[str, ProcessValue]`, `print_wide: dict[str, ProcessValue]`; `PrintCheck.filament_process_values: list[SlotProcessValues] | None`, `PrintCheck.filament_print_wide: dict[str, ProcessValue] | None` (None when the check covers every plate, or the flag is off); `slot_part_settings` lays each slot's `per_part` under the template's values.

- [ ] **Step 1: Failing tests:** `test_the_check_baselines_carry_the_filament_values`; `test_the_check_names_no_values_when_off`; `test_the_check_names_none_on_bambuddys_slicer`.
- [ ] **Step 2: Run; they fail** — the Test files above, as in Task 1 (`uv run --frozen pytest <files> -v`; `pnpm exec vitest run <files>` after `pnpm gen:api`); a missing name is the expected failure.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.**
- [ ] **Step 5: Commit** — `feat(print): the check's baselines hold the filament presets' process values (#9992)`.

### Task 10: The agent

**Files:**
- Modify: `agent/src/tools/print.ts` (`print_output`: `filament_process_values`, read from `last?.filament_process_values`, sent only when false; `remember_model_print_choices`; `get_print_choices` text), `agent/src/tools/orders.ts` (`order_item_quote`), `agent/src/tools/filament.ts` (`filament_preset_update` description: `process_overrides.<key>`, never a bare `process_overrides`), `agent/CLAUDE.md`
- Test: `agent/test/libraryPrint.test.ts`, `agent/test/orders.test.ts`, `agent/test/filament.test.ts`

- [ ] **Step 1: Failing tests:** `print_output sends filament_process_values false when remembered off`; `print_output omits it by default`; `remember_model_print_choices stores it`; `filament_preset_update passes a dotted process key`; each in classic and durable modes as the files' other cases run.
- [ ] **Step 2: Run; they fail** — `cd agent && pnpm gen:api && pnpm exec vitest run test/libraryPrint.test.ts test/orders.test.ts test/filament.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `pnpm typecheck`, `pnpm lint`.
- [ ] **Step 5: Commit** — `feat(agent): filament process values in print_output and the preset edit (#9992)`.

### Task 11: The preset page

Load `frontend-design:frontend-design` first.

**Files:**
- Modify: `frontend/src/pages/filament/PresetPage.tsx` (`Document`), `frontend/src/pages/filament/PresetForms.tsx` (`EditForm`), `frontend/src/mocks/` (a filament preset with `process_overrides`; the edit's dotted keys), `docs/features/spools-and-filament.md`
- Test: `frontend/src/pages/filament/PresetPage.test.tsx`, `frontend/e2e/presets.spec.ts`

**Interfaces:**
- Produces: on a filament preset, `Document` lists `process_overrides` as a section "Process values", one row per sub-key with the own/inherited badge of its dotted key; `EditForm` edits them as rows whose `set`/`unset` key is `process_overrides.<key>`; a process preset shows no such section.

- [ ] **Step 1: Failing tests:** `lists a filament preset's process values`; `an edit sends a dotted process key`; `a fork marks its own process value`; Playwright `"process values (#9992)"`: add `outer_wall_speed` to a preset, fork it, change it on the base, pull.
- [ ] **Step 2: Run; they fail** — the Test files above, as in Task 1 (`uv run --frozen pytest <files> -v`; `pnpm exec vitest run <files>` after `pnpm gen:api`); a missing name is the expected failure.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `pnpm typecheck`, `pnpm lint`.
- [ ] **Step 5: Commit** — `feat(frontend): edit a filament preset's process values (#9992)`.

### Task 12: The dialog's switch and baselines

Load `frontend-design:frontend-design` first.

**Files:**
- Create: `frontend/src/components/print/FilamentValuesSwitch.tsx`
- Modify: `frontend/src/components/PrintPicker.tsx` (render it beside `ColourMatchSwitch`; the `SlicerSettingsEditor` baseline lays `check.filament_print_wide` over the process values), `frontend/src/lib/useRunPrint.ts` (send `filament_process_values: false` only when off; remember), `frontend/src/pages/settings/RememberedChoicesPanel.tsx` (`describeChoices`), `frontend/src/mocks/handlers.ts`
- Test: `frontend/src/components/PrintPicker.test.tsx`, `frontend/src/pages/settings/RememberedChoicesPanel.library.test.tsx`

**Interfaces:**
- Produces: `FilamentValuesSwitch({ checked, onChange, applied }: { checked: boolean; onChange(v: boolean): void; applied: boolean })`, label "Apply filament process values"; `applied` false disables it and shows `FILAMENT_VALUES_OFF_TEXT` = "Filament process values apply only when ScadBuddy slices, on a printer it reaches over the LAN."; with `check.filament_process_values` it names each slot's preset and its keys.

- [ ] **Step 1: Failing tests:** `the switch is on by default and sends nothing`; `off sends filament_process_values false and remembers it`; `says filament values are not applied when Bambuddy slices`; `sends a print-wide value equal to the process but not to the filament`; `describes a remembered off switch`.
- [ ] **Step 2: Run; they fail** — the Test files above, as in Task 1 (`uv run --frozen pytest <files> -v`; `pnpm exec vitest run <files>` after `pnpm gen:api`); a missing name is the expected failure.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `pnpm typecheck`, `pnpm lint`, `pnpm exec vitest run src/components/print/`.
- [ ] **Step 5: Commit** — `feat(frontend): the print dialog's "Apply filament process values" (#9992)`.

### Task 13: A real slice on the e2e stack

**Files:**
- Create: `frontend/e2e/real-process-values.spec.ts`, `frontend/e2e/zip.ts` (the zip reader moved out of `real-backend.spec.ts`)
- Modify: `frontend/e2e/real-backend.spec.ts` (import `zip.ts`), `e2e-stack/compose.yaml` (`core` areas gain `filament-presets`), `e2e-stack/run.sh` (`run_once real-process-values E2E_PROCESS_VALUES app core slicer temporal`), `e2e-stack/CLAUDE.md`

**Interfaces:**
- The spec, skipped without `E2E_PROCESS_VALUES`, through the API only:
  1. `POST /filament/presets/from-system` `{kind: "filament", system_name: "Bambu PLA Basic @BBL H2C", name: "E2E line"}` and again as "E2E other".
  2. Edit "E2E line": `set {"process_overrides.outer_wall_speed": "150", "process_overrides.initial_layer_speed": "30", "process_overrides.elefant_foot_compensation": "0.2", "nozzle_temperature": ["225"]}`. Edit "E2E other": `process_overrides.initial_layer_speed` "45", `process_overrides.elefant_foot_compensation` "0.1".
  3. Fork "E2E line" as "E2E colour" owning `process_overrides.outer_wall_speed` "140"; edit the base's `process_overrides.initial_layer_speed` to "25"; pull the fork.
  4. Slice the file `real-tower-reach.spec.ts` slices (two filaments) through the same background-slice body, with `choices.filament_overrides` slot 1 = the fork's ref, slot 2 = "E2E other"'s, and a dialog part setting `outer_wall_speed` "120" on slot 2; download the sliced 3MF and read it with `zip.ts`.
- Assertions: slot 1's parts in `Metadata/model_settings.config` hold `outer_wall_speed` 140; slot 2's hold 120; `Metadata/project_settings.config` holds `initial_layer_speed` 25 (the lowest, after the pull), `elefant_foot_compensation` 0.2 (the largest), and slot 1's `nozzle_temperature` 225. Slice again with `filament_process_values: false`: no part holds `outer_wall_speed` 140, and `initial_layer_speed` is the process preset's.

- [ ] **Step 1: Write the spec** and the stack changes.
- [ ] **Step 2: Run it** on a GitHub-hosted runner from a temporary branch (the local Docker daemon can hang; `CLAUDE.local.md`), with `e2e-stack/run.sh both`; expect both modes to pass it.
- [ ] **Step 3: Commit** — `test(e2e): a real slice applies a fork's process values per part and print-wide (#9992)`.

## Owner questions

1. Object keys (`layer_height`, `seam_position`, `elefant_foot_compensation`): plate-wide by the careful rule (Ruling 6), or set on an object whose printed parts are all one slot?
2. `from-system` with `kind: "filament"` (Ruling 16) is added for the seed. Keep it as a person-facing feature (a follow-up adds the UI and agent tool), or keep it API-only?

## Self-review

- Spec coverage: G8 per part (Tasks 4, 5, 7), print-wide (4, 7), the toggle and its remembering (8, 10, 12), the Bambuddy note (12), stripping (3), the editor and forks (2, 3, 11), the tests in `model_settings.config` and the process file (7) and the real slice and seed (13), the key list's source and pin (1).
- Types: `ProcessValue` throughout; `PartOverrides` from `bambu3mf.py`; `filament_process_values` is `bool` on `SlicePlan`, `bool | None` on requests and remembered choices, and a dict on `PresetFiles` and a list on `PrintCheck`, each named by its owner.
- Replay: only activity bodies change; `SlicePlan`'s new field defaults off.
