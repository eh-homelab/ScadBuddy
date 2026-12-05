# Invoice Import Flow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person presses "Import" on a Bambu Lab invoice draft, and a built-in flow fills the draft from the PDF's text layer, asks only where a choice exists, and confirms it after one task that the phone can answer (#8774). The agent session stays as the fallback for a file that no parser reads.

**Architecture:** The intake worker's sandbox reads the PDF's text layer (pypdfium2, in a confined child, in a pod with no database secret). scadbuddy-core gets the text through a one-attempt Temporal run, parses it with a Go supplier parser, looks up each Bambu colour code, and answers a proposal that writes nothing. A built-in flow (`invoice-import`, registered at start as `order-fulfilment` is) writes the draft with the existing invoice tools, reads the candidates, asks its questions with `prompt()`, shows one confirm task, and confirms under a run grant that the person's press approved. After the confirm, the API starts a `library` activity that sets each new Bambu type's slicer presets from the `fila_id` that the proposal carried (Ruling C1).

**Tech Stack:** Go (`tools/go/core`), Python 3.12 (intake worker activity, the `library` activity for the presets, the built-in flow's registration), Monty (the flow script), TypeScript (agent tools, frontend), React.

**Spec:** issue eh-homelab/ScadBuddy#8774 and its comment of 2026-11-29; #8778 (the consumer of the per-line variant id); #9006 K3 (purchasing in Go), plan `docs/superpowers/plans/2026-11-29-inventory-k3-purchasing-go.md`; the $0 line rule of #9301 (`tools/go/core/internal/inventory/store/zero_cost.go`); `docs/features/flows.md` "Questions to a person".

## What exists on main (read at `543297af6`, 2026-12-02)

- **The import today.** `frontend/src/components/inventory/purchasing/InvoiceImport.tsx` ("Import with the assistant") calls the agent's `POST /api/v1/ai/filament/invoice-import` (`agent/src/routes/invoiceImport.ts`). It starts a session, claims the invoice's `import_run_id` with the conditional PATCH (`if_import_run_id`), and sends `agent/src/filament/invoiceImportPrompt.ts` with the file attached. The route reads and patches the invoice through the filament contract (`/api/v1/filament/invoices/...`).
- **Purchasing is Go.** Invoices, lines, candidates and the confirm are `tools/go/core/internal/inventory` (`store/confirm.go`, `store/candidates.go`, `store/spool_types.go`, `wire/invoices.go`). Python's `api/filament_purchasing.py` and `api/inventory_purchasing.py` forward to them. The file stays a blob of the API (`keep_invoice_file`); Go records its key (`InvoiceSetFile`). `store.InvoiceFileGet` answers `Key, Name, MediaType, Size`, and 404 `invoice_file_not_found` for an invoice with no file; it answers no sha256.
- **A proposed spool type** is decoded by `store/spool_types.go` `CreateSpoolType` with `DisallowUnknownFields`. It has no field for a Bambu `fila_id`, so a new type gets no presets. Python's `filament/models.py` `SpoolTypeCreate` is `extra="forbid"`, and `filament/purchasing_projection.py` validates each stored proposed type with it. Go's `spoolTypeIn` mirrors `SpoolTypeCreate`.
- **The confirm's follow-up.** `api/filament_purchasing.py` `confirm_with_go` starts a profile fetch for each of the confirm's `new_type_ids`; `inventory/confirm_fetches.py` does the same for a confirm that answered 202.
- **$0 lines** (#9301, the owner's rule of 2026-12-01). The line and its stock stay $0. The confirm needs, per $0 line, `offer_value_minor` and, for a spool type, `type_cost_per_kg`; else 409 `zero_cost_line_needs_value`. Go counts a $0 line only when its `line_total` is 0 and it has an `item_id` or a `proposed_item` (`zero_cost.go` `zeroCostValues`); an entry for another line is 422 `bad_input`, and `type_cost_per_kg` on a line that is not a spool type's is 422.
- **Lines of any kind** (#9006 K3). A line has `kind` (`stock`, `expense`, `asset`) and a `proposed_item` of any item kind (`ams_part`, `hotend`, `spool_part`, `filament`, …). So #7648's interim rule (cut the header down to the filament lines) no longer applies.
- **Colour codes.** `backend/scadbuddy/filament/colour_codes.py` reads Bambu Studio's `filaments_color_codes.json` from the API image. `GET /api/v1/filament/bambu-colour-codes?code=` answers `{code, name, rgba[], fila_type, fila_id}`, 404 for an unknown code. `fila_type` is a label such as `PLA Basic`, `PLA Silk` or `PLA Translucent` (`backend/tests/fixtures/bambu_filaments_color_codes.json`). Core calls the colour route in `tools/go/core/internal/tagreads/draft.go`, with `fila_id` and `rgba` (not `code=`), inside the unexported `withColourCode`; core has no reusable client for it.
- **Presets from a `filament_id`.** `backend/scadbuddy/bambuddy/resolver.py` `_by_filament_id` finds the image preset of a `filament_id` for a printer. `filament/profile_fetch.py` `ProfileFetches._targets` lists the printer models and nozzles that a type needs presets for, as `profile_fetch/wire.py` `ExportTarget`. `PUT /filament/types/{id}/presets` writes them (`filament/types.py` `set_presets`). The `library` worker's activities are listed in `main.py` `_library_activities` (as `filament/preset_writes.py` adds its own).
- **Flows.** A run is `ProjectWorkflow`; `tool(name, args)` calls an agent tool; `prompt(title, schema, context=...)` opens a task. Write-tier tools run; an outward call parks unless the run's grant admits it. A person who starts a run from the browser may send a grant, which is approved at once (`api/flows.py` `start_flow_run`); `flows/grants.py` `MAX_EXPIRY` (7 days) refuses a later `expires_at`. A flow's tool call times out after `workflows/flow_tools.py` `_TOOL_TIMEOUT` (120 s). `flows/models.py` `RunStatus` has `waiting` beside `starting` and `running`. The one built-in flow is `orders/builtin_flow.py` (`ensure_builtin_flow`); its script is tested in Monty (`backend/tests/flows/test_builtin_flow_sandbox.py`).
- **Inventory writes.** An inventory write tool can answer 202 still running (`agent/src/tools/purchasing.ts` `isStillRunning`); `inventory_operation_get` reads the operation until it ends.
- **Task screens.** The web's `TaskPanel` and the phone's `app/ScadBuddy/TaskForm.cs` and `ContextViews.cs` draw `text`, `table` and `entity` blocks, enum choices, switches, numbers and the `confirm` widget.
- **PDF text.** `pypdfium2` is a backend dependency (labels as PNG). No Go module in `tools/go` reads PDF. The intake worker (`backend/scadbuddy/intake_worker/`) holds no database secret, parses each file in a confined child inside the `scadbuddy-intake-sandbox` pod, and polls the Temporal queue `customer-files` with `max_concurrent_activities=1`. `runner.py` `parse_request` takes exactly four keys, and `runner.py` and `sandbox.py` both read the verdict with `MAX_VERDICT_BYTES`. The intake worker's CRUD area is Python's (`api/crud_intake.py`, `crud_areas.py`); core's `main.go` `callerPackages` has no `intake` caller.
- **The blob store in core.** `internal/blobstore` `Blobs.PresignGet(ctx, key, ttl, ...)` presigns a GET and answers no `Ref`; the row read `b.row` is unexported. An area that reads the store's S3 settings needs the KEK (`main.go` `sealed`).
- **Core's Temporal runs.** `tools/go/core/internal/libraryrun` runs one activity by name, one attempt, on a queue that its `TemporalStarter` names, and joins an open run of the same id. A Temporal timeout is a `*Failure` of type `libraryrun.TimeoutFailure` (`temporal_timeout`); a route waits `libraryrun.WaitMargin` past the activity's timeout.

## Global Constraints

- Only the CRUD service (the API) and `tools/go/core` hold SQL. No new database client, no cross grant (root `CLAUDE.md`, "Database access (#5295)").
- Never parse an outside file in a pod that holds a database secret. PDFium runs only in the intake sandbox child.
- New backend code is Go. Python only as Temporal activities, or as a change to an existing Python path that must stay there (Rulings C1, G4).
- A file moves as a blob and a pointer. No PDF bytes in JSON, in a prompt or in a Temporal payload (`lint-base64-images.sh`).
- A change of a route that has a Python and a Go copy changes both.
- Money is a decimal string with up to four places. Never a float in Go, Python or the script.
- A flow script runs in Monty, not CPython. Every script function that a test runs, runs in `pydantic_monty`.
- No change to `ProjectWorkflow`, so no workflow patch and no new replay history.
- `SCADBUDDY_CORE_AREAS` names a new area only after the pinned core image has it (memory note "Core area after its image").
- Test fixtures are synthetic (Ruling C2). No real invoice id, invoice or order number, or amount of the owner's invoices enters the repo, a log, a PR or an issue.
- Docs and comments: no counts of things that change, no line numbers, no "currently" without a date (root `CLAUDE.md`, "Writing docs and comments").
- Conventional-commit titles; the PR body says `Fixes #8774`.

## Review Focus

1. **A PDF with no text layer** (a scan saved as PDF). Expected: the proposal answers `unread` with `no_text`, the flow ends `assistant`, and the page offers "Import with the assistant". Tests: Task 1 `test_a_pdf_with_no_text_is_no_text`, Task 7 `test_an_unread_proposal_ends_for_the_assistant`.
2. **A number that the supplier has already** (the same PDF imported into a second draft). Expected: the header write is 409 `invoice_exists`; the flow ends `duplicate` with `existing_invoice_id` and writes no line. Test: Task 7 `test_a_known_number_ends_duplicate_and_writes_no_line`.
3. **Two imports of one invoice at once** (a second press, or the assistant's session while the flow runs). Expected: the second claim is refused `import_running` and names the live run or session; the flow ends `import_running` with the holder. Tests: Task 6 `claim refuses while another run is live`, `claim refuses while another run waits`, `the import route counts a live flow run`; Task 7 `test_a_live_import_ends_import_running_with_the_holder`.
4. **A PDF that crashes PDFium or is too large** (many pages, much text). Expected: one failed attempt, `unreadable`, never a retry loop and never a crash of the worker. Tests: Task 1 `test_too_many_pages_is_refused`, `test_a_child_crash_is_unreadable_once`.
5. **A line with fewer free spools than candidates** (quantity 1, one uncosted and one costed candidate). Expected: the uncosted one is adopted, the costed one is not asked, and no line adopts more than its quantity. Test: Task 7 `test_adoption_never_passes_the_quantity`.

---

## File map

| Area | File | Change |
|---|---|---|
| Python, intake | `backend/scadbuddy/intake_worker/pdf_text.py` | Create: the text layer of a PDF, with caps |
| Python, intake | `backend/scadbuddy/intake_worker/invoice_wire.py` | Create: the activity's name and bodies |
| Python, intake | `child.py`, `confine.py`, `runner.py`, `sandbox.py`, `activities.py`, `worker.py` | Modify: a `kind` per check; the activity `invoice_text_read` |
| Go, core | `tools/go/core/internal/blobstore/` | Modify: an exported `Blobs.Ref(ctx, key)` |
| Go, core | `tools/go/core/internal/invoicefiles/` | Create: CRUD area `invoice-files` (caller `intake`) |
| Go, core | `tools/go/core/internal/invoiceparse/` | Create: the parser registry, the Bambu Lab parser, `VariantID`, synthetic testdata |
| Go, core | `tools/go/core/internal/invoiceproposal/` | Create: route `POST /api/v1/inventory/invoices/{invoice_id}/proposal` (area `invoice-proposals`), its colour lookup |
| Go, core | `internal/inventory/store/spool_types.go`, `wire/invoices.go`, `store/invoice_lines.go` | Modify: `bambu_fila_id`; `variant_id` on a line |
| Go, core | `internal/inventory/activities/testdata/answers/purchasing/Invoice*.json` | Regenerate: the line read carries `variant_id` |
| Go, core | `tools/go/core/main.go`, `README.md` | Modify: the two areas, `sealed`, `callerPackages` (`intake`) |
| Shared | `test-fixtures/inventory/invoice-text-wire.json` | Create: the activity's bodies and the failure-to-reason table, read by Go and Python tests |
| Shared | `backend/tests/fixtures/auth-vectors.json` | Modify: caller `intake` for core |
| CI | `.github/scripts/select-go.sh`, `.github/scripts/select-go.test.sh` | Modify: the wire vectors select the `go` job |
| Python, API | `backend/scadbuddy/filament/fila_presets.py` | Create: presets from a `fila_id`; the `library` activity `invoice_fila_presets` and its one-activity workflow |
| Python, API | `backend/scadbuddy/bambuddy/resolver.py` | Modify: `_by_filament_id` becomes public |
| Python, API | `backend/scadbuddy/filament/models.py` | Modify: `SpoolTypeCreate.bambu_fila_id` |
| Python, API | `api/filament_purchasing.py`, `inventory/confirm_fetches.py`, `main.py` | Modify: start the presets workflow after a confirm; register the activity and workflow on `library` |
| Python, API | `inventory/purchasing_models.py` | Modify: `variant_id` on `InventoryInvoiceLine` |
| Python, flows | `backend/scadbuddy/flows/builtin.py` | Create: one registration for every built-in flow |
| Python, flows | `backend/scadbuddy/orders/builtin_flow.py` | Modify: use `flows/builtin.py` |
| Python, flows | `backend/scadbuddy/inventory/invoice_import_flow.py` | Create: the script, its inputs, its registration |
| Agent | `agent/src/tools/purchasing.ts`, `agent/src/api/invoiceProposal.ts` | Modify, create: `invoice_proposal`, `invoice_import_claim` |
| Agent | `agent/src/routes/invoiceImport.ts` | Modify: a live flow run counts as an import |
| Frontend | `frontend/src/components/inventory/purchasing/InvoiceFlowImport.tsx` | Create: "Import" and the run's state |
| Frontend | `InvoicePage.tsx`, `api/purchasing.ts`, `mocks/features/purchasing.ts` | Modify |
| Docs | `docs/features/inventory.md`, `docs/features/flows.md`, `backend/CLAUDE.md`, `tools/go/core/README.md`, `README.md` | Modify |

---

### Task 1: The intake sandbox reads a PDF's text layer (Python activity)

**Files:**

- Create: `backend/scadbuddy/intake_worker/pdf_text.py`, `backend/scadbuddy/intake_worker/invoice_wire.py`
- Modify: `backend/scadbuddy/intake_worker/child.py`, `confine.py`, `runner.py`, `sandbox.py`, `activities.py`, `worker.py`
- Create: `test-fixtures/inventory/invoice-text-wire.json`
- Modify: `.github/scripts/select-go.sh`, `.github/scripts/select-go.test.sh` (Ruling S11)
- Test: `backend/tests/intake_worker/test_pdf_text.py`, `test_invoice_text_activity.py`

**Interfaces:**

- Produces: activity `invoice_text_read` on `customer-files`. Input `InvoiceTextAsk {invoice_id: str, sha256: str}`. Result `InvoiceText {pages: list[str]}`. Failure: a non-retryable `ApplicationError` whose `type` is one of `not_a_pdf`, `encrypted`, `no_text`, `too_many_pages`, `too_much_text`, `unreadable`, `file_changed`, `store_not_s3`, `invoice_files_unserved`. These spellings are the reasons Task 4 answers (Ruling I1).
- Consumes: Task 2's `POST /api/v1/internal/crud/intake/invoice-files/{invoice_id}/read`, body `{sha256}`, answer `InvoiceFileRead {url, size, sha256, media_type}`.

- [ ] **Step 1: Write the failing tests.** Make the test PDFs with ReportLab in the test (a backend dependency): one page of text, a page with an image only, a document with more pages than the cap, an encrypted one, and a page of non-ASCII text.

```python
def test_text_comes_back_per_page() -> None:
    assert extract(pdf_with(["Order BBLUS0000FIXTURE1", "A06-R0-1.75-1000-SPL"])) == [
        "Order BBLUS0000FIXTURE1", "A06-R0-1.75-1000-SPL"]  # each page's text, stripped

def test_a_pdf_with_no_text_is_no_text() -> None:
    with pytest.raises(Refused) as refused:
        extract(pdf_with_image_only())
    assert refused.value.reason == "no_text"

def test_too_many_pages_is_refused() -> None:   # MAX_PDF_PAGES + 1 pages
    ...reason == "too_many_pages"

def test_bytes_that_are_not_a_pdf_are_refused() -> None:  # b"PK\x03\x04…"
    ...reason == "not_a_pdf"

def test_an_encrypted_pdf_is_refused() -> None:
    ...reason == "encrypted"
```

In `test_invoice_text_activity.py` (local mode, `SCADBUDDY_INTAKE_SANDBOX=unsafe-local`, a fake CRUD client and an `httpx.MockTransport` for the presigned GET):

```python
async def test_the_activity_reads_the_file_through_the_presigned_url() -> None:
    # CRUD answers {url, size, sha256, media_type}; the GET answers the PDF's bytes.
    assert (await activities.invoice_text(ask)).pages == ["…"]

async def test_a_download_of_other_bytes_is_file_changed() -> None:
    ...ApplicationError type "file_changed", non_retryable True

async def test_a_child_crash_is_unreadable_once() -> None:
    # the child writes no verdict: type "unreadable", non_retryable True

async def test_a_404_with_no_area_is_invoice_files_unserved() -> None:
    # the CRUD client raises CrudUnavailableError with failure "route_missing" inside a short budget

async def test_non_ascii_text_fits_the_text_verdict_cap() -> None:
    # a page of non-ASCII text near MAX_TEXT_BYTES: the verdict is read whole (ensure_ascii=False)

def test_an_old_four_key_request_is_a_model_check() -> None:
    # runner.parse_request with no "kind": kind "model"

def test_the_wire_vectors_load_into_their_models() -> None:
    # each body of test-fixtures/inventory/invoice-text-wire.json, and each failure type in its table
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd backend && uv run --frozen pytest tests/intake_worker/test_pdf_text.py tests/intake_worker/test_invoice_text_activity.py -v`. Expected: FAIL, `ModuleNotFoundError: scadbuddy.intake_worker.pdf_text`.

- [ ] **Step 3: Implement `extract(path: Path) -> list[str]` in `pdf_text.py`.** Check the magic `%PDF-` first. Open with `pypdfium2.PdfDocument`; a password error is `encrypted`. Refuse more than `MAX_PDF_PAGES = 50`. Take each page's `get_textpage().get_text_bounded()`, normalise `\r\n` to `\n`, strip. Stop at `MAX_TEXT_BYTES = 512 * 1024` UTF-8 bytes (`too_much_text`). All pages empty is `no_text`. Import `pypdfium2` inside `extract`, so the child imports it under its address-space cap.

- [ ] **Step 4: A `kind` per check.** `child.py` takes a third argument, `model` (the default, today's `check`) or `pdf_text`. For `pdf_text` it writes `{"outcome": "text", "pages": [...]}` or `{"outcome": "refused", "reason": …}` and no preview, with `json.dumps(..., ensure_ascii=False)`, so non-ASCII text is not escaped to `\uXXXX`. `runner.py` `parse_request` takes an optional `kind` in the request JSON (`model` or `pdf_text`, nothing else; no `kind` is `model`, so an old four-key request still parses during a roll). `parse_verdict` takes the text verdict. For `pdf_text`, `runner.py` and `sandbox.py` both read the verdict with their own cap `MAX_TEXT_VERDICT_BYTES` (the text cap plus room for the JSON), not `MAX_VERDICT_BYTES`. The sandbox passes `kind` to the child, and the launcher in `confine.py` passes it on with the child's other arguments. Update the runner's docstring (the RPC section) for `kind`.

- [ ] **Step 5: The activity.** `invoice_wire.py` holds `INVOICE_TEXT_ACTIVITY = "invoice_text_read"`, `INVOICE_FILES_AREA = "invoice-files"`, and the models `InvoiceTextAsk`, `InvoiceFileRead`, `InvoiceText` (`extra="forbid"`). `IntakeActivities.invoice_text` asks for the read, then downloads the file and counts and hashes its bytes as `_download` does (a different sha256 is `file_changed`), runs `run_check(..., kind="pdf_text")`, and maps a refusal to its `ApplicationError` type. It heartbeats as `check` does. `worker.py` registers it. Do not add `invoice-files` to `INTAKE_AREAS`: the worker must start against a core that lacks the area. The read passes a short `budget` to the CRUD client; a `CrudUnavailableError` whose failure is `route_missing` is `invoice_files_unserved`. Task 2's refusals 409 `file_changed` and 409 `store_not_s3` (Ruling T1-1) keep their codes as the type; any other refusal is `unreadable`.

- [ ] **Step 6: The wire vectors.** Write `test-fixtures/inventory/invoice-text-wire.json`: one ask, one file read, one text result, one failure per type, and the table from each failure type (and `temporal_timeout`) to Task 4's `reason` (Ruling I1). A Python test loads each body into its model; Task 2 and Task 4 load the same file in Go. Add the path to the Go pattern in `.github/scripts/select-go.sh` and a case to `select-go.test.sh`, so a change to the file alone runs the `go` job.

- [ ] **Step 7: Run the tests.** Same command as Step 2, plus `bash .github/scripts/select-go.test.sh`. Expected: PASS. Then `uv run --frozen ruff check . && uv run --frozen mypy`.

- [ ] **Step 8: Commit.** `git commit -m "feat(intake): read an invoice PDF's text layer in the sandbox (#8774)"`

### Task 2: Core gives the intake worker the invoice file (Go CRUD area `invoice-files`)

**Files:**

- Create: `tools/go/core/internal/invoicefiles/invoicefiles.go`, `invoicefiles_test.go`
- Modify: `tools/go/core/internal/blobstore/` (`Blobs.Ref`, and its test), `tools/go/core/main.go` (`callerPackages` entry for `intake`, `sealed`), the CRUD guard's caller list (`internal/crud`, `internal/auth`) for caller `intake`, `backend/tests/fixtures/auth-vectors.json`, `tools/go/core/README.md`

**Interfaces:**

- Consumes: `store.InvoiceFileGet`; `blobstore.Blobs.PresignGet`; a new exported `blobstore.Blobs.Ref(ctx, key) (Ref, bool, error)`, which answers the `store_blobs` row of a key (the row that `b.row` reads) and which Task 4 also uses.
- Produces: `POST /api/v1/internal/crud/intake/invoice-files/{invoice_id}/read`, body `{sha256}`, answer `InvoiceFileRead` as in the wire vectors. Refusals: 404 `invoice_not_found`, 404 `invoice_file_not_found` (the store's code), 409 `file_changed` (the invoice's file is not that sha256), 409 `store_not_s3` (Ruling T1-1: a local store is a fixed state, so the worker maps it at once). Each code is in the problem's `reason`.

- [ ] **Step 1: Write the failing tests** (`invoicefiles_test.go`, over `internal/testdb`):

```go
func TestAReadPresignsTheInvoicesFile(t *testing.T)        // 200, url on the bucket, size and sha256 of the row, a 5-minute expiry
func TestAnInvoiceWithNoFileIsInvoiceFileNotFound(t *testing.T) // 404 invoice_file_not_found
func TestAnotherSha256IsFileChanged(t *testing.T)          // 409 file_changed
func TestANonS3StoreIsStoreNotS3(t *testing.T)             // 409 store_not_s3
func TestOnlyTheIntakeCallerReadsIt(t *testing.T)          // a person, the agent: 403
func TestTheAnswerMatchesTheWireVectors(t *testing.T)      // test-fixtures/inventory/invoice-text-wire.json
```

In `internal/blobstore`: `TestRefAnswersTheRowOfAKey` (a stored key: its sha256 and size, `true`; an unknown key: `false`).

- [ ] **Step 2: Run them and see them fail.** Run: `cd tools/go/core && go test ./internal/invoicefiles/ ./internal/blobstore/ -run 'Read|FileNotFound|FileChanged|NonS3|Intake|WireVectors|Ref' -v`. Expected: FAIL, the package has no `Routes`.

- [ ] **Step 3: Implement `Routes(pool, blobs) []crud.Route` in `invoicefiles.go`.** Read the invoice's file key with `store.InvoiceFileGet` and answer its 404 code as it is. Read the key's row with `Blobs.Ref` and compare its sha256. Then presign a GET of the key for 5 minutes with `Blobs.PresignGet`. Never log the URL. Register the area `invoice-files` for caller `intake` only when `SCADBUDDY_CORE_AREAS` names `invoice-files`, as `pendingtasks` is a core-only area of the agent. Add an `intake` entry to `main.go` `callerPackages` and caller `intake` to core's CRUD guard and to `backend/tests/fixtures/auth-vectors.json`: core has no `intake` caller (the intake area's other routes are Python's, `api/crud_intake.py`). Add `invoice-files` to `main.go` `sealed`: `blobstore` opens the store's S3 settings with the KEK.

- [ ] **Step 4: Run the tests.** Same command. Expected: PASS. Then `gofmt -l . && go vet ./...`.

- [ ] **Step 5: Commit.** `git commit -m "feat(core): the intake worker reads an invoice's file by a presigned GET (#8774)"`

### Task 3: The Bambu Lab parser (Go `internal/invoiceparse`)

**Files:**

- Create: `tools/go/core/internal/invoiceparse/parse.go`, `bambulab.go`, `variant.go`, `parse_test.go`, `bambulab_test.go`, `variant_test.go`
- Create (synthetic, from the controller): `tools/go/core/internal/invoiceparse/testdata/bambulab-filament.txt`, `bambulab-filament.golden.json`, `bambulab-parts.txt`, `bambulab-parts.golden.json`, `bambulab-order-discount.txt`, `bambulab-store-credit.txt`

**Interfaces:**

- Produces:

```go
type Header struct {
    Number, InvoiceDate, Currency string        // date YYYY-MM-DD
    Subtotal, Shipping, Tax, Total   string      // decimal strings, as printed
    ShippingTax                      string      // Tax − Σ line tax (Ruling T3-1)
}
type Line struct {
    Position                 int
    SKU, Description         string
    Quantity                 int
    ListPrice, Discount      string              // per line, as printed; Discount "0.00" when none (Ruling T3-3)
    LineSubtotal, LineTax    string
    ColourCode               *string             // the five digits in "(13205)"
    Gift                     bool                // a "Gift" label, or LineSubtotal 0 and ListPrice above 0 (Ruling T3-5)
}
type Parsed struct { Parser, SupplierName string; Header Header; Lines []Line }
type Unread struct { Reason, Detail string }     // Reason: no_parser, does_not_add_up, unsupported
func (u *Unread) Error() string
func Parse(pages []string) (Parsed, error)       // an *Unread for a text it does not read
func VariantID(sku string) (variant string, refill bool, ok bool)
```

- [ ] **Step 1: The controller's step, done before dispatch (Ruling C3).** The controller captures the text layout from the owner's Bambu Lab invoices, read-only and outside the repo, and hands the implementer synthetic texts and goldens (Ruling C2): an invoice of filament lines with a colour code, a `SPLFREE` refill line and a $0 gift line; an invoice of filament and part lines (part SKUs with no colour code); an invoice with an order discount; and an invoice with store credit. The implementer has no access to the owner's files and never asks for them.

- [ ] **Step 2: Commit the synthetic texts as testdata.** Keep each text's line breaks and order as the controller gave them. Read each file once more before the commit: every name, address, email, phone, card digit, invoice and order number, tracking id and amount is a made-up value (`REDACTED NAME`, `REDACTED ADDRESS`, `BBLUS0000FIXTURE1`, `us000000000000000001`), and the made-up amounts add up.

- [ ] **Step 3: Commit the goldens.** Each `.golden.json` holds the header (`number`, `invoice_date`, `currency`, `subtotal`, `shipping`, `tax`, `total`), parser `bambulab`, supplier `Bambu Lab`, and each line in the order the text prints it: SKU, colour code (none for a part), quantity, list price, discount, line subtotal, line tax, and `gift`. A gift line has line subtotal and line tax `0.00` and a list price above 0. A value the text prints in another form (a "$" sign, a thousands comma) is the golden's value after the parse, not the text's.

- [ ] **Step 4: Write the failing tests.**

```go
func TestBambuLabInvoicesParseToTheirGoldens(t *testing.T)   // each testdata/*.txt with a .golden.json
func TestAnOrderDiscountIsUnsupported(t *testing.T)          // *Unread{Reason: "unsupported"}, Detail names "order discount"
func TestStoreCreditIsUnsupported(t *testing.T)              // *Unread{Reason: "unsupported"}, Detail names "store credit"
func TestAMissingTaxCentIsDoesNotAddUp(t *testing.T)         // the golden text with one line's tax changed: "does_not_add_up"
func TestAnotherSuppliersTextIsNoParser(t *testing.T)        // "Order Details" text of another shop: "no_parser"
func TestVariantID(t *testing.T) {
    // "A06-R0-1.75-1000-SPL" → "A06-R0", false, true
    // "A00-W1-1.75-1000-SPLFREE" → "A00-W1", true, true
    // "G03-G01-1.75-1000-SPL" → "G03-G01", false, true
    // "FAT003", "", "a06-r0" → "", false, false
}
```

- [ ] **Step 5: Run them and see them fail.** Run: `cd tools/go/core && go test ./internal/invoiceparse/ -v`. Expected: FAIL, undefined `Parse`.

- [ ] **Step 6: Implement.** `Parse` tries each registered parser by its signature (a parser's `Reads(pages) bool`), and answers `no_parser` when none reads the text. `bambulab.go` reads the header, then each item block of the text as it is laid out in the testdata (write the patterns against the synthetic text, not a guess). A filament SKU matches `^([A-Z][0-9]{2}-[A-Z0-9]{2,3})-([0-9]\.[0-9]{2})-([0-9]+)-(SPL|SPLFREE)$`; `VariantID` is that pattern's first group and `SPLFREE`. Money goes through `internal/inventory/money` (no float). The checks, in order, each an `*Unread{Reason: "does_not_add_up"}` naming the line or the total: quantity × list − discount = subtotal for each line; the lines' subtotals add up to the subtotal; the lines' taxes add up to the tax; subtotal + shipping + tax = total. An order-level discount, a coupon, a gift card or store credit is `unsupported` (Ruling R13).

- [ ] **Step 7: Run the tests.** Same command. Expected: PASS.

- [ ] **Step 8: Commit.** `git commit -m "feat(core): parse a Bambu Lab invoice's text into lines (#8774)"`

### Task 4: The proposal route (Go `internal/invoiceproposal`) and `variant_id` on a line

**Files:**

- Create: `tools/go/core/internal/invoiceproposal/proposal.go`, `spooltype.go`, `colours.go`, `proposal_test.go`, `spooltype_test.go`
- Modify: `tools/go/core/main.go` (the area, `sealed`); `internal/inventory/wire/invoices.go` (`InvoiceLine.VariantID`), the line read in `internal/inventory/store/invoice_lines.go`; the goldens `internal/inventory/activities/testdata/answers/purchasing/Invoice*.json`; `backend/scadbuddy/inventory/purchasing_models.py` (`variant_id` on `InventoryInvoiceLine`); `tools/go/core/README.md`

**Interfaces:**

- Consumes: Task 3's `invoiceparse.Parse`, `VariantID`; Task 1's activity through `libraryrun.TemporalStarter{Queue: <core's workflow queue>, LibraryQueue: <customer-files>}`; Task 2's `blobstore.Blobs.Ref` for the file's sha256; Python's `GET /api/v1/filament/bambu-colour-codes?code=` through this package's own small lookup in `colours.go` (core has no reusable client; `tagreads/draft.go` calls the same upstream inside the unexported `withColourCode`).
- Produces: `POST /api/v1/inventory/invoices/{invoice_id}/proposal`, body `{colours?: {"<code>": {name, rgba}}}`. It writes nothing and takes no `Idempotency-Key`. Answer 200 (the values are made up):

```json
{
  "outcome": "read",
  "reason": null, "detail": null,
  "parser": "bambulab", "supplier_name": "Bambu Lab",
  "header": {"number": "…", "invoice_date": "…", "currency": "USD", "subtotal": "…", "shipping": "…", "shipping_tax": "…", "tax": "…", "total": "…"},
  "lines": [{
    "position": 1, "sku": "A00-K0-1.75-1000-SPL", "description": "…",
    "quantity": 1, "list_price": "20.00", "discount": "5.00", "line_subtotal": "15.00", "line_tax": "1.00",
    "gift": false, "filament": true, "variant_id": "A00-K0", "refill": false,
    "colour_code": "10101",
    "colour": {"name": "Black", "rgba": ["#000000FF"], "fila_type": "PLA Basic", "fila_id": "GFA00"},
    "line": { "...": "an InvoiceLineInput, ready for PUT …/lines" }
  }]
}
```

`outcome` is `unread` (200) with `reason` one of `invoice_file_not_found`, `not_a_pdf`, `no_text`, `encrypted`, `too_many_pages`, `too_much_text`, `unreadable`, `file_changed`, `store_not_s3`, `invoice_files_unserved`, `temporal_timeout`, `no_parser`, `does_not_add_up`, `unsupported`. A missing invoice is 404; a confirmed one is 409 `invoice_confirmed` (Ruling T4-3).

- [ ] **Step 1: Write the failing tests.** A fake `libraryrun.Starter` answers the text of `testdata/bambulab-filament.txt`; a fake colour lookup answers from a small table.

```go
func TestAProposalOfTheFixtureHasTheGoldenLines(t *testing.T)     // lines match Task 3's golden; header too
func TestAFilamentLineProposesASpoolType(t *testing.T)            // see spoolTypeFor below
func TestAFilaTypeSplitsIntoMaterialAndSubtype(t *testing.T)      // "PLA Silk": material PLA, subtype Silk; "PLA Basic": material PLA, no subtype
func TestTheProposedTypeCarriesItsColourCode(t *testing.T)        // properties {"colour_code": "<code>"}, and CreateSpoolType stores it
func TestAnUnknownColourLeavesTheLineWithoutAType(t *testing.T)   // colour null, line.proposed_item null
func TestAColourGivenInTheBodyMakesTheType(t *testing.T)          // colours {"<code>": {name, rgba}}: material from the description, no bambu_fila_id
func TestAPartLineProposesNoItem(t *testing.T)                    // a part SKU: filament false, proposed_item null, kind "stock"
func TestAGiftLineKeepsItsListPrice(t *testing.T)                 // unit_price the golden's list price, line_subtotal "0.00", gift true
func TestTheActivitysFailureIsAnUnreadReason(t *testing.T)        // each row of the wire vectors' table, and an unknown type → unreadable
func TestTheActivityBodiesMatchTheWireVectors(t *testing.T)       // decode InvoiceText and each failure type of invoice-text-wire.json
func TestARunThatDidNotAnswerIs503(t *testing.T)                  // the starter's own error → 503 proposal_pending
func TestAConfirmedInvoiceIs409(t *testing.T)
func TestAnInvoiceLineReadCarriesItsVariantID(t *testing.T)       // in internal/inventory: "A06-R0" for a Bambu SKU, null for "FAT003"
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd tools/go/core && go test ./internal/invoiceproposal/ -v` and `go test ./internal/inventory/... -run VariantID -v`. Expected: FAIL.

- [ ] **Step 3: Implement the route.** Read the invoice and its file (`store.InvoiceGet`, `InvoiceFileGet`), and the file's sha256 with `Blobs.Ref`. No file is `invoice_file_not_found`; a media type other than `application/pdf` is `not_a_pdf`. Run the activity `invoice_text_read` with `WorkflowID: "invoice-text:" + sha256`, input `{invoice_id, sha256}`, timeout 90 seconds, so the route waits 100 seconds with `libraryrun.WaitMargin`. Name `workflows/flow_tools.py` `_TOOL_TIMEOUT` in a comment beside the timeout: the flow's tool call must outlast the route. A `*libraryrun.Failure` maps to its reason by one explicit table, the one in the wire vectors: each Task 1 type and `temporal_timeout` keep their spelling, and any other type is `unreadable`. Any other error answers 503 `proposal_pending` (the run may still end; a repeat joins it). Parse; an `*invoiceparse.Unread` is `unread` with its reason. Look up each distinct colour code once, with `colours.go` (a 404 is no colour; a 503 answers 503 `colour_table_missing`). Register the route only when `SCADBUDDY_CORE_AREAS` names `invoice-proposals`; without it the request goes on to Python, which answers 404. Add `invoice-proposals` to `main.go` `sealed`: it reads the blob row through `blobstore`.

- [ ] **Step 4: Implement `spoolTypeFor(line invoiceparse.Line, c Colour) json.RawMessage` in `spooltype.go`.** The body that `CreateSpoolType` takes, plus Task 5's `bambu_fila_id`:
  - `code`: `BAMBU-LAB-` + the product and colour words, upper case, `+` as `-PLUS`, other runs of non-alphanumerics as `-` (as `BAMBU-LAB-PLA-SILK-PLUS-CANDY-RED`).
  - `brand_name` `Bambu Lab`; `material_name` the first word of the colour's `fila_type`; `subtype_name` the rest of `fila_type` (`Silk`, `Translucent`), none for `Basic`.
  - A colour given in the body has no `fila_type` and no `fila_id`: `material_name` and `subtype_name` come from the description's product words (the words before the colour name, split the same way), and the type has no `bambu_fila_id`.
  - `colour_name` the colour's `name`; `rgba` its first colour; `extra_colours` the rest, when there is more than one.
  - `diameter_mm` and `label_weight_g` from the SKU's second and third fields.
  - `properties` `{"colour_code": "<code>"}`, so the candidates (`store/candidates.go`) find this type on the next import of the colour. Check that `CreateSpoolType` writes `properties`.
  - `bambu_fila_id` the colour's `fila_id`, when the colour came from the table.
  The line itself: `description`, `sku`, `quantity`, `unit_price` (list), `line_subtotal`, `line_tax` (every line has one, so `tax_basis` stays `line`), `colour_code`, `kind` `stock`, `pack_size` `1`, and for a filament line with a colour `proposed_item {kind: <the kind whose special type is filament_spool>, spool_type}`.

- [ ] **Step 5: `variant_id` on every line read.** `wire.InvoiceLine` gets `VariantID *string json:"variant_id"`, set by `invoiceparse.VariantID(sku)` where the line is read. Add `variant_id: str | None` to Python's `InventoryInvoiceLine` model in `inventory/purchasing_models.py`, so the OpenAPI and the agent's types have it.

- [ ] **Step 6: Run the tests.** Same commands. Then regenerate Go's purchasing goldens, which now carry `variant_id`: `go test ./internal/inventory/activities/ -run TestTheAnswersMatchTheirGoldenFiles -update`, then `go test ./...`. Then `cd backend && uv run --frozen pytest tests/inventory/test_go_answers.py -q`, which round-trips those goldens through the Python models. Expected: PASS.

- [ ] **Step 7: Commit.** `git commit -m "feat(core): propose an invoice's lines from its file (#8774)"`

### Task 5: A confirm sets a new Bambu type's presets from its `fila_id`

**Files:**

- Modify: `tools/go/core/internal/inventory/store/spool_types.go` (`spoolTypeIn.BambuFilaID`), `spool_types_test.go`
- Modify: `backend/scadbuddy/filament/models.py` (`SpoolTypeCreate.bambu_fila_id`)
- Modify: `backend/scadbuddy/bambuddy/resolver.py` (`_by_filament_id` becomes the public `by_filament_id`; its callers follow)
- Create: `backend/scadbuddy/filament/fila_presets.py`, `backend/tests/filament/test_fila_presets.py`
- Modify: `backend/scadbuddy/main.py` (`_library_activities` and the `library` worker's workflows), `backend/scadbuddy/api/filament_purchasing.py` `confirm_with_go`, `backend/scadbuddy/inventory/confirm_fetches.py` `after_operation`

**Interfaces:**

- Consumes: `bambuddy/resolver.py` `by_filament_id` over the image catalogue (`slicing/catalogue.py`), with no Bambuddy read; `filament/profile_fetch.py` `ProfileFetches._targets` (it answers `profile_fetch/wire.py` `ExportTarget`); `filament/types.py` `set_presets`; the `fill_quietly` that `put_type_presets` calls.
- Produces:
  - `presets_for(fila_id: str, targets: Sequence[ExportTarget], catalogue: Catalogue) -> list[TypePresetCreate]`.
  - The activity `invoice_fila_presets` on the `library` queue. Input `{invoice_id, new_type_ids, actor}` as a JSON object, checked in the body as `filament/preset_writes.py` `_parsed` checks its inputs. It runs in a one-activity workflow with id `fila-presets:<invoice_id>:<h>`, `<h>` the first 8 hex characters of sha256 over the sorted `new_type_ids` joined by `,` (Ruling T5-1).
  - `async start_fila_presets(state: AppState, invoice_id: UUID, new_type_ids: Sequence[UUID], *, actor: str) -> None`, which only starts that workflow.

- [ ] **Step 1: Write the failing tests.**

```go
func TestABambuFilaIDIsTakenAndNotStored(t *testing.T)  // "GFA06": the stored type equals one made from the same body without bambu_fila_id
func TestABadFilaIDIsRefused(t *testing.T)               // "x;drop": 409 spool_type_refused
```

```python
def test_presets_for_names_the_image_preset_per_target(catalogue) -> None:
    # recording tests/bambuddy/recordings/slicer-presets-h2c.json: GFA00 on ("Bambu Lab H2C", "0.4")
    assert presets_for("GFA00", [target("Bambu Lab H2C", ["0.4"])], catalogue) == [
        TypePresetCreate(printer_model="Bambu Lab H2C", nozzle_diameter="0.4",
                         slicer_filament="Bambu PLA Basic @BBL H2C", slicer_filament_name="Bambu PLA Basic @BBL H2C")]

def test_an_id_with_no_preset_for_a_target_skips_that_target(catalogue) -> None: ...

def test_a_spool_type_create_takes_a_bambu_fila_id() -> None:
    # SpoolTypeCreate takes "GFA06", refuses "x;drop"; create_type stores nothing from it

async def test_the_filament_invoice_read_takes_a_draft_with_bambu_fila_id(app) -> None:
    # GET /api/v1/filament/invoices/{id} of a draft whose proposed type carries bambu_fila_id: 200

async def test_the_activity_sets_the_presets_of_each_new_type(...) -> None:
    # the activity body: a line proposes a type with bambu_fila_id GFA00; after it, the type has the preset row

async def test_a_type_that_has_presets_keeps_them(...) -> None: ...   # the activity body

async def test_a_failed_lookup_is_logged_and_the_rest_go_on(...) -> None:  # the activity body: catalogue raises for one type

async def test_a_confirm_starts_the_presets_workflow_after_the_profile_fetch(app) -> None:
    # confirm_with_go and after_operation: start_fila_presets once, id fila-presets:<invoice_id>:<h> (Ruling T5-1); a failed start: 200, logged
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd tools/go/core && go test ./internal/inventory/store/ -run FilaID -v` and `cd backend && uv run --frozen pytest tests/filament/test_fila_presets.py -v`. Expected: FAIL.

- [ ] **Step 3: Implement.** Go: `spoolTypeIn` takes `bambu_fila_id`, checked against `^GF[0-9A-Z]{2,6}$`, and `CreateSpoolType` writes nothing from it. Python: `SpoolTypeCreate` in `filament/models.py` takes `bambu_fila_id` with the same pattern, and `create_type` stores nothing from it, so the two copies agree and the filament invoice read of a flow's draft still validates. Make `_by_filament_id` public as `by_filament_id`; `presets_for` calls it over the image catalogue and does not copy its rule. The activity body reads the invoice once (Go's detail), takes each line whose `item_id` is one of `new_type_ids` and whose proposed spool type has `bambu_fila_id`, skips a type that has presets, and calls `set_presets`, then `fill_quietly` for the types it set. It logs a type it cannot set and goes on. Register the activity in `main.py` `_library_activities` and its workflow with the `library` worker. `confirm_with_go` and `confirm_fetches.after_operation` call `start_fila_presets` after `start_profile_fetches`; that is all the API code does (Ruling C1). A failed start is logged and never fails the confirm.

- [ ] **Step 4: Run the tests.** Same commands. Expected: PASS. Then ruff and mypy.

- [ ] **Step 5: Commit.** `git commit -m "feat(filament): a confirm sets a new Bambu type's presets from its fila_id (#8774)"`

### Task 6: Agent tools `invoice_proposal` and `invoice_import_claim`

**Files:**

- Create: `agent/src/api/invoiceProposal.ts` (hand-written types: `pnpm gen:api` exports Python's OpenAPI only)
- Modify: `agent/src/tools/purchasing.ts`, `agent/src/routes/invoiceImport.ts`
- Test: `agent/test/purchasing.test.ts`, `agent/test/invoiceImportRoute.test.ts`

**Interfaces:**

- Consumes: Task 4's route; `PATCH /api/v1/inventory/invoices/{invoice_id}` with `import_run_id` and `if_import_run_id`; `GET /api/v1/workflow-runs/{run_id}`; `agent/src/temporal/flowRuns.ts`.
- Produces: `invoice_proposal({invoice_id, colours?})` (`read`, `routes: []`) answers Task 4's body as it came. `invoice_import_claim({invoice_id})` (`write`) sets `import_run_id` to the calling flow run's id and answers `{claimed: true, run_id}`. While another import is live it answers `{claimed: false, code: "import_running", run_id?, session_id?}`, naming the holder. It is refused (a `ToolError`) outside a flow run.

- [ ] **Step 1: Write the failing tests.**

```ts
it('invoice_proposal answers the route as it came')
it('invoice_proposal says the area is off on a 404 with no code')   // ToolError names `invoice-proposals`
it('claim takes the run id from the call, never from the input')    // input has no run id field
it('claim refuses outside a flow run')                              // ToolError
it('claim refuses while another run is live')                       // import_run_id names a running run: import_running, run_id
it('claim refuses while another run waits')                         // the holder's status is waiting: import_running
it('claim refuses while a session imports')                         // a live session: import_running, session_id
it('claim takes over a dead session or an ended run')               // PATCH with if_import_run_id = the old value
it('the import route counts a live flow run')                       // 409 import_running with run_id, no session_id
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd agent && pnpm exec vitest run test/purchasing.test.ts test/invoiceImportRoute.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.** The claim reads the flow run id from `ctx.flowTurn.run_id` (`agent/src/tools/registry.ts` `ToolContext.flowTurn`, which a `flow-<id>` call carries; `agent/src/temporal/flowRuns.ts` reads a run). A value of `import_run_id` is live when it is a session that `sessions.get` finds open, or a flow run whose status is not `succeeded`, `failed` or `terminated` (so `starting`, `running` and `waiting` are live). `invoiceImport.ts` `live()` asks the flow run when the session is not found, and its 409 then carries `run_id`. `invoice_upsert` keeps its refusal of `import_run_id`.

- [ ] **Step 4: Run the tests.** Same command, then `pnpm lint && pnpm typecheck`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(agent): invoice_proposal and invoice_import_claim tools (#8774)"`

### Task 7: The built-in `invoice-import` flow

**Files:**

- Create: `backend/scadbuddy/flows/builtin.py`, `backend/scadbuddy/inventory/invoice_import_flow.py`
- Modify: `backend/scadbuddy/orders/builtin_flow.py`, `backend/scadbuddy/orders/component.py`, `backend/scadbuddy/inventory/component.py`
- Test: `backend/tests/flows/test_invoice_import_flow.py`, `backend/tests/flows/test_invoice_import_flow_sandbox.py`, `backend/tests/flows/test_order_fulfilment_flow.py` (unchanged, must still pass)
- Create: `backend/tests/fixtures/invoice_import/proposal.json`, `candidates.json` (from Task 4's synthetic fixture answer, with made-up ids)

The registration and the script are new Python outside an activity. This is accepted (Ruling G4): flow definitions exist only in Python (`flows/definitions.py`).

**Interfaces:**

- Consumes: Task 6's tools; `invoice_get`, `invoice_upsert`, `invoice_candidates`, `invoice_confirm`, `inventory_kind_list`, `supplier_list`, `inventory_operation_get`.
- Produces: `BuiltinFlow` (`name`, `display_name`, `description`, `script`, `inputs_schema`, `author`) and `async ensure_builtin(definitions, flow: BuiltinFlow, triggers=None) -> bool` in `flows/builtin.py`, which `orders/builtin_flow.py` now uses. The flow `invoice-import`, inputs `{invoice_id: string (uuid)}`. Its result:

```json
{"outcome": "confirmed" | "left_as_draft" | "assistant" | "duplicate" | "import_running",
 "invoice_id": "…", "reason": null, "existing_invoice_id": null,
 "run_id": null, "session_id": null,
 "lines": [{"position": 1, "sku": "A06-R0-1.75-1000-SPL", "variant_id": "A06-R0", "refill": false,
            "quantity": 1, "item_id": "…"}]}
```

`run_id` and `session_id` name the holder of an `import_running` end.

- [ ] **Step 1: Write the failing tests.** The script's pure functions run in Monty, as `test_builtin_flow_sandbox.py` runs `send_refusal`: take each function's source with `ast`, then `feed_run` it with the fixtures. The amounts below are made up.

```python
def test_the_script_type_checks_against_its_inputs() -> None: ...
def test_adoption_never_passes_the_quantity() -> None:
    # quantity 1; candidates: one uncosted unarchived spool, one costed spool
    lines, asks = decide(proposal_lines, candidates)
    assert lines[0]["adopt_ids"] == [uncosted_unit]
    assert asks == []            # the line is full, so the costed spool is not asked
def test_a_costed_candidate_is_asked_when_the_line_has_room() -> None:
    # quantity 2, one costed: asks == [{"kind": "costed", "position": 1, "spools": [costed_spool]}]
def test_one_matched_item_replaces_the_proposed_type() -> None:   # item_id set, proposed_item None
def test_two_matched_items_are_asked() -> None:                    # asks kind "item", both names, and "New type"
def test_a_part_line_with_no_match_is_asked() -> None:            # asks kind "part": line kind, item kind, name
def test_zero_cost_values_default_to_the_list_price() -> None:
    # a $0 spool-type line, list 20.00, label 1000 g: {"position": <its position>, "offer_value_minor": 2000, "type_cost_per_kg": "20.00"}
def test_zero_cost_values_follow_gos_rule() -> None:
    # a $0 part line with an item: offer_value_minor only, no type_cost_per_kg; a $0 line with no item and no proposal: no entry
def test_the_summary_is_one_table_and_one_confirm_field() -> None:
    # context: a text block and a table block (columns Line, SKU, Qty, Colour, Item, Adopts, Cost); schema: one "confirm" boolean, x-sb-widget confirm
def test_the_result_carries_each_lines_variant_and_quantity() -> None: ...
```

In `test_invoice_import_flow.py`, with the flow tools faked as the order flow's tests fake them:

```python
async def test_it_is_registered_once_at_start(...) -> None: ...
async def test_the_order_flow_still_registers_through_ensure_builtin(...) -> None: ...
async def test_an_unread_proposal_ends_for_the_assistant() -> None:     # outcome "assistant", reason "no_text"; no write
async def test_a_live_import_ends_import_running_with_the_holder() -> None:  # claim answers claimed false: run_id or session_id; no write
async def test_a_known_number_ends_duplicate_and_writes_no_line() -> None:  # 409 invoice_exists on the header write
async def test_a_202_write_waits_for_its_operation_before_the_candidates_read() -> None:  # inventory_operation_get until it ends
async def test_no_on_the_confirm_task_leaves_a_draft() -> None:        # outcome "left_as_draft"; invoice_confirm never called
async def test_yes_confirms_once_with_the_zero_cost_values() -> None:
async def test_a_refused_confirm_leaves_a_draft_with_the_reason() -> None:  # 409 zero_cost_line_needs_value: left_as_draft, reason; no second call
async def test_an_unknown_colour_asks_then_proposes_again() -> None:   # prompt, then invoice_proposal with colours
async def test_a_supplier_mismatch_asks_before_any_write() -> None:
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd backend && uv run --frozen pytest tests/flows/test_invoice_import_flow.py tests/flows/test_invoice_import_flow_sandbox.py -v`. Expected: FAIL, no module `scadbuddy.inventory.invoice_import_flow`.

- [ ] **Step 3: Move the registration.** Move the body of `ensure_builtin_flow`, `_upgraded` and `_checked` to `flows/builtin.py` over a `BuiltinFlow`. `orders/builtin_flow.py` keeps its constants, its trigger moves and a thin `ensure_builtin_flow` that calls `ensure_builtin(definitions, ORDER_FLOW, triggers)`. Run `tests/flows/test_order_fulfilment_flow.py`: it must pass unchanged.

- [ ] **Step 4: Write the script** (`SCRIPT` in `invoice_import_flow.py`). After each `invoice_upsert` and after `invoice_confirm`, when the answer is 202 still running, wait on `inventory_operation_get` until the operation ends, before the next read or step. Its order:
  1. `invoice_get`. A confirmed invoice ends `confirmed` with no write.
  2. `invoice_proposal`. `unread` ends `assistant` with the reason.
  3. `invoice_import_claim`. `claimed: false` ends `import_running` with the holder's `run_id` or `session_id`.
  4. When `supplier_name` is not the draft's supplier's name (case folded), `prompt` a `confirm`: change the supplier (`supplier_list` finds it by name) or end `assistant`.
  5. For each code with no colour, `prompt` the colour's name and `#RRGGBB`; then `invoice_proposal` again with `colours`.
  6. `invoice_upsert` with the header fields and every proposed line. A 409 `invoice_exists` ends `duplicate`.
  7. `invoice_candidates`; `decide(lines, candidates)` (pure): one item match takes its `item_id` and drops `proposed_item`; more than one asks; unarchived uncosted spools are adopted, oldest first, up to the quantity (Ruling R8); a costed or archived spool is asked only while the line has room; a part line with no match is asked.
  8. One `prompt` per ask: a switch per costed spool, with an `entity` block per spool; an enum of item names plus "New type"; for a part, an enum of line kinds (`stock`, `expense`, `asset`), an enum of item kinds from `inventory_kind_list`, and a name that defaults to the description.
  9. `invoice_upsert` with the decided lines.
  10. For each line that Go counts as $0 (`line_total` 0, and an `item_id` or a `proposed_item`; `store/zero_cost.go` `zeroCostValues`), `prompt` its pack worth, and its type cost per kg only for a spool-type line. Defaults from `zero_cost_defaults` (pure): the list price, and the list price over the label kilograms. No other line gets an entry.
  11. The confirm task: `prompt("Confirm invoice <number>", schema, context=[text, table])`, with one boolean field `confirm` (`x-sb-widget: confirm`). No ends `left_as_draft`.
  12. `invoice_confirm` with `zero_cost`. The run's grant admits it (Task 8) for one call. A refused confirm (a 409 such as `zero_cost_line_needs_value`) ends `left_as_draft` with the refusal as `reason`, and the script does not call it again. The result as above.
  Every helper that a test runs is a top-level function with no host call. `data()` unwraps the untrusted-data envelope as the order flow's does.

- [ ] **Step 5: Register it.** The inventory component calls `ensure_builtin(definitions, INVOICE_IMPORT_FLOW)` at start, in the background, as `orders/component.py` does, and only when flows run.

- [ ] **Step 6: Run the tests.** Same command as Step 2, plus `tests/flows/test_order_fulfilment_flow.py tests/flows/test_builtin_flow_sandbox.py`. Expected: PASS. Then ruff and mypy.

- [ ] **Step 7: Commit.** `git commit -m "feat(inventory): the built-in invoice-import flow (#8774)"`

### Task 8: "Import" on the invoice page (frontend)

**Files:**

- Create: `frontend/src/components/inventory/purchasing/InvoiceFlowImport.tsx`, `InvoiceFlowImport.test.tsx`
- Modify: `frontend/src/pages/inventory/purchasing/InvoicePage.tsx`, `frontend/src/api/purchasing.ts`, `frontend/src/mocks/features/purchasing.ts`, `frontend/src/mocks/features/flows.ts`, `frontend/e2e/purchasing.spec.ts`

**Interfaces:**

- Consumes: `api.startFlowRun(id, key, {inputs, grant})`, the flows list (`GET /workflows`, by `name` `invoice-import`), `GET /workflow-runs/{run_id}`, `InvoiceImport` (the assistant's button).
- Produces: `InvoiceFlowImport({invoice, onChanged})`; `invoiceImportGrant(invoiceId: string, now: Date): FlowGrantSpec` in `api/purchasing.ts`.

Load the `frontend-design` skill first (memory note "Frontend design always").

- [ ] **Step 1: Write the failing tests.**

```ts
it('shows Import for a draft with a PDF')                  // not for a photo, a confirmed invoice or no file
it('starts the built-in flow with the invoice and the grant')
// body: inputs {invoice_id}, grant {rules: [{fn: "tool", tool: "invoice_confirm",
//        args: [{path: "/invoice_id", in: [id]}], max_calls: 1}], ask_starter_session: false, sessions: false}
it('shows the running run with its waiting questions and a link to it')
it('offers the assistant with the reason when the run ends for the assistant')  // outcome "assistant", reason no_text
it('names the other invoice when the run ends duplicate')
it('reloads the invoice when the run ends confirmed')
it('opens the live run that import_run_id names and starts none')
it('opens the holder when the run ends import_running')    // run_id: a link to that run; session_id: the assistant's session
it('a photo still shows only Import with the assistant')
```

`invoiceImportGrant` test: `expires_at` is 7 days after `now` (`flows/grants.py` `MAX_EXPIRY`).

- [ ] **Step 2: Run them and see them fail.** Run: `cd frontend && pnpm gen:api && pnpm exec vitest run src/components/inventory/purchasing/InvoiceFlowImport.test.tsx`. Expected: FAIL.

- [ ] **Step 3: Implement.** Before a start, read `invoice.import_run_id`: when `GET /workflow-runs/{import_run_id}` answers a run whose status is not `succeeded`, `failed` or `terminated`, open that run and start none. When a run ends `import_running`, open the holder from its result (`run_id` or `session_id`). The run's state is read on focus and on the realtime topic the run page follows (`lib/flows.ts`). The questions are answered where tasks are answered today (the run page, the station, the phone); this component only links to the run. The msw mocks add the built-in flow and a run that ends `confirmed`.

- [ ] **Step 4: Run the tests.** Same command, then `pnpm lint && pnpm typecheck`; add one e2e case to `e2e/purchasing.spec.ts` (mocked: press Import, answer the confirm task, see the invoice confirmed). Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(inventory): Import on the invoice page runs the invoice-import flow (#8774)"`

### Task 9: Docs and the deploy note

**Files:**

- Modify: `docs/features/inventory.md` (the import: the flow, its questions, its fallback, the tools), `docs/features/flows.md` (the built-in flows), `backend/CLAUDE.md` (intake `pdf_text`; `flows/builtin.py`; `inventory/invoice_import_flow.py`; `filament/fila_presets.py` and its `library` activity), `tools/go/core/README.md` (areas `invoice-files` and `invoice-proposals`), `README.md` ("Intake worker": the second check kind), `plugins/scadbuddy/skills/purchasing/SKILL.md` (the assistant may call `invoice_proposal` first for a PDF).

- [ ] **Step 1: Write the docs.** Name files and symbols, no counts, no line numbers. Say in `docs/features/inventory.md` that `variant_id` and `refill` are for #8778. Say in the README's "Intake worker" that an invoice read runs on the same worker as the customer file checks, which runs one activity at a time (`intake_worker/worker.py` `max_concurrent_activities`): an invoice read waits behind a file check, and a file check waits behind it (Ruling S4).

- [ ] **Step 2: Check them.** Run: `npx markdownlint-cli2@0.20.0 docs/features/inventory.md docs/features/flows.md` and `.github/scripts/lint-plugin.sh`. Expected: no error.

- [ ] **Step 3: Commit.** `git commit -m "docs: the invoice-import flow (#8774)"`

- [ ] **Step 4: The deploy, after the merge.** In eh-homelab/clusters, add `invoice-files` and `invoice-proposals` to `SCADBUDDY_CORE_AREAS` only after the pinned core image has them. Before that, check on prod that the `scadbuddy-intake` and `scadbuddy-intake-sandbox` Deployments run, and that `store_backend` is `s3`. Core reads `SCADBUDDY_TEMPORAL_TASK_QUEUE_CUSTOMER_FILES` (default `customer-files`) for the queue of the text read. On 2026-12-04 (read-only `kubectl -n bambuddy get deploy -o json`, env names matching `TASK_QUEUE`) only `scadbuddy-intake` set it, to `customer-files`, core's default, so the deploy changes nothing for it. If the intake worker's queue ever moves, set the same value on core's container.

---

## Rulings

- Ruling R1: The parse is Go (`internal/invoiceparse`), not the flow script or Python — new backend code is Go, and a pure parser is easy to test against golden text — cost if wrong: a port if a Python caller needs it.
- Ruling R2: The text layer is read by pypdfium2 in the intake sandbox child — PDFium is C++ that parses an outside file, and only the intake sandbox confines a parser in a pod with no database secret — cost if wrong: an import needs the intake pods; without them it falls back to the assistant.
- Ruling R3: The intake worker gets the file through a Go CRUD route that presigns a GET for the file's sha256, not a URL in the activity's input — no signed URL lands in Temporal history — cost if wrong: it works on `store_backend` `s3` only; a local store answers `store_not_s3` and falls back.
- Ruling R4: Core runs the text read through `libraryrun` (one attempt) on `customer-files`, id `invoice-text:<sha256>` — reuse of a tested runner; two proposals of one file share a run — cost if wrong: a crash needs a second press; and the intake worker runs one activity at a time, so an invoice read waits behind a customer file check and blocks one (Ruling S4).
- Ruling R5: The colour lookup is in the Go proposal, through Python's colour route — the table is a file of the API image — cost if wrong: no table makes every proposal 503.
- Ruling R6: The proposal writes nothing; the flow writes the draft with the existing tools — one write path, and the candidates read stored lines — cost if wrong: two line writes per import.
- Ruling R7 (replaced by C1): `fila_id` goes into the proposed spool type as `bambu_fila_id`; Go checks it and stores nothing; the presets are set after the confirm, beside the profile-fetch start — every confirm path (page, assistant, flow) gets presets, and the preset catalogue is Python's — cost if wrong: see C1.
- Ruling R8: Unarchived uncosted candidates are adopted with no question, oldest first, up to the quantity, and the confirm task lists them — such a spool (an AMS `rfid_auto` one) is this purchase in the usual case — cost if wrong: a spool of another, unimported invoice takes this cost until the person says no on the confirm task.
- Ruling R9: A costed or archived candidate is asked, one prompt per line with a switch per spool, and only while the line has room — the issue's rule, with the fewest taps — cost if wrong: more taps.
- Ruling R10: A $0 line follows #9301: it stays $0, and the flow asks its pack worth and, for a spool type, its type cost per kg, both defaulting from the list price — the owner's rule of 2026-12-01 replaces the issue's "keep out or price at list" — cost if wrong: none known.
- Ruling R11: A part line is a real K3 line: a SKU match takes its item; else one prompt (line kind, item kind, name). #7648's interim rule does not apply — #9006 K3 is merged — cost if wrong: none known.
- Ruling R12: The fallback ends the run `assistant` with its reason, and the page then offers "Import with the assistant"; a photo goes there directly — `agent_session()` cannot attach the file — cost if wrong: one more press.
- Ruling R13: An order-level discount, a coupon, a gift card or store credit is `unsupported` in this version — how to spread one over the lines is the owner's choice, not made yet — cost if wrong: such invoices still use the assistant.
- Ruling R14: Pressing Import starts the run with a grant for `invoice_confirm` on this invoice only, one call; the script calls it only after the confirm task's yes — one confirm, not a task and an approval — cost if wrong: the grant admits one confirm of one invoice.
- Ruling R15: The flow claims `import_run_id` with its run id through `invoice_import_claim`, which takes the id from the call; the assistant's route counts a live run — one import at a time, and a script cannot claim for another run — cost if wrong: one agent change to undo.
- Ruling R16: One registration for every built-in flow (`flows/builtin.py`) — the second built-in would copy the first — cost if wrong: a refactor of the order flow's registration, held by its own tests.
- Ruling R17: `variant_id` is `invoiceparse.VariantID`, answered on every line read (Go and Python models) and in the run's result with `refill` and the quantity — #8778 joins a tag's variant id to a line by it — cost if wrong: one more field on each line.
- Ruling R18: The parser is chosen by the text, not by the draft's supplier; a mismatch asks — a person may pick the wrong supplier at upload — cost if wrong: one prompt.
- Ruling R19: The parse checks each line and the totals, and answers `does_not_add_up` on a miss — a deterministic import never guesses — cost if wrong: an odd invoice uses the assistant.
- Ruling R20: The confirm task is one prompt: a text block, a table and one `confirm` field — the phone draws all three natively (`app/ScadBuddy/ContextViews.cs`, `TaskForm.cs`) — cost if wrong: none known.

## Rulings by the controller (2026-12-02)

These override the rulings above where they differ.

- Ruling C1 (replaces R7): No new Python code runs outside a Temporal activity (repo rule: new backend code in Go, Python only as activities). The presets step from `fila_id` runs as an activity on the `library` queue, with input `{invoice_id, new_type_ids, actor}`, started where the confirm already starts the profile fetch (`confirm_with_go`, `confirm_fetches.py`); the API code only starts it. Task 5's preset logic becomes that activity's body. — The preset catalogue stays Python's, and the rule holds. — Cost if wrong: one more activity to run and test.
- Ruling C2: Test fixtures are synthetic. The `testdata` texts keep only the layout of the owner's invoices. Every name, address, email, phone number, invoice and order number, tracking id, card digit and amount is a made-up value, and the made-up amounts still add up. The owner's PDFs and their raw text never enter the repo, a log, a PR or an issue. — The repo is public. — Cost if wrong: a fixture misses a layout detail; a real invoice then goes to the assistant (R12) until a fixture covers it.
- Ruling C3: Task 3 Step 1 (capture the text) is the controller's step, not the implementer's. The controller reads the files read-only and hands the implementer the synthetic texts of C2. — The implementer has no owner access, and C2 needs one careful pass. — Cost if wrong: none.
- Ruling C4: The blocker below is clear. On 2026-12-02, `kubectl -n bambuddy get deploy` listed `scadbuddy-intake` and `scadbuddy-intake-sandbox`, and prod's store is S3 (bucket `eh-scadbuddy-store`, #3818). — Cost if wrong: every import falls back to the assistant (R12).
- T5-1: The FilaPresets workflow id is fila-presets:<invoice_id>:<first 8 hex of sha256 over the sorted new_type_ids joined by ','>, with USE_EXISTING. An amend that adds Bambu types while an earlier run still runs gets its own run; the route and the operation notice pass the same set, so they still share one. Cost if wrong: one more workflow per amend.
- T3-1: `Header` gains `ShippingTax` (golden key `shipping_tax`) = tax − Σ line tax; the tax check is ShippingTax 0 when Shipping is 0, else 0 ≤ ShippingTax ≤ Shipping. Cost if wrong: a looser cent check on taxed shipping.
- T3-2: The parser answers `unsupported` before any sum for a summary row it does not know (Items Subtotal, Shipping, Grand total, Total exclude tax, Tax and Net payment are known), naming the row, and for a Net payment that differs from the Grand total. Cost if wrong: such an invoice is refused.
- T3-3: A line with no discount has Discount `0.00`, with the currency's places, not `0`. Cost if wrong: none.
- T3-4: The parser keys on the amounts' columns and patterns, not on a tax jurisdiction's name; Tax = Grand total − Total exclude tax, checked against the printed tax. Cost if wrong: none.
- T3-5: A line is a gift when a `Gift` label comes before it, or when its subtotal is 0 and its list price is above 0. Cost if wrong: none.
- T4-1: The proposal's `header` carries `shipping_tax` (Task 3's `Header.ShippingTax`) beside `shipping` and `tax`; Task 7 writes the invoice's `shipping` as shipping + shipping_tax, so the tax on shipping is spread with the shipping, and its `tax` as tax − shipping_tax (the final review's I1), so the tax on shipping is counted once and the header's tax is the sum of the lines' taxes. Cost if wrong: one field to drop, and Task 7's header write to change.
- T4-3: A confirmed invoice's 409 from the proposal route has the inventory's existing code `invoice_confirmed` (`internal/inventory/routes/problems.go` `Codes`), not `confirmed`; Tasks 6 and 7 match it. Cost if wrong: none.
- T6-1: A holder session the caller cannot see counts as live (`import_running`, holder named only as `session`, with no `session_id`), unless the store proves it ended; a takeover needs proof that the holder is gone. Task 7's `import_running` end then has both `run_id` and `session_id` null. Cost if wrong: an import started elsewhere waits on a stale browser claim until the person clears it from the invoice page.
- T6-2: The tool lists in `docs/features/inventory.md` and `agent/CLAUDE.md` are Task 9's, checked in the final review. Cost if wrong: none.
- T7-1: `flows/builtin.py` `ensure_builtin(definitions, flow, move_triggers=None, *, check=check_script)`: its third argument is a callable that moves the flow's triggers, not a `TriggerStore`, so the order flow's trigger moves stay in `orders/builtin_flow.py`; `check` and `BuiltinFlow.log` let the order module keep its own `check_script` and logger, which its unchanged tests patch and read. `orders/builtin_flow.py` re-exports `script_calls` and `unread_tool_calls`. Cost if wrong: a second built-in with triggers passes its own mover.
- T7-2: The setting `invoice_import_flow` (`SCADBUDDY_INVOICE_IMPORT_FLOW`, default true, environment only, as `orders_builtin_flow`) switches the registration; `tests/conftest.py` turns it off, so no test's flow list holds a flow it did not register. The inventory component registers it only with the switch on (Step 5, "only when flows run"). Cost if wrong: one more bootstrap setting.
- T7-3: The header write is its own `invoice_upsert` call, apart from the lines: a 202 on a combined call returns before the lines are written (`agent/src/tools/purchasing.ts` `invoice_upsert`). A refused header write is `duplicate` only when `invoice_list` of the supplier holds another invoice with the number (case folded): a tool's failure text names the status but not the code or `existing_invoice_id` (`agent/src/tools/call.ts` `ok`). Any other refused header write fails the run. Cost if wrong: one more read on a 409.
- T7-4: A refusal of the proposal tool ends `assistant` with its code as `reason` (`proposal_failed` when it names none; the tool's 404 with no code, before core serves `invoice-proposals`, carries the code `proposal_unserved`, the final review's M1); `proposal_pending` ends `assistant` after one proposal (the final review's M2: the tool call's own tries wait out a slow read; it was up to three proposals). A refused lines write (Step 6 or 9) ends `left_as_draft` with the refusal as `reason`. A supplier mismatch answered no ends `assistant` with `supplier_mismatch`, and a yes whose name `supplier_list` lacks with `supplier_not_found`. Cost if wrong: a reason text changes.
- T7-5: A $0 line's spool-type rule in the script: it proposes a `spool_type`, or it names an item and its SKU is a Bambu Lab filament's; the label weight is the proposed type's `label_weight_g`, else the SKU's grams. A costed question lists every costed or archived candidate (a lot or a unit too, shown by its own entity block), at most 20. Cost if wrong: a 422 on the confirm, which ends `left_as_draft` with its reason.
- T7-6 (review of Task 7): A line takes only stock of its own item or of no item; a line of several matches takes its stock and asks its costed question after the person's pick, and "New type" takes no matched item's stock. A worth is above 0 with at most the currency's places, and a cost per kg above 0. A spool type's cost per kg is asked once and sent for each $0 line of it (Go's key: the item, or the proposed code upper case and trimmed). A part line with no item kind that is not filament ends `assistant` with `no_item_kind`, before any question about the lines; the header and the proposed lines are written by then, as the candidates are read from stored lines. A confirm that fails with no HTTP status reads `invoice_get` and ends `confirmed` when it landed, else `left_as_draft`; it is never sent again. Cost if wrong: a run ends `assistant` or `left_as_draft` where a person could have answered.
- T8-1 (the run's outcome as data): a run's `result` is the text `result: <Python repr>`, cut at 4096 characters, so the page does not parse it. A run that ends with a value that encodes as JSON also keeps it as structured data on its record: `workflow_runs.result_value` (jsonb), capped at `flow_models.RESULT_VALUE_MAX` bytes of JSON, null when the value does not encode, is over the cap or holds a NUL character, which `jsonb` refuses (the final review's I3). `ProjectWorkflow` reads it from the harness's last `result: ` line with `ast.literal_eval`; the store caps it again and a Reset clears it. `GET /workflow-runs/{id}` returns it through `run`; the list `GET /workflow-runs` reads no `result_value` and answers it as null (the final review's M3). The page reads `result_value.outcome` and the holder fields, and links the run when it is null. Cost if wrong: one more column and field on the run record.
- T8-2 (grant expiry margin): the grant's `expires_at` is 7 days less one minute after the browser's clock, so a browser clock a little ahead of the API's does not get the grant refused. Cost: none.
- T8-3: for a PDF draft, "Import with the assistant" stays beside "Import" as the fallback. It is hidden while a flow run or a session holds the import. Cost: none.
- T8-4 (grant only to the built-in flow, from a security review of `cb4ae56c7`): flow names are unique per version only, so another author could register a newer `invoice-import` and receive the grant. The page starts the run only on a version whose `created_by` is the build's (`BuiltinFlow.author`), by that version's id; when the newest version is not the built-in's, "Import" is hidden and the page says why. The API refuses a run grant that names `invoice_confirm`, at a start and at an approval, for a version another author wrote (`api/flows.py` `BUILTIN_GRANT_TOOLS`). Cost if wrong: Import is hidden after a person edits the built-in flow, until the build registers it again.
- T4-2: Task 4 begins by merging `origin/main` into the branch (no rebase); the merge resolves `.github/scripts/select-go.sh` with both sides' vectors and keeps this branch's `bambu_fila_id` tests in `spool_types_test.go`, which main deleted with `linkPriceBook`. Cost if wrong: none.

## Rulings from the pre-flight scan (2026-12-02)

The scan read `origin/main` at `543297af6`. The controller accepted each proposed ruling as written. These override the rulings above where they differ.

- Ruling I1: Task 4 maps each Task 1 failure type and `temporal_timeout` to a reason of the same spelling by one explicit table, which the wire vectors hold; any other type is `unreadable`; the spellings are `not_a_pdf` and `invoice_files_unserved` everywhere, and `file_changed` is a reason (Tasks 1, 4) — the two tasks named the same failures differently and left some unmapped — cost if wrong: an unmapped failure shows as `unreadable`.
- Ruling I2: Task 4 adds `TestTheActivityBodiesMatchTheWireVectors` (Task 4) — Task 1 said Task 4 loads the wire vectors, and no Task 4 test did — cost if wrong: none.
- Ruling I3: Task 2 adds an exported `blobstore.Blobs.Ref(ctx, key) (Ref, bool, error)`, and Tasks 2 and 4 read the file's sha256 with it (Tasks 2, 4) — `store.InvoiceFileGet` answers no sha256, and the row read is unexported — cost if wrong: one more exported function in `blobstore`.
- Ruling I4: Task 2 answers the store's 404 `invoice_file_not_found`, not `no_file`, and Task 4's reason for no file uses the same spelling (Tasks 2, 4) — one spelling per code — cost if wrong: none.
- Ruling I5: Task 4's activity timeout is 90 s (the route waits 100 s), with a comment that names `_TOOL_TIMEOUT` (Task 4) — the flow's tool call times out at 120 s, before a 2-minute route could answer — cost if wrong: a slow read answers `temporal_timeout` sooner.
- Ruling I6: Task 5 adds `bambu_fila_id` to Python's `SpoolTypeCreate` in `filament/models.py` with Go's pattern, stores nothing from it, and tests the filament invoice read of such a draft; `inventory/purchasing_models.py` is not that file (Task 5) — `SpoolTypeCreate` forbids extra keys, and the filament contract's invoice read validates each proposed type with it — cost if wrong: one more model field.
- Ruling I7: A flow run is live in any status but `succeeded`, `failed` and `terminated`, with a test for `waiting` (Task 6) — the flow waits on its prompts, and a second press would take over a waiting run — cost if wrong: a stuck run blocks an import until it ends.
- Ruling I8: The flow ends `import_running` with the holder's `run_id` or `session_id`; the claim answers them; the page opens a live run that `import_run_id` names instead of a start, and opens the holder from the result (Tasks 6, 7, 8) — `startFlowRun` never answers 409 `import_running`, so the old test had no producer — cost if wrong: one more outcome value.
- Ruling I9: The grant's `expires_at` is 7 days after `now`, and its type is `FlowGrantSpec` (Task 8) — `flows/grants.py` `MAX_EXPIRY` refuses more than 7 days — cost if wrong: a run that waits more than 7 days cannot confirm.
- Ruling I10: `zero_cost_defaults` and the prompt follow Go's rule: only lines with `line_total` 0 and an item or proposal, and a type cost only for a spool-type line; tests for a $0 part line and a $0 line with no item (Task 7) — Go answers 422 for any other entry — cost if wrong: none.
- Ruling I11: The script waits on `inventory_operation_get` after a 202 write or confirm, with a test (Task 7) — an inventory write can answer 202 still running, and a read after it reads old lines — cost if wrong: one more tool call per write.
- Ruling I12: A colour given in the body takes its material and subtype from the description's product words and has no `bambu_fila_id`, with a test (Task 4) — such a colour has no `fila_type` or `fila_id` — cost if wrong: a type made from an odd description needs an edit.
- Ruling S1: `kind` is optional and defaults to `model`, with a test of an old four-key request (Task 1) — a worker and a sandbox of different versions meet during a roll — cost if wrong: none.
- Ruling S2: The child writes the text verdict with `ensure_ascii=False`; `runner.py` and `sandbox.py` both read a `pdf_text` verdict with `MAX_TEXT_VERDICT_BYTES`; the launcher in `confine.py` passes `kind` (Task 1) — escaped non-ASCII can grow the verdict six times, and both readers and the launcher are in the path — cost if wrong: none.
- Ruling S3: A `CrudUnavailableError` whose failure is `route_missing` is `invoice_files_unserved`, and the read passes a short `budget` (Task 1) — the CRUD client retries such a 404 for its whole budget and then raises that error, not a refusal — cost if wrong: none.
- Ruling S4: The intake worker's one activity slot is shared, and the README and R4 say so (Tasks 9, R4) — the worker runs `max_concurrent_activities=1` on `customer-files` — cost if wrong: an invoice read waits behind a file check.
- Ruling S5: `invoice-files` (Task 2) and `invoice-proposals` (Task 4) go into `main.go` `sealed` (Tasks 2, 4) — `blobstore` opens the store's S3 settings with the KEK — cost if wrong: none.
- Ruling S6: The auth vectors are `backend/tests/fixtures/auth-vectors.json`, and Task 2 adds an `intake` entry to `main.go` `callerPackages` (Task 2) — the path was wrong, and core has no `intake` caller — cost if wrong: none.
- Ruling S7: Task 4 runs `./internal/invoiceproposal/` with no `-run`, and `-run VariantID` for `internal/inventory` (Task 4) — the old filter skipped most of the new tests — cost if wrong: none.
- Ruling S8: Task 4 names `InventoryInvoiceLine`, regenerates the purchasing goldens with `TestTheAnswersMatchTheirGoldenFiles -update`, and runs `tests/inventory/test_go_answers.py` (Task 4) — `test_inventory_purchasing.py` does not exist, and `variant_id` changes Go's golden answers — cost if wrong: none.
- Ruling S9: `material_name` is the first word of `fila_type` and `subtype_name` the rest, none for `Basic`, with a test (Task 4) — `fila_type` is a label such as `PLA Silk` — cost if wrong: a type's material needs an edit.
- Ruling S10: Task 6 tests in `agent/test/invoiceImportRoute.test.ts`, names `agent/src/temporal/flowRuns.ts`, and reads `ctx.flowTurn.run_id` (Task 6) — the named paths were wrong — cost if wrong: none.
- Ruling S11: Task 7 consumes `supplier_list`; Task 1 adds `test-fixtures/inventory/invoice-text-wire.json` to `.github/scripts/select-go.sh` and a case to `select-go.test.sh` (Tasks 1, 7) — step 4 calls `supplier_list`, and a change to the vectors alone would skip the `go` job — cost if wrong: none.
- Ruling G1: Task 5's preset step is the `library` activity `invoice_fila_presets`, input `{invoice_id, new_type_ids, actor}`, in a one-activity workflow with id `fila-presets:<invoice_id>`; `confirm_with_go` and `after_operation` only start it, after `start_profile_fetches`; tests call the activity body (Task 5) — Ruling C1: no new Python outside an activity — cost if wrong: one more activity to run and test.
- Ruling G2: Task 3's real invoice ids, invoice and order numbers and amounts are gone from the plan; Steps 1 to 3 take the controller's synthetic texts and goldens, and Task 4's and Task 7's examples use made-up amounts (Tasks 3, 4, 7) — Ruling C2, and the plan is in a public repo — cost if wrong: none.
- Ruling G3: Task 3 Step 1 is the controller's, done before dispatch; the first blocker is gone, and C4 clears the second (Task 3, Blockers) — Ruling C3 — cost if wrong: none.
- Ruling G4: The built-in flow's registration (`flows/builtin.py`) and its script (`inventory/invoice_import_flow.py`) are new Python outside an activity, and are accepted (Task 7) — flow definitions exist only in Python (`flows/definitions.py`) — cost if wrong: a port when flows can be defined outside Python.
- Ruling D1: `_by_filament_id` becomes the public `by_filament_id`, and `presets_for` calls it over the image catalogue (`slicing/catalogue.py`), with no Bambuddy read (Task 5) — the plan copied its rule — cost if wrong: none.
- Ruling D2: The proposed type carries `properties: {"colour_code": "<code>"}`, `CreateSpoolType` must write it, and a Task 4 test checks it (Task 4) — the candidates match an item's `colour_code` property, so the next import of the colour would not find the type — cost if wrong: none.
- Ruling D3: `TestABambuFilaIDIsTakenAndNotStored` asserts that the stored type equals one made from the same body without `bambu_fila_id` (Task 5) — "no column changes" named no assertion — cost if wrong: none.
- Ruling D4: A refused confirm ends `left_as_draft` with the refusal as `reason`, with a test (Task 7) — the grant admits one call, so the script cannot retry — cost if wrong: the person confirms the draft by hand.
- Ruling W1: Task 4 writes its own small colour lookup (`invoiceproposal/colours.go`) over the colour route (Task 4) — core calls the route with `fila_id` and `rgba` inside the unexported `withColourCode`, and has no reusable client — cost if wrong: two small callers of one route.
- Ruling W2: Task 2 presigns with `Blobs.PresignGet` and reads the row with `Blobs.Ref` (Ruling I3) (Task 2) — `PresignGet` exists and answers no `Ref` — cost if wrong: none.
- Ruling W3: Task 5 takes `Sequence[ExportTarget]` (`profile_fetch/wire.py`) (Task 5) — `_targets` answers `ExportTarget`, and no `PresetTarget` exists — cost if wrong: none.
- Ruling W4: The intake worker's CRUD area is Python's, so Task 2 adds caller `intake` to core; covered by S6 (Task 2) — core has no `intake` caller — cost if wrong: none.
- Ruling W5: The import route reads and patches the invoice through the filament contract; covered by I6 (Task 5) — that read validates each proposed type with `SpoolTypeCreate` — cost if wrong: none.

## Rulings from the final review's fix wave (2026-12-04)

These override the rulings above where they differ.

- T10-1: The flow claims the import (`invoice_import_claim`) before it reads the proposal — so `import_run_id` names the run whatever its end, and the invoice page explains an `assistant` end after a reload (the final review's M4) — cost if wrong: a run whose file cannot be read holds the claim while the read runs; the ended run holds nothing.
- T10-2 (replaces S5): `invoice-files`, `invoice-proposals` and `workspace` are not in `main.go` `sealed`: `sealed` lists only the areas of `newRouter`'s default case, and an area with a case of its own checks the KEK in its case (`TestASealedAreaNeedsTheKEKAndTheOthersDoNot`). The `invoice-files` and `invoice-proposals` entries were never read; the `workspace` entry was read only for `workspace:read`, which needs no KEK (`internal/workspace` package comment), so that area now starts without one — cost if wrong: none.
- T10-3 (adds to T5-1): `FilaPresets` starts with `ALLOW_DUPLICATE_FAILED_ONLY` beside `USE_EXISTING`, and a start refused as already started is logged at debug — a run that failed (a lost fill) can run again; a run that ended well is not run again — cost if wrong: one more run after a failure.
- T10-4: `set_presets_if_none` answers true when the type's rows already equal the wanted set (printer model, nozzle, slicer filament and its name), and the activity reads the targets and the catalogue once, before the loop and outside its per-type `try` — a run that lost its answer after the write fills the type on its retry, a late run never refills presets a person cleared to a different set, and a failed read is the activity's retry; no slicer profiles in the image is the non-retryable `no_slicer_profiles` — cost if wrong: a type whose presets were cleared and set again to the same set is left as it is.
- T10-5: Every prompt but the colour question is `people_only=True` (the confirm, the money and the stock questions) — those move money or adopt stock; a colour name moves neither — cost if wrong: an assistant that `flow_answerers` admits cannot answer them.
- T10-6: `PROPOSAL_TRIES` is 1. A read still running (`proposal_pending`) ends `assistant` after one proposal call, which waits at most a read tool's attempts times `_TOOL_TIMEOUT` (`backend/scadbuddy/workflows/flow_tools.py` `_call_tool`) — the tool call's own tries already wait out a slow read — cost if wrong: a very slow read goes to the assistant.
- T10-7: The tool's 404 with no code (core does not serve `invoice-proposals`) carries the code `proposal_unserved` (`agent/src/tools/purchasing.ts` `proposalOk`), and the page says "the import is not set up on this server" — `proposal_failed` named no cause — cost if wrong: none.
- T10-8: `blobstore` names why it presigns no URL with `ErrNotS3`, `ErrS3Incomplete` and `ErrOtherBackend`, each wrapping `ErrNotConfigured`, and `invoice-files` answers each cause's own `store_not_s3` detail — a caller that tests `ErrNotConfigured` is unchanged — cost if wrong: none.
- T10-9: `typeCode` folds accents to ASCII (NFD, then drops the combining marks) before it keeps `[A-Z0-9]` — an accented product word kept a dropped letter — cost if wrong: `golang.org/x/text` is a direct requirement of core.
- T10-10: A local check whose child cannot start (an `OSError` from the spawn) is `CheckCrashedError`, as the sandbox's spawn failure is, so both paths end `unreadable` — cost if wrong: a passing local start failure is not tried again.

## Blockers to check before the build

- Clear (Ruling C4): the intake Deployments run on prod, and `store_backend` is `s3` (Task 9 Step 4). Without them the flow always falls back to the assistant.
