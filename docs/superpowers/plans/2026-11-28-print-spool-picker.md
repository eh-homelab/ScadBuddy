# The print and slice dialogs choose spools with the shared spool picker (#8703)

## Goal

The print dialog (`components/PrintPicker.tsx`, which the slice and quote flows also use)
names a spool in two places: the slot's spool (`components/FilamentPicker.tsx`) and the spool
in a filled tray with no record (`components/print/TrayQuestion.tsx`). Both get the shared
picker of #8699 (`components/filament/IdentifySpool.tsx`): a tag tap, a label code or photo,
and a pick by hand with search, filters, details and "Show archived".

## Files

- `frontend/src/lib/spoolRestore.ts` (new): the restore of an archived spool and the text of
  its failure, moved out of `UnknownSpoolDialog.tsx` so that three dialogs share it.
- `frontend/src/components/filament/UnknownSpoolDialog.tsx`: uses `restoreSpool`.
- `frontend/src/components/FilamentPicker.tsx`: "Find another spool" under an open slot.
- `frontend/src/components/print/TrayQuestion.tsx`: "Find another spool" under the
  candidates, and the picker itself when the tray has no candidate.
- `frontend/src/components/PrintPicker.tsx`: passes the re-read and the held spools.
- Tests: `FilamentPicker.test.tsx`, `TrayQuestion.test.tsx`.
- Docs: `docs/features/spools-and-filament.md`.

## Rulings

1. **The suggestions stay as each dialog draws them, on top.** The slot's tile grid (the
   ranking, the groups per unit, the sides, "used by slot N", the filters and the "Loaded in a
   printer" and "Enough for this print" toggles) and the tray's candidates (the yes or no
   question, "kept in", the spool's number link, "Needs type") show more than `PinnedSpool`
   can hold. So `IdentifySpool` goes under them as "Find another spool", without `pinned`.
   The dialog's own list is the pinned list in all but the prop.
2. **A slot takes only a spool that the plan can use.** `narrow` keeps the SB spools of the
   options that the slot shows (`sb_spool_id`). A tag or a code that names another spool is
   refused with the reason on a native run: the spool is in no tray of this printer. On
   Bambuddy's path the options hold every unarchived spool, so only an archived spool or one
   newer than the read is missing (rulings 3 and 4).
3. **An archived spool is restored first, and only where the restore can make it usable.**
   On Bambuddy's path the options list every unarchived spool, so the slot picker sets
   `allowArchived`. Picking an archived spool shows "Restore and use"; that sends
   `POST /filament/spools/bulk-restore`, then the dialog reads its choices again and carries
   the plan with the restored spool in that slot (the re-arrange's `CarryBox`), so the other
   slots keep their picks. A failed restore changes nothing and says why. On a native run the
   choices are the loaded trays, and a restored spool is in none, so no archived spool shows.
4. **A spool made from an unknown tag** on Bambuddy's path is not in the options read before
   it existed: the slot picker reads the choices again with it carried, as after a restore.
5. **The tray question** may link a spool that no tray holds now. `narrow` drops the spools
   the dialog's read shows in a tray (and the ones another question just claimed); a tag or a
   code that names one is refused. An archived spool is restored before the link. A spool
   that the dialog's read does not hold (one made from a tag) can be linked; the server judges it.
6. **Other choosers** that the issue's sweep lists (`PrinterAmsSlots` "From a spool",
   `scan/NewTag` and `TagCandidates`, `flows/widgets/ScanField`, `SpoolMatchPicker`,
   `LedgerTab`'s spool filter) are not the same shape (other rules, multi-select, or a filter
   box), so this change leaves them and the PR lists them.
