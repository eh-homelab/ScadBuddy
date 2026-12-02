# Prints, history and the print watcher

## What it does

The Prints page shows what is printing now, the queue and the history, with each print's
photos, videos and timelapse. A print ScadBuddy did not start can be linked to a model or to a
file of ScadBuddy's own library by hand (**Import print**, `backend/scadbuddy/api/print_imports.py:101`), and the print watcher does it with no user step for prints
seen on Bambuddy or on LAN-only printers. Print again re-runs a past print. See README
["The print watcher"](../../README.md#the-print-watcher-4699).

## How it works

History reads Bambuddy's archives plus ScadBuddy's own run records. The watcher is a
housekeeping sweep (`housekeeping_auto_import_prints`) that links new archives to
models; a LAN job start nudges it at once. LAN-only printers' jobs come from
`printer_reports` through the `LanAutoImport` workflow.

### Stacks: how a group is counted

`GET /api/v1/print-groups?by=file|family` (`backend/scadbuddy/api/print_groups.py`
`list_print_groups`) returns one row per group of copies, and `GET /api/v1/prints?group=<key>`
lists one group's copies. The group keys are in `backend/scadbuddy/bambuddy/print_groups.py`.

- The groups come from one read of every linked print's subject
  (`PrintLinkStore.grouping_rows`), ordered by each group's newest linked archive. That
  archive id is the group's `newest_archive_id`, and the last group's is the next cursor.
- Each group reads its newest `MAX_COUNTED` copies from Bambuddy and applies the list's
  filters to each copy (`print_history.matches`). A group with more copies than that
  says `counted_all: false`, and its counts are of those newest copies. A group with no
  matching copy is left out.
- One request reads at most `MAX_GROUP_ARCHIVES` archives. When the next group would
  pass it, the page ends with a cursor, so a page can be short, as a `/prints` page can.
- A library group looks for its reprints made inside Bambuddy (`scan_library_by_hash`)
  before it counts, as its `?group=` list does, and a first page makes the same links as
  the first page of `/prints`. So a stack counts the copies its `?group=` list pages
  through (`test_a_library_stack_counts_what_its_copy_list_lists`).
- Queued copies are the pending queue items ScadBuddy queued (`PrintLinkStore.jobs`),
  counted when no filter is set (`test_a_filtered_stack_counts_no_queued`). `total` is
  the counted copies plus the queued ones.

## Code

- UI: `frontend/src/pages/PrintsPage.tsx:38`, `PrintDetailPage.tsx`, `QueueItemPage.tsx`,
  `frontend/src/components/prints/` (NowPrinting, PrintQueue, PrintHistory,
  UnsortedImports, ImportPrintDialog), `frontend/src/components/PrintAgainDialog.tsx:30`.
- Routes: `backend/scadbuddy/api/print_history.py:113` (`/prints`, reprint `:1637`),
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
