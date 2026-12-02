# OpenPrintTag tags in the app: read, decode, write the consumed weight (#8067)

Issue #8067, epic #7171 through #7905. This plan follows the Bambu route of
`docs/superpowers/specs/2026-11-26-bambu-tag-scan-design.md`: the phone reads, core decodes in
Go, the raw bytes go to the blob store, and the page shows the decoded fields.

## Sourced facts

All from the OpenPrintTag specification at commit
[`9794821`](https://github.com/OpenPrintTag/openprinttag-specification/tree/979482192cd38f98066d4e64377c224d47810b14)
(MIT), read 2026-12-02. The site [specs.openprinttag.org](https://specs.openprinttag.org) is
rendered from that repository's `docs_src/`.

- The tag is ISO/IEC 15693-3 (NFC-V). The top layer is an NDEF message in an NDEF TLV, after the
  Capability Container. The message holds an NDEF record of MIME type
  `application/vnd.openprinttag`, which must not be chunked
  ([`nfc_data_format.md` §2](https://github.com/OpenPrintTag/openprinttag-specification/blob/979482192cd38f98066d4e64377c224d47810b14/docs_src/nfc_data_format.md)).
- The record's payload is a meta section (a CBOR map at offset 0), a main region and an optional
  auxiliary region. Meta keys: 0 `main_region_offset`, 1 `main_region_size`, 2
  `aux_region_offset`, 3 `aux_region_size`; with no main offset the main region follows the meta
  section, and with no aux offset there is no aux region
  ([`data/meta_fields.yaml`](https://github.com/OpenPrintTag/openprinttag-specification/blob/979482192cd38f98066d4e64377c224d47810b14/data/meta_fields.yaml)).
- Each section is a CBOR map with integer keys, at most 512 bytes. Readers skip unknown keys,
  accept unsorted maps, and ignore padding after the section's CBOR item. Numbers are unsigned,
  negative, half or single floats; `uuid` and `bytes` are byte strings; `color_rgba` is 3 or 4
  bytes; timestamps are UNIX integers (`nfc_data_format.md` §3.1).
- The main fields are in
  [`data/main_fields.yaml`](https://github.com/OpenPrintTag/openprinttag-specification/blob/979482192cd38f98066d4e64377c224d47810b14/data/main_fields.yaml),
  the aux fields in
  [`data/aux_fields.yaml`](https://github.com/OpenPrintTag/openprinttag-specification/blob/979482192cd38f98066d4e64377c224d47810b14/data/aux_fields.yaml):
  aux key 0 is `consumed_weight` in grams, and "`remaining_weight` = `instance_netto_full_weight`
  - `consumed_weight`". The material type names are in
  [`data/material_type_enum.yaml`](https://github.com/OpenPrintTag/openprinttag-specification/blob/979482192cd38f98066d4e64377c224d47810b14/data/material_type_enum.yaml).
- UUIDs not on the tag are derived with UUIDv5 (SHA-1). The NFC-V UID is 8 bytes with `0xE0`
  first (`nfc_data_format.md` §3.2.1). Android's `Tag.getId()` gives the bytes in the reverse
  order (the order an ISO 15693 frame sends them).
- An update writes only the blocks of the region it changes, never the meta section, and keeps
  unknown fields; the aux region is aligned to the tag's blocks, and the rest of the tag may be
  write-protected
  ([`nfc_technical_details.md` §3.2, §3.3, §4](https://github.com/OpenPrintTag/openprinttag-specification/blob/979482192cd38f98066d4e64377c224d47810b14/docs_src/nfc_technical_details.md)).
- The repository's `tests/encode_decode/0N_data.bin` files are whole tag images (CC, TLV, a URI
  record and the OpenPrintTag record) with the decoded fields in `0N_info.yaml`. They are the
  decoder's test vectors, copied into `tools/go/core/internal/openprinttag/testdata/`.
- ISO 15693 commands (ISO/IEC 15693-3, as Proxmark3 defines them in
  [`include/protocols.h`](https://github.com/RfidResearchGroup/proxmark3/blob/7f6cc5227fabb05f3377f33cd2c7dec28c1ad3d5/include/protocols.h)):
  READ SINGLE BLOCK `0x20`, WRITE SINGLE BLOCK `0x21`, READ MULTIPLE BLOCKS `0x23`, GET MULTIPLE
  BLOCK SECURITY STATUS `0x2C`. The request flags are in
  [`common/iso15693tools.h`](https://github.com/RfidResearchGroup/proxmark3/blob/7f6cc5227fabb05f3377f33cd2c7dec28c1ad3d5/common/iso15693tools.h):
  `0x02` high data rate, `0x20` addressed; a reply's flags byte has bit 0 set on an error, and
  error `0x12` is a locked block. An addressed request is `flags, command, UID (8 bytes, LSB
  first), parameters`.

## Rulings

- Ruling: the decoder is a package of its own, `tools/go/core/internal/openprinttag`, pure (no
  I/O, no SQL), as `internal/bambutag` is. Its CBOR reader is written there (a bounded subset:
  every major type, definite and indefinite lengths, half, single and double floats, depth 8),
  not a new vendored module. The sections are 512 bytes at most, and a new module would move the
  root `vendor/` for one small reader.
- Ruling: the decoder takes either a whole tag image (CC, TLVs, NDEF) or the record's payload
  alone. The page's read path gives the payload (an NDEF record's `data_hex`); the write path
  needs the image, for the absolute offsets of the aux blocks.
- Ruling: its JSON names are the specification's field names (`material_name`,
  `nominal_netto_full_weight`, `consumed_weight` …), so each maps to the field table. It adds
  `format: "openprinttag"`, `decoder_version`, the regions (offset and size in the payload),
  `uuids` (from the tag or derived), `unknown_keys` per section and `invalid_fields` (a known
  key whose value has the wrong type or passes its `max_length`: left out, never cut).
  Colours are `#RRGGBBAA`, as `bambutag`'s. Enums give the number and, when the table has it,
  the name (`material_type: "PLA"`, `material_type_id: 0`); `tags` and `certifications` stay
  numbers.
- Ruling: the read path stays the NDEF path. The app gives the page the tag's records (Android's
  cached NDEF message, else the NDEF message it finds in the raw blocks), and the page posts them
  to `POST /api/v1/filament/tags/reads` as for any NDEF tag. Core finds the
  `application/vnd.openprinttag` record, decodes it, and adds `openprinttag` to Python's answer.
  Python still finds or makes the tag by its UID. No new body field, so the Python model gets
  only the answer's `openprinttag` key, for the generated types.
- Ruling: the raw bytes stored are the record's payload, as a `tag_dump` blob in JSON
  (`format` `scadbuddy.openprinttag.v1`, `uid`, `tag_type`, `payload_hex`), as the MIFARE dump
  is JSON with hex. Only a read that writes a history row stores one (the row holds it); the
  row's `decoded` is the decoder's JSON. A payload that does not decode is still stored, and the
  answer has no `openprinttag`.
- Ruling: the tag's `kind` stays Python's (`other` for an OpenPrintTag tag). A new kind needs a
  migration and Python's tag code; the history row's `decoded.format` names the format.
- Ruling: a tag no spool holds gets a draft from the decoded fields when Python gives none:
  material by `material_type`'s name, brand by `brand_name`, colour, diameter, nozzle range,
  drying, label weight from `nominal_netto_full_weight`. The candidates take the material and
  colour from it when Python's `decoded` has none.
- Ruling: Android's `Tag.getId()` order is the UID ScadBuddy stores (as Chrome's Web NFC
  serial number gives it). The derived `instance_uuid` reverses it when its last byte is `0xE0`.
- Ruling: the write is planned by core and done by the app. Core computes the new aux section
  (only key 0 changed, every other item kept byte for byte, the map's own form kept) and the
  blocks that differ. The app checks and writes them. This keeps one CBOR implementation, in Go
  and tested. Route: `POST /api/v1/filament/tags/openprinttag/consumed-weight`, in area
  `filament-tag-reads`, body `{uid, spool_id, memory_hex, block_size}`.
- Ruling: the app rule "core never sends a raw block" is about MIFARE Classic (Bambu) tags, which
  stay never written. For an OpenPrintTag tag, core sends only blocks inside the aux region,
  each with its old and new bytes; the app refuses a plan with a block before the block that
  holds the OpenPrintTag payload's start (the CC and the NDEF headers are never written), a
  block outside the aux block range core names, or old bytes that are not what the tag holds
  when it writes.
- Ruling: "only the matched spool": the route refuses unless the UID's tag has an open binding
  to `spool_id` (409 `tag_not_on_spool`; 404 `tag_not_found` for an unknown UID).
- Ruling: the consumed weight is the tag's full net weight (`actual_netto_full_weight`, else
  `nominal_netto_full_weight`, else the spool's `label_weight_g`) minus the spool's
  `grams_left`, in whole grams, at least 0 and at most the full weight. With no `grams_left`
  the route answers 409 `spool_weight_unknown`; with no full weight 409 `no_full_weight`.
- Ruling: `workgroup` and every other aux key are kept as they are. ScadBuddy does not wipe an
  aux region of another workgroup.
- Ruling: the app's bridge gets two page operations, `nfcvRead` and `nfcvWrite`, on
  `window.ScadBuddyNfc`; no device method is added (app rule: only the four methods).
- Ruling: the undo journal is per UID in the app's `Preferences` (key
  `scadbuddy.nfcv.journal.<UID>`), written before the first block when a plan changes more than
  one block. On the next tap of that UID, before the read: every journaled block new means the
  write ended, and the journal goes; every block old means nothing was written, and it goes;
  a mix is a torn write, and the app writes the old bytes back, reads them back, and only then
  drops the journal.
- Ruling: the lock check is GET MULTIPLE BLOCK SECURITY STATUS over the blocks to write; bit 0
  of a block's status byte set refuses the write before any block is written. A tag that does
  not answer the command is written, and a refused write then fails on its block.
- Ruling: the raw read is READ MULTIPLE BLOCKS in chunks, each chunk tried 3 times, then READ
  SINGLE BLOCK per block, each tried 3 times. Block 0's reply length gives the block size; the
  CC gives the whole memory's size, the CC included (`CC[2] × 8` bytes; the 8-byte CC's bytes
  6-7 × 8 when `CC[2]` is 0): OpenPrintTag's
  [`utils/nfc_initialize.py`](https://github.com/OpenPrintTag/openprinttag-specification/blob/979482192cd38f98066d4e64377c224d47810b14/utils/nfc_initialize.py)
  writes `CC[2]` as the tag's size / 8, and each test vector has CC `E1 40 27` and is 312 bytes.
- Ruling: the write is not yet recorded in the scan history. The page shows the result, and the
  next tap's read records the new value.

## Tasks

1. Plan doc (this file). Commit.
2. Go decoder `internal/openprinttag`: `cbor.go` (reader), `layout.go` (CC, TLV, NDEF record,
   regions), `decode.go` (fields, `Tag`), `uuid.go`, `update.go` (`SetConsumed`: new aux bytes and
   the block plan), `testdata/` (the specification's vectors). Tests: the vectors decode to their
   `info.yaml` fields; unknown keys are kept and listed; a string past its bound is an invalid
   field; an over-long or broken section is refused; the derived UUIDs equal the vectors';
   `SetConsumed` changes only aux blocks and keeps unknown aux items; a value that does not fit the
   region is refused.
3. Core read path `internal/tagreads/openprinttag.go`: find the record in an NDEF body, decode,
   store the dump, the history row's `dump_key` and `decoded`, the answer's `openprinttag`, the
   draft and the candidates' facts. Tests: pure tests of the record finder and the draft facts;
   DB tests (CI) of the row, the dump and the answer.
4. Core write plan route in `internal/tagreads/consumed.go`. Tests: the pure plan (CI DB tests for
   the binding and the spool weight).
5. Python: `TagReadResult.openprinttag`. Frontend types follow.
6. App: `NfcV.cs` (pure: CC and TLV, frames, the plan check, the journal's decision),
   `Platforms/Android/NfcVTag.cs` (the I/O), `NfcBridge.cs` (cached NDEF first, raw fallback, the
   journal on a tap, `nfcvRead` and `nfcvWrite`), `nfc-polyfill.js`. Tests in
   `ScadBuddy.Tests/NfcVTests.cs` (CI: no .NET SDK on this machine).
7. Frontend: `OpenPrintTagFields.tsx` beside `BambuFields`, `WriteConsumedWeight.tsx` (app only),
   `api/filament.ts` `planConsumedWeight`. Tests: one vitest file each.
8. Docs: `docs/features/spools-and-filament.md`, `tools/go/core/README.md`, `app/CLAUDE.md`.

## Interfaces

- `openprinttag.Decode(data []byte, uid []byte) (Tag, error)`: `data` a tag image or a payload.
- `openprinttag.SetConsumed(image []byte, blockSize int, grams int) (Plan, error)`; `Plan`
  `{AuxFirst, AuxLast int; Writes []BlockWrite{Block int; Old, New []byte}; Previous *float64}`.
- Answer of the write route: `{consumed_weight_g, previous_consumed_weight_g, block_size,
  aux_first_block, aux_last_block, writes: [{block, old_hex, new_hex}]}`.
- Bridge: `ScadBuddyNfc.nfcvRead()` → `{uid, blockSize, memoryHex}`;
  `ScadBuddyNfc.nfcvWrite({uid, blockSize, auxFirstBlock, auxLastBlock, writes})` → `{written}`.
