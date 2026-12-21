# Activity

## What it does

The Activity page and the bell list what happened and what is running: renders, sends,
prints, library writes, flow runs and the assistant's actions, each attributed to a
person, the assistant or a flow.

## How it works

Features write `activity` rows through the API (workers through their CRUD routes); the
agent registers its own activity kinds. The inventory's writes are Temporal standalone
activities in scadbuddy-core (#6949 K1). Core writes an `inventory_operations` row for each
and sends `inventory_operation.changed`; the API turns it into an `activity` row with one
kind per activity, `inventory.<Name>` (`backend/scadbuddy/inventory/activity.py`; for example
`inventory.ReceiveLot`, `inventory.Take`), linked to the item, lot, unit or kind page. The browser follows new rows over the realtime
socket.

### Search and time range

The page's toolbar holds a query box and a time range picker. Both live in the URL, so
back, forward and links keep them.

- The box takes `key:value` tokens and free text. The keys are `kind`, `status`, `by`
  (who started it), `tool` and `subject`. With one kind selected, that kind's filterable
  facets are keys too (for example `slug` for a render). `kind` and `status` may repeat;
  each other key takes one value. Any other text is a free-text search (`q`). A value
  with a space is quoted: `subject:"project-name:big lid"`. A `status` the API does not
  know, or a `kind` the facets do not list, filters nothing while it is typed
  (`status:fai`); the box keeps the text.
- Ctrl+Space lists the keys, and typing after `key:` lists that key's values from the
  facets. Arrow keys move, Enter or Tab accepts, Escape closes. "/" moves the cursor to
  the box. Typing replaces the current history entry; an accepted value adds one.
- The picker sets `from` and `to`: a relative time (`now-24h`, `now/d`) or a date. It
  offers quick ranges, recently used ranges, and buttons to move the range earlier or
  later and to zoom out. "Later" is off while the range ends at now or later, and a move
  later that reaches now ends at `now` (`timeRange.ts` `shiftRange`), so a move later never ends
  past now (`timeRange.test.ts` "caps a forward shift…"), and a range moved up to now follows
  live updates again. The default is the last 7 days
  (`from=now-7d`, `to=now`), which
  the URL leaves out. A relative range is resolved again at each read, so live updates
  move the window. A range that does not resolve (a bad time, or `from` not before `to`)
  reads as the default. An old link's `since=24h`, `7d` or `30d` reads as `from=now-24h`,
  `now-7d` or `now-30d`. A link from another page that lists a history (a model's prints
  from LAN-only printers, `prints.ts` `lanPrintsActivityPath`) sets `from=now-5y`.
- "Clear" removes every filter and resets the range.

Code: `frontend/src/components/search/QueryBox.tsx` and `TimeRangePicker.tsx` (shared with
the other lists, below), `frontend/src/components/activity/queryFields.ts`;
`frontend/src/lib/queryTokens.ts`, `timeRange.ts`, `activityQuery.ts`.

### The same box on the other lists (#9487)

Orders, Customers, Print history, Storefront and the Filament tabs use the same query box,
each with its own keys. A key's values come from what the list already reads (its statuses,
its customers, the printers its prints name, the loaded spools' names). The keys map onto
the URL parameters each list had before, so an old link opens the same filters and shows
them as box text. Free text searches what the list's search searched before. A value the
key does not offer filters nothing while it is typed, except the value already in force.
Only the lists that filter by date have the time range: Orders (when an order was made),
Print history (the days a print ran) and the past prints picker (when Bambuddy archived a
print). There it starts at "Any time", and either side may be open.

The past prints picker (`components/orders/PastPrintsPicker.tsx`, #10950: Add order item,
Import print and Open a mesh) lives in dialogs, so it keeps its box and range in the
component, not in the URL. With no `status:` token it hides failed and cancelled prints;
`status:any` shows every status, and `status:archived` Bambuddy's archived copies. A range
that ends now still shows an archive made after it was picked. `printer:` and `project:` take an id or a name and go to
`GET /farm/archives`, as does the range, by day; the free text matches the name. Attempts of
one job are one row (`pastPrintGroups.ts` `attemptKey`).

| List | Keys |
| --- | --- |
| Orders | `status` (repeats), `customer`, `is` (`owing`, `unsubmitted`, `own_model`, `purchase_pending`, `import_stuck`), `margin:loss_thin`, `source` |
| Customers | `show:archived` |
| Print history | `template`, `file`, `status`, `printer` (no `template` or `file` on a template's own Prints tab) |
| Past prints picker | `status` (repeats; `any`), `printer`, `project` |
| Storefront | `status`, `model`, `material` |
| Filament → Spools | `is` and `not` (`needs_type`, `low`, `used`, `new`, `loaded`, `incomplete`), `material`, `brand`, `insert`, `location`, `place` |
| Filament → Types | `show:archived`, `is:incomplete` |
| Filament → Tags | `kind`, `show:bound`, `show:unbound` |
| Filament → Presets | `source`, `type` |

Code: `frontend/src/components/search/` (`ListSearch.tsx`, `useQueryText.ts`, `fields.ts`),
`frontend/src/lib/queryTokens.ts` `readQueryText` and `writeQueryText`, and each list's page;
the Filament tabs' box with its Scan button is `components/filament/ScanQueryBox.tsx`.

## Code

- Route: `backend/scadbuddy/api/activity.py:46`; core `backend/scadbuddy/activity/`.
- UI: `frontend/src/pages/ActivityPage.tsx`, `frontend/src/components/activity/ActivityBell.tsx` `ActivityBell`,
  `ActivityDrawer.tsx` `ActivityDrawer`.
- Attribution header: `backend/scadbuddy/core/authorship.py` (the `AgentAuthorship`
  middleware), `agent/src/tools/authorship.ts`. A row keeps the author's
  `X-ScadBuddy-Flow-Run` as `flow_run` (#11073): a flow run's host calls
  (`backend/scadbuddy/workflows/flow_routes.py` `RouteAuthor.headers`) and the agent's tools a
  flow calls send it. The bell (`ActivityBell.tsx` `foreground`) counts such a row and does
  not toast it, as it does for a row with `via_tool` or `session`. Such a row's `parent_id` is
  the run's own row (#11115), and a source's later write keeps it
  (`backend/scadbuddy/activity/index.py` `upsert_in`; Go's copy
  `tools/go/core/internal/activity` `upsert`).
- A flow run's own row (#11115): `flow_run:<run id>`, kind `flow_run`, written by
  `backend/scadbuddy/flows/store.py` `FlowStore._index` (from `_announce` and the sweep's `_follow_run`) in the transaction of each write of
  the run's row, from `backend/scadbuddy/flows/activity.py` `row_of`. Its status follows the
  run (`terminated` is `cancelled`), and a Reset opens it again (`upsert_in` `reopen`). It
  names the run's starter (its principal, else `browser`, and an agent's session) and no
  `flow_run`, so the bell toasts the run's end once, unless an agent session started it. The
  repair restores a lost one from `workflow_runs`.
- Agent tools: `agent/src/tools/activity.ts`.

## Data

- Tables: `activity`, `events`, `ai_activity_kinds`.

## Tests

- Backend: `backend/tests/test_activity_*.py`, `backend/tests/api/test_activity.py`.
- e2e: `frontend/e2e/activity.spec.ts`.

## Limits and known issues

- A run that names no signed-in starter sends no author headers, so its calls are recorded as
  `browser` with no flow run and no parent, and the bell still toasts them, merged and capped,
  beside the run's own row
  ([#11073](https://github.com/eh-homelab/ScadBuddy/issues/11073)).
