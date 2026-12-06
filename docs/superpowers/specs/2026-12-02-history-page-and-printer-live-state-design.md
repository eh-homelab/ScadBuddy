# History page, stacks, and live printer state on Printers

Status: approved by the owner, 2026-12-02 (session 30aca6dc).

## Intent

`/prints` mixes two things: the printers' live state (the "Printers now" strip:
state, HMS errors, camera, "clear the plate", run controls) and the print history.
The owner wants:

- `/prints` to become **History**. It keeps the queue: queued and printing jobs are
  part of history in a different state. "Happening" (queued, printing) and
  "Happened" (finished, failed, cancelled) are the two parts of one list.
- The live printer state (HMS errors, camera, and the rest of the strip) to move to
  the **Printers** page, in a good layout.
- A better history: **stacks** (grouping). The use case is printing 100 copies of
  one thing on several printers and checking the run at a glance.
- A printing job to switch between its **live video** and its **model**.

## The owner's rulings (2026-12-02)

- Live state moves to Printers. History keeps the queue and the printing jobs.
- Stacking means grouping. Two group levels: the same file, and the family
  (lineage plus every copy). The owner is flexible on the details.
- A collapsed stack shows option A from the mockups: a progress bar and a tally
  per printer. The checkerboard and dot-strip options were not chosen.
- A printing row switches between Camera and Model ("generally, but yes": the
  render and the 3D view).
- "Build it. It's fine. Approved." The owner did not pick a Printers layout, so the
  layout is the designer's call (below).

## Approaches

### History grouping

- **Group on the server (chosen).** A new grouped query returns one row per group
  with its counts. A stack's counts cover every copy, not only the loaded pages.
- **Group in the browser over the loaded pages.** No API work, but the history is
  paged by cursor (`PrintPage.next_cursor`), so a stack shows only the copies on
  the loaded pages and its counts are wrong. Rejected.

### Printers layout (designer's call)

- **List and selected printer (chosen).** A list of the printers on the left (state
  dot, progress, HMS count, "clear the plate"), and the selected printer's detail on
  the right: one large live camera, state, HMS errors, run controls and the AMS
  slots. Only one live stream at a time. The layout has room for the HMS text, and
  the list shows which printer needs attention. On a narrow screen: the list, then
  tap into the detail. The selected printer is in the URL (`/printers/:id` or a hash,
  which `printerCardPath` already uses).
- **Camera-first cards, two per row.** Simple, but with many printers the page
  carries many streams. Rejected.
- **A wall of tiles with camera stills.** A good overview, but it adds a level of
  navigation. Rejected for now.

## Design

### Navigation and routes

- The nav item "Prints" becomes "History". The route becomes `/history`, and
  `/prints` (with its query string) redirects to it. Links to `/prints/...` detail
  pages keep working: either the detail routes move under `/history/...` with
  redirects, or they stay. The builder decides and keeps every old link working.
- The model's Prints tab (`TemplatePrintsPage`, `/m/:slug/prints`) keeps its route
  and gets the same list and grouping.

### Printers page

- Everything `PrinterStrip` (`components/prints/NowPrinting.tsx`) shows moves to
  `/printers`: state, progress, a stale or failed read, HMS errors, "clear the
  plate", native run controls, and the camera (`LivePlayer`). The camera is inline
  in the detail panel, not a dialog.
- The AMS and slot UI that is on `/printers` today (`components/printers/PrinterCard.tsx`,
  spec `2026-11-30-printers-page-slots-design.md`) stays and goes into the detail
  panel. Its behaviour does not change.
- There are two components called `PrinterCard`, in `NowPrinting.tsx` and in
  `components/printers/`. The move ends with one.
- HMS errors: each shows its code and text. Translating HMS codes and the search
  link are #9457. Leave a clear place for them, but they are not in scope.
- History loses the strip. History's printing rows link to their printer on
  `/printers`.

### History list

- One list. "Happening" is first: printing, then queued. "Happened" follows, newest
  first. The existing filters (`PrintFilterBar`) and views (cards, list) stay.
- **Group by:** None (default), Same file, Family. The choice is in the URL query,
  as the other filters are (`lib/printsQuery.ts`), and the last choice is remembered
  as the view is.
  - **Same file:** the same `output_id` (one unsliced 3MF), or the same
    `library_file_id` for a library print. A print with neither stands alone.
  - **Family:** every print of a template, of every version and parameter set, plus
    the templates related to it through `upstream` (a duplicate records its source
    template as `upstream`, `api/models.py` `duplicate_model`): the root template and
    every copy of it, and copies of copies. Library prints group by library file.
- **Collapsed stack** (mockup option A):
  - the render of the newest copy, the group's name, and its level ("same file" or
    "family");
  - a progress bar: done, failed, printing, queued;
  - the totals: done, failed, printing, queued, success %, average print time,
    filament used;
  - one chip per printer: its done and failed counts, and a marker when it prints a
    copy now.
  - The total is every copy in the group, happened and happening. There is no target
    count.
- **Expanded stack:** a click expands it in place. Its copies show in the list's
  order (happening first, then happened, newest first), as ordinary rows.
- A filter applies before grouping: a stack shows only the copies that match.

### Camera | Model on a printing row

- A printing row (in the flat list and in an expanded stack) has a switch: **Camera**
  or **Model**. It starts on Model. The page remembers the last choice.
- Model shows the plate's render (today's `JobPicture`). When the print has a 3D
  preview (`preview_glb` file kind), a click opens the 3D view.
- Camera shows `LivePlayer` for that printer. Only one stream plays per row, and a
  row that leaves the screen stops its stream.

### Backend

- A grouped history query: one row per group with its key, level, name, cover and
  the counts above, paged by cursor, sorted by the newest activity in the group, and
  with the same filters as `GET` prints (`list_prints` in
  `backend/scadbuddy/api/print_history.py`). Its copies come from the existing list
  query with a group filter.
- The history is driven by `print_links` (Postgres), and each print's status,
  printer, time and filament come from Bambuddy's archive (cached 30 s,
  `ArchiveCache`). The queued and printing copies come from Bambuddy's queue and the
  printers' state. The builder decides how to count a large group within those reads
  and says how in the PR.
- Family needs the `upstream` chain resolved to a root per template.

## Non-goals

- HMS translation and the search link (#9457).
- The print detail page's render issue (#8639).
- Prints from LAN-only printers, which are not in the history today (they are in
  Activity, #6041).
- A target count for a run.

## Left to the builder

- `/history` route details and redirects, within the rule that every old link works.
- How the grouped query counts large groups efficiently.
- Narrow-screen details of the Printers list and detail.
- How the PRs split. Suggested order: (1) live state moves to Printers and the
  strip leaves History, (2) the rename to History and the happening/happened parts,
  (3) the grouped query and stacks, (4) Camera | Model on printing rows.
