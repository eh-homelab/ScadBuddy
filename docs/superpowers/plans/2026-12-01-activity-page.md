# Activity page: query box, time range, renderers — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the Activity page's chip filters with one `key:value` query box with Ctrl+Space completion and a Grafana-style time range, and render each activity kind in the detail popout with its asset, lineage, Temporal and Grafana links, and highlighted JSON.

**Architecture:** Pure parsing in `frontend/src/lib/` (`timeRange.ts`, `queryTokens.ts`), UI in `frontend/src/components/activity/` (`QueryBox.tsx`, `TimeRangePicker.tsx`, `renderers/`). The URL stays the state; the existing keys are kept and `from`/`to` are added. Renderers fetch with the existing client calls in `frontend/src/api/client.ts`, keyed by the row's `subject` and `source_id`. Two small backend changes: `until` on `GET /api/v1/activity/facets`, and the setting `trace_url_template`.

**Tech Stack:** React 19, Vite, Tailwind, shadcn/ui (Radix), vitest + Testing Library + msw, Playwright; FastAPI + pytest.

**Spec:** `docs/superpowers/specs/2026-12-01-activity-page-design.md`

## Global Constraints

- Change only the Activity page and what only it uses. Do not edit `components/records/FilterBar.tsx`, `components/records/filterChips.ts`, `components/filament/FilamentSearchBox.tsx` or any other list page.
- The URL keeps `kind`, `status`, `principal`, `tool`, `subject`, `q`, `facet.<name>`; it adds `from` and `to`. A legacy `since=24h|7d|30d` reads as `from=now-24h|now-7d|now-30d`.
- Default range: `from=now-7d`, `to=now` (and it is left out of the URL).
- The provider contract is `{ key: string; label: string; values(prefix: string): Promise<Suggestion[]> }` with `Suggestion = { value: string; label: string; detail?: string }`.
- Copy: sentence case, plain words, no all-caps labels.
- Visual: the app's tokens only (Geist, `--sb-accent`, `--sb-ok`, `--sb-warn`, `--sb-focus`, `--sb-line`); the app's mono for tokens and JSON.
- Docs and comments follow the root `CLAUDE.md` "Writing docs and comments" (no counts, no line numbers, no history).
- Frontend checks: `cd frontend && pnpm lint && pnpm exec tsc -p tsconfig.app.json --noEmit && pnpm exec vitest run <files>` (run `pnpm gen:api` once first). Backend: `cd backend && uv run pytest <files>`.

## Review Focus

- A value with spaces or quotes (a project name subject) must round-trip: box text → URL → box text unchanged. Test in Task 3.
- An unknown key typed in the box (`colour:red`) must stay free text sent as `q`, not be dropped. Test in Task 3.
- A `to` before `from`, or an unparseable `from`, must not send a bad query: the picker refuses Apply with a message, and a bad URL value falls back to the default range. Tests in Tasks 2 and 4.
- A renderer whose fetch 404s (a deleted job, a purged library file) must show the generic view with "Could not load the …: <reason>", never a blank popout. Test in Task 8.
- `traceparent` that is not 4 dash-separated fields must show as plain text with no link. Test in Task 7.

---

### Task 1: Backend — facets `until` and the `trace_url_template` setting

**Files:**
- Modify: `backend/scadbuddy/api/activity.py` (`activity_facets`), `backend/scadbuddy/activity/index.py` (`counts`)
- Modify: `backend/scadbuddy/core/settings.py`, `backend/scadbuddy/api/settings.py`, `backend/scadbuddy/library/settings_store.py`, `backend/scadbuddy/core/setting_docs.py` — every place `temporal_ui_url` is named, add `trace_url_template` beside it
- Modify: `frontend/src/pages/settings/fields.ts`, `frontend/src/pages/settings/sections/administration.tsx`, `frontend/src/mocks/fixtures.ts`, `frontend/src/mocks/features/settings.ts` beside `temporal_ui_url`
- Test: `backend/tests/api/test_activity*.py` (the facets tests), `backend/tests/api/test_settings.py`, `backend/tests/test_config.py`

**Interfaces:**
- Produces: `GET /api/v1/activity/facets?since=&until=`; `Settings.trace_url_template: string | null` in the generated client.

