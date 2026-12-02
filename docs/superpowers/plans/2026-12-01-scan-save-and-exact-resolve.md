# Scan: save a code onto a spool, and resolve a code by an exact property value (#8470)

**Goal:** A scanned code that equals one thing's property value (a spool's `lot_number`, a
type's `gtin`) opens that thing, as a ScadBuddy code does. A code that names nothing can be
saved onto the spool the scan page has open, from the scan, in one tap.

**Issue:** #8470. Parent #7171. Builds on #8372 (the property search) and #8411.

## Files

- `tools/go/core/internal/codes/resolve.go`: `Resolve` falls back to an exact property value
  (`resolveValue`). Every Go caller gets it: `POST /api/v1/scan/codes`, the scan list and
  reads, and the device task scans.
- `tools/go/core/internal/scan/scan_test.go`: the property cases, on a real database (CI).
- `backend/scadbuddy/codes/resolve.py` `resolve_value`, `backend/scadbuddy/api/codes.py`:
  the same fallback in `GET /api/v1/codes/{code}`.
- `backend/tests/api/test_codes.py`: the Python cases (CI).
- `frontend/src/lib/scanSearch.ts`: the scan search lists the newest spools first.
- `frontend/src/components/filament/scan/scanSpool.ts`: the spool the scan page has open.
- `frontend/src/components/filament/scan/SaveCode.tsx`: "Add `<code>` to Spool #N as …";
  `saveCodeKeys.ts`: the keys it offers and the value each takes.
- `frontend/src/components/filament/scan/ScanCode.tsx`, `frontend/src/pages/filament/ScanPage.tsx`:
  they set the open spool and show `SaveCode` under a code that names nothing.
- `frontend/src/mocks/features/filament/index.ts`: the mock resolves a property value too.
- `tools/go/core/README.md`, `docs/features/spools-and-filament.md`: the new rules.

## Rulings

- **R1. Where the lookup is.** In Go `codes.Resolve`, the one resolver of core, and in
  Python `codes/resolve.py` for `GET /api/v1/codes/{code}`. That route has only a Python copy
  (core forwards it). A move of the route into core needs a new area entry and its deploy
  pin, which is not this issue. The repo rule lets a change edit a route's existing Python
  copy.
- **R2. Order.** A spool label's payload, a place label's address and a typed code come
  first. A text with the typed code shape (`S-999`, `L12`) never falls back to a property
  value: it keeps its "not found" (#8372 D11). Only other text is compared.
- **R3. Equal.** The #8372 `key:value` rule, with any key: a string value, or one string
  item of a list, equals the text in any case. Two values of 8 to 14 digits are equal as
  GTIN-14 (padded with leading zeros), so a scanned EAN-13 equals a stored GTIN-14. A number
  or a yes/no value never matches: a weight of 250 is not a code. A text shorter than 4
  characters never matches, because it would equal a short value by chance.
- **R4. Kinds.** Only the kinds a code can name (spool, spool type, place, item, item kind),
  so the answer keeps the `Resolved` shape. A spool type and its own item share an id
  (#9006); they count as one thing, the type.
- **R5. One thing.** One live thing that matches resolves. An archived thing counts only
  when no live thing matches. So one live spool of a lot resolves even when older spools of
  the lot are archived, and one archived match resolves with `archived` set. Two or more
  live matches, or two or more archived matches and no live one, resolve to nothing: the
  scan keeps its search link.
- **R6. A lot.** A lot is often on many spools. The scan search (`scanSearchPath`) sorts the
  list by spool number, highest first, which is newest first: each new spool takes the next
  number. The search text stays as #8372 made it.
- **R7. The open spool.** The scan page keeps the spool it opened last: an NFC read that
  opened a spool, a scanned code that named a spool (a label in the same photo, say), or a
  pick from the hand picker ("Choose a spool"). A code that names nothing offers to save
  onto that spool. With no open spool, it offers the picker.
- **R8. The keys.** The offer lists the spool's text and list keys from its schema
  (`lot_number`), then `gtin` and `mpn`, then "Another key". A key's type comes from the
  spool's schema, else the spool type's schema, else text. A list key (`gtin`) gets the code
  added, once; a text key gets the code as its value, and the button names a value it
  replaces. A code of 8 to 14 digits also offers "Add to Type T-N as GTIN", since every spool
  of the type shares it. The write is the existing `PATCH /api/v1/entities/{entity}/properties`:
  no new route.
- **R9. After a save.** The offer says what it saved and where, with a link to the spool or
  type. It does not read the scan again: the next scan of the code resolves by R5.

## Checks

Go: `gofmt -l`, `go vet` and `go build` on `internal/codes` and `internal/scan`; the Go tests
run in CI (they need Postgres). Python: ruff and mypy on the changed files; the tests run in
CI. Frontend: `pnpm typecheck`, eslint on the changed files, and vitest on each changed test
file, one at a time.
