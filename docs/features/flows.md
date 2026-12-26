# Flows (workflows)

## What it does

A flow is a short script that chains ScadBuddy's actions: render, save an output, queue a
print, arrange, call a tool, or ask the assistant. Flows are registered and edited under
Workflows, started by hand, on a schedule or on an event (for example an order change),
and pause for a person's approval where a grant does not cover an outward step. A flow can
also ask a person a question, as free text or as a form with typed fields
([Questions to a person](#questions-to-a-person)).

## How it works

A run is `ProjectWorkflow` on the `projects` queue, id `flow-<run_id>`. Its host
functions call the API's own routes through an activity, and `tool(...)` and
`agent_session(...)` go to the agent's queue. Triggers are Temporal Schedules or bus
events that start `FlowTriggerFire`. See
[workflows.md "Flows"](../architecture/workflows.md#flows) and the
[flow grants and git spec](../superpowers/specs/2026-10-11-flow-grants-and-git-design.md).

```mermaid
sequenceDiagram
    participant UI as Workflows page
    participant API
    participant PJ as Projects worker
    participant AG as Agent (agent-tools)
    UI->>API: POST /api/v1/workflows/{id}/runs
    API->>PJ: ProjectWorkflow flow-<run>
    PJ->>API: flow_route_send → /api/v1/models/{slug}/render, /print/…
    PJ->>AG: tool(...) / agent_session(...)
    PJ->>API: flow_grant_check (or wait for approval)
    PJ->>API: flow_task_open (prompt)
    UI->>API: POST /api/v1/tasks/{id}/answer
    API->>PJ: Operation task_answer, which answers the run's callback
    PJ->>API: flow_task_answered
```

## Built-in flows

A built-in flow ships in the image and is registered at the API's start as an ordinary flow
(`backend/scadbuddy/flows/builtin.py` `ensure_builtin`). Its versions carry the build as
`created_by` (`BuiltinFlow.author`). While the newest version is the built-in's own, a build
with another script adds a new version. After a person edits the flow, no build rewrites it.
A failed registration is tried again after a wait, a bounded number of times
(`REGISTER_TRIES`, #9928); after the last try the flow stays unregistered until the next start,
which tries again; each component that registers one runs it in a task beside the start (`printers/component.py`, `orders/component.py`, `inventory/component.py`), so the start does not wait for it. A trigger pins its version, so after a new version the start moves each trigger of
an older built-in version to the newest when the trigger's approved grant admits every call the
new script adds (`move_builtin_triggers`, #4673). It moves again when a person approves such a
trigger's grant. Any other trigger keeps its version and shows a notice that a newer built-in
exists. `order-fulfilment` and `plate-clear` move their triggers this way.

- `order-fulfilment` (`backend/scadbuddy/orders/builtin_flow.py`), switched by the setting
  `orders_builtin_flow`.
- `invoice-import` (`backend/scadbuddy/inventory/invoice_import_flow.py`, #8774), switched by
  `SCADBUDDY_INVOICE_IMPORT_FLOW`. It fills a draft invoice from its PDF
  ([Import with the flow](inventory.md#import-with-the-flow)). With the input `receive` it
  receives a delivery by its Bambu tags
  ([Receive by RFID](inventory.md#receive-by-rfid), #8778).
- `invoice-backfill` (`backend/scadbuddy/inventory/invoice_backfill_flow.py`, #9868),
  switched by `SCADBUDDY_INVOICE_BACKFILL_FLOW`. It amends each confirmed invoice that the
  review lists with the lines its PDF has and the invoice lacks
  ([Back-fill with the flow](inventory.md#back-fill-with-the-flow)).
- `plate-clear` (`backend/scadbuddy/printers/plate_clear_flow.py`, #9889), switched by
  `SCADBUDDY_PLATE_CLEAR_FLOW`. It asks a person to
  clear a printer's plate ([Blocked prints](#blocked-prints-9889)).
- `print-video` (`backend/scadbuddy/camera/builtin_flows.py`, #10489), switched by
  `SCADBUDDY_CAMERA_BUILTIN_FLOWS`. It produces a print recording's video
  ([Printer cameras](printer-cameras.md)). Unlike the others it ships with its trigger, on
  `print.recording.ended`: the first start that finds a version the build wrote and no `builtin_flow_triggers` row for the flow makes it (`TriggerStore.make_builtin`), created by the build,
  and the trigger's runs act as the browser (`flow_triggers/fire.py` `runs_as`). A trigger a
  person deletes stays deleted. A later build moves only the triggers it made, keeping an
  approved grant in force when it admits every call the new script adds, and moves them again
  when a person approves such a trigger's grant (`move_camera_after_approval`, #10619). A trigger
  whose grant is not approved or no longer in force moves by an edit, which returns that grant
  to requested.

**A tool's answer in a script.** `tool(name, args)` returns the agent's text, the JSON
envelope `{"untrusted_data": {"tool", "source", "content"}}`
([security.md](../ai/security.md)): `content` is the answer already parsed when it is a JSON
object or array, else its text. `data(text)` reads it. The camera flows and `order-fulfilment`
share its source (`flows/builtin.py` `DATA_SOURCE`); the invoice flows keep their own copy.
`test-fixtures/flows/tool-answer-envelopes.json` holds the shape:
`agent/test/untrusted.test.ts` checks it against the agent's code, and
`backend/tests/flows/test_tool_answers.py` runs each built-in script's `data` on it. A test
that fakes `tool` answers with `backend/tests/flows/tool_answers.py` `tool_answer` (#11558).

**The grant of `invoice_confirm`.** The invoice page starts `invoice-import` with a grant of
`invoice_confirm` and `invoice_receive_owed` for its invoice. Flow names are unique per version only, so another author could register a
newer `invoice-import`. `backend/scadbuddy/api/flows.py` `BUILTIN_GRANT_TOOLS` lists the tools
that a grant may name only for a version the build wrote (`backend/tests/test_builtin_grant_tools.py` checks it): `invoice_confirm` and
`invoice_receive_owed` (#8778). The API refuses such a grant
for a version another author wrote: a run's grant at a start and at an approval, a grant a run
started from another run would inherit (the start is refused), and a trigger's standing grant at
an attach and at an approval, against the trigger's pinned version (#9866). The page starts the
run only on a version whose `created_by` is the build's, and hides "Import" and "Receive by
RFID" when the newest version is not.

## Questions to a person

A script asks with a host function (`backend/scadbuddy/workflows/flow_tools.py`):

| | `wait_for_human(question, timeout_s=None, people_only=False, block=None, notify=False)` | `prompt(title, schema, context=None, place=None, ui=None, timeout_s=None, people_only=False, assignee=None, block=None, notify=False)` |
|---|---|---|
| The question | a text, the task's title | a title and a form |
| The answer | `{answer}`, a text | a dict by field name |
| Row in `tasks` | one, with the one text field `answer` | one, opened before the call waits |
| Answer route | `POST /api/v1/tasks/{task_id}/answer` | `POST /api/v1/tasks/{task_id}/answer` |
| Operation kind | `task_answer`; an agent's: `flow_agent_answer` | `task_answer`; an agent's: `flow_agent_answer` |
| Harness callback | `task_answer` | `task_answer` |

Since #8062 a `wait_for_human` opens a task as a prompt does (`HUMAN_PROMPT_PATCH`, a patch
id per call), with the schema `HUMAN_ANSWER_SCHEMA` and the question as its title. A
question longer than a title (`TASK_TITLE_MAX`, 500 characters) is cut to fit, ending with
"…", and the whole question is a `text` block of the task's context (at most 4000
characters; a longer one raises `ValueError`; `_human_question`). `wait_for_human("")` raises
`ValueError`, because a task title needs a character. An answer with no character but spaces is
refused, as the text route refuses a blank answer (#2379): the schema's `answer` has a
`minLength` of 1, and `validate_answer` (`backend/scadbuddy/tasks/validate.py`) refuses
an answer of only spaces. Its step is still
`wait_for_human`. A call from before replays with no task: it waits on
`human_answer_open` (`human_answer` for an older one) and takes its answer at
`POST /api/v1/workflow-runs/{run_id}/answer`, operation kind `flow_answer`. The run page shows
it with `CallCard`. The text route refuses a call with a task with 409
`flow-answer-is-a-task` (`backend/scadbuddy/api/flows.py` `ANSWER_IS_A_TASK`).

**No default limit.** Both wait with no limit unless `timeout_s` sets one (`_wait_s`). The
floor is 10 seconds (`MIN_WAIT_S`): less raises `ValueError`, and a literal that is too
short is refused when the script is checked (`backend/scadbuddy/flows/typecheck.py`
`_literal_ranges`). When a `timeout_s` is up the script gets `TimeoutError`. The ceiling is ten
years (`OPEN_WAIT`): a longer `timeout_s` is ten years. The callbacks declare the same ten
years to the harness, which ends a call with no `timeout_s` then. The script does not get
`TimeoutError` for that. It gets the harness's `CallbackToolError`, which a script sees as a
plain `Exception`, and the prompt's task is `cancelled`.

**Tied to a print block (#9889).** With `block` (a `print.blocked` trigger's `block_id`,
`<print run id>:<n>`), the task names the block. When the block ends, the API marks the task
`ended`, with `ended_reason` "The plate was said clear" (a `plate_clear` block someone
answered), "The print was stopped" or "The print is no longer blocked", and the call raises
`BlockEnded` (`backend/scadbuddy/tasks/block_end.py`). A block that has ended, or whose run
is gone, raises `BlockEnded` at once and opens no task. An answer that reached the run first
stands. A script cannot import `BlockEnded`: it sees an `Exception` whose message starts with
`BlockEnded:` (`flow_tools.BLOCK_ENDED_PREFIX`), and catches it so:

```python
try:
    answer = await prompt("Clear the plate?", schema, block=block_id, notify=True)
except Exception as e:
    if str(e).startswith("BlockEnded"):
        return "block ended"
    raise
```
With `notify=True` the task is a notice: `GET /api/v1/tasks?notify=true&state=open` lists the
open ones. With every tab closed, the agent also pushes it (`agent/src/notify/waiting.ts`, notice
id `task:<id>`, to a person's subscriptions as grants are). When the task's schema has exactly
one boolean property with `x-sb-widget: confirm`, the push has that field's title as an action
button, which answers the task from the service worker (`frontend/public/push-sw.js`) as the
signed-in person. An answer lost to a network error or a 5xx is sent once more under the same
`Idempotency-Key`; if it is refused, redirected or fails again, the task's run page opens, as it
does for any other click. An answer the API took shows a short "Answered" notification with the
button's title, which the worker closes after a few seconds (#9926). A task's notification also
leaves once the task is no longer open: each push first reads every other shown task
(`GET /api/v1/tasks/{id}`) and closes the ones answered, cancelled, expired or ended (a read that
fails leaves the notification), and an open ScadBuddy tab closes it when the task leaves "Needs
you" (`frontend/src/agent/webPush.ts` `closePushedNotices`). A page inside Bambuddy's frame
raises and closes no notification, so it does not close a pushed one. An open tab can close the
"Answered" notification before its few seconds end, as the answer takes the task off its list. The agent sends no push of its own
when a task ends, so with every tab closed a task answered elsewhere keeps its notification until
the next push. A task with a `camera` block (#9925) carries the still of its first
camera's printer, a blob that ScadBuddy's own recorders made, by its name only; the
notification shows it as its image ([Printer cameras](printer-cameras.md#camera-stills)).
While that printer is recorded and has no still from the task's time, the route leaves the task out
of the push list for up to a minute, so the push waits for the still. A printer ScadBuddy does
not record gets no still, and its task's push goes at once with none. Both are behind
`PROMPT_BLOCK_PATCH`, a patch id per call.

**Old runs keep their timer.** A `wait_for_human` that a run called before this change
replays with the old callback, its default of an hour and its range of 10 to 86400 seconds
(`WAIT_OPEN_PATCH`, a patch id per call). The next call of the same run has no default
limit.

**Widgets.** A property of a prompt's schema may name a screen control with `x-sb-widget`
(`backend/scadbuddy/tasks/widgets.py` `WIDGETS`). The control draws the field's own type, so
the answer is still the type's value:

| `x-sb-widget` | Type | The control |
|---|---|---|
| `scan` | string | a code, typed, or read by its Scan button; the field checks it and shows the row's name |
| `photo`, `file` | string | an upload; the value is the id of an attachment of the task (entity kind `task`), or of the entity its `attach_to` names (#9003) |
| `entity` | string | a pick of a row, with `kind`: `library_file` (the value is the file's id), `location` or `spool` (the value is its code, such as `S-9`) |
| `weight` | number | a weight in grams |
| `confirm` | boolean | one large button that sends `true`; on the web task screen, beside other fields, a Yes and No pair that sets the value, sent by the form's own button; a required one with no default starts with neither pressed, and the form is sent only once one is picked (#8532, #10683) |

A field's label is its schema `title`. On the web task screen, a field with no `title` is
labelled by its name made readable (#8532, `frontend/src/lib/flowInputs.ts` `readableName`): `_`
and `-` as spaces, the first letter upper, and a last part that is a unit in brackets
(`weight_g` reads "Weight (g)"). The phone app (`app/ScadBuddy/TaskForm.cs`) shows the name with
`_` as spaces. The answer keeps the name. On the web run page's task card the task's title is the
card's heading.

A flow that wants a person to tap a spool's tag asks with a `scan` field (#9076). The phone app
reads the tag natively and sends the answer by itself when the read matches (#8787), and the web
Scan button reads it through Web NFC. Do not call `tool('nfc_read')` and then ask "Try again /
Skip" in a second prompt. `nfc_read` is for a tag's raw UID and records, and it reaches the
person's phone app by a device call when the app is in front.

A `scan` field may also have `expects`, with `kinds` (`spool`, `location`) and `codes` (such
as `S-3`). The route refuses an answer whose code is none of them, or names an archived row
(`backend/scadbuddy/tasks/answer_check.py`). It never says which of the reasons it is. An
`entity` field of kind `location` or `spool` is checked the same way, as a scan of that kind;
one of kind `library_file` must name a library file that is not in the trash. An
unknown `x-sb-widget` is logged and draws the plain control of the type. A widget on a type
it does not fit, `kind` on a field that is not an `entity`, and `expects` on one that is not
a `scan` are refused when the prompt opens (`widget_problems`). The inputs of a flow take a
`scan` field (with its `expects`) and an `entity` field (with its `kind`), and refuse every
other widget, `attach_to`, `role` and `x-sb-autosubmit`
(`backend/scadbuddy/core/input_schema.py` `flow_inputs_problems`, #9833; see
[A scan offers flows](#a-scan-offers-flows)). The start route does not check such an input
against `expects` or the database: the script gets the code as it was sent.

**A photo on an entity** (#9003). A `photo` or `file` field may have `attach_to`, and then
its upload attaches to that entity, not to the task. `attach_to` is a fixed entity
(`"spool:<id>"`, of a kind that takes files: not an order's entity, not a task), or
`{"field": "<name>"}`, a `scan` field, or an `entity` field of kind `spool` or `location`, of
the same schema: the upload attaches to the row whose code that field holds. An optional
`role` (`^[a-z_]{1,32}$`, such as `label`) is the attachment's role; without it the role is
`photo` for a photo and `other` for a file (a task's own upload keeps `answer`). The field
also offers the entity's image attachments to pick, beside "Take a photo". The answer is
still an attachment id, so a later prompt shows it with an `image` block,
`{"entity": "<kind>:<id>", "attachment_id": <value>}`. `widget_problems` refuses `attach_to`
on any other widget, a fixed entity of another kind, and `role` without `attach_to`;
`attach_field_problems` refuses a `field` that names no such field. A `prompt` call from before this change replays by the old rules
(`flow_tools.PROMPT_ATTACH_PATCH`). The answer route checks that the entity exists and takes
files (the rule of `POST /entities/{ref}/attachments`), that a `field`'s code names a row in
use of a kind that field takes, and that the attachment is one of that entity's
(`answer_check.py`). On the web and in the app, a field that attaches to a scan field cannot
take a photo until that field holds a code, and says so under the control ("Scan Spool
first: the photo goes on what it names."); a new code there empties the photo. The phone
uploads through core's `task-photo` with `field` and `source` (the code), and lists the
entity's photos through `task-photos` (`tools/go/core/README.md`); core resolves the code,
and sends Python the upload with `?task=<id>` (and `&source=<code>`, the code it resolved) and
the task's assertion. Python checks it against the task's schema: a fixed entity, or the row
that code names, resolved again, in use and taken by the scan field (`answer_check.py`
`attach_matches`). With no `field`, on a task of several photo or file fields where one has
`attach_to` (an app from before this change), core answers 422 `field_not_upload`. A picked photo, like an uploaded one, may send
the answer by itself (#8787).

**The Scan button** (#8550, `frontend/src/components/flows/widgets/ScanButton.tsx`). Each
`scan` field, each `entity` field of kind `spool` or `location`, and the station's scan box
have a Scan button. It offers what the device has. The camera reads QR codes on the device
with the browser's `BarcodeDetector`; iOS Safari has none, and the frame inside Bambuddy
gets no camera, so there the scanner says that the camera cannot read codes. NFC reads a tag
through Web NFC, which the ScadBuddy app's web view gives the page too. On a task's fields the
button shows only when the device has one of the two. The station's scan box uses the shared
spool scan button (`SpoolScanButton.tsx`, #9030), which also offers the paired phone and a
photo of the label (#9041, see [spools and filament](spools-and-filament.md)), so it shows on
every device until core serves none of them. A scanner that types the code and presses Enter (a
keyboard wedge) works in the field as before. An `entity` field of kind `library_file` keeps
its picker only.

In the phone app, a task's `write_tag` context block (#10365) is a card with a **Write tag**
button. The button opens the place's page with `?write=tag` in the app's web view, and the page
writes the tag through that same Web NFC (`app/ScadBuddy/ContextViews.cs` `WriteTag`).

**The check on the device.** A read, typed or scanned, is checked at once against the field's
`expects`, with no request (`frontend/src/lib/scanRead.ts`). The read can be a code (`S-36`,
`s36`, `L-07`, folded as `GET /codes/{code}` folds it), the address of a label
(`<origin>/x/<code>`), or the old spool label `scadbuddy:spool:<uuid>`. The field fills with
the code and shows a check mark, or the reason, such as "L-29 is a place; this field wants
spool S-36". The field names its own `expects`, which the screen already holds. Then
`GET /codes/{code}` gives the row's name, and the name (and a spool's colour) shows under the
field in place of the code. A code that names nothing, or an archived row, is refused then.
An old spool label holds no number: it passes a `kinds` check at once, and a `codes` check
after one read of the spool. Text that is no spool or place code (a type's code, a barcode)
is looked up first, as before. The server stays the authority on the answer. The rule's cases
are `test-fixtures/flows/scan-read-vectors.json`, which the browser's test and
`backend/tests/tasks/test_scan_read_vectors.py` (the rule of `answer_check.py`) both run.

**A read that matches sends itself** (#8787). A scan (the Scan button's camera or NFC, a
scanner's Enter, or the station's scan box) that names a row the field takes fills the field.
An uploaded photo in a `photo` field does the same, and so does a photo picked from the
entity's photos (#9003). The answer then sends by itself, but only
when every required field is filled, every value parses, and the form has no `confirm`
button (that button is its own Send). A field that is left with Tab does not send. A property
with `"x-sb-autosubmit": false` opts out: its read waits for Send. Any field may have the key;
a value that is not a boolean is refused when the prompt opens (`widget_problems`). The rule is
`frontend/src/lib/scanAutoSend.ts` `autoSends` on the web and `TaskForm.AutoSends` in the app.
The answer takes the normal route and idempotency key: a 409 shows that the task was answered
elsewhere, and a 422 shows its problems and keeps the read in the field. A sent answer says what
it sent ("Sent S-36"). The code page (`/x/<code>`) fills a waiting task's field from its
address but never sends it, because any link can open that address: the person taps Answer.
A read also waits while another scan field holds typed text that is not its answer yet. A code
that the other field looked up and refused does not hold the read, on the web and in the app
(#8828, #8940): that field answers nothing, and a manual Send says why it refused the code.

**A read with no match opens the picker** (#8787). A scan that the check refuses, a code that
names nothing, a place for a spool field, an unbound tag, or text that names nothing does not
only show its reason. In a field that takes spools (no `expects`, the kind `spool`, or a
spool's code), the web opens the spool picker under the field: `IdentifySpool`'s "Pick by
hand" (`HandWay`), with the read in its search (the code, else the text; a maker's barcode
searches `gtin` and picks a single match by itself, as #8372 does). A pick fills the field, and
the rule above may then send it. A pick is checked against the field's `expects` first, and a spool the field does not expect is refused and not sent. "Back to the scan" (or Escape) closes the picker and sends
nothing. The app has no spool list to browse, so
its pick step puts the read's code into the field's code entry: the person types or fixes the
spool's code and presses Enter. Enter looks the code up first (core's `task-scan`), and only a
found row that the field takes fills the field and may send it (#8828). Until then the typed code
is not the field's answer: another field's match does not send it, and a manual Send says to press Enter. A field that takes no
spool only shows the reason. A read that several things the field takes match, but no one answer
(such as a box's EAN), lists them under the field instead (#9505). A tap looks the hit's code up
the same way, and fills the field only when the lookup does.

**Context blocks.** An item of `context` with one key that names a block is checked and
drawn as that block (`context_problems`, `frontend/src/components/flows/ContextBlocks.tsx`):
`entity` (`<kind>:<ref>`, a link), `text` (Markdown), `image` (`{entity, attachment_id}`),
`table` (`{columns, rows}`), `checklist` (a list of texts, ticked on the screen and not
kept), `expect` (`{weight_g, tolerance_g}`, which a `weight` field checks the weighing
against) and `camera` (`{printer: <registry id>, start: "still" | "live"}`, #9889;
`start` is `still` when absent). A `camera` block shows the printer's latest still with the
time the camera took it, Refresh and, where the relay records the printer, Watch live and Back
to still (`frontend/src/components/flows/CameraBlock.tsx`). The still is ScadBuddy's own
(#9925, [Printer cameras](printer-cameras.md#camera-stills)): core asks the recorders for one
when the task opens, and Refresh asks for a new one. It never comes from Bambuddy, so a printer
that ScadBuddy does not record has no still. The live feed ends when the tab is
hidden and when the block leaves the screen. A printer with no still, no recording and no live
view says it has no camera. Opening a
task whose `camera` block names a printer that is not in the registry is refused with 422
(`TaskStore.open`, `UnknownPrinterError`).

A `print_labels` block (#10360) is a list of 1 to 30 entries, each `spool:<id or S-code>` or
`location:<id or L-code>`, for example `{"print_labels": ["spool:S-36", "location:L-29"]}`. It
draws a **Print label** button (`Print 2 labels` for two). One press renders the labels as a
PDF and sends it to the label queue saved on the Labels page, with the saved job options (the
options go only to a Zebra ZPL queue, as the Labels page sends them). The block then says
"Sent 2 labels to … (job N)", or why not: no queue saved (with a link to the Labels page on
the web), a queue the print server no longer has, a code that names nothing, or the print
server's or printer's refusal. No page opens. The web does it in the browser
(`frontend/src/components/flows/PrintLabelsBlock.tsx`, with the Labels page's
`api/labelPrinting.ts` `sendLabels`); the phone app posts core's
`POST /api/v1/devices/task-labels?id=<task>&block=<index>` (`tools/go/core/README.md`). Neither
checks that the label size fits the queue's media, as the Labels page does. A flow from before
#10360 keeps its rules for an item with this key (`flow_tools.PROMPT_LABELS_PATCH`).

A `write_tag` block (#10365) names one place, `location:<id or L-code>`, for example
`{"write_tag": "location:L-29"}`. On the web it shows the place's name and code and a **Write
tag** button where the browser has Web NFC (Chrome on Android): one tap writes the place label's
URL to the tag, backed up first and read back, as the place's own page writes it
(`frontend/src/components/flows/WriteTagBlock.tsx`, `components/filament/WritePlaceTag.tsx`).
Where it has none, the block links to the place's page with `?write=tag`, which opens the write
at once on a phone that has it; inside Bambuddy the link opens in a tab of its own, since a page
in Bambuddy's frame cannot use NFC.
A flow from before #10365 keeps its rules for an item with this key
(`flow_tools.PROMPT_TAGS_PATCH`).

Any other item is stored and drawn as before.

**Codes and ids** (#8530). The API's spool and location routes, and the entities routes
(`/api/v1/entities/spool:<id>/…`), take ids only. A client that holds a code (`S-36`, `L-29`,
or a folded form such as `s36` or `L-07`) resolves it first through `GET /api/v1/codes/{code}`
and then uses the `id` of the answer. The pages `/filament/spools/<id or code>` and
`/filament/locations/<id or code>` do this (`frontend/src/components/filament/ByCode.tsx`):
they replace a code in the address with the row's id, and a code of another kind, or one that
names no row, shows the page's not-found text. So an `entity` block may name a spool or a
place by its code, and the block links to the page with the code. An `image` block whose
`entity` names a spool or a place by its code reads the attachment by the resolved id.

**Assignee.** `prompt(..., assignee=...)` names who the task is for. The task card shows it,
and `GET /api/v1/tasks?assignee=me` lists the tasks of the signed-in person. It does not
limit who may answer.

**Stations.** A place may be a station for flow tasks (`filament_locations.station`; the
switch "Station for flow tasks" on the place, and `GET /api/v1/filament/locations?station=true`
lists them). A task's `place` names its station by the location's code, such as `L-7`. A
place that parses as a location's code is stored in that form, so `l7` and `L-07` are `L-7`
(`backend/scadbuddy/tasks/models.py` `folded_place`). A place that is no code is stored as
it is, and no station shows it. `/station` lists the stations; Workflows' Stations tab links
it, and a station's place page says "Station" and links "Open the station". `/station/<location id>`
shows the open tasks at that location's code, oldest first, over
`GET /api/v1/tasks?place=<code>`, and it follows `tasks:<code>`, so a task that opens or is
answered elsewhere appears or goes at once. A scan field at the top keeps the focus. A code
scanned there goes to the one task that waits for it (`GET /api/v1/tasks?code=`); when more
than one waits, the person chooses. A read of the scan box's Scan button (camera or NFC) goes
the same way; a label's address or an old spool label gives its code first. A tag on a spool
gives that spool's code, and a tag on no spool offers a new spool (`UnknownTag`), whose code
then goes the same way (#9030). Only a scan field with `expects` makes its task wait for
a code, so a station or `/x/<code>` offers only those fields. The page is an
ordinary signed-in session, so each answer is the signed-in person's own.

**Scan to answer.** `/x/<code>`, the address of a label's QR, shows the open task that
waits for the code before it opens the place or spool, with the code in the task's scan
field. `tasks.expects` holds the entries (`kind:<kind>`, `code:<CODE>`) that the list by
code reads. A spool label's QR holds `<label base>/x/S-<n>` since #8550, as a place label's
holds `/x/L-<n>`. The scan page (`/scan`) opens `/x/<code>` when a read of any of its ways
(Web NFC, the camera or a photo, a paired phone) names a spool or place that a task waits for.
With no task waiting, the code page offers the flows that take the thing before it opens it
([A scan offers flows](#a-scan-offers-flows)).

**The schema.** A prompt's `schema` is the subset of a flow's `inputs.json`
(`backend/scadbuddy/core/input_schema.py` `schema_problems`,
`backend/scadbuddy/tasks/schema.py` `prompt_schema_problems`). A string, or an array's string
items, may also have a `format`: `email`, `date` or `date-time` (`FORMATS`). A `date-time`
is RFC 3339 with an offset, and a leap second is refused. An `email` has one `@`, a local
part before it and a domain with a dot after it, no empty part between dots in the domain,
no whitespace, no control character, none of `,;<>()[]\"` and at most 254 characters. A
letter need not be ASCII. A `default` must fit its field, its `format` included. The inputs of a flow and of a
pipeline refuse `format`.

**The form.** The fields are drawn in the schema's order: `tasks.schema` is `json`, which
keeps the text as written (#8522; `jsonb` sorts an object's keys), and core's device routes
send that text as it is (`tools/go/core/internal/devices/tasks.go` `DeviceTask.SchemaText`).
An array whose `items` have an `enum` is drawn as checkboxes, and the ticked options are sent
in the `enum`'s order; any other array is typed one item per line (#8523,
`frontend/src/lib/flowInputs.ts` `itemChoices`).

**Sizes.** `backend/scadbuddy/tasks/models.py` `TaskOpen` checks them. The title has 1 to
500 characters. The context has at most 16 KiB of JSON (`MAX_JSON_BYTES`), `ui` at most 200
characters, and `place` 1 to 100 characters with no control character (a location's code
is stored as `L-<n>`). The schema has the
limits of an inputs schema. What Postgres cannot store is refused
(`backend/scadbuddy/core/json_values.py` `unstorable`). An answer has at most 16 KiB of
JSON (413).

**What the script gets.** The answer, as the schema types it
(`backend/scadbuddy/flows/inputs.py` `filled`). A field left out is its default. With no
default, a boolean is `False` and any other field is `None`. A field in `required` must be
in the answer, also when it has a default. `prompt` raises `ValueError` for a schema,
title, context, place, `ui` or `timeout_s` it does not take, and for an answer that fits
the schema and not the field's type (a huge number). It raises `RouteRefusedError` when the
run takes no task, because it ended or is gone.

**Who answers.** A person, always (`backend/scadbuddy/core/authorship.py` `by_a_person`). The
person's setting `flow_answerers` (#7471), or the run's approved grant (its `answers`), may
also let in, on the agent's service credential:

| Value | Who |
|---|---|
| `starter` | the session that started the run |
| `sessions` | any session that a browser user owns |
| `token:<id>` | that MCP token, and the sessions it owns |

Empty, the default, is people only. Only a person changes it (403 `person_only`). A run
grant's `answers.who` takes the same values; a person approves it with the grant, an agent
may only propose it, a child run's grant drops it, and a trigger's standing grant may not
hold it. The grant admits only while it is approved and in force with its chain. A session
answers only while it is not archived, is its author's, holds `write`, and is not a flow's
(`ai_sessions.background_tools`, `turn_flow`). A token answers only while it is not revoked
or expired and holds `write`. A call from a flow run never answers. A question that the
script asked with `people_only=True`, or that parked before #7471, is for people only. Any
other caller gets 403 `flow-answer-not-allowed`, whose detail names the setting or says that
the question is for people only (`backend/scadbuddy/flows/answerers.py`,
`backend/scadbuddy/api/flows.py` `answerer` and `admit`). The route reads the setting and
the grant; the operation's check asks again about the question and the session or token, so
a Reset that parks a people-only question in between is refused. The decision's
transaction checks again that the grant is in force (`FlowStore.record_decision`), so a
grant revoked in between records nothing (403). A repeat of a request gets its first
answer. Both routes are `api` routes, so `enforce` lets the agent's credential reach them.

The assistant answers with the tool `answer_flow_question` (tier `outward`, so a person
approves each answer unless they lower it). The decision row names the answerer
(`responder`: `browser`, `session:<id>` or `token:<id>`) and what admitted it
(`admitted_by`: `setting`, or the grant's id when only the grant let it in). A task's
`answered_by` is that text for an agent. The run's page names the assistant, links its
session, and says when the run's grant let it answer. A person's answer keeps the Update id
and the operation key it had before. A person may take over an agent's answer that never
reached the run; an agent only its own.

The forms on the page are user-only (`USER_ONLY`): the assistant cannot press or fill them,
and cannot read the text typed in them
([browser-bridge.md](../ai/browser-bridge.md#data-agent-user-only)).

**The answer's way.** The route checks the answer against the task's schema
(`backend/scadbuddy/tasks/validate.py` `validate_answer`). A problem names a field and
never quotes a value (422 `invalid-answer`). The answer goes to the `task_answer` operation
sealed under the run's payload key (`backend/scadbuddy/flows/operations.py` `seal_answer`).
So no operation record and no Temporal history holds it in the clear. The operation's result
names the task, and `GET /api/v1/tasks/{task_id}` has the answer.

**Two answers.** The run's `workflow_run_decisions` row picks the winner
(`FlowStore.record_decision`), and the other answer is refused with a 409. The exception
is a row whose answer never reached the run and that nothing may still send: a later answer
takes it over (`backend/scadbuddy/flows/operations.py` `take_over`, #7575). The task's row is
marked after the run has the answer. So for a moment an answered task can read `open`, and
so can the `state` of a 409 `not-open`. The operation's mark is best effort. The run's own
mark (`flow_task_answered`, `final`) is of the answer that the script gets. It replaces
another answer on the row and leaves an expired task as it is.

**A task's life** (`backend/scadbuddy/tasks/store.py` `TaskStore`):

| State | When |
|---|---|
| `open` | the prompt asked, and the run waits or soon will |
| `answered` | an answer reached the run |
| `expired` | the prompt's time was up (`flow_task_close`) |
| `cancelled` | the run ended, the call ended with no answer, or a Reset went back to before the prompt |

- **Reset.** A Reset through ScadBuddy makes the tasks match the run
  (`TaskStore.match_waiting_in`). A task that the run waits for again opens again, with no
  answer. An open task of a call that the run no longer has is cancelled. Any other task
  stays as it is. When the point is between the prompt's open and its wait, the task is
  cancelled, and opens again as the call waits (`TaskStore.reopen_in`): it keeps its first
  `expires_at`, and the prompt's timer starts anew.
- **Executions.** Each write by the run names the execution that makes it
  (`backend/scadbuddy/workflows/flow_activities.py` `FlowTaskActivities`). An execution that
  a Reset replaced opens, marks and closes nothing. The run's own mark or close from an
  execution that the row of an open run does not know yet is refused (503 `run-behind`) and
  tried again. From one that the row of an ended run does not know, the write changes
  nothing and returns the task as it stands, so it is not tried again.
- **Retries.** The task activities (`flow_task_open`,
  `flow_task_answered`, `flow_task_close`) are tried without limit. Only `flow_task_open` has final
  refusals: a task that is refused (422), a run that has ended and a run that is gone.
- **Forget.** Forgetting a run deletes its tasks (`ON DELETE CASCADE`).

**Reads.** `GET /api/v1/tasks` lists tasks by `state`, `place`, `code` and `assignee`, without their answers or
who gave them (`TaskQuestion`). `GET /api/v1/tasks/{task_id}` reads one with both
(`backend/scadbuddy/api/tasks.py`). A run's page gets
the question, without its answer, in its pending entry (`PendingEntry.task`). A task that
opens or moves to another state publishes `task.changed` on the realtime topics `tasks`,
`task:<id>` and, with a place, `tasks:<place>`, plus `tasks:L-7` for a place kept as `l7` before
#8062 (`backend/scadbuddy/api/realtime.py` `topics_of`; Go core's `/api/v1/ws` in
`tools/go/core/internal/bus/event.go`, checked by the shared event-stream vectors). The station page lists tasks by place. Nothing reads `ui`.

**The assistant's entries (#9275).** An approval, a question or an attention request that the
assistant parks on a person is a task too, with `source` `pending_input`, `source_id` the
entry's request id, and no run (`run_id` null; the CHECK `tasks_source_run` allows that for
this source only). The agent sends the open entries' forms to Go core's area `pending-tasks`
(`tools/go/core/internal/pendingtasks`), on each pending-input change and once a minute
(`agent/src/gate/pendingTasks.ts`). Core opens each entry's task once, and never again after it
closed unless the entry refused its answer (below), and closes the task of an entry that is no longer open: expired past its
`expires_at`, else cancelled. A list closes only tasks opened before the agent read it: the
sync sends `read_after`, core's database time from the `answers` read that starts each pass,
so a list from another replica that arrives late closes no newer task. The task's id is a UUID made from the request id
(`pendingtasks.TaskID`). Its assignee is the session's owner when that is a person, else no one.
The forms: an approval is `decision` (`approve` or `deny`), with its tool and summary as
context and its input hash kept on the row; a question is one text field per question, titled
with the question; an attention request is `reply`, one of its options. An entry whose record
its workflow holds, an entry past its timer, a `done` summary and a flow run's call that waits
for its starter session get no task. Only a person lists, reads or answers such a task:
`GET /api/v1/tasks` leaves it out for an agent or a token, and `GET /api/v1/tasks/{task_id}`
answers them 404 (`api/tasks.py` `_a_person`).
`POST /api/v1/tasks/{task_id}/answer` checks the answer against the form and keeps it on the
row with the person (`responder`), and no flow operation runs. The agent then reads the
answers from the area, gives each to the entry through `POST /api/v1/ai/pending-input/{id}`'s
own `respond` (`agent/src/routes/pendingInput.ts` `respondFromTask`), and says whether the
entry took it: taken, the task stays answered; refused, it is cancelled with no answer, and
opens again at the next list read after the refusal that still names the entry. The refusal's
`task.changed` (state `cancelled`) starts that pass at once (`wakesPass`). A respond that
answers 409 for an entry that had already ended (such as an answer in the panel at the same
time) sends `ended`: the task is cancelled with no answer and never opens again, so the phone
is not notified once more. A respond that answers 503 is tried again on the next pass.

## Event kinds (#10449, #10450)

Design: [event kind registry](../superpowers/specs/2026-12-14-event-kind-registry-triggers-design.md).
An event trigger names a kind. Each feature registers its kinds as `EVENT_KINDS` in its own
`event_kinds.py`: `backend/scadbuddy/flow_triggers/event_kinds.py` for `render.finished`,
`model.changed`, `print.finished`, `print.failed`, `order.changed`, `order_item.changed`,
`print.blocked` and `print.unblocked`, `backend/scadbuddy/filament/event_kinds.py` for
`spool.changed`, `spool_type.changed` and `price_settings.changed`, and
`backend/scadbuddy/orders/event_kinds.py` for `customer.changed` and `order.event`. The event library
(`backend/scadbuddy/core/event_library.py`,
[spec](../superpowers/specs/2026-12-24-event-library-design.md)) lists every kind on the bus,
those that no flow starts on too, with its area and what it means. The registry
(`backend/scadbuddy/core/event_kinds.py`: `EventKindSpec`, `event_kinds()`, `SUBJECT_KINDS`,
`catalog()`) holds, for each kind, its label, its facts model, the subjects a trigger may
narrow to, the facts `match` may name with their values, and the facts a trigger must match
on (`requires_match`). A bad entry raises `EventKindError`, and `listen_for_triggers` reads
the registry before it listens, so the API stops at start.

- Create and update check the kind, the subject and `match` against the registry
  (`flow_triggers/models.py` `check_timing`). A stored trigger of a kind the registry no
  longer has still reads; it fires nothing.
- The catalog is in the OpenAPI spec as `components.schemas.EventTiming["x-sb-event-kinds"]`.
  `pnpm gen:api` writes it to `src/api/eventKinds.json` in `frontend` and `agent`
  (gitignored). The trigger editor (`frontend/src/components/flows/Triggers.tsx`) and the
  descriptions of the agent's trigger tools (`agent/src/tools/flowTriggers.ts`) read it, so
  a kind a feature registers needs no edit there.
- The event library is beside it, as `EventTiming["x-sb-event-library"]`, and in `frontend` as
  `src/api/eventLibrary.json` (gitignored). Workflows' Events tab (`/workflows/events`,
  `frontend/src/components/flows/EventLibrary.tsx`, #11614) lists it by area, with a search.
  Start a flow on an event asks for the flow, then opens that flow's page with a new trigger
  set to the event (`?on=<kind>`). An event that starts no flow says so, or names the kind to
  use instead.
- A kind with a facts model is an opaque bus event: `flow_triggers/events.py`
  `trigger_event` strips the envelope keys, validates the rest as the facts, and keys the
  fire `event:<event id>`. A payload that does not read fires nothing. A kind with
  `requires_match` returns early when the event's value is one no trigger may name, so no
  store is read.
- In a flow's script, `trigger()` returns a typed class for each kind that has one (`workflows/flow_tools.py` `TypedTriggerEvent`).
  `bus_event()` (`backend/scadbuddy/workflows/flow_tools.py`) returns a `BusEvent` with
  `kind` and `facts` for any other kind, and None for an event `trigger()` types.

**The costing kinds.** Payloads are ids only; a flow reads the spool, the type or the setting
with its tools.

- `spool.changed` (facts `spool_id`, `event_id`, `event_kind`; subject `spool`): a trigger
  must name `event_kind` in `match`. `ams_reading` is not a value it may name, because the
  capture books one each time a tray's percent changes while a printer runs. No trigger
  fires on a tray reading.
- `spool_type.changed` (fact `type_id`; subject `spool_type`). An event with no `type_id`
  fires only triggers with no subject.
- `price_settings.changed` (fact `name`; no subject): `match` may name `name`, one of
  `filament/event_kinds.py` `PRICE_SETTING_NAMES`.

**Row events (#11613).** `customer.changed` (facts `customer_id`, `action`, `changed`; subject
`customer`), the purchasing and stock kinds of `backend/scadbuddy/inventory/event_kinds.py` (#11615), and
the kinds of `print_watch/event_kinds.py` and `printers/event_kinds.py` (#11617) and of
`print_library/event_kinds.py` and `entities/event_kinds.py` (#11618), and most of
`auth/event_kinds.py`, `payments/event_kinds.py` and the storefront's (#11619, #11620), are raised by the Postgres trigger function `scadbuddy_row_event` in the writer's
transaction. `action` is `created`, `updated`, `archived`, `restored` or `deleted`, and `match`
may name the ones its kind lists (`matchable`). `changed` names an update's columns, or the part
of the thing that changed (a customer's `contacts`, an offer's `prices`), never a value. A part's
event names its owner's subjects too, so a trigger narrowed to a supplier fires on a new price.
A `status` fact holds the status the row just got, and is null when it kept its own. A payload
with `visitor: true` was written by a storefront visitor's request and fires no trigger.

A relation that ends keeps its row, so `relation.changed` tells of it as an update, and
`relation.ended` tells of the end alone.

**An order's history (#11615).** `order.event` (facts `order_id`, `event_id`, `event_kind`,
`item_id`; subjects `order`, `order_item`) is raised for each line of an order's history
(`order_events`). A trigger must name `event_kind` in `match`, one of
`backend/scadbuddy/orders/event_kinds.py` `ORDER_HISTORY_STARTS`: a payment, a shipment, a
message, a quote and so on. A line of a storefront cart that is not submitted fires no trigger.

**Prints and printers (#11617).**

- `print_send.queued`: ScadBuddy put a print in Bambuddy's queue.
- `print_batch.changed`: a batch, or a file of it. `match` may name `status`: `open` or `queued`.
- `auto_import.changed` and `lan_import.changed`: a print ScadBuddy did not start was found in
  Bambuddy or on a printer. `match` may name `state`: `linked`, `inbox` or `dismissed`.
- `print_import.recorded`: a print was imported onto a model or a library file.
- `print_attachment.changed`: a print's photo or video.
- `slice.changed`: ScadBuddy's own slicer. `match` may name `status`. A slice for a storefront
  price raises none, because a visitor's request starts it.
- `print.recording.started` and `print.recording.ended`: a printer on the network began or ended
  a job, whoever started it ([Printer cameras](printer-cameras.md)).
- `printer_maintenance.changed` and `part_replacement.changed`: a printer's upkeep. An entry
  imported from Bambuddy's log can be old, so a flow reads `performed_at`.
- `printer.costs` and `printer.setup`: `changed` names the part: `machine_rate`, `maintenance` or
  `wear_parts`, and `slot_presets` or `k_profile_notes`.

**Files and links (#11618).**

- `library_file.changed`: a file of ScadBuddy's print library, one event per file, also when
  many are moved at once. `deleted` is the move to the trash. A copy that a print run made for
  itself raises none until a person keeps it.
- `library_folder.changed`, `library_file.linked` and `library_copy.changed`. `match` may name a
  copy's `status`: `running`, `done` or `failed`.
- `asset.changed`: an upload for a model's settings. `match` may name `asset_kind`.
- `attachment.changed` and `link.changed`: a file or a web link kept on an order, an item, a spool
  or another thing. A file of a storefront cart fires no trigger.
- `code_scan.recorded`: a scan, without the code or the place. A flow reads the scan by its id.
- `git_push.changed`: a backup push of a repository landed (`changed` names `pushed_commit`), or
  began or stopped failing (`error`).
- `model_part_rule.changed`: the stock parts a model needs. Its subject is a `template`.

**Spools and filament (#11616).** A spool itself is `spool.changed`, one event for each line of its
history. A spool's own presets and K values are lines of it too.

- `spool_type.edited`: what `spool_type.changed` leaves out of a type, such as its note, its
  temperatures, its presets and its K values. `spool_type.changed` stays for what the type's cost
  depends on, because the price book imports at each.
- `spool_location.changed`: a place that spools are kept in. Its subject is a `location`.
- `location_sensor.alert_started` and `location_sensor.alert_ended`: a place's humidity or
  temperature left the sensor's limits, or came back. They fire also for a sensor that sends no
  notification. `match` may name `sensor_kind`. `location_sensor.changed` is the sensor's setup, or
  that it stopped or began to answer. A reading raises none.
- `filament_catalog.changed`: the lists that a type is described with. `match` may name `list`:
  `brand`, `category`, `colour`, `effect`, `insert_material`, `insert_type`, `location_kind`,
  `material` or `subtype`. A colour that a catalogue sync wrote raises none, because one sync can
  write thousands; `filament_colour_sync.changed` (`match`: `state`) tells of the sync.
- `filament_preset.changed`: `changed` names `mirror_error` when its copy in Bambuddy begins to
  fail. `filament_profile_fetch.changed` (`match`: `status`).
- `filament_tag.changed`, `filament_tag.read` (`match`: `source`) and `filament_tag_job.changed`
  (`match`: `job_kind`, `state`). None carries a tag's UID or the place of a read.
- `filament_sync.changed`: the Bambuddy spool sync began to fail or works again (`match`: `outcome`,
  `failing` or `working`). The passes between raise none.
- `rfid_override.changed` (`match`: `state`), `label_sheet.changed` and `filament_price.changed`.

**The storefront, payments and sign-ins (#11619, #11620).** These hold ids and names only
(`backend/tests/auth/test_access_events.py` lists every fact they may carry).

- `listing.published` and `listing.unpublished`, beside `listing.changed`.
- `storefront_mail.sent` and `storefront_mail.failed` (given up). `match` may name `template`. A
  sign-in code's mail raises none, because anyone can ask for one.
- `storefront_account.changed` and `order_link.changed`. One that a customer's own request writes
  fires no trigger.
- `payment_provider.changed`: `changed` names `last_webhook_error` when its calls begin or stop
  failing. `bank_link.changed`: `changed` names `sync_error` or `login_required_at`.
- `auth.signed_in` (`match`: `session_kind`), `auth.break_glass_code` and `auth.login_changed`
  (`match`: `step`), `access_token.changed`, `service_caller.suspended`, `device.changed`.
- `setting.changed`: any setting, by its name, never with its value. A remembered choice
  (`backend/scadbuddy/library/settings_store.py` `REMEMBERED_ROWS`), which the print dialog can
  write with each print, raises none.
- `flow_trigger.changed`. `flow_trigger.fired`, how a fire ended, is on the bus alone: were it a
  trigger kind, a flow could start itself for ever.

**The assistant and the fleet (#11621).** These hold ids and states only: never a prompt, an
answer, a tool's input, a message or a login.

- `chat.waiting` and `chat.settled`: a chat waits for a person, or its turn ended. `match` may
  name `status`. A chat's other steps are `session.*` events, which are not kept in the log and
  start no flow.
- `approval.changed` (`match`: `decision`, `tier`) and `question.changed` (`match`: `outcome`,
  `question_kind`). A chat that runs as a workflow raises `input_request.made` and
  `input_request.answered`.
- `background_task.changed`: a schedule, a wake-up, a monitor or a workflow of a chat.
- `ai_credential.changed`: a login's `state` (`active`, `cooling_down`, `disabled`) or its machines
  changed. A refresh of its token raises none.
- `tool_access.changed`, `ai_setting.changed`, `mcp_token.changed`, `mcp_server.changed`,
  `plugin_feed.changed`, `notify_channel.changed` and `push_subscription.changed`.
- `fleet_session.started`, `fleet_session.ended`, `fleet_session.archived` and
  `fleet_machine.changed`. A heartbeat raises none.
- `machine_command.changed`: a person started, took over or wrote to a session. `match` may name
  `command_kind` and `state`. A look at a session's screen raises none.
- `machine_login.changed`, `login_report.recorded` (`match`: `report_kind`) and
  `login_rotation.changed`: which login a machine uses, and why it moved.
- `remote_folder.changed`: a folder where a machine keeps a Remote Control server was added, changed or
  removed, or its server's state changed. `match` may name `state`.
- `rotation_target.changed`, `target_rotation.recorded` and `target_run.changed`: the logins that
  the fleet keeps in repository secrets.
- `fleet_channel.changed`, `fleet_sender.changed` and `fleet_terminal.changed`. A message in a
  channel raises none.

**When each kind fires.**

- `render.finished`, `model.changed`, `print.finished` and `print.failed` fire once per job,
  commit or print run. A cancelled print fires neither print kind. A subject, if set, is a
  template.
- `order.changed` and `order_item.changed` fire once per recorded status change of the order
  or the item (`order_status_changes`), not once per event. A plain edit, a hold or a release
  fires nothing; a return to a status fires again. A change made before the trigger's
  `live_since`, or one it fired already, is skipped. An item attempt recorded with no status
  change fires nothing. A visitor's storefront cart fires nothing. `match` may name `status`.
  An item event for an item that is gone fires nothing.
- `print.blocked` fires once per block, and `print.unblocked` once when it ends, as
  [Blocked prints](#blocked-prints-9889) says. A subject is a `printer` or a `template`;
  `match` may name `reason`. A `print.blocked` fire whose block ended before it ran is
  skipped.
- A trigger fires at most `MAX_EVENT_FIRES_PER_HOUR` (`flow_triggers/models.py`) times an
  hour.
- An event published while the bus is disconnected fires nothing (`bus.resync` replays
  nothing into the listeners), for each kind except an order or item status change, which
  fires on the next event for that order or item while it is still among the newest
  `CHANGES_HEARD` changes.

## Blocked prints (#9889)

Design: [queue-blocked flows](../superpowers/specs/2026-12-05-queue-blocked-flows-design.md).
A native print run that waits (for a cleared plate, spools, trays or a busy printer) records a
block. A flow can start on it with an event trigger.

**Events.** `print.blocked` fires once per block and `print.unblocked` once when it ends
(`backend/scadbuddy/flow_triggers/events.py`). A trigger's subject is a `printer` or a
`template`, and its `match` may name `reason`. `trigger()` returns `PrintBlocked` or
`PrintUnblocked` (`backend/scadbuddy/workflows/flow_tools.py`). `PrintBlocked` has `block_id`
(`<print run id>:<n>`), `run_id`, `slug`, `printer`, `printer_name`, `reason` (`plate_clear`,
`spools`, `trays`, `printer_busy`, `supports` or `other`), `detail`, `waiting` (prints still to start),
`spools` (for `spools`: each with its `label`) and `since`. `PrintUnblocked` has `block_id`,
`run_id`, `slug`, `printer`, `reason` and `how` (`answered`, `printer`, `stopped` or `other`).
A `print.blocked` fire whose block has ended before it ran is skipped.

**Questions.** `prompt` takes `block` and `notify` ([Tied to a print block](#questions-to-a-person)),
and a `camera` context block shows the printer's still, with Watch live and Back to still
([Context blocks](#questions-to-a-person)).

**The `plate-clear` flow.** The build registers it with no trigger. On a `print.blocked` event it
asks "Clear the plate of <printer>" as a notice with a confirm button. The question shows the
printer's camera still (when the block names a printer), the block's detail and the prints
waiting. An answer with `cleared: true` calls `confirm_plate_clear`, and the call carries
the run's id and the block's id; any other answer confirms nothing. A block that ends first ends
the run with no call, and so does a block that ends as the person answers (the confirm is
refused 409 `block_ended`): both end with the outcome `ended`. A clear said elsewhere (the Prints
page, the assistant, another flow) ends the block at once, so the question closes. Any other
failure ends the run as a failure. To use it:

1. Add an event trigger on `plate-clear` for `print.blocked` with `match: {reason: [plate_clear]}`.
   Narrow its subject to one printer if the flow should serve only that printer.
2. List `confirm_plate_clear` in the trigger's standing grant, and approve it.

## A scan offers flows

A flow declares that it takes a scanned thing in its inputs schema (#9833): a string input
with `x-sb-widget` `scan` takes the codes its `expects` names (`kinds` of `spool`,
`location`, `spool_type`, `item` or `item_kind`, or `codes`; with no `expects`, any code), and
one with `x-sb-widget` `entity` and `kind` `spool` or `location` takes a code of that kind.
A trigger's `subject` is one of an event kind's registered subjects
(`backend/scadbuddy/core/event_kinds.py` `EventKindSpec.subjects`); a trigger does not make a
flow take a scanned thing.

When a scan resolves to a thing and no task waits for it, the thing's card offers "Start a
flow" with each flow whose inputs take it, and Start beside each
(`frontend/src/components/flows/FlowsForScan.tsx`, the rule
`frontend/src/lib/flowsForSubject.ts` `flowsForSubject`). The card shows on the scan page
(`/scan`, every reader) and on the code page (`/x/<code>`), which shows it in place of opening
the thing; with no flow that takes the thing, the code page opens the thing as before. The
code page shows the card, with Open, while the flows are read, and opens the thing once they
are read and none takes it; a waiting task, an unknown code and an archived thing do not wait
for that read (#9846). With
"Open what I scan at once" on, the scan page opens `/x/<code>`. A flow takes the thing by its
first input that fits; an archived thing and an archived or deleted flow are not offered.
Start opens the flow's start form (Start run's) with the code in that input, looked up but not
sent, so the person fills the rest and taps Start run. When that input is the flow's only one,
Start starts the run at once. The run starts through `POST /api/v1/workflows/{id}/runs`, as
Start run does, with the same access rules.

`GET /api/v1/workflows` lists the flows without their inputs schemas, so the offer reads each
listed flow's version by id (`GET /api/v1/workflows/{id}`), `FLOW_READS_AT_ONCE` at a time.
The cards and the code page share one such read (`frontend/src/lib/flowsForSubject.ts`
`readStartableFlows`, #9846). A finished read serves the next scans for at most `FLOWS_FRESH_MS`,
and only while the realtime socket is live: the socket leaving live, or a signal on the `flows` topic (a flow registered,
restored, renamed, archived or deleted, or a resync other than the confirmation of a first subscribe made while the socket was live) drops it, so the next scan reads the flows again (#9850, #9854). A move to live from a state that is not live also drops the read, even one still in flight, because a flow event sent during the outage may have been missed (#9863).
A read whose list or any flow failed to read is not kept. A task's scan field answers its
task, so it offers no flow.

## Decisions on an outward call

A person approves or denies a waiting call with `POST /api/v1/workflow-runs/{run_id}/decide`,
operation kind `flow_decide` (`backend/scadbuddy/flows/operations.py`). The decision is
written to the call's `workflow_run_decisions` row, and then sent to the run.

**The row is what counts.** The Update that the run gets says only yes or no. A print, an
arrange and a tool of ScadBuddy's agent read the row before they act (`flow_decision` in
`backend/scadbuddy/workflows/flow_grants.py`). The agent reads it too before it runs one of
its tools or a plugin's. The call does not run when the row is not an approval, or when there
is no row (#7588). It runs the input that the row approves: the call as it was parked, or the
narrowed input, which must match the row's hash. A run that made an approved call before
#2482 reads the row from its next call on, by a marker of the call's own.

So a call stops, and its step fails with `NoApprovalError`, when its approval reached the run
but its row is gone or is not an approval. A narrowed input that does not match the row's hash
fails with `NarrowedInputError`.
That happens when the row was undone because Temporal said that the Update never arrived and
it then arrived, when a grant's approval was withdrawn and its Update then arrived, or when a
Reset falls between the decision and the call. In the last case the person was told
"approved" for the execution that the Reset replaced.

**Two decisions.** The first one on the row wins, and another one is refused with a 409. The
exception is a person's row, or the starter session's denial, whose decision never reached
the run and that nothing may still send, while the call still waits: a later decision of a
person takes it over (`take_over`, #7588, #7675). Two approvals are two decisions when they
approve another input or were shown another printer or draft. An approval of a call that names
no printer or draft takes no `bound_hash` (422 `flow-call-not-bound`). The row of a grant is
never taken over, and a grant's use is never given back (`RuleUse` in
`backend/scadbuddy/flows/grants.py`).

**A late Update.** When a replaced denial reaches the run first, the call is denied and the
denial is on the row again. When a replaced approval reaches the run first, the row does not
change: the call does what the new decision says.

## Code

- UI: `frontend/src/pages/WorkflowsPage.tsx`, `FlowPage.tsx`, `WorkflowRunPage.tsx`,
  `frontend/src/components/flows/FlowEditor.tsx:106`. A question:
  `frontend/src/components/flows/PendingCard.tsx`, `TaskCard.tsx` (a prompt's card),
  `SchemaForm.tsx` (the form, which Start run also uses), `TaskPanel.tsx` (the context and
  the form, shared by the card, the station and the code page), `ContextBlocks.tsx`,
  `widgets/` (the controls), `inputsForm.tsx` and `frontend/src/lib/flowInputs.ts`. A scan's
  offer: `FlowsForScan.tsx`, `useStartableFlows.ts`, `StartRun.tsx` (`fill`),
  `frontend/src/lib/flowsForSubject.ts`, `frontend/src/components/filament/scan/CodeCard.tsx`.
  Stations: `frontend/src/pages/StationPage.tsx`, `CodePage.tsx`.
- Routes: `backend/scadbuddy/api/flows.py` (`register_flow`, `start_flow_run`),
  `backend/scadbuddy/api/flow_triggers.py:65`, `backend/scadbuddy/api/flow_script.py:18`,
  `backend/scadbuddy/api/tasks.py`. The projects worker's task routes:
  `backend/scadbuddy/api/crud_tasks.py`, client `backend/scadbuddy/crud/tasks.py`
  `RemoteTasks`.
- Runs: `backend/scadbuddy/flows/launch.py:54`, `backend/scadbuddy/workflows/project.py:126`,
  `flow_tools.py` (`FLOW_TOOLS`, `SCRIPT_TOOLS`), `flow_activities.py`, `flow_routes.py:192`,
  `flow_grants.py`.
- Tasks: `backend/scadbuddy/tasks/` (`models.py`, `schema.py`, `widgets.py`, `answer_check.py`,
  `validate.py`, `store.py`, `component.py`).
- What a flow's author reads of the host functions: the description of the agent's
  `register_flow` tool (`agent/src/tools/flows.ts`).
- Definitions in git under `data/flows` (`backend/scadbuddy/flows/repository.py`).
- Event kinds: `backend/scadbuddy/core/event_kinds.py`, `flow_triggers/event_kinds.py`,
  `filament/event_kinds.py`.
- Triggers: `backend/scadbuddy/flow_triggers/fire.py:113`, `events.py:170`,
  `backend/scadbuddy/workflows/flow_triggers.py:55`.
- Agent tools: `agent/src/tools/flows.ts`, `flowTriggers.ts`.

## Data

- Tables: `workflow_definitions`, `workflow_runs`, `workflow_run_decisions`,
  `workflow_flow_states`, `flow_grants`, `flow_grant_uses`, `flow_triggers`,
  `flow_trigger_fires`, `flow_trigger_grants`, `tasks` (`20261124T0449Z_tasks`);
  `ai_flow_blobs` for a run's images; flow payloads sealed per subject (`ai_payload_keys`).
- A run keeps its end as text in `result` (`result: <Python repr>`, cut at 4096 characters)
  and, when the value encodes as JSON, as data in `workflow_runs.result_value` (jsonb).
  `backend/scadbuddy/workflows/flow_models.py` `RESULT_VALUE_MAX` caps it in bytes of JSON; over the cap, a value that does
  not encode, or one that holds a NUL character (which `jsonb` refuses), it is null. `ProjectWorkflow` reads it from the harness's last `result: ` line,
  and `GET /api/v1/workflow-runs/{id}` returns it. `GET /api/v1/workflow-runs` does not read it,
  and answers it as null (`backend/scadbuddy/flows/store.py` `_RUN_LISTED`). A Reset clears it.
- Only the API has SQL on these tables. The projects worker writes a task through its CRUD
  area `tasks`. A `tasks` row holds the question's schema as `json` and the answer as `jsonb`.

## Tests

- Backend: `backend/tests/flows/`, `backend/tests/test_flow_store.py`,
  `test_flow_trigger_*.py`, `backend/tests/api/test_flows.py`, `test_flow_grants.py`,
  `test_projects_worker_nodb.py`. Two decisions on one call:
  `backend/tests/flows/test_decision_take_over.py`. Prompts and tasks: `backend/tests/flows/test_prompt.py`,
  `backend/tests/tasks/`, `backend/tests/api/test_tasks.py`, `test_flow_prompt.py`,
  `backend/tests/crud/test_crud_tasks.py`, and the histories that
  `backend/tests/flows/test_project_replay.py` replays.
- Frontend: `frontend/src/components/flows/PendingCard.test.tsx`, `SchemaForm.test.tsx`,
  `frontend/src/lib/flowInputs.test.ts`. A scan's offer: `frontend/src/lib/flowsForSubject.test.ts`,
  `StartRun.test.tsx`, `CodeCard.test.tsx`, `frontend/src/pages/CodePage.test.tsx` and
  `frontend/src/pages/filament/ScanPage.test.tsx`; a flow's inputs that take a scan:
  `backend/tests/flows/test_flow_inputs.py`.
- e2e: `frontend/e2e/workflows.spec.ts`, `frontend/e2e/flow-station.spec.ts`.

## Limits and known issues

- A script may compute for at most 1 s between host calls; the sandbox then stops it with
  `TimeoutError` (the harness's `monty_stepper.STEP_TIME_LIMIT_SECS`). A script's first
  step also pays its type check inside that second. When the sandbox stops a script before
  any host call recorded a step, nothing outside the sandbox happened, so the run waits
  and runs the script again, once per wait in `FIRST_STEP_RETRIES`
  (`backend/scadbuddy/workflows/project.py` `ProjectWorkflow._run_script`,
  [#10346](https://github.com/eh-homelab/ScadBuddy/issues/10346)). A script that never
  awaits fails after its last try.

- Some rare Resets can leave a task row behind its run: one made by hand in Temporal, and one
  through ScadBuddy whose commit was lost and which was then tried again
  ([#7413](https://github.com/eh-homelab/ScadBuddy/issues/7413)).
