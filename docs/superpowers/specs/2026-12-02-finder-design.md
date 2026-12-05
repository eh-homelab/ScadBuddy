# The finder: one configurable reader, search and picker (#9505)

## Intent

On 2026-11-29 the owner tested the phone's native task screens and reported:

- "the scan didn't work. it is different from the one we have on the /scan page with regard to the auto finding a barcode and decoding locally while also sending to server. this was a great UX. also auto enabling the nfc when camera was enabled and it's a first one wins kinda deal. we need to unifiy all the camera behaviors and nfc behaviors. while allowing a single (camera or nfc) experience to still be possible and configurable with a dual exp etc."
- "the shelf and spool entry fields should be sorted dropdowns with type ahead and support the device capabilities both in web and on native."
- "the camera scan isn't finding the non S- barcodes. it should be doing that full text we have else where", "same for qr etc", "and if multiple found, search for them all", "and show a list when multiple hits happen", "for diff codes etc".
- On the results board: "we should show why it matched. Like highlight the field or whatever since it could be different for different things", "We have to sort this intelligently. Recently accessed, used, etc purchased etc", "Maybe offer different sort / grouping options based on the stuff".
- On reuse: "We want to build this in a reusable way as we'll need this widget in lots of places", "Kind registry is already a thing and it's data driven", "The component should be generalized and not specific to SB", "This should all be configurable with same contract. Meaning given a config and a set of input configuration and inputs/import sources (think our handlers from our inventory platform). The client is just an input collector and renderer with UX improvements built in like local scanner."

So the finder is one thing people use everywhere they name an entity: they scan it, tap it, type it or pick it. It has one set of rules, the same on the web, on the phone and for the assistant.

## Why: what exists (2026-11-29)

Read from origin/main on 2026-11-29 (a code survey of `frontend/src` and `app/ScadBuddy`). Each surface has its own rules:

| Surface | Camera | Decode | NFC | Arbitration |
|---|---|---|---|---|
| `/scan` `ScanCode` + `ScanCameraProvider` | preview with a shutter | server only (`POST /api/v1/scan/images`, `/scan/codes`) | a separate `Scanner` button | none between camera and NFC |
| `ScanButton` (flow `ScanField`, `StationPage`) | live, auto-detect, QR only | browser `BarcodeDetector` only | armed with the camera, NDEF text only (no MIFARE) | first read closes the panel |
| `SpoolScanWay` = `CodeWay` + `NfcListen` (`IdentifySpool`: swap, home return, unknown spool, filament picker, tray question) | live, QR + EAN/UPC | camera local, photo server | armed with the camera, MIFARE through `takeMifare` | newest read wins |
| `IdentifyPlace` (swap) | "Use camera", QR only | local | a separate toggle, no MIFARE | one way at a time |
| app `ScanControl` (native task form) | one still photo (MediaPicker) | server only (`POST /api/v1/devices/task-scan`) | a separate "Hold a tag" button | exclusive buttons |
| "Use my phone" (`DeviceCall`, `PhoneRow`) | the app's `code.scan` still | server, by read id | the app's `nfc.read` | one call at a time |

Observed defects that come from this split:

