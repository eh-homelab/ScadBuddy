# Receive a delivery by RFID (design, #8778)

## 1. Intent

A box of incoming spools arrives. The person taps each boxed spool on the phone. A flow
matches each tag to a line of the invoice, asks only where a choice exists, walks the lines
that have no RFID tag, and confirms the invoice once. Each Bambu tag is then bound to its
spool, so the AMS links the spool when it is loaded and makes no duplicate.

The owner's answer of 2026-12-04 on #8778: a phone reads a Bambu spool's tag through the
box it ships in. The flow has no unboxing step.

## 2. What this rests on

- The invoice parser and the built-in `invoice-import` flow (#8774, PR #9869):
  `backend/scadbuddy/inventory/invoice_import_flow.py`, `tools/go/core/internal/invoiceparse`
  (`VariantID`), and `variant_id` on every invoice line read (`wire.InvoiceLine.VariantID`).
- Inventory K3 (#9006): one line model of every kind, `received_units` apart from the billed
  units (short and free units), adopt candidates (`invoice_candidates`), and Go's confirm.
- Devices (#8244, spec `2026-11-27-devices-design.md`): a flow calls a paired phone's
  `nfc.read` (G4: the owner's flows may call the read methods); the phone posts events and
  uploads the raw tag dump; `callable` is the true "callable now" state (#8772).
- Bambu tags from the phone (spec `2026-11-26-bambu-tag-scan-design.md`): the server decodes
  (`internal/bambutag`, the RFID Tag Guide at a pinned commit), and the phone has no decoder
  (that spec's anti-goal "a decoder outside the server"). Block 1 holds the variant id, block 9
  the tray UID. A spool has a tag on each side, with two UIDs and one tray UID.
- Native task screens (spec `2026-11-28-native-task-screens-design.md`): the flow's questions
  reach the phone as tasks.

## 3. Facts checked for this design (read on `origin/main` at `2be80670c`, 2026-12-04)

- A device call lasts at most `devices.MaxTimeout` (120 s), and ends with one read: the
  migration `20261127T0803Z_devices.sql` keeps one `device_reads` row per call
  (`device_reads_call` is unique) and `device_calls.timeout_s` between 1 and 120.
- A device's upload (`POST /api/v1/devices/uploads?call=&kind=`) may be sent more than once
  for one open call.
- The phone's `nfc.read` (`app/ScadBuddy/Platforms/Android/DeviceMethods.cs` `NfcRead`) takes
  no args and returns after one tag.
- A flow's tool call times out after `workflows/flow_tools.py` `_TOOL_TIMEOUT` (120 s).
- K3 has no back-order state. A line's `received_units` below its billed units is
  `short_units`, and the line's cost is spread over what came (K3 ruling 4). The table's CHECK
  refuses `received_units` 0.
- `BUILTIN_GRANT_TOOLS` (`backend/scadbuddy/api/flows.py`) admits a grant for
  `invoice_confirm` only to the built-in `invoice-import` flow's author.
- Python's spool type has no item id; Go's `filament_spool_types.item_id` has it.
- The Labels page takes spool ids (`/filament/labels?ids=`) and prints with the remembered
  label output, template and queue.

## 4. Approaches

### 4.1 The continuous read

| | How | Trade-off |
|---|---|---|
| A. Repeated single reads | The run calls `nfc.read` once per tag. | A run round trip and a Temporal activity per tag; taps between calls are lost; the phone screen closes and opens per tag. |
| B. A signal per tag into the run | Core signals the flow's workflow per read. | Changes `ProjectWorkflow` (a patch and replay histories) and still wakes the run per tag. |
| **C. One streaming call, a consumer in core (chosen)** | One `nfc.read` with `stream: true` runs until the person presses Done. The phone posts each tag's read to core, which records it, matches it and answers the tally in the same reply. The run waits on the scan with a long poll and reads every read once at the end. | A new device route pair and a migration. The run sees no read until the scan ends, which it does not need. |

### 4.2 The flow

| | How | Trade-off |
|---|---|---|
| A. A second built-in flow | Its own script and registration. | Copies the import's money, adoption and $0 helpers; needs a second author in `BUILTIN_GRANT_TOOLS`. |
| **B. A mode of `invoice-import` (chosen)** | Input `receive: true`. The scan, its questions and the walk sit between the draft's lines and its one confirm. | One script grows; one grant, one claim and one confirm cover both. |
| C. Receive after the confirm | Confirm first, then scan to bind tags. | The confirm would make spools before the box says what came; adoption by tag is lost. |

### 4.3 The back-order

| | How | Trade-off |
|---|---|---|
| A. Leave the invoice as a draft | Wait until everything came. | The stock that came waits too. |
| B. Short now, a $0 line later | Treat it as short; add a line when it comes. | The paid cost lands on the units that came; the late units cost 0. Unsound. |
| **C. Owed units on the line (chosen)** | `owed_units`: billed, not yet received, still coming. Each unit costs the line's cost over billed units; the owed units' share stays on the line; a later receive takes them at that cost. | A migration, a change to the confirm's and the amend's unit cost, and one route. |

## 5. Rulings

The owner's rule for this design is the most secure option that works (memory note "Secure by
default: decide").

- Ruling D1: One streaming `nfc.read` (args `{stream: true, title}`), up to
  `StreamMaxTimeout` 1800 s, ended by the phone's Done. Each tag's read is posted to the exact
  path `POST /api/v1/devices/call-read?call=`, which writes a `device_reads` row and runs the
  call's consumer before it answers. The answer carries the text the phone shows (the tally)
  and, at most, one choice. — No run round trip per tag, no change to `ProjectWorkflow`. —
  Cost if wrong: a route pair and a column to remove.
- Ruling D2: The consumer is core's new area `receive-scans` (`internal/receiving`). It records
  each read through `tagreads` (history, tag identity) and keeps one `receive_reads` row per
  invoice and tray UID. The run waits with `receive_scan_get` (`wait_s` at most 100, under the
  tool timeout) and reads every read of the invoice when the scan ends. — The devices area stays
  generic: it knows a consumer hook, not filament. — Cost if wrong: a 30-minute scan is up to 18
  waits in the run's history.
- Ruling D3: Decode on the server only (`bambutag` through `tagreads`). A read is keyed by its
  tray UID (block 9). A repeat tray UID, the same tag again or the spool's other side, writes no
  receive row and answers "already read". A read without block 1 or block 9 answers "tap it
  again". A tag that is not Bambu MIFARE answers "not a Bambu tag". — Cost if wrong: none known.
- Ruling D4: The join is the tag's variant id equal to the line's `variant_id`, nothing else.
  No colour check: the variant names the material and the colour, and a colour lookup is a
  Python call per tag. A tag variant outside `invoiceparse`'s variant pattern matches no line.
  The phone does not decode, so "the phone's own decode" is the server's decode of a dump the
  phone read: a Go test joins the owner's phone dump (`bambutag/testdata/dc999be3.txt`) to a
  synthetic SKU, and a read-only check on prod counts how the decoded variants of bound tags
  agree with their spools' invoice SKUs. — Cost if wrong: a mislabelled tag joins its labelled
  line, as the AMS would read it.
- Ruling D5: The questions, each `people_only` but the device question: a variant on no line
  (leave it out, or count it toward a line with room); more new tags than a line's quantity
  (free extras, K3's free units, or leave them out); refill or spool when one variant is on a
  `-SPL` and a `-SPLFREE` line (asked on the phone at the tap; one left unanswered is asked
  after the scan as a count per variant, given out in tap order); a tag already on a spool
  that has a cost or is archived (a switch per spool). A tag on an uncosted, unarchived spool
  is adopted with no question (#8774 Ruling R8). A tag on a spool an invoice line already
  received is left out and named on the confirm task.
- Ruling D6: The walk: one question per line, one at a time, for each line with no variant
  (another brand, a part) and each RFID line with fewer reads than its quantity: how many came
  and how many are back-ordered; the rest is short. Before it, one "Scan again or go on" when an
  RFID line is under its quantity. A line with no item and no proposed item asks for its type's
  label code (scan or type `T-…` or `I-…`) or the part question of #8774. An expense line is
  not walked. A line where nothing came and nothing is coming ends the run `left_as_draft`.
- Ruling D7: Back-order is K3's new `owed_units` (§4.3 C). `received_units` 0 is allowed only
  when `owed_units` is above 0. `POST /api/v1/inventory/invoices/{invoice_id}/lines/{line_id}/receive-owed`
  receives owed units later at the line's unit cost. On a confirmed invoice with owed units, the
  receive mode scans and walks only those units.
- Ruling D8: The confirm: one summary task, then the one `invoice_confirm` the grant admits,
  then a read of the invoice and one `filament_spool_bind_tag` per new tag (tray UUID and one
  UID, kind `bambu_mifare`) onto a spool the confirm made on the tag's line. A failed bind is
  tried once more, then listed in the result. An adopted spool keeps its binding.
- Ruling D9: The start is the invoice page's "Receive by RFID", which works in the phone app's
  WebView too. Its grant is Import's: one `invoice_confirm` of that invoice, for the built-in
  version only. No new `BUILTIN_GRANT_TOOLS` entry. The run picks the device: one callable phone
  is used; several are a question; none is a question ("Open the ScadBuddy app"), which reaches
  the phone as a task, and the list is read again after it. (Replaced in part by plan Rulings
  T4-6 and T5-14: `invoice_receive_owed` is in `BUILTIN_GRANT_TOOLS`, and the page's grant
  admits it for the one invoice.)
- Ruling D10: `receive_scan_start` runs only in a flow run. On a draft, the invoice's
  `import_run_id` must be the run's id (the import's claim). One open scan per invoice. The
  device must be the run starter's (devices' owner check).
- Ruling D11: The flow prints no label. Its result lists the spools made with no tag, and the
  invoice page links them to the Labels page, which keeps the remembered output, template and
  queue. — A flow print needs PDF bytes on the server and an outward grant. — Cost if wrong:
  one more press per delivery.
- Ruling D12: Reads belong to the invoice, not to one run or scan. "Scan again" and a later run
  see the earlier reads.

## 6. Out of scope

- A web tally while the phone scans; the tally is on the phone, where the person taps.
- A native start screen in the app.
- Non-Bambu RFID or NFC tags as join keys (they answer "not a Bambu tag").
- Order-level discounts and other invoices the parser does not read (#8774 Ruling R13).
