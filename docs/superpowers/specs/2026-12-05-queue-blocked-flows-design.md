# Queue blocked: flows that tell the owner why a print waits

Status: approved by the owner, 2026-12-05 (#9889).

## Intent

A native print run sometimes waits: the printer finished and its plate must be cleared,
a chosen spool is not loaded, the trays cannot be read, or the printer is busy with
another job. Today the only sign is the printer card on the Prints page
(`frontend/src/components/print/LanRunControls.tsx`). An owner who is not on that page
does not know the queue stopped. On 2026-12-04 a v8 tuning print waited for a plate
clear that nobody saw until the owner went to the printer.

The owner wants ScadBuddy to tell them, with context, wherever they are, and to let them
act from the notification. For a plate clear: a picture of the plate, a way to switch the
picture to live video and back, and "Plate is clear" in the notification itself.

The owner does not want this hard-coded in the top bar or anywhere else. The block is an
event with its reason. Flows subscribe to it and decide what to tell the owner, with the
task screens that flows already use. Other reasons get other flows.

## Goals

- G1 **A blocked event with its reason.** Each time a run starts to wait, ScadBuddy
  publishes `print.blocked` with the reason and its data. When the wait ends, it publishes
  `print.unblocked`.
- G2 **Flows subscribe.** An event trigger on `print.blocked`, optionally narrowed by
  reason and by printer, starts a flow that reads the facts with `trigger()`.
- G3 **The flow asks with the task library.** It opens a `prompt` task with context blocks
  and answer fields. For a plate clear the task shows the printer's camera, still by
  default, with "Watch live" and "Back to still".
- G4 **The owner can act from the notification.** The task reaches the owner in "Needs
  you", as a toast, as an OS notification while the tab is hidden, and as a push with every
  tab closed. Answering "Plate is clear" lets the flow confirm the clear.
- G5 **Each flow decides whether its task closes when the block ends.** A flow that passes
  the block to `prompt` gets its task closed when the block ends by any other way (another
  flow's answer, the Prints page's button, the assistant, a stop, the wait's bound). A flow
  that does not pass it keeps its task open.
- G6 **Several flows may react.** Every flow subscribed to a reason runs, and each may ask
  (the owner's choice of 2026-12-05, option C). G5 is how a flow avoids a stale question.
- G7 **A starting point.** A "Plate clear" flow ships with ScadBuddy as a built-in flow
  (`flows/builtin.py`) with no trigger. It does nothing until the owner adds an event
  trigger for it, by hand or through the assistant.

## Non-goals

- No top-bar control for plate clear, and no other per-reason UI outside the task library.
- No ordering, priority or chain between flows that react to the same block (options A and
  B of 2026-12-05 were not chosen). A later design may add one; the event and facts here do
  not prevent it.
- No change to what unblocks a run. A plate-clear block ends only by a plate-clear signal,
  a stop or the wait's bound, as today; the printer's own screen does not end it. The one
  change to the plate-clear path is the block id below.
- No Bambuddy-queue blocks: this covers ScadBuddy's native (LAN) runs, whose waits
  ScadBuddy owns.

## Anti-goals

- A notification that asks the owner to clear a plate the printer no longer holds. A flow
  that cares passes the block to `prompt` (G5).
- A flow that confirms a plate clear without a person's answer. A flow may only send the
  clear after a person answered its task. The camera is evidence, not a decision.
- A second event table, socket or notification channel. The event goes on the existing bus,
  the task on the existing task topics, and the notices through the existing Needs-you and
  push paths (owner rule: reuse existing infra first).
- A block that fires the same trigger twice for one wait.

## Constraints

- Only the CRUD service holds SQL. The print workflow publishes through what it uses today
  to record a run (`bambuddy/runs.py`), which already publishes `print.run` on each write.
- New routes and workers are Go or Rust (owner, #7667). Python changes stay inside the
  existing Temporal workflow and activities, and the existing trigger code where it lives
  today.
- Event payloads on the bus carry ids, not data (`core/events.py`). The blocked facts are
  read when the trigger fires, as an order event's are (`flow_triggers/events.py`
  `_change_fires`).
- Event triggers are capped (`MAX_EVENT_FIRES_PER_HOUR`); a block fires a trigger at most
  once.
- `confirm_plate_clear` is an outward tool. A flow can call it only under the trigger's
  standing grant, which the owner approves when making the trigger.
- Every tool works in classic and durable agent modes (owner rule).

## Approaches

1. **A `print.blocked` trigger event (chosen).** The workflow publishes the block; event
   triggers start flows; the flows ask through `prompt`. It reuses triggers, grants, the
   realtime topics and the task screens. The new parts are the event kind and its facts,
   the trigger subject kind `printer` (`flow_triggers/models.py` `SubjectKind`, with its
   matching and the trigger editor's choice), a camera context block, the closing of a task
   when its block ends (a new task state `ended`, `tasks/models.py` `TaskState`, and a
   migration that adds it to the `tasks` table's state check), and task notices.
2. **The workflow calls registered flows while it waits.** No event; the print workflow
   starts the flows itself. It ties the print workflow to flows and repeats what event
   triggers already do (filters, grants, caps, duplicates).
3. **A scheduled flow that polls the printers.** It is late by up to its period and reads
   the printers when nothing waits.

The owner chose approach 1 and option C (every subscribed flow runs and may ask) on
2026-12-05, and added G5 the same day: "let the flow specify if it should be closed if
block ends."

## Design

### The event (G1)

A run's wait has an id, the **block id**: the run id plus the wait's sequence number in the
run (`<run_id>:<n>`), so a run that waits twice has two blocks. The print workflow
(`workflows/printing.py`: the busy wait, the plate gate, the spool wait, the tray read) opens
a block when it starts to wait and closes it when the wait ends for any reason.

`print.blocked` facts:

| Field | Meaning |
|---|---|
| `block_id` | the block, as above |
| `run_id` | the run that waits |
| `printer` | the registry printer |
| `printer_name` | its name, read when the trigger fires |
| `reason` | `plate_clear`, `spools`, `trays`, `printer_busy` or `other` |
| `detail` | the run's own text for the wait (`printers/progress.py`'s), for `other` and for display |
| `waiting` | prints still to start |
| `spools` | for `spools`: each awaited spool's id or tray, label, where it is and the side it must go to |
| `since` | when the wait started |

The workflow keeps each block as a record in the run's result (`blocks`: the facts above,
plus `ended_at` and `how`), written through the same run update that records the wait
today. The facts are those of the moment the wait opened; a spool list that changes during
the wait is shown live by the run, not by the event. No table and no migration.

`print.unblocked` facts: `block_id`, `run_id`, `printer`, `reason`, and `how`: `answered`
(the plate-clear route), `printer` (the printer started or the spools arrived), `stopped`
or `other`.

Both go on the existing bus as id-only events (`run_id`, `block_id`). The trigger code reads
the block's record by its id when it fires (`flow_triggers/events.py` `fire_event`), so
the facts and the `reason` match hold even when the run has moved on. The fire key is the
block id, so one block fires each trigger once (`fire_workflow_id`, `REJECT_DUPLICATE`).
A `print.blocked` trigger whose block has already ended when it would fire is skipped
(fire outcome `skipped`, reason "block ended") and uses none of the hourly cap.

### Confirming a plate clear names the block

A late confirm must never clear a plate no person saw: if block N ends and the run opens
block N+1 before a flow's confirm arrives, that confirm is for N.

- `POST /print/runs/{run_id}/plate-cleared` and the `confirm_plate_clear` tool take an
  optional `block_id`. The plate-clear signal carries it.
- The workflow accepts a signal with a `block_id` only while that block is the open one
  and waits for a plate clear, and ignores it otherwise. That check is the guard: a Temporal
  signal cannot refuse. The route answers 409 `block_ended`, and sends no signal, when the
  run's stored record has no such open block. That read can lag the workflow, so the 409 is
  best-effort: a confirm that passes it after block N ended reaches the workflow and is
  ignored there.
- A signal with no `block_id` (the Prints page, the assistant, older callers) keeps today's
  behaviour.
- The "Plate clear" flow always sends the block id it was fired for.

### Triggers (G2)

- `EventKind` gains `print.blocked` and `print.unblocked`.
- Their subjects are `printer` (a registry printer, a new `SubjectKind`) and `template` (as
  `print.finished`).
- `MATCHABLE` lets a trigger match on `reason`.
- `trigger()` returns `PrintBlocked` and `PrintUnblocked` models with the facts above.
- The agent's trigger tools (`agent/src/tools/flowTriggers.ts`) and the Workflows UI's
  trigger editor offer the new kinds, subject and match.

### Closing a task when its block ends (G5)

`prompt` and `wait_for_human` take `block: str | None`. With a block id:

- The task is linked to the block.
- When that block ends, the task closes in the new state `ended`, its card says why ("The plate was said
  clear"), and the call raises `BlockEnded` in the script, which a flow may
  catch to tidy up.
- A block that already ended when the task would open raises `BlockEnded` at once, and no
  task opens.

Without `block`, the task stays open until answered or its own `timeout_s`.

### The camera block (G3)

A new context block `camera`: `{"printer": <registry id>, "start": "still" | "live"}`.

- `ContextBlocks.tsx` draws the printer's latest still (`GET /printers/{id}/camera`), with
  the time it was taken and "Refresh".
- "Watch live" switches the same frame to the live feed (the relay, as `LiveCameraView`
  uses it; the Bambuddy stream as `CameraView` falls back to). "Back to still" stops it.
  The feed also stops when the card leaves the screen or the tab is hidden.
- A push or OS notification carries the still as its image where the platform shows one.
  It is stored once as a blob and referenced (images are blobs, never base64).
- `tasks/widgets.py` `_BLOCKS` gains `camera`, checked for a printer the flow's runner can
  read.

### Notices (G4)

- `prompt` and `wait_for_human` take `notify: bool = False`. Only a task opened with
  `notify=True` is a notice, so existing flows (station and scan tasks) do not start to
  toast or push.
- Such a task, while open, joins "Needs you" as the kind `task`
  (`frontend/src/lib/needsYou.ts`), read on the existing task topics, with its title and a
  link that opens the task.
- The bell counts it, the page toasts it, and a hidden tab notifies the OS.
- With every tab closed, the push dispatcher sends it (`internal/notify/waiting.go` and the
  agent's `notify/`), under the notice id `task:<id>`, as grants are sent.
- A push for a task with a `confirm` field shows that field's label as an action button.
  Pressing it posts the answer (`POST /api/v1/tasks/{id}/answer`) from the service worker
  with the person's session. Other answers open the task.

### The "Plate clear" flow (G7)

A built-in flow (`flows/builtin.py`), with no trigger. Its description says to add an event
trigger on `print.blocked` with `match: {reason: [plate_clear]}`, optionally for one
printer. It:

1. reads the facts with `trigger()`;
2. opens a `prompt`: title "Clear the plate of <printer>", context `camera` (still) and a
   text block with the run's `detail` and `waiting`, answer field `cleared` (`confirm`,
   "Plate is clear"), `block=<block_id>` and `notify=True`;
3. on a `cleared` answer calls `confirm_plate_clear` for the run with the `block_id`;
4. on `BlockEnded` ends quietly.

Its trigger's standing grant lists `confirm_plate_clear`.

## What the owner decided

- Approach 1, the event (2026-12-05).
- Option C: every subscribed flow runs and may ask; no chain or priority (2026-12-05).
- Each flow chooses whether its task closes when the block ends (2026-12-05).
- Nothing per reason in the top bar (2026-12-05).

Calls made while writing this down (the owner's standing rule: on a security choice, pick the
most secure option):

- A plate-clear confirm may name its block, and the built-in flow always does.
- Notices are opt-in per task (`notify`), so existing flows keep their behaviour.
- The "Plate clear" flow is a built-in flow with no trigger, not a new catalogue.
- A plate-clear block does not end from the printer's screen.
- Each block is a record on the run; a trigger for a block that already ended is skipped.

## Left to the builder

- Where exactly each wait opens and closes its block in `workflows/printing.py`, and how a
  replayed workflow keeps the sequence number stable.
- The `print.blocked` reason for each existing wait state (`lan_awaiting_clear`,
  `lan_awaiting_spools`, `waiting_for_trays`, `lan_queued` with `queued_for_print`).
- The ended-task text for each `how`.
- The camera block's still size and refresh limits.