- [ ] Step 1: Failing tests: facets with `until` count only rows created before it; `until` is no longer an unknown parameter. `trace_url_template` saves and reads back; a value that is not http(s) is refused 422 as `temporal_ui_url` is; a value without `{trace_id}` is refused 422 with a message naming `{trace_id}`.
- [ ] Step 2: Run them; they fail.
- [ ] Step 3: Implement. `counts(since, until)` filters `created_at < until` when given. The setting's doc: label "Trace URL", help "A link to one trace, with {trace_id} where the trace id goes, for example a Grafana Explore URL on the Tempo data source. Empty shows no link." Its store mode is the same as `temporal_ui_url`'s.
- [ ] Step 4: Run the tests; they pass. Run `pnpm gen:api` and the settings section's frontend test.
- [ ] Step 5: Commit `feat(activity): facets take until; a trace URL setting`.

### Task 2: `lib/timeRange.ts`

**Files:** Create `frontend/src/lib/timeRange.ts`, `frontend/src/lib/timeRange.test.ts`

**Interfaces:**
- Produces:
  - `type TimeRange = { from: string; to: string }` (as typed: `now-6h`, `now/d`, or an ISO time)
  - `DEFAULT_RANGE: TimeRange = { from: 'now-7d', to: 'now' }`
  - `resolveTime(text: string, now: Date, edge: 'from' | 'to'): Date | null` — `now`, `now±N(s|m|h|d|w|M|y)`, an optional `/(d|w|M|y)` rounding (start for `from`, end for `to`), or an ISO / `YYYY-MM-DD HH:mm` local time
  - `resolveRange(range: TimeRange, now: Date): { since: string; until: string } | null` (ISO; null when either side fails or `since >= until`)
  - `rangeLabel(range: TimeRange): string` — a quick range's label, else `"<from> to <to>"`
  - `QUICK_RANGES: { from: string; to: string; label: string }[]` — Last 5 minutes, 15 minutes, 30 minutes, 1 hour, 3 hours, 6 hours, 12 hours, 24 hours, 2 days, 7 days, 30 days, 90 days; Today (`now/d`–`now/d`), Yesterday (`now-1d/d`–`now-1d/d`), This week (`now/w`–`now/w`)
  - `shiftRange(range, direction: -1 | 1, now: Date): TimeRange` (absolute ISO result, by the width) and `zoomOut(range, now: Date): TimeRange` (width doubled about the centre, `to` capped at now → `to: 'now'`)
  - `readRecent(): TimeRange[]`, `rememberRange(range: TimeRange): void` — localStorage `scadbuddy.activity.recentRanges`, newest first, at most 5, unique, try/catch around storage

- [ ] Step 1: Failing tests with a fixed `now = new Date('2026-12-01T12:00:00Z')` under `TZ=UTC` (vitest config sets it, or construct expectations from local time): `resolveTime('now-6h')` is 06:00Z; `resolveTime('now/d', 'from')` is 00:00Z, `'to'` is 23:59:59.999Z; `resolveTime('garbage')` is null; `resolveRange({from:'now',to:'now-1h'})` is null; `shiftRange({from:'now-1h',to:'now'}, -1)` is 10:00Z–11:00Z; `zoomOut({from:'now-1h',to:'now'})` is `{from: 10:30Z ISO, to: 'now'}`; `rangeLabel({from:'now-24h',to:'now'})` is `Last 24 hours`.
- [ ] Step 2: Run; fail. Step 3: implement. Step 4: run; pass. Step 5: commit `feat(activity): time range parsing`.

### Task 3: `lib/queryTokens.ts` and the query mapping

**Files:** Create `frontend/src/lib/queryTokens.ts`, `frontend/src/lib/queryTokens.test.ts`; modify `frontend/src/lib/activityQuery.ts` (+ its test if present)

**Interfaces:**
- Consumes: `TimeRange`, `DEFAULT_RANGE`, `resolveRange` (Task 2).
- Produces:
  - `type Token = { key: string | null; value: string; start: number; end: number }` (`key` null for free text; `start`/`end` are offsets in the text, for completion)
  - `tokenize(text: string): Token[]` — split on white space outside double quotes; `key:value` when `key` matches `/^[a-z][a-z0-9_.]*$/`; quotes stripped from the value
  - `quote(value: string): string` — wraps in `"` when the value has white space or `"` (inner `"` escaped as `\"`)
  - `ActivityQuery` gains `from: string`, `to: string`; `since` is removed. `parseActivityQuery` reads `from`/`to`, maps a legacy `since` token; `toActivityParams` leaves out the default range; `apiParams(query, now = new Date())` sends `since`/`until` from `resolveRange`, nothing when it fails.
  - `ACTIVITY_KEYS: Record<string, keyof ActivityQuery>` = `{ kind: 'kind', status: 'status', by: 'principal', tool: 'tool', subject: 'subject' }`
  - `queryFromText(text: string, facetNames: ReadonlySet<string>, base: ActivityQuery): ActivityQuery` — `kind`/`status` tokens collect into comma lists; a key in `facetNames` sets `facets[key]`; any other token (unknown key included, as its whole `key:value` text) joins `q`. Keeps `base.from`/`base.to`.
  - `textFromQuery(query: ActivityQuery): string` — the inverse, in the order kind, status, by, tool, subject, facets, then `q`; values through `quote`.
