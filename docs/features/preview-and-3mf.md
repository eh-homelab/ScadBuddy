# Preview, render and 3MF export

## What it does

Every parameter change renders the model with OpenSCAD and shows the real result: the
per-colour parts and the bounding box. **Generate** saves an output: a multi-colour 3MF
with one closed solid per colour on its own extruder, plate cover images and a layout
sized for the target printer's plate. **Download 3MF**, **Download for printer** and
**Send to Bambuddy** act on an output. User guide: [Customizing](../user-guide.md#customizing),
[Multi-colour output](../user-guide.md#multi-colour-output).

## How it works

The render path (API → Temporal `TemplatePipeline` → render worker → openscad → split by
colour → closed solids → `write_plates_3mf` → blob store) is drawn in
[workflows.md "Render, split by colour, 3MF"](../architecture/workflows.md#render-split-by-colour-3mf).
The preview GLB is built from the open split meshes; the 3MF from the closed per-colour
solids. **Send** uploads the output's 3MF into the print library as the `send` operation;
printing is the print dialog's job.

**Download 3MF** streams the saved file, byte for byte (`backend/scadbuddy/bambuddy/download.py`).
**Download for printer** (#10164) builds a Bambu Studio project from it at each request.
The export (`printer` or `printer_id` names the printer; else the printer in Settings,
else the first printer a run reaches over the LAN) plans a print of every plate with the
choices the print dialog opens on, through the run's own planner (`bambuddy/preview.py`
`planned_for_printer` with `all_plates`, #10171):

- The layout is the send's (`bambuddy/send.py` `_laid_out_for`, through
  `bambuddy/printer_export.py` `ExportSource`): plate size, nozzles, reachable area, plate
  type and prime tower, and the parts repaired first when the model remembers "Repair
  the mesh" (`render/repair.py` `repair_3mf`, #10166). The copy stays in memory and goes
  into no library.
- Each slot takes the model's remembered spool while its colour still fits, else the
  colour match (`bambuddy/filaments.py` `seed_plan`), over each slot that any plate
  prints (`bambuddy/choices.py` `all_plates`). `printer_export.py` `project_plan` joins
  the plates' plans into one: each filament of the file takes the preset, colour and
  filament settings of a plate that prints it. A printed slot with no spool is the
  print's own 422 ("Plate N: Slot N has no spool chosen.").
- A file that lists more filaments than `slicing/project.py` `MAX_PROJECT_FILAMENTS`
  (Bambu Studio's `MAX_PHYSICAL_FILAMENT_COUNT`, `src/libslic3r/Model.hpp`, v02.09.02.62)
  is refused with a 422 before any plan: the count sizes each per-filament list of the
  project, and a 3MF is uploaded content.
- `slicing/project.py` `project_config` refuses presets that are not one per filament of
  the file (`ProjectFilamentsError`, a 409). Bambu Studio refuses such a config
  (`filament_variant_lengths_valid`, PrintConfig.cpp, v02.09.02.62) and loads the
  geometry only: every plate's pieces on one plate, in one colour. Measured 2026-12-10
  with the CLI of 02.09.02.62: a ten-plate export with one filament's presets ended with
  return code -6, "can not find suitable filament_extruder_variant or
  filament_self_index"; the export of the same kind of file after #10171 sliced every
  plate (`backend/tests/api/test_printer_export.py`
  `test_bambu_studio_slices_every_plate_of_an_export`, which runs only where
  `SCADBUDDY_TEST_BAMBU_STUDIO` names the CLI).
- The presets are the files a native slice loads (`slicing/presets.py` `build_presets`),
  with the model's remembered `process_overrides` and the filament presets' process
  values, whatever `slicer_backend` says. `slicing/project.py` `project_config` joins them
  into `Metadata/project_settings.config` as Bambu Studio joins its presets when it saves
  a project, and lists each override in `different_settings_to_system` when the process
  preset is one of the image's system presets (one of ScadBuddy's own lists none, and
  Bambu Studio loads it as a preset of the project).
- Each value is written in the form Bambu Studio writes for the option's type (#10229,
  `slicing/project.py` `studio_value`): a percent with its sign, a point with a comma,
  an option of one value as one value. The types are `slicing/option_types.py`,
  generated from `PrintConfig.cpp` at the pinned tag by
  `backend/scripts/generate_option_types.py`. BBL's own preset files state a few values
  in the other form (`best_object_pos` "0.3x0.5", `monotonic_travel_into_wall` "45.0",
  `enable_long_retraction_when_cut` as a list). A slice loads those files as they are,
  and Bambu Studio reads both forms (`studio_value` names the readers), so only the
  download changes.
- The download states the printer's own nozzles and AMS units (#10229,
  `bambuddy/machine_state.py` `machine_state`, which names the Bambu Studio source for
  each key): `extruder_nozzle_count`, `extruder_nozzle_slot`, `extruder_nozzle_diameter`,
  `extruder_nozzle_volume_type`, `extruder_nozzle_stats`, `extruder_nozzle_stats_new`,
  `multi_nozzle_diameter_mode`, `extruder_ams_count` and `has_filament_switcher`, from
  the status the plan read and the printer preset's `extruder_max_nozzle_count` and
  `physical_extruder_map`. The file a print slices keeps the nozzle stats that steer
  the slicer's grouping (`bambuddy/nozzle_plan.py`), which
  `test_the_file_a_print_slices_keeps_its_own_nozzle_stats` checks. With no readable
  status the download keeps what the file a print slices states.
- An author's project may list the nozzles of the author's printer (`extruder_nozzle_count`, `extruder_nozzle_volume_type`, `extruder_nozzle_diameter` and `extruder_nozzle_slot`) and place its filaments on them by hand (a plate's
  `filament_map_mode` "Manual" or "Nozzle Manual"). Where a print states its own nozzles,
  both are taken out (#11735, `render/bambu3mf.py` `_state_nozzles`,
  `_without_manual_maps`): Bambu Studio reads that list over `extruder_nozzle_stats`
  (`per_slot_nozzle_options_consistent`, `src/BambuStudio.cpp`, v02.09.02.65), and a
  High Flow print of a project that lists Standard nozzles ended in "Nozzle assignment
  error: invalid per-filament nozzle map". The filaments then go to the sides the print
  dialog shows, or to the slicer's own grouping where the print pins none.
- Each plate that states no filament map states the project's `filament_map_mode`,
  `filament_map` and `filament_volume_map` (`render/bambu3mf.py` `state_plate_maps`), as
  a project that Bambu Studio saved does, unless the project's mode is "Manual" or
  "Nozzle Manual": Bambu Studio's CLI ends with a segmentation fault on a plate that
  states a manual mode and is sliced by its number (the function's docstring has the
  measurement), and Bambu Studio's window takes the project's map for a plate that
  states none (`PartPlate::get_real_filament_maps`, `src/slic3r/GUI/PartPlate.cpp`,
  v02.09.02.62). No `identify_id` is written: Bambu Studio keeps it only as the id it
  writes back for an instance (`IDENTIFYID_ATTR`, `src/libslic3r/Format/bbs_3mf.cpp`).

A refusal is the print's own (a slot with no spool, a layout that does not fit: 422).
A `printer` that is not a UUID is a 422 that names the parameter, and one the registry
has no row for is a 404, both before anything is planned (`api/printing.py`
`_registry_id`, `_require_printer`, #10193). A `printer_id` Bambuddy does not have is
Bambuddy's 404, which names the printer.

The export has two routes (`api/printing.py`), which make the same file
(`export_for_printer`):

- `POST /api/v1/print/outputs/{output_id}/printer-export` (#10194) makes it as the
  operation `printer_export` (`printer_export/operations.py`, on the `library` queue). The
  route answers 202 once the operation's check has passed and its record is written
  (`answers_running`), and the caller follows `GET /operations/{id}`. The check makes the
  refusals that read no 3MF (`refuse_printer_export`); any other refusal is the
  operation's `error`. The result names the file: `name`, `size`, `sha256` and `url`,
  which is `GET /api/v1/print/outputs/{output_id}/printer-exports/{sha256}/printer.3mf`.
  The finished file is kept by `printer_export/files.py` `ExportFiles`: on a remote store
  a blob that nothing holds, which the content sweep removes after its grace; on the
  local store a file under the data volume's cache, removed after `LOCAL_MAX_AGE`. The
  read route answers a file only for the output it was made for. The same
  `Idempotency-Key` and body never make the file a second time.
- `GET /api/v1/print/outputs/{output_id}/printer.3mf` makes it in one request, which
  stays open until the file is made, and keeps nothing.

The page and the agent use the operation. The page (`frontend/src/lib/outputDownload.ts`
`fileAddress`, `api.startPrinterExport`) starts it, follows it with `command()`, then
reads the file; while the server makes the file, the buttons show one line with the time
it has taken (`components/OutputDownloads.tsx`). The agent's `download_3mf` with
`for_printer` follows it for `agent/src/tools/command.ts` `COMMAND_FOLLOW_MS`, then
hands back the running operation; the model follows it with `get_operation` and reads
the file with `export_sha256`.

Measured on 2026-12-10 (WSL2, the routes called through a test client with the app's
in-process worker, the store moto's S3, the test model's one-part output): the held GET
took 1.5 s and 1.9 s; the POST answered 202 in 0.1 s, the operation succeeded 1.7 s
after the start, each read of it took at most 0.03 s, and the file's read took less than
0.1 s. On prod the held GET of a 3MF of 741,040 triangles took 62 s to 83 s with the
repair off and 222 s with the repair on (#10194). That file is not measured here: the
test's profile tree lacks the filament preset its plan names.
Without Bambu Studio's profiles in the image the route answers 503. With no Bambuddy the
route works for a printer linked over the LAN. Measured 2026-12-09 and 2026-12-10: the
Bambu Studio 02.09.02.62 CLI sliced a file from this route, made with that version's
own profile tree, with no `--load-settings` and no preset file (exit 0, the packaged
preset names kept). The file was not opened in the Bambu Studio GUI.

## Code

- UI: `frontend/src/components/ActionBar.tsx` `ActionBar` (Generate `generateButtons`, the
  downloads `downloadButtons`, Send `sendButton`, Print `printButton`),
  `frontend/src/components/Preview.tsx:192` (three.js), `frontend/src/components/SendDialog.tsx:33`.
- The two downloads in the UI (#10192): `frontend/src/lib/outputDownload.ts` lists them
  (`OUTPUT_DOWNLOADS`) and is the one module that asks for either file (`downloadOutput`,
  through `lib/embed.ts` `downloadBlob`; `loadOutputFile` is the read of the file itself).
  `frontend/src/components/OutputDownloads.tsx` draws the whole list, so a place that
  offers one download offers the other: the action bar (`ActionBar.tsx`, which holds the
  state in `useOutputDownloads`, because its More menu unmounts the buttons), a History
  row (`pages/HistoryPage.tsx`) and the row after an arrange (`components/ArrangedNext.tsx`,
  on the History page and the Library page).
  `lib/outputDownload.test.ts` ("one place downloads an output") fails when another
  module names either route. `frontend/src/lib/savedOutput.ts` `savedOutputOf` finds the
  saved output of the values on screen, which the Customize page offers with no Generate.
- Download for printer: `backend/scadbuddy/api/printing.py` `start_printer_export`,
  `download_printer_export` and `download_for_printer`, `backend/scadbuddy/printer_export/`,
  `backend/scadbuddy/bambuddy/printer_export.py`, `backend/scadbuddy/slicing/project.py`;
  `backend/scadbuddy/bambuddy/machine_state.py`;
  the agent's `download_3mf` with `for_printer` (`agent/src/tools/outputs.ts`). Tests:
  `backend/tests/api/test_printer_export.py`, `backend/tests/slicing/test_project.py`,
  `backend/tests/bambuddy/test_machine_state.py`.
- Routes: `POST /api/v1/models/{slug}/render` (`backend/scadbuddy/api/jobs.py:401`),
  `GET /api/v1/jobs/{id}`, `backend/scadbuddy/api/outputs.py:141`.
- Render: `backend/scadbuddy/render/runner.py:653`, `backend/scadbuddy/render/split.py:172`,
  `backend/scadbuddy/render/solids.py:92`, `backend/scadbuddy/render/jobs.py`,
  `backend/scadbuddy/render/bambu3mf.py:862`, `backend/scadbuddy/render/glb.py`,
  `backend/scadbuddy/render/thumbnail.py`.
- Workflows: `backend/scadbuddy/workflows/pipelines.py:386` (`RenderPiece`), `:524`
  (`TemplatePipeline`).

## Data

- Tables: `render_jobs`, `blob_refs`, `piece_geometry`, `outputs` (each output's record,
  #7255; it also lists them, #7257), `output_files` and `output_derived` (#7256),
  and `output_claims` (#7257). #7257's second release dropped `output_index` and
  `output_hold_slugs`; #7887 dropped `output_copy_runs`, `output_byte_runs` and
  `output_cutover`.
- Blob keys: a piece's key (64-hex), `output-<job>-<i>`; a saved output's bytes,
  `output-<id>-<role>` and `output-<id>-file-<hash>`, kind `output` (#7256; the only copy
  since #7257's second release, which reads no file under `data/outputs/`; on `local` the
  blobs are under `data/output-blobs/`)
  ([data.md](../architecture/data.md#keys-and-content-addressing)).

## Tests

- Backend: `backend/tests/test_split.py`, `test_solids.py`, `test_bambu3mf.py`,
  `test_glb.py`, `test_thumbnail.py`, `test_workflows.py`, `backend/tests/api/test_jobs.py`,
  `backend/tests/api/test_real_render.py` (needs openscad).
- e2e: `frontend/e2e/customize.spec.ts`, `preview-overlays.spec.ts`, `phone-preview.spec.ts`,
  `downloads.spec.ts`, `real-backend.spec.ts`.
- Bundled models: `models/*/verify.sh`.

## Limits and known issues

- A Rust tool for thumbnails and the split is
  [#3824](https://github.com/eh-homelab/ScadBuddy/issues/3824).
- A template plate with no `echo(objects = N)` is written as the objects
  `backend/scadbuddy/render/split.py` `group_shells` finds: connected shells, joined
  when their outlines on the bed are closer than `GAP_MM` (`workflows/packing.py`)
  ([#6245](https://github.com/eh-homelab/ScadBuddy/issues/6245)). A plate with a painted
  or negative part stays one object, or one past `render/split.py` `group_shells`' caps
  or past the default read budget's object count (`render/jobs.py` `template_objects`),
  and a template's placed copy in an Arrange layout is one object.
