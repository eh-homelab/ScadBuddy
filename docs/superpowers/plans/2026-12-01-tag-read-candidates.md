# An unbound tag's read lists the spools it could be (#8472)

**Goal:** A tag read that answers `next: bind_or_create` lists the spools the tag could be on,
the spool it was last bound to first, so one tap ("This is spool #57") binds it again. The
card says "No spool holds this tag", never "holds no spool data", for a Bambu tag.

**Starting point:** #8633 (merged 2026-11-28, after the owner's read on `sha-283913d`) added
`candidates` to an unbound Bambu MIFARE read in core and the "Is it one of these spools?" list
to the New tag card. This plan adds what #8472 asks for on top of it.

## Files

- `tools/go/core/internal/tagreads/candidates.go`: the `last_bound` lead and `unbound_at`, the
  `same_code` and `same_colour` leads, `in_tray`, and the history-only list for a tag that
  gives no material and no colour.
- `tools/go/core/internal/tagreads/tagreads.go`: candidates for an NDEF read too (`ndef`).
- `tools/go/core/internal/tagreads/candidates_test.go`: the rank tests and the database tests.
- `backend/scadbuddy/filament/models.py`: `TagReadResult.candidates`, set by core only.
- `frontend/src/components/filament/scan/candidates.ts`, `TagCandidates.tsx`, `NewTag.tsx`,
  `frontend/src/pages/filament/ScanPage.tsx` and their tests.
- `docs/features/spools-and-filament.md` (the scan section) and `tools/go/core/README.md`
  (area `filament-tag-reads`).

## Rulings

Each is also on eh-homelab/ScadBuddy#8472.

1. **One rank, in Go.** The rank stays in core (`tagreads/candidates.go` over
   `unknowntrays.RankBy`, the unknown-tray rank of #7143). Python's half of the route
   (`filament/tags.py` `read_on`) ranks nothing: core wraps every read Python answers, so a
   second rank in Python would only drift. Python's `TagReadResult` gets a `candidates` field,
   documented as set by core, as `bambu` is, so the API spec names it.
2. **The last spool first.** A new lead, `last_bound`, ranks first: the spool of the tag's own
   latest ended binding, with that binding's `unbound_at` on the candidate. Only the tag's own
   bindings count; a binding of another tag with the same tray UUID stays `tray_uuid_seen`. An
   archived spool is never a candidate, the last spool included.
3. **Exact matches next.** After the history leads (`last_bound`, `tray_uuid_seen`) and before
   `no_tag`: `same_code`, a spool whose type has a slicer preset for the tag's Bambu code (as
   `SpoolTypeStore.match_tray` reads a tray's `tray_info_idx`) and the tag's colour; then
   `same_colour`, a spool of the tag's material and the tag's colour (CIEDE2000 distance 0,
   alpha dropped). The rest of the order is #8633's. Why: the issue's order is the last spool,
   then the type of the code and colour (or of the decoded fields), then the same material and
   the nearest colour.
4. **In a tray now.** Each candidate has `in_tray`: the printer name and slot label of the AMS
   tray its place is (`filament_locations.printer_id`), else null. It does not change the
   rank: where a spool is says nothing about which spool the tag is on.
5. **NDEF reads too.** Core adds candidates to an OpenSpool, OpenTag3D or blank NDEF read that
   answers `bind_or_create`, from Python's `decoded` (material, colour) and `draft` (subtype,
   label weight). A tag that gives no material and no colour lists only the spools with a
   history lead (`last_bound`, `tray_uuid_seen`), as #8836 lists none for such a tray: a list
   of the first spool numbers helps no one.
6. **The card.** The New tag card opens with "No spool holds this tag." and the candidates,
   then the tag's fields (the Bambu fields move into the card for a `bind_or_create` read),
   the label photos, "Create a spool from this tag" and the shared "Bind to a spool" picker
   (`IdentifySpool.tsx` `HandWay`). "The tag holds no spool data ScadBuddy can read." stays only
   for a tag with neither Bambu fields nor decoded records. The last spool's row says when the
   tag left it; a row in a tray names the printer and slot.
7. **The AMS path does not change.** An AMS report finds a Bambu spool by its tray UUID
   (`found_by: tag`) as before; nothing here reads or writes that path. The msw mocks stay
   Python's `read_on`, which ranks nothing.

## Checks

On this machine, one file at a time: `gofmt -l`, `go vet` and `go build` for
`tools/go/core/internal/tagreads`; ruff and mypy on `models.py`; `pnpm gen:api`, then
`pnpm exec vitest run` on each changed test file, `pnpm typecheck` and eslint on the changed
files. The Go database tests run in CI.
