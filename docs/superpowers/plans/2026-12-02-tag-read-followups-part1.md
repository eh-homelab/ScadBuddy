# Tag-read follow-ups, part 1 (#8271)

## Goal

Build three items of #8271, open after #8161:

- (4) The Bambu colour code in the spool draft of a MIFARE read.
- (3) A hex view of a tag's raw dump (`raw_blob`, kind `tag_dump`) on the Tags tab.
- (5) The msw mock answers a MIFARE read with core's 422 `mifare_invalid` and
  `mifare_unreadable` refusals, with a test of the page's text for each.

Items (1) (photo and GPS on the Scan page) and (2) (the read-history routes and the agent tool
`filament_tag_reads`) are part 2. Open PRs #9482 (the Scan page) and #9486
(`agent/src/tools/filament.ts`) touch their files, so part 2 starts after they merge.

## Files

- Go: `tools/go/core/internal/tagreads/draft.go` (`withColourCode`), `tagreads.go` (the call,
  the routes), `dump.go` (new: `GET /api/v1/filament/tags/{id}/dump`), their tests, and
  `tools/go/core/README.md`.
- Python: `backend/scadbuddy/filament/colour_codes.py` (`ColourCodes.find`),
  `backend/scadbuddy/api/filament_purchasing.py` (`fila_id` and `rgba` on
  `GET /filament/bambu-colour-codes`), their tests, and `backend/CLAUDE.md`.
- Frontend: `api/filament.ts` (`getTagDump`), `components/filament/TagDumpView.tsx` (new),
  `pages/filament/TagsTab.tsx`, `components/filament/scan/useSpoolFromTag.ts` (keeps the draft's
  properties), the mocks `mocks/features/filament/tags.ts` and `seed.ts`, their tests, and
  `frontend/CLAUDE.md`.
- Docs: `docs/features/spools-and-filament.md`, and the "As built" notes of
  `docs/superpowers/specs/2026-11-26-bambu-tag-scan-design.md`.

## Rulings

1. **Core asks Python for the code.** Bambu Studio's colour table is a file of the API's image
   (`colour_codes.py`, from the slicer's AppImage), and core's image does not hold it
   (`internal/inventory/store/candidates.go` says the same). Core sends a GET of
   `/api/v1/filament/bambu-colour-codes?fila_id=&rgba=` through its upstream, as the person who
   read the tag. The existing Python route takes `fila_id` and `rgba` in place of `code`. Why: one
   copy of the table, no new route, and no slicer AppImage in core's image. The route has no Go
   copy, because only the API's image holds the table.
2. **The match.** The one code whose `fila_id` is the tag's material ID and whose colours begin
   with the tag's colours (its colour, then its second colour when it has one), each compared without its
   alpha. No code, or more than one, is no code. Why: the table gives a translucent colour alpha
   `80`, and core's candidates already drop the alpha for "the same colour"; a guess between two
   codes would put a wrong code on a spool.
3. **Where the code goes.** The draft's `properties.colour_code`, and the table's name of the
   colour as `colour_name`. Why: `SpoolCreate` has no code field, and `colour_code` is the
   property key the invoice candidates already match on an item. No migration. The page keeps the
   draft's properties beside the person's own when it makes the spool.
4. **No Python draft change.** Python builds no draft from a MIFARE read: with core's area off it
   answers 503 `mifare_needs_core`, and its `draft_of` serves NDEF reads, which have no Bambu code.
5. **The hex view reads the blob through a new Go route.** `GET /api/v1/filament/tags/{id}/dump`
   in area `filament-tag-reads` answers the `tag_dump` blob that the tag's `raw_blob` names, as
   stored (JSON, the block data as hex; no base64). It opens only that key and only a blob of kind
   `tag_dump`, so a `raw_blob` set by hand cannot open another blob. Why on the tag and not a read:
   `raw_blob` is the tag's; a read's dump route belongs with the read-history routes of part 2.
   With the area off, the route is a 404 and the view says why.
6. **The mock's refusals follow core's order.** `mifareRefusal` runs core's `parse` checks, then
   the decoder's (a block given twice, a block 0 of another UID), with core's texts. A read core
   takes stays a read of its UID in the mock, as before (the mock decodes no Bambu fields).

## Tests

- Go (no database): `draft_test.go`. With a database (CI): the draft with and without a code,
  the dump, and the dump's refusals in `tagreads_test.go`.
- Python: `tests/filament/test_colour_codes.py` (no database); the route in
  `tests/api/test_filament_purchasing.py` (CI).
- Frontend: `TagsTab.test.tsx`, `ScanPage.test.tsx`, `mocks/features/filament/tags.test.ts`.
