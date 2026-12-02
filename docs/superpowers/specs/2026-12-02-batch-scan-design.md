# Intake flow: take in a box of items, then act on them in a menu loop

Issue: #9484. Status: design, version 2 (2026-12-02). Version 1, a batch kept in the
browser, is built on the branch `feat/9484-batch-scan`; its screens and actions are reused
here as parts of a flow.

## Intent

A person takes in a box or an order of many things, such as a filament invoice or a
mystery box. They want to scan everything once, and then work through it in steps: put the
spools on the invoice, wait while the invoice is confirmed elsewhere, come back, print the
labels, then put each spool in its place. Each step uses what the steps before it made.
The person can leave the session open for hours or days and come back to it.

## Goals

- **A session with a context.** The session holds the scanned rows and everything each
  action makes or learns: a row's spool and type, its invoice and invoice line, its photo's
  attachment id, its place; and session-wide values, such as the invoice and a chosen
  location. Each action reads the context and adds to it.
- **Collect.** One screen takes every read (NFC tap, phone app, camera, paired phone) and
  adds a row at once, until **Stop**. One row per spool: a Bambu spool's two tags make one
  row, and **Scan second tag** reads its other tag. Then the person confirms the count.
- **A menu loop.** After Collect and after each action, the session shows the menu: the
  rows with what the context knows about each, and the actions. The menu waits with no time
  limit. An action works on the rows the person ticks.
- **Actions** (each one adds its outputs to the context, then goes back to the menu):
  - **Make spools**: a spool for each unknown tag (type and spool into the context). A new
    spool is full: grams left = its label weight; no weighing.
  - **Add to invoice**: pick the invoice, one line per spool type, **Split a line**, save
    (the invoice id and each row's line id into the context).
  - **Add location**: pick or scan a place and keep it in the context, as the default for
    later actions.
  - **Set location**: walk the rows one at a time. Each step shows what the row is (code,
    type, colour, its invoice line) and offers the context's location, a scan or tap of a
    place, or **Skip**.
  - **Add photo**: walk the rows; each photo's attachment id goes into the context.
  - **Print labels**: for each row, find its invoice line in the invoice now (the person
    may have confirmed it since). Show the kinds of the invoice's lines (such as "Filament
    spool, 10" and "Rocks, 1"); the person ticks the kinds, picks the print options, and the
    labels go to the label printer.
  - **Edit spools**: the bulk edit of the spool list, for the ticked rows.
  - **Ask the assistant**: hand the context to an assistant session.
  - **Collect more**, and **End**.
- **A failed item does not stop the action.** When one row fails (its invoice line is
  missing, a box is full, a create is refused), the step says why and offers:
  - **Ask the assistant to fix it**: an assistant session gets the row, the error and the
    context, and answers the corrected value (such as the line id). The action goes on with
    it.
  - **Skip this item**.
  - **Cancel**: back to the menu, keeping what the action already did.

## Non-goals

- Items with no tag or code. They are added on the invoice page.
- Confirming an invoice inside the session. The person confirms it on the invoice page;
  the session reads the invoice again when it needs it.
- A general flow editor change. The intake is one built-in flow; its new parts (a widget, a
  label print tool) are general, but nothing else changes in flows.

## Anti-goals

- A tap never writes anything but what the tag-read route writes today.
- A session that loses its context: a reload, the phone app going to the background, a
  deploy, or days of waiting must keep it.
- A failed item that stops the whole action with no way to go on.

## Approaches

1. **A built-in flow (chosen).** Flows already give what the session needs: a Temporal
   workflow per run that keeps the script's variables across waits, prompts with no time
   limit, the station and task screens, the phone app's fallback to the web task screen for
   a widget it does not draw, and `agent_session(...)` to hand an item to the assistant and
   wait for its answer. The context is the script's own variables. New parts: a widget that
   collects many scans on one screen, a multi-select widget, and a tool that prints labels.
2. **A Go Temporal workflow with its own page.** It could continue-as-new and keep a large
   context, and it reuses the version-1 screens as they are. But it is a second flow engine
   for one use: its own menu, waits, assistant hand-off and resume, which flows already
   have.
3. **Version 1, the browser batch.** It cannot wait days, survive another device, or let
   the assistant fix an item and resume.

## Design

### The flow

- A built-in flow, `intake`, registered as `backend/scadbuddy/orders/builtin_flow.py` does
  (`register_new`, `upgrade_builtin`, `BUILTIN_TRAILER`). The script lives in its own file
  beside the order flow's.
- The scan page gets **Start intake**. It starts a run (`POST /api/v1/workflows/{id}/runs`)
  and shows the run's open task in place with `TaskPanel`, as the station does. The run's
  page and the station show the same task, so the person can leave and come back anywhere.
- **The context** is the script's state, a dict: `rows` (each with `key`, `reads`,
  `summary`, and the outputs `spool_id`, `type_id`, `invoice_id`, `line_id`,
  `attachment_ids`, `location_id`, `marks`) and `session` (`invoice_id`, `location_id`).
  Each prompt shows it as a `table` context block.
- **Limits.** A session holds at most 50 rows (the `table` block's `MAX_ROWS`). A prompt's
  context and an answer stay under 16 KiB, so a row's `summary` is short and a row's tag
  data stays on the server (the row keeps its tag read id). A run's history grows with each
  step; with 50 rows and the actions above it stays far below Temporal's limits, and the
  flow ends the session with **End**.

### New parts

- **Widget `scan_list`** (an array of strings; `tasks/widgets.py`, `answer_check.py`,
  `lib/flowInputs.ts`, a new `components/flows/widgets/ScanListField.tsx`). It is the
  version-1 Collect screen inside a task: each read goes through the tag-read route, and the
  answer is the list of rows (key, tag read ids, code, summary). Core's `nativeWidgets`
  leaves it out, so the phone app opens the web task screen, which has Web NFC through the
  app's bridge.
- **Multi-select.** An array of strings with `enum` draws check boxes with **Select all**
  on the web (`lib/flowInputs.ts`, `inputsForm.tsx`). Core marks it not native, so the app
  opens the web task screen.
- **Tool `label_print`** (agent, TypeScript; outward, so a flow needs a grant). It asks the
  labels PDF (`POST /api/v1/filament/labels` with `spool_ids`, `item_ids`, the template and
  fields) and posts it to `POST /api/v1/label-printing/queues/{queue}/jobs` with the print
  options. A tool to list the queues (`label_queues`) goes with it.
- **Actions that write** (make a spool, move a spool, save invoice lines) are tool calls the
  flow already can make, or small new agent tools where none exists. Each is outward, so the
  flow's grant covers them; the intake flow asks for its grant at its first run.

### What the version-1 branch gives

- The batch model's row key and merge rules (`lib/batchScan.ts`) move into the
  `scan_list` widget.
- The row details, Make spools' rules, Split a line's rounding (`lib/batchInvoice.ts`) and
  Set location's per-row refusals become the script's and the widgets' rules.
- The agent route `POST /api/v1/ai/scan/batch` and the browser-only batch on the scan
  page are removed: the flow's **Ask the assistant** uses `agent_session(...)`.

## Left to the builder

- Each action's prompt layout and copy, within the rules above.
- Which agent tools exist already for each write, and the names of the new ones.
- How the script splits into functions (the 64 KiB script cap and the 1 s compute cap
  between waits apply).
