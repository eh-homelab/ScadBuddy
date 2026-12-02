# Batch scan: take in a box of items on one screen

Issue: #9484. Status: design, approved in conversation on 2026-12-02.

## Intent

A person opens a box of many things, such as a filament mystery box whose contents the
invoice does not list. Today they must scan each spool, open it, and go to the invoice,
the place and the photos one at a time. They want to tap everything first, on one
screen, and then sort the whole list out: put spools on the invoice, set where they go,
add photos, or hand the list to the assistant.

## Goals

- **Collect.** On the scan page, a batch takes every read (an NFC tap, a phone-app tap,
  a QR or barcode from the camera, a paired phone's read) and adds one row at once. A read
  of a tag or a code that is already in the list adds no second row. The person presses
  **Stop** when the box is empty.
- **Confirm the count.** After Stop, the page asks "N scanned. Is that the count?" with
  **Yes** and **Scan more**.
- **Review.** Each row says what the read is, with details:
  - a known spool: its code, type, colour, place and grams left;
  - a place: its code and name;
  - another code: what `GET /codes/{code}` names;
  - an unknown Bambu tag: the spool data the tag holds (material, colour, label weight),
    and the best-ranked spool it may belong to, when there is one.
- **Act on a selection.** Each row has a check box, and the list has "Select all". With
  rows selected, the person picks an action:
  - **Add to invoice.** The next screen picks the invoice and shows the lines it will add.
  - **Set location.** Move the selected spools to a place.
  - **Add photo.** Take or pick a photo for each selected row.
  - **Make spools.** Make spools from the selected unknown tags.
  - **Ask the assistant.** Start an assistant session with the list.
- **Keep going.** After an action, the rows stay in the list with a mark of what was done
  ("on invoice BBLUS…", "moved to Shelf 2"). The person selects again until the list is
  done, and then presses **Clear batch**.
- **No weighing.** A spool made here is full. Its grams left are its label weight, and
  its empty weight comes from its insert, as for any spool.

## Non-goals

- No change to flows or the task screens. The batch is a mode of the scan page, not a
  flow script.
- The batch does not confirm or amend an invoice. It saves lines on a draft invoice and
  links to the invoice page, where the person confirms.
- No new bulk move route. Set location moves one spool per call, as the spool list does.
- Rows that are not spools (a place, another code) are shown, can be selected for
  **Ask the assistant**, and are left out of the other actions.

## Anti-goals

- A tap must never change a spool. Only an action the person picks writes anything
  (the tag-read route's own record of the tag is the one exception: it exists today).
- An unknown tag becomes a spool only when an action needs a spool (Make spools, Add to
  invoice, Set location, Add photo), never on the tap.
- A reload of the page, or the phone app going to the background, must not lose the list.

## Constraints

- The phone app shows `/scan` in a WebView, and its native reads reach the page through
  `nfc-polyfill.js` and `nativeMifare.ts`. The batch uses the same read path
  (`NfcSession`, `postTagRead`, `useScanCamera`, `UseMyPhone`), so it works in the app with
  no app change.
- New backend code goes in Go, Rust or the agent (TypeScript); no new Python. The batch
  uses existing routes, and adds one agent route for the assistant hand-off.
- An invoice line that adopts spools must name the spool type's item
  (`filament_spool_types.item_id`; Go `Stock.SpoolTypeOf`), have kind `stock`, and adopt
  no more spools than the units it receives (`invoice_lines.go` `checkAdopt`).
- `PUT /inventory/invoices/{id}/lines` replaces the whole list, so the batch sends the
  invoice's current lines plus its own.
- Text from a tag is untrusted. The assistant hand-off passes it as data, not as
  instructions, as the invoice import passes a file.

## Approaches

1. **A batch mode on the scan page (chosen).** The page already reads every kind of tag
   and code, in the browser and in the app, and the scan cards already show a spool, a
   place and a new tag. The batch adds a list, a review step and an action bar on top.
   It needs one new agent route and no change to the app.
2. **A flow that loops a scan prompt.** It needs no new page, but each scan is its own
   task form, so the list is never on one screen; it is the thing the person asked to
   avoid.
3. **A new flow widget, a list of scans.** It keeps flows as the engine, but the phone app
   draws task forms natively (`TaskForm`), so the widget would need a web and an app
   version, and the actions after the list do not fit a single form.

## Design

### State

The batch lives in the browser, in `localStorage`, under one key per signed-in person, so
a reload or a WebView restart keeps it. Each row holds the read's key (the tag UID, else
the code), what the read answered (`TagReadResult`, or the code's `resolved`), when it
was read, the spool id once one exists, and the marks of the actions done to it.

### Screens

```
Collect                                   Review
+-----------------------------------+     +-------------------------------------------+
| Batch: tap or scan each item.     |     | 6 scanned. Is that the count? [Yes][Scan more]
|                                   |     |                                           |
| 6  tag 7E74..  New: PLA Basic,    |     | [x] New spool: PLA Basic, Jade White,     |
|    Jade White, 1000 g             |     |     1000 g (tag 7E74..)                   |
| 5  S-36  Spool #36                |     | [ ] S-36 Spool #36, Shelf 2, 412 g        |
| 4  L-12  Shelf 2 (a place)        |     | [ ] L-12 Shelf 2 (a place)                |
| ...                               |     | [x] New spool: PLA Silk, Gold, 1000 g     |
| [Undo last]              [Stop]   |     |                                           |
+-----------------------------------+     | 2 selected: [Add to invoice] [Set location]
                                          |   [Add photo] [Make spools] [Ask assistant]
                                          +-------------------------------------------+
```

- The scan page gets a **Batch** button. In a batch, a read does not open its card and
  does not follow "Open what I scan at once". It adds or refreshes its row, and the page
  keeps scanning.
- A read that fails (a 4xx, no network) adds a row that says why, with **Retry**.
- **Undo last** takes the newest row off the list.

### Actions

- **Make spools.** For each selected unknown tag, make the spool from the tag's `draft`
  as `useSpoolFromTag` does (create, then bind the tag), with `added_full` and grams left
  at the label weight. A tag whose draft names no spool type cannot be made here: its row
  says so and offers its New tag card (`NewTag.tsx`) inline, where the person picks the
  type.
- **Add to invoice.** First makes spools for any selected unknown tags. Then a second
  screen:
  1. Pick the invoice: drafts first, searchable by number and supplier, on `GET /invoices`.
  2. A table of the lines it will add: one line per spool type, with the quantity, the
     spools it adopts, and the type's item. The unit price is blank, for the person to
     fill.
  3. **Split a line** (optional): pick one of the invoice's lines, such as the mystery
     box's one line. Its amount is split over the new lines by spool count, and the line
     is taken off. Each price stays editable before Save.
  4. **Save** sends the invoice's lines plus the new ones to
     `PUT /inventory/invoices/{id}/lines`, and links to the invoice page.
- **Set location.** Pick a place (the place picker the spool list uses), or use a place
  that is in the selection. It moves each selected spool with
  `POST /filament/spools/{id}/move`, `if_occupied: refuse`. A refusal (`box_full`, a
  stale move) marks that row with the reason and moves the rest.
- **Add photo.** Walks the selected rows one at a time with the scan cards'
  `PhotoButtons` (role `spool_label`), after making the spool when the row is an unknown
  tag.
- **Ask the assistant.** `POST /api/v1/ai/scan/batch` with the selected rows. The agent
  route starts a session as the browser user, sends a first message that lists the rows
  as data (code, spool id, type, colour, place, grams left, the tag's decoded fields), and
  answers `{session_id}`. The page opens it with `useAssistantOpener().openSession`. The
  route follows `agent/src/routes/invoiceImport.ts` for the session start, the origin
  check and the refusals.

### Rules settled after the builder check

These are the designer's calls, not the owner's; the owner may change them.

- **One spool, two tags.** A Bambu spool has two RFID tags with different UIDs and one
  tray UUID (`BambuFields.tsx` `tray_uid`). A Bambu read's row key is its tray UUID, else
  the tag UID, else the code. The second tag of a spool refreshes its row and adds none.
  The count is of rows (spools and other things), and the Collect screen also says how
  many taps it took. The owner confirmed the count is of spools (2026-12-02).
- **The second tag** (the owner, 2026-12-02). A Bambu row shows whether both of its tags
  were read ("1 of 2 tags"). **Scan second tag** arms the next read for that row: a read
  with the same tray UUID fills it, and any other read is refused on the row with the
  reason. Reading the second tag needs no new write: core's tag-read route already adds a
  second UID to the tray's tag (`filament_tag_uids`, migration
  `20261127T0409Z_filament_tag_uids_reads.sql`), so either tag opens the spool later.
- **The row model.** The batch is a list of rows, and each row holds a list of its reads
  (one or two taps for a Bambu spool, one for anything else).
- **One device** (the designer's call). The batch is kept on the device that collects it.
  A batch that follows the person from the phone to a desktop needs server state and a Go
  CRUD route; it is out of scope.
- **A ranked candidate.** An unknown tag whose read has candidates shows the best one on
  its row ("May be spool #36") with **This is #36**, which binds the tag to it as the New
  tag card's button does (`bind_spool_id`), and **Not this one**, which hides it. An action
  that needs a spool makes a new one for a row whose candidate is neither accepted nor
  hidden only after the person confirms "Make N new spools; M may be spools you have".
- **Items with no tag or code** are out of scope. The person adds them on the invoice page
  as today.
- **Required spool properties** (#7703). Make spools asks for the required properties
  once, in one form for all the rows it makes. A row whose create is still refused keeps
  its reason and offers its New tag card inline.
- **Known spools on an invoice.** Add to invoice includes known spools. A spool already
  adopted by a line of any draft invoice (from the drafts the picker loads) is marked on
  the add screen and left out unless the person ticks it back in. A spool that a confirmed
  line holds is left out, with its invoice named.
- **Prices.** Save waits until each new line has a unit price. **Split a line** gives each
  new line the split line's tax treatment: when the invoice's lines carry `line_tax`, the
  split line's tax is split as its amount is. Amounts round to 4 decimal places, and the
  last new line takes the remainder, so the sum equals the split line's amount exactly.

## Left to the builder

- Component and file names under `frontend/src/components/filament/scan/`.
- How the action bar looks on a phone (it must fit a phone screen; the app is the main
  place this is used).
- Whether the invoice picker becomes a shared component.
- The agent route's exact prompt text, within the rule that tag text is data.
