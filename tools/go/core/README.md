# scadbuddy-core

ScadBuddy's API in Go (#7667). It answers the areas it has and gives every other request,
unchanged, to the Python API: WebSockets, SSE and large bodies included. On prod it is the API pod's front on 8080 and 8082 (eh-homelab/clusters#4334, #4366).

Its settings are the variables below. `scadbuddy-core areas` prints the names
`SCADBUDDY_CORE_AREAS` accepts in this build, one per line, sorted, and exits 0. It reads
no variable, opens no connection and starts no telemetry (#10434). eh-homelab/clusters#5493
runs it on the pinned image and compares its output with the manifests' areas, so it
writes nothing else to stdout. `main.go` `areaNames` makes the list, and
`TestEveryAreaNameStarts` holds it to the names the start accepts. Any other argument
prints one line that points here and exits 0.

| Variable | Default | What |
|---|---|---|
| `SCADBUDDY_DATABASE_URL` | required | The API's database. At most 4 connections |
| `SCADBUDDY_CORE_UPSTREAM` | required | The Python API: an `http://` URL, or `unix:///path` |
| `SCADBUDDY_CORE_AREAS` | none | What Go answers, comma-separated (below). An unknown name stops the start |
| `SCADBUDDY_CORE_LISTEN` | `:8080` | The address it listens on |
| `SCADBUDDY_CORE_CRUD_LISTEN` | none | The CRUD port (`:8082`): only the CRUD routes, the service-token exchange and `/healthz`, as `crud/listener.py` |
| `SCADBUDDY_CORE_CRUD_UPSTREAM` | required with the CRUD port | Python's own CRUD listener (`http://127.0.0.1:<SCADBUDDY_CRUD_PORT>`): what the CRUD port does not answer goes there, never to the full API |
| `SCADBUDDY_CORE_TRUSTED_PROXIES` | none | Proxies whose `X-Forwarded-For` is believed, as `SCADBUDDY_TRUSTED_PROXIES` reads them |
| `SCADBUDDY_CORE_FLEET_URL` | none | The fleet server (`http://scadbuddy-fleet:8080`). Set, core forwards the Fleet page's `GET /fleet/api/sessions`, `GET /fleet/api/rotations`, `GET /fleet/api/channels` and `GET /fleet/api/messages` to its `/api/…` routes, so the page works on every host that reaches core, not only the LAN host (`fleet_proxy.go`). Only a caller of the class `person` (a person signed in themselves, or a caller the setting `person_routes_also_allow` names: "The person class"), with `X-ScadBuddy-Request: 1`, is forwarded, in every auth mode; the forward carries no cookie or `Authorization`, and a body over 64 KiB is a 413. Every such person sees every machine's sessions, not only their own (the owner's decision of 2026-12-01; the fleet's README, "Binary"). Core does not forward the fleet server's `POST /api/continue`, which records no person: the page sends core's own `POST /api/v1/fleet/continue` (area `fleet`), which records who sent it, so `POST /fleet/api/continue` goes on to Python. Unset, those paths go on to Python. A value that is not an `http://` or `https://` URL stops the start |
| `SCADBUDDY_AUTH_MODE` | `off` | Only `enforce` changes a refusal's words |
| `SCADBUDDY_SECRET_KEY_FILE` | none | The KEK, read as Python reads it. A sealed area (†) does not start without it; a file that is set and cannot be read stops the start |
| `SCADBUDDY_SECRET_KEY_PREVIOUS_FILE` | none | The KEK before it, during a rotation: what it sealed still opens |
| `SCADBUDDY_TEMPORAL_ADDRESS` | required with area `inventory` | Temporal's frontend (`host:port`, no TLS, as the Python client). Without it, a start that names `inventory` stops. With only `inventory:read`, it is optional: the operation read then asks Temporal about a stale row, and about an id with no row. With `devices`, it is optional too: without it the device calls' retention does not run. With `fleet-logins`, it is optional too: without it an expired tmux send's text is cleared only by a request. With `fleet`, it is optional too: without it a person's continue answers 503 `continue-unavailable`. With `filament-presets`, it is optional too: without it the reads serve and each write answers 503 `writes_not_configured` ("The preset writes"). With `invoice-proposals`, it is optional too: without it a proposal answers 503 `proposal_not_configured`. With `invoice-file-uploads`, it is optional too: without it the area's routes are not served. With `label-printing`, it is optional too: without it the label printers' conditions are not polled ("Label printing"). Naming the area does not set it: the container needs the variable as well |
| `SCADBUDDY_TEMPORAL_NAMESPACE` | `scadbuddy` | As `core/config.py` `DEFAULT_TEMPORAL_NAMESPACE` |
| `SCADBUDDY_TEMPORAL_TASK_QUEUE_INVENTORY` | `inventory` | The task queue the inventory worker polls |
| `SCADBUDDY_TEMPORAL_TASK_QUEUE_FILAMENT_PRESETS` | `filament-presets` | The task queue of the preset writes' workflow, which core's own worker polls when the area `filament-presets`, `unknown-trays`, `plate-documents` or `invoice-proposals` is named and `SCADBUDDY_TEMPORAL_ADDRESS` is set |
| `SCADBUDDY_TEMPORAL_TASK_QUEUE_DEVICES` | `devices` | The task queue of core's devices worker, which runs the device calls' retention when the area `devices` is named and `SCADBUDDY_TEMPORAL_ADDRESS` is set ("Retention (#8251)") |
| `SCADBUDDY_TEMPORAL_TASK_QUEUE_FLEET` | `fleet` | The task queue of core's fleet worker, which runs when the area `fleet` or `fleet-logins` is named and `SCADBUDDY_TEMPORAL_ADDRESS` is set: it clears the texts of expired tmux sends every 5 minutes (with `fleet-logins`, #9527) and runs a person's continue (#9633) |
| `SCADBUDDY_TEMPORAL_TASK_QUEUE_CAMERA_FOOTAGE` | `camera-footage` | The task queue of core's camera-footage worker, which runs the camera footage's retention when the area `print-recordings` is named and `SCADBUDDY_TEMPORAL_ADDRESS` and `SCADBUDDY_CAMERA_PRESIGN_KEY` are set ("Camera footage retention (#7333)") |
| `SCADBUDDY_TEMPORAL_TASK_QUEUE_LABEL_PRINTING` | `label-printing` | The task queue of core's label-printing worker, which polls the label printers' conditions when the area `label-printing` is named and `SCADBUDDY_TEMPORAL_ADDRESS` is set ("Label printing") |
| `SCADBUDDY_TEMPORAL_TASK_QUEUE_EVENT_RULES` | `event-rules` | The task queue of core's event-rules worker, which runs the event rules' windows when the area `unknown-trays` is named and `SCADBUDDY_TEMPORAL_ADDRESS` is set ("The event rules") |
| `SCADBUDDY_TEMPORAL_TASK_QUEUE_CUSTOMER_FILES` | `customer-files` | Python's own variable (`core/settings.py` `temporal_task_queue_customer_files`): the intake worker's queue, which an invoice's text read runs on (area `invoice-proposals`) |
| `SCADBUDDY_TEMPORAL_TASK_QUEUE_LIBRARY` | `library` | Python's own variable (`core/settings.py` `temporal_task_queue_library`): the queue the preset writes' activities run on |
| `SCADBUDDY_ORDERS_CURRENCY` | `USD` | The shop's currency when the setting `orders_currency` has no row (a lot's cost is in it) |

| Area | Routes under `/api/v1/internal/crud/agent` |
|---|---|
| `session-events:read` | `GET` `/sessions/{id}/events`, `…/events/last-seq`, `…/events/user-turn`, `…/events/turn` |
| `session-events` | those, and `POST` `/sessions/{id}/events` and `…/fork-log` |
| `session-turns:read` | `GET` `/sessions/{id}/turn`, `…/turn/queue`, `/turns/stale` |
| `session-turns` | those, and `POST` `/sessions/{id}/turn/send-claim`, `…/queueable`, `…/give-back`, `…/interrupt`, `…/placement`, `…/spend`, `…/finish`, `…/begin`, `…/queue`, `…/end-lost` |
| `settings`, `settings:read` | `GET`, `POST` `/settings` |
| `credentials` †, `credentials:read` † | `GET` `/credentials`, `…/one`, `…/key`; `POST` `/credentials` and `…/save`, `…/delete`, `…/order`, `…/reset`, `…/name`, `…/events`, `…/reveal` |
| `payload-keys` † | `POST /payload-keys/{subject}` |
| `keys` † | `GET /keys/input-hash` (`internal/secrets`) and `POST /fetch-grants` (`internal/fetchgrants`) |
| `notify` †, `notify:read` † | `/push/vapid`, `/push/subscriptions` (and `…/remove`), `/push/sent`, `/push/poll-lease`, `/notify-channels` and every route under it, and `GET /push/waiting` (the flow grants, the open notify tasks and, #11632, the spools that wait for an answer; Python's copy lists no spools) |
| `transcripts` †, `transcripts:read` † | `/sessions/{id}/entries` (and `…/last`, `…/landed`, `…/delete`), `…/transcript` (and `…/head`, `…/moved`), `…/cwd`, `…/subkeys`, `/transcripts` |
| `access`, `access:read` | `/access/rows`, `/access/row`, `/access/write`, `/tool-listings/*`, `/leases/{key}` |
| `plugin-sessions`, `plugin-sessions:read` | `/plugin-sessions/seen`, `…/ended`, `…/mark`, `…/dead`, `…/own` |
| `mcp-relay` | `POST /mcp-relay/*` |
| `session-blobs:read` | `GET /session-blobs` |
| `session-blobs` | that, and `POST /session-blobs` and `…/deletes` |
| `attachments:read` | `GET /attachments/{id}/image` and `…/preview` |
| `attachments` | those, and `POST /attachments`, `…/resolve`, `…/deletes` and `…/sweeps` |
| `http-bodies:read` | `GET /http-bodies/meta` and `…/bytes` |
| `http-bodies` | those, and `POST /http-bodies` |
| `pending-tasks` | `POST /pending-tasks/sync`, `GET /pending-tasks/answers`, `POST /pending-tasks/relayed`: the tasks of the entries the assistant parks on a person (#9275, `internal/pendingtasks`). Python has no copy: without the area the agent's passes do nothing |
| `background-tasks:read` | every `GET` under `/background-tasks` |
| `background-tasks` | every route under `/background-tasks` |
| `operations:read` | `GET /operations/{id}` and `…/by-key/{key}` |
| `operations` | those, and `POST /operations` and `…/{id}/finish`, each with its `activity` row and `activity.changed` event in its transaction (`internal/activity`) |
| `workspace:read` | `GET /workspace/files`, `…/file`, `…/usage`, and `POST …/session-files` |
| `workspace:sql` | those, and `POST /workspace/file-deletes`, `…/sweeps` and `…/reconciles` |
| `workspace` † | every route of `crud_agent_workspace.py`: those, and `GET /workspace/status`, `…/file-bytes`, `POST …/file-writes`, `…/copies`, `…/blob-moves` (below), over the blob store in process |
| `activity-kinds` | `POST /activity-kinds` |
| `browser-origins` | `GET` `/browser-origins`, `…/approved`; `POST` `…/approve`, `…/revoke` |
| `bridge-tabs` | `/session-tabs`, `/tab-owners` and its `claim`, `refresh`, `release`, `release-all`; `PUT /tab-images/{name}`, `POST …/{name}/take` |
| `pairings` | `/pairings` and every route under it |
| `mcp-tokens` | `/mcp-tokens` and every route under it |
| `plugins` | `POST` `/plugins/{name}/delete`, `/plugin-oauth/grants/{plugin}/mark`, `…/forget` only: the routes that need no KEK |
| `remote-plugins` † | replaces `plugins` (name one of the two): every route of `crud_agent_plugins.py`: `/plugins` (`GET`, `POST`), `GET /plugins/{name}`, `POST` `/plugins/open-enabled`, `…/{name}/update`, `…/tool-access`, `…/reveal`, `…/delete`; `POST` `/plugin-oauth/flows` and its `…/authorize`, `…/take`; `/plugin-oauth/grants` and its `…/{plugin}/open`, `…/refreshed` (only while the lease `plugin-oauth:<plugin>` holds), `…/mark`, `…/forget`; `/plugin-oauth/stored-secrets` |
| `plugin-packages` | `/plugin-packages` and every route under it |
| `hosted-plugins:read` | `GET /hosted-plugins/{name}`. A version's zip is area `package-mirrors` |
| `package-mirrors` † | `POST /package-mirrors/{name}`, `GET /package-mirrors/{name}/{sha256}`, `GET /hosted-plugins/{name}/versions/{version}.zip`: the routes that need the blob store (below) |
| `plugin-feeds` | `GET /plugin-feeds/{feed}`; `PUT`, `DELETE` `…/packages/{name}` |
| `sessions:read` | `GET /session-starts`, `GET /sessions/{id}`, `POST /sessions/list` |
| `sessions` | those, and `POST /sessions`, `…/{id}/agent`, `…/offer`, `…/offer/cancel`, `…/owner`, `…/budget`, `…/discard` |
| `session-resources:read` | `GET /sessions/{id}/resources` |
| `session-resources` | that, and `POST /sessions/{id}/resources` |
| `session-order-costs` | `POST /sessions/{id}/order-costs`, its `…/report`, `…/attempt`, `…/settle`, and `/order-costs/sweep` |
| `publish` | `POST /publish/session-event`, `/publish/warm-evict` |
| `session-reads` | `GET /sessions/{id}/open-calls`, `…/reasoning` |
| `session-sweeps` | `POST /sessions/live` |
| `forget-rows` | `POST /sessions/{id}/forget-rows` |
| `session-edits` | `POST /sessions/{id}/edit` |
| `migrations` | `POST /migrations/ledger` |
| `auth-sessions` | `POST /auth-sessions/lookup` |
| `forget:read` | `GET /flow-blobs/{subject}/{name}` |
| `forget` | that, and `POST /payload-keys/{subject}/drop`, `/payload-key-sweeps`, `/flow-blobs/{subject}`, `/forgotten-subjects/{subject}` (a session's forks take their ranges first, opened and sealed under the KEK; with none, a fork that takes transcript entries is 409 `forks-take-ranges`) |
| `workspace-blob-refs:read` | `GET /workspace-blob-refs` |
| `workspace-blob-refs` | that, and `POST /workspace-blob-refs`, `…/release` |
| `events` | `GET /events/head`, `GET /events` |
| `flows` | `GET /flow-runs/{id}/starter`, `…/queue`, `…/steps`, `/flow-runs/waiting`, `/flow-runs/parent-hop-approvals`, `/flow-decisions`, `/flow-grants/in-force`, `POST /flow-runs/parent-hop/waiting` |
| `gate` | `POST` `/gate/open`, `…/grant`, `…/deny`, `…/resolve`, `…/decide`; `GET` `/gate/response` |
| `pending-input` | `/pending-input/*`: the open entries, responses, traces, the orphan sweep and a call's recorded approval |
| `approvals` | `/approvals/*`: the classic approvals read, made, settled once and used once (a use given back by `/approvals/release` when the action may still run, #9994) |
| `questions` | `/questions/*`: the `done` summaries read, dismissed and posted, and the attention count |
| `escalations` | `/escalations/*`: a flow run's calls passed up, denied, moved, delivered, and a run's entries |
| `audit` | `POST` `/audit/record`, `…/list`, `…/prune` |
| `order-costs` | `POST /orders/{id}/assistant-cost`: the cost entry, its `order_events` row and, after the commit, `order.changed` and `order_item.changed`. It reads `pricing_usd_rate` and `orders_currency` from `settings`, else `SCADBUDDY_PRICING_USD_RATE` and `SCADBUDDY_ORDERS_CURRENCY` from core's own environment, else `1` and `USD`, so core needs the API's values of those two |
| `unknown-trays:read` | `GET /api/v1/filament/unknown-trays` and `GET /api/v1/filament/spool-offers` (#11554) (public, caller `api`), and the print worker's `GET …/crud/print/filament/printers/{printer_id}/unknown-trays` (caller `print`) |
| `unknown-trays` | those, and `POST /api/v1/filament/unknown-trays/{id}/dismiss`, `POST …/{id}/resolve` and `POST /api/v1/filament/spool-offers/{id}/dismiss` (public). Go writes no spool here (#7143): the resolve runs Python's activity `filament_resolve_unknown_tray` on queue `library` ("The unknown-tray resolve") |
| `filament-presets` † | Public, class `api`: `GET /api/v1/filament/presets` (`?kind=`, `?source=`, `?type_id=`), `GET …/presets/system?kind=process` (Bambu Studio's process presets, `filament_preset_system_list`; the run id is random), `GET …/presets/{preset_id}` and `GET …/presets/{preset_id}/diff` (`?from_version=`, `?to_version=`); the writes `POST …/presets/{preset_id}/copy`, `PATCH …/presets/{preset_id}`, `POST …/presets/{preset_id}/restore` (#9989), `POST …/presets/{preset_id}/mirror`, `POST …/presets/from-system` `{kind, system_name, name, message?}` (a manual process preset over a Bambu Studio one, #9991, or a filament preset with `kind` `filament`, #9992; `filament_preset_from_system`), and a fork's `POST …/presets/{preset_id}/fork`, `…/pull`, `…/detach` and `…/rebase` (#9990), each a Python activity on queue `library` ("The preset writes"). `POST …/presets/bambuddy-import` stays Python's. Go writes no preset row (#7204) |
| `plate-documents` † | Public, class `api` (`internal/platedocs`, #6275): `GET /api/v1/outputs/{id}/plate-document` and `GET /api/v1/library/files/{id}/plate-document`, the plate document of an output's model or of a native library file (spec `docs/superpowers/specs/2026-11-14-web-bambu-studio-design.md` §6.1) as JSON, and `GET /api/v1/plate-meshes/{name}` (#6277), one part's mesh blob by the name the document gives (`plate_mesh-<sha256>`, a one-object 3MF, `model/3mf`, at most `MeshLimit` bytes, cached by the browser as immutable; 404 `mesh_not_found`, 422 `mesh_too_large`). The document is the blob `plate_document-v<N>-<sha256 of the 3MF>` (`DocumentKeyPrefix`; N is Python's `DOCUMENT_VERSION`) and each part's mesh the blob `plate_mesh-<sha256>`, which a read touches (`store_blobs.touched_at`) so the sweep keeps them while they are read. When one is not there, the route runs Python's activity `plate_document_make` (`library/plate_documents.py`) on queue `library` through `LibraryRun`, run id `plate-document-v<N>-<sha256>`, one attempt with a 120 s timeout, then reads the document again. Refusals, each with its `code`: 404 `output_not_found`, 409 `output_has_no_model`, 404 `library_file_not_found`, 422 `unreadable_3mf`, 503 `document_pending` (the make did not answer in time, or the output's model changed while it ran), 503 `writes_not_configured` (no `SCADBUDDY_TEMPORAL_ADDRESS`), 503 `store_not_configured` (no S3 store). The area also serves the plate edits (#6276, `internal/platedocs/edits.go`, spec §4.5), class `api` as `POST /outputs/arrange`, so a storefront credential gets 403: `POST /api/v1/plate-edits` (an `Idempotency-Key`, else 428; body `{source, ops, slug?, name?, printer_model?, order_item_id?}`) runs Python's activity `plate_edit_save` (`library/plate_edits.py`) under the output id core derives from the caller, the key and the body's bytes as sent (run id `plate-edit-<output id>`; a resend must send the same bytes, since the same JSON written another way is another save), which saves the edited document as a new output and, with `order_item_id`, gives that item a revision naming it, only when the item prints the edit's source output (else 409 `order_refused`, refusal `item_output_moved`) and the order would give it one (409 `order_refused` with the lifecycle's refusal, such as `order_cancelled` or `item_not_open`), both checked before the output is saved; 201 `{output_id, warnings}`. `POST /api/v1/plate-rules/check` (body `{source, ops, printer_model?}`) runs `plate_edit_check` and answers 200 `{warnings}`, writing nothing. Each runs one attempt with a 300 s timeout. Refusals, each with its `code`: the document read's above, 422 `invalid_input`, `slug_required`, `op_refused` and `server_owned_keys` (a body that sets `output_id` or `actor`), 404 `model_not_found` and `order_item_not_found`, 409 `order_refused` (with the order's `refusal`), 503 `document_pending` (the source's document or a mesh was gone after the make: send it again), 503 `edit_pending` (no answer in time: send it again with the same key). Python has no handler for these paths |
| `customer-merge` | Public, class `api` (`internal/customers`, #8701): `GET /api/v1/customers/{id}/duplicates`, the customers not archived that share an email contact with it, and `POST /api/v1/customers/{id}/merge` `{from_customer_id}`, which moves that customer's orders, contacts, addresses and storefront accounts to `{id}` in one transaction, writes each moved order's `order.customer_set` row, archives it with `merged_into`, and after the commit publishes `order.changed` per moved order. The package comment has the locks. A merge sent again after it ran answers `already_merged`. Python has no handler for either path, so the customer page's merge offer is shown only where core serves the area |
| `print-groups` | Public, class `api` (`internal/printgroups`, #9561): `GET /api/v1/print-groups?by=file\|family`, the print history grouped into stacks with each group's counts, `GET /api/v1/print-groups/{key}/copies`, one stack's copies, and `GET /api/v1/print-groups/{key}/slot-spools`, the spools a file's prints used by slot (#9876), all from ScadBuddy's own print records with no call to Bambuddy ("Print groups"). Python has no handler for these paths |
| `prints-list` | Public, class `api` (`internal/printgroups/prints.go`, #10002): `GET /api/v1/prints`, the flat History list as Python's `PrintPage`, from the same read as `print-groups`, with no call to Bambuddy ("Print groups"). Python's handler for the path stays; without the area the path goes on to it |
| `print-library-file` | Public, class `api` (`internal/printgroups/libraryfile.go`, #9603): `GET` and `PUT /api/v1/prints/{archive_id}/library-file`, the native library file a person linked the print to, kept as a `source_of` row of `library_file_associations` ("Print library file"). Python has no handler for the path |
| `printer-rack-usage` | Public, class `api` (`internal/rackusage`, #10307): `GET /api/v1/printers/{printer_id}/rack-usage`, what each hotend on a registry printer's rack has printed, from ScadBuddy's own stored LAN report, with no call to Bambuddy ("Printer rack usage"). Python has no handler for the path |
| `printer-refill` | Public, class `api` (`internal/printerrefill`, #9452): `GET /api/v1/printers/{printer_id}/refill`, a registry printer's AMS auto-refill groups and whether auto-refill is on, decoded from ScadBuddy's own stored LAN report as Bambu Studio decodes it, with no call to the printer or to Bambuddy; and `PUT` of the same path, `{enabled}`, which turns a LAN-linked printer's auto-refill on or off with Bambu Studio's `print_option` command through Python's `LanCommand` workflow ("Printer auto-refill groups", "The switch"). Python has no handler for the path |
| `entity-property-history` | Public, class `api` (`internal/entityhistory`, #8206): `GET /api/v1/entities/{ref}/properties/history` (`key`, `limit`) and `GET /api/v1/entity-kinds/{kind}/property-schema/history` (`limit`), an entity's property changes and a kind's property schema changes, newest first, from the tables `internal/history` writes ("Entity property history"). Python's handlers for the paths stay; without the area the paths go on to them |
| `find` | Public, class `api` (`internal/find`, #9505): `POST /api/v1/find`, the finder: codes, photos and typed text in, grouped and ranked hits that say why they matched out ("The finder"). `GET /api/v1/find/definitions` and `GET`, `PUT` and `DELETE /api/v1/find/definitions/{id}`: its definitions, which a person can edit. The devices area runs the same finder without this area. Python has no handler for the path |
| `library-search` | Public, class `api` (`internal/librarysearch`, #7336): `GET /api/v1/library/search`, the native library's files ranked by name, folder path, model and the model's tags, with typo matches by pg_trgm, filters and a cursor ("Library search"). Python has no handler for the path |
| `filament-use-costs` | Public, class `api` (`internal/usecost`, #10757): `POST /api/v1/filament/use-costs` `{uses: [{spool, grams}]}`, 1 to `UsesMax` uses, each an SB spool's number and a plain decimal of grams, priced by `internal/costing`'s use query: `{currency, minor_exponent, total, unpriced, uses: [{spool, grams, cost_per_kg, cost, source}]}`. A number no spool has is `source` `missing`. The print dialog's footer shows the slice's cost from it. Python has no handler for the path |
| `settings-catalogue` | Public, class `api` (`internal/settingscatalogue`, #6273): `GET /api/v1/print/settings-catalogue` (`q`, `section`, `scope`, `limit`), Bambu Studio's slicer settings at the pinned release, from the embedded `settings-catalogue.json` with no database read ("Settings catalogue"). Python has no handler for the path |
| `print-recordings` | Public, class `api` (`internal/printrecordings`, #7329): `GET /api/v1/prints/recordings` (`printer_id`, `link` `<kind>:<ref>`, `limit` 50 by default and 200 at most, `cursor`; `{items, next_cursor}`, newest first), `GET` and `DELETE /api/v1/prints/recordings/{recording_id}` (404 `recording_not_found`), `POST …/{recording_id}/video` (the produce, 409 `recording_open`), `GET …/{recording_id}/conditions` (#9261, `conditions.go`: the heaters at the start and end and the AMS units' readings, which core's pass `RunConditions` keeps once the recording ends; 404 `recording_not_found`), `GET …/{recording_id}/index.m3u8` and `GET /api/v1/prints/footage/{printer_id}/index.m3u8` (HLS playlists of the recorder's segments), and `GET /api/v1/prints/footage/{printer_id}` (the spans with footage). The playlists' segment URLs are signed by the recorders' activity `camera_presign` on the Temporal queue `camera` (`SCADBUDDY_TEMPORAL_TASK_QUEUE_CAMERA`), its request and answer sealed under `SCADBUDDY_CAMERA_PRESIGN_KEY` (`seal.go`), so the playlists need `SCADBUDDY_TEMPORAL_ADDRESS` and that key and answer 503 `footage_not_configured` without either. `POST …/{recording_id}/video.mp4` (#10490, `export.go`) is the video as one MP4: the recorders' activity `camera_export` on the same queue, sealed the same way, remuxes the segments into the camera bucket once per set of segments and signs a GET of it; it answers 200 `{url, expires_at, bytes, filename}`, 202 `{status: building}` while the file is made, 409 `recording_open` while the video may still grow, 404 `no_footage` and 422 `video_too_long`, and 503 without that Temporal and key; a key shorter than 32 characters stops core's start. With the same Temporal address and key, the area also runs the camera footage's retention ("Camera footage retention (#7333)"). `POST …/{recording_id}/timelapse` (#7331, `timelapse.go`; body `{again}`, optional) stores a new run id (`timelapse_run_id`) unless a run is pending or running, then starts or joins the workflow `PrintTimelapse` (`print-timelapse-<recording id>-<run id>`) on core's library-run worker and answers 202 with the recording (`timelapse_status` `pending`), or 200 with it when its timelapse is `done` and `again` is not set; 409 `recording_open`, 422 `no_layers`, 503 `timelapse_not_configured` or `timelapse_not_started`. The workflow's steps: `print_timelapse_plan`, `print_timelapse_make` (the plan rebuilt from the database and checked, then the recorders' `camera_timelapse`, sealed the same way; core keeps the file as the blob `attachment-<sha256>` and records it on the recording's row), the API's `print_timelapse_attach` on the library queue, then `print_timelapse_done`, which publishes `print.timelapse.produced`. Each step takes only the recording's id and the run's id: the plan moves only that run's `pending` timelapse of a kept recording to `running`, the make, attach and done steps read the file from the row and write nothing unless `timelapse_status` is `running` under that run, and `print_timelapse_failed` marks only that run's `pending` or `running` timelapse failed (`docs/security/trust-boundaries.md`, "Activity inputs are untrusted"). `GET /api/v1/printers/{printer_id}/camera/still` (#9925, `still.go`) is the printer's newest camera still `{name, mediaType, taken_at}` (404 `no_still`); `POST` on that path starts or joins core's activity `camera_still_keep` on the library-run worker (the recorders' `camera_still`, sealed the same way, on the printer's newest segment; core keeps the JPEG as the blob `camera_still-<sha256>` and a `camera_stills` row) and answers 200 with the still, 202 `{status: making}`, 409 `no_footage` or 503 `still_not_configured`, `still_failed`; `GET …/camera/stills/{name}` serves the JPEG of one of that printer's stills. `GET …/camera/stills/{name}/signed?expires=&signature=` (#10852, class `public`, `internal/stillurl`) serves the same JPEG with no session to a URL signed for that printer and still under a key HKDF derives from the KEK, for a push notice's image; a bad, expired or other still's signature is 403 `still_link_refused`, and no KEK is 503 `not_configured`. `GET /api/v1/tasks/{task_id}/camera-still` (#10852) is the still a task's push carries, `{printer_id, name, mediaType, taken_at, url}` with `url` its signed URL, or 404 `no_still`. Core also asks for a still when a task opens with a `camera` block (`WatchTaskStills`), and area `notify`'s `GET …/push/waiting` asks for one for each task it holds back for its still. Python has no handler for these paths (`docs/features/printer-cameras.md` "Print recordings", "Playback and rewind", "Camera stills") |
| `camera-live-mjpeg` | Public, class `api`, scriptless (`internal/cameralive`, #10736): `GET /api/v1/camera/live/{printer_id}/mjpeg`, a printer's live camera as `multipart/x-mixed-replace` JPEG frames for an `<img>`, streamed from the printer's live edge pod's MJPEG server (`tools/go/camera-mjpeg`). It reads `SCADBUDDY_CAMERA_EDGE_MJPEG_URL` (one base URL per edge pod, in the pods' order, as `SCADBUDDY_CAMERA_EDGE_WHEP_URL`) and the edge read user `SCADBUDDY_CAMERA_EDGE_READ_USER` and `_PASS`. It answers as the WHEP and LL-HLS proxy in `backend/scadbuddy/api/camera.py` does: 503 `camera-edge-unset` without them, 404 `camera-not-recorded` unless the printer is recorded (a yes kept 10 s), the edge pods in Python's rendezvous order with the next one only on a failed connect, 502 `camera-edge-unreachable` or `camera-edge-refused`, and no browser header passed to the edge. The edge's own limits come back as 429 or 503 `camera-live-busy` (`Retry-After`) and 504 `camera-live-no-frame`. A stream with no bytes from the edge for `IdleTimeout` ends. Python has no handler for the path |
| `observability` | Public, class `api` (`internal/observability`, #10737): ScadBuddy's own traces, logs and metrics, read only, from the cluster's Tempo, Loki and Prometheus API (Mimir). `GET /api/v1/observability/traces` (`service`, `name`, `status` `error`, `ok` or `unset`, `min_duration_ms`, `attribute` `key=value` repeated, `since` an RFC 3339 time or a duration such as `30m`, `until`, `limit`) answers the matching traces with their matching spans; `GET /api/v1/observability/traces/{trace_id}` one trace's spans, by start; `GET /api/v1/observability/logs` (`service`, `level`, `contains`, `trace_id`, `since`, `until`, `limit`) the matching lines, newest first; `GET /api/v1/observability/metrics` (`prefix`, `service`, `since`, `until`, `limit`) the metric names with series in the window, with each one's type, help and unit; `GET /api/v1/observability/metrics/{name}` (`service`, `since`, `until`) one metric's labels and the values seen (`SeriesSample`, `LabelValuesMax`); `GET /api/v1/observability/metrics/{name}/query` (`service`, `label` `key=value`, `key!=value`, `key=~regex` or `key!~regex` repeated, `fn` `rate`, `increase`, `delta`, `avg_over_time`, `max_over_time`, `min_over_time` or `quantile` with `quantile` 0 to 1 over a `_bucket` series, `range`, `agg` `sum`, `avg`, `max`, `min` or `count`, `by` repeated, `instant`, `step`, `since`, `until`, `limit`) its series, largest first, each with its last, min, max and average and, for a range, its points (a value that is not finite is null). A caller gives filters, never TraceQL, LogQL or PromQL: the package builds the query, and every query keeps `observability.Scope`, the services named `scadbuddy…` (a series' `job`); a trace's spans of other services, and a root span outside it, are left out (`hidden_spans`). The window, the rows, a trace's spans and a value's length are bounded (`WindowMax`, `TraceLimitMax`, `LogLimitMax`, `SpansMax`, `MaxValueRunes`). Every attribute, status message, line and label value passes `Redact` (secrets by key and by shape, `internal/credshape` among them, and email addresses), and a secret key's value (`SecretKey`) is never answered. So that a search cannot test a guess at a hidden value, an `attribute` filter on a secret key is refused, and a log line that holds `contains` only before redaction is left out. A metric's label filter is judged on each of the label's values redacted, before the cut to `MaxValueRunes` (at most `LabelScanMax` values; more is 422), and the store is asked for the raw values it passes by name, in a form body (`Reader.resolve`); the answer's `query` shows the caller's own filters. It reads `SCADBUDDY_OBSERVABILITY_TEMPO_URL`, `SCADBUDDY_OBSERVABILITY_LOKI_URL`, `SCADBUDDY_OBSERVABILITY_LOKI_TENANT`, `SCADBUDDY_OBSERVABILITY_PROMETHEUS_URL` (Mimir's ends in `/prometheus`) and `SCADBUDDY_OBSERVABILITY_PROMETHEUS_TENANT` (each tenant sent as `X-Scope-OrgID`); a store with no URL answers 503 `observability-unset`, one that does not answer 502 `observability-unreachable`, and one that refuses, or whose search route answers 404 (`noSearch`), 502 `observability-refused`, never with the store's body. Python has no handler for the paths |
| `relay-lease` | Caller `camera-relay` (`callerPackages`): `POST /api/v1/internal/crud/camera-relay/lease` `{holder, address, action}` (`internal/camerarelay`, #8717): the camera relays' one lease, table `camera_relay_leases`, `LeaseSeconds` from the database's clock. `acquire` takes it when it is free, expired or the holder's (so it also renews); the holder's acquire writes only once less than `RenewBelow` is left or its address moved, and answers from a read otherwise, as does another relay's acquire of a live lease; `release` deletes the holder's. The answer is `{held, holder, address, expires_at, expires_in}`, `expires_in` the seconds left by the database's clock. Python has no handler for it |
| `invoice-files` † | Caller `intake`: `POST /api/v1/internal/crud/intake/invoice-files/{invoice_id}/read` `{sha256}` (`internal/invoicefiles`, #8774): a presigned GET of the invoice's file for 5 minutes, `{url, size, sha256, media_type, entry}` (`test-fixtures/inventory/invoice-text-wire.json` `file_read`), over the blob store in process. The URL, size and SHA-256 are the blob row's (`blobstore.Blobs.Ref`). A blob of kind `piece`, as the API's multipart upload keeps an invoice's file, is a zip, and `entry` names the zip entry that holds the file (`PieceEntry`), which the worker reads out (#11328); a blob of the file's own bytes has no `entry`. Refusals, each code in the problem's `reason`: 404 `invoice_not_found`, 404 `invoice_file_not_found` (no file, or no blob row), 409 `file_changed` (the file is not that SHA-256), 409 `store_not_s3` (a store or a row that is not S3, or S3 settings not fully set; the detail says which). The URL is in the answer's body only; the route logs nothing. The intake worker's other routes are Python's (`api/crud_intake.py`); Python has no handler for this one |
| `invoice-file-uploads` † | Public, class `api` (`internal/invoicefiles` `uploads.go`, #9283): an invoice's file, put in the blob store by the page. `POST /api/v1/inventory/invoices/{invoice_id}/file/uploads` `{name, size, sha256, media_type}` answers `{upload_id, url, headers, expires_at}` (`blobstore.Blobs.BeginUpload`), a presigned PUT of a staging object for 15 minutes; the type is `application/pdf`, `image/jpeg`, `image/png` or `image/webp`, and the size at most `FileMax` (32 MiB) and at most the setting `media_upload_max_bytes`, which caps the API's multipart route too (`fileLimit`: its `settings` row, else `SCADBUDDY_MEDIA_UPLOAD_MAX_BYTES`, else 1 GiB, read at each begin). The upload's id names the invoice, the cleaned name (`CleanName`, `orders/attachments.py` `clean_filename`) and the person. `POST …/file/uploads/{upload_id}/commit` (`blobstore.Blobs.CommitFile`) checks the staging object's size and SHA-256, reads the type from the bytes, keeps them as the blob `attachment-<sha256>`, a one-file directory (`PublishFile`, file `file`), as the API's multipart upload keeps them, deletes the staging object, then runs `inventory.InvoiceSetFile` as a standalone activity on `SCADBUDDY_TEMPORAL_TASK_QUEUE_INVENTORY`, key `browser:<principal>:invoice-file-upload:<nonce>`, `USE_EXISTING` and `ALLOW_DUPLICATE_FAILED_ONLY`, waiting `CommitWait` (15 s). A commit sent again joins that activity, or reads its answer, and answers the `FileRef` `{name, media_type, size}` the first did. Refusals, each code in the problem's `reason`: 404 `invoice_not_found` (at begin, or the activity's), 415 `file_not_supported` (a type it does not take, or bytes that are not the type sent; nothing is recorded), 422 `file_empty`, 413 `upload_too_large`, 404 `upload_not_found` (another person's, or another invoice's), 409 `upload_not_received`, 422 `upload_mismatch`, 410 `upload_expired`, 503 `file_pending` (the activity did not answer in time; commit again), 503 `inventory_unavailable`. The activity's refusal keeps its status, `type` and `code`. Without `SCADBUDDY_TEMPORAL_ADDRESS` the routes are not served, and the page sends the file to the API's multipart route. Python has no handler for them |
| `invoice-proposals` † | Public, class `api`: `POST /api/v1/inventory/invoices/{invoice_id}/proposal` `{colours?: {"<code>": {name, rgba}}}` (`internal/invoiceproposal`, #8774): what an invoice's PDF says, as lines a draft or an amend takes, with nothing written; a confirmed invoice is read as a draft is, for the back-fill flow's amend (#9868). It reads the file's blob row (`blobstore.Blobs.Ref`) and runs the intake worker's activity `invoice_text_read` through the library run's workflow, one attempt with a 90 s timeout, on `SCADBUDDY_TEMPORAL_TASK_QUEUE_CUSTOMER_FILES`, run id `invoice-text:<sha256>`, so two proposals of one file share a run. It parses the text (`internal/invoiceparse`) and looks up each Bambu colour code once through Python's `GET /api/v1/filament/bambu-colour-codes?code=`; a colour the body gives for a code is used instead, its colours written `#RRGGBBAA` in upper case. A filament line with a colour proposes a spool type (`spooltype.go`), with `properties` `{colour_code}`, which the confirm writes on the type's item. The answer is 200 `{outcome, reason, detail, parser, supplier_name, header, lines}`: `outcome` `read`, or `unread` with a `reason` of the text read's failure (`test-fixtures/inventory/invoice-text-wire.json` `reasons`, any other type `unreadable`), `invoice_file_not_found`, `not_a_pdf`, or the parser's `no_parser`, `does_not_add_up` or `unsupported`. Each line carries `variant_id`, `refill`, `colour` and `line`, an `InvoiceLineInput` for `PUT …/lines`. Refusals, each with its `code`: 404 `invoice_not_found`, 422 `bad_input`, 503 `proposal_pending` (the read did not answer in time and may still run; a repeat joins it), 503 `proposal_not_configured` (no `SCADBUDDY_TEMPORAL_ADDRESS`), 503 `colour_table_missing`. Python has no handler for it |
| `receive-scans` † | Public, class `api`: `POST /api/v1/inventory/invoices/{invoice_id}/receive-scans` and `GET /api/v1/inventory/receive-scans/{scan_id}` (`internal/receiving`, #8778): a scan of an invoice's Bambu tags on the starter's phone ("Receive scans"). Python has no handler for them |

The `unknown-trays` public routes use `internal/auth` (see "Public routes"). Their CRUD route is caller `print`'s, so it has its own `case` in `newRouter` (areaPackages mounts on caller `agent`).

Area `workspace` † (`internal/workspace`, #8131) serves a file's bytes, sealed as Python seals
them: on a backend with a blob store, a file is the blob `workspace-<sha256 of the sealed bytes>`,
sealed under a file key of its own in segments of 1 MiB, segment i in the context
`workspace-file:<sha256>:<i>:<more|end>`; the row keeps the file key wrapped in the context
`workspace-file-key:<workspace>:<path>:<blob key>`, under the session's payload data key (made by
the write while the session stands, no audit row) or, for a principal's file, under the KEK
(`key_kek_id`; the previous KEK still opens one). On `store_backend` `local` the bytes stay in
Postgres, one `ai_session_file_bytes` row per sha256. A write is one transaction: the session's
row first when it logs events, the workspace's advisory lock, the conflict, quota and
directory checks, the row, its blob's `blob_refs` hold (and the old blob's release) and its
`workspace.file` events; on a blob store the checks also run before the upload, so a refused
write stores nothing. A fork's copy wraps every file key again first, then writes the rows
under the parent's lock while its blob rows are the ones wrapped (3 tries, then 409
`conflict`). A read streams a segment at a time and reads the row again between segments: a
file replaced meanwhile ends the stream short. The rotation's re-wrap stays Python's.
`backend/tests/fixtures/workspace-seal-vectors.json`, which `tests/test_workspace_seal_vectors.py`
writes from Python's own functions (`UPDATE_WORKSPACE_SEAL_VECTORS=1`), holds Go to Python's
bytes: Go seals each file with the same IVs to the same bytes, opens Python's, and wraps each
file key alike. Its blob store is `workspace.Store` (`Backend`, `Put`, `Get`): main.go's
`workspaceBlobs` over `internal/blobstore`'s `Backend`, `PutContent` and `Fetch` (below), which
names a refusal by Python's class (`StoreFullError`, `StageLockBusyError`) in a write's 503. Like
`package-mirrors` it needs the KEK, and serves only `store_backend` `s3` or `local`: on any
other, `GET …/workspace/status` answers `store` `refused` with the reason. A write with no
Content-Length is a 411 in `_write_body`'s words (route `OwnLength`).

The `filament-presets` routes use `internal/auth` (see "Public routes"). They have their own
`case` in `newRouter`, because they need the blob store. The area needs the KEK, and it needs
an `s3` store to read documents. It reads each document with `Blobs.OpenKey` (#8129), and it
reads the blob's size from its `store_blobs` row first, so a blob over the cap gets no GET.
The document is the zip member `file`. Its credential keys are stripped, as
`core/credentials.py` strips them. A document that is not read leaves the detail's
`document` null and names why in `document_error`; the diff answers that code as a problem.
Each of the detail's `versions` carries `commit`, its commit in the presets' git repository
`data/filament-presets` (null until Python has committed it), and `message`, the version's stored
commit message, null when its commit uses the default one (`preset_history.default_message`),
both read from the version's row (#9989).

## The preset writes

The writes of `filament-presets` (plan
`docs/superpowers/plans/2026-11-26-filament-presets-view.md`, rulings R7, R11, R12, P21 and
P22) run Python's activities `filament_preset_copy`, `filament_preset_edit`,
`filament_preset_restore` (#9989), `filament_preset_mirror_again` and `filament_preset_delete` (#10123)
(`filament/preset_writes.py`), and a fork's `filament_preset_fork`, `filament_preset_pull`,
`filament_preset_detach` and `filament_preset_rebase` (#9990, plan
`docs/superpowers/plans/2026-12-06-preset-forks-and-pulls.md`;
`filament/preset_fork_writes.py`), on the queue `library`, which the API process serves. Go
writes no row. Fork, pull, detach and re-base are keyed writes as a copy is: what this section
says of copy, edit and restore holds for them too.

- Each write is one run of core's workflow `LibraryRun` (`internal/libraryrun`, #8489; it was
  `FilamentPresetWrite` until then), on the queue
  `SCADBUDDY_TEMPORAL_TASK_QUEUE_FILAMENT_PRESETS`. Core's own worker runs it. Its one step is
  the activity, with one JSON object as its argument, and one attempt. The mirror bound is
  30 s for copy, edit and restore and 60 s for a send again. The activity's start-to-close is
  that bound plus 30 s: 60 s for copy, edit and restore, 90 s for a send again. Its schedule-to-start is
  the route's wait, the start-to-close plus 10 s (plan ruling P23). The route waits for the
  result for that same time, then answers 503 `preset_write_pending`. The run's execution
  timeout is that time too (P26): the schedule-to-start starts only when core's worker runs
  the workflow task, so a run whose workflow task no core worker took in time closes as the
  route answers, and Temporal gives a closed run's activity task to no worker. So a write
  does not start later than a moment after the route answered (the timeout counts from
  the moment Temporal records the start). An activity that started in time can still end
  after that: its write stands, and a copy, an edit or a restore keeps its reply in the ledger.
- The run's id is `filament-preset-<op>-` (`<op>` one of `copy`, `edit`, `restore`, `fork`,
  `pull`, `detach` and `rebase`) and the SHA-256 of the
  actor, the key, the preset id and the JSON body that Go sends the activity, joined by
  `\x1f`, so one key with another body runs apart; a send again's is
  `filament-preset-mirror-<preset_id>`. The start uses the conflict policy `USE_EXISTING`, so
  a send while a run of the id is open joins it. Its reuse policy is `ALLOW_DUPLICATE`: a send
  after the run closed starts a new run, and the activity answers the reply that the
  idempotency ledger keeps (`crud/idempotency.py` `idempotent_write`), or refuses the key with
  another body (`idempotency_key_reused`).
- Copy, edit and restore need an `Idempotency-Key` (1 to 200 characters): without one the
  answer is 428 with the type `https://scadbuddy.dev/problems/crud/idempotency-key-required`,
  and nothing starts. Go checks the body before the start as the activity's models do (R7): a
  refused key is 422 `key_refused` with the extension `key`, any other fault 422
  `invalid_input`. The activity checks it again. An edit that sets or unsets `name` or the
  fork header `_scadbuddy` is `key_refused`, and so is one of the bare `process_overrides` or
  of a `process_overrides.<key>` whose `<key>` is outside `[A-Za-z0-9_]{1,110}` or a credential
  key (#9992, `processKeyAllowed`); the activity also refuses a host-side `<key>`.
- A restore's body is `{version, expected_version, message?}`, each version a JSON integer
  above 0. The fork writes' bodies (`forkwrites.go`), each version or id a JSON integer above 0:
  - fork `{name, message?}`: the activity gets `{preset_id, name, message?, actor,
    idempotency_key}`, `preset_id` the base.
  - pull `{expected_version, base_version, take_base?, message?}`: `take_base` is a list of
    keys, each as an edit's key, at most `maxEditKeys` (`MAX_EDIT_KEYS`), none named twice; a
    missing, null or empty `take_base` is left out of the activity's input.
  - detach `{expected_version, message?}`.
  - rebase `{base_id, expected_version, message?}`.

  Each of pull, detach and rebase gets the preset id, then its body's fields in that order,
  then `actor` and `idempotency_key`.
- Copy, edit, restore and the fork writes take an optional `message` (`writes.go` `withMessage`, as
  `preset_writes.py` `CommitMessage` checks it): a string of 1 to 2000 characters, with no NUL, whose first
  line, up to the first `\n` and less one `\r`, is not blank as Python's `str.strip` sees it
  (`pythonSpace`) and is at most 200 characters. Characters are code points. A missing or
  null message is left out of the activity's input.
- An activity failure's `type` is the problem's `code`, with its status (409 for
  `not_manual`, `version_moved`, `document_missing`, `mirror_off`, `not_configured`,
  `instance_changed`, `not_mirrored`, `not_a_fork`, `base_moved`, `cycle`, `depth_exceeded`
  and `same_base`; 404 `preset_not_found`, `version_not_found` and `base_not_found`; 422
  `key_refused`, `key_inherited`, `not_a_conflict`, `invalid_input` and
  `idempotency_key_reused`). `version_moved` carries `current_version`, `base_moved`
  `current_base_version`, and `key_refused`, `key_inherited` and `not_a_conflict` the `key`.
  A timeout, or a start that Temporal refuses, is 503 `preset_write_pending`. Any other type
  is a 500 with no message.
- Copy and fork answer 201 and the new preset's detail; edit, restore, pull, detach and
  rebase answer `{changed, preset}`;
  a send again answers `{outcome, preset}`, `preset` the row as the list gives it, a behind
  fork's `changes`, `conflicts` and `changes_error` included. Each is read after the
  activity's answer, and the detail carries each version's `commit` as its row holds it (null
  while git has not taken it).
- Without `SCADBUDDY_TEMPORAL_ADDRESS` core still starts with the area, the reads serve, no
  worker runs, and each write answers 503 `writes_not_configured`.
- The `library` worker is versioned (deployment `scadbuddy-library`). Core's workflow is not,
  so its activity task carries no version. Temporal gives it to the queue's current version: the
  API build that made itself current at its start (`main._make_library_current`). Measured on
  prod on 2026-11-28 (#8428): one copy and one send again, with core and the API on build
  `758cdcdbe`. The history's `ACTIVITY_TASK_STARTED` events name worker build id `758cdcdbe…`
  for both activities (read through the Temporal UI's `/history` API).

## The unknown-tray resolve

`POST /api/v1/filament/unknown-trays/{id}/resolve` (#8489; plan
`docs/superpowers/plans/2026-11-23-unknown-spool-flow.md` Task 3B, rulings G5, G6, U1 to U4)
runs Python's activity `filament_resolve_unknown_tray` (`filament/unknown_resolve.py`) on the
queue `library`. Go writes no spool: the activity links the spool, books its first weight and
deletes the tray's row in one transaction.

- It is one run of `LibraryRun` on core's own worker, as a preset write is. The activity's
  start-to-close is 30 s, with one attempt. The route waits that plus 10 s, then answers 503
  `resolve_pending`. A timeout of the activity, or a start that Temporal refuses, is
  `resolve_pending` too.
- Go checks the body before the start: `{spool_id?: uuid, code?: string, reading_g?: number,
  net_weight_g?: number, seen_at: string}`. Exactly one of `spool_id` and `code`, exactly one of
  `reading_g` (the scale's reading of the whole spool, #8760) and `net_weight_g` (the filament
  left), above 0 and at most 100000, `seen_at` an RFC 3339 time with a zone, and no other field. Anything else is
  422 `invalid_input`, and nothing starts. A path id that is no UUID is 409 `tray_changed`.
  The activity gets `{tray_id, spool_id, code, net_weight_g, reading_g, seen_at, actor}` (the
  weight not sent is null). It takes the spool's effective empty weight off `reading_g`; a spool
  with none is 422 `no_empty_weight`, and a reading under it 422 `reading_below_empty`. `seen_at` as
  sent and `actor` from the caller (as a preset write's).
- The run's id is `unknown-tray-resolve-` and the SHA-256 of the actor, the tray id and that
  input. `USE_EXISTING` and `ALLOW_DUPLICATE`, so two equal sends join one run, and another
  body runs apart: the activity's `seen_at` check and the tray's lock then refuse the second
  with `tray_changed`.
- An activity failure's `type` is the problem's `code`: 409 `tray_changed`, `spool_archived`,
  `no_ams_kind` and `tag_clash` (its detail is the activity's message); 404 `code_unknown` and
  `spool_missing`; 422 `no_empty_weight` and `reading_below_empty`. Any other type is a 500
  with no message.
- Roll out the API before core, or with it. The API's `filament_resolve_unknown_tray` activity
  takes `reading_g` since #8760. An older activity refuses core's body with `net_weight_g: null`
  (a 500 with no message).
- It answers 200 `{id, number, code, location_id, configure}`: the spool the tray holds now
  (G6), and what the slot's configure came to (#11774). After the link is committed, the
  activity sends the slot the spool's preset, material, colour, temperatures and K value over
  ScadBuddy's LAN link (`printers/tray_configure.py`). `configure` is that module's
  `TrayConfigure`, passed on as the activity gave it; an `outcome` of `skipped` has a `code`
  and a `detail`, and the link stands.
- Without `SCADBUDDY_TEMPORAL_ADDRESS` the list and dismiss serve, and a resolve answers 503
  `writes_not_configured`. Area `unknown-trays:read` does not serve the resolve.

Core runs the one `LibraryRun` worker when `SCADBUDDY_TEMPORAL_ADDRESS` is set and
`SCADBUDDY_CORE_AREAS` names `filament-presets` or `unknown-trays`. Its queue is still
`SCADBUDDY_TEMPORAL_TASK_QUEUE_FILAMENT_PRESETS` (default `filament-presets`).

## A batch print's Queue all

`internal/printbatch` is the workflow `PrintBatch` (#9479), on the `LibraryRun` worker. Core
serves no route for it: the API's `POST /api/v1/print/batches/{id}/queue` starts it as
`print-batch-<batch id>`, on the API's `SCADBUDDY_TEMPORAL_TASK_QUEUE_FILAMENT_PRESETS`, and
a start while a run of that id is open joins the run. Its input names the batch and the
Python queue of its activities. It runs `print_batch_plan`, then `print_batch_queue_file`
for each position the plan gives, in order (`FileAttempts` tries each; a file that fails
each time is left as its last try recorded it, and the next file goes on), then
`print_batch_finish`. Each is a Python activity, as the batch, the run record and a library
run's start are the API's. So a batch's Queue all waits, unsent, until a core that has the
worker runs.

## The price book subscriber

`internal/pricebook` (#9301, design
`docs/superpowers/specs/2026-12-01-costing-plumbing-design.md` §4) runs where that worker
runs. It reads the event log from its cursor, the `event_subscribers` row `price_book`.
When a batch holds a `spool.changed`, `spool_type.changed` or `price_settings.changed`
event (a trigger on `settings` publishes the last for a write of a price setting, in the
writer's transaction, #9433), or a `settings.changed` of section `connection` (or of no
section), it runs Python's activity `price_book_import`
as one `LibraryRun`, with the id `price-book-import:<the batch's last seq>`, and moves its
cursor only after the import succeeded. A failed import is logged once per batch and runs
again after a wait that doubles with each failure in a row, up to `pricebook.MaxBackoff`.
A session advisory lock (`pricebook.LockKey`) lets one replica apply at a time; the import
runs with no transaction open (#9433).

- `price_book_auto_update` off moves the cursor and runs nothing. With no settings row,
  `SCADBUDDY_PRICE_BOOK_AUTO_UPDATE` decides (a bool, spelled as pydantic reads one), else
  the import is on.
- `inventory.Cost` (`internal/costing`) prices each group. With no `price_book_spool_cost`
  row, `SCADBUDDY_PRICE_BOOK_SPOOL_COST` (`average` or `newest`) decides, else `average`.
  A query with `grams` (a plain decimal) is a use: it names one spool and no `keep`, an
  archived spool counts, and its answer's `cost` is those grams at its `cost_per_kg`, 4
  places, half to even. The order costs read prices the spools that printed an attempt
  this way (`backend/scadbuddy/orders/costs.py`, "Prints").
- `SCADBUDDY_FILAMENT_DEFAULT_COST_PER_KG` takes a plain decimal of 0 or more.
- A bad value in any of these variables refuses core's start.

## The event rules

`internal/eventrules` (#11553, design
`docs/superpowers/specs/2026-12-24-event-matching-design.md`) matches events that happen within
minutes of each other. It runs with the area `unknown-trays` and `SCADBUDDY_TEMPORAL_ADDRESS`.

- **The subscriber** (`subscriber.go`) reads the event log from its cursor, the
  `event_subscribers` row `event_rules`, as the price book's does. For each rule it signals the
  workflow `event-window-<rule>` with the events of the batch that the rule wants
  (Signal-With-Start), and then moves the cursor. A failed signal leaves the cursor and is sent
  again after a wait that doubles, up to `eventrules.MaxBackoff`.
- **The workflow** `event_rules.window` (`workflow.go`) keeps the events of the rule's window,
  drops one it had by its `seq`, and runs the activity `event_rules.match` after each signal. It
  ends when no event came for a window's length, after one more look when the last one failed.
- **The activity** saves the rule's new matches in `event_offers`, writes which offers stand, and
  publishes `needs_you.changed` of the rule's source when those changed. An offer that ends with no
  event of the rule (it is older than `Keep`) publishes nothing: the list leaves it out, and an open
  page drops it at its fallback read (`frontend/src/lib/followedRead.ts`). Without Temporal nothing
  new is matched.
- **A new rule** is an `eventrules.Rule` in `main.go`'s `rules`, a package that gives it, and a
  route that lists its offers (`Offers.List`, `Offers.Dismiss`).
- Metrics: `scadbuddy.event_rules.offers` and `scadbuddy.event_rules.dismissed`, by `rule` and
  `kind`.

**The spool swap** (`internal/spooloffers`, #11554) is the rule `spool_swap`, source
`spool_offers`. It offers a spool that came out of an AMS slot for a dry box that a spool just
left for a slot (kind `box`), or as an unknown spool that just appeared in a slot (kind `slot`).

| Route | Answer |
|---|---|
| `GET /api/v1/filament/spool-offers` | `{offers}`. An offer is `{id, kind, spool: {id, code}, came_from: {printer_name, slot}, came_out_at, box, tray}`. `box` is `{id, name, code, left_by: {id, code}}` for the kind `box`, else null; `tray` is `{id, printer_name, slot}` for the kind `slot`, else null, its `id` that of the unknown tray |
| `POST /api/v1/filament/spool-offers/{id}/dismiss` | 204, or 404 `offer_gone`. It covers every offer of that kind for the same unload |

Both write nothing but the offers. A person takes one in the dry box window or the unknown spool
window.

Area `fleet` (`internal/fleet`) is caller `fleet`'s (scope `crud.fleet`), under
`/api/v1/internal/crud/fleet`: `POST /agents/{session_id}/touch`, `GET /agents`, `PUT` and
`DELETE /channels/{name}/members/{session_id}` (`{name}` is a plain name, or `~` and the
unpadded base64url of any name; a GitHub reference must take that form, because its `/` and `#` would need escapes, and the router
leaves a path with an escape in it to Python; a bad `~` segment is a 422), `GET
/agents/{session_id}/channels`, `POST /messages`, `GET /agents/{session_id}/inbox`, `PUT /agents/{session_id}/cursor`, and a person's read of
fleet chat (#9465, `internal/fleet/chat.go`), which reads as no agent: `GET /channels` (each channel's members' handles and its newest
message's `last_seq` and `last_sent_at`, null with none; the newest first) and `GET /channels/{name}/messages` (the newest first, below
`before` when given, paged as the inbox: `limit` and the 4 MiB text cap; an unknown channel is a 404 `unknown-channel`). A send publishes
`fleet.message` after its commit. An inbox page holds up to `limit` messages (50 by
default, at most 200) and at most 4 MiB of message text: it stops before the message that
would pass 4 MiB, always holds at least one, and then says `more`; the cursor moves only past
the messages returned. A text over 5 MiB, measured decoded, is a 422 whose detail names the limit
(reason `text-too-long`); the body cap leaves room for every byte of a text at the limit as a
6-byte JSON escape (`\u0001`), so such a text is never a 413. A cursor `PUT` only moves it back: a `seq` past the cursor is a 422
(reason `seq-ahead`). A channel's name follows fleetchat's rule (#8149,
`tools/go/fleetchat/README.md`), as does the `fleet_channels` CHECK; a join that would make a channel with a name valid
only under the rule before it is a 422 (reason `legacy-channel-name`). A bad `{name}` is a 422
whose message names the reference and DNS rules, word for word fleetchat's `ErrBadChannel`.
The join checks an old-style name in its own transaction, so fleetchat's `Service.Join` lists
no channels: sbfleet maps the 422 `legacy-channel-name` to `fleetchat.ErrBadChannel`. A `POST /messages` whose `agent` is all hex digits but no handle is a 422
(the handle's check), not a 404. Its `GET /changes` is
area `changes` (below).

The area also serves caller `fleet` a person's continue (#8693; design
`docs/superpowers/specs/2026-11-26-fleet-session-registry-and-rotator-design.md` §6.8), which the
fleet chat server's `POST /api/continue` calls: `POST /continue` with exactly one of
`{"all": true}`, `{"machine_id"}` or `{"session_id"}`, an optional `seen_since` (a date and
time: only the sessions whose registry row was last seen at or after it count and are told),
and no other field (422; so no text and no sender). A signed-in person's `POST
/api/v1/fleet/continue` (class person, `ContinuePublic`; the Fleet page sends it) takes the same
body and an optional `text` (1 to `ContinueTextMax` characters, not all space). Each continue is
recorded as an `ai_operations` row of kind `fleet_continue` (principal: the person, or
`service:fleet` for the fleet chat server's), with the target, `seen_since`, the count and either
the default text with `default_text: true` or `own_text: true` in `request`. A person's own text
is not kept there, as the audit row does not keep it: the record has no expiry, and the text
stays in the told messages. The workflow finishes it with `{"told"}` or an error, and Activity
shows it as `agent.fleet_continue` (labelled by its `ai_activity_kinds` row). A record still
`running` after the run's timeout (the run timed out, was terminated, its failure activity failed,
or a build that predates records ran it) is finished failed by each continue and by the fleet's
text-expiry Schedule (`CloseStaleContinues`); a run that finishes it later replaces that failure. A refusal (too soon) records nothing. The route starts the target's Temporal workflow `FleetContinue`, id
`fleet-continue-<target>` (`all`, `machine:<id>` or `session:<uuid>`), on the fleet worker's
queue, and answers at once `{workflow_id, sessions}`: the id and how many sessions the target
has with a live registry row and a fleet agent (#9633; `internal/fleet/continue_target.go`).
The workflow's activity `fleet.continue_target` tells each of them the person's `text`, or
`PersonContinueText` ("The Claude login may have changed. Continue the task you were doing.")
when there is none, as a DM from `rotator`, in one statement under the send lock (`tellAllFromRotator`, shared
with the machine's continue), and announces them in one transaction, one `fleet.message` event
per chunk of recipients (`announceAll`). Each message keeps the run's id in
`fleet_messages.continue_run`, so a retried activity tells no one twice. An unknown machine is
a 404 `unknown-machine`, a session with no registry row a 404 `unknown-session`; a session
that is not live is told nothing. Each target is continued at most once a minute: a workflow
that told a session sleeps until a minute after its start, and a start while it runs (the id
conflict policy is FAIL) is a 429 `continue-too-soon` that tells no one, with `retry_at` (the
run's start plus a minute, or the time of the answer when that is later: a run held open past
its minute, or one that closed again before core's second read) and `Retry-After`. When that run closed before core read its start,
or the read failed, core tries the start once more before it answers. A continue that told no session ends at once,
so it holds the target for no time. Without Temporal the route answers 503
`continue-unavailable`. Each continue writes the `ai_audit` row `fleet.continue-person`
naming the target and the count told. Its principal is the one in the `ai_operations` row: a
person's continue is `principal_kind` `person` with the person's principal and
`auth.PersonLabel`, as the other person routes write; the fleet chat server's is `service`
`fleet`, labelled `fleet chat server`. Core neither reads nor writes `fleet_continue_limits`.
The machine's fleet token gets none of it (the route takes no token).

## The event stream (#7768)

`internal/bus` publishes on the event bus and reads it. One `LISTEN` connection per process,
outside the request pool, hears `scadbuddy_events` and the agent's five channels
(`scadbuddy_input`, `_pending`, `_mcp`, `_warm_evict`, `_settings`) and hands each NOTIFY to
every subscriber's bounded queue. It never waits on a subscriber. When the connection comes
back after a drop, every subscriber gets a gap. Two areas read it; each is off until
`SCADBUDDY_CORE_AREAS` names it:

| Area | What |
|---|---|
| `changes` | `GET /api/v1/internal/crud/<caller>/changes` for the callers `agent`, `fleet`, `camera` and `camera-relay`, as `agent_changes/hub.py` serves them: the same frames (`change`, `ready`, `reconnected`, the keepalive every 15 s), the `Last-Event-ID` replay (at most 1000 events, else `resync`), the gap's replay, and the filters (`fleet.*` kinds only to `fleet`; `printer.changed` and `camera.reconnect` only to the camera callers; the other channels only to `agent`). At most 4 streams per credential and peer address (the TCP peer, never `X-Forwarded-For`, as uvicorn `--no-proxy-headers` gives it to Python) and 64 in all (429); `fleet` and the two camera callers have budgets of their own, 8 each |
| `ws` | `WS /api/v1/ws`, the browser's realtime socket, as `api/realtime.py` serves it, and `WS /api/v1/devices/ws`, the same socket for a paired device's token only (see the devices area): the topic protocol (`subscribe`, `unsubscribe`, `check`; `subscribed` with `last`, `changed`, `event`, `resync`, `ping` every 25 s, `error`), the origin check, `SCADBUDDY_AUTH_MODE=enforce`'s refusal before the handshake, a revoked session's close (4401), a front-door caller's close (4401) at its JWT's `exp` and when its header no longer verifies as the same person after a `settings.changed` or a resync (#9444, `frontDoorLive`, in every mode), and the socket cap. The person's path's handshake goes through `internal/auth`'s gate as an `api` route (the device path never does) (the caller from a session cookie, an `sbpat_` access token, an `sbsvc_` credential or Pomerium's signed identity, #9444), so `observe` counts a socket that `enforce` would refuse in the gate's `scadbuddy.auth.would_refuse`, as `auth/check.py` counts it |

`ws` reads `SCADBUDDY_PUBLIC_URL` (the setting `public_url`'s stored value comes first, read
at each handshake), `SCADBUDDY_ALLOWED_ORIGINS` and `SCADBUDDY_REALTIME_SOCKETS` (default 256;
the stored setting comes first, read at each handshake), as the API does. A refused handshake is a
403 with no body, as uvicorn answers a socket closed before it was accepted.

The connection listens whatever the areas, for the realtime cursor (#9683, `api/realtime.py`
"The cursor"): each answer of a CRUD route that core serves (`crud.Router.Cursor`) carries
`X-ScadBuddy-Last-Event`, the id of the last bus event the hub had heard when the request
arrived (`bus.Hub.Live`). An answer forwarded to Python carries Python's own cursor, or none.
Core sends no cursor before it hears an event, and none after the connection comes back until
it hears a fresh one. Python's `EventCursor` keeps its cursor across a reconnect; core's rule is
the stricter one. Core has nothing like Python's `settle`: on 2026-12-03 (#9683, `grep -rn
"Subscribe(bus.Options"`) the hub's subscribers were the `changes` and `ws` streams alone, so
no CRUD route read in-process state that follows events. A route that comes to read such
state must not carry the cursor while that state lags. The same holds for the socket's
`subscribed` `last` (`bus.Hub.Live`), which Python withholds while it settles (`live_since`):
core reads its settings at each request (`internal/auth` `FrontDoor`) and applies none from an
event. `internal/bus` `TestTheCursorIsTheIDPythonHeard` checks that the cursor is
the id Python's change frame carries for each logged event in the shared vectors.

Python's frames and core's are the same bytes: `backend/tests/fixtures/event-stream-vectors.json`
holds each payload's change frame live and in replay, which callers keep it, its topics and its
socket frame, the typed kinds' fields, and the topic rules. The backend's
`tests/test_event_stream_vectors.py` writes it from Python's own code
(`UPDATE_EVENT_STREAM_VECTORS=1`) and checks it; `internal/bus`, `internal/changes` and
`internal/realtime` check core against it. A replay writes a typed event as pydantic's
`model_dump_json` does (`internal/bus/kinds.go` holds each kind's fields) and an opaque one as
`json.dumps` does, both from the log's `jsonb`.

The streams keep Python's fixed filter for each caller and take an event's topics from its
kind, as Python does, so their bytes stay Python's while Python's copies serve (#7868). Filters
a caller asks for, on kind or on topics carried in the envelope (#7768), wait for that (#8207).
A failed read of the event log during a replay ends a change stream, as in Python: the client
reconnects with its `Last-Event-ID` and keeps its place.

The same area serves the session registry (`internal/fleet/registry.go`, #7985). Caller
`fleet` reads `GET /sessions` (`?limit=`, as the inbox: the most recently seen session
first, by its newest host, and `more`; with `?live=true`, only the live hosts, so `limit`
counts the sessions with a live host and the order and `last_seen` come from those hosts,
#8926) and `GET /sessions/{session_id}` (404 reason
`unknown-session`). One session id can run on several machines at once, so each session is
its `session_id`, `handle`, `last_seen` (the newest host's) and `hosts`, one per machine,
the most recently seen first: each host with its machine and its credential's `id`,
`name`, `kind` and `last4` only, joined from `ai_credentials`, never a secret column. Caller `fleet-rotator` (scope `crud.fleet-rotator`),
under `/api/v1/internal/crud/fleet-rotator`, writes `PUT /machines/{id}` (the id is 64
lower-case hex: a SHA-256, never the raw machine id; an optional `address`, the machine's on its own
network, is for its remote desktop, and left out the last one stays) and `PUT
/machines/{machine_id}/sessions/{session_id}` (the session's row on that machine, keyed by
both ids; the whole row: an optional field left out is cleared). A session `PUT` makes the
session's fleet agent as `touch` does (409 `handle-taken`), needs its machine (404
`unknown-machine`), links a new row to the newest row of the same machine, pid and
`proc_start` (`previous_session_id`, the session before a `/clear`), and answers that one
row only, never another machine's. Every field is checked: lengths,
absolute paths, no control characters, a full `git_head`. `git_remote` is an `http(s)://`,
`ssh://` or `git://` URL with no query and no fragment, or the scp-like `user@host:path`
(user `[A-Za-z0-9._-]+`). Only an `ssh://` URL may name a user, with no password; anything
else (a token in the user part, a local path, `file://`, `ext::`) is a 422.

A session's summary (#8613, `internal/fleet/summary.go`) is one text per session id,
`fleet_session_owners.summary` and `summary_updated_at`: one or two sentences of what the
session works on. Every session read above carries both (null when there is none). Caller
`fleet` writes it for the session that calls `fleet_set_summary`, `PUT
/sessions/{session_id}/summary` with `{text}`; a person signed in themselves (class
`person`, in any `SCADBUDDY_AUTH_MODE`; a token or a service is 403 `not_a_person`) edits a
session they own (`fleet_session_owners.principal`) with `PUT
/api/v1/fleet/sessions/{session_id}/summary`. Both trim the text, take an empty one as a
clear, and refuse a control character other than a newline or more than 500 characters
(422). A session the registry has no row for, or another person's, is 404
`unknown-session`. Each write is an `ai_audit` row `fleet.summary` that names its length,
never its text. No `fleet-rotator` route writes it, so fleetd never sets one.

The two `fleet-rotator` `PUT`s take only a person's access token of scope `fleet` (#8041), which
`fleetd` sends; `POST /virtual-messages` does not, so a machine's token never posts its own text
as a virtual sender such as `rotator` or `github`. Its one path to a `rotator` message is
`POST /rotations/{id}/continue` (area `fleet-logins`, #7990): core's fixed text, only to its own
rotation's sessions on that machine. `crud.Router.AddForToken` mounts
them, and `auth.Resolver.Token`, the shared `sbpat_` lookup, reads it. A handler finds the token
with `auth.CallerOf`; `crud.ServiceOf` is nil then. A `fleet-rotator`
service credential is the in-cluster GitHub secret worker's (#8194), exchanged for its
ServiceAccount: it names no machine, and writes none (403 `no-machine`). The bootstrap proof per
machine, the file `fleet-rotator.<machine>` (#8003), is retired (#8367): the API issues nothing for
one, and `auth.Resolver` refuses a `fleet-rotator` credential whose `proof` is `bootstrap`. One live token is one machine: the first
`PUT /machines/{id}` records the token's id in `fleet_machines.token_id`, and while that token
lives, a machine `PUT` from another token of the same person is 403 `machine-token-live`, and from
another person's token 403 `machine-of-another-person`; a session `PUT` of a machine the caller's
token does not own is 403 `machine-of-another-proof` (a reason older than the tokens). A row moves
to a new token only when its token is dead, on a `PUT /machines/{id}` that locks the row (`FOR
UPDATE`) while it decides: to a new `fleet` token of the same person
(`personal_access_tokens.principal`) once the old token is revoked or expired. A token of another
person never takes a machine. A row deleted while a `PUT` writes it is inserted again once; a second miss is
409 `machine-changed`. When the old token's row is gone, its person is unknown and every token is refused
(403 `machine-of-unknown-owner`, whose detail names the route): a person forgets the machine, and
fleetd registers it again. A
session `PUT` takes only the row's current owner, so fleetd's machine `PUT` moves the row
first. A revoked, expired or unknown `sbpat_` token on these routes is 401 `no_credential`, so
a person stops a machine's writes by revoking its token in Settings, with no restart; a new
token of that person then takes the machine over.
A `read` or `write` token there is 403 `out_of_scope`. A `fleet` token is 403 `out_of_scope` on
every other route, in every `SCADBUDDY_AUTH_MODE`: every other CRUD route, and every public route
behind `internal/auth`'s gate (`auth.WouldRefuse`, `Gate.Wrap`), as Python's `auth/check.py`
`auth_check` refuses it on every route Python serves (#8179). On a WebSocket handshake that
refusal is a 403 with no body and no upgrade, what Starlette sends when Python closes the socket
(1008) before it accepts it (`fleet_token_test.go`). A `read` or `write` token on
another caller's CRUD route stays 401, as Python's guard answers it.

Area `fleet-logins` † (`internal/secrets/fleet_logins.go`, #7984; spec
`docs/superpowers/specs/2026-11-26-fleet-session-registry-and-rotator-design.md` §6.2) is the
login rotator's secret path. It needs the KEK, and the machine routes read area `fleet`'s
`fleet_machines`, so name both. Caller `fleet-rotator` (and a `fleet` token, through
`AddForToken`, as the registry `PUT`s) gets these routes under
`/api/v1/internal/crud/fleet-rotator`. Each names a `machine_id` that the caller's token
must own (`fleet.OwnMachine`: 404 `unknown-machine`, 403 `machine-of-another-proof`), so a
machine leases, writes back, records and rotates only for its own machines:

- `POST /leases` `{machine_id, config_dir, replacing?: {credential_id, lease_epoch?}, holds_sha256?, holding_only?, chosen?}`: the login
  a config dir uses. A lease is optional (owner, 2026-11-28: "login is shared across machines. we
  try to lease, but we fall back to a working one. a lease should be optional"). A config dir
  holds one lease or one shared use: asked again, the route answers it with the row's current
  login, and reveals no other. A rotation names what it replaces (`replacing`: a lease with its
  `lease_epoch`, a shared use with none; else 409 `lease-stale`); while that one is still held
  (§6.6 step 5 releases it last) the dir holds its successor too, and asked again the route
  answers that successor. Otherwise, among the `claude_login` rows whose scope is `fleet` or
  `both` and that are usable (not disabled, not cooling down, with no login of the same account
  and organization cooling down, sealed under the current KEK), by priority:
  1. A free one (no live lease, and no live shared use) is leased to the dir (`FOR UPDATE SKIP
     LOCKED`). It sets `leased_to`, `leased_at`, `lease_dir`, `lease_expires_at` (now + 24 hours)
     and `lease_epoch + 1`, and answers `{mode: "lease", lease: {credential, lease_epoch, login},
     shared: null, recovers_at: null, withheld: false}`.
  2. Else the dir shares a usable one, with no lease (`FOR SHARE`): one no machine leases first
     (a shared use cannot write back to a leased row), then by priority, then the one fewest
     other dirs hold. It may be one its own machine leases in another dir: a lease is optional,
     so a machine with more config dirs than free logins still gets a login for each. That is a
     `fleet_login_uses` row (machine, dir, credential, since, last_seen), and the answer `{mode:
     "shared", lease: null, shared: {credential, epoch, login}, recovers_at: null, withheld: false}`.
     `epoch` is the row's, which events name.
  3. Else `{mode: null, lease: null, shared: null, recovers_at, withheld: false}`, the soonest
     time one is usable again (null when none recovers on its own). It takes nothing.

  So a machine may lease a row in one dir and share it in another (#8611). `POST /events`
  names the dir to tell them apart.

  `login` is the `claudeAiOauth` object, the only secret these routes answer. A row that does not
  open is 409 `credential-sealed`. An advisory lock per (machine, dir) gives one dir one answer at
  a time. A machine fetches the stored login again by asking again with `holding_only: true`:
  fleetd does that after an `authentication_failed`, since another machine's refresh may have
  rotated the refresh token. `holding_only` answers only what the dir holds and takes nothing
  new: a dir that holds nothing is 409 `holds-nothing` (#8751). It takes no `replacing` and no
  `holds_sha256`; a body without it, or with `false`, may take a new login as above.

  A held row that is disabled or cooling down (itself, or a login of its account and
  organization) is answered withheld:
  `withheld: true`, no login (`login: null`), and its `recovers_at` (null when disabled), as the
  pick would reveal no such row: an adoption can take a cooling row, and asking again after it
  reveals nothing until the row is usable (#8611). A withheld answer takes nothing new (#8751):
  it names a holding the dir already had (on a request for a new login, one from an earlier
  answer the caller never got, which fleetd then releases), or the one an adoption took.

  With `holds_sha256` (an adoption: the dir already holds a login, which fleetd keeps), the
  caller sends the SHA-256, in hex, of the refresh token the dir holds, never the token. Core
  opens each fleet login that is not disabled and takes the one whose stored refresh token has
  that hash, cooling down or not: a lease when it is free, else a shared use. The answer has no
  login (`login: null`): an adoption never reveals. An adoption of a row that is cooling down
  (or a held one that is disabled) is marked `withheld: true` with its `recovers_at` (#8751); it
  still takes the row, since the dir uses that login already and its refreshes must be written
  back. A hash no stored login has is 409 `not-held`. The audit is `fleet.adopt`. It takes no
  `replacing`.
- `PUT /leases/{credential}` `{machine_id, lease_epoch | config_dir, previous_sha256?, login}`: the write-back. It
  seals the login over the row (the AAD of every credential row). It never sets or changes the
  row's account: a row with an `account_uuid` takes only a login of the same account and
  organization, and a row with none keeps none (only a person's add sets it). A login's identity
  is its `accountUuid` and its `organizationUuid`, never its email: one account can sign in to
  more than one organization (a Team seat and a personal Max plan), and each is a login of its
  own. A login that names no organization never goes into a row that names one (fail closed); a
  row that names none takes a login of its account and records that login's organization
  (`secrets` `sameLogin`). The row's health and `epoch` stay.
  - With `lease_epoch`: the machine holds the lease at that epoch, else 409 `lease-stale`. A
    login of another account or organization, or of none, is 409 `another-account`. The lease's end moves to now + 24
    hours. While another dir shares the row, the login must also be newer (below).
  - With `config_dir` and `previous_sha256`: the dir has a live shared use of the row, else 409
    `lease-stale`. No machine holds a live lease of the row, else 409 `leased-elsewhere`: then
    only the lessee writes back. `previous_sha256` is the SHA-256 of the refresh token this login
    replaced, and it must be the stored login's, else 409 `older-login`: so the caller held the
    stored login. The stored and the new login must both name one account and organization
    (`sameLogin`), else 422 `account-changed`. The new `expiresAt` must be later than the stored one (else 409
    `older-login`: the machine then fetches the stored one with `POST /leases`) and at most 24
    hours on (else 422 `expires-too-late`). No lease's end moves. Every shared write-back is
    audited, each refusal too.
  - A stored login that does not open or does not read fails closed: 409 `credential-sealed`. The 10 s timeout and what
  fleetd does on a failure are the client's (§6.6 step 3).
- `POST /leases/{credential}/renew` `{machine_id, lease_epoch}`: moves the lease's end to now +
  24 hours (409 `lease-stale`). A lease no one renews or writes back for 24 hours ends, and its
  write-back, renew and release are then 409 `lease-stale` too: any
  machine may then lease the row, which moves `lease_epoch` on, so the old holder's epoch is
  stale (migration `20261128T1530Z_credential_lease_dir_expiry.sql`).
- `DELETE /leases/{credential}?machine_id=&lease_epoch=`: the release, at that epoch (409
  `lease-stale`); `lease_epoch` moves on. `?machine_id=&config_dir=` ends the dir's shared use of
  the row instead (409 `lease-stale` when it has none). A shared use also ends when its machine
  has made no registry `PUT /machines/{id}` and no call on the use for 15 minutes (fleetd sends
  that `PUT` every 5 minutes).
- `POST /events` `{machine_id, entry_uuid, session_id?, credential_id, epoch, kind, reason?,
  until?, reset_source?, holds_sha256?, config_dir?}`: `kind` is `rate_limit` (needs `until`), `permanent`, `transient`
  (each needs a `reason`) or `recovery`, written as the agent's `cooling_down`, `disabled`,
  `transient` and `used` health writes, keyed by the row's `epoch`. A rate limit's `until` is
  from now to 7 days on, else 422: Claude's usage windows are five hours and a week
  (`tools/go/claudecreds` `Event.LimitType`), and the cooldown cools every login of the row's
  account and organization: a usage limit is the subscription's, and each organization of an
  account has its own. The row must be a fleet
  login the machine leases (a lease that has not ended) or uses (a live shared use), else 409
  `not-leased`. A machine may lease a row in one config dir and share it in another (#8611), so
  the event names its dir. With `config_dir`, core decides by that dir: its live lease of the
  row takes the lease rules, its live shared use the shared rules, and neither is 409
  `not-leased`. Without it (an older fleetd), a machine with any live shared use of the row
  takes the shared rules, even if it also leases the row in another dir: that fails closed.
  Else the machine's lease takes the lease rules. A shared use's
  `rate_limit` cools the account's logins of the organization as a lessee's does. A shared use's `permanent` disables the row only when `epoch` is the row's
  current epoch and `holds_sha256` is the SHA-256 of the stored refresh token. Otherwise core
  records the event and answers 409 `stale-copy`, so a stale copy disables nothing. `fleet_credential_events` keeps one row per
  `entry_uuid`: a repeat answers `{duplicate: true}` and writes nothing. A rate limit also cools
  every other `claude_login` of the row's `account_uuid` and `organization_uuid` (logins that
  name no organization are one group), by the same later-wins rule, and answers their ids as
  `cooled`.
- `POST /rotations` (201) `{machine_id, config_dir?, from_credential_id?, to_credential_id?,
  reason, rotated_at?}` (a `rotated_at` more than `rotatedAtSkew` after core's clock is 422
  `rotated-at-in-future`) and `PUT /rotations/{id}` `{sessions: [{session_id, result, at?}],
  verified_at?}`, the check (`result` `pending`, `passed`, `failed`, `no-answer` or
  `unreachable`): `fleet_rotations`. Only the rotation's machine's owner writes it (404
  `unknown-rotation`). A PUT never undoes a told session (one whose stored `at` is set): its
  `at` is kept when the body sends none, its result is kept when the body sends `pending` or
  `unreachable` (`unreachable` says the session was never told), and it is kept when the body
  leaves it out, so a continue never tells it again.
- `POST /rotations/{id}/continue` `{machine_id}` (#7990, design §6.7): the continue message.
  The body takes no text and no session list. Core tells each session the rotation names
  with result `pending` and no `at`: a DM from the virtual sender `rotator`, with the text
  core builds from the rotation's row ("The Claude login on <hostname> moved to <the
  to-credential's fleet name, else "another login">. Continue the task you were doing."), and
  sets its `at`. A session with no fleet agent (no live row, so no fleet chat) is set
  `unreachable`, and so is one with no row on that machine: it is never told, and the
  rotation's other sessions are told all the same. The checks are one query, the messages one
  batched write under the send lock, and their announce one transaction (#9633). It answers `{rotation: {id, machine_id, sessions, verified_at}, told:
  [{session_id, seq}]}`. A session told once is never told again. Refusals: the machine is
  not the caller's (403), the rotation is another machine's (403
  `rotation-of-another-machine`), the rotation is over an hour old (409
  `rotation-too-old`), measured from its `rotated_at` and from its `created_at` (core's own
  clock), so a `rotated_at` in the future keeps no rotation open past the hour. Mounted in area `fleet-logins` for the service credential and a
  `fleet` token (`internal/fleet/continue.go`): so a machine's token messages only its own
  rotation's sessions on that machine, with core's text, while `POST /virtual-messages` (free
  text, any agent) stays service-only. It writes the `ai_audit` row `fleet.continue`.
- `POST /machines/{machine_id}/logins` `{config_dir, login, name, email?, account_uuid, organization_uuid?}` (#9063):
  a capture. fleetd sends a config dir's `claudeAiOauth` login that is not in the pool (its
  adoption answered 409 `not-held`), and then adopts it by hash. The caller's token must
  own the machine (`fleet.OwnMachine`). The setting `fleet_capture_logins` (Settings ›
  System › Administration; off by default) must be JSON `true`, else 409 `capture-off`, read on every
  capture. A machine's token may name any account, so captures are capped: at most
  `CapturePoolMax` bound rows in the pool (`secrets` package, counting only bindings whose
  credential exists), so captures never fill the credential cap every other credential shares; a
  capture that would make a row past it is 409 `capture-cap`. There is no cap per machine: a
  machine captures each new login it sees. Core makes only a `claude_login` of scope `fleet` (the body names no kind or scope, and
  an extra field is a 422), sealed as every credential row, named `name`, with `email`. The
  login's `accountUuid` must be `account_uuid`, and its `organizationUuid` `organization_uuid`
  when the body gives one, else 422 `account-mismatch`. The row is bound to the machine: a row of
  `fleet_login_machines` (migrations `20261130T0336Z_fleet_login_machines.sql` and
  `20261201T0725Z_fleet_login_machines_organization.sql`), one per (machine, account,
  organization), the organization being the login's own `organizationUuid`, never the email. A
  login that names no organization binds to the machine's row of the account that names none,
  never to one that names one. A login that names one binds to the machine's row of that
  organization, else to its row of the account that names none: an `updated` capture records the
  organization on that row and its binding, so no second row is made. A second capture of the same login on that machine seals it
  over the row only when it is newer (the shared write-back's rule: a later `expiresAt`, at most
  24 hours on), answered `outcome: "updated"`. A login no newer changes nothing and is answered
  the stored row, `outcome: "kept"`. A login more than 24 hours on is 422 `expires-too-late`. A
  row a person disabled takes no new login: 409 `login-disabled` (a person enables the row, or
  deletes it in Settings so that the next capture makes a new one). This is also so when the
  disabled row names no organization and the login names one: the capture makes no second row,
  and the detail says the row names no organization. A first capture is `outcome: "created"`, and so is one after a
  person deleted the row (its binding goes). It answers `{credential, outcome}`, never the
  secret, and writes the audit `fleet.capture`, also when it keeps the row.

A bound row is its machine's only. Every other machine's lease pick, shared pick, adoption and
`recovers_at` skip it, and its write-back, renew, release and event on the row are 403
`machine-bound`. A login a person adds (`POST /api/v1/fleet/logins`) is bound to no machine, so
every machine may use it (owner, 2026-11-28: "login is shared across machines"). A person deletes
a captured login in Settings as any fleet login.

Each lease, reveal, write-back, release, rotation, check and capture writes an `ai_audit` row of
kind `credential` (actions `fleet.lease`, `fleet.reveal`, `fleet.reveal-shared` for a shared use's reveal, `fleet.adopt`,
`fleet.write_back`, `fleet.release`, `fleet.rotation`, `fleet.rotation_check`, `fleet.capture`; a
lease with no login is `refused`), naming the token's
person, never a secret. The fleet chat server's caller `fleet` gets 403
`wrong_caller` on all of them, a `read` or `write` token 403 `out_of_scope`. No route here
publishes to the event log, so none takes the event-log lock.

The area gives caller `fleet` one read, under `/api/v1/internal/crud/fleet` (#8693): `GET
/rotations?limit=&after=&machine_id=`, what the fleet chat server's `GET /api/rotations` shows.
It answers `{rotations, more}`, the newest first (`rotated_at`, then `id`): each rotation's `id`,
`machine_id`, `machine: {id, hostname}`, `config_dir`, `from_credential_id`, `to_credential_id`,
`from_credential` and `to_credential` (`{id, name, kind, last4}`, null when the id is null or
names a credential that is gone or is not a fleet row: scope `fleet` or `both`), `reason`, `rotated_at`, `sessions` (the check), `verified_at`,
`created_at` and `updated_at`. A session still `pending` once the rotation's `created_at` is
more than `continueMaxAge` plus `checkGrace` ago (`fleet.CloseStale`; no continue tells it then
and no check still waits) reads as `no-answer` when it has an `at`: it was told, and fleetd lost
its check, as on a restart. With no `at` it reads as `unreachable`: it was never told (the
check stopped before the continue went through), and `no-answer` would say that a message went
out. The stored row does not change. It reads only `ai_credentials`' non-secret columns. `limit` is 1 to
200 (default 50); `after` is the last id of the page before (404 `unknown-rotation` when no
rotation has it); `machine_id` narrows it to one machine. Every other caller gets 403 (the
rotator's token and credentials too), and a person's `read` or `write` token 401
`no_credential`.

### Rotation targets

A rotation target is a place a Claude credential is set (#8011, spec §6.9;
`internal/secrets/fleet_targets.go` and `fleet_targets_github.go`, migration
`20261224T0337Z_fleet_rotation_targets.sql`). It is one of two kinds:

- `machine_login`: a machine's config dir. It has no row of its own: core reads it from the dir's
  live lease or live shared use and from the dir's last `fleet_rotations` row, so there is no second
  copy to go stale. A dir that holds no fleet login is no target.
- `github_secret`: a GitHub Actions secret, a row of `fleet_rotation_targets`: `owner`, `repo` (null
  for an organisation secret), `name`, and for an organisation secret `visibility` (`all`, `private`
  or `selected` with `selected_repository_ids`). `credential_kind` is `claude_oauth_token` or, when
  the target says so, `anthropic_api_key`, and `workflows` lists the `{repo, file}` that read it.

A target reads as `{id, kind, machine, config_dir, github, credential_id, credential, set_at,
last_rotation}`: the credential by id, name, kind and last 4 characters, never a secret. A token
takes no lease, so one credential can be set in several targets.

A person keeps the `github_secret` targets, under `/api/v1/fleet/rotation-targets` (class `person`,
in every `SCADBUDDY_AUTH_MODE`). Unlike the area's other person routes, these do not set
`auth.Route.PersonAlso`, so `person_routes_also_allow` opens them to no one else: a target sends a
pool credential to a repository's workflows.

- `GET`: every target, of both kinds.
- `POST` (201) `{owner, repo?, name, visibility?, selected_repository_ids?, credential_kind?,
  workflows?, enabled?}`. A new target is off unless the body turns it on; off, core reveals nothing
  for it. The same secret twice, compared without case as GitHub does, is 409 `target-exists`; past
  `targetsMax` it is 409 `target-cap`.
- `PUT /{id}` replaces the settings, never the owner, the repository or the name. A changed
  visibility or selection has the secret set again, since GitHub takes them only with a write.
- `POST /{id}/resume` lets the rotator write a stopped target again (broken or overwritten, below).
- `DELETE /{id}` (204) forgets the target. The secret at GitHub stays.

Caller `fleet-rotator` reads `GET …/fleet-rotator/targets`: a machine's token gets that
machine's `machine_login` targets, and a credential that names no machine, the in-cluster worker's,
gets the `github_secret` ones. Only that worker sets a secret. Its routes take no `fleet` token, only
the worker's service credential:

- `POST /targets/claims` `{worker}` claims every enabled target that no other worker holds and answers
  them. `worker` is a random id of the process. A claim ends `targetClaim` after the worker's last call
  on the target; without it each route below is 409 `not-claimed`. So two replicas never write one
  secret at once.
- `POST /targets/{id}/credential` `{worker, secret_updated_at}` is the one answer with a secret:
  `{credential, epoch, reason, secret, recovers_at}`. `secret_updated_at` is what the worker read at
  GitHub just before (null when the secret does not exist), compared as `observed` does below. Core, not the worker, decides that a target moves: `github.wants` says
  why (`first-set`, `unfinished-set`, `credential-cooling-down`, `credential-disabled`,
  `credential-gone`, `credential-kind-changed`, or `set-again` when the credential's row, its
  visibility or a resume asks for the same one anew), and a target that wants nothing is 409
  `not-wanted`. It picks the target's pending credential while that is usable, else the one the target
  holds, else the first usable one by priority. Usable is of the target's kind, scope `fleet` or
  `both`, not disabled, not cooling down, sealed under the current KEK. With none, it answers no
  credential and `recovers_at`, and the target keeps what it holds.
- `PUT /targets/{id}/credential` `{worker, credential_id, epoch, secret_updated_at}` records the write,
  with the `updated_at` GitHub then gives the secret, and adds a `fleet_target_rotations` row. Until
  then the credential is the target's pending one: a worker that stopped after its write leaves the
  target wanting `unfinished-set`, and the next one writes it again. Any other credential or epoch is
  409 `not-pending`.
- `POST /targets/{id}/observed` `{worker, secret_updated_at}` (null when the secret is gone): GitHub
  sends no event for a secret's change, so a time other than the recorded one means that someone else
  wrote or deleted it. The target is then overwritten and core reveals nothing for it, so the rotator
  never replaces a person's secret, until a person resumes it. While a credential is pending, core
  compares with the time the worker gave when it asked, and takes a write within `ownWrite` of that
  for the worker's own. So one case is not found: a secret that someone wrote in the minutes after a
  worker stopped between its write and its record.
- `POST /targets/{id}/failed` `{worker, error, lost?}` keeps GitHub's last error. With `lost` the App's
  installation does not cover the target, which breaks it.
- `POST /targets/{id}/runs` `{worker, repo, run_id, run_attempt, started_at, reset_at}` (#8013;
  `fleet_target_runs.go`, migration `20261224T0445Z_fleet_target_runs.sql`): a run of one of the
  target's workflows failed on a usage limit. Core records it once per attempt in
  `fleet_target_runs` and cools the credential that the job read until `reset_at`, for the whole
  pool: the one that the last write before `started_at` set, by the `updated_at` GitHub gave that
  write, and only while its row holds the same epoch. The target then wants another one. A job that started before the first set is 409
  `not-the-rotators`, a repository that none of the target's `workflows` names is 422
  `unknown-workflow`, and a reset past `cooldownMax` is 422.
- `POST /targets/{id}/reruns` `{worker}` answers `{rerun, check}`: the attempts to re-run now, and
  the re-runs with no outcome yet. An attempt is let go once, marked before the answer, when the
  target holds a usable credential: another one than the job read, or the same after its limit.
  Attempts older than `runWindow` and from `runAttemptsMax` on are not let go.
- `PUT /targets/{id}/runs` `{worker, repo, run_id, run_attempt, outcome}` keeps what a re-run came
  to: `passed`, `failed`, `limited`, `superseded` or `refused`. `unsent` is no outcome: the call to
  GitHub failed on the way, and core lets the attempt go again. One that waits for none is 409
  `not-rerun`.

A target's `github.last_limited_run` is the newest of these.

Caller `fleet` has `GET …/fleet/targets`, every target with credential names only, and `POST
…/fleet/targets/installation` `{owner, repos, lost}`, what the App's signed webhook said: the App lost
or gained an account (`repos` null) or some of its repositories. A lost target is broken, and core
reveals nothing for it until the App has it again or a person resumes it. An organisation secret is
lost only with the account, and any repository gained brings it back.

The `ai_audit` actions are `fleet.target-add`, `fleet.target-change`, `fleet.target-resume`,
`fleet.target-delete`, `fleet.target-reveal`, `fleet.target-set`, `fleet.target-overwritten`,
`fleet.target-installation`, `fleet.target-limit`, `fleet.target-rerun` and
`fleet.target-rerun-check`, never with a secret. Tests: `fleet_targets_test.go` and
`fleet_target_runs_test.go`.

### A person's fleet logins and machines

The area also serves a person's route, `POST /api/v1/fleet/logins` (class `person`), that adds a
fleet login with the store's `agent=False` path (#8009 refuses the agent's caller every fleet
row): the agent's credential body (`kind`, `secret`, `name`, `scope`, `email`, `base_url`), a
`claude_login` (scope `fleet`) or another kind whose scope is `fleet` or `both` (422 otherwise).
It answers `{credential}`, never the secret, and writes an `ai_audit` row `fleet.add`. It takes
the class `person` (see "The person class" below) in every `SCADBUDDY_AUTH_MODE`, not only in
`enforce`: anyone else is refused with the gate's problem. Settings › Assistant › Status & model offers it as "Add a Claude login for
the fleet" (`frontend/src/components/assistant/FleetLoginForm.tsx`). The agent's reveal still
opens no `claude_login` and no `fleet` row (`agentsOwn`).

A person forgets a fleet machine with `DELETE /api/v1/fleet/machines/{machine_id}` (class
`person`, `internal/secrets/fleet_forget.go`, #8450), so that fleetd registers it again with a
new token. It is guarded as `POST /api/v1/fleet/logins` is: the class `person`, in every
`SCADBUDDY_AUTH_MODE`. The person whose token registered the machine (its
`personal_access_tokens.principal`, live or dead) may forget it. A machine whose
token row is gone, has no person, so only the setting `fleet_forget_any_machine` (Settings ›
System › Administration; off by default) lets a person forget it; while it is on, every person may forget
any machine. Anyone else is 403 `forget-not-allowed`, an unknown id 404 `unknown-machine`. It
answers 204 and writes the audit `fleet.forget-machine`. What goes with the row:

- `fleet_session_hosts`, `fleet_session_files` (and their chunks), `fleet_credential_events`,
  `fleet_rotations` and `fleet_login_uses` (its shared uses) go by `ON DELETE CASCADE`. The
  files' bytes stay in the bucket under each session's prefix; fleetd uploads again what its
  machine still holds, and a commit of bytes core holds at that key writes nothing new.
- A lease the machine holds (`ai_credentials.leased_to`) is released as a release does: its
  `lease_epoch` moves on, so the login is free to every machine.
- A login captured on the machine is deleted with its `fleet_login_machines` row. A machine id is
  not a secret, so a token that registers the id again gets no login of the forgotten machine;
  fleetd captures the config dir's own login again.
- `fleet_session_owners`, `fleet_agents` and `fleet_continue_limits` stay: they are a session's
  or a target's, not the machine's.

A person asks a fleet machine's fleetd to check its config dirs' logins again, with no restart,
with `POST /api/v1/fleet/machines/{machine_id}/rescan` (class `person`,
`internal/fleet/rescan.go`, #9297; migration `20261201T0658Z_fleet_machine_rescans.sql`). It is
guarded as the forget is: the class `person`, and the person whose token registered
the machine, or every person while the setting `fleet_rescan_any_machine` (Settings ›
System › Administration; off by default) is on. Anyone else is 403 `rescan-not-allowed`, an unknown id
404 `unknown-machine`. A request moves the row's `rescan_seq` on and writes the audit
`fleet.rescan-machine`; a request while one is pending (`rescan_seq` > `rescan_done_seq`) joins
it and writes nothing. It answers the machine's rescan: `{machine_id, hostname, seq, done_seq,
requested_at, ran_at, pending}`. `GET /api/v1/fleet/rescans` (class `person`) answers
`{rescans}`, that object for each machine that was ever asked, which the Fleet page reads.

The machine's own fleet token reads its request with `GET
…/fleet-rotator/machines/{machine_id}/rescan` (the same object; a read with no row lock, as
fleetd sends it every `--interval`; it also clears expired sends' texts, "tmux commands") and records that it ran it with `POST
…/fleet-rotator/machines/{machine_id}/rescan {seq}`, which sets `rescan_done_seq` and
`rescan_ran_at`. A `seq` already recorded changes nothing; a `seq` past `rescan_seq` is 409
`unknown-rescan`. Another machine's token is 403, as on the other rotator routes.

### A person chooses and locks a machine's login

A person chooses the login a fleet machine uses (#11537) and locks the machine to it, so that no
rotation moves it (#11538), with `PUT /api/v1/fleet/machines/{machine_id}/login {credential_id?,
locked?, lock_to?}` (at least one; class `person`, `internal/secrets/fleet_machine_login.go`, migration
`20261224T1433Z_fleet_machine_logins.sql`, one row per machine that a person set something for). It
is guarded as the rescan is: the person whose token registered the machine, or every person while the
setting `fleet_login_any_machine` (Settings › System › Administration; off by default) is on, else
403 `login-not-allowed`. A login that the machine could not use is refused, and the lock sent
with it is not set: 404 `unknown-credential`, 409 `login-disabled`, `credential-sealed` or
`machine-bound` (captured on another machine). One at its usage limit is taken (#11623), though no
rotation picks it: the person may know that it works again, and Claude has the last word. It writes the audits
`fleet.choose-login`, `fleet.lock-machine` and `fleet.unlock-machine`. `GET
/api/v1/fleet/machine-logins` (class `person`) answers `{machines, logins}`: each machine's `allowed`,
`locked`, `lock_to`, last `choice` and what each config dir `holds`, and the pool's fleet logins with their
`state` (`ready`, `cooling_down`, `disabled`, `sealed`), `recovers_at`, `only_machine_id`,
`email` and `subscription_type` (#11585; the agent's credential list answers both too), never a secret.

**A set** (#11548, migration `20261224T1540Z_fleet_machine_login_sets.sql`): `lock_to` names the logins
that a locked machine still rotates among, at most 100. With none (`[]`) no rotation moves it. A request
with no `lock_to` keeps the set, an unlock ends it, and a set for a machine that is not locked is 422.
A login that is disabled or at its limit may be in it, for later; one captured on another machine is 409
`machine-bound`, and an unknown one 404 `unknown-credential`. A login chosen for the machine that is
outside its set is 409 `login-outside-lock`: send the choice and the new set together. `POST /leases`
picks only from the set, by the pool's order, and answers `locked: true` with the set's first
`recovers_at` when none of it is usable.

**A choice** is a number on the machine's row, as a rescan is. fleetd reads it with its rescan poll
(`login: {locked, lock_to, seq, chosen}`, `chosen` null once it ran), asks `POST /leases` with `chosen` for each
config dir, and records what came of it with `POST …/fleet-rotator/machines/{machine_id}/login-choice
{seq, results: [{config_dir, result}]}`: `moved`, `already`, `not-in-pool`, `unusable`, `no-rotate` or
`failed`. A `seq` already recorded, or one that a later choice replaced, changes nothing; one past the
last is 409 `unknown-choice`. `POST /leases` takes as `chosen` only the login of the machine's waiting
choice (409 `not-chosen`), so a machine's token never picks a login for itself, and answers 409
`login-unusable` when it is gone, disabled, sealed or another machine's by then. It is one move: a
later rate limit rotates an unlocked machine as any other.

A chosen login that no one uses is leased. One in use is shared, and a lease that another config dir
has of it becomes a shared use first (audit `fleet.share`): core takes no shared write-back to a
leased row, so of a lessee and a sharer the first to refresh would sign the other out. As shared uses,
each one's refresh reaches the other through the row. The lessee's next call on its lease is 409
`lease-stale`, and its fleetd then adopts the use it was left.

**A lock** is core's own check, so it holds whatever version of fleetd asks. While a machine is
locked, `POST /leases` answers a rotation (`replacing`), and a config dir that holds nothing, with no
login, `locked: true`, and the `recovers_at` of the login that the rotation would replace. An older
fleetd reads that as a pool with no usable login, and waits. An adoption, a read of what a dir holds
(`holding_only`), a renew, a write-back, an event and a person's choice pass the lock. Forgetting a
machine forgets its lock and its choice.

### tmux commands

A person starts Claude Code in a tmux session on a fleet machine, or types into a session's tmux
pane, through a queue of commands that the machine's fleetd runs (#9413, `internal/fleet/tmux.go`,
migration `20261201T1540Z_fleet_tmux_commands.sql`, spec
`docs/superpowers/specs/2026-12-01-fleet-tmux-sessions-design.md`). Four stored settings gate it,
each off by default and changed only by a person (Settings › System › Administration):
`fleet_tmux_spawn`, `fleet_tmux_send`, `fleet_tmux_any_person` (any person may command any
machine; else only the person whose token registered it, 403 `tmux-not-allowed`) and
`fleet_remote_control_after_rotation`. A command while its setting is off is 409 `tmux-off`.

- `POST /api/v1/fleet/machines/{machine_id}/tmux-sessions {dir, prompt?}` (class `person`): `dir` must be
  one of the machine's known directories (each `cwd` and `worktree_root` of its session rows,
  newest first; 422 `unknown-dir`). `prompt` (#10866), Claude Code's first prompt, takes a send's
  rules (`SendTextProblem`, at most `sendTextMax` characters) and is kept as a send's text until
  the claim. Core names the tmux session `fleet-<8 hex>` and, since migration
  `20261225T1750Z_fleet_spawn_session_id.sql`, the new session (`copy_session_id`), which fleetd passes to Claude Code as
  `--session-id`. Audit `fleet.tmux-spawn`, with the prompt's length and SHA-256, never the prompt.
- `POST /api/v1/fleet/sessions/{session_id}/tmux-send {machine_id, text}` (class `person`): the
  session needs a live row on that machine with a `tmux_pane` (422 `not-in-tmux`; no row 404
  `unknown-session`). `SendTextProblem` refuses a blank text and every control character but a
  new line and a tab. Audit `fleet.tmux-send` with the text's length and SHA-256, never the text.
- `POST /api/v1/fleet/sessions/{session_id}/tmux-capture {machine_id, view_id?}` (class `person`,
  #9904): a read-only view of the session's pane, gated exactly as a send (`fleet_tmux_send`, the
  person check, a live row with a `tmux_pane`). It answers `{state, pane, reason, captured_at}`: the
  newest capture of that pane this person asked for from this view (`view_id`, a UUID the page
  keeps; a body with none is a view of its own, #10356) that fleetd answered (`done` with the
  pane's text, or `failed` with fleetd's reason), deleting its row, or `waiting`; then it queues the
  next capture unless one of this view's is in flight, `capturesInFlightMax` of this person's views'
  of the pane are (each reload is a new view, #10500), or the machine's queue is full (a full queue
  still answers, and queues nothing). The read also deletes this person's answered captures of the
  pane that another view left for `closedViewAfter`, a closed or hidden tab's, with their text. No audit
  names a capture.
- `POST /api/v1/fleet/sessions/{session_id}/tmux-adopt {machine_id, stop_work?}` (class `person`,
  migration `20261223T2355Z_fleet_tmux_adopt.sql`, spec §5b): fleetd brings a live session that is in
  no pane into a new tmux session, `fleet-<8 hex>`. It needs `fleet_tmux_spawn` and `fleet_tmux_send`
  on, also at the claim, and the person check. `stop_work` (default false) is the person's word that
  running work may stop; without it fleetd reopens only an idle session. Refused: 404
  `unknown-session`, 422 `session-not-live`, 409 `already-in-tmux`, 422 `no-terminal` (an entrypoint
  other than `cli`) and 409 `adopt-waiting` (an adopt, a restart or a copy of that session still waits). Audit
  `fleet.tmux-adopt`.
- `POST /api/v1/fleet/sessions/{session_id}/tmux-restart {machine_id, stop_work?}` (class `person`,
  migration `20261224T1825Z_fleet_tmux_restart.sql`, spec §5c, #11598): fleetd opens the session's
  conversation again in a new tmux session, one that ended or one that still runs in a terminal, a tmux
  pane included. Settings, person check and `stop_work` are the adopt's. Refused: 404
  `unknown-session`, 422 `no-terminal` (live, with an entrypoint other than `cli`), 422
  `background-session` (live, kind `bg`), 409 `live-elsewhere` (it runs on another machine) and 409
  `restart-waiting`. Audit `fleet.tmux-restart`.
- `POST /api/v1/fleet/sessions/{session_id}/tmux-copy {machine_id}` (class `person`, migration
  `20261224T1835Z_fleet_tmux_copy.sql`, spec §5d, #11599): fleetd opens a copy of the session's conversation in a
  new tmux session, as the session `copy_session_id` that core names, and the session goes on. Settings and
  person check are the adopt's. Refused: 404 `unknown-session` and 409 `copy-waiting`. Audit `fleet.tmux-copy`.
- `GET /api/v1/fleet/tmux` (class `person`): `{spawn, send, terminal, shell, commandable, machines: [{machine_id, hostname, last_seen, dirs}],
  panes: [{machine_id, session_id, pane}], commands, remote_control: [{rotation_id, sessions}]}`,
  the machines the person may command (their token registered it, or `fleet_tmux_any_person`
  is on), `terminal`, whether `fleet_tmux_terminal` is on, `shell`, whether `fleet_tmux_shell` is on and the caller is a person signed in themselves, the newest commands but captures, with no text, and the last week's Remote Control
  results.

#### Remote Control folders

The folders of a machine in which its fleetd keeps a `claude remote-control` server running (#11803,
`internal/fleet/remote_folders.go`, migration `20261225T2037Z_fleet_remote_control_folders.sql`, spec §5f).

- `PUT /api/v1/fleet/machines/{machine_id}/remote-folders {dir, mode?}` (class `person`): adds a folder,
  or changes the `mode` of one on the list: `same-dir` (default) or `worktree`, Remote Control's
  `--spawn`. It takes a spawn's rules: `fleet_tmux_spawn` on, the person check, and one of the machine's
  known directories (422 `unknown-dir`). At most `remoteFoldersMax` per machine (409 `too-many-folders`).
  Audit `fleet.remote-folder-set`.
- `DELETE /api/v1/fleet/machines/{machine_id}/remote-folders/{folder_id}` (class `person`): the person
  check, and no setting. 404 `unknown-folder`. Audit `fleet.remote-folder-remove`.
- `GET /api/v1/fleet/remote-folders` (class `person`): `{folders: [{id, machine_id, dir, mode, state,
  reason, reported_at, created_at}]}`.
- fleetd reads its machine's list with its rescan poll (`remote_folders: [{id, dir, mode, paused}]`; left
  out before the migration is applied). `paused` says that fleetd starts no server there and leaves the
  one that runs: `fleet_tmux_spawn` is off, or the person who set the folder no longer passes the person check.
  The same poll carries `reopen_sessions`, which is `fleet_tmux_spawn`: whether fleetd may open the machine's
  sessions again after a reboot (#11817, spec §5g).
- `PUT …/fleet-rotator/machines/{machine_id}/remote-folders {folders: [{id, state, reason?}]}`: fleetd's
  report: `starting`, `connected`, `waiting-for-person`, `waiting-for-idle`, `other-server` or `failed`. An
  id that is not on the machine's list is left out.

#### The assistant's actions

The agent service passes no `person` route, so the assistant's fleet tools (#9454, #11773) have routes of
their own (`internal/fleet/assistant_actions.go`, class `crud.agent`, area `fleet-logins`). They answer only
while `person_routes_also_allow` names `delegated` (403 `assistant-not-allowed`, whose detail names the
setting); a read of an action already asked for needs no setting, but a read of a command's output does.

- `GET /fleet/machines`: `{spawn, machines: [{machine_id, hostname, os, last_seen, live, dirs}]}`. `live` is a
  report within `machineOnlineFor`.
- `GET /fleet/sessions?machine_id=&limit=`: the live sessions, with the uploads that still wait and no
  transcript. `GET /fleet/shells?asked_by_kind=&asked_by_id=&machine_id=&limit=`: the recorded shells that the asker's
  own approved actions opened, or for a signed-in browser what the page shows that person, with no command and no
  output.
- `POST /fleet/actions {tool, asked_by, …}`: does nothing. `assistantTable` names each tool with the fields it
  takes (another field is a 422), the settings it needs, and the page's handler that runs it. The ask makes a
  pending action in `ai_approvals` that shows the machine's hostname and the whole input. A text or a directory
  with a character the page would not show, or that reorders the text (`unseen`), is a 422. The machine must be
  live (409 `machine-offline`). At most `actionsWaitingMax` wait (409 `too-many-actions`), each for `actionTTL`; the
  limits of an MCP client's own prepared approvals (`createPrepared`) neither count nor cancel them.
- `POST /fleet/actions/{id}/confirm`, with the same body: once a person approved it in the UI, core calls the
  page's own handler with that person as the caller, so the settings, `mayCommand` and the audit are the page's;
  the audit's label names the assistant and its approver (`auth.Caller.Via`). Another tool or input is 409
  `approval-mismatch`. An approval by another agent is 403 `approval-not-a-person`. One from a browser that is
  not signed in acts as `person_routes_anonymous_as` while `anonymous` is allowed, else 403
  `approver-signed-out`; an action whose page route sets no `PersonAlso` (the shells, the summary) never takes it.
- `GET /fleet/actions/{id}?asked_by_kind=&asked_by_id=&approval=&no_output=` (another name is a 422): the asker's own action: the approval's state, then
  `running`, `done` with its `result` as it stands now, or `unknown`; `used` once its row went.
- `GET /fleet/actions/{id}/picture?desktop_id=&asked_by_kind=&asked_by_id=`: a remote desktop as it is now, an
  `image/jpeg` with what it shows in `X-ScadBuddy-Desktop` (`desktopSeenHeader`), for the asker of an approved `fleet_desktop_look` until its `until`
  (`desktopLookFor`), else 409 `look-over`.

The actions on a remote desktop (#11901, `internal/fleet/desktop_actions.go`) are the desktop service's own input, not
a page's handler. `fleet_desktop_look` answers the approver's open desktops. `fleet_desktop_type`,
`fleet_desktop_press` and `fleet_desktop_click` take a `desktop_id` that a look of the same asker showed (404
`unknown-desktop`), so that the approver reads the machine's address and not only an id. They audit
`fleet.desktop-look` and `fleet.desktop-input`, with a text's length and SHA-256 only. None opens a desktop or
takes a password. Who may ask and who releases it are as for a shell (below).

An action runs once. The confirm uses the approval up and writes its row of `fleet_assistant_actions` before the
handler runs. A refusal by the handler changed nothing, so it gives the approval back. Any other failure, or a
core that stopped, leaves it used and the action reads `unknown`. The rows go after `actionsKept`.

`fleet_shell_open` and `fleet_command_run` (`assistant_shell.go`) open a recorded shell (#11495). Core opens its
terminal with nobody at it, waits until the machine's recorder took the shell, and closes the terminal; the shell
runs on in tmux. A shell that did not start within `startWait` is ended, so it never starts later. A command's result holds
the end of its output, without the terminal's control sequences and with credentials redacted by their shape
(`outputOf`, `credshape.RedactBroken`); each read is audited as `fleet.shell-output`. Whoever asks for a shell,
a command or a stop must be signed in, a browser or an MCP client (403 `asker-signed-out`), and only a browser's own
person releases what it asked for (403 `approver-not-asker`). The agent sends none of these for an assistant session, whose turn another browser caller may have
written.

The approval's summary holds the text only while the action can still be approved or confirmed: the confirm takes
it out, and `clearActions` (the text expiry activity) takes it out of the others. The audit row of the decision
(`approvals` `auditSummary`) and the action's hold its length and SHA-256 only.

A machine holds at most `commandsWaitingMax` pending commands (409 `too-many-commands`). A
command's state reads `expired` when it waited `commandMaxAge` (5 minutes) unclaimed, and
`lost` when fleetd claimed it and sent no result in that time. Its machine's own token
reads them on the `fleet-rotator` routes: the rescan read answers `commands`, the count of
pending ones; `GET …/machines/{machine_id}/commands` lists them with no text; `POST
…/commands/{id}/claim` moves a pending one to `claimed` and answers a send's text or a spawn's prompt once, clearing
it from the row (409 `not-pending` for any other; 409 `tmux-off`, and the command `failed`, when
its setting went off meanwhile; 403 `tmux-not-allowed`, and the command `failed`, when the person
who asked no longer passes the person check: their token no longer registered the machine and
`fleet_tmux_any_person` is off); `POST …/commands/{id}/result {result, reason, tmux_session,
text}` records `done` or `failed` (the same result again changes nothing; 409 `not-claimed`;
`text`, the pane's text, only for a capture, else 422). An expired send's text or spawn's prompt, any machine's, is
cleared, and an expired capture is deleted with its text, at each enqueue, each list of commands, each
fleetd rescan read and each `GET /api/v1/fleet/tmux` (`clearExpiredTexts`). The same clearing is
the activity `fleet.clear_expired_texts` (#9527, `internal/fleet/text_expiry.go`), in the workflow
`FleetTextExpiry`, which the Schedule `scadbuddy-fleet-text-expiry-<queue>` starts every 5 minutes
(`TextExpiryEvery`) on core's fleet worker (queue `SCADBUDDY_TEMPORAL_TASK_QUEUE_FLEET`). Core
makes or updates that Schedule at each start, with the area `fleet-logins` and
`SCADBUDDY_TEMPORAL_ADDRESS`. So a text stays at most 5 minutes past its expiry, plus one run's
time, whether or not a fleetd polls or someone reads the Fleet page. After the clearing, the same
activity closes the continue records their runs left running (`CloseStaleContinues`, area
`fleet`); a failed close is logged and does not fail the activity.

The session `PUT` takes `tmux_pane` (`%` and digits); an ended row clears it. `PUT
…/rotations/{id}/remote-control {sessions: [{session_id, result, at}]}` merges fleetd's
`/remote-control` results (`sent`, `not-in-tmux`, `failed`) into `fleet_rotations.remote_control`
by session and audits `fleet.remote-control`. The settings answer (`GET …/settings`) carries
`remote_control_after_rotation`.

A session `PUT` (#8612) also takes `live` (default true) and `continued_in_session_id`. A row
with `live: false` is a session whose process has ended, which fleetd found only by its
transcript: it may leave out `pid`, `proc_start` and `cwd`, and each field it leaves out keeps
the value the session's last live row sent, so the facts of its last process stay. A live row
is still written whole. An ended row leaves `last_seen` as it was. A row's `archived_at` is
ScadBuddy's own archive mark: a live row clears it, since a session that runs again is back in
use, and an ended row keeps it. The registry reads answer `live`, `continued_in_session_id` and
`archived_at`.

A registry session is no fleet chat agent (migration `20261128T1745Z_fleet_session_owners`): it
is a row of `fleet_session_owners`, which the first session `PUT` makes, and only a live row
makes the session's `fleet_agents` row (its handle, as before, with 409 `handle-taken`). An ended
row makes none, so it adds nothing to fleet chat's agents, their `last_seen` or the handle
space, and never meets `handle-taken`; the registry reads answer its `handle` as null. A session
is the person's whose machine wrote it first (`fleet_session_owners.principal`: the fleet
token's person). A machine
of another principal is refused that session, its rows and its files, 403
`session-of-another-person`; a machine of the same principal writes it, since a session moves.
The migration gave `machine:<id>` to a session whose machine's token row was gone. No person is
known for such a session, so every caller is refused it, the token that registers machine `<id>`
again too (#8755). A machine id is not a secret (the registry lists it), so a registration does
not prove whose session it was. An admin gives such a session to its person by hand, with the
API's role: `UPDATE fleet_session_owners SET principal = '<person>' WHERE session_id = '<id>'`.

#### Live terminals (#11247)

A person works in a session's tmux window from the browser (`internal/fleet/terminal.go`,
`terminal_join.go`, `terminal_relay.go`, migrations `20261223T0130Z_fleet_terminals.sql` and
`20261223T0203Z_fleet_terminals_seen.sql`, spec
`docs/superpowers/specs/2026-12-21-fleet-live-terminal-design.md`). The stored setting
`fleet_tmux_terminal` gates it, off by default and changed only by a person. Core relays the
bytes between the browser and the machine's fleetd. No byte passes through the database. No
log, error or audit row holds a byte: each names the terminal by its id.

The routes:

- `GET /api/v1/fleet/sessions/{session_id}/terminal?machine_id=&cols=&rows=` (WebSocket, class
  `person`, with `PersonAlso`): the browser's socket. It opens only from one of ScadBuddy's own
  origins (`internal/origins`), else 403 `foreign-origin`. Core refuses a caller that is not a
  person, and a malformed request, before the upgrade. A page cannot read the status of a refused
  upgrade, so core accepts the socket for every other refusal, sends `state closed` with the
  reason, and closes with 1000.
- `GET /api/v1/internal/crud/fleet-rotator/machines/{machine_id}/terminal-control` (WebSocket,
  the machine's own token): fleetd's control socket. The row of
  `fleet_terminal_controls` names the pod that holds it. Core pings it every `controlPing`.
- `GET /api/v1/internal/crud/fleet-rotator/machines/{machine_id}/terminals/{terminal_id}` with
  the header `X-ScadBuddy-Terminal-Secret` (WebSocket, the machine's own token): one
  terminal's stream. The secret works once, for its terminal and machine only, and only for
  `terminalSecretAge` after the open; else 403 `terminal-secret`. The row of `fleet_terminals`
  keeps the secret's SHA-256, never the secret.

The frames: a binary message is terminal bytes, both ways. A text message is JSON with a `type`:

| Direction | `type` | Fields |
|---|---|---|
| browser to fleetd | `resize` | `cols`, `rows` (1 to `terminalSizeMax`) |
| browser to fleetd | `history` | `lines` (1 to `historyLinesMax`) |
| fleetd to browser | `history` | `text` (the pane's history, with SGR) |
| core to browser | `state` | `state` (`connecting`, `open`, `closed`), `reason` (when closed) |
| core to fleetd, on the control socket | `open` | `terminal_id`, `session_id`, `secret`, `cols`, `rows` |
| core to fleetd, on the control socket | `close` | `terminal_id` |

Core checks each text frame from the browser and writes it again from its checked fields; any
other text frame closes the browser's socket with 1008 (`bad-frame`). fleetd reports a failure
to open by dialing the stream and closing it at once with status 4000 (`statusTerminalFailed`)
and the reason as the close reason. A reason that does not match `reasonPattern` reads
`tmux-failed`. At the end, core sends `close` on the control socket, through the relay when
another pod holds that socket (below).

The gate runs at the open, once more before the first byte moves, and every `terminalRecheck`
while the terminal is open:

- the setting is on, else `tmux-off`;
- the person may command the machine, as for the tmux commands above, else `tmux-not-allowed`;
- the session has a live row on the machine with a `tmux_pane`, else `not-in-tmux` (or
  `unknown-session` with no row);
- the caller is still signed in, else `signed-out`: its session or its token is live, a
  front-door caller's header still names the same person under the front door's settings, and a
  caller that passes only through `PersonAlso` is still named there. A front-door caller's
  terminal also ends at its JWT's expiry.

The limits: `terminalsPerMachineMax` open terminals on one machine and `terminalsPerPersonMax`
for one person (`too-many-terminals`); `browserMessageMax` for one message from the browser
(close 1009, `message-too-big`) and `streamMessageMax` for one from the stream; `terminalIdle`
with no byte from the browser ends the terminal (`idle`). Bytes to the browser do not count, as
an idle tmux client still redraws its status line (the measurement is at `terminalIdle`). With no
stream `terminalSecretAge` after the open, the terminal ends with `machine-offline`. Core pings
the browser's socket and the stream every `controlPing` while the terminal is open; a failed ping
ends it.

The browser's pod writes its terminal's `seen_at` at each re-check. Each open closes every open
terminal whose row went unseen for `terminalUnseen`, with `closed`, and writes its close audit
with null byte counts and `by: sweep`, which tells it from a close by the terminal's person: the pod
that held it is gone, and the row would count against the limits.

When core stops, `run` calls `Terminals.Stop` when its context ends, and again before its flush
waits, since `http.Server.Shutdown` does not wait for a WebSocket. Each open terminal then ends as any other
does, with `restarting`, and a browser socket that starts after it gets `restarting` at once. The
drain waits for the ends' records within `shutdownTimeout` (`Terminals.Wait`).

Across pods (spec §7.3): a pod that does not hold the machine's control socket posts the open,
and at the end the close, to the pod that does. A pod that takes a stream for a browser on another
pod dials that pod, joins the two sockets, and pings the joined socket every `controlPing`; a
failed ping ends both. Each pod serves this on its relay listener, which these settings
configure, together and with the KEK (`SCADBUDDY_SECRET_KEY_FILE`):

- `SCADBUDDY_CORE_RELAY_LISTEN`: the address the relay listener binds.
- `SCADBUDDY_CORE_RELAY_ADDR`: the `host:port` core's other pods reach it by (the pod's IP from
  the downward API). Each pod records it in `fleet_terminal_controls.pod` and
  `fleet_terminals.browser_pod`.

Core starts the relay listener only with the area `fleet-logins`, whose routes the terminals are.
Without both settings, core starts no relay listener. A terminal whose machine's control socket is
on another pod closes with `relay-off`. One whose stream reaches another pod ends with
`machine-offline` once `terminalSecretAge` has passed. One setting without the other, or without the KEK, stops the start.
`main.go` `run` builds one `fleet.Terminals` for the process, which the main port's and the CRUD
port's routers share.

The relay listener serves only `POST /relay/open` (body: the open frame), `POST /relay/close`
(body: the close frame) and `GET /relay/terminals/{terminal_id}` (WebSocket), never a router's
routes (`terminal_relay.go` `Handler`). The ingress must not route it, and the network policy of
eh-homelab/clusters#3182 must let core's pods reach each other on it.

Mutual TLS (`terminal_relay_tls.go`): every call is TLS 1.3, `https://` or `wss://`, and both ends
verify the other's certificate. Each pod derives the relay's CA from the KEK: the seed of its
ed25519 key is HKDF of the KEK with the info `RelayCAInfo`, and its other fields are fixed, so
every pod with the KEK makes the same CA and no CA is stored. At start each pod issues itself a
leaf with a fresh ed25519 key, for the host of `SCADBUDDY_CORE_RELAY_ADDR`, valid for
`relayLeafLife` and issued again when less than `relayLeafRenew` is left. The listener asks each
caller for a leaf, and the caller checks the listener's leaf against the host it dials. The key
exchange is `relayCurves`.

During a rotation (`SCADBUDDY_SECRET_KEY_PREVIOUS_FILE` set) a pod trusts the CAs of both KEKs
and accepts the MAC keys of both, and it issues its leaf and signs its calls under the previous
KEK (`seal.Keys.DerivePrevious`). So a pod that holds only the previous KEK and a pod that holds
both meet both ways. A pod that holds only the new KEK does not trust a pod that still holds both,
so when the previous KEK is taken away, terminals between those pods fail until every pod holds
only the new KEK. A failed handshake is logged at
most once each `relayRefusedLogEvery`.

The MAC: each call carries `X-ScadBuddy-Relay: <expires unix>.<base64url HMAC-SHA256>` over
`<method>\n<path>\n<destination>\n<expires unix>\n<hex SHA-256 of the body>`, where the
destination is the receiving pod's relay address, under the key that HKDF derives from the KEK
with the info `RelayKeyInfo`, for `relayMACLife`. The receiver reads the body (at most
`smallBodyMax`), then checks the MAC over it with each KEK's key it holds. It refuses with 403 a missing MAC, an
expired one, one that expires more than `relayMACLife` and `relaySkew` ahead, one of another
method, path, destination or body, and one it accepted before (it keeps each accepted MAC in
memory until its expiry). It logs a refused call, with the caller's address, at most once each
`relayRefusedLogEvery`.

A relayed open passes only when its terminal is open and its stream has not attached, and its
session and secret are the row's (else 404); its `cols` and `rows` are in the browser socket's
range (else 400). A relayed close passes for a terminal that has a row (else 404). Each is written
only on the pod that holds the machine's control socket (else 409). `relayWait` bounds each post
and the dial of a joined stream.

The audit action `fleet.tmux-terminal` records the open (`phase: open`) and the close (`phase:
close`, the reason, the bytes each way as counts, the seconds open). Each names the terminal,
the session and the machine, and (but for a swept close, whose row holds no pane) the pane;
never a byte.

The close reasons the page shows: `pane-gone`, `not-in-tmux`, `unknown-session`,
`unknown-machine`, `no-tmux`, `tmux-off`, `tmux-not-allowed`, `tmux-failed`, `machine-offline`,
`idle`, `too-many-terminals`, `relay-off`, `signed-out`, `message-too-big`, `bad-frame`,
`restarting` and `closed`.

### A session's files (#8612)

Area `fleet-files` † (`internal/fleet/files.go`) holds every Claude Code session's transcript and
the files beside it, which fleetd uploads. **The bytes are stored in plain text** in the blob
store's bucket, at readable keys, so a consumer reads the bucket as it is (for example DuckDB's
`read_json_auto('s3://<bucket>/<prefix>/fleet/sessions/<session>/transcript/**/*.jsonl')` for one
session, `…/fleet/sessions/*/transcript/**/*.jsonl` for all). Everything of one session is under one
prefix, `fleet/sessions/<session>/`, so deleting or exporting a session is one prefix, and the
whole feature is `fleet/sessions/`. Anyone who can
read the bucket, or who holds a presigned URL of an object, reads them, and they may hold secrets
from tool output: fleetd scrubs nothing. At-rest encryption is the bucket provider's.

| Path in a session | Kind | Object key, under the store's prefix |
|---|---|---|
| `transcript.jsonl` | transcript | `fleet/sessions/<session>/transcript/<generation>/<offset, 20 digits>.jsonl` |
| `subagents/agent-<id>.jsonl` | transcript | `fleet/sessions/<session>/subagents/agent-<id>/<generation>/<offset>.jsonl` |
| `uploads/…`, `paste-cache/…`, `scratchpad/…`, `tasks/…` | file | `fleet/sessions/<session>/files/<path>` |
| `tool-results/…`, `images/…`, `plans/…`, `task-lists/…`, `mcp-tasks/…`, `set-aside/…`, `memory/…`, `remote-control/…` (#11878) | file | `fleet/sessions/<session>/files/<path>` |

The second row of files is what Claude Code keeps beside a session elsewhere: the tool outputs too large for the transcript,
the pictures a person pasted, its plan files, its task lists (`tasks/…` are the outputs of background tasks), the results of MCP tasks, the
transcripts it set aside, its project's auto memory, and what `claude remote-control` kept of it. Core refuses a
path under any other name with 422, which fleetd takes as final, so a core that takes a new one is deployed before the
fleetd that sends it.

A transcript is stored in chunks of at most 8 MiB, each ending on a line, so each object is JSONL
of its own; a whole file is one object of at most 32 MiB (`blobstore.TranscriptChunkMax`,
`FileMax`; a commit streams it through a spooled file, as area `blobs`' does), with its media type. The machine is not in the
key, since a session moves: `fleet_session_files` keeps one row per session and path, with the
machine that wrote it last, and `fleet_session_file_chunks` each chunk's offset, size and SHA-256
(migration `20261128T1627Z_fleet_session_files`). The objects are `store_blobs` rows of kinds
`fleet_transcript` and `fleet_file`, indexed under their readable key (`Blobs.CommitNamed`), which
Python's unrecorded sweep never takes (it reads content keys only). The retention below
deletes them.

Caller `fleet-rotator` (a machine's `fleet` token) writes, under
`/api/v1/internal/crud/fleet-rotator/machines/{machine_id}`, only for a session that machine has a
row of (404 `unknown-session`), on a machine it owns (the registry's 403s):

| Route | Body | Answer |
|---|---|---|
| `GET /files?session_id=&after=&limit=` | | `{files: [{id, session_id, path, kind, generation, uploaded_bytes, file_sha256, last_chunk}], more}`: where each upload of the machine's sessions stands, never a byte or a URL. fleetd reads it at its start to resume, and one session's (`session_id`) when a person archives or refreshes that one |
| `POST /sessions/{session_id}/files/uploads` | a transcript's `{path, generation, offset, size, sha256}`; a file's `{path, media_type, size, sha256}` | `{recorded: true, file}` when core holds those bytes there already, else `{recorded: false, upload}`: the blob store's presigned PUT (`Blobs.BeginUpload`, kinds `blobstore.FleetKinds`), named for this machine, session and path only |
| `POST /sessions/{session_id}/files/commits` | `{path, generation, offset, upload_id}` | the file's state. The bytes are checked against the upload's size and SHA-256 and stored at the readable key. A transcript chunk is idempotent on (file, generation, offset): the same chunk again is the row as it is, other bytes there are 409 `chunk-differs`. A commit that ended after it stored a chunk's object and before it recorded the chunk leaves an object that no chunk names; the transcript has grown by the next try, so that try's other bytes replace the object, with the file's row held as a file's commit holds it (`replaceLost`). An object that a chunk names is never replaced. A file's commit replaces its object and records its bytes and the upload's `media_type` in one transaction that holds the file's row, so two commits to one path end as one of them; core runs one file commit at a time per process. A commit takes the file's row without waiting, so it never holds its turn while it waits for a row: a commit whose row another commit holds is 409 `file-busy` at once, and one that waits past 5 s for its turn is 409 `file-busy` too. The same bytes begun again with another `media_type` take that type |

Uploads are off by default. The setting `fleet_session_files_upload` (Settings › System › Administration,
"Upload fleet session files"; a `settings` row the API writes) turns them on. Core reads the row on
every `…/files/uploads` and `…/files/commits` and refuses both with 409 `uploads-off` while it is
not JSON `true`, so turning it off stops uploads at once, with no restart. fleetd reads
`session_files_upload` at start, and every minute while uploads are off, from `GET /api/v1/internal/crud/fleet-rotator/settings` (the same
caller and token; read only), which answers `{session_files_upload: bool, capture_logins: bool}`
and nothing else. `capture_logins` is the setting `fleet_capture_logins` (#9063, area
`fleet-logins` above), read the same way. A `transcripts` token and the agent get 403 there; a
signed-in person gets 401 (no service credential). A 404 (area `fleet-files` not served) means
both are off.

A transcript chunk must be the next one: the next bytes of its generation, or offset 0 of the
next generation (409 `offset-mismatch` otherwise). A transcript that shrank or was rewritten
starts that next generation; the old generation's objects stay. A file whose bytes changed
replaces its object, and its generation counts the changes.

The readers (class `fleet.transcripts`, `auth.TranscriptsClass`) read the files of a session that
is theirs (`fleet_session_owners.principal`), whichever machine wrote a file last. A reader is the person,
signed in themselves; an access token of theirs of scope `transcripts` (`auth.TranscriptsScope`,
Settings › Access & security › Tokens), which reaches these routes and nothing else, in every mode; or a service
credential whose caller the person granted. A grant is a row of `fleet_transcript_grants`; there is
none by default. Everyone else is 403 `not_granted`: the agent and the fleet chat server unless
granted, a `read` or `write` token, and anyone signed out. A `fleet` token is 403 `out_of_scope`
here: it writes and never reads back. A session that is not the reader's person's is a 404
(`unknown-file`) or missing from the list.

| Route | Answer |
|---|---|
| `GET /api/v1/fleet/sessions?machine_id=&session_id=&updated_since=&after=&limit=` | `{sessions: [{session_id, files: [{path, kind, media_type, machine_id, generation, uploaded_bytes, file_sha256, updated_at}]}], more}`, by session id after `after` (a session id), at most `limit` (100, at most 500) |
| `GET /api/v1/fleet/sessions/{session_id}/files/urls?path=` | `{session_id, file, objects: [{offset, size, sha256, key, url, expires_at}]}`: a presigned GET of each object of the file's current generation, good for 10 minutes. A URL is a bearer credential for its object |
| `GET /api/v1/fleet/sessions/{session_id}/files/content?path=&offset=` | the bytes and `X-Fleet-Generation`; a transcript from `offset` (416 `offset-past-end` past what core holds), so a consumer follows it as it grows and sees the generation change when it starts over |

Every file is served inert on the API's origin, since its bytes are other sessions' and tools'
text (#8612's security review): `Content-Disposition: attachment`,
`Content-Security-Policy: sandbox; default-src 'none'` and `X-Content-Type-Options: nosniff`. A
transcript is `application/x-ndjson`; a file is its stored media type only when that is one of
`image/png`, `image/jpeg`, `image/gif`, `image/webp`, `text/plain`, `application/json`,
`application/x-ndjson` and `application/pdf` (`files.go` `inertTypes`), else
`application/octet-stream`. The type fleetd gave is stored as given and never answered
otherwise. A presigned GET carries the same type and `attachment` as S3's signed
`response-content-type` and `response-content-disposition` overrides (`blobstore.Served`).

A caller of the class `person` (anyone else is 403 `not_a_person`, in every mode) also
sets and clears the archive mark, `PUT /api/v1/fleet/machines/{machine_id}/sessions/{session_id}/archived`
`{archived}` (on a machine of theirs, else 404 `unknown-session`), refreshes one session's files,
`POST …/sessions/{session_id}/refresh` (the same machines), lists the ended sessions of their machines,
`GET /api/v1/fleet/ended-sessions?archived=&machine_id=&q=&limit=` (#11414; `q` finds them by id, name,
summary, repository, directory, branch or machine, archived or not unless `archived` is given, #11597; `counts` is how many are `open` and `archived` past the
page too, #11662), and manages the grants:
`GET /api/v1/fleet/transcript-grants`, `PUT` and `DELETE …/transcript-grants/{caller}` (idempotent;
`fleet-rotator` is 422 `write-only`). A machine sets and clears the mark of its own sessions
too (`fleetd archive` and `fleetd unarchive`, #11410):
`PUT /api/v1/internal/crud/fleet-rotator/machines/{machine_id}/sessions/{session_id}/archived`
`{archived}`, for the token that registered the machine, with that token's person as `archived_by`.
Both routes refuse to archive a session that still runs on the machine (409 `session-live`), and
the session's next live row clears the mark. With `{archived: true, when_ended: true}` they keep the
ask instead (#11802, `internal/fleet/archive_ask.go`; the answer's and the touches' `archive_asked_at`), and the
session is archived when its row ends. `{archived: false}` ends the ask, and so does a run of the
session in a new process after that archive. Before the migration it is 503 `not-migrated`. The mark is ScadBuddy's alone: it does not archive the
session on claude.ai.

The transcripts are indexed for keyword search (#8632, `internal/fleet/search.go`): the workflow
`FleetTranscriptIndex`, which a Temporal Schedule starts each minute on the `fleet` queue, reads each
chunk of the transcripts' current generations once, the newest first, and keeps its texts in
`fleet_transcript_texts`: messages whole up to 32 KiB, and the start and the end of a tool call's input
and of a tool's result, 8 KiB together. Texts are redacted (`internal/credshape`) before they are kept.
`fleet_transcript_text_chunks` records what is indexed; a chunk that could not be read is tried again
after an hour. A row's `version` is how its texts were read (`searchTextVersion`): a run looks through the texts of an
older version first (`renew`) and reads again those that can hold a part of a credential, whose snippet is
`[redacted]` until then: a text with `[redacted]` or a cut (a long tool result) too. A search misses such a text from
`renew` until the index reads its chunk again, so matches can go missing for a while after a new version. Both tables are derived: delete their rows and the index is built again. A deleted or
rewritten transcript is found no more at once, and the next run deletes its texts. So does
the run after a sweep that deleted some of a session's blobs and stopped (`deleteSession`): a chunk whose blob
is gone is neither indexed nor waited for. On 151 MB of
transcripts from one machine the table and its indexes took 33 MB before joined words (`files.go`) were
indexed too, which added 30% (measured 2026-12-25, Postgres 18).

Archiving also asks the machine for the session's unsent files (#11410, `internal/fleet/archive_push.go`):
it writes a row of `fleet_archive_pushes` in place of the session's earlier one. A refresh writes the
same row and sets no mark, for a session that is live or ended, archived or not, and for one whose
uploads the retention deleted. fleetd compares the session's files with what core holds again before
it sends the missing ones, so a refresh also restores what core lost, while the files are on the
machine. fleetd reads
`GET …/fleet-rotator/machines/{machine_id}/archive-pushes?after=&limit=` (`{pushes: [{id, session_id}], more}`,
the sessions with a push whose files are not all sent) and answers
`PUT …/archive-pushes/{push_id} {files, unsent}`: how many files the session has on the machine and
how many of them core does not hold. A session whose uploads the retention deleted after that answer
is not listed, so fleetd does not send them again. A push whose mark was cleared, or that a new archive or refresh replaced,
is 404 `unknown-push`. Where a push stands is `push: {asked_at, answered_at, files, unsent}` in the
archive's and the refresh's answer, in `GET …/fleet-rotator/machines/{machine_id}/sessions/{session_id}/archived`
(what `fleetd archive` waits for), on a row of the ended sessions and on a host of the
touches read; the last three are null until fleetd answers. A machine that is off never answers, and
its sessions can be archived all the same.

Core archives a session itself once it has been over for a day (#11820, `internal/fleet/auto_archive.go`):
each retention sweep takes the ended, unarchived rows whose `last_seen` is older than `ArchiveAfter`, the
oldest first and at most 500 (`autoArchiveBatch`), with `archived_by` `fleet`. It goes by the end because an
archive in Claude leaves nothing on the machine that says so. It asks the machine for the session's files as above,
unless the machine's count of unsent files (`internal/fleet/unsent.go`) is newer than the row and names none that fleetd can
send, or the retention deleted the session's uploads. A session that a person unarchived (`unarchived_at`) is left out
until it runs again. Before that column's migration it archives nothing. The sweep's result counts them (`archived`).

Core also keeps, for every session, how many of its files are only on its machine (#11588,
`internal/fleet/unsent.go`), because it never sees a file that was not sent. fleetd counts after an
upload pass and tells the sessions whose count changed:
`PUT …/fleet-rotator/machines/{machine_id}/unsent-files {sessions: [{session_id, files, unsent, held}], done}`
(at most `unsentMax` sessions a write; `held` of the unsent ones are not sent as they are: too large, refused, or
swept). It answers `{unknown}`, the sessions named that the machine has no row of yet. Only a session
with an unsent file keeps a row (`fleet_session_unsent`), and `done` sets when the machine last told
(`fleet_unsent_counts`). fleetd reads what core holds with `GET …/unsent-files?after=&limit=`
(`{sessions, more}`) at its start, so a restart writes only what differs. Both are 503 `not-migrated` until the
API has applied the tables' migration. A person sees it as `uploads: {counted_at, files, unsent, held}` on a row of the
ended sessions, on a host of the touches read, and for the live sessions of their machines in
`GET /api/v1/fleet/uploads` (`{uploads: [{session_id, machine_id, uploads}]}`, class `person`).
`counted_at` is null while the machine never told: nothing is known then. `files` is null when every file was sent.

A person reads fleet chat with names here (#11663, #11664, `internal/fleet/person_chat.go`), as no agent. Class `person`:
`GET /api/v1/fleet/chat/channels` (each with its `members` and `running` counts and its `last` message, cut to 160
characters), `GET /api/v1/fleet/chat/members?channel=` and
`GET /api/v1/fleet/chat/messages?channel=&from=&q=&before=&limit=` (`from` a session's id, `q` words that all must be in the
text). By the rule of a session's transcript: `GET /api/v1/fleet/sessions/{session_id}/chats` (`{channels, direct}`, each channel
with the session's `posts`) and `GET …/sessions/{session_id}/chat?direct=&q=&before=&limit=`, what the session sent, the direct
messages to it and the posts that name its handle. A direct message between two other sessions never shows. A sender is
`{handle, session_id, name, git_remote, cwd}`, from its session's newest row, also once that ended.

The ended sessions are `{sessions: [{session_id, machine_id, hostname, name, summary, cwd, git_branch,
last_seen, archived_at, push, uploads}], more, unsent}`, a row per session and machine (`unsent` counts the
archived ones asked for their files at least `pushSlow` ago and not all sent): with `archived=true` the archived
ones, the latest archived first, else the others, the most recently seen first; at most `limit` (50,
at most 200), `more` past that.
The area needs the KEK (the store's S3 secret is sealed) and an `s3` store.

#### Recorded shells (#11495)

A person opens a shell, or runs one command, on a machine from the Fleet page, and it is recorded
(`internal/fleet/shell.go`, `shell_record.go`, migration `20261224T0013Z_fleet_shells.sql`, spec
`docs/superpowers/specs/2026-12-23-fleet-machine-shell-design.md`). The stored setting
`fleet_tmux_shell` gates it, off by default and changed only by a person, with the person check of
the tmux commands. The routes take only a person signed in themselves: they set no `PersonAlso`.

- `POST /api/v1/fleet/machines/{machine_id}/shells {dir?, command?, record_input?}` writes the
  shell. `dir` is one of the machine's known directories (422 `unknown-dir`), else the home
  directory. `command` takes a send's rules; with none it is the login shell. A machine has at most
  `shellsRunningMax` that have not ended (409 `too-many-shells`). Nothing runs until its terminal opens.
- `GET /api/v1/fleet/shells?machine_id=&archived=&before=&limit=` lists the shells the person may read, the
  newest first (`archived` gives only the archived ones or only the others, and `counts` says how many
  are `open` and `archived`), and `GET …/shells/{shell_id}` reads one. The person who opened a shell reads it, and
  the person whose token registered its machine; for anyone else it is 404 `unknown-shell`. `state`
  is `opened`, `expired` (it did not start within `shellStartWithin`), `running`, `unreachable`
  (unheard for `shellSilentAfter`) or `ended`, with `end_reason` `exited`, `stopped`, `closed` (tmux
  or the machine ended it) or `lost`.
- `GET …/shells/{shell_id}/terminal?cols=&rows=` (WebSocket) is a live terminal, as a session's
  below its gate: the setting, the person check and a shell that has not ended, checked again every
  `terminalRecheck`. Its `open` on the control socket has `shell: {start, dir}`, and its `session_id`
  is the shell's id, as in `fleet_terminals` and the audit (with `shell: true`). It ends with
  `shell-ended` when the shell does, and with `fleetd-too-old` on a machine whose fleetd knows no
  shells.
- `POST …/shells/{shell_id}/stop` asks it to end; its recorder hears that at its next send. It
  needs no setting. `DELETE …/shells/{shell_id}` deletes one that does not run (409
  `shell-running`), its recording first.
- `PUT …/shells/{shell_id}/archived {archived}` (#11802) sets or clears the archive mark
  (`archived_at`) of one that does not run (409 `shell-running`) and answers the shell. It keeps the
  recording. A lost shell that runs again loses the mark. Before the migration it is 503
  `not-migrated`.
- `GET …/shells/{shell_id}/recording` streams the recording, asciicast v3
  (`application/x-asciicast`), what a running shell has so far. `?download=1` names it as a file.

fleetd's recorder, with the machine's own token, uses two routes under
`…/fleet-rotator/machines/{machine_id}/shells/{shell_id}`. `POST …/start {cols, rows}` answers
`{command, record_input}` once (409 `shell-started`) after the setting and the person check pass
again. `POST …/recording {offset, text, missing, end?}` appends whole lines and answers `{bytes,
stop}`: the same bytes sent again are stored once, and other bytes at an offset core holds are 409
`shell-offset`. The parts are blobs of kind `fleet_shell` at
`fleet/shells/<id>/<offset>-<size>-<sha>.cast`, in plain text; small ones are merged.

Each open, stop, archive, delete and read of a recording is audited (`fleet.shell-open`, `-stop`,
`-archive`, `-delete`, `-recording`), a command by its length and SHA-256. The bus event `fleet.shell` has the
shell's and the machine's id and an `action`: `opened`, `started`, `ended`, `archived`, `unarchived` or `deleted`. No event,
audit row, log or metric holds a command, output or input. The metrics are
`scadbuddy.fleet.shells.*`.

##### Snippets

A person's saved commands for these shells (`internal/fleet/snippets.go`, migration
`20261224T0055Z_fleet_snippets.sql`). Only their owner sees them, and the routes take only a person
signed in themselves. Core runs none: the page types a picked one into the shell's terminal.

- `GET /api/v1/fleet/snippets` lists them, the most used first. `POST` writes one, and `PUT` and
  `DELETE …/snippets/{snippet_id}` change and delete it (404 `unknown-snippet`): `{name, command,
  note?, run_now?}`. `run_now` is true unless given; false means that a pick only fills it in,
  which is refused for a command of several lines (422): the page cannot fill one in. Two of one
  person's names never differ only in case (409 `snippet-name`), and a person keeps at most
  `snippetsMax` (409 `too-many-snippets`).
- `POST …/snippets/{snippet_id}/used {ran?}` counts a pick, `ran` false when it was only filled in.

The bus event `fleet.snippet` has the snippet's id and name and an `action`: `created`, `updated`,
`deleted` or `used` (with `ran`). A create, change and delete is audited (`fleet.snippet-create`,
`-update`, `-delete`), the command by its length and SHA-256. The metrics are
`scadbuddy.fleet.snippets.operations` (by `operation`, and `ran` on a use) and
`scadbuddy.fleet.snippets.saved`; no label names a person or a snippet.

#### Remote desktops (#11898)

A person sees and uses a computer's desktop over RDP or VNC from the Fleet page
(`internal/fleet/desktops.go`, `desktop_connections.go`, migration
`20261226T0301Z_fleet_desktops.sql`). The desktop service (`tools/go/fleetdesktop`) holds each
connection and answers the picture as MJPEG; core checks the person, keeps the connections they
saved and passes the picture and their input on. `SCADBUDDY_FLEET_DESKTOP_URL` names the service's
pods, a comma list of `https` base URLs in a fixed order: a desktop's id starts with its pod's place in it.
`SCADBUDDY_FLEET_DESKTOP_TLS_DIR` is a directory with core's client certificate (`tls.crt`, `tls.key`), by which
the service knows core, and the CA of the service's (`ca.crt`), by which core knows the service before it
sends a password (`desktop_tls.go`). Core reads them for each connection. Unset, the routes
answer `desktops-unset`.
The stored setting `fleet_desktops` gates it, off by default and changed only by a person. The routes
are in area `fleet-logins` and take only a person signed in themselves: they set no `PersonAlso`.

- `GET /api/v1/fleet/desktops` answers `{enabled, available, complete, connections, desktops}`:
  whether the setting is on, whether a service is set up, whether each of its pods answered, the person's
  saved connections and their open desktops. Every fleet machine the person may command is a
  connection from the start, with `id` null, `machine_id`, and the address its fleetd reported, else its
  hostname.
- `POST /api/v1/fleet/desktops {protocol, host, port, username?, domain?, password?, certificate?, width?,
  height?, quality?, save?}` opens one and answers `{desktop, connection}`. `save` (`{id}`, `{machine_id}`
  or `{name}`) keeps the connection once the desktop is open; a `name` you have for the same place is that connection. A refusal's `reason` is `desktops-off`,
  `desktops-unset`, `desktops-unreachable`, or the service's own (`login-failed`, `unreachable`, …).
  `certificate-changed` carries the machine's new `certificate`: the open with it accepts it. With no
  `certificate`, the one of a saved connection to the same place counts.
- `GET …/{desktop_id}/picture` streams `multipart/x-mixed-replace` JPEG frames for an `<img>`,
  `GET …/{desktop_id}/still` is one JPEG, and `DELETE …/{desktop_id}` ends the desktop, with the setting
  off too.
- `GET …/{desktop_id}/input` (WebSocket) takes the page's pointer, keys and text, from ScadBuddy's
  own origins only, and answers the desktop's state. The caller and the setting are checked again
  every `terminalRecheck`, as the picture's are.
- `POST …/connections`, and `PUT` and `DELETE …/connections/{connection_id}`, save, change and delete
  a connection: `{name, protocol, host, port, username?, domain?}`, with `machine_id` on a create for what
  the person changes of a machine's (deleting it goes back to the machine's own). Reasons:
  `unknown-connection`, `connection-name`, `too-many-connections`, `unknown-machine`.

A password goes to the service and is in no row, event, audit, log or error. Each open, refusal and
close, and each change of a connection, is audited (`fleet.desktop-open`, `-refused`, `-close`,
`-connection-save`, `-connection-delete`) with the host, the port and the user name. The bus event
`fleet.desktop` has an `action` (`opened`, `closed`, `saved`, `deleted`) and a name.

#### The session page's reads (#9414)

The same readers (class `fleet.transcripts`) read a session as the Fleet session page shows it
(`internal/fleet/session.go`, `sessionlog.go`, `touches.go`). Another person's session is 404
`unknown-session` (or `unknown-file`).

| Route | Answer |
|---|---|
| `GET /api/v1/fleet/transcripts/search?q=&session_id=&machine_id=&kind=&since=&until=&after=&limit=` | `{matches: [{session_id, name, hostname, cwd, path, uuid, cursor, at, kind, tool, snippet}], next, waiting_chunks, failed_chunks}` (#8632): the texts of every session the caller may read that hold each term of `q` (at most 200 bytes and 10 terms; `"a phrase"` is one term) as typed, in any letter case, from a word's start, the newest first, at most `limit` (20, at most 100). `kind` is `person`, `assistant`, `tool_call` or `tool_result`. `next` is the `after` of the next page. `cursor` is the events route's, so `before=<cursor>` reads the match in its place. `waiting_chunks` counts the chunks not read yet, and `failed_chunks` those that could not be read or kept, which are tried again after an hour. A search past 10 s is 422 `search-too-broad`; before the migration it is 503 `not-migrated`. The agent's credential serves many principals, so its search names the one that asks in `on_behalf_of` and covers only the persons who let that principal (403 `not_granted` when none did), whatever `fleet_transcript_grants` says |
| `GET` and `PUT /api/v1/fleet/search-readers` (class `person`) | `{readers}`, the assistant principals (`user:<issuer>#<sub>`, `token:<id>`, `oidc:<issuer>#<sub>`) the person lets search and read their sessions, never one shared by callers who are not signed in (422); `PUT {reader, allowed}` adds one, or takes it back with `allowed: false` |
| `GET /api/v1/fleet/sessions/{session_id}/events?path=&after=&before=&limit=` | `{session_id, path, generation, events, next, more, restarted, uploaded_bytes}`: a page of the transcript's events after the cursor `after` (none: from the start), at most `limit` (100, at most 500; a page ends on a line, so it may hold a few more, and stops after 16 MiB of transcript). `path` is `transcript.jsonl` (the default) or a subagent's `subagents/agent-<id>.jsonl`. A cursor is `<generation>:<byte offset after a line>`, so a cursor stays good as chunks come; a cursor of another generation starts over at 0 with `restarted`, one past the end is 416 `offset-past-end`. With `before` (a cursor, or `end`) and no `after`, the page is the last `limit` events that end there, oldest first, and holds `prev`, the `before` of the page before it, and `earlier`, whether older events are left (#11673); a cursor of another generation, or past the end, reads from the end |
| `GET /api/v1/fleet/sessions/{session_id}/touches` | `{session_id, touches: [{path, tool, count, first_at, last_at}], more, refs: [{repo, number, count, first_at, last_at}], hosts: [{machine_id, hostname, cwd, worktree_root, git_remote, git_branch, git_head, config_dir, tmux_pane, kind, entrypoint, status, credential_id, credential, live, archived_at, archive_asked_at, first_seen, last_seen, rotations: [{id, rotated_at, reason, from_credential, to_credential, verified_at, check, remote_control}], rotations_more}], pending_chunks, claude_session, cost_usd}`: the latest touches first (at most 2000, `more` past that), the `owner/repo#N` the session named, and where it ran. A login (`credential`, `from_credential`, `to_credential`) is a fleet credential's `{id, name, kind, last4}`, null for an agent-only or removed one. `rotations` are the host's config dir's on its machine, the latest first (at most 20, `rotations_more` past that); `check` is this session's `{session_id, result, at}` of the rotation's continue check, and `remote_control` its `{session_id, result, at}` of fleetd's `/remote-control`; each is null when the rotation names none for the session |
| `GET /api/v1/fleet/sessions/{session_id}/touches/edits?file=` | `{session_id, file, edits: [{path, tool, old, new, truncated, at, source, cursor, tool_use_id}], complete}`: the changes the Edit, MultiEdit, Write and NotebookEdit calls asked for of `file`, oldest first, from their input (a Write's `old` is empty), read from the transcripts that edited it. At most 200 changes and 64 MiB of transcript; `complete` is false when it stopped early |

The agent's tools read a session through routes of their own (#11773, `internal/fleet/assistant_reads.go`, class
`crud.agent`, area `fleet-files`): `GET /fleet/sessions/{session_id}/events`, `touches`, `edits`, `files`, `file`, `chats`
and `chat`, and `GET /fleet/ended-sessions`. Each takes `on_behalf_of` and
the page route's query without its word filter `q` (422): a match on text that the answer redacts would tell what it holds.
It covers the persons
who let that principal (`search-readers`), never those who granted the agent service alone. The page's handlers answer,
without the hosts' logins. Each text is redacted, and one with a control or an invisible character is withheld whole, since
a credential can hide around it (`safe`); both before a text is cut (`parseFor`, `shownPreview`). `file?path=&offset=` is a session file's text, redacted whole and then cut in
pages; a file with such a character, or that is no text, is 422 `not-text`. `path` is a path as the answers show it: one whose
credential is redacted is not found by its real name, and two files shown alike are 409 `ambiguous-path`.

`unredacted=true` (#11815) on the page's `events` and `touches/edits` shows a session's reader the texts as they are. The
agent's reads, and `GET /fleet/actions/{id}` for a command's output, do so for `approval=<id>` (#11837): an `ai_approvals` row
that this asker (its kind and id) used for this tool within `approvalFresh`, approved in the browser by a person signed in (403
`approval-not-used`, `approver-signed-out`), for this very call: core makes the tool's input again from the path and the query
(`approvedInput`) and compares its hash with the row's, so another session, action, file or page is 403 `approval-mismatch`,
and the same call may come again. A read then covers that person's sessions alone, and a command's output
needs a person who may read the shell on its page (403 `approver-not-owner`); its audit row is theirs. Nothing is
withheld then, and `file` pages through the bytes of any file, a transcript too (`offset`, `next` and `bytes` count
bytes). The agent has such an approval only for a call that a person approved (`agent/src/tools/pinnedOutward.ts`).
The search takes no `unredacted`: its index holds no credential of a shape `credshape` knows. Read around a match's
`cursor` instead.

An event is `{cursor, kind, uuid, at, …}`: `person` (`text`; `queued` for a message typed while
the session was busy), `assistant` (`text`; thinking is left out), `tool_call` (`tool_use_id`,
`name`, `summary`: the command's first line, the file, the pattern or the description; `edits`
for an editing call), `tool_result` (`tool_use_id`, `text` capped at 2 KiB, `is_error`, and
`subagent: {agent_id, path}` when the call started a subagent, matched by the result's
`toolUseResult.agentId`) and `notice` (a compaction). Every other line is left out. Texts are
capped (`truncated`) and redacted: core holds no list of a session's secrets, so `redact.go`
`shapes` replaces the shapes credentials have (provider keys and tokens by their prefixes,
ScadBuddy's own token prefixes, JSON Web Tokens, private key blocks, an Authorization header's
value, and a value whose key names a secret) with `[redacted]`. A secret of another shape is not
found; the raw bytes of `files/content` and `files/urls` are not redacted.

The touches index (migration `20261201T1602Z_fleet_session_touches`) keeps, per session, each
path a Read, Edit, Write, MultiEdit or NotebookEdit named and each file operand of a Bash
command beyond doubt (`sessionlog.go` `bashPaths`: a command of `fileCommands`, a word with no
quote, glob, variable or redirection, and a slash or a dot), with the tool, a count and the
first and last time
(`fleet_session_touches`, no file bytes), and each `owner/repo#N` or GitHub issue or pull
request URL a person's message, the assistant's text, a Bash command or a pull-request link
entry named (`fleet_session_refs`). Each transcript chunk is counted once, by its blob key
(`fleet_session_indexed_chunks`): its commit counts it after it answers, off the request, and
the touches read first counts up to 4 chunks of the session that no count reached and answers
how many remain (`pending_chunks`). That read is the backfill of the chunks stored before the
migration, one session at a time as it is opened. A transcript rewritten as a new generation is
counted again.

The touches read also answers what the session's own transcript says of it (#11881, `internal/fleet/facts.go`,
`fleet_session_facts`): `claude_session`, its id on claude.ai (`session_…`), from the last `bridge-session` entry, which
Claude Code writes while Remote Control is on, and `cost_usd`, the `totalCostUSD` of the last `cost-state` entry, which it
writes as its process ends. An entry that names another session is left out. Core reads each chunk of `transcript.jsonl` once, in order, at the
same two moments, and `pending_chunks` counts the ones left here too. Both are null until a transcript of the
session has such an entry; one written again as a new generation keeps the last values until its own entries replace them.
The entries and their fields are as read in one machine's transcripts (Claude Code 2.1.358, 2026-12-25).

Each commit (a transcript chunk or a file) publishes the bus event `fleet.session_files`
`{session_id, path, generation, uploaded_bytes}` on the topic `fleet:session:<session_id>`,
after the commit. The realtime socket (`internal/realtime/fleet.go`) lets a person signed in
themselves follow that topic for a session of theirs only, read at each subscribe, and, while
the person routes' `anonymous` entry is on ("The person class"), an anonymous socket from
ScadBuddy's own origin the stored principal's sessions; a token's or
a device's socket follows none. It counts against the same per-frame cap as a device call's
topic (`MaxCallTopics`).

#### Retention (#9617)

Core keeps fleet uploads forever unless a setting limits them, and then deletes the oldest
(`internal/fleet/retention.go`). The workflow `FleetUploadRetention`
runs one activity, `fleet.sweep_uploads`. The Schedule `scadbuddy-fleet-upload-retention-<queue>`
starts it every 30 minutes (`RetentionEvery`) on core's fleet worker (queue
`SCADBUDDY_TEMPORAL_TASK_QUEUE_FLEET`), with one run at a time. Core keeps the Schedule while
`SCADBUDDY_CORE_AREAS` names `fleet-files` and a Temporal address is set.

Two stored settings set the limits (Settings › System › Administration, "Advanced: fleet upload
retention"). Each sweep reads them again:

- `fleet_uploads_max_age_days`: an ended session whose last upload is older than this is deleted.
  No row, `null` and 0 are no limit.
- `fleet_uploads_max_total_bytes`: while the fleet's `store_blobs` rows of kinds
  `fleet_transcript`, `fleet_file` and `fleet_shell` hold more than this, the oldest ended sessions and shells are deleted.
  No row, `null` and 0 are no limit.

A value that is not a whole number of at least 0 is logged and is no limit. With both limits off a
sweep deletes nothing.

Each sweep first ends every `live` row of `fleet_session_hosts` whose `last_seen` is older than
`LiveFor` (30 minutes, `internal/fleet/stale.go` `EndStaleLive`, #9634), as fleetd's send of an
ended session would: `live` false, no `tmux_pane`, the other facts kept. fleetd sends each live
row again every `--refresh` (5 minutes by default), so such a row is a session its machine no
longer reports: one that ended with no transcript to report as ended, one that ended while fleetd
was down, or a machine that went away. fleetd's next send of a session still running makes its row
live again. The activity's result counts them (`ended_live`).

The sweep takes the recordings of machines' shells (#11495, "Recorded shells") under the same two
limits, together with the sessions: whichever is oldest goes first, by the end of the shell, and a
shell that runs is never deleted. It first ends each shell whose recorder it has not heard for
`shellLostAfter` (24 hours) as `lost`, and it finishes a shell's delete that broke off, also with
both limits off. The result counts them (`shells`, `lost_shells`).

The sweep deletes whole sessions, oldest last upload first: every object under
`fleet/sessions/<session>/`, its `store_blobs` rows (`blobstore.Blobs.DeleteNamed`: the S3
object by a presigned DELETE, then the row; a 404 is a delete done) and its `fleet_session_files`
rows. A session that a machine reports live is never deleted, but its bytes count toward the
size limit. Before it deletes, the sweep records the session in `fleet_swept_sessions` (migration
`20261203T2312Z_fleet_swept_sessions`); that row's `bytes` is the bytes of the session's blobs
that sweeps deleted, summed over every sweep of it. The sweep checks again before each blob,
and when it deletes the upload rows, that no machine reports the session live; a session that
turns live meanwhile keeps what is left of it, with its upload rows. The activity heartbeats
after each blob. A run stops after 8 minutes (`retentionBudget`) and the
next run goes on. Each step is idempotent, so a retried or repeated run deletes nothing twice.

fleetd still holds the session's files and would upload them again. The caller `fleet-rotator`
reads `GET /api/v1/internal/crud/fleet-rotator/machines/{machine_id}/swept-sessions?after=&limit=`,
which answers `{sessions, more}`: the swept sessions the machine has a host row of, with no upload
since the sweep, by session id after `after`, at most `limit` (1000, at most 10000). fleetd sends
no file of a session on that list while the session has ended (`tools/go/fleetd` README). An
upload after the sweep (the session ran again, or a refresh or an archive asked for its files) takes
the session off the list. While both limits are off the list is empty, so fleetd sends the sessions
an earlier sweep deleted again, as far as their files are still on the machine.

Metrics: `scadbuddy.fleet.uploads.swept.sessions` and `scadbuddy.fleet.uploads.swept.bytes`
(counters of what the sweep deleted) and `scadbuddy.fleet.uploads.bytes` (a gauge of the fleet
uploads' bytes, read by each sweep). `scadbuddy.fleet.uploads.sessions` (`ObserveUploads`) is a gauge
of each `machine`'s ended sessions by `state`: `stored` (core holds bytes of the transcript),
`deleted` (a sweep deleted them and they are not back), `no_transcript` or `unsent`. Each replica
reads it at most every 5 minutes. The store's usage by kind is Python's
`scadbuddy_store_bytes{kind}` and `scadbuddy_store_max_bytes`.

### The person class

A `person` route takes a person signed in themselves (`auth.Caller.SignedIn`: a `login` or
`break_glass` session cookie, or a front-door caller, #9444, with `X-ScadBuddy-Request: 1`). On a route whose `auth.Route` sets `PersonAlso` (the fleet
routes `fleet_logins` `FleetLoginRoutes`, `fleet_forget` `ForgetMachineRoutes`, `fleet`
`RescanPublic`, `TmuxPublic` and `Files.Public`, and the Fleet page's forward `fleetProxy`), the stored setting
`person_routes_also_allow` (#9412, Settings › System › Administration; empty by default) may also name
`delegated` (a delegated session: the browser the assistant drives for its person),
`write_token` (a person's access token of scope `write`) and `anonymous` (#9453: a caller with
no credential). Every other `person` route, Python's among them, ignores the setting.
No value lets a service, or a `read`, `fleet` or `transcripts` token through. `delegated` also opens
"The assistant's actions", each of which a person approves.

An anonymous caller passes only as the principal the stored setting `person_routes_anonymous_as`
names (a JSON string). No client writes it: Python's settings route (`api/settings.py`
`_person_routes_by_a_person`) stores the principal of the person signed in themselves who saves
`anonymous` (a break-glass session's is `user:break-glass#break-glass`, which on prod owns the
fleet tokens: measured with psql on 2026-12-01), clears it when `anonymous` goes, and refuses
either setting to every other caller, an anonymous one included, so the allowance never widens
itself. With no such principal, `anonymous` lets no one through. The gate (`Resolver.personCaller`) puts that principal on the anonymous caller of a
route that sets `PersonAlso`, and only when the request carries `X-ScadBuddy-Request: 1` or the
route is a scriptless GET, so another site's page cannot act as it. The `fleet.transcripts` read
routes (`Files.Public`'s reads) set `PersonAlso` too, and `fleet` `readers` takes their reader
from `auth.FleetReader`: a person signed in themselves, their `transcripts` token, or that
anonymous caller. The realtime socket reads the same two settings with `Resolver.AnonymousAs`
for an anonymous handshake whose `Origin` is exactly the public URL's origin or a
`SCADBUDDY_ALLOWED_ORIGINS` entry (`ownOrigin`; the socket's loopback shortcut does not apply; a socket carries no request
header; `realtime.Socket.anonymousReader`), and again at each `settings.changed` and resync,
when a changed or withdrawn principal drops every `fleet:session:` topic it followed
(`anonymousReaderLive`) and, when it followed one, closes the socket with
`FleetAccessChanged`, so the page reconnects and subscribes again as the new principal. Anyone who reaches core past the front
door then has that principal's fleet powers; nothing else changes for an anonymous caller. The rule is `internal/auth/person.go` (`PassesPerson`, read by `WouldRefuse`), held to
Python's `auth/routes.py` `would_refuse` by `backend/tests/fixtures/auth-vectors.json`
(`person_also`). The gate reads the setting only for the caller of a route that sets
`PersonAlso` when an entry names that caller, and puts it on the request (`PersonAlsoOf`). The fleet routes' own checks (`fleet`
`person`, `fleet_logins`, `fleet_forget`) use the same rule. The route acts for the caller's
principal (a token's owner, the delegated session's person, the anonymous caller's named
principal), and the fleet's audit rows name the caller in `principal_label`: the principal,
`write token <id> of <principal>`, `delegated session of <principal>`, or `anonymous caller acting
as <principal>`.

Area `blobs` † (`internal/blobstore`, #7958) is a shared area: any service credential whose scopes
hold `crud.blobs` may call it, under `/api/v1/internal/crud/blobs`. The render worker holds that
scope (#8584, `auth/service_credentials.py` `SCOPES`): it stores its pieces and outputs here
(`backend/scadbuddy/store/api_uploads.py`, `SCADBUDDY_RENDER_BLOB_UPLOADS`). The print worker holds
it for its layouts (#10278, "A print worker's layouts" below). Python has no such routes. `POST /uploads` with `{kind, size, sha256, media_type}` answers
`{upload_id, url, headers, expires_at}`: the caller PUTs exactly the bytes to `url` with `headers`,
then `POST /uploads/{upload_id}/commit` answers `{key, sha256, size}`, the blob indexed in
`store_blobs` under its kind (again, the same answer). The kinds are an allowlist with a size each
(`blobstore.UploadKinds`): `tag_dump`, 64 KiB, and a render's `piece` and `output` and a mesh repair's `repaired` file (#10217), 256 MiB each
(`uploadMax`: the commit spools a blob to a file under `/tmp`, at most `stageSlots` commits at once, inside
core's 2 GiB `core-tmp`). Which of them a caller may begin is `blobstore.CallerUploadKinds`: the render
worker `piece`, `output` and `repaired` only, the print worker none, any other caller `tag_dump` only; the rest are a 422 `kind_not_allowed`.
Core's own `Put` also stores `scan_image`, 12 MiB
(a code scan's photo, #8155: a 12 MP phone JPEG is 3 to 6 MiB and a phone's PNG screenshot under
10 MiB, and `Put` holds the whole blob in memory), and a presigned upload refuses it
(`kind_not_allowed`): `Put` reads a photo's type from its bytes, a presigned PUT reads none. Only `store_backend` `s3` takes uploads: core reads the store's settings as
Python resolves them (the `settings` row, else `SCADBUDDY_STORE_*`, set even when empty, else the
default; the secret key opened with the KEK; path-style URLs, as botocore makes them for either
`store_s3_path_style`) and presigns the PUT itself, with the length, the type, the SHA-256 checksum
and the ACL `private` signed (Signature V4, pinned against botocore's answer in its tests). The PUT
goes to the upload's own staging object, `<prefix>/staging/<32 random hex>` (the storefront's
staging form, `store/s3.py` `staging_key`), never to the content key. The commit holds the
object's stage lock shared (`blob-object:s3:<sha256>`, a session lock on a connection of its own
outside the pool, at most 3 at once, a slot waited for at most 10 s; 6 tries of 5 s, then 503
`store_busy`, as `StageHold`). Each of its reads streams and is hashed as it goes; none holds a blob
in memory. It reads the content object: one that is there is never written, as
`store/s3.py` `upload` does not, and one that is not the key's bytes is a 409
`store_object_mismatch` (only a repair fixes it; Python's `_verified` answers 403 `ref_mismatch`), with nothing indexed (a row that named it stays as it was) and the staging
object kept, so the commit goes through once the object is repaired. Otherwise it reads the staging
object into a temporary file (at most one byte past the upload's size; a file it cannot write, such as
on a full `/tmp`, is 503 `store_busy`, the staging object kept), checks its size and SHA-256,
and PUTs that file's verified bytes to the content key, so a later PUT to the staging key changes nothing indexed; a staging object gone (another
commit of the upload took it) sends it back to the content object. Then it writes the row as
Python's `BlobIndex.put` does, with `verified_at`, as `mark_verified_in` sets it (`backend/tests/fixtures/blob-upload-vectors.json`,
which both sides' tests check), and deletes the staging object. One left behind (no commit, or a PUT
sent again after it) goes with the storefront's backstop, `sweep_staged`, a day old; Python's
unrecorded sweep takes content keys only. Any other backend is a 503 `not_configured`. The
upload's id is a ticket MACed under the KEK (HKDF label `scadbuddy:blobs:upload:v1`), so no row
stands for an upload: its URL lasts 15 minutes and its commit an hour more, and another caller's
commit of it is a 404. Refusals carry a `reason`: 422 `kind_not_allowed`, 413 `upload_too_large`,
507 `store_full`, 404 `upload_not_found`, 410 `upload_expired`, 409 `upload_not_received`, 422
`upload_mismatch`, 409 `store_object_mismatch`, 503 `store_unavailable` or `store_busy`.
A print worker's layouts (#10278, `layouts.go`): the print workers keep each file they lay out for a
printer as a blob of kind `layout`, so a worker reads the layout another worker made
(`backend/scadbuddy/bambuddy/shared_layouts.py`). The print worker's pod reaches the API and not the
store (`blobstore.LayoutCallers` names the source), so these bytes pass
through core and no URL of the store is given. `PUT /layouts/{name}` takes the bytes as its body, at
most `layoutMax` of them, with their SHA-256 in `X-Layout-Sha256`; `name` is the worker's
`layout_key`, 64 hex digits. Core spools the body to a file under `/tmp` (at most `layoutSlots`
bodies at once; a slot not free in time is a 503 `store_busy`, a body it cannot spool a 503
`spool_unavailable`), checks it against the
SHA-256 (422 `upload_mismatch`), stores it through `put` (below) and indexes it as the row
`print-layout-<name>`; it answers `{sha256, size}`, and the same again when it is sent again.
`GET /layouts/{name}` answers the bytes, with `X-Layout-Sha256` and `Content-Length`; core checks
them as they stream (`OpenKey`) and ends an answer whose object is other bytes short. No layout, or
one whose object is gone, is a 404 `layout_not_found`. Both routes take only a caller in
`blobstore.LayoutCallers` (the print worker), else 422 `kind_not_allowed` (test `TestARefusedLayout`). Nothing holds a layout in
`blob_refs`: a read sets the row's `touched_at`, and Python's content sweep (`store/content.py`
`sweep_content`, `SWEPT_KINDS`) removes a layout that nothing read for its grace.
A Go handler in core reads a blob in-process with `Blobs.OpenKey(ctx, key)` (a `store_blobs` key, the form Python's `blob_key` and `blob_refs` hold) or `Blobs.Open(ctx, kind, sha256)`. It adds no route. The read looks up the row, sends a presigned GET to the row's S3 object, waits at most a minute for its headers, and streams the bytes with their `Ref` for as long as the caller's context allows. The stream checks size and SHA-256 and ends with `ErrBlobMismatch` on a wrong object. A missing row or object is `ErrBlobNotFound`. A store that is not S3, or a row on another backend, is `ErrNotConfigured`.
A Go handler in core that took the bytes itself stores them with `Blobs.Put(ctx, kind, mediaType, body)`:
the kind's limit checked, then the bytes spooled to a temporary file and stored through `put` (below)
with the commit's row (`record`, with `verified_at`), the object PUT typed and private as a commit's is.
Like `PublishFile` and `PutContent`, it checks the store's caps only when it uploads, so the same bytes
stored again are never refused `store_full`.

`put` is core's one in-process write path (#8250): `Put`, `PublishFile` and `PutContent` all go
through it. Its `stage` checks every object it would use, the one a row names and the content
object alike, where Python's `store/s3.py` `upload` trusts one it finds: a GET that declares
another size is a mismatch with no byte read, else the object is read and hashed, within a minute
plus a second per MiB. A row-named object that is not the blob's bytes is logged and passed over,
so the content object is checked or written instead and the row moves to it. Only a content
object that is not the blob's bytes is a 409 `store_object_mismatch`, left as it is, with nothing
indexed, for every caller.

`Blobs.Claim`, `Blobs.PublishFile` and `Blobs.ReadFile` (#8137) are the rest of the store in process, for area `package-mirrors` (above). A publish goes through `put`: the bytes spooled and hashed, the object's stage lock held shared as a commit holds it, the object reused or stored, read and checked first and the caps checked when it uploads (`stage`, above), the row written by the caller's `indexer`, and the object removed again when that writes no row and no other row names it (`removeUnnamed`). It adds no route; the upload routes and their kinds are as above. `Blobs.Backend`, `Blobs.PutContent` and `Blobs.Fetch` (#8131) are ContentStore's backend name, `put` with no key then `touch`, and `stat` then `get`, for area `workspace`: a put goes through `put` too, its row written by `putIn` at `<kind>-<sha256>` in a transaction, and the object the key named before released when it was another of this store's (`release_replaced`); a fetch of a lost object forgets its row. They take any kind, `workspace` among them; the upload routes' kinds stay as above. Area `package-mirrors` answers a stored blob past its read bound (`ErrTooLarge`) as a 500 with reason `blob-too-large`, its key logged.
`internal/blobclient` is its Go client: `New(baseURL, token, tel)`, `Upload(ctx, kind, mediaType, body)`; each call to core may take 2 minutes, longer than a busy commit takes to answer `store_busy`.
Both sides trace their requests with `telemetry`'s `Transport`: each span records the method, the
status and the peer (`s3` for the store), never a URL, so a presigned query is never recorded. A
request to the store carries no trace context (`internal/httpx` `Outside`), as Python's S3 spans
send none.

The `fleet` area also serves caller `fleet-rotator` (scope `crud.fleet-rotator`, #8026):
`POST /api/v1/internal/crud/fleet-rotator/virtual-messages` `{sender, channel | agent, text}`
posts as a virtual sender (a row of `fleet_virtual_senders`, such as `rotator`): to a
channel's members, or as a DM to one agent by its handle. An unknown sender is a 404 (reason
`unknown-sender`). A `POST /messages` DM to a virtual sender's name is a 422 (reason
`virtual-sender`) whose detail is the sender's reject message. An inbox entry from a virtual
sender has its name as `from`.

Areas `inventory` and `inventory:read` (`internal/inventory`, #6949 K1) are caller `inventory`'s
(scope `crud.inventory`, minted in process by the API), under `/api/v1/internal/crud/inventory`.
Both have the same routes, all reads: `GET /operations/one?id=` (the id is a query value, since a
key holds `:`), `/kinds` (`?archived=`), `/kinds/{kind_id}`, `/kinds/{kind_id}/schema`, `/items`
(`?kind=&descendants=&q=&low=&archived=&compatible=&limit=`), `/items/{item_id}`, `…/lots`,
`…/units` (`?status=`), `…/estimate?qty=`, `/lots/{lot_id}`, `/units/{unit_id}`, `/moves`
(`?item_id=&lot_id=&unit_id=&order_item_id=&limit=`). Each answers the public route's JSON. There
is no write route. Area `inventory` also runs the inventory worker.

### The inventory worker

With area `inventory`, core runs a Temporal worker on the task queue
`SCADBUDDY_TEMPORAL_TASK_QUEUE_INVENTORY` beside its HTTP servers, and stops it with them
(`internal/inventory/activities`). Its client is lazy: Temporal out of reach does not stop core.
The worker asks Temporal's `CheckHealth` every 5 s until it answers, then builds a worker and
starts it. The SDK keeps a worker's first `Start` result, so after a failed start the next try
builds a new worker. At shutdown core stops the worker within the drain's 20 s. Each write of the inventory is one activity,
registered by its name: `inventory.KindCreate`, `…KindUpdate`, `…KindArchive`, `…KindRestore`,
`…ItemCreate`, `…ItemUpdate`, `…ItemArchive`, `…ItemRestore`, `…ItemKindChange` (the item moved in place to a kind of the same tracking, uom and special type, #9289), `…ReceiveLot`, `…ReceiveUnits`, `…ReceiveTerm` (a service term and its `covers` relations),
`…LotUpdate` (cost, place, note), `…LotAdjust`, `…BreakDown` (a lot into a lot of each content, #9288), `…Take` (a use, and an order's take), `…Count`,
`…UnitUpdate` (name, serial, received date, printer, place), `…UnitStatus`, `…GiveBack`, `…Recost`, `…Repoint`,
the kinds of move (#7925: `…MoveKindCreate`, `…MoveKindUpdate`, `…MoveKindArchive`, `…MoveKindRestore`, read by
`GET /move-kinds` and `/move-kinds/{id}`) and the moves of those kinds (`…LotMove`, `…UnitMove`, `…ItemMove`), and
the purchasing writes of K3 (#9006): `…SupplierCreate`, `…SupplierUpdate` (an archive and a
restore too), `…SupplierLinkBambuddy` (the Bambuddy pull's `link_bb_on`), `…OfferCreate`,
`…OfferUpdate` (with `archived`, an archive or a restore in the same write, R-K3-16), `…OfferArchive`, `…OfferRestore`, `…PriceAdd` and `…PriceDelete`. Their reads
are `GET /suppliers`, `/suppliers/stats`, `/suppliers/{id}`, `/suppliers/{id}/offers`,
`/suppliers/{id}/price-sheet`, `/items/{id}/offers`, `/items/{id}/prices`, `/offers/{id}` and
`/offers/{id}/prices`. Both offer lists take `after` (an offer's id; 409 `cursor_stale` when no
offer has it) and `limit` (1 to 500, every offer when absent), by SKU, and answer `total`
(#11027). The invoice writes are `…InvoiceCreate`, `…InvoiceUpdate`,
`…InvoiceLinesReplace`, `…InvoiceDelete`, `…InvoiceSetFile` (the blob key the API or the area
`invoice-file-uploads` stored, R-K3-9), `…InvoiceConfirm` (every line's stock, offer and price point in one transaction,
`store/confirm.go`) and `…InvoiceAmend` (a confirmed invoice's new lines and full header,
`store/amend.go`: the confirmed lines keep their allocated cost unless `respread` is set; the
answer lists each line's allocation before and after, and with `respread` each lot, unit and
spool whose cost changed), and their reads `GET /invoices` (`?supplier_id=&status=`, and `after` and `limit` as the offer
lists take them, in its own order),
`/invoices/review` (the confirmed invoices that miss lines, spec §6.7), `/invoices/{id}` and
`/invoices/{id}/candidates`, and `POST /invoices/{id}/candidates` (a read with a body: the
candidates of lines an amend will add, at the positions the amend gives them, #9277). An
amend's new line is received on the invoice's date unless it gives its own `received_at`; a
line's `received_at` dates its lot and its units. `…LineLinkSet` replaces an invoice line's links to any entities
(`store/line_links.go`); a confirmed expense line's links write their consumer rows in the
same transaction (a printer's maintenance event, an order's material cost entry with source
`invoice_line:<line id>`, logged on a closed order), and the confirm and the amend write them
again (`WriteConsumers`). Their reads are `GET /invoice-lines/{id}/links`, `/invoice-lines/{id}/invoice` (the invoice that holds the line),
`/invoice-lines/invoices?ids=…` (each line's invoice in one read, or null for a line that no
invoice holds; 1 to `routes/invoices.go` `LineInvoicesMax` ids, else 422) and
`/entities/{kind:ref}/invoice-lines`. The shopping list's writes are `…ShoppingAdd` (a row
of an item, an offer or free text; an item fills the text the body leaves out),
`…ShoppingUpdate`, `…ShoppingRemove` and `…ShoppingClear` (with `kind_id`, only the free text
rows and that kind's), over `store/shopping.go`. With `spool_types_only` in the body (the
`/filament/shopping-list` forwarder's), each of these writes keeps to the free text rows and the
rows of an item with a spool type: an add of another item is 422 `bad_shopping_ref`, a change
or a removal of its row 404 `shopping_item_not_found`, and a clear leaves its rows. The read
is `GET /shopping-list`
(`?status=`). A use, a retire or a count (`flow.Flow` `Consume`, `Count`, `Retire`) that
leaves an item with `shopping_auto_add` at or under its `low_stock` adds one pending row in
the same transaction, under a transaction lock of the item, unless a pending row of the item
is there (`store.ShoppingAutoAdd`). The purchasing metrics are `GET /metrics/purchasing`
(`?since=&until=`: each item's price per unit per supplier, currency and pack unit, the
confirmed invoices' spend per supplier and month, and their lines' allocated cost per item
kind), and `GET /cost-per-unit` (`?price=&tax=&shipping=&quantity=&pack_size=&uom=&currency=`,
per kg for `uom=g`, 422 `cost_too_high` at 10^8), both in `store/purchasing_metrics.go`.
Their recorded answers are in `activities/testdata/answers/purchasing/`.

- The input is `{key, actor, params, body}`: the idempotency key, the Actor object, the public
  route's path parameters, and its public body. The code reads `key`, never the activity id.
  A public write's activity id is `inventory.<Name>:<key>` (`store.ActivityID`, Python's
  `core_client.activity_id`; both test `internal/inventory/store/testdata/activity_ids.json`),
  so a key reused on another write runs as another activity, which the ledger refuses.
- The answer is `{status, body}`: the public route's status and JSON, or its problem. A refusal is
  an answer, so Temporal does not retry it. Only an infrastructure error (the database out of
  reach) fails the activity, and Temporal retries it. A bad actor fails it, not retried.
- Each activity is one `store.Write` under the caller `inventory` with `key`: an activity that runs
  twice writes once, and the same key with another input is 422 `idempotency-key-reused`.
- The record (`inventory_operations`, R-K1-22): before each attempt the worker's interceptor
  writes the row as `running` and sends `inventory_operation.changed` on `scadbuddy_events`
  (`publish.Notify`, a notice with no log row, as the agent's `ai_operation.changed`). The write
  ends the row (`succeeded`, or `failed` with the problem) in its own transaction, so the end
  commits with the stock write or not at all. An attempt that fails keeps the row `running` with
  `last_error`. A record write that fails is logged and counted
  (`scadbuddy_inventory_record_failures`); it never fails the activity. Each start first deletes
  the finished rows (`succeeded` or `failed`) that ended more than 8 days ago
  (`store.pruneOperations`, as `insertOperation` prunes `ai_operations`). A `running` row stays.
  The 8 days are longer than the 7 days that `crud_requests` keeps an `inventory` key, so a replay
  of the key and a read of its operation still find the row while the ledger keeps the answer.
- `GET /operations/one` reads a `running` row older than 60 s with Temporal (the activity's
  Describe, or the workflow's): one that Temporal closed without a result answers `failed` with
  the problem `inventory_activity_failed`. One that completed answers from its answer in
  `crud_requests` (`succeeded` with the result, or `failed` with the problem), or `failed` when
  there is none. The read writes nothing. An id with no row (its worker has not started the
  activity yet) is asked of Temporal under each activity type (`temporalx.Checker.Find`):
  scheduled or started reads `running`, closed reads its end as above, and an id Temporal does
  not know is 404 `operation_not_found`. A Temporal out of reach is 503 `inventory_unavailable`
  (`store.ErrTemporalUnavailable`), since the activity may still run.
- The SDK is `go.temporal.io/sdk`, at the version `tools/go/core/go.mod` pins (Standalone Activities on the client side,
  [`internal/internal_activity_client.go`](https://github.com/temporalio/sdk-go/blob/v1.53.0/internal/internal_activity_client.go)),
  with its OpenTelemetry tracing interceptor (`contrib/opentelemetry` v0.9.0) when traces are on.

Each of `browser-origins`, `bridge-tabs`, `pairings`, `mcp-tokens`, `plugin-packages` and
`plugin-feeds` also has a `:read` form, its GETs only. Area `package-mirrors`
(`internal/packages` `MirrorAreas`, #8137) reads and publishes in process through
`internal/blobstore`'s `Claim`, `PublishFile` and `ReadFile`, which are store/cache.py
`CachedBlobStore`'s `claim`, `publish_fresh` (with `expected=None`) and `read_file` on the S3
store only (any other `store_backend` is 503 `not_configured`); it needs `SCADBUDDY_SECRET_KEY_FILE`,
as area `blobs` does. A published mirror is a `piece` blob, a zip of one entry with Python's
`pack_dir` header, directory, date and mode (`backend/tests/fixtures/pack-dir-vectors.json`);
its deflate stream is Go's `compress/flate`, not zlib's, so Go and Python pack the same file to
different bytes, and each reads the other's. As `api/crud_agent_packages.py` and `agent_data/package_mirrors.py` do, a mirror's `POST` spools
the body to a temporary file and hashes it as it streams, refused 413 past 24 MiB (on a declared
`Content-Length` before the body is read, or as it streams without one), keeps it as the blob
`plugin-mirror-<sha256>` (claimed when the store holds it, else published), then holds it in
`blob_refs` for `<name>/<sha256>` and releases every hold no row names past its day, in one
transaction. A mirror's `GET` serves the bytes only while the package's row names the sha256 in
`bytes_sha256`, `pending_bytes_sha256`, `mirror_sha256` or `pending_mirror_sha256` (404
`mirror-not-found`). A hosted version's zip is the blob `attachment-<zip_sha256>`, checked
against its sha256 (500 `blob-missing`), with its sha256 and content hash in the headers.

An area Go answers in part leaves its other routes to Python: name it only where Python still runs.

`internal/seal` is the agent's sealed format (`backend/scadbuddy/core/secrets.py`), the payload
codec's subjects and payloads, and the canonical JSON of the input and response hashes; its tests
open every vector in `backend/tests/fixtures/`. `internal/gate` is the gate's validator, pinned by
`pending-input-vectors.json` and `response-hash-vectors.json`, and the `gate` area's routes.

`internal/bambutag` decodes a Bambu Lab MIFARE Classic 1K filament tag and derives its sector
keys from the UID, after the [RFID Tag Guide](https://github.com/Bambu-Research-Group/RFID-Tag-Guide/blob/a26cf83d7b296b71c558f8c332d464f4e5b9c314/BambuLabRfid.md)
(#8058). It is pure: no I/O and no SQL, and it never writes a tag. Its `Tag` JSON is what a scan
record stores; `testdata/*.json` pins it, and a change bumps `DecoderVersion`.

Area `filament-tag-reads` † (`internal/tagreads`, #8148) is a public area: `POST
/api/v1/filament/tags/reads`, class `api`, at Python's path. A body with `mifare_blocks` is
core's: it checks the blocks (at most 64, index 0 to 63, 16 bytes each), drops every sector
trailer, decodes the tag with `internal/bambutag`, stores the dump as a `tag_dump` blob
(`blobstore.Blobs.Put`, the upload commit's checks with no presigned PUT), and in one
transaction finds or makes the tag by tray UUID and UID (`filament_tag_uids`), folds a UID-only
tag of the same tray into it, and appends a `filament_tag_reads` row. Then it forwards a UID-only
read to Python, which writes the last-seen, the bind and the answer, and adds `bambu`,
`tag_read_id`, `dump_key` and, for a tag with no spool, `draft` and `candidates` (#8633).
The draft carries the tag's Bambu colour code (#8271): core asks Python's `GET
/api/v1/filament/bambu-colour-codes?fila_id=&rgba=` (the table is a file of the API's image)
for the one code of the tag's material ID whose colours begin with the tag's colours, alpha
dropped, and puts it in the draft's `properties.colour_code`, with the table's name as
`colour_name`. Any answer but a 200 with a code leaves both out. Any other body goes to Python
unchanged (with `image` and `location` taken off), and an answered tag gets its history row after
and, when Python answers `bind_or_create`, `candidates` from Python's `decoded` material and
`rgba` and its `draft` (#8472).
A read of either kind writes no history row (nor, for MIFARE, a `raw_blob` or a hold) when the
body says `tap: false` (a page's lookup of a tag it read before) or binds a spool
(`bind_spool_id`, the page binding a tag it just read). Core's own refusals of a MIFARE read,
422 `mifare_invalid` (its shape) and 422 `mifare_unreadable` (the decode), come before it records
anything. A bound tag that gains a tray UUID (set on it, or by a fold) is queued in
`filament_bb_tag_pending`. A MIFARE read locks the tags of its tray UUID and UID in id order.
A MIFARE read makes its tag `bambu_mifare` only when it decodes to a tray UUID or a filament type.
A read's source is the caller's: an access token or a service credential is `agent`.
`image` (a committed `scan_image` blob) and `location` are checked and stored on the row.
`candidates` (`candidates.go`, #8633, #8472) are at most `unknowntrays.CandidateLimit`
unarchived spools, ranked by `internal/unknowntrays` `RankBy`, the unknown-trays rank with the
tag's signals compared first: the spool of the tag's own latest ended binding (`last_bound`),
the spool was seen with the tag's tray UUID (a binding of a tag with that tray UUID, ended or
not, which is where the Bambuddy pull's tags land too, or a printer's latest
`printer_reports` row that shows the tray UUID in the AMS tray the spool is placed in; the
ledger's `loaded` and `ams_reading` events carry no tray UUID), the spool's type has a slicer
preset (`filament_spool_type_presets.slicer_filament`) for the tag's Bambu code and the spool
has the tag's colour (`same_code`), the spool is of the tag's material and colour
(`same_colour`, CIEDE2000 distance 0), the spool holds no tag, and,
for a spool of the tag's material, the draft's subtype and the tag's label weight. A tag that
gives no material and no colour lists only the spools with `last_bound` or `tray_uuid_seen`. While a
spool of the tag's material exists, the no-tag tier counts only for spools of that material;
`no_tag` stays in the reasons of every untagged spool. The rank reads the draft's
`subtype_id` and `label_weight_g` each on its own (a weight of `1000.0` is 1000 g), and a field
of another shape is none, logged at debug level. Then come
the rank's own tiers: unplaced, the same material, the nearest colour (CIEDE2000), the number.
Each candidate is the unknown-trays candidate plus `reasons`, strongest first, from
`last_bound`, `tray_uuid_seen`, `same_code`, `same_colour`, `no_tag`, `same_subtype`,
`same_weight`, `unplaced`, `same_material` and `colour_close` (within `bambuddy/trays.py`
`CLOSE_COLOUR`, 20), plus `unbound_at` (set on the `last_bound` spool) and `in_tray` (the
printer id, printer name and `TrayLabel` slot of the AMS tray that is the spool's place, else
null). A failed read of them is logged, and the answer has no `candidates`.
`Reads.RecordMifare(ctx, body, actor, source)` is the same write for a Go caller (#8157). With
the area off, Python answers a MIFARE read 503 `mifare_needs_core`.
`GET /api/v1/filament/tags/{id}/dump` (class `api`, #8271) answers the tag's raw dump, the
`tag_dump` blob its `raw_blob` names, as stored: JSON of the UID and the data blocks as hex
(format `scadbuddy.mifare_classic_1k.v1`). It opens only that key, and only a blob of kind
`tag_dump`: 404 `tag_not_found` for no tag, 404 `no_dump` for a tag with no dump (or a
`raw_blob` that names another kind), 503 `store_not_configured` when the store is not S3. With
the area off, Python has no such route (404).
A body with a `read_id` that is not null (#8244) names a paired device's read in place of `uid`, `tag_type`,
`records` and `mifare_blocks` (with any of them not null, or a `records` that is not empty, it is a 422 `device_read_invalid`, as is a photo read). Core loads the
read (`devices.Store.OwnRead`: a read of a device the caller does not own is a 404
`read_not_found`, with `code`, as a read that is not there). A delegate service (#9079) names the
person it reads for in `on_behalf_of`, as the device routes take it, and core loads the read with
`devices.Store.DelegatedRead`: a service with no delegation grant is a 403 `no_delegation`, and a read
whose call the service did not make as its caller kind for that person, or whose device is not that
person's, is the same 404. `on_behalf_of` from a person, from a service with no `read_id`, or a
service's `read_id` with no `on_behalf_of`, is a 422 `device_read_invalid`; Python never gets it. Core
then reads the read's `tag_dump` blob, and takes the dump's
UID, its tech as `tag_type` (cut to 32 bytes, on a whole character), and its blocks as `mifare_blocks`. A dump
that is no MIFARE Classic 1K read (no block, a UID that is not 4 bytes, or blocks past 63) gives
a UID-only read with the dump's records instead. Then it decodes the read as an inline one. The
history row's source is `app` (`agent` for a service's), and its `device_read_id` names the read. The history row holds the
read's blob as (`tag_read`, its id), so the bytes outlive the call's retention (#8251). Only the history row is
idempotent: a second post of the same read answers the first row's `tag_read_id` and writes no
second row, but the rest runs again (Python's answer and last-seen mark, the tag's update), and
an `image` sent with it is not kept. With the area off, Python answers a `read_id` 503
`device_read_needs_core`.

`internal/openprinttag` (#8067) decodes an OpenPrintTag tag, after the
[specification @ 9794821](https://github.com/OpenPrintTag/openprinttag-specification/tree/979482192cd38f98066d4e64377c224d47810b14)
([data format](https://github.com/OpenPrintTag/openprinttag-specification/blob/979482192cd38f98066d4e64377c224d47810b14/docs_src/nfc_data_format.md)):
the NDEF record of media type `application/vnd.openprinttag` in a tag's memory, or the
record's payload alone, its meta map, and its main and aux CBOR maps. It has its own bounded
CBOR reader (a depth limit, an item limit and the 512-byte section limit). Its `Tag` JSON uses
the specification's field names, gives each enum as its name and `<name>_id`, gives colours as
`#RRGGBBAA`, and lists the keys it does not know (`unknown_keys`) and the fields that do not
decode (`invalid_fields`). A broken aux region sets `aux_corrupt` and keeps the main fields.
`SetConsumed` plans a write of the aux `consumed_weight` (key 0). It keeps the bytes of every
other aux item and the map's definite or indefinite form, and answers only the blocks of the
aux region that change, each with its old and new bytes. It is pure, as `internal/bambutag`
is. `testdata/` holds the specification's encode/decode vectors, and a change bumps
`DecoderVersion`.
After Python answers an NDEF read, area `filament-tag-reads` looks for that record in the
answer's records (`openprinttag.go`). When it decodes, the answer gets `openprinttag`. A read
that writes a history row also stores the record's payload as a `tag_dump` blob (format
`scadbuddy.openprinttag.v1`: the UID, the tag type and `payload_hex`) that the row holds, with
the decoded tag as the row's decoded fields. A payload that does not decode is stored too. For
a tag no spool holds, a null `draft` from Python becomes a draft from the decoded fields (the
catalog's material, the brand, the colour, the diameter, the nozzle range, the drying and the
label weight), and `candidates` take the
tag's material and colour.
`POST /api/v1/filament/tags/openprinttag/consumed-weight` (`consumed.go`, the same area) plans
the write of a spool's used weight to its tag. The phone app makes the write. The body is
`uid` (16 hex digits, Android's order), `spool_id`, `memory_hex` (the tag's memory as the app
read it, at most 8 KiB) and `block_size` (1 to 32). The spool must hold the tag by an open
binding (404 `tag_not_found`, 409 `tag_not_on_spool`). The weight used is the full net
weight less the spool's `grams_left`, in whole grams, from 0 to the full weight (409
`spool_weight_unknown`). The full net weight is the tag's (actual, else nominal) when it is a
finite number above 0 and at most 1e6 g (`consumed.go` `fullWeightMax`), else the spool's
`label_weight_g` under the same rule (`consumedFrom`); 409 `no_full_weight` when neither is. A tag that core cannot plan for is a 422: `openprinttag_unreadable`,
`no_aux_region`, `aux_unreadable` or `aux_full`. A body of the wrong shape is a 422
`openprinttag_invalid`. The answer holds `consumed_weight_g`, `previous_consumed_weight_g`,
`block_size`, `aux_first_block`, `aux_last_block` and `writes` (`block`, `old_hex`,
`new_hex`). No writes means that the tag already holds the weight. The write is not in the
tag's history. With the area off, Python answers the route 404.
`POST /api/v1/filament/tags/reads/slot` (`slot.go`, the same area, class `api`, #7905) records
the tag that an AMS slot reports as a read. The body is `printer_id`, `ams_id` (0 to 253; the
external holders have no AMS tray) and `tray_id` (0 to 3), at most 1 KiB, with no other member.
Any other body is a 422 `slot_invalid`. Core reads the printer's `printer_reports` row (409
`no_report` when there is none) and finds the tray in its `ams.ams[].tray[]` with the shape
checks of `candidates.go` `traySeen`: it skips a unit or a tray of another shape (404
`slot_not_found` when no tray matches). It cleans the tray's `tray_uuid` and `tag_uid`
(`cleanTray`, `CleanUID`); 409 `no_tag` when both are empty. The tag is the tag of the tray
UUID, else the tag of the UID (`filament_tag_uids`); 404 `tag_not_found` when neither names a
tag. Then core appends one `filament_tag_reads` row: source `ams`, the caller's `actor`, the
cleaned `uid` and `tray_uuid`, `printer_id`, `ams_id`, `tray_id`, and `decoded`. `decoded` holds
`format` `ams_report`, `decoder_version` 1, `reported_at` (the report's `seen_at`: an old
report is recorded with its own time), `bambu` (a JSON boolean, true when the tray's tray UUID
is not empty or all zeros, `cleanTray`), each of the tray's `tray_info_idx`,
`tray_type`, `tray_sub_brands`, `tray_color`, `tray_weight`, `tray_diameter`,
`nozzle_temp_min`, `nozzle_temp_max`, `tag_uid` and `tray_uuid` that is a string (cut to
`slot.go` `slotTextMax` runes), and `remain` when it is a number. The route writes nothing
else: no tag, no change to a tag's kind, no `raw_blob` and no blob hold. An AMS report gives no
blocks, so a slot read has no dump: its `dump_key` is null, and its dump route answers 404
`no_dump`. The answer is 201 with the one-read answer of the read history (below), so `id` is
the new read's id. With the area off, Python has no such route.

The area also serves the read history (#8271, `history.go`, `Reads.History`), class `api`, GET
only: `/api/v1/filament/tags/{id}/reads` (a tag's `filament_tag_reads` rows, newest first, at most
`limit`, default 50, 1 to 200, those older than the read `before`; `{"reads": [...]}` without
`decoded`; 404 `tag_not_found`), `/api/v1/filament/tag-reads/{id}` (one read with `decoded`, its tag's `tag_kind`, `bambu` and
`spool` (`id`, `number`: the spool of the tag's open binding, else null); `bambu` is true when
`tag_kind` is `bambu_mifare`, when `decoded` holds `guide_commit`, or when `decoded.format` is
`ams_report` with `decoded.bambu` true (the owner, 2026-11-26), and then `records` is null; 404
`tag_read_not_found`), `/api/v1/filament/tag-reads/{id}/image` (its photo, the `scan_image` blob
`image_key` names, with its media type; scriptless, for an `<img>`; 404 `no_image`) and
`/api/v1/filament/tag-reads/{id}/dump` (its `tag_dump` blob, as stored; 404 `no_dump`). A
read's `image` and `location` go only to the caller whose actor (`actorOf`) is the row's
`actor`, never to a service (one agent credential serves every person); for any other caller
both are null and `withheld` is true, and the photo is a 404. Each route opens only the key its row names, and only a blob of that
kind. With the area off, Python has none of these routes.

A request that reaches Python carries one `X-Forwarded-For` value: its client, as the trusted
proxies name it (`core/proxies.py`). So Python runs with `SCADBUDDY_TRUSTED_PROXIES=127.0.0.1`
(and `SCADBUDDY_CORE_UPSTREAM` names the literal `127.0.0.1`, not `localhost`, which may connect over
`::1`, which Python would not trust),
listens on loopback only, and its own CRUD listener moves to a fixed port Go forwards the CRUD
port to (`SCADBUDDY_CRUD_PORT=8092`). That listener binds `0.0.0.0`; the NetworkPolicy, which
admits only 8080 and 8082, is what keeps other pods off it.
Loopback, not a Unix socket: `openscad-lsp` in Python's container may open `AF_UNIX` sockets but
no TCP ones (`editor/nonet.py`). Over a `unix://` upstream uvicorn gives Python no client
address, so `core/proxies.py` ignores the `X-Forwarded-For` the front sets: use TCP.

A forward that Python refuses (nothing listens yet, at a pod's start) is dialled again every
250 ms, for at most 30 s or until its client goes away; then the answer is 502. This holds only
until Python has taken one connection: after that, Python is up, and a refusal (Python restarted)
is a 502 at once. Only the
dial is tried again, so no request reaches Python twice.

### The finder (#9505)

Area `find` (`internal/find`, design `docs/superpowers/specs/2026-12-02-finder-design.md`) is a
public area, class `api`. One pipeline serves `POST /api/v1/find` and, for a paired phone,
`POST /api/v1/devices/find` and `POST /api/v1/devices/task-scan` ("Devices"). It only reads.

The body is `{definition, query?, codes?, reads?, overrides?, context?, sort?, group?, cursor?}`:

- `definition`: `task.scan`, `task.load_spool` (oldest purchase first) or `pick` (typed text only).
  A definition is data (`definition.go` `Seeds`): the client's inputs, and a handler with its
  parameters for each step, `decode`, `resolve`, `search`, `filter`, `rank`, `group`, `present` and
  `accept`. `catalog.go` `Builtin` has every handler and its parameters. A person can edit one
  ("Definitions" below); the phone's scans run the edit too.
- `overrides`: a use site's parameters by step, such as `{"filter": {"kinds": ["spool"]}}`.
- `codes`: `{format, text, source, local}` each. `reads`: `{kind: "scan_image", blob: <key>}` each,
  an uploaded photo by its key. When a photo held a code, a code with `local: true` counts only if
  the server read it too.
- `query`: typed text. With no code and no read, an empty one lists the asked kinds.
- `context` is taken and not read yet.

Each distinct code is one group. A ScadBuddy label's code names its thing and is never searched
for. Any other text of at least 4 characters is compared with the property values, as
`codes.Resolve` does, but every match counts. Only when none is equal is the text searched for (at
least `min_length` characters) in the properties and in each kind's own texts (`source.go`
`sources`). Where the field asks for spools, a spool type that matches is replaced with its spools;
one with no spool stays as a hit that does not fit.

The reply is `{groups: [{code, sections: [{kind, label, count, asked_for, folded, sort, hits}]}],
group, accept, cursor}`. A hit is `{ref, code, title, subtitle, swatch, badges, match, fits,
archived}`; `match` is `{field, label, value, spans}`, the spans in code points. The label is the
property's `title` in its kind's schema, else its `description`, else its key. Hits sort by the
strength of the match first (a label's code, an equal value, a prefix, any other text), then the
archived last, then the kind's `sort`: `best`, `last_used`, `newest_purchase`, `oldest_purchase` or
`least_left`. `accept` names the only live hit of every group that fits, when a label's code, a
bound tag or an equal value named it (never a prefix or a part of a text), else null. A section and a
query's page hold at most `pageMax` hits (`shape.go`); `cursor` is the query's next page.

422 with a reason: `definition_unknown`, `definition_invalid` (a stored one that no longer runs), `override_invalid`, `step_refused` (an input the definition
refuses), `too_many_codes`, `sort_invalid`, `group_invalid`, `cursor_invalid`. 404
`image_not_found` for a read that is no `scan_image` blob. Each step has a span `find.<step>` with
the definition, the handler and the hit count; a code's text is in none.

Definitions: `finder_definitions` has a row for each edited definition, in place of the seed of its
id, or a definition of its own (`store.go` `Store`).

| Route | What it does |
| --- | --- |
| `GET /api/v1/find/definitions` | `{definitions: [{id, edited, stored_invalid, definition}]}`: every seed and every row, by id |
| `GET /api/v1/find/definitions/{id}` | One `{id, edited, stored_invalid, definition}`. `stored_invalid` is true for a row that no longer runs: `definition` is then the seed, or null for an id with no seed. 404 `definition_not_found` |
| `PUT /api/v1/find/definitions/{id}` | Stores the body as the definition and answers it. 422 `definition_invalid`, with the reason, for one that `Check` refuses or an id that is not the path's |
| `DELETE /api/v1/find/definitions/{id}` | Deletes the row and answers the seed; `definition` is null for an id with no seed. 404 `definition_not_found` for an id with no seed and no row |

A stored definition that the catalog no longer takes is logged as an error, and its seed runs. A task's scan runs `task.scan` for one with no seed
and for one that refuses a step a scan goes through (`internal/find/run.go` `Takes`), and the seed of
`task.scan` when the edited one refuses such a step. Each
change is a `finder_definition.changed` event (a trigger), and the history subscriber writes it to
`finder_definition_history`.

### Code scans (#8155)

Area `scan` (`internal/scan`) is a public area (below, "Public routes"), class `api`: a person
scans a code from a photo, and core decodes it. The page puts the photo in the blob store itself
with a presigned PUT (#8162): the page's CSP admits the store's staging folder
(`backend/scadbuddy/api/static.py` `store_upload_source`) and the bucket's CORS rule admits the
page's origins (eh-homelab/clusters `infra/do-spaces/scadbuddy-store`). A caller that holds the
bytes, as the agent's label draft does, sends them to core instead:

| Route | Body | Answer |
|---|---|---|
| `POST /api/v1/scan/images` | the photo's bytes (JPEG, PNG or WebP; at most 12 MiB) | `{key, media_type, sha256, size}`: a `scan_image` blob, its type read from its bytes, never from a header. 415 `image_not_supported` for any other bytes; a HEIC, HEIF or AVIF photo is refused with its own words (no decoder in pure Go reads one: the page draws a chosen photo on a canvas and sends a JPEG) |
| `POST /api/v1/scan/uploads` | `{size, sha256, media_type}`: `media_type` `image/jpeg`, `image/png` or `image/webp`, `size` at most 12 MiB, `sha256` lower-case hex | the blob API's upload (area `blobs`, below): `{upload_id, url, headers, expires_at}`, a presigned PUT of the photo's staging object with its size, type and SHA-256 signed in. Only the caller that asked commits it. 415 `image_not_supported` for another type (a HEIC, HEIF or AVIF one with its own words), 422 for an empty photo, 413 `upload_too_large`, 503 `not_configured` unless `store_backend` is `s3` |
| `POST /api/v1/scan/uploads/{upload_id}/commit` | | `{key, media_type, sha256, size}`, as `POST /api/v1/scan/images` answers: the blob is checked and indexed as area `blobs` commits it, then the first MiB of its bytes is read for its type. 415 `image_not_supported` for bytes that are no JPEG, PNG or WebP (the blob, which nothing holds, goes in the sweep); 404 `upload_not_found` for another caller's upload; 410 `upload_expired` |
| `POST /api/v1/scan/codes` | `{key, source?, location?}`, or `{read_id, source?, location?}` (#8244: a paired device's photo read in place of `key`, a null `read_id` as none; its `source` defaults to `app`): `source` `shutter` (the default), `nfc`, `file` or `app`; `location` `{lat, lon, accuracy_m?, at?}`, lat -90 to 90, lon -180 to 180, accuracy 0 to 1,000,000 m | a scan (below), recorded. 404 `image_not_found` for a key that is no `scan_image` blob; 404 `read_not_found` for a read of a device the caller does not own, as for one that is not there; 422 `read_not_a_photo` for a tag read. Each post is a new scan, of a `read_id` as of a `key` |
| `GET /api/v1/scan/scans?limit=&before=` | | `{scans}`, newest first, at most 100 (50 by default); `before` is a scan id. A person sees only their own scans (a scan holds its photo and GPS fix); a service sees all; any other caller (anonymous, as under auth `off` or `observe`) sees only the scans made with no actor. The same holds for every route below: another person's scan is a 404 |
| `GET /api/v1/scan/scans/{id}` | | a scan, or 404 `scan_not_found` |
| `GET /api/v1/scan/scans/{id}/image` | | the photo's bytes with its media type, `nosniff` (scriptless, for an `<img>`) |
| `POST /api/v1/scan/scans/{id}/decode` | | the scan, decoded again |
| `DELETE /api/v1/scan/scans/{id}` | | 204: the row and its photo's hold go; the sweep takes the photo after its grace |
| `POST /api/v1/scan/label-drafts` | `{label?, codes?, key?}`: `label` what a spool's label says (`brand`, `material`, `variant`, `colour_name`, `rgba`, `weight_g`, `diameter_mm`, `nozzle_temp_min`, `nozzle_temp_max`, `bed_temp_min`, `bed_temp_max`, `drying_temp_c`, `drying_hours`), `codes` at most 16 code texts, `key` a `scan_image` blob of the label's photo | a spool draft (#8069, below). With `key`, the photo is decoded and recorded as a scan (source `file`), as `POST /api/v1/scan/codes` does, with its 404 and 503. A draft of the same `key` by the same caller within `reuseWindow` (`scan/scan.go`) answers that scan again and records no new one (#9511). The body limit is `labelBodyMax` (`scan/label.go`): a body whose codes pass the checks gets their 422, never a 413 |

A scan is `{id, at, source, actor, image: {key, media_type}, width, height, codes, error, location,
decoded_at}`. Each of `codes` is `{format, text, resolved}`: `format` as the browser's
`BarcodeDetector` names it (`qr_code`, `data_matrix`, `ean_13`, `ean_8`, `upc_a`, `upc_e`,
`code_128`), `text` at most 4096 bytes of valid UTF-8 with no NUL, and `resolved` the thing it names
in `GET /api/v1/codes/{code}`'s shape, or null: a spool label's `scadbuddy:spool:<id>` names its
spool, a place label's `http(s)://<any host>/x/<code>` or a bare typed code (`L-12`, `S-142`) what
the code names (`resolve.go` keeps `codes/resolve.py` `PREFIXES`: a new prefix there is one here
too). Any other text of at least 4 characters names the one spool, spool type, place, item or
item kind whose property value equals it (#8470, `resolveValue`, as `codes/resolve.py`
`resolve_value`): a text value, or one text of a list, in any case, with 8 to 14 digits compared
as a GTIN-14. One live match wins over archived ones; several live matches, or no live match and
several archived ones, name nothing. A text with a typed code's shape that names no row, and a
`scadbuddy:` text, are never compared. Each read resolves again, so an archive since the scan
shows. `error` is `image_unreadable`
or `image_too_large`, else null: the photo's header is read first, and one past 24 MP or 12,000
pixels on a side is never decoded (a decompression bomb). At most 2 photos decode at once (a 24 MP
photo is 96 MiB of RGBA); a scan that waits 10 s for a slot is 503 `scan_busy`.

The decoder is `github.com/makiuchi-d/gozxing` (pure Go): every QR code (its multi reader), one Data
Matrix, one EAN or UPC and one Code 128, at most 16 codes. The 1D readers try the photo turned 90°;
the 2D detectors find a code at any angle. A 1D result counts only when a row beside it reads the
same text (a photo's grain passes an EAN's check digit on about one row in ten). Each scan is a
`code_scans` row that holds its photo in `blob_refs` (`code_scan`, the scan's id) in the same
transaction, success or not, so the photo is kept until the scan is deleted. `Scans.Record(ctx,
body, Input)` is a whole scan from bytes for a Go caller (#8157's result route), and
`Scans.Decode(ctx, key, Input)` one of a stored photo.

A label draft (#8069, `scan/label.go` over `internal/labeldraft`) is a spool for the person to
confirm, in `SpoolCreate`'s shape; it writes no spool. Each code is resolved first, then read:
a JSON object (OpenSpool's keys and others, `labeldraft/qr.go` `keys`) fills the label in place
of its text, a URL is answered as it is and never fetched, and a code that names a spool answers
`existing`. Each name is matched to the catalog's names and aliases by its key (`key_sql`): the
same key scores 1, another 1 minus the edit distance over the longer key, and a run of up to four
of the text's words 0.95 of that. A score of 0.8 is a match, and up to three other rows of 0.5 or
more are `others`. A spool type of the matched material, brand and subtype whose colour name
matches, or whose colour is within a CIEDE2000 distance of 5, is the draft's `type_id`, and the
draft then keeps only the values that differ from the type's. The label's weight, then the closer
name, then the closer colour choose among the types, each closer as shown (rounded as the match's
score is). Types that still tie go by their name, the
others are the type match's `others`, and the match is not `exact` (`labeldraft/draft.go`
`pickType`, #9511). The answer is `{draft, existing,
label, matches, codes, unmatched, scan_id, image_error}`; `draft` is null when no material or
type matched.

### Label printing (#7170)

Area `label-printing` (`internal/labelprint`, design
`docs/superpowers/specs/2026-11-27-cups-label-printing-design.md`) is a public area, class `api`.
It sends a label PDF to a queue of the cluster's CUPS server (`deploy/cups/`) with one IPP
`Print-Job`. It has its own `case` in `newRouter`, because its client uses the process's
telemetry (peer `cups`).

The server is the stored setting `filament_label_server_url` (only a person's own session
writes it). No row, or JSON `null`, is `http://cups.cups.svc:8631`. Core checks the value again
when it reads it: `http` or `https`, a host, no user, no query, no fragment, and a path of `/`
or none. A bad value is no server (502). A request never names a server.

| Route | Body | Answer |
|---|---|---|
| `GET /api/v1/label-printing/queues` | none | `{queues}`, in CUPS's order. A queue is `{name, info, make_and_model, state, state_reasons, state_message, accepting, media, width_mm, height_mm}`; the size comes from `media`, or is null |
| `POST /api/v1/label-printing/queues/{queue}/jobs?media_type=&darkness=&print_rate=` | the PDF's bytes, at most 8 MiB | 202 `{queue, job_id, job_state, job_state_reasons}` when CUPS accepts the job, not when the label prints. `media_type` is `Saved`, `Thermal` or `Direct`; `darkness` `-1` or `1` to `30`; `print_rate` `Default` or `1` to `12`. A missing value or the default sends no attribute |
| `GET /api/v1/label-printing/conditions` | none | `{conditions}`, the open conditions of the label queues and printers, oldest first (#9037, below). A condition is `{queue, kind, detail, since}`. Python has no such route |
| `POST /api/v1/label-printing/failures` | `{attempt, queue, labels, steps: [{step, ms}], error}` | 204. The browser's report of a print that failed (below) |

The queue name must be 1 to 127 of `[A-Za-z0-9_-]` and in the list that CUPS gives, before core
prints. The list times out after 5 s and the print after 30 s. Core follows no redirect, uses no
proxy, and reads at most 1 MiB of a reply. Each job is logged with its queue, job id, size and
the caller's kind, never the document.

| Problem | When |
|---|---|
| 413 `label_too_large` | the body is past 8 MiB |
| 415 `label_not_pdf` | the body does not start with `%PDF-` |
| 422 `label_option_invalid` | an option value is not in the lists above |
| 422 `label_queue_unknown` | the name is malformed or not in CUPS's list, or CUPS answers `client-error-not-found` |
| 502 `label_server_unreachable` | no server (a bad stored value), or CUPS does not answer, times out, or answers bytes that are not IPP |
| 502 `label_print_refused` | CUPS answers another error status, to the queue list too; `detail` is its `status-message` (at most 300 characters) and `ipp_status` the status code |
| 422 `label_failure_invalid` | a failure report with a bad attempt id, queue, count or step |
| 409 `label_queue_unset` | `PrintSaved` only: no queue is saved |
| 409 `label_options_invalid` | `PrintSaved` only: the saved job options break the rules of the print route's query |

The conditions (#9037; the feature: `docs/features/spools-and-filament.md`, "Label printer
problems in Needs you"). With the area and `SCADBUDDY_TEMPORAL_ADDRESS`, core runs the worker
of `SCADBUDDY_TEMPORAL_TASK_QUEUE_LABEL_PRINTING` and starts the workflow
`label_print.watch_conditions` (id `label-print-conditions-default`, `USE_EXISTING`). Each
`Every` it runs the activity `label_print.poll_conditions`: a `CUPS-Get-Printers` and
a `Get-Jobs` (`which-jobs` `not-completed`) on the stored server, then `ReplaceConditions`. It
continues as new after `PollsPerRun` polls. A failed read is tried again with a backoff and no
limit of attempts (`pollOptions`) and keeps the stored set, except the conditions no poll saw
within `StaleAfter`, which it deletes (`DropStale`). The route lists only the conditions a poll
saw within `StaleAfter`, so a server that stops answering, or is no longer polled, leaves none
behind. Each core also calls `DropStale` at its start and each `Every` (`RunDropStale`), without
the area or Temporal too, so the rows of a server that no poll reads (Temporal down, or the area
off, when the route answers 404) go as well. Their delete publishes `needs_you.changed`, on which an
open page reads the list again. The conditions of a queue, by `Conditions`:

| Kind | When | `detail` | `since` |
|---|---|---|---|
| `queue_stopped` | `printer-state` is stopped | `printer-state-message` | the first poll that saw it |
| `queue_not_accepting` | `printer-is-accepting-jobs` is false | empty | as above |
| `paused`, `media_empty`, `media_needed`, `cover_open`, `door_open` | the reason (`paused`, `media-empty`, …) with the suffix `-error` or none; `paused` only on a queue that is not stopped, as CUPS adds it to every queue it stops | empty | as above |
| `printer_error` | any other reason with the suffix `-error` | the reasons, sorted, joined by `, ` | as above |
| `job_waiting` | a job not completed and not `pending-held`, made at least the stored `filament_label_job_wait_minutes` (`DefaultWait` when unset) ago | the oldest such job's id | that job's creation |

A reason with `-report` or `-warning` is no condition (RFC 8011 section 5.4.12). The table
`label_print_conditions` holds the set, one row per server, queue and kind; its triggers publish
`needs_you.changed` of source `label_printers` when a row comes, goes, or changes its `detail`
or `since`.

`PrintSaved` (`saved.go`, #10360) is the print of a task's Print label (the device route
`task-labels` below; the web sends the job itself). It reads the queue the Labels page saves
(`filament_label_queue`) and the job options (`filament_label_job_options`), checks the queue in
CUPS's list as the print route does, and sends the options only to a queue whose
`make_and_model` is `Zebra ZPL Label Printer`, as the Labels page does. `ProblemOf` maps its
errors and the print route's to the problems above.

A failed print is kept as one failed `activity` row of kind `label_print`
(`failures.go`). Its id comes from the caller's principal and the attempt's id (`rowID`), so a
caller cannot overwrite another's row. Its `detail.request` holds `labels`, `queue`, `bytes`,
`source`, `failed_step` and `steps`, each step with its `ms`; its `detail.error.detail` the error.

| Step | What is timed |
|---|---|
| `render` | the labels PDF, from Python's labels route |
| `upload` | core reads the PDF from the request |
| `check` | the PDF and the job options |
| `list_queues` | the server setting and the queue list |
| `send` | the `Print-Job` |
| `print_request` | in a browser's report: the whole print request |

Core records what it sees fail, also when the caller has gone. The web adds the headers
`X-ScadBuddy-Label-Attempt`, `X-ScadBuddy-Label-Count` and `X-ScadBuddy-Label-Render-Ms` to a
print for this record; a missing or bad one refuses nothing. After a failure the web also sends
the report, for a PDF that did not build or a proxy that gave up. A report never replaces a row
that is there, and core's own record replaces a report. A record that cannot be written is
logged, and the print's answer stays the same.

A print that CUPS accepts leaves no failed row, also when a proxy gave up on it first (#11435).
Once CUPS has the whole document it prints it, so from the document's last bytes on (`handover`)
core waits for the answer although the caller has gone; a caller that leaves before that still
ends the send. An answer that comes after
the print's timeout counts for `lateWait` more, though the caller has had its 502. On acceptance
core notes the attempt in `label_prints_accepted` and deletes its row (`settle`), beside the
answer; a report that comes later, to any pod, finds the note and writes nothing. A note is kept
at least a day: each `settle` deletes the notes older than a day. A row can stay although the
labels printed when CUPS answers more than `lateWait` after the print's timeout, or when core
stops while it waits.

CUPS owns the size check, the order of the jobs and the retries.

## Public routes

A public area (a route outside `/internal/crud/`, which a browser, an access token or a
service calls) checks its caller with `internal/auth` (#8038), never with a check of its
own. The check is Python's (`backend/scadbuddy/auth/`: `gate.py`, `check.py`, `routes.py`):

An area's package serves them from one function in `main.go` `publicPackages`; `newRouter`
puts each named area's routes behind the one gate, in front of the CRUD router, and every
other path still goes on to Python. An area may have CRUD routes, public routes or both:

```go
func PublicAreas(pool *pgxpool.Pool, _ *seal.Keys) map[string][]auth.Public {
	return map[string][]auth.Public{"examples": {{
		Pattern: "GET /api/v1/examples",
		Route:   auth.Route{Class: "api", Template: "/api/v1/examples"},
		Handler: http.HandlerFunc(list),
	}}}
}
```

An area that needs more than the pool and the KEK has its own `case` in `newRouter` and
mounts its routes on the same gate there. `filament-presets` does this: it reads the blob store.

- `auth.ParseMode(value, set)` reads `SCADBUDDY_AUTH_MODE` as Python does: unset is `off`,
  and a value other than `off`, `observe` or `enforce` stops the start. Never `enforce` on
  prod (the owner's decision of 2026-11-17).
- `Wrap` resolves the caller in every mode, as `AuthGate` does: a bearer `sbsvc_…` (a service
  credential) or `sbpat_…` (a person's access token), else the cookie
  `__Host-scadbuddy_session` (a person's session; its idle deadline slides once a minute).
  A revoked, expired or malformed credential, and a lookup that fails, is anonymous.
- In `observe`, a request that `enforce` would refuse is served, counted as
  `scadbuddy_auth_would_refuse_total{class, reason}` and logged once a minute per class and
  reason with the route's template. In `enforce`, it is refused with Python's problem
  (401 `…/auth/signed-out`, 403 `…/auth/forbidden`), or a WebSocket handshake with a 403.
- `Class` is the route's class in `auth/routes.py`: `api` for most routes, `person` for
  what a person signed in themselves may do. `PersonAlso` lets a `person` route also take the
  callers `person_routes_also_allow` names ("The person class"). `Scriptless` marks a GET that a browser
  makes with no script, which carries no `X-ScadBuddy-Request: 1`.
- A handler reads `auth.CallerOf(ctx)` (the kind, the principal, the session kind, a token's
  id and scope, a service's caller and scopes) and `auth.HasScope(ctx, scope)`. A caller
  holds no credential: never log a token, a cookie value or a hash.

`auth.WouldRefuse` and `auth.Refusal` are Python's `would_refuse` and `refusal`. The shared
vectors `backend/tests/fixtures/auth-vectors.json` hold the two ports equal: the backend's
`tests/auth/test_auth_vectors.py` writes them from Python's own functions
(`UPDATE_AUTH_VECTORS=1`), and `internal/auth/vectors_test.go` checks Go against them.

## Print groups (#9561)

Area `print-groups` (`internal/printgroups`) is the Prints page's stacks: the print history
grouped by the same file or by template family, each group with its counts, and the copies
of one group. It reads ScadBuddy's own print records only, with the API's role. It makes no
call to Bambuddy, and it answers with no Bambuddy configured. Python has no handler for
either path, so the page offers "Group by" only where core serves the area (a 404 means
not served).

| Route | Answer |
|---|---|
| `GET /api/v1/print-groups?by=file\|family` | `{items, next_cursor}`: one group per key, newest copy first, at most `limit` (12 by default, at most 50) |
| `GET /api/v1/print-groups/{key}/copies` | `{items, next_cursor}`: the group's copies, newest first, at most `limit` (50 by default, at most 200). A key that does not parse is a 422; a key with no copies is an empty page |
| `GET /api/v1/print-groups/{key}/slot-spools` | `{slots}`: for a file's key (`file:output:<id>` or `file:library:<n>`), each slot whose LAN starts booked a use in the filament ledger, with its spools used last first (at most `maxSpoolsPerSlot`), each spool's prints and the grams of its booked ends, and `total`, every spool of the slot (#9876, `slotspools.go`). A start whose end has the basis `not_applied` counts on no spool, and one with the basis `covered` counts on the spool Bambuddy's usage booked, with its grams (#10637); when `covered_by` names no `print_ended` event, it counts on its own spool with no grams (#10644). A print sent through Bambuddy's queue books no slot. Any other key is a 422 |

Both take `slug` or `library_file_id` (a scope; both together is a 422), `status`,
`printer_id` (Bambuddy's id), `printer` (the registry's uuid), `from` and `to` (UTC days),
`q` (the output's name, slug and parameters, the link's name, the library file's name) and
`cursor` (opaque; one this route did not give is a 422). The filters are SQL in
`store.go` `readCopies`.

What a copy is (`store.go` `copiesSQL`):

- Each LAN start in `print_runs.result.lan`, with the archive `lan_print_archives` records
  for it, if any. Its status is its own `ended`, else the run's outcome when it is the
  run's last start. Its seconds and grams follow `orders/archives.py` `lan_facts`, for that
  start alone: the end is its `ended_at`, else the ledger's report-timed end, else (the
  last start) the outcome's `settled_at`; the grams are its sliced grams when it printed to
  the end, else what the ledger booked when every use ended applied.
- Each archive owned by a link (`print_links`, owner by `_OWNER_ORDER`) that
  `lan_print_archives` names for no start's run and subtask: Bambuddy's queue. Its run comes from `print_sends.run_id`, and the run's one
  outcome is each of its archives' status. Its grams are the `bb_usage` `print_ended`
  events whose `data.bb_archive_id` is the archive.
- With no narrowing filter (a scope is not one), or with `status=queued`: each send no link names and not `gone`,
  and each plate in a run's `lan_waiting` or `handed_waiting` while the run has no
  `lan_stopped` and no outcome. These are `queued`.

A link of an output whose row is gone is skipped. `print_lan_imports` is not read.

What is unknown: a copy with no outcome is `printing` while its run is newer than
`OpenRunWindow`, else `unknown`, as is an import's copy, which has no run. A Bambuddy-queue
copy has null `seconds`. A copy whose records hold no grams has null `filament_grams`.
`counts.unknown` counts the unknown copies, and `success_percent` leaves them out. A
group's `filament_grams` is null when no copy reports grams.

Families: `templates.meta.upstream.id` of the templates with origin `mine`, followed to
the root (`internal/printgroups/families.go` `Roots`). A template whose `model.json` Postgres could not
store (null `meta`, a `meta_error`) is its own root here, logged and counted.

One request reads at most `MaxCopies` copies, newest first; past it, every group's
`counted_all` is false and one warning is logged. The copies route reads only the copies
its key can name (`store.go` `groupOf`: a file key's subject, a family key's templates, a
print key's archive), so the cap stops it only inside that one group. `Enricher` (`enrich.go`) is the seam where
an integration could fill unknown facts; core sets none.

Area `prints-list` answers `GET /api/v1/prints`, the flat list, as Python's
`api/print_history.py` `PrintPage`: the copies above that started, with an archive or
not (#10126), newest first, each as a `PrintSummary` (`prints.go` `summaryOf`) with the
copy's `id`, its `run_id`, and a null `archive_id` for a LAN start no archive records.
No queued copy is a row of it (`Filters.started`), whatever `status` asks. It takes the filters above, `limit` (50 by default, at most
100, as Python) and its own `cursor`, applied in the SQL (`Filters.after`), so a page
reads only its own rows. A cursor in the shape Python's gives (digits only, an archive id)
reads as no cursor, so the answer is the first page (`prints.go` `pythonCursor`); no queued copy is read. Per page it also reads each archive's
`print_attachments` count and which outputs' `preview_blob` the store holds (the
`preview_glb_url`). The facts only Bambuddy's archive holds are empty: `has_timelapse`
false, `run_count` 0, `params_diff` null, and the cover is the output's thumbnail. The
`Enricher` runs on its copies too. Its span is `prints.read`; the server span carries
`scadbuddy.prints.items` and `scadbuddy.prints.unknown`.

Spans: the server span carries `scadbuddy.print_groups.copies`, `…groups` (the list),
`…capped`, `…unknown` and `…family_unreadable` (by family); its children are
`print_groups.read`, `print_groups.enrich` (with an enricher) and `print_groups.group` (the
list).

## Print library file (#9603)

Area `print-library-file` (`internal/printgroups/libraryfile.go`) answers `GET` and `PUT
/api/v1/prints/{archive_id}/library-file`. `newRouter` keeps these routes in a `ServeMux` that it asks
after the one of the other public routes, because `ServeMux` refuses their pattern beside
`/api/v1/prints/recordings/{recording_id}`. The link is the association
`(library_file_id, archive:<archive id>, source_of)` of `library_file_associations`, at most
one per print (the partial unique index `library_file_associations_print_source`); the file's
associations list in Python shows it and removes it. The answer is `{archive_id,
library_file, recorded_library_file_id, recorded_linkable, native}`: `library_file` is `{id, name, association_id,
linked_at, linked_by}`, or null when no file is linked or the linked file is in the trash.
`recorded_library_file_id` is the file the print's owning `print_links` row names
(`library:<id>`), in the owner order of `backend/scadbuddy/bambuddy/print_links.py`
`_OWNER_ORDER`; null for a print of an output or a model. `recorded_linkable` says whether a
PUT may link that file (native, not in the trash, not the copy one print run laid out, while
`library_backend` is `native`); the
page offers it as the suggestion only then. `native` says whether
`library_backend` is `native`, the only backend whose files a PUT links; a link made before
stays readable and removable on another.

The PUT body is `{library_file_id}`, required: a file's id links the print to it, in place of
any file linked before, and null removes the link. A PUT sent again writes nothing, so the
link keeps its id, time and author. `linked_by` is the browser's person, or `agent` with
the principal of `X-ScadBuddy-Agent-Author` (and its session and flow run) when the agent's
service credential sends that header (`auth/authorship_rule.py`: the agent's headers stand);
from any other caller the headers name no author. A malformed header, an empty one included,
is a 400 `invalid_author` from any caller, on the GET and the PUT, before the route's other
checks, as `core/authorship.py` `author_from` refuses it before any route runs; a tool header alone names no author and is not read. Refusals: 422 for a body that is not that shape or a bad
`archive_id`; 404 `print_not_found` when no `print_links` row names the archive; 409
`library_not_native` while `library_backend` is not `native`; 422 `library_file_not_found`
for an id below the native base, a file that does not exist or one in the trash; 422
`library_file_per_print` for a print run's laid-out copy (`print_subject` set). The write
locks the print's `print_links` rows first and the file `FOR KEY SHARE`, so a trash and a
delete of the print's last link wait for it; the migration's trigger on `print_links`
removes the link when that last row goes.

## Printer rack usage (#10307)

Area `printer-rack-usage` (`internal/rackusage`) answers `GET
/api/v1/printers/{printer_id}/rack-usage`, keyed by the registry printer's UUID: Python's
`PrinterRackUsage` (`api/printing.py`) with `printer_id` the registry id. Python's `GET
/api/v1/print/printers/{id}/rack-usage` reads the same counts for a Bambuddy printer from
Bambuddy's status, and stays.

- The rack is the printer's `printer_reports.report` `device.nozzle` block, read as
  `printers/status.py` `_scan_nozzles` reads it (`rack.go` `Rack`). Its size is what the
  report lists. A hotend with an `addr_id` is at position `addr_id + 1`; else a rack id
  `0x10 + n` is position `n + 1`; the carriage hotend with no `addr_id` takes `src_id`'s
  position, else the one position missing below the highest listed. The rules and their
  Bambu Studio sources are in `Rack`'s comment.
- The counts and the spool history are `rack/usage.py` `RackUsageStore._usage` and
  `_spool_history`'s statements word for word (`store.go`), over `rack_nozzle_seen`,
  `rack_nozzle_picks`, `rack_nozzle_prints` and `rack_nozzle_pick_spools`.
- A hotend's `filament_name` and `filament_material` come from `internal/filamentids`, a
  byte copy of `backend/scadbuddy/bambuddy/filament_ids.json`, which
  `backend/scripts/generate_filament_ids.py` writes from the pinned Bambu Studio's system
  filament profiles.
- A printer with no stored report, or whose report has no rack id, lists no hotends. An id
  that is no UUID is a 422; one the registry does not hold is 404 `printer_not_found`.

## Printer auto-refill groups (#9452)

Area `printer-refill` (`internal/printerrefill`) answers `GET
/api/v1/printers/{printer_id}/refill`, keyed by the registry printer's UUID, from the
printer's `printer_reports` row only. The rules are Bambu Studio's at master commit
`9d78c04efd9d0bb9354c1b7ee547a291c5d9f50e`, each cited in `decode.go`.

```json
{
  "printer_id": "…",
  "seen_at": "2026-12-22T10:00:00Z",
  "format": "fila_backup",
  "enabled": true,
  "editable": false,
  "supported": true,
  "groups": [{
    "extruder": 0, "tag": null, "filament_id": "P56e25b4",
    "colours": ["#000080"], "colour_type": "single", "nozzle": null,
    "slots": [
      {"ams_id": 3, "slot_id": 0, "created": null, "material": "PLA", "colour": "#000080", "tray_info_idx": "P56e25b4"},
      {"ams_id": 3, "slot_id": 1, "created": null, "material": "PLA", "colour": "#000080", "tray_info_idx": "P56e25b4"}
    ]
  }]
}
```

- `format` is `refill_info` when bit 25 of the report's `fun2` (a hex string of any length,
  `DevUtil::get_flag_bits_no_border`) is set, else `fila_backup`, Studio's default, also with
  no `fun2`. `editable` is `fun2` bit 26 on a `refill_info` printer (Studio's
  `IsSupportManualEdit`). `enabled` is bit 18 of `cfg`, null when `cfg` is missing or not a hex
  number.
- `fila_backup`: each int of an extruder's `filam_bak` (`device.extruder.info[]`, or the
  report's own `filam_bak` as extruder 0 when that list is missing) is one group, a 32-bit
  mask over slot indexes (`ResolveAutoRefillGroups`). A slot's index is `sGetRefillIndexMap`'s
  (`RefillIndexMap`), over the units the report lists and their type, bits 0-3 of the unit's
  `info`: an AMS HT is `ams_id - 128 + 16`, a mixed AMS lite `24 + slot`, an AMS-3H or AMS-3P
  `28 + slot`, any other unit `ams_id * 4 + slot`. The slots are in index order. A group's
  `filament_id`, `colours` and `colour_type` are its first listed slot's tray's, as
  `GetGroupsByFilaBackup` takes them; `tag` and `nozzle` are null.
- `refill_info`: each object of the report's `RefillInfo` array is one group
  (`ParseRefillInfo`): `tag`, `chain_fila` as `filament_id`, `color.col` as `colours`,
  `color.ctype` as `colour_type` (`gradient`, `multi`, `single`), `nozzle.dia` over 100 as
  `nozzle.diameter` in mm and `nozzle.vol` as `nozzle.flow` (`standard`, `high_flow`,
  `tpu_high_flow`, `tpu_2_85`, `e3d_high_flow`), and `spool[]` in the order of use, each
  `pos` = `(ams_id << 8) | slot_id`, with `ext` 0 as `created` `auto` and 1 as `manual`.
  `extruder` is null: Studio sets no extruder on these groups.
- Each slot carries what the report says its tray holds: `material` (`tray_type`), `colour`
  (`tray_color` as `#RRGGBB`, null for a zero alpha) and `tray_info_idx`, null where the
  report lists no such tray.
- `supported` says whether the switch may be sent. Studio reads `support_filament_backup` from
  the print message merged over the printer's profile (`DeviceManager.cpp` `parse_json`;
  `resources/printers/*.json`), and core holds no profile, so `supported` is the report's own
  `support_filament_backup` when it is a bool, else true when the report holds refill data
  (`filam_bak`, `RefillInfo`, or an extruder's `filam_bak`), else false (`decode.go`
  `Supported`). A printer whose profile says yes but whose report holds none of these reads
  false.
- A printer with no stored report answers 200 with empty `groups` and null `seen_at`,
  `format`, `enabled`, `editable` and `supported`. An id that is no UUID is a 422; one the registry does
  not hold is 404 `printer_not_found`.
- The deploy step: the cluster config in eh-homelab/clusters must add `printer-refill` to
  `SCADBUDDY_CORE_AREAS`. Until then the path goes on to Python, which answers 404 with no
  `reason`; the Printers page then shows no groups, and the agent's `printer_refill_get`
  says the area is not served.

### The switch

`PUT /api/v1/printers/{printer_id}/refill` with `{"enabled": bool}` and an `Idempotency-Key`
turns the printer's auto-refill on or off (`set.go`). The printer does the
switching; core sends Bambu Studio's `command_ams_switch_filament` message,
`{"print": {"command": "print_option", "sequence_id": "0", "auto_switch_filament": <bool>}}`
(Python's activity replaces `sequence_id`), as one write of Python's `LanCommand` workflow on the
`bambuddy` queue (`SCADBUDDY_TEMPORAL_TASK_QUEUE_BAMBUDDY`), with `LanCommandKind` `refill-set`
and the workflow id `lan-command-<printer>-refill-set-<sha256(key)[:32]>`, as
`lan_command.py` `lan_command_id` makes it. `set.go` cites the payload's sources: Bambu Studio,
Bambuddy v1.3.1 and OpenBambuAPI. Neither Studio nor Bambuddy waits for a reply to it, so a
reply the printer does not send is `confirmed: false` once the activity's reply wait ends; the
new state shows in a later report's `cfg` bit 18.

- It answers as the Python command routes do: 200 with the run's `LanCommandOutcome`
  (`{"replies": [{"confirmed", "reply", "received_at"}]}`), or, past `LAN_ROUTE_WAIT_S`,
  202 `{"workflow_id"}`, which Python's `GET /api/v1/printers/{printer_id}/commands/{command_id}`
  reads back (it has no view for this kind, so it answers the outcome as it is).
- A key sent again joins its first run (`USE_EXISTING`, `REJECT_DUPLICATE`), and skips the
  `supported` check, so a lost answer is followed and never sent twice.
- Refusals, each with `code` and `reason`: 428 with no `Idempotency-Key`; 422 for a key of
  the wrong length, an id that is no UUID, or a body that is not exactly `{enabled: bool}`;
  404 `printer_not_found`; 409 `not_lan_linked`; 409 `refill_not_supported` when the stored
  report shows no auto-refill (`supported` not true, nothing sent); 503 `writes_not_configured`
  with no `SCADBUDDY_TEMPORAL_ADDRESS`. A run's failure is mapped as `lan_command.py` `_problem`
  maps it: 409 `printer_refused`, `printer_cert_changed` or `not_lan_linked`, 502
  `printer_no_answer` or `printer_unreachable`, 503 `lan_unavailable`. A run that timed out
  whole, or was cancelled or terminated, answers each write `confirmed: false`, as Python's
  `_answer` does.

## Entity property history (#8206)

Area `entity-property-history` (`internal/entityhistory`) answers the two history reads of
`api/entity_properties.py`, `get_entity_property_history` and `get_property_schema_history`,
with the same status and bytes. `backend/tests/fixtures/entity-history-vectors.json` holds
them to that: `backend/tests/api/test_entity_history_vectors.py` writes the rows it seeds and
Python's answer to each path, and the package's test seeds the same rows and compares each
answer byte for byte.

- `limit` is 1 to 500, 100 by default, and is checked before the path, as FastAPI does. A
  repeated `key` or `limit` is its last value, as Starlette reads it.
- A ref is `kind:ref` (`store.ParseEntityRef`, else 422 `bad_entity_ref`), and a kind must be
  one of `inventory/store`'s entity kinds (422 `unknown_entity_kind`). The vectors list
  `entities/registry.py` `KINDS`, and the test holds Go's kinds (`store.EntityKindNames`) to
  them. The schema history of `item` is 409 `schema_owned_by_item_kind`.
- The property history is `entities/properties.py` `history`'s statement: the rows of the kind
  and ref, and the rows of the entity the ref names now, each read newest first and capped,
  then merged.
- `old`, `new` and `actor` are jsonb read as psycopg reads them and written as pydantic writes
  them (`jsonv.LoadsPydantic`: a float as `jsonv.PydanticFloat`), and the actor has its four
  fields `kind`, `principal`, `session` and `run_id`, a missing one null.

## Settings catalogue (#6273)

Area `settings-catalogue` (`internal/settingscatalogue`) answers
`GET /api/v1/print/settings-catalogue` from `settings-catalogue.json`, which the package
generates from Bambu Studio's source at the release the root `Dockerfile` pins and embeds
(how to regenerate it: `tools/go/CLAUDE.md`, "The settings catalogue"). It reads no database.
The answer is `{version, source, total, items}`: the release, its source tree's URL, how many
settings matched, and the first `limit` of them.

| Parameter | What |
|---|---|
| `q` | At most `QueryMax` characters. Each word must be in the key, label, page, group or tooltip (case ignored); none matches every setting. A key equal to `q` (spaces read as `_`) comes first, then keys and labels that hold it whole |
| `section` | A page or a group of the process tab, whole, case ignored |
| `scope` | `print`, `object`, `region`, `filament`, `machine`, or `process` (the first three). Another value is a 422 |
| `limit` | `LimitDefault` by default, 1 to `LimitMax` |

Each item is `{key, label, tooltip, type, unit, min, max, enum_values, enum_labels, mode,
page, group, order, wiki, scope}`:

- `type` is the option type's name less `co`, in snake case (`coFloatOrPercent` is
  `float_or_percent`); `unit` is its `sidetext`; `mode` is `simple`, `advanced` or `develop`
  (`simple` when the definition sets none, as `ConfigOptionDef` defaults).
- `page`, `group`, `order` and `wiki` are the key's first place in `TabPrint::build`: the
  page and group it is under, its position, and the wiki path the tab passes with it (or the
  `label_path` of the line it is on). They are null for a key the process tab does not show.
- `scope`: a key of `Preset.cpp` `s_Preset_print_options` is `object` when
  `PrintObjectConfig` holds it, `region` when `PrintRegionConfig` does, else `print`; else
  `filament` for `s_Preset_filament_options`, `machine` for the printer's keys
  (`Preset::printer_options`); null for a key no preset lists.
- `Catalogue.CheckValue` says what is wrong with a value as a warning text (an unknown key,
  another type, outside the range, an enum value not listed), and never refuses one.

## Library search (#7336)

Area `library-search` (`internal/librarysearch`) answers `GET /api/v1/library/search` for a
native library (`settings` row `library_backend`, else `SCADBUDDY_LIBRARY_BACKEND`, read on
each request). On any other backend it answers 409 `library_not_native`, and a client uses
Python's name-only `GET /api/v1/print/library/search`, as it does on the 404 with no reason
of a deployment without the area. Bambuddy's library keeps that name-only search.

Core's connections run with `jit=off` (`main.go` `configurePool`, #11571): the search's estimated
cost is far above Postgres' `jit_above_cost`, so each search was compiled for longer than it
ran, and a compile does not stop when the browser drops the request.

| Parameter | What |
|---|---|
| `q` | 1 to `QueryMax` characters, at most `WordsMax` words. The database lowers it, and it is cut at Python's separators (space, `_`, `-`, `.`, `(`, `)`, `[`, `]`). No word is a 422 |
| `type` | Repeated: `3mf`, `stl`, `sliced` (`.gcode.3mf`). None is every type |
| `folder_id` | The folder and its subfolders. A folder that does not exist is 404 `folder_not_found` |
| `printed` | `true`: printed at least once; `false`: never |
| `include_trash` | Trashed files too, marked `trashed` |
| `limit`, `cursor` | `LimitDefault` by default, at most `LimitMax`; `next_cursor` is null on the last page. A cursor of another search (other words or filters) is a 422 |

- Each word must match a field: the name, the model's name, a folder of the path or a
  model tag. A word prefix scores 1.0, a substring 0.7, and from 3 characters a
  `word_similarity` of at least 0.6 scores 0.6 times it. A word takes its best field, by
  weight (name 1.0, model 0.8, path 0.6, tags 0.5) times that score. The score is the
  words' mean plus a quarter of `similarity` between the query and the name, rounded to 6
  places. Ties go to the newer `updated_at`, the higher `print_count`, then the higher id
  (`store.go` `searchSQL`).
- `matches` are the spans of the field and kind each word scored by (`spans.go` `Spans`),
  in code points of the text shown, half-open, with the folder or tag `index`.
- The model is the file's output's template, else its per-print copy's output's, else its
  oldest `model:` association's. `print_count` counts the file's succeeded runs, and its
  `print_links` archives that no run's send recorded. `copies` counts the other live files
  with its SHA-256, and `copy_ids` lists the lowest `CopyIDsMax` of them.
- The candidates come through the GIN trigram indexes on `lower(name)` of `library_files`
  and `library_folders` (migration `20261216T0030Z_library_search_trigram`, which creates
  `pg_trgm`), and through the models whose name or tags match.

## Devices (#8244)

Area `devices` (`internal/devices`, design `docs/superpowers/specs/2026-11-27-devices-design.md`)
pairs the phone app to a person as a device, and lets pages, flows and the assistant call its four
methods: `nfc.read`, `nfc.write`, `code.scan` and `camera.capture`. There are no others. Python has
no such routes. The tables are `devices`, `device_pairings`, `device_tokens`, `device_calls` and
`device_reads` (`20261127T0803Z_devices`), and `device_renewals` with `devices.public_key`
(`20261219T1626Z_device_renewal`, "Token renewal" below).

| Setting | Default | What |
|---|---|---|
| `SCADBUDDY_DEVICE_IDLE` | `1h` | How long a device token lives unused. Each device request moves its expiry to now + this |
| `SCADBUDDY_DEVICE_HARD_CAP` | `720h` | How long a pairing lasts at most, from the claim. A bad value of either stops the start |
| `SCADBUDDY_DEVICE_CALL_RETENTION` | `168h` | How long a call, its reads and its uploads' holds stay after the call ended (#8251). 7 days, as a device event's `retention_seconds`. At least `1h`; a bad value stops the start |
| `SCADBUDDY_DEVICE_DELEGATES` | `agent,projects` | The service callers that may call a device for a person they name in `on_behalf_of`. A credential whose scopes hold `devices.call` may too. Set but empty: no caller by its name. Any other service is a 403 `no_delegation` |

Person routes are class `api` and follow `SCADBUDDY_AUTH_MODE`. With auth off, or a signed-out
request served in `observe`, the person is `anonymous`. Device routes are class `public` to the
gate: each checks the device token (`Authorization: Bearer sbdev_…`) itself, in every mode, and
refuses a missing, bad, revoked or expired one with 401 `device_unauthorized`.

| Route | Who | Body | Answer |
|---|---|---|---|
| `POST /api/v1/devices/pairings` | person | none | `{code_url, expires_at}`: `code_url` is `https://<request host>/api/v1/devices/pairings/<code>/claim` (`http` for a loopback host). The code is 16 random bytes, single-use, 10 minutes; only its SHA-256 is stored. The page shows `scadbuddy://pair?url=<code_url>` |
| `POST /api/v1/devices/pairings/{code}/claim` | the app (the code is its credential) | `{name, model?, app_version?, capabilities, public_key?}` | `{device_id, token, expires_at, hard_cap_at, renewable, away_origin?}`. An unknown code is 401, one spent or expired 410 `code_gone`, a capability not of the four 422, a `public_key` that is not an ECDSA P-384 SubjectPublicKeyInfo (DER, standard base64) 422; none makes a device. The token is `sbdev_` and 32 random bytes; only its SHA-256 is stored. `renewable` is true when core kept the key ("Token renewal" below). `away_origin` (#8709) is the stored setting `device_away_url`, the origin the app dials when the claim's origin gives no answer; it is left out when unset, not an https origin, or the claim's own origin |
| `POST /api/v1/devices/renewal-challenge` | the device, with its token even after its idle hour | none | `{challenge, expires_at}` ("Token renewal" below). 401 `device_unauthorized` for a token that is unknown, revoked, of a revoked device or past its hard cap; 403 `no_renewal_key` for a device paired with no key; 429 `renewal_rate_limited` (with `Retry-After`) past `ChallengesPerHour` challenges of the token in an hour; 503 `renewal_unavailable` before the migration |
| `POST /api/v1/devices/renewal` | the device, with the token it asked the challenge with | `{challenge, signature}` | `{token, expires_at, hard_cap_at}`: a new token, the device's other tokens stopped. The 401, 403 and 503 of the challenge; 401 `renewal_refused` for a challenge that is not this token's or a signature that does not verify, 410 `challenge_gone` for one spent or expired |
| `GET /api/v1/devices[?on_behalf_of=]` | person, assistant, flow | a delegate service names the person in `on_behalf_of` (422 without it) | `{devices: [{id, name, model, app_version, capabilities, created_at, last_seen_at, online, in_front, callable, expires_at, hard_cap_at, tasks_enabled, places}]}`: the caller's own (a delegate's: the named person's), not revoked, newest first. `online` is a request in the last 75 s (`last_seen_at`); `in_front` is a foreground heartbeat in the last 75 s (`front_at`), so a phone `online` but not `in_front` is listening behind and gets no call. `callable` is the call route's own rule (`Store.callable`): a call to a device whose `callable` is false is 409 `offline`, so a caller calls only a device whose `callable` is true (#8772). 403 `no_delegation` |
| `DELETE /api/v1/devices/{id}` | person | | 204. The device and its tokens are revoked, its open calls end `offline` (their undecided approvals are `cancelled`, and an approved one not yet used is revoked), and `device.revoked` closes its socket on every pod |
| `POST /api/v1/devices/heartbeat` | device | `{"foreground": bool}`, at most 1 KiB; an empty body is `true` (the app before #8574) | 204; any other non-empty body is 422. The app sends it every 30 s, in front or behind. `foreground: true` sets `devices.front_at` to now, `false` clears it; every heartbeat moves `last_seen_at` |
| `POST /api/v1/devices/{id}/calls[?wait=true]` | person, assistant, flow | `{method, args?, timeout_s?, on_behalf_of?}` | 202 `{call_id}`, or for an assistant's or a flow's `nfc.write` 202 `{call_id, pending_action_id}`. 403 `not_your_device` or `no_delegation`, 409 `offline` (with `"error": "offline"`) unless the device's last foreground heartbeat (`front_at`) is under 75 s (`OnlineWindow`) old, 422 `method_not_announced`, 422 `args_too_large` (args over 4096 bytes, or whose `device.call_requested` event would pass the bus's 4000-byte payload cap, `bus.Fits`; no call is made). `timeout_s` is 60 by default, at most 120, or at most 1800 (`StreamMaxTimeout`) for a stream call (below). Any other args key is 422 `bad_args`. With `wait=true`: 200 with the view (below) when the call ends `done` or `error`, else 504 whose `reason` is the outcome |
| `GET /api/v1/devices/calls/{id}[?on_behalf_of=]` | the device's owner, or the caller | a delegate service names the person in `on_behalf_of`, as in the call | `{call, events, result}` (below). 403 `no_delegation`, 404 `call_not_found` |
| `POST /api/v1/devices/calls/{id}/cancel` | the caller that made it, as for the confirm | `{on_behalf_of}` for a service | 200 with the view (below). An open call ends `cancelled` (#9097): its approval, if any, is cancelled, and `device.call_failed` (`error` "the caller cancelled the call") goes on `device:<id>` and `device:call:<id>`, so the app closes its call screen. A call that has ended, or whose deadline has passed, keeps the outcome it has or the deadline gives it. 404 `call_not_found` for anyone else |
| `POST /api/v1/devices/calls/{id}/confirm` | the caller that made it | `{on_behalf_of}` for a service | 202 `{call_id}`: the approved call is sent. 409 `approval_pending`, or `no_approval`. 409 `approval_denied`, `approval_cancelled`, `approval_expired`, `approval_used`, `approval_revoked` or `approval_mismatch` end the call `denied` |
| `POST /api/v1/devices/calls/{id}/events` | the call's device, while the call is open | `{events: [{kind, data?}]}`, at most 20; `kind` `tag_found`, `tag_progress` or `tag_lost`; `data` at most 1 KiB, which keeps each event under the bus's payload cap, and never `call`, `device`, `id`, `at`, `kind`, `topics` or `retention_seconds` | 204. 409 `call_closed`. 422 `event_too_large` if an event would not fit all the same (`bus.Fits`); then none is logged |
| `POST /api/v1/devices/uploads?call=&kind=` | the call's device, while the call is open | the raw bytes | `{key, media_type}`: `tag_dump` for an `nfc.*` call, `scan_image` for the others (422 `kind_mismatch`), stored with `Blobs.Put` and held in `blob_refs` as (`device_call`, the call's id) until the call's retention (below). A photo's type is read from its bytes (JPEG, PNG or WebP, else 415 `not_an_image`). A dump is JSON `{uid, tech, blocks: [{index, data_hex}], records}` with no sector trailer (422 `key_trailer`) |
| `GET /api/v1/devices/calls/open` | the device | none | `{calls: [{call, device, method, args, deadline}]}`, the fields of `device.call_requested`: the calling device's calls that were sent, have not ended and whose deadline has not passed, the first sent first, at most 100 (#8263). It applies the call route's online rule (#8624): only a device not revoked whose `front_at` is under 75 s old gets its calls. A device behind (`front_at` null or older) gets an empty list, though the request itself moves its `last_seen_at`. It only reads. The app reads it after each `subscribed` for `device:<id>`, each `resync`, and each accepted foreground heartbeat after which core may have seen it behind before (no accepted foreground beat on that link, one behind, or the last accepted foreground beat a minute or more before), because the socket gives no replay |
| `POST /api/v1/devices/calls/{id}/result` | the call's device, while the call is open | `{outcome: "error", error?}`, or `{outcome: "done", result: {read: {blob_key, uid?, tech?, complete?, missing_blocks?}}}` | 204 for an error. For done, `{read_id, uid?, complete?}`, a `device_reads` row. A blob this call's device did not upload, or of a kind not the method's, is 422 `foreign_blob`: no row, and the call ends `error`. A stream call's done is `{outcome: "done", result: {reads: n}}` with no read (a read is 422); it answers `{reads}`, core's own count of the call's reads, which the call's result keeps, and publishes `device.call_done` `{call, device, reads}` |
| `POST /api/v1/devices/call-read?call=` | the stream call's device, while the call is open | `{read: {blob_key, uid, tech?, complete?, missing_blocks?}}`, as the done result's read | `{read_id, say: {text, detail?}, ask?: {id, question, options}}`: a `device_reads` row with the call's next `seq`, and `device.tag_read` `{call, device, read_id, uid}` on `device:<id>` and `device:call:<id>`. `say` and `ask` are the call's consumer's reply (`Store.Stream`) when it owns the call, else `{text: "Read"}`. A `blob_key` the call already has a read of answers that read again (the same `read_id`, no second row or event, the consumer asked again), so the person's next tap of the tag, which posts the same dump again, gets the same read after a 502 or a lost reply. 409 `call_closed`, 422 `not_a_stream` for a call that is not a stream, 422 `foreign_blob` for a blob this call's device did not upload (that read only: the call stays open), 502 `stream_failed` when the consumer fails (the read row stays) |
| `POST /api/v1/devices/call-answer?call=` | the stream call's device, while the call is open | `{read_id, ask_id, option}`, `option` from 0 | 204 once the consumer has the choice. 409 `call_closed`, 422 `not_a_stream`, 404 `read_not_found` for a read that is not this call's, 502 `stream_failed` |
| `GET /api/v1/devices/reads/{id}` | as the read's call: the device's owner, or the caller | a delegate service names the person in `?on_behalf_of=` | `{id, device_id, call_id, at, kind, uid, tech, blob_key, media_type, complete, missing_blocks, seq}`: `seq` is a stream call's read's place in its call, from 1, and null for a single read |
| `GET /api/v1/devices/reads/{id}/blob` | as the read above | `?on_behalf_of=` for a delegate | the bytes, with their media type and `nosniff` (scriptless) |
| `PATCH /api/v1/devices/{id}` | person (the owner) | `{tasks_enabled?, places?}` (places: at most 20, each 1..100 chars, no control character) | the device as the list shows it. 404 for another person's device, 422 for a bad place |
| `GET /api/v1/devices/tasks` | device | | `{tasks: [DeviceTask]}`: the open tasks the device follows (assignee none or its owner; place none or in its `places`, or any place when `places` is empty), oldest first, each `TaskQuestion` plus `native` and `fallback_url`. 403 `device_tasks_off` when `device_task_answers` or the device's `tasks_enabled` is off |
| `GET /api/v1/devices/task?id=` | device | | one followed task, plus `context_view` (an entity card per `entity` block, else null). 404 `task_not_found` |
| `POST /api/v1/devices/task-answer?id=` | device | `{answer}`, optional `Idempotency-Key` | forwarded to Python's `POST /api/v1/tasks/{id}/answer` with an `X-Scadbuddy-Device-Assertion` (label `device-answer`) and no credential; Python's reply as it is |
| `POST /api/v1/devices/task-photo?id=&field=&source=` | device | raw JPEG, PNG or WebP | `{attachment_id}`: forwarded to Python's attachment route for `task:<id>` (label `device-photo`), or, when the photo field (`field`, else the task's one photo or file field) has `attach_to` (#9003), for that entity with `?task=<id>`: the fixed one, or the row the code `source` names when its scan field takes it (with `&source=<the resolved code>`, which Python resolves again), with the field's `role` (else `photo` for a photo field, `other` for a file field). 422 `not_a_photo`, `field_not_upload` (also with no `field` on a task of several photo or file fields where one has `attach_to`) or `attach_source_unresolved` |
| `GET /api/v1/devices/task-photos?id=&field=&source=` | device | | #9003: `{entity, photos}`, the image attachments (`id`, `filename`, `media_type`, `role`, `created_at`) of the entity the field's `attach_to` names, newest first, at most 50. 422 `field_not_attached`, `field_not_upload` or `attach_source_unresolved` |
| `POST /api/v1/devices/task-scan?id=&field=` | device | `{tag}` (a tag dump) or raw image bytes | `{code, resolved, fits, find}`: `find` is the finder's reply ("The finder") for the field's `expects`, by the definition the field's `x-find` names (`{"definition": "task.load_spool"}`) when it scans, else `task.scan`. `code`, `resolved` and `fits` are the accepted hit, else the only thing a ScadBuddy code or a bound tag named when the field takes it, else, when no other hit fits, the only thing that such a code or an equal value named (`fits` false), else empty (`internal/devices/find.go` `settle`). 422 `field_not_scannable` or `scan_invalid`, 503 `scan_unavailable` |
| `POST /api/v1/devices/find` | device | a finder's body ("The finder") | the finder's reply, as `POST /api/v1/find` answers a person. It needs no area `find` |
| `GET /api/v1/devices/notices` | device | | #11911: `{notices: [{id, attention, news, path, snapshot}], unread: [id]}`, what each printer has to say, those that need a person (`attention`) first: `news` changes when the notice says something new, a print's progress aside, `snapshot` is a Gooey `notification` surface (a `gooey.serve.v1.Snapshot`, proto JSON), from the package that the web's bell runs (`tools/go/gooeypages/printers`), and `path` the web page a tap opens. Core reads Python's `GET /api/v1/print/printers/now` as the device's owner (label `device-printers`) and stores nothing. `unread` names the notices of the printers whose own state could not be read, which the phone leaves as they are. 503 `printers_unread` when the whole read fails |
| `GET /api/v1/devices/task-image?id=&attachment=&field=&source=` | device | | the bytes of an attachment an `image` block of that task names, or with `field`, one of the entity that photo field's `attach_to` names (#9003) (label `device-image`), with `nosniff`. 404 `image_not_found` |
| `POST /api/v1/devices/task-labels?id=&block=` | device | none | #10360: prints the labels of the task's `print_labels` context block at index `block` (`{"print_labels": ["spool:<id or S-code>", "location:<id or L-code>"]}`) on the saved label queue. Core resolves each code, renders the labels with Python's `POST /api/v1/filament/labels` (`format` `pdf`, the template and fields from the settings; label `device-labels`), and sends the PDF with `labelprint.Service.PrintSaved` (above, "Label printing"). 202 `{queue, queue_name, job_id, job_state, job_state_reasons, labels}` when CUPS accepts the job. 404 `block_not_found`, 409 `labels_printing` while this process prints the same device's same block (a press again after the phone gave up waiting), 422 `label_ref_unknown` for a code that names nothing of its kind, Python's reply as it is when the render fails, the label printing problems above, and 503 `label_printing_unavailable` |

A call goes only to a device whose last foreground heartbeat (`front_at`) is under 75 s
(`OnlineWindow`) old: the call's 409 `offline`, `confirm`'s check before it sends an approved
call, and the deadline's `timeout` or `offline` all read `front_at`, not `last_seen_at` (#8574).

A call is `{id, device_id, method, args, caller_kind, outcome, created_at, deadline, sent_at,
ended_at, pending_action_id}`. `caller_kind` is `person` (a session cookie, or no one with auth
off), `assistant` (a person's access token, or a delegate service's credential, which names the
person in `on_behalf_of`) or `flow` (the projects worker's credential, likewise). Only a delegate
(`SCADBUDDY_DEVICE_DELEGATES`, or scope `devices.call`) may name a person; core has no proof yet
that the person asked (the agent's CRUD calls carry no turn principal), so the grant is the
check. By default only
the device's owner, and the owner's assistant and flows, may call it. `outcome` is null while the
call is open, then `done`, `error`, `offline` (the device had gone, or gone behind, at the deadline), `timeout` (it
was in front at the deadline), `denied` (its approval never came, or was refused) or `cancelled` (its
caller cancelled it). Core ends a call
at its deadline: a timer on the pod that took it, and every read of the call. `events` are the
call's `device.*` events from the event log, oldest first (`{id, kind, at, data}`), at most 1000.

A stream call (#8778, `stream.go`) is an `nfc.read` with args `{stream: true, title?}` (the
title 1 to 80 characters, no control character). It reads one tag after another until the person
ends it on the phone: the device uploads each tag's dump, posts its read to `call-read`, and ends
the call with `{reads: n}`. At its deadline a stream call with a read ends `done` with
`{reads: n}`, whether or not the device is still there; one with none ends as any other call. A
Go caller starts a call through `Store.Start`, with the call route's checks and refusals; it
answers the call's id and, for an assistant's or a flow's `nfc.write`, its pending action. Its
`StartIn.Created` runs in the transaction that inserts the call, before the call is sent, so what
it writes commits with the call. The
consumer `Store.Stream` (`Owns`, `Read`, `Answer`) gives the phone its reply to each read and
takes the person's choices; with none, each read answers "Read". When the KEK is set, the
devices area's store has the receive scan as its consumer (area `receive-scans`, below), which
owns a call only once a scan names it. Only a stream call uses
`device_reads.seq`: until the API has applied `20261205T0038Z_device_call_streams`
(`StreamsMigration`), a stream call is 503 `streams_unavailable` and every other call is served.

`nfc.write` takes `{records: [...]}`, 1 to 16 NDEF records, and nothing else: core never asks a
device to write raw blocks, sectors or keys, so it never writes a Bambu tag (the app refuses one
too). The records are the app's wire records (`NdefWire.cs` `Build`), a strict subset (`ndef.go`):
`text` (`text`, and `lang` and `encoding` if given), `url` and `absolute-url` (`text`: `scheme://host[:port]` then a path, query or fragment, with no userinfo and no opaque part, so the host an approval shows is the one it names), `mime` (`mediaType` and exactly one of `text` and `hex`), an external type `<domain>:<type>`
(exactly one of `text` and `hex`) and `empty`. Any other type or key is a 422. Core sends the device
the parsed form, and the approval's summary is built from that same form. An assistant's or a flow's `nfc.write` makes an `ai_approvals` row outside a session (tool
`device_call`, tier `outward`, 10 minutes), which the UI lists with the other pending actions. Its
`input_summary` shows all of what will be written: the record count, and every record's type and
content. A URI shows its scheme and host in full, the host in punycode; only its path, query and fragment are cut, at 80 characters.
A write whose summary would pass 2000 characters is refused (422
`write_too_large_to_approve`), never cut. It needs `SCADBUDDY_SECRET_KEY_FILE` for the input hash
(the HMAC of the device, the method and the args; 503 `not_configured` without it). The caller
confirms it once it is approved. The confirm hashes the call's stored args again (under the KEK
or the one before it) and refuses a mismatch (409 `approval_mismatch`, the call ends `denied`),
then uses the approval once. A person's own call is
sent at once: their click is the approval.

### Token renewal (#10853)

A token still dies after `SCADBUDDY_DEVICE_IDLE` unused, but a device paired with a key gets a
new one by signing a challenge (`renew.go`; spec "Token renewal", the owner's decision of
2026-12-19). The app makes the key in the Android Keystore, which never exports it, and sends its
public half in the claim. The device asks `renewal-challenge` with its token, idle or not, and
gets 32 random bytes (base64url) that expire in `ChallengeTTL` (2 minutes), bound to the device
and that token. It signs `RenewalMessage`, `scadbuddy-device-renewal-v1\n<device id>\n<challenge>`
in UTF-8, with ECDSA P-384 over SHA-384 (an ASN.1 signature, standard base64), and posts it to
`renewal` with the same token. The device's row is locked first, as a revoke locks it. Core checks
that the device and the token are not revoked and the token is before its hard cap, then the
challenge, then the signature. The first try spends the challenge, whatever its outcome
(`device_renewals.outcome` `renewed` or `refused`, which records each renewal). A renewal stops the
device's other live tokens, so a renewal whose answer was lost can be tried again with the token
the app holds, and answers a token whose hard cap is the old one's: a renewal never moves it. A
challenge asked with a token counts against that token's `ChallengesPerHour` (6). The rows of a
device older than `SCADBUDDY_DEVICE_HARD_CAP` are deleted at its next challenge. Until the API has
applied `20261219T1626Z_device_renewal` (`RenewalMigration`), a claim keeps no key and answers
`renewable` false, and both renewal routes are 503 `renewal_unavailable`. A stolen token alone can
ask for a challenge but not sign one, so it still dies after its idle hour.

### Retention (#8251)

A call stays for `SCADBUDDY_DEVICE_CALL_RETENTION` after it ended. Then one transaction deletes
the `device_calls` row, its `device_reads` rows (`ON DELETE CASCADE`) and its uploads' holds
(`device_call`, the call's id), and the blob sweep takes the bytes after its grace. A call that is
still open with a deadline that far back (its pod's timer was lost) goes too. Revoking a device
deletes none of its calls: the retention takes them in time. A read's id and `blob_key` that a
caller kept (the assistant's device tools hand them on) go stale then: `GET
/api/v1/devices/reads/{id}` answers 404, and the bytes stay only while a consumer's row holds
them. The sweep deletes 500 calls per
transaction, skips a call another transaction holds locked, and can run twice. A batch waits at
most 20 s for a consumer's lock on a read (`lock_timeout`). A batch that times out, or loses a
deadlock or a serialization race, is tried again, at most 3 tries in all, and the activity
heartbeats before each try and every 15 s while it runs. In the same transaction, a batch writes
the (`tag_read`, its id) hold of each tag read made from one of its reads that has none (one
written before the migration's insert triggers, below), and fills such a row's empty
`device_blob_key`, so no tag read loses its only hold or its name of the blob. A batch locks its reads first, in
the order a consumer does (the read, then the rows it writes), so a consumer and the sweep
cannot deadlock. Until the API has applied migration `20261128T2057Z_device_call_retention` (it
is in `scadbuddy_migrations`), a sweep deletes nothing and logs that it waits, and a tag read
writes no `device_blob_key`, so a core that starts before the API's migration still serves.

A consumer of a read holds the bytes under its own row, so the read's bytes stay after the
call goes: a tag read made from a device read holds the read's blob as (`tag_read`, its id), in
the transaction that writes the row (a second post of the read adds no second hold; migration
`20261128T2057Z_device_call_retention` gave the rows before it theirs), and a code scan holds its
photo as (`code_scan`, its id). Each takes a share lock on the `device_reads` row before it
writes that hold, in the same transaction, so a sweep that deletes the call waits until the hold
is in place. A code scan whose read the sweep took first is a 404 `read_not_found` and writes no
row. A tag read in that case writes its history row without a hold of the read's blob, because
Python has already recorded the read. Neither has a foreign key to `device_reads`: a history row
keeps its `device_read_id` as a plain record, and names the blob it holds in `device_blob_key`,
so the held bytes can be found after the read row goes. The insert trigger below writes it with
the row, and leaves it null when the sweep took the read first. A row without it gets it once: from the migration
for the rows before it, from a second post of the same read, or from the sweep. The keep
trigger `filament_tag_reads_keep` allows that one fill of an empty `device_blob_key`, as it
allows a tag merge to move `tag_id`; it refuses any other change. The migration also adds two
insert triggers, so every writer of a tag read from a device read, an older core during a deploy
included, names and holds the blob in the insert itself: `filament_tag_reads_device_blob`
(BEFORE) takes the same share lock on the read and fills `device_blob_key`, and
`filament_tag_reads_hold_device_blob` (AFTER) writes the (`tag_read`, its id) hold. An insert
whose read the sweep took first names and holds nothing.

The sweep is one Temporal activity, `devices.sweep_retention`, in the workflow `DeviceRetention`,
both on core's devices worker (queue `SCADBUDDY_TEMPORAL_TASK_QUEUE_DEVICES`). Core keeps the
Temporal Schedule `scadbuddy-device-retention-<queue>`, one per queue name: every hour, overlap
`SKIP`, made (and run once) at the first start with that queue name, a test's queue as well as
prod's, brought to the build's spec and action at each start after that; an operator's pause
stays. A try that fails is tried again 3 times, 10 s, 20 s and 40 s apart (the backoff is capped at 2 min); the next
tick is the last retry. Both need the area `devices` and `SCADBUDDY_TEMPORAL_ADDRESS`; without
the address core logs that the retention does not run.

A call and its events go over the bus, as opaque events (Python has no model for them), each kept
7 days (`retention_seconds`). Core publishes `device.call_requested` `{call, device, method, args,
deadline}` on the topic `device:<device id>` and `device.revoked` `{device}` on the same topic;
each event a device posts as `device.<kind>` `{call, device, …data}`, and the end as
`device.call_done` `{call, device, read_id, uid?, complete?}` (a stream call's: `{call, device,
reads}`) or `device.call_failed` `{call, device, outcome, error}`, on the topics `device:<device
id>` and `device:call:<call id>`. A stream call also publishes `device.tag_read` `{call, device,
read_id, uid}` for each read, on the same topics. Each pod's
listener hears every event, so a call reaches the device's socket on whichever pod holds it.

A device holds the realtime socket (area `ws`) at a path of its own, `WS /api/v1/devices/ws`.
The same server serves it, but only a live device token opens it, checked before the gate in
every mode, `off` and `observe` too: no credential, a person's credential, or a bad, revoked or
expired device token is 401 with no body (403 when `devices` is not named). So that path, and
the other device-token paths, may be public away from home, while `/api/v1/ws` stays behind the
SSO host's login; `/api/v1/ws` refuses a device token (401). A device follows
`device:<its id>`, and `tasks` and `task:<id>` while the setting `device_task_answers` and its own
`tasks_enabled` are on (#8574), `task:<id>` only for a task it may read (its owner's or nobody's, at
one of its places), at most 8 distinct task topics in one subscribe frame; any other topic is an
`unknown topics` error. Each `task.changed` frame is read again before it is sent: a device gets it
only while both switches are on, and only for a task it may read, or one its socket already knows whose row is gone.
The socket knows the open tasks its list read shows (read at the `tasks` subscribe and at each
resync), the open tasks it got a frame for, and each `task:<id>` it follows (at a resync, only one the device
may still read, read again). So a known task's last
frame still reaches the device after its run was deleted and its row is gone. A failed read refuses a task frame, but a known task stays known. A socket knows at most `MaxKnownTasks` tasks, and logs a warning once when it is full. It warns again only after a resync or a `tasks` subscribe leaves it with room and it fills up again. Its socket closes with 4401 on
`device.revoked` for it, and when its token is no longer live, read at each keepalive (25 s) and at
each resync. The handshake moves the expiry, as every device request does; the keepalive and resync reads do not. A person's socket may follow
`device:call:<id>` of a call whose device it owns, or that it made, at most 8 distinct call topics in one subscribe frame (a topic named more than once is read once). A device event's frame is
`{"type": "event", "id", "kind", "topics", "data"}` with the event's own fields as `data` (all but
`id`, `at`, `kind`, `topics` and `retention_seconds`): the device needs a call's method and args.
Python's socket follows no `device:` topic, so a device needs core's `ws` area.

## Receive scans (#8778)

Area `receive-scans` † (`internal/receiving`, design
`docs/superpowers/specs/2026-12-05-receive-by-rfid-design.md`) receives a box of Bambu spools by
their tags. A scan is one stream call (`nfc.read` `{stream: true, title: "Receive invoice
<number>"}`) on the starter's phone. Its consumer, the devices area's `Store.Stream`, records each
read through `tagreads` (`Reads.RecordDeviceRead`: the history row, the tag and its UIDs, source
`app`, the scan's starter as its actor), keeps one `receive_reads` row per invoice and tray UID
(block 9), matches the tag's variant id to the invoice's lines, and answers the phone in the same
reply. The tables are `receive_scans` and `receive_reads` (migration
`20261205T0152Z_receive_scans`). The phone's reply to a read:

| What the read is | Row | The phone says |
|---|---|---|
| A read the scan kept already (the phone's retry of the same `blob_key`, also one that overlaps the first post) | the one it kept | as it was kept |
| Not a MIFARE Classic 1K read, or its block 1 or block 9 is blank | none; `not_bambu` counted | "Not a Bambu tag" |
| A Bambu read without block 1 or block 9, or blocks that do not decode | none; `partials` counted | "Tap it again" |
| A tray UID the invoice has a read of (the same tag, or the spool's other side) | none; `repeats` counted | "Already read: line N" |
| A tag bound to a spool that an invoice line received | kept | "Received before" |
| A variant on no line (a bundle's SKU names none) | kept, `lines` empty | "Not on this invoice" |
| Any other | kept, with its `lines` | "Matched: line N", and, when its lines hold a spool's and a refill's SKU, an ask with one option per line; the person's answer is its `choice` |

A read that keeps no row is counted once per device read: its first post writes a
`crud_requests` row (caller `receive-scans`, key the device read's id) in the counter's
transaction, and a retried post of it finds that row and counts nothing (plan Ruling T1-4,
#9879; test `TestARetriedCountedReadIsCountedOnce`). `tagreads` records one tag read per device
read (`filament_tag_reads.device_read_id`).

The join is `SameVariant` (plan Ruling 21): the material parts equal, and the colour parts equal
as a letter and a number with no leading zero (a tag's `A00-B01` is a SKU's `A00-B1`). A tag's
variant outside `invoiceparse.IsVariant` joins no line. The tally counts each line at most its
room, a read on several lines toward their
sum, and no read whose spool an invoice line received before. A line's room is the whole units
the delivery brings: in a draft, its `received_units`, else its billed units (`quantity` ×
`pack_size`); in an owed scan, its `owed_units`. A line with no room matches no tag.

| Route | Body | Answer |
|---|---|---|
| `POST /api/v1/inventory/invoices/{invoice_id}/receive-scans` | `{device_id, run_id?, timeout_s?, on_behalf_of?}`; `timeout_s` 1 to `devices.StreamMaxTimeout`, which is also its default; `run_id` only from a service delegate (the agent's flow tool) | 201 `{scan_id, call_id, mode, expected}`. A caller that is not a service (a person's session or token) and names a `run_id` is 400 `run_id_not_allowed`, so a person cannot claim a run's scan or hold it from the run (plan Ruling F-3; test `TestAPersonCannotNameARun`). A draft is mode `draft` and needs `import_run_id` equal to `run_id` (409 `not_claimed`); a confirmed invoice that owes units is mode `owed`; else, or with no line whose SKU names a variant still to come, 409 `nothing_to_receive`. An open scan of the invoice, unless its call has ended, is 409 `scan_open` with its `scan_id` when the scan's `run_id` is the caller's `run_id`, else 409 `scan_held` with no `scan_id`, so two runs never share a scan (plan Ruling T7-7; test `TestAnotherRunsStartIsScanHeld`). The call's caller kind is `flow` when `run_id` is set. The devices call route's refusals come through with their `reason` |
| `GET /api/v1/inventory/receive-scans/{scan_id}?wait_s=0..100` | | `{scan: {id, invoice_id, mode, state, call_outcome, call_error, created_at, ended_at, repeats, partials, not_bambu}, tally: {matched, expected}, reads: [...]}`. `state` is `scanning`, `ended` (it ended `done`) or `failed`. `reads` are every read of the invoice, oldest first, each `{id, seq, at, tray_uid, tag_uid, tag_id, variant_id, colour, lines, choice, holder}`, `holder` the spool its tag is bound to now (`{spool_id, item_id, costed, archived, received}`) or null. With `wait_s` it holds while the scan is scanning. A scan the caller may not read is 404 `scan_not_found` |

Each refusal the area's routes answer carries `code`: one from the devices store keeps its
`reason`, with a `code` equal to it, and a body, field or query value that does not match the
route is `receive_scan_invalid`. The refusals that the gate or `crud.Serve` answer (401 and 403,
a 413 for a body too large, a 503 when the database is unavailable) carry none. Both routes are
the person's, or a delegate's that names the person in `on_behalf_of` (the body's, or the
query's for the read), as the devices call route takes it; a delegate reads only a scan it
started for that person as its own delegate kind (the kind before `run_id` makes the call a
flow's; `receive_scans.caller_kind`), as the devices read rule. The scan's row is written in the
transaction that inserts its call (`devices.StartIn.Created`), so it commits before the call
reaches the phone; when the call is then not sent, the start ends the scan with it. A read of a scan ends it once its call has ended:
`ended_at` and `outcome` are the call's; when the call's retention deleted it first, `done` if
the scan has a read, else `gone`. Until the API has applied `20261205T0152Z_receive_scans`
(`receiving.Migration`), both routes answer 503 `receive_scans_unavailable` and the consumer
owns no call, so every other stream call is served. The area needs the KEK, as the consumer
reads each dump from the blob store. Core refuses to start when `SCADBUDDY_CORE_AREAS` names
`receive-scans` without `devices`, whose store consumes the phone's stream reads (`main_test.go`
`TestASealedAreaNeedsTheKEKAndTheOthersDoNot`).

## Telemetry

Core sends OpenTelemetry traces, metrics and logs over OTLP/HTTP, set up by the shared
`tools/go/telemetry` module (#7667, epic #988). Only the standard `OTEL_*` variables set it:

| Variable | What |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | The collector's base URL: `/v1/traces`, `/v1/metrics` and `/v1/logs` go there. Unset, with no signal's own endpoint, telemetry is off and costs nothing |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `…_METRICS_ENDPOINT`, `…_LOGS_ENDPOINT` | One signal's full URL, used as is |
| `OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER`, `OTEL_LOGS_EXPORTER` | Unset or a list that names `otlp`: on. `none` turns that signal off; any other value too, with a warning |
| `OTEL_SDK_DISABLED` | `true` turns every signal off |
| `OTEL_SERVICE_NAME` | Default `scadbuddy-core` |
| `OTEL_RESOURCE_ATTRIBUTES` | Added to the resource, as for the API (`deployment.environment=prod`) |
| `OTEL_TRACES_SAMPLER`, `…_ARG` | Replace the default sampler, which is the API's: a client span with no parent (a query from a background loop) is dropped |
| `OTEL_EXPORTER_OTLP_HEADERS`, `…_TIMEOUT`, `…_CERTIFICATE`, `OTEL_METRIC_EXPORT_INTERVAL`, `OTEL_BSP_*`, `OTEL_BLRP_*` | As the SDK reads them |

A setting telemetry cannot use (such as a malformed endpoint URL) is logged once as
"telemetry is off", and core runs with every signal off; it never stops core.

- **Traces.** Each request on both listeners is a server span, a child of the `traceparent` it
  carries. A route Go answers names it as the API's FastAPI spans are (`GET
  /api/v1/internal/crud/agent/sessions/{session_id}/events/last-seq`) and sets `http.route`;
  spans carry `http.method`, `http.status_code` and `http.request.method`,
  `http.response.status_code`. A forward is a client span to the upstream, and Python gets its
  `traceparent`, so Python's span is a child of core's: one trace. Every query, batch and pool
  wait is a span (`db.system=postgresql`, the statement's text with its values bound apart, named
  by `db.query.summary`). A 5xx is an error; a problem records `scadbuddy.failure_class` and
  `scadbuddy.problem.reason`. `/healthz`, `/metrics` and `/telemetry/v1/traces` are not traced,
  as in Python. No path, query string or header is recorded.
- **Metrics.** `http.server.request.duration`, `http.server.request.body.size`,
  `http.server.response.body.size` (by method, route, status), the same three as
  `http.client.*` for the forward, `db.client.operation.duration`,
  `db.client.connection.count` (used, idle), `db.client.connection.max` and
  `pgxpool.acquire.waits`, `…wait_time`, `…canceled`; the Go runtime's (`go.goroutine.count`,
  `go.memory.used`, `go.memory.class`, `go.gc.count`, `go.gc.pause.time`, `go.processor.limit`,
  `go.schedule.duration`, …) and the process's (`process.cpu.time`, `process.memory.usage`,
  `process.unix.file_descriptor.count`, `process.uptime`). The event stream's:
  `scadbuddy.events.subscribers` (open, by `transport`: `changes` or `ws`),
  `scadbuddy.events.frames` (by `transport` and `frame`), `scadbuddy.events.resyncs` (by
  `transport` and `reason`: `place`, `gap` or `overflow`) and
  `scadbuddy.events.listener.reconnects`. The AMS units' `scadbuddy.ams.humidity` (`%`) and
  `scadbuddy.ams.temperature` (`Cel`), by `printer_id`, `printer`, `ams_id` and `ams`
  (`internal/printrecordings` `ObserveAMS`, #9261). `scadbuddy.auth.would_refuse` (by `class` and
  `reason`) counts the requests and sockets `observe` serves that `enforce` would refuse
  (the gate's one instrument). With a Temporal address, the Temporal Go SDK's own metrics,
  named with the prefix `temporal_` (`temporal_request`, `temporal_request_latency`,
  `temporal_activity_execution_latency`, …), in the scope `go.temporal.io/sdk`
  (`internal/temporalx` `options`, through the SDK's
  [OpenTelemetry handler](https://pkg.go.dev/go.temporal.io/sdk/contrib/opentelemetry#NewMetricsHandler)).
  Its counters are monotonic sums. Its latencies are histograms in seconds (unit `s`), with
  bounds up to 120 s (`latencyBuckets`), since a poll waits up to about a minute. Always
  cumulative.
- **Streams.** A change stream or a socket ends its server span when it starts
  (`telemetry.Streaming`), so no span stays open for the hours a stream lasts; its
  `http.server.request.duration` is the time to its start. A socket's span has status 101.
  What a socket does later (a `check`, a session read) is a root span of its own (`ws check`,
  `ws session`), linked to the socket's span.
- **Logs.** The JSON on stderr stays, with every attribute. With logs on, each record also goes
  over OTLP, and a record logged in a request carries its `trace_id` and `span_id` (on stderr
  too). The OTLP copy leaves out the attributes `path`, `error`, `err`, `url`, `query` and
  `dsn`, and any value that is a URL with credentials; a message's credentials are replaced
  (`telemetry.DefaultKeep`). The `log` package's lines (net/http's and the forward's, which
  can hold client addresses and upstream errors) stay on stderr only (`SetDefaultLogger`).

At a stop, the servers drain and the three signals flush within the 20 s shutdown.

## Where it differs from Python

- The credential is checked before the body is read, so a malformed body with no credential is
  401, not 422.
- `NaN` and `Infinity` in an event's JSON are refused (422). Python took them, and the log's
  `::jsonb` reads then failed.
- A 422's `errors[].loc` is the same; `msg` may differ. Clients read `loc`.
- An unexpected error is a 500 with detail `InternalError`, not the Python exception's name.
- The KEK files are read once, at the start. Python reads them again after a failed read, and
  answers 503 `kek-missing` while it has none; here a sealed area without a KEK does not start.
- Times are written in UTC. Python writes them in the database session's time zone, which is UTC
  on prod. A time sent with no offset is read as UTC, not in the database's zone.
- A body bound refuses a body with no `Content-Length` (411) on the routes with one, except
  `workspace/file-writes`, which answers it in `_write_body`'s words after its Content-Type
  check (see the workspace area). Python's JSON gate counts a chunked body instead. Any other
  multipart write with no `Content-Length` is 411 before its Content-Type is checked.
- A number, boolean or UUID in a body is read strictly: pydantic's lax mode also takes a numeric
  string. A UUID in another spelling is still read and written lower-case with hyphens. The
  blob, background-task and workspace areas refuse `5.0` for an integer (422), and a time given
  as a number.
- The approvals' input hash refuses JSON past 512 levels; Python's parser goes to about 1000.
- A lone surrogate escape (`"\ud800"`) in a gate response is kept, so its hash is the agent's,
  and it is written to the log escaped, as `JSON.stringify` writes it. Python could not send it to
  Postgres. In any other body text it reads as U+FFFD.
- `session-turns`' writes wait for a connection for at most 10 s (503 `pool_busy`), and for the
  row's lock for at most `lock_timeout` (503 `row_busy`), as in Python.
- A token's `expires_at` is read by Postgres, so it takes most of what `timestamptz` takes. Its
  special values (`infinity`, `now`, `today`, `tomorrow`, `yesterday`, `epoch`) are refused, as
  pydantic refused them; a value Postgres does not take is a 422 at `["body", "expires_at"]`.
- A package write's `plugin_packages.changed` is logged and NOTIFYed after the commit, in the
  request's handler but not under its cancellation. Python queued it on its outbox.
- A re-pin whose review's `name` is a list or an object names it as JSON in the 409's detail,
  not as Python's `repr`.
- `POST /flow-blobs/{subject}`: a malformed multipart body's 422 has other words, and an image's
  `size` is a JSON number (Python also took a numeric string).
- `POST /sessions`: a scope's size counts each number as it was sent; Python counted its own
  spelling of it (`1e3` as `1000.0`).
- `POST /workspace-blob-refs` answers 204 with no `Content-Type`.
- Inventory: a service's `use` is 409 `handler_not_built` (its consume is `consume.service`,
  which K1 does not build, R-K1-7); phase 2 answered `item_not_counted`. The other new codes
  replace phase 2's as R-K1-23 says. A problem's extensions are written `code` first, then by
  name.
- Inventory: the shop's currency is the `orders_currency` row when it holds a code, else
  `SCADBUDDY_ORDERS_CURRENCY`, else `USD`. A row that holds JSON `null` reads as no row.
- Inventory: every kind read carries `number` (from `item_kinds_number_seq`) and `code`,
  `K-<number>` (#6955, the owner's decision of 2026-11-27). A kind create with no `id`, and a
  model kind that a `compatible_with` code makes, get the id `k<number>`. A typed id of `k`
  and digits is 422 `bad_input`, as `KindInput` refuses it.
- Inventory: `GET /items/{id}/estimate` is new (Python's `estimate_unit_cost` had no route): it
  answers `{unit_cost_minor, cost_unknown}`, or the refusal a take of `qty` would give.
- Inventory: an item create or save that is not complete is 422 `missing_required_properties`
  (R-K1-33). Each `invalid[].reason` is `does not fit '<keyword>'`, and not the message of
  `jsonschema`'s `best_match`. A sent value that does not fit is 422 `bad_property_value` with
  the detail `property '<key>': does not fit '<keyword>'`. The keys, the keyword and the status
  are Python's; `store/testdata/property_values.json` holds the vectors that both languages
  run. Where a list's string does not fit, the keyword is that string's keyword, as
  `best_match` names it, not `items`. A patch with more than one bad key names the first key
  in key order; Python names the first in the order sent.
- Inventory purchasing (#9006, K3 layer 3): an item of the special type `filament_spool` is an
  item like any other. Its special type's `requires_properties` (`rgba`, `diameter_mm`) are the
  check, and `filament_item_refused` is gone from Go. An offer is for an item of any kind.
- Inventory purchasing: an offer for an archived supplier, or the restore of its offer, is 409
  `supplier_archived`; `inventory/offers.py` answered 404 `supplier_not_found`. A supplier's
  `product_count` counts its unarchived offers of every item.
- Inventory purchasing: a price is written plain (`"18"`), as `OfferPricePoint` writes it;
  `purchasing_models.py` `PricePoint` wrote the column's four places (`"18.0000"`). A point
  also has `offer_id`, `created_at`, `price_per_unit` and, for a filament offer, `price_per_kg`.
  Points of one day and one write time are ordered by id, newest first.
- Inventory purchasing: the price sheet has a row for each unarchived offer of every item,
  ordered by the spool type's code, else the item's name. A row that is not filament has
  `type_code` null, `type_label` the item's name, and its `change_pct` compares the prices
  per unit.
- Inventory purchasing: the stats also answer `received`, each kind's units (or the lots'
  quantity) that the confirmed lines made. `spend` is `"0"` for a supplier with no line.
- Inventory purchasing: a list is an object (`{suppliers}`, `{stats}`, `{offers}`, `{prices}`,
  `{rows}`), and `archived=true` takes the archived rows too (Python's filament routes named it
  `include_archived`). `PriceDelete` answers 200 with the point deleted; the public route
  answers 204. `SupplierLinkBambuddy` answers 409 `supplier_exists` where `link_bb_on` gave
  `None`.
- Inventory invoices (#9006, K3 layer 4): a line is the one line model of every kind (`kind`,
  `item_id`, `offer_id`, `pack_size`, `received_units`, `owed_units`, `proposed_item`,
  `adopt_ids`, `received_at`), not `filament_invoice_lines`' filament columns. It also answers
  `billed_units`, `free_units`, `short_units` (billed less received less owed), `made` (each
  lot and unit of the line, with a unit's spool) and `links`. `unit_cost` is `allocated_cost`
  over the units received plus the units owed, not over `quantity`; the two are the same for
  a line of packs of 1 received as billed. `inventory.InvoiceReceiveOwed` (#8778, POST
  `…/invoices/{invoice_id}/lines/{line_id}/receive-owed`) receives owed units later at that
  unit cost. `inventory.InvoiceLineKind` (#9290, POST
  `…/invoices/{invoice_id}/lines/{line_id}/kind`, `store/line_kind.go`) marks a confirmed
  expense line `personal` or a personal line `expense` again, or makes an expense line
  `stock` or `asset` of an item (#9291), which receives or adopts its stock through the
  confirm's `Confirmer.stock`; both are in `docs/features/inventory.md` "A personal line".
- Inventory invoices: each refusal has a code. Python's 422 `InvoiceRefError` is
  `bad_invoice_ref` (a missing or archived supplier, a missing item or offer, an offer of
  another supplier or item) or `invoice_out_of_range` (a column check); a mixed line tax is
  422 `mixed_line_tax`, `money.ErrInvoiceMath` 422 `invoice_math`, a bad proposed item 422
  `bad_proposed_item`. The 409s are `invoice_exists` (with `existing_invoice_id`),
  `invoice_confirmed` and `import_run_changed`; no invoice is 404 `invoice_not_found`.
  A line that adopts more stock rows than it received breaks the CHECK
  `invoice_lines_adopt_ids`, so every update of it is refused: 409
  `invoice_line_over_adopted`, with `line_id` when the write can name the line (#9175). When
  it cannot, the detail says only that the API's start-up log names each such line; it holds
  no SQL, since the browser shows it (#9182). The migration
  `20261130T2258Z_invoice_lines_adopt_names.sql` logs a warning for each such line once.
  While such a line exists the CHECK stays NOT VALID. The API tries to validate it at each
  start, after the migrations, and logs each line that still breaks it with its invoice
  (`backend/scadbuddy/render/pg_store.py` `validate_adopt_check`, #9182). So the CHECK
  becomes valid at the first start after those lines are fixed; the 2258Z file's header
  does not say that.
- Inventory invoices: a line's `offer_id` must be an offer of the invoice's supplier, and of
  the line's item when it names one; with no `item_id` the offer's item is the line's, and
  with no `pack_size` the offer's pack. Python checked only that the product existed.
- Inventory invoices: a `proposed_item` names its kind as `kind` (as the K3 migration wrote
  the filament ones). A filament one carries its `spool_type` (Go checks only `code`, `rgba`,
  `label_weight_g` and no `properties`; the confirm checks the rest), any other its `name` and
  its kinds' required property keys. Its `offer` takes no supplier or item.
- Inventory invoices: `InvoiceDelete` answers 200 with the draft as it was; the public route
  answers 204. `InvoiceSetFile` takes the key the API or the area `invoice-file-uploads` stored, and
  a list is `{invoices}`.
- Inventory invoice candidates: an answer is `{candidates: [{position, items, adopt}]}`, not
  `uncosted` and `costed` spool lists. `items` are the items the line could be, by the
  supplier's offer SKU, then the item's `mpn` property, then the item's name as whole words of
  the description, then the line's `colour_code` against the item's `colour_code` property.
  Bambu Studio's colour code table is a file in the API's image, not a table, so Go matches the
  code itself and not its colour. `adopt` is one list, uncosted first, with `costed` on each
  entry: every lot and unit of the line's item or a matched item that no invoice line
  received, and what the matcher of the item's special type finds (`store/candidates.go`
  `adoptMatchers`). For `filament_spool` that is Python's spool match: every spool, archived
  ones too, whose effective material and RGBA are the line's spool type's or its proposed
  type's, untyped spools and spools of other types included; a spool on an invoice line is
  costed and names it in `invoice_line_id`. An untyped spool has no unit, so its entry names
  only `spool_id`.
- Inventory spool writes (`store/spools.go`, `store/spool_types.go`, #9006 K3 Task 7): a ledger event's `data.author` has no `tool`, which Go's Actor does not carry. An
  adopted spool's `edited` event that moves its grams from above 0 to 0 adds nothing to
  the shopping list (`ledger.py` `_check_empty`, R-K3-7).
- Inventory invoice confirm (`store/confirm.go`, #9006 K3 Task 8): the refusals have codes,
  409 `invoice_no_lines`, `invoice_supplier_archived`, `invoice_currency` (with `currency`
  and `shop`), `invoice_not_reconciled` (with `difference`) and `invoice_line_refused`. A
  refusal of a line's step (a spool, a spool type, a receive) keeps its own code, and each
  refusal of a line names its `position`. The answer is the invoice with `new_type_ids`; a
  confirmed invoice answers it with no `new_type_ids`. A line's offer is found per item: a SKU
  that another item's offer has gets an offer of the line's item, where Python refused the
  line. A SKU from a line's description has at most 100 characters (the offers' bound), not
  128. Each unit costs `allocated_cost` over the units received plus the units owed (ruling 4,
  #8778), and a spool costs
  that over its label kilograms. A line's price point is `line_total` over the units billed,
  times the offer's pack size: the price of one pack. A line of units receives at most 100
  units (the units' bound). A line whose `line_total` is 0 (#9301, `store/zero_cost.go`)
  needs the body's `zero_cost` entry: its price point is `offer_value_minor` over the
  currency's minor units, and a spool type's line sets the type's `cost_per_kg` to
  `type_cost_per_kg` (the price book import prices its row), and an `edited` event on each unarchived spool
  of the type with no cost of its own; the line's stock keeps cost 0. Without the entry the
  confirm is 409 `zero_cost_line_needs_value` (with `positions` and `type_cost_positions`);
  an entry that fits no $0 line, or two $0 lines of one type with different type costs, is
  422 `bad_input` (with `positions`). The amend takes the same `zero_cost` for each $0 line it
  adds, or that has an offer and whose `line_total` its respread changes, with the same refusals.
- Inventory: `GET /kinds/{kind_id}/schema` also answers `item_required` (R-K1-33): the keys an
  item of the kind must have a value for. They are the kinds' merged `required` keys, ancestor
  first, then the special type's `requires_properties`, each once (`store.Kinds.Schema`).
  `backend/scadbuddy/inventory/kinds.py` `kind_item_schema` gives the same keys;
  `store/testdata/special_requires.json` holds the `requires_properties` that both languages
  test.
- `POST /workspace/file-writes`: a body over 32 MiB is refused (413) by core's body bound in its
  words; Python's body gate refuses it in its own. A store failure's 503 names the store error's
  class (`Class()`), else `Exception`, where Python names the exception's type. A meta that is no
  JSON says `JSON decode error`, and an event that is no JSON names Go's parse error.
- `POST /fetch-grants`: a host that is not ASCII, or one that starts `xn--`, is checked by
  `golang.org/x/net/idna`'s registration profile, not Python's `idna` package. Both apply IDNA
  2008; a rare label may be taken by one and refused by the other. A port that `int()` reads
  with non-ASCII digits counts as one.
- An operation's request, result and error, and a fork's copied events, are written as
  Python's `json.loads` and `json.dumps` write them (`jsonv.Loads`), but `NaN` and `Infinity`
  in the JSON text are refused.
- An operation's activity title capitalises the kind as `str.capitalize` does for the simple
  case mappings, the final sigma and a few full title mappings; a rare character outside them
  may differ.
- `POST /forgotten-subjects/{subject}`: an ancestor whose key went while its fork's range is
  read is a 500, as in Python; a NaN in a copied event is a 500, where Python copied it.
- `filament-presets`' diff compares two values by their JSON text, not by Python's `!=`. So
  `1` and `1.0` are a change in Go. So are two nested objects that differ only in key order,
  which Python's `!=` calls equal. Bambu Studio's values are strings and string lists, and
  there the two agree.
- `filament-presets` reads a document blob of at most 1 MiB, and an unzipped member `file`
  of at most 1 MiB. A larger one is `document_too_large`. Python reads with no cap.
- `filament-presets` gives `document_unreadable` for a document that is JSON but no object.
  Python's `FilamentPresetStore.read` reads it as `{}`.
- A `filament-presets` read of a lost blob changes no row. Python's read forgets the
  `store_blobs` row.
- `package-mirrors`: a mirror past its limit is refused with the CRUD headers (Python's body gate
  answered without them). A mirror's `GET` is the whole body with no `ETag`, `Last-Modified` or
  range answers (Python's `FileResponse`). A version in a zip's path is decimal digits only
  (pydantic's lax mode also took a sign or spaces), and a last segment that does not end `.zip` is
  a 404 from Go.
- The event stream: a replayed typed event takes what pydantic's lax mode takes for its fields
  (an int as a whole float or a text of digits, a bool as `0`, `1` or a word), but not every
  other coercion pydantic makes; an event it does not take is a `resync`, as in Python. A lone
  surrogate escape in a socket frame reads as U+FFFD. The socket offers no compression
  (`permessage-deflate`); the messages are the same. Each process caps its own sockets: with
  core in front, Python's cap no longer counts them.
- The socket reads a message of at most 64 KiB, which holds Python's largest frame (16,384
  characters of up to 4 bytes each). A bigger one closes the socket with 1009; Python read up
  to 8 MiB and answered `frame too large`. Pings and pongs take from the frame rate, as
  messages do, and a pong counts only after a keepalive ping. A session's socket reads the
  session again at each `resync` and closes with 4401 when it was revoked, so a lost
  `auth.session_revoked` does not leave it open.
- A change stream ends when a frame's write waits 30 s for a client that reads nothing, and
  frees its place under the caps. Python waits on such a client.

## Tests

`go test -race ./...` with `SCADBUDDY_TEST_DATABASE_URL` naming a Postgres where the role may
create databases; without it the database tests skip. Each test gets a database migrated by the
backend's own files, in `backend/scadbuddy/migrations` and `migrations_agent`.

## Camera footage retention (#7333)

`internal/camerafootage` deletes the camera footage that no print needs (spec
`docs/superpowers/specs/2026-11-23-printer-camera-recording-design.md` §6.6). Two workflows run
on core's camera-footage worker (`SCADBUDDY_TEMPORAL_TASK_QUEUE_CAMERA_FOOTAGE`), each one
activity, each started by a Schedule core keeps while `SCADBUDDY_CORE_AREAS` names
`print-recordings` and `SCADBUDDY_TEMPORAL_ADDRESS` and `SCADBUDDY_CAMERA_PRESIGN_KEY` are set:

- `CameraFootageSweep` (`camerafootage.sweep`, Schedule `scadbuddy-camera-footage-<queue>`,
  every hour). It releases the print recordings no longer kept (deleted, or ended longer ago
  than `camera_print_video_retention_seconds`): their `timelapse` attachments and those
  attachments' blob holds. Then, with a `camera_footage_retention_seconds`, it deletes each
  printer's unused segments that started before the retention, oldest first, a batch at a time:
  the objects first, then the rows of the keys the recorder answered as deleted. A segment is in
  use while a kept recording of its printer overlaps it: a frozen one `[video_from,
  video_to]`, any other `[started_at - lead, coalesce(ended_at, infinity) + tail]`. No segment
  younger than a day and 10 minutes is asked for.
- `CameraFootageOrphans` (`camerafootage.orphans`, Schedule `scadbuddy-camera-orphans-<queue>`,
  every day). It lists the camera folder a page at a time and deletes each segment object that
  started and was last written more than a day ago and has no row.

The settings are read at each pass from their rows: no row is the default (7 days, and keep
every print's video), a JSON `null` keeps all, and a value that is no number of seconds from a
day to ten years keeps all, with a warning. Only the recorders hold the camera bucket's keys, so
the objects are deleted and listed by their activities `camera_delete` and `camera_list` on the
queue `SCADBUDDY_TEMPORAL_TASK_QUEUE_CAMERA`, run as Standalone Activities
(`recorder.go` `CameraRecorder`). Their requests and answers are sealed with AES-256-GCM under a
key derived from `SCADBUDDY_CAMERA_PRESIGN_KEY` with a label of their own, the activity's name in
the associated data (`seal.go`; vectors `backend/tests/fixtures/camera-footage-seal-vectors.json`).
Each pass stops after 40 minutes (`passBudget`); the next one goes on. Metrics:
`scadbuddy.camera.footage.deleted.objects`, `….deleted.bytes`, `….released.timelapses`,
`….orphans.found`, `….orphans.deleted` and `….orphans.deleted.bytes`.