- [ ] Step 1: Failing tests: `tokenize('kind:print  status:failed lid')`; `tokenize('subject:"project-name:My lid"')` gives value `project-name:My lid`; round trip `textFromQuery(queryFromText(t)) === t` for `kind:render kind:print by:browser subject:"a b" lid`; `colour:red` goes to `q` as `colour:red`; a legacy URL `?since=24h` parses to `from: 'now-24h'`; the default range is not in `toActivityParams`.
- [ ] Step 2–4: fail, implement, pass. Update `api/client.ts` `activityFacets(range: { since?: string; until?: string })` to send both.
- [ ] Step 5: Commit `feat(activity): query tokens and from/to in the URL`.

### Task 4: `TimeRangePicker`

**Files:** Create `frontend/src/components/activity/TimeRangePicker.tsx`, `.test.tsx`

**Interfaces:**
- Consumes: Task 2.
- Produces: `<TimeRangePicker value={TimeRange} onChange={(next: TimeRange) => void} />`

Layout: a trigger button (clock icon, `rangeLabel`), then shift back, shift forward and zoom out icon buttons with `aria-label`s "Earlier", "Later", "Zoom out". The popover (shadcn `Popover`) has two columns: left "From" and "To" inputs (mono), each with a calendar button (shadcn `Calendar` if present in `components/ui`, else a native `datetime-local`), "Apply time range", and "Recently used"; right a "Search quick ranges" input over the `QUICK_RANGES` list. Apply with a bad side shows "Enter a time like now-6h or 2026-12-01 09:00" under it; with `from` not before `to`, "From must be before To". A pick calls `rememberRange`.

- [ ] Step 1: Failing tests: picking "Last 6 hours" calls `onChange({from:'now-6h',to:'now'})`; typing `now-2h`/`now` and Apply calls it; `nope` shows the message and does not call it; "Earlier" calls it with the shifted range; searching "90" leaves only "Last 90 days".
- [ ] Step 2–4. Step 5: Commit `feat(activity): Grafana-style time range picker`.

### Task 5: `QueryBox` with completion, and the activity providers

**Files:** Create `frontend/src/components/activity/QueryBox.tsx`, `.test.tsx`; `frontend/src/components/activity/queryFields.ts`, `.test.ts`

**Interfaces:**
- Consumes: Task 3 (`tokenize`, `quote`), `labels.ts` (`principalLabel`, `subjectLabel`), `components/prints/status.ts` `statusLabel`.
- Produces:
  - `type Suggestion = { value: string; label: string; detail?: string }`
  - `type QueryField = { key: string; label: string; values(prefix: string): Promise<Suggestion[]> }`
  - `<QueryBox value={string} fields={QueryField[]} onChange={(text: string, opts: { typing: boolean }) => void} placeholder? label? />`
  - `activityFields(facets: ActivityFacets | undefined, selectedKinds: string[]): QueryField[]` — `kind` (kinds' labels), `status`, `by` (principals with counts as `detail`), `tool`, `subject` (`subjectLabel`), and with exactly one selected kind its filterable facets (`options` as values, else none)

Behaviour: an `Input` (mono text) with a listbox popover under it (`role="listbox"`, options `role="option"`, `aria-activedescendant`). Ctrl+Space, or typing right after `key:`, opens it. The token at the caret decides the list: no `:` yet → keys whose key or label starts with the typed text (`kind  Kind`); after `key:` → that field's `values(prefix)` filtered by value or label containing the prefix, case-insensitive, at most 50. ArrowUp/Down move, Enter/Tab accept (replace the token's text with `key:` + `quote(value)` + one space, caret after it), Escape closes. Typing calls `onChange(text, {typing:true})`; an accept calls it with `typing:false`. "/" focuses the box when not typing elsewhere (`lib/isTyping`, `agent/dom` `activeDialog`, as `FilamentSearchBox` does). Local text state as in `FilamentSearchBox` so the caret never jumps.