- The phone's scan route resolves only ScadBuddy codes (`tools/go/core/internal/devices/taskmedia.go` `taskScan` calls `codes.Resolve` on each decoded text (then the tag UID's spool) and answers the first match the field takes, else the first match). An EAN, UPC or plain QR text names nothing there. The property-value search the spool picker does (#8372, `frontend/src/components/filament/IdentifySpool.tsx`) never runs on that path. This is the owner's "isn't finding the non S- barcodes".
- Formats differ by surface (QR only, QR + EAN/UPC, or all server formats).
- MIFARE (Bambu) tags are read on some surfaces and ignored on others.
- The "open the task that waits for this" jump is written more than once (`ScanPage`, `ScanCode`, `StationPage`/`ScanField`).
- The app has no list of spools or places: core gives a paired phone no route that lists them, so its spool field is a text box.

## Goals

- G1. One reader: the live camera finds codes by itself (no shutter), and NFC is armed at the same time. The first read wins and stops the other.
- G2. A mode setting: camera and NFC (default), camera only, NFC only. It is a remembered choice with a toggle on the reader (as the repo's rule for print and quote options, #6219).
- G3. Every barcode format: QR, Data Matrix, EAN/UPC, Code 128 and the rest the server decoder reads. A ScadBuddy code opens what it names; any other text goes to search.
- G4. Several codes in one frame or photo: each is looked up. One fitting hit is used; more show as one list grouped by code, then by kind.
- G5. Each hit says why it matched: the field and the matched part of its value.
- G6. Smart order: context, in use, last used, touched, purchased (below). Sort and group menus offer the options the data supports.
- G7. Sorted type-ahead pickers for every entity field (spool, place, and any kind), with the reader beside them, on the web and on the phone.
- G8. Data-driven: kinds and their fields come from the existing schemas; a new kind or field shows up in search, sort and group with no client change.
- G9. One contract for every client: the web, the phone and the assistant send inputs and draw the same reply.

## Non-goals

- Writing tags. The finder reads only; it never writes a Bambu tag.
- A new kind registry, event table, socket or upload path.
- Replacing the activity page's query box (d3f27052, #9487); the finder shares its type-ahead contract instead (below).
- Offline use of the phone without a connection to ScadBuddy.

## Anti-goals

- Two scan behaviours again: a surface that keeps its own camera or NFC rules after it moves to the finder.
- A client that knows what a spool is. Client code holds no per-kind logic.
- A ranking that lets a weak full-text hit beat an exact code or field match because it is recent.

## Constraints

- New backend work is Go in `tools/go/core` (#7667). Only core and the API hold SQL (repo CLAUDE.md, #5295).
- Reuse what exists: bus events and the realtime socket for change signals, the blob API for images (a photo moves as a blob plus a `{name, mediaType}` pointer, never base64, #2479), pending actions, `entity_property_schemas` and `item_kinds` as the kind registry, and the inventory handler model (`docs/inventory-model/handlers.yaml`) for configurable steps.
- Device routes check the device token; the off-LAN host lists each device path in Pomerium (eh-homelab/clusters `clusters/prod/pomerium/routes/cluster-apps.yaml`, `scadbuddy-devices`).
- The rules already merged for reads stay true: a typed code is never an answer until its lookup fills it (#8909); a refused code does not hold a matched read (#8944); a MIFARE read retries within a tap and resumes on the next tap (#9098, #9132); a caller cancels a device call it leaves (#9100); `lib/scanRead.ts` `parseRead` reads both label shapes (`scadbuddy:spool:<uuid>` and `/x/S-<n>`, #8646).

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen by the owner)** | **Server-driven.** The server runs a configured pipeline and returns display-ready hits; the clients collect inputs and draw. | A new kind, field or sort needs no client change. The web and the phone cannot drift. The reply is larger. |
| B | Client-driven. The server returns raw records; each client has per-kind drawing and sorting. | Every rule is written twice (TypeScript and C#) and drifts, which is the problem described above. |
| C | Web only. The phone shows the web finder in its web view. | One client, but the task screens went native on purpose, and the phone's web view may not have `BarcodeDetector` (not measured). |

The owner chose A with "The client is just an input collector and renderer with UX improvements built in like local scanner."

## The model

### A finder definition is data

A definition names its inputs and fills each step with a handler and its parameters, as the inventory platform fills its steps (`docs/inventory-model/handlers.yaml`). Example:

```yaml
id: task.load_spool
inputs:
  - {id: camera, type: barcode.live, params: {formats: [qr, datamatrix, ean, upc, code128], local_decode: true}}
  - {id: tag,    type: nfc,          params: {ndef: true, mifare: true}}
  - {id: photo,  type: image.upload}
  - {id: text,   type: text,         params: {typeahead: true}}
  - {id: phone,  type: device.call,  params: {method: code.scan}}
mode: {default: [camera, tag], remember: true}
steps:
  decode:  {handler: decode.server, params: {trust_local: hint}}
  resolve: [{handler: resolve.code}, {handler: resolve.tag_uid}, {handler: resolve.property_exact}]
  search:  {handler: search.properties, params: {kinds: [spool, spool_type, item]}}
  filter:  {handler: filter.expects, params: {kinds: [spool]}}
  rank:    {handler: rank.signals, params: {order: [context, in_use, last_used, touched, purchased]}}
  group:   {handler: group.by, params: {default: code_then_kind, offer: from_schema}}
  present: {handler: present.schema}
  accept:  {handler: accept.single_fit, params: {auto: true}}
```

- Steps: `decode` (a photo or raw tag to codes), `resolve` (a code, a tag UID or an exact property value to an entity), `search` (other text to hits), `filter` (what the field takes), `rank`, `group`, `present` (titles, badges, match spans), `accept` (when a read answers by itself).
- Handlers are a catalog in Go core beside the inventory handlers, each with a parameter schema checked as the inventory ones are. A step that does not apply uses a refusing handler.
- A use site (a task field, `/scan`, swap, receiving, a picker) names a definition and may override its parameters, as an item overrides its kind's.
- #8470 (resolve a code by an exact property value) and #8472 (an unbound tag's read lists the spools it could be, its last spool first) become handlers: `resolve.property_exact` and a `rank` input. They wait for this design.

### Kinds and fields come from the schemas

- `entity_property_schemas` (one JSON Schema per entity kind, for example `spool_type` with `mpn`, `gtin`, `asin`) and `item_kinds` (the inventory kind tree, each kind's `attribute_schema` inherited by its children) are the registry. The finder adds none.
- Search reads a kind's string fields (inherited keys included). A hit names its field by the schema's `description`, else its key.
- Sort and group options come from field types: a number gives least and most; a date gives newest and oldest; an enum or a reference gives a grouping; the kind tree gives group by kind at any depth. An option shows only when the data for it exists.
- Where the type is not enough, an optional `x-find` key in the same schema tunes it (for example `{"sort": false}`, `{"title": true}`, `{"badge": "…"}`), edited with the existing `entity_property_schema_set`, so it has history and needs no table. (My call: the key's name and its first options.)

### Signals and ranking

Signals come from records that exist: activity records, property history, inventory moves and lots, contains relations (for "in AMS-B 2 now"), and print usage. No per-kind columns.

Order (proposed by me, accepted on the mockups):

1. Match strength filters first: exact ScadBuddy code, then an exact field value, then a prefix, then full text. A weak hit never beats a stronger one because it is recent.
2. Context: linked to what the question is about (the printer, slot or place the task names).
3. In use (loaded in a slot or open on a station).
4. Last used (newest print or weigh).
5. Last touched by this person (viewed, scanned, moved).
6. Purchase: newest receipt first; sealed before opened for a load.
7. Name.

The top signal shows as a badge on each hit ("In AMS-B 2 now", "Used 2 days ago", "Bought Nov 20 · sealed"). A use site may set a default sort (a load task: oldest first). The same order sorts the pickers, so a picker and a scan agree.

### Several codes and several kinds

- The reply groups by code, then by kind. The kind the field asks for comes first and is open; other kinds are folded headings with a count; a kind the field does not take is marked "not asked for".
- A spool type in a spool field is a way to reach a spool: opening it lists its spools; it is never the answer.
- Auto-accept (the `accept` step) happens only when exactly one hit fits the field across all codes. Hits of other kinds never block it.
- No fitting hit but hits of other kinds: the picker opens with the code typed in, and the other kinds stay listed below.

## The wire contract

One Go core route, `POST /api/v1/find` (person and service callers), and a device-token twin, `POST /api/v1/devices/find`, listed in the off-LAN Pomerium device routes. (My call: the paths.)

Request:

```json
{
  "definition": "task.load_spool",
  "overrides": {"filter": {"kinds": ["spool"]}},
  "query": "pla basic",
  "codes": [{"format": "ean13", "text": "6975337032946", "source": "camera", "local": true}],
  "reads": [{"kind": "tag_dump", "blob": "…"}, {"kind": "scan_image", "blob": "…"}],
  "context": {"task": "…", "printer": "…", "slot": "AMS-B/2", "place": "…"},
  "sort": {"spool": "last_used"},
  "group": "code_then_kind",
  "cursor": null
}
```

Reply:

```json
{
  "groups": [{
    "code": {"format": "ean13", "text": "6975337032946"},
    "sections": [{
      "kind": "spool", "label": "Spools", "count": 3, "asked_for": true, "folded": false,
      "sort": {"current": "best", "offered": ["best", "last_used", "newest_purchase", "least_left"]},
      "hits": [{
        "ref": "spool:…", "code": "S-77",
        "title": "Spool #77 · Blue Gray", "subtitle": "in AMS-B slot 2",
        "swatch": "#64748B", "badges": [{"signal": "in_use", "text": "In AMS-B 2 now"}],
        "match": {"field": "gtin", "label": "type GTIN", "value": "6975337032946", "spans": [[0, 13]]},
        "fits": true
      }]
    }]
  }],
  "group": {"current": "code_then_kind", "offered": ["code_then_kind", "kind", "place", "spool_type", "none"]},
  "accept": {"ref": "spool:…"},
  "cursor": null
}
```

- `match.spans` mark the matched part of `match.value` (start, end), for the highlight.
- `fits` says whether the hit can answer the field; `accept` is set only when the `accept` step chose one.
- A local decode is a hint: the client shows it at once and sends it with `local: true`; the server decodes the photo too, and its answer wins when they differ.
- Images and tag dumps are blobs uploaded first through the blob API (#7958); the request names them, never inlines bytes.

### The type-ahead field contract

Agreed with d3f27052 on 2026-12-02 (fleet chat; #9487) so the activity query box and the finder share one shape:

```ts
type FieldProvider = {
  key: string
  label: string
  values: (prefix: string) => Promise<{ value: string; label: string; detail?: string }[]>
}
```

The finder's picker fields are providers of this shape, served from the find route (a `query` with no `codes`). The activity box can switch to them with no UI change.

### Lists for the phone

On 2026-11-29 core had no device route that lists spools or places (read from `tools/go/core/internal/devices`). `POST /api/v1/devices/find` with a `query` (empty for the first page) is that list, sorted by the same rules, with a cursor. Core reads it as `taskScan` and `codes.Resolve` do, with no owner filter: spools and places carry no owner.

### The assistant

The assistant calls the same route through one tool, with the input it got from `device_call` (`nfc.read`, `code.scan`) or from a photo, so receiving ("find the type or make a new spool") uses the same search. (Owner, 2026-11-29: "ideally the assistant can figure it out, but needs the ability to invoke nfc.read etc or the scanner etc.")

## The clients

The clients are generic: they hold no ScadBuddy kinds or routes.

### Web

- A package (a pnpm workspace package, with an import lint that refuses ScadBuddy imports) with `useFinder(backend)`, `<Reader>`, `<FindResults>` and `<Picker>`, plus slots so a host can draw a richer card for one kind. (Owner, 2026-12-02: it starts in this repo and moves out when a second consumer exists; see "Decisions after review".)
- `<Reader>`: the live camera (the browser's `BarcodeDetector`, with a wasm decoder where the browser has none; which one is the builder's call) and Web NFC (`lib/webNfc.ts` `NfcSession`, MIFARE through `takeMifare`). The first read wins and stops the other. The mode is the set of active inputs.
- Input modules: a host adds input types the package lacks. ScadBuddy adds the Bambu MIFARE decode and "use my phone" (`DeviceCall`).
- Built-in UX: local decode as a hint, the code boxes drawn on the live view, the success moment, remembered mode and sort, haptics where the platform has them.

### Native (the phone app)

- A `FinderView` in a MAUI class library with no ScadBuddy references, with `IFinderBackend` and input interfaces.
- Live camera: CameraX with ML Kit's bundled barcode model (owner, 2026-12-02; see "Decisions after review"). NFC: the app's reader (`NfcBridge`), armed at the same time, first read wins.
- It replaces the task form's one-photo-plus-button flow (`TaskControls.cs` `ScanControl`) and draws the grouped hits and the sorted picker from the reply.

### Settings

The mode (camera and NFC, camera, NFC) and each kind's sort are remembered choices with a toggle, per person, and a definition may set defaults.

## Migration

One surface at a time, each its own PR, behind the existing behaviour until it passes:

1. Core: the find route, the handler catalog with the handlers the first surface needs, `POST /api/v1/devices/find`, and the device path in Pomerium.
2. The phone's task scan field (`ScanControl`): it fixes the owner's report first.
3. Web: flow `ScanField`/`ScanButton` and `StationPage`.
4. Web: `IdentifySpool`'s `SpoolScanWay`/`CodeWay` and `IdentifyPlace`'s ways.
5. Web: `/scan` (`ScanCode`, `ScanCameraProvider`, the `Scanner`), with its waiting-task jump moved into one `accept` handler.
6. "Use my phone" becomes an input module of the reader.
7. The assistant tool.

Each step keeps the merged rules listed under Constraints and builds on `lib/scanRead.ts`.

## Verifying

- Tempo spans already exist for reads: the app's and the web's `nfc.read` (#9098, #9100, #9131). The find route adds a server span per step with the definition, the step's handler and its hit counts, never the codes' text beyond their format.
- The owner's report is the first acceptance test: an EAN on a spool type, scanned on the phone's task field, finds that type's spools.

## Left to the builder

- The handler catalog's exact names and parameter schemas, following the inventory catalog's shape.
- How a use site names a definition, and the definitions table's shape.
- The wasm barcode decoder for browsers without `BarcodeDetector`.
- Paging and limits of the reply.
- The visual design, from the mockups shown to the owner on 2026-11-29 (the web reader, grouped hits, phone reader, phone hits, phone picker).

## Decisions after review (2026-12-02)

The owner approved this design on 2026-12-02 (merged #9506). The questions the builder check raised were settled as follows:

- The phone decodes with ML Kit's bundled barcode model (`com.google.mlkit:barcode-scanning`), which ships the model in the app and needs no Google Play services (https://developers.google.com/ml-kit/vision/barcode-scanning/android), with CameraX for the preview.
- Definitions are editable from the first build (owner, 2026-12-02: "editing defs: yes"): a table written through core's routes, with history, and the seeded definitions as each id's default.
- A load task's spool hits default to oldest first (FIFO), a remembered choice with a toggle like every other sort (owner, 2026-12-02: "load tasks, yes").
- The generic web package and the native library stay in this repo, isolated, until a second consumer exists, with a lint that keeps ScadBuddy imports out of them (owner, 2026-12-02: "same repo but isolated for now").

## Calls I made (not decided by the owner)

- The route paths, the `x-find` key name and the ranking order details.
