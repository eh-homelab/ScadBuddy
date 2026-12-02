# A spool draft from a photo of its label (#8069)

## Goal

The person shows the assistant a photo of a spool's label. The assistant reads the label
(brand, material, variant, colour, weight, diameter, temperatures). Core decodes a QR code on
the label and uses its JSON or URL as it is. Core matches the text to the filament catalog
with a fuzzy match and answers a spool draft. The assistant shows the draft, and makes the
spool only after the person says yes.

## Files

- Create: `tools/go/core/internal/labeldraft/` (`match.go`, the fuzzy match; `qr.go`, a
  code's JSON or URL; `draft.go`, the catalog load and the draft; tests `match_test.go`,
  `qr_test.go`, `draft_test.go`, with no database).
- Modify: `tools/go/core/internal/scan/scan.go` (`Public`: the route
  `POST /api/v1/scan/label-drafts`). Create: `scan/label.go` (its handler) and
  `scan/label_test.go` (the route against Postgres, CI only).
- Create: `agent/src/api/labelDrafts.ts` (the route's types, written by hand: Go serves it,
  so `pnpm gen:api` has none).
- Modify: `agent/src/tools/filament.ts` (`filament_label_draft`),
  `agent/src/tools/workspaceUploads.ts` (`rawUploadInit`: a workspace file as a whole request
  body), `agent/src/sessions/touched.ts` (`TOUCHES_NOTHING`).
- Create: `agent/test/labelDraft.test.ts`.
- Modify: `tools/go/core/README.md` ("Code scans"), `docs/features/spools-and-filament.md`
  (a section on the label draft).

## Rulings

- **R1. The model reads the label's text by sight.** The assistant already sees each photo
  the person sends, and Claude reads printed text. Core has no OCR, and an OCR engine in
  pure Go does not exist; one with cgo (Tesseract) would add a native library and its
  language data to core's image. So the tool takes the text the model read as fields.
- **R2. The match and the draft live in Go core, in area `scan`.** New backend code goes in
  Go (#7667). Area `scan` already decodes photos and is on in prod, so the route needs no new
  `SCADBUDDY_CORE_AREAS` entry. The package `labeldraft` holds the match, so it has tests of
  its own with no HTTP. The route is `POST /api/v1/scan/label-drafts`, class `api`.
- **R3. Core decodes the QR code, not the model.** A model does not read a QR code's
  modules reliably. The tool takes the photo as a workspace pointer (`workspace_path` with
  `workspace_sha256`, as every binary upload tool does); the agent streams its bytes to `POST /api/v1/scan/images` and sends only
  the key. Core decodes it as `POST /api/v1/scan/codes` does and keeps it as a scan (source
  `file`), so the photo shows in the person's scans. No image is base64 in JSON or a prompt
  (#2479). The tool also takes `codes`, code texts the person or another scan gave. A photo
  sent in the chat reaches the model only: no tool can name it, so for its QR code the person
  adds the photo in the panel's Files.
- **R4. A QR code is used as it is.** A JSON object fills the draft (OpenSpool's keys and
  common names: `brand`, `type`/`material`, `subtype`, `color_hex`, `min_temp`, `max_temp`,
  `weight`, `diameter` and others in `qr.go`), and its values win over the text the model
  read: the code is the maker's data, the text is a reading of it. A URL is answered as it
  is, never fetched. A ScadBuddy code that names a spool (`scadbuddy:spool:<id>`, `S-12`)
  answers `existing`: the spool is already in the inventory.
- **R5. The fuzzy match.** Each name is reduced to the catalog key (letters and digits, upper
  case, `+` as `PLUS`), as `filament/catalog.py` `key_sql` does, and compared to every name
  and alias of the catalog. The score is 1 for the same key, else 1 minus the edit distance
  over the longer key. Each run of up to four words of the text is tried too, at 0.95 of its
  score, so "Bambu PLA Basic" finds the material PLA. A score of 0.8 or more is a match;
  the answer also lists up to three other rows that score 0.5 or more, so the person can
  choose. A subtype is matched within the material, then among the subtypes of every
  material.
- **R6. A spool type.** With a material matched, a spool type of that material (and of the
  matched brand and subtype, when there is one) whose colour name matches, or whose colour
  is within a CIEDE2000 distance of 5 of the label's, is the draft's `type_id`. The draft then
  keeps only the label's values that differ from the type's. Without a type the draft names
  the material, brand and subtype, and carries the label's values.
- **R7. The person confirms.** The route and the tool never write a spool. The answer is the
  draft in `SpoolCreate`'s shape; the tool's description tells the model to show it and to
  call `filament_spool_upsert` only after the person says yes (with AskUserQuestion where the
  session has it). The tool is `write` tier, because a photo it sends is kept as a scan.
- **R8. No UI change.** The draft is offered in the assistant's chat, and the spool form
  already makes a spool from `filament_spool_upsert`'s answer.
