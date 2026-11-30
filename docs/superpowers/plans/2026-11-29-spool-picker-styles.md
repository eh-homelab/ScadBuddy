# Spool picker styles, remembered (#8704, PR 1 of 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The shared spool picker has three styles: List, Tiles and Palette. The person switches the style in the picker. ScadBuddy remembers the last style and the last way in (pick or scan) in Settings, so the choice follows the person to every screen and device.

**Architecture:** One settings row, `spool_picker`, holds `{style, way}`. It is a remembered choice (#6219, #322): "Forget all" drops it, and a "Remember" toggle in the picker turns it off. `HandWay` (`frontend/src/components/filament/IdentifySpool.tsx`) draws its rows in the chosen style; `IdentifySpool` opens on the remembered way. Every place that uses the shared picker gets the styles with no change of its own.

**Tech Stack:** Python 3.12 (FastAPI, pydantic) for the settings field; React 19, TypeScript, shadcn/ui, vitest with msw.

**Spec:** eh-homelab/ScadBuddy#8704 (the story, items 1 and 2) and the owner's approval of this design on 2026-11-29 (in session f5c2f8ba; recorded on #8704).

## Design (approved by the owner, 2026-11-29)

- Three styles: **List** (today's "Pick by hand" rows), **Tiles** (a swatch grid like the print dialog's tile grid), **Palette** (compact one-line rows under a focused search, like the Ctrl K quick find).
- A style switch in the picker's header.
- The last style and the last way in are stored on the account through the remembered-choices store, with a "Remember" toggle. "Forget all" in Settings drops them.
- Two PRs. This plan is PR 1: the styles and the remembered choice, in every place that already uses the shared picker. PR 2: a scan button on the remaining search and code boxes (the Filament tabs' search, the quick find, the Station and code pages).

## Rulings

Each is also on eh-homelab/ScadBuddy#8704.

- The app's settings live only in the Python API (`library/settings_store.py`, `api/settings.py` `PUT /settings`). Go core's `/settings` is the agent's own `ai_settings`, so this field has no Go copy.
- The row is `spool_picker`, a JSON object `{style: "list" | "tiles" | "palette", way: "pick" | "scan" | null, remember: bool}`. Null (no row) is "nothing remembered": the picker opens on List and no way. It joins `REMEMBERED_ROWS`.
- Remember defaults on. The row stores `remember` (default true), so Off persists as `{style: "list", way: null, remember: false}` and stops the writes; the picker still switches styles for this screen. "Forget all" deletes the row, which goes back to on (ruling at the Task 2 dispatch, 2026-11-29; it replaced "the toggle's state is the row's presence", which could not keep Off across a reload).
- In tick mode (`multiple`), the switch offers List and Tiles only. Palette is for a single pick.
- A caller's `pinned` suggestions keep their own look in every style.
- The remembered way is `pick` or `scan`: a tag tap goes through the scan way, so `tap` could never be stored (Task 2 review, 2026-11-29). Task 4 maps the picker's `hand` way to `pick`.
- A failed settings read or write never blocks a pick: the picker falls back to List and says nothing.
- Each picker takes the remembered way once, when it opens or when the first read answers; after that it follows only its own changes, so a way change in one picker never changes another picker's way or its named spool (Task 4 review, 2026-11-29).
- A remembered scan way opens paused: no NFC scan and no camera until the person presses "Start scan". A click on the Scan radio starts them at once. So a screen with several pickers never listens in all of them, and no permission prompt comes without a gesture (Task 4 review, 2026-11-29).
- A forget in Settings (the row's forget or "Forget all") resets the shared picker choice in that tab, so a loaded picker does not write the old row back (Task 4 review, 2026-11-29).
- Settings must show the choice: `RememberedChoices` (`GET`/`DELETE /settings/remembered`) carries `spool_picker`, and the Remembered choices panel lists it (kind "Spool picker", subject "Every spool picker", value like "Tiles, scan") with its own forget (`PUT /settings {spool_picker: null}`). The backend field is in Task 1; the panel row is in Task 4 (Task 1 review, 2026-11-29).

## Global Constraints

- Simplified Technical English in every user-visible string, comment and doc.
- No new dependency. No migration (settings rows are jsonb by key).
- Every setting has an entry in `backend/scadbuddy/core/setting_docs.py` (`tests/test_setting_docs.py` checks it).
- Local runs: only the test files a task changes, one at a time (`uv run pytest <file>` without `-n`, needs no Postgres only if the file needs none — else leave it to CI; `pnpm exec vitest run <file>`), plus ruff, mypy, eslint and `pnpm typecheck`. Never a full suite, Playwright, Postgres or Docker.
- Load the `frontend-design` skill before UI work.
- A test must not depend on runner speed or the date.

## Review Focus

1. A slow or failed settings read: the picker shows List at once, and a later answer does not reset a style the person already chose.
2. Two pickers on one screen (the print dialog has several slots): a switch in one shows in the others after the write, and no write loop starts.
3. Keyboard: the style switch, and arrow keys in Tiles and Palette, never commit a pick in the callers that confirm with a button (`NewTag`, the Ledger).
4. Tick mode in Tiles: at most `max`, the same rules as the List.
5. "Forget all" in Settings removes `spool_picker`.

---

### Task 1: The `spool_picker` settings row

**Files:**
- Modify: `backend/scadbuddy/library/settings_store.py` (`StoredSettings`, `SettingsPatch`, `REMEMBERED_ROWS`)
- Modify: `backend/scadbuddy/api/settings.py` (the view, if it lists fields)
- Modify: `backend/scadbuddy/core/setting_docs.py`
- Test: the settings store and route tests (find them with `grep -rl REMEMBERED_ROWS backend/tests`)

**Interfaces:**
- Produces: `GET /api/v1/settings` returns `spool_picker: {style, way} | null`; `PUT /api/v1/settings` takes `spool_picker` (an object sets it, `null` clears it); `DELETE /settings/remembered` clears it.

- [ ] Tests: a PUT with `{style: "tiles", way: "scan"}` reads back; a PUT with null clears it; an unknown style is 422; "Forget all" clears it.
- [ ] Implement. ruff, mypy. Run only the changed test files that need no Postgres; leave the rest to CI and say so.
- [ ] Commit.

### Task 2: `useSpoolPickerChoice`

**Files:**
- Create: `frontend/src/lib/spoolPickerChoice.ts` (+ `.test.ts`)
- Modify: the msw settings mock, so it keeps `spool_picker`

**Interfaces:**
- Produces: `useSpoolPickerChoice(): { style: PickerStyle; way: Way | null; remember: boolean; setStyle(s): void; setWay(w): void; setRemember(on): void }`, `type PickerStyle = 'list' | 'tiles' | 'palette'`. It starts on `list`, reads the settings once per page (shared by every picker on the page), writes only when `remember` is on, and never undoes a choice made while the read was pending.

- [ ] Tests: the default; a read that answers `tiles`; a choice made before the read answers wins; `setRemember(false)` writes null; a failed read keeps List; two hooks on one page share the value.
- [ ] Implement. Run the test file; eslint; typecheck. Commit.

### Task 3: Tiles and Palette in `HandWay`, and the switch

**Files:**
- Modify: `frontend/src/components/filament/IdentifySpool.tsx` (`HandWay`)
- Create (if it keeps `IdentifySpool.tsx` from growing much): `frontend/src/components/filament/identify/SpoolTiles.tsx`, `SpoolPalette.tsx`
- Test: `IdentifySpool.test.tsx`

**Interfaces:**
- Consumes: Task 2's hook.
- Keeps: every current `HandWay` prop and its rules (`narrow`, `allowArchived`, `multiple`, `pinned`, search and filters, details).

- [ ] Tests: the switch shows List, Tiles, Palette (only List and Tiles with `multiple`); each style lists the same spools for the same search; a pick in Tiles and in Palette calls `onIdentified`; tick mode in Tiles keeps `max`; the switch never calls `onIdentified`.
- [ ] Implement.
- [ ] Run the file; eslint; typecheck. Commit.

### Task 4: The remembered way and the Remember toggle

**Files:**
- Modify: `frontend/src/components/filament/IdentifySpool.tsx` (`IdentifySpool`: the way radios)
- Test: `IdentifySpool.test.tsx`, and the callers' tests that assert the first way shown

- [ ] Settings → Remembered choices (`frontend/src/pages/settings/RememberedChoicesPanel.tsx`, the settings mock): a `spool_picker` row with its own forget; "Forget all" shows when it is the only remembered choice. Test it in the panel's test file.
- [ ] Tests: with `way: "scan"` remembered, the picker opens on the scan way; choosing "Pick by hand" stores `pick`; "Remember" off stops the writes and clears the row; a caller's `pinned` suggestions stay on top whatever the way.
- [ ] Implement. Run the changed files; eslint; typecheck. Commit.

### Task 5: Docs

- [ ] `docs/features/spools-and-filament.md`: the styles, the switch, the remembered choice and "Forget all".
- [ ] `frontend/CLAUDE.md`: the hook and the `spool_picker` row in one line.
- [ ] Commit.
