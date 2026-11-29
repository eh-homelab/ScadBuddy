# The spool picker: every way on every device (#8758)

## Goal

The shared spool picker (`IdentifySpool`) gives every way to name a spool on every device: the
ScadBuddy app on a paired phone (tap and scan, app first, #8704), Web NFC where the browser has
it, the live camera where it works, and an attached photo everywhere. The unknown-spool dialog
also offers "Read the tag again" for a tray whose report gave no tag. The colour swatches are
large enough to judge at a glance, and the dialog and the picker use the room of a wide screen.
Every caller of `IdentifySpool` (the unknown-spool dialog, the home return, the swap) gets this.

## Files

- `frontend/src/components/filament/identify/SpoolScanWay.tsx` (new): the one Scan way. It wraps
  `CodeWay`, puts `PhoneRow` above it and the Web NFC listener under it, and holds the tag
  answers (`UnknownTag`, the unseen Bambu side) that were `IdentifySpool`'s `TagWay`.
- `frontend/src/components/filament/identify/PhoneRow.tsx` (new): "Tap on my phone" and "Scan on
  my phone", the "open the app" line, and "Pair a phone".
- `frontend/src/components/devices/phoneReads.ts` (new): what `UseMyPhone` and `PhoneRow` share:
  `usePhones` (the polled list, the 404 rule, the in-front rule) and `decodeDeviceRead`.
- `frontend/src/components/devices/UseMyPhone.tsx`: uses `phoneReads.ts`; same behaviour.
- `frontend/src/components/devices/AddDevice.tsx`: a `compact` button ("Pair a phone").
- `frontend/src/components/filament/identify/CodeWay.tsx`: "Attach a photo" on every device,
  `live` camera, `lead`, `children`, `control` (`CodeTools`) and `onRead`; only the newest read
  names a thing.
- `frontend/src/components/filament/identify/usable.ts` (new): the archived rule, shared.
- `frontend/src/components/filament/IdentifySpool.tsx`: two ways ("Scan a label, barcode or
  tag", "Pick by hand"), the wide layout, 32 px row swatches, a large swatch in the details.
- `frontend/src/components/filament/ReadTagAgain.tsx` (new) and `UnknownSpoolDialog.tsx` (one
  line for it, the dialog's width and the large reported colour).
- `frontend/src/components/filament/RgbaSwatch.tsx`: the `row` size (32 px).
- `frontend/src/components/FilamentPicker.tsx`, `print/TrayQuestion.tsx`: the `row` size on
  their spool rows and tiles only.
- `tools/go/core/internal/unknowntrays/list.go`, `rank.go`: the list's `tag_read`.
- Mocks: `mocks/features/scan.ts` and `mocks/features/filament/tags.ts` take a device read
  (`read_id`); `mocks/features/filament/unknownTrays.ts` seeds `tag_read: false`.
- Docs: `docs/features/spools-and-filament.md` ("The dialog's picker", the swap),
  `docs/architecture/processes.md` (the list's `tag_read`).

## Which pattern each way reuses

- One Scan way that listens on every reader at once: `components/flows/widgets/ScanButton.tsx`
  (#8550). Its camera is `identify/CameraReader` with `identify/camera` `detectorClass`, and it
  opens at once (`live`), as the scanner does.
- Phone tap and phone scan: `UseMyPhone` and `DeviceCall` (#7905), through the shared
  `phoneReads.ts`. Pairing is `AddDevice`.
- Tag reads (phone and Web NFC): the Scan page's tag path, `POST /filament/tags/reads`, then
  `UnknownTag` with `scan/useSpoolFromTag` for a tag no spool holds, as `NewTag` does.
- Code reads (phone, camera, photo, typed): `CodeWay`'s path, which reads codes with
  `lib/scanSearch.ts` (a barcode that names no spool becomes a search) and the `codes/{code}`
  lookup. `lib/scanRead.ts` `parseRead` is not used here: `CodeWay` already folds codes the same
  way through the server, and the picker needs the spool, not only the code.
- Read the tag again: `PrinterAmsSlots`'s `refresh` (`api.slotCommand`, `usePrinterCommand`,
  the same confirmation and the same "off while loaded" rule).

## Rulings

- One Scan way, not a toggle per reader: the owner asked for the `ScanButton` pattern, where
  every reader listens at once. The newest read wins: each read gets a number, and an answer
  that is not the newest read's names nothing. This keeps #7168's rule that a late answer never
  replaces a spool the person named since.
- The toggle reads "Scan a label, barcode or tag": it names what the way reads.
- The phone row shows first (app first, #8704). With no phone in front it is one small line and a
  small "Pair a phone" button, so the way stays compact.
- A phone tag read binds by its UID alone when it makes a spool: core already stored what the
  phone read (#8244), so the page sends no records.
- "Attach a photo" has no `capture` attribute, so a desktop can pick a file; a phone's file
  chooser still offers its camera. It sends `source: 'file'`.
- `tag_read` is a new field on core's list, not a second read: the row already holds `tag_uid`
  and `tray_uuid`. An older core leaves it out, and the dialog then offers the refresh (it is a
  read, and it asks first).
- The refresh keeps Settings' rules and confirmation word for word, so the two places never
  disagree about when the printer may move.
- Swatches: `row` (32 px) for every spool row; `lg` (44 px) for the picked spool's details and
  the dialog's reported colour. The print dialog's tiles and the tray question's rows take `row`;
  nothing else in those two files changes, to keep the merge with #8750 small.
- Wide screens: the dialog grows to `max-w-4xl` (lg) and `max-w-6xl` (xl). The picker puts the
  suggestions beside the ways from `lg`, and the list height follows the window
  (`min(55dvh, 36rem)`). A row in a list at least 32rem wide shows the product, the grams and the
  place in columns, from one set of texts (`@lg:contents`), so a screen reader reads each row
  once.
