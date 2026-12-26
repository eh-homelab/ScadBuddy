# Print dialog and slicing

## What it does

The print dialog is spool-first: pick spools, nozzle, quality tier and plate, and
ScadBuddy derives the printer, process and filament presets, slices and starts the print.
Advanced mode adds per-side nozzle flow, any slicer process setting
(`process_overrides`), supports, the prime tower, copies and a project. Each spool
slot's panel offers a filament preset in place of the spool's own, in both modes. The dialog slices in the background to show a toolpath preview, and runs print
analyzers with one-click fixes. User guide: [Print picker](../user-guide.md#print-picker).

## How it works

The browser starts a `PrintRun` workflow through `POST /print/outputs/{id}/run` (or
`/print/library/{id}/run`). The plan merges `process_overrides` with the profile values,
the template's `print_settings` and the shorthands; then each plate is sliced, by the
native Rust slicer (`slicer_backend=native`) or by Bambuddy. See
[workflows.md "Slice"](../architecture/workflows.md#slice) and
["Print to the H2C"](../architecture/workflows.md#print-to-the-h2c). Any Bambu Studio
key goes through the one generic `process_overrides`, never a per-key field (root
[`CLAUDE.md` "PR conventions"](../../CLAUDE.md#pr-conventions)).

The presets are the chosen printer's: `bambuddy/resolver.py` `PRINTER_MODELS` names the
models whose presets it chooses, `resolver_model` maps a printer's reported model to one of
them, and `tiers_for` gives the model's process names. A spool or filament type takes its own
preset for exactly that model and nozzle size, else Bambu's preset by the filament's name,
else Bambu's Generic one for the material with a warning. `ChoicesView.printer_model` names
the model the dialog's lists are for, and the dialog sends it with the reads that name no
printer (`/print/process-values`, `/print/filament-profiles/preview`). A model of
`ONE_EXTRUDER_MODELS` states one `nozzle_volume_type` in the 3MF and shows one flow in the
dialog, and its 3MF offers the slicer one extruder, with no nozzle plan. A model of
`print_run.NO_BAMBUDDY_START` slices and quotes, but a run through Bambuddy of a file
ScadBuddy slices is refused before it is recorded, and the check says so in
`PrintCheck.start_refusal`, apart from `errors`, so the background slice still runs. Over
the LAN it prints.

`PrintCheck.start_errors` (#11630) names the `errors` that hold only the start: a tray with an
unknown spool, a chosen spool that no tray holds, and a rack position chosen by hand that does
not fit (`bambuddy/print_run.py` `StartOnly`). The dialog slices while they stand
(`frontend/src/lib/sliceHold.ts` `sliceErrors`), and holds Print for every one of `errors`. The
slice summary says why no slice of the choices on screen runs (`sliceHoldOf`), and its button
reads the check again while something holds the slice.
It slices only for a printer that the request names, once that printer's own choices are read
(#11708): a check that names no printer has nothing to judge and passes, and its slice would be
refused.

The dialog holds one source at a time (`frontend/src/components/PrintPicker.tsx`
`PrintPicker` mounts `PrintPickerFor` by the source's key), and a request settles for its
own source before it is sent (`frontend/src/lib/useDebounced.ts` `useDebouncedFor`, used by
`usePrintCheck`, `usePreviewSlice` and `useAnalysis`). The check, the background slice,
the analysis and the run each state the source their choices were made for
(`choices_for`: `output:<id>` or `library:<id>`), and a route that gets a request made for
another source refuses it with the 422 problem `choices-for-another-source`
(`backend/scadbuddy/bambuddy/print_run.py` `refuse_other_source`, #10312; tests
`backend/tests/api/test_print_choices_source.py`).

The dialog says what the chosen printer does now (#10314, `frontend/src/components/print/PrinterNowNotice.tsx`,
`printerNow.ts` `printerNowView` and `usePrinterNow`): it reads `GET /print/printers/now` as the
Printers page does (`usePrintersNow`, on the realtime `printers` topic and a timer) while it is open.
Each card carries `lan_print`, what a print sent over the LAN does there now
(`backend/scadbuddy/bambuddy/printers_now.py` `with_lan_print`: the rule of the run's own check,
`printers/lan_models.py` `busy_with`, with the stored settings `lan_queue_when_busy` and
`lan_require_plate_clear`): `starts`, `queues`, `queues_for_plate`, `refused` or `unreachable`. On a
LAN print `refused` holds Print; on Bambuddy's route the notice says that Bambuddy queues the print.
The agent's `print_output` reads the same route and answers `printer_now`
(`agent/src/tools/printerNow.ts` `printerNowNote`), and starts no print that the printer would refuse.

Any Bambu Studio filament key goes per slot through `filament_settings` (#9179,
`{slot_id: {key: value}}`): the plan writes it into that slot's filament file over a
filament profile's settings (`print_run.plan_run`, `slicing/presets.py` `build_presets`).
Only the native slicer takes it; on Bambuddy's slicer `prepare_run` refuses the print
(`FILAMENT_SETTINGS_REFUSAL`). The dialog sets it in Advanced
(`components/print/SlicerSettingsEditor.tsx` `FilamentSettingsEditor`). Simple sends only
the remembered ones, or an order item's print its quote's, and names those of the slots the
output prints. On Bambuddy's slicer Simple leaves them out and says so (#9230). The
storefront's quote (`orders/storefront/slice_profile.py` `slice_request`) takes none.

The settings lists ("Slicer settings", a slot's settings and each slot's filament settings,
`components/print/SlicerSettingsEditor.tsx`) read Bambu Studio's settings catalogue (#6281,
Go core's `GET /print/settings-catalogue`, `frontend/src/api/settingsCatalogue.ts`) once a
list is opened. Each key the catalogue has shows its label, tooltip, page and group, a
Develop badge when Bambu Studio shows it only in Develop mode, and a "Wiki" link when the
process tab gives it a wiki path (`wikiUrl`, as Bambu Studio's `OptionsGroup::get_url`
builds it). The rows follow Bambu Studio's order, the search matches the key, label, page
and group, and the pages filter the rows. A slot's settings say "Applies to the whole print
only" of a key whose catalogue scope is `print`. A key the catalogue lacks, or every key
where core does not serve the area, is listed and edited by its key.

The mesh checks' text and the slice summary (#10195). SB1005 is one finding for the
islands of the parts together, and one more (key `SB1005:seam`, #10250) for the starts of
one colour that hold only to the colour beside them; each finding's
location lists each floating start as a place (`analyzers/model.py` `MeshPlace` in
`DiagnosticLocation.places`: its box, its centre, its height over the bed and its area,
nearest the bed first, for each start the analysis located; `places_total` is the
count of every start, which the panel's "Where" line gives beside a smaller located
count, `lib/analyzers.ts` `describeLocation`); the panel lists the first `lib/analyzers.ts` `PLACES_SHOWN` and
folds the rest (`components/print/AnalyzerPanel.tsx`, `describePlace`). SB1004's gap
finding is on the part that starts above the bed and names each part that reaches the
bed (`analyzers/builtin.py` `_bed_gaps`), because the model is placed by its lowest
point. The slicer's own warning of a sliced plate (`FilamentWarning` kind `slicer`), and
ScadBuddy's prepare warning of it (kind `filament-parts-skipped`, `bambuddy/filaments.py`
`PREPARE_WARNING_KINDS`, #10167), are advisory and have the tone of the checks' Warning badge (`lib/analyzers.ts`
`ADVISORY_WARNING_TEXT`), in the slice summary and in a run's warnings. One slicer
warning holds a run over the LAN (#10167): Bambu Studio says an object needs supports
only while supports are off (`PrintObject.cpp`, cited at `bambuddy/filaments.py`
`SUPPORTS_NEEDED`), and a run whose slice says so sends nothing to the printer. It
succeeds with nothing started (`PrintRunResult.lan_awaiting_supports`) and its
`PrintLanSequence` waits in a block of reason `supports` until a person says it may print
without them: `POST /print/runs/{id}/supports-confirmed` (the `supports_confirmed`
signal, behind `workflows/printing.py` `SUPPORT_CONFIRM_PATCH`), the controls' "Print
without supports" (`components/print/LanRunControls.tsx`) or the agent's
`confirm_print_without_supports`. The answer is recorded at once, so the reply and every
read show no wait. Then it reads the printer, whatever `lan_queue_when_busy` says, and its
trays as a run does, and starts; a stop ends the wait, and so does `LAN_WAIT_BOUND`. The slice
summary says that the slice waits for the mesh repair
(`components/print/PreviewPane.tsx` `SLICE_REPAIR_WAIT_TEXT`) only while that is so
(#10287, `lib/sliceRepairWait.ts` `sliceWaitsForRepair`): the print repairs the mesh, the
request that starts the slice has not answered (`lib/usePreviewSlice.ts` `starting`: the
start takes the file's repair before a slicer has the file), and the check of the choices
on screen says that the file's repair still runs (`PrintCheck.mesh_repair_pending`). The
line names no duration. A read of a running slice says nothing of the repair:
`SlicePreview.preparing` is the slicer's own prepare step, after the repair.

The switch "Apply filament process values" (#9992, `PrintRunRequest.filament_process_values`)
is on when omitted and is a remembered choice (`ModelPrintChoices.filament_process_values`;
nothing remembered reads as on). On the native slicer it sets
`SlicePlan.filament_process_values` (`print_run.plan_run`), so each slot's filament preset's
process values reach the slice; off, none does. Bambuddy's slicer has no channel for them,
so its plan never sets the flag, whatever the request says. A quote records the switch with
its print setup (`orders/quote.py` `SETUP_FIELDS`) and its print takes it from the quote,
and Print again opens on the one the run chose (`RecordedChoices`).
The switch "Use the file's settings" (#11654, `PrintRunRequest.file_settings`) is on when
omitted and is a remembered choice (`ModelPrintChoices.file_settings`; nothing remembered
reads as on). It is for a library file, whose own `project_settings.config` a slice would
otherwise replace: the process, printer and filament presets are loaded over the 3MF.
`bambuddy/file_settings.py` `author_changes` reads what the author changed, from Bambu
Studio's own list of it (`different_settings_to_system`), and `fit` decides what a print
takes of it; the module's docstring has the rules and why. A process setting is taken
unless it is a speed, an acceleration or a jerk set for another printer, or a layer height
or a line width in millimetres set for another nozzle size. A filament's settings are
taken on the file's printer and nozzle size, for a slot whose spool is of the file's
material, and only by the native slicer. The printer's own settings and every custom
G-code are left out. `print_run.settle_file_settings` keeps the result on the
`LibrarySource`, whose `print_settings` are then the process ones, so they lie where a
template's do: over the preset and a filament preset's process values, under the supports,
the tower, the sequence and the print's own `process_overrides`. The filament ones lie
under a filament profile's and the print's `filament_settings`. What the file sets on
single objects and parts is in its `model_settings.config`, which the laid-out copy keeps,
as it keeps the file's layer heights and its per-layer G-code (a pause, a colour change).
The analyzers read one of them: supports the author turned on end the findings that say
supports are off (`AnalysisContext.supports_asked`, `AnalysisRequest.file_settings`).

The check answers all of it (`PrintCheck.file_settings`), with each setting left out and
why. The dialog lists it under the switch (`components/print/FileSettingsSwitch.tsx`), and
Advanced marks each setting "changed in the file" in "Any setting, by key", "Filament
settings, by key" and each "Settings for this colour" (`lib/fileSettings.ts`,
`components/print/SlicerSettingsEditor.tsx` `file`), where a setting left out can be set by
hand. With nothing remembered, the dialog opens on the process the file was saved with,
when the printer has it (`choices.opening_choices`, `file_settings.opening_process`). A
quote records the switch with its print setup; one of a library file from before the field
prints without the file's settings, as it was priced (`orders/printing.py`
`quoted_setup`), and a storefront price always does (`orders/storefront/slice_price.py`).

The switch "Repair the mesh" (#10166, `PrintRunRequest.repair_mesh`) is off when omitted
and is a remembered choice (`ModelPrintChoices.repair_mesh`; nothing remembered reads as
off). On, the copy the print slices is repaired before it is laid out
(`bambuddy/send.py` `_laid_out_for`, `render/repair.py` `repaired_3mf`; on the print
worker and the API each layout runs in a child process, `bambuddy/layout_child.py`, #10237, #10249): each part is
rebuilt as a closed solid with Manifold, its loose specks and zero-area triangles are
dropped, its pieces that overlap or share a face are united (pieces that meet only
along an edge stay separate solids; the report counts the pieces the union merged and the
pieces it separated apart, `PartRepair.pieces_merged`, `pieces_separated`), what dips below the bed is trimmed, and small
floating starts are cut out a layer at a time (a seam's start is given to the part
beside it instead, #10250); a larger one is left and the report says
that it needs supports. The stored file is never changed, and a
repaired copy has its own key (`send.Target.key`). A sliced file, a file ScadBuddy did
not lay out, and a painted, negative or open part are left as they are. The check
answers what the repair changes in the file (`PrintCheck.mesh_repair`, a `RepairReport`
with a one-line `summary`), which the dialog lists under the switch
(`components/print/MeshRepairSwitch.tsx`). The check's prime tower is judged on the
repaired file (`bambuddy/print_run.py` `check_tower` `repaired`), because the repair
can move an object's box. The check waits `bambuddy/print_run.py` `CHECK_REPAIR_WAIT_S`
for a file's repair; when the repair takes longer the check answers
`mesh_repair_pending` with no `mesh_repair` and no `prime_tower`, the repair runs on,
and the dialog checks again (`lib/usePrintCheck.ts` `MESH_REPAIR_POLL_MS`), as the
agent's `print_output` does before it moves a tower. A file's repair depends on the file
alone (no step reads a clock), and one process keeps it by the file's hash, so the
check, the tower check and the send use one result. On a deployment with a blob store, an internal URL and a transfer key
no API pod and no print worker runs the repair itself (#10190): the API starts it as a
Standalone Activity on the render worker (`workflows/mesh_repair.py`, one run per file
and `REPAIR_VERSION`, in a child process), keeps the repaired file in the blob store by
the file's sha256 (`slicing/mesh_repair.py` `MeshRepairs`; the content sweep removes a
record nothing touched for its grace, and the next caller repairs the file again), and
the print worker reads it through the API (`crud/print.py` `RemoteMeshRepairs`, area
`mesh-repairs`). So the dialog's check, the printer export and the send of one file
share one run across pods. A repair that cannot be run ends the slice, the send, the
quote or the printer export with one typed problem (#10219, `bambuddy/send.py`
`laid_out_for`, `MeshRepairNotRunError`: 503, type
`https://scadbuddy.dev/problems/mesh-repair-failed`, `reason: mesh_repair_failed`, the
repairer's reason as `repair_detail`). Its text names the repair, the reason and the
way on (try again, or turn off "Repair the mesh"). An activity records it as the run's
or the operation's error and does not try again; `laid_out_for` itself asks the repairer
again only after a failure worth another ask (`RepairUnavailableError.again`: a failed
transfer; not an API that did not answer, which the CRUD client already asked again). The print worker sends a file the API lacks to an upload URL the API gives (the internal blob route, `api/internal_blobs.py`, which streams it to the store) and reads the repaired file through a read URL, so no JSON route carries a file. The render worker reads the file to repair from a URL of the store and keeps the repaired file through core's area `blobs` on the CRUD port, as a `repaired` blob (`workflows/mesh_repair.py` `UploadedRepairs`, #10217): its pod reaches no route under `SCADBUDDY_API_INTERNAL_URL`. Each attempt asks core whether it takes the file before it reads or repairs anything, and the API records a repaired file only when the run's output names a `repaired` blob of that SHA-256 and size written after the run was scheduled (`MeshRepairs._kept`). A repair whose child process is stopped (it ran past its time, or a signal ended it) fails its activity with no retry and records nothing. For a time after a run ends without a result (`slicing/mesh_repair.py`: `FAILED_HOLD` after a failure the next run would repeat, a stopped child or a repaired file the store refuses for its size (`_SAME_AGAIN`), the shorter `TRANSIENT_HOLD` after any other failure) the API answers that failure to each caller of the file and starts no run, so the print worker's poll does not repeat it: the send fails as for any repair that cannot be run, and the dialog's check answers `mesh_repair.skipped: unavailable` with the reason as `mesh_repair.detail`, judges the tower on the file as found, and lists the refusal in its `errors` (`bambuddy/print_run.py` `repair_errors`), so the dialog holds Print and starts no preview slice. The repair switch says the reason and offers "Check again" (`components/print/MeshRepairSwitch.tsx`). A slice that ended on the problem is named at the switch too and holds Print until a slice of the choices succeeds or the switch is off (`lib/usePreviewSlice.ts` `repairFailure`). The agent's `print_output` starts no print while the analyzers answer `mesh_skipped: unavailable`. Only a file the repair itself refuses for its size (`MAX_TRIANGLES`, or the blob route's 413) is reported `skipped: too_large` and prints as found. A check never runs the repair in
its own time. A kept repair dropped for newer ones is started again, as a pending check; a repaired file too large to keep (`render/repair.py` `REPAIRED_LARGEST`) keeps its report, which a later check answers; each check of such a file judges the tower on the file as found. A file whose layout raises ends the slice, the send, the quote, the print's plan or the printer export with one typed problem too (#10311, `bambuddy/send.py` `LayoutRefusedError`: type `https://scadbuddy.dev/problems/layout-refused`; `reason` `layout_unreadable`, `layout_too_large` or `layout_unsupported`, each a 422 for a fault of the file, or `layout_failed`, a 500; what the layout said as `layout_detail`). `LAYOUT_FAULTS` names the fault of each exception class, and `tests/test_layout_refusal.py` holds each class to it. The print worker's layout child sends its exception's class names (`bambuddy/layout_child.py` `main`), so the worker raises the same refusal, and no activity tries it again. Its text names no service. The check's tower judgement lays the file out, so a check that judges a tower lists the refusal in its `errors` (`print_run.py` `tower_errors`), and keeps a fault of the file for `TOWER_REFUSAL_KEPT_S` so the checks that follow lay the file out no more (a `layout_failed` refusal, ScadBuddy's own fault, is not kept, #10331); a check that judges no tower does not lay the file out, and the preview slice finds the fault. The dialog holds Print on a slice that ended on the problem and shows its text in the footer (`lib/usePreviewSlice.ts` `layoutFailure`): for `layout_unreadable` until a slice of the source completes, for the others until the next slice starts. A failed background slice's unexpected failure names the dialog's slice summary, not a service (`bambuddy/operations.py` `PREVIEW_SLICE_WHERE`). A quote records the switch with its print
setup and its print takes it from the quote; the agent's `print_output`,
`order_item_quote` and `remember_model_print_choices` take `repair_mesh`. The module's
docstring has the steps, the limits and the measured time.

With the switch on, the mesh checks judge the repaired mesh (#10191,
`backend/scadbuddy/analyzers/repaired.py` `judge_repaired`). `AnalysisRequest.repair_mesh`
carries the choice, and `api/analyzers.py` `analysis_context` gives the analyzers the
geometry of the repaired copy that `check_repair` keeps, measured as the stored file is
(an output's by `render/geometry.py` `analyze_3mf`; a library file's by its own reader
within the request's read budget, `bambuddy/library_view.py` `plate_measured`) and kept
in the process by the repaired bytes' hash. The stored file's analysis is not written over. The report says which mesh it
judged (`AnalysisReport.mesh`): `as_found`, `repaired` (also for a file in which the
repair found nothing to change), `not_repaired` when the repair did not run on the file
(#10218: `AnalysisReport.mesh_skipped` is the check's `mesh_repair.skipped`, and the
findings are the file's as found), `repair_pending` while the repair runs, or
`repair_unread` for a repaired file too large to keep. What each end of `check_repair`
gives is the table `OUTCOMES` in `backend/tests/analyzers/test_repaired.py`. A `repair_pending` or `repair_unread` report holds no mesh
finding: the geometry input is unavailable with the reason, and the mesh checks are in
`skipped`. A `repair_unread` report of an output also has no output input, so plate fit,
which reads the output's 3MF, is in `skipped` with the same reason. The panel says "Mesh checks: after repair", that the repair runs, or, for
`not_repaired`, that the findings are of the mesh as found and why the repair did not
run (`components/print/AnalyzerPanel.tsx` `MESH_NOT_REPAIRED_TEXT`), and reads the run again while it is pending
(`lib/useAnalysis.ts` `analysisPollMs`). The fix routes and a run's accepted
fixes read the same context; a run waits for the repair (`repair_wait`). The agent's
`print_output` sends `repair_mesh` to the analyzers when the print repairs the mesh,
reads again while the report is `repair_pending`, and starts no print when the repair
outlasts its reads (`agent/src/tools/print.ts` `analysePrint`); `run_analyzers` takes
`repair_mesh` too.

The check, asked for the baselines (`process_values`), names what the slice would apply:
`PrintCheck.filament_process_values` (each slot's `per_part` and `print_wide` values) and
`filament_print_wide` (one value per key over the plate's slots), both `null` when the
slice applies none (no slot's preset has any, among the other causes `PrintCheck` lists).
A check of several plates reads none, since each plate has its own slots, and sets
`filament_values_unknown` when a slot's preset on one of them has some. A preset that
cannot be read is left out (`process_values.slot_process_values`); the run's own slice
refuses with the reason. Each slot's per-part values also sit under the template's in
`slot_part_settings` (`print_run._part_baselines`), with a density rounded to fit a control
named in `slot_inexact`; a slot whose values do not fit a part setting is laid without
them. Each value is a baseline: what the slice takes when the dialog does not send that
key (#10069). So `per_part` and `print_wide` leave out a key that a source of the plan's
process overrides other than the request's own `process_overrides` sets
(`print_run.planned_process_overrides` with `own=False`: the applied filament profiles',
the template's `print_settings`, the supports, the tower and the print sequence), and
`print_wide` leaves out `curr_bed_type` when the plan names a plate type; a key only the
request's own `process_overrides` set keeps the filament's value. `per_part` also leaves
out a key the template's part settings set for the slot. On a copy with a painted part on the plate, with
no `model_settings.config`, or whose parts cannot be written (`render/bambu3mf.py`
`takes_part_defaults`), the slice writes no per-part value (`FILAMENT_PARTS_SKIPPED`), so
the check lists no slot's `per_part` value and lays none, and the dialog and the run show
it as a `filament-parts-skipped` warning.
The dialog shows the switch under the spools (`components/print/FilamentValuesSwitch.tsx`),
shown off and disabled with a note while `ChoicesView.own_process_presets_applied` is
false (what is remembered stays as it is). Its help sits under its label, as "Wait for the
right colour"'s does (`components/print/switchRow.ts`). Before the baselines are read, the
dialog tells from its choices alone whether a chosen slot slices with a ScadBuddy filament
preset, the only kind that holds process values (`lib/printChoices.ts` `ownPresetChosen`: the
slot's chosen preset, else its spool's own, an `sb-` ref or a name the nozzle size's
`filament_presets` give an `sb-` ref); when none does, the switch says "None of these spools'
presets sets process values." in place of "may". An order item's print sends the switch either
way, so a change from the quote is refused `requote_needed`; every other request sends
`false` only when it is off. Once "Slicer settings" or a slot's settings is opened, the
check reads the baselines: the switch names each slot's preset and its keys, and "Slicer
settings" compares with `filament_print_wide` laid over the process's values, so a value
equal to what the slice takes is not sent. An edit in "Slicer settings" keeps the values
read and reads no preset again (`usePrintCheck` `processKey`); a key it sets over a slot's
filament per-part value lays the process's value for that slot, as the slice does
(`lib/partSettings.ts` `slotBaselines`),
and a rounded filament density is compared as the filament's own value. A change of the
spools, the switch, the printer or the plate drops them until the next check answers.
While the values are not read, or `filament_values_unknown` is set, a value equal to a
baseline is sent, in "Slicer settings" and in a slot's settings (`PrintPicker`
`keepEqual`, `SlicerSettingsEditor` `partial`).

The quality step (`components/print/QualityStep.tsx`) chooses the process: the tier's,
or any process for the nozzle size in its "Bambu" group (`ChoicesView.processes`). On the
native slicer it also has a "ScadBuddy" group, ScadBuddy's own process presets
(`ChoicesView.own_process_presets`, #9991), each sent as its `sb-<id>` ref in
`process_name` and shown by its name, also in the summary row (`processLabel`). A group
with nothing in it is not shown. On Bambuddy's path
(`own_process_presets_applied` false) there is no such group, and the step says that
ScadBuddy's own process presets apply only when ScadBuddy slices. A remembered process
the size does not offer, a ScadBuddy one there included, falls back to the tier and is
never sent; for a ScadBuddy one the step says which tier this print uses instead. The
agent's `print_output` does the same with a remembered ScadBuddy one and says so in its
answer's `process_note`; a ScadBuddy one it is given by hand is sent as given.
Settings' remembered choices show a ScadBuddy process by its ref.

The printer is a choice in the summary row, in Simple and in Advanced. While Bambuddy is
set up, the list also holds Bambuddy's virtual printers, each by its own name with its
mode beside it (#9494, the owner's decision of 2026-12-01, which reverses #4972). The
server lists the enabled, running ones (`ChoicesView.virtual_printers`,
`printers/virtual_dispatch.py` `virtual_targets`) and gives a `reason` for one that cannot
take a print: a proxy virtual printer, one with no target, one whose target has no LAN
access code, one with no address, or any one while the backends are not the native ones
(`NEEDS_NATIVE_REFUSAL`). The dialog shows that one but does not let it be chosen. Off
the native backends every read that names one (the dialog's check, Arrange, a quote) is
refused as a run is (`print_run._named`, `VIRTUAL_NEEDS_NATIVE`), never judged as its
target over Bambuddy's path. The strip and the hot path's health still count no virtual printer as hardware.

A run on a virtual printer needs the native backends. `print_run.run_route` plans it on
its target's registry row and fresh LAN report (`RunRoute.via` is the virtual printer),
whatever path the target prefers. `PrintRunWorkflow._print_virtual` (behind
`VIRTUAL_PATCH`) slices every plate, then hands each plate copy to the virtual printer
(`printers/print_activities.py` `lan_hand_over`). That is the native LAN path that Bambu
Studio uses: an FTPS upload and an MQTT `project_file` with the trays mapped from the
target's report, sent to the virtual printer's `remote_interface_ip`, else its `bind_ip`
unless that is 0.0.0.0. The target's access code opens it, and the TLS check is against
Bambuddy's CA (`GET /api/v1/virtual-printers/ca-certificate`, `printers/lan.py`
`ca_context`), since a virtual printer makes a new leaf certificate at each start. A copy
counts as handed over once the upload is complete: Bambuddy then queues, archives or
holds the file for review, by the virtual printer's mode. The run succeeds with one
`HandedOver` per copy, and the dialog says where Bambuddy keeps it
(`components/print/QueuedPanel.tsx`). Its link opens Bambuddy's queue for a `queue`
virtual printer and Bambuddy's archives for an `archive` or `review` one
(`bambuddy/print_run.py` `HANDED_OVER_PATHS`). Before the upload, the hand-over refuses
a virtual printer whose target in Bambuddy is not the target the registry has: it would
take another access code. The person then syncs the printers again. One with no target
in Bambuddy (an "any model" virtual printer) is refused too, and the person sets a target
in Bambuddy's virtual printer settings (`printers/print_activities.py` `_virtual`). Measured in Bambuddy v1.3.2 (commit
[b7d894b5](https://github.com/maziggy/bambuddy/tree/b7d894b57c0a373f66dc0de49680865b02b3aae5/backend/app/services/virtual_printer),
read 2026-12-01): `ftp_server.py` `cmd_STOR` answers 226 only after the file is on disk
and opens as a ZIP, and then calls the mode's handler. `mqtt_server.py`
`_send_print_response` acks `project_file` with `result` `SUCCESS` and `gcode_state`
`PREPARE`, and no later report says `RUNNING`. A queue virtual printer takes the options
under the uploaded file's name (`file`) for 5 s after the upload. A late or missing ack
adds the warning `virtual-options-not-taken`.

A copy that a `queue` virtual printer took is followed after the hand-over (#9500,
behind `VIRTUAL_FOLLOW_PATCH`), with no read of Bambuddy. The run still succeeds at the
hand-over. Its `PrintLanSequence` (`LanSequenceWorkflow._follow_handed`) then waits for
the target's own LAN report to name the copy (`lan_handed_start`), and records it as a
LAN start in `PrintRunResult.lan`. When the target's report already named the copy at
its hand-over (an earlier print of a file of that name, `HandedWait.named_before`,
#9834), that print is not this copy's start: the copy starts at a report that shows it
running after one that showed the earlier print ended, or at a report that names it
with another `task_id` than the earlier print's (`HandedWait.task_before`, #9878), in
any state, so a copy that starts and ends between two reads is still matched. The
report's time cannot tell them apart, since the watch moves it while the printer stays
connected. From there it is followed as a `lan_print` start is:
its progress, its `print_started` estimate on the SB spools in its trays (booked at the
report that named it), the end that the report books, and the settle. The name is the
`subtask_name` that Bambuddy starts a queued file with
(`printers/virtual_dispatch.py` `queued_subtask_name`, read in v1.3.2's
`print_scheduler.py` `_start_print` and `bambu_mqtt.py` `start_print`): the uploaded
name less `.3mf`. The run succeeds with each copy to follow in
`PrintRunResult.handed_waiting` (#9834, behind `VIRTUAL_FOLLOW_WAITING_PATCH`), and the
sequence takes each one out as it starts. Its progress (`printers/progress.py`
`LanProgress.read_run`) shows each as queued in Bambuddy's queue (`HANDED_WAITING`), so
the run settles only once the last copy has started and ended. A follow that ends early
empties the list. An `archive` or `review` virtual printer starts no print, so nothing is
followed. A queue virtual printer queues each plate that the file's `slice_info.config`
lists. A native slice lists its own plate only (read in Bambu Studio's source, cited in
`virtual_dispatch.py`), but a sliced library file can list more, so the hand-over sends
the file with its plate's entry alone (`only_plate`).

### Where a finding is on the model

A mesh finding's box and places (`DiagnosticLocation.bbox`, `MeshPlace`) are in the
analysis's frame: mm, Z up, with each part's component transforms applied but not the
build item's move (`render/geometry.py` `analyze_3mf`, `_placed`). The plate's preview
mesh (`GET /outputs/{id}/preview.glb?plate=N`, and a library file's `?plate=N`) is placed
where the file puts the plate, build item move included, and turned Y up
(`render/glb.py` `Z_UP_TO_Y_UP`: x, y, z go to x, z, −y). Measured on 2026-12-19 with
`analyze_3mf` and `render/view_child.py` `glb_of` over
`test-fixtures/plate-document/arrange-output.3mf`: plate 1's analysis box is
(0, 0, 0)–(50, 20, 5), its build items move it by (103, 118, 0), and its GLB's bounds are
(103, 0, −138)–(153, 5, −118); plate 2 moves by (420.2, 123, 0), and the single plate of
`declared-objects.3mf` by (114, 123, 0). A library file's plate is read where the file
places it (`read_plate_parts`), so its analysis and its GLB share one frame.

So the analysis reports the move (#10230): `GeometryAnalysis.placed_offset`, the
translation the plate's build items share (`_placed_offset`; None when an item turns or
scales, or the items move apart; `(0, 0, 0)` for a library plate), and the report
carries it with the plate as `AnalysisReport.mesh_frame`. `tests/test_geometry.py`
`test_the_placed_offset_takes_the_analysis_to_the_plate_preview` holds the two frames
together. The panel's "Show on the model", beside each place and beside a mesh finding's
"Where" line, opens `components/print/PlaceViewDialog.tsx`: the plate's preview mesh in
`PlateScene` with each place an amber box (`lib/meshPlace.ts` `placeOnPreview`), drawn
through the model, the shown one filled and pinned by a line up past the model's top,
and Previous and Next. It shows only for a target with a file of its own (an output or
a library file, `placePreviewUrl`) and a report with a frame. The dialog is a lazy chunk.
Tests: `components/print/AnalyzerPanel.test.tsx`, `lib/meshPlace.test.ts`, e2e
`e2e/mesh-check.spec.ts` (phone width, and Bambuddy's sandboxed frame).

### The check answers before the slow parts

The print check (`POST /print/outputs/{id}/check`, `POST /print/library/{id}/check`)
holds its request for a bounded time (#10194). Two of its parts can take longer on a
large file, and each one runs on and gives its answer to a later check:

- The mesh repair: the check waits `bambuddy/print_run.py` `CHECK_REPAIR_WAIT_S`, then
  answers `mesh_repair_pending`. The answer carries the start of the repair's run
  (`mesh_repair_started_at`) and how long it has run (`mesh_repair_running_s`). Where
  the repair is a Standalone Activity, the start is the activity's schedule time, which
  `slicing/mesh_repair.py` `MeshRepairs` notes when it starts or joins the run
  (`render/repair.py` `note_started`). So each replica, and a dialog opened again,
  answers the same start. The dialog counts on from `mesh_repair_running_s` with its own
  clock (`components/print/MeshRepairSwitch.tsx`), so the browser's clock need not agree
  with the server's.
- The prime tower's judgement, which lays the file out as the send does: the check waits
  `CHECK_TOWER_WAIT_S`, then answers `prime_tower_pending` with no `prime_tower`
  (`print_run.check_tower_soon`). One judgement runs per file, printer model and tower
  choice (`_tower_key`) in the API process that answered. A check that reaches another
  replica starts that replica's own judgement. The wait bounds the judgement only: the
  check reads the file and hashes it for that key first. At most `TOWERS_RUNNING`
  judgements run at a time (`_room_for_tower`, over `_TOWER_WORK`). A judgement counts
  until its work ends, also when no check waits for it any more, and none is
  cancelled. Its layout runs in a child process for any file but a small one ("The API
  lays large files out in a child process"). Past the cap a check answers pending and starts none. A
  judgement that failed with no check waiting is kept, and the next check of its key
  answers that failure.

The dialog reads the check again `lib/usePrintCheck.ts` `MESH_REPAIR_POLL_MS` after an
answer with either flag, and says in one line that the tower is still checked
(`components/print/TowerConflictNotice.tsx`). The agent's `print_output` with
`move_prime_tower` reads the check again while either flag is set
(`agent/src/tools/print.ts` `moveTower`). A print does not wait for either: the send
repairs and lays out the file itself.

Measured on 2026-12-10 (WSL2, the routes called through a test client with the app's
in-process worker, a 3MF of 741,040 triangles, repair off, durations from the request's
spans): before the change the first check took 7.6 s, of which the tower's judgement
6.9 s (`tower_check.layout` 3.6 s, `tower_check.plate_boxes` 2.7 s). After it the first
check answered `prime_tower_pending` in 3.8 s and the next check answered the tower in
4.2 s. On prod the same file's first check took 46.8 s before the change (#10194).

The checks (`POST /analyzers/run`) answer before a large file's mesh is measured
(#10194). On a deployment whose store is S3 and where the mesh repair runs on the render
worker (`slicing/component.py` `Slicing.analyser`), the API measures no mesh in its own
process for this route. A file with no kept analysis is measured by the run of "The
background mesh check" below (the Standalone Activity `mesh_check`, one run per file's
sha256 and `ANALYSIS_VERSION`): `slicing/mesh_analysis.py` `MeshAnalyses` joins the run
that a saved output's check started, or starts it. So a dialog that opens while that
check still runs, and every replica, wait for one measurement. The route waits
`api/analyzers.py` `RUN_GEOMETRY_WAIT_S`, then answers `geometry_pending: true` with the
mesh checks in `skipped` and the rest of the report whole. The run goes on, the output
keeps its result (`library/outputs.py` `OutputStore.geometry_soon`), and a later run
reads it. A run that ended without a result answers that failure for `MeshAnalyses`
`FAILED_HOLD` and starts nothing, so the polls do not repeat it. An analysis that is
more than the activity answers (`workflows/mesh_check.py` `MAX_RESULT_BYTES`) is measured
in the API process, in the request. With the repair on, the repaired copy of an output
is measured the same way (`analyzers/repaired.py` `judge_repaired`); a library file's
repaired copy is measured in the API process. The fix routes and a print's accepted
fixes wait for the measurement for at most `analyzers/gather.py` `GEOMETRY_WAIT_END_S`; past it
their mesh checks are in `skipped` too, and the measurement runs on. A print that names
accepted fixes then answers 503 and says the mesh is still measured
(`api/accepted_fixes.py` `_judged`), and so does a fix route asked for a finding that is not
reported yet (`api/analyzers.py` `_find_fix`); the same request sent again reads the
measurement.

The dialog reads the checks again after a report with `geometry_pending`, first
`lib/useAnalysis.ts` `ANALYSIS_REPAIR_POLL_MS` later, each later wait half as long again as
the last, up to `ANALYSIS_POLL_MAX_MS` (`analysisPollMs`), and says in one line that the mesh is measured
(`components/print/AnalyzerPanel.tsx` `MESH_MEASURING_TEXT`). The agent's `print_output`
reads them again too and starts no print while the mesh checks have not run
(`agent/src/tools/print.ts` `analysePrint`).

Measured on 2026-12-10 (the same machine, file and method, the store moto's S3, the
render worker in the test's process and its child on the same CPUs): before the change
the first run of the checks took 37.5 s and the second 2.7 s. After it the first run
answered `geometry_pending` in 6.1 s, each later run in 5.9 s to 9.6 s, and the run
42.4 s after the first request answered the mesh findings in 4.8 s; the run after that
took 2.8 s. About 3 s of each answer is the route's other work on this file, which this
change does not move. On prod the same file's first run took 151.6 s before the change
(#10194).

Part of that work was plate fit (SB4001), which laid the whole file out
(`replate_3mf`) on each run of the checks (#10289). It lays out only a file of more
than one plate, whose plates it judges one by one, and keeps the answer by the file's
sha256, the plate and the tower choice (`analyzers/builtin.py` `_multi_plate_problem`,
`_PLATE_PROBLEMS`); a file of one plate is judged by its box. Measured on 2026-12-11
(the same machine, file and method, repair off, a check and a run of the checks sent
together, four rounds): each run of the checks took 6.2 s to 9.6 s before (the layout
2.2 s to 2.5 s of each), and 3.6 s to 5.2 s after.

A worker's read of a CRUD route that the API took and did not answer in time
(`httpx.ReadTimeout`) is tried again within `crud/client.py` `READ_BUDGET`, not
`UNAVAILABLE_BUDGET`, which every other failure keeps (#10289): on prod a preview slice's read of its
presets (`crud/print.py` `documents`) timed out three times while the API worked on a
large file, and the slice's attempt failed. A write, and a call that names its own
budget, keep theirs.

The run's read of whether the API opens access codes (`crud/print.py`
`RemotePrinterStore.opens_access_codes`) named a 2 s budget of its own, so the read
budget did not cover it: on prod on 2026-12-13 one such read timed out while the API
worked on two large files, and ended a preview slice's attempt (#10293). Since #10249
it takes the client's budgets, as the report's read beside it does.

### The API lays large files out in a child process

The API's process lays a file out for a printer in three places: the print check's
tower judgement (`bambuddy/tower_check.py` `tower_checked`), plate fit of a multi-plate
output (`analyzers/builtin.py` `lay_out_for_plate_fit`) and the printer export
(`bambuddy/printer_export.py`). Each runs where the process's layouts run
(`send.use_layouts`): the API sets `bambuddy/layout_child.py` `ChildLayouts`, the print
worker's mechanism, with `slicing/component.py` `API_LAYOUTS` children at a time
(#10249). Callers of the same file and target share one child, the last layouts are
kept as files, and the refusals are the worker's (`layout-stopped`, `layout-busy`). A
tower check whose layout a busy server did not end answers `prime_tower_pending`, and
the next check starts the layout again; plate fit of a file the server could not lay
out is in the report's `skipped`, with the reason. The child also reads the laid-out
file's plate boxes (`ChildLayouts` `boxes`), and the process keeps them by the layout's
key beside its kept layouts, so the judgement parses no mesh in the API's process. A process that serves the print queue itself (one process: development
and the tests) lays out in threads.

A check's layout of a small file stays in a thread (`send.checks_in_child`,
`THREAD_LAYOUT_INFLATED`, `THREAD_LAYOUT_BYTES`): a child starts in about 3 s, which
each first check of a file would wait. The export's layout always goes to a child: it
draws the plate covers.

The API's threads also share one malloc arena (`core/memory.py` `share_one_arena`).

Measured on 2026-12-13 (WSL2, Python 3.12, glibc 2.39; a scratch script, not
committed; the four-part sculpt of 741,040 triangles, a 10 MiB file that inflates to
59 MiB, not committed). A process with the API's imports, each thread of its default
executor started, small jobs beside the large ones; per round one tower judgement and
one export's layout of a file it had not seen. `VmRSS` after each round, the garbage
collector run first; tracemalloc's count stayed at 21 MiB in every row.

| | start | round 1 | 2 | 3 | 4 |
|---|---|---|---|---|---|
| Before: layouts in threads, an arena per thread | 170 MiB | 485 | 727 | 975 | 1178 (1809 after six) |
| Layouts in threads, one arena | 170 | 393 | 405 | 415 | 415 |
| Layouts in children, an arena per thread | 170 | 254 | 339 | 369 | 426 |
| After: layouts in children, one arena | 171 | 216 | 216 | 216 | 216 |

A child peaked at 404 MiB (`ru_maxrss`). The first row is what prod's API pods did
(about 430 MiB to 1.0 to 1.6 GiB, #10249). The same paths one at a time, with caches
forgotten before each round and two at once, each levelled in a thread too (mesh
analysis 604 to 608 MiB, a library file's analysis 491 to 533 MiB, the whole-file reads
287 to 293 MiB): the growth without end comes from large jobs going round the
executor's threads, each of which keeps an arena as large as its largest job.

A thread's check layout of a small file, with one arena, on the same day and machine:
two spheres of 10,240 triangles (0.8 MiB inflated) took 0.1 s and left the process
7 MiB larger; 40,960 triangles (3.1 MiB inflated) 0.4 s and 19 MiB, level over four
rounds; 163,840 triangles (12.7 MiB inflated) took 1.7 s, and goes to a child.

Why the requests were held on prod (the cluster's Prometheus, 2026-12-13 10:01 to
10:10 UTC, `rate(container_cpu_usage_seconds_total[1m])` of the `scadbuddy` container
at 60 s steps, while two dialogs on large files held `/check` and `/analyzers/run` for
34 s to 58 s, #10293): each API pod used 0.1 to 1.2 processors of its limit of 8, with
no throttled period (`container_cpu_cfs_throttled_periods_total`) and 0.01 to 0.04 s
per second of processor pressure. So the pod was not short of processors: its Python
threads share one interpreter lock, and one process's whole-file work, the event loop
and every other request together got about one processor. Work in a child process has
a processor of its own. On the development machine the event loop's longest gap was
55 ms with the layouts in threads and 66 ms with them in children, so the 5 s gaps
prod logged (`core.loop_watch`) are not reproduced here; prod after this change is
not measured.

Still in threads of the API's process: an output's mesh analysis on a miss of
`GET /outputs/{id}/geometry`, of an order's estimate, and where the process has no
analyser (`render/analyser.py`).

### A plate's preview, and a library file's mesh analysis, are made in a child process

The API makes a plate's preview GLB (a library file's, and one plate of an output or a
job) and a library file's mesh analysis in a child process of its own
(`render/view_child.py` `ViewChildren`, set in `slicing/component.py` `_run` with the
layouts, #11650), for a 3MF over `THREAD_VIEW_BYTES`. One child of each kind runs at a
time in one process. Its memory is limited to a share of the container's
(`MEMORY_SHARE`) and so is its processor time (`CHILD_CPU_S`): a file past either is
refused, and the API's process goes on. The mesh analysis of a library file's repaired
copy is made there too (`bambuddy/library_view.py` `plate_measured`). Requests for the
same plate of the same bytes share the one that is being made (`bambuddy/library_view.py`
`_shared`), and a request that is closed does not end it. A run of the checks waits for a library file's analysis
as for an output's, then answers `geometry_pending`. An analysis refused after that
answers its refusal to the runs of the next ten minutes (`REFUSAL_HOLD_S`), so no poll
reads the file again; another read budget is another analysis. A failure that is not the
file's own (a child that was stopped, a full cache volume) answers the next run only, and
the run after it reads the file again.

Before, each request parsed the file in a thread. On 2026-12-24 in prod one 29.7 MB
library file, asked for again and again by an open print dialog, took up to four such
reads at once in each API process: the event loop stopped 124 times for 3 to 35 s, each
container went from 0.45 GB to its 4Gi limit, and all three were restarted within three
minutes. Measured on 2026-12-24 (a Linux container, Python 3.12, a made-up 3MF of 1.4
million triangles, 12.6 MB): eight asks for its preview at once made one child, which
answered all of them in 10.7 s; the longest stop of the event loop was 14 ms, and the
process stayed at 247 MB while its analysis' child peaked at 1.1 GB.

The child loads numpy with one thread (`render/view_start.py`). Its limit counts reserved
memory, and OpenBLAS reserves about 41 MB for a thread of every core, which on prod's
16-core nodes was half of a preview's share. On 2026-12-24 the live preview of a painted
library file of 1,852,034 triangles was refused for want of memory. A made-up file of the
same size and painting, made in a child on a 4-core machine: refused at a limit of 737 MB
before (that node's share less its idle threads), made at the same limit after. A face
painted whole keeps the part's own corners (`render/split.py` `painted_pieces`), which
took splitting that painting from 1,001 MB to 663 MB.

### What a check derives from the file is kept by its sha256

A check and a run of the checks ask the same things of one file: who laid it out
(`render/bambu3mf.py` `layout_of`), whether it states the tower off
(`stated_tower_off`), its filament slots (`bambuddy/filaments3mf.py` `filaments_of`)
and its plate boxes (`render/objects3mf.py` `plate_boxes`). Each answer is kept in the
process by the bytes' sha256 (`render/file_facts.py` `Kept`, a bounded memo per
reader), so a second ask parses nothing (#10293). For a file that is not small
(`send.checks_in_child`) the API reads the first three in a fact worker, a worker
process (`file_facts.FactWorkers`, set in `slicing/component.py` `_run` with the
layouts), before its readers ask: a native check (`print_run.check_print`) and the
analyzers' context (`analyzers/gather.py` `_warm_model`) call `file_facts.warm`. A
worker that fails leaves the file to the readers' own threads. A check on Bambuddy's
path reads its file through Bambuddy's client and is not warmed, and neither is a
sliced file (`filaments_of` with `sliced`): the first read of its slots is in a
thread.

Plate fit's layout of a multi-plate file is waited for within the run's one wait
(`RUN_GEOMETRY_WAIT_S`, shared with the mesh's): past it the report says
`plate_fit_pending` with plate fit in `skipped`, the layout runs on, and the dialog
(`lib/useAnalysis.ts`) and the agent's `print_output` read again
(`analyzers/builtin.py` `lay_out_for_plate_fit`).

Measured on 2026-12-13 (WSL2; a scratch pytest, not committed, that sends a check and
a run of the checks together through a test client, four rounds; the store moto's S3;
the 741,040-triangle file; repair off; a stack sampler every 0.1 s over every thread
and the requests' spans). The test's app serves the print queue itself, so its
layouts ran in threads and it had no fact workers: the numbers show the memos alone.

| | `/check`, rounds 1 to 4 | `/analyzers/run`, rounds 1 to 4 |
|---|---|---|
| LAN path, before (three rounds) | 4.0 s, 1.1 s, 2.5 s | 6.7 s, 4.2 s, 4.5 s |
| LAN path, after | 3.7 s, 3.8 s, 0.6 s, 0.8 s | 5.5 s, 4.6 s, 4.0 s, 4.7 s |
| Bambuddy's path (a mocked printer), after | 4.0 s, 3.1 s, 0.5 s, 1.6 s | 4.1 s, 3.5 s, 3.4 s, 3.7 s |

Of each `/check` up to 3 s is the tower's bounded wait (rounds 1 and 2 above), and of
each `/analyzers/run` 3 s is the mesh's while it is `geometry_pending`. Before, the
sampler found `read_filaments` for 0.8 s to 1.2 s and `layout_of` with
`stated_tower_off` for 0.5 s to 1.5 s in every round; after, each is read in round 1
only (0.3 s to 0.4 s each; `read_filaments` 0.2 s to 0.3 s), and later rounds show the
sha256 itself (0.1 s to 0.3 s a round). Prod after the change is not measured.

### The background mesh check

Each saved output's model is checked without a request waiting for it (#10216). When an
output is saved the API hears `output.created` (`render_checks/checks.py`
`listen_for_outputs`, wired in `main.py` `_flow_triggers`) and `RenderChecks.check`
runs:

- **Where it measures.** On a deployment with a blob store the API starts the
  Standalone Activity `mesh_check` on the render worker's queue
  `<render queue>-mesh-repair` (`workflows/mesh_check.py`), one run per file's sha256
  and `render/geometry.py` `ANALYSIS_VERSION`. The activity reads the file through a
  transfer URL and measures every plate in a child process
  (`render/geometry_child.py`), under the analysis's own caps. It answers the analyses
  in its result, so the worker needs no route and no database. With no blob store the
  API measures the file itself, as the print dialog's first read does.
- **What it keeps.** Each plate's analysis is written where the print dialog reads it
  (`library/outputs.py` `OutputStore.keep_geometry`, the `output_derived` rows of
  `OutputStore.geometry`). So `POST /analyzers/run` and the print check of that file
  read the kept analysis and do not measure the file again
  (`tests/api/test_render_checks.py`
  `test_a_saved_output_is_checked_and_the_dialog_reads_the_kept_analysis`).
- **What it judges.** The mesh rules that need no print choice
  (`render_checks/checks.py` `MESH_RULES`: SB1001, SB1002, SB1004, SB1005, SB1006),
  with the analyzer decisions of the output's scopes applied, so a dismissed finding
  is not counted.
- **What it records.** One row of `render_checks` per file's sha256 and analysis
  version (`render_checks/store.py`): `pending`, then `clean`, `open`, `dismissed` or
  `failed`. A row is `open` when a finding is at or above the setting
  `render_mesh_check_severity` (`warning` by default). Only the write that ends a
  pending row announces it, when it changes the notices listed (`needs_you.changed`
  of source `mesh_checks`, realtime topic `needs-you:mesh_checks`), so one file gives
  one notice, on any number of API replicas and after any number of checks. The row names an output that holds the
  file, which the notice opens. When that output is deleted the row stays, and the
  oldest other output of the same file takes it (`RenderCheckStore.adopt`, on
  `output.deleted` and in the sweep); until one does, the notice is not listed.
- **When it fails.** A check that raised (Temporal or the database did not answer) is
  tried again in the process (`RETRY_DELAYS`), and a row left `pending` is checked
  again by the sweep (`RenderChecks.sweep`), which also checks every output saved in
  the last hour that no row names. The sweep runs at each API start, at each
  `bus.resync` and at each housekeeping tick (`workflows/housekeeping.py`
  `MESH_CHECKS_SWEEP`, on both Schedules, so at least every `PRUNE_INTERVAL`; behind
  `MESH_CHECKS_PATCH`). A process runs one sweep at a time (`sweep_soon`): a tick
  during a sweep runs one more sweep after it. Each pass reads its rows in pages of
  `SWEEP_LIMIT` by sha256 and checks `SWEEP_CONCURRENCY` files at a time, and the
  missed outputs come first. A file the analysis
  cannot read, or whose run on the worker failed, is `failed` and gets no notice. A
  `failed` row is begun again by the sweep, or when its file is saved again, after
  `RETRY_FAILED_AFTER` and until it was begun `FAILED_ATTEMPTS` times
  (`render_checks.attempts`). A file whose analyses are too large to carry
  (`too_large`) is not begun again. A worker of another build that answers at another
  `ANALYSIS_VERSION` gives `version_mismatch`, a failure that uses up no attempt
  (`render_checks/store.py` `NOT_COUNTED`): it is begun again until it was begun again
  `MISMATCH_ATTEMPTS` times (`render_checks.mismatch_attempts`), and the last one logs
  an error. The next attempt starts a new run and does not read the old answer
  (`RenderChecks._on_worker`).
- **After an analysis bump (#10442).** A deploy that raises `ANALYSIS_VERSION` leaves
  each file with rows of older versions only. The sweep checks each such file again at
  the new version (`RenderCheckStore.older_only`), after its passes over the missed
  outputs and the current version's `pending` and `failed` rows, with the output its
  newest older row names when that output still holds the file. Each sweep logs how many
  files that pass listed, so a file whose check never begins shows on every tick. Each
  page of the pass reads the files it lists and the rows it steps over, not every older
  row after it, so one pass reads each row once. A
  re-check that fails
  during the rollout has a row at the new version, so the `failed` pass begins it again
  once `RETRY_FAILED_AFTER` has passed, at the next housekeeping tick, with no restart,
  within the ceilings above (`FAILED_ATTEMPTS`, `MISMATCH_ATTEMPTS`). Until the check at
  the new version ends with a verdict
  (`clean`, `open` or `dismissed`), the file's newest verdict of an older version is read
  in its place: it is listed when `open`, a dismissal closes it, and it reads with
  `older_analysis` true and no report, as the older analysis is not kept. A `pending` or
  `failed` check (a worker of the older build answers `version_mismatch` during a
  rollout) is no verdict, so an open notice stays listed until the new analysis gives
  one. An older row that is `pending` or `failed` is never read
  (`RenderCheckStore.of_file`): only an older verdict reads as an older analysis. A
  dismissal and the end of the new check lock the file's rows first and then read them,
  so the two do not cross (`RenderCheckStore._locked`). When the older verdict was `dismissed`, an `open` verdict at the new version is
  recorded `dismissed`, unless it is worse: its most severe finding is more severe, or
  as severe and found more times (`render_checks/store.py` `worse`). Rows of older
  versions stay; the sweep's other passes (`left_pending`, `failed`) read the current
  version's rows only. Tests: `tests/api/test_render_checks.py`, the tests after
  "after an analysis bump".

**The notice.** The frontend reads `GET /render-checks` as one more "Needs you" source
(`frontend/src/lib/meshChecks.ts` `useMeshChecks`, on the realtime topic
`needs-you:mesh_checks`; kind `mesh-check` in `lib/needsYou.ts`), so the bell counts it,
the page toasts it and a hidden tab notifies the OS, as for the other kinds. The row's
"Show findings…" opens `components/print/MeshCheckDialog.tsx`, a dialog the shell owns
(`useMeshCheckDialog`). It shows the print dialog's own `AnalyzerPanel`, fed the stored
report of `GET /render-checks/{output_id}` through the panel's `analysis` prop, so a
finding is suppressed there as in the print dialog and nothing is measured again. For a
check with `older_analysis` it says the counts are from an earlier version of the check
and shows no panel (`MESH_CHECK_OLDER_TEXT`); a `pending` or `failed` check says only
that. Its
actions: "Open the print dialog" (the output's `PrintPicker`), "Turn on Repair the
mesh" (the model's remembered choice `repair_mesh`, #10166) and "Dismiss notice".
Tests: `components/activity/NeedsYou.test.tsx`, e2e `e2e/mesh-check.spec.ts` (phone
width, and Bambuddy's sandboxed frame); mocks `mocks/features/renderChecks.ts`.

The setting `render_mesh_check` (on by default) turns the check off. The routes are
`api/render_checks.py`: `GET /render-checks` lists the notices that wait,
`GET /render-checks/{output_id}` answers the output's check and one plate's findings
from the kept analysis, and `POST /render-checks/{output_id}/dismiss` closes a notice
(`dismissed` is false when none waited). The check a read answers names the output
asked for. An output saved less than `LEFT_PENDING` ago whose check has no row yet
reads as `pending` (`RenderChecks.of_output`): its `output.created` is still on its
way to the listener.
The check starts from a saved output and not from a bare render job, because the kept
analysis, the decisions' scopes and the print dialog are all keyed by a saved output.

**The assistant.** The agent's `get_output` and `render_model` (with `save_output`)
answer the check as `mesh_check` (`agent/src/tools/meshChecks.ts` `meshCheckOf`): the
state, `pending` while the check runs, `older_analysis` with a note for a check of an
older analysis version, and the findings of the kept analysis. A check
that cannot be read is said there and does not fail the tool. `get_render_job` says that
a finished job is checked once it is saved. `list_mesh_checks` lists the notices that
wait and `dismiss_mesh_check` closes one (`agent/test/meshChecks.test.ts`).

## Code

- UI: `frontend/src/components/PrintPicker.tsx:370` (design notes `:141-163`), steps in
  `frontend/src/components/print/`, `frontend/src/components/FilamentPicker.tsx:358`,
  `frontend/src/components/print/PreviewPane.tsx:209`, `ToolpathScene.tsx`,
  `AnalyzerPanel.tsx:310`.
- Routes: `backend/scadbuddy/api/printing.py:269` (`/print`: run `:1002`, check `:1435`,
  preview slice `:1484`, choices `:1719`), `backend/scadbuddy/api/process_values.py:29`,
  `backend/scadbuddy/api/filament_profiles.py` `router`, `backend/scadbuddy/api/analyzers.py:103`.
- Planning: `backend/scadbuddy/bambuddy/print_run.py` (`PrintRunRequest.overrides` `:493`,
  `plan_run` `:3646`, overrides merged `:3926-3938`).
- Slicing: `backend/scadbuddy/workflows/slicing.py:182`,
  `backend/scadbuddy/slicing/presets.py:324`, `workers/rust/crates/sb-slicer/src/runner.rs:103-135`;
  Bambuddy's slicer through `backend/scadbuddy/bambuddy/dispatch.py`.
- Background slice follow: `backend/scadbuddy/preview_follow/follows.py:69`.
- Prime-tower conflict check before slicing, with a one-click move: `backend/scadbuddy/bambuddy/tower_check.py:233`,
  `frontend/src/components/print/TowerConflictNotice.tsx:38`.
- Analyzers: `backend/scadbuddy/analyzers/runner.py:141`.

## Data

- Tables: `print_runs`, `print_preview_slices`, `print_slice_starts`, `native_slices`,
  `model_print_choices`, `analyzer_decisions`; `held_local_presets` was dropped in #7275.
- Blob keys: `slice-<file>-<digest>` and kind `slice` blobs.
- Settings: `slicer_backend`, `printer_print_options`, `printer_bed_types`,
  `printer_plates`.

## Tests

- Backend: `backend/tests/api/test_print_run_choices.py` (the check, its pending
  answers among them), `backend/tests/test_print_workflow.py`, `test_print_native_workflow.py`,
  `test_slice_replay.py`, `backend/tests/slicing/`, `backend/tests/api/test_slice_workflow.py`,
  `backend/tests/analyzers/`, `backend/tests/printers/test_virtual_dispatch.py` (virtual
  printers).
- Rust: `workers/rust/crates/sb-slicer/tests/`.
- e2e: `frontend/e2e/print.spec.ts`, `print-nozzle-plan.spec.ts`.

## Limits and known issues

- Every dialog setting as a remembered choice:
  [#6219](https://github.com/eh-homelab/ScadBuddy/issues/6219); settings per object and
  part: [#6253](https://github.com/eh-homelab/ScadBuddy/issues/6253).
- Bambu Cloud user presets are not offered on a native run
  ([#5113](https://github.com/eh-homelab/ScadBuddy/issues/5113)).
- Off S3, the native slicer's output goes through the API's internal blob route; on S3
  it is a presigned POST of a staging object, bounded at `MAX_SLICED_BYTES` by its policy ([#4231](https://github.com/eh-homelab/ScadBuddy/issues/4231), [#10768](https://github.com/eh-homelab/ScadBuddy/issues/10768)).
- Analyzers beyond the built-ins are [#284](https://github.com/eh-homelab/ScadBuddy/issues/284).
- Accepted analyzer fixes go with a single print, with each file of a batch's Queue all
  ([#9479](https://github.com/eh-homelab/ScadBuddy/issues/9479)), and with a quote and an
  order item's print ([#9492](https://github.com/eh-homelab/ScadBuddy/issues/9492)). An
  item's print sends the fixes in Checks only when the person changed them in the dialog
  and they are not the quote's; otherwise it prints with the quote's
  ([#9545](https://github.com/eh-homelab/ScadBuddy/issues/9545)).
- A copy handed to a queue virtual printer is followed only once the target starts it
  ([#9500](https://github.com/eh-homelab/ScadBuddy/issues/9500)). Until then the run
  shows it as queued in Bambuddy's queue, not its place there. Its spool use is booked on the
  spools that the run mapped at the hand-over. When Bambuddy maps other trays at its
  start (its virtual printer's "Force color match", or options it did not take), the
  booking does not see that. A copy that does not start within `LAN_WAIT_BOUND`
  (deleted from Bambuddy's queue, say), or a wait that fails, ends the follow: the
  copies it never saw start leave the progress, and the run stays succeeded
  ([#9834](https://github.com/eh-homelab/ScadBuddy/issues/9834)). Another print of the
  same name after the hand-over (a reprint in Bambuddy of this file) still counts as the
  copy's start.
