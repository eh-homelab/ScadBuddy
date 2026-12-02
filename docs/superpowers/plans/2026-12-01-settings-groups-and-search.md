# Settings: groups, pages and search — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Settings gets a search over every setting, and a left-column tree of groups and short pages
in place of eight areas with a strip of section links.

**Architecture:** Frontend only. A search index is built in the browser from the section registry,
the field lists that already exist (`values.ts` `HAND_LAID`, `fields.ts` `RUNTIME_FIELDS`), new
`keys`/`entries` exports on section modules, and `GET /settings` `docs`. Then the area model becomes
group → page → section, with the redirects and links moved. Then `connection` and `filament` split.

**Tech Stack:** React 19, react-router, shadcn/ui (`Sheet`, `Sidebar*`), vitest + Testing Library,
msw mocks, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-01-settings-groups-and-search-design.md`

## Global Constraints

- Frontend only; no API, agent route or setting key changes.
- Load the `frontend-design` skill before any UI task.
- `frontend/src/pages/settings/areas.ts` (later the group/page module) imports no section (#5016).
- No nav row scrolls sideways or wraps; long titles truncate with a tooltip.
- A page holds at most five sections.
- A page never disappears while the user is on it.
- Drafts survive moves inside Settings; the leave guard asks only when Settings is left.
- Every link that names a section id keeps working.
- Docs and comments follow the root `CLAUDE.md` "Writing docs and comments" rules (no counts, no line numbers).
- Run locally only lint, typecheck and build (`pnpm lint`, `pnpm exec tsc -p tsconfig.app.json --noEmit` after `pnpm gen:api`, `pnpm build`) plus the vitest files the task touches; CI runs the rest.

## Review Focus

- A search for a setting on an area or page not yet mounted opens it and highlights the control
  (mount happens on navigation, then the scroll). Test in Task 3.
- A search while a section holds unsaved edits navigates without losing the draft and without the
  leave dialog. Test in Task 3.
- A query with regex characters or only spaces (`(`, `.*`, `   `) neither throws nor lists
  everything. Test in Task 1.
- An old bookmark `/settings/printing` (no hash) after PR 2 lands on Printing › Print defaults, and
  `/settings/general#connection` on the page holding `connection`. Test in Task 4.
- The phone layout (390 px) never scrolls sideways with a long group open. Test in Task 5 (e2e
  `settings-tap-targets.spec.ts` plus a scrollWidth check).

---

## PR 1 — Search (on today's areas)

Branch `feat/settings-search`. Carries the spec and this plan.

### Task 1: The search index and matcher

**Files:**
- Create: `frontend/src/pages/settings/search/index.ts`
- Test: `frontend/src/pages/settings/search/index.test.ts`

**Interfaces:**
- Produces:
  - `type SearchEntry = { kind: 'setting' | 'control' | 'section' | 'elsewhere'; title: string; help?: string; key?: string; sectionId?: string; where: string; href: string }`
    (`where` is "Area › Section" in PR 1, "Group › Page" from PR 2; `href` is the address to open).
  - `keysOf(section: { id: string; keys?: readonly string[] }): string[]` — `HAND_LAID[id]`, the
    `RUNTIME_FIELDS` of that section and the module's own `keys`, without duplicates.
  - `buildIndex(sections: readonly SettingsSection[], docs: Settings['docs'], hidden: (sectionId: string) => boolean): SearchEntry[]`
  - `searchSettings(index: readonly SearchEntry[], query: string): SearchEntry[]`
  - `controlId(sectionId: string, key: string): string` — `section.fieldIds?.[key] ?? 'setting-' + key`.
- `SettingsSection` (in `registry.ts`) gains optional `keys?: readonly string[]`,
  `entries?: readonly { title: string; help?: string }[]`, `fieldIds?: Readonly<Record<string, string>>`;
  `loadSections` copies them and rejects a non-array `keys`/`entries`.

- [ ] **Step 1: Write failing tests** in `index.test.ts`:
  - `searchSettings` with "render timeout" returns the `render_timeout` setting entry first.
  - Every typed word must match (case-insensitive) title, help, key or `where`: "bambuddy key" finds
    `bambuddy_api_key`, "bambuddy zzz" finds nothing.
  - Title matches rank above help-only matches; `setting` above `section` entries.
  - `"("`, `".*"`, `"   "` and `""` return `[]` and do not throw.
  - `buildIndex` leaves out entries whose section `hidden` returns true.
  - `keysOf({id: 'connection'})` contains `bambuddy_url` and `public_url`.
- [ ] **Step 2:** `pnpm exec vitest run src/pages/settings/search/index.test.ts` → FAIL (module missing).
- [ ] **Step 3: Implement** the module. Token match over lower-cased text; rank by (kind, title hit,
  then registry order). No regex built from input.
- [ ] **Step 4:** the same run → PASS.
- [ ] **Step 5: Commit** `feat(settings): a search index over every setting`.

### Task 2: Coverage — every documented key is in search or listed

**Files:**
- Create: `frontend/src/pages/settings/search/coverage.ts`
- Test: `frontend/src/pages/settings/search/coverage.test.ts`
- Modify: section modules in `frontend/src/pages/settings/sections/` that render settings not in
  `HAND_LAID`/`RUNTIME_FIELDS` (add `keys`, and `fieldIds` where the control's id is not
  `setting-<key>`), and agent-served or action sections (add `entries`).

**Interfaces:**
- Produces from `coverage.ts`:
  - `DEPLOYMENT_ONLY: Readonly<Record<string, string>>` — key → reason (shown only in About).
  - `EDITED_ELSEWHERE: Readonly<Record<string, { href: string; where: string; reason: string }>>`
  - `NO_CONTROL: Readonly<Record<string, string>>` — key → reason.
- `buildIndex` (Task 1) adds an `elsewhere` entry for each `EDITED_ELSEWHERE` key, `href` its route.

- [ ] **Step 1: Write failing tests** in `coverage.test.ts`, over `settingDocs` from `mocks/fixtures`:
  - each key in `settingDocs` is claimed by exactly one section's `keysOf`, or is in exactly one of
    the three lists (message names the key);
  - each key a section claims is in `settingDocs`;
  - each list entry has a non-empty reason and names a key in `settingDocs`;
  - each section with `servedByAgent` area and no `keys` has at least one `entries` item.
- [ ] **Step 2:** run → FAIL, listing the unclaimed keys.
- [ ] **Step 3:** claim each listed key: in the section that renders its control (`keys`), else in the
  right list. Known starting points (builder check, 2026-12-01): `filament_label_template`,
  `filament_label_output` → elsewhere `/filament/labels`; `filament_label_queue`,
  `filament_label_job_options` → elsewhere (the label-queue print UI's route);
  `storefront_requests_enabled` → elsewhere `/storefront`; `store_max_total_bytes`, `store_max_count`,
  `worker_cache_max_bytes`, `event_log_retention_kinds`, `storefront_renders_per_minute`,
  `storefront_renders_per_day`, `storefront_render_concurrency`, `storefront_draft_ttl_days`,
  `storefront_prepare_cap`, `payment_webhook_readers` → `NO_CONTROL` unless a control is found;
  bootstrap keys (`core/settings.py` `BOOTSTRAP_FIELDS`) shown in About → `DEPLOYMENT_ONLY`.
  `entries` for Assistant, Tools & plugins and MCP sections: the visible labels of their controls.
- [ ] **Step 4:** run → PASS. Extend `fieldDocs.test.tsx`'s render test: for each key a form
  section claims, `document.getElementById(controlId(section, key))` exists.
- [ ] **Step 5: Commit** `feat(settings): every documented setting is in search or listed`.

### Task 3: The search field in Settings

Load `frontend-design` first.

**Files:**
- Create: `frontend/src/pages/settings/search/SettingsSearch.tsx`
- Modify: `frontend/src/pages/settings/SettingsShell.tsx` (field above the area list; below `md` above
  the strip), `frontend/src/pages/settings/collapseState.ts` or `sectionNav.ts` only if the highlight
  needs a hook.
- Test: `frontend/src/pages/settings/search/SettingsSearch.test.tsx`, `frontend/e2e/settings-search.spec.ts`

**Interfaces:**
- Consumes `buildIndex`, `searchSettings`, `controlId` (Task 1), the settings cache `docs`, and
  `CollapseContext.empty` for `hidden`.
- Produces `<SettingsSearch sections={…} onOpen?={() => void} />` (`onOpen` closes the phone sheet in PR 2).

Behaviour (spec "Search"): input labelled "Search settings"; while it holds text the results list
(`role="listbox"`, options with title and `where`) replaces the area list; ArrowUp/ArrowDown move,
Enter opens, Escape clears; no result shows `No setting matches "<text>".` Opening navigates to the
entry's `href` (`/settings/<area>#<section>` in PR 1), clears the query, then once the control with
`controlId` exists, scrolls it into view, focuses it and sets `data-search-hit` for 2 s (CSS ring).

- [ ] **Step 1: Write failing tests**: typing "render timeout" lists "Render timeout" with its
  `where`; Enter navigates to the rendering section's address and the `setting-render_timeout`
  control gets focus and `data-search-hit`; Escape restores the area list; with a dirty section,
  opening a result keeps the dirty badge and shows no leave dialog; an `elsewhere` entry links out.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** run → PASS. Add `e2e/settings-search.spec.ts` (mocked app): search "bambuddy url",
  Enter, the URL field is focused; at 390 px the page has no sideways scroll.
- [ ] **Step 5:** update `docs/features/settings-and-sign-in.md` (search, the coverage lists). Commit
  `feat(settings): search every setting from the Settings column`.

---

## PR 2 — Groups, pages and the tree nav

Branch `feat/settings-groups`, from `main` after PR 1 merged.

### Task 4: The group/page model

**Files:**
- Modify: `frontend/src/pages/settings/areas.ts` (stays section-free), `registry.ts`, every module in
  `sections/` (`area` → `group` + `page`), `agentFields.tsx`, `frontend/src/agent/global.ts`
- Test: `frontend/src/pages/settings/registry.test.ts`, `areas` tests (new `areas.test.ts` if none)

**Interfaces:**
- Produces in `areas.ts`:
  - `type GroupId = 'printers' | 'printing' | 'bambuddy' | 'filament' | 'shop' | 'library' | 'assistant' | 'tools' | 'access' | 'system'`
  - `GROUPS: readonly { id: GroupId; title: string }[]` in the spec table's order
  - `PAGES: readonly { group: GroupId; id: string; title: string; order: number; servedByAgent: boolean }[]`
  - `type SettingsLocation = { group: GroupId; page: string; hash: string }`
  - `resolveLocation(pathname, hash, sections?): SettingsLocation`, `settingsTarget(hash, sections?)`
  - `OLD_AREA_PAGE: Readonly<Record<string, { group: GroupId; page: string }>>` — the spec's map
    (`general` → bambuddy/connection, `printing` → printing/defaults, `library` → library/projects,
    `assistant` → assistant/status, `tools` → tools/builtin, `mcp` → access/mcp,
    `audits` → access/audit-log, `system` → system/diagnostics).
  - `pageHref(loc: { group: GroupId; page: string }, section?: string): string`
- Section modules export `group: GroupId` and `page: string` (no `area`). Map per the spec table; in
  this PR `connection` stays whole on bambuddy/connection and `filament` whole on filament/filament.
- `SectionRef = { id: string; group: GroupId; page: string }`.

- [ ] **Step 1: Write failing tests**: `resolveLocation('/settings/printing', '')` →
  printing/defaults; `('/settings/general', '#connection')` → bambuddy/connection `#connection`;
  `('/settings/anything', '#printers')` → printers/printers; `('/settings', '')` → printers/printers;
  `('/settings/shop', '')` → shop's first page; every `LEGACY_ANCHORS` entry resolves; registry:
  each section's page exists in `PAGES`, no page has more than five sections, every page has a section.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** run → PASS (plus `pnpm exec tsc`).
- [ ] **Step 5: Commit** `refactor(settings): groups and pages in place of areas`.

### Task 5: The tree nav, pages and the phone sheet

Load `frontend-design` first.

**Files:**
- Modify: `frontend/src/pages/settings/SettingsShell.tsx`, `sectionNav.ts` (drop the strip's use or delete if unused)
- Create: `frontend/src/pages/settings/SettingsTree.tsx`
- Test: `SettingsShell.test.tsx`, `frontend/e2e/settings.spec.ts`, `settings-tap-targets.spec.ts`

**Interfaces:**
- Consumes Task 4's model, Task 3's `SettingsSearch`.
- Produces `<SettingsTree location sections dirtyIds onNavigate? />`.

Behaviour (spec "Navigation", "Mounting and drafts"): from `md` a left column: search, then every
group on one line, the current group open with its pages; truncate + `title` tooltip; dirty dot on page
and group. Page heading is the breadcrumb `Group › Page`, then its sections stacked; the sticky section
strip is gone. Pages mount on first open and stay mounted hidden; pages holding an
`AGENT_FIELD_HOME` section mount at once. Hide rule: a page with `servedByAgent` is hidden in the tree
and in search only when `useAiAvailability().state === 'not_configured'`; a direct link to it shows the
existing "Nothing here until the assistant service is set up" note; `unavailable`/`unreachable` keep it
with the existing "not answering" note; a mounted page whose sections are all empty stays and shows
one line saying why. Below `md`: a button `Group › Page ▾` opens a shadcn `Sheet` (left) with search and
tree; choosing a page or a result closes it. `/settings/<group>` redirects to its first page the rule
does not hide.

- [ ] **Step 1: Write failing tests** (`SettingsShell.test.tsx`): the tree lists every group; the
  current group shows its pages; clicking a closed group opens its first page; a dirty section marks
  its page and group; switching pages keeps a draft; with AI `not_configured` the MCP access page is
  not in the tree and a direct link shows the note; a page whose sections are all empty stays visible
  with its note; below `md` the button opens the sheet and a page choice closes it.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS; update the two e2e specs (no section
  strip; tap targets in the sheet); add a 390 px `scrollWidth <= clientWidth` check.
- [ ] **Step 5: Commit** `feat(settings): a tree of groups and pages, and a sheet on phones`.

### Task 6: Every old address and area name moved

**Files (find with the spec's grep):** `agent/src/tools/browser.ts` and `frontend/src/agent/catalog.ts`
(together; `agent/test/browserTools.test.ts`), `agent/src/tools/printers.ts`, `settings.ts`,
`coverage.ts`, `plugins/scadbuddy/skills/print/SKILL.md`, `skills/filament/SKILL.md`,
`plugins/scadbuddy/README.md`, every `/settings/<area>` link, href and constant in `frontend/src`
(e.g. `filamentLinks.ts`, `lanBlock.ts`, `unfulfilRules.ts`, `McpAuthBanner`, `AccountMenu`,
`ProfileFetchPanel.tsx` help text), the e2e specs that open a bare area path, `frontend/CLAUDE.md` text
that says "Settings → <Area>", `docs/features/settings-and-sign-in.md`.

- [ ] **Step 1:** `grep -rnE "/settings/(general|printing|library|assistant|tools|mcp|audits|system)\b|Settings → " frontend agent plugins docs/features` and list the hits.
- [ ] **Step 2:** rewrite each to the new address (`pageHref`) or the new "Group › Page" name. Agent
  tool text lists the groups and says `#<section>` opens one section.
- [ ] **Step 3:** run the touched vitest files, `agent` `pnpm exec vitest run test/browserTools.test.ts`,
  and `pnpm lint`. The grep in Step 1 now hits only `OLD_AREA_PAGE`/`LEGACY_ANCHORS` and their tests.
- [ ] **Step 4: Commit** `fix(settings): links and text name the new Settings pages`.

---

## PR 3 — Bambuddy group and filament split

Branch `feat/settings-bambuddy-split`, from `main` after PR 2 merged.

### Task 7: Split `connection` and `filament`

**Files:**
- Create: `sections/server-address.tsx` (`public_url`; system/server-address),
  `sections/bambuddy-sync.tsx` (bambuddy/filament-sync), `sections/bambuddy-imports.tsx`
  (bambuddy/imports), and as many `filament-*.tsx` modules as the remaining filament controls need
  (at most five sections on the filament page; more pages if needed).
- Modify: `sections/connection.tsx`, `sections/filament.tsx` (or remove it; its id `filament` must stay
  on the section that holds the main filament settings), `fields.ts` `SectionId` and the
  `RUNTIME_FIELDS` sections, `values.ts` `HAND_LAID`, `agentFields.tsx` (`public_url` →
  `server-address`), `areas.ts` `PAGES` and `LEGACY_ANCHORS` (`inventory`, `native-spools` → the
  `filament` section), `search/coverage.ts` if a key moves, e2e `filament-sync.spec.ts`,
  `filament-rfid.spec.ts`, `frontend/CLAUDE.md` filament notes that name the Settings place.
- Test: the existing `sections/filament.test.tsx`, `connection.test.tsx`, split to follow the modules;
  `fieldDocs.test.tsx`; `coverage.test.ts`.

Rule (spec "The rule for Bambuddy settings"): to Bambuddy — sync directions (`filament_sync`), sync
status, passes, `filament_sync_pass_ttl_days`, reset links, `filament_preset_mirror`,
`filament_auto_add_unknown_rfid`, the presets and spools imports; stays with its feature — library and
slicer backends, the print watcher's Bambuddy source, a printer's Bambuddy link. Bambuddy › Connection
lists those staying controls with links (`pageHref`).

- [ ] **Step 1:** move tests first: each test of a moved control renders the new module; add a test that
  Bambuddy › Connection links to the library backend, slicer backend and print-watcher controls;
  `resolveLocation('', '#native-spools')` lands on the `filament` section.
- [ ] **Step 2:** FAIL. **Step 3:** move the code (no behaviour change; each section keeps its own Save).
- [ ] **Step 4:** PASS, plus `coverage.test.ts`, `fieldDocs.test.tsx`, `pnpm lint`, tsc.
- [ ] **Step 5: Commit** `feat(settings): a Bambuddy group; public_url under System`.
