# Prints, history and the print watcher

## What it does

History (`/history`, the nav item "History") is one list in two parts: Happening (what
prints now, then what waits in the queue) and Happened (the finished prints, newest first;
`liveJobs.ts` `historyParts`), with each print's photos, videos and timelapse. A model's
Prints tab shows the same parts for that model: its printing jobs, but not the queue. A print's page is
`/history/<archive id>` and a queue item's `/history/queue/<item id>`; an old `/prints…`
address redirects there with its path, query and hash (`frontend/src/pages/movedPrints.tsx`). A print ScadBuddy did not start can be linked to a model or to a
file of ScadBuddy's own library by hand (**Import print**, `backend/scadbuddy/api/print_imports.py:101`), and the print watcher does it with no user step for prints
seen on Bambuddy or on LAN-only printers. Print again opens the print dialog on a past
print's own sliced file, else on its output or library file, seeded with that print's
printer, plate, spools, options and slicer settings (`PrintDetail.print_again`, #9480), and
runs a print run like every other print. See README
["The print watcher"](../../README.md#the-print-watcher-4699).

## How it works

History reads Bambuddy's archives plus ScadBuddy's own run records. The watcher is a
housekeeping sweep (`housekeeping_auto_import_prints`) that links new archives to
models; a LAN job start nudges it at once. LAN-only printers' jobs come from
`printer_reports` through the `LanAutoImport` workflow.

## Code

- UI: `frontend/src/pages/PrintsPage.tsx` (`PrintsPage`), `PrintDetailPage.tsx`, `QueueItemPage.tsx`,
  `frontend/src/components/prints/` (LiveJobItem, PrintQueue, PrintHistory,
  UnsortedImports, ImportPrintDialog); Print again is `PrintDetailPage.tsx` opening
  `frontend/src/components/PrintPicker.tsx` with `again`.
- Routes: `backend/scadbuddy/api/print_history.py` (`/prints`; Print again's file and seed:
  `_print_again`, `_again_seed`),
  `backend/scadbuddy/api/print_imports.py:92`, `backend/scadbuddy/api/print_attachments.py:49`,
  `backend/scadbuddy/api/farm.py:31`.
- Watcher: `backend/scadbuddy/print_watch/sweep.py`, `nudge.py`, `lan.py:298`;
  `backend/scadbuddy/workflows/lan_auto_import.py:80`.

## Data

- Tables: `print_runs`, `print_outcomes`, `print_imports`, `print_auto_imports`,
  `print_auto_import_failures`, `print_lan_imports`, `lan_print_archives`,
  `print_attachments`, `print_reprints`, `output_last_prints`.
- Settings: `print_auto_import`, `print_auto_import_sources`,
  `print_auto_import_skip_printers`.

## Tests

- Backend: `backend/tests/test_print_watch*.py`, `backend/tests/api/test_print_progress.py`.
- e2e: `frontend/e2e/print-history.spec.ts`, `print-detail.spec.ts`,
  `import-print.spec.ts`, `output-rename.spec.ts`.

## Limits and known issues

- None tracked in code comments.
