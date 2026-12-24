# Temporal workflows

Every long or retried piece of work runs on Temporal: renders, slices, prints, library
writes, flows, assistant sessions. This page lists the task queues, who serves each, the
workflows and activities on it, and the hot paths as sequence diagrams. The design
history is in the
[template-pipelines spec](../superpowers/specs/2026-09-27-template-pipelines-design.md)
and the [durable printing, agents and flows spec](../superpowers/specs/2026-10-01-durable-printing-agents-flows-design.md);
the operator's notes per worker are in [`README.md` "Deploying"](../../README.md#deploying).

Paths under `backend/scadbuddy/` are shortened to `scadbuddy/`. Line numbers are for
`main` at `67d7ff6` (2026-11-21).

## Task queues

Queue names are settings (`scadbuddy/core/config.py:40`, `scadbuddy/core/settings.py:621-646`).

| Queue | Served by | Workflows |
|---|---|---|
| `render` | render worker, `python -m scadbuddy.worker` (`scadbuddy/worker.py:1075`) | `RenderPiece`, `RenderPreview`, `TemplatePipeline`, `MigrateInputs` (`scadbuddy/workflows/client.py:143`) |
| `bambuddy` | print worker, `--queue bambuddy` (`scadbuddy/worker.py:1511`) | `PrintRun`, `PrintLanSequence`, `Operation` (bambuddy kinds), `FollowPrint`, `PrinterWatch`, `LanAutoImport`, `FilamentBbSync`, `FilamentBbPull`, `SensorNotifyPass`, `LanCommand` (a printer's K-profile and AMS commands over its LAN link, #7276; started and awaited by the API, `scadbuddy/workflows/lan_command.py`) (`scadbuddy/workflows/client.py:202-224`) |
| `<render queue>-mesh-repair` | render worker, beside the render queue and outside its deployment version (`scadbuddy/worker.py` `_poll`, `scadbuddy/workflows/mesh_repair.py` `mesh_repair_worker`) | no workflow: the activity `mesh_repair` (#10190), started by the API as a Standalone Activity, one run per file's sha256 and `REPAIR_VERSION` (`scadbuddy/slicing/mesh_repair.py` `MeshRepairs`); and the activity `mesh_check` (#10216, `scadbuddy/workflows/mesh_check.py`), started the same way after an output is saved, one run per file's sha256 and `ANALYSIS_VERSION` (`scadbuddy/render_checks/checks.py` `RenderChecks`) |
| `bambuddy-follow` | print worker | activities only: `follow_print`, `printer_watch` (`scadbuddy/workflows/client.py:229-250`) |
| `library` | the API process (`scadbuddy/main.py:1899-1989`) | `Housekeeping`, `PreviewBackfill`, `Operation` (library kinds), `FlowTriggerFire`, `StoreMigration`, `LibraryCopy`, `SliceWorkflow`, `SpoolRefresh`, `StagedFile`, `PrepareListing`, `AttemptMedia` (`scadbuddy/main.py:1832-1842`), `FulfilOrderItem`, `RecostLot`, `MergePrinter` (the stock workflows, #6949 K1, `scadbuddy/workflows/order_stock.py`); also the activities `filament_preset_copy`, `filament_preset_edit`, `filament_preset_mirror_again` (#7204), `filament_preset_restore` (#9989) and `filament_preset_delete` (#10123) (`scadbuddy/filament/preset_writes.py`), `filament_preset_fork`, `filament_preset_pull`, `filament_preset_detach` and `filament_preset_rebase` (#9990, `scadbuddy/filament/preset_fork_writes.py`) `filament_resolve_unknown_tray` (#7143, `scadbuddy/filament/unknown_resolve.py`) `plate_document_make` (#6275, `scadbuddy/library/plate_documents.py`), and `plate_edit_save` and `plate_edit_check` (#6276, `scadbuddy/library/plate_edits.py`), each the one step of a run of core's `LibraryRun`; and `print_batch_plan`, `print_batch_queue_file` and `print_batch_finish`, the steps of core's `PrintBatch` (#9479, `scadbuddy/api/print_batch_activities.py`) |
| `filament-presets` | scadbuddy-core, the Go worker, when `SCADBUDDY_TEMPORAL_ADDRESS` is set and `SCADBUDDY_CORE_AREAS` names `filament-presets`, `unknown-trays` or `plate-documents` (`tools/go/core/main.go`; queue `SCADBUDDY_TEMPORAL_TASK_QUEUE_FILAMENT_PRESETS`) | `LibraryRun` (#7204, #8489, `tools/go/core/internal/libraryrun`; `FilamentPresetWrite` until #8489): one run per preset write, unknown-tray resolve, plate document made (#6275), or plate edit saved or checked (#6276), started by core's routes; its one activity runs on `library`, one attempt, and the run closes when the route stops waiting. `PrintBatch` (#9479, `tools/go/core/internal/printbatch`): a batch print's Queue all, `print-batch-<batch id>`, started by the API's `POST /print/batches/{id}/queue` (a start while one runs joins it); its plan, each file's step (a library run started as the single print starts one) and its finish run on `library` |
| `inventory` | scadbuddy-core, the Go worker (`tools/go/core/internal/inventory/activities`) | no workflow of its own: the activities `inventory.<Name>` (`activities/register.go` `Register`), started by the API as standalone activities (id `inventory.<Name>:<scoped key>`) and run as workflow steps of the stock workflows (activity id = the key, `scadbuddy/workflows/order_stock.py`) (#6949 K1) |
| `devices` | scadbuddy-core, the Go worker, when `SCADBUDDY_TEMPORAL_ADDRESS` is set and `SCADBUDDY_CORE_AREAS` names `devices` (`tools/go/core/main.go`; queue `SCADBUDDY_TEMPORAL_TASK_QUEUE_DEVICES`) | `DeviceRetention` (#8251, `tools/go/core/internal/devices/retention.go`): one run per tick of the Schedule `scadbuddy-device-retention-<queue>`, every hour, overlap `SKIP`; its one activity `devices.sweep_retention` deletes the device calls past `SCADBUDDY_DEVICE_CALL_RETENTION`, their reads and their `device_call` holds |
| `fleet` | scadbuddy-core, the Go worker, when `SCADBUDDY_TEMPORAL_ADDRESS` is set and `SCADBUDDY_CORE_AREAS` names `fleet-logins` or `fleet` (`tools/go/core/main.go`; queue `SCADBUDDY_TEMPORAL_TASK_QUEUE_FLEET`) | `FleetTextExpiry` (#9527, `tools/go/core/internal/fleet/text_expiry.go`): one run per tick of the Schedule `scadbuddy-fleet-text-expiry-<queue>`, every 5 minutes, overlap `SKIP`; its one activity `fleet.clear_expired_texts` clears the text of every tmux send that expired unclaimed. `FleetContinue` (#9633, `continue_target.go`): id `fleet-continue-<target>`, conflict policy `FAIL`, started by core's continue route; its one activity `fleet.continue_target` tells the target's live sessions in one batched write, then the run sleeps until a minute after its start (the once-a-minute limit), or ends at once when it told no one |
| `event-rules` | scadbuddy-core, the Go worker, when `SCADBUDDY_TEMPORAL_ADDRESS` is set and `SCADBUDDY_CORE_AREAS` names `unknown-trays` (`tools/go/core/main.go`; queue `SCADBUDDY_TEMPORAL_TASK_QUEUE_EVENT_RULES`) | `event_rules.window` (#11553, `tools/go/core/internal/eventrules`): one run per event rule, `event-window-<rule>`, started and fed by the subscriber `event_rules` with Signal-With-Start; it holds the events of the rule's window, runs the activity `event_rules.match` after each signal, and ends when no event came for a window's length |
| `projects` | projects worker, `--queue projects` (`scadbuddy/worker.py:1597`) | `ProjectWorkflow` (flow runs), `Operation` (flow kinds) (`scadbuddy/workflows/projects_worker.py:81-110`) |
| `slicer` | the Rust slicer (`workers/rust/bins/scadbuddy-slicer/src/main.rs:103-107`) | activity `slice_plate` only (`workers/rust/crates/sb-slicer/src/activity.rs:22-23`) |
| `profile-fetch` | profile-fetch worker, `python -m scadbuddy.profile_fetch` (`scadbuddy/profile_fetch/worker.py` `temporal_workers`) | `ProfileFetch`, started by the API per run (`scadbuddy/profile_fetch/workflow.py:126`); `TdfpSearch` and `TdfpCreate`, started by the API per 3DFP search or add and awaited (#7025, `scadbuddy/filament/tdfp.py`) |
| `profile-fetch-search` | the same process, a second worker (`scadbuddy/profile_fetch/worker.py` `temporal_workers`) | no workflow: a `TdfpSearch`'s activity only, so a search never waits for a preset fetch's export (#7062, `workflow.search_queue`) |
| `customer-files` | intake worker, `python -m scadbuddy.intake_worker` (`scadbuddy/intake_worker/worker.py:96`) | `CustomerFileCheck` (`scadbuddy/intake_worker/workflow.py:40`) |
| `agent-sessions`, `agent-tools` and per-replica `.<identity>` queues | the agent ([agent.md](agent.md#temporal)) | `AgentSession`, `ToolCall`, `BridgeCall`, `AgentOperation`, `BackgroundTask` |

In development (`SCADBUDDY_TEMPORAL_WORKER_INPROCESS`), the API also serves `render`,
`bambuddy` and `projects` itself (`scadbuddy/main.py:1641-1643`, `:1811-1813`;
`scadbuddy/flows/component.py:120`). The real-stack e2e runs that way
(`e2e-stack/compose.yaml:83-95`).

Versioned deployments: `scadbuddy-library`, `scadbuddy-render`, `scadbuddy-projects`
(`scadbuddy/workflows/client.py:63-68`), `scadbuddy-print` for the print worker given a
build id (`scadbuddy/workflows/client.py:256-265`, `scadbuddy/worker.py:1543-1567`) and the
agent's `scadbuddy-agent`. Unversioned: the API's in-process print worker in development
(`scadbuddy/main.py:1703-1791`), the slicer
(`workers/rust/bins/scadbuddy-slicer/src/lib.rs:1-2`) and core's `inventory`,
`filament-presets`, `event-rules` and `devices` workers (`tools/go/core/main.go`). A `LibraryRun` run is not
versioned either, so the activity task it puts on the versioned `library` queue carries no
version (`tools/go/core/README.md`, "The preset writes").

## Operations: one shape for writes

Most writes that take more than a request (send, library copy, MakerWorld import, mesh
edits, order quotes and prints, flow answers) are operation kinds run by
`OperationWorkflow` (`scadbuddy/workflows/operation.py:136`, `:300`): `op_insert`, then
`op.<kind>.check`, then `op.<kind>.run`, then `op_finish`
(`scadbuddy/workflows/operation_activities.py:65-183`). The API starts them with
update-with-start and answers 202 with an operation id the browser follows at
`GET /api/v1/operations/{id}` (`scadbuddy/api/operations.py:327`;
`scadbuddy/workflows/commands.py:338-375`). The kinds live beside their features, for
example `scadbuddy/makerworld/operations.py:33`, `scadbuddy/meshmodel/operations.py:405-407`,
`scadbuddy/orders/operations.py:1140-1214`.

## Render, split by colour, 3MF

The OpenSCAD facts this rests on (Manifold, per-triangle materials, the `color` wrapper,
the `project_settings.config` keys) are in the root
[`CLAUDE.md` "Verified OpenSCAD facts"](../../CLAUDE.md#verified-openscad-facts-do-not-re-derive-re-measure-if-the-base-image-moves);
they are not repeated here.

```mermaid
sequenceDiagram
    participant UI as Browser
    participant API
    participant T as Temporal
    participant R as Render worker
    participant OS as openscad
    participant S as Blob store
    UI->>API: POST /api/v1/models/{slug}/render
    API->>T: update-with-start TemplatePipeline render-<render_key>
    T->>R: render_accept (row via CRUD), load_pipeline
    R->>T: child RenderPiece piece-<key> (or join it)
    T->>R: cached_piece, prepare (snapshot, fonts, schema)
    R->>OS: render_main: --backend=Manifold -o render.3mf
    R->>R: split_by_material → preview.glb (open meshes)
    R->>OS: render_solids: one wrapper render per colour
    R->>R: finish_piece: covers, write_plates_3mf → model.3mf
    R->>S: piece files, piece.json
    T->>R: pack, write_output (output-<job>-<i>)
    R->>API: project(state=done) via CRUD
    API-->>UI: job done (realtime /api/v1/ws)
```

1. `POST /api/v1/models/{slug}/render` (`scadbuddy/api/jobs.py:401`) resolves the
   revision and inputs and calls `RenderService._submit` (`scadbuddy/render/submit.py:307`).
2. `_submit` computes the render key (`scadbuddy/render/job_models.py:261`), reuses a
   finished job when one matches (`scadbuddy/render/submit.py:362-372`), and otherwise
   does update-with-start of `TemplatePipeline` with id `render-<render_key>`
   (`scadbuddy/render/submit.py:539-552`).
3. `TemplatePipeline` (`scadbuddy/workflows/pipelines.py:524`) inserts the job row with the
   local activity `render_accept` (`:790-796`) and loads the template's pipeline or the
   built-in default (`scadbuddy/library/pipelines.py:16-20`). The pipeline calls
   `ctx.render`, which starts or joins a child `RenderPiece` with id `piece-<key>`
   (`scadbuddy/workflows/pipelines.py:1092-1164`).
4. `RenderPiece` (`scadbuddy/workflows/pipelines.py:386`) runs `cached_piece`, `prepare`,
   optionally `reuse_geometry`, then:
   - `render_main`: openscad with `--backend=Manifold` (`scadbuddy/render/runner.py:653`);
   - `render_solids`: `split_by_material` (`scadbuddy/render/split.py:172`) gives the
     open per-colour meshes for the preview GLB; `solid_parts` renders one closed solid per
     colour through the `color` wrapper (`scadbuddy/render/solids.py` `WRAPPER_PRELUDE`, `wrapper_source`); a
     colour whose wrapper render fails gets the whole model less the other colours'
     solids (`solids.py` `whole_less_others`, #10745), and keeps the split mesh only when
     that cannot be made or the model is past `WHOLE_LESS_OTHERS_MAX_TRIANGLES` (#10747);
   - `finish_piece`: plate covers in numpy, then `write_plates_3mf`
     (`scadbuddy/render/bambu3mf.py:862`), which writes one assembly object per declared
     object (or, with none declared, per group of shells that `render/jobs.py`
     `template_objects` finds, #6245) with a component per colour, `model_settings.config` and
     `project_settings.config` (`scadbuddy/render/bambu3mf.py:586-642`).
5. Back in the pipeline, `pack` lays parts out on plates (`scadbuddy/workflows/arrange.py:223`)
   and `write_output` writes the output under `output-<job>-<i>`
   (`scadbuddy/workflows/outputs.py:44-45`).

A template's own `pipeline/pipeline.py` runs inside the workflow sandbox; its
`activities.py` runs in a child process with an allowlisted environment
(`scadbuddy/workflows/template_process.py:106-130`). **Arrange** is the same
`TemplatePipeline` with `kind == "arrange"` (`scadbuddy/workflows/pipelines.py:858-860`,
`:1010`). The default model preview is `RenderPreview`, id `preview-<slug>`
(`scadbuddy/render/submit.py:745-791`).

## Slice

The slicer is chosen by the stored setting `slicer_backend`: `native` (ScadBuddy's own
Rust worker running the Bambu Studio CLI) or Bambuddy's slicer. `process_overrides` from
the print dialog are merged into the plan with the profile values, the template's
`print_settings` and the shorthands (supports, prime tower)
(`scadbuddy/bambuddy/print_run.py:493-495`, `:3926-3938`); the rule against per-key fields
is in the root [`CLAUDE.md` "PR conventions"](../../CLAUDE.md#pr-conventions).

```mermaid
sequenceDiagram
    participant P as PrintRun (print worker)
    participant L as library worker (API)
    participant SW as SliceWorkflow
    participant SL as Rust slicer
    participant API as API blob routes / S3
    P->>L: slice_run (library queue)
    L->>SW: start or join slice-<file>-<digest>
    SW->>L: slice_prepare: copy, build_presets (+process_overrides), transfer URLs
    SW->>SL: slice_plate (slicer queue)
    SL->>API: GET inputs (presigned or /internal/blobs)
    SL->>SL: bambu-studio --slice N --export-3mf
    SL->>API: PUT sliced 3MF (presigned staging object on s3, else /internal/blobs pending-)
    SW->>L: slice_record (native_slices, hold blob)
    P->>L: print_sliced_upload (.plateN.gcode.3mf into the library)
```

- `slice_run` (`scadbuddy/workflows/slicing_activities.py:385`) starts or joins
  `SliceWorkflow` (`scadbuddy/workflows/slicing.py:182`) with id `slice-<file>-<digest>`
  (`scadbuddy/slicing/store.py:63`).
- `slice_prepare` reuses an earlier slice of the same bytes and presets, or builds presets
  with the overrides applied (`scadbuddy/slicing/presets.py:324`, `:345-351`) and mints
  transfer URLs (`scadbuddy/slicing/transfer.py:52-57`).
- `slice_plate` runs on the `slicer` queue with a 30-minute timeout and 4 attempts
  (`scadbuddy/workflows/slicing.py:60-67`, `:253-262`). The Rust side is in
  [`workers/rust/CLAUDE.md`](../../workers/rust/CLAUDE.md); it holds no credentials and
  reaches bytes only through the URLs in its input
  (`workers/rust/crates/sb-transfer/src/lib.rs:1-4`).
- On Bambuddy's slicer instead, `print_slice_start` and `print_slice_wait` call
  Bambuddy's slice API (`scadbuddy/workflows/print_activities.py:501`, `:537`).

## Print to the H2C

```mermaid
sequenceDiagram
    participant UI as Browser
    participant API
    participant PW as Print worker
    participant L as library worker (API)
    participant BB as Bambuddy
    participant PR as Printer (LAN)
    UI->>API: POST /print/outputs/{id}/run
    API->>PW: update-with-start PrintRun print-<key> (accepted)
    PW->>PW: print_check (route: native or Bambuddy)
    PW->>API: print_insert, print_plan (CRUD)
    PW->>L: slice (see above)
    alt Bambuddy path
        PW->>BB: POST /queue/ (filament overrides, rack choice)
        BB->>PR: start
    else native LAN path
        PW->>API: access code (CRUD), transfer URL
        PW->>PR: lan_upload (FTPS 990)
        PW->>PR: lan_print: project_file with ams_mapping, nozzle_mapping (MQTT 8883)
        PR-->>PW: state PREPARE/RUNNING within 30 s
    end
    PW->>API: print_record, print_succeed
    PW->>PW: FollowPrint (poll Bambuddy queue or printer_reports)
    PR-->>PW: PrinterWatch keeps MQTT open, writes printer_reports
```

1. `POST /api/v1/print/outputs/{id}/run` or `/print/library/{file_id}/run`
   (`scadbuddy/api/printing.py:1002`, `scadbuddy/api/library_print.py:1354`) calls
   `accept_run` (`scadbuddy/api/printing.py:1085`), which does update-with-start of
   `PrintRun` with id `print-<key>` and waits for the `accepted` update
   (`scadbuddy/api/printing.py:1163-1178`).
2. `print_check` picks the route (`scadbuddy/workflows/print_activities.py:288`):
   `hot_path_native` (`scadbuddy/printers/hot_path.py:32`) is true when the slicer and
   library are native, the store is not local, and the printer has a LAN link with a
   fresh report (`scadbuddy/bambuddy/print_run.py:2607-2618`).
3. `print_insert` and `print_plan` record the run and plan plates, spools and presets
   (`scadbuddy/workflows/print_activities.py:418`, `:439`; `scadbuddy/bambuddy/print_run.py:3646`).
4. Each plate is sliced (above), or used as is when it is already sliced
   (`scadbuddy/workflows/printing.py:855-857`).
5. Hand-off:
   - **Bambuddy:** `print_enqueue` → `queue_plate` → `POST /queue/`
     (`scadbuddy/bambuddy/print_run.py:3569`, `scadbuddy/bambuddy/dispatch.py:304-337`).
   - **Native LAN:** `lan_upload` streams the sliced file over FTPS and `lan_print` sends
     `project_file` over MQTT with `ams_mapping` from the plan's trays and the rack's
     `nozzle_mapping`, then waits up to 30 s for the printer to start
     (`scadbuddy/printers/print_activities.py:259`, `:302`, `:537-583`;
     `scadbuddy/printers/lan.py:174`).
   - **Bambuddy virtual printer (#9494):** `lan_hand_over` uploads each plate copy to
     the virtual printer and sends its `project_file`. The run succeeds there. For a
     `queue` virtual printer the run then starts `PrintLanSequence` with the copies
     (`LanSequenceInput.handed`, #9500): `lan_handed_start` waits for the target's
     report to name each copy, books its spool use, and the sequence records it as a
     LAN start (`scadbuddy/workflows/printing.py` `LanSequenceWorkflow._follow_handed`).
     The copies not started yet are `PrintRunResult.handed_waiting` (#9834).
6. `FollowPrint` (`scadbuddy/workflows/follow.py:70`) follows progress; `PrinterWatch`
   (`scadbuddy/workflows/printer_watch.py:79`) holds each printer's MQTT connection and
   writes `printer_reports`. More copies or plates on the LAN go to `PrintLanSequence`
   (`scadbuddy/workflows/printing.py:1157`), which can wait for a `plate_cleared` signal
   (`scadbuddy/api/printing.py:1435-1460`).

The H2C's plate and tray details are in the repo skills
`.claude/skills/h2c-print-from-scadbuddy` and `.claude/skills/h2c-plate-layout`; what a run
did is read from its history with `.claude/skills/scadbuddy-run-forensics`.

## Orders

```mermaid
sequenceDiagram
    participant UI as Back office / storefront edge
    participant API
    participant L as library worker (API)
    participant PW as Print worker
    participant Pay as Payment provider
    UI->>API: create order, add item
    UI->>API: POST /orders/{id}/items/{item}/quote
    API->>L: Operation order_item_quote
    L->>L: render if needed, slice plates, price (pricing.price)
    L->>API: record_slice_quote
    UI->>API: accept quote, accept order
    API->>Pay: open payment request
    Pay->>API: POST /payments/webhooks/{provider} (signed)
    UI->>API: POST /orders/{id}/items/{item}/print
    API->>L: Operation order_item_print
    L->>PW: PrintRun (bambuddy queue)
    PW-->>API: print.run / print.outcome events → follow_print
    UI->>API: fulfil, ship (mail queued)
```

The steps and their code are in [features/orders-and-quotes.md](../features/orders-and-quotes.md).
The order operation kinds are `order_item_quote`, `order_item_render`,
`order_item_print`, `order_attachment_add` and `order_attempt_copy`
(`scadbuddy/orders/operations.py:1140-1214`), all on `library`.
An attempt that names a Bambuddy archive imports the archive's latest finish photo and its
timelapse through `AttemptMedia` (`scadbuddy/workflows/attempt_media.py`, `library`, one run
per attempt, id `attempt-media:<fulfilment id>`, #7233). A hand attempt, a heard
`print.outcome`, a read of the attempt's archives and the housekeeping sweep
`housekeeping_import_attempt_media` (#7234, one step, no retries) start it; its one activity,
`attempt_media_step`, runs `orders/archives.py` `mirror_attempt`. A start with retries
(the hand attempt's and the outcome's) is a signal-with-start of `with_retries`, so a
one-step run that it joins steps again at +2 and +15 min. A medium refused as too large is
kept in `order_attempt_media_refusals`, and no step, read or sweep downloads it again while
the upload limit is no higher. The housekeeping sweep `housekeeping_import_attempt_media`
(on the prune Schedule, #7234) starts one step for each attempt of the last 14 days that
still lacks a medium and was not checked in the last hour, at most `SWEEP_BATCH` (40) a
pass, least lately checked first (#7453). It leaves out a medium that the last step found an
archive past `FRESH` (an hour after it completed) not offering, which the step records in
`order_attempt_media_not_offered` (#7453). The copy route
(`order_attempt_copy`) stays, for a chosen finish photo and as the fallback.

## Flows

A flow is a user's script run as `ProjectWorkflow` (`scadbuddy/workflows/project.py:126`)
on `projects`, id `flow-<run_id>` (`scadbuddy/flows/launch.py:54-94`). Its host functions
(`scadbuddy/workflows/flow_tools.py:1426-1444`) call the API's own routes through the
`flow_route_send` activity (`scadbuddy/workflows/flow_routes.py:192`): render, save
output, queue a print, arrange. `tool(...)` and `agent_session(...)` go to the agent's
`agent-tools` queue. Triggers start `FlowTriggerFire` (`scadbuddy/workflows/flow_triggers.py:55`)
from a Temporal Schedule or a bus event (`scadbuddy/flow_triggers/events.py:166-196`).

A script's question to a person is a harness callback tool. `prompt`, and since #8062
`wait_for_human` (`HUMAN_PROMPT_PATCH`), wait on `task_answer` (`flow_tools.py`), with no
default limit; a `wait_for_human` from before replays on `human_answer_open` or
`human_answer`. Such a question also has a row in `tasks`, which the activities `flow_task_open`,
`flow_task_answered` and `flow_task_close` write through the API
(`scadbuddy/workflows/flow_activities.py` `FlowTaskActivities`). The answers are the
operation kinds `flow_answer` and `task_answer` on `projects`, and `flow_agent_answer` for an
assistant that the setting `flow_answerers` or the run's grant admits (#7471;
`scadbuddy/flows/operations.py` `flow_kinds`). A grant-admitted answer is recorded only
while the grant chain is in force (`FlowStore.record_decision`, 409 `grant_lapsed` over the
CRUD route).
A prompt's scan fields that name `expects` also put `kind:<kind>` and `code:<CODE>` entries in
the task's `expects` column (`scadbuddy/tasks/widgets.py` `expects_entries`), which
`GET /tasks?code=` reads, and the task keeps its `assignee`. A change of what `prompt` or
`wait_for_human` checks or opens is a Temporal patch, because a refusal there schedules
nothing and a replayed run must refuse as it did. `HUMAN_PROMPT_PATCH` gates the task of a
`wait_for_human`, and `PROMPT_WIDGETS_PATCH` (a patch id per call) gates the widget keys
and the checked context blocks of a `prompt`: a call from before replays with the rules it
was checked by (`scadbuddy/tasks/models.py` `BEFORE_WIDGETS`). The open activity and the CRUD
route that opens the task check by the same rules: a call under `PROMPT_WIDGETS_PATCH` puts
`widgets: true` in the activity's input, which the client sends on
(`backend/scadbuddy/api/crud_tasks.py` `OpenWrite`). A task without it, from an older call or
from a worker from before #8062 during a rollout, is checked by the rules from before.
See [features/flows.md](../features/flows.md#questions-to-a-person).

## Housekeeping

`Housekeeping` (`scadbuddy/workflows/housekeeping.py:541`) runs on Schedules the API
creates (`_set_up_housekeeping`, `scadbuddy/main.py:2469`) and calls the sweeps: printer watches, native
copies, print auto-import, quote holds, payment closes and captures, bank deposits,
storefront drafts and mail, published listings with no price, git remote pushes, blob sweeps (the sweep names start at `scadbuddy/workflows/housekeeping.py:85`).

## Tests

Replay tests keep recorded histories per workflow under `backend/tests/fixtures/*_histories`
(for example `test_print_replay.py`, `test_template_pipeline_replay.py`,
`test_project_replay.py`). See [`backend/CLAUDE.md`](../../backend/CLAUDE.md).
