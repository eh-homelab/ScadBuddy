# A write guard and a read-back check for every tag write (#8068)

Issue #8068, from the Spool Scanner analysis of 2026-11-26 for #7905. Two asks: refuse to
overwrite a tag that holds OpenPrintTag data, another format's data, or another spool's record,
unless the person confirms; and after a write, read the tag back, compare, and report a
mismatch as a failed write.

## What exists (read on 2026-12-02 at `0acfb5214`)

Every tag write goes through one of two runners:

- The page's `frontend/src/lib/tagWrite.ts` `writeWithBackup`: a spool's "Write tag"
  (`spool_write`), a place's tag (`placeTag.ts`, `place_write`), a backup's restore
  (`restore`), "Clear tag" (`clear`) and an agent's NFC job on the scan page
  (`NfcJobBanner`, `agent_write`). The page runs on Chrome's Web NFC and, in the ScadBuddy
  app, on the app's bridge (`NfcBridge.cs`, `nfc-polyfill.js`), so both reach this runner.
- The app's `nfc.write` device method (`DeviceMethods.cs` `NfcWrite`), which an agent's
  `nfc_write` and `device_call` use through core's device calls once a person approved the
  pending action.

The read-back check exists in both. `writeWithBackup` reads the tag after the write and answers
`mismatch` when the records differ (`sameRecords`), and the server checks again
(`filament/tags.py` `written` 409 `read_back_mismatch`, `finish_job` `failed`). The app's
`nfc.write` reads the tag back on the write's connection or on the next tap and ends the call
`read_back_mismatch`. So the read-back part of the issue needs no new code; the docs say it.

The guard does not exist. The runners refuse only a tag with no UID, a Bambu tag (MIFARE
Classic), a record too large for the tag, and (place writes) a tag a spool holds.

## Rulings

- Ruling: the guard lives in the two runners, at the write, not in a backend route. The
  person's confirmation can only happen where the tag is held, the backup route has no
  person to ask, and an agent's write reaches a tag only through one of the two runners.
  So the guard holds for Web NFC, the app's bridge, an agent's job on the page and an
  agent's device call. No backend route changes, so nothing goes to Go or Python.
- Ruling: the page decides what the tag holds from the tag's records first and asks the
  server only when the records hold data: a blank tag (no record, or only `empty` records)
  or a tag that already holds exactly the records to write is never guarded and costs no
  request. Otherwise it posts the tag's records to `POST /filament/tags/reads` with
  `tap: false` (as `placeTag.ts` does; no scan history row) and reads `spool` (the spool that
  holds the tag), `decoded` (an OpenSpool or OpenTag3D spool record), `resolved` (a code the
  records name) and `openprinttag`.
- Ruling: the classes, in this order. An `application/vnd.openprinttag` record (or core's
  `openprinttag` answer) is `openprinttag`, whatever spool holds the tag. A spool record
  (`decoded`, or a `resolved` spool) is `other_spool` unless it is the spool being written:
  the tag's holder for a decoded record, the resolved id for a code. A tag whose holder is
  unknown holds a spool record ScadBuddy does not bind, so it is `other_spool` too. A
  resolved code of another kind (a place) is `other_format` unless it names the thing being
  written. Any other record is `other_format`.
- Ruling: "another spool's record" means the record, not the binding. A blank tag that a
  binding ties to another spool is not guarded: writing a spool onto it is a rebind, as
  before (`tagWrite.ts` header).
- Ruling: the guard runs after the backup and the records (`prepare`) and before the write,
  so it compares against the records that would go on the tag, and a confirmed write needs
  no second backup. A refusal keeps its backup (append-only, 10 minutes).
- Ruling: the guard covers the writes of new data (`spool_write`, `place_write`,
  `agent_write`). A restore and a clear are the person's own choice to replace that tag's
  contents, on its own card, after the tag was read (a clear also checks the UID), so they
  are not guarded.
- Ruling: a caller that gives no way to ask (`confirmOverwrite`) refuses a guarded tag: the
  safe default. `WriteFlow` and `NfcJobBanner` ask with two buttons, "Write over it" and
  "Keep the tag". A failed server read stops the write with nothing written, as a failed
  precheck does.
