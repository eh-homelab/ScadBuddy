# History page, stacks, and live printer state on Printers: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the printers' live state to `/printers` (list and selected printer), turn `/prints` into History (Happening and Happened), add stacks grouped by the server, and let a printing row switch between Camera and Model.

**Architecture:** Four PRs, in the spec's order. Each one ships on its own. PR 1 is frontend only: the `PrinterStrip` pieces move into `components/printers/`, `PrinterCard` becomes the single printer card, and `/printers/:printerId` selects a printer. PR 2 is frontend only: the routes are renamed, with redirects, and the list splits into two parts. PR 3 adds a backend grouped query (`GET /api/v1/print-groups`, plus a `group` filter on `GET /api/v1/prints` for a stack's copies) and the frontend stacks. PR 4 adds `preview_glb_url` to `PrintSummary` and a row-level Camera | Model switch.

**Tech Stack:** React 19, react-router, Vite, vitest + msw, Playwright (msw-mocked e2e), shadcn/ui, Tailwind. FastAPI, pydantic, psycopg (Postgres), respx for Bambuddy mocks, pytest.

**Spec:** `docs/superpowers/specs/2026-12-02-history-page-and-printer-live-state-design.md` (epic eh-homelab/ScadBuddy#9561)

## Global Constraints

- Every old link keeps working: `/prints`, `/prints?<any query>`, `/prints/<archive id>` (with its hash), `/prints/queue/<item id>`, and `/printers#printer-<id>`.
- Never commit `backend/openapi.json`, `frontend/src/api/schema.d.ts`, `frontend/src/storefront/api/schema.d.ts`, `agent/src/api/schema.d.ts` or `frontend/src/api/settingDocs.json`.
- Frontend verification, from `frontend/`: `pnpm gen:api` once (and again after any backend model change or rebase), then `pnpm typecheck` (not `tsc -p .`), `pnpm exec eslint .`, and `pnpm exec vitest run <files>`.
- Backend verification, from `backend/`, with `SCADBUDDY_TEST_DATABASE_URL` set (backend/CLAUDE.md "Commands"): `uv run --frozen ruff check .`, `uv run --frozen ruff format --check .`, `uv run --frozen mypy`, `uv run --frozen pytest <paths>`. Keep `tests/api/` paths together in one command.
- Docs and comments follow CLAUDE.md "Writing docs and comments": no counts of things that change, no line numbers, no history words, no "currently/now" without a date, and no unenforced "only/every/never".
- HMS translation and the search link are out of scope (#9457). Each HMS error shows its code and its text, rendered by one component that #9457 can extend.
- At most one live camera stream on `/printers`: the selected printer's. On History, a row plays at most one stream, and a row that leaves the screen stops it.
- Copy: the nav item is "History". The parts are "Happening" and "Happened". The group-by choices are "None", "Same file" and "Family". The row switch is "Camera" | "Model", and it starts on "Model".
- A collapsed stack is mockup option A: a progress bar (done, failed, printing, queued), the totals, and one chip per printer. There is no target count.
- Open PR #9537 edits `frontend/src/pages/PrintsPage.test.tsx` (one line), `components/prints/prints.ts`, `prints.test.ts` and `mocks/features/printersNow.ts`. Rebase onto main before each PR here, and expect small conflicts in those files. PR 2 keeps the file names `PrintsPage.tsx` and `PrintsPage.test.tsx` so that this conflict stays small.

## Review Focus

1. **A printer registry id with characters that are not safe in a URL path** (slash, space, `#`). `/printers/:printerId` must round-trip it. Test in Task 1.3.
2. **The selected printer leaves the read** (it is removed, or the read fails). The detail says so, the list stays, and the camera stops. Nothing crashes, and no stale stream keeps playing. Test in Task 1.3.
3. **An old `/prints?status=failed&view=list` link, or `/prints/35#photos`, redirects with its query and hash intact.** Test in Task 2.1.
4. **An `upstream` chain with a cycle, or one that points at a deleted template.** Family resolution must end and must group consistently. Test in Task 3.1.
5. **A group larger than the per-request count budget.** The stack must say that it counted only the newest copies, and must not show silently wrong totals. Tests in Tasks 3.4 and 3.6.

---

## Names every task uses

| Thing | Name |
|---|---|
| Printers routes | `/printers`, `/printers/:printerId` (registry id, `encodeURIComponent`) |
| Printer link helper | `printerCardPath(printerId)` in `components/printers/printerCardPath.ts`, which now returns `/printers/<encoded id>`. `printerCardId` stays (the element id). |
| History routes | `/history`, `/history/:archiveId`, `/history/queue/:itemId`; `prints/*` redirects |
| History path constant | `HISTORY_PATH = '/history'` in `components/prints/prints.ts` |
| Group-by URL param | `group`, with the values `file` and `family`. None is the default and is left out of the URL. |
| Group-by stored key | `scadbuddy.prints.group` |
| Row view stored key | `scadbuddy.prints.jobView` (`'model'` or `'camera'`) |
| Grouped API | `GET /api/v1/print-groups?by=file\|family&…filters&limit&cursor` in `backend/scadbuddy/api/print_groups.py` (not `/prints/groups`, which `/prints/{archive_id}` would also match; `tests/api/test_routes.py`) |
| Copies of a stack | `GET /api/v1/prints?group=<key>` |
| Group keys | `file:output:<output id>`, `file:library:<file id>`, `print:<archive id>` (a print with neither, at file level), `family:<root template id>`, `family:library:<file id>` |
| Response models | `PrintGroupPage`, `PrintGroup`, `PrintGroupCounts`, `PrintGroupPrinter` |

---

## PR 1: live state moves to `/printers`

Order: 1.1, then 1.2, then 1.3 and 1.4 in parallel (1.3 touches `PrintersPage`, `App`, `AppShell` and `printerCardPath`; 1.4 touches `PrintsPage`, `NowPrinting` and `LiveJobItem`).

### Task 1.1: Split `NowPrinting.tsx` into reusable parts (no behaviour change)

**Files:**
- Create: `frontend/src/components/printers/usePrintersNow.ts`. Moved here: `usePrintersNow`, `PrintersNowState`, `NOW_POLL_MS`, `NOW_SIGNAL_MS`.
- Create: `frontend/src/components/prints/JobParts.tsx`. Moved here: `JobProgress`, `JobAnchor`, `JobLink` (now exported), `jobName`, and `jobLinked`.
- Create: `frontend/src/components/printers/PrinterCamera.tsx`. Moved here: `CameraView` (renamed `CameraImage`), `LiveCameraView` (renamed `CameraLive`), `CameraFeeds`, `relayFeed`, and `RECONNECT_WAIT_MS`.
- Create: `frontend/src/components/printers/HmsErrors.tsx`. Moved here: `HmsErrors`.
- Modify: `frontend/src/components/prints/NowPrinting.tsx` (imports these parts; `CameraDialog` composes `PrinterCamera` with `JobStatus` beside it, so the strip behaves as before), `components/prints/LiveJobItem.tsx`, `components/printers/usePrinterAms.ts`, `pages/PrintersPage.tsx`
- Test imports: `components/prints/NowPrinting.test.tsx`, `components/printers/usePrinterAms.test.tsx`, `pages/PrintersPage.test.tsx` (its `vi.mock` path becomes `../components/printers/usePrintersNow`), `pages/PrintsPage.test.tsx`

**Interfaces:**
- Produces:
  - `usePrintersNow(): PrintersNowState` and `NOW_POLL_MS`, `NOW_SIGNAL_MS` from `components/printers/usePrintersNow`.
  - `JobProgress({ printer })`, `JobAnchor({ printer, className })`, `JobLink({ printer })` and `jobName(printer): string | null` from `components/prints/JobParts`.
  - `PrinterCamera({ printer }: { printer: PrinterNow })`. It renders `CameraLive` when `camera_live` is set, else `CameraImage` when `printer_id !== null`, keyed per printer. It renders no side panel.
  - `CameraStream({ printer }: { printer: PrinterNow })`: the image or player alone, with no feeds panel (used in PR 4).
  - `canShowCamera(card: NowCard): boolean`: `(camera_live || printer_id !== null) && activity !== 'offline' && !error && !stale`.
  - `HmsErrors({ printer, testId? })`, which renders each error through `HmsErrorItem({ error }: { error: HmsError })`. That item shows the text, or "No description from Bambuddy", and `HMS <code>`. It is the one place #9457 extends.

- [ ] **Step 1: Write the failing tests.** Add `components/printers/PrinterCamera.test.tsx` with `it('exports the camera for a printer with the live view and the MJPEG image for one without')`. It renders `<PrinterCamera printer={…camera_live: true}>` and expects `getByTestId('live-player')`. With `camera_live: false, printer_id: 1`, it expects `getByAltText('Live camera of <name>')`. Also add `it('canShowCamera is false for an offline, failed or stale printer')`.
- [ ] **Step 2: Run** `pnpm exec vitest run src/components/printers/PrinterCamera.test.tsx`. Expected: FAIL (the module is not found).
- [ ] **Step 3: Move the code** to the files above and update the imports. Behaviour stays the same.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm exec eslint . && pnpm exec vitest run src/components/printers src/components/prints src/pages/PrintersPage.test.tsx src/pages/PrintsPage.test.tsx`. Expected: PASS.
- [ ] **Step 5: Commit** `refactor(printers): split the printers-now read, camera, HMS list and job parts out of NowPrinting`

### Task 1.2: `PrinterCard` carries the printer's live state

**Files:**
- Create: `frontend/src/components/printers/PrinterLiveState.tsx`
- Modify: `frontend/src/components/printers/PrinterCard.tsx` (renders `<PrinterLiveState card={card} />` between the header and the slots. Its props and slot behaviour do not change.)
- Test: create `frontend/src/components/printers/PrinterLiveState.test.tsx` and `frontend/src/components/printers/PrinterCard.test.tsx`, and extend `PrinterCamera.test.tsx`

**Interfaces:**
- Consumes: `PrinterCamera`, `canShowCamera`, `HmsErrors`, `JobLink`, `JobProgress` (Task 1.1), `PlateWarning`, `LanRunControls`, `QueuedFromScadBuddy`, `JobPicture`.
- Produces: `PrinterLiveState({ card }: { card: NowCard })`. In order, it renders:
  - `printer.error`;
  - the inline `PrinterCamera` when `canShowCamera(card)`, else nothing;
  - when the printer prints or is paused, the job: `JobPicture` with `JobLink` beside it, then `QueuedFromScadBuddy`, then `JobProgress`;
  - `PlateWarning`;
  - `HmsErrors` (testId `printer-hms-<id>`);
  - `LanRunControls` when `printer.lan_run && !stale`.

  `PrinterCard` is the only component named `PrinterCard` once Task 1.4 deletes the strip's copy.

- [ ] **Step 1: Write the failing tests.**
  - Move from `NowPrinting.test.tsx` into `PrinterLiveState.test.tsx`, rendering `<PrinterLiveState card>` directly and keeping their names and assertions:
    - 'opens Bambuddy on the hostname framing ScadBuddy'
    - 'names the archive beside the link where Bambuddy has no page per archive (#3743)'
    - "takes the server's word that a link is the archive's own page, whatever its shape (#5840)"
    - "shows a working job's picture: ScadBuddy's, Bambuddy's cover, or a placeholder (#3742)"
    - "links ScadBuddy's job to its subject's page until Bambuddy archives it (#3743)"
    - 'marks the jobs ScadBuddy queued or started, and no other (#3741)'
    - 'lists an HMS code reported twice twice (#2750 review)'
    - "shows a native run's controls on its printer's card, with the plate warning while it waits for a clear"
  - Add to `PrinterLiveState.test.tsx`:
    - `it('shows the camera inline, with no dialog')`: `getByTestId('live-player')` and `queryByRole('dialog')` is null.
    - `it('shows no camera for an offline, failed or stale printer')`
    - `it('lists each HMS error with its code and its text')`: the text includes `HMS 0300_0100_0001_0007`.
  - Move into `PrinterCamera.test.tsx`, rendering `<PrinterCamera>`:
    - the whole `describe('the live camera (#7330)')`
    - 'falls back to a snapshot with Refresh when the stream fails (#981)'
    - 'takes a fresh snapshot on every fallback, never a cached one (#2752 review)'
    - "opens another printer's camera live, never first as the last one's snapshot (#2752 review)", re-rendered with another printer
    - 'empties the live image as it unmounts, so the browser drops the stream (#3207)'
  - Add `PrinterCard.test.tsx` with `it('shows the live state above the slots')`: the camera element precedes the first `role="group"` AMS unit in document order.
- [ ] **Step 2: Run** `pnpm exec vitest run src/components/printers`. Expected: FAIL (`PrinterLiveState` is not found).
- [ ] **Step 3: Implement** `PrinterLiveState` and add it to `PrinterCard`. Delete the moved tests from `NowPrinting.test.tsx`. Delete `JobStatus` and `CameraDialog`'s side panel from `NowPrinting.tsx`; the dialog shows `PrinterCamera` alone until Task 1.4.
- [ ] **Step 4: Run** the typecheck, eslint, and `pnpm exec vitest run src/components/printers src/components/prints`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(printers): a printer's card shows its camera, job, HMS errors, plate and run controls`

### Task 1.3: Printers page: the list and the selected printer

**Files:**
- Create: `frontend/src/components/printers/PrinterList.tsx`
- Modify: `frontend/src/components/printers/printerCardPath.ts`, `frontend/src/components/prints/PlateWarning.tsx` (export the predicate), `frontend/src/pages/PrintersPage.tsx`, `frontend/src/App.tsx` (add `<Route path="printers/:printerId" element={<PrintersPage />} />`), `frontend/src/components/AppShell.tsx` (Printers `end: false`), `frontend/e2e/pages.ts` (add a `/printers/<mock printer id>` entry)
- Test: `frontend/src/pages/PrintersPage.test.tsx` (rewrite the grid and hash-scroll tests), `frontend/src/App.test.tsx`, `frontend/src/components/AppShell.test.tsx`

**Interfaces:**
- Consumes: `PrinterCard` (Task 1.2) and `usePrintersNow` (Task 1.1).
- Produces:
  - `printerCardPath(printerId: string): string` returns `` `/printers/${encodeURIComponent(printerId)}` ``.
  - `plateWarningShown(printer: Pick<PrinterNow, 'awaiting_plate_clear'>): boolean`, exported from `PlateWarning.tsx`.
  - `needsAttention(card: NowCard): boolean`: true for HMS errors, `activity === 'paused'`, `plateWarningShown`, `printer.error`, or `card.stale`.
  - `PrinterList({ cards, selectedId }: { cards: NowCard[]; selectedId: string | null })`. It renders a `<nav aria-label="Printers">` with one `<Link>` per printer (`data-testid="printer-row-<id>"`, `aria-current="page"` when selected). Each row shows the name, a state dot with the `ACTIVITY` label in words, the percent while working, an HMS count ("1 error" or "<n> errors"), "Clear the plate" when `plateWarningShown`, and `lastSeen(card)` when stale.

- [ ] **Step 1: Write the failing tests** in `PrintersPage.test.tsx`:
  - `it('lists every printer and shows the first that needs attention')`: the detail heading is the paused or HMS printer, not the first one.
  - `it('opens a printer from the list, with its id in the URL')`: the location is `/printers/<encoded id>`.
  - `it('redirects an old #printer-<id> link to the printer's address')`: `/printers#printer-abc` becomes `/printers/abc`.
  - `it('plays one live camera: the selected printer's')`: `getAllByTestId('live-player')` has length 1.
  - `it('round-trips a printer id with a slash, a space and a #')`, with the id `a/b c#d`.
  - `it('says so when the printer in the URL is not listed, and keeps the list')`: the text "No printer a-gone is listed." and the list rows are still present.
  - `it('drops the camera when the selected printer leaves the read')`
  - `it('on a narrow screen shows the list, then the printer alone with a link back')`: mock `useMediaQuery(NARROW_QUERY)` as true. `/printers` has no detail. `/printers/<id>` has no list and has an "All printers" link to `/printers`.
  - Keep the slot-dialog tests, now driven from the detail.

  In `App.test.tsx`: `it('marks Printers current on /printers/:id')`.
- [ ] **Step 2: Run** `pnpm exec vitest run src/pages/PrintersPage.test.tsx src/App.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `PrintersPage` reads `useParams().printerId`. A legacy `#printer-<id>` hash renders `<Navigate replace to={printerCardPath(id)}>`.
  - The layout is `md:grid-cols-[18rem_minmax(0,1fr)]`: `PrinterList` on the left, `PrinterCard` for the selected card on the right.
  - On a wide screen with no id, the selection is the first card for which `needsAttention` is true, else the first card. The page writes this choice to the address (a replace navigation that keeps the hash), so later reads do not move it.
  - Remove the scroll-into-view refs (`drawnFor`, `settledFor`). `SlotDialog` and its `views` bookkeeping stay as they are.
- [ ] **Step 4: Run** the typecheck, eslint, and `pnpm exec vitest run src/pages/PrintersPage.test.tsx src/App.test.tsx src/components/AppShell.test.tsx src/components/printers`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(printers): a list of the printers and the selected printer's card, at /printers/:id`

### Task 1.4: History loses the strip, and printing rows link to their printer

**Files:**
- Delete: `frontend/src/components/prints/NowPrinting.tsx`, `frontend/src/components/prints/NowPrinting.test.tsx`
- Create: `frontend/src/components/printers/usePrintersNow.test.tsx`
- Modify: `frontend/src/pages/PrintsPage.tsx` (drop `<PrinterStrip>`; the docblock says the printers are on `/printers`), `frontend/src/components/prints/LiveJobItem.tsx`, `frontend/src/components/print/PlateClearNotice.tsx` (comment), `frontend/e2e/camera-live.spec.ts` (go to `/printers/<id>`; no dialog), `frontend/e2e/hot-path.spec.ts` (move the strip assertions to `/printers`)
- Docs: `docs/features/printer-cameras.md`, `docs/features/print-history-and-watcher.md`, `docs/features/printer-hot-path.md` (where each names the strip)
- Test: `frontend/src/pages/PrintsPage.test.tsx`

**Interfaces:**
- Consumes: `usePrintersNow` (Task 1.1). It also consumes `printerCardPath`; Task 1.3 changes what it returns, and the name stays.
- Produces: `LiveDetails` shows, for a working job, a link "On <printer name>" to `printerCardPath(printer.id)`, raised above the row's stretched link (`relative z-10`).

- [ ] **Step 1: Write the failing tests.**
  - Move into `usePrintersNow.test.tsx`, through a probe component that renders the cards' names and the error, keeping the names:
    - 'follows the printers as they change'
    - 'says a failed read rather than showing nothing'
    - 'keeps the newest read when an older one answers last (#2750 review)'
    - 'reads the printers again when one changes, without waiting for the poll (#3823)'
    - 'counts every read toward the signal throttle, and hears only printer events (#4340 review M5)'
    - 'keeps the last card through an empty read, a failed status read and a failed request'
    - 'replaces a failed card with the next one when there is no good one to keep'
  - In `PrintsPage.test.tsx`, replace 'keeps the printer-level state on the strip: idle, HMS errors, the camera' with `it('shows no printers strip: the printers are on /printers')`: `queryByTestId('now-printing')` is null. Add `it('links a printing row to its printer on /printers')`: the link "On 3DP-31B-598" has `href` `/printers/<id>`.
- [ ] **Step 2: Run** `pnpm exec vitest run src/components/printers/usePrintersNow.test.tsx src/pages/PrintsPage.test.tsx`. Expected: FAIL (the strip is still there, and there is no printer link).
- [ ] **Step 3: Implement.** Remove the strip, delete `NowPrinting.tsx` and its test, and add the link.
- [ ] **Step 4: Run** the typecheck, eslint, `pnpm exec vitest run src/components src/pages`, and `pnpm exec playwright test e2e/camera-live.spec.ts e2e/hot-path.spec.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(prints): the printers' state leaves the Prints page; a printing row links to its printer`

---

## PR 2: Prints becomes History

Order: 2.1, then 2.2. Both edit `PrintsPage.tsx` and its test.

### Task 2.1: The `/history` routes and every old link

**Files:**
- Create: `frontend/src/pages/movedPrints.tsx`
- Modify: `frontend/src/components/prints/prints.ts`, `frontend/src/App.tsx`, `frontend/src/components/AppShell.tsx`, `frontend/src/pages/PrintsPage.tsx` (the `<h1>` becomes "History", with a new description), `frontend/src/pages/QueueItemPage.tsx`, `frontend/src/pages/PrintDetailPage.tsx`, `frontend/src/pages/HistoryPage.tsx` (its `/prints/${…}` becomes `printPath(…)`), `frontend/src/components/print/QueuedPanel.tsx`, `frontend/e2e/pages.ts`, `e2e/page-titles.spec.ts`, `e2e/print-history.spec.ts`, `e2e/print-detail.spec.ts`, `e2e/import-print.spec.ts`, `e2e/app-shell.spec.ts`, `e2e/hot-path.spec.ts`, `e2e/real-hot-path.spec.ts`, `e2e/camera-live.spec.ts`
- Docs: `docs/features/print-history-and-watcher.md`
- Test: `frontend/src/App.test.tsx`, `frontend/src/components/AppShell.test.tsx`, `frontend/src/components/prints/prints.test.ts`, `frontend/src/pages/PrintsPage.test.tsx` (`render()` routes `/history…`), `pages/QueueItemPage.test.tsx`, `pages/PrintDetailPage.test.tsx`, `pages/HistoryPage.test.tsx`, `pages/LibraryPage.test.tsx`

**Interfaces:**
- Produces:
  - `HISTORY_PATH = '/history'`.
  - `printPath(id)` returns `/history/<id>`. `queueItemPath(id)` returns `/history/queue/<id>`. `libraryPrintsPath(id)` returns `/history?file=<id>`. `scadbuddyJobPath` falls back to `HISTORY_PATH`.
  - `MovedPrints()` renders `<Navigate replace to={`${HISTORY_PATH}${splat ? '/' + splat : ''}${search}${hash}`} />`, where `splat` is `useParams()['*']`. It is mounted at `prints/*`, which also matches `/prints`.
  - The nav item is `{ to: '/history', label: 'History', end: false, icon: PrinterIcon }`.
  - The page file and export names stay `PrintsPage.tsx`, `PrintsPage` and `TemplatePrintsPage`. `pages/HistoryPage.tsx` is the model's version history and is a different page.

- [ ] **Step 1: Write the failing tests** in `App.test.tsx`:
  - `it('redirects /prints?status=failed&view=list to /history with the same query')`
  - `it('redirects /prints/35#photos to /history/35#photos')`
  - `it('redirects /prints/queue/260 to /history/queue/260')`
  - `it('marks History current on /history/35')`

  In `prints.test.ts`, update the expected paths. In `AppShell.test.tsx`, the nav names "History".
- [ ] **Step 2: Run** `pnpm exec vitest run src/App.test.tsx src/components/prints/prints.test.ts src/components/AppShell.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** the routes, redirects, constants and copy. "Back to the prints" becomes "Back to History".
- [ ] **Step 4: Run** the typecheck, eslint, `pnpm exec vitest run src/App.test.tsx src/components src/pages`, and `pnpm exec playwright test e2e/page-titles.spec.ts e2e/print-history.spec.ts e2e/print-detail.spec.ts e2e/app-shell.spec.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(history): Prints becomes History at /history; every /prints link redirects with its query and hash`

### Task 2.2: Happening and Happened

**Files:**
- Modify: `frontend/src/components/prints/liveJobs.ts`, `frontend/src/components/prints/PrintHistory.tsx`, `frontend/src/pages/PrintsPage.tsx` (`WorkingOnly` renders the Happening part; `TemplatePrintsPage` passes its live jobs)
- Test: `frontend/src/components/prints/liveJobs.test.ts`, `frontend/src/pages/PrintsPage.test.tsx` (the `list()` and `shown()` helpers read the `region` named "Prints", both parts in order)

**Interfaces:**
- Produces:
  - `historyParts(jobs: readonly LiveJob[], prints: readonly PrintSummary[], filtered: boolean): { happening: LiveRow[]; happened: HistoryRow[] }`. This replaces `printRows` and removes it.
    - Unfiltered: Happening holds the working jobs and then the queued ones (`liveJobs` order), each with its print. Happened holds the rest, in API order (newest first).
    - Filtered: Happening holds only the working jobs whose print is listed (no queued row). Happened holds the rest.
  - `PrintsPart({ title, children })` in `PrintHistory.tsx` renders `<section aria-labelledby>` with an `<h2>{title}</h2>` and a `<ul aria-label={title}>`. It renders nothing when empty. Both parts sit in `<div role="region" aria-label="Prints">`.
  - `TemplatePrintsPage` passes `live` = the working jobs from `usePrintersNow` whose `printer.scadbuddy?.slug === slug`. It does not read the queue.

- [ ] **Step 1: Write the failing tests.**
  - `liveJobs.test.ts`:
    - `it('puts working jobs then queued items in Happening, the rest in Happened')`
    - `it('lifts a filtered working print into Happening, with no queued row')`
    - `it('keeps a queued item the history already has out of Happening')`
  - `PrintsPage.test.tsx`:
    - `it('shows Happening above Happened, each under its heading')`: the headings are in order "Happening", then "Happened".
    - `it('shows no Happening part when nothing prints or waits')`
    - `it("shows this template's printing job under Happening")`, on `/m/name-keychain/prints`.
  - Update the existing tests that read `aria-label="Prints"` lists to use the helpers.
- [ ] **Step 2: Run** `pnpm exec vitest run src/components/prints/liveJobs.test.ts src/pages/PrintsPage.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** `historyParts`, `PrintsPart` and the template's live jobs.
- [ ] **Step 4: Run** the typecheck, eslint, `pnpm exec vitest run src/components/prints src/pages/PrintsPage.test.tsx`, and `pnpm exec playwright test e2e/print-history.spec.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(history): one list in two parts, Happening and Happened`

---

## PR 3: the grouped query and stacks

> **Replaced (owner, 2026-12-06):** the grouped read is a Go route in `tools/go/core` over ScadBuddy's own print records, with Bambuddy's archive details only as an optional integration. It is not the Python route below: new routes go in Go (#7667), and Bambuddy is not a dependency of core behaviour. Tasks 3.1 to 3.4 below are the reference for the behaviour only; the frontend Tasks 3.5 to 3.7 still apply.

Order: 3.1 and 3.2 in parallel, then 3.3 and 3.4 in parallel, then 3.5, then 3.6, then 3.7.

### Task 3.1: Family roots from `upstream`

**Files:**
- Create: `backend/scadbuddy/library/families.py`
- Modify: `backend/scadbuddy/library/template_rows.py` (`TemplateRows.upstreams`), `backend/scadbuddy/library/catalogue.py` (`Catalogue.upstreams`)
- Test: create `backend/tests/test_families.py`; extend `backend/tests/test_template_rows.py`

**Interfaces:**
- Produces:
  - `family_roots(upstreams: Mapping[str, str]) -> dict[str, str]`. It maps each id that appears in `upstreams`, as a key or as a value, to its root: the last id on its upstream chain. A deleted upstream is still a root, by its id. In a cycle, the root is the smallest id in the cycle. An id that is absent is its own root; callers use `roots.get(slug, slug)`.
  - `family_members(root: str, roots: Mapping[str, str], slugs: Iterable[str]) -> set[str]`.
  - `TemplateRows.upstreams() -> dict[str, str]`: one query, `origin = 'mine'` with `meta->'upstream'->>'id'` a string, keyed by `template_id`.
  - `Catalogue.upstreams() -> dict[str, str]`: the rows, plus the rows whose `model.json` Postgres could not store, read from the file, as `duplicates_of` does.

- [ ] **Step 1: Write the failing tests.**
  - `test_families.py`:
    - `test_a_template_with_no_upstream_is_its_own_root`
    - `test_copies_of_copies_share_the_root` (with `{"c": "b", "b": "a"}`, `a`, `b` and `c` all map to `"a"`)
    - `test_a_deleted_upstream_still_roots_its_copies` (with `{"b": "gone"}`, `b` maps to `"gone"`)
    - `test_a_cycle_ends_at_its_smallest_id` (with `{"a": "b", "b": "a"}`, both map to `"a"`)
    - `test_a_builtin_upstream_is_a_root` (`"builtin:box"`)
  - `test_template_rows.py`: `test_upstreams_lists_each_duplicate_and_its_upstream`.
- [ ] **Step 2: Run** `uv run --frozen pytest tests/test_families.py tests/test_template_rows.py -q`. Expected: FAIL (an import error).
- [ ] **Step 3: Implement.** `family_roots` walks each chain with a visited set, so it never loops.
- [ ] **Step 4: Run** the same command, plus ruff and mypy. Expected: PASS.
- [ ] **Step 5: Commit** `feat(library): resolve each template's family root through upstream`

### Task 3.2: Group keys and the grouping read

**Files:**
- Create: `backend/scadbuddy/bambuddy/print_groups.py`
- Modify: `backend/scadbuddy/bambuddy/print_links.py` (`PrintLinkStore.grouping_rows`)
- Test: create `backend/tests/test_print_groups.py`; extend `backend/tests/test_print_links.py`

**Interfaces:**
- Produces:
  ```python
  GroupBy = Literal["file", "family"]

  @dataclass(frozen=True)
  class GroupingRow:
      archive_id: int
      subject: str
      output_id: str | None
      slug: str | None          # the output's template, or an imported print's model
      library_file_id: int | None

  @dataclass(frozen=True)
  class GroupKey:
      kind: Literal["output", "library", "family", "print"]
      by: GroupBy
      id: str

  def group_key(row: GroupingRow, by: GroupBy, roots: Mapping[str, str]) -> str: ...
  def parse_group_key(key: str) -> GroupKey: ...          # ValueError for anything else
  def group_subjects(key: GroupKey, *, output_ids_for: Callable[[str], list[str]],
                     roots: Mapping[str, str], slugs: Iterable[str]) -> list[PrintSubject] | None: ...
  ```
  - Keys:
    - File level: an output's print gives `file:output:<id>`, a library file's gives `file:library:<id>`, and anything else gives `print:<archive id>`.
    - Family level: a print with a slug gives `family:<roots.get(slug, slug)>`, and a library file's print gives `family:library:<id>`.
  - `group_subjects` gives `None` for `print:` keys; the caller narrows by archive instead. A `family:` key gives every output of every member slug, plus `PrintSubject.model(slug)` for each member.
  - `PrintLinkStore.grouping_rows(subjects: Sequence[PrintSubject] | None) -> list[GroupingRow]`: one query, newest archive first. It reads the owner rows the way `_page` chooses them (`_LINKED` with `_OWNER_ORDER`), with `LEFT JOIN outputs USING (output_id)`, and `slug = COALESCE(outputs.slug, link slug)`.

- [ ] **Step 1: Write the failing tests.**
  - `test_print_groups.py`:
    - `test_same_file_groups_by_output_and_by_library_file`
    - `test_a_model_import_stands_alone_at_file_level`
    - `test_family_groups_every_output_of_the_lineage`
    - `test_library_prints_group_by_file_at_family_level`
    - `test_parse_group_key_round_trips` (parametrized over every key form)
    - `test_parse_group_key_rejects_others` (`""`, `"file:"`, `"family:"`, `"file:model:x"`, `"print:abc"`, `"file:library:x"`)
  - `test_print_links.py` (`requires_postgres`): `test_grouping_rows_name_each_owner_once_with_its_outputs_slug`.
- [ ] **Step 2: Run** `uv run --frozen pytest tests/test_print_groups.py tests/test_print_links.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command, plus ruff and mypy. Expected: PASS.
- [ ] **Step 5: Commit** `feat(prints): group keys for same file and family, and one read of every linked print's subject`

### Task 3.3: `GET /prints?group=` lists a stack's copies

**Files:**
- Modify: `backend/scadbuddy/api/print_history.py` (`list_prints`)
- Test: `backend/tests/api/test_print_history.py`

**Interfaces:**
- Consumes: `parse_group_key` and `group_subjects` (Task 3.2), and `Catalogue.upstreams` (Task 3.1) through `CatalogueDep`.
- Produces: the query parameter `group: Annotated[str | None, Query(max_length=300)]`.
  - A `group` that does not parse is a 422.
  - `group` with `slug` or `library_file_id` is a 422: "filter by one".
  - A `print:<id>` group lists only that archive.
  - The other filters still apply.

- [ ] **Step 1: Write the failing tests:**
  - `test_the_list_filters_by_group_same_file`
  - `test_the_list_filters_by_group_family_across_duplicates` (it uses `other_model` with `upstream` set to `model` in its `model.json`)
  - `test_a_print_group_lists_its_one_print`
  - `test_a_bad_group_is_rejected`
  - `test_a_group_with_a_slug_is_rejected`
- [ ] **Step 2: Run** `uv run --frozen pytest tests/api/test_print_history.py -q -k group`. Expected: FAIL.
- [ ] **Step 3: Implement** the subjects from the group, before the scan.
- [ ] **Step 4: Run** `uv run --frozen pytest tests/api/test_print_history.py -q`, plus ruff and mypy. Expected: PASS.
- [ ] **Step 5: Commit** `feat(prints): list one stack's copies with ?group=`

### Task 3.4: `GET /print-groups`

**Files:**
- Create: `backend/scadbuddy/api/print_groups.py`. The router `APIRouter(prefix="/print-groups", tags=["prints"])` is mounted by `main._api_router` without an edit.
- Modify: `backend/scadbuddy/api/print_history.py`. Rename `_Filters`, `_matches`, `_summary`, `_read_output`, `_printer_names` and `_bounded` to public names (`PrintFilters`, `matches`, `summary_of`, `read_output`, `printer_names`, `bounded`) so the new module imports them.
- Test: create `backend/tests/api/test_print_groups.py`. It reuses the `link`, `archive`, `mock_bambuddy_lists` and `mock_archive` helpers from `tests/api/test_print_history.py`.
- Docs: `docs/features/print-history-and-watcher.md` (how a group is counted)

**Interfaces:**
- Consumes: Tasks 3.1 and 3.2; `ArchiveCache.prime` and `ArchiveCache.archive`; `client.queue(status="pending")`; and `PrintLinkStore.jobs` (as `api/farm.py` `_jobs` uses it).
- Produces:
  ```python
  class PrintGroupCounts(_Response):
      total: int; done: int; failed: int; cancelled: int; printing: int; queued: int
      success_percent: float | None   # done / (done + failed + cancelled); None with none finished
      average_seconds: int | None     # mean actual_time_seconds of the done copies
      filament_grams: float           # sum over the counted copies

  class PrintGroupPrinter(_Response):
      printer_id: int; printer_name: str | None; done: int; failed: int; printing: bool

  class PrintGroup(_Response):
      key: str; level: GroupBy; name: str
      slug: str | None; output_id: str | None; library_file_id: int | None
      cover: PrintCover | None          # the newest copy's
      newest_archive_id: int
      counts: PrintGroupCounts
      printers: list[PrintGroupPrinter]
      counted_all: bool                 # False when the group had more copies than MAX_COUNTED

  class PrintGroupPage(_Response):
      items: list[PrintGroup]; next_cursor: str | None = None
  ```
  - The route is `list_print_groups(by: GroupBy (required), slug, library_file_id, status, printer_id, from, to, q, limit=DEFAULT_GROUP_LIMIT (12, max MAX_GROUP_LIMIT 50), cursor)`. Its parameters, patterns and 422s are those of `list_prints`.
  - Constants: `MAX_COUNTED = 500` archives read per group, and `MAX_GROUP_ARCHIVES = 1500` per request.
  - Algorithm:
    1. Read `grouping_rows` once.
    2. Bucket the rows by `group_key`, and order the groups by their newest archive id, descending.
    3. Skip the groups at or above `cursor`.
    4. For each group, count its newest `MAX_COUNTED` copies: one `prime` per group window, then `archive` reads bounded by `READ_CONCURRENCY`, `summary_of`, and `matches`.
    5. Count the status: `completed` is done, `failed` is failed, `cancelled` and `aborted` are cancelled, and `UNFINISHED_STATUSES` is printing. `total` is every counted copy plus the queued ones.
    6. Drop a group with no matching copy.
    7. Stop at `limit` groups, or when `MAX_GROUP_ARCHIVES` is spent, and give the next cursor (the last group's `newest_archive_id`, as text). This is like `list_prints`, where a page can be short and still carry a cursor.
  - Queued copies come from one pending-queue read, mapped by `PrintLinkStore.jobs` to a subject and then to a key. They are counted only when no `status`, `printer_id`, `from`, `to` or `q` filter is set; a filtered flat list shows no queued row either.
  - Names: the output's name or the library file's name at file level; the root template's name at family level (the root id when the root is gone).
  - Printer names come from one `printer_names` read.

- [ ] **Step 1: Write the failing tests:**
  - `test_a_same_file_stack_counts_done_failed_printing_and_queued`. Output A has three archives: completed on printer 1, failed on printer 2, and printing on printer 1. It also has one pending queue item linked to A. Expected: `counts == {total: 4, done: 1, failed: 1, cancelled: 0, printing: 1, queued: 1, success_percent: 50.0, average_seconds: 6437, filament_grams: …}`, and `printers == [{printer_id: 1, done: 1, failed: 0, printing: True, …}, {printer_id: 2, done: 0, failed: 1, printing: False, …}]`.
  - `test_a_family_stack_covers_duplicates_and_copies_of_copies` (the key `family:<root>` and the root's name)
  - `test_library_prints_stack_by_file`
  - `test_groups_sort_by_newest_activity_and_page_by_cursor`
  - `test_a_filter_applies_before_grouping` (with `status=failed`, only failed copies are counted, and a group with none is absent)
  - `test_a_filtered_stack_counts_no_queued`
  - `test_a_group_past_the_count_budget_says_so` (monkeypatch `MAX_COUNTED = 2` with three links: `counted_all is False` and `total == 2`)
  - `test_by_is_required_and_checked` (422)
  - `test_bambuddy_unreachable_is_a_problem_not_an_empty_list`
- [ ] **Step 2: Run** `uv run --frozen pytest tests/api/test_print_groups.py -q`. Expected: FAIL (404).
- [ ] **Step 3: Implement** the route and the renames.
- [ ] **Step 4: Run** `uv run --frozen pytest tests/api/test_print_groups.py tests/api/test_print_history.py tests/api/test_routes.py -q`, plus ruff and mypy. Expected: PASS.
- [ ] **Step 5: Commit** `feat(prints): GET /print-groups, the history grouped by same file or family, with counts`

### Task 3.5: Group-by in the query, the client and the mocks

**Files:**
- Modify: `frontend/src/lib/printsQuery.ts`, `frontend/src/api/client.ts`, `frontend/src/api/types.ts`, `frontend/src/mocks/handlers.ts` (`/prints?group=` and `/print-groups`)
- Create: `frontend/src/mocks/features/printGroups.ts`
- Test: `frontend/src/lib/printsQuery.test.ts`, `frontend/src/mocks/handlers.test.ts`

**Interfaces:**
- Consumes: the schema from Task 3.4 (`pnpm gen:api`).
- Produces:
  - `type PrintsGroupBy = 'none' | 'file' | 'family'` and `PrintsQuery.group` (default `'none'`). The URL param is `group`. An unknown value reads as `'none'`. `isFiltered` ignores `group`, and `clearPrintFilters` keeps `view` and `group`.
  - `PRINTS_GROUP_KEY = 'scadbuddy.prints.group'`, with `readStoredPrintsGroup(): PrintsGroupBy | null`, `storePrintsGroup(group)` and `resetStoredPrintsGroup()`, using the in-memory fallback that the view's storage helpers use.
  - `PrintFilters.group?: string` (a stack key).
  - `api.listPrintGroups(filters: PrintFilters, by: 'file' | 'family', page?: { cursor?: string | null; limit?: number }): Promise<PrintGroupPage>`.
  - Exported types: `PrintGroup`, `PrintGroupPage`, `PrintGroupCounts`, `PrintGroupPrinter`.

- [ ] **Step 1: Write the failing tests.**
  - `printsQuery.test.ts`:
    - `it('reads and writes group, leaving none out')`
    - `it('reads an unknown group as none')`
    - `it('keeps the group when the filters clear')`
    - `it('remembers the group, in memory when storage throws')`
  - `handlers.test.ts`: `it('groups the mock prints by file and by family, and lists one group's copies')`.
- [ ] **Step 2: Run** `pnpm exec vitest run src/lib/printsQuery.test.ts src/mocks/handlers.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the typecheck, eslint, and the same tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(history): group-by in the URL and remembered; the print-groups client and mocks`

### Task 3.6: The `PrintStack` component

**Files:**
- Create: `frontend/src/components/prints/usePrintPages.ts` (moved out of `PrintHistory.tsx`: `usePrintPages`, `nonEmptyPage`, `MorePrints`, `PAGE_SIZE`, `EMPTY_PAGES_READ`; plus a new `usePrintGroupPages`)
- Create: `frontend/src/components/prints/PrintStack.tsx`
- Test: create `frontend/src/components/prints/PrintStack.test.tsx`

**Interfaces:**
- Consumes: Task 3.5, `historyParts` (Task 2.2), `PrintItem`, `LiveJobItem`.
- Produces:
  - `usePrintPages(filters: PrintFilters)`: unchanged and exported.
  - `usePrintGroupPages(filters: PrintFilters, by: 'file' | 'family' | null)`. It has the same shape (`loading`, `items: PrintGroup[]`, `next`, `error`, `more`, `reload`, `loadMore`, `refresh`), reads past empty pages the same way, and reads nothing when `by` is null.
  - `PrintStack({ group, view, filters, live, templateName, onOpenMedia }: { group: PrintGroup; view: PrintsView; filters: PrintFilters; live: readonly LiveJob[]; templateName?: string; onOpenMedia: (p: PrintSummary) => void })`.
    - Collapsed, it renders `<li data-group={key}>` with:
      - the cover;
      - the name;
      - a level badge, "Same file" or "Family";
      - `StackBar({ counts })`, a `role="img"` element with four segments (done, failed and cancelled, printing, queued), whose `aria-label` is "5 done, 1 failed, 1 printing, 2 queued";
      - the totals line: "5 done · 1 failed · 1 printing · 2 queued · 83% success · avg 1h 47m · 96 g", with "—" for a null success or average;
      - `PrinterChips`, one chip per printer, with the `aria-label` "<name>: 3 done, 1 failed, printing now" and a dot when printing;
      - the note "Counted the newest copies only." when `!counted_all`.
    - A toggle button (`aria-expanded`, "Show copies" or "Hide copies") expands the stack in place to `<ul aria-label="Copies of <name>">`. The copies come from `usePrintPages({ ...filters, group: key })` through `historyParts(live, items, true)`: Happening first, then Happened, then Load more.

- [ ] **Step 1: Write the failing tests:**
  - `it('shows the cover, name and level of a collapsed stack')`
  - `it('draws the progress bar with its counts in words')`
  - `it('shows the totals: success %, average time and filament')`
  - `it('shows a dash for success and average with no finished copy')`
  - `it('shows a chip per printer with done and failed, and marks the one printing now')`
  - `it('expands in place to the copies, happening first, and collapses again')`
  - `it('says when only the newest copies were counted')`
- [ ] **Step 2: Run** `pnpm exec vitest run src/components/prints/PrintStack.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the typecheck, eslint, and `pnpm exec vitest run src/components/prints src/pages/PrintsPage.test.tsx`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(history): a stack shows its progress bar, totals and printers, and expands to its copies`

### Task 3.7: Group by in the History list and the template's Prints tab

**Files:**
- Modify: `frontend/src/components/prints/PrintFilterBar.tsx` (a "Group by" select with None, Same file and Family), `frontend/src/components/prints/PrintHistory.tsx`
- Test: `frontend/src/pages/PrintsPage.test.tsx` (a new `describe('stacks (#9561)')`), `frontend/e2e/print-history.spec.ts`
- Docs: `docs/features/print-history-and-watcher.md` (stacks)

**Interfaces:**
- Consumes: Tasks 3.5 and 3.6.
- Produces: in `PrintHistory`, the group comes from the URL when it names one, else from storage, else `'none'`, as the view does. `setQuery` stores it.
  - With a group, the Happened part lists `PrintStack`s from `usePrintGroupPages`. The Happening part stays flat; a stack's counts include its happening copies.
  - `TemplatePrintsPage` gets the same behaviour, with `fixedSlug` as the `slug` filter.

- [ ] **Step 1: Write the failing tests:**
  - `it('groups by same file from the URL, one stack per file')`
  - `it('writes the group into the URL and remembers it')`
  - `it('opens in the group this browser last chose when the URL names none')`
  - `it('filters before grouping')`
  - `it('keeps Happening flat while Happened is grouped')`
  - `it("groups a template's prints by family on its Prints tab")`

  e2e: `test('groups the history by same file and expands a stack')`.
- [ ] **Step 2: Run** `pnpm exec vitest run src/pages/PrintsPage.test.tsx -t stacks`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the typecheck, eslint, `pnpm exec vitest run src/pages/PrintsPage.test.tsx src/components/prints`, and `pnpm exec playwright test e2e/print-history.spec.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(history): group the history by same file or family`

---

## PR 4: Camera | Model on printing rows

Order: 4.1 and 4.2 in parallel, then 4.3.

### Task 4.1: `PrintSummary.preview_glb_url`

**Files:**
- Modify: `backend/scadbuddy/api/print_history.py` (`PrintSummary`, `list_prints`, and a factored `_preview_glb_url`, which `_output_files` and `_library_files` also use), `frontend/src/mocks/fixtures.ts` (set it on the mock prints)
- Test: `backend/tests/api/test_print_history.py`

**Interfaces:**
- Produces: `PrintSummary.preview_glb_url: str | None = None`.
  - An output's print gets the output's preview URL, the same URL `_output_files` gives its `preview_glb` file, when `outputs.has_role(id, "preview")`.
  - A library print gets the URL `_library_files` builds, when the file is printable and not sliced.
  - Anything else gets `None`.
  - It is set for the shown prints only, off the event loop (`asyncio.to_thread`). `PrintDetail` inherits it.

- [ ] **Step 1: Write the failing tests:**
  - `test_a_print_lists_its_3d_preview_url`
  - `test_a_print_whose_output_has_no_preview_has_none`
  - `test_a_sliced_library_files_print_has_no_preview`
  - Update `test_a_linked_print_is_listed_with_its_summary`'s exact dict with `"preview_glb_url"`.
- [ ] **Step 2: Run** `uv run --frozen pytest tests/api/test_print_history.py -q -k preview`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `uv run --frozen pytest tests/api/test_print_history.py tests/api/test_print_media.py -q`, plus ruff and mypy. Expected: PASS.
- [ ] **Step 5: Commit** `feat(prints): a print's summary names its 3D preview`

### Task 4.2: `JobMedia`, the switch, and the off-screen stop

**Files:**
- Create: `frontend/src/lib/useOnScreen.ts`, `frontend/src/components/prints/MeshPreview.tsx` (moved out of `PrintFiles.tsx` `MeshView` and `Mesh`, which then use it), `frontend/src/components/prints/JobMedia.tsx`
- Test: create `frontend/src/lib/useOnScreen.test.ts` and `frontend/src/components/prints/JobMedia.test.tsx`, both using the `src/test/intersection.ts` fake

**Interfaces:**
- Consumes: `CameraStream` and `canShowCamera` (Task 1.1), `JobPicture`.
- Produces:
  - `useOnScreen(element: RefObject<Element | null>): boolean`. It is true while the element intersects and false when it leaves. Without an IntersectionObserver it is always true.
  - `MeshPreview({ url, outputId, slug, label }: { url: string; outputId: string | null; slug: string | null; label: string })`.
  - `type JobView = 'model' | 'camera'`, `JOB_VIEW_KEY = 'scadbuddy.prints.jobView'`, `readStoredJobView(): JobView` (default `'model'`), `storeJobView(view)`.
  - `JobMedia({ card, picture, previewGlbUrl, label }: { card: NowCard; picture: string | null | undefined; previewGlbUrl?: string | null; label: string })`.
    - A row starts on the stored view. Switching changes this row and the stored view; it does not change other rows already shown.
    - Model shows a large `JobPicture`, plus a "3D view" button when `previewGlbUrl` is set, which opens a dialog with `MeshPreview`.
    - Camera, which is offered only when `canShowCamera(card)`, mounts `CameraStream` while `useOnScreen` is true. Off screen it shows "Camera paused off screen".
    - When the camera stops being available, the row shows Model.

- [ ] **Step 1: Write the failing tests.**
  - `JobMedia.test.tsx`:
    - `it('starts on Model with the plate render')`
    - `it('switches to Camera and remembers it for the next row')`
    - `it('opens the 3D view when the print has a preview')`
    - `it('offers no 3D view without a preview')`
    - `it('stops the stream when the row leaves the screen, and starts it when it is back')` (`queryByTestId('live-player')` is null after `intersect(false)`)
    - `it('offers no camera for a stale or offline printer, and shows the model')`
  - `useOnScreen.test.ts`:
    - `it('follows the element in and out of view')`
    - `it('is true without an IntersectionObserver')`
- [ ] **Step 2: Run** `pnpm exec vitest run src/components/prints/JobMedia.test.tsx src/lib/useOnScreen.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `PrintFiles` keeps its behaviour with `MeshPreview`.
- [ ] **Step 4: Run** the typecheck, eslint, and `pnpm exec vitest run src/components/prints src/lib/useOnScreen.test.ts src/pages/PrintDetailPage.test.tsx`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(history): a printing job's media switches between its model and its camera`

### Task 4.3: The switch on printing rows

**Files:**
- Modify: `frontend/src/components/prints/LiveJobItem.tsx` (a working job's picture becomes `JobMedia`), `frontend/src/components/prints/PrintItem.tsx` (when `live?.kind === 'working'`, `Cover` becomes `JobMedia` with `previewGlbUrl={print.preview_glb_url}`)
- Test: `frontend/src/pages/PrintsPage.test.tsx`, `frontend/src/components/prints/PrintStack.test.tsx`
- Docs: `docs/features/print-history-and-watcher.md`, `docs/features/printer-cameras.md`

**Interfaces:**
- Consumes: `JobMedia` (Task 4.2) and `preview_glb_url` (Task 4.1).

- [ ] **Step 1: Write the failing tests:**
  - `it('a printing row switches between its model and its camera')`
  - `it('a queued row and a finished row have no switch')`
  - In `PrintStack.test.tsx`: `it('an expanded copy that prints has the switch')`
- [ ] **Step 2: Run** `pnpm exec vitest run src/pages/PrintsPage.test.tsx src/components/prints/PrintStack.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the typecheck, eslint, `pnpm exec vitest run src/components/prints src/pages`, and `pnpm exec playwright test e2e/print-history.spec.ts e2e/camera-live.spec.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(history): Camera | Model on every printing row`

---

## Decisions taken where the spec left the choice

- **Detail routes move** under `/history/…`, and one `prints/*` splat redirect keeps the path, query and hash.
- **Printer selection** is in the path (`/printers/:id`). The old `#printer-<id>` hash redirects there. A wide screen with no id shows the first printer that needs attention; the page writes this choice to the address, so later reads do not move it (review of #9979).
- **Large groups** are counted from the archive cache: one archive-list prime per group window, then bounded single reads. The limits are `MAX_COUNTED` per group and `MAX_GROUP_ARCHIVES` per request. A group past the limit says so (`counted_all: false`). The PR description says this.
- **Queued copies** are counted only on an unfiltered stack, as the flat list shows no queued row when it is filtered. A group with only queued copies (no archive yet) is not a stack; its items stay rows under Happening.
- **With grouping on, Happening stays flat** and Happened lists the stacks. A stack's counts cover happening and happened copies.
- **Cancelled and aborted** prints have a count of their own. They share the bar's failed segment and count against success %.

### Critical Files for Implementation
- /home/elan/repos/eh-homelab/ScadBuddy-history/frontend/src/components/prints/NowPrinting.tsx
- /home/elan/repos/eh-homelab/ScadBuddy-history/frontend/src/pages/PrintersPage.tsx
- /home/elan/repos/eh-homelab/ScadBuddy-history/frontend/src/components/prints/PrintHistory.tsx
- /home/elan/repos/eh-homelab/ScadBuddy-history/frontend/src/components/prints/liveJobs.ts
- /home/elan/repos/eh-homelab/ScadBuddy-history/backend/scadbuddy/api/print_history.py
