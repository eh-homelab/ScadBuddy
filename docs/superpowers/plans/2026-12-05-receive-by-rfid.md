# Receive by RFID Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person taps a box of incoming spools with the phone; the built-in `invoice-import` flow, in its new receive mode, matches each Bambu tag to an invoice line, asks only about the ambiguities, walks the lines with no RFID, confirms the invoice once, and binds each tag to its new spool (#8778).

**Architecture:** The phone runs one streaming `nfc.read` call and posts each tag's dump to core. Core's new area `receive-scans` (`internal/receiving`) is that call's consumer: it records the read through `tagreads`, keeps one `receive_reads` row per invoice and tray UID, matches the variant id to the invoice's lines, and answers the tally to the phone in the same reply. The flow starts the scan with an agent tool, waits on it with a long poll, then reads every read once and decides in its Monty script. Back-orders are a new K3 line field, `owed_units`, with a route that receives them later.

**Tech Stack:** Go (`tools/go/core`), Python 3.12 (the flow script and its registration, the Python line models), Monty (the script's sandbox), TypeScript (agent tools, frontend), React, C# .NET MAUI (the phone app).

**Spec:** `docs/superpowers/specs/2026-12-05-receive-by-rfid-design.md` (rulings D1 to D12), issue eh-homelab/ScadBuddy#8778 and its comments (the owner's answer of 2026-12-04: a phone reads a Bambu tag through the box). The pattern: `docs/superpowers/plans/2026-12-02-invoice-import-flow.md` (rulings R1 to R20, T10-*). The device rules: `docs/superpowers/specs/2026-11-27-devices-design.md` (G4). The tag rules: `docs/superpowers/specs/2026-11-26-bambu-tag-scan-design.md`.

## What exists on main (read at `2be80670c`, 2026-12-04)

- **The import flow.** `backend/scadbuddy/inventory/invoice_import_flow.py`: `SCRIPT` (claim, proposal, supplier, colours, header and lines write, `invoice_candidates`, `decide`, the item, part and costed questions, the $0 questions, one confirm task, one `invoice_confirm`), `INPUTS_SCHEMA` (`invoice_id` only), `INVOICE_IMPORT_FLOW` (a `flows/builtin.py` `BuiltinFlow`). Its pure functions run in Monty in `backend/tests/flows/test_invoice_import_flow_sandbox.py`; the run with faked tools is `test_invoice_import_flow.py`. Each money, stock or supplier question is `people_only=True` (T10-5).
- **The grant.** `frontend/src/api/purchasing.ts` `invoiceImportGrant`: one `invoice_confirm` of the invoice, 7 days less a minute. `backend/scadbuddy/api/flows.py` `BUILTIN_GRANT_TOOLS` admits that tool only to the built-in author (T8-4). Write-tier tools run in a flow with no grant.
- **Devices.** `tools/go/core/internal/devices`: `Methods` (four, closed), `DefaultTimeout` 60, `MaxTimeout` 120, `call()` (owner check, `callable`, `method_not_announced`, the approval for `nfc.write`), `upload()` (any number per open call), `result()` (one read per call: `device_reads_call` is unique), `events()`, `ReadOf`, `OwnRead`. The device routes check the device token in every mode; the SSO host lists them as narrow public routes (devices spec G8). `DefaultDelegates` holds `agent` and `projects`.
- **The agent's device tools.** `agent/src/tools/devices.ts` `device_list`, `device_call` (posts with `wait=true`, follows up to the deadline), `onBehalfOf(ctx)`. A flow's tool call has `ctx.flowTurn.run_id` (`agent/src/tools/registry.ts`).
- **The phone.** `app/ScadBuddy/Platforms/Android/DeviceMethods.cs` `NfcRead` refuses any arg (`bad_args`), reads one tag with resume, uploads the dump, ends the call. `CallScreen` shows a title, a status line, a cancel, and `Ask` (yes or no). `DeviceProtocol.cs` is the pure part, tested in `app/ScadBuddy.Tests/DeviceProtocolTests.cs`. The app does not decode a Bambu tag.
- **Tag reads.** `tools/go/core/internal/tagreads` `Reads.RecordMifare(ctx, body, actor, source)` records a MIFARE read (history row, tag identity, dump hold) without Python's part; `fromDevice` turns a `read_id` into the read's fields through `Devices.OwnRead`. `bambutag.Tag` has `VariantID`, `MaterialID`, `Color`, `TrayUID`. `bambutag/testdata/dc999be3.txt` is the owner's phone read of a PLA Basic spool, variant `A00-N0`.
- **K3 lines.** `wire.InvoiceLine` has `variant_id`, `received_units` (null is as billed), `short_units`, `free_units`, `unit_cost`, `adopt_ids`, `made`. `store/confirm.go` spreads a line's allocated cost over `received` (K3 ruling 4); `store/amend.go` does the same on a respread; `store/invoice_lines.go` refuses `received_units` 0. K3 has no back-order state.
- **Binding.** The agent tool `filament_spool_bind_tag` (`write`) posts `POST /api/v1/filament/spools/{spool_id}/tags` with `tag_uid`, `tray_uuid`, `kind`.
- **Codes.** Go `internal/codes/resolve.go` answers `{kind, id, code, name, archived}`; a `T-` code is a spool type. Python's spool type has no item id; `filament_spool_types.item_id` has it.
- **Labels.** `frontend/src/pages/filament/LabelsPage.tsx` reads `?ids=` and prints with the remembered `filament_label_output`, `filament_label_template` and `filament_label_queue`.

## Global Constraints

- Only the CRUD service (the API) and `tools/go/core` hold SQL. No new database client, no cross grant (root `CLAUDE.md` "Database access (#5295)").
- New backend code is Go. Python only as Temporal activities, the Python models that mirror Go's wire, and the built-in flow's script and registration (#8774 Ruling G4).
- Bytes move as blobs and pointers: a tag dump is the device's upload, never base64 in JSON, a prompt or a Temporal payload (`lint-base64-images.sh`).
- A change of a route or model that has a Python and a Go copy changes both.
- Money is a decimal string. Never a float in Go, Python or the script.
- No change to `ProjectWorkflow`: no workflow patch, no new replay history.
- Each question that adopts stock, moves money or sets what came is `prompt(..., people_only=True)` (T10-5). Only the device question ("Open the ScadBuddy app") is not.
- The grant is Import's, built-in author only: one `invoice_confirm` of the invoice, and `invoice_receive_owed` of the invoice, the one other outward tool call of the script (Rulings T4-6 and T5-14 replace "add no `BUILTIN_GRANT_TOOLS` entry and no outward tool call").
- `nfc.write` and Bambu tags: a Bambu tag is never written (devices spec constraints).
- New device routes are Exact paths with ids in the query (native task screens spec §6.2), so the SSO host's public list grows by exact paths only.
- Migrations: a NEW file `$(date -u +%Y%m%dT%H%MZ)_<slug>.sql` in `backend/scadbuddy/migrations/`, made when the task runs; never edit a merged one (root `CLAUDE.md` "Migrations (#491)").
- `SCADBUDDY_CORE_AREAS` names `receive-scans` only after the pinned core image has it (memory note "Core area after its image").
- Test fixtures are synthetic (#8774 Ruling C2): no real invoice number, order number, amount, tray UID or tag UID of the owner's enters the repo, a log, a PR or an issue. The phone dump already in `bambutag/testdata` is the one exception, as it is today.
- Docs and comments: no counts of things that change, no line numbers, no "only/every/never" without a check that enforces it, no "currently" without a date (root `CLAUDE.md` "Writing docs and comments").
- UI work loads the `frontend-design` skill and uses the UI kit (`ui-guard`).
- Verification runs only the changed test files, one at a time. Never Postgres, Temporal, Docker, Playwright or a full suite locally: those run in CI (the `go`, `backend-pytest`, `agent`, `frontend*` and `android` jobs). Locally: `gofmt -l`, `go vet`, `go build`, Go tests that need no database, ruff, mypy, the Monty sandbox tests, one vitest file, `pnpm lint`, `pnpm typecheck`, and `dotnet test` when the .NET SDK is present.
- Conventional-commit titles; the PR body says `Fixes #8778`.

## Review Focus

1. **The same spool read twice, or both of its sides.** Expected: one `receive_reads` row (by tray UID); the phone says "Already read: line N"; the tally does not move. Tests: Task 3 `TestTheOtherSideOfASpoolIsARepeat`, `TestTheSameTagTwiceIsARepeat`; Task 6 `StreamSeenSkipsAUidItHasSent`.
2. **A tag lifted part way through its read** (block 1 or block 9 missing). Expected: no receive row, the phone says "Tap it again", and the next tap of the same tag matches. Tests: Task 3 `TestAReadWithoutBlockNineAsksForAnotherTap`; Task 6 `AFailedReadIsForgottenSoTheNextTapSends`.
3. **A scan that ends with no read** (the person cancels, the phone goes offline, or an app that predates the stream answers `bad_args`). Expected: the run never goes on silently: it asks "Scan again", "Go on without the scan" or "Stop" (stop leaves the draft), and says to update the app on `bad_args`. Tests: Task 5 `test_an_empty_scan_asks_before_the_walk`, `test_an_old_app_says_update_the_app`.
4. **A bind that fails after the confirm.** Expected: the confirm is never sent again; each bind is tried twice; the result lists `unbound` with the tray UID and the spool; the page shows them. Tests: Task 5 `test_a_failed_bind_is_listed_and_the_confirm_is_not_sent_again`; Task 7 `lists the tags that were not bound`.
5. **A back-ordered line's cost.** Expected: each unit costs the line's allocated cost over received plus owed; the units that came do not carry the owed units' cost; a later receive takes the same unit cost and refuses more than is owed. Tests: Task 2 `TestAnOwedLineCostsEachUnitOverReceivedAndOwed`, `TestReceiveOwedTakesTheLinesUnitCost`, `TestAReceiveOfMoreThanOwedIsRefused`, `TestARespreadKeepsTheOwedDenominator`.

---

## File map

| Area | File | Change |
|---|---|---|
| Migration | `backend/scadbuddy/migrations/<ts>_device_call_streams.sql` | Create: `timeout_s` up to 1800; `device_reads.seq`; the unique indexes |
| Go, devices | `tools/go/core/internal/devices/areas.go`, `calls.go`, `reads.go`, `stream.go` (new), `stream_test.go` (new) | Modify, create: stream args, `Start`, `call-read`, `call-answer`, `Stream` hook |
| Migration | `backend/scadbuddy/migrations/<ts>_invoice_lines_owed_units.sql` | Create: `owed_units`; `received_units` 0 with owed |
| Go, inventory | `internal/inventory/wire/invoices.go`, `store/invoice_lines.go`, `store/confirm.go`, `store/amend.go`, `store/owed.go` (new), `routes/` | Modify, create: owed units, the receive-owed route |
| Go, inventory | `internal/inventory/activities/testdata/answers/purchasing/Invoice*.json` | Regenerate: lines carry `owed_units` |
| Python | `backend/scadbuddy/inventory/purchasing_models.py` | Modify: `owed_units` on the line and its input |
| Migration | `backend/scadbuddy/migrations/<ts>_receive_scans.sql` | Create: `receive_scans`, `receive_reads` |
| Go, receiving | `tools/go/core/internal/receiving/` (new: `receiving.go`, `match.go`, `consumer.go`, `routes.go`, tests) | Create: area `receive-scans` |
| Go, others | `internal/tagreads/device.go` (`RecordDeviceRead`), `internal/invoiceparse/variant.go` (`IsVariant`), `internal/codes/resolve.go` (`item_id`), `backend/scadbuddy/codes/resolve.py` (`item_id`), `tools/go/core/main.go`, `tools/go/core/README.md` | Modify |
| Agent | `agent/src/api/receiving.ts` (new), `agent/src/tools/receiving.ts` (new), `agent/src/tools/purchasing.ts`, `agent/src/tools/index.ts` | Create, modify: `receive_scan_start`, `receive_scan_get`, `invoice_receive_owed`, `owed_units` in `invoice_upsert` |
| Flow | `backend/scadbuddy/inventory/invoice_import_flow.py` | Modify: input `receive`, the receive steps |
| Flow tests | `backend/tests/flows/test_invoice_import_flow_sandbox.py`, `test_invoice_import_flow.py`, `backend/tests/fixtures/invoice_import/receive_*.json` (new) | Modify, create |
| App | `app/ScadBuddy/DeviceProtocol.cs`, `Platforms/Android/DeviceMethods.cs`, `app/ScadBuddy.Tests/DeviceProtocolTests.cs` | Modify: the stream read |
| Frontend | `components/inventory/purchasing/InvoiceFlowImport.tsx`, `InvoiceLinesTable.tsx`, `api/purchasing.ts`, `mocks/features/purchasing.ts`, `mocks/features/flows.ts`, their tests, `e2e/purchasing.spec.ts` | Modify |
| Docs | `docs/features/inventory.md`, `docs/features/flows.md`, `tools/go/core/README.md`, `app/CLAUDE.md`, `backend/CLAUDE.md`, `agent/CLAUDE.md` | Modify |

---

### Before Task 1: the join check on prod (controller, read-only)

Not an implementer's step (Ruling D4, as #8774 Ruling C3). The controller runs one read-only query on prod's database replica (`deploy/CLAUDE.md` "Prod checks"; check `pg_is_in_recovery()` first): for each `filament_tag_reads` row whose `decoded ->> 'variant_id'` is set and whose tag is bound to a spool with an `invoice_line_id`, compare that variant with the variant of the line's SKU (`substring(sku from '^([A-Z][0-9]{2}-[A-Z0-9]{2,3})-')`, the pattern of `invoiceparse.VariantID`). Post on #8778 only the counts: rows compared, equal, different, and SKUs that are not a Bambu filament's. No id, UID, SKU or number leaves the session. A "different" count above 0 stops the plan until the owner rules on it. Zero rows compared is not a stop: the Go test of Task 3 still holds the join.

### Task 1: Devices: one `nfc.read` that streams until the person ends it

**Files:**

- Create: `backend/scadbuddy/migrations/<ts>_device_call_streams.sql`
- Create: `tools/go/core/internal/devices/stream.go`, `stream_test.go`
- Modify: `tools/go/core/internal/devices/areas.go` (`StreamMaxTimeout`, the `Stream` field, the two routes in `Public()`), `calls.go` (`Start`, `checkArgs`, `result` for a stream), `reads.go` (the read insert shared with `result`)
- Modify: `tools/go/core/README.md` (the devices routes)

**Interfaces:**

- Produces:

```go
const StreamMaxTimeout = 1800 // seconds, a stream call's deadline at most

// StartIn is a call a Go caller makes (receiving): the route's checks, no HTTP.
type StartIn struct {
    DeviceID, CallerKind, Caller, Method string // CallerKind person, assistant or flow
    Args     json.RawMessage
    TimeoutS int
}
func (s *Store) Start(ctx context.Context, in StartIn) (callID string, pendingActionID *string, err error) // the route's refusals as *httpx.Problem; pendingActionID only for an assistant's or a flow's nfc.write

// Stream is the consumer of a stream call's reads. Owns says whether it takes this call.
type Stream interface {
    Owns(ctx context.Context, callID string) (bool, error)
    Read(ctx context.Context, call Call, read Read) (Reply, error)
    Answer(ctx context.Context, call Call, readID, askID string, option int) error
}
type Reply struct {
    Say Say  `json:"say"`
    Ask *Ask `json:"ask,omitempty"`
}
type Say struct{ Text string `json:"text"`; Detail string `json:"detail,omitempty"` } // each at most 200 runes
type Ask struct{ ID, Question string; Options []string }                         // json id, question, options; 2 to 4 options
```

- Routes (device token, Exact paths, class `public` to the gate, as `task-answer`):
  - `POST /api/v1/devices/call-read?call=<id>`, body `{read: {key, uid, tech, missing_blocks}}` (the shape `result`'s read takes). Only for an open call of this device whose args have `stream: true`; else 409 `call_closed` or 422 `not_a_stream`. It writes a `device_reads` row with the next `seq`, publishes `device.tag_read` `{call, device, read_id, uid}` on the call's topics, then, when `Stream.Owns` the call, answers 200 `{read_id, say, ask?}` from `Stream.Read`; else 200 `{read_id, say: {text: "Read"}}`. A `Stream.Read` error answers 502 `stream_failed`; the read row stays.
  - `POST /api/v1/devices/call-answer?call=<id>`, body `{read_id, ask_id, option}`; 204; 409 `call_closed`; 404 `read_not_found`.
- `nfc.read` args: `{}` as today, or `{stream: true, title?: string (1..80 runes)}`; any other key is 422 `bad_args`. A stream call's `timeout_s` may be up to `StreamMaxTimeout`; any other call's stays at most `MaxTimeout`.
- A stream call ends with `POST …/calls/{id}/result` `{outcome: "done", result: {reads: n}}` (no read), or `error`, or its deadline. Its deadline ends it `done` when it has at least one read, else `timeout`.

- [ ] **Step 1: Write the failing tests** (`stream_test.go`, over `internal/testdb`, with a fake `Stream`):

```go
func TestAStreamCallTakesATimeoutPastTheSingleMax(t *testing.T)     // stream: timeout_s 1800 202; no stream: 1800 is 422
func TestStreamArgsRefuseAnOtherKey(t *testing.T)                   // {stream: true, x: 1}: 422 bad_args
func TestEachStreamReadIsARowWithItsSeq(t *testing.T)               // two reads: seq 1 and 2, one call
func TestASingleReadCallStillKeepsOneRead(t *testing.T)             // a second result read on a non-stream call is refused
func TestACallReadOnANonStreamCallIsRefused(t *testing.T)           // 422 not_a_stream
func TestTheConsumersReplyIsTheAnswer(t *testing.T)                 // Owns true: {read_id, say, ask}
func TestACallNoConsumerOwnsAnswersRead(t *testing.T)               // Owns false: say.text "Read"
func TestAConsumerErrorIs502AndKeepsTheRead(t *testing.T)           // 502 stream_failed; device_reads row stays
func TestAnAnswerReachesTheConsumer(t *testing.T)                   // call-answer: Answer(read, ask, option)
func TestACallReadAfterTheEndIsCallClosed(t *testing.T)
func TestAStreamsDeadlineWithReadsEndsDone(t *testing.T)            // outcome done, result {reads: 1}
func TestAStreamsDeadlineWithNoReadEndsTimeout(t *testing.T)
func TestAStreamResultTakesReadsAndNoRead(t *testing.T)             // {outcome: done, result: {reads: 2}}
func TestStartRefusesAsTheRouteDoes(t *testing.T)                   // offline, not_your_device, method_not_announced
func TestTheStreamRoutesNeedTheDeviceToken(t *testing.T)            // no token, a revoked token: 401
```

- [ ] **Step 2: Check they compile and fail where they can.** Run: `cd tools/go/core && go vet ./internal/devices/`. Expected: FAIL, undefined `Start`, `Stream`. The database tests run in CI's `go` job.

- [ ] **Step 3: The migration.** `device_calls.timeout_s` CHECK becomes `BETWEEN 1 AND 1800`. `device_reads` gets `seq integer CHECK (seq > 0)`. Drop the unique index `device_reads_call`; make `device_reads_call` again as `UNIQUE (call_id) WHERE seq IS NULL`, and `device_reads_call_seq` as `UNIQUE (call_id, seq) WHERE seq IS NOT NULL`. A comment names #8778 and Ruling D1.

- [ ] **Step 4: Implement.** Move `call()`'s body after its HTTP parse into `Start`, so the route and Go callers share one path. `checkArgs` takes the stream args for `nfc.read`. The read insert in `result()` becomes a helper that `call-read` uses with `seq` = the call's last `seq` + 1 under the call's row lock (`openCall`). `Public()` adds the two Exact routes beside `task-answer`. `expire()` ends a stream call by its reads as the Interfaces say. A nil `Stream` is the "Read" reply.

- [ ] **Step 5: Verify.** Run: `cd tools/go/core && gofmt -l ./internal/devices && go vet ./internal/devices/ && go build ./...`. Expected: no output, no error. The tests run in CI.

- [ ] **Step 6: Commit.** `git commit -m "feat(devices): an nfc.read that streams each tag until the person ends it (#8778)"`

### Task 2: K3 owed units (the back-order) and their later receive

**Files:**

- Create: `backend/scadbuddy/migrations/<ts>_invoice_lines_owed_units.sql`
- Create: `tools/go/core/internal/inventory/store/owed.go`, `owed_test.go`
- Modify: `internal/inventory/wire/invoices.go`, `store/invoice_lines.go`, `store/confirm.go`, `store/amend.go`, the invoice routes in `internal/inventory/routes/`, `backend/scadbuddy/inventory/purchasing_models.py`, the goldens `internal/inventory/activities/testdata/answers/purchasing/Invoice*.json`

**Interfaces:**

- Produces: `owed_units` on `wire.InvoiceLine` (a decimal string, `"0"` when none) and on `wire.InvoiceLineInput` (`*Decimal`, optional). `short_units` = billed − received − owed, when above 0. `unit_cost` = allocated cost / (received + owed).
- Produces: `POST /api/v1/inventory/invoices/{invoice_id}/lines/{line_id}/receive-owed`, `Idempotency-Key` required (428 without), body `{units: decimal > 0, adopt_ids?: [uuid], received_at?: date}`. Answer 200: the line as `wire.InvoiceLine`, with `made` holding what this receive made. Refusals: 404 `invoice_not_found`, `invoice_line_not_found`; 409 `invoice_not_confirmed`; 409 `more_than_owed` (with `owed_units`); the adopt refusals of the confirm.
- Python: `owed_units: Decimal` on `InventoryInvoiceLine`; `owed_units: Decimal | None = Field(default=None, ge=0, max_digits=20, decimal_places=6)` on the line input, and `received_units` takes `ge=0` with a validator that refuses 0 unless `owed_units` is above 0 (Go's rule).

- [ ] **Step 1: Write the failing tests.**

```go
func TestAnOwedLineCostsEachUnitOverReceivedAndOwed(t *testing.T)  // billed 3, received 1, owed 2, allocated 30.00: unit_cost 10.00; one unit made at 10.00
func TestAShortLineStillSpreadsOverWhatCame(t *testing.T)          // owed 0, received 2 of 3: unit_cost 15.00 (K3 ruling 4 unchanged)
func TestReceivedZeroNeedsOwed(t *testing.T)                        // received 0, owed 0: 422 bad_input; received 0, owed 3: taken
func TestReceivedAndOwedMayNotPassBilled(t *testing.T)              // received 2 + owed 2 of 3: 422 bad_input
func TestShortUnitsIsBilledLessReceivedAndOwed(t *testing.T)        // billed 5, received 2, owed 1: short_units "2"
func TestReceiveOwedTakesTheLinesUnitCost(t *testing.T)             // after the confirm above: receive 2: two units at 10.00; owed_units "0"; received_units "3"
func TestAReceiveOfMoreThanOwedIsRefused(t *testing.T)              // 409 more_than_owed, owed_units in the problem
func TestReceiveOwedAdoptsAnUncostedSpool(t *testing.T)             // adopt_ids [spool]: the spool takes the unit cost
func TestReceiveOwedRepeatsByItsKey(t *testing.T)                   // the same key and body: the first answer; another body: 422 idempotency_key_reused
func TestReceiveOwedOnADraftIsRefused(t *testing.T)                 // 409 invoice_not_confirmed
func TestARespreadKeepsTheOwedDenominator(t *testing.T)             // amend with respread: the owed line's stock re-costed over received + owed
```

Python (`backend/tests/inventory/test_purchasing_models.py`, a new file): `test_received_zero_needs_owed`, `test_owed_units_round_trips_from_go`.

- [ ] **Step 2: Check they fail.** Run: `cd tools/go/core && go vet ./internal/inventory/...` (FAIL: undefined) and `cd backend && uv run --frozen pytest tests/inventory/test_purchasing_models.py -v` (FAIL). The database tests run in CI.

- [ ] **Step 3: The migration.** `invoice_lines.owed_units numeric(20,6) NOT NULL DEFAULT 0 CHECK (owed_units >= 0)`. Replace the `received_units` CHECK (`> 0`) with `received_units >= 0` and a table CHECK `received_units IS NULL OR received_units > 0 OR owed_units > 0`. Find the CHECK's name in the K3 migration that made the column; drop it by that name.

- [ ] **Step 4: Implement.** `invoice_lines.go` reads and writes `owed_units` and checks Interfaces' rules. `confirm.go` and `amend.go` divide by received + owed and receive only `received`. `owed.go` `ReceiveOwed(ctx, tx, invoiceID, lineID, key string, in wire.ReceiveOwedIn, by Actor) (wire.InvoiceLine, error)`: the invoice and the line `FOR UPDATE`, `units` at most `owed_units`, the line's `unit_cost`, the same adopt and receive steps as `Confirmer.line` (`c.adopt`, `c.receive`), then `owed_units -= units`, `received_units += units`, under the store's idempotency (`store/idempotency.go`). Register the route beside the invoice routes, as a write that may answer 202 (`inventory_operation_get`), as the confirm does.

- [ ] **Step 5: The goldens and the Python mirror.** `go test ./internal/inventory/activities/ -run TestTheAnswersMatchTheirGoldenFiles -update` is a database test: let CI's `go` job run it, or run it on a machine with the test database. Edit `purchasing_models.py`. Then `cd backend && uv run --frozen pytest tests/inventory/test_purchasing_models.py -v && uv run --frozen ruff check . && uv run --frozen mypy`. Expected: PASS.

- [ ] **Step 6: Verify Go.** `cd tools/go/core && gofmt -l ./internal/inventory && go vet ./internal/inventory/... && go build ./...`. Expected: no output.

- [ ] **Step 7: Commit.** `git commit -m "feat(inventory): owed units on an invoice line, received later at the line's cost (#8778)"`

### Task 3: Core area `receive-scans`: the scan, its consumer and the match

**Files:**

- Create: `backend/scadbuddy/migrations/<ts>_receive_scans.sql`
- Create: `tools/go/core/internal/receiving/receiving.go` (the store and the routes), `match.go` (pure), `consumer.go` (`devices.Stream`), `match_test.go`, `receiving_test.go`
- Modify: `internal/tagreads/device.go` (`RecordDeviceRead`), `internal/invoiceparse/variant.go` (`IsVariant`), `internal/codes/resolve.go` and `backend/scadbuddy/codes/resolve.py` (`item_id` of a spool type), `tools/go/core/main.go` (the area; the devices store's `Stream`), `tools/go/core/README.md`, `backend/tests/fixtures/auth-vectors.json` when the route classes need it

**Interfaces:**

- Consumes: Task 1's `devices.Store.Start`, `devices.Stream`, `devices.Read`; Task 2's `owed_units`; `store.InvoiceGet` (the lines and their `variant_id`); `bambutag.Tag`.
- Produces:

```go
func (s *Reads) RecordDeviceRead(ctx context.Context, readID, actor, source string) (Recorded, error) // tagreads: fromDevice over Devices.ReadOf, then RecordMifare's path; source "app"
func IsVariant(s string) bool                                                                     // invoiceparse: the SKU pattern's first group, whole

// match.go, pure
type Line struct{ Position int; VariantID string; Refill bool; Room int } // Room: quantity (draft) or owed units (owed mode)
type Holder struct{ SpoolID, ItemID string; Costed, Archived, Received bool }
type Outcome string // matched, repeat, no_line, not_bambu, partial, received_before
func SameVariant(a, b string) bool                                   // Ruling 21: material part equal, colour part equal as letter + number with no leading zero ("B01" is "B1")
func Lines(tag bambutag.Tag, lines []Line) []int                     // positions whose VariantID is SameVariant as the tag's, when IsVariant
func Tally(lines []Line, reads []Assigned) (matched, expected int)   // each line counts at most its Room; a read on two lines counts toward their sum
func SayFor(o Outcome, lines []int, matched, expected int) devices.Say
func AskFor(read string, lines []Line, positions []int) *devices.Ask  // a refill or spool choice when positions hold both kinds, else nil
```

- Tables: `receive_scans (id, invoice_id → invoices ON DELETE CASCADE, mode text CHECK IN ('draft','owed'), run_id uuid NULL, device_id → devices ON DELETE CASCADE, call_id → device_calls ON DELETE SET NULL, started_by text, created_at, ended_at NULL, outcome text NULL, repeats int, partials int, not_bambu int)` with `UNIQUE (invoice_id) WHERE ended_at IS NULL`; `receive_reads (id, invoice_id → invoices ON DELETE CASCADE, scan_id → receive_scans ON DELETE CASCADE, seq, at, tray_uid text NOT NULL, tag_uid text NOT NULL, tag_id uuid NULL, tag_read_id uuid NULL, device_read_id → device_reads ON DELETE SET NULL, variant_id text NULL, colour text NULL, lines int[] NOT NULL, choice int NULL, UNIQUE (invoice_id, tray_uid))`. The decoded fields live on the row, so a device call's retention sweep does not lose them.
- Routes (area `receive-scans`, class `api`, person or delegate as the devices call route: `on_behalf_of`):
  - `POST /api/v1/inventory/invoices/{invoice_id}/receive-scans`, body `{device_id, run_id?, timeout_s?, on_behalf_of?}` → 201 `{scan_id, call_id, mode, expected}`. A draft is mode `draft` and needs `import_run_id` equal to `run_id` (409 `not_claimed`); a confirmed invoice with owed units is mode `owed`; else 409 `nothing_to_receive`. No line with a variant to scan for: 409 `nothing_to_receive`. An open scan: 409 `scan_open` with `scan_id`. The devices refusals pass through with their `reason`. The call is `nfc.read` `{stream: true, title: "Receive invoice <number>"}`, `timeout_s` default and at most `devices.StreamMaxTimeout`, caller kind `flow` when `run_id` is set.
  - `GET /api/v1/inventory/receive-scans/{scan_id}?wait_s=0..100` → `{scan: {id, invoice_id, mode, state, call_outcome, call_error, created_at, ended_at, repeats, partials, not_bambu}, tally: {matched, expected}, reads: [{id, seq, at, tray_uid, tag_uid, tag_id, variant_id, colour, lines, choice, holder: {spool_id, item_id, costed, archived, received} | null}]}`. `state` is `scanning`, `ended` (the call ended `done` or by its deadline) or `failed` (`error`, `cancelled`, `offline`, `timeout` with no read). `reads` are every read of the invoice (Ruling D12), oldest first, each `holder` read now. With `wait_s` it holds while `scanning`, until the call ends or `wait_s` passes. A read sets `ended_at` and `outcome` once the call has ended.
- The consumer: `Owns` is a `receive_scans` row with that `call_id`. `Read` calls `RecordDeviceRead` (actor the scan's `started_by`), then: a MIFARE Classic read with no tray UID or no variant is `partial` (counted, no row); another tech is `not_bambu`; an insert that conflicts on (invoice, tray UID) is `repeat`; a holder already on an invoice line is `received_before`; else the row with `Lines(...)`, and `no_line` when it is empty. The reply is `SayFor` and `AskFor`. `Answer` sets `choice` to the chosen option's position.

- [ ] **Step 1: Write the failing tests.** `match_test.go` (pure, no database):

```go
func TestThePhonesOwnDumpJoinsItsSKU(t *testing.T) {
    // decode ../bambutag/testdata/dc999be3.txt as bambutag_test.go reads it: VariantID "A00-N0"
    // invoiceparse.VariantID("A00-N0-1.75-1000-SPL") is "A00-N0": Lines gives that line's position
}
func TestEachGuideDumpsVariantFitsTheSKUPattern(t *testing.T)   // every testdata/*.json variant_id: IsVariant true
func TestAZeroPaddedColourJoinsItsSKU(t *testing.T)             // Ruling 21: tag "A00-B01" joins SKU variant "A00-B1"; "A00-Y02" joins "A00-Y2"; "A00-B01" does not join "A00-B10" or "A01-B1"
func TestABundleSKUJoinsNoLine(t *testing.T)                     // a SKU outside the variant pattern (a bundle's "A00-CMYK-…"): IsVariant false, so its tags are no_line
func TestAVariantOnNoLineIsNoLine(t *testing.T)
func TestAVariantOnASpoolAndARefillLineAsksWhich(t *testing.T)  // AskFor: options "With spool (line 2)", "Refill (line 3)"
func TestTheTallyCountsEachLineToItsRoom(t *testing.T)          // room 2, three reads: matched 2 of expected 2
func TestAnOwedScanExpectsTheOwedUnits(t *testing.T)            // Line.Room from owed units
func TestSayIsShortEnoughForTheCallScreen(t *testing.T)         // each text at most 200 runes
```

`receiving_test.go` (database, CI):

```go
func TestAScanStartsAStreamCallOnTheStartersDevice(t *testing.T)
func TestADraftNeedsTheRunsClaim(t *testing.T)                   // import_run_id another run: 409 not_claimed
func TestAConfirmedInvoiceWithNothingOwedIsNothingToReceive(t *testing.T)
func TestASecondOpenScanIsScanOpen(t *testing.T)
func TestTheSameTagTwiceIsARepeat(t *testing.T)
func TestTheOtherSideOfASpoolIsARepeat(t *testing.T)            // a second UID, the same tray UID: repeat; the tag gains the UID (tagreads)
func TestAReadWithoutBlockNineAsksForAnotherTap(t *testing.T)   // partial: no row, say "Tap it again"
func TestANonBambuTagIsNotBambu(t *testing.T)
func TestAHolderOnAnInvoiceLineIsReceivedBefore(t *testing.T)
func TestAnAnswerSetsTheChoice(t *testing.T)
func TestTheViewListsEveryReadOfTheInvoice(t *testing.T)        // two scans: both scans' reads
func TestWaitHoldsUntilTheCallEnds(t *testing.T)                 // wait_s 5, the call ends at 1 s: state ended within the wait
func TestAnotherPersonCannotReadTheScan(t *testing.T)           // 404 scan_not_found
func TestASpoolTypeCodeResolvesWithItsItem(t *testing.T)        // internal/codes: T-<n> answers item_id
```

Python: `backend/tests/codes/test_resolve.py` gains `test_a_spool_type_resolves_with_its_item` (a database test: CI).

- [ ] **Step 2: Run the pure tests and see them fail.** Run: `cd tools/go/core && go test ./internal/receiving/ -run 'Dump|Variant|Ask|Tally|Owed|Say' -v`. Expected: FAIL, the package has no `Lines`.

- [ ] **Step 3: Implement `match.go`, then the rest.** `IsVariant` uses `filamentSKURe`'s first group. `RecordDeviceRead` reuses `fromDevice`'s field building over `Devices.ReadOf` (the consumer checked the call). The holder: the spool bound to the read's tag (`filament_tag_uids` → the tag's open binding → `filament_spools`), its item (`stock_units.item_id`, else its type's `item_id`), `costed` as `candidates.go` `adoptSQL` computes it, `archived`, `received` when the spool or its unit has an `invoice_line_id`. In `main.go`, the devices store built for area `devices` gets `Stream` = the receiving consumer whenever the KEK is there (the consumer's tables exist with the migration; `Owns` is false for every other call); the area `receive-scans` serves only the two routes.

- [ ] **Step 4: Run the pure tests.** Same command as Step 2. Expected: PASS. Then `gofmt -l . && go vet ./... && go build ./...` in `tools/go/core`, and `cd backend && uv run --frozen ruff check scadbuddy/codes && uv run --frozen mypy`. The database tests (Go and Python) run in CI.

- [ ] **Step 5: Commit.** `git commit -m "feat(core): receive scans match each Bambu tag to an invoice line (#8778)"`

### Task 4: Agent tools for the scan and the owed receive

**Files:**

- Create: `agent/src/api/receiving.ts` (hand-written types: `pnpm gen:api` exports Python's OpenAPI only), `agent/src/tools/receiving.ts`
- Modify: `agent/src/tools/purchasing.ts` (`invoice_receive_owed`; `owed_units` in `invoice_upsert`'s line schema and its description), `agent/src/tools/index.ts` (register), `agent/src/tools/coverage.ts` only if the coverage test asks
- Test: `agent/test/receiving.test.ts`, `agent/test/purchasing.test.ts`

**Interfaces:**

- Consumes: Task 3's routes; Task 2's route; `onBehalfOf` and `deviceOk`'s problem handling from `tools/devices.ts`.
- Produces:
  - `receive_scan_start({invoice_id, device_id, timeout_s?})`, `write`, `routes: []`. Refused (`ToolError`) outside a flow run. Sends `run_id` from `ctx.flowTurn.run_id` (never from the input) and `on_behalf_of`. Answers the route's body. Errors name the route's `reason` (`not_claimed`, `nothing_to_receive`, `scan_open`, `offline`, `not_your_device`, `method_not_announced`, `no_delegation`); a 404 with no reason says the area `receive-scans` is off.
  - `receive_scan_get({scan_id, wait_s?: 0..100})`, `read`, `routes: []`. Answers the view as it came. Its source line says the reads are what tags in the person's hands said.
  - `invoice_receive_owed({invoice_id, line_id, units, adopt_ids?, received_at?})`, `write`, sends `idempotencyKey(ctx)`; follows a 202 as `invoice_confirm` does (`isStillRunning`).

- [ ] **Step 1: Write the failing tests.**

```ts
it('receive_scan_start takes the run id from the call, never from the input')
it('receive_scan_start refuses outside a flow run')
it('receive_scan_start names the route reason')                // 409 not_claimed
it('receive_scan_start says the area is off on a 404 with no reason')
it('receive_scan_get passes wait_s and answers the view')
it('receive_scan_get caps wait_s at 100')                       // zod refuses 101
it('invoice_receive_owed sends an Idempotency-Key and follows a 202')
it('invoice_upsert takes owed_units on a line')
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd agent && pnpm exec vitest run test/receiving.test.ts`, then `pnpm exec vitest run test/purchasing.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.** Follow `tools/devices.ts` for the delegate fields and problem handling, and `tools/purchasing.ts` `invoice_proposal` for a hand-typed Go route.

- [ ] **Step 4: Run the tests.** Same commands, then `pnpm lint && pnpm typecheck`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(agent): receive scan tools and invoice_receive_owed (#8778)"`

### Task 5: The flow's receive mode

**Files:**

- Modify: `backend/scadbuddy/inventory/invoice_import_flow.py` (`INPUTS_SCHEMA`, `SCRIPT`, `INVOICE_IMPORT_FLOW.description`)
- Create: `backend/tests/fixtures/invoice_import/receive_draft.json`, `receive_scan.json`, `receive_owed.json` (synthetic: made-up ids, UIDs and amounts)
- Test: `backend/tests/flows/test_invoice_import_flow_sandbox.py`, `backend/tests/flows/test_invoice_import_flow.py`

**Interfaces:**

- Consumes: Task 4's tools; `device_list`, `filament_spool_bind_tag`, `filament_code_resolve`; the import's own tools.
- Produces: input `receive` (`{"type": "boolean", "title": "Receive by RFID", "default": false}`). The result gains `bound: [{spool_id, tray_uuid}]`, `unbound: [{tray_uuid, spool_id, reason}]`, `label_spool_ids: [uuid]`, `owed: [{position, owed_units}]`, `scan: {matched, expected} | null`, and the outcome `received` (owed mode). Fix round 2 adds `counted: {matched, expected} | null` (Ruling T5-19) and lets `owed` be null (Ruling T5-20). The pure functions, each top-level with no host call:

```python
def rfid_positions(lines, mode): ...            # positions with a variant_id; in owed mode only those with owed units
def assign(lines, reads, mode): ...             # -> (assigned, asks): per position {"new": [read ids], "adopt": [spool ids]}; asks of kind no_line, refill_count, over, holder
def apply_no_line(assigned, ask, answer): ...
def apply_refill_count(assigned, ask, answer): ...   # tap order
def apply_over(assigned, ask, answer): ...
def apply_holder(assigned, ask, answer): ...
def walk(lines, assigned, mode): ...            # -> asks of kind scan_again (once), came, type, in line order
def apply_came(line, assigned, answer, mode): ...    # sets received_units and owed_units (draft) or the units to receive (owed); None when nothing came and nothing is owed
def receive_summary(number, lines, assigned, zero, mode): ...  # CONFIRM and its context: a text block and one table
def bind_plan(stored_lines, assigned, reads): ...    # -> [{spool_id, tray_uuid, tag_uid}], new reads onto the spools each line made, in order
def label_spools(stored_lines, plan): ...       # spools made with no tag
```

- [ ] **Step 1: Write the failing tests.** Sandbox (Monty), with the fixtures:

```python
def test_reads_fill_their_lines_and_count_to_each_room() -> None
def test_a_variant_on_no_line_is_asked_once_per_variant() -> None
def test_a_spool_and_refill_variant_without_a_choice_is_asked_as_a_count() -> None
def test_a_choice_at_the_tap_needs_no_question() -> None
def test_more_new_tags_than_the_quantity_are_asked_as_extras() -> None   # yes: received_units quantity + extras
def test_an_uncosted_holder_is_adopted_with_no_question() -> None
def test_a_costed_or_archived_holder_is_asked() -> None
def test_a_holder_of_another_item_is_left_out() -> None                    # named in the summary (Ruling 13 below)
def test_a_line_that_only_proposes_takes_the_holders_item() -> None
def test_an_rfid_line_adopts_by_tag_only() -> None                        # tagless candidates of that line: not adopted
def test_the_walk_asks_each_line_without_rfid_and_each_line_under() -> None   # an expense line: not asked
def test_came_and_back_ordered_set_received_and_owed() -> None             # quantity 3, 1 read, came 1, back 1: received 2, owed 1
def test_nothing_came_and_nothing_owed_is_none() -> None
def test_bind_plan_puts_each_new_tag_on_a_spool_its_line_made() -> None
def test_label_spools_are_the_made_spools_with_no_tag() -> None
def test_the_owed_mode_counts_only_owed_units() -> None
```

Run (faked tools, as the import's tests fake them):

```python
async def test_receive_mode_on_a_draft_with_lines_keeps_them() -> None      # no invoice_proposal call; the lines stay
async def test_one_callable_device_is_used_with_no_question() -> None
async def test_no_callable_device_asks_then_lists_again() -> None
async def test_the_scan_waits_with_receive_scan_get_until_it_ends() -> None # wait_s 100 per call
async def test_an_empty_scan_asks_before_the_walk() -> None                 # "Scan again", "Go on without the scan", "Stop"
async def test_an_old_app_says_update_the_app() -> None                     # call_error starts "bad_args": the question says so
async def test_every_receive_question_but_the_device_one_is_people_only() -> None
async def test_one_confirm_then_one_bind_per_new_tag() -> None
async def test_a_failed_bind_is_listed_and_the_confirm_is_not_sent_again() -> None
async def test_nothing_came_and_nothing_owed_leaves_the_draft() -> None     # left_as_draft, reason line_not_received:<position>
async def test_owed_mode_receives_each_line_and_binds() -> None             # invoice_receive_owed per line; outcome received
async def test_import_mode_is_unchanged() -> None                           # receive false: no device, scan or bind call
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd backend && uv run --frozen pytest tests/flows/test_invoice_import_flow_sandbox.py -v`, then `uv run --frozen pytest tests/flows/test_invoice_import_flow.py -v`. Expected: FAIL.

- [ ] **Step 3: Write the receive steps into `SCRIPT`.** With `receive` false, the script is the import as it is. With `receive` true:
  1. `invoice_get`. A confirmed invoice with no owed units ends `confirmed`; with owed units it takes the owed path (step 9).
  2. The claim, as the import.
  3. A draft whose `line_count` is above 0 keeps its lines: no proposal, no supplier, colour, header or lines write; `proposed` is built from the stored lines. Else the import's path to the lines write.
  4. `invoice_candidates` and `decide`, with the RFID positions taking no tagless adoption and no costed question (Ruling 12 below); the import's item and part questions.
  5. The device: `device_list`, the callable ones that list `nfc.read`. One: it. Several: an enum of their names. None: `prompt("Open the ScadBuddy app on your phone", CONFIRM)` (not `people_only`), then list again, at most `DEVICE_TRIES` (3) times, then end `left_as_draft` with `no_device`.
  6. The scan: `receive_scan_start`; then `receive_scan_get` with `wait_s` 100 while `state` is `scanning`, at most `SCAN_WAITS` (20). A `failed` scan, or an ended one with no read of this invoice, asks "Scan again" / "Go on without the scan" / "Stop" (`people_only`); a `call_error` that starts `bad_args` adds "Update the ScadBuddy app on the phone" to the question's text. Stop ends `left_as_draft` with `scan_stopped`.
  7. `assign`, then each ask in the order no_line, refill_count, over, holder (`people_only`). Then `walk`: when an RFID line is under its room, one "Scan again" / "Go on" question first (scan again goes back to step 6 with the same device); then one question per walked line. A `type` ask is a `scan` field with `expects: ["spool_type", "item"]` and an enum fallback "It is a part"; `filament_code_resolve` turns the code into the line's `item_id` (Task 3's `item_id`). `apply_came` returning None ends `left_as_draft` with `line_not_received:<position>`.
  8. `invoice_upsert` with the lines (adopt ids, `received_units`, `owed_units`, items); the import's $0 questions; `receive_summary` as the confirm task; `invoice_confirm` as the import sends it; then `invoice_get`, `bind_plan`, one `filament_spool_bind_tag` per entry (kind `bambu_mifare`, `tray_uuid`, `tag_uid`), a failed one tried once more, then in `unbound`. The result as in Interfaces.
  9. Owed path: no claim (a confirmed invoice takes none); steps 5 to 7 in mode `owed`; a summary task (`people_only`); `invoice_receive_owed` per line with units to receive; `bind_plan` on each answer's `made`; outcome `received`.
  Update the module docstring and `INVOICE_IMPORT_FLOW.description` for the receive mode.

- [ ] **Step 4: Run the tests.** Same commands as Step 2, plus `tests/flows/test_builtin_flow_sandbox.py` and `tests/flows/test_order_fulfilment_flow.py`, one at a time. Expected: PASS. Then `uv run --frozen ruff check . && uv run --frozen ruff format --check . && uv run --frozen mypy`.

- [ ] **Step 5: Commit.** `git commit -m "feat(inventory): the invoice-import flow receives a delivery by RFID (#8778)"`

### Task 6: The phone: the stream read

**Files:**

- Modify: `app/ScadBuddy/DeviceProtocol.cs`, `app/ScadBuddy/Platforms/Android/DeviceMethods.cs` (`NfcRead` branches to a stream read; `CallScreen` gains the tally line, Done, and up to four choice buttons), `app/ScadBuddy.Tests/DeviceProtocolTests.cs`, `app/CLAUDE.md` (the stream, its phone check by hand)

**Interfaces:**

- Consumes: Task 1's routes and args.
- Produces (pure, in `DeviceProtocol`):

```csharp
public static (bool Stream, string? Title, string? Bad) ReadArgs(JsonObject args);   // {} or {stream: true, title?}; else Bad "bad_args: …"
public static StreamReply? ReplyOf(JsonNode? body);                                  // {read_id, say{text, detail?}, ask?{id, question, options}}; null when malformed
public static JsonObject StreamResult(int reads);                                    // {outcome: "done", result: {reads}}
public static JsonObject AnswerBody(string readId, string askId, int option);
public sealed class StreamSeen { public bool Take(string uid); public void Forget(string uid); } // a UID sent once per call; forgotten after a failed post
```

- [ ] **Step 1: Write the failing tests** (`DeviceProtocolTests.cs`):

```csharp
[Fact] public void ReadArgsTakeEmptyAndStream()
[Fact] public void ReadArgsRefuseAnOtherKey()
[Fact] public void ReplyOfReadsSayAndAsk()
[Fact] public void ReplyOfRefusesFiveOptions()
[Fact] public void StreamResultCountsTheReads()
[Fact] public void StreamSeenSkipsAUidItHasSent()
[Fact] public void AFailedReadIsForgottenSoTheNextTapSends()
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd app/ScadBuddy.Tests && dotnet test --filter DeviceProtocolTests` when the .NET SDK is installed; else push and read CI's `android` job. Expected: FAIL.

- [ ] **Step 3: Implement.** The stream read keeps the screen on while it runs (MAUI `DeviceDisplay.Current.KeepScreenOn`), and turns it off in `finally`. Per tap: `StreamSeen.Take(uid)` false → say "Already read"; else read with resume as `NfcRead` does, upload the dump, post `call-read`, show `say` on the tally line; a 502 or a transport failure forgets the UID and says "Not sent: tap it again". An `ask` shows its options as buttons; a press posts `call-answer`; a tap while a choice is open is read, and its own choice waits behind the open one. Done ends the call with `StreamResult(n)`; cancel ends it `cancelled` as today; at the deadline the call ends as Task 1 says. The single read is unchanged.

- [ ] **Step 4: Run the tests.** Same command as Step 2. Expected: PASS. The Android build is CI's `android` job.

- [ ] **Step 5: Write the phone check by hand in `app/CLAUDE.md`.** With a paired phone in front: start a receive from an invoice page; tap a boxed Bambu spool (the tally moves); tap it again (Already read); tap its other side (Already read); lift a tag at once (Tap it again); answer a refill or spool choice; press Done (the run goes on).

- [ ] **Step 6: Commit.** `git commit -m "feat(app): a streaming nfc.read with a tally and choices on the call screen (#8778)"`

### Task 7: The invoice page: Receive by RFID, owed units, the result

Load the `frontend-design` skill first, and use the UI kit (`ui-guard`).

**Files:**

- Modify: `frontend/src/components/inventory/purchasing/InvoiceFlowImport.tsx`, `InvoiceFlowImport.test.tsx`, `InvoiceLinesTable.tsx`, `InvoiceLinesTable.test.tsx`, `frontend/src/api/purchasing.ts` (`owed_units`, `InvoiceImportEnd`'s new fields, the outcome `received`), `frontend/src/mocks/features/purchasing.ts`, `frontend/src/mocks/features/flows.ts`, `frontend/e2e/purchasing.spec.ts`

**Interfaces:**

- Consumes: the built-in flow by its version (T8-4), `invoiceImportGrant` as Ruling T5-14 left it (it admits `invoice_receive_owed` of the invoice; Ruling T4-6), Task 5's result, Task 2's `owed_units`.
- Produces: "Receive by RFID" beside "Import", which starts the same flow version with `{invoice_id, receive: true}` and the same grant. Shown for a draft with lines or a PDF, and for a confirmed invoice with owed units; hidden while a run or a session holds the import, as Import is (T8-3).

- [ ] **Step 1: Write the failing tests.**

```ts
it('shows Receive by RFID for a draft with lines')
it('shows Receive by RFID for a confirmed invoice with owed units only')
it('starts the built-in flow with receive true and the import grant')
it('lists the tags that were not bound')                 // result unbound: tray UUID and spool, "Bind it on the spool's page"
it('links the spools to label to the Labels page')       // /filament/labels?ids=<label_spool_ids>
it('says what the received outcome received')
it('shows owed units on a line and edits them')          // InvoiceLinesTable: "2 owed"; the editor sends owed_units
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd frontend && pnpm gen:api && pnpm exec vitest run src/components/inventory/purchasing/InvoiceFlowImport.test.tsx`, then the `InvoiceLinesTable.test.tsx` file. Expected: FAIL.

- [ ] **Step 3: Implement.** The mocks add a run that ends `confirmed` with one `unbound` and one label spool. Add one mocked e2e case to `e2e/purchasing.spec.ts` (press Receive by RFID, answer the confirm task, see the bound count and the labels link); it runs in CI's `frontend-e2e`.

- [ ] **Step 4: Run the tests.** Same commands, then `pnpm lint && pnpm typecheck`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(inventory): Receive by RFID on the invoice page (#8778)"`

### Task 8: Docs and the deploy note

**Files:**

- Modify: `docs/features/inventory.md` (receive by RFID: the scan, the questions, the walk, owed units and their later receive, the tools), `docs/features/flows.md` (the import flow's receive mode), `tools/go/core/README.md` (area `receive-scans`, its routes; the devices stream routes), `backend/CLAUDE.md` (the flow's receive mode beside `inventory/invoice_import_flow.py`), `agent/CLAUDE.md` (the tools, beside the device tools), `plugins/scadbuddy/skills/purchasing/SKILL.md` (`invoice_receive_owed`, `owed_units`)

- [ ] **Step 1: Write the docs.** Name files and symbols; no counts or line numbers. Say in `docs/features/inventory.md` that the phone reads through the box (the owner, 2026-12-04, #8778), that the tally is on the phone only, and that labels print from the Labels page.

- [ ] **Step 2: Check them.** Run: `npx markdownlint-cli2@0.20.0 docs/features/inventory.md docs/features/flows.md tools/go/core/README.md backend/CLAUDE.md agent/CLAUDE.md app/CLAUDE.md` and `.github/scripts/lint-plugin.sh`. Expected: no error.

- [ ] **Step 3: Commit.** `git commit -m "docs: receive a delivery by RFID (#8778)"`

- [ ] **Step 4: The deploy, after the merge.** In eh-homelab/clusters: add the two Exact paths `/api/v1/devices/call-read` and `/api/v1/devices/call-answer` to the SSO host's public device routes, with a server-side dry run of the changed Ingress before the merge (devices spec G8); add `receive-scans` to `SCADBUDDY_CORE_AREAS` only after the pinned core image has it. Check the rollout by the pods' images (memory note "Confirm rollout by pod images"), then do the phone check of Task 6 Step 5. During the rollout, a core pod from before Task 2 ignores `owed_units` (its `decode` drops an unknown field) and has no `inventory.InvoiceReceiveOwed`: do not record a back-order or receive owed units until every core pod runs the new image (check the pods' images; review M2).

---

## Rulings

The design's rulings D1 to D12 hold. These add the plan's decisions.

- Ruling 1 (D1): One streaming `nfc.read` with `{stream: true, title}`, up to 1800 s, ended by the phone's Done; each tag's read posted to `POST /api/v1/devices/call-read?call=`, answered by the call's consumer with the tally — no run round trip per tag and no `ProjectWorkflow` change; repeated single reads lose taps between calls and cost an activity per tag — cost if wrong: a route pair, a migration and a phone branch to remove.
- Ruling 2 (D2): The stream goes to core's area `receive-scans` as the call's consumer, which records each read through `tagreads` and keeps `receive_reads`; the run waits with `receive_scan_get` (`wait_s` 100, under `_TOOL_TIMEOUT`) and reads every read once at the end — the devices area stays generic behind a hook — cost if wrong: a 30-minute scan is up to 18 waits in the run's history.
- Ruling 3 (D3): The server decodes; one `receive_reads` row per invoice and tray UID; a repeat, either side of a spool, writes no row; a read without block 1 or 9 asks for another tap; the phone also skips a UID it already sent in the call — cost if wrong: none known.
- Ruling 4 (D4): The join is variant id equality only, checked by `TestThePhonesOwnDumpJoinsItsSKU` over the owner's phone dump and by the controller's read-only count on prod; no colour check — the variant names material and colour, and a colour lookup is a Python call per tag — cost if wrong: a mislabelled tag joins the line its label names.
- Ruling 5 (D5): The ambiguity questions are no line (per variant), over quantity (per line, as K3 free units), refill or spool (at the tap; else a count per variant after the scan, in tap order) and a costed or archived holder (per spool); each is `people_only` — cost if wrong for the tap-order rule: two identical-colour spools swap a refill's and a spool's cost and empty weight.
- Ruling 6 (D6): The walk asks one line at a time: came and back-ordered, the rest short; one "Scan again" first when an RFID line is under; expense lines are not walked — cost if wrong: more taps.
- Ruling 7 (D7): Back-order is K3's new `owed_units`, costed over received plus owed, received later by `receive-owed` and by the flow's owed mode; `received_units` 0 only with owed above 0 — the smallest state that keeps each unit's cost right; K3 had none — cost if wrong: a migration, the confirm's and the amend's denominator, one route.
- Ruling 8 (D8): One summary task, the one granted `invoice_confirm`, then one `filament_spool_bind_tag` per new tag onto a spool its line made; a failed bind tried once more and listed — the confirm is never sent twice (#8774 Ruling D4) — cost if wrong: a person binds a listed tag by hand.
- Ruling 9 (D9): The start is the invoice page (and the app's WebView of it); the grant is Import's, unchanged; no new `BUILTIN_GRANT_TOOLS` entry; the device is chosen in the run — one grant holder, the most secure option — cost if wrong: none known. (The `BUILTIN_GRANT_TOOLS` part is replaced by Ruling T4-6.)
- Ruling 10 (D10): `receive_scan_start` runs in a flow run only, takes the run id from the call, needs the import claim on a draft, allows one open scan per invoice, and calls only the starter's device — cost if wrong: the assistant cannot scan in a session.
- Ruling 11 (D11): The flow prints no label; the page links the spools to the Labels page and its remembered choices — cost if wrong: one more press.
- Ruling 12: In receive mode an RFID line adopts only the spool its tag is bound to; its tagless candidates are not adopted and not asked — the tag in the box says which spool came — cost if wrong: a tagless, uncosted spool of that colour stays uncosted beside the new one.
- Ruling 13: A holder whose spool is another named item than its line's is left out (not adopted, its tag not bound) and named on the summary; a line that only proposes a type takes the holder's item — Go's confirm refuses stock of another item — cost if wrong: a person binds that tag by hand.
- Ruling 14: The code resolve answers `item_id` for a spool type, in Go and Python, so a scanned `T-` label gives a line its item — Python's spool type has no item id — cost if wrong: one more field on one answer.
- Ruling 15 (D12): Reads belong to the invoice; a second scan or a second run sees them all — cost if wrong: a tag tapped by mistake in an earlier run is asked about again.
- Ruling 16: An app that predates the stream is found by its call failing `bad_args`, not by a capability flag — `Methods` is a closed list and a flag would change pairing — cost if wrong: one failed scan, whose question says to update the app.
- Ruling 17: A draft that already has lines keeps them in receive mode, with no proposal — the issue's "a draft … chosen from the drafts" includes one the assistant or a person filled — cost if wrong: such a draft is not re-read from its PDF.
- Ruling 18: The device questions: one callable phone is used with no question; several are an enum; none asks "Open the ScadBuddy app" (not `people_only`), which the phone gets as a task, and lists again up to three times — answering it on the phone brings the app to the front, which makes it callable — cost if wrong: one more tap.
- Ruling 19: The devices store always gets the receiving consumer when the KEK is set; the area `receive-scans` gates only its two routes — the consumer owns no call until a scan row names it — cost if wrong: none known.
- Ruling 20: The plan's later tasks depend on Tasks 1 to 3: execute them in order. Task 6 (the phone) may run after Task 1 in parallel with Tasks 2 to 5.

## Rulings by the controller (2026-12-05)

- Ruling 21 (the join check before Task 1, replaces the stop in "Before Task 1" for this finding): the read-only count on prod (2026-12-05, `scadbuddy-db-1`, `pg_is_in_recovery()` false, one `BEGIN READ ONLY` query over bound tags whose spool has an invoice line) compared 9 spools: 6 equal, 2 different, 1 SKU outside the variant pattern. Both differences are one format: the tag writes the colour part with a zero pad (letter, `0`, digit), and the SKU writes it without (letter, digit); material and colour agree. The bundle SKU is a lithophane bundle's, outside `invoiceparse.VariantID`'s pattern. So the join compares with `SameVariant` (material part equal; colour part equal as its letter and its number with no leading zero), not string equality, and a bundle's tags fall to the `no_line` question — the tags and the SKUs name the same product in two spellings, and a stop would wait on a question the data answers — cost if wrong: if Bambu Lab sells two variants whose colour parts differ only by a zero pad, a tag of one joins a line of the other (`TestAZeroPaddedColourJoinsItsSKU` pins the rule).
- Ruling 22: Tasks run one at a time, in order, Task 6 included (subagent-driven development dispatches no two implementers at once; Ruling 20's parallel start is not used) — cost if wrong: Task 6 starts later.
- Ruling T1-1: `call-read`'s read body uses `blob_key`, the shape `result`'s read takes; the phone (Task 6) posts `blob_key` — one parser for both routes — cost if wrong: none.
- Ruling T1-2: a stream call with no read ends by the deadline rule of other calls (`timeout`, or `offline` when the phone has gone); with reads it ends `done` with `{reads: n}` — cost if wrong: the run sees `offline` where it would see `timeout`; both are a failed scan.
- Ruling T1-3: a stream call's stored result is core's own count of its reads, not the phone's number — cost if wrong: none.
- Ruling T1-4: `call-read` is idempotent on the read's `blob_key` within its call: a post whose blob key the call already has a read of answers that read again (the same `read_id`, no second row, no second `device.tag_read`; the consumer is asked again, so Task 3's consumer answers a read it has already kept as that read, not as a repeat), and the phone (Task 6) retries a 502 or a lost reply by posting the same read again — the key is the SHA-256 of the dump's bytes, so a retry needs no header, column or index, and the check runs under the call's row lock — cost if wrong: two taps of one tag in one call that give the same bytes are one read, which the receive scan counts as one spool anyway (Ruling 3).
- Ruling T1-5: a foreign blob on `call-read` refuses that one read (422 `foreign_blob`) and leaves the stream open; `result` still ends a single read's call `error` — one bad post must not lose a scan of up to 30 minutes — cost if wrong: a device that keeps posting foreign blobs keeps its stream open until its deadline or the person's Done.
- Ruling T2-1: a line with `owed_units` above 0 gives its `received_units`; `null` beside owed units is refused (422 `bad_input`), not read as billed less owed — `null` keeps its one meaning, as billed — cost if wrong: a client sends `received_units` it could have left out.
- Ruling T2-2: an expense line owes no units (422 `bad_input`) — it receives nothing, and the walk skips it (D6) — cost if wrong: none known.
- Ruling T2-3: the receive's unknown line is 404 `invoice_line_not_found`, the links' code, so one refusal has one code (fix round 1, review I1) — Tasks 4 and 7 read this code — cost if wrong: none known.
- Ruling T2-4: `Confirmer.ReceiveOwed(ctx, tx, invoiceID, lineID, shop, in, by)` takes the shop's currency in place of the key: the activity's `store.Write` keeps the key's idempotency, and `Confirmer.receive` needs the shop. It refuses as the amend's new lines do (`receivable`: `invoice_supplier_archived`, `invoice_currency`) and as the confirm does for an archived item (`invoice_line_refused`) — the owed units are stock the confirm would have received — cost if wrong: a receive from an archived supplier waits until it is restored.
- Ruling T2-5: a receive appends its adopted ids to the line's `adopt_ids`, and its answer's `made` holds only the lots and units this receive made or adopted (the line's made after, less the made before) — the line keeps one list of what it adopted, and the CHECK `invoice_lines_adopt_ids` holds because `received_units` grows in the same update — cost if wrong: none known.
- Ruling T2-6: with no `received_at`, the units come today: a lot or a unit is received when the receive runs, and a term starts on today's date (UTC); the line's own `received_at` is not used — owed units come later than the line's other units — cost if wrong: a person sends `received_at`.
- Ruling T2-7: before the API's migration (`store.OwedMigration`), core reads each line's owed units as 0 (`to_jsonb`, as `devices` reads `seq`), writes a line that owes nothing as before, refuses a line that owes with 503 `owed_units_unavailable`, and refuses a receive with 409 `more_than_owed` (`owed_units` "0") before any write names the column (`TestOwedUnitsBeforeTheirMigration`) — cost if wrong: a 503 is kept as its key's answer, so a retry needs a new key.
- Ruling T2-8: the tests that need the database are `activities/owed_test.go` (the invoice fixture is there); `store/owed_test.go` holds the rules that need none — cost if wrong: none.
- Ruling T2-9: `inventory.InvoiceReceiveOwed` has no golden file of its own (`register_test.go` `owedNames`): its answer is an `InvoiceLine`, whose shape the `Invoice*.json` goldens hold — cost if wrong: one more file to add by hand later.
- Ruling T2-10: this task keeps CI green outside its file list: the frontend mock (`mocks/features/purchasing.ts`) takes `owed_units` as Go does and its test fixtures carry `owed_units`, the spool page's Python read (`filament/spools.py`) divides by received plus owed, and `agent/src/tools/coverage.ts` lists the route as `NOT_A_TOOL` until Task 4's `invoice_receive_owed`, whose check refuses a route both mapped and allowlisted, so Task 4 must drop that entry — cost if wrong: Task 4 removes one entry.
- Ruling T3-1: every refusal of area `receive-scans` carries `code`; one that `devices.Store.Start` answers keeps its `reason` and gains a `code` equal to it — Tasks 4 and 7 read one key for the area's own refusals and the devices' — cost if wrong: none known.
- Ruling T3-2: a `received_before` read keeps its `receive_reads` row (with its lines), and the tally leaves it out — so a second tap of it is a repeat and the run can name it on the confirm task (D5) from the scan's reads — cost if wrong: Task 5 filters reads whose `holder.received` is true, which it must do anyway.
- Ruling T3-3: `partial` is a Bambu read without block 1 or block 9, and a dump that `tagreads` refuses with 422 (blocks that do not decode, block 0 of another UID); `not_bambu` is a read that is not MIFARE Classic 1K (`tagreads.ErrNotMifare`, which records nothing: an NDEF read's history stays Python's) or whose block 1 or block 9 is blank — a missing block may come on the next tap, a blank one never does — cost if wrong: a tag that never decodes asks for another tap until the person moves on.
- Ruling T3-4 (its `gone` narrowed by Ruling T3-19): a scan's end is written when the scan is read (`GET`) or another start of its invoice finds it open: `ended_at` and `outcome` are its call's, or `gone` when the call's retention deleted the call first — the area runs no timer of its own — cost if wrong: a scan no one reads stays open in its row until the next read or start, which closes it.
- Ruling T3-5: the phone names a line by its position ("line N" is position N): `store/invoice_lines.go` `writeLines` stores positions from 1, as a person counts — cost if wrong: none known.
- Ruling T3-6: an owed scan matches only the lines that owe units, each with its whole owed units as its room — cost if wrong: a fractional owed unit is not scanned.
- Ruling T3-7: area `receive-scans` refuses to start without the KEK, as the consumer needs it (the dumps are in the sealed blob store); the consumer is the store of area `devices`, so the two are named together — a scan whose reads no consumer takes answers "Read" to every tap — cost if wrong: none known.
- Ruling T3-8: `item_id` is answered only for a spool type's typed code, and left out of every other answer (Go `omitempty`, Python `exclude_if`), so no other answer changes; a property value that names a type gives none — cost if wrong: a scanned GTIN of a type gives no item, which the type's code still gives.
- Ruling T3-9: `TestASpoolTypeCodeResolvesWithItsItem` is in `internal/codes/resolve_test.go`, the package it tests — cost if wrong: none.
- Ruling T3-10: a retried post of a read that kept no row (`partial`, `not_bambu`, `repeat`) is counted again — only a kept row is the read's record — cost if wrong: a counter one too high.
- Ruling T3-11: an ask's id is `line:<device read id>`; an answer with another id, or for a read whose lines no longer hold both kinds, sets nothing and still answers 204 — cost if wrong: a stale answer is lost, and the run asks it after the scan.
- Ruling T3-12 (replaced by Ruling T3-14): the start holds a transaction advisory lock on the invoice across `devices.Store.Start` and the scan's insert; a call whose insert then fails is a stream call no scan owns, which answers "Read" until its deadline — cost if wrong: one call with no scan, which the person ends.
- Ruling T3-13: core refuses at start an areas list naming `receive-scans` without `devices` — nothing else consumes the phone's stream reads; a misconfiguration fails loudly, and old pods keep serving during a bad rollout — cost if wrong: one crashloop on a wrong manifest.
- Ruling T3-14: the scan's row is written in the transaction that inserts its call (`devices.StartIn.Created`, run after the call's insert and before it is sent), under the invoice's advisory lock, with the claim, the lines and the open scan checked again there (once before `Start` too, to refuse before any device check); so the row commits with the call, a tap can never reach a call no scan names, and a refusal there rolls the call back; when the committed call is then not sent (`call_closed`, or a publish error that ends the call `error`), the start ends the scan at once as its call ended (`abandon`: `settle`, else `error`) and answers the refusal, so no open scan names an ended call — no test makes `send` fail, as no fake device or bus can cheaply — the review's minor 1: with the row in a later transaction, a tap in the window answered "Read" and was not kept — cost if wrong: a refusal of the claim or of `nothing_to_receive` comes after the devices refusals (an offline phone is named first).
- Ruling T3-15: a read is checked for a kept row again under the scan's `FOR UPDATE` in `keep`, so the phone's retry that overlaps its first post (both reach the consumer with one device read, as `call-read` consumes outside the call's lock) is answered as kept, with no repeat counted — the plain `kept` check before `RecordDeviceRead` stays, so a later retry records nothing again — cost if wrong: none known.
- Ruling T3-16: a 4xx refusal with no code and no `reason` (a body, a field or a query value that does not match: `crud` and `devices.CallerOf` validation) gets `code` `receive_scan_invalid`, through one wrapper on both routes (`coded`) — T3-1 says every refusal carries `code`, and the area's code names the area as `tagreads`' `*_invalid` codes do — cost if wrong: none known; the code is not in `routes/problems.go` `Codes`, so the frontend's problems test is unchanged, and Task 7 adds a message if it shows one.
- Ruling T3-17: a line's room is the whole units the delivery brings: in a draft its `received_units`, else its billed units (`quantity` × `pack_size`, `wire.InvoiceLine.BilledUnits`); in an owed scan its `owed_units`; a line with no room is left out in both modes, so a tag of its variant is `no_line` — this replaces the plan's "Room: quantity (draft)", which counted packs, and a draft's owed units are not in the box — cost if wrong: a draft line whose `received_units` was set to 0 reads its spools as "Not on this invoice".
- Ruling T3-18: `receive_scans.caller_kind` (person, assistant or flow; the starter's own kind, Ruling T3-21) is added to the migration `20261205T0152Z_receive_scans` in place — the file is on the feature branch only, never on `main` or a deployed database — cost if wrong: a database that applied the branch's first version lacks the column; drop its two tables and its ledger row.
- Ruling T3-19: when the call's retention deleted it before the scan was ended, the scan ends `done` if it has a read (a kept row, or a counted repeat, partial or not-Bambu read), else `gone` — a stream with a read ends `done` at its deadline, so its reads say it ran; this narrows T3-4's `gone` — cost if wrong: a scan whose person never pressed Done reads `ended`, as its deadline would have made it.
- Ruling T3-20: `GET …/receive-scans/{scan_id}` follows the devices read rule (`visibleTo`): a person reads a scan started for them; a delegate reads only one it started as its own caller kind (`caller_kind`) for the person it names — the review's minor 7; the starter's phone owner is the person, so the person rule matches `visibleTo`'s — cost if wrong: a delegate cannot read a scan another delegate kind started for the same person (the projects worker cannot read the agent's run scan, which the agent and the person read; Ruling T3-21).
- Ruling T3-21: `receive_scans.caller_kind` stores the starter's delegate kind as `devices.ViewerOf` answers it, before the `run_id` override, and `visible` compares like with like — the devices read rule stays strict, not loosened for scans with a `run_id` — cost if wrong: a flow's own reads are refused until fixed.
- Ruling T4-1 (replaced by Ruling T4-6): `invoice_receive_owed` is `write`, as the brief says, not `outward` as `invoice_confirm` is — the flow's owed path calls it once per line, the person already started the scan and answered its questions, and a receive only brings in units a confirmed invoice already owes (at most `owed_units`, one idempotent write) — cost if wrong: a person approves each line's receive; change `risk` to `outward` and the flow's tier check shows it.
- Ruling T4-2: `receive_scan_start` refuses outside a flow run with 403, as `invoice_import_claim` does, and its `timeout_s` is at most 1800 (core's `devices.StreamMaxTimeout`, 30 minutes) — core refuses a larger value anyway (`receive_scan_invalid`) — cost if wrong: the cap in the schema differs from core's; the model sees core's refusal instead.
- Ruling T4-3: the new tools' errors name core's `reason` or `code` only when it is in the tool's `NAMED` set (the area's codes and the devices reasons), so core's detail never becomes a code; a 404 with no named code says the area `receive-scans` is off — cost if wrong: a new core code reads as a bare HTTP status until it is added to `NAMED`.
- Ruling T4-4: `receive_scan_start` is listed in `touched.ts` `TOUCHES_NOTHING` with `invoice_receive_owed` (neither is a recorded resource kind) and `receive_scan_get` is `read`, so it needs no entry — cost if wrong: `touched.test.ts` fails on the missing name.
- Ruling T4-5: `plugins/scadbuddy/skills/purchasing/SKILL.md` names `invoice_receive_owed` in its tool list now (the plugin version is 0.1.72 in both copies); Task 8 writes the rest of the receive docs — cost if wrong: none.
- Ruling T4-6: `invoice_receive_owed` is `outward`, as `invoice_confirm` and `invoice_amend` are, and the built-in import flow gets it through `backend/scadbuddy/api/flows.py` `BUILTIN_GRANT_TOOLS` as it gets `invoice_confirm` — a chat call that makes stock needs the person's approval, and the flow stays unprompted — cost if wrong: one approval prompt per chat receive.
- Ruling T4-7: `receive_scan_start` sends no `Idempotency-Key`; a retry gets `scan_open` with the open scan's id, which the tool's hint explains — cost if wrong: one extra round trip on a retry.
- Ruling T5-1: the module keeps the script as `SOURCE`, and the flow registers `SCRIPT = stored_script(SOURCE)`: the same lines less the docstrings and the comment-only lines — receive mode took the script from 35 KB to 73 KB, over `flows/typecheck.py` `MAX_SCRIPT_BYTES` (64 KiB); stored, it is about 60 KB with every line of code kept — cost if wrong: the flow's page shows a script with no docstrings, and a checker's line number counts the stored lines.
- Ruling T5-2: `assign` answers `assigned` as `{lines: {"<position>": {new, adopt, extra}}, left, holders, checked, trays}`: the brief's per-position `{new, adopt}` is `assigned["lines"]`, keyed by the position as text so it is the same in Monty and in JSON — cost if wrong: none known.
- Ruling T5-3: a new pure function, `settle`, applies the holder rules (Rulings 12, 13, D5) to each read placed since its last call and gives the `over` and open `holder` asks; `assign` calls it, and the run calls it again after the `no_line` and `refill_count` answers, which place more reads — an over count is right only after those answers — cost if wrong: none known.
- Ruling T5-4: a costed or archived holder answered no keeps its read as a new tag: the bind moves the tag to the line's new spool — the tag is on the spool in the box — cost if wrong: the old spool loses its tag.
- Ruling T5-5: a `refill_count` answer gives the first taps to the refill lines and the rest to the spool lines; the default is the refill lines' room — Ruling 5 says tap order but not which kind first — cost if wrong: as Ruling 5's.
- Ruling T5-6: in mode `owed` the reads past a line's owed units are left out with no question — `receive-owed` refuses more than is owed (409 `more_than_owed`) — cost if wrong: a spare spool in the box is received by hand (an amend).
- Ruling T5-7: an owed-mode run that stops (no phone, a stopped scan, a line where nothing came and nothing is owed, a no on the summary, a refused receive) ends `confirmed` with its reason, not `left_as_draft`; with one receive or more it ends `received` — the invoice is confirmed either way — cost if wrong: Task 7 reads `confirmed` with a reason as "nothing received". (Replaced in part by T5-16: in owed mode a line where nothing came is no stop. A no on the summary has the reason `not_confirmed`.)
- Ruling T5-8: in receive mode the import's part question moves to the walk, after a `type` ask answered "It is a part" or with a code that gives no item (Ruling D6); `decide` never asks a part of a line that has an `item_id` (a stored line names its item) — cost if wrong: none known.
- Ruling T5-9: a start refused with `scan_open` waits on the open scan whose id the error names (Ruling T4-7); any other refused start is a failed scan, whose question names the code — cost if wrong: none known.
- Ruling T5-10: one run scans at most `SCAN_TRIES` (5) times, the empty-scan and the walk's "Scan again" together; past it an empty scan stops the run (`scan_stopped`) and the walk goes on (fix round 1: at the limit the empty-scan question offers only "Go on without the scan" and "Stop", and says the run scanned `SCAN_TRIES` times). "Go on without the scan" skips the walk's "Scan again". After a scan again, `assign` and its questions run again over every read of the invoice (Ruling 15) — bounds the run's history — cost if wrong: a question answered in the first round is asked again.
- Ruling T5-11: the phone: up to `DEVICE_TRIES` "Open the ScadBuddy app" questions, each followed by a list (so up to four lists); a no ends the run `no_device` at once — cost if wrong: one more question.
- Ruling T5-12: the receive result fields (`bound`, `unbound`, `label_spool_ids`, `owed`, `scan`) are in a receive run's result only, at every end; an import run's result is unchanged — cost if wrong: Task 7 reads them with a default.
- Ruling T5-13: a new tag past the spools its line made is in `unbound` with reason `no_spool`; an extra taken as a free unit makes its own spool, so this is a line the confirm made fewer spools for than its tags — cost if wrong: none known.
- Ruling T5-14: the invoice page's run grant (`frontend/src/api/purchasing.ts` `invoiceImportGrant`) admits `invoice_receive_owed` for this invoice only, beside `invoice_confirm`; fixed now, not in Task 7 — T4-6 needs it for the flow to stay unprompted — cost if wrong: owed lines wait for approval.
- Ruling T5-15: owed mode counts only reads at or after the scan's `created_at` — core keeps every read of the invoice, and an earlier delivery's tags must not be received again — cost if wrong: a re-tapped old tag in a new scan is not counted (the person taps a new tag).
- Ruling T5-16: owed mode receives 0 for a line with no read and goes on; it does not ask `back` — a partial delivery is the normal case — cost if wrong: none known. (It replaces T5-7 for this case.)
- Ruling T5-17: in T5-15, "the scan" is the run's first scan that answered a `created_at` (`receive_scan` `since`); a rescan's reads count too, and the times compare as `instant` writes them (`crud.Time` writes `...05Z` or `...05.000000Z`) — a rescan's tags are this delivery's — cost if wrong: none known; core answers `scan_open` only to the run whose scan it is, and another run's start gets `scan_held` (Ruling T7-7), so no run joins an earlier run's scan.
- Ruling T5-19: the receive result has `counted`, the run's own `{matched, expected}` over the reads it used, in owed mode (else null), beside core's `scan` tally — core's tally counts every read of the invoice, an earlier delivery's too (T5-15) — cost if wrong: Task 7 shows one tally where the other was meant. An owed run where nothing came of any line asks no summary and ends `confirmed` with the reason `nothing_came` (T5-7).
- Ruling T5-20: a draft whose confirm answered no lines, and whose `invoice_get` after it fails, ends `confirmed` with the reason `lines_unread: <error>`, binds no tag and lists none, and has `owed` null (not known); an owed run whose last `invoice_get` fails keeps its receives and binds, has `owed` null, and takes that reason when it has none — a tag listed `no_spool` and an empty `owed` would say something false — cost if wrong: the person binds the tags by hand from the spool pages.
- Ruling T5-18: the "match no line" question offers only the lines a tag can go on (`rfid_positions`) with room, and says a counted tag goes on a new spool of that line; a rescan refused `offline` lists the phones again (`pick_device`) — a tag counted on a line with no variant made no spool, and an offline phone needs the app in front — cost if wrong: a person who knows a tag belongs to a part line leaves it out and binds it by hand.
- Ruling T6-1 (fix round 1): at the deadline (or core's end) a stream after which a `call-read` post went out, answered or not (a lost reply, a 502, a refused body), ends `{outcome: "done", result: {reads: n}}`, and core's own count decides (T1-3); with no post, the phone posts `ended` for core's end, `not_sent` when tags were tapped but none went up, else `no_tag` as a single read does (`DeviceProtocol.StreamEnd`) — `DeviceLink.Run` posts a result at every end, 5 s before the deadline, and a read core kept must not end the scan `failed` with a false "no tag" — cost if wrong: a scan whose every post was refused ends `done` with core's count of 0, which Task 5 asks about as an empty scan, not as a failed one.
- Ruling T6-2: a read that was not sent is sent again by the person's next tap of that tag (read, upload and post again), not by an automatic re-post — the brief's "Not sent: tap it again"; core answers a post of the same bytes as the same read (T1-4), and the receive scan answers another read of a kept tag as a repeat — cost if wrong: one more tap after a lost reply.
- Ruling T6-3: a 2xx whose body is not core's reply (`ReplyOf` null, such as the SSO host's sign-in page) is not sent — a proxy's 200 page is not core's answer (`app/CLAUDE.md`, #9077) — cost if wrong: a read core kept is tapped again, which core answers as a repeat.
- Ruling T6-4: a read that went up partial (`missing_blocks` not empty) forgets its UID too, so the next tap reads the rest and sends again — core answers a partial "Tap it again", and `StreamSeen` must not then say "Already read" — cost if wrong: none known.
- Ruling T6-5: Done with no read ends the call `done` `{reads: 0}` — the person ended it, and core keeps its own count (T1-3) — cost if wrong: the run sees a done scan with no read, which Task 5 asks about as an empty scan.
- Ruling T6-6: a choice whose `call-answer` gets a 4xx other than 401 or 409 (404 `read_not_found`, 422) is dropped and the next choice shows, as after core's 204; a 5xx, another 2xx (a proxy's page) or no answer shows the same choice again; Done waits at most 10 s for a choice in flight — a refusal does not change on a retry — cost if wrong: one choice lost, which the run asks after the scan (T3-11).
- Ruling T6-7: the choice queue is a pure class, `StreamAsks` in `DeviceProtocol.cs`, with its own test (`AChoiceWaitsBehindTheOpenOne`), and the posts go through `DeviceCall.Post` in `Platforms/Android/DeviceLink.cs`, outside the brief's file list, as the pairing is private to `DeviceCall` — cost if wrong: none known.
- Ruling T7-1: `InvoicePage` renders `InvoiceFlowImport` for a draft and for a confirmed invoice, outside the draft's buttons (`InvoicePage.tsx` and `invoiceLines.ts` are outside the brief's file list) — a confirmed invoice that owes units needs the button, and the component must stay mounted when a receive's confirm turns the draft into a confirmed invoice, so its end stays on screen — cost if wrong: none known.
- Ruling T7-2: a confirmed invoice takes no claim (owed mode, step 9), so the page finds its open run in `GET /workflow-runs?definition_id=<the built-in version>&limit=50` (not ended, `inputs.invoice_id` this invoice), read again on the topic `workflow-runs` and before each start; while one is open, Receive by RFID is hidden — two owed runs would share one scan — cost if wrong: an open run of an older version of the built-in flow, one past the version's 50 newest runs, one started in another tab between the read and the start, or one started outside this page is not seen, and a second run can start. `more_than_owed` caps only at the line's owed units, so it does not stop a double receive of a partial delivery; core's `scan_held` (Ruling T7-7) does: the second run gets no scan and ends with that reason.
- Ruling T7-3: on a confirmed invoice the page also reads the run its `import_run_id` names, and shows that run's end only when it is a receive's (or this page started it or saw it live) — the tags not bound and the labels link stay after a reload, which the e2e needs, as it comes back from the run's page; an import's end there would describe a draft — cost if wrong: an old receive's end stays on the confirmed invoice, and a tag bound by hand since is still listed as not bound.
- Ruling T7-4: the end's tally is `counted` when the result has it, else `scan` — the flow sets `counted` in owed mode wherever it has a tally to give, and its owed results with no `counted` have no `scan` either (T5-19) — cost if wrong: none known.
- Ruling T7-5: the lines editor carries owed units (`LineDraft.owedUnits`, "Units owed", not shown on an expense line, T2-2); a line that owes units must give its units received, and 0 is taken then (T2-1); an empty owed is sent as `null`, and a typed value that is not a count above 0 (such as 0 or -1) gets a field message; received plus owed within billed is checked by the server only (422 `bad_input`), as `lineErrors` does not know an offer's pack size — cost if wrong: the person reads the save's refusal, not a field's message.
- Ruling T7-6: the mock's receive run scans no box: a draft's yes confirms it and ends with the first spool the confirm made to label, a tag on each other one, and one tag with no spool (`MOCK_TRAY`, `no_spool`); an owed run's yes moves every owed unit to received and makes no stock — cost if wrong: the mock only.
- Ruling T7-7: core receive-scans `start` answers 409 `scan_held` (no `scan_id`) when the open scan's `run_id` differs from the caller's or either is null; `scan_open` with the id stays only for the same run's retried start; the flow ends with reason `scan_held`, which the page states — a server-side guard, so two runs can never share a scan, from any tab or flow version — cost if wrong: a person must wait for or stop the other run.
- Ruling T7-8: a confirmed invoice's stored end (from `import_run_id`) shows with its run's date, and its owed and "Still to come" text shows only for an end this page saw live — the lines table is the truth for owed units — cost if wrong: none known.
- **Ruling F-1** (final M4): no page action for owed units without a tag; a back-ordered part with no tag is received by the assistant tool `invoice_receive_owed` with the person's approval, and the docs say so — no feature beyond the plan — cost if wrong: such a part is received through chat, not a button.
- **Ruling F-2** (final M8): the stored flow script's headroom (63,378 of 65,536 B) is recorded in `backend/CLAUDE.md` beside the flow; no change now — cost if wrong: the next flow change must strip more or move code.
- Ruling F-3 (#9879): `receive-scans` `start` refuses `run_id` from a person caller (400 `run_id_not_allowed`); only a service delegate acting for a flow run may name one — a person cannot claim a run's scan or block it — cost if wrong: a person-started scan cannot name a run, which no page does.

## Blockers to check before the build

- None open. #8774 (PR #9869), #9006 K3 and #8772 are merged; #8776 is not needed (media in a task is images only). The phone reads through the box (the owner, 2026-12-04).
- The controller's read-only join check (before Task 1) stops the plan only when it finds a variant that differs from its spool's invoice SKU.