- [ ] Step 1: Failing tests: Ctrl+Space on empty shows the keys; typing `sta` then Ctrl+Space shows `status`; `status:` lists statuses; ArrowDown + Enter writes `status:failed `; a value with a space is written quoted; Escape closes; `activityFields` with one kind adds its filterable facets and with two kinds adds none.
- [ ] Step 2–4. Step 5: Commit `feat(activity): query box with completion`.

### Task 6: Wire the page

**Files:** Modify `frontend/src/pages/ActivityPage.tsx`, `ActivityPage.test.tsx`, `frontend/e2e/activity.spec.ts`; delete `frontend/src/components/activity/ActivityFilters.tsx`; modify `components/activity/labels.ts` (remove `SINCE_OPTIONS`, `sinceTime`, the `CHIPS_SHOWN` re-export if unused) and `labels.test.ts`; `docs/features/activity.md`.

**Interfaces:** Consumes Tasks 2–5.

The toolbar: `QueryBox` (grows) and `TimeRangePicker`, then "Clear" (only when filtered). `QueryBox` text is `textFromQuery(query)`; its change goes through `queryFromText` with the facet names of the single selected kind. The facets read uses `resolveRange` for `since`/`until` (throttle gate keyed by the range text, as it is keyed by `since` now). A relative range re-resolves `now` on each read, so live updates move the window.

- [ ] Step 1: Update `ActivityPage.test.tsx` and `e2e/activity.spec.ts` to drive the box (`status:failed`, Enter) and the picker; add a test that `?since=24h` still filters.
- [ ] Step 2–4: fail, implement, pass; run `pnpm exec playwright test e2e/activity.spec.ts`.
- [ ] Step 5: Update `docs/features/activity.md` (the box, its keys, the range). Commit `feat(activity): the page uses the query box and time range`.

### Task 7: Drawer basics — Temporal, trace, JSON

**Files:** Modify `frontend/src/components/activity/ActivityDrawer.tsx`, `ActivityDrawer.test.tsx`; create `frontend/src/lib/traceLink.ts`, `.test.ts`; create `frontend/src/components/activity/IdJson.tsx`

**Interfaces:**
- Produces:
  - `traceIdOf(traceparent: string | null | undefined): string | null` (the second of exactly 4 `-` fields, 32 hex, not all zeros)
  - `traceUrl(settings: Settings | undefined, traceparent): string | null` — `safeHttpUrl(template.replaceAll('{trace_id}', id))`
  - `<IdJson label value />` — `JsonView` with string values that match a known id shape linked: `library:<n>` → library file, `output:<id>`/an output id under key `output_id` → output page, `job_id`/`slice_job_id` → `/api/v1/jobs/<id>`, `archive_id` → the print's page. Use the app's existing link helpers (`lib/appLinks`, `components/AppLink.tsx`; find the library/output/print page paths in `App.tsx` routes).

The Workflow row shows `row.workflow_id` as the Temporal link when `temporalWorkflowUrl` gives one, plain text otherwise; the "Temporal" row is removed. The Trace row shows the trace id, linked by `traceUrl`. Request/Result/Error use `IdJson`.

- [ ] Step 1: Failing tests: workflow id is a link to the Temporal URL; no "Temporal UI" text; trace link built from a template `https://g/explore?q={trace_id}`; a malformed traceparent shows text, no link; JSON keys render with the highlighter's spans.
- [ ] Step 2–4. Step 5: Commit `feat(activity): workflow and trace links, highlighted JSON`.

### Task 8: Renderer registry, generic view, lineage, render/arrange, list thumbnails

**Files:** Create `frontend/src/components/activity/renderers/index.ts`, `Generic.tsx`, `Lineage.tsx`, `Render.tsx`, `useRowAsset.ts`, tests beside each; modify `ActivityDrawer.tsx`, `ActivityTable.tsx`

