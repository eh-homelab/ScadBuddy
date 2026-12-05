# Queue blocked flows Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A native print run that waits publishes `print.blocked` with its reason; flows
subscribe with event triggers and ask the owner through tasks with a camera block, opt-in
notices and a block-bound close; a built-in "Plate clear" flow confirms a clear only for the
block it was fired for.

**Architecture:** The LAN print workflow records each wait as a block on the run's result.
The run store publishes `print.blocked`/`print.unblocked` (id-only) when the block list
changes. The trigger code reads the block record and fires flows. `prompt` gains `block`
and `notify`; an unblocked event ends block-bound tasks through the harness callback. The
frontend draws a `camera` context block and lists notify tasks in Needs you; the push path
sends them with a confirm action.

**Tech Stack:** Python 3.12 Temporal workflows and FastAPI (backend), Go core (bus kinds,
push list), TypeScript agent (tools, notify), React 19 frontend, Postgres.

**Spec:** `docs/superpowers/specs/2026-12-05-queue-blocked-flows-design.md` (#9889).

## Global Constraints

- Every workflow change is behind `workflow.patched`; existing histories in
  `backend/tests/fixtures/print_lan_sequence_histories/` and
  `backend/tests/fixtures/project_workflow_histories/` replay unchanged. A change to what
  `prompt` takes is a per-call patch `f"{PATCH}:{call_id}"`, as `PROMPT_ATTACH_PATCH`.
- Bus events carry ids only (`core/events.py`); Go must know each new kind
  (`tools/go/core/internal/bus/kinds.go`, `event.go` `Topics`), with the vectors
  regenerated (`UPDATE_EVENT_STREAM_VECTORS=1`).
- Reasons are exactly `plate_clear`, `spools`, `trays`, `printer_busy`, `other`; `how` is
  exactly `answered`, `printer`, `stopped`, `other`.
- Block id is `f"{run_id}:{n}"`, `n` counting from 1 per run.
- A confirm with a `block_id` that is not the open block is 409 `block_ended` and starts
  nothing; a confirm with none behaves as today.
- Notices are opt-in: `notify: bool = False` on `prompt` and `wait_for_human`.
- A trigger for a block that has ended is `skipped`, reason `"block ended"`, before
  `admit`, so it uses none of the hourly cap.
- New migrations are new files `$(date -u +%Y%m%dT%H%MZ)_<slug>.sql`; never edit a merged one.
- Images move as blobs and `{name, mediaType}` pointers, never base64.
- Docs and comments follow the root `CLAUDE.md` "Writing docs and comments" (no counts, no
  line numbers, no "currently").

## Review Focus

- A block that ends while its trigger is still deciding: the fire is `skipped`, and no task
  opens (Task 5 test `test_a_trigger_for_an_ended_block_is_skipped_and_not_counted`).
- A run stopped from outside the workflow (`end_gone_sequences` → `_record_lan_stopped`)
  must still end its open block, or block-bound tasks stay open forever (Task 3 test
  `test_a_swept_run_ends_its_open_block`).
- Two flows answer the same plate-clear block: the second confirm is 409 `block_ended`, and
  the second flow's task, if block-bound, ends (Task 4 test
  `test_a_second_confirm_for_the_same_block_is_refused`).
- A workflow replayed from a history recorded before the patch takes no block path (Task 2
  replay test stays green, plus `test_an_unpatched_history_records_no_blocks`).
- A camera block for a printer with no camera or no Bambuddy link shows a plain "No camera
  for this printer" and still lets the owner answer (Task 7 test
  `'a printer with no camera says so and keeps the answer'`).

---

### Task 1: The block record

**Files:**
- Modify: `backend/scadbuddy/printers/lan_models.py` (new `Block`)
- Modify: `backend/scadbuddy/bambuddy/print_run.py` (`PrintRunResult.blocks`)
- Test: `backend/tests/test_print_plate_clear.py`

