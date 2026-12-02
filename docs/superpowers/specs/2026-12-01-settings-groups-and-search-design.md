# Settings: groups, pages and search

Date: 2026-12-01. Status: approved by the owner on 2026-12-01. Tracking: #9493.

## Intent

Settings is overwhelming. The owner uses it for three jobs:

- find one setting;
- set up a new feature's settings;
- check that the values are correct.

This change does two things for now: it adds search, and it makes the grouping better with more and
smaller pages. The two lower levels of navigation move into one tree in the left column. Nothing in
the nav runs across the top of the page, scrolls sideways or wraps.

## What exists (measured 2026-12-01 on `main` at 43ca1c7bb)

- `frontend/src/pages/settings/areas.ts` `AREAS`: eight areas at `/settings/<area>`.
- `frontend/src/pages/settings/sections/*.tsx`: one module per section. Each exports `id`, `area`,
  `title`, `order`, `Component` and, optionally, `hideWhenEmpty`. `registry.ts` `loadSections`
  reads them with an eager glob.
- `SettingsShell.tsx`: a left column of areas. Below `md` it becomes a strip that scrolls sideways.
  It also has a sticky strip of section links across the top of the pane, which wraps from `sm`
  up and scrolls sideways below `sm`. An area mounts when it is first opened and stays mounted,
  hidden, so that a draft survives a switch. The areas that hold an agent field
  (`agentFields.tsx` `AGENT_FIELD_HOME`) mount at once.
- `areas.ts` `LEGACY_ANCHORS` and `settingsTarget`/`resolveLocation` send an old hash or a bare
  section id to the right area. `frontend/src/agent/global.ts` uses `resolveLocation`.
- Settings has no search.
- `backend/scadbuddy/core/setting_docs.py` `SETTING_DOCS` holds the title and the description of
  each setting. `GET /settings` returns them as `docs`.
- Size: `sections/filament.tsx` has about 1,200 lines, most of them for Bambuddy sync.
  `connection.tsx` (the Bambuddy connection, and `public_url`) has about 430 lines, and
  `payments.tsx` has about 390.
- Some settings in `SETTING_DOCS` have no control in Settings: some have their control on another
  page (the filament Labels page, the Storefront page), and some have no control at all. The
  settings the agent serves (Assistant, Tools & plugins, MCP access) are not in `SETTING_DOCS`.

## Goals

- Group pages by what the owner is doing, in about ten groups, with short pages in each group.
- All Bambuddy settings go in one group of their own (the owner, 2026-12-01). Bambuddy is only a
  sync target (decision of 2026-11-23). With its settings in one place, they are easy to find and
  later easy to retire.
- Printers and Printing are separate groups (the owner, 2026-12-01).
- Search finds a setting by its title, its help text, its key, or the name of its page or group.
  A result opens the page and points at the setting.
- The nav is one tree in the left column. On a phone, the tree is in a sheet.

## Non-goals

- A guided setup or a wizard.
- A "changed from default" or "needs attention" view. The new structure makes such a view easier
  to add later.
