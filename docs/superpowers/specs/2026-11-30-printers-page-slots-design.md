# Printers page: AMS slots in a few clicks (#8948)

Status: approved by the owner, 2026-11-30 (session f5c2f8ba).

## Intent

The owner wants to set a filament profile on an AMS slot in a few clicks, as on Bambuddy's
printer dashboard, but better (eh-homelab/ScadBuddy#8948). Today the only slot form is
`frontend/src/components/settings/PrinterAmsSlots.tsx` under Settings → Printers. Its
Configure form asks for a Bambu preset id (`GFA00`), the nozzle temperatures and other free
text.

## The owner's rulings

- 2026-11-29 (on #8948): the slot UI goes on a Printers page, and Settings → Printers loses
  it. The design handles several printers, each with its own AMS units and nozzles. A second
  printer (the H3C) is on the way, so nothing may assume the H2C is the only printer. Build it
  after #8704 and #8756, on the final shared spool picker.
- 2026-11-30 (in session f5c2f8ba): ScadBuddy has no Printers page, so this adds a new
  `/printers` page and a Printers nav item. It does not grow the printer strip on `/prints`.

## Approaches

- **A new `/printers` page (chosen by the owner).** One card per printer. A second printer is
  a second card. The strip on `/prints` stays about the running job and links to the card.
- **Fold-out AMS rows in the `/prints` strip.** Fewer pages, but the strip is about the job
  in progress, and with several printers the rows make it tall. Rejected.

## Design

### The page

- Route `/printers`, with a nav item. Each printer card shows the printer's name, state and
  link (LAN, Bambuddy or none), its nozzles (both on the H2C, with diameters), and its AMS
  units and external spool holder. Each slot is a swatch: colour, material, preset name and
  the remaining filament.
- The page reads `GET /print/printers/now` for the printer list and `GET /printers/{id}/ams`
  for each printer, and refreshes on the `printers` websocket events, as the `/prints` strip
  does.
- A printer with no LAN link shows its slots read-only, with a line that says why.
- Each printer strip card on `/prints` links to its card on `/printers`.

### The slot dialog

- A click on a slot opens one dialog.
- **A slot that holds an RFID spool** shows the values read from the tag and asks nothing.
  Read the tag again and Unload stay there.
- **Choose a spool.** The shared spool picker (#8704, #8756) opens with the slot's material
  as the search. The server resolves the preset id, the temperatures and the colour from
  the spool (`POST …/configure {spool_id}`, as today).
- **Or choose a preset.** A list of the presets that fit this printer's model and this
  slot's nozzle: ScadBuddy's own presets and the slicer's system presets. The preset gives
  the preset id and its name. The temperatures come from the preset, or from the material's
  defaults when the preset has none.
- **Advanced** (closed by default) holds today's free-text fields.
- **Suggest:** when the chosen spool's type has a preset for this printer model and nozzle,
  the dialog shows it first and marks it "suggested".
- **Warn:** a slot whose preset does not match the spool in it shows a warning on its swatch
  and in the dialog, with "Use the spool's preset" as a one-click fix.
- **Remember per spool (#6219):** when the person sets a preset that differs from the
  spool's suggested one, a "Remember for this spool" toggle (on by default) stores it as the
  spool's own preset for that printer model and nozzle (the existing spool presets,
  `filament_spool_set_presets`). The next time the spool goes into a slot, that preset is
  the suggestion.
- Load, Unload, Reset and the unit's label rename move from Settings to the card and the
  dialog.

### Several printers and nozzles

- The slot's nozzle and extruder come from the printer's report (`ams_slots.py`
  `slot_extruder`, `nozzle_of`). The `/ams` view gets them per slot.
- The printer's model comes from its row, not from the fixed `PRINTER_MODEL = "H2C"`
  (`bambuddy/resolver.py`), for the slot routes. A printer whose model has no preset for a
  spool gets no suggestion, and the dialog offers the preset list and Advanced.
  The print path's own H2C-only rule (`print_run.py`) is outside this issue.

### Backend changes

- `SlotView` (the `GET /printers/{id}/ams` answer) gets `extruder`, `nozzle_diameter`,
  `rfid` (the slot's spool came from a tag) and `spool_id` (the spool linked to the tray, if
  any).
- `configure_values` takes the printer model from the printer row.
- A new read: the preset choices for a slot (printer model, nozzle, optional material).
  ScadBuddy's own presets are in Go core's `filament-presets` area. The slicer's system
  presets come from the slicer profile tree, which only the Python API holds
  (`slicing/catalogue.py`). So this read is a Python route next to the other slot routes.
  This goes against the rule that new routes are written in Go (#7667), because Go core has
  no copy of the profile tree. If that is wrong, the cost is one more Python route to move
  when the catalogue moves.
- No migration: the per-spool memory uses the existing spool presets.

### Settings → Printers

- The slot form (`PrinterAmsSlots`) leaves Settings → Printers. In its place, a link says
  where the slots are now.

## Goals and non-goals

- Goal: a slot is set in at most three clicks from the Printers page (slot, spool or preset,
  confirm).
- Goal: nothing assumes one printer, one nozzle or the H2C.
- Non-goal: printing on a model other than the H2C (the print resolver's rule stays).
- Non-goal: control through Bambuddy. It uses ScadBuddy's own LAN link only (#7641).
- Anti-goal: a free-text preset id on the main path.

## Left to the builder

- The swatch look, the dialog's layout and the empty and offline states (load
  `frontend-design`).
- The exact shape of the preset-choices answer.