**Interfaces:**
- Produces: `BlockReason = Literal["plate_clear","spools","trays","printer_busy","other"]`,
  `BlockEnd = Literal["answered","printer","stopped","other"]`,
  `class Block(BaseModel): block_id: str; reason: BlockReason; detail: str; waiting: int;
  spools: list[AwaitedSpool] = []; since: datetime; ended_at: datetime | None = None;
  how: BlockEnd | None = None`, and `PrintRunResult.blocks: list[Block] = Field(default_factory=list)`,
  `PrintRunResult.open_block() -> Block | None` (the last block with `ended_at is None`).

- [ ] **Step 1: Write the failing tests** `test_a_result_without_blocks_reads_as_none_open`
  (`PrintRunResult().open_block() is None`, and a stored result JSON without `blocks`
  validates) and `test_the_open_block_is_the_last_unended_one` (two blocks, first ended →
  `open_block().block_id == "r:2"`).
- [ ] **Step 2: Run** `cd backend && uv run --frozen pytest tests/test_print_plate_clear.py -k block -v`; expect FAIL (no `Block`).
- [ ] **Step 3: Implement** `Block`, the literals, the field and `open_block`.
- [ ] **Step 4: Run** the same command; expect PASS.
- [ ] **Step 5: Commit** `feat(print): record a run's waits as blocks (#9889)`.

### Task 2: The workflow opens and closes blocks; the signal names a block

**Files:**
- Modify: `backend/scadbuddy/workflows/printing.py` (`LanSequenceWorkflow`, `_wait_busy`, the plate gate in `run`, `_wait_spools`, the stop `except`)
- Modify: `backend/scadbuddy/workflows/print_models.py` (`BLOCKS_PATCH = "print-lan-blocks"`, `PlateCleared(BaseModel): starts: int; block_id: str | None = None`)
- Test: `backend/tests/test_print_native_workflow.py`, `backend/tests/test_print_replay.py`

**Interfaces:**
- Consumes: Task 1 `Block`, `open_block`.
- Produces: `LanSequenceWorkflow._open_block(result, reason, detail, waiting, spools) -> PrintRunResult`
  and `_close_block(result, how) -> PrintRunResult` (both pure on the result; the caller
  writes it with `_lan_update`); the signal `plate_cleared(self, starts: int, block_id: str | None = None)`
  which, with a `block_id` that is not `self.result.open_block().block_id`, is ignored.
- Reason per wait: plate gate → `plate_clear`; `_wait_busy` with `queued.job` → `printer_busy`,
  its clear wait → `plate_clear`; `_wait_spools` with every spool `unread` → `trays`, else
  `spools`. `detail` is `printers/progress.py`'s text for that state. Close: plate-cleared
  signal → `answered`; the printer freed or spools loaded → `printer`; the stop `except` →
  `stopped`; `_ClearTimeoutError` → `other`.

- [ ] **Step 1: Write the failing tests** `test_a_plate_clear_wait_records_an_open_block_then_answered`
  (mimic `test_a_plate_clear_waits_for_the_confirmation`: while waiting, the run's
  `result.blocks == [Block(block_id=f"{run_id}:1", reason="plate_clear", ...)]` with no
  `ended_at`; after the confirm, `how == "answered"`),
  `test_a_confirm_for_another_block_is_ignored` (signal `plate_cleared(starts, "x:9")` → still
  waiting), `test_a_stop_ends_the_open_block_as_stopped`, and
  `test_an_unpatched_history_records_no_blocks` (replay of `lan_plate_clear.json` yields no `blocks`).
- [ ] **Step 2: Run** `cd backend && uv run --frozen pytest tests/test_print_native_workflow.py tests/test_print_replay.py -k "block or replays" -v`; expect the new tests to FAIL and the replay to PASS.
- [ ] **Step 3: Implement** behind `workflow.patched(BLOCKS_PATCH)`, writing the result through the existing `_lan_update` at each open and close.
- [ ] **Step 4: Run** the same command plus `-k plate_clear`; expect PASS, replay unchanged.
- [ ] **Step 5: Commit** `feat(print): open and close a block for each wait; a clear may name its block (#9889)`.

### Task 3: `print.blocked` and `print.unblocked` on the bus

