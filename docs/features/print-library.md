# Print library, search, copies and batches

## What it does

Browse and print files already in the print library (Bambuddy's, or ScadBuddy's own
"native" library with a 30-day trash) through the same print dialog: a copy is laid out
for the nozzle side, spools are chosen and the copy is filed in the project's folder.
Search the library, copy files between Bambuddy's library and the native one, print
several files as a batch, and mount the library on a desktop with `bambuddy-fs`. User
guide: [Library](../user-guide.md#library).

## How it works

The stored setting `library_backend` picks Bambuddy's library or the native one
(`library_folders`, `library_files`, bytes in the blob store). Both answer through one read
protocol (`backend/scadbuddy/print_library/reads.py:1-4`). Printing a library file is a
`PrintRun` like any other ([workflows.md](../architecture/workflows.md#print-to-the-h2c)).
Copies between libraries run as the `LibraryCopy` workflow on `library`. A batch's Queue all
runs as core's `PrintBatch` workflow (#9479), which starts each kept file's library run in
turn with the step's saved request, its accepted analyzer fixes included; the dialog reads
the batch again while its `queueing` is true. When Temporal does not answer, `queueing` is
true, and `DELETE /print/batches/{id}` refuses (409) while the workflow runs or Temporal
cannot tell, so the workflow never loses its batch mid-run (#9573). Queue all claims the
batch's row (`print_batches.queue_claims`) before it calls Temporal, and the delete goes
ahead only while no claim has landed since it read the batch, so a Queue all sent during a
delete either finds no batch or keeps it (#9737). A start that Temporal did not answer
stays unsure (`print_batches.queue_unanswered`), and the delete refuses (409) until
`api/print_batches.py` `QUEUE_UNSURE` after the newest claim, even when a later Queue
all's start was answered. Neither holds a pool connection while Temporal answers (#9754).
Queue all remembers a started file's step choices, and its printer's plate, only over
values remembered no later than the step was saved, and dates them by the step, so a later
step's plate replaces an earlier step's (#9762).

Ranked search (#7336) is Go core's `GET /api/v1/library/search` (area `library-search`,
`tools/go/core/internal/librarysearch`), for the native library only. Each word of the query
must match a file's name, a folder of its path, its model's name or a model tag: as a word
start, inside a word, or, from 3 characters, close to a word by pg_trgm's `word_similarity`
([pg_trgm](https://www.postgresql.org/docs/18/pgtrgm.html)). The best match ranks first;
recency, then print count, break ties. Filters: type (3MF, STL, sliced), folder (with its
subfolders), printed or never printed, and the trash. A cursor pages it. Each hit names the
spans each word matched (code points, so the client highlights what the server scored), its
folder path, size, dates, sha256, print count, model and the other files with the same bytes.
On Bambuddy's library the route answers 409 `library_not_native`, and where core does not
serve the area, 404 with no reason; clients then use Python's name-only
`GET /print/library/search`. The README in `tools/go/core` gives the parameters and the score.
Project ranking waits for projects.

The dialogs that take a library file (Import print, Open a mesh as a model, Add order item, a
storefront listing's file, a flow's library field, Associate, a print's source file) choose it with one picker (#7337,
`frontend/src/components/library/LibraryFilePicker.tsx`). It lists the caller's suggestions, the
files chosen before in this browser and the ranked search's best matches, with the matched words
marked in the name, folders, model and tags. `type:3mf`, `type:stl`, `type:sliced`, `printed` and
`-printed` in the field, or the chips beside it, filter. Each row has the picture (or a type
glyph), the name, the folder path (the folder that tells same-name files apart in bold), type,
size, age, print count and model. A chosen file is checked again when the window gets focus back,
and shown as removed or replaced when it is gone.

An upload or a copy of library files (the operations `library_file_upload` and
`library_file_copy`) is tried again when an attempt fails or times out. In the native library
each file it makes keeps its operation's key (`library_files.made_by`, from
`operations/kinds.py` `made_by`), so a later attempt answers the file an earlier one made.
Bambuddy's library keeps no such key, so there only the first attempt uploads or copies, and
a later one refuses with 409 and asks the person to look in the folder (#8734). An upload's
attempt that failed before it reached Bambuddy (while it copied the stored bytes to send) is
recorded in the run's heartbeat, and the next attempt uploads (`operations/kinds.py`
`before_the_effect`, #10661). Each attempt writes to the library its check read: when the
library in use changed since, the attempt refuses with 409 rather than make the file in the
other one (`library/library_file_operations.py` `same_library`, #10661).

## Code

- UI: `frontend/src/pages/LibraryPage.tsx`, `frontend/src/components/library/`,
  `frontend/src/components/BatchPrintDialog.tsx:65`.
- Routes: `backend/scadbuddy/api/library_print.py:196` (`/print/library`: search `:371`,
  run `:1354`, progress `:1481`, upload `:679`), `backend/scadbuddy/api/library_copy.py`,
  `backend/scadbuddy/api/print_batches.py:52`.
- Native library: `backend/scadbuddy/print_library/native.py`, `store.py`, `copies.py:145`,
  `sweep.py`; workers read it through `print_library/remote.py`.
- Search: `backend/scadbuddy/library_search/index.py:51` (an in-memory snapshot of
  Bambuddy's library, fresh for 30 s), `backend/scadbuddy/bambuddy/library_listing.py:187`.
  Ranked search: `tools/go/core/internal/librarysearch` (route, SQL, spans), the trigram
  indexes `backend/scadbuddy/migrations/20261216T0030Z_library_search_trigram.sql`, the
  clients `frontend/src/api/librarySearch.ts` and `agent/src/api/librarySearch.ts`
  (`search_library`), the mock `frontend/src/mocks/features/librarySearch.ts`.
- Copies: `backend/scadbuddy/print_library/copy.py`, `backend/scadbuddy/workflows/library_copy.py:68`.
- Desktop mount: `tools/go/bambuddy-fs` ([README](../../tools/go/bambuddy-fs/README.md)).

## Data

- Tables: `library_folders`, `library_files`, `library_copies`, `library_copy_files`,
  `copy_leases`, `print_batches`, `print_batch_items`.
- Blob keys: `library-file-<id>`, `library-copy-<hash>`, `library-<id>`.
- Settings: `library_backend`.
- Extension: `pg_trgm`, with GIN trigram indexes on the lowered file and folder names.

## Tests

- Backend: `backend/tests/print_library/`, `backend/tests/api/test_print_library.py`,
  `test_library_cop*.py`, `test_print_batches.py`, `backend/tests/bambuddy/test_library_search.py`,
  `backend/tests/test_library_copy_replay.py`.
- Ranked search: `tools/go/core/internal/librarysearch/*_test.go`,
  `tools/go/core/library_search_test.go`, `agent/test/libraryPrint.test.ts`,
  `frontend/src/mocks/features/librarySearch.test.ts`.
- The picker: `frontend/src/components/library/LibraryFilePicker.test.tsx`, `libraryPick.test.ts`.
- e2e: `frontend/e2e/library.spec.ts`.
- `bambuddy-fs`: its Go tests and the live mounts in the `image` CI job
  (`.github/scripts/bambuddy-fs-live.sh`).

## Limits and known issues

- Copying the blob store between backends from Settings:
  [#4083](https://github.com/eh-homelab/ScadBuddy/issues/4083),
  [#3820](https://github.com/eh-homelab/ScadBuddy/issues/3820).
