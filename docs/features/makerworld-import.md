# MakerWorld import

## What it does

Paste a MakerWorld model link and import its 3MF into the print library, ready to print
through the print dialog.

## How it works

ScadBuddy holds no MakerWorld credential: the download goes through Bambuddy's own
MakerWorld routes with the Bambuddy key. On the native library the file is then copied
into ScadBuddy's library (identical bytes are skipped). The import is the
`makerworld_import` operation on `library`. The run tries a quick Bambuddy failure again
(`IMPORT_TRIES`), never a timed-out one, and that failure is then final. Temporal tries the
run again only after a lost worker or a crash (`RUN_ATTEMPTS`), and all its attempts
together end within `IMPORT_TIMEOUT` (the kind's `run_total`, #8734), so the browser's
follow of the operation outlasts the import.

The library page offers "From MakerWorld…" beside "Upload…" when `/makerworld/status`
answers `can_download` true; with no Bambuddy (409), no Bambu Cloud sign-in or a failed
read it offers nothing (#8585). Its dialog takes a link, shows the design and its print
profiles (the one the link names picked first, else MakerWorld's first), and imports the
picked one into the folder the page shows: `folder_id` on the native library,
`bambuddy_folder_id` on Bambuddy's (the resolve's `library` says which). It follows the
operation until the file is in the library, then links to it. A failed import keeps the
pick; the next Import starts a new one under a new `Idempotency-Key`, unless the failure
may still have run (`api/client.ts` `mayHaveRun`), which the same key follows. The dialog shows no
MakerWorld picture, since the page's CSP `img-src` allows only its own origin.

## Code

- Routes: `backend/scadbuddy/api/makerworld.py` (`/makerworld/status` `:48`, `/resolve`
  `:68`, `/import` `:126`).
- Operation: `backend/scadbuddy/makerworld/operations.py` (`KIND` `:33`),
  `backend/scadbuddy/makerworld/imports.py:35`.
- Agent tools: `agent/src/tools/makerworld.ts`.
- UI: `frontend/src/components/library/MakerWorldImportDialog.tsx`, opened from
  `frontend/src/pages/LibraryPage.tsx` `WhereHeader`.
- Background: [`docs/makerworld/`](../makerworld/makerlab-protocol.md).

## Data

- The print library (`library_files` or Bambuddy's); no table of its own.

## Tests

- Backend: `backend/tests/api/test_makerworld.py`, `test_makerworld_fixtures.py`.
- Frontend: `frontend/src/components/library/MakerWorldImportDialog.test.tsx`; mocks
  `frontend/src/mocks/features/makerworld.ts` (`setMakerWorldStatus`,
  `setMakerWorldImportDelay`).

## Limits and known issues

- Depends on Bambuddy's MakerWorld support and its key; there is no direct client.
