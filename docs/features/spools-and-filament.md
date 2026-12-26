# Spools and filament

## What it does

The **Filament** section is ScadBuddy's own filament inventory. It covers:

- spools and spool types, with tags, presets and K values;
- catalogs (brands, materials, colours and more);
- suppliers, price sheets, invoices and a shopping list: since #9006 (K3) one purchasing model
  serves every kind of good, described in [inventory.md](inventory.md#purchasing);
- locations with humidity and temperature sensors;
- RFID tags, NTAG labels, and printed QR labels for spools, places, printers, AMS units and slots;
- a printer's K-profiles (pressure advance) over ScadBuddy's own LAN link: list, set, batch set,
  delete, and ScadBuddy's notes on them;
- a printer's AMS slots over ScadBuddy's own LAN link, on the Printers page: set a slot from a spool, a preset or by hand, refresh and reset,
  load and unload; and ScadBuddy's own saved slicer preset per slot and label per AMS unit;
- a ledger of spool events, with history, metrics and a forecast;
- key-value properties on spools and spool types (#7026);
- unknown spools: a loaded tray that no spool holds is listed, blocks a print to its printer, and the owner links a spool to it (#7143).

The print dialog picks from these spools (ScadBuddy's own, "SB" spools). Tray changes and
finished prints are recorded against them. The inventory can sync with Bambuddy's in
either direction (Settings › Bambuddy › Filament sync). A new spool type with a 3dfilamentprofiles.com id can have its slicer
presets fetched per printer model and nozzle. Filament profiles (#717) bundle print
settings for a filament. The design is the
[filament-management spec](../superpowers/specs/2026-11-14-filament-management-design.md).
The repo skill `.claude/skills/filament-intake` covers adding purchased spools.

### The price book follows the spools

The price book holds one cost per kg for each filament (Filament → Types). Quotes and job
costs use it ([orders-and-quotes.md](orders-and-quotes.md)). You do not need to update it.
When a spool, a spool type or a price setting changes, ScadBuddy imports the price book
again from the spools (#9301). A price setting is `price_book_spool_cost`,
`price_book_auto_update`, `filament_default_cost_per_kg` or `orders_currency`: a write of
the settings (`settings.changed` section `connection`) starts the import, and a save of the
print dialog's remembered choices starts none.

- **Each spool's cost:** its own cost per kg when it is above 0. Else its type's default
  price. Else the setting `filament_default_cost_per_kg`. So a free spool (cost 0) does not
  make a colour free.
- **A spool's value left uses the same cost** (#9301). The inventory summary, the spool's
  history (cost used and value left), the hover card, the Metrics tab's stock and material
  numbers, and the `scadbuddy_filament_stock_value` gauge ask Go's costing
  (`InventoryCore.costs`, a use query of each spool's grams left) once per read
  (`backend/scadbuddy/filament/values.py`). Python sums Go's answers and rounds each
  total it shows once. The summary and the metrics value an empty spool at 0 without
  asking Go. A spool's hover card asks Go for its cost per kg even when it is empty, and
  shows no value when the spool has no cost. When Go does
  not answer within `COST_READ_SCHEDULE_TO_CLOSE` (`backend/scadbuddy/inventory/core_client.py`),
  the read still answers: every value is null and the response says
  `value_unknown: true`, and the gauge has no series rather than a wrong 0.
- **One filament's cost** comes from all its unarchived spools. The setting
  `price_book_spool_cost` selects the rule:
  - `average` (the default): the average of the spool costs, weighted by the grams left on
    each spool. When no spool has grams left, the plain average.
  - `newest`: the cost of the highest-numbered spool that has a cost.
- **A small change keeps the cost.** When the new cost is less than 0.01 per kg from the
  price book's cost, the price book keeps its cost (`costing.KeepTolerance` in
  `tools/go/core/internal/costing`). So a change of less than a cent per kg (rounding, or a
  print from spools of one price) does not reprice a colour. A storefront price is not lost when
  a cost moves: its slice is keyed without cost, and each read prices it with the book as it
  stands ([orders-and-quotes.md](orders-and-quotes.md)).
- **A cost you set by hand stays.** The import does not change it. The price book's
  Filaments table shows "set by hand" under such a cost. To give the row back to the
  import, click **Use spools' cost** on its row. The next import sets its cost from the
  spools. You can also send `cost_source: "import"` in
  `PATCH /api/v1/orders/price-book/filaments/{id}`, or call the assistant's `price_book_set`
  tool with `filament` holding the row's `filament_id` and `cost_source: "import"`. The
  import report says "cost kept ..., as set by hand" for each row it held (`kept_manual`).
- **Spool types** (#9301). A type's `filament_id` names the price book row of its
  identity: its material, subtype and brand names, its colour and its alpha. Saving a type
  writes no row; a save that sets its cost or identity looks the row up, and `filament_id`
  is null when the book has none. The import links every unarchived type, with a cost or
  not, to its identity's row. A type with a cost above 0 whose identity has no row gets one
  from the import, with the type's colour name, colour, alpha, stops and effect (its colour
  stays the type's: `colour_source` `manual`). A row that only such types hold (no spools
  matched it in the import) takes Go's cost for them: the plain average of their costs
  (`average`) or the highest-numbered type's (`newest`), else `filament_default_cost_per_kg`
  (`tools/go/core/internal/costing`, a type query). A row that spools matched is priced by
  its spools. A type with no cost gets no row. The import report lists a row it made or
  priced for types with their `type_ids` and no `spool_ids`
  (`backend/scadbuddy/orders/spool_import.py` `_type_pass`).
- **What waits for the next import.** A type's insert, and a change of its cost, material,
  subtype, brand or colour, start an import. Archiving or restoring a type, or changing only
  its colour name, stops or effect, start none: the book follows at the next import. An
  archived type keeps the row it names.
- **Rows from before the import was automatic.** The migration that added `cost_source`
  marks a row `manual` when no import ever linked it to spools (no `spool_colour` and no
  `spool_ids`). It marks every other row `import`.
- **To stop the updates,** turn off the setting `price_book_auto_update`. Turn it on again
  and ScadBuddy imports once.

The design is [the costing design](../superpowers/specs/2026-12-01-costing-plumbing-design.md).

## How it works

The spools and the ledger live in the `filament_*` tables, written by the API. The print
worker brings in Bambuddy's side:

- `FilamentBbSync` pushes to Bambuddy;
- `FilamentBbPull` reads from it, and books the grams Bambuddy counted for each print on
  the linked spools, unless `filament_sync`'s `spools` and `weights` are both `off` (#11521);
- `SensorNotifyPass` sends location-sensor alerts through Bambuddy every minute.

On the API's `library` queue, `SpoolRefresh` runs on a Schedule. It refreshes the kept
presets, runs the pull, re-records any tray changes that were missed, and reconciles RFID
state.

A spool is made in three ways besides one at a time (#7150, plan
`docs/superpowers/plans/2026-11-23-spool-create-ops.md`):

- **Bulk create.** The spool form's "How many spools" (1 to 100) makes that many identical
  spools in one request, `POST /filament/spools/bulk`. Each gets its own number and its own
  `created` event. The place, presets and K values are written in the same transaction. The
  request needs an `Idempotency-Key`; the form sends one per opened form, so a retry or a
  second click makes no more spools. A bulk create never goes into a printer's tray.
- **Copy.** A spool's "Copy" button opens a new spool form filled from
  `GET /filament/spools/{id}/copy`. The copy keeps the type, the spool's own values, its
  note, presets, K values and shelf place. A preset row that a migration made stays such a
  row, so the copy's first type drops it as it would the source's (R-7150-11). The copy
  leaves out the number, tags, tray, weight history, weight lock and whether the source was
  added full (R-7150-10).
- **Create from slot.** "New spool from this tray" makes a spool from what the printer last
  reported in the tray over the LAN: its material, its `#RRGGBBAA` colour and a tagged
  tray's tag. The spool is placed in the tray, and the tray's previous spool moves to no
  place. ScadBuddy builds it from its own report; nothing reaches Bambuddy. The spool has no
  type yet. The route is `POST /printers/{id}/trays/{ams}/{tray}/new-spool` and needs an
  `Idempotency-Key`. The button is on the native print dialog's tray question and on an
  empty AMS tray's place page. The dialog asks about every unanswered native tray, one with
  no shelf candidate too; that question offers only this button and the skip (R-7150-9).

The agent's `filament_spool_upsert` takes `quantity` and `copy_of`, and `create_tray_spool`
makes a spool from a tray. A resend of a copy reads its source again: its key names the
draft it read, so an unchanged source makes nothing twice and a changed one makes a new set
(R-7150-8).

The Spools tab's bulk bar acts on the selected spools (#7151, plan
`docs/superpowers/plans/2026-11-23-spool-bulk-ops.md`):

- **Edit fields.** A dialog lists every field a spool's edit sets, except archived. Each
  ticked field is set on every selected spool; a ticked field left empty clears the spool's
  own value, so it takes its type's. It is one request, `POST /filament/spools/bulk-update`,
  and all or none: when one spool refuses, nothing changes and the reason names that spool.
  Each spool that changed gets its own `edited` event.
- **Archive and Restore.** One request each, `POST /filament/spools/bulk-archive` and
  `/bulk-restore`. The answer lists the spools changed, those already so and the ids that
  name no spool, and the bar reports it once.
- **Reset used.** After a confirm, `POST /filament/spools/reset-consumed` puts a
  `consumed_reset` event on each selected spool (#7149), in requests of at most 500 ids. The
  grams left stay; the report says how many counters were reset and names each spool that no
  longer exists. When a request is refused, the earlier ones stand, the rest are not sent, and
  the report says which spools were not reset.

An AMS tray's place page that holds a spool has "Take the spool out of this tray"
(`DELETE /printers/{id}/trays/{ams}/{tray}/spool`): the spool moves to no place.

The Spools and Tags tabs find a tag by its UID or tray UUID. A search token of at least 4 hex
digits matches a spool's open tag that holds it, with `:` and `-` left out, so `04:A1:B2`
finds tag `04A1B2…`. The agent's `filament_spool_list` `q` does the same. Its bulk tools are
`filament_spools_bulk_update` and `filament_spools_bulk_archive`.

A tag's History on the Tags tab has "Show raw dump" when a complete read of the tag was stored
(its `raw_blob`, #8271; `components/filament/TagDumpView.tsx`). It shows the dump as hex, block
by block in the tag's 16 sectors, with each data block as text beside it. A sector's key block
is never stored, and the view says so. The dump comes from core's
`GET /filament/tags/{id}/dump` (`tools/go/core/internal/tagreads/dump.go`), which reads the
`tag_dump` blob the tag's `raw_blob` names from the blob store.

Tray changes and print ends are recorded when a printer report is written
(`backend/scadbuddy/filament/capture.py`). They are not a workflow of their own.

A type's cost per kg can be worked out on its page (#7152, plan
[`2026-11-23-catalog-cost-stats.md`](../superpowers/plans/2026-11-23-catalog-cost-stats.md)).
The cost calculator sends a purchase's price, tax, shipping, spool count and net weight to
`GET /filament/cost-per-kg`, which forwards to Go's `/inventory/cost-per-unit` with `uom=g`
(`tools/go/core/internal/inventory/store/purchasing_metrics.go` `CostPerUnit`; #9006 K3;
[inventory.md](inventory.md#purchasing-metrics-and-the-cost-per-unit)). The server
does the sum on exact decimals, in the shop's currency, and writes nothing. "Use as default cost" puts
the result in the type's cost field, and Save writes it. The Metrics tab's "By material
number" section reads `GET /filament/metrics/material-numbers`
(`MetricsStore.material_numbers`). A material number is a type's code, case folded, which
Bambuddy calls `material_number`; archived types of the same code count under it. Each row
gives the types, the spools in stock, their grams and value at cost (Go's, as above), and the grams the
range's prints used, counted as the Consumption chart counts them. The agent reads them
with `cost_per_unit` and
`filament_material_number_stats`.

Filament presets are ScadBuddy's own (#7176, plan
[2026-11-23](../superpowers/plans/2026-11-23-scadbuddy-filament-presets.md)): the table
`filament_presets`, each document a blob with every version kept. A type or spool names one
by the ref `sb-<id>` in `slicer_filament`. The native slicer reads them from ScadBuddy's
store; Bambuddy knows each one only by its mirror's local preset id
(`EffectivePreset.bambuddy_id`), which its slice path and the spool push send. The print
dialog's tray-question answer sends no preset: it names the tray and the spool, and Bambuddy
configures the tray from the spool it already holds (below). The AMS slot configure sends none:
it goes over the LAN and names the preset through the native catalogue (`printers/ams_slots.py`
`slot_ids`). ScadBuddy owns the presets, and Bambuddy is at most a mirror target or
the source of an import (#7244, the owner's decision of 2026-11-23): ScadBuddy keeps no
copy of Bambuddy's local presets, and the native slicer, the print dialog and the profile
fill read none. Bambuddy's presets come in three ways only, each reading `GET
/local-presets` itself and writing only `filament_presets`: the scheduled pull's import
while `filament_sync.presets` is `bb_to_sb` or `two_way` (a binding that names a Bambuddy
local preset is moved to a ScadBuddy preset made from it, and a preset made in Bambuddy
takes a new version when Bambuddy edits it); the one-time import, whatever the direction
(`POST /filament/presets/bambuddy-import`, Settings › Bambuddy › Imports' "Import presets
from Bambuddy now", agent `filament_bambuddy_presets_import`); and the API's start, which
adopts every binding that still names a Bambuddy local id (`adopt_at_start`), unless the
links are another Bambuddy's. A binding left naming one is an error the print dialog shows
(`backend/scadbuddy/filament/sb_presets.py`). While the stored setting
`filament_preset_mirror` is on (the default), each preset ScadBuddy owns is copied to
Bambuddy's local presets after a fetch and at the end of each scheduled pull, whatever
`filament_sync` says, rewritten in place under the same Bambuddy id when it changes; a
failed copy is the preset's `mirror_error`
(`backend/scadbuddy/filament/preset_mirror.py`). One mirror runs at a time, a preset's
Bambuddy id is kept with the Bambuddy it belongs to. That id is a Bambuddy link as the
filament sync's are: the write that stores it records its Bambuddy as the links' one when
none is recorded, so a site whose only links are presets has one too. After the Bambuddy
URL changes the mirror waits, as the filament sync does, until the links are reset
(`POST /filament/sync/reset-links`): a reset that finds the same Bambuddy (proved by the
spool links, or, with no spool linked, by the presets: each linked id listed by the new
URL's Bambuddy, none older than Bambuddy's `updated_at` as ScadBuddy last took it: the mirror's last
write, or for a preset imported from Bambuddy, its last import, #7343) moves the ids to the new URL, and
one that deletes the links drops them (the dry run's and the answer's `presets` count), so
each preset is created on the new Bambuddy (on the same Bambuddy, a second copy, which the
reset dialog says);
meanwhile no path hands Bambuddy an id of the old one. A create whose answer was lost is
found above the highest id listed before it, by its name and its document, not made
twice; when a newer version was written since, it is created again and its `mirror_error`
names the copy the lost create left (#7343); one preset's failure, a Bambuddy id another ScadBuddy preset holds included, is its
own `mirror_error` and never stops the rest.

The Presets view (#7204, plan `docs/superpowers/plans/2026-11-26-filament-presets-view.md`)
reads and writes ScadBuddy's own presets. Go core serves it, not Python: area `filament-presets` in
`tools/go/core/internal/filamentpresets`, with `GET /api/v1/filament/presets` (`?source=`,
`?type_id=`), `GET …/presets/{preset_id}` and `GET …/presets/{preset_id}/diff`, and the writes
described below (`tools/go/core/README.md`). The area is on only when `SCADBUDDY_CORE_AREAS` names it
(`tools/go/core/main.go`). Until then the paths go on to Python, which has a handler for none
of them and answers a 404 with no `code`. The Presets tab and the preset page tell that apart
from a Go 404, which has a `code`, and show "Presets are not on yet on this server"
(`frontend/src/pages/filament/PresetsTab.tsx`, `PresetPage.tsx`). The agent tools say the same
in a `ToolError` that names the area (`agent/src/tools/filament.ts` `presetOk`). Go computes
the mirror state of each preset and stores none: `bambuddy_owned` for source `bambuddy`,
`failed` when `mirror_error` is set and `mirrored_sha256` differs from `sha256`, `pending` when
only the hashes differ, and else `sent`. A `sent` preset can still carry a `mirror_error`: it is
the note of a lost create (`tools/go/core/internal/filamentpresets/mirror.go`). Go strips the
print-host credential keys from every document it returns, as Python does. Python and Go keep
the same rule through shared vectors
(`backend/tests/fixtures/filament-preset-vectors.json`,
`backend/tests/filament/test_filament_preset_vectors.py`, `test-fixtures/filament/preset-wire.json`).
Every answer is `no-store`, and a document over 1 MiB is not read
(`tools/go/core/internal/filamentpresets/document.go`). Only a `manual` preset can be edited: a `3dfp` preset would get a new version from the next
fetch, and a `bambuddy` preset from the next Bambuddy refresh, so each of them is copied first
(plan R3). The three read tools `filament_preset_list`, `filament_preset_get` and
`filament_preset_diff` change nothing (`agent/src/tools/filament.ts`).

The Presets view's writes (plan R2, R7, R11, R12, P21 to P25; restore and commit messages #9989):

- `POST /api/v1/filament/presets/{preset_id}/copy` (body `{name}`) makes a new `manual` preset
  at version 1 from the preset's current document, whatever its source. It answers 201 and the
  new preset's detail.
- `PATCH /api/v1/filament/presets/{preset_id}` (body `{expected_version, name?, set?, unset?}`)
  makes the next version of a `manual` preset. It answers 200 and `{changed, preset}`. An edit
  that changes nothing writes no version (`changed` is false). `expected_version` is a JSON
  integer above 0.
- `POST /api/v1/filament/presets/{preset_id}/restore` (body `{version, expected_version,
  message?}`) makes an old version's document the next version of a `manual` preset. It
  answers as an edit does. A restore of the document the preset holds writes no version
  (`changed` is false). A version the preset never had is 404 `version_not_found`.
- `POST /api/v1/filament/presets/{preset_id}/mirror` sends one preset to Bambuddy again. It
  answers 200 and `{outcome, preset}`. `outcome` is `sent`, `failed`, `busy`, `in_sync` or
  `pending`.
- `DELETE /api/v1/filament/presets/{preset_id}?expected_version=N` (#10123) deletes a preset of
  any source and kind that nothing uses. It answers 200 and `{preset_id, ref, version,
  bambuddy, commit}`. It is refused 409 `preset_in_use` while a spool type, a spool, an AMS
  slot (its saved preset is the `sb-<id>` ref), a fork, a remembered print choice (a template's
  or a library file's `process_name` is the `sb-<id>` ref) or a slice quote that an open order
  item may still print (its `process_name` or a slot's `filament_overrides` names the ref) names
  the preset; `used_by` lists them (`types`, `spools`, `slots`, `forks`, `choices`, `quotes`).
  The tables that name a preset by its ref with no foreign key are locked in the delete's
  transaction before the check, so none can name it between the check and the commit
  (`REF_TABLES`). The delete is soft: the row gets `deleted_at`, every
  list, read and print choice leaves it out, its versions stay, and the presets repository gets
  a commit that removes its file (trailer `ScadBuddy-Preset-Deleted`). A binding can no longer
  name it (the migration `filament_preset_deletes`' trigger, which the type and spool routes
  answer as an unknown preset). When the preset has a Bambuddy copy and Bambuddy is configured,
  the copy is deleted first, under the mirror's lock (`bambuddy` `deleted`, or `gone` for a 404);
  any other Bambuddy failure is 502 `bambuddy_failed` and deletes nothing, a mirror run that
  holds the lock is 409 `mirror_busy`, a write that holds a lock on `REF_TABLES` for longer than `REF_LOCK_WAIT_MS` is 409 `preset_busy` (try again), and a copy of another Bambuddy is 409 `instance_changed`.
  With no Bambuddy the copy is left (`left`) and the deleted preset keeps its Bambuddy id, so no
  import of Bambuddy's presets adopts it again (`backend/scadbuddy/filament/preset_writes.py`
  `delete_preset`). The preset page's "Delete…" is off while anything the delete refuses for
  uses the preset, and says what and what to do (`frontend/src/pages/filament/presetWrites.ts`
  `inUseText`). The detail's `used_by_choices` and `used_by_quotes` (#10158) count the
  remembered print choices and the open order items' quotes by `used_by_on`'s rule, a quote once
  whichever of its fields names the preset (`tools/go/core/internal/filamentpresets/uses.go`);
  `backend/tests/fixtures/preset-use-vectors.json`, which
  `backend/tests/filament/test_preset_use_vectors.py` writes from `used_by_on`, holds Go to the
  same cases. A use saved after the page was read is still refused 409 `preset_in_use`, named
  by the refusal's `used_by`. The agent's tools are `filament_preset_delete` and
  `process_preset_delete`, both approved first.

A name names one preset of its kind (#10093). A copy, a copy of a Bambu preset, a fork, an
edit or a restore that would give a preset a name another filament preset (or, for a process
preset, another process preset) has is 409 `name_taken`, with that preset's ref as
`preset_ref`. An edit that keeps a name the preset already shares is written. The Bambuddy
import does not adopt a preset whose name is taken: its bindings keep Bambuddy's id, and the
API's start warns about those ids apart from the ids Bambuddy does not hold. A 3DFP fetch
makes no preset for a file whose name is taken: that key is `missing` and the run `partial`,
except when the name is another spool type's preset fetched from the same file with the same
values, which the type is then bound to (#10096; `backend/scadbuddy/filament/sb_presets.py`
`name_free_on`). A refresh never fails on a name (#10096): when Bambuddy renames a preset it
owns, or a 3DFP re-fetch renames a file, to a name another preset has, the preset keeps its
name and takes the rest of the new version; the refresh logs a warning, and the fetch a note,
that names the preset with that name (`sb_presets.py` `kept_name_on`). The version's document
holds the kept name too, in `name` and in each `filament_settings_id` entry that held the
file's name, so the version and its document agree and a restore of it gives that name
(#10100, `sb_presets.py` `NamedDocuments`). The mirror then sends a fetched preset to Bambuddy
under the kept name, as ScadBuddy cannot hold two presets with one name. A kept name catches
up: a Bambuddy preset keeps the `bb_updated_at` it had, so each refresh reads it again, and the
next refresh or re-fetch after the other preset gives the name up takes it. When a re-fetch
writes a new version of a preset that another spool type shares (a type of the same file,
above), its notes name those types. Presets that shared a
name before this rule stay as they are. The print dialog lists each ScadBuddy preset by its
`sb-` ref, and a name two of them share shows with the ref after it
(`backend/scadbuddy/bambuddy/choices.py` `filament_presets_by_size`,
`frontend/src/lib/printChoices.ts` `presetLabels`); a spool's preset is shown by its
`slicer_filament_ref` (`bambuddy/filaments.py` `SpoolOption`).

Copy, edit and restore take an optional `message`, the version's commit message: 1 to 2000
characters with no NUL, whose first line is not blank and is at most 200 characters, else 422
`invalid_input`. The detail's `versions` carry each version's `commit` and `message`.
Each version is one commit of `filament/<id>.json` in the git repository `data/filament-presets`
(`backend/scadbuddy/filament/preset_history.py`); the write commits it after its transaction,
the API's start and the housekeeping sweep commit any it missed.
The preset page shows each version's message and its commit as text, the first 7 hex digits
with the whole sha in the title, or "Not committed yet" while `commit` is null. Beside it,
"document" names the first 8 hex digits of the version's document `sha256`, the whole hash in
the title. Each older
version of a `manual` preset has "Restore this version", which asks first. The copy and edit
forms and that confirm have an optional "Commit message" field, checked against these rules as it is
typed and left out of the body when empty (`frontend/src/pages/filament/PresetForms.tsx`
`RestoreDialog`, `presetWrites.ts` `messageProblem`).

Forks (#9990, plan `docs/superpowers/plans/2026-12-06-preset-forks-and-pulls.md`). A fork is a
`manual` preset that follows a base preset of any source: it is pinned to one version of the
base and sets some keys itself (`own_keys`, `name` among them); every other key comes from the
base at the pin (`backend/scadbuddy/filament/preset_forks.py`). A chain of forks holds at most
`MAX_DEPTH` presets, the whole preset at its root included. A preset's detail and each list row
carry `base`, `base_version`, `own_keys`, `behind` (the base has a newer version than the pin),
and for a fork that is behind the keys the base changed since the pin (`changes`) and those of
them the fork sets (`conflicts`). The fork writes take an `Idempotency-Key` and a `message`,
as the copy and the edit do:

- `POST /api/v1/filament/presets/{preset_id}/fork` (body `{name, type_id?}`) makes a fork of the
  preset at its current version that sets only its name. The fork has the spool type `type_id`
  when given (404 `type_not_found` for an unknown one), else the base's. It answers 201 and the
  fork's detail.
- `POST …/{preset_id}/pull` (body `{expected_version, base_version, take_base?}`) moves the
  fork's pin to `base_version`, the base's version the person saw (409 `base_moved` when the
  base has moved on since). Each conflict keeps the fork's value unless `take_base` names it
  (422 `not_a_conflict` for a key that is not one). The version it writes is marked `pulled`.
- `POST …/{preset_id}/detach` (body `{expected_version}`) makes the fork a whole preset with
  the same document, which follows no base (409 `not_a_fork` on a preset with no base).
- `POST …/{preset_id}/rebase` (body `{base_id, expected_version}`) makes a `manual` preset
  follow `base_id` at its current version. It keeps each key the new base lacks or holds with
  another value; the keys only the base has join the preset. A base below the preset in its
  own chain is 409 `cycle`, the base it follows already is 409 `same_base`, and a chain past
  `MAX_DEPTH` is 409 `depth_exceeded`.

An edit of a fork changes its own keys over the base at the pin, and an inherited key cannot
be removed (422 `key_inherited`). The Presets tab puts each fork under its base, with a chip
that says how far behind it is (`presetWrites.ts` `behindText`). A fork's page names its base,
marks each key of the document "own" or "from sb-<base> v<n>", and while behind shows "Base
changes" with "Pull v<n>", which opens `PullDialog` (one "Keep mine" or "Take the base's"
choice for each conflict, "Keep mine" by default). A base's page lists its forks. The actions
are "Fork" (a name and an optional commit message; it opens the new fork), "Re-base…" on a
`manual` preset (a new base picked from the presets less the preset itself, its forks and the
base it follows), "Detach" on a fork (a confirm), and "Fork for colours…" on a preset with a
printer model and a nozzle (`PresetForms.tsx` `ForkForm`, `RebaseForm`, `DetachDialog`;
`ForkForColoursDialog.tsx`).

"Fork for colours" makes one fork for each spool type the person picks and binds each type
to its fork, and the fork takes that spool type as its own `type_id`, so the Presets tab's type
filter lists it under that type. It is a flow in the page over the fork route and `PUT
/api/v1/filament/types/{type_id}/presets`, with no route of its own. The list shows the types
whose material, archived or not, has the preset's material as its name or an alias (compared without regard to case), the preset's own
type's brand first, then by colour name; "Show all types" shows the rest. A preset with no
material lists every type and has no switch. Opening the dialog or "Re-base…" closes the
inline "Fork" form. Each fork is named by default with the type's colour name (or
`T-<number>`) put before the preset name's last ` @` suffix, `DEEPLEE PLA Silk X @H2C 0.6n`
and Amethyst giving `DEEPLEE PLA Silk X Amethyst @H2C 0.6n`, and after the name when there is
no suffix. A name over 200 characters loses the end of the preset's words; only a colour and suffix
that alone exceed 200 characters lose their end. The name can be edited. For each type in turn the dialog forks the preset under that
type's own `Idempotency-Key`, reads the type, and writes its bindings back with the row for
the preset's printer model and nozzle set to the fork (added when the type has none) and every
other row as it was. Each type shows "Forked", "Bound" or its failure. "Try again" runs again
only the types not bound, with the same keys and names, so a type that has its fork is not
forked twice. A type refused with a 4xx other than 408 or 429 is not tried again, because the
same request gets the same refusal. The person closes the dialog, and the page then says how
many forks it made and which types are not bound. A 503 `writes_not_configured` closes the
dialog and says that writes are not on; after a fork an earlier type made, the notice also says
what was made and not bound, and the page reads the preset again.

Process presets (#9991, plan `docs/superpowers/plans/2026-12-06-process-presets.md`). Each
preset has a `kind`, `filament` or `process`, set when the preset is made. A process preset
holds slicer process settings, and an edit sets its keys as for a filament preset, with no list
of allowed keys (#2998). It is `manual`, with no spool type and no Bambuddy id (the CHECK
`filament_presets_process_manual`), and a binding to a spool type or spool that names one is 422
`preset_unknown` (the foreign key on `(preset_id, preset_kind)`). It stays in ScadBuddy: the
mirror selects filament presets only (`preset_mirror.py`, tested by
`test_a_process_preset_is_never_mirrored`), its mirror state is `none`, and a send again of it is
409 `not_mirrored`. The list takes `?kind=` (`filament` or `process`; left out, it is
`filament`), and the routes by id serve both kinds. A fork has its base's kind, and a re-base
onto a preset of the other kind is 409 `kind_mismatch`. A process preset starts as a copy of one
of Bambu Studio's process presets:

- `GET /api/v1/filament/presets/system?kind=process` lists the image's Bambu Studio process
  presets, each with its `compatible_printers`. Go starts the Python activity
  `filament_preset_system_list` under `LibraryRun`, as for the writes; an image with no profile
  tree is 503 `no_system_presets`.
- `POST /api/v1/filament/presets/from-system` (body `{kind: "process", system_name, name,
  message?}`, with an `Idempotency-Key`) makes a `manual` process preset at version 1 whose
  document is `{name, inherits: <system name>, compatible_printers}`. It answers 201 and the
  new preset's detail. A system name the tree lacks is 404 `system_preset_not_found`, and a
  name equal to the system name is 422 `invalid_input`. The default commit message is
  `Copy "<system name>" from Bambu Studio <version>`
  (`backend/scadbuddy/filament/process_presets.py`,
  `tools/go/core/internal/filamentpresets/systemcopy.go`). With `kind: "filament"` (#9992) it
  makes a `manual` filament preset the same way, over one of the tree's instantiable filament
  presets, and mirrors it as any manual filament preset.

The slice reads each key the document does not set from the inherited Bambu preset. The
print dialog offers process presets when ScadBuddy slices, not on Bambuddy's path
([print-dialog-and-slicing.md](print-dialog-and-slicing.md)). The Presets tab has a "Filament
| Process" switch (`?kind=process`). The process view lists each process preset with its
printers, forks under their base, and "New from a Bambu process" (`FromSystemDialog.tsx`: a
searchable list of the system presets, each with its printer models and nozzle sizes, the
H2C's first; a name and an optional commit message; the copy opens its page). A process preset's page is `PresetPage.tsx`. It says "Process preset", its printers
and "Inherits <system name>", and its document does not show the values it inherits from the
Bambu preset. It has no mirror state, "Send again", type, use counts or "Fork for colours".
Copy, edit, restore, fork, pull, detach, re-base (onto a process preset) and the compare are
as for a filament preset, and its back link opens the process view. The agent's tools are
`process_preset_*` (`agent/src/tools/processPresets.ts`), with no mirror tool.

A process preset whose document does not flatten over the image's tree (its `inherits` names a
Bambu process the tree lacks, or a loop) is not offered when ScadBuddy slices
(`backend/scadbuddy/slicing/catalogue.py` `_own_choices`), and a remembered ref to it falls back
to the tier (#10020). The catalogue keeps why, the flatten error with the tree's paths taken
out (`drop_reason`), as `Catalogue.own_dropped`. Two reads list it as
`own_process_presets_dropped`, each row a `ref` and a `reason`: the dialog's choices
(`ChoicesView`, empty unless `own_process_presets_applied`) and `POST /print/process-values`
(empty on Bambuddy's path, which reads no ScadBuddy process preset). On `native` that read no
longer needs Bambuddy configured. A process preset's page reads `POST /print/process-values`
once (`PresetPage.tsx` `useDropReason`) and, while its ref is listed, shows "Not offered when
ScadBuddy slices: <reason>" under the header; a failed or unserved read shows nothing. The mock's
`DROPPED_PROCESS` is such a preset.

A filament preset's process values (#9992, plan
`docs/superpowers/plans/2026-12-07-process-values-per-part.md`). A filament preset's document
may hold `process_overrides`, a map of Bambu Studio process keys to a text or a list of
texts, with no list of allowed keys (#2998). A slice on ScadBuddy's own slicer applies them
while the print dialog's switch "Apply filament process values" is on
([print-dialog-and-slicing.md](print-dialog-and-slicing.md)). The page shows them as
"Process values" above the document's other keys ("Bambu Studio keys"), one row for each key,
and the document's filter narrows them too (`PresetPage.tsx` `ProcessValues`). A preset with
none says so, and while it can be edited (a manual preset, with writes on) its "Add a process
value" opens "Edit" with the focus in the empty process value row (`EditForm`
`focusProcess`). On a fork each row is marked "own" or "from
sb-<base> v<n>" by its dotted key, `process_overrides.<key>`, which is how `own_keys` names
it. A process preset has no such section. "Edit" shows them as rows of their own, with "Add
a process value", and sends each as `process_overrides.<key>` in `set` and `unset`
(`PresetForms.tsx` `EditForm`). The versions and the compare list each changed value by its
dotted key (`processValues.ts` `expandProcessChanges`), as the base changes and the pull do.

Go checks the body and then starts core's workflow `LibraryRun`. Its one step is a
Python activity on the `library` queue (`filament_preset_copy`, `filament_preset_edit`,
`filament_preset_restore`, `filament_preset_mirror_again` or `filament_preset_delete`,
`backend/scadbuddy/filament/preset_writes.py`; `filament_preset_fork`, `filament_preset_pull`,
`filament_preset_detach` or `filament_preset_rebase`,
`backend/scadbuddy/filament/preset_fork_writes.py`), which the API
process serves, because only the API writes the rows. Go writes no row. After the commit, the
activity sends the preset to Bambuddy while the stored setting `filament_preset_mirror` is on
(`backend/scadbuddy/filament/preset_mirror.py` `mirror_pending`, `mirror_again`). A mirror
failure never fails the write. Each write but a send again bounds its mirror at 30 s, and a send again
bounds it at 60 s; a mirror that is not done in time is the outcome `pending`. The activity
has one attempt. Its start-to-close is its bound plus 30 s. The route waits for that time plus
10 s, then answers 503 `preset_write_pending`, and the client sends the write again with the
same key. The run closes when the route stops waiting, so a write that no worker started by
then does not start more than a moment later (the timeout counts from the moment Temporal
records the start).

Each write but a send again needs an `Idempotency-Key` of 1 to 200 characters. Without one the answer is
428 with the type `https://scadbuddy.dev/problems/crud/idempotency-key-required`, and nothing
starts. Two sends of one key and one body at the same time join one run. The activity keeps
its reply in the idempotency ledger under the actor, the key and the preset, so a repeat gets
the first reply, for as long as the ledger keeps it (24 hours). The same key with another body
is 422 `idempotency_key_reused`. A send again needs no key.

The codes (each is the problem's `code`): 404 `preset_not_found` and `version_not_found`; 409 `not_manual`,
`version_moved` (with `current_version`), `document_missing`, `mirror_off`, `not_configured`,
`instance_changed` and `not_mirrored`; 422 `key_refused` (with the `key`; the key is `name`, a
print-host credential key, a key that does not match `[A-Za-z0-9_.-]{1,128}`, or a key that is both set
and unset; for a filament process value, #9992, the bare `process_overrides`, or a
`process_overrides.<key>` whose `<key>` does not match `[A-Za-z0-9_]{1,110}` or is a credential
key, and in the activity a host-side key too), `invalid_input` (also a process value on a
process preset) and `idempotency_key_reused`; 503 `preset_write_pending` and
`writes_not_configured`. An edit sets and unsets at most 500 keys, and a `set` value is a
string or a list of strings (an empty list is allowed). A name is 1 to 200 characters.

The writes need `SCADBUDDY_TEMPORAL_ADDRESS` on the core container. Without it, core starts
with the area, the reads serve, no worker starts, and each write answers 503
`writes_not_configured`. The area name in `SCADBUDDY_CORE_AREAS` and the address are two
separate settings in the cluster config (eh-homelab/clusters): naming the area does not give
core an address. The page and the write tools `filament_preset_copy`,
`filament_preset_update`, `filament_preset_restore`, `filament_preset_fork`, `filament_preset_pull`,
`filament_preset_detach`, `filament_preset_rebase` and `filament_preset_mirror` (`outward`, so
a person approves each) are in `frontend/src/pages/filament/` and `agent/src/tools/filament.ts`.

A fetch writes ScadBuddy only: each file is the type's `3dfp` preset of its key, a changed
one a new version with its changed keys in the run's notes, and the type's own nozzle range
wins over 3DFP's (#7142). A type whose subtype is a silk gets the silk's settings
(#9092, `apply_silk`): both nozzle temperatures at the top of the type's range (else its
subtype's, but never below the type's own low, #10711), 3DFP's range moved to take that top
in, `no_slow_down_for_cooling_on_outwalls` on and `cooling_slowdown_logic`
`consistent_surface`, each change a note. Fetching presets is the `ProfileFetch` workflow on the
profile-fetch worker, and a 3DFP search or add is its `TdfpSearch` or `TdfpCreate` workflow (#7025, `filament/tdfp.py`)
([processes.md](../architecture/processes.md#profile-fetch-worker-and-browser)).

A printer's K-profiles (#7154, moved off Bambuddy by #7276, plan
`docs/superpowers/plans/2026-11-25-filament-hardware-off-bambuddy.md` Task 7) are read from
and written to the printer over ScadBuddy's own LAN link: MQTT `extrusion_cali_*` commands
(`backend/scadbuddy/printers/lan_commands.py`) run by the `LanCommand` workflow
(`backend/scadbuddy/workflows/lan_command.py`), routes
`backend/scadbuddy/api/printer_kprofiles.py`. They are shown on the printer's card in
Settings › Printers (closed until opened: each read asks the printer). The printer must be
linked over the LAN (409 `not_lan_linked`) and heard from lately (409 `printer_offline`).
Set, batch set and delete take an `Idempotency-Key`: a key sent again joins the run it
started or reads its outcome, so the command reaches the printer once; a write the printer
did not acknowledge answers `confirmed: false`. A printer slow to answer gets a 202 with the
run's id, followed at `GET /printers/{id}/commands/{command_id}`. The notes are ScadBuddy's
own (`backend/scadbuddy/printers/command_data.py`), under the keys Bambuddy's K-Profiles page
uses; nothing about them is sent to the printer or to Bambuddy.

A printer's AMS slots (#7153, moved off Bambuddy by #7276, same plan, Task 8) are read from
the printer's latest LAN report, and shown on the Printers page (`/printers`,
`frontend/src/pages/PrintersPage.tsx`, #8948): a list of the printers and the selected printer's card (`/printers/<id>`,
`frontend/src/components/printers/PrinterCard.tsx`), with its nozzles and a swatch per slot.
Settings › Printers keeps the K-profiles and links to the printer's page. A printer with no LAN
link shows no slots, only a line that says why and a link to Settings › Printers: its slots
come only from a LAN report, and ScadBuddy reads no new data from Bambuddy. This is a ruled
change from the spec (`docs/superpowers/specs/2026-11-30-printers-page-slots-design.md`), which
showed such slots read-only.

The card also shows what the report says of the filament path and the printer's environment
(#9252), from the same `GET /printers/{id}/ams` (`AmsUnitView`, `NozzleView` and `AmsView` in
`backend/scadbuddy/printers/ams_slots.py`; parsed by `backend/scadbuddy/printers/status.py`
`printer_sensors` and `ams_units`). Each AMS unit's heading has its humidity (percent, the
report's `humidity_raw`) and temperature. A drying unit is outlined, with a badge of the minutes
left and a note of its drying job (filament, temperature, hours), since it refuses slot settings.
With the Printers page's Advanced switch on (#10975), "Sensors" folds under the units each
nozzle (its temperature and target, the slot it is loaded from, the last and the next one), the
bed and the chamber, each unit's humidity level code and `dry_sf_reason` codes, the Filament
Track Switch, the AMS-wide `tray_now` and `tray_tar`, the fans and the lights
(`frontend/src/components/printers/PrinterSensors.tsx`). A packed temperature is
`target << 16 | current` (`status.py` `split_temp`, measured on a recorded printing H2C report).
A report that changes only the bed or chamber heater, the fans, the lights, the air duct, the
track switch, `hw_switch_state`, or a nozzle's temperature, `spre`, `star` or `stat` is not written
(`backend/scadbuddy/printers/reports.py` `read_view`), so those readings are at most
`REFRESH_EVERY` old. The AMS units' readings, `tray_now`, `tray_tar` and each nozzle's `snow`
are written as they change.
The meanings of the report's `humidity` level, `dry_sf_reason`, each nozzle's `stat`, the switch's
`in`, `out` and `stat`, `hw_switch_state`, the fan speeds and the air duct mode are not verified,
so the card shows them as codes under their report names.

Each swatch names the slot's linked spool (#9611, `frontend/src/components/printers/SlotSwatch.tsx`):
its code and its brand, material, subtype and colour name (`SlotView.spool_names` and
`spool_colour_name`), cut short on screen with the whole name as its title, and the reported
material under it. A filled slot that links no spool says "No spool linked". When the linked
spool's material or colour is not what the printer reports in the slot (`spool_disagrees`,
`backend/scadbuddy/filament/inventory.py` `tray_agreement`) the swatch says "Spool does not match
the slot".

Under the units the card lists the printer's AMS auto-refill groups (#9452, Bambu Studio's
"filament backup"): the slots that hold the same filament, which the printer switches between
when a spool runs out, and whether auto-refill is on
(`frontend/src/components/printers/RefillGroups.tsx`). Each slot is named as the card names its
unit, with the colour of its swatch. On printers whose firmware reports `RefillInfo` the slots
are in the order the printer uses them; on older firmware (`filam_bak`) they are in slot order
and back each other up. A group listed for both nozzles shows once; one listed for one nozzle
names it. The groups come from Go core's area `printer-refill`
(`GET /api/v1/printers/{id}/refill`, `tools/go/core/README.md` "Printer auto-refill groups"),
which decodes the printer's stored LAN report as Bambu Studio does. When that report shows
auto-refill (the read's `supported`), the card's On/Off is a switch: it asks first, then sends
Bambu Studio's `print_option` command over the LAN link through core's
`PUT /api/v1/printers/{id}/refill` (`tools/go/core/README.md` "The switch"), says a refusal's
text, or whether the printer confirmed the command, and reads the report again a few seconds
later, since Bambu Studio waits for no reply to the command. Only the user may press it. The assistant reads the groups with `printer_refill_get`
and sends the switch with `printer_refill_set`, approved first. Measured on prod on 2026-12-22 with
read-only SQL on `printer_reports.report`: the H2C 3DP-31B-598 reports `filam_bak` `[12288]` on
each extruder: AMS 3's slot ids 0 and 1, which hold the same PLA, with auto-refill on; the H3C 3DP-32X-898
reports an empty `RefillInfo`. The deploy step: the cluster config in eh-homelab/clusters must
add `printer-refill` to `SCADBUDDY_CORE_AREAS`; until then the card shows no groups. Editing
the groups and charging a print's filament to the spools that fed it are later parts of #9452.

A swatch opens the slot dialog (`frontend/src/components/printers/SlotDialog.tsx`). Its top is
the linked spool (`frontend/src/components/printers/LinkedSpoolCard.tsx`, #9920): the spool's
number, linked to its page, its colour, brand, material and subtype, its grams left and what
they rest on (`SpoolDetail.basis`: a weighing, the AMS's remaining percent or the starting
amount), whether the slot found it by its RFID tag or by hand, and its preset for the printer and
nozzle. "Open spool" and "Log a weighing" open the spool's page; "Change spool" opens the
dialog's spool picker, and "Unlink" takes the spool out of the slot
(`DELETE …/trays/{ams_id}/{tray_id}/spool`; the spool stays, in no place). A tagged slot offers
neither. With no spool linked the dialog says so and offers "Link a spool". The dialog sets the
slot from a spool (the server takes the spool's material, colour, temperatures and preset) or
from a preset that fits the printer's model and the slot's nozzle. Advanced, closed at first,
holds the values the configure sends (`ConfigureForm`, #9250). They start from the chosen spool
and its chosen or suggested preset, else the chosen preset, else the slot, and each can be
changed; with a spool the configure sends the spool and these values, which replace its own.
"Find a preset" searches every preset that fits the printer and nozzle, and a found row fills
the preset id, name, material and temperatures. For a ScadBuddy preset (`sb-<id>`) with more
than one version, "Preset version" fills the nozzle temperatures that version had
(`nozzle_temperature_range_low/high`, read from `GET /filament/presets/{id}/diff`); the slot
takes no version, only the values. A configure the printer confirmed, with no warning, closes
the dialog and says what it set in a toast (#9249); one with a warning keeps the dialog open
with its message. A named spool's own preset for the model and nozzle comes first,
marked "Suggested". A slot whose preset is not its linked spool's (`preset_mismatch`, from
`GET /printers/{id}/ams`) shows a warning on the swatch and in the linked spool's card, with the
one-click fix "Use the spool's preset". A tagged slot (`rfid`) never shows that warning: the tag sets its
preset. A slot whose spool has an override tag is not `rfid`: ScadBuddy sets that slot from the
spool's own preset (see the override tag below), so it can show the warning. ScadBuddy's saved
preset is written when the slot dialog configures the slot or through `PUT …/trays/{ams_id}/{tray_id}/preset`,
never from the printer's report, so a spool loaded since leaves it naming the earlier spool's filament: the view then sets `saved_preset_stale` (its `tray_info_idx` is not the
slot's reported one; a save with no `tray_info_idx` is never stale, `backend/scadbuddy/printers/ams_slots.py` `saved_preset_stale`, #9921), and the dialog says so above "Clear saved preset". When the person picks a preset other than the suggested one, "Remember for this
spool" (on each time) stores it as the spool's own preset for that model and nozzle after the configure answers
(`frontend/src/components/printers/presetMemory.ts`). The slot's commands are in
`frontend/src/components/printers/SlotActions.tsx`.

The dialog's presets come from
`GET /printers/{id}/trays/{ams}/{tray}/preset-choices` (`backend/scadbuddy/api/printer_slots.py`
`get_printer_slot_preset_choices`, `backend/scadbuddy/printers/ams_slots.py` `preset_choices`;
the assistant's tool `printer_slot_preset_choices`). It is a Python route because it reads the
slicer profile tree, which the Python slicing code holds. The slot routes take the printer model
from the printer's row (`ams_slots.py` `preset_model`), so no slot write assumes the H2C.

Each command (configure, reset, refresh, load, unload) is MQTT over the
same LAN link (`backend/scadbuddy/api/printer_slots.py`), sent under an `Idempotency-Key` as
above. Before it sends, ScadBuddy's own guard (`backend/scadbuddy/printers/ams_slots.py`
`guard`) reads that report and refuses with a 409 and a `code`: `printer_offline` (no fresh
report), `printer_busy` (a print is active), `ams_busy`, `no_slot`; load also refuses an empty
slot (`tray_empty`), a spool with no filament set in the slot (`no_filament_set`) or the one already feeding (`already_loaded`), refresh refuses while
filament is loaded (`filament_loaded`), and configure and reset refuse a unit that dries
(`unit_drying`: its report's `dry_time` is above 0, and a drying unit fails the setting with
no reason, #9245). The slot dialog locks the setting and the reset of a drying unit's slots
with the same text, from the view's `dry_minutes_left` (`frontend/src/components/printers/slotLock.ts`
`dryingReason`, #9278). Configure takes any SB spool (its values and its type's
preset and K value for the slot's nozzle) or the values by hand. A slot's saved preset is
ScadBuddy's own (`printers/command_data.py`), and an AMS unit's label is the name of
ScadBuddy's place of the unit; neither is sent to the printer or to Bambuddy. A reset clears
the saved preset only when the printer confirms it in the route's own answer (P43); otherwise
the dialog says the preset was kept. "Set slot" is the configure's confirm; Load, Unload, Read
the tag again, Reset and Clear saved preset each ask once in place.

An override tag's slot is configured the same way: the RFID reconcile
(`backend/scadbuddy/filament/rfid_slots.py`) runs the configure's commands over the LAN link
and does not call Bambuddy.

The print dialog's tray-question answer (`backend/scadbuddy/api/printing.py`
`post_tray_spool`) places the spool at the tray in ScadBuddy, then, on a printer linked over
the LAN, configures the slot with the spool's values over the same link
([#7641](https://github.com/eh-homelab/ScadBuddy/issues/7641),
`backend/scadbuddy/printers/tray_configure.py`). It writes nothing to Bambuddy. The type profile fill and the 3DFP fetch read
the printers' K tables over the LAN link too
([#7604](https://github.com/eh-homelab/ScadBuddy/issues/7604), `printers/native.py`
`LanKTables`), so they read only printers linked over the LAN.

### Unknown spools (#7143)

Spec: [unknown-spool-flow](../superpowers/specs/2026-11-23-unknown-spool-flow-design.md).
A tray that a printer reports as loaded, with no spool in it, is an unknown spool.

- **The row.** Capture writes a row in `filament_unknown_trays` for an untagged AMS tray that
  no spool holds. `seen_at` moves only when a reported field changes (D1): it is the version of
  the tray, not a heartbeat. The owner's resolve sends `seen_at` back, and a changed tray is
  refused as `tray_changed`. A tray that is empty, or that a spool holds, loses its row when its tray lock is free. A busy
  lock (D11) means a link or a resolve is settling the tray, so capture keeps the row and looks
  again on the next report. The
  external holder never gets a row (D2). `remain_pct` is stored, but it is null in practice for
  an untagged tray (D3).
- **A loaded tray with no type** (#8661) is an unknown spool too. This is a spool that
  nobody set a type for on the printer: the report has no `tray_type` (with or without an RFID key, see the next bullet), but the
  presence bit (`tray_exist_bits`) says a spool is there and the state says it is loaded
  (`bambuddy/trays.py` `untyped_trays`). Its row has the material `""` and the colour
  of the tray. Only `tray_color` `00000000` is no colour; `000000` is black. It blocks a print as any row
  does. The dialog shows "No material reported". The agent tool keeps `material` `""` and adds
  `material_reported` `false`. A presence bit that says no spool still wins over a stale
  `tray_type`. When someone sets the type on the printer later, the same row takes the material
  and `seen_at` moves (D1). A spool that a resolve links to such a tray stays in it, because
  capture reads the untyped tray as loaded. Its `tray_fingerprint` has no material (`|`). When
  someone sets the type later, no fingerprint matches, so the spool placed there with a
  no-material fingerprint holds it (`FilamentInventory.holder_by_link`, only for a tray with no
  RFID key that now shows a material). Capture keeps that spool in the tray and stores the new fingerprint, so the owner
  is not asked again. A report that shows the tray empty in between unloads the spool, so a
  swap does not hide. These reads see the untyped tray
  as capture does (`occupied_trays`, #8668): the shelf of the SB tray view, a spool's tray on
  the spools page (`FilamentInventory.rows`), the tray reconcile and the manual link
  (`PUT …/trays/{ams}/{tray}/spool`). So such a spool is not on the shelf and is not offered for
  another tray. The print mapping still uses only trays with a type (`seen_trays`, `_filled`):
  it needs a material. A spool made from a tray (`…/new-spool`) needs one too.
- **A loaded tray with no type and an RFID key** (#8669) is a third-party chip, or a Bambu tag
  whose type the printer has not read yet. A spool bound to the tag holds the tray. When no spool
  holds it, the tray gets a row with its keys and the material `""`, never a spool with no
  material. When a later report shows the type, capture makes the tag's spool as below and
  deletes the row.
- **A tray with an RFID key** and a type gets a spool at once, with no question. Capture takes the spool type
  that `match_tray` finds, or makes a spool with a material and a colour only. The `created` event
  has `data.by` `rfid_capture`. The list shows these spools for 24 hours as `made_from_tags`
  (D5), and the page shows one toast for each new one.
- **Capture** (`backend/scadbuddy/filament/capture.py` `note_unknown`) runs after `reconcile` in
  the report write and in the backstop. It takes the tray's try-lock before it makes a spool or
  clears a row. A busy lock leaves the tray to the next report.
- **Routes** (Go, area `unknown-trays`, behind the person-auth gate of #8038):
  `GET /api/v1/filament/unknown-trays` lists the rows. Each row has the printer, the slot, the
  place, the reported material and colour, `seen_at` and up to 10 ranked `candidates`. Each
  candidate has its `empty_weight_g`: the effective empty weight (the spool's insert's, else its
  type's insert's), null when none is known (#8760). The rank
  key is: spools with no place first, then spools of the reported material, then the nearest
  colour (a spool with no colour last), then the spool number; archived spools are left out.
  A tray that reports no material and no colour has no candidates (#8836), because nothing
  ranks the spools.
  `POST …/{id}/dismiss` deletes a row (204, or 404 `tray_gone`). A dismiss is only for a slot
  that is no longer there: a spool that is still loaded comes back on the next report.
  `POST …/{id}/resolve` takes `{spool_id or code, reading_g or net_weight_g, seen_at}` and answers
  200 `{id, number, code, location_id}` (below).
- **Resolve** links a spool to the tray, books its first weight as a `weighed` reading and
  deletes the row, in one transaction. The weight is `reading_g` (#8760): the scale's reading of
  the whole spool, as it goes into the AMS. Nobody weighs filament without its spool. The activity
  takes the spool's effective empty weight off the reading, with the weighing's rules (#7682): a
  spool with no empty weight known is 422 `no_empty_weight`, a reading under the empty weight is 422
  `reading_below_empty`, nothing is written, and the event's `data` keeps the breakdown. A caller
  can still send `net_weight_g`, the filament left, in place of `reading_g`. It is a Temporal activity, `filament_resolve_unknown_tray`,
  on the `library` queue (G5), so the Python write that links a spool stays the only one. Only a
  spool with no reading, use or load yet takes the filament (the reading less the empty weight, or
  `net_weight_g`) as its label weight (D4). The lock order stays in Python (G9). The Go route checks
  the body first: exactly one of `spool_id` and `code`, exactly one of `reading_g` and
  `net_weight_g`, above 0 and at most 100000, `seen_at` an RFC 3339 time with a zone, and no other
  field, else 422 `invalid_input`. Then it starts the activity as a run of core's workflow
  `LibraryRun` (#8489), one attempt with a 30 s timeout. A refusal keeps its code: 409
  `tray_changed`, `spool_archived`, `no_ams_kind` and `tag_clash`, 404 `code_unknown` and
  `spool_missing`, 422 `no_empty_weight` and `reading_below_empty`. An answer that does not come in time is 503 `resolve_pending`: the link can
  still finish, so the dialog and the tool read the list again. Without
  `SCADBUDDY_TEMPORAL_ADDRESS` on core, a resolve is 503 `writes_not_configured`, and the dialog
  points to the slot's page. The other link paths also clear the row: the print dialog's tray
  question, the place page's "New spool from this tray" and the agent's `link_tray_spool`.
- **The slot.** After the link is committed, the activity configures the slot from the spool over
  ScadBuddy's LAN link, as the print dialog's tray question does (`printers/tray_configure.py`
  `configure_tray`, #11774). The answer's `configure` says the outcome. A configure that cannot go
  out (`printer_busy`, `ams_busy`, `not_lan_linked` and the others) leaves the link, and the dialog
  says why in a toast.
- **The block.** A print to a printer that has a row is refused with 422 `unknown_spool_loaded`.
  `prepare_run` and the print check do it (`PrintCheck.unknown_trays` names the trays), and so does
  `lan_print`. On Bambuddy's path, a tray that the inventory read gives an SB spool is not counted
  (D9). The print worker reads the block from a CRUD route of caller `print`. Both checks go on
  when that route is missing (G3), so the worker-side block works only once
  `SCADBUDDY_CORE_AREAS` names `unknown-trays`.
- **The owner is asked** in four places: the "Needs you" list (a source with the agent requests,
  the flow grants and the pairings, read again on each `needs_you.changed` of the unknown trays,
  which database triggers publish for the writes that change the list,
  `frontend/src/lib/followedRead.ts`), Filament → Locations, the page of a place,
  and the print dialog's verdict. All four open one dialog. The assistant has two tools:
  `filament_unknown_trays` and `filament_unknown_tray_resolve`.
- **The dialog's weight** (#8760) is "Weight on the scale (g)": the whole spool as it goes into
  the AMS, sent as `reading_g` when an empty weight is known or could not be read. When the person picks a spool, an empty field takes the reading
  that the AMS's remain percent means: that share of the label weight plus the spool's empty
  weight. With no empty weight known it stays empty. A candidate's empty weight comes from the
  list; a spool named in another way takes its effective insert's from the insert catalog. For a spool known to have no empty weight, the dialog offers "Link with … g of
  filament" at once, turns "Link spool" off and sends no `reading_g`. It makes the same offer on 422 `no_empty_weight`
  (a spool whose empty weight could not be read from the insert catalog). The choice sends the
  number as `net_weight_g`, beside a link to the spool's page, where the person sets its insert.
- **The dialog's picker** (#8699) is the spool picker of the home return and the swap,
  `IdentifySpool`. The ranked candidates, if any, come first, under "Suggested". Below them, the person
  can name the spool in each way that the other dialogs have (#8758):
  - "Scan a label, barcode or tag" (`identify/SpoolScanWay.tsx`). As the Scan button of the task
    fields does it (`ScanButton`, #8550), every reader that the device has listens at once, and
    the newest read names the spool:
    - The ScadBuddy app first (#8704, `identify/PhoneRow.tsx`). With a paired phone whose app is
      in front, "Tap on my phone" calls `nfc.read` and "Scan on my phone" calls `code.scan`
      through the devices API, as the Scan page's "Use my phone" does (`devices/phoneReads.ts`).
      The tag read goes to `POST /filament/tags/reads` and takes the Web NFC tag's path; the code
      scan goes to `POST /scan/codes` and takes the photo's path. A paired phone with its app not
      in front gets a line that says to open the app. With no paired phone, "Pair a phone" shows
      the pairing QR code. Where core does not serve the devices routes (404), none of this shows.
    - A typed code or a label URL, the live camera where `BarcodeDetector` is (it opens at once,
      not in a frame), and "Attach a photo" on every device, which the server reads. The camera
      and the photo read a ScadBuddy QR label or the maker's barcode (EAN, UPC); a barcode that
      names no spool becomes a "Pick by hand" search.
    - Web NFC, where the browser has it. A tag that no spool holds can make a spool, and the
      dialog links that new spool.
  - Pick by hand: every spool. The search box finds a spool by its code, number, brand,
    material, subtype, colour name, place and property values. The Material, Brand and Where
    (in a tray, on a shelf, no place) filters narrow the list. Each row shows a 32 px swatch, the
    code, the colour, the brand, material and subtype, the grams left of the label weight and the
    place; in a list at least 32rem wide, the product, the grams and the place stand in columns.
    Under the list, "Details of <code>" opens the picked spool's details with a large swatch: the
    type, the place, the last use, the archive date and the note.

  The layout grows with the screen. On a phone the picker is one column. From `lg` up, the
  suggestions and the ways stand side by side, and the spools list grows with the window's
  height. The dialog is full width on a phone, `max-w-xl` from `sm`, `max-w-4xl` from `lg` and
  `max-w-6xl` from `xl`, and it shows the reported colour as a large swatch.

  **Read the tag again** (#8758, `ReadTagAgain.tsx`). For a tray whose tag the AMS has not read
  (the list's `tag_read` is false: no `tag_uid` and no `tray_uuid`, or a tag with no material
  yet, #8818), the dialog offers the AMS slot
  refresh that the Printers page's slot dialog sends (`POST /printers/{id}/trays/{ams}/{tray}/refresh`), with
  its rules: only over ScadBuddy's LAN link and for a slot with an RFID reader, off while the
  printer is out of touch, prints or the AMS is busy, and off while an extruder is loaded. It
  asks first, as the slot dialog does. The AMS then reads the tag. When it reads a Bambu tag, capture
  names the spool on the next report, and the tray leaves the list.

  A pick from "Suggested" and a spool from the other ways replace each other. A caller that can
  restore a spool sets `allowArchived`: then "Pick by hand" offers "Show archived", and a code or
  a tag can name an archived spool. The unknown dialog sets it, and so do the print dialog's
  pickers where a restore makes the spool usable (see "The print dialog's spool pickers" below).
  The dialog marks an archived spool and says that Link spool
  restores it. Link spool then sends `POST /api/v1/filament/spools/bulk-restore` for that spool
  first, because the resolve refuses an archived spool (409 `spool_archived`). If the restore
  fails, the dialog shows the reason and does not resolve. The resolve always sends `spool_id`.
  The restore and its error text are `frontend/src/lib/spoolRestore.ts` `restoreSpool`, which
  the print dialog's pickers use too. A restore that a ScadBuddy tray link follows (this dialog,
  and `TrayQuestion` on a native printer) sends `unplaced: true` (#8707): the spool leaves its old
  place first (a `moved` event to no place), so a dry box that another spool holds now does not
  refuse it with `box_full`. Its home stays. If `TrayQuestion`'s native link then fails and the
  spool had a place, its text says that the spool has no place now. `TrayQuestion` on Bambuddy's
  path sends `assignTraySpool`, which writes nothing to Bambuddy, and the slot picker's "Restore and use" links no tray,
  so both are a plain restore, back into the old place.

### Offers after a swap (#11554)

Design: [event-matching](../superpowers/specs/2026-12-24-event-matching-design.md). A spool comes
out of an AMS slot, and within 10 minutes another goes from its dry box into the AMS, or a slot
shows an unknown spool. Core offers the first spool for the box that emptied, or as that unknown
spool. It moves and links nothing: a person takes the offer or dismisses it.

- **The rule** is `tools/go/core/internal/spooloffers`, on the event rules
  (`internal/eventrules`). It matches when core has the area `unknown-trays` and Temporal.
- **Which spool for which place:** each spool, box and slot once. An unknown spool in a slot goes
  before a box, then the box whose spool took the same slot, then the nearest in time.
- **An offer goes** when the spool is loaded, put in a place, archived or empty, when the box is
  filled or no longer a dry box, when the spool that left the box comes out of its slot, or when
  the slot no longer shows that unknown spool. An undone move brings it back. It waits 7 days at
  most.
- **A spool with a Bambu tag** is never offered as an unknown spool: the AMS would have read it.
- **Routes:** `GET /api/v1/filament/spool-offers` and `POST …/{id}/dismiss`
  ([`tools/go/core/README.md`](../../tools/go/core/README.md), "The event rules"). The list is read
  again on `needs_you.changed` of source `spool_offers`.
- **The owner is asked** in "Needs you" (`frontend/src/lib/spoolOffers.ts`, `needsYou.ts`), once
  per spool. "Does S-57 go into Dry box 9?" opens the dry box window on that box with the spool
  filled in, and stands in for the question about the spool's own box. "No, not this spool"
  dismisses it, and that question comes back. An unknown tray's item says which spool it may be,
  and its window opens with that spool picked and its weight filled in from its record. In both the
  owner can name another spool. The window opens on the click: the spool's record is filled in when
  its read answers (#11792).

### Spools on a phone or a closed browser (#11632)

An unknown spool, a dry box that waits for a spool and a spool offered for a dry box also reach
the browsers with Web Push and the notification channels (`docs/ai/operating.md`, "Attention notifications"),
with every ScadBuddy tab closed.

- **Which, and when:** core's `GET …/push/waiting` lists them
  (`tools/go/core/internal/notify/spools.go`) under the ids of "Needs you". An offer is listed at
  once. An unknown spool and a dry box's question are listed after a minute: in that time the AMS
  reads a tag, or the next spool of a swap goes in and makes an offer of the question. Each is
  pushed once, and only in its first 24 hours.
- **A click** opens the item's own window: `/activity?review=<id>#needs-you`.
- **The button of an offer**, "Put S-88 in Dry box 19", accepts it from the notification
  (`frontend/public/push-sw.js` `acceptOffer`). It reads the offers and the spool again, then makes
  the window's own move, into an empty box and from the place it read. The notification then says
  "S-88 is in Dry box 19", with an Undo that takes back what the page's Undo does.
- **An offer that no longer holds** moves nothing, and the notification says "Nothing was moved".
  When ScadBuddy does not answer, the window opens in place of it.
- **A notification closes** when its item is gone: at once with a tab open, and at the next push
  with every tab closed.
- A channel (ntfy, Home Assistant) and a browser with no notification buttons, such as Safari,
  get the link only.

### The print dialog's spool pickers (#8703)

The print dialog (`PrintPicker.tsx`, which the slice and quote flows also use) names a spool in
two places. Each keeps its own suggestions on top, as it draws them, and puts the shared picker
(`IdentifySpool`) under them as "Find another spool". So a person can also tap a tag, read or
type a label code, or pick by hand with search, filters and details.

- **A slot's spool** (`FilamentPicker.tsx` `SlotFinder`). The tile grid, its filters and its
  "Loaded in a printer" and "Enough for this print" toggles stay. "Find another spool" is under
  an open slot. A slot takes only a spool that the plan can use: "Pick by hand" lists only the SB
  spools of the slot's options (`narrow`), and a tag or a code that names another spool is
  refused with the reason. A spool that the options hold is chosen for the slot at once.
  - On a native run the options are the loaded trays. A spool in no tray of the printer is
    refused, and no archived spool shows, because a restored spool is in no tray.
  - On Bambuddy's path the options are every unarchived spool. An archived spool shows "Restore
    and use": that restores it (`bulk-restore`), then the dialog reads its choices again and
    carries the plan with that spool in the slot (the re-arrange's `CarryBox`), so the other
    slots keep their picks. A spool newer than the options (one made from an unknown tag) is
    read in the same way. A failed restore changes nothing and shows the reason.
- **The spool in a tray with no record** (`print/TrayQuestion.tsx`). The candidates and the
  yes or no question stay. "Find another spool" is under them; with no candidate, the picker
  shows at once. It lists no spool that a tray holds now (a loaded row of the dialog's read, or
  a link another question just made, `PrintPicker.tsx` `heldSpools`), and refuses one that a
  tag or a code names. A spool it names replaces the candidate pick, and the button reads
  "Link S-n". An archived spool is restored first; a link that fails after a restore says that
  the spool is restored but not linked. A natively linked spool goes as `{spool_id: <id>}`, and
  on Bambuddy's path as the spool's number.

### The picker's styles and remembered choice (#8704)

"Pick by hand" (`IdentifySpool.tsx` `HandWay`) draws its spools in one of three styles.

- **List.** One row for each spool, with a radio button, or a checkbox in a tick list.
- **Tiles.** A grid of swatch tiles (`identify/SpoolTiles.tsx`).
- **Palette.** One short line for each spool under the search box, as the quick find draws its
  rows (`identify/SpoolPalette.tsx`). The focus goes to the search box when the style opens.

The style switch (`identify/StyleSwitch.tsx`) is a group of icon buttons at the end of the
search row. A press on the chosen style keeps it. A style changes the look only: it names no
spool. A tick list (`multiple`, as on an invoice line) offers List and Tiles only, because
Palette is for a single pick. A caller's `pinned` suggestions keep their own look in every style.

The picker remembers two things in the `spool_picker` settings row: the style, and the way in
(`pick` or `scan`). `useSpoolPickerChoice` (`lib/spoolPickerChoice.ts`) reads the row once and
shares it with every picker on the page. The choice follows the person to other screens and
devices.

The store sends its read, its saves and a forget's delete in one queue, one at a time, in the
order they were asked for. A change shows at once. A save sends the choice as it is when the
save's turn comes, so several changes made while a save waits go out in that one save. The read
has a time limit (`REQUEST_MS`); a read that passes it fails. A write has no time limit, so its
outcome is always known: a hung save makes a forget wait until that save ends.

- A failed read leaves the picker on List. The saves send nothing until a later read succeeds:
  the next change, or the next picker to mount, reads again. When that read succeeds, the
  changes made meanwhile are saved once.
- A forget in Settings (`forgetSpoolPickerChoice`) runs its delete after the read and saves asked
  for before it. When the delete succeeds, each field not changed since the forget goes back to
  its default, and a change made after the forget stays and is saved after the delete. A style or way
  change made while a forget is pending is kept after the delete and saved with remember on,
  even if remember was off when it was made, unless remember itself was switched off while
  the forget was pending: then remember stays off and the off row is saved. A failed
  delete changes nothing, and Settings shows the error. A forget made before any read also
  counts as the read: the pickers that open later start on the defaults, and read nothing.
- A failed write keeps the choice on this screen. The pickers show no message for a failure.
  The next save sends the choice again.

- Each picker takes the remembered way once, when it opens or when the first read answers.
  After that it follows only its own changes. A way change in one picker does not change
  another picker.
- A remembered scan way opens paused. No NFC scan and no camera start until the person presses
  "Start scan" or the "Scan a label, barcode or tag" button. A
  screen with several pickers does not listen in all of them.
- The "Remember my picker choice" switch is on by default. When it is off, the row stores
  `{style: "list", way: null, remember: false}`, and the picker stops writing. The style still
  changes on this screen.
- The switch is under the ways in, in the identify picker (`IdentifySpool`). A picker that shows
  only the spool list (`HandWay` alone, as on the new-tag page and the Ledger) follows the
  setting but has no switch. Settings, Remembered choices, forgets the row from any screen.

Settings, Remembered choices, lists the row as "Spool picker" for "Every spool picker", with a
value such as "Tiles, scan" or "Not remembered" (`pages/settings/RememberedChoicesPanel.tsx`).
Its own forget and "Forget all" delete the row. The pickers open in this tab then go back to
List, with no way, and do not write the old row back. With no row, the switch is on again.
A forget goes in the pickers' save queue, so "Forget all" stays busy behind a picker save that
has not ended, and settles when that save ends.

### The other spool choosers (#8756)

Three more choosers use the shared "Pick by hand" list (`IdentifySpool.tsx` `HandWay`). Each
keeps its own rules.

- **Bind an unknown tag** (scan page, `scan/NewTag.tsx`). The ranked `TagCandidates` stay on
  top with their reasons. "Pick by hand" is under "Bind to a spool" and replaces the old search
  box. It has no scan or tag way, because the page itself reads the tag. A pick only selects the
  spool (an arrow key picks too). The "Bind to S-n" button under the list posts `bind_spool_id`.
  It is disabled while a bind runs. After a failed bind the alert names the spool, and the same
  button tries again. The "This is spool #N" buttons on the ranked candidates stay as they are.
- **An invoice line's "Fills existing spools"** (`purchasing/SpoolMatchPicker.tsx`). A dialog
  holds "Pick by hand" in its tick mode (`multiple`): only the line's candidates show (`narrow`),
  and at most the line's quantity can be ticked. A used-up spool shows under "Show archived" and
  is never restored: it takes the line's cost and stays archived. Under the list, each ticked
  spool says "S-n is used up. It takes the cost and stays archived." or "S-n: the line replaces
  <cost>/kg." The chooser drops a ticked spool that
  is no longer a candidate, and its button counts only candidates.
- **The Ledger's spool filter** (`pages/filament/LedgerTab.tsx`). A Spool button opens "Pick by
  hand" in a dialog, with "Show archived", because an archived spool has a ledger. A pick only
  selects the spool. The "Show S-n's events" button puts `spool=<number>` in the URL and closes
  the dialog. "Clear spool" removes it.

`ScanField.tsx` (a task's spool field) already opens "Pick by hand" when a scan names no spool
(#8787). The Printers page's slot dialog sets a slot from a spool with `IdentifySpool` (#8948).

### The spool page's Advanced toggle (#7596)

The spool page's section index has an Advanced toggle, off at first and remembered per viewer
in the browser (`frontend/src/lib/advanced.ts` `useAdvanced`, key `SPOOL_ADVANCED_KEY`). With
it off, the page hides the controls a spool rarely needs: the diameter, the density, the drying temperature
and hours, the low-stock percent, the weight lock, "added full", the presets and K values, the
weigh form and "Reset the used counter". Some stay on screen with it off
(`frontend/src/pages/filament/SpoolPage.tsx` `shown`):

- a field with an unsaved edit;
- a saved diameter other than 1.75 mm;
- the weight lock while the spool is locked;
- the presets and K values while a spool's first type is chosen;
- the weigh form while a reading is typed in.

A spool that was never weighed says "To weigh this spool, turn on Advanced."

### Weighing breakdown (#7682)

A weighing sent with the scale's reading (`POST /filament/spools/{id}/events`, `kind`
`weighed`, `reading_g` beside `grams`, or alone) keeps what it was made of in the event's
`data`: `reading_g`, `empty_g` (what was taken off for the empty spool), `empty_source`
(`insert`, or `person` when the client took something else off than the spool's effective
empty weight), `empty_basis` and `empty_name` (the insert's, null for `person`), `expected_g`
(the grams left the ledger gave just before the weighing's time; null with no reading before)
and `drift_g` (`grams - expected_g`; negative means the scale found less filament than the
ledger expected). The effective empty weight is the spool's insert type's, else its type's
(`filament/empty_weight.py`); a reading sent alone on a spool with none is refused, 422
`no_empty_weight`, and one under the empty weight 422 `reading_below_empty`. The ledger's rules do not change: the weighing's filament anchors as
before. The spool carries the newest weighing's drift as `last_drift_g` and `drift_notice`
when it is at or over Settings › Filament › "Drift notice at, grams" (10 by default). The
spool page's Weight section says it in a sentence ("Weighed 1180 g on 25 Nov 2026: filament
980 g + spool 200 g (Plastic, placeholder). The ledger expected 992 g. The scale found 12 g
less than the prints accounted for."), the timeline says "reading 1180 g, spool 200 g, 12 g
less than expected", the heading and the spools list carry a Drift mark while it is a notice,
and an added-full spool whose starting amount (its `created` event) is not a reading says
its start gap ("Started at the label weight 1000 g. Bambuddy reported 979.3 g; 20.7 g
unexplained."); a later anchor (a sync, an AMS reading) follows prints and shows none. The spool page, the
phone page and the agent's `filament_spool_add_event` send `reading_g` whenever an empty
weight is known (the phone page sends it alone, so a decimal reading keeps the insert's
name). Design: `docs/superpowers/specs/2026-11-25-weighing-reconciliation-design.md`
§5.1, §5.2, §5.5.

### A new spool's first weighing under the label weight (#7683)

When a spool that is new by #7280's rule (nothing consumed, grams left at the
label) reads under its label weight, the insert weight check
(`GET /filament/spools/{id}/insert-weight-offer`) answers `reason` `below_label` with
`shortfall_g` (the label less the reading), `resolutions` and `default`. Each resolution
names its filament: `tared` (the scale was tared on the empty spool, so the reading is the
filament), `short` (the spool holds less than its label: the reading less the empty weight,
and the spool stops being added full) and `label_wrong` (the same filament, and the spool's
own label weight becomes it, rounded; the type keeps its own). `short` and `label_wrong`
are offered only when the reading is at least the empty weight. The default is `tared`
within 10 % of the label, else `short`; a reading under the empty weight offers `tared`
alone, so its default is `tared`. The weigh form and the phone page show the three
with their numbers ("The reading is 100 g under the label weight. What is up?") with the
default preselected, and the weighing posts `resolution` with `reading_g` alone; the
agent's `filament_spool_add_event` answers the choices (`below_label`, nothing booked)
until it is called again with one. The store checks the choice again under the row locks
(a resolution the check no longer offers is 422 `no_below_label` with the check's
`reason`), books the side effect as an `edited` event before the weighing, and keeps
`resolution` and `shortfall_g` in the event's `data`; a `tared` weighing's `empty_source`
is `tared`, `empty_g` 0. A resolved weighing keeps `expected_g` and records no `drift_g`,
so it raises no Drift mark: the person just explained the gap. The timeline says "scale tared on the spool", "spool short by
100 g" or "label corrected", and the Weight section's sentence reads "filament 900 g (the
scale was tared on the spool)". Design: the same spec, §5.3.

### An empty spool's weight for its insert (#7300)

A spool whose filament is used up is its empty spool and insert, so its scale reading
is the insert's empty weight. The weigh form on the spool page has the box "The spool is
empty: this reading is the spool alone" (shown when the insert is known), and the
agent's `filament_spool_add_event` takes `empty: true` with `reading_g`, only when the
person says the spool is empty. The check (`GET /filament/spools/{id}/insert-weight-offer`
with `empty=true`) needs no label weight and no unused spool: it offers the reading
itself (`kind` `empty_spool`, `derived_g` the reading) and refuses a reading above the
label weight or above `EMPTY_SPOOL_MAX_G` (`derived_too_heavy`) or an archived insert
(`no_insert`). It runs on an archived spool too, which the check of a new spool's
reading refuses (`archived`), since a used-up spool is often archived before its empty
spool is weighed (#10763). A `derived_too_heavy` reading still holds filament: the agent's
tool refuses it with nothing booked, and the weigh form says so and keeps "Record weighing"
off until the box is cleared. The weighing books 0 g of filament and sends no `reading_g`, whether the
offer is taken or not, so a reading under the insert's current empty weight is no
`reading_below_empty`: the reading goes only to the insert's row when the offer is taken. An accept
(`POST …/insert-weight` with `empty: true`) keeps one row per spool and kind
(`filament_insert_weight_readings.kind`) and sets the insert's weight to the mean of its
empty spools' readings, basis `weighed_empty`. New spools' readings (`derived`) and empty
spools' readings average apart; the insert's `derived_count` counts the rows of the kind
its basis came from. A new spool's estimate is heavy because makers overfill, so the
empty spool's offer is checked by default over a placeholder, a `derived` weight or an
earlier `weighed_empty` one, and a new spool's offer is not checked over a
`weighed_empty` weight. The offer panel names the reading "This spool, weighed empty",
with no label weight and no overfill note. Code: `backend/scadbuddy/filament/insert_weights.py`
`_empty_check`, `checked_by_default`.

### End of life: finished, respooled, damaged out (#7684)

Archive asks why the spool goes and offers one last weighing. The spool page's Archive
button opens a dialog: a reason (`finished`, `respooled`, `damaged`, `other`; the dialog
needs one, the API keeps it optional, and the sync's archives record `other`), and the
scale reading with the spool when its empty weight is known, else the filament left.
`GET /filament/spools/{id}/closing` previews, as the inputs settle, what the archive would
record, and says when the numbers disagree with the reason: a finished spool with more
than the setting `filament_weighing_finished_left_g` (5 g by default) still on it ("30 g of
filament are still on it."), or any other reason at or under it ("It reads empty; is it
finished?"), and what the archive would refuse: a reading with no empty weight known
(`no_empty_weight`), under it (`reading_below_empty`) or under the `final_grams` sent with
it (`reading_below_grams`, #7909); such a reading closes on nothing. The person can go on;
nothing refuses. `POST /filament/spools/{id}/archive`
takes `reason`, `final_reading_g` and `final_grams`: a final weighing is booked as a
`weighed` event just before the `archived` event, by the same rules as any weighing
(422 `no_empty_weight`, `reading_below_empty`; a restore takes neither).

The `archived` event's `data` keeps the lifetime reconciliation: `reason`, `started_g` and
`started_from` (`reading`, the spool's first scale or by-hand filament reading, or `label`,
the label weight of an added-full spool), `ledger_consumed_g` (the plates since that start,
never reset by a used-counter reset), `final_filament_g`, `scale_consumed_g` (start less
final filament, null without a final weighing) and `drift_g` (ledger less scale: negative
means the scale found less filament than the ledger expected). An archived spool's Weight
section says it in one sentence ("Finished on 25 Nov 2026: started with 1000 g (from the
label), the ledger used 508 g, the scale says 520 g were used; 12 g less than the ledger
expected." or "…the ledger used 508 g; not weighed at the end."), and the timeline shows
the reason on the archive.

Grams left at the end are waste (#7167). A person's archive books them as one
`non_print_waste` event, the zero reading, after the final weighing and before the
`archived` event. The waste is what is left after that weighing, so no gram is counted
twice. The spool then has 0 g left, and `non_print_waste_g` in the closing says how many
grams were written off. A `respooled` archive books none: the filament moves to the new
reel. The bulk archive, the Bambuddy pull's archive and an archive by a plain edit (PATCH) book
none. A restore leaves the spool at 0 g, so a second archive books no second waste and adds
no second shopping item. An `archived` event that carries waste counts as the archive of a
spool that was not empty, so the archive adds its one shopping item. The event is not a
plate, and it adds no shopping item of its own. The code is in
`backend/scadbuddy/filament/spools.py` (`archive_on`).

A scale reading can archive the spool (#9437). A weighing sent with `reading_g` that leaves
the spool at `filament_weighing_finished_left_g` or less archives it as `finished`, in the
weighing's transaction, while the stored setting `filament_auto_archive_empty` (Settings ›
Filament, "Archive empty spools") is on, as it is by default. It is the close a person's
archive makes: the reading is the final weighing, the grams left are `non_print_waste`, the
tag binding closes and the closing starts from the ledger before that reading. The actor is
`system:auto-archive`, and the `archived` event's `data` adds `auto: true` and `trigger`
(`kind` `weighed` and the weighing's `event_id`). Grams typed in with no reading, a print and
a sync's reading archive nothing, and a restored spool stays open until it is weighed again.
The code is in `backend/scadbuddy/filament/spools.py` (`_archive_if_empty`).

The metrics keep this waste apart from the print waste (#7167). `wasted_g` stays the grams of
the failed and cancelled plates. Each `non_print_waste` event adds its `data.waste_g`, raw, to
one other figure: `non_print_waste_g` on a spool's metrics, and on the inventory metrics a
total with rows by material and type (no printer: the waste has none) by the event's UTC day
in the range. No gram is in both figures, and no rate counts it. The metrics export has its
own series, `scadbuddy_filament_non_print_waste_grams`, by material. The reader is
`ledger.waste_events` in `backend/scadbuddy/filament/ledger.py`. The sums are in
`metrics.py` (`spool_metrics`), `metrics_store.py` (`inventory`, `snapshot`) and
`metrics_export.py`. The Metrics tab shows a "Non-print waste" block under "Waste" only when
the range has some (`frontend/src/pages/filament/MetricsTab.tsx`).

A dry box is a place of a dry-storage kind (`dry_storage` on the kind), with capacity 1, not
archived, and with no printer (#7167, `backend/scadbuddy/filament/dry_box.py` `BOX`). Capacity
was only a number before; for a dry box it is now enforced. A box holds one spool. A move into
a box that holds another spool is a 409 `box_full` naming it (`occupant_id`), and so are a
bulk create and a bulk restore (a bulk restore with `unplaced` takes the spool out of its old
place instead, #8707). A change that makes a place a box while it holds two spools or
more (its kind, its capacity or its kind's `dry_storage` flag) is a 422 `box_has_many`. A
place of another kind, or with another capacity, keeps capacity as a number only. A box is a
place, so its label is the place label, `L-<n>`; the row of every place on the Locations tab
has a "Print label" link to it (`frontend/src/components/filament/LocationTree.tsx`).

### Filter the Locations list and print many place labels (#9828)

The Locations tab filters its loaded tree in the browser, as the Spools tab filters its list
(`frontend/src/components/filament/locationsQuery.ts`). The filters are in the URL (`q`,
`kind`, `inside`, `printer`, `status`), so a reload or a shared link keeps them. The query box
takes free text and `key:value` words:

- Free text: each word must match the name, the label (`identifier`) or the whole code
  (`L-12`).
- `kind:<name>`: the places of that kind.
- `inside:<path>`: the places below that place, at any depth.
- `is:printer` shows only a printer's places; `not:printer` hides them.

The Status buttons (Active, Archived, All) choose the archived places, as on the Spools tab.
A parent that the filters hide stays in the tree, greyed and with no checkbox, so each match
keeps its path.

Each shown place has a checkbox. "Select all shown" picks or drops the shown places only. The
selection stays when the filters change, so a person can pick from several filters in turn.
The bar above the tree (`PlaceLabelsBar.tsx`) counts the picked places and links "Print labels"
to the labels page with `?locations=<id>,<id>`, in the tree's order. The labels page draws at
most `MAX_LABELS` labels; past it, the bar links the first that many and says how many stay
selected.

The selection is kept for the browser tab in `sessionStorage`, as ids only
(`frontend/src/components/filament/placeSelection.ts`). Following "Print labels" takes the
linked places out of it, so the labels page's "Locations" link, or the browser's Back,
shows only the rest still picked. "Clear selection" empties it. Where the browser blocks
storage, the selection holds only while the tab shows the Locations list. A Ctrl, Meta, Shift,
Alt or middle click on "Print labels" leaves the selection as it is, because the list stays open
in this tab. Once the list has loaded the archived places too (status Archived or All), a kept id
of a place that no longer exists leaves the selection.

The Locations tab's links to the labels page pass the list's query in the history state, and
the labels page's "Locations" link returns to the list with the same filters. A direct visit to
the labels page links to the whole list.

A spool's home is the last dry box it sat in (#7167). When a spool that went into its tray
from a place that is a live dry box now comes out of the tray, capture puts it in no place,
makes that box its home and sets `home_asked_at`: ScadBuddy never assumes which spool goes into
the box, the unloaded spool included. A spool that went into the tray from a shelf goes back to
the shelf with no prompt, and its home stays the same.
`GET /filament/spools?awaiting_home=true` lists the asked spools. The person names the spool
(a tag scan, a code or a pick by hand), and `POST /filament/spools/{id}/move` with `answers`
(the unloaded spool) puts it in. When the box's record holds another spool, the window
(`frontend/src/components/filament/HomeReturnDialog.tsx`) first asks what happened to that one,
(#11547, `BoxSpoolQuestion.tsx`, `lib/boxSpool.ts`):

- **It is in an AMS slot:** each loaded slot that no spool is linked to is an answer. The
  unknown-spool prompt then links the box's spool to the slot, with its weight, and the box is empty.
  The slot of the spool's material whose colour is close (`recommendedTray`) is marked "Likely" and
  is the answer at first; the person can change it. With no such slot, nothing is chosen.
- **It is in another place:** the person names the place, and the spool moves there with its grams.
  When that place is a box that holds the spool that goes in, the two change places.
- **It is still in the box:** nothing goes in, and the prompt is answered.
- **It is empty, so remove it:** the only answer that archives it: with `if_occupied: replace` when
  a spool goes in, or a plain archive (reason `finished`, its grams booked as non-print waste) when
  the box is left empty.
- **I don't know:** it goes to no place and keeps its grams.

"Leave <box> empty" names no spool. A spool in the box's record is asked about all the same, and
the unloaded spool then answers its own prompt: a move to no place (`location_id` null) whose
`answers` is the spool itself clears `home_asked_at`. Any other spool in `answers` with no place is
a 422 `not_its_home`.

Every answer can be undone (#11547, `frontend/src/lib/undo.ts`). The toast that says what was done
has an "Undo" for `UNDO_MS`, and so have the toasts of a linked unknown spool, a move on the Swap
page and an archive on the spool's page. The undo takes the steps back newest first, and each names
where the spool is now, so a spool that has gone on since is refused and stays where it is. The
moves are plain moves back. A dry box that a spool went into became its home, so the undo sends the
home it had as `restores_home`. `reopens` on the move opens the unloaded spool's prompt again, while it
is in no place. `archived: false` with `undo: true` takes an archive back with all it booked
(`FilamentSpoolStore.undo_archive`): the `non_print_waste` event is deleted, the tag goes back
unless another spool has it, and the pending shopping item it added goes. The item stays when the final
weighing was 0 g, since the spool is still empty. It is a 409 `undo_stale`
once anything else is booked on the spool. A weight given while linking a spool stays, since it is a
reading.

With `if_occupied: replace`, the box's own spool is archived
at 0 g first and its grams are booked as non-print waste (`cause` `replaced`), in one
transaction. A box's spool that left the box before the replace locked it is not archived.
A replace names the box's spool the caller saw in `expected_occupant_id`: without it the move is
a 422 `expected_occupant_required`, and a box that holds another spool by then is a 409
`box_full` naming it, so no spool the caller did not name is archived.
Any move, an archive or a reload clears `home_asked_at`. A spool whose box was archived goes to
no place, and one whose box is no box now goes back to it, as before. The code is in
`backend/scadbuddy/filament/homes.py` and `capture.py` (`_put_back`).

Respooled offers "Archive and continue as a new spool": the copy flow opens with the final
filament as the new spool's grams and "Added full: No", and the save sends `continued_from`
with `copy_of`. The source must be archived (422 `continued_from_not_archived`) and not
yet continued by a spool that still exists (422 `continued_from_taken`, #7909), and the
request makes one spool. The new spool's `created` event keeps `continued_from`, the source's
newest `archived` event gets `continued_as`, and the timeline links the two ends. A spool
archived before #7684 has no closing: its page shows none (#7909). The agent's
`filament_spool_archive` takes the reason and the final reading, `filament_spool_closing` (a
read) previews the closing and its notices, and `filament_spool_upsert` takes `continued_from`. Design: the same spec, §5.4 and §5.5.

### Length and the density check (#7685)

A LAN print books its filament length beside its grams: the sliced plate's `used_m` per
filament (Bambu Studio writes it beside `used_g` in `Metadata/slice_info.config`; measured on
`backend/tests/printers/fixtures/rack-slice-info-h2c.config`) is read by
`slicing/slice_info.py` `plate_uses` with the grams, rides in `LanUploaded.length_by_slot`
and `SlotUse.length_m`, and is kept as `data.length_m` on the `print_started` event (absent
when the plate gave the slot no length, or when a slot merged onto the plate's first filament
has a source with grams but no length, #7932) and copied onto its `print_ended` (`0.0` on a
failed plate, as its grams are 0). Bambuddy's usage rows have no length and keep none, so a plate
Bambuddy also booked (the paired plate counts once, as the BB row) takes the length of
ScadBuddy's own end of the job. The spool's
history (`GET /filament/spools/{id}/history`) sums the metres of the plates that carry a
length over 0 m (`metrics.used_m`, null when none does: a spool whose lengthed plates all
failed has no metres, not 0 m), derives the density those plates' grams and metres
imply over the spool's effective diameter (`implied_density_g_cm3`; 1 m of 1.75 mm filament
at 1.24 g/cm³ is 2.98 g) and compares it with the type's (`density_g_cm3`): apart by more
than 5 % is `density_mismatch`. For a plate ScadBuddy alone booked, both numbers are the
slicer's, so the implied density is the slicer preset's density read back, not a
measurement: a mismatch means the preset and the type disagree about the filament. For a
plate Bambuddy also booked, the grams are Bambuddy's usage row's over the slicer's metres,
summed over the job's ends on the spool (one spool can feed several slots of a job). The spool page's Used tile adds the metres ("3 prints, 40 g
each, 11.7 m"), a Density tile shows the implied value with "The type says 1.24 g/cm³" or
the mismatch sentence ("The prints imply 1.31 g/cm³, 6% over the type's 1.24 g/cm³: check
the type's density or the label."), and the timeline shows a print's metres beside its grams
("−35 g, 11.7 m, measured"). A mismatch is a sentence, never a booking. The Weight section's
drift sentence then names a likely cause when one fits, read against the anchor the weighing
was compared with (the newest anchor before it), the first of: the starting amount (an
added-full spool anchored on a pull's figure whose drift is that figure's gap to the label:
the scale found the label weight), the type's density (the drift is what the slicer's grams
since that anchor over-counted at its preset's density, with a mismatch), or a placeholder
empty weight, for any drift, since the real empty weight is unknown ("Likely cause: the
spool's empty weight is a placeholder."). Nothing under a gram of drift, and nothing with
no fit; every cause waits for the history to load. Design: the same spec, §5.6.

### The phone page, the hand-held Scan mode (#7273)

`/scan` ("Scan" in the nav; `/filament/scan` redirects there) reads and writes tags with the
phone's own NFC reader, through Web NFC
(spec `docs/superpowers/specs/2026-11-23-web-nfc-tags-design.md`; the Scan mode's plan
`docs/superpowers/plans/2026-11-25-scan-mode.md`). It works only in Chrome on
Android, in its own tab: Web NFC refuses a frame, so inside Bambuddy the page's "Help" shows its
address to open. A tap posts the tag's UID and records to `POST /filament/tags/reads`, which opens
what the tag names, in this order: the spool that holds the tag (`next` `open_spool`; the
binding wins over anything the records say); else the thing a typed code in the records names,
a `url` record whose path ends `/x/<code>` (a printed label) or a `text` record such as `L-12`
or `S-142`, or a `scadbuddy:spool:<id>` text (`next` `open_code`, with `resolved` in the
`GET /codes/{code}` shape; `backend/scadbuddy/filament/tag_codes.py`); else it offers to bind
the tag or make a spool from what the tag says (OpenSpool or OpenTag3D). A code that names no
row is a new tag. For a read that answers `bind_or_create` (a Bambu MIFARE read, or an NDEF
read), core also answers `candidates` (#8633, #8472;
`tools/go/core/internal/tagreads/candidates.go`): the unarchived spools the tag may belong to,
at most `unknowntrays.CandidateLimit`, ranked, each with its `reasons`. The spool of the tag's
latest ended binding is first (`last_bound`, with `unbound_at`). Then come the spools seen
with the tag's tray UUID, the spools whose type has a slicer preset for the tag's Bambu code
and the tag's colour (`same_code`), the spools of the tag's material and colour
(`same_colour`), and then the unknown-tray order of #7143. A tag that gives no material and no
colour lists only the spools from its history. Each candidate's `in_tray` names the printer
and slot of the AMS tray that is its place, else null. The "New tag" card says "No spool holds
this tag." and lists the candidates first, each with a "This is spool #N" button that binds the
tag (`bind_spool_id`); the tag's fields, "Create a spool from this tag" and "Bind to a spool"
come below them. A Bambu tag's draft also holds its Bambu colour code (#8271): core asks the
API for the one code of Bambu Studio's colour table whose material ID is the tag's and
whose colours begin with the tag's colours (alpha left out), and puts it in the spool property `colour_code`, with the table's name
of the colour as `colour_name`. With no such code, or more than one, the draft has neither. The
spool made from the draft keeps both. An OpenSpool write holds the published keys of
[openspool.io/rfid.html](https://openspool.io/rfid.html) and every extended key of
[SnapmakerU1-Extended-Firmware `docs/design/openspool.md` @ 8cb0b4e1](https://github.com/paxx12-snapmaker-u1/SnapmakerU1-Extended-Firmware/blob/8cb0b4e1b1d8f235ca067c0e8a5cabc0197aa11f/docs/design/openspool.md)
the spool has a value for (`subtype`, `bed_min_temp`, `bed_max_temp`, `alpha`,
`additional_color_hexes`, `weight`, `diameter`; #8364). A read fills the draft from all of
them, and the "On the tag" card also lists any other key the tag holds, as text, under
"Other keys on the tag". With every key, Spool #114's JSON is 215 bytes (measured
2026-11-27 with `tag_formats.encode`), more than an NTAG213's 144 bytes of user memory
([NXP NTAG213/215/216 data sheet](https://www.nxp.com/docs/en/data-sheet/NTAG213_215_216.pdf)),
so use an NTAG215 or NTAG216, as the OpenSpool README asks. A phone reads a Bambu tag's UID as 4 bytes (`7E7482BB`), and the AMS reports
the same tag as `7E7482BB00000100`, so ScadBuddy stores every 4-byte UID in the AMS's form
(`spools/models.py` `clean_tag_uid`, #8042; all 38 Bambu tags on prod end `00000100`, read
2026-11-26), and a phone's scan of a Bambu spool opens it. A 4-byte tag that is not a Bambu
tag (typed in, or another maker's) is stored and shown in that longer form too.

Every way the page reads (Web NFC, the camera or a photo, and a paired phone's tag read or code
scan) goes on the same way (#9825, `frontend/src/components/filament/scan/scanRouter.ts` over
`frontend/src/lib/scanOutcome.ts`). A read that names a spool or a place first asks
`GET /tasks?code=<code>`. When an open task waits for that code, the page opens `/x/<code>`,
which shows the task first, as a label's QR does; this does not need the switch (#8550,
`frontend/src/lib/waitingTask.ts`). Else the switch "Open what I scan at once" (remembered on
the phone, localStorage `scadbuddy.scan.openAtOnce`) opens `/x/<code>`, which offers the flows
whose inputs take the thing, or opens the thing's page when no flow does (#9833,
[flows](flows.md#a-scan-offers-flows)); with the switch
off the read shows on the page (a failed read of the tasks counts as no task waiting): the thing's card with
"Open" and those flows, a new tag's card (its candidates, "Create a spool from this tag" and "Bind to a
spool"), or a code that names nothing, with a spool search or "make the spool by hand". Only the
newest read, of any way, opens a page. With the switch on, the page also starts the Web NFC scan
by itself when it opens.

The page puts one way first (`ScanPage.tsx` `primaryWay`): in the ScadBuddy app its own reader;
else a paired phone that core can call; else Web NFC in Chrome on Android; else the camera or a
photo. The other ways are under "Other ways to scan", and the Web NFC set-up (open the page in
Chrome on Android, turn NFC on) is under "Help". The phone block names offline phones that
share a name once, the one seen last, and links the older pairings to the Devices page, where
they are revoked.

The page's log (#11551) is the two lists of what this tab has scanned: "This session's reads" for
tags and "Codes scanned" for photos. Each row (`frontend/src/components/filament/scan/ScanLogRow.tsx`)
links everything the read names that has a page: a spool, its type and the place it is in, or a
place, type, kind, item or unit. A photo with more than one code links each thing once. A code that
names nothing links to the spool search, or opens its https address in a tab of its own. "Details"
opens the read's card (weigh, write the tag, photos) and scrolls to it, because the card is above
the log; the row of a new tag has "New tag" as that button. The log stays after the person leaves
the page and comes back: `scanLog.ts` keeps the newest `KEPT_MAX` reads and the newest `KEPT_MAX` scans (`frontend/src/lib/keptLog.ts`) in memory for as long
as the tab is open, and the page reads the listed spools again on return, so each shows the place it
is in now. A reload or a sign-out starts a new log, and a read still in flight at the sign-out is not in it. A paired phone's reads ("Use my phone") are not in the log.

While the "Scan code" camera is on, each tap also takes a photo and the phone's place (#8271,
`frontend/src/components/filament/scan/scanCamera.ts` `scanOfRead`). Both depend on the camera:
with the camera off, or with no camera, the page asks for no place and takes no photo, and the
read goes with neither. The camera stays as the person set it. With the camera on, the page asks
for one GPS fix and takes a still of the preview (`capture('nfc')`), which uses that same fix. It
stores the photo, reads any code in it and lists it under "Codes scanned". Then it posts the read
with `image` (the stored photo's `{key, media_type}`, never its bytes) and `location`. The fix
waits at most `LOCATION_WAIT_MS`. `READ_PHOTO_WAIT_MS` bounds how long a tap waits for its photo.
With "Open what I scan at once" on and the camera on, the page opens the result only after that
wait.
A photo or a fix that is refused, fails or comes late is left out, and the read goes without it.
A photo that comes after that wait is not on the read, but it is still stored and listed under
"Codes scanned". Core checks the photo and the place before it records anything
(`tools/go/core/internal/tagreads/tagreads.go` `serve`). So when it refuses either (422
`image_not_found`, a shape error on `image` or `location`, or the 500 "the photo could not be
checked"), the page posts the read again without them, and the tap's later reads (a MIFARE read's
plain read) go without them too. Any other 5xx can come after core recorded the read, so the page
does not post again. While a tap waits, "This session's reads" says "Reading the tag…". Each read's row shows its photo, or the NFC mark
when it has none. Core keeps the photo and the place on the read's `filament_tag_reads` row. The
read history shows them only to the person who made the read
(`tools/go/core/internal/tagreads/history.go` `mayView`). The mock route checks both as core does
(`frontend/src/mocks/features/filament/tags.ts` `scanRefusal`).

A new spool label's QR code holds the address of its code, `<label base>/x/S-<n>`, as a place
label does, so a phone camera opens it (#8550, `labelSheet.ts` `spoolPayload`). The label base
is the setting `filament_label_base_url`, else the https origin of `public_url`. With no label
base, or when the settings cannot be read, the label keeps the old payload
`scadbuddy:spool:<id>`, which holds no host. An address longer than 84 bytes also keeps the old
payload. Every reader still takes the old payload: the scan page, the task screens, the swap
wizard and the phone app. The address needs QR version 5 at level M (37 modules), so a module is
0.535 mm in the 19.8 mm box, as on a place label; the old payload needs version 4 (0.6 mm). The
labels file (`POST /filament/labels`, PDF and PNG) writes the same payload with the same label
base and the same fallback (#8648, `labels.py` `spool_payload`).
`test-fixtures/filament/spool-payload-vectors.json` holds the cases that both copies must pass. "Write tag" on a spool backs the tag up first, writes the spool's
records in the tag's own format (else the `filament_tag_format` setting), reads the tag back,
and binds it only when the read-back equals what was sent. Every write keeps a backup, which
the page can write back.

Every tag write is read back; a write of new data is also guarded (#8068; plan
`docs/superpowers/plans/2026-12-02-tag-write-guard.md`). Before a write of new data (a spool's
"Write tag", a place's tag, an agent's write), the write guard looks at what the tag holds. A
tag that holds exactly the records to write is written at once. A tag that reads as blank (no
record, or only empty records) can still hold another app's data outside an NDEF message, and
the write erases it (#9566). The ScadBuddy app reads the raw memory of such a tag (NTAG and
Ultralight pages, NFC-V blocks; `app/ScadBuddy/TagMemory.cs`): when it holds other data, the
page and the app's call screen ask first, and say that the backup, which holds records only,
does not keep it. A browser's Web NFC cannot read raw memory, so there the page writes the tag
and says that it could not check it for other data ("Not checked for other data"). Otherwise the page reads the tag as it is (`POST
/filament/tags/reads` with `tap: false`, so no scan history row; a tag with an OpenPrintTag record is not read) and asks the person when the
tag holds OpenPrintTag data, another spool's record (a spool record of another spool, or of
no spool), or data in another format (a code of another thing, or any other record). On a tag
that a spool holds, the server resolves no code, so the page reads the code from the records
(`tagGuard.ts` `codeIn`). "Keep the tag" writes nothing and keeps the backup. After "Write over
it", the page writes only when the tag it asked about answers again with the same records, so the
person keeps the tag on the phone (or taps it again when asked); another tag, or a tag that
changed, stops the write with nothing written (`frontend/src/lib/tagGuard.ts`, `tagWrite.ts`
`writeWithBackup`). A spool's own record, and a place's own label address, need no question. A restore and a clear are not guarded: the
person chose to replace that tag's contents. After every write, the page reads the tag back
and compares it with what was sent; a difference is a failed write ("The tag does not hold
what was sent."), and the tag is not bound. An agent reads or writes a tag (`nfc_read`, `nfc_write`) through the
person's paired phone when its app is in front and lists `nfc.read` or `nfc.write` (#9076): the
tool makes a device call (core's `/api/v1/devices` routes), records the read as the page records
its own (`POST /filament/tags/reads`), and answers it in the job's shape with `via: "device"`.
The tool takes the API's records (`record_type`, `data_hex`) and sends the app's wire records
(`recordType`, `text` or `hex`), the only shape core's nfc.write takes (`agent/src/tools/nfc.ts`
`wireRecord`, #10365); a record that shape cannot carry (an `id`, a smart poster) is written
through the page's job instead. A
write there waits for a person's approval of core's pending action first, and the app backs the
tag up and reads it back. A later tap of the same tag with the same records uses that backup
again, so the taps while the screen asks upload no more dumps (`DeviceProtocol.cs` `WriteBackup`). The approval does not show what the tag holds, so the app guards the
write too: core sends records only, so a tag that holds any record but an empty one, other than
the records to write, is written only after the person presses "Write over it" on the phone's
call screen and then taps that same tag again while it holds the same records. A second tap
alone is not consent, and the screen refuses every other tag; it names OpenPrintTag data apart.
"Keep the tag", or a call that ends with no "Write over it", fails `overwrite_not_confirmed`,
and nothing is written (`DeviceProtocol.cs` `OverwriteConsent`). A call that ends after "Write
over it" with no later tap of that tag fails `overwrite_not_tapped`, and nothing is written. On the page, an agent's job asks
the same question as "Write tag", and a "Keep the tag" ends the job with that sentence as its
error. While the question is open, the job's records are hidden, so the agent's text cannot sit
beside it, and the job is not yet written: at 0:00 the page ends it with nothing written, also
when the tag answers again as the time runs out. With
no such phone, the tool queues an NFC job: the page shows the job
and its records, and nothing runs until a person arms it and holds a tag. A job waits `timeout_s` for a person to arm it; arming gives the run 60 seconds
(`ARM_SECONDS`) for the tap. Once the page has backed the tag up for a write (`write_begun`), the
job is never cancelled or expired: it ends with the write's result (its read-back, or the
page's error), or, when none comes within 10 minutes of the backup, `failed` with `result.code`
`no_read_back` (the tag may hold the new records, and its backup can restore it). The agent
waits for either.

OpenPrintTag tags (#8067; plan `docs/superpowers/plans/2026-12-02-openprinttag.md`) are ISO
15693 (NFC-V) tags in the
[OpenPrintTag format @ 9794821](https://github.com/OpenPrintTag/openprinttag-specification/tree/979482192cd38f98066d4e64377c224d47810b14):
an NDEF record of type `application/vnd.openprinttag` that holds CBOR maps. A read of one goes
through `POST /filament/tags/reads` as any NDEF read does. Core decodes the record and adds
`openprinttag` to the answer, keeps the record's bytes as a blob with the read's history row,
and, for a tag no spool holds, makes the draft from the tag's fields
(`tools/go/core/README.md`, area `filament-tag-reads`). The scan page shows the decoded fields
in an "On the OpenPrintTag tag" card, as it shows a Bambu read, with the filament left by the
tag (its full weight less its `consumed_weight`). The ScadBuddy app reads an NFC-V tag's NDEF
message from Android's cache, else from the raw blocks (READ MULTIPLE BLOCKS, else READ SINGLE
BLOCK, each tried again); after it puts a stopped write's old bytes back, it reads the tag
again and does not take the cache. In the app, the card of a spool that holds an OpenPrintTag tag has
"Write the used weight to the tag". The app reads the tag's memory, core plans the aux blocks
that change (`POST /filament/tags/openprinttag/consumed-weight`, from the spool's
`grams_left`), and the app writes only those blocks. Before the write, the app reads the tag
again and checks that each block comes after the tag's headers (the capability container and
the NDEF headers before the OpenPrintTag payload), is in the aux region, is not locked, and
holds the old bytes core planned from.
After the write, it reads every block back. A write of more than one block keeps an undo
journal on the phone; when it stops part way, the next tap of that tag puts the old bytes back.
When they do not all read back, the phone says so and keeps the journal for the tap after.
When a block of the journal does not read at a tap, the phone puts nothing back, says so and
keeps the journal for the tap after.
The write is not in the tag's history.

### Tag scans in an assistant message (#7905)

A person attaches tag scans to a message in the assistant panel (plan
`docs/superpowers/plans/2026-12-02-assistant-tag-scan-attachment.md`). The composer's "Scan"
button (`frontend/src/components/assistant/TagScanPicker.tsx`) opens a list of the sources the
page can use now:

- "Read with {phone name}": a paired phone that core says is `callable` and that lists
  `nfc.read`. The phone reads the tag (`DeviceCall`), and the read goes to
  `POST /filament/tags/reads` with its `read_id`.
- "Read with this phone": Web NFC on this page, the ScadBuddy app's MIFARE blocks included
  (`postTap`). The tap goes to `POST /filament/tags/reads`.
- "From an AMS slot": a printer's AMS slots whose report has a tag. A printer with no LAN link
  shows "Not linked over the LAN". A pick records the slot's tag as a read,
  `POST /filament/tags/reads/slot` (core's `slot.go`), from the printer's latest report.

With no phone and no Web NFC, the list says how to get a source and offers "Pair a phone"
(`AddDevice`) where core serves the devices routes. When the devices read fails, it says "Could
not read your phones." and offers no pairing. A slot whose tag ScadBuddy has no row for (core's
`tag_not_found`) says "ScadBuddy does not know this slot's tag yet. Read it with a phone first,
or add its spool." Escape, or closing the list, stops the read that runs: the phone's call is
cancelled and the NFC scan stops.

A scan is a ref to a recorded read, `{kind: 'tag_read', id}`, and the id is core's: the
`tag_read_id` of the tag decoder's answer, or the `id` of the slot read. An answer with no
`tag_read_id` adds nothing and says "ScadBuddy read the tag but kept no record of the scan. Try
again." The composer shows each scan as a chip (`TagScanChip`) and
keeps one scan per tag: a later scan of the same read, or of a tag already attached (each scan
records a new read), is dropped with the note "This tag is already attached." It holds at most `TAG_SCANS_MAX` (`frontend/src/agent/chat/protocol.ts`); a scan past that is dropped with the note "This message holds the most scans it can." A message needs words
to go with its scans. A message that did not go (the panel's `useAgentChat` `send` answers
false) keeps its words, images and scans in the composer. The message sends them as `tagScans`, and the model reads them with the
tool `filament_tag_reads` (`read_ids`), as untrusted data.

### A spool draft from a photo of its label (#8069)

The person shows the assistant a photo of a spool's label (plan
`docs/superpowers/plans/2026-12-01-label-photo-draft.md`). The assistant reads the label's text
itself and calls `filament_label_draft` with what it says: brand, material, variant, colour name
or hex, weight, diameter and temperatures. To read a QR code or a barcode, the tool also takes the
photo from the session's workspace (`workspace_path` with its `workspace_sha256`). The agent
streams the bytes to `POST /api/v1/scan/images` and sends only the key. A photo sent in the chat is
not in the workspace: the person adds it in the panel's Files, or the assistant gives a code's text
as `codes`.

Core answers the draft at `POST /api/v1/scan/label-drafts` (area `scan`, `scan/label.go` over
`tools/go/core/internal/labeldraft`; how it matches: `tools/go/core/README.md`, "Code scans"). It
decodes the photo, records it as a scan (source `file`), and resolves each code. A code's JSON
fills the label in place of the text the assistant read; a URL is answered as it is; a ScadBuddy
code that names a spool answers `existing`. Each name is matched to the catalog with a fuzzy match,
and a spool type of the matched material, brand and subtype is found by its colour. The answer
shows each match with its score and the other rows to choose from. When the label fits more than
one spool type equally, the type match is not exact and lists the other types; the tool's
description tells the assistant to show them. A second draft of the same photo by the same person
soon after the first answers the same scan, so a retry records no second scan (#9511).

Nothing makes the spool until the person says yes. The tool's description tells the assistant to
show the draft, ask the person, and only then call `filament_spool_upsert` with the draft as its
`fields`.

### The swap wizard (#7168)

`/filament/swap` ("Swap spools" on the Spools tab's toolbar; `pages/filament/SwapPage.tsx`) is a
phone page that moves spools by hand, one after the other (spec
`docs/superpowers/specs/2026-11-27-swap-wizard-design.md`; plan
`docs/superpowers/plans/2026-11-27-swap-wizard.md`). It asks two questions in turn: "Which
spool?" and "Where does it go?", and a third after a move into a dry box (below). The person answers each one with a scan or a pick by hand (`IdentifySpool`, `IdentifyPlace`):
for the spool, the phone app, a typed code, the camera, an attached photo or a tag tap (see "The
dialog's picker"); for the place, a tag tap, a QR code (the camera, or a photo the server reads)
or a pick by hand.
No step has a default answer. When both are named, "Move" sends one
`POST /filament/spools/{id}/move`. A log under the steps lists each move of this visit. Each spool and place in it links to its page (#11551), and the list stays for as long as the tab is open, until a reload or a sign-out (`frontend/src/lib/swapLog.ts`). A sign-out also starts the swap over: a move still in flight then is not listed for the next person, and no move that waited for it is sent. While a spool or a dry box still waits, leaving the page asks first, because the page forgets the swap.

- **The stale rule.** Each move sends `expected_location_id`: the place the spool was in when the
  person named it, or `null` for no place. When the spool is somewhere else by then, or archived,
  the server refuses the move with 409 `move_stale` (`location_id`, `archived`) and moves
  nothing. The page reads the spool again and shows what changed ("S-12 is now in Shelf 2"). It
  never sends the move again by itself: the person confirms it. When no spool waits, an archived
  spool goes back to "Which spool?". When a spool waits, the page says "S-n was archived." and
  shows the waiting spool's move; that move goes out only when the person confirms it. A 409
  `move_conflict`, or a move that got no answer, offers "Try again", which sends the same move.
  When a `move_stale` spool is already in the move's target (the first move went through, but
  its answer was lost), the move is done: the log lists it, the page says so ("S-12 is already in
  Shelf 2.") and goes on with the chain. After "Archive S-n", "Try again" keeps the archive, so
  the log says "S-n archived". "Choose another place" names a place for the spool whose move did
  not go through: after a failed "Take S-n out first", that is the waiting spool, which then goes
  to the place named instead of to no place. Each new step moves the focus to its heading; the
  short "Moving…" step does not.
- **A full dry box.** A move into a dry box sends `if_occupied: refuse`. A 409 `box_full` shows
  the box's spool and its choices: "Archive S-n" (a `replace` with `expected_occupant_id`, as
  #7167 does it), "Move S-n first", or "Choose another place". The page offers "Move S-n first"
  only for the current spool's move, not for a waiting spool's move. "Move S-n first" makes the box's
  spool the next one to place, and the first spool waits (`lib/swapChain.ts`). After each move
  that succeeds, the newest waiting spool's move goes out by itself, with the place it was read
  in. When the box's spool is itself waiting (a cycle), the page offers "Take S-n out first": it
  moves that spool to no place, then the other moves follow. Each step is its own request, so a
  failure in the middle leaves every spool in a real place or in none; the page shows the moves
  that still wait, and "Clear" drops them.
- **The dry box's place** (#11263). When a chain of moves ends (its last move done, its last
  spool archived, or the chain cleared with "Change spool" or "Clear") and a move went into a
  dry box (a dry-storage place of capacity 1), the page asks "Where does the dry box go?". It
  shows the box with the place it is in, and the person names the new place as for a spool's
  place. "Move the box" sends the box's `parent_id` (`PATCH /filament/locations/{id}`, the place
  editor's write), and the log lists it. "Skip" leaves the box where it is. The page asks once for
  each box the moves filled, in the order they filled them, then goes back to "Which spool?". It
  refuses, and says why, the place the box is in, a printer's place and the box itself. When the
  box cannot be read, "Read again" reads it again.
- **Tags.** Where Web NFC works, "Write tag" writes a spool's tag (the spool write of the Scan
  mode) or a place's tag (one NDEF `url` record, the place label's URL `<label base>/x/L-<n>`,
  `WritePlaceTag`), on the Swap wizard or on the place's own page, where
  `/filament/locations/<id>?write=tag` opens the write at once for a flow task to link to
  (#10365). Each write backs the tag up first and reads it back. The page never makes a
  tag read-only, so a tag stays reusable. In a browser a Bambu tag gives its UID only (Web NFC
  reads NDEF only, https://w3c.github.io/web-nfc/), so it names a spool only for a side the AMS
  saw. In the ScadBuddy app the read also carries the tag's blocks, so either side names it.
- **The frame rule.** Web NFC and the camera run only on ScadBuddy's own origin, at the top
  level. Inside Bambuddy's frame the page offers "Open the swap page in its own tab"
  (`openExternal`, a new tab) and keeps only the typed code, the photo, the phone app and the
  pick by hand. Without Web NFC (iOS, a desktop browser) it says "Tags need Chrome on Android or
  the ScadBuddy app." and keeps the scan way (the phone app taps tags there) and the pick by hand.

### Properties (#7026)

Design: [inventory spec §6.3a](../superpowers/specs/2026-11-21-inventory-and-purchasing-design.md), D17.

A spool, a spool type and a catalog row (such as an insert type) can hold properties: free key-value pairs, such as a part number,
barcodes or a lot number. The store is generic and works for any entity, so it is not
specific to filament. A value is a string, a number, a boolean or a list of strings. A key
matches `[a-z][a-z0-9_]{0,63}`. Limits: 200 keys per entity, 2000 characters per string,
50 items per list, 500 characters per item (`backend/scadbuddy/entities/properties.py`).

- Each kind has a schema that documents and types the keys it knows. It never refuses a
  key. The schema is an allowlisted subset of JSON Schema Draft 2020-12 (`TOP_KEYWORDS`,
  `KEY_KEYWORDS`, `ITEM_KEYWORDS`; list items are strings). An `enum` or `const` must fit its
  key, and no bound may cross its pair or a cap. Anything else is 422 `bad_property_schema`, naming the keyword. A
  schema change rewrites and refuses no stored value; on the required kinds below, reads mark a
  value that no longer fits and the row's next checked save refuses it.
- Required keys (#7703, [spec §6.3b](../superpowers/specs/2026-11-21-inventory-and-purchasing-design.md)).
  The schema of a spool, a spool type or a catalog kind may list keys under `required`
  (`REQUIRED_KINDS`); any other kind's schema with `required` is 422 `bad_property_schema`.
  The row's own create and save routes (`POST`/`PATCH /filament/spools`,
  `POST /filament/spools/bulk`, `POST`/`PATCH /filament/types` and
  `POST`/`PATCH /filament/catalog/{kind}`) take `properties` beside the row, write both in
  one transaction, and refuse a row whose required keys have no value or whose defined keys
  hold a value that no longer fits: 422 `missing_required_properties`, with `missing` and
  `invalid`. An empty or blank string and an empty list are no value; `false` and `0` are.
  Not checked: a save that sends only `archived` or `sort_order`, bulk-update, events,
  syncs, imports, invoice confirm, a catalog row added on the way to another, and
  `PUT /filament/types/{id}/cost-per-kg`, which sets only the cost. A type create may name
  its brand, material and subtype (`brand_name`, `material_name`, `subtype_name`) in place
  of their ids; a name the catalog lacks is added, unchecked, in the type's transaction, so
  a refused type adds no row (#8228). The price book's "Make a type" sends the names
  (`frontend/src/components/filament/makeType.ts`); the new type has the row's identity, so
  its `filament_id` names that row. Linking an existing type sets only its cost: when the
  type's identity is not the row's, the answer's `filament_id` names the type's own row, or
  is null until the price book import adds it (#9301). Reads carry
  `missing_properties` and `invalid_properties` (keys only); an archived row is never
  marked. `PATCH /entities/{ref}/properties` refuses removing or emptying a required key
  that has a value (`backend/scadbuddy/entities/required.py`). Items and item kinds follow
  once the base-kind design settles.
- In the UI, a kind's key table has a Required column for those kinds. Ticking it shows how
  many live rows lack the key. The spool, type and catalog forms show the defined keys as
  fields, required ones first and marked. A refused save marks each missing or ill-fitting
  field and says "Fill the required properties first". The Spools, Types and catalog lists
  mark an incomplete row and filter to them (`is:incomplete` in the search box). "Create type from this spool",
  the price book's "Make a type" and a new tag's "Create a spool from this tag" ask for the
  required keys before they make the row. "Reset to type", the bulk bar's type and linking
  a type to a price book row use the unchecked routes, so they work on an incomplete row
  (`frontend/src/components/entities/DefinedFields.tsx`, `RequiredKeysDialog.tsx`).
- `item` is the exception (#7067). An item's properties follow its item kind's
  `attribute_schema`, merged down the kind tree (a child kind's key wins;
  `backend/scadbuddy/inventory/kinds.py` `item_schema`). An item kind's schema is set on the
  kind, so `GET` and `PUT /entity-kinds/item/property-schema` both answer 409
  `schema_owned_by_item_kind` (`backend/scadbuddy/api/entity_properties.py`).
- The migration seeds the keys `mpn`, `gtin`, `asin`, `manufacturer_url`,
  `empty_spool_weight_g` and `td` for `spool_type`, and `lot_number` for `spool`
  (`backend/scadbuddy/migrations/20261123T0017Z_entity_properties.sql`).
- Routes: `GET`/`PATCH /entities/{ref}/properties` (a key set to `null` is removed; a
  patch applies whole or not at all), `GET /entity-kinds/{kind}/properties` and
  `GET`/`PUT /entity-kinds/{kind}/property-schema`, which answer 409
  `schema_owned_by_item_kind` for `item` (`backend/scadbuddy/api/entity_properties.py`).
- UI: the section "Files, links and properties" of the spool and type pages
  (`frontend/src/components/entities/PropertiesPanel.tsx`; the spool page's anchor
  `#files-and-links` stays), and the same three panels under a catalog row's edit form in the
  Catalog tab (`frontend/src/components/filament/CatalogList.tsx`). A kind's own keys are edited
  from the panel's "Edit the kind's keys" and the Catalog tab's "Property keys"
  (`frontend/src/components/entities/KindKeysForm.tsx`, #7656); an item's are its item kind's,
  on `/inventory/kinds`. A list value has one field per item. A rename or an add onto a key the entity
  already has asks first, since it replaces that key's value.
- Scan into a search box (#9030): the Filament tabs' search box, the quick find ("Find
  filament", Ctrl+K) and the code box of `/x/<code>` each have the shared Scan button
  (`frontend/src/components/filament/SpoolScanButton.tsx`, on `ScanButton` from #8550). The
  paired phone comes first ("Tap on my phone", "Scan on my phone", `PhoneRow`). Then the button
  reads with the camera (`BarcodeDetector`) or Web NFC where the device has them. A read fills
  the box's free text; a tab's box keeps its `key:value` filters (`ScanQueryBox`, #9487). A spool's label or tag picks that spool: the tabs' search shows its number (`#87`),
  and the quick find and the code box open it. A tag with no text record is looked up with
  `POST /api/v1/filament/tags/reads`; a tag on no spool offers a new spool (`UnknownTag`, as
  the shared spool picker shows it). The station's scan box has the same button. A flow form's
  scan field (`frontend/src/components/flows/widgets/ScanField.tsx`) looks up such a tag the same
  way and takes the code of the spool or place it names; a tag on no spool is refused there, and in a field that takes spools it opens the spool picker with the tag's UID in its search.
  "Attach a photo" comes last, on every device (#9041). Its file input has no `capture`, so a
  desktop can attach a file. The photo is kept (`frontend/src/api/scan.ts` `storeScanImage`:
  a presigned PUT to the blob store, #8162) and decoded on the server (`POST /api/v1/scan/codes`),
  as the identify panel's photo is. The photo's first code
  that names a thing goes to the box as a read does. A photo with no code says so. A 404 with no reason on
  the photo routes takes "Attach a photo" out ("This server reads no photos."). The button
  hides only when the device has no camera reader and no Web NFC, core serves no devices
  routes, and core serves no photo route. Then a line under the box says why. Each 404 is
  remembered for the page load (`frontend/src/lib/devicesMissing.ts`), so a new box starts
  without that way, and with the line when nothing is left.
- Search: the Spools and Types tabs' search also matches property values, beside the hex
  match on a spool's tag UID and tray UUID (#7151)
  (`frontend/src/lib/filamentSearch.ts` `propertyTexts`, loaded by
  `frontend/src/components/entities/api.ts`). The agent's search matches them too
  (`agent/src/tools/filament.ts` loads them, `agent/src/tools/filamentSearch.ts` matches); both use the shared vectors
  `test-fixtures/filament/search-vectors.json`.
  A `key:value` token (#8372, such as `gtin:06975337041234`) also matches a property with that
  key whose whole value, or one list item, equals the value; 8 to 14 digits compare as GTIN-14,
  and a spool also matches by its type's property values.
- Agent: `entity_property_list`, `entity_property_set`, `entity_property_schema_get` and
  `entity_property_schema_set` (`agent/src/tools/entities.ts`), and a `properties` field on
  `filament_type_upsert` and `filament_spool_upsert` (`agent/src/tools/filament.ts`). An
  upsert that changes only properties skips the row PATCH, so `updated_at` and the
  Bambuddy sync do not change.

### Sources and confidence (#8070)

Plan: [2026-12-01-catalog-source-confidence.md](../superpowers/plans/2026-12-01-catalog-source-confidence.md).

A catalog value and a catalog colour say where they come from and how exact they are.

- A material's values are number properties of the `material` entity. The migration adds the
  usual datasheet keys to the `material` schema: `tensile_strength`, `elongation_at_break`,
  `flexural_strength`, `flexural_modulus`, `heat_deflection_temp` and `impact_strength`. Each
  key's description gives the usual unit and test (ISO 527, ISO 178, ISO 75, ISO 179). A key
  that the schema has already keeps its own definition
  (`backend/scadbuddy/migrations/20261202T0412Z_catalog_value_basis.sql`).
- Any property can have a detail: `unit`, test `method` and `basis` (`datasheet`, `measured`
  or `approximate`). `null` is not known. `PATCH /entities/{ref}/properties` writes it in
  `detail`, beside `set` or alone. A detail needs a value after the patch, else 422
  `bad_property_value`. `GET` returns the detail on each property
  (`backend/scadbuddy/entities/properties.py` `PropertyDetail`).
- A new value clears its old detail when the same write gives no new detail. The trigger
  `entity_properties_clear_detail` does this, so Go's item writes and the row routes'
  `properties` follow the rule too. The same value again keeps the detail. A detail-only
  write adds no history event; the history keeps values only.
- A catalog colour has `rgba_basis`: `official` (the maker's own table), `measured` (read
  with an instrument), `corrected` (a person fixed the maker's wrong hex) or `approximate`.
  The first three are exact. A sync writes its source's basis (`colour_catalog.py`
  `BASIS_OF_SOURCE`): Bambu Studio's colour codes are `official`; filamentcolors.xyz is
  `measured`, because it reads each printed swatch with a colorimeter
  ([its About page](https://filamentcolors.xyz/about/)); Bambuddy's catalog is `approximate`.
- `vendor_rgba` keeps the maker's wrong hex beside a corrected `rgba`. A save that sets
  `rgba_basis` to `corrected` with a new `rgba`, and sends no `vendor_rgba`, keeps the old
  `rgba` as `vendor_rgba` when the row has none. A person's new `rgba` with no basis is
  `approximate`. A change of `rgba_basis` makes the row the person's, so no sync writes it
  again (`backend/scadbuddy/filament/catalog.py` `_SYNCED_VALUES`, `CatalogStore.update`).
- UI: an exact colour has a solid swatch and an approximate one a dashed ring
  (`frontend/src/components/filament/RgbaSwatch.tsx` `approximate`). The Colours catalog says
  how each hex is known and shows the maker's wrong hex. Its form has "How the colour is
  known" and "The maker's wrong hex"; a new hex sets the basis to Approximate until the person
  picks another. The catalog colour picker marks an approximate colour. A material's edit area
  has "Values and sources": each number value with its unit, test method and source, edited
  in place. A datasheet or measured value has a solid badge, an approximate one a dashed badge
  (`frontend/src/components/entities/ValueSources.tsx`).
- Agent: `entity_property_set` takes `detail` (`agent/src/tools/entities.ts`).

### Material filters, compare and my collection (#8071)

Plan: [2026-12-02-material-filters.md](../superpowers/plans/2026-12-02-material-filters.md).
The finder reads the materials catalog and `GET /entity-kinds/material/properties?detail=true`:
each material's values, and each value's unit, method and basis by ref and key (`details`; a
value with no detail is left out, and the read without `detail` answers as before;
`backend/scadbuddy/api/entity_properties.py` `list_kind_properties`). The compare reads the
two materials' own properties. My collection reads the spools, the brands and the colours
catalog. Each view reads when it opens and again on "Read again"; an edit in the list below
does not reach it on its own.

- The use flags are boolean keys of the `material` schema: `fibre_reinforced`,
  `flame_retardant`, `esd_safe`, `soluble`, `food_contact` and `uv_resistant`. The migration
  merges them as #8070 merged its keys; a key that the schema has already keeps its own
  definition (`backend/scadbuddy/migrations/20261202T0832Z_material_use_keys.sql`). Set them
  in a material's properties.
- **Find a material** (Filament → Catalog → Materials, above the list): a use preset sets
  the filters, and the person can change them after (outdoor: UV resistant and heat
  deflection at least 60 °C; car interior: heat deflection at least 90 °C; strong: tensile
  strength at least 60 MPa; flexible; food contact). These numbers are ScadBuddy's own
  starting points, not a standard. The filters are the use flags, the catalog column
  `flexible`, and a lowest heat deflection and tensile strength. A missing value never
  passes a filter, nor does a value whose unit is not the key's usual unit (a value with no
  unit is read in it); the view says how many materials were left out only for such a value.
  Archived materials are not listed (`frontend/src/components/filament/materialFilters.ts`,
  `MaterialFinder.tsx`).
- **Compare**: each match has a Compare toggle; two picks show a table, and a third pick
  drops the oldest. A pick that the filters hide stays in the compare and is listed under
  the matches with its toggle, to unpick it. Each row shows both values with the unit and
  the source of each (#8070). The better value has a check mark: the higher number for
  strength, stiffness, elongation, heat deflection, impact and the hours outside dry
  storage; `true` for flame retardant, ESD safe, UV resistant and food contact; `false` for
  needs an enclosure, abrasive, hygroscopic and needs a hardened nozzle. Density, the
  temperatures, drying, fibre-reinforced, soluble and flexible get no mark. Equal values, a
  missing value and two units that differ get no mark; a value with no unit is read in the
  key's usual unit (`materialCompare.ts` `COMPARED`).
- **My collection** (Filament → Catalog → Colours, above the list): a line is a brand, a
  material and a subtype of the unarchived spools; the view opens on the line with the most
  spools. A catalog colour is in the line when its maker matches the brand's name or an
  alias, and its material name matches "material subtype" or "subtype material" (Bambu names
  "PLA Silk", filamentcolors.xyz "Silk PLA"), all by `catalog_key`. A colour with no
  material name is in the material's line with no subtype only. Each spool owns at most one
  colour: the one with its colour name, else, for a spool no name matches, the one with its
  hex, alpha ignored. The view lists the owned colours with their spool numbers, the missing
  colours as dashed slots, and the line's spools whose colour the catalog lacks
  (`colourCollection.ts`, `ColourCollection.tsx`).

### Sort and group by colour (#11628)

The grids sort by the colour itself, not by its name. `frontend/src/lib/colourOrder.ts` works the
order out from the hex, so rows with the same hex are always together:

1. The colour's family: red, orange, yellow, green, blue, purple, pink, brown, white, grey, black.
2. In a family, light to dark, then by hue.
3. After the families, a filament with several colours, then a clear one (alpha `20` or less), then
   one with no colour. A reversed sort keeps "no colour" last.

A translucent colour stands in the family of its hex. No catalog holds a family. Each family's
limits are in OKLCH, in `solidFamily`, and its comment says what they were measured on.

| Grid | How to sort | Where the choice is kept |
| --- | --- | --- |
| Spools, table | the Colour header | the address (`sort=colour`) |
| Spools, cards | the Sort menu, and the button beside it that reverses | the address |
| Types | the Colour header: in order, reversed, off | the address |
| Price book, Shopping list | the Colour header, the same way | this visit |
| Colours catalog | "Sort by colour" | the address |
| My collection, "Pick by hand" | "Sort by colour" | this browser (`lib/colourSort.ts`) |

The Spools tab's Group menu also has "Colour" (one group a hex, with its swatch and the names its
spools give it) and "Colour family". The Colours catalog shows at most 200 rows, so its "Colour
family" buttons narrow it to one family (`family=` in the address). A search or
another filter ("Only incomplete", "Show archived" turned off) that leaves no colour of that family
drops it from the address, and it does not come back with the colours.

### Label printer problems in Needs you (#9037)

The bell's "Needs you" and Activity's section list a label queue or printer that needs a
person, one item for each queue and kind:

| Item | When CUPS says |
|---|---|
| "Label queue Q is stopped" | the queue is stopped; the row gives CUPS's message |
| "Label queue Q is not taking jobs" | the queue refuses new jobs |
| "Label printer on Q is paused" | the printer is paused, and the queue is not stopped |
| "Label printer on Q is out of labels" | the labels ran out, or the printer asks for other labels |
| "The label printer's cover is open" | the cover or door is open |
| "Label printer on Q reports …" | any other error reason, named |
| "Job J on Q has waited T min" | a job has not printed after the wait, and no one held it |

The wait is Settings, Filament, "Label job wait (minutes)" (`filament_label_job_wait_minutes`,
1 to 1440; empty is 10). An item has no button: ScadBuddy sends no command to the printer or
to CUPS. It goes when a poll sees the condition clear. The bell counts it, the page toasts a
new one, and a hidden tab notifies the OS, as for the other kinds.

Go core polls the CUPS server of "Label print server" on Temporal while the area
`label-printing` is on, and keeps the open conditions in `label_print_conditions`. A poll that
cannot read CUPS keeps the last conditions until no poll has seen them for
`tools/go/core/internal/labelprint/conditions.go` `StaleAfter`, then drops them, and the list
shows none older than that. Core drops them with no poll running too, so an open page hears that
they went (`RunDropStale`). The kinds, the RFC 8011 attributes it reads and the
poll's timing are in `tools/go/core/README.md`, "Label printing". The frontend reads
`GET /api/v1/label-printing/conditions` again on each `needs_you.changed` of source
`label_printers` (`frontend/src/lib/labelConditions.ts`, kind `label-printer` in
`frontend/src/lib/needsYou.ts`; mocks `frontend/src/mocks/features/labelPrinting.ts`
`seedLabelCondition`). Python has no such route.

### The record of a failed label print

A label print that fails, from the Labels page, a task's Print label button or the phone,
leaves one failed row on the Activity page (kind `label_print`, "Failed label print"). The row
names the queue and the label count, and lists each step with the time it took; the last step
is the one that failed. Advanced view adds the error text and the times in milliseconds. A
print that the print server accepts leaves no row: when a proxy or the browser gave up first,
the row goes once the print server's answer comes. The row is kept as long as other activity
(`activity_ttl_seconds`), so it outlives the logs. The steps and who writes the row are in
`tools/go/core/README.md`, "Label printing".

## Code

- Routes:
  - `backend/scadbuddy/api/filament.py:265` and `backend/scadbuddy/api/filament_purchasing.py:46` (both under `/filament`);
  - `backend/scadbuddy/api/tray_spools.py:44` (a tray's spool link, and create from slot);
  - `backend/scadbuddy/api/filament_profiles.py` `router`;
  - `backend/scadbuddy/api/printer_kprofiles.py:42` (a printer's K-profiles, under `/printers/{id}/kprofiles`);
  - `backend/scadbuddy/api/printer_slots.py:44` (a printer's AMS slots and AMS labels, under `/printers/{id}/ams` and `/printers/{id}/trays`).
- UI:
  - the **Filament** nav item (`frontend/src/components/AppShell.tsx:111`);
  - its routes (`frontend/src/App.tsx:121-138`);
  - `frontend/src/pages/filament/FilamentPage.tsx:45`, `SpoolPage.tsx:418`;
  - `frontend/src/components/filament/`;
  - Settings › Filament (`frontend/src/pages/settings/sections/filament.tsx`), and the sync with Bambuddy and its
    one-time imports in Settings › Bambuddy › Filament sync and Imports (`bambuddy-sync.tsx`, `bambuddy-imports.tsx`);
  - the print dialog's picker (`frontend/src/components/FilamentPicker.tsx:477`) and its tray question (`frontend/src/components/print/TrayQuestion.tsx`);
  - a printer's K-profiles on its card in Settings › Printers (`frontend/src/components/settings/PrinterKProfiles.tsx`);
  - a printer's AMS slots on the Printers page (`frontend/src/pages/PrintersPage.tsx`, `frontend/src/components/printers/`).
- Core: `backend/scadbuddy/filament/`:
  - the SB spools a print reads: `inventory.py` (`read_sb_spools` at `:957`, `reconcile_trays` at `:453`);
  - `capture.py`, `ledger.py`, `catalog.py`, `types.py`, `locations.py`, `sensors.py`, `labels.py`; the purchasing forwarders' filament projection, `purchasing_projection.py` (Go owns purchasing since #9006 K3);
  - a LAN print's grams and metres: `print_uses.py`, `prints.py`, read from the sliced plate by `backend/scadbuddy/slicing/slice_info.py` `plate_uses`;
  - the history and its metrics: `metrics.py` (`implied_density`), `metrics_store.py`; the drift's likely cause: `frontend/src/components/filament/driftCause.ts`;
  - `backend/scadbuddy/codes/` (code parsing and resolving);
  - `bb_sync_*.py` and `bambuddy_pull.py`;
  - `profile_fetch.py`, `sb_presets.py` (ScadBuddy's presets) and
    `backend/scadbuddy/slicing/own_presets.py` (their refs, as the native slicer reads them);
  - a printer's K-profiles: `backend/scadbuddy/printers/kprofiles.py` (the bodies and the LAN steps) and `backend/scadbuddy/api/printer_kprofiles.py` (over ScadBuddy's own LAN link, #7276); `BambuddyClient` has no printer K-profile write, slot command, slot preset or AMS label call any more (removed in #7276; it keeps `put_spool_k_profiles` for the sync's spool K values, and no tray assignment call since #7641).
- Unknown spools (#7143):
  - `tools/go/core/internal/unknowntrays` (list, rank, dismiss, and the print worker's block read);
  - `backend/scadbuddy/filament/unknown_tray_rows.py` (the rows and the block text) and `unknown_resolve.py` (the resolve activity);
  - the capture step `note_unknown` in `backend/scadbuddy/filament/capture.py`, called from `backend/scadbuddy/printers/reports.py`, and the block in `backend/scadbuddy/bambuddy/print_run.py` and `backend/scadbuddy/printers/print_activities.py`;
  - the UI: `frontend/src/components/filament/UnknownSpoolDialog.tsx`, `useUnknownSpoolDialog.tsx` and `UnknownSpoolButton.tsx`, with `frontend/src/lib/unknownSpools.ts` and `frontend/src/api/unknownTrays.ts`;
  - the agent tools `filament_unknown_trays` and `filament_unknown_tray_resolve` in `agent/src/tools/filament.ts`.
- Workflows:
  - `backend/scadbuddy/workflows/spool_refresh.py:104`;
  - `filament_sync.py:68`, `filament_pull.py:43`, `sensor_notify.py:58`.
- OpenPrintTag tags (#8067): `tools/go/core/internal/openprinttag` (the decoder and the
  consumed-weight plan), `tools/go/core/internal/tagreads` `openprinttag.go` and `consumed.go`;
  the UI `frontend/src/components/filament/scan/OpenPrintTagFields.tsx` and
  `WriteConsumedWeight.tsx`, over `frontend/src/lib/nfcv.ts`; the app's
  `app/ScadBuddy/NfcVMemory.cs` and `Platforms/Android/NfcVTag.cs`.
- A spool draft from a label photo (#8069): `tools/go/core/internal/labeldraft` and
  `tools/go/core/internal/scan/label.go`; the agent tool `filament_label_draft` in
  `agent/src/tools/filament.ts`, over `agent/src/api/labelDrafts.ts`.
- Agent tools: `agent/src/tools/filament.ts`, `filamentPurchasing.ts` (the colour table), `traySpools.ts`, `printerSlots.ts`,
  `printerKProfiles.ts`, `printerCommand.ts` (a printer command's 202, followed or read with `printer_command_get`).

## Data

- Tables: `filament_*` (`backend/scadbuddy/migrations/20261114T1300Z_filament_catalogs.sql`,
  `20261114T1301Z…` and later). These cover the catalogs, spool types, spools,
  `filament_spool_events`, tags and bindings, locations and sensors, the Bambuddy sync
  state and links, `filament_profile_fetches`, and the
  presets `filament_presets` and `filament_preset_versions`
  (`20261123T0711Z_filament_presets.sql`; blobs held by `filament_preset`). The price
  book is `filaments`. The suppliers, invoices, invoice lines and shopping list have generic
  names since #9006 K3 (`suppliers`, `invoices`, `invoice_lines`, `shopping_items`; see
  [data.md](../architecture/data.md)).
- `filament_unknown_trays` (#7143, `20261126T1936Z_filament_unknown_trays.sql`): one row for each
  `(printer_id, ams_id, tray_id)` while the tray is loaded and no spool holds it. It has the
  reported tag keys, material, colour and remain percent, `first_seen_at` and `seen_at`. The row
  goes with its printer (`ON DELETE CASCADE`). The API and `tools/go/core` read it (the
  one #5295 exception, #7667): core lists the rows and deletes one on dismiss, and serves the
  print worker's block read. The print worker gets the block from a CRUD route.
- The old spool overlay and native spool tables were dropped
  (`backend/scadbuddy/migrations/20261118T1235Z_drop_native_spool_tables.sql`).
- Settings: `spool_overlay_refresh_seconds` (the refresh Schedule), `filament_sync`,
  `filament_low_stock_pct`, `filament_default_cost_per_kg`,
  `price_book_spool_cost` (`average`, weighted by grams left, or `newest`),
  `price_book_auto_update` (on by default: a change to a spool, a spool type or a setting
  updates the price book; a cost set by hand stays), `profile_fetch_nozzles`,
  `filament_preset_mirror`,
  `filament_drying_temp_c` and `filament_drying_hours` (#7156: the drying a spool is offered
  when its spool, type, subtype and material set none; empty by default, so none is offered),
  `filament_auto_add_unknown_rfid` (#7156, stored only, on by default: on leaves Bambuddy's own
  auto-add of unknown RFID spools as it is, so Bambuddy may add one and the pull brings it in,
  unless the RFID override mode holds it off; off holds Bambuddy's auto-add off as the override
  mode does, so no spool is made for an unknown tag; the value Bambuddy had goes back only when
  neither holds. ScadBuddy's capture makes no spool from a tag itself),
  `filament_label_base_url` (an https origin of at most 64 characters, live; unset, labels use
  `public_url` reduced to its https origin, then the page's own origin),
  `filament_label_template` (#7157, stored only: the label template the labels page and the
  labels PDF use; the 50 x 25 mm roll label by default; a saved sheet grid by its
  `sheet_id`, #7216),
  `filament_label_output` (#7216, stored only: the labels file's format, `pdf` or `png`, the
  PNG's dpi, 203, 300 or 600, and the spool label's fields; a PDF at 300 dpi with the number,
  material, colour, brand and QR code by default).
- Bambuddy's spool fields (#7149, plan
  `docs/superpowers/plans/2026-11-23-spool-bb-fields.md`,
  migration `20261123T0609Z_filament_spool_bb_fields.sql`):
  - `data_origin` says how the spool's data came in, in Bambuddy's words (`rfid_auto`,
    `rfid_linked`, `nfc_link`, `opentag3d`), or `openspool`, ScadBuddy's own value for a tag
    the phone page wrote in OpenSpool (Bambuddy has none for that format). It is read only. The pull takes Bambuddy's
    value; a person's tag bind sets `rfid_linked` when the tag's stored kind is a Bambu
    tag, else `nfc_link`; a tag written from the phone page (#7273) sets `openspool` or
    `opentag3d`, the format it wrote.
    The push sends it when SB has one, and the tag push sends it to `link-tag`.
  - `added_full` (a person edits it) and `tag_encoded_at` (Bambuddy's `encode_time`, set
    by a tag written from the phone page) come from Bambuddy on the pull. Bambuddy takes no write of
    either, so they are never pushed. With the baseline below they are kept in the link's
    `bb_seen` (`PULL_SEEN_FIELDS`), and after a push the pull judges them against it, never
    against the push's echo (R-7149-8).
  - The consumed counter is a ledger event, `consumed_reset` (no grams; the grams left
    stay). The spool metrics' `consumed_g` counts the plates after the newest reset, and
    the spool page's "Used" tile shows it, with "Reset the used counter". Reset one spool
    with `POST /filament/spools/{id}/events` (`kind: consumed_reset`), or 1 to 500 spools
    with `POST /filament/spools/reset-consumed` (agent `filament_spool_add_event` and
    `filament_spools_reset_consumed`). Under `filament_sync.weights` the sync
    resets Bambuddy's counter of a linked spool once per SB reset made after the link
    (R-7149-11; op `reset_consumed`, `POST /inventory/spools/{id}/reset-consumed-counter`), and the pull books a Bambuddy
    reset (its `weight_used_baseline` moved) as a `consumed_reset` of source `bb`, which
    is never sent back. BB keeps no reset time, so that event is dated at the newest reading
    that still held the old baseline, or BB's `updated_at` when earlier (R-7149-9). No
    baseline column is kept.
- Codes (#6955): each place has a number and the code `L-<n>`, each spool `S-<n>`, each
  spool type `T-<n>`, each inventory item `I-<n>` (#7169; a type and an item share one
  number sequence, so no number is both), each item kind `K-<n>` (#6949; it opens the
  inventory list of the kind's items) and each inventory unit `U-<n>` (#8419; it opens the
  unit's page; a spool's unit answers its spool's `S-<n>`, and its `U-<n>` names nothing). A code
  opens at `/x/<code>` (`frontend/src/pages/CodePage.tsx`; route `GET /api/v1/codes/{code}`,
  `backend/scadbuddy/api/codes.py`). Any case works, with or without the dash. A number is
  never reused, and an archived thing still resolves. A text with no code shape (a lot, a
  maker's barcode) names the one spool, spool type, place, item or item kind whose property
  value equals it (#8470): a text value, or one text of a list, in any case, and 8 to 14
  digits as a GTIN-14. At least 4 characters; a number or yes/no value never matches. One live
  match wins over archived ones. Two or more live matches, or no live match and two or more
  archived ones, name nothing. The route and core's code scans (`tools/go/core/internal/codes/resolve.go`
  `resolveValue`) both do this. A `/x/<text>` that names nothing and has no code shape, and
  the scan page's "Search spools for" link, go to the Spools tab's search with `from=scan`,
  which opens the spool when only one matches (#8372). That search lists the highest spool
  number first, which is the newest spool, since a lot is often on many spools.
- Saving a scanned code (#8470, `frontend/src/components/filament/scan/SaveCode.tsx`): on the
  scan page, a scanned code that names nothing and has no code shape offers "Add `<code>` to
  Spool #N as …" for the spool the page opened last: by a tag read, by a code in a photo, or
  by a pick ("Choose a spool"). The keys are the spool's text and list keys, then `gtin` and
  `mpn`, then "Another key". A list key gets the code once; a text key takes the code, and
  its button names the value it replaces. A code of 8 to 14 digits can go onto the spool's
  type as a GTIN too. The write is `PATCH /api/v1/entities/{entity}/properties`.
- Printer places: a printer has its own place (`filament_locations.printer_root`, kind
  "Printer"). Its AMS units and external holder hang under it
  (`LocationStore.ensure_printer_on`, `backend/scadbuddy/filament/locations.py`). A printer
  label request makes the place when it is missing, and so does a tray capture whose printer
  has a unit place or external holder with no live parent (`LocationStore.hang_orphans_on`).
  A printer's places go when the printer is deleted (`PrinterStore.delete`,
  `backend/scadbuddy/printers/store.py`). First each spool in one moves to no place, with a
  `moved` event (#7143). Then each other place under one moves to the nearest place above
  the printer's place that is not the printer's (#8177). It moves to the top level when the
  printer has no unarchived place of its own, when nothing is above that place, or when the
  place above is archived. The delete is refused with 409, and changes nothing, when such a
  place would clash by name there (with a place already there, or with another place that
  moves there), or while a stock lot or unit points at one of the printer's places. The
  inventory has no move path with an event for those rows, so a person moves them first. The
  delete locks in the order a report write takes: the printer's report, its place lock, its
  spools, then its places (the order is in `PrinterStore.delete`). A delete that still meets
  a concurrent write answers 409 `printer_delete_conflict`, and the person tries again.
- Labels: a place's QR is `<base>/x/L-<n>`. The labels page (`/filament/labels`) prints places
  with `?locations=` and printers with `?printers=` (one printer's from its place page, every
  printer's from the Locations tab). It prints spool types with `?types=`, items with `?items=`
  and kinds with `?kinds=` (#7169). A saved spool type's page has a "Print label" link that opens
  it with that type chosen. The printer labels first make the place of each AMS unit,
  slot and external holder the printer's latest report lists; a printer with no such report is
  named on the page. A spool label from the browser's sheet or from the labels file
  (`POST /filament/labels`, PDF or PNG) holds `<base>/x/S-<n>`, or `scadbuddy:spool:<id>` with no
  label base or a longer address (#8550, #8648). A place links to its own page,
  `/filament/locations/<id>`. "Edit details" on that page changes the place in place (#9827):
  its name, kind, the place it is inside, its label, its capacity (the "Dry box" switch for a
  dry-storage kind), its note and the station switch. So a dry box goes onto a shelf from the
  box's own page. "Inside" offers no place under the place itself, no archived place and no
  printer's place. A printer's own place changes only where it stands and its note, an AMS
  unit its name and its note, and a tray nothing: the printer names and places those. The
  API's refusal shows in the form, with its own text. The Locations tab adds and changes a
  place with the same editor and the same rules (#9830,
  `frontend/src/components/filament/LocationEditor.tsx`, rules in `locationRules.ts`). A save
  sends only the fields that changed; an untouched form sends nothing, and a label or note
  stored with spaces around it is saved without them (#9839). While the form is open, a field
  the person has not changed shows the place as reloaded (#9845), and a save names each field
  the person changed that someone else also changed, and asks before it writes over it (#9843). `POST /api/v1/filament/labels` also takes `type_ids`, `item_ids`
  and `kind_ids` (#7169), then `unit_ids` (#8419; a spool's unit is a 404 there, as its spool
  has the label), after the spools and places. A spool type's, an item's, a kind's and a unit's
  label is the place label's shape: its code (`T-<n>`, `I-<n>`, `K-<n>`, `U-<n>`), its name and the QR
  `<base>/x/<code>`. A type's name is its code and colour name, as `GET /api/v1/codes/{code}`
  gives it (`codes/resolve.py` `NAME_SQL`). An archived row still gets its label.
- Label templates and the PDF (#7157, plan
  `docs/superpowers/plans/2026-11-23-label-templates-pdf.md`): the labels page offers SB's
  50 x 25 mm roll label, Bambuddy's six templates (two box labels, two AMS holder labels and
  the Avery 5160 and L7160 sheets) and a custom size, and saves the choice in
  `filament_label_template`. A sheet template prints on its own grid. "Download" asks
  `POST /api/v1/filament/labels` (`backend/scadbuddy/filament/label_pdf.py`, ReportLab) for
  the same labels at the same template and saves it through `downloadBlob`, so it works
  inside Bambuddy's frame. A code label's PDF (a place, type, item or kind label) needs the
  label address or an https public URL (409 `no_label_base` otherwise). The browser print stays.
  The agent reads codes with `filament_code_resolve`, `filament_location_get` and
  `filament_printer_labels`, and the label sizes with `filament_label_templates`. It saves
  and deletes saved sheets with `filament_label_sheet_upsert` and
  `filament_label_sheet_delete` (`write`, #7216 R-7216-14). The PDF route has no tool
  (R-7157-10).
- Labels as PNG (#7216, plan `docs/superpowers/plans/2026-11-25-label-outputs.md`): with
  `format` `png` (or the setting `filament_label_output`), `POST /api/v1/filament/labels`
  gives each page of the PDF as a greyscale PNG at the chosen dpi, drawn by PDFium
  (`backend/scadbuddy/filament/label_png.py`), so the PNG and the PDF never disagree. Each PNG
  carries its dpi, so label printer software prints it at its size. One page is `labels.png`;
  more pages are `labels.zip`, a stored ZIP of `spool-<number>.png` and `<code>.png` (one label
  a page) or `sheet-<n>.png` (a sheet). Past 400 megapixels in all, the route answers 422
  `png_too_large`: choose PDF, a lower dpi or fewer labels. The labels page has the choice
  beside the template: PDF or PNG, and for PNG the dpi (203, 300 or 600). It saves each change
  in `filament_label_output`, and "Download" names the file by the type of the answer.
- Labels print to a CUPS queue (#7170, design
  `docs/superpowers/specs/2026-11-27-cups-label-printing-design.md` R7 and R9). The labels page
  has a "Label printer" row beside "Print" and "Download". It reads the queues of the CUPS
  server in Settings, Filament, "Label print server" (`filament_label_server_url`; the
  cluster's `http://cups.cups.svc:8631` by default; only a person changes it) through core's
  `GET /api/v1/label-printing/queues`. It offers a queue only when CUPS gives the queue's size
  and that size is the PDF's page within 1 mm each way, in the same orientation. The page is
  the label for a roll with a one-label template, else the sheet's page (Letter or A4), so a
  sheet never goes to a 2 x 1 in queue. It picks the last queue used
  (`filament_label_queue`) when that queue fits, else the only queue that fits, else none. Each
  queue in the picker shows its state, and the picked queue shows its state and its CUPS message, such as "1.02 in labels are loaded; …". A
  Zebra ZPL queue also gets the print mode, the darkness and the speed
  (`filament_label_job_options`; "Printer default" sends nothing). "Print to label printer"
  asks for the labels' PDF, then sends it with
  `POST /api/v1/label-printing/queues/{queue}/jobs`, and says "Sent to" with the queue's `info` (its name when `info` is empty) and the job's id
  when CUPS accepts the job. A queue that is gone (`label_queue_unknown`) reads the list again.
  When the server does not answer, the row says so, and "Print" and "Download" still work
  (`frontend/src/pages/filament/LabelQueuePrint.tsx`, `frontend/src/api/labelPrinting.ts`;
  mocks `frontend/src/mocks/features/labelPrinting.ts`).
- The fields a spool label prints (#7216, R-7216-9 and R-7216-10): the body's `fields`, else
  the setting `filament_label_output`'s, from `number`, `material` (with its subtype),
  `colour` (its name), `hex` (the effective colour as `#RRGGBB`), `brand`, `location` (its
  place's name), `temps` (the nozzle range, or one value), `weight` (the label weight in g),
  `note` (its first line), `added` (the row's `created_at` day in UTC) and `qr`. The lines
  print top to bottom in that order, whatever order the request sends. At least one field is
  chosen (422 otherwise). The default is what labels printed before: `number`, `material`,
  `colour`, `brand` and `qr`. The text block may be the label's height less twice `PAD_MM`
  (1.5 mm); the last lines go until it fits, and a chosen number always stays. The fit counts
  line heights only (`backend/scadbuddy/filament/label_pdf.py` `NUMBER_MM`, `FIELD_MM`,
  `LEADING`, `BIG_LEADING`, `GAP_MM`), never glyph widths, so the browser label keeps the same
  lines in its own font. Without `qr`, the text column starts at the quiet zone and takes the
  QR code's width too. A place label ignores the fields: it prints its code, name and QR code.
  The labels page has a box for each field under "Spool label prints" (the last chosen box
  is off), draws its labels with the same fields and fit (`labelSheet.ts` `spoolLines`,
  `fitLines`), sends them with "Download", and saves each change in
  `filament_label_output`. A change of the fields keeps the format and dpi, and a change of
  the format or dpi keeps the fields. A tick changes one box only (R-7216-18): a tick made
  before the settings arrive is applied to the stored fields, not to the default the page
  showed.
- What the labels file prints (#7216, R-7216-1 to R-7216-4): the text is DejaVu Sans, embedded,
  so a name in Latin, Cyrillic, Greek, Armenian, Georgian, Hebrew, Arabic or Lao prints as
  itself, not as `?`. A character DejaVu lacks takes the first Noto font of a fixed chain that
  has it (Devanagari, Bengali, Tamil, Sinhala, Thai, Khmer, Myanmar and Ethiopic among them;
  `backend/scadbuddy/filament/label_fonts.py` `FALLBACKS`). A character no font in the image
  holds, CJK among them, prints as U+FFFD. Not done yet (#7707): Arabic prints unjoined,
  Indic scripts print with no shaping, and Hebrew and Arabic print in stored order, not right
  to left. When the server lacks DejaVu Sans, the route answers 503 `label_font_missing`,
  which names the missing file. The browser print keeps the browser's own fonts.
- Saved sheet grids (#7216, R-7216-11 to R-7216-13): a person names a sheet layout (the page,
  `a4` or `letter`; the label size; the columns, rows, margins and gaps) and saves it. The API
  keeps it in the table `label_sheets` (`backend/scadbuddy/filament/label_sheets.py`), and no
  other process reads it. A name is 1 to 100 characters after trim and NFC, and unique with
  case ignored (409 `label_sheet_name_taken`). An install keeps at most 100 sheets (409
  `too_many_label_sheets`). A label is 40 to 190 mm wide and 25 to 190 mm tall; the grid has
  1 to 20 columns and 1 to 40 rows and must fit its page with 0.01 mm of slack (422
  otherwise). `GET /api/v1/filament/label-templates` lists them as `saved`;
  `POST /api/v1/filament/label-sheets` saves one, and `PUT` and `DELETE
  /api/v1/filament/label-sheets/{id}` replace and delete it. These writes do not nudge the
  Bambuddy sync, which has nothing of them to push. A label choice names a saved sheet by
  its id (`{template: "saved", sheet_id}`), and `POST /api/v1/filament/labels` reads the row
  at each request, so an edit applies to the next print, PDF or PNG. A choice of a deleted
  sheet answers 409 `label_sheet_gone`.
  The labels page lists the saved sheets in the template picker under "Saved sheets". "New
  sheet…" opens the sheet editor (`frontend/src/components/filament/LabelSheetEditor.tsx`:
  the name, the page, the label width and height, the columns and rows, the top and left
  margins and the column and row gaps, in mm, with a drawing of the grid on its page). The
  server's 409 and 422 text is the only check the editor shows. A saved sheet becomes the
  label choice, `filament_label_template` `{template: "saved", sheet_id}`. For a saved sheet
  that is chosen, "Edit sheet…" changes it, and "Delete" deletes it after a confirm; the page
  then goes back to the 50 x 25 mm roll label. After each save or delete, the page reads the
  template list again. It also reads it again when its tab is shown again, and before "Print",
  which waits for that read and prints on the newest grid, so a sheet that the agent edits
  while the page is open prints as edited; a failed read prints with the grid the page has
  (R-7216-21). A saved sheet prints on its own grid, as a sheet template does. When
  the stored choice names a sheet that is not in the list, the page draws at 50 x 25 mm and
  says that the saved sheet was deleted; "Download" still sends the stored choice and shows
  the 409.

## Tests

- Backend:
  - `backend/tests/filament/`;
  - `backend/tests/api/test_filament*.py`, `test_tray_spools.py`, `test_print_filaments.py`;
  - the create operations (#7150): `test_filament_spool_create_ops.py`, and create from slot
    in `test_tray_spools.py`;
  - bulk edit, archive and restore (#7151): `test_filament_spool_bulk_ops.py`;
  - `backend/tests/test_spool_refresh_replay.py`;
  - `backend/tests/profile_fetch/`;
  - `backend/tests/api/test_printer_kprofiles.py`;
  - `backend/tests/api/test_printer_slots.py`.
- Unknown spools (#7143): `backend/tests/filament/test_capture_unknown.py`,
  `test_unknown_tray_rows.py`, `test_unknown_resolve.py`, `test_link_clears_unknown_row.py` and
  `test_unknown_tray_vectors.py`; `backend/tests/printers/test_unknown_spool_block.py`;
  `backend/tests/crud/test_crud_unknown_trays.py`; the Go tests in
  `tools/go/core/internal/unknowntrays/` and `tools/go/core/unknown_trays_test.go`; the dialog's
  tests in `frontend/src/components/filament/UnknownSpool*.test.tsx` and
  `frontend/src/lib/unknownSpools.test.ts`; the tools in `agent/test/filament.test.ts`. Python
  and Go share `backend/tests/fixtures/unknown-tray-vectors.json` (colour distance and labels)
  and `unknown-trays-block.json` (the block's JSON).
- Frontend: `frontend/src/components/settings/PrinterKProfiles.test.tsx` (mocks `frontend/src/mocks/features/printerKProfiles.ts`),
  the Printers page's `frontend/src/pages/PrintersPage.test.tsx`,
  `frontend/src/components/printers/SlotDialog.test.tsx`, `usePrinterAms.test.tsx` and
  `presetMemory.test.ts` (mocks `frontend/src/mocks/features/printerAmsSlots.ts`), and the e2e
  `frontend/e2e/printers-page.spec.ts`,
  and the AMS unit place's rename in `frontend/src/pages/filament/LocationsTab.test.tsx`;
  the place editor's rules in `frontend/src/components/filament/locationRules.test.ts`;
  the #7151 operations in `components/filament/BulkBar.test.tsx`, `pages/filament/LocationPage.test.tsx`,
  `pages/filament/SpoolsTab.search.test.tsx` and `pages/filament/TagsTab.test.tsx`.
- Agent: `agent/test/printerSlots.test.ts`, `agent/test/printerKProfiles.test.ts`.
- A spool draft from a label photo (#8069): the Go tests in `tools/go/core/internal/labeldraft/`
  and `tools/go/core/internal/scan/label_test.go`, and `agent/test/labelDraft.test.ts`.

## Limits and known issues

- Before core serves the area `unknown-trays`, the print block already holds (the API reads the rows
  itself), but the list and resolve routes answer 404. The print dialog's button then says to link
  the spool from the slot's page (Filament → Locations → the place: "New spool from this tray" or the
  tray question). The Needs-you list and the Locations and place callouts stay empty, because they
  cannot know the trays.
- The filament epic is [#6260](https://github.com/eh-homelab/ScadBuddy/issues/6260).
- K-profiles and slot commands need a printer linked over ScadBuddy's LAN link: a printer
  linked only through Bambuddy is refused 409 `not_lan_linked`
  (`backend/scadbuddy/printers/native.py` `lan_row`), and no Bambuddy scope applies. The
  assistant's K-profile tools are `printer_kprofile*` and `printer_command_get`
  (`agent/src/tools/printerKProfiles.ts`, `agent/src/tools/printerCommand.ts`,
  [#7162](https://github.com/eh-homelab/ScadBuddy/issues/7162)).
- A slot preset and an AMS label are ScadBuddy's own and reach neither the printer nor
  Bambuddy. The label is the unit's place name, so renaming that place on Filament →
  Locations renames the label.
- A slot command checks the printer's latest LAN report, then sends: a print started after
  that report is not caught by ScadBuddy's guard (`backend/scadbuddy/printers/ams_slots.py`
  `guard`), whose refusals are its own 409 codes (`printer_busy`, `ams_busy`, `no_slot`,
  `printer_offline` and the rest above).
- Unknown spools (#7143): a print started in
  Bambuddy, or on the printer itself, is not blocked: only ScadBuddy's own prints check. A tray
  of the external holder (D2) gets no row, so it never blocks a print. A row whose unit the
  report no longer shows stays until that unit returns; deleting or merging the printer drops it.
- Parity with Bambuddy 1.2.6b1 (#6270) is not complete yet: [filament-parity.md](filament-parity.md)
  lists every §11 item, its evidence, and the gap issue for each miss.
- Filament profiles in Postgres, and their follow-ups, are still open:
  [#2800](https://github.com/eh-homelab/ScadBuddy/issues/2800),
  [#2801](https://github.com/eh-homelab/ScadBuddy/issues/2801),
  [#2802](https://github.com/eh-homelab/ScadBuddy/issues/2802).