**Files:**
- Modify: `backend/scadbuddy/core/events.py` (`PrintBlocked`, `PrintUnblocked`; the `Event` union)
- Modify: `backend/scadbuddy/bambuddy/runs.py` (`_announce` after `_update_result`; `_record_lan_stopped`)
- Modify: `backend/scadbuddy/api/realtime.py` (`topics_of`: `print-runs`, `print-run:<run_id>`)
- Modify: `tools/go/core/internal/bus/kinds.go`, `tools/go/core/internal/bus/event.go`
- Modify: `backend/tests/fixtures/event-stream-vectors.json` (regenerated)
- Test: `backend/tests/test_print_runs_store.py` (or the store's existing test file), `backend/tests/test_event_stream_vectors.py`, Go `TestTheKindsAreThePythonModels`

**Interfaces:**
- Produces: `class PrintBlocked(BaseEvent): kind: Literal["print.blocked"]; run_id: str; block_id: str`
  and `PrintUnblocked` the same with `"print.unblocked"`. Published in the same transaction
  as the result write: a block id new in `blocks` → `PrintBlocked`; a block whose `ended_at`
  became set → `PrintUnblocked`. `_record_lan_stopped` closes an open block with `how="stopped"`.
- `PrintRunStore.block(run_id: str, block_id: str) -> Block | None` (reads the record).

- [ ] **Step 1: Write the failing tests** `test_a_new_block_publishes_print_blocked`,
  `test_an_ended_block_publishes_print_unblocked`, `test_a_swept_run_ends_its_open_block`
  (`_record_lan_stopped` on a run with an open block → `how == "stopped"` and one
  `PrintUnblocked`), and `test_an_unchanged_result_publishes_no_block_event`.
- [ ] **Step 2: Run** `cd backend && uv run --frozen pytest tests/test_print_runs_store.py -k block -v`; expect FAIL.
- [ ] **Step 3: Implement** the events, the diff in the store, the topics, the Go kinds and topics.
- [ ] **Step 4: Run** `UPDATE_EVENT_STREAM_VECTORS=1 uv run --frozen pytest tests/test_event_stream_vectors.py`, then the store tests, then `cd tools/go/core && go test -race ./internal/bus/`; expect PASS.
- [ ] **Step 5: Commit** `feat(events): print.blocked and print.unblocked (#9889)`.

### Task 4: The confirm names its block (route and tool)

**Files:**
- Modify: `backend/scadbuddy/api/printing.py` (`post_plate_cleared`: optional body `PlateClearedIn(block_id: str | None = None)`; 409 `BLOCK_ENDED = "block_ended"`)
- Modify: `agent/src/tools/print.ts` (`confirm_plate_clear` input `block_id: z.string().optional()`, sent as the body)
- Test: `backend/tests/api/test_print_run_lan.py`, `agent/test/tools.test.ts`

**Interfaces:**
- Consumes: Task 3 `PrintRunStore.block`, Task 2 signal arguments.
- Produces: `POST /print/runs/{run_id}/plate-cleared` body `{"block_id": "..."}` (optional);
  with a `block_id` that is not the run's open block: 409 `{"code": "block_ended"}`, no signal.

- [ ] **Step 1: Write the failing tests** `test_plate_cleared_for_the_open_block_signals_it`,
  `test_a_second_confirm_for_the_same_block_is_refused` (409 `block_ended`), and
  `test_plate_cleared_without_a_block_behaves_as_before`; agent: `'confirm_plate_clear sends the block id'`.
- [ ] **Step 2: Run** `cd backend && uv run --frozen pytest tests/api/test_print_run_lan.py -k plate_cleared -v`; expect FAIL.
- [ ] **Step 3: Implement**; run `pnpm gen:api` in `agent/` for the body type.
- [ ] **Step 4: Run** the backend command and `cd agent && pnpm exec vitest run test/tools.test.ts -t plate`; expect PASS.
- [ ] **Step 5: Commit** `feat(print): a plate-clear confirm may name its block (#9889)`.

### Task 5: Triggers fire on blocks

**Files:**
- Modify: `backend/scadbuddy/flow_triggers/models.py` (`EventKind` + `"print.blocked"`, `"print.unblocked"`; `SubjectKind` + `"printer"` with its id rule; `SUBJECTS`; `MATCHABLE[k] = {"reason": frozenset(get_args(BlockReason))}`)
- Modify: `backend/scadbuddy/flow_triggers/events.py` (`trigger_event` for both; key `f"block:{block_id}"`; facts from `PrintRunStore.block`, plus `printer`, `printer_name`, `run_id`)
- Modify: `backend/scadbuddy/flow_triggers/fire.py` (`_decide`: an ended block → `("skipped","block ended")` before `admit`)
- Modify: `backend/scadbuddy/workflows/flow_tools.py` (`PrintBlocked`, `PrintUnblocked` models; `trigger()` union and match)
- Modify: `agent/src/tools/flowTriggers.ts` (kind, subject `printer`, `match.reason`), `frontend/src/components/flows/Triggers.tsx` (labels "When a print is blocked", "When a print is unblocked", reason choices)
- Test: `backend/tests/test_flow_trigger_models.py`, `test_flow_trigger_events.py`, `test_flow_trigger_fire.py`, `agent/test/flowTriggers.test.ts`, `frontend/src/components/flows/Triggers.test.tsx`

**Interfaces:**
- Consumes: Task 3 events and `PrintRunStore.block`.
- Produces: `trigger()` returns `PrintBlocked(kind="print.blocked", block_id, run_id, printer, printer_name, reason, detail, waiting, spools, since)` and `PrintUnblocked(kind="print.unblocked", block_id, run_id, printer, reason, how)`.

- [ ] **Step 1: Write the failing tests** `test_a_blocked_trigger_matches_on_reason_and_printer`,
  `test_a_block_fires_each_trigger_once` (same block twice → one start), and
  `test_a_trigger_for_an_ended_block_is_skipped_and_not_counted`; agent `'sends a print.blocked trigger with a printer subject and a reason match'`; frontend `'offers the blocked event with its reasons'`.
- [ ] **Step 2: Run** `cd backend && uv run --frozen pytest tests/test_flow_trigger_models.py tests/test_flow_trigger_events.py tests/test_flow_trigger_fire.py -k block -v`; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the backend command, `cd agent && pnpm exec vitest run test/flowTriggers.test.ts`, `cd frontend && pnpm exec vitest run src/components/flows/Triggers.test.tsx`; expect PASS.
- [ ] **Step 5: Commit** `feat(flows): triggers on print.blocked and print.unblocked (#9889)`.

### Task 6: `prompt(block=..., notify=...)` and the ended task

**Files:**
- Create: `backend/scadbuddy/migrations/<UTC>_tasks_block_notify.sql` (columns `block_id text NULL`, `notify boolean NOT NULL DEFAULT false`; the state CHECK gains `ended`; index on `block_id` where state = 'open')
- Modify: `backend/scadbuddy/tasks/models.py` (`TaskState` + `"ended"`, fields `block_id`, `notify`, `ended_reason`), `backend/scadbuddy/core/events.py` (`TaskChanged.state`)
- Modify: `backend/scadbuddy/workflows/flow_tools.py` (`prompt`, `wait_for_human`: `block: str | None = None`, `notify: bool = False`; per-call patch `PROMPT_BLOCK_PATCH`; `class BlockEnded(Exception)`; a block already ended raises at once with no task)
- Create: `backend/scadbuddy/tasks/block_end.py` (`end_block_tasks(client, store, block_id, how)`: for each open task with that block, mark `ended` with the text per `how`, then `provide_callback_result(call_id, error="block_ended")`)
- Modify: the API's event listener start-up (beside `listen_for_triggers`) to call `end_block_tasks` on `PrintUnblocked`
- Modify: `backend/scadbuddy/api/tasks.py` (`GET /tasks?notify=true&state=open`)
- Test: `backend/tests/flows/test_prompt.py`, `backend/tests/tasks/test_block_end.py`, `backend/tests/flows/test_project_replay.py`

**Interfaces:**
- Consumes: Task 3 `PrintUnblocked`, `PrintRunStore.block`.
- Produces: `prompt(..., block: str | None = None, notify: bool = False)`; a script sees `BlockEnded` as an `Exception` whose message starts with `BlockEnded:` (`flow_tools.BLOCK_ENDED_PREFIX`; catch it with `except Exception as e:` and `str(e).startswith("BlockEnded")`), not as a name it can import; task JSON gains `block_id`, `notify`, `ended_reason`; ended texts: `answered` "The plate was said clear" (for `plate_clear`), else "The print is no longer blocked"; `stopped` "The print was stopped".

- [ ] **Step 1: Write the failing tests** `test_a_block_bound_prompt_ends_when_its_block_ends`
  (task state `ended`, script sees `BlockEnded`), `test_a_prompt_without_a_block_stays_open_after_it_ends`,
  `test_a_prompt_for_an_ended_block_raises_at_once_and_opens_no_task`, and
  `test_notify_tasks_are_listed_by_notify_filter`.
- [ ] **Step 2: Run** `cd backend && uv run --frozen pytest tests/flows/test_prompt.py tests/tasks/ -k "block or notify" -v`; expect FAIL.
- [ ] **Step 3: Implement**; the migration is a new file only.
- [ ] **Step 4: Run** the same command and `uv run --frozen pytest tests/flows/test_project_replay.py`; expect PASS.
- [ ] **Step 5: Commit** `feat(flows): a prompt may end with its block and may notify (#9889)`.

### Task 7: The `camera` context block

**Files:**
- Modify: `backend/scadbuddy/tasks/widgets.py` (`_BLOCKS` + `"camera"`; `_block_problems`: `printer` a registry id the runner can read, `start` in `{"still","live"}`, default `"still"`)
- Create: `frontend/src/components/flows/CameraBlock.tsx` (`CameraBlock({ printer, start })`: still from `api.printerCameraUrl` of the printer's Bambuddy link with its time and "Refresh"; "Watch live" mounts `LivePlayer({ printerId })`; "Back to still"; live stops when hidden (`document.hidden`) or unmounted; no camera → "No camera for this printer")
- Modify: `frontend/src/components/flows/ContextBlocks.tsx` (dispatch `camera`)
- Test: `backend/tests/tasks/test_task_widgets.py`, `frontend/src/components/flows/ContextBlocks.test.tsx`

**Interfaces:**
- Produces: context item `{"camera": {"printer": "<registry id>", "start": "still"}}`.

- [ ] **Step 1: Write the failing tests** backend `test_a_camera_block_needs_a_printer_and_a_known_start`;
  frontend `'draws a camera block as a still with Watch live'`, `'switches to live and back'`,
  and `'a printer with no camera says so and keeps the answer'`.
- [ ] **Step 2: Run** `cd backend && uv run --frozen pytest tests/tasks/test_task_widgets.py -k camera -v` and `cd frontend && pnpm exec vitest run src/components/flows/ContextBlocks.test.tsx`; expect FAIL.
- [ ] **Step 3: Implement** (load the frontend-design skill first).
- [ ] **Step 4: Run** both; expect PASS.
- [ ] **Step 5: Commit** `feat(flows): a camera context block with still and live (#9889)`.

### Task 8: Notify tasks in Needs you, toasts and OS notices

**Files:**
- Modify: `frontend/src/api/client.ts` (`listTasks({ notify: true, state: 'open' })`)
- Modify: `frontend/src/lib/needsYou.ts` (kind `task`, source `tasks`, key `task:<id>`; `needsYouItems` gains the tasks list)
- Modify: `frontend/src/components/AppShell.tsx` (read open notify tasks on topic `tasks` with `useFollowedRead`)
- Modify: `frontend/src/components/activity/NeedsYou.tsx` (row opens the task)
- Modify: `frontend/src/mocks/features/tasks.ts` (`notify`, `block_id`, `ended`)
- Test: `frontend/src/lib/needsYou.test.ts`, `frontend/src/components/activity/NeedsYou.test.tsx`

**Interfaces:**
- Consumes: Task 6 task fields and filter.
- Produces: `NeedsYouItem` `{ kind: 'task'; key: \`task:${id}\`; since: created_at; task: Task }`.

- [ ] **Step 1: Write the failing tests** `'lists an open notify task and drops it once ended'` and `'a task without notify is not listed'`.
- [ ] **Step 2: Run** `cd frontend && pnpm exec vitest run src/lib/needsYou.test.ts`; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both test files; expect PASS.
- [ ] **Step 5: Commit** `feat(needs-you): flow tasks that notify (#9889)`.

### Task 9: Push with a confirm action

**Files:**
- Modify: `tools/go/core/internal/notify/waiting.go` (list open `notify` tasks: id `task:<id>`, reason `task`, within `pushWindow`)
- Modify: `agent/src/notify/waiting.ts`, `agent/src/notify/dispatcher.ts` (reason `task`; payload adds `task_id`, `confirm_field`, `confirm_label` when the schema has one `x-sb-widget: confirm` boolean; the image of a `camera` block as a blob pointer when one is stored)
- Modify: `frontend/public/push-sw.js` (an `actions` entry from `confirm_label`; `notificationclick` with that action posts `{ [confirm_field]: true }` to `/api/v1/tasks/{id}/answer` with credentials; other clicks open the task)
- Test: Go `waiting_test.go` `TestOpenNotifyTasksAreListed`, `agent/test/waitingNotices.test.ts` `'pushes a notify task with its confirm action'`, frontend `src/pushSw.test.ts` `'the confirm action answers the task'`

**Interfaces:**
- Consumes: Task 6 task fields.

- [ ] **Step 1: Write the failing tests** named above.
- [ ] **Step 2: Run** `cd tools/go/core && go test -race ./internal/notify/ -run TestOpenNotifyTasks`, `cd agent && pnpm exec vitest run test/waitingNotices.test.ts`, `cd frontend && pnpm exec vitest run src/pushSw.test.ts`; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the three; expect PASS.
- [ ] **Step 5: Commit** `feat(notify): push notify tasks with a confirm action (#9889)`.

### Task 10: The built-in "Plate clear" flow and the docs

**Files:**
- Create: `backend/scadbuddy/printers/plate_clear_flow.py` (`NAME = "plate-clear"`, `DISPLAY_NAME = "Plate clear"`, `DESCRIPTION` naming the trigger to add, `INPUTS_SCHEMA = {}`, `SCRIPT`, `plate_clear_flow() -> BuiltinFlow`), registered beside the other built-ins (as `orders/component.py` calls `ensure_builtin`)
- Modify: `docs/features/flows.md` (the blocked events, `block`, `notify`, the camera block, the built-in flow)
- Test: `backend/tests/flows/test_builtin_flow_sandbox.py`, `backend/tests/flows/test_plate_clear_flow.py`

**Interfaces:**
- Consumes: Tasks 4–7: `trigger()` → `PrintBlocked`; `prompt(title=f"Clear the plate of {printer_name}", schema={"type":"object","properties":{"cleared":{"type":"boolean","title":"Plate is clear","x-sb-widget":"confirm"}}}, context=[{"camera":{"printer":printer,"start":"still"}},{"text":detail}], block=block_id, notify=True)`; on `cleared` → `tool("confirm_plate_clear", {"run_id": run_id, "block_id": block_id})`; an `Exception` whose message starts with `BlockEnded:` (how a script sees `BlockEnded`) → return.

- [ ] **Step 1: Write the failing tests** `test_the_plate_clear_flow_checks_in_the_sandbox` and
  `test_the_plate_clear_flow_confirms_only_its_block` (fired for `r:1`, answered → the
  confirm carries `block_id="r:1"`; the block ended first → no confirm).
- [ ] **Step 2: Run** `cd backend && uv run --frozen pytest tests/flows/test_builtin_flow_sandbox.py tests/flows/test_plate_clear_flow.py -v`; expect FAIL.
- [ ] **Step 3: Implement** the flow and the docs page.
- [ ] **Step 4: Run** the same; expect PASS. Run markdownlint on the doc.
- [ ] **Step 5: Commit** `feat(flows): built-in Plate clear flow (#9889)`.
