# Invoice Import Flow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person presses "Import" on a Bambu Lab invoice draft, and a built-in flow fills the draft from the PDF's text layer, asks only where a choice exists, and confirms it after one task that the phone can answer (#8774). The agent session stays as the fallback for a file that no parser reads.

**Architecture:** The intake worker's sandbox reads the PDF's text layer (pypdfium2, in a confined child, in a pod with no database secret). scadbuddy-core gets the text through a one-attempt Temporal run, parses it with a Go supplier parser, looks up each Bambu colour code, and answers a proposal that writes nothing. A built-in flow (`invoice-import`, registered at start as `order-fulfilment` is) writes the draft with the existing invoice tools, reads the candidates, asks its questions with `prompt()`, shows one confirm task, and confirms under a run grant that the person's press approved. After the confirm, the API sets each new Bambu type's slicer presets from the `fila_id` that the proposal carried.

**Tech Stack:** Go (`tools/go/core`), Python 3.12 (intake worker activity, the API's post-confirm step, the built-in flow's registration), Monty (the flow script), TypeScript (agent tools, frontend), React.

**Spec:** issue eh-homelab/ScadBuddy#8774 and its comment of 2026-11-29; #8778 (the consumer of the per-line variant id); #9006 K3 (purchasing in Go), plan `docs/superpowers/plans/2026-11-29-inventory-k3-purchasing-go.md`; the $0 line rule of #9301 (`tools/go/core/internal/inventory/store/zero_cost.go`); `docs/features/flows.md` "Questions to a person".

## What exists on main (read at `543297af6`, 2026-12-02)