- Hiding advanced settings.
- Any backend change: no setting changes its key, meaning, default or storage. The typed field
  schema (#889) stays separate.
- Changes to the Tools & plugins page's own controls (#2171, #4208).

## Anti-goals (a failure even if it works)

- A link that worked before (a bookmark, a link in the UI, a link from the agent, the plugin skill
  or docs) opens the wrong place or the General page.
- An unsaved draft is lost when the user moves to another page in Settings, or the leave guard
  stops asking.
- The agent's `set_field` cannot find a field because its page did not mount.
- Any nav row scrolls sideways or wraps onto a second line.
- Opening Settings becomes slower because every page mounts (#5016, and the lazy mount in
  `SettingsShell`).

## Approaches

- **A. Keep the eight areas and add search.** This costs the least. But it leaves the long
  pages: Filament keeps about 1,200 lines, and System keeps payments beside sign-in. It fixes
  "hard to find" and not "overwhelming". Rejected.
- **B. Groups of small pages, with search (chosen by the owner, 2026-12-01).** The left column
  holds a tree of groups, and the open group shows its pages. Large sections split into pages.
  Search sits above the tree.
- **C. One long page, filtered in place (as in VS Code).** All areas must mount for the filter to
  work. Tools & plugins and System hold thousands of rows, and that load is the reason areas
  mount lazily now. Rejected.

## Design

### Model

Three levels: **group → page → section**.

- A *group* takes the place of an area. `AREAS` becomes `GROUPS`: `id` and `title`.
- A *page* is new. It has an `id` that is unique in its group, a `title`, an `order` and
  `servedByAgent`. A page holds one or more sections. A page's URL is
  `/settings/<group>/<page>`. `servedByAgent` moves from the area to the page because a group
  can mix pages that the agent serves with pages that the API serves, as Access & security does
  (my call).
- A page holds a few sections, never a long list (the owner, 2026-12-01: "in-page sections are
  ok, but not 200 of them"). The limit is five sections on a page. A page that needs more splits
  into two pages. A unit test over the registry enforces the limit.
- A *section* keeps its module, its `id` and its `Component`. It replaces `area` with
  `group` and `page`. Section ids do not change, so `AGENT_FIELD_HOME`, the anchors and the
  tests that name them continue to work.
- Each section module also exports `keys`: the setting keys (the keys of `SETTING_DOCS`) whose
  controls it renders. Search reads their titles and descriptions from `docs`.
- A section can also export `entries`: a static list of `{ title, help? }` for the controls
  whose text is not in `SETTING_DOCS`. Two kinds of control need this:
  - controls that are not settings, for example "Import presets from Bambuddy now";
  - the settings the agent serves (Assistant, Tools & plugins, MCP access). Their labels live in
    components such as `components/ModelSetting`, and `GET /settings` does not return them.
  The section module holds this text, so search never calls the agent, which can be down (my call).

### Groups and pages

The owner approved this grouping on 2026-12-01. The builder can change page names and split
pages further when a page is still long, and lists the final map in the PR.

| Group (`id`) | Page | Sections now |
|---|---|---|
| Printers (`printers`) | Printers | `printers` |
| | Hotend usage | `hotend-usage` |
| Printing (`printing`) | Print defaults | `printing` |
| | Print watcher | `print-watcher` |
| | Remembered choices | `remembered` |
| Bambuddy (`bambuddy`) | Connection | `connection` without `public_url` |
| | Filament sync | the sync parts of `filament` (see below) |
| | Imports | the one-time imports from `filament` (Bambuddy's presets and spools) |
| Filament (`filament`) | Filament | the parts of `filament` that are not Bambuddy's |
| Shop (`shop`) | Orders | `orders` |
| | Pricing | `storefront-pricing` |
| | Payments | `payments` |
| | Customer mail | `storefront-mail` |
| Library (`library`) | Projects & files | `projects` |
| | Uploads | `uploads` |
| | Fonts | `fonts` |
| | Libraries | `libraries` |
| | Rendering & preview | `rendering`, `preview` |
| | Off-box history | `git-remote` |
| Assistant (`assistant`) | Status & model | `assistant-credentials`, `model` |
| | Sessions & limits | `session-limits`, `session-runtime`, `render-limits`, `images`, `workspace` |
| | Memory & notifications | `memory`, `notifications` |
| | Flow answerers | `flow-answerers` |
| Tools & plugins (`tools`) | Built-in | `builtin` |
| | Packages | `packages` |
| | Hosted plugins | `hosted-plugins` |
| | Remote MCP plugins | `remote` |
| Access & security (`access`) | Sign-in | `sign-in` |
| | Tokens | `access-tokens` |
| | Signed-in sessions | `signed-in-sessions` |
| | Service credentials | `service-credentials` |
| | MCP access | `mcp-auth-mode`, `mcp-access-tokens`, `mcp-oidc`, `mcp-connect`, `mcp-plugin-feed` |
| | Audit log | `audit-log` |
| System (`system`) | Server address | `public_url`, in a new section split from `connection` |
| | Diagnostics | `diagnostics` |
| | Administration | `administration` |
| | About | `about` (with its deployment values) |

The order of the groups in the column is the order of this table.

**The rule for Bambuddy settings.** A control goes to the Bambuddy group when it acts only on
Bambuddy or on the data that moves to or from Bambuddy. The sync directions, the sync status, the
sync passes and their retention, the link reset, the preset mirror, letting Bambuddy add unknown
RFID spools, and the one-time imports all go there. A control that chooses between Bambuddy and
ScadBuddy's own (the library and slicer backends in `projects`, the Bambuddy source of the print
watcher, a printer's Bambuddy link in `printers`) stays with its feature. The Bambuddy group's
Connection page lists those controls with links to them. The `filament` module splits into new
section modules, each with a new id. The old id `filament` and the old `LEGACY_ANCHORS` entries
`inventory` and `native-spools` move to the section that holds the main filament settings.

**`public_url` (my call).** `connection.tsx` also holds `public_url`. It is not a Bambuddy setting:
payments, sign-in, the storefront mail, filament labels and the realtime origin checks read it
too. It moves to a new section, `server-address`, on System › Server address.
`AGENT_FIELD_HOME.public_url` moves to that section, so System › Server address mounts at once.
The old anchor `#connection` keeps its target, Bambuddy › Connection.

### Navigation

```text
┌──────────────────────────┬───────────────────────────────────────┐
│ [Search settings…     ]  │  Filament › Filament                  │
│                          │                                       │
│ Printers                 │  (the page's sections, stacked)       │
│ Printing                 │                                       │
│ Bambuddy                 │                                       │
│ ▾ Shop                   │                                       │
│   ● Orders               │                                       │
│     Pricing              │                                       │
│     Payments             │                                       │
│     Customer mail        │                                       │
│ Library                  │                                       │
│ …                        │                                       │
└──────────────────────────┴───────────────────────────────────────┘
```

- From `md` up, the column shows every group on one line each. The group that holds the current
  page is open and shows its pages. A click on a closed group opens its first page. Long titles
  truncate with an ellipsis and show the full title in a tooltip. They never wrap.
- A dot marks a page with unsaved changes, and also its group, as the area dot does now.
- The page shows a breadcrumb ("Group › Page") as its heading, and then its sections stacked. A
  page with more than one section shows each section's own title. The sticky strip of section
  links across the top of the pane is removed. With at most five sections on a page, a reader
  scrolls the page and does not need a second nav.
- Below `md`, the column becomes one button that shows "Group › Page ▾". The button opens a sheet
  (shadcn `Sheet`) with the same search and tree. Selecting a page closes the sheet.

### Search

- A search field sits at the top of the column (and of the sheet).
- The index is built in the browser from:
  - each group's, page's and section's title;
  - each section's `keys`, with the title and the description of each key from the `docs` of
    `GET /settings`, which the Settings cache already holds;
  - each section's `entries`;
  - the keys whose control lives on another page of the app (see the coverage rule below). Their
    results open that page, outside `/settings`.
- The match is case-insensitive. Each word typed must appear in the entry. Title matches rank
  above description matches, and setting entries rank above page entries.
- While the field holds text, the results replace the tree. Each result shows the setting's
  title, and "Group › Page" under it. Arrow keys move between the results and Enter opens one.
  Escape clears the field and shows the tree again.
- Opening a result goes to `/settings/<group>/<page>#<section>`. The page mounts, unfolds the
  section (`useReveal`), scrolls to the setting's control, and highlights it for a short time.
  The builder chooses how a key finds its control: an id convention per key, or a map such as
  `AGENT_FIELD_HOME`.
- Coverage (my call). A unit test reads the `docs` that the exported spec carries and checks
  every key:
  - A key that a section's `keys` claims but that `docs` lacks fails the test.
  - Each key in `docs` is claimed by exactly one section, or is in one of three lists, each in
    one module, with a reason for each entry:
    - **deployment-only**: bootstrap keys that only About shows;
    - **edited elsewhere**: keys whose control is on another page of the app, with that page's
      route, for example `filament_label_template` on the filament Labels page and
      `storefront_requests_enabled` on the Storefront page. Search lists these and opens that
      route.
    - **no control yet**: runtime keys that no page renders, for example `store_max_count` and
      `storefront_renders_per_day`. Search does not list them, because no page holds a control
      to open. Adding their controls is out of scope.
  - A new key that is in no section and no list fails the test. Then a new feature's settings
    cannot be missing from search.
- Hidden pages (my call). Search lists a setting only when its page shows in the tree (see
  "Mounting and drafts").
- No result: "No setting matches "<text>"."

### Mounting and drafts

These rules stay as they are now, at the level of a page:

- A page mounts the first time it is opened and stays mounted, hidden, while another page shows.
- The pages that hold an agent field (`AGENT_FIELD_HOME`) mount at once.
- `hideWhenEmpty` applies to each section, as now: a mounted section with an empty body is hidden.
- The leave guard asks only when the user leaves Settings.

Hiding a page in the tree is new, and it must work before the page mounts, because a hidden
page cannot be found by mounting it. My call:

- The tree hides a page only by a rule known before mount. The rule: the page is
  `servedByAgent`, and `useAiAvailability` says that the assistant service is not set up
  (`not_configured`). A group with no visible page is hidden.
- When the service is set up but does not answer (`unavailable` or `unreachable`), the tree keeps
  the page. The page shows the note it shows now: "The assistant service is not answering…".
- A page that mounts and finds every section empty stays in the tree and stays open. It shows
  one line that says why it is empty. The pages that are not `servedByAgent` and can be empty
  (for example Hotend usage) give their own reason. A page never disappears while the user is on it.
- A direct link to a hidden page opens it and shows the note that it shows now: "Nothing here
  until the assistant service is set up", with a link to Assistant › Status & model.
- `/settings/<group>` redirects to the group's first page that the rule does not hide.

### Addresses and old links

- `/settings` and `/settings/<group>` redirect to the group's first visible page (General had
  this role before; the first group is Printers).
- `resolveLocation` checks a hash or a section id first, as now: `/settings/<anything>#<section>`
  lands on the page that holds that section, so each link that names a section keeps working.
- Each old area path without a hash goes to a fixed page:
  `general` → Bambuddy › Connection, `printing` → Printing › Print defaults,
  `library` → Library › Projects & files, `assistant` → Assistant › Status & model,
  `tools` → Tools & plugins › Built-in, `mcp` → Access & security › MCP access,
  `audits` → Access & security › Audit log, `system` → System › Diagnostics.
- `LEGACY_ANCHORS` keeps its entries and points them at the new pages.
- Code that reads the area from `resolveLocation` reads the group and the page:
  `agentFields.tsx` (it navigates to `/settings/${area}`) and `frontend/src/agent/global.ts`
  `staysPut`.
- Update every place that names an old address or an old area. The old addresses still resolve,
  but an e2e spec that opens a bare area path, and text that names an area, become wrong. Find
  them with a grep for `/settings/(general|printing|library|assistant|tools|mcp|audits|system)`
  and for `Settings → `, over `frontend/`, `agent/`, `plugins/` and `docs/features/`. On
  2026-12-01 the grep found these kinds of place:
  - the agent's `browser_navigate` description in `agent/src/tools/browser.ts` and its copy in
    `frontend/src/agent/catalog.ts` (`agent/test/browserTools.test.ts` checks that the two match);
  - `agent/src/tools/printers.ts`, `settings.ts` and `coverage.ts`;
  - the plugin's `skills/print/SKILL.md`, `skills/filament/SKILL.md` and `README.md`;
  - links in `frontend/src`, as `Link`, as plain `href` strings and as constants (for example
    `filamentLinks.ts`, `lanBlock.ts`, `unfulfilRules.ts`), and help text that names an area
    (`ProfileFetchPanel.tsx`);
  - the e2e specs. Some of them open a bare area path and expect rows that move to another
    page, for example `filament-sync.spec.ts` and `filament-rfid.spec.ts` on `/settings/printing`;
  - `docs/features/settings-and-sign-in.md`.

## Constraints

- Frontend only. The API and the agent's settings routes do not change.
- Load the `frontend-design` skill for this UI work.
- Keep the agent's entry chunk free of section modules (#5016): the group and page list and
  `resolveLocation` stay in a module that imports no section.
- The phone layout scrolls only vertically, and the tap targets pass
  `settings-tap-targets.spec.ts`.

## Left to the builder

- How a search result finds and highlights its control.
- The search ranking beyond the rules above.
- Splitting `filament.tsx` into section modules, and the final page names.
- Splitting a page further when it is still long. List the final map in the PR.
- How to cut the PRs, in this order. Search comes first because it is the fastest fix for
  "find one setting" and does not depend on the groups (the owner, 2026-12-01: "don't forget
  about search").
  1. Search: each section's `keys` and `entries`, the index, the field above today's area column,
     and the coverage tests. A result opens `/settings/<area>#<section>` until PR 2 lands.
  2. The group/page model, the tree nav, the phone sheet and the redirects, with today's
     sections mapped. Search results then open the new pages.
  3. The `filament` and Bambuddy split.
