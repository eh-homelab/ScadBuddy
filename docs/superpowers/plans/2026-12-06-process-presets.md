# Process presets of ScadBuddy's own (#9991) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person or the agent copies a Bambu system process preset into ScadBuddy, edits any key, and keeps versions, forks and pulls of it in the same store and repository as the filament presets; the print dialog offers these process presets beside Bambu's on the native slicer, and says on Bambuddy's path that they are not applied.

**Architecture:** A process preset is a `filament_presets` row with `kind = 'process'`. Every write, version, commit, fork and pull of #9989 and #9990 serves it unchanged, and the git file is `process/<id>.json`. A copy of a system preset is a new Python `library` activity that reads the image's tree (`slicing/profiles.py` `Profiles`) and writes `{name, inherits, compatible_printers}`; Go core starts it, and the read of the system list, through `LibraryRun`. On a native run, `slicing/catalogue.py` `with_own` adds the process rows to `Catalogue.process` as `local` refs `sb-<id>`, `slicing/presets.py` flattens one over its `inherits` as it flattens a filament preset, and the dialog names one by its ref in the existing `process_name`.

**Tech Stack:** Python 3.12 (psycopg, Temporal activities, Pydantic), Go (`tools/go/core/internal/filamentpresets`), TypeScript (agent tools, React frontend, msw mocks, Playwright), Postgres migration.

**Spec:** `docs/superpowers/specs/2026-12-06-preset-forks-design.md` (G7, "Repository", "Slicer backends", "Agent", "Testing", "What the owner decided"). Epic #9993. Builds on #9989 (`docs/superpowers/plans/2026-12-06-preset-git-history.md`) and #9990 (`docs/superpowers/plans/2026-12-06-preset-forks-and-pulls.md`, branch `feat/preset-forks`). Out of scope: #9992 (process values per part, filament `process_overrides`).

## Global Constraints

