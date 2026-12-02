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
  later and to zoom out. The default is the last 7 days (`from=now-7d`, `to=now`), which
  the URL leaves out. A relative range is resolved again at each read, so live updates
  move the window. A range that does not resolve (a bad time, or `from` not before `to`)
  reads as the default. An old link's `since=24h`, `7d` or `30d` reads as `from=now-24h`,
  `now-7d` or `now-30d`. A link from another page that lists a history (a model's prints
  from LAN-only printers, `prints.ts` `lanPrintsActivityPath`) sets `from=now-5y`.
- "Clear" removes every filter and resets the range.

Code: `frontend/src/components/activity/QueryBox.tsx`, `queryFields.ts`,
`TimeRangePicker.tsx`; `frontend/src/lib/queryTokens.ts`, `timeRange.ts`,
`activityQuery.ts`.

## Code

- Route: `backend/scadbuddy/api/activity.py:46`; core `backend/scadbuddy/activity/`.
- UI: `frontend/src/pages/ActivityPage.tsx`, `frontend/src/components/activity/ActivityBell.tsx:61`,
  `ActivityDrawer.tsx` `ActivityDrawer`.
- Attribution header: `backend/scadbuddy/core/authorship.py` (the `AgentAuthorship`
  middleware), `agent/src/tools/authorship.ts`.
- Agent tools: `agent/src/tools/activity.ts`.

## Data

- Tables: `activity`, `events`, `ai_activity_kinds`.

## Tests

- Backend: `backend/tests/test_activity_*.py`, `backend/tests/api/test_activity.py`.
- e2e: `frontend/e2e/activity.spec.ts`.

## Limits and known issues

- Toasts for others' background actions are not yet grouped or capped
  ([#3189](https://github.com/eh-homelab/ScadBuddy/issues/3189)).