**Interfaces:**
- Produces:
  - `type RendererProps = { row: Activity; detail: ActivityDetail; advanced: boolean }`
  - `type Renderer = { match(kind: string): boolean; Hero: ComponentType<RendererProps>; thumbnail?(row: Activity): string | null }`
  - `rendererFor(kind: string): Renderer | null` (first match wins; null → generic only)
  - `<Lineage steps={{ label: string; caption?: string; thumb?: string | null; to: string }[]} />` — a horizontal row of thumbnail links with chevrons between, wrapping on narrow screens; each step is an `AppLink`/`Link`.
  - `<AssetThumb src alt to size="sm"|"lg" />` in `Lineage.tsx`: an `img` with lazy loading that hides itself on error, in a link.

The drawer: hero (the renderer's `Hero`) above the existing facts; the existing sections (stages, links, parts, JSON) form `Generic`, always shown below. A renderer catches its own fetch error and renders `Could not load the <thing>: <message>` (Review Focus). The table gets a first column with `renderer.thumbnail(row)` as a 32 px `AssetThumb`, empty cell when none.

Render renderer (`render`, `arrange`): `api.getJob(row.source_id)`; hero = the iso view image `/api/v1/jobs/<id>/views/iso.png` (check `api/jobs.py` for the view names), the colours (`getJobColours` swatches), plate count, bbox; lineage: model (`modelThumbnailUrl`, the model page at `row.facets.model_version`) → render (this job) → each output (`outputThumbnailUrl`, the output page). Thumbnail for the list: the view image URL from `source_id` (no fetch).

- [ ] Step 1: Failing tests (msw): a render row shows the view image and a lineage link to the model; a 404 job shows "Could not load the render: …" and the generic sections; an unknown kind shows only the generic view; the table shows a thumbnail for a render row.
- [ ] Step 2–4. Add a render row with a real-shaped job to `mocks/features/activity.ts` (and the job in its mock) so the dev page shows it. Step 5: Commit `feat(activity): renderers, starting with render`.

### Task 9: Print and imported-print renderers

**Files:** Create `renderers/PrintRun.tsx`, `renderers/ImportedPrint.tsx`, tests; register in `renderers/index.ts`

**Interfaces:** Consumes Task 8.

- Print (`print_run`): `api.getPrintRun(source_id)`; hero = plate thumbnails of `result.sliced_library_file_id` (`libraryPlateThumbnailUrl`), else the library file's thumbnail; facts: printer (facet `printer` label from facets options, else the id), slice settings as a definition list (`process_overrides` keys and values, filament settings, part settings), the slice job; lineage: source (subject `output:<id>` → output; `library:<id>` → library file) → slice (`slice_job_id`) → sliced file → print (`result.bambuddy_url` when http(s)). List thumbnail: the subject's thumbnail URL (`outputThumbnailUrl` / `libraryThumbnailUrl`).
- Imported print (`print_auto_import`): `detail.archive_id` → `api.getPrint(archive_id)`; hero = its first plate thumbnail; facts: file name, `reason`, `suggested`, facets `state`, `source`, `matched_by`; lineage: archive → matched model/library file from `subject`. LAN rows (`detail.lan_import_id`) show the file name and printer only.
- [ ] Step 1: Failing tests (msw) for both, including a run with no sliced file. Steps 2–4. Mocks: one row of each. Step 5: Commit `feat(activity): print and imported-print renderers`.

### Task 10: Operation renderers by subject

**Files:** Create `renderers/Operation.tsx`, test; register in `renderers/index.ts`

- Matches `operation.*`. Reads `row.subject`: `output:<id>` or a bare output id for `send`/`output_*`/`preview_slice` → output thumbnail and page; `library:<n>` → library file thumbnail and page; `archive:<n>` → print archive thumbnail and page; a model slug for `model_*`/`preset_*`/`model_media_*` → model thumbnail and page; `order_item:<id>` → "Order line item <id>" with a link to the order list filtered by it (no order id is on the row; see the follow-up issue). Anything else → no hero.
- [ ] Step 1: Failing tests per subject shape. Steps 2–4. Step 5: Commit `feat(activity): operation renderers by subject`.

### Task 11: Follow-up issues and the PR

- [ ] File the spec's "Follow-up issues" on eh-homelab/ScadBuddy, one each, each linking the spec, labelled `enhancement`.
- [ ] Run the full frontend checks (`pnpm lint && pnpm typecheck && pnpm test` scoped to activity files, then `pnpm exec playwright test e2e/activity.spec.ts`) and the backend tests of Task 1.
- [ ] Open the PR `feat(activity): one query box, a Grafana time range and renderers per kind`, body linking the spec and the follow-up issues.