- Only the API process and `tools/go/core` touch SQL (root CLAUDE.md "Database access"). The print worker reads process presets through the CRUD route `GET /api/v1/internal/crud/print/own-presets…` (`crud/print.py` `RemoteFilamentPresets`), never SQL.
- New routes are Go, in `tools/go/core/internal/filamentpresets` (#7667). Their work that needs the image's tree or a write is a Python activity on the `library` queue, started through `LibraryRun`. A changed Python route with a Go copy changes the copy too; the routes this plan changes in Python (`api/crud_print.py` own-presets, the print choices) have none.
- Migrations are new files only: `backend/scadbuddy/migrations/$(date -u +%Y%m%dT%H%MZ)_process_presets.sql`. Never edit a merged one.
- `backend/openapi.json`, `frontend/src/api/schema.d.ts` and `agent/src/api/schema.d.ts` are generated and never committed. Run `pnpm gen:api` before a frontend or agent test.
- Any Bambu Studio key may be set on a process preset: no allowlist and no per-setting field (#2998). Credential keys stay stripped (`core/credentials.py` `strip_credentials`, Go `StripCredentials`).
- A remembered process is never required: the dialog and the agent can always choose a process by hand, and nothing refuses a print for lack of a remembered one.
- A process preset is never sent to Bambuddy and never sliced by Bambuddy. No code path reads a process preset from Bambuddy.
- No workflow's commands change: the new writes and the system list are activities under Go's existing `LibraryRun`. `PrintChoices` gains no field, so no workflow input changes shape.
- Writes are approved actions for the agent (`risk: 'outward'`), in classic and durable modes alike.
- Every UI task loads `frontend-design:frontend-design` first.
- Docs and comments follow the root CLAUDE.md "Writing docs and comments": no counts, no line numbers, no "currently"/"now" without a date, no unenforced "only/every/never", no history in comments.
- A test's result never depends on runner speed or the date.
- Local test runs: only the changed tests, serially (no `-n`). Full suites run in CI.

## What exists today

Checked on `feat/process-presets` (cut from `feat/preset-forks`), 2026-12-06.

- **Resolving a process.** There is no `slicing/resolver.py`: the resolver is `backend/scadbuddy/bambuddy/resolver.py`. `_resolve_choices` takes `PrintChoices.process_name`, else `TIERS[size][tier]`, and finds it by name and printer (`_named(catalogue.process, name, "Bambu Lab H2C <size> nozzle")`, `_best` preferring `cloud` < `local` < `standard`); none found is the `no-process` error. `process_preset_for` answers that ref for `print_run.py`, `api/process_values.py` and `api/filament_profiles.py`.
- **Listing them.** `bambuddy/choices.py` `_view` builds `ChoicesView.processes[size]` (names whose `compatible_printers` hold the size's H2C printer) and `tiers`. The dialog's picker is `frontend/src/components/print/QualityStep.tsx`: one `Select` of names; a `processName` the size does not offer falls back to the tier (`stale`).
- **Remembering.** The choice is remembered per subject (a model slug or `library:<file id>`, `bambuddy/options.py` `options_scope`) in `library/settings_store.py` `ModelPrintChoices.process_name`, beside that subject's `printer` and `nozzles`; `choices.py` `opening_choices` opens the dialog on it. There is no remembered process per printer or per nozzle outside a subject (`print_options`, `printer_print_options` hold no process). The agent reads it in `agent/src/tools/print.ts` (`last?.process_name`).
- **The native slicer.** A native run (`print_run.py` `plan_run`: `native_run = prepared.lan_start`; the dialog's `choices.py` `native_choices_for`) resolves against `slicing/catalogue.py` `catalogue_for(None, native=profiles)`: the image's BBL tree plus `with_own`, which adds ScadBuddy's filament presets as `local` refs `sb-<id>` read through `Profiles.own` (`slicing/own_presets.py` `OwnPresets`: `filament/sb_presets.py` `FilamentPresetStore` in the API, `crud/print.py` `RemoteFilamentPresets` in the print worker). `slicing/presets.py` `build_presets` → `_resolve("process", …)`: a `standard`/`cloud` ref flattens from the tree (`Profiles.process`), a `local` `sb-` ref goes to `_own`, which refuses any slot but `filament` ("ScadBuddy's own presets are filament presets"). An own preset's file digest goes into `from_bambuddy`, so `native_preset_key` changes with each version. `slicing/values.py` `native_values` answers every `local` ref unresolved.
- **Bambuddy's path.** `choices.py` `choices_for` and a run that is not native resolve against Bambuddy's catalogue (`bambuddy/catalogue.py` `cached_catalogue`), whatever `slicer_backend` says; it holds no `sb-` process ref. `print_run.py` `lan_block` lists `slicer_backend` among the reasons a run is not native.
- **Presets store.** `filament_presets` has no `kind`; the bindings (`filament_spool_type_presets`, `filament_spool_presets`) name a preset by the generated `preset_id`, whose foreign key `types.py` `names_preset` (a constraint name ending `_preset_id_fkey`) maps to `PresetUnknownError` (422 `preset_unknown`). `preset_history.py` `preset_path` is `filament/<id>.json`. `preset_mirror.py` sends every `3dfp` and `manual` row.

## Rulings

Decisions the spec left to the builder. Each line ends with its cost if wrong.

1. **One table, an immutable `kind`.** `filament_presets.kind text NOT NULL DEFAULT 'filament'`, `'filament'` or `'process'`. A process row is `manual`, with no `type_id` and no `bb_preset_id` (a CHECK). No code updates `kind`. Cost: a rename of the table to `presets` is a later migration.
2. **The database holds the kinds apart.** `UNIQUE (id, kind)` on `filament_presets`; a fork's `(base_id, kind)` references it, so a fork and its base are one kind; each binding table gains `preset_kind text NOT NULL DEFAULT 'filament' CHECK (preset_kind = 'filament')` with a foreign key `(preset_id, preset_kind)` named `<table>_filament_preset_id_fkey`, so `types.names_preset` maps a binding to a process preset to 422 `preset_unknown` with no code change. Rebase across kinds is refused first in Python, 409 `kind_mismatch`. Cost: one more column per binding table.
3. **Chosen by ref, in `process_name`.** A ScadBuddy process preset is chosen as `process_name = "sb-<id>"` (the dialog's value; rename-safe). A name names a system preset first; only when no system preset has that name, a ScadBuddy one. `PrintChoices` gains no field. Cost: where no name lookup is made (Settings' remembered choices, the analyzers' base profile) the ref shows, not the name.
4. **Remembered as today.** No new remembered scope: the subject's `ModelPrintChoices.process_name` holds the ref beside its printer and nozzles, as it holds a system name. The spec's "per printer and nozzle" is read as that. Cost: if the owner means one default per printer and nozzle across every model, that is a new remembered row (a settings field) and a dialog change.
5. **A copy of a system preset is a user preset over it.** Its document is `{"name": <name>, "inherits": <system name>, "compatible_printers": <the system preset's flattened list>}`; the slice flattens it over the tree (`Profiles.flatten_over`). The page shows the preset's own document, not the system values it inherits; the print dialog's "Slicer settings" lists the flattened values. A name equal to the system preset's is refused before the start (it would flatten as a loop). Cost: a person reads inherited values in the dialog, not on the page; an image whose tree drops the parent stops offering the preset, as for filament presets.
6. **Never mirrored.** The mirror selects `kind = 'filament'` only; `POST …/mirror` of a process preset is 409 `not_mirrored`; Go's `mirror` answers `none` for a process preset. Cost: none.
7. **Bambuddy's path offers none, and says so.** `ChoicesView` gains `own_process_presets: dict[str, list[OwnProcessOption]]` and `own_process_presets_applied: bool` (true only from the native catalogue). The dialog falls back to the tier from a remembered `sb-` ref it cannot apply, and says which. The resolver refuses an explicit `sb-` ref on Bambuddy's catalogue (`no-process`), never swapping the process silently. Cost: an agent print on Bambuddy's path with a remembered ScadBuddy process is refused until it passes a tier or a Bambu process.
8. **The system list is an activity.** Go has no tree, so `GET /api/v1/filament/presets/system?kind=process` starts the Python activity `filament_preset_system_list` through `LibraryRun` under a new workflow id per request (`filament-preset-system-list-<16 random hex bytes>`), bound `systemListBound = 30s` (the first catalogue build takes seconds). No tree is 503 `no_system_presets`. Cost: a workflow per dialog open.
9. **Same routes area.** The list takes `?kind=` (`filament` or `process`; left out it is `filament`, so every caller today gets the answer it gets now). The copy of a system preset is `POST /api/v1/filament/presets/from-system` `{kind: "process", system_name, name, message?}` → 201, the new preset's `Detail`. Every other route serves both kinds by id. Cost: process presets sit under `/filament/` paths.
10. **The UI's home.** Filament → Presets gets a "Filament | Process" switch (`?kind=process`); the preset page (`/filament/presets/:id`) serves both kinds and hides what a process preset lacks (mirror, type, "Fork for colours"). Cost: a later move to its own nav entry is a route change.
11. **The agent's tools.** `process_preset_list`, `_get`, `_diff`, `_system_list` (read) and `_from_system`, `_copy`, `_update`, `_restore`, `_fork`, `_pull`, `_detach`, `_rebase` (outward), in a new `agent/src/tools/processPresets.ts`; no mirror tool, and no history tool (#9990 Ruling 16: `get` and `diff` give the history). Cost: the agent reads history through two tools.
12. **Default messages:** `Copy "<system name>" from Bambu Studio <version>` (the name through `preset_history._quoted`, so the subject keeps within `MAX_SUBJECT`). Cost: wording only.
13. **The real-stack seed is #9992's** (as #9990 Ruling 17): this plan pins the slice with `slicing/presets.py` unit tests. Cost: until #9992, the CLI reading an own process file is checked by unit tests of the file only.
14. **Module layout.** `filament/process_presets.py` holds the system list, the from-system write and `PROCESS_ACTIVITIES`; `main._preset_write_activities` registers them. Go's new routes are `systemcopy.go`. Cost: none.

## Review Focus

1. **A remembered ScadBuddy process on a path that cannot apply it** (Bambuddy's path, or a nozzle size it does not fit). Expected: the dialog opens on the tier and says the remembered preset is not applied here, by name; an explicit `sb-` ref sent there is `no-process` naming why, and nothing is uploaded. Tests: Task 6 `test_a_scadbuddy_process_on_bambuddys_catalogue_is_no_process`, `test_a_scadbuddy_process_that_does_not_fit_the_nozzle_is_no_process`; Task 12 `says a remembered ScadBuddy process is not applied when Bambuddy slices`.
2. **A process preset renamed after it was remembered.** Expected: the ref still resolves and the dialog shows the new name. Tests: Task 6 `test_a_renamed_scadbuddy_process_still_resolves_by_its_ref`; Task 12 `shows a chosen ScadBuddy process by its name`.
3. **A ScadBuddy process preset named like a Bambu one.** Expected: the name picks Bambu's; the ref picks ScadBuddy's; a copy named like its parent is refused before the start. Tests: Task 6 `test_a_name_names_bambus_process_first`; Task 8 `TestFromSystemRefusesTheSystemName`.
4. **A process preset's ref used as a filament preset** (a binding, or a filament slot of a plan). Expected: the binding is 422 `preset_unknown`; the slice refuses naming the kind. Tests: Task 1 `test_a_binding_cannot_name_a_process_preset`; Task 5 `test_a_process_preset_in_a_filament_slot_is_refused`.
5. **A new version of a process preset after a slice.** Expected: the slice key moves, so the next print slices again and never reuses the old file. Test: Task 5 `test_a_new_process_version_slices_again`.

---

### Task 1: `kind` in Postgres and the store

**Files:**
- Create: `backend/scadbuddy/migrations/<UTC stamp>_process_presets.sql`
- Modify: `backend/scadbuddy/slicing/own_presets.py` (`PresetKind`, `OwnRow.kind`, `OwnPresets.documents`), `backend/scadbuddy/filament/sb_presets.py` (`FilamentPreset.kind`, `create_on`, `FilamentPresetStore.rows`, `.documents`)
- Test: `backend/tests/filament/test_sb_presets.py`

**Interfaces:**
- The migration (a header comment says what `kind` and `preset_kind` mean and that a process preset is never bound, mirrored or fetched):
  - `filament_presets` gains `kind text NOT NULL DEFAULT 'filament' CHECK (kind IN ('filament', 'process'))`, `CONSTRAINT filament_presets_process_manual CHECK (kind = 'filament' OR (source = 'manual' AND type_id IS NULL AND bb_preset_id IS NULL))`, `CONSTRAINT filament_presets_id_kind UNIQUE (id, kind)`, then `CONSTRAINT filament_presets_base_kind FOREIGN KEY (base_id, kind) REFERENCES filament_presets (id, kind)`.
  - `filament_spool_type_presets` and `filament_spool_presets` each gain `preset_kind text NOT NULL DEFAULT 'filament' CHECK (preset_kind = 'filament')` and `CONSTRAINT <table>_filament_preset_id_fkey FOREIGN KEY (preset_id, preset_kind) REFERENCES filament_presets (id, kind)`.
- Produces:
  - `own_presets.py`: `PresetKind = Literal["filament", "process"]`; `OwnRow.kind: PresetKind = "filament"`; `OwnPresets.documents(self, ids: Collection[int], kind: PresetKind = "filament") -> dict[int, dict[str, Any]]` (an id of another kind is left out).
  - `sb_presets.py`: `FilamentPreset.kind: PresetKind`; `create_on(..., kind: PresetKind = "filament")`; `rows()` gives each row's `kind`; `documents(ids, kind="filament")` reads `WHERE id = ANY(%s) AND kind = %s`.

- [ ] **Step 1: Failing tests** (`requires_postgres`):
  `test_a_preset_is_a_filament_preset_unless_made_a_process_one` (`create_on` without `kind` → `kind == "filament"`; with `kind="process"` → `"process"`, and `rows()` carries it);
  `test_a_process_preset_is_manual_with_no_type_or_bambuddy_id` (a process row with `source = '3dfp'`, or a `type_id`, or a `bb_preset_id` → `psycopg.errors.CheckViolation`);
  `test_a_fork_is_of_its_bases_kind` (a process row whose `base_id` is a filament preset → `ForeignKeyViolation`);
  `test_a_binding_cannot_name_a_process_preset` (`_bind(pg_pool, type_id, sb_ref(process))` → `PresetUnknownError`; no row);
  `test_documents_read_only_the_kind_asked` (`documents([f, p])` → `{f: …}`; `documents([f, p], "process")` → `{p: …}`).
- [ ] **Step 2: Run; they fail** — `cd backend && uv run --frozen pytest tests/filament/test_sb_presets.py -v`.
- [ ] **Step 3: Implement** the migration and the store. Give `tests/slicing/test_own_presets.py` `MemoryOwn.documents` the `kind` parameter (a `kinds: dict[int, PresetKind]` beside `docs`, filament when absent).
- [ ] **Step 4: Run; they pass.** Also `tests/filament/test_presets.py`, `tests/slicing/test_own_presets.py`, `tests/api/test_filament.py -k preset` unchanged, and `uv run --frozen mypy`.
- [ ] **Step 5: Commit** — `feat(filament): a preset's kind, filament or process (#9991)`.

### Task 2: A process preset's file and the mirror

**Files:**
- Modify: `backend/scadbuddy/filament/preset_history.py` (`preset_path`, `PendingVersion`, `_pending_rows`, `_prepared`, `_commit_version_locked`), `backend/scadbuddy/filament/preset_mirror.py` (the pending selection, `mirror_again`)
- Test: `backend/tests/filament/test_preset_history.py`, `backend/tests/filament/test_preset_mirror.py`

**Interfaces:**
- Consumes: Task 1's `kind`.
- Produces: `preset_path(preset_id: int, kind: PresetKind = "filament") -> str` → `f"{kind}/{preset_id}.json"`; `PendingVersion.kind: PresetKind = "filament"`; `_pending_rows` selects `p.kind`. The trailers do not change.
- `preset_mirror.py`: the pending selection adds `AND kind = 'filament'`; `mirror_again` of a process preset raises `not_mirrored` with the message `filament preset <id> is a process preset: it is not sent to Bambuddy`.

- [ ] **Step 1: Failing tests:**
  `test_a_process_version_commits_under_process` (`requires_git`: a process preset's version commits `process/<id>.json`, its text the document as `file_text` writes it; `log_for(preset_path(id, "process"))` lists it with the usual trailers);
  `test_a_process_fork_version_commits_its_header` (a process fork's file holds its own keys and `_scadbuddy`);
  `test_a_process_preset_is_never_mirrored` (mirror on: `mirror_pending` sends nothing for it, its `mirrored_sha256` stays NULL);
  `test_sending_a_process_preset_again_is_not_mirrored` (`mirror_again` → `ApplicationError` type `not_mirrored`).
- [ ] **Step 2: Run; they fail** — `uv run --frozen pytest tests/filament/test_preset_history.py tests/filament/test_preset_mirror.py -v`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** Also `tests/test_housekeeping.py` (the sweep's commands do not change).
- [ ] **Step 5: Commit** — `feat(filament): a process preset's file is process/<id>.json, and it is never mirrored (#9991)`.

### Task 3: The existing writes on a process preset

**Files:**
- Modify: `backend/scadbuddy/filament/preset_writes.py` (`_locked_row` reads `kind`; `_copied` keeps it; `_mirrored` answers `off` for a process preset), `backend/scadbuddy/filament/preset_fork_writes.py` (`_forked` keeps the base's kind; `_rebase_once` refuses `KIND_MISMATCH`)
- Test: `backend/tests/filament/test_preset_writes.py`, `backend/tests/filament/test_preset_fork_writes.py`

**Interfaces:**
- Consumes: Tasks 1 and 2.
- Produces: `preset_fork_writes.KIND_MISMATCH: Final = "kind_mismatch"` (message `filament preset <id> is a <kind> preset and sb-<base> a <kind> one`, no detail). `_mirrored(pool, store, settings, preset_id, kind)` returns `"off"` without a send when `kind == "process"`.

- [ ] **Step 1: Failing tests** (`requires_postgres`, with a process preset made by `create_on(kind="process")`):
  `test_a_copy_of_a_process_preset_is_a_process_preset`;
  `test_an_edit_of_a_process_preset_sets_any_key` (`set {"wall_loops": "3", "bridge_flow": "0.9"}` → a new version; the git file under `process/`);
  `test_a_restore_of_a_process_preset_keeps_its_kind`;
  `test_a_fork_of_a_process_preset_is_a_process_preset` (and its pin, as #9990's fork);
  `test_a_pull_of_a_process_fork_takes_the_base_changes` (the #9990 pull on process presets: one non-conflicting key taken, one conflict kept);
  `test_a_rebase_onto_another_kind_is_kind_mismatch` (both ways; nothing written);
  `test_a_process_write_answers_mirror_off` (mirror on: `PresetWritten.mirror == "off"`, no send).
- [ ] **Step 2: Run; they fail** — `uv run --frozen pytest tests/filament/test_preset_writes.py tests/filament/test_preset_fork_writes.py -v`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `uv run --frozen ruff check . && uv run --frozen mypy`.
- [ ] **Step 5: Commit** — `feat(filament): copy, edit, restore, fork, pull and re-base process presets (#9991)`.

### Task 4: The system list and the copy of a system process preset (Python)

**Files:**
- Create: `backend/scadbuddy/filament/process_presets.py`
- Modify: `backend/scadbuddy/filament/preset_history.py` (`from_system_message`), `backend/scadbuddy/main.py` (`_preset_write_activities` adds `process_preset_activities` with `lambda: state.components.get(SLICING).profiles`), `backend/CLAUDE.md` (the `sb_presets.py` entry: one sentence on `kind`, one on `process_presets.py`)
- Test: `backend/tests/filament/test_process_presets.py` (new)

**Interfaces:**
- Consumes: Task 3's writes' helpers (`_parsed`, `_replayed`, `_write`, `_committed`, `_refused`, `PresetName`, `CommitMessage`, `PresetWritten`, `keep_document`, `document_bytes`, `create_on`).
- Produces, in `process_presets.py`:
  - `SYSTEM_LIST_ACTIVITY: Final = "filament_preset_system_list"`, `FROM_SYSTEM_ACTIVITY: Final = "filament_preset_from_system"`, `PROCESS_ACTIVITIES: Final = (SYSTEM_LIST_ACTIVITY, FROM_SYSTEM_ACTIVITY)`, `FROM_SYSTEM_ROUTE: Final = "POST /filament/presets/from-system"`.
  - Codes: `NO_SYSTEM_PRESETS: Final = "no_system_presets"`, `SYSTEM_PRESET_NOT_FOUND: Final = "system_preset_not_found"`.
  - `class SystemPreset(BaseModel): name: str; compatible_printers: list[str]`.
  - `class SystemListInput(BaseModel): kind: Literal["process"]`.
  - `class PresetFromSystemInput(BaseModel): kind: Literal["process"]; system_name: str (1..200); name: PresetName; message: CommitMessage | None = None; actor: str; idempotency_key: str`, with a property `preset_id -> int` answering `0`, so `_ledger_key` keys it `actor\x1fkey\x1f0`.
  - `system_presets(profiles: Profiles) -> list[SystemPreset]`: the `standard` rows of `native_catalogue(profiles).process`, by name.
  - `system_copy(system_name: str, name: str, flat: Flat) -> dict[str, Any]`: Ruling 5's document.
  - `async def from_system(pool, blobs, settings, profiles: Profiles | None, body, history=None) -> PresetWritten`: no profiles → `NO_SYSTEM_PRESETS`; a name not among `system_presets` → `SYSTEM_PRESET_NOT_FOUND`; `body.name == body.system_name` → `invalid_input`; then `create_on(kind="process", source="manual", message=body.message or from_system_message(body.system_name, profiles.version))`; reply 201 `{"preset_id", "version": 1, "changed": true}`; `_committed`; `mirror` `"off"`.
  - `process_preset_activities(pool, blobs, settings, history, profiles) -> dict[str, Callable[..., Any]]`, the shape of `preset_write_activities`. The list activity answers `list[SystemPreset]` (in a thread: the first build reads files for seconds).
  - `preset_history.from_system_message(system_name: str, version: str) -> Callable[[int], str]` (Ruling 12).

- [ ] **Step 1: Failing tests** (`tests/slicing/conftest.py` `PROFILES` tree; `requires_postgres` for the write):
  `test_the_system_list_is_the_trees_process_presets` (holds `0.20mm Standard @BBL H2C` with its `compatible_printers`; no `instantiation: "false"` preset; sorted by name);
  `test_a_copy_of_a_system_preset_inherits_it` (blob == `{"name": "Mine", "inherits": "0.20mm Standard @BBL H2C", "compatible_printers": [<the flattened list>]}`; row `kind == "process"`, `source == "manual"`; message `Copy "0.20mm Standard @BBL H2C" from Bambu Studio <VERSION>`);
  `test_a_repeated_key_makes_one_copy`;
  `test_an_unknown_system_preset_is_system_preset_not_found`;
  `test_a_copy_named_like_its_parent_is_invalid_input`;
  `test_without_a_tree_it_is_no_system_presets` (both activities);
  `test_the_process_activities_are_registered` (`list(process_preset_activities(...)) == list(PROCESS_ACTIVITIES)`).
- [ ] **Step 2: Run; they fail** — `uv run --frozen pytest tests/filament/test_process_presets.py -v` → `ModuleNotFoundError`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** Also `tests/test_library_worker_task.py`; `uv run --frozen ruff check . && uv run --frozen ruff format --check . && uv run --frozen mypy`.
- [ ] **Step 5: Commit** — `feat(filament): copy a Bambu system process preset into ScadBuddy (#9991)`.

### Task 5: The native slicer reads a process preset

**Files:**
- Modify: `backend/scadbuddy/slicing/presets.py` (`_own` takes the slot's kind; the module docstring's `local` bullet), `backend/scadbuddy/slicing/values.py` (`native_values`; the docstring), `backend/scadbuddy/slicing/catalogue.py` (`with_own`, `_own_choices`, `_own_answered_for`, `_flattens`; the docstring), `backend/scadbuddy/bambuddy/catalogue.py` (`Catalogue.with_own`), `backend/scadbuddy/api/crud_print.py` (`FilamentPresetRow.kind`, `filament_preset_documents` `kind` query), `backend/scadbuddy/crud/print.py` (`RemoteFilamentPresets`)
- Test: `backend/tests/slicing/test_own_presets.py`, `backend/tests/slicing/test_values.py`, `backend/tests/slicing/test_catalogue.py`, `backend/tests/test_print_worker_nodb.py`

**Interfaces:**
- Consumes: Task 1's `PresetKind`, `OwnRow.kind`, `documents(ids, kind)`.
- Produces:
  - `presets.own_flat(slot: Slot, ref: PresetRef, preset_id: int, profiles: Profiles) -> Flat` (`_own` renamed and exported): the slot's kind is `process` for `process`, `filament` for `filament`; `printer` is refused as today; `documents([id], kind)` with no answer is `ProfileError("… ScadBuddy has no such <kind> preset")`.
  - `native_values` answers a `local` `sb-` ref that `catalogue.native_ref(ref, "process")` holds by `own_flat("process", …)`; any other `local` ref stays unresolved.
  - `Catalogue.with_own(filament: list[PresetChoice], aliases: dict[str, str], process: Sequence[PresetChoice] = ()) -> Catalogue`.
  - `_flattens` entries gain the flattened `compatible_printers`, and `_own_answered_for(row)` is `(row.sha256, row.name, row.kind)`. A process row's `PresetChoice` takes its `compatible_printers` from the flattened document; a filament row's stays its own.
  - `GET …/print/own-presets` rows carry `kind`; `GET …/print/own-presets/documents?id=…&kind=process`. `RemoteFilamentPresets.rows` reads `kind` (absent: `filament`); `.documents(ids, kind)` sends it.

- [ ] **Step 1: Failing tests:**
  `test_a_scadbuddy_process_preset_slices_over_its_system_parent` (own `{"name": "Mine", "inherits": "0.20mm Standard @BBL H2C", "compatible_printers": [H2C], "wall_loops": "3"}` as `sb-7`, kind process: `json.loads(files.process)` equals `profiles.process("0.20mm Standard @BBL H2C") | {"name": "Mine", "wall_loops": "3"}` with `curr_bed_type` as the plan's, and `"inherits"` not in it; `"process" in files.from_bambuddy`);
  `test_a_new_process_version_slices_again` (Review Focus 5: a changed document → another `from_bambuddy["process"]`, so another `native_preset_key`);
  `test_a_process_preset_in_a_filament_slot_is_refused` (Review Focus 4: `ProfileError` matching `ScadBuddy has no such filament preset`), and its mirror for a filament preset in the process slot;
  `test_the_catalogue_offers_a_process_preset_for_the_nozzles_its_parent_fits` (`catalogue.process` holds `PresetRef("local", "sb-7")` with the parent's printers; a process preset whose parent the tree lacks is not offered; `catalogue.filament` does not hold it);
  in `test_values.py`: `test_a_scadbuddy_process_presets_values_are_its_flattened_document` and `test_an_unknown_local_process_ref_is_unresolved`;
  in `test_print_worker_nodb.py`: `RemoteFilamentPresets` sends `kind=process` and reads a row's `kind`, and a row without `kind` reads as filament.
- [ ] **Step 2: Run; they fail** — `uv run --frozen pytest tests/slicing/test_own_presets.py tests/slicing/test_values.py tests/slicing/test_catalogue.py tests/test_print_worker_nodb.py -v`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** Also `tests/slicing/test_presets.py`, `tests/slicing/test_slice_keys.py`, `tests/api/test_process_values.py`, unchanged.
- [ ] **Step 5: Commit** — `feat(slicing): the native slicer slices with ScadBuddy's process presets (#9991)`.

### Task 6: The resolver and the dialog's choices (Python)

**Files:**
- Modify: `backend/scadbuddy/bambuddy/resolver.py` (`_resolve_choices`; `PrintChoices.process_name`'s comment), `backend/scadbuddy/bambuddy/choices.py` (`OwnProcessOption`, `ChoicesView`, `_view`, `native_choices_for`, `choices_for`), `backend/scadbuddy/library/settings_store.py` (`ModelPrintChoices` docstring: `process_name` may be an `sb-` ref)
- Test: `backend/tests/bambuddy/test_resolver.py`, `backend/tests/bambuddy/test_choices.py`, `backend/tests/api/test_print_choices.py`

**Interfaces:**
- Consumes: Task 5's catalogue.
- Produces:
  - In `_resolve_choices`: with `sb_id(process_name)` set, the ref is the `catalogue.process` row whose `ref == PresetRef("local", process_name)` and whose printers hold the size's H2C; else `no-process` with `ScadBuddy process preset <ref> is applied only when ScadBuddy slices: choose one of Bambuddy's processes.` on Bambuddy's catalogue, and `ScadBuddy process preset <ref> is not one ScadBuddy has for a <size> mm nozzle.` on the native one. A name is looked up among rows that are not `sb-` refs first, then among the `sb-` rows.
  - `class OwnProcessOption(BaseModel): ref: str; name: str`.
  - `ChoicesView.own_process_presets: dict[str, list[OwnProcessOption]] = {}` (by size, by name), `ChoicesView.own_process_presets_applied: bool = False`; `processes[size]` lists no `sb-` row.
  - `_view(..., own_applied: bool)`: `native_choices_for` passes `True`; `choices_for` passes `native is not None`.

- [ ] **Step 1: Failing tests:**
  `test_a_scadbuddy_process_resolves_by_its_ref` (native catalogue with `sb-7` → `PresetRef("local", "sb-7")`, no error);
  `test_a_renamed_scadbuddy_process_still_resolves_by_its_ref` (Review Focus 2);
  `test_a_name_names_bambus_process_first` (Review Focus 3: an own row named `0.20mm Standard @BBL H2C` → the `standard` ref; a name only an own row has → that row);
  `test_a_scadbuddy_process_on_bambuddys_catalogue_is_no_process` and `test_a_scadbuddy_process_that_does_not_fit_the_nozzle_is_no_process` (Review Focus 1: the texts above; `choice_errors` holds them);
  in `test_choices.py`: `test_the_native_view_lists_scadbuddy_processes_apart` (`own_process_presets["0.4"] == [OwnProcessOption(ref="sb-7", name="Mine")]`, `processes["0.4"]` without it, `own_process_presets_applied` true) and `test_bambuddys_view_says_scadbuddy_processes_are_not_applied` (empty, false);
  in `test_print_choices.py`: the JSON of both routes carries the two fields.
- [ ] **Step 2: Run; they fail** — `uv run --frozen pytest tests/bambuddy/test_resolver.py tests/bambuddy/test_choices.py tests/api/test_print_choices.py -v`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** Also `tests/bambuddy/test_choices_reads.py`, `tests/api/test_process_values.py`; `uv run --frozen mypy`.
- [ ] **Step 5: Commit** — `feat(print): choose a ScadBuddy process preset by its ref on the native slicer (#9991)`.

### Task 7: Go reads: the kind and the list by kind

**Files:**
- Modify: `tools/go/core/internal/filamentpresets/list.go` (`Row.Kind`, `selectRows`, `scanRows`, `List`, `serveList`), `mirror.go` (`MirrorState` takes the kind), `detail.go` (`ForkRow` unchanged; `Detail` reads `kind` through `Row`), `vectors_test.go` (`TestMirrorStateCoversEachCase`), `test-fixtures/filament/preset-wire.json` (a process row and a process detail), `list_test.go`, `detail_test.go`

**Interfaces:**
- Consumes: Task 1's columns.
- Produces:
  - `Row.Kind string "kind"`.
  - `List(ctx, pool, blobs, kind, source, typeID string) ([]Row, error)`: `kind` `""` is `filament`.
  - `serveList`: `?kind=` one of `filament`, `process`, else 422 (`Loc ["query","kind"]`, `Msg "kind is one of filament and process"`).
  - `MirrorState(kind, source, sha256 string, mirroredSHA256, mirrorError *string) string`: `none` for `process`, else as before.

- [ ] **Step 1: Failing tests:**
  `TestTheListIsFilamentPresetsUnlessAskedForProcess` (one of each: no `kind` → the filament one only; `kind=process` → the process one, `kind: "process"`, `mirror: "none"`);
  `TestAnUnknownKindIs422`;
  `TestMirrorStateCoversEachCase` gains `{"process", "manual", nil, nil, "none"}`;
  the wire fixture test in `detail_test.go` reads the process row and detail.
- [ ] **Step 2: Run; they fail** — `cd tools/go && go test ./core/internal/filamentpresets/...`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `gofmt -l core/internal/filamentpresets` prints nothing; `go vet ./core/...`.
- [ ] **Step 5: Commit** — `feat(core): list ScadBuddy's process presets by kind (#9991)`.

### Task 8: Go routes: the system list and the copy of a system preset

**Files:**
- Create: `tools/go/core/internal/filamentpresets/systemcopy.go`, `systemcopy_test.go`
- Modify: `filamentpresets.go` (paths, routes, problem codes; `notMirrored`'s detail), `writes.go` (`activityCodes`; `begin` split so a write with no path id checks Temporal, the key and the body), `tools/go/core/README.md` (the area's row: the two routes and `?kind=`)

**Interfaces:**
- Consumes: Task 4's activity names, inputs and codes; Task 3's `kind_mismatch`.
- Produces:
  - `GET /api/v1/filament/presets/system?kind=process` → 200 `[{name, compatible_printers}]`. `kind` other than `process` (or absent) is 422 `invalid_input`. It starts `filament_preset_system_list` with input `{kind}` under `filament-preset-system-list-<32 hex>` (`crypto/rand`), bound `systemListBound = 30 * time.Second`.
  - `POST /api/v1/filament/presets/from-system` `{kind, system_name, name, message?}`, `Idempotency-Key` required (428 without) → 201, the new preset's `Detail`. Input `{kind, system_name, name, message?, actor, idempotency_key}`; workflow id `keyedID("from-system", caller, key, 0, input)`; bound `writeMirrorBound`. `kind` must be `process`; `system_name` a string of 1 to `maxName` characters; `name` through `nameOf`; `name == system_name` is 422 `invalid_input` ("the name is the system preset's own name").
  - Problems: `no_system_presets` 503 "This server has no Bambu Studio presets to copy from.", `system_preset_not_found` 404 "Bambu Studio has no process preset of that name.", `kind_mismatch` 409 "The base is a preset of another kind."; `not_mirrored` 409's detail becomes "This preset is not sent to Bambuddy: a Bambuddy preset is Bambuddy's own, and a process preset stays in ScadBuddy."

- [ ] **Step 1: Failing tests:**
  `TestSystemListStartsItsActivity` (activity, input, a fresh workflow id on each of two calls, the answer passed through);
  `TestSystemListRefusesAnotherKind`;
  `TestFromSystemStartsItsActivity` (input members in the order above, workflow id from `keyedID`, 201 with the detail);
  `TestFromSystemRefusesTheSystemName` (Review Focus 3: 422, no start);
  `TestFromSystemNeedsAKey` (428);
  `TestNoSystemPresetsAndSystemPresetNotFoundAreTheirProblems`;
  `TestKindMismatchIs409`;
  `TestTheSystemRoutesAnswer503WithoutTemporal`;
  `TestTheSystemPathIsNotAPresetID` (`GET …/presets/system` reaches the list, not `serveDetail`).
- [ ] **Step 2: Run; they fail.**
- [ ] **Step 3: Implement.** Reuse `run`, `withMessage`, `nameOf`, `answerDetail`, `keyedID`.
- [ ] **Step 4: Run; they pass.** `gofmt -l`, `go vet ./core/...`, `go test ./core/internal/libraryrun/...` unchanged.
- [ ] **Step 5: Commit** — `feat(core): list Bambu's process presets and copy one into ScadBuddy (#9991)`.

### Task 9: Agent tools

**Files:**
- Create: `agent/src/tools/processPresets.ts`, `agent/test/processPresets.test.ts`
- Modify: `agent/src/tools/filament.ts` (export `presetOk`, `presetMessage`, `MESSAGE_TEXT`, `MESSAGE_RULE`, `withMessage`), `agent/src/api/filamentPresets.ts` (`kind`, `PresetMirror` adds `'none'`, the system list and from-system types), `agent/src/tools/index.ts` (register `processPresetTools` after `filamentTools`), `agent/src/tools/print.ts` (the `process_name` descriptions and `get_print_choices`'s: an `sb-<id>` ref names a ScadBuddy process preset, applied only when ScadBuddy slices; `own_process_presets`, `own_process_presets_applied`), `agent/CLAUDE.md` (a "Process presets (#9991)" entry beside "Filament presets")

**Interfaces:**
- Consumes: Tasks 7 and 8's routes, bodies and codes; the filament preset routes (by id, any kind).
- Produces (`processPresetTools: Tool[]`, `routes: []`, `source` "ScadBuddy's own process presets"; each write `risk: 'outward'`, an `Idempotency-Key` from `idempotencyKey(ctx)`, `message: presetMessage`, a `summarize` ending in `withMessage(message)`):
  - reads: `process_preset_list` (`GET …/presets?kind=process`), `process_preset_get`, `process_preset_diff`, `process_preset_system_list`.
  - writes: `process_preset_from_system` `{system_name, name: 1..200, message?}` ("Copy Bambu's "<system_name>" as "<name>""), `process_preset_copy`, `process_preset_update`, `process_preset_restore`, `process_preset_fork`, `process_preset_pull`, `process_preset_detach`, `process_preset_rebase`, each with the body of its `filament_preset_*` twin.
  - `process_preset_get` and `process_preset_update` refuse a preset whose `kind` is not `process` with a `ToolError` that names `filament_preset_get` (read the detail first for update; the answer's `kind` for get).
  - Each description names its problem codes (#9990's and `kind_mismatch`, `system_preset_not_found`, `no_system_presets`), says a ScadBuddy process preset is chosen in a print as `process_name: "sb-<id>"` and applies only when ScadBuddy slices, and that only a person-approved call writes. No description holds a count.

- [ ] **Step 1: Failing tests:** each read sends its path and query; each write posts to its path with an `Idempotency-Key` and the body as given; each write is tiered `outward` in classic and durable modes; `process_preset_get` of a filament preset throws naming `filament_preset_get`; a 404 `system_preset_not_found` surfaces its code; a 404 with no `code` names the area `filament-presets`.
- [ ] **Step 2: Run; they fail** — `cd agent && pnpm gen:api && pnpm exec vitest run test/processPresets.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `pnpm typecheck`, `pnpm lint`, `pnpm exec vitest run test/filament.test.ts test/coverage.test.ts` (no new Python route, so no `coverage.ts` entry).
- [ ] **Step 5: Commit** — `feat(agent): process_preset tools (#9991)`.

### Task 10: Frontend data and the Presets tab's process view

Load `frontend-design:frontend-design` first.

**Files:**
- Create: `frontend/src/pages/filament/FromSystemDialog.tsx`, `FromSystemDialog.test.tsx`
- Modify: `frontend/src/api/filamentPresets.ts`, `frontend/src/mocks/features/filament/presets.ts` (kind, the system list, from-system, `kind_mismatch` on a rebase across kinds), `frontend/src/pages/filament/PresetsTab.tsx`, `frontend/src/pages/filament/presetWrites.ts` (texts for the new codes)
- Test: `frontend/src/mocks/features/filament/presets.test.ts`, `frontend/src/pages/filament/PresetsTab.test.tsx`

**Interfaces:**
- Consumes: Tasks 7 and 8's JSON.
- Produces:
  - `PresetKind = 'filament' | 'process'`; `PresetRow.kind`; `PresetMirror` adds `'none'`; `listPresets(query: { kind?: PresetKind; source?: PresetSource; typeId?: string })`; `interface SystemPreset { name: string; compatible_printers: string[] }`; `listSystemPresets(kind: 'process'): Promise<SystemPreset[]>`; `presetFromSystem(body: { kind: 'process'; system_name: string; name: string; message?: string }, key: string): Promise<PresetDetail>`.
  - `presetWrites.ts`: `forkFailure` texts for `kind_mismatch`; `fromSystemFailure(cause): WriteFailure` for `system_preset_not_found`, `no_system_presets`, `invalid_input`.
  - `PresetsTab`: a two-option switch "Filament" / "Process" bound to `?kind=process` (filament when absent); the process view lists `listPresets({ kind: 'process' })` with no source, type or mirror column, forks under their base as for filament, and a "New from a Bambu process" button.
  - `FromSystemDialog({ onMade, onClose })`: reads `listSystemPresets('process')` when it opens; a searchable list, each row its name and the nozzle sizes its printers name; a name field defaulting to `<system name> (ScadBuddy)` cut by `cutName`, refused in place when it equals the system name; an optional commit message (`CommitMessageField`); one `Idempotency-Key` for the dialog's life; on success it opens the new preset.

- [ ] **Step 1: Failing tests:** `lists process presets under the Process switch and keeps filament as the default`; `a process preset row shows no type or mirror`; `copies a Bambu process and opens it`; `refuses a name equal to the Bambu process's`; `sends the same key again after a failure`; mocks: `the list answers by kind`, `from-system makes a manual process preset that inherits the system one`, `a rebase across kinds is kind_mismatch`.
- [ ] **Step 2: Run; they fail** — `cd frontend && pnpm gen:api && pnpm exec vitest run src/pages/filament/PresetsTab.test.tsx src/pages/filament/FromSystemDialog.test.tsx src/mocks/features/filament/presets.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `pnpm typecheck`, `pnpm lint`.
- [ ] **Step 5: Commit** — `feat(frontend): process presets in the Presets tab, and a copy of a Bambu process (#9991)`.

### Task 11: A process preset's page

Load `frontend-design:frontend-design` first.

**Files:**
- Modify: `frontend/src/pages/filament/PresetPage.tsx` (header, `Loaded`, `Actions`), `frontend/src/pages/filament/PresetForms.tsx` (`RebaseForm` lists presets of the preset's kind), `frontend/e2e/presets.spec.ts`, `docs/features/spools-and-filament.md` (the presets section: process presets, their copy from Bambu, and that they are never sent to Bambuddy)
- Test: `frontend/src/pages/filament/PresetPage.test.tsx`

**Interfaces:**
- Consumes: Task 10's types and calls.
- Produces: on a process preset the page's heading says "Process preset"; it shows "Inherits <system name>" when the document's `inherits` is a string; it hides the mirror state, "Send again", the type and "Fork for colours"; edit, restore, fork, pull, detach, re-base and Compare are as for a filament preset; the back link goes to `/filament/presets?kind=process`.

- [ ] **Step 1: Failing tests:** `a process preset's page names its kind and what it inherits`; `a process preset offers no send and no Fork for colours`; `a re-base of a process preset offers only process presets`; `an edit of a process preset sets any key`. Playwright (`frontend/e2e/presets.spec.ts`, a describe `"process presets (#9991)"` on the mocks): copy a Bambu process; set `wall_loops`; fork it; edit the base; the fork shows "1 change behind"; pull it.
- [ ] **Step 2: Run; they fail** — `pnpm exec vitest run src/pages/filament/PresetPage.test.tsx`, then `pnpm exec playwright test e2e/presets.spec.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `pnpm typecheck`, `pnpm lint`, and the Playwright spec.
- [ ] **Step 5: Commit** — `feat(frontend): a process preset's page (#9991)`.

### Task 12: The print dialog offers ScadBuddy's process presets

Load `frontend-design:frontend-design` first.

**Files:**
- Modify: `frontend/src/components/print/QualityStep.tsx`, `frontend/src/components/PrintPicker.tsx` (the `QualityStep` props; the summary row's quality label), `frontend/src/pages/settings/RememberedChoicesPanel.tsx` (`describeChoices`), `frontend/src/mocks/choices.ts` (an own process per size, and a Bambuddy-path view with none), `docs/features/print-dialog-and-slicing.md` (the quality step: ScadBuddy's process presets on the native slicer, the note on Bambuddy's path)
- Test: `frontend/src/components/print/steps.test.tsx`, `frontend/src/pages/settings/RememberedChoicesPanel.library.test.tsx`

**Interfaces:**
- Consumes: Task 6's `own_process_presets`, `own_process_presets_applied` (generated types).
- Produces:
  - `QualityStep` gains `ownProcesses: OwnProcessOption[]` and `ownApplied: boolean`. The `Select` holds two labelled groups, "Bambu" (the names) and "ScadBuddy" (value the ref, label the name); a group with no item is not shown. `stale` is a `processName` in neither group. While `!ownApplied` the step shows `OWN_PROCESSES_OFF_TEXT` = "ScadBuddy's own process presets apply only when ScadBuddy slices, on a printer it reaches over the LAN." and, when the fallback dropped an `sb-` ref, "The remembered process <name, else the ref> is not applied here, so this print uses the <tier> tier."
  - `processLabel(processName: string | null, own: OwnProcessOption[]): string | null` (exported from `QualityStep.tsx`): an own ref's name, else the value. The summary row uses it.
  - `describeChoices` shows an `sb-<id>` `process_name` as `ScadBuddy process sb-<id>`.

- [ ] **Step 1: Failing tests:** `offers ScadBuddy's processes beside Bambu's and sends the ref`; `shows a chosen ScadBuddy process by its name` (Review Focus 2); `says a remembered ScadBuddy process is not applied when Bambuddy slices` (Review Focus 1: falls back to the tier, both texts shown, the ref not sent); `shows no ScadBuddy group when there are none`; in `RememberedChoicesPanel.library.test.tsx`: `names a remembered ScadBuddy process by its ref`.
- [ ] **Step 2: Run; they fail** — `pnpm exec vitest run src/components/print/steps.test.tsx src/pages/settings/RememberedChoicesPanel.library.test.tsx`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `pnpm typecheck`, `pnpm lint`, `pnpm exec vitest run src/components/PrintPicker.test.tsx`.
- [ ] **Step 5: Commit** — `feat(frontend): the print dialog offers ScadBuddy's process presets on the native slicer (#9991)`.
