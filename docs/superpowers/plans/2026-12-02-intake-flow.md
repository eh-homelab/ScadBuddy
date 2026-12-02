# Intake Flow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A built-in flow, `intake`, that collects many tag reads on one screen, then runs
a menu loop of actions over a context that each action adds to (issue #9484).

**Architecture:** The flow is a Monty script registered like `order-fulfilment`
(`backend/scadbuddy/orders/builtin_flow.py`). Its variables are the context. Three new
general parts serve it: a `scan_list` widget, check-box multi-select for an array of
`enum` strings, and agent tools `label_queues` and `label_print`. The scan page starts a
run and shows its task with `TaskPanel`. The version-1 browser batch and its agent route
go away; its row rules move into the widget.

**Tech Stack:** Monty flow script (Python subset), Python widget checks (existing module
only), Go core (`tools/go/core/internal/devices/tasks.go`), TypeScript agent tools, React
(frontend), vitest, pytest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-02-batch-scan-design.md` (version 2). The
version-1 plan `docs/superpowers/plans/2026-12-02-batch-scan.md` is replaced by this one.

## Global Constraints

- No new Python module of backend logic. Changes to existing Python modules
  (`tasks/widgets.py`, `tasks/answer_check.py`, `orders/builtin_flow.py`) are allowed; the
  intake script is a flow script (a string), and it lives in a new file
  `backend/scadbuddy/filament/intake_flow.py` beside the registration it needs.
- A session holds at most 50 rows (`tasks/widgets.py` `MAX_ROWS`).
- A prompt's context and an answer stay under 16 KiB; a row's `summary` is at most 120
  characters; tag data stays on the server (the row keeps tag read ids).
- Script cap 64 KiB; 1 s compute between awaits.
- A new spool is full: grams left = its type's label weight. The flow never asks for a
  weight.
- One row per spool: a Bambu spool's two tags (same tray UUID) merge into one row
  (`frontend/src/lib/batchScan.ts` `rowKeyOf`, `addRead`).
- Each write the flow makes is a `tool("<name>", ...)` call; outward tools need the run's
  grant. The flow's `INPUTS_SCHEMA` is empty.
- Docs in Simplified Technical English: no counts, no line numbers, no history words
  (root `CLAUDE.md` "Writing docs and comments").
- Load `frontend-design:frontend-design` before any UI change.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never amend,
  never `git stash`, no `pkill -f`.

## Review Focus

1. A person leaves the menu open for days, then the invoice was confirmed elsewhere: Print
   labels must read the invoice again, not use a copy in the context. (Task 5 test
   `test_print_labels_reads_invoice_again`.)
2. An invoice line removed after Add to invoice: Print labels offers fix, skip, cancel for
   that row, and the other rows still print. (Task 5 test `test_missing_line_offers_choices`.)
3. The second tag of a Bambu spool scanned in a later Collect more: it merges into the
   existing row, not a new one. (Task 2 test `merges a second tag into its row across
   collects`.)
4. A 51st read: the widget refuses it with a message and keeps the 50 rows. (Task 2 test
   `refuses a read past the limit`; Task 1 test `test_scan_list_over_max_rows`.)
5. The assistant's fix answers a value of the wrong shape: the step asks again (fix, skip,
   cancel), never writes it. (Task 5 test `test_fix_answer_bad_shape_asks_again`.)

---

### Task 1: `scan_list` widget and multi-select in the backend and core

**Files:**
- Modify: `backend/scadbuddy/tasks/widgets.py` (`WIDGETS`, `_TYPES`)
- Modify: `backend/scadbuddy/tasks/answer_check.py`
- Modify: `tools/go/core/internal/devices/tasks.go` (`nativeProperty`)
- Test: `backend/tests/tasks/test_widgets.py`, `backend/tests/tasks/test_answer_check.py`
  (use the existing test files for these modules), `tools/go/core/internal/devices/tasks_test.go`

**Interfaces:**
- Produces: widget `scan_list` on a property of type `array`. Its answer is a list of
  row objects `{"key": str, "reads": [str], "code": str | None, "summary": str}` (`reads`
  are tag read ids, 1 or 2; `summary` ≤ 120 characters), at most `MAX_ROWS`.
- Produces: an array property whose `items` is `{"type": "string", "enum": [...]}` is a
  multi-select. Its answer is a list of distinct enum values.

- [ ] **Step 1: Write failing tests**

```python
def test_scan_list_needs_array():
    assert widget_problems({"x-sb-widget": "scan_list"}, "string") == ["'x-sb-widget' scan_list needs array"]
    assert widget_problems({"x-sb-widget": "scan_list"}, "array") == []

def test_scan_list_answer_shape():  # answer_check
    ok = [{"key": "t:abc", "reads": ["r1", "r2"], "code": None, "summary": "PLA Basic Red"}]
    assert scan_list_problems(ok) == []
    assert scan_list_problems([{"key": "t:abc"}]) != []          # missing keys
    assert scan_list_problems([{**ok[0], "reads": []}]) != []    # no read
    assert scan_list_problems([{**ok[0], "summary": "x" * 121}]) != []

def test_scan_list_over_max_rows():
    rows = [{"key": f"k{i}", "reads": ["r"], "code": None, "summary": ""} for i in range(51)]
    assert scan_list_problems(rows) == ["at most 50 rows"]

def test_multi_select_answer():
    prop = {"type": "array", "items": {"type": "string", "enum": ["a", "b"]}}
    assert multi_select_problems(prop, ["a", "b"]) == []
    assert multi_select_problems(prop, ["c"]) != []
    assert multi_select_problems(prop, ["a", "a"]) != []
```

```go
func TestNativeScanListAndMultiSelect(t *testing.T) {
	// scan_list and an array of enum strings are drawn by the web task screen only.
	if Native(schemaOf("rows", map[string]any{"type": "array", "x-sb-widget": "scan_list"}), nil) { t.Fatal("scan_list native") }
	if Native(schemaOf("pick", map[string]any{"type": "array", "items": map[string]any{"type": "string", "enum": []any{"a"}}}), nil) { t.Fatal("multi-select native") }
}
```

- [ ] **Step 2: Run them and see them fail**

Run: `cd backend && uv run pytest tests/tasks -k "scan_list or multi_select" -q` and
`cd tools/go/core && go test ./internal/devices -run TestNativeScanListAndMultiSelect`.
Expected: FAIL.

- [ ] **Step 3: Implement**

Add `"scan_list"` to `WIDGETS` with `_TYPES["scan_list"] = ("array",)`. Add
`scan_list_problems(value: Any) -> list[str]` and
`multi_select_problems(prop: dict, value: Any) -> list[str]` to `answer_check.py` and call
them where `answer_check` checks a field's answer. In `nativeProperty`, `scan_list` is not
in `nativeWidgets`; an `array` whose `items` has `enum` returns false. Add `"scan_list"`
to the frontend's `InputWidget` union in Task 2, not here.

- [ ] **Step 4: Run the tests; expected PASS.** Also `uv run ruff check` and `uv run mypy`
  on the changed modules, `gofmt -l` and `go vet ./...` in `tools/go/core`.

- [ ] **Step 5: Commit** `feat(tasks): scan_list widget and multi-select answers (#9484)`

### Task 2: `ScanListField` and check-box multi-select on the web task screen

**Files:**
- Modify: `frontend/src/lib/flowInputs.ts` (`InputWidget`, `WIDGETS`, `InputField`,
  `toInputs`, `initialValues`)
- Modify: `frontend/src/components/flows/inputsForm.tsx` (find the file that draws
  `InputField`s; it may be under `components/flows/`)
- Create: `frontend/src/components/flows/widgets/ScanListField.tsx` (+ `.test.tsx`)
- Create: `frontend/src/components/flows/widgets/MultiSelectField.tsx` (+ `.test.tsx`)
- Reuse: `frontend/src/lib/batchScan.ts` (`rowKeyOf`, `addRead`, `undoLast`) and the
  version-1 `components/filament/scan/batch/BatchCollect.tsx` and `BatchRowView.tsx`.
  Move what the field needs into `ScanListField.tsx`; delete `BatchCollect.tsx` in Task 6.

**Interfaces:**
- Consumes: Task 1's answer shapes.
- Produces: `InputField.widget === 'scan_list'` and `InputField.options?: string[]` (the
  enum, for multi-select). `InputValues` gains array values:
  `Record<string, string | boolean | string[] | ScanListRow[]>` with
  `export interface ScanListRow { key: string; reads: string[]; code: string | null; summary: string }`.

- [ ] **Step 1: Write failing tests** (vitest, Testing Library, msw for the tag-read route)

- `ScanListField`: `adds a row for each read` (two reads of different tags → two rows);
  `merges a second tag into its row` (two reads with one tray UUID → one row, `reads`
  length 2); `merges a second tag into its row across collects` (field opened with an
  initial row, then the second tag read → still one row); `refuses a read past the limit`
  (50 rows, one more read → message "A session holds at most 50 items", 50 rows);
  `Stop asks to confirm the count` (Stop shows "12 items. Is that right?" and submits only
  on yes); `Undo removes the last read`; `Scan second tag` targets the chosen row.
- `MultiSelectField`: `ticks and unticks`; `Select all ticks every option`; the submitted
  value is the ticked options in enum order.
- `flowInputs`: `inputFields` gives `widget: 'scan_list'` and `options` for an enum array;
  `toInputs` passes arrays through unchanged.

- [ ] **Step 2: Run** `cd frontend && pnpm exec vitest run src/components/flows src/lib/flowInputs`
  — expected FAIL.

- [ ] **Step 3: Implement.** Reads come from every source the scan page already has (NFC
  through `ScanCode`, the phone bridge, camera, paired phone): reuse the hooks the scan page
  uses. Each read goes through `POST /filament/tags/reads`; the row's `summary` is built
  from the answer the way `rowText.ts` builds it, cut to 120 characters.

- [ ] **Step 4: Run the tests; expected PASS.** Then `pnpm typecheck` and `pnpm lint`.

- [ ] **Step 5: Commit** `feat(flows): scan list and multi-select task fields (#9484)`

### Task 3: Agent tools `label_queues` and `label_print`

**Files:**
- Create: `agent/src/tools/labelPrinting.ts`; register it where `agent/src/tools/index.ts`
  registers the other tool files.
- Test: `agent/test/labelPrinting.test.ts`
- Modify: the list of ScadBuddy tool names a flow registration checks
  (`backend/scadbuddy/flows/tool_names.py` `unknown_tools` is passed `known`; find where it
  comes from and make sure the new names are in it).

**Interfaces:**
- Produces: `label_queues` (read, no arguments) → the queues from
  `GET /api/v1/label-printing/queues`.
- Produces: `label_print` (outward) with arguments
  `{queue: string, spool_ids?: string[], item_ids?: string[], template?: string,
  fields?: string[], media_type?: string, darkness?: number, print_rate?: number,
  copies?: number}` (1 to 100 labels). It calls `POST /api/v1/filament/labels` for the PDF,
  then posts the PDF bytes to `POST /api/v1/label-printing/queues/{queue}/jobs` with the
  print options, and answers `{job_id, queue, labels}`.

- [ ] **Step 1: Write failing tests**: `label_print` sends the PDF it got to the queue;
  refuses with no ids or more than 100; a PDF over 8 MiB fails with the route's reason;
  `label_print` is outward and `label_queues` is not.
- [ ] **Step 2: Run** `cd agent && pnpm exec vitest run test/labelPrinting.test.ts` — FAIL.
- [ ] **Step 3: Implement** with the agent's existing CRUD client and the patterns of
  `agent/src/tools/filament.ts`. The PDF moves as bytes from one route to the other, never
  as base64 in text.
- [ ] **Step 4: Run the tests and `pnpm typecheck`; expected PASS.**
- [ ] **Step 5: Commit** `feat(agent): label_queues and label_print tools (#9484)`

### Task 4: Register built-ins generally; register `intake`

**Files:**
- Modify: `backend/scadbuddy/orders/builtin_flow.py`: `ensure_builtin_flow`, `_upgraded`,
  `_checked` and `move_triggers` take a `Builtin` (frozen dataclass: `name`,
  `display_name`, `description`, `script`, `inputs_schema`). The order flow passes its own.
- Create: `backend/scadbuddy/filament/intake_flow.py` with `BUILTIN: Builtin` (name
  `intake`, display name `Intake`) and `SCRIPT` (Task 5 writes the script body; this task
  registers a minimal script that collects and ends).
- Modify: the filament component's start (the component that owns `/filament`) to call
  `ensure_builtin_flow(flows, None, BUILTIN)`.
- Test: the existing builtin flow tests keep passing; add
  `test_intake_registered_once` and `test_intake_upgrade_new_script` beside them.

**Interfaces:**
- Produces: `Builtin`, `ensure_builtin_flow(definitions, triggers, builtin) -> bool`.

- [ ] Steps: failing tests → run (FAIL) → implement → run the builtin flow tests (PASS)
  → commit `refactor(flows): register any built-in flow; add intake (#9484)`.

### Task 5: The intake script

**Files:**
- Modify: `backend/scadbuddy/filament/intake_flow.py` (`SCRIPT`)
- Test: `backend/tests/filament/test_intake_flow.py`, using the harness the
  `order-fulfilment` flow's tests use to run a script against fake tools and answers.

**Interfaces:**
- Consumes: `scan_list` (Task 1), multi-select (Task 1), `label_queues`/`label_print`
  (Task 3). Existing tools: `filament_tag_get`, `filament_spool_upsert`,
  `filament_type_get`, `invoice_get`, `invoice_upsert`, `filament_spool_move`,
  `entity_attachment_add` (or a `photo` field with `attach_to`),
  `filament_spools_bulk_update`, and the host functions `prompt`, `tool`, `agent`.
- Produces: the context:
  `rows: list[{key, reads, code, summary, spool_id, type_id, invoice_id, line_id,
  attachment_ids, location_id, marks}]` and `session: {invoice_id, location_id}`.

The menu prompt has a `table` context block of the rows (code, summary, spool, invoice
line, place, marks) and two fields: `action` (enum, one choice) and `rows` (multi-select
of row keys, default all). Actions and what each adds to the context:

| Action | Adds |
|---|---|
| Make spools | `spool_id`, `type_id`; mark `made` |
| Add to invoice | `session.invoice_id`, each row's `invoice_id`, `line_id` (one line per type; Split a line gives `batchInvoice.ts` `splitLine` rounding) |
| Add location | `session.location_id` (an `entity` field, kind `location`) |
| Set location | each row's `location_id`, one prompt per row: the row's details, a `scan` field for a place (default `session.location_id`), Skip |
| Add photo | each row's `attachment_ids`, one `photo` field per row with `attach_to` the spool |
| Print labels | reads `invoice_get` again; shows the invoice lines' kinds (multi-select), the queue (`label_queues`) and print options; calls `label_print`; mark `labelled` |
| Edit spools | `filament_spools_bulk_update` on the ticked rows' spools |
| Ask the assistant | `agent(...)` with the context as JSON; the answer is shown as text |
| Collect more | a `scan_list` field with the current rows as its default |
| End | the run's result is the context |

A failed row (a tool refused it, or the line is missing) asks `failed` (enum `fix`, `skip`,
`cancel`, with the reason as a `text` block). `fix` calls `agent(...)` with a
`result_schema` for the value the step needs (for Print labels: `{"line_id": string}`) and
retries the row with it; `skip` goes to the next row; `cancel` returns to the menu.

- [ ] **Step 1: Write failing tests**: `test_collect_then_end`;
  `test_make_spools_full_weight` (the spool upsert gets grams left = the type's label
  weight); `test_add_to_invoice_sets_line_ids`; `test_print_labels_reads_invoice_again`
  (the invoice fake changes between the menu answers; labels use the new line);
  `test_missing_line_offers_choices` (one row's line missing → `failed` asked; `skip` →
  the other rows print); `test_fix_answer_bad_shape_asks_again`;
  `test_set_location_box_full_offers_choices` (a 409 `box_full` → `failed`);
  `test_add_location_default_used_by_set_location`; `test_script_under_limits`
  (`len(SCRIPT.encode()) < 64 * 1024`, `check_script` gives no problems, `script_calls`
  names only the tools above).
- [ ] **Step 2: Run** `cd backend && uv run pytest tests/filament/test_intake_flow.py -q` — FAIL.
- [ ] **Step 3: Write the script.** Keep each function short so no step between awaits
  runs long.
- [ ] **Step 4: Run; expected PASS.**
- [ ] **Step 5: Commit** `feat(filament): the intake flow's menu and actions (#9484)`

### Task 6: Start intake on the scan page; remove the version-1 batch

**Files:**
- Modify: `frontend/src/pages/ScanPage.tsx` (or where the scan page lives): **Start intake**
  starts a run of `intake` (`POST /api/v1/workflows/{id}/runs`, the id read by name) and
  shows its open task with `TaskPanel`. A run already open for this person is shown again
  instead of a new one.
- Delete: `frontend/src/components/filament/scan/batch/` parts the flow replaced
  (`BatchActions`, `BatchCollect`, `BatchReview`, `useBatch`, the action screens and their
  tests), `agent/src/routes/scanBatch.ts`, `agent/src/filament/scanBatchPrompt.ts`,
  `agent/test/scanBatch.test.ts`, their mocks and `frontend/e2e/scan-batch.spec.ts`. Keep
  `lib/batchScan.ts` and `lib/batchInvoice.ts` while Task 2 and Task 5 use their rules;
  delete what nothing imports.
- Create: `frontend/e2e/intake.spec.ts` with mocks: start, collect two tags of one spool and
  one other tag, confirm the count, Make spools, Set location with Skip, End.
- Modify docs: `docs/` user guide and spools-and-filament pages (the version-1 text about
  the batch, Print labels and Edit spools) to describe the intake flow.

- [ ] Steps: failing e2e and unit tests → implement → `pnpm typecheck`, `pnpm lint`,
  `pnpm exec vitest run`, `pnpm exec playwright test e2e/intake.spec.ts`, agent
  `pnpm typecheck` and `pnpm exec vitest run`, markdownlint on changed docs → commit
  `feat(scan): start intake from the scan page; remove the browser batch (#9484)`.
