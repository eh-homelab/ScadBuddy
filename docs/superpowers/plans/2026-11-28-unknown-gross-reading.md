# The unknown-spool dialog takes the scale's gross reading (#8760)

## Goal

The owner, 2026-11-28: "Why is it net weight 'without the spool'? That is not possible. You
should deal in gross weight, as you'd put it in the AMS."

The unknown-spool dialog and the resolve route take the scale's reading of the whole spool
(`reading_g`). The server takes off the spool's effective empty weight and records the
filament left, with the weighing's rules (#7681, #7682, #7683).

## Files

- `tools/go/core/internal/unknowntrays/resolve.go`: the body takes exactly one of `reading_g`
  and `net_weight_g`. The activity gets both, the one not sent as null. The failure types
  `no_empty_weight` and `reading_below_empty` are 422 problems with those codes.
- `tools/go/core/internal/unknowntrays/list.go`, `rank.go`: each candidate has
  `empty_weight_g`, the effective empty weight (`empty_weight.effective_on`'s join).
- `backend/scadbuddy/filament/unknown_resolve.py`: `ResolveInput` takes exactly one weight.
  A reading takes off `effective_on`; none is `no_empty_weight`, a negative result is
  `reading_below_empty`. The `weighed` event keeps `ledger.breakdown`.
- `agent/src/tools/filament.ts`, `agent/src/api/unknownTrays.ts`: the tool
  `filament_unknown_tray_resolve` takes `reading_g` or `net_weight_g` and names the two new codes.
- `frontend/src/components/filament/UnknownSpoolDialog.tsx`, `frontend/src/lib/unknownSpools.ts`
  (`prefillReading`), `frontend/src/api/unknownTrays.ts`, the msw mock
  `frontend/src/mocks/features/filament/unknownTrays.ts` and their tests.
- Docs: `docs/features/spools-and-filament.md`, `tools/go/core/README.md`, `frontend/CLAUDE.md`.

## Rulings

- R1. The empty weight is the weighing's: `empty_weight.effective_on` (the spool's own insert,
  else its type's insert). No second rule.
- R2. The codes are the weighing's own (`POST …/spools/{id}/events`): `no_empty_weight` and
  `reading_below_empty`, both 422. The dialog and the tool act on the same codes everywhere.
- R3. `net_weight_g` stays, exactly one of the two. The dialog sends it only when the person
  chooses "Link with … g of filament" after a `no_empty_weight`.
- R4. A reading equal to the empty weight is 0 g of filament, and is booked. Only a reading under
  it is refused, as the weighing does.
- R5. D4 (the first weight sets the label weight of a new spool) uses the filament, the reading
  less the empty weight.
- R6. The prefill is the remain percent of the label weight plus the empty weight. With no empty
  weight known there is no prefill.
- R7. The dialog gets a candidate's empty weight from the list (`empty_weight_g`). For a spool
  that `IdentifySpool` names, it reads the insert catalog once and takes the spool's effective
  insert's weight. A catalog that cannot be read gives no prefill; the server still decides.
- R8. "Set the empty weight" links to the spool's page, where the person picks its insert:
  the dialog cannot set an insert itself.
- R9. The new list field is Go's only: the list route has no Python copy.