- Ruling: the app's `nfc.write` has no spool to compare with (core sends only records), so it
  guards a tag that holds any non-empty record other than the records to write, and names an
  OpenPrintTag record apart. The person confirms on the phone by tapping the same tag again
  (the screen says so); no new MAUI control. A call that ends with no second tap fails
  `overwrite_not_confirmed`, and nothing is written. The NFC-V journal code (`NfcVTag.cs`,
  `NfcVMemory.cs`, the NFC-V part of `NfcBridge.cs`) is not touched (#9555 works there).
- Ruling: an agent's job on the page fails with the guard's sentence when the person keeps
  the tag, so the agent reads why (`postNfcJobResult` `error`).

## Rulings after the review of 2026-12-02

These replace the rulings above where they differ.

- Ruling: after a yes to the guard's question, the page writes only when a fresh reading of the
  tag asked about comes, with the same UID and the same records (`sameRecords`). Web NFC and the
  app's bridge write to whichever tag is in range next, and the question can stay open for a
  long time. Another UID, or other records, stops the run with "Nothing was written" and why.
  The steps are `checking_tag` ("Keep the tag on the phone") and, after `TAP_AGAIN_MS` with no
  reading, `tap_to_write` ("Lift the tag and tap it again"), as the read-back does. The question
  tells the person to keep the tag on the phone.
- Ruling: on the app, a second tap is never consent, because a tag that leaves the field and
  comes back would then be written with no intent. The call screen (`CallPage`) shows "Keep the
  tag" and "Write over it". Only after "Write over it" does a later tap of the same UID, with the
  records the person was asked about, write. Every other UID is refused, and a tag that changed
  is asked about again. "Keep the tag", or the deadline with the question open, ends the call
  `overwrite_not_confirmed`. The rules are pure code, `DeviceProtocol.cs` `OverwriteConsent` and
  `LastWriteTap`, with xunit tests. This replaces "no new MAUI control" above.
- Ruling: `NfcJobBanner` has an `asking` phase, outside `WRITE_BEGUN`, and so are `checking_tag`
  and `tap_to_write`: nothing is written in them. The header counts down; at 0:00 the page stops
  the run and posts the job's error itself, because the server never expires a job whose backup
  exists (`filament/tags.py` `expire_jobs`); the text is "Expired before the write. Nothing was
  written." A `no_read_back` end before the write says "The job ran out of time before the write.
  Nothing was written." The server does not track the page's phases, so no route changes, in
  Python or Go.
- Ruling: `tagHolds` reads the code from the records themselves when a spool holds the tag,
  because the server resolves no code then (`tags.py`, `resolved` is null when `spool` is set).
  `codeIn` reads them as `tag_codes.py` `code_in` does. A `scadbuddy:spool:<id>` text or an `S-`
  code of the spool written, on its own tag, needs no question; one of another spool is
  `other_spool`; a code of another kind is `other_format`, named by its code. A decoded spool
  record on a tag no spool holds is `unbound_spool`, apart from `other_spool`.
- Ruling: a tag with no NDEF message but another format's raw data reads as blank on Web NFC and
  on the app's bridge, so it is written with no question. That gap is older than this branch and
  is out of scope here; it gets an issue of its own.
- Ruling: while the question is open, `NfcJobBanner` hides the agent's records and says so, and
  `OverwriteQuestion` is a region with its own heading ("Write over the tag?"). So text that an
  agent wrote never sits beside ScadBuddy's question.
- Ruling: the feature doc says "Every tag write is read back; a write of new data is also
  guarded": a restore and a clear are read back but not guarded.

## Tasks

1. This plan.
2. `frontend/src/lib/tagGuard.ts` (new): `holdsData`, `tagHolds` (the classes above) and
   `holdsText`. Test `tagGuard.test.ts`.
3. `tagWrite.ts` `writeWithBackup`: options `target` and `confirmOverwrite`; the guard step
   after `prepare`. Tests in `tagWrite.test.ts`.
4. `WriteTag.tsx` `WriteFlow`: the question and its two buttons (`RunHooks.confirmOverwrite`);
   `WriteTag` passes the spool, `placeTag.ts` the place. Tests in `WriteTag.test.tsx`.
5. `NfcJobBanner.tsx`: the same question for an agent's write job. Test in
   `NfcJobBanner.test.tsx`.
6. The app: `DeviceProtocol.WriteGuard` (pure), `WriteTap.Guarded` and its timeout error, and
   the second tap in `DeviceMethods.NfcWrite`. Tests in `DeviceProtocolTests.cs` (CI compiles
   and runs them; this machine has no dotnet).
7. Docs: `docs/features/spools-and-filament.md`, `frontend/CLAUDE.md`, `app/CLAUDE.md`, and the
   `nfc_write` tool's description (`agent/src/tools/nfc.ts`).
