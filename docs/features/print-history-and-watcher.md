# Prints, history and the print watcher

## What it does

History (`/history`, the nav item "History") is one list in two parts: Happening (what
prints now, then what waits in Bambuddy's queue, then ScadBuddy's own prints that wait to start) and Happened (the finished prints, newest first;
`liveJobs.ts` `historyParts`), with each print's photos, videos and timelapse. A model's
Prints tab shows the same parts for that model: its printing jobs and waiting prints, but not
Bambuddy's queue. A print's page is
`/history/<archive id>` and a queue item's `/history/queue/<item id>`; an old `/prints…`
address redirects there with its path, query and hash (`frontend/src/pages/movedPrints.tsx`). A print ScadBuddy did not start can be linked to a model or to a
file of ScadBuddy's own library by hand (**Import print**, `backend/scadbuddy/api/print_imports.py:101`), and the print watcher does it with no user step for prints
seen on Bambuddy or on LAN-only printers. Print again opens the print dialog on a past
print's own sliced file, else on its output or library file, seeded with that print's
printer, plate, spools, options and slicer settings (`PrintDetail.print_again`, #9480), and
runs a print run like every other print.

A print over the LAN that has not started has its own row (#11777,
`frontend/src/components/prints/WaitingPrintItem.tsx`): the print, its printer, what it waits
for (a spool, a busy printer, a clear plate, an answer about supports), and the run's controls
(`LanRunControls`), which stop what has not started. The rows come from
`GET /api/v1/print/runs/waiting` (`backend/scadbuddy/api/printing.py` `get_waiting_prints`),
which reads ScadBuddy's records and the printers' stored reports, so they show with no press of
"Show Bambuddy's queue". A model's Prints tab lists that model's. A filter hides them.

**Earlier** and **Later** change which of one printer's waiting prints starts first (#11779,
`PUT /api/v1/print/runs/waiting/order`, stored as `print_runs.lan_order`). The printer's card
offers "Plate is clear" for the first one; on a row further down it starts that row's print,
because it names one run. A run of several copies that starts its next copy
with no one asked (`lan_require_plate_clear` off) gives way to a print put before it, and asks
for a clear plate after that print (`backend/scadbuddy/printers/print_activities.py`
`lan_give_way`). A print that waits for a spool, or for an answer about supports, holds up none
behind it: the card shows the controls of the next one that waits for neither. A model's Prints
tab does not offer the buttons.

