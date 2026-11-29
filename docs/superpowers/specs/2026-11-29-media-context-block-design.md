# A `media` context block for flow prompts (design)

Status: draft. The owner answered the open questions on 2026-11-29 (§8). Issue
[#8776](https://github.com/eh-homelab/ScadBuddy/issues/8776), under epic
[#7361](https://github.com/eh-homelab/ScadBuddy/issues/7361) (phase A2, context blocks).
Builds on the native task screens design (`2026-11-28-native-task-screens-design.md`) and the
shop-floor flows design (`2026-11-24-shop-floor-flows-design.md`). Line numbers are those of
origin/main at `e58a6c48c`.

## 1. Intent and why

A flow asks a person with `prompt(title, schema, context=...)`
(`backend/scadbuddy/workflows/flow_tools.py:258`). Each `context` item with one key that names a
block is checked and drawn as that block (`docs/features/flows.md:151-157`). Only one block shows
media: `image`, `{entity, attachment_id}`, an image attachment of an entity
(`backend/scadbuddy/tasks/widgets.py:147-155`). The web draws it as an `<img>`
(`frontend/src/components/flows/ContextBlocks.tsx:82-90`). The phone draws it 220 px high
(`app/ScadBuddy/ContextViews.cs:78-99`).

ScadBuddy already stores and serves much more media (§4). A flow cannot show any of it:

- [#8774](https://github.com/eh-homelab/ScadBuddy/issues/8774) imports a Bambu Lab invoice with a
  flow. Its confirm task must show the invoice PDF beside the lines.
- [#8778](https://github.com/eh-homelab/ScadBuddy/issues/8778) receives a box of spools by RFID.
  Its scan tally on the phone wants the invoice PDF too. Its blockers name #8776.
- Other questions need a video, a 3D view ("approve this design before it prints"), a photo that
  a device call or a tool returned, or several photos (one per plate).

This design adds one `media` block. It names a source by a typed reference. The server never
puts bytes in the context. Each viewer reads the bytes from the source's own route, under the
source's own access rule.

## 2. Goals

- G1. A prompt can show an image, a set of images, a video, a 3D view of a render or an output,
  and a PDF.
- G2. A block names its source by reference only. Images stay blobs with `{name, mediaType}`
  pointers.
- G3. A viewer gets a source's bytes only when the source's own rule lets that viewer read it.
  The phone gets only the sources that the task's context names.
- G4. The web task screen (run page, station, `/x/<code>`) draws every kind in G1.
- G5. The phone draws images natively (one image and a gallery). It shows a video, a 3D view and
  a PDF as a link that opens the media in the browser or web view. The task stays native. Images
  are built first.
- G6. The `image` block keeps working, for flows that run now and for stored tasks.
- G7. One check (`context_problems`) refuses a malformed block when the prompt opens, with a
  message that names the problem.

## 3. Non-goals

- Editing, cropping, annotating or marking up media.
- Uploading from a prompt. A `photo` or `file` field already takes an upload
  (`flow_tools.py:276-278`).
- Layout. "Beside the lines" means a card that opens the PDF on the same screen, not a split
  pane. A task's own layout is #8535's (a flow's own component) and #8532's (task screen UX).
- Turning a 3MF or STL attachment into a 3D view. Only sources that already have a preview mesh
  (a render, an output) draw in 3D.
- Media that Bambuddy serves: a print archive's files and Bambuddy's timelapse proxy. ScadBuddy
  now keeps its own records and reads no new Bambuddy data (the owner, 2026-11-23).
- A live camera in the first version (§12).
- A per-print recording before
  [#7329](https://github.com/eh-homelab/ScadBuddy/issues/7329) serves one (§12).

## 4. What exists today

### 4.1 The `image` block

| Where | What it does | Source |
|---|---|---|
| Shape check | `{entity, attachment_id}` exactly, a known entity kind, a non-empty id | `backend/scadbuddy/tasks/widgets.py:147-155` |
| Block list | `_BLOCKS` names the checked keys; any other one-key item is stored as it is | `widgets.py:33`, `widgets.py:192-204` |
| Where it runs | `TaskOpen`'s context validator, with the 16 KiB JSON limit | `backend/scadbuddy/tasks/models.py:31`, `models.py:111-120` |
| Replay | A change to what `prompt` checks is a Temporal patch (`PROMPT_WIDGETS_PATCH`, one per call) | `flow_tools.py:93-94`, `flow_tools.py:216-221`, `docs/architecture/workflows.md:294-300` |
| Web | `<img>` of `entityApi.attachmentUrl`, `max-h-64`, inside a context box that is itself `max-h-64` and scrolls | `ContextBlocks.tsx:82-90`, `ContextBlocks.tsx:149-156`, `frontend/src/components/entities/api.ts:70-71` |
| Phone parse | `ImageBlock(entity, attachmentId)`; an item it does not know is drawn as names and values | `app/ScadBuddy/TaskForm.cs:255-262`, `TaskForm.cs:281-282`, `TaskForm.cs:464` |
| Phone draw | `Image`, `HeightRequest = 220`, "The picture could not be loaded." on a failure | `ContextViews.cs:78-99` |
| Phone bytes | `GET /api/v1/devices/task-image?id=&attachment=` in Go core: only an attachment that an `image` block of that task names, only an `image/*` answer | `tools/go/core/internal/devices/taskmedia.go:311-341`, `devices/areas.go:225` |
| Phone native rule | `Native` reads only the schema and `ui`, never the context | `devices/tasks.go:313`, `devices/tasks.go:320-333` |
| Agent text | `register_flow`'s description lists the blocks | `agent/src/tools/flows.ts:129-130` |

Core reads the attachment from Python's route with a device assertion for the route label
`device-image`, which Python serves without reading the header
(`tools/go/core/internal/devices/assert.go:34-38`, `backend/scadbuddy/auth/device_assertion.py:11-16`).

### 4.2 Media sources, their routes and their rules

Every `/api/v1` route that `auth/routes.py` does not name is of class `api`: a signed-in person,
a personal token or a delegate (`backend/scadbuddy/auth/routes.py:1-10`). The rule of each source
below is on top of that.

| Source | Kept as | Served by | Its rule |
|---|---|---|---|
| Entity attachment | `entity_attachments` row, blob `attachment-<sha256>`; `kind` image, video, document or other, sniffed from the bytes | `GET /entities/{ref}/attachments/{id}/content` (inline for the `INLINE` types, `Range`), `…/thumbnail` (WebP, images only), list `GET /entities/{ref}/attachments` | the ref must be a known kind (`readable`); the attachment must be that entity's. A `print_archive`'s files are Bambuddy's and never served. `backend/scadbuddy/entities/attachments.py:1-10`, `backend/scadbuddy/orders/models.py:1019-1048`, `backend/scadbuddy/orders/attachments.py:57-90`, `backend/scadbuddy/api/entity_attachments.py:7-8`, `:232`, `:261-292`, `:294-320`, `backend/scadbuddy/entities/problems.py:52-57` |
| A flow run's image | `ai_flow_blobs`, under the subject `flow-<run id>`, sealed with the run's payload key; the flow holds only `{name, mediaType, bytes}` | `GET /workflow-runs/{run_id}/images/{name}` | the name is `<sha256>.<ext>`; a forgotten run's images are gone. A `flow_image` reference resolves only inside the same run. `backend/scadbuddy/agent_data/flow_blobs.py:21-26`, `backend/scadbuddy/flows/images.py:1-7`, `agent/src/temporal/flowBlobs.ts:15-19`, `backend/scadbuddy/api/flows.py:1131-1155` |
| A device read's photo | `scan_image` blob (at most 12 MiB), one `device_reads` row | `GET /api/v1/devices/reads/{id}/blob` in Go core | only the device's owner, the person who made the call, or the delegate that made it for that person (`visibleTo`). `tools/go/core/internal/blobstore/routes.go:56-61`, `devices/reads.go:367-385`, `devices/reads.go:402-419`, `devices/areas.go:207-208` |
| A render's preview | GLB | `GET /jobs/{job_id}/preview.glb` (`plate` for one plate) | `api`. `backend/scadbuddy/api/jobs.py:733-741` |
| An output's preview | GLB, plus a PNG thumbnail | `GET /outputs/{id}/preview.glb` (`plate`), `GET /outputs/{id}/thumbnail` | the output must exist (`require_output`). `backend/scadbuddy/api/outputs.py:1259-1295`, `outputs.py:1328-1331` |
| An invoice's file | today the invoice's own file (`FileRef`: name, media type, size), a PDF or a photo; not an entity attachment. `invoice` is a known entity kind (`backend/scadbuddy/entities/registry.py:54`), so it can carry attachments (§7.10) | `GET /filament/invoices/{id}/file` | `api`; 404 for no file. `backend/scadbuddy/filament/purchasing_models.py:159-162`, `backend/scadbuddy/api/filament_purchasing.py:629-640` |
| Live camera (later, §12) | MediaMTX edge, WHEP and LL-HLS | `/api/v1/camera/live/{printer_id}/…` (HLS files need no header) | `api`. `backend/scadbuddy/api/camera.py:1-11`, `auth/routes.py:210-211` |
| Recording, timelapse | segments in the camera bucket; per-print video and the timelapse are phases 2 and 4 of #7334, not built yet | none yet | the timelapse will be a `timelapse` attachment of `print_recording:<id>`. `docs/features/printer-cameras.md:5-11`, `docs/superpowers/specs/2026-11-23-printer-camera-recording-design.md:326-329`, `:393-394` |

Today's print timelapse route proxies Bambuddy (`backend/scadbuddy/api/prints.py:183-193`). This
design does not use it (§3).

### 4.3 What each client can draw

- Web 3D: `Preview` draws a GLB by URL. `PrintFiles` lazy-loads it for a bare
  `preview.glb` URL with no render around it (`frontend/src/components/prints/PrintFiles.tsx:17`,
  `PrintFiles.tsx:311-325`; `frontend/src/components/Preview.tsx:143`, `Preview.tsx:198`).
- Web PDF: `InvoiceFile` shows a PDF in an `<iframe>`. The page CSP allows `frame-src 'self'` and
  blocks `<object>`. Inside Bambuddy's sandboxed frame, Chromium has no PDF viewer, so it offers
  Open and Download (`frontend/src/components/filament/purchasing/InvoiceFile.tsx:11-18`,
  `InvoiceFile.tsx:27-28`, `InvoiceFile.tsx:63-68`; `backend/scadbuddy/api/static.py:80-81`).
- Web video: the page CSP allows `media-src 'self' blob:` (`static.py:81`). An attachment's
  content route honours `Range` (`entity_attachments.py:268-272`). `hls.js` is a dependency
  (`frontend/package.json:41`), and `LivePlayer` plays a printer's live view
  (`frontend/src/components/prints/LivePlayer.tsx:31-38`).
- Phone: the app is the web's `/scan` page in a WebView, plus native task screens
  (`app/CLAUDE.md:3-6`). A task with `native` false, a `ui`, or a field the app does not draw opens
  `fallback_url` (the web station page) in that WebView (`app/CLAUDE.md:128-131`;
  native spec §6.3 G7 and §6.4). The app's packages hold no video or PDF control
  (`app/ScadBuddy/ScadBuddy.csproj:67-74`). Its lowest Android version is API 29
  (`ScadBuddy.csproj:44`). Android has a native PDF page renderer since API 21
  ([`PdfRenderer`](https://developer.android.com/reference/android/graphics/pdf/PdfRenderer))
  and a native video view
  ([`VideoView`](https://developer.android.com/reference/android/widget/VideoView)). The phone shows
  video, 3D and PDF as links (§7.7), so it needs none of these controls now.

## 5. Constraints

- **New backend code is in Go** (#7667). The open-time shape check stays in
  `context_problems`. It runs inside the Python workflow under a Temporal patch, and again in
  Python's CRUD route that opens the task (`flow_tools.py:216-228`,
  `backend/scadbuddy/api/crud_tasks.py:128`), so a Go copy there could not keep replays equal.
  Every new route is Go core's: the phone's media route and the phone's media view
  (`tools/go/core/internal/devices/`). The web needs no new route (§6.4).
- **Blobs are never base64.** A block holds references only. No `data:` URL, no bytes, no
  encoded image anywhere in the context, the answer, an event or a Temporal payload
  (CLAUDE.md "Workflow/Dockerfile lint", `lint-base64-images.sh`).
- **Access is the source's own rule.** A viewer reads each source through the route in §4.2 as
  itself. The block grants nothing. A source that the viewer cannot read is "not available",
  with no detail of why.
- **The phone reads only what the task names.** As `task-image` does today
  (`taskmedia.go:318-330`), the phone names a block by its index, never a source.
- **Every tool works in every mode.** The check runs in the API and the projects worker, so a
  flow registered from the classic agent, the durable agent, the MCP or the UI gets the same
  rules. The `register_flow` text and `check_flow_script` both list the new block.
- **A change to what `prompt` checks is a patch** (`workflows.md:294-300`). The `media` rules
  come under their own patch, one per call, as `PROMPT_WIDGETS_PATCH` does.
- **No new Bambuddy reads** (§3).

## 6. Approaches

### 6.1 A. One `media` block with typed sources (recommended)

`{"media": ITEM}` or `{"media": [ITEM, ...]}`. An item names one source by a typed key and may
carry a caption. The client chooses how to draw it from the source's own media type.

- For: one new key in `_BLOCKS`, so less risk of a clash with the free items that A1 flows store
  (`widgets.py:193-194`). One parser in each client, one Go route, one set of shared vectors. A
  new source (a recording, §12) is one new key, not a new block. A list is a gallery for free.
- For: the source says what the bytes are. A flow cannot claim that a PDF is a video.
- Against: the client must learn an attachment's kind before it draws it (one list call, §6.4).
- Against: one block covers many draw paths, so its tests are wider.

### 6.2 B. One block per kind

`video`, `pdf`, `model`, `gallery`, `camera`, beside `image`.

- For: each shape is small, and the kind is known before any fetch.
- Against: every block repeats the source forms (attachment, flow image, device read). Each new
  key may clash with an A1 free item. The kind in the block can disagree with the bytes, so each
  client needs a second check anyway. The phone and Go core need a case per block.

### 6.3 C. Leave rich media to #8535's component UI

A flow ships its own component, which draws what it wants.

- Against: #8535's frame has an opaque origin and no network (`connect-src 'none'`), so the host
  must hand every byte in. Its Host API offers only `host.attachment(entity, id)` for images. Each
  flow author would rebuild the same viewers. The phone has no such frame: the task would always
  leave the native screen. Most flows that need media are generated forms.
- For: no new block. It stays the path for anything a block cannot do (a custom overlay, a
  measured view).

**Recommendation: A.** It covers every kind with one shape, keeps the source's rule as the only
rule, and leaves #8535 for custom screens. #8535 can later add `host.media(index)` over the same
block.

## 7. The recommended design

### 7.1 Shape

```json
{"media": {
  "attachment": {"entity": "invoice:7f3c…", "id": "a1b2…"},
  "caption": "The invoice, page 1"
}}
```

```json
{"media": [
  {"flow_image": {"name": "<sha256>.png", "mediaType": "image/png"}, "caption": "Plate 1"},
  {"flow_image": {"name": "<sha256>.png", "mediaType": "image/png"}, "caption": "Plate 2"}
]}
```

An item is an object with exactly one source key, plus `caption` (optional) and `plate`
(optional, only with `render` or `output`). The source keys:

| Key | Value | Draws as | Read through |
|---|---|---|---|
| `attachment` | `{"entity": "<kind>:<ref>", "id": "<attachment id>"}` | by the attachment's `kind`: image, video, document (PDF), other (a download line) | the entity attachment routes |
| `flow_image` | a pointer as the flow holds it, `{"name", "mediaType"}`; `bytes` may be there and is ignored | image | `GET /workflow-runs/{task.run_id}/images/{name}`. The run is the task's own (`models.py:79`), never one the block names |
| `device_read` | `"<read id>"` | image, when the read's media type is `image/*`; else not available | `GET /api/v1/devices/reads/{id}/blob` |
| `render` | `"<job id>"` | 3D | `GET /jobs/{id}/preview.glb`, with `plate` |
| `output` | `"<output id>"` | 3D | `GET /outputs/{id}/preview.glb`, with `plate`; the thumbnail as its poster |

An invoice's file has no key of its own. It is an attachment of the invoice entity, read under
the attachment rule: `{"attachment": {"entity": "invoice:<id>", "id": "<attachment id>"}}` (§7.10).

The block holds no media type, no URL and no blob-store key. A blob key has no access rule of
its own, so a block that named one could read any blob (§9).

### 7.2 Check (`context_problems`)

`media` joins `_BLOCKS` (`widgets.py:33`). `_block_problems` gets one `media` case. It refuses,
each with its own message (`context[<i>] media: …`):

- a value that is not an object or a list, or an empty list, or a list longer than
  `MAX_MEDIA_ITEMS` (proposed: 12);
- an item without exactly one source key, or with a key that is not a source, `caption` or `plate`;
- a caption that is not a string of at most `MAX_MEDIA_CAPTION` characters (proposed: 300);
- a `plate` that is not an integer of 1 or more, or a `plate` beside a source other than
  `render` or `output`;
- `attachment`: an entity that `_entity_ref_ok` refuses (`widgets.py:133-137`), so a
  `print_archive` too, or an empty id;
- `flow_image`: a name that `BLOB_NAME` refuses, or a `mediaType` that is not the one its
  extension names (`flow_blobs.py:22-24`);
- `device_read`: a value that is not a UUID; `render`, `output`: a value that
  `HEX_ID_PATTERN` / `OUTPUT_ID_PATTERN` refuses (32 lowercase hex characters, `api/deps.py`,
  `library/outputs.py`).

The check reads no table. It checks the shape only, as the `image` check does. A source that does
not exist, or that the viewer cannot read, shows as not available (§7.5). The prompt still opens (ruling Q2, §8).

The rules come under a new patch, `PROMPT_MEDIA_PATCH` (`flow-prompt-media-8776:<call id>`). A
call from before replays with `media` as a free item, as A1 stored it. The 16 KiB context limit
(`models.py:31`) still holds for the whole context.

### 7.3 Shared vectors

`test-fixtures/flows/media-block-vectors.json` lists good and bad blocks with the expected
problem. Python's `context_problems`, Go core's media parser and the web's parser each run it, as
the scan rule shares `scan-read-vectors.json` (`docs/features/flows.md:121-125`). The app's
`TaskForm` tests run it too.

### 7.4 The web

`ContextBlocks` gets a `MediaBlock` (`ContextBlocks.tsx:63-138`). Each item is a tile: a poster,
the caption, and a "Larger" button that opens a full-screen viewer (`useFullscreen`).

- Image (`attachment` of kind image, `flow_image`, `device_read`): the
  poster is the image itself (an attachment's `…/thumbnail`). The viewer shows it whole, with zoom
  and pan, as `InvoicePhoto` does.
- Video (an `attachment` of kind video): a `<video controls preload="metadata">` of the content
  URL. Its `Range` support streams it.
- PDF (an `attachment` of kind document, such as an invoice's file): the poster is a file line with
  the name. The viewer is `InvoiceFile`'s `<iframe>`. Inside Bambuddy's frame, it shows Open and
  Download instead (`InvoiceFile.tsx:27-28`, `InvoiceFile.tsx:63-68`). The viewer part of
  `InvoiceFile` moves to a shared component with no upload.
- 3D (`render`, `output`): the poster is the output's thumbnail, or a 3D icon for a render. The
  viewer is the lazy `Preview` with a bare `preview.glb` URL, as `PrintFiles` does
  (`PrintFiles.tsx:311-325`).
- Other (an `attachment` of kind other): a line with Download, through `downloadBlob`.

A list draws as a row of tiles that wraps. The viewer steps through the list.

An `attachment` item learns its kind from `GET /entities/{ref}/attachments`
(`entity_attachments.py:232`), one call per entity, cached by the query client. No new route is
needed, and the list route applies the source's rule.

The context box is `max-h-64` and scrolls (`ContextBlocks.tsx:154`). A tile fits in it. A large
view is always the full-screen viewer, never the box.

### 7.5 Fallbacks

| Case | Web | Phone |
|---|---|---|
| The source answers 404 or 403 | "Not available." No reason, no id | the same text |
| A forgotten run's `flow_image` | "Not available." | the same |
| A `device_read` that is not an image | "Not available." | the same |
| PDF inside Bambuddy's frame | Open and Download | n/a |
| The 3D view fails to load | the `Preview` error state, poster kept | n/a (web view) |
| An app that predates this design | n/a | the item draws as names and values (`TaskForm.cs:260`), ids only, no bytes |

### 7.6 Go core (the phone's routes)

- `GET /api/v1/devices/task` adds `media_view` beside `context_view` (`devices/tasks.go:51-55`):
  for each `media` item, `{kind, media_type, caption, poster}`, where `kind` is `image`,
  `video`, `pdf`, `model` or `other`. Core reads the media type from the source
  (an attachment's row through Python's list route as the owner, a read's row). A source that does not answer gives `kind: "unavailable"`.
- `GET /api/v1/devices/task-media?id=&block=&item=` replaces `task-image` for `media` blocks. It
  reads the item from the followed task's context, as `taskImage` does
  (`taskmedia.go:313-327`). It then answers through the source's own rule, as the device's owner:
  - `attachment`, `render`, `output`: Python's route, with an assertion for a new
    label `device-media` (`assert.go:34-38`). It passes `Range` and answers `206`.
  - `flow_image`: Python's run image route, with the task's `run_id`.
  - `device_read`: Go's own `visibleTo`, with the device's owner as the viewer
    (`reads.go:367-385`).
- `task-image` stays for `image` blocks.
- The routes are in `devices/taskmedia.go` and `devices/areas.go`, with Go tests in
  `devices/taskmedia_test.go`.

### 7.7 The phone

- `TaskForm.BlockOf` parses `media` into a `MediaBlock` with its items and their `media_view`
  (`TaskForm.cs:265-300`).
- Images (one or a list) draw natively, 220 px high as `ContextViews.Image` does, a list as a
  horizontal strip. A tap opens a full-screen view.
- Video, 3D and PDF items draw as a card: the poster (when `media_view` has one), the
  caption, and a link "Open". The link opens that item in the browser or web view on a web page
  that draws one task's one item (`/tasks/<id>/media/<block>/<item>`, a new frontend route with
  no new API). Nothing is embedded in the native screen. "Back" returns to the native screen
  with its values kept. The task stays native.
- `Native` (`devices/tasks.go:320-333`) does not change: context never makes a task non-native.

Native video and PDF (`VideoView`, `PdfRenderer`) are not part of this design (ruling Q1, §8).

### 7.8 Size limits

- At most `MAX_MEDIA_ITEMS` items in one block (proposed: 12), and a caption of at most
  `MAX_MEDIA_CAPTION` characters (proposed: 300). The whole context stays at most 16 KiB of JSON.
- The bytes have the source's own limits: `media_upload_max_bytes` for an attachment or an
  invoice file (`backend/scadbuddy/core/settings.py:185`), 12 MiB for a scan photo
  (`blobstore/routes.go:61`), the agent's image cap for a flow image (`flowBlobs.ts:33-38`).
  The block adds no copy and no new limit on bytes.
- Video streams with `Range`. Core's `task-media` streams and does not hold a whole video in
  memory.

### 7.9 What `image` becomes

`image` stays a block of its own, checked and drawn as today. It means the same as
`{"media": {"attachment": {"entity": E, "id": A}}}`, but it draws only an image. Stored tasks and
running flows keep it. The docs (`docs/features/flows.md`, the `prompt` docstring
`flow_tools.py:276-282`, `agent/src/tools/flows.ts:129-130`) name `media` for new flows and
`image` as the older form. Nothing removes it.

### 7.10 An invoice's file

An invoice's file is an attachment of the invoice entity (ruling Q4). Today it is not: it is a
`FileRef` on the invoice, served by `GET /filament/invoices/{id}/file` (§4.2). So a flow can show
it with `media` only when the file is an attachment of `invoice:<id>`. This needs one thing from
the #8774 flow: when it imports a PDF, it adds that file to the invoice as an entity attachment
(the entity attachment routes and the `entity_attachment_add` tool exist), before the confirm
`prompt`. Then the `prompt` names it with `attachment`. This design adds no code for it. Whether
the invoice's `FileRef` stays beside the attachment is for #8774 to decide.

## 8. Rulings (owner, 2026-11-29)

- **Q1. Video and PDF on the phone.** "Web link for now. Images are priority." Effect: the phone
  draws images natively (one and a gallery). A video, a 3D view and a PDF show in the native task
  as a link that opens the media in the browser or web view. Nothing is embedded. Images are
  built first (§11).
- **Q2. A source that does not exist when the prompt opens.** The block shows "Not available."
  The prompt still opens. `context_problems` checks shape only. Effect: no lookup at open, and
  no new CRUD read in Go core.
- **Q3. Live camera.** Later. Effect: `camera` is not in the first version. It is listed in §12.
- **Q4. An invoice's PDF.** An entity attachment. Effect: no `invoice_file` key. An invoice's file
  is an attachment of the invoice entity, read under the attachment rule (§7.10).

## 9. Anti-goals

- Base64, a `data:` URL, or any bytes inside a block, an answer, an event or a payload.
- A block that leaks a source the viewer cannot read. No raw blob-store key, no URL, and no run
  id in a `flow_image` reference. A refusal says only "Not available."
- A media type taken from the flow. The source says what the bytes are.
- A fetch from outside ScadBuddy's origin. A block never names an external URL.

## 10. Testing

- Python: `backend/tests/tasks/test_task_widgets.py` gains each good and bad `media` case, from the
  shared vectors (§7.3). A replay test shows that a call from before `PROMPT_MEDIA_PATCH` with a
  `{"media": …}` free item replays as it ran.
- Go: `devices/taskmedia_test.go` checks that a block index the task lacks is a 404; that a
  `device_read` the device's owner cannot see is a 404; that a `flow_image` reads only the task's
  own run; that `Range` gives a `206`; and that `media_view` marks a missing source
  `unavailable`. The shared vectors run in Go too.
- Web: `ContextBlocks.test.tsx` draws each kind from msw mocks, a list, and each fallback in
  §7.5. A test checks that no `data:` URL is ever made.
- Phone: `TaskForm` tests parse `media` and its view from the vectors. Native drawing and "Open"
  are checked by hand on the phone, as other Android-only parts are (`app/CLAUDE.md:101-102`).
- Lint: `lint-base64-images.sh` covers the new code.

## 11. Rollout

Each step is one PR. No setting gates it.

Images come first. The order is images on every client, then the other kinds.

1. Python: the `media` case in `context_problems`, `PROMPT_MEDIA_PATCH`, the shared vectors, and
   the docs and tool text.
2. Web, images: `MediaBlock` for images (one and a gallery) and the full-screen viewer.
3. Go core, images: `media_view` and `task-media` for image items.
4. App, images: `MediaBlock` parsing and native images (one and a gallery). Ship the app before
   a built-in flow uses `media`, because an older app draws the block as names and values.
5. Web, other kinds: video, 3D and PDF tiles, the shared PDF viewer, and the one-item page for
   the phone's links.
6. Go core and app, other kinds: `media_view` for video, 3D and PDF, and the "Open" link.
7. The flows that need it, #8774 and #8778. #8774 adds the invoice's file as an attachment of the
   invoice (§7.10), and its confirm `prompt` names it with `media`.

## 12. Later

- A live printer camera as a `camera` source (`LivePlayer`, `/api/v1/camera/live/{id}/…`). It
  is cheap on the web, and the edge pulls the camera only while someone watches. It needs its own
  key, check and phone link.
- A `print_recording` source (an HLS VOD playlist) when #7329 serves one. Its timelapse needs
  nothing new: it is an `attachment` of `print_recording:<id>`.
- Native video and PDF on the phone (`VideoView`, `PdfRenderer`).