- **The import today.** `frontend/src/components/inventory/purchasing/InvoiceImport.tsx` ("Import with the assistant") calls the agent's `POST /api/v1/ai/filament/invoice-import` (`agent/src/routes/invoiceImport.ts`). It starts a session, claims the invoice's `import_run_id` with the conditional PATCH (`if_import_run_id`), and sends `agent/src/filament/invoiceImportPrompt.ts` with the file attached.
- **Purchasing is Go.** Invoices, lines, candidates and the confirm are `tools/go/core/internal/inventory` (`store/confirm.go`, `store/candidates.go`, `store/spool_types.go`, `wire/invoices.go`). Python's `api/filament_purchasing.py` and `api/inventory_purchasing.py` forward to them. The file stays a blob of the API (`keep_invoice_file`); Go records its key (`InvoiceSetFile`).
- **A proposed spool type** is decoded by `store/spool_types.go` `CreateSpoolType` with `DisallowUnknownFields`. It has no field for a Bambu `fila_id`, so a new type gets no presets.
- **The confirm's follow-up.** `api/filament_purchasing.py` `confirm_with_go` starts a profile fetch for each of the confirm's `new_type_ids`; `inventory/confirm_fetches.py` does the same for a confirm that answered 202.
- **$0 lines** (#9301, the owner's rule of 2026-12-01). The line and its stock stay $0. The confirm needs, per $0 line, `offer_value_minor` and, for a spool type, `type_cost_per_kg`; else 409 `zero_cost_line_needs_value`.
- **Lines of any kind** (#9006 K3). A line has `kind` (`stock`, `expense`, `asset`) and a `proposed_item` of any item kind (`ams_part`, `hotend`, `spool_part`, `filament`, …). So #7648's interim rule (cut the header down to the filament lines) no longer applies.
- **Colour codes.** `backend/scadbuddy/filament/colour_codes.py` reads Bambu Studio's `filaments_color_codes.json` from the API image. `GET /api/v1/filament/bambu-colour-codes?code=` answers `{code, name, rgba[], fila_type, fila_id}`, 404 for an unknown code. Core already calls this route: `tools/go/core/internal/tagreads/draft.go`.
- **Presets from a `filament_id`.** `backend/scadbuddy/bambuddy/resolver.py` `_by_filament_id` finds the image preset of a `filament_id` for a printer. `filament/profile_fetch.py` `ProfileFetches._targets` lists the printer models and nozzles that a type needs presets for. `PUT /filament/types/{id}/presets` writes them (`filament/types.py` `set_presets`).
- **Flows.** A run is `ProjectWorkflow`; `tool(name, args)` calls an agent tool; `prompt(title, schema, context=...)` opens a task. Write-tier tools run; an outward call parks unless the run's grant admits it. A person who starts a run from the browser may send a grant, which is approved at once (`api/flows.py` `start_flow_run`). The one built-in flow is `orders/builtin_flow.py` (`ensure_builtin_flow`); its script is tested in Monty (`backend/tests/flows/test_builtin_flow_sandbox.py`).
- **Task screens.** The web's `TaskPanel` and the phone's `app/ScadBuddy/TaskForm.cs` and `ContextViews.cs` draw `text`, `table` and `entity` blocks, enum choices, switches, numbers and the `confirm` widget.
- **PDF text.** `pypdfium2` is a backend dependency (labels as PNG). No Go module in `tools/go` reads PDF. The intake worker (`backend/scadbuddy/intake_worker/`) holds no database secret, parses each file in a confined child inside the `scadbuddy-intake-sandbox` pod, and polls the Temporal queue `customer-files`.
- **Core's Temporal runs.** `tools/go/core/internal/libraryrun` runs one activity by name, one attempt, on a queue that its `TemporalStarter` names, and joins an open run of the same id.

## Global Constraints

- Only the CRUD service (the API) and `tools/go/core` hold SQL. No new database client, no cross grant (root `CLAUDE.md`, "Database access (#5295)").
- Never parse an outside file in a pod that holds a database secret. PDFium runs only in the intake sandbox child.
- New backend code is Go. Python only as Temporal activities, or as a change to an existing Python path that must stay there (Rulings).
- A file moves as a blob and a pointer. No PDF bytes in JSON, in a prompt or in a Temporal payload (`lint-base64-images.sh`).
- A change of a route that has a Python and a Go copy changes both.
- Money is a decimal string with up to four places. Never a float in Go, Python or the script.
- A flow script runs in Monty, not CPython. Every script function that a test runs, runs in `pydantic_monty`.
- No change to `ProjectWorkflow`, so no workflow patch and no new replay history.
- `SCADBUDDY_CORE_AREAS` names a new area only after the pinned core image has it (memory note "Core area after its image").
- Docs and comments: no counts of things that change, no line numbers, no "currently" without a date (root `CLAUDE.md`, "Writing docs and comments").
- Conventional-commit titles; the PR body says `Fixes #8774`.

## Review Focus

1. **A PDF with no text layer** (a scan saved as PDF). Expected: the proposal answers `unread` with `no_text`, the flow ends `assistant`, and the page offers "Import with the assistant". Tests: Task 1 `test_a_pdf_with_no_text_is_no_text`, Task 7 `test_an_unread_proposal_ends_for_the_assistant`.
2. **A number that the supplier has already** (the same PDF imported into a second draft). Expected: the header write is 409 `invoice_exists`; the flow ends `duplicate` with `existing_invoice_id` and writes no line. Test: Task 7 `test_a_known_number_ends_duplicate_and_writes_no_line`.
3. **Two imports of one invoice at once** (a second press, or the assistant's session while the flow runs). Expected: the second claim is refused `import_running` and names the live run or session. Tests: Task 6 `claim refuses while another run is live`, `the import route counts a live flow run`.
4. **A PDF that crashes PDFium or is too large** (many pages, much text). Expected: one failed attempt, `unreadable`, never a retry loop and never a crash of the worker. Tests: Task 1 `test_too_many_pages_is_refused`, `test_a_child_crash_is_unreadable_once`.
5. **A line with fewer free spools than candidates** (quantity 1, one uncosted and one costed candidate). Expected: the uncosted one is adopted, the costed one is not asked, and no line adopts more than its quantity. Test: Task 7 `test_adoption_never_passes_the_quantity`.

---

## File map

| Area | File | Change |
|---|---|---|
| Python, intake | `backend/scadbuddy/intake_worker/pdf_text.py` | Create: the text layer of a PDF, with caps |
| Python, intake | `backend/scadbuddy/intake_worker/invoice_wire.py` | Create: the activity's name and bodies |
| Python, intake | `child.py`, `runner.py`, `sandbox.py`, `activities.py`, `worker.py` | Modify: a `kind` per check; the activity `invoice_text_read` |
| Go, core | `tools/go/core/internal/invoicefiles/` | Create: CRUD area `invoice-files` (caller `intake`) |
| Go, core | `tools/go/core/internal/invoiceparse/` | Create: the parser registry, the Bambu Lab parser, `VariantID`, testdata |
| Go, core | `tools/go/core/internal/invoiceproposal/` | Create: route `POST /api/v1/inventory/invoices/{invoice_id}/proposal` (area `invoice-proposals`) |
| Go, core | `internal/inventory/store/spool_types.go`, `wire/invoices.go`, `store/invoice_lines.go` | Modify: `bambu_fila_id`; `variant_id` on a line |
| Go, core | `tools/go/core/main.go`, `README.md` | Modify: the two areas |
| Shared | `test-fixtures/inventory/invoice-text-wire.json` | Create: the activity's bodies, read by Go and Python tests |
| Python, API | `backend/scadbuddy/filament/fila_presets.py` | Create: presets from a `fila_id` |
| Python, API | `api/filament_purchasing.py`, `inventory/confirm_fetches.py`, `inventory/purchasing_models.py` | Modify: call it after a confirm; `variant_id`, `bambu_fila_id` in the models |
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
- Modify: `backend/scadbuddy/intake_worker/child.py`, `runner.py`, `sandbox.py`, `activities.py`, `worker.py`
- Create: `test-fixtures/inventory/invoice-text-wire.json`
- Test: `backend/tests/intake_worker/test_pdf_text.py`, `test_invoice_text_activity.py`

**Interfaces:**
- Produces: activity `invoice_text_read` on `customer-files`. Input `InvoiceTextAsk {invoice_id: str, sha256: str}`. Result `InvoiceText {pages: list[str]}`. Failure: a non-retryable `ApplicationError` whose `type` is one of `not_a_pdf`, `encrypted`, `no_text`, `too_many_pages`, `too_much_text`, `unreadable`, `file_changed`, `store_not_s3`, `invoice_files_unserved`.
- Consumes: Task 2's `POST /api/v1/internal/crud/intake/invoice-files/{invoice_id}/read`, body `{sha256}`, answer `InvoiceFileRead {url, size, sha256, media_type}`.

- [ ] **Step 1: Write the failing tests.** Make the test PDFs with ReportLab in the test (a backend dependency): one page of text, a page with an image only, a document with more pages than the cap, an encrypted one.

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

async def test_a_404_with_no_area_is_invoice_files_unserved() -> None: ...
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd backend && uv run --frozen pytest tests/intake_worker/test_pdf_text.py tests/intake_worker/test_invoice_text_activity.py -v`. Expected: FAIL, `ModuleNotFoundError: scadbuddy.intake_worker.pdf_text`.

- [ ] **Step 3: Implement `extract(path: Path) -> list[str]` in `pdf_text.py`.** Check the magic `%PDF-` first. Open with `pypdfium2.PdfDocument`; a password error is `encrypted`. Refuse more than `MAX_PDF_PAGES = 50`. Take each page's `get_textpage().get_text_bounded()`, normalise `\r\n` to `\n`, strip. Stop at `MAX_TEXT_BYTES = 512 * 1024` UTF-8 bytes (`too_much_text`). All pages empty is `no_text`. Import `pypdfium2` inside `extract`, so the child imports it under its address-space cap.

- [ ] **Step 4: A `kind` per check.** `child.py` takes a third argument, `model` (the default, today's `check`) or `pdf_text`. For `pdf_text` it writes `{"outcome": "text", "pages": [...]}` or `{"outcome": "refused", "reason": …}` and no preview. `runner.py` `parse_request` takes `kind` in the request JSON (`model` or `pdf_text`, nothing else) and `parse_verdict` takes the text verdict, with its own cap `MAX_TEXT_VERDICT_BYTES` (the text cap plus room for the JSON). The sandbox passes `kind` to the child. Update the runner's docstring (the RPC section) for `kind`.

- [ ] **Step 5: The activity.** `invoice_wire.py` holds `INVOICE_TEXT_ACTIVITY = "invoice_text_read"`, `INVOICE_FILES_AREA = "invoice-files"`, and the models `InvoiceTextAsk`, `InvoiceFileRead`, `InvoiceText` (`extra="forbid"`). `IntakeActivities.invoice_text` asks for the read, then downloads the file and counts and hashes its bytes as `_download` does (a different sha256 is `file_changed`), runs `run_check(..., kind="pdf_text")`, and maps a refusal to its `ApplicationError` type. It heartbeats as `check` does. `worker.py` registers it. Do not add `invoice-files` to `INTAKE_AREAS`: the worker must start against a core that lacks the area. A 404 with no CRUD answer header is `invoice_files_unserved`.

- [ ] **Step 6: The wire vectors.** Write `test-fixtures/inventory/invoice-text-wire.json`: one ask, one file read, one text result and one failure per type. A Python test loads each body into its model; Task 2 and Task 4 load the same file in Go.

- [ ] **Step 7: Run the tests.** Same command as Step 2. Expected: PASS. Then `uv run --frozen ruff check . && uv run --frozen mypy`.

- [ ] **Step 8: Commit.** `git commit -m "feat(intake): read an invoice PDF's text layer in the sandbox (#8774)"`

### Task 2: Core gives the intake worker the invoice file (Go CRUD area `invoice-files`)

**Files:**
- Create: `tools/go/core/internal/invoicefiles/invoicefiles.go`, `invoicefiles_test.go`
- Modify: `tools/go/core/main.go`, the CRUD guard's caller list (`internal/crud`, `internal/auth`) for caller `intake`, `tools/go/core/README.md`

**Interfaces:**
- Consumes: `internal/blobstore` (the row of a key, the S3 presign), `store.InvoiceFileGet`.
- Produces: `POST /api/v1/internal/crud/intake/invoice-files/{invoice_id}/read`, body `{sha256}`, answer `InvoiceFileRead` as in the wire vectors. Refusals: 404 `invoice_not_found`, 404 `no_file`, 409 `file_changed` (the invoice's file is not that sha256), 503 `store_not_s3`.

- [ ] **Step 1: Write the failing tests** (`invoicefiles_test.go`, over `internal/testdb`):

```go
func TestAReadPresignsTheInvoicesFile(t *testing.T)        // 200, url on the bucket, size and sha256 of the row, a 5-minute expiry
func TestAnotherSha256IsFileChanged(t *testing.T)          // 409 file_changed
func TestANonS3StoreIsStoreNotS3(t *testing.T)             // 503 store_not_s3
func TestOnlyTheIntakeCallerReadsIt(t *testing.T)          // a person, the agent: 403
func TestTheAnswerMatchesTheWireVectors(t *testing.T)      // test-fixtures/inventory/invoice-text-wire.json
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd tools/go/core && go test ./internal/invoicefiles/ -run . -v`. Expected: FAIL, the package has no `Routes`.

- [ ] **Step 3: Implement `Routes(pool, blobs) []crud.Route` in `invoicefiles.go`.** Read the invoice's file key with `store.InvoiceFileGet`, compare its sha256, then presign a GET of the key for 5 minutes (the presign that `blobstore.OpenKey` uses; add an exported `PresignKey(ctx, key, ttl) (url string, ref Ref, err error)` there if none exists). Never log the URL. Register the area `invoice-files` for caller `intake` only when `SCADBUDDY_CORE_AREAS` names `invoice-files`, as `pendingtasks` is a core-only area of the agent. Add caller `intake` to core's CRUD guard and to `tests/fixtures/auth-vectors.json` if the guard does not know it.

- [ ] **Step 4: Run the tests.** Same command. Expected: PASS. Then `gofmt -l . && go vet ./...`.

- [ ] **Step 5: Commit.** `git commit -m "feat(core): the intake worker reads an invoice's file by a presigned GET (#8774)"`

### Task 3: The Bambu Lab parser (Go `internal/invoiceparse`)

**Files:**
- Create: `tools/go/core/internal/invoiceparse/parse.go`, `bambulab.go`, `variant.go`, `parse_test.go`, `bambulab_test.go`, `variant_test.go`
- Create: `tools/go/core/internal/invoiceparse/testdata/bambulab-2026-11-20.txt`, `bambulab-2026-11-20.golden.json`, `bambulab-2026-09-21.txt`, `bambulab-2026-09-21.golden.json`, `bambulab-order-discount.txt`, `bambulab-store-credit.txt`

**Interfaces:**
- Produces:

```go
type Header struct {
    Number, InvoiceDate, Currency string        // date YYYY-MM-DD
    Subtotal, Shipping, Tax, Total   string      // decimal strings, as printed
}
type Line struct {
    Position                 int
    SKU, Description         string
    Quantity                 int
    ListPrice, Discount      string              // per line, as printed; Discount "0" when none
    LineSubtotal, LineTax    string
    ColourCode               *string             // the five digits in "(13205)"
    Gift                     bool                // LineSubtotal 0 and ListPrice above 0
}
type Parsed struct { Parser, SupplierName string; Header Header; Lines []Line }
type Unread struct { Reason, Detail string }     // Reason: no_parser, does_not_add_up, unsupported
func (u *Unread) Error() string
func Parse(pages []string) (Parsed, error)       // an *Unread for a text it does not read
func VariantID(sku string) (variant string, refill bool, ok bool)
```

- [ ] **Step 1: Capture the text.** Run Task 1's `extract` once, locally, on the owner's two PDFs: invoice `f7838a14-9b50-4548-9aac-ee37b15d06f0` (BBLUS2618KF226B18) and `af787525-9940-4890-83c0-04ca89c64ce8` (BBLUS2674ZV68PY68). Get each file with `GET /api/v1/inventory/invoices/{id}/file` as the owner. Keep the PDFs outside the repo. Do the same for `04890add-9d5f-49c8-8007-8822968b063e` (an order discount) and `1defc00b-60fd-424e-8b1e-fe420a90c67f` (store credit).

- [ ] **Step 2: Redact and commit the text as testdata.** Replace the person's name, every address, email, phone, payment-card digits, and the order and invoice numbers with marked placeholders (`REDACTED NAME`, `REDACTED ADDRESS`, `BBLUS0000FIXTURE1`, `us000000000000000001`). Keep SKUs, descriptions, quantities, money and dates as printed. Keep the text's line breaks and order. Read the file once more for anything personal before the commit.

- [ ] **Step 3: Write the goldens from the confirmed invoices.** These invoices reconcile to 0.00, so their stored lines are the parse's expected answer. List the lines in the order the text prints them.

`bambulab-2026-11-20.golden.json`: header `{number: "BBLUS0000FIXTURE1", invoice_date: "2026-11-20", currency: "USD", subtotal: "147.44", shipping: "0.00", tax: "9.55", total: "156.99"}`, parser `bambulab`, supplier `Bambu Lab`, and these lines (SKU, colour code, quantity, list price, discount, line subtotal, line tax):

| SKU | Code | Qty | List | Discount | Subtotal | Tax |
|---|---|---|---|---|---|---|
| A02-B2-1.75-1000-SPL | 13600 | 1 | 24.99 | 8.75 | 16.24 | 1.05 |
| A02-D2-1.75-1000-SPL | 13100 | 1 | 24.99 | 8.75 | 16.24 | 1.05 |
| A00-W1-1.75-1000-SPLFREE | 10100 | 2 | 14.99 | 10.49 | 19.49 | 1.27 |
| A06-R0-1.75-1000-SPL | 13205 | 1 | 18.99 | 6.65 | 12.34 | 0.80 |
| A06-G0-1.75-1000-SPL | 13506 | 1 | 18.99 | 6.65 | 12.34 | 0.80 |
| A06-Y1-1.75-1000-SPLFREE | 13405 | 1 | 15.99 | 5.60 | 10.39 | 0.67 |
| A00-Y4-1.75-1000-SPLFREE | 10401 | 1 | 14.99 | 5.25 | 9.74 | 0.63 |
| A06-R1-1.75-1000-SPL | 13206 | 1 | 18.99 | 6.65 | 12.34 | 0.80 |
| A06-B1-1.75-1000-SPL | 13604 | 1 | 18.99 | 6.65 | 12.34 | 0.80 |
| A00-B1-1.75-1000-SPLFREE | 10602 | 1 | 14.99 | 5.25 | 9.74 | 0.63 |
| A02-G2-1.75-1000-SPL | 13500 | 1 | 24.99 | 8.75 | 16.24 | 1.05 |
| G03-G01-1.75-1000-SPL | 35501 | 1 | 16.99 | (as printed) | 0.00 | 0.00 (gift) |

`bambulab-2026-09-21.golden.json`: header `{invoice_date: "2026-09-21", subtotal: "475.80", shipping: "0.00", tax: "30.91", total: "506.71"}` and:

| SKU | Code | Qty | List | Subtotal | Tax |
|---|---|---|---|---|---|
| A05-M8-1.75-1000-SPL | 13912 | 2 | 24.99 | 49.98 | 3.25 |
| A05-T5-1.75-1000-SPL | 13905 | 1 | 24.99 | 24.99 | 1.62 |
| A05-M4-1.75-1000-SPL | 13909 | 1 | 24.99 | 24.99 | 1.62 |
| A05-M1-1.75-1000-SPL | 13906 | 1 | 24.99 | 24.99 | 1.62 |
| A05-T7-1.75-1000-SPL | 13913 | 1 | 24.99 | 24.99 | 1.62 |
| A05-T9-1.75-1000-SPL | 13916 | 1 | 24.99 | 24.99 | 1.62 |
| A05-T1-1.75-1000-SPL | 13901 | 1 | 24.99 | 24.99 | 1.62 |
| FAT003 | – | 2 | 9.99 | 19.98 | 1.30 |
| RSP001 | – | 4 | 11.99 | 47.96 | 3.12 |
| FAT008 | – | 2 | 3.99 | 7.98 | 0.52 |
| FAT005 | – | 1 | 9.99 | 9.99 | 0.65 |
| FAH063 | – | 1 | 49.99 | 49.99 | 3.25 |
| FAH054 | – | 2 | 69.99 | 139.98 | 9.10 |

A value the text prints in another form (a "$" sign, a thousands comma) is the golden's value after the parse, not the text's.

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

- [ ] **Step 6: Implement.** `Parse` tries each registered parser by its signature (a parser's `Reads(pages) bool`), and answers `no_parser` when none reads the text. `bambulab.go` reads the header, then each item block of the text as it is laid out in the testdata (write the patterns against the captured text, not a guess). A filament SKU matches `^([A-Z][0-9]{2}-[A-Z0-9]{2,3})-([0-9]\.[0-9]{2})-([0-9]+)-(SPL|SPLFREE)$`; `VariantID` is that pattern's first group and `SPLFREE`. Money goes through `internal/inventory/money` (no float). The checks, in order, each an `*Unread{Reason: "does_not_add_up"}` naming the line or the total: quantity × list − discount = subtotal for each line; the lines' subtotals add up to the subtotal; the lines' taxes add up to the tax; subtotal + shipping + tax = total. An order-level discount, a coupon, a gift card or store credit is `unsupported` (Ruling R13).

- [ ] **Step 7: Run the tests.** Same command. Expected: PASS.

- [ ] **Step 8: Commit.** `git commit -m "feat(core): parse a Bambu Lab invoice's text into lines (#8774)"`

### Task 4: The proposal route (Go `internal/invoiceproposal`) and `variant_id` on a line

**Files:**
- Create: `tools/go/core/internal/invoiceproposal/proposal.go`, `spooltype.go`, `proposal_test.go`, `spooltype_test.go`
- Modify: `tools/go/core/main.go`; `internal/inventory/wire/invoices.go` (`InvoiceLine.VariantID`), the line read in `internal/inventory/store/invoice_lines.go`; `backend/scadbuddy/inventory/purchasing_models.py` (`variant_id`); `tools/go/core/README.md`

**Interfaces:**
- Consumes: Task 3's `invoiceparse.Parse`, `VariantID`; Task 1's activity through `libraryrun.TemporalStarter{Queue: <core's workflow queue>, LibraryQueue: <customer-files>}`; Python's `GET /api/v1/filament/bambu-colour-codes?code=` through the client `tagreads/draft.go` uses.
- Produces: `POST /api/v1/inventory/invoices/{invoice_id}/proposal`, body `{colours?: {"<code>": {name, rgba}}}`. It writes nothing and takes no `Idempotency-Key`. Answer 200:

```json
{
  "outcome": "read",
  "reason": null, "detail": null,
  "parser": "bambulab", "supplier_name": "Bambu Lab",
  "header": {"number": "…", "invoice_date": "…", "currency": "USD", "subtotal": "…", "shipping": "…", "tax": "…", "total": "…"},
  "lines": [{
    "position": 1, "sku": "A06-R0-1.75-1000-SPL", "description": "…",
    "quantity": 1, "list_price": "18.99", "discount": "6.65", "line_subtotal": "12.34", "line_tax": "0.80",
    "gift": false, "filament": true, "variant_id": "A06-R0", "refill": false,
    "colour_code": "13205",
    "colour": {"name": "Candy Red", "rgba": ["#D02727FF"], "fila_type": "PLA", "fila_id": "GFA06"},
    "line": { "...": "an InvoiceLineInput, ready for PUT …/lines" }
  }]
}
```

`outcome` is `unread` (200) with `reason` one of `no_file`, `not_pdf`, `no_text`, `encrypted`, `too_many_pages`, `too_much_text`, `unreadable`, `no_parser`, `does_not_add_up`, `unsupported`, `store_not_s3`, `not_served`. A missing invoice is 404; a confirmed one is 409 `confirmed`.

- [ ] **Step 1: Write the failing tests.** A fake `libraryrun.Starter` answers the text of `testdata/bambulab-2026-11-20.txt`; a fake colour client answers from a small table.

```go
func TestAProposalOfTheFixtureHasTheGoldenLines(t *testing.T)     // lines match Task 3's golden; header too
func TestAFilamentLineProposesASpoolType(t *testing.T)            // see spoolTypeFor below
func TestAnUnknownColourLeavesTheLineWithoutAType(t *testing.T)   // colour null, line.proposed_item null
func TestAColourGivenInTheBodyMakesTheType(t *testing.T)          // colours {"13205": {name, rgba}}
func TestAPartLineProposesNoItem(t *testing.T)                    // FAT003: filament false, proposed_item null, kind "stock"
func TestAGiftLineKeepsItsListPrice(t *testing.T)                 // unit_price "16.99", line_subtotal "0.00", gift true
func TestTheActivitysFailureIsAnUnreadReason(t *testing.T)        // *libraryrun.Failure{Type: "no_text"} → outcome unread, reason no_text
func TestARunThatDidNotAnswerIs503(t *testing.T)                  // the starter's own error → 503 proposal_pending
func TestAConfirmedInvoiceIs409(t *testing.T)
func TestAnInvoiceLineReadCarriesItsVariantID(t *testing.T)       // in internal/inventory: "A06-R0" for a Bambu SKU, null for "FAT003"
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd tools/go/core && go test ./internal/invoiceproposal/ ./internal/inventory/... -run 'Proposal|VariantID|SpoolType' -v`. Expected: FAIL.

- [ ] **Step 3: Implement the route.** Read the invoice and its file (`store.InvoiceGet`, `InvoiceFileGet`). No file is `no_file`; a media type other than `application/pdf` is `not_pdf`. Run the activity `invoice_text_read` with `WorkflowID: "invoice-text:" + sha256`, input `{invoice_id, sha256}`, timeout 2 minutes. A `*libraryrun.Failure` maps to its `reason`; any other error answers 503 `proposal_pending` (the run may still end; a repeat joins it). Parse; an `*invoiceparse.Unread` is `unread` with its reason. Look up each distinct colour code once (a 404 is no colour; a 503 answers 503 `colour_table_missing`). Register the route only when `SCADBUDDY_CORE_AREAS` names `invoice-proposals`; without it the request goes on to Python, which answers 404.

- [ ] **Step 4: Implement `spoolTypeFor(line invoiceparse.Line, c Colour) json.RawMessage` in `spooltype.go`.** The body that `CreateSpoolType` takes, plus Task 5's `bambu_fila_id`:
  - `code`: `BAMBU-LAB-` + the product and colour words, upper case, `+` as `-PLUS`, other runs of non-alphanumerics as `-` (as `BAMBU-LAB-PLA-SILK-PLUS-CANDY-RED`).
  - `brand_name` `Bambu Lab`; `material_name` the colour's `fila_type`; `subtype_name` the product words between the material and the colour name in the description (`Silk+`, `Matte`, `Metal`), none for `Basic`.
  - `colour_name` the colour's `name`; `rgba` its first colour; `extra_colours` the rest, when there is more than one.
  - `diameter_mm` and `label_weight_g` from the SKU's second and third fields.
  - `bambu_fila_id` the colour's `fila_id`.
  The line itself: `description`, `sku`, `quantity`, `unit_price` (list), `line_subtotal`, `line_tax` (every line has one, so `tax_basis` stays `line`), `colour_code`, `kind` `stock`, `pack_size` `1`, and for a filament line with a colour `proposed_item {kind: <the kind whose special type is filament_spool>, spool_type}`.

- [ ] **Step 5: `variant_id` on every line read.** `wire.InvoiceLine` gets `VariantID *string json:"variant_id"`, set by `invoiceparse.VariantID(sku)` where the line is read. Add `variant_id: str | None` to Python's `InvoiceLine` model in `inventory/purchasing_models.py`, so the OpenAPI and the agent's types have it.

- [ ] **Step 6: Run the tests.** Same command, then `go test ./...` for `internal/inventory` and `cd backend && uv run --frozen pytest tests/api/test_inventory_purchasing.py -q` for the model. Expected: PASS.

- [ ] **Step 7: Commit.** `git commit -m "feat(core): propose an invoice's lines from its file (#8774)"`

### Task 5: A confirm sets a new Bambu type's presets from its `fila_id`

**Files:**
- Modify: `tools/go/core/internal/inventory/store/spool_types.go` (`spoolTypeIn.BambuFilaID`), `spool_types_test.go`
- Modify: `backend/scadbuddy/inventory/purchasing_models.py` (the proposed spool type, if it checks its keys)
- Create: `backend/scadbuddy/filament/fila_presets.py`, `backend/tests/filament/test_fila_presets.py`
- Modify: `backend/scadbuddy/api/filament_purchasing.py` `confirm_with_go`, `backend/scadbuddy/inventory/confirm_fetches.py`

**Interfaces:**
- Consumes: `bambuddy/resolver.py` `_by_filament_id` (or the same rule over the native catalogue), `filament/profile_fetch.py` `ProfileFetches._targets`, `filament/types.py` `set_presets`, the `fill_quietly` that `put_type_presets` calls.
- Produces: `presets_for(fila_id: str, targets: Sequence[PresetTarget], catalogue: Catalogue) -> list[TypePresetCreate]` and `async set_fila_presets(state: AppState, inventory: InventoryComponent, invoice_id: UUID, new_type_ids: Sequence[UUID], *, actor: str) -> None`.

- [ ] **Step 1: Write the failing tests.**

```go
func TestABambuFilaIDIsTakenAndNotStored(t *testing.T)  // "GFA06" creates the type; no column changes
func TestABadFilaIDIsRefused(t *testing.T)               // "x;drop": 409 spool_type_refused
```

```python
def test_presets_for_names_the_image_preset_per_target(catalogue) -> None:
    # recording tests/bambuddy/recordings/slicer-presets-h2c.json: GFA00 on ("Bambu Lab H2C", "0.4")
    assert presets_for("GFA00", [target("Bambu Lab H2C", ["0.4"])], catalogue) == [
        TypePresetCreate(printer_model="Bambu Lab H2C", nozzle_diameter="0.4",
                         slicer_filament="Bambu PLA Basic @BBL H2C", slicer_filament_name="Bambu PLA Basic @BBL H2C")]

def test_an_id_with_no_preset_for_a_target_skips_that_target(catalogue) -> None: ...

async def test_a_confirm_sets_the_presets_of_each_new_type_it_made(app) -> None:
    # a line proposes a type with bambu_fila_id GFA00; after POST …/confirm the type has the preset row

async def test_a_type_that_has_presets_keeps_them(app) -> None: ...

async def test_a_failed_lookup_never_fails_the_confirm(app) -> None:  # catalogue raises: 200, logged
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd tools/go/core && go test ./internal/inventory/store/ -run FilaID -v` and `cd backend && uv run --frozen pytest tests/filament/test_fila_presets.py -v`. Expected: FAIL.

- [ ] **Step 3: Implement.** Go: `spoolTypeIn` takes `bambu_fila_id`, checked against `^GF[0-9A-Z]{2,6}$`, and `CreateSpoolType` writes nothing from it. Python: `presets_for` keeps the preset whose `filament_id` is the id and whose `compatible_printers` names `"<model> <nozzle> nozzle"`, as `_by_filament_id` does. `set_fila_presets` reads the invoice once (Go's detail), takes each line whose `item_id` is one of `new_type_ids` and whose proposed spool type has `bambu_fila_id`, skips a type that has presets, and calls `set_presets`, then `fill_quietly` for the types it set. Call it after `start_profile_fetches` in `confirm_with_go` and in `confirm_fetches.after_operation`. Log a failure; never raise.

- [ ] **Step 4: Run the tests.** Same commands. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(filament): a confirm sets a new Bambu type's presets from its fila_id (#8774)"`

### Task 6: Agent tools `invoice_proposal` and `invoice_import_claim`

**Files:**
- Create: `agent/src/api/invoiceProposal.ts` (hand-written types: `pnpm gen:api` exports Python's OpenAPI only)
- Modify: `agent/src/tools/purchasing.ts`, `agent/src/routes/invoiceImport.ts`
- Test: `agent/test/purchasing.test.ts`, `agent/test/invoiceImport.test.ts`

**Interfaces:**
- Consumes: Task 4's route; `PATCH /api/v1/inventory/invoices/{invoice_id}` with `import_run_id` and `if_import_run_id`; `GET /api/v1/workflow-runs/{run_id}`.
- Produces: `invoice_proposal({invoice_id, colours?})` (`read`, `routes: []`) answers Task 4's body as it came. `invoice_import_claim({invoice_id})` (`write`) sets `import_run_id` to the calling flow run's id and answers `{claimed: true, run_id}`; it is refused outside a flow run.

- [ ] **Step 1: Write the failing tests.**

```ts
it('invoice_proposal answers the route as it came')
it('invoice_proposal says the area is off on a 404 with no code')   // ToolError names `invoice-proposals`
it('claim takes the run id from the call, never from the input')    // input has no run id field
it('claim refuses outside a flow run')                              // ToolError
it('claim refuses while another run is live')                       // import_run_id names a running run: import_running
it('claim refuses while a session imports')                         // a live session: import_running
it('claim takes over a dead session or an ended run')               // PATCH with if_import_run_id = the old value
it('the import route counts a live flow run')                       // 409 import_running with run_id, no session_id
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd agent && pnpm exec vitest run test/purchasing.test.ts test/invoiceImport.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.** The claim reads the flow run id from the tool context that a `flow-<id>` call carries (`temporal/toolActivities.ts`, `flowRuns.ts`). A value of `import_run_id` is live when it is a session that `sessions.get` finds open, or a flow run whose status is `starting` or `running`. `invoiceImport.ts` `live()` asks the flow run when the session is not found, and its 409 then carries `run_id`. `invoice_upsert` keeps its refusal of `import_run_id`.

- [ ] **Step 4: Run the tests.** Same command, then `pnpm lint && pnpm typecheck`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(agent): invoice_proposal and invoice_import_claim tools (#8774)"`

### Task 7: The built-in `invoice-import` flow

**Files:**
- Create: `backend/scadbuddy/flows/builtin.py`, `backend/scadbuddy/inventory/invoice_import_flow.py`
- Modify: `backend/scadbuddy/orders/builtin_flow.py`, `backend/scadbuddy/orders/component.py`, `backend/scadbuddy/inventory/component.py`
- Test: `backend/tests/flows/test_invoice_import_flow.py`, `backend/tests/flows/test_invoice_import_flow_sandbox.py`, `backend/tests/flows/test_order_fulfilment_flow.py` (unchanged, must still pass)
- Create: `backend/tests/fixtures/invoice_import/proposal.json`, `candidates.json` (from Task 4's fixture answer, with made-up ids)

**Interfaces:**
- Consumes: Task 6's tools; `invoice_get`, `invoice_upsert`, `invoice_candidates`, `invoice_confirm`, `inventory_kind_list`.
- Produces: `BuiltinFlow` (`name`, `display_name`, `description`, `script`, `inputs_schema`, `author`) and `async ensure_builtin(definitions, flow: BuiltinFlow, triggers=None) -> bool` in `flows/builtin.py`, which `orders/builtin_flow.py` now uses. The flow `invoice-import`, inputs `{invoice_id: string (uuid)}`. Its result:

```json
{"outcome": "confirmed" | "left_as_draft" | "assistant" | "duplicate",
 "invoice_id": "…", "reason": null, "existing_invoice_id": null,
 "lines": [{"position": 1, "sku": "A06-R0-1.75-1000-SPL", "variant_id": "A06-R0", "refill": false,
            "quantity": 1, "item_id": "…"}]}
```

- [ ] **Step 1: Write the failing tests.** The script's pure functions run in Monty, as `test_builtin_flow_sandbox.py` runs `send_refusal`: take each function's source with `ast`, then `feed_run` it with the fixtures.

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
    # gift line, list 16.99, label 1000 g: {"position": 12, "offer_value_minor": 1699, "type_cost_per_kg": "16.99"}
def test_the_summary_is_one_table_and_one_confirm_field() -> None:
    # context: a text block and a table block (columns Line, SKU, Qty, Colour, Item, Adopts, Cost); schema: one "confirm" boolean, x-sb-widget confirm
def test_the_result_carries_each_lines_variant_and_quantity() -> None: ...
```

In `test_invoice_import_flow.py`, with the flow tools faked as the order flow's tests fake them:

```python
async def test_it_is_registered_once_at_start(...) -> None: ...
async def test_the_order_flow_still_registers_through_ensure_builtin(...) -> None: ...
async def test_an_unread_proposal_ends_for_the_assistant() -> None:     # outcome "assistant", reason "no_text"; no write
async def test_a_known_number_ends_duplicate_and_writes_no_line() -> None:  # 409 invoice_exists on the header write
async def test_no_on_the_confirm_task_leaves_a_draft() -> None:        # outcome "left_as_draft"; invoice_confirm never called
async def test_yes_confirms_once_with_the_zero_cost_values() -> None:
async def test_an_unknown_colour_asks_then_proposes_again() -> None:   # prompt, then invoice_proposal with colours
async def test_a_supplier_mismatch_asks_before_any_write() -> None:
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd backend && uv run --frozen pytest tests/flows/test_invoice_import_flow.py tests/flows/test_invoice_import_flow_sandbox.py -v`. Expected: FAIL, no module `scadbuddy.inventory.invoice_import_flow`.

- [ ] **Step 3: Move the registration.** Move the body of `ensure_builtin_flow`, `_upgraded` and `_checked` to `flows/builtin.py` over a `BuiltinFlow`. `orders/builtin_flow.py` keeps its constants, its trigger moves and a thin `ensure_builtin_flow` that calls `ensure_builtin(definitions, ORDER_FLOW, triggers)`. Run `tests/flows/test_order_fulfilment_flow.py`: it must pass unchanged.

- [ ] **Step 4: Write the script** (`SCRIPT` in `invoice_import_flow.py`). Its order:
  1. `invoice_get`. A confirmed invoice ends `confirmed` with no write.
  2. `invoice_proposal`. `unread` ends `assistant` with the reason.
  3. `invoice_import_claim`. A refusal ends with the refusal's text.
  4. When `supplier_name` is not the draft's supplier's name (case folded), `prompt` a `confirm`: change the supplier (`supplier_list` finds it by name) or end `assistant`.
  5. For each code with no colour, `prompt` the colour's name and `#RRGGBB`; then `invoice_proposal` again with `colours`.
  6. `invoice_upsert` with the header fields and every proposed line. A 409 `invoice_exists` ends `duplicate`.
  7. `invoice_candidates`; `decide(lines, candidates)` (pure): one item match takes its `item_id` and drops `proposed_item`; more than one asks; unarchived uncosted spools are adopted, oldest first, up to the quantity (Ruling R8); a costed or archived spool is asked only while the line has room; a part line with no match is asked.
  8. One `prompt` per ask: a switch per costed spool, with an `entity` block per spool; an enum of item names plus "New type"; for a part, an enum of line kinds (`stock`, `expense`, `asset`), an enum of item kinds from `inventory_kind_list`, and a name that defaults to the description.
  9. `invoice_upsert` with the decided lines.
  10. For each gift line, `prompt` its pack worth and its type cost per kg, defaults from `zero_cost_defaults` (pure): the list price, and the list price over the label kilograms.
  11. The confirm task: `prompt("Confirm invoice <number>", schema, context=[text, table])`, with one boolean field `confirm` (`x-sb-widget: confirm`). No ends `left_as_draft`.
  12. `invoice_confirm` with `zero_cost`. The run's grant admits it (Task 8). The result as above.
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
- Produces: `InvoiceFlowImport({invoice, onChanged})`; `invoiceImportGrant(invoiceId: string, now: Date): GrantSpec` in `api/purchasing.ts`.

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
it('a 409 import_running opens the running run')
it('a photo still shows only Import with the assistant')
```

`invoiceImportGrant` test: `expires_at` is 30 days after `now`.

- [ ] **Step 2: Run them and see them fail.** Run: `cd frontend && pnpm gen:api && pnpm exec vitest run src/components/inventory/purchasing/InvoiceFlowImport.test.tsx`. Expected: FAIL.

- [ ] **Step 3: Implement.** The run's state is read on focus and on the realtime topic the run page follows (`lib/flows.ts`). The questions are answered where tasks are answered today (the run page, the station, the phone); this component only links to the run. The msw mocks add the built-in flow and a run that ends `confirmed`.

- [ ] **Step 4: Run the tests.** Same command, then `pnpm lint && pnpm typecheck`; add one e2e case to `e2e/purchasing.spec.ts` (mocked: press Import, answer the confirm task, see the invoice confirmed). Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(inventory): Import on the invoice page runs the invoice-import flow (#8774)"`

### Task 9: Docs and the deploy note

**Files:**
- Modify: `docs/features/inventory.md` (the import: the flow, its questions, its fallback, the tools), `docs/features/flows.md` (the built-in flows), `backend/CLAUDE.md` (intake `pdf_text`; `flows/builtin.py`; `inventory/invoice_import_flow.py`; `filament/fila_presets.py`), `tools/go/core/README.md` (areas `invoice-files` and `invoice-proposals`), `README.md` ("Intake worker": the second check kind), `plugins/scadbuddy/skills/purchasing/SKILL.md` (the assistant may call `invoice_proposal` first for a PDF).

- [ ] **Step 1: Write the docs.** Name files and symbols, no counts, no line numbers. Say in `docs/features/inventory.md` that `variant_id` and `refill` are for #8778.

- [ ] **Step 2: Check them.** Run: `npx markdownlint-cli2@0.20.0 docs/features/inventory.md docs/features/flows.md` and `.github/scripts/lint-plugin.sh`. Expected: no error.

- [ ] **Step 3: Commit.** `git commit -m "docs: the invoice-import flow (#8774)"`

- [ ] **Step 4: The deploy, after the merge.** In eh-homelab/clusters, add `invoice-files` and `invoice-proposals` to `SCADBUDDY_CORE_AREAS` only after the pinned core image has them. Before that, check on prod that the `scadbuddy-intake` and `scadbuddy-intake-sandbox` Deployments run, and that `store_backend` is `s3`.

---

## Rulings

- Ruling R1: The parse is Go (`internal/invoiceparse`), not the flow script or Python — new backend code is Go, and a pure parser is easy to test against golden text — cost if wrong: a port if a Python caller needs it.
- Ruling R2: The text layer is read by pypdfium2 in the intake sandbox child — PDFium is C++ that parses an outside file, and only the intake sandbox confines a parser in a pod with no database secret — cost if wrong: an import needs the intake pods; without them it falls back to the assistant.
- Ruling R3: The intake worker gets the file through a Go CRUD route that presigns a GET for the file's sha256, not a URL in the activity's input — no signed URL lands in Temporal history — cost if wrong: it works on `store_backend` `s3` only; a local store answers `store_not_s3` and falls back.
- Ruling R4: Core runs the text read through `libraryrun` (one attempt) on `customer-files`, id `invoice-text:<sha256>` — reuse of a tested runner; two proposals of one file share a run — cost if wrong: a crash needs a second press.
- Ruling R5: The colour lookup is in the Go proposal, through Python's colour route — the table is a file of the API image, and `tagreads/draft.go` already does this — cost if wrong: no table makes every proposal 503.
- Ruling R6: The proposal writes nothing; the flow writes the draft with the existing tools — one write path, and the candidates read stored lines — cost if wrong: two line writes per import.
- Ruling R7: `fila_id` goes into the proposed spool type as `bambu_fila_id`; Go checks it and stores nothing; the API sets the presets after the confirm, beside the profile-fetch start — every confirm path (page, assistant, flow) gets presets, and the preset catalogue is Python's — cost if wrong: new Python code outside an activity; move it into a `library` activity if the owner asks.
- Ruling R8: Unarchived uncosted candidates are adopted with no question, oldest first, up to the quantity, and the confirm task lists them — such a spool (an AMS `rfid_auto` one) is this purchase in the usual case — cost if wrong: a spool of another, unimported invoice takes this cost until the person says no on the confirm task.
- Ruling R9: A costed or archived candidate is asked, one prompt per line with a switch per spool, and only while the line has room — the issue's rule, with the fewest taps — cost if wrong: more taps.
- Ruling R10: A $0 line follows #9301: it stays $0, and the flow asks its pack worth and its type cost per kg, both defaulting from the list price — the owner's rule of 2026-12-01 replaces the issue's "keep out or price at list" — cost if wrong: none known.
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

- Ruling C1 (replaces R7): No new Python code runs outside a Temporal activity (repo rule: new backend code in Go, Python only as activities). The presets step from `fila_id` runs as an activity on the `library` queue, started where the confirm already starts the profile fetch (`confirm_fetches.py`); the API code only starts it. Task 5's `set_fila_presets` becomes that activity's body. — The preset catalogue stays Python's, and the rule holds. — Cost if wrong: one more activity to run and test.
- Ruling C2: Test fixtures are synthetic. The `testdata` texts keep only the layout of the owner's invoices. Every name, address, email, phone number, invoice and order number, tracking id, card digit and amount is a made-up value, and the made-up amounts still add up. The owner's PDFs and their raw text never enter the repo, a log, a PR or an issue. — The repo is public. — Cost if wrong: a fixture misses a layout detail; a real invoice then goes to the assistant (R12) until a fixture covers it.
- Ruling C3: Task 3 Step 1 (capture the text) is the controller's step, not the implementer's. The controller reads the files read-only and hands the implementer the synthetic texts of C2. — The implementer has no owner access, and C2 needs one careful pass. — Cost if wrong: none.
- Ruling C4: The second blocker below is clear. On 2026-12-02, `kubectl -n bambuddy get deploy` listed `scadbuddy-intake` and `scadbuddy-intake-sandbox`, and prod's store is S3 (bucket `eh-scadbuddy-store`, #3818). — Cost if wrong: every import falls back to the assistant (R12).

## Blockers to check before the build

- The Bambu Lab text layout is unknown until Task 3 Step 1 captures it from the owner's PDFs. The implementer needs the owner's access to those files.
- The intake Deployments must run on prod, and `store_backend` must be `s3` (Task 9 Step 4). Without them the flow always falls back to the assistant.