**Group by** (None, Same file, Family; `?group=file|family`, remembered in
`scadbuddy.prints.group`, #9561) stacks Happened while Happening stays flat. Same file is
one output or one library file; Family is a template, its duplicates through `upstream`
and their copies. A collapsed stack (`frontend/src/components/prints/PrintStack.tsx`)
shows the newest copy's cover, a bar of done, failed and cancelled, printing and queued
copies, the totals (a dash where the records give no success, average or filament, and
the copies of unknown outcome named), and a chip per printer; it expands in place to its
copies, and a copy with an archive links to its print. A filter applies before grouping.
The stacks come from core's Go routes `GET /api/v1/print-groups` and
`GET /api/v1/print-groups/{key}/copies` (area `print-groups`, typed by hand in
`frontend/src/api/printGroups.ts`), over ScadBuddy's own print records. Where core
answers 404, History stays flat and hides Group by once a grouped read has answered 404. See README
["The print watcher"](../../README.md#the-print-watcher-4699).

A print's page has a **Source file** section (#9603,
`frontend/src/components/prints/PrintSourceFile.tsx`): a person links the print to the file
of ScadBuddy's own library it was printed from, changes the file or removes the link, through
the library file picker. The file's details then list the print ("Source of Print #N"). Only
a native file that is not a print's own copy can be linked. The link does not change the
print's own record (`library_file_id`); the record's file is offered as the suggestion when a
link can take it (the answer's `recorded_linkable`: a native file, not in the trash, that is
not a print run's copy, while the library is native). The
agent's tool for it is `set_print_library_file`. Where core does not serve the area
`print-library-file`, the section is left out, and so it is on Bambuddy's library while no file
is linked (the answer's `native`).

A printing row (a printer's working or paused job) has a Camera | Model switch under its
picture when its printer's camera can be shown (`frontend/src/components/prints/JobMedia.tsx`, #9561). It starts on the choice
stored in `localStorage` under `scadbuddy.prints.jobView`, which is Model until one is
made; a switch changes that row and the stored choice. Model is the plate's render, with a
3D view when the print has a preview (`PrintSummary.preview_glb_url`, the detail's
`preview_glb` file). Camera is offered on the terms of the printer's page (see
[printer-cameras.md](printer-cameras.md) "Live view"); its stream plays while the row is on
screen (`frontend/src/lib/useOnScreen.ts`) and stops when the row leaves it.

## How it works

The flat list of Happened (`GET /api/v1/prints`) has two handlers. Python's
(`backend/scadbuddy/api/print_history.py` `list_prints`) reads Bambuddy's archives plus
ScadBuddy's own run records, and answers 409 with no Bambuddy configured. Core's area
`prints-list` (`tools/go/core/internal/printgroups/prints.go`, #10002) answers the same
`PrintPage` from ScadBuddy's own records only, with no Bambuddy: the copies the stacks
read that started, newest first, with an archive or not (#10126); a queued copy is no row
of it, whatever `status` asks. A fact only Bambuddy's archive holds is empty there
(`has_timelapse` false, `run_count` 0, `params_diff` null, the cover the output's
thumbnail, never a photo). Each row has a stable `id`, the copy's (`archive:<archive id>`,
`lan:<run>:<start>`), and an `archive_id` that is null for a LAN start no archive records;
it names its `run_id` too. Python's rows always have an archive, and their `id` is
`archive:<archive id>`. History keys its flat rows on `id`
(`frontend/src/components/prints/PrintHistory.tsx`, `PrintItem.tsx`). A row with no archive
has no link to a print page and no media lightbox, as a stack copy with none; the rest of
the row shows as any other. A printing row with no archive takes its printer's working job
by its `run_id` (`liveJobs.ts` `printOf`). Its cursor is its own: one in the shape Python
gives (an archive id) reads as no cursor and answers the first page, whose rows the
History page already shows drop out by `id` or archive id; any other cursor it did not give
is a 422. Where core does not serve the area, the path goes on to Python.

The Printers page reads the same list for a printer that works no job (#9611,
`frontend/src/components/printers/LastJob.tsx`): its card names the newest print of that
printer (`?printer=<registry id>&limit=1`, records only), how it ended when it did not
succeed, and when it ended. Where core does not serve the area, Python refuses the read and
the card shows no last job.

On the hot path's backends (`frontend/src/lib/printerRegistry.ts` `nativeBackends`, #10142)
History reads the list with the header `X-ScadBuddy-Records-Only: 1`
(`frontend/src/api/client.ts` `RECORDS_ONLY_HEADER`). Core ignores the header and
answers as above, so the list shows at once. Python's handler answers that read 404 before
it opens a Bambuddy client (`print_history.py` `RECORDS_ONLY_HEADER`). History then shows
only the printers' working jobs and the button "Show Bambuddy's queue and print history",
and once it is pressed it reads the list with no header. In both cases Bambuddy's queue
(`/api/v1/farm/queue`, `/farm/stats`) and Import print wait for the button, which reads
"Show Bambuddy's queue" while the list shows. On other backends History sends no header
and reads the queue and the list at once.

The watcher is a housekeeping sweep (`housekeeping_auto_import_prints`) that links new archives to
models; a LAN job start nudges it at once. LAN-only printers' jobs come from
`printer_reports` through the `LanAutoImport` workflow.

The source file link (#9603) is a row of `library_file_associations`: the file is the
`source_of` the target `archive:<archive id>`, at most one per print (a partial unique
index). Core's area `print-library-file` (`tools/go/core/internal/printgroups/libraryfile.go`)
serves `GET` and `PUT /api/v1/prints/{archive_id}/library-file`; a PUT of
`{"library_file_id": null}` removes the link, and one of another file replaces it. The
refusals and the body are in [core's README, "Print library file"](../../tools/go/core/README.md#print-library-file-9603).
A trigger on `print_links` removes the link when the print's last `print_links` row goes.
The file's associations list (Python's `GET /print/library/{id}/associations`) shows the
link, and its `DELETE` removes it.

Stacks (#9561): core's area `print-groups` groups the history by the same file or by
template family, with each group's counts, and lists one group's copies. It reads only
ScadBuddy's own records (`print_links`, `print_sends`, `print_runs`, `print_outcomes`,
`lan_print_archives`, `filament_spool_events`), never Bambuddy. A fact those records lack
is null, or the status `unknown`. What a copy is, and what is unknown, is in
[core's README, "Print groups"](../../tools/go/core/README.md#print-groups-9561).

## Code

- UI: `frontend/src/pages/PrintsPage.tsx` (`PrintsPage`), `PrintDetailPage.tsx`, `QueueItemPage.tsx`,
  `frontend/src/components/prints/` (LiveJobItem, PrintQueue, PrintHistory,
  UnsortedImports, ImportPrintDialog, JobMedia, MeshPreview); Print again is `PrintDetailPage.tsx` opening
  `frontend/src/components/PrintPicker.tsx` with `again`.
- Routes: `backend/scadbuddy/api/print_history.py` (`/prints`; Print again's file and seed:
  `_print_again`, `_again_seed`; the 3D preview's URL: `_preview_glb_url`),
  `backend/scadbuddy/api/print_imports.py:92`, `backend/scadbuddy/api/print_attachments.py:49`,
  `backend/scadbuddy/api/farm.py:31`; stacks: `GET /api/v1/print-groups` and
  `…/{key}/copies` in `tools/go/core/internal/printgroups` (Go only); the flat list's Go
  copy: `tools/go/core/internal/printgroups/prints.go`; the source file link:
  `tools/go/core/internal/printgroups/libraryfile.go`, typed by hand in
  `frontend/src/api/printLibraryFile.ts` and `agent/src/api/printLibraryFile.ts`, and the
  agent's `set_print_library_file` in `agent/src/tools/print.ts`.
- Watcher: `backend/scadbuddy/print_watch/sweep.py`, `nudge.py`, `lan.py:298`;
  `backend/scadbuddy/workflows/lan_auto_import.py:80`.

## Data

- Tables: `print_runs`, `print_outcomes`, `print_imports`, `print_auto_imports`,
  `print_auto_import_failures`, `print_lan_imports`, `lan_print_archives`,
  `print_attachments`, `print_reprints`, `output_last_prints`, and
  `library_file_associations` for a print's source file (migration
  `20261222T1452Z_print_library_file_link.sql`).
- Settings: `print_auto_import`, `print_auto_import_sources`,
  `print_auto_import_skip_printers`.

## Tests

- Backend: `backend/tests/test_print_watch*.py`, `backend/tests/api/test_print_progress.py`,
  `backend/tests/api/test_print_history.py`.
- Go: `tools/go/core/internal/printgroups/*_test.go` (the source file link:
  `libraryfile_test.go`), `tools/go/core/print_groups_test.go`.
- Unit: `frontend/src/components/prints/JobMedia.test.tsx`, `frontend/src/lib/useOnScreen.test.ts`,
  `frontend/src/pages/PrintsPage.test.tsx`, `frontend/src/pages/PrintDetailPage.test.tsx`
  ("the print's source file"), `frontend/src/components/library/RelatedAssociations.test.tsx`.
- Agent: `agent/test/libraryAssociations.test.ts` ("a print's library file").
- Backend: `backend/tests/api/test_library_associations.py`
  (`test_a_print_linked_to_the_file_is_listed_and_removed`).
- e2e: `frontend/e2e/print-history.spec.ts`, `print-detail.spec.ts`,
  `import-print.spec.ts`, `output-rename.spec.ts`.

## Limits and known issues

- None tracked in code comments.
