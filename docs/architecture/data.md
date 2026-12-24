# Data

Where ScadBuddy keeps its state: one Postgres database with two migration ledgers, a
content-addressed blob store, git repositories on the data volume, and Temporal's own
history. Who may reach the database, and why, is in
[`docs/security/trust-boundaries.md`](../security/trust-boundaries.md) and the root
[`CLAUDE.md` "Database access"](../../CLAUDE.md#database-access-5295); this page does not
repeat it.

Line numbers are for `main` at `67d7ff6` (2026-11-21). Paths under
`backend/scadbuddy/` are shortened to `scadbuddy/`.

## Postgres

One database, one schema: the one `SCADBUDDY_DATABASE_URL` names
(`scadbuddy/core/settings.py:573`). The backend's tables and the agent's `ai_*` tables sit
side by side. In prod one role owns all of them (measured 2026-11-05 and re-measured
2026-11-14 in [trust-boundaries.md](../security/trust-boundaries.md#who-talks-to-the-database-today)).

Today's code: four processes hold this database's secret: the API, the agent sidecar, the
agent worker and agent-durable. The render, print and projects workers, the storefront
edge, the intake worker and the slicer hold none and reach data through the CRUD service
([processes.md](processes.md)).

### Ownership by domain

"Owner" below means the code that writes the table. In every case it is a table in the
same schema, created by a file in `backend/scadbuddy/migrations/` or
`backend/scadbuddy/migrations_agent/`.

| Domain | Tables (creating migration) | Written by |
|---|---|---|
| Render and blobs | `render_jobs` (`20260927T2243Z_render_jobs`), `blob_refs` (`20260928T0900Z_render_jobs_projection`), `store_blobs`, `store_folders` (`20260928T1800Z_blob_store`), `store_usage` (`20261221T1046Z_store_usage`), `assets` (`20260928T1631Z_assets`), `piece_geometry` (`20261013T0719Z_piece_geometry`), `model_previews`, `template_media`, `saved_presets`, `analyzer_decisions`, `library_leases`, `library_pin_holds`, `library_install_slots`, `transfer_puts` | the API; the render worker through `crud.render` routes (`scadbuddy/api/crud_render.py:87`) |
| Core | `events` (`20260928T0630Z_events`), `settings`, `model_print_choices`, `printer_bed_types` (`20260928T0840Z_settings`), `operations`, `activity` (`20261010T0533Z_activity`), `crud_requests`, `models_repo_head`, `templates`, `template_copy_runs` (`20261124T1824Z_templates`, #7317), `flows_repo_head`, `presets_repo_head` (`20261206T1713Z_filament_preset_commits`, #9989), `git_remote_pushes`, `outputs` (`20261124T0053Z_outputs_records`, #7255; `output_index` and `output_hold_slugs` were dropped by `20261125T1737Z_outputs_drop_output_index`, #7257), `output_files`, `output_derived` (`20261124T0245Z_output_bytes`, #7256), `render_checks` (`20261210T2140Z_render_checks`, #10216: the background mesh check of a saved output's model file, one row per file's sha256 and analysis version), `output_claims` (`20261125T0758Z_outputs_cut_over`, #7257; `output_copy_runs`, `output_byte_runs` and `output_cutover` were dropped by `20261127T0259Z_outputs_drop_copy_state`, #7887; see [Saved outputs](#saved-outputs)) | the API |
| Auth | `auth_sessions`, `auth_login_config`, `auth_break_glass_codes`, `service_credentials`, `personal_access_tokens`, `auth_delegation_codes`, `service_caller_suspensions` (2026-11-02 to 2026-11-06 files) | the API |
| Printing | `print_runs`, `print_sends`, `print_links`, `output_bambuddy_uploads`, `output_bambuddy_slices`, `output_last_prints`, `print_preview_slices`, `print_slice_starts`, `print_batches`, `print_batch_items`, `print_attachments`, `print_outcomes`, `printers`, `printer_reports` (`20261018T1659Z_printers`), `rack_nozzle_*`, `library_folders`, `library_files` (`20261017T2250Z_print_library`), `native_slices`, `library_copies`, `print_imports`, `print_lan_imports`, `lan_print_archives` and more | the API; the print worker through `crud.print` routes (`scadbuddy/api/crud_print.py:316`) |
| Spools and filament | `filament_*` (`20261114T1300Z`, `20261114T1301Z` and later; the purchasing tables have generic names since #9006 K3, see "Inventory purchasing"; `filament_unknown_trays`, #7143: the loaded trays no spool holds, `20261126T1936Z`), `filament_presets`, `filaments` (the overlay and native spool tables were dropped by `20261118T1235Z_drop_native_spool_tables`, and `held_local_presets` by `20261124T1308Z_drop_held_local_presets`, #7275; `20261201T1514Z_costing_bus`, #9301, adds `filaments.cost_source` and two triggers that publish opaque kinds on the bus: `spool.changed` for each `filament_spool_events` row, and `spool_type.changed` for a type's insert or a change of its cost, material, subtype, brand or colour; `20261205T1145Z_price_book_events_retention`, #9433, keeps them 30 days, not for good, and adds a trigger on `settings` that publishes `price_settings.changed` for a write of a price setting) | the API; the print worker through CRUD; the price book import, which core's `price_book` subscriber (`tools/go/core/internal/pricebook`) starts on those kinds, writes `filaments` |
| Event rules (#11553) | `event_offers` (`20261224T1615Z_event_offers`): what core's event rules matched, each a suggestion for a person, dropped when it is older than its rule keeps it | core (`tools/go/core/internal/eventrules`) |
| Label sheets (#7216) | `label_sheets` (`20261125T1454Z_label_sheets`) | the API |
| Camera stills (#9925) | `camera_stills` (`20261214T2343Z_camera_stills`): each printer's camera still by segment (a `camera_still` blob, held in `blob_refs` as `camera_still`), never its bytes | core (`tools/go/core/internal/printrecordings`, area `print-recordings`) |
| Finder definitions (#9505) | `finder_definitions` (a definition a person edited, in place of the seed in code) and `finder_definition_history` (one row per `finder_definition.changed` event, written by core's history subscriber): `20261223T0232Z_finder_definitions` | core (`tools/go/core/internal/find`, area `find`) |
| Code scans (#8155) | `code_scans` (`20261127T0424Z_code_scans`): each scan's photo (a `scan_image` blob, held in `blob_refs` as `code_scan`), its decoded codes, its source and its place | core (`tools/go/core/internal/scan`, area `scan`) |
| Flows | `workflow_definitions`, `workflow_runs`, `workflow_run_decisions`, `workflow_flow_states`, `workflow_run_proposals`, `workflow_run_links`, `flow_grants`, `flow_grant_uses`, `flow_triggers`, `flow_trigger_grants`, `flow_trigger_fires`, `tasks` (`20261124T0449Z_tasks`, #7364) | the API; the projects worker through `crud.projects` (`scadbuddy/api/crud_projects.py:71-73`; the tasks: `scadbuddy/api/crud_tasks.py`); the agent's run-grant check reads `flow_grants` and `flow_grant_uses` through `crud.agent` area `gate` (`agent/src/gate/crudStore.ts:13`) |
| Orders, payments, storefront | `customers*`, `orders`, `order_*` (`20261020T0446Z_orders` and later; `order_item_parts` and `model_part_rules` name `items` since `20261124T0918Z_parts_to_items`), `entity_attachments` (an order's files; `20261024T2050Z_order_attachments`, renamed by `20261122T0426Z_entities`), `parts_retired` and `part_stock_moves_retired` (the old `parts` and `part_stock_moves`, renamed by `20261124T0918Z_parts_to_items`; a follow-up drops them after a prod check, Ruling 6 of #7067), `payment_*`, `bank_*`, `printer_cost_profiles`, `storefront_*` (2026-11-07 to 2026-11-13 files) | the API; the storefront edge through `crud.storefront` (`scadbuddy/api/crud_storefront.py:208`); the intake worker through `crud.intake` (`scadbuddy/api/crud_intake.py:34`) |
| Entities (files, links and properties on any row, #6950, #7026) | `entities`, `entity_links` (`20261122T0426Z_entities`), `entity_properties` (one row per entity and key, with the value's unit, test method and basis, #8070) and `entity_property_schemas` (one row per kind, seeded for `spool_type` and `spool` in `20261123T0017Z_entity_properties`, and for `material` in `20261202T0412Z_catalog_value_basis` and `20261202T0832Z_material_use_keys`), `entity_attachments` (the old `order_attachments`, renamed there; an order's files are its rows with an `order_id`) | the API; since #6949 K1 core (Go) writes the `entities` and `entity_properties` rows of items, lots and units (`tools/go/core/internal/inventory/store/entities.go`, `properties.go`), and its history subscriber writes the property history tables |
| Inventory (#7067, spec 2026-11-21 §6.4-6.6) | `item_kinds`, `items`, `supplier_offers`, `offer_price_points`, `stock_lots`, `stock_units`, `stock_moves` (`20261124T0323Z_inventory_core`: also seeds the built-in kinds), and `part_item_map` (`20261124T0918Z_parts_to_items`: each old part id and its item id). `20261124T0918Z_parts_to_items` locks the four part tables `IN EXCLUSIVE MODE`, makes each `parts` row an item of kind `hardware` with an opening lot, converts `part_stock_moves` to `stock_moves`, makes an offer and a price point of each part's supplier and pack price, deletes the `part:` rows of `order_cost_entries` that the moves replace, and renames the old tables `*_retired`. The tables add foreign keys to `filament_suppliers`, `filament_locations`, `filament_invoice_lines` and `printers` (since K3 `suppliers` and `invoice_lines`), and change no filament table | core (Go): the stock tables since #6949 K1, the offers and price points since #9006 K3 |
| Inventory base model (#6949 K1) | `20261126T0218Z_inventory_class` (the class columns, `item_kinds.number`, `relation_types`, `relations`, `handler_config_history`, `inventory_operations`, `inventory_k1_report`), `20261126T0308Z_property_history_events` (the property history, written by core's subscriber from the event stream), `20261127T0521Z_order_items_parts_workflow` (`order_items.parts_workflow_id`). **scadbuddy-core (Go) writes `item_kinds`, `items`, `stock_lots`, `stock_units`, `stock_moves`, `inventory_operations` and the history tables**; Python writes no stock row (`backend/tests/test_no_python_stock_writes.py`). Since K3 core writes `supplier_offers` and `offer_price_points` too | core (Go) |
| Inventory purchasing (#9006 K3, spec 2026-11-21 §6.5, §6.7) | `20261129T2151Z_inventory_purchasing` renames `filament_suppliers`, `filament_invoices`, `filament_invoice_lines` and `filament_shopping_items` to `suppliers`, `invoices`, `invoice_lines` and `shopping_items`, with their ids; moves `filament_supplier_products` and `filament_price_points` into `supplier_offers` and `offer_price_points`, with their ids, and drops them; gives each spool type an item of kind `filament` (`filament_spool_types.item_id`) and each typed spool a unit (`filament_spools.unit_id`); gives `invoice_lines` the one line model (`kind`, `item_id`, `offer_id`, `pack_size`, `received_units`, `proposed_item`, `adopt_ids`, `received_at`); and adds `invoice_line_links` (a line's links and the consumer row each one wrote), `order_item_sources.invoice_line_id`, `shopping_items.item_id` and `offer_id`, `items.shopping_auto_add` and `inventory_k3_report`. `20261205T0118Z_invoice_lines_owed_units` adds `invoice_lines.owed_units`, a line's back-ordered units (#8778). The old six names were views for one release (R-K3-2); `20261220T1816Z_drop_k3_compat_views` drops them (#9011). Triggers on `filament_spool_types` and `filament_spools` keep the item and unit rules while Python still writes spools (R-K3-11) | core (Go) writes the purchasing tables; Python writes the spool rows, the suppliers' Bambuddy link columns (R-K3-14) and the "a spool ran out" shopping row (R-K3-7) |
| Devices (#8244) | `devices`, `device_pairings`, `device_tokens`, `device_calls`, `device_reads` (`20261127T0803Z_devices`), `device_renewals` (`20261219T1626Z_device_renewal`, #10853): paired phones (with the public key a phone renews its token with), their one-time codes and tokens (only hashes), each token renewal's challenge and outcome, the calls of their methods, and what each call read (one row, or one per tag for a stream call, #8778; a `tag_dump` or `scan_image` blob, held in `blob_refs` as `device_call` until the call's retention deletes the call, its reads and the hold: `SCADBUDDY_DEVICE_CALL_RETENTION`, 7 days, #8251). A call's events are `device.*` events on the bus | core (`tools/go/core/internal/devices`, area `devices`) |
| Receive scans (#8778) | `receive_scans`, `receive_reads` (`20261205T0152Z_receive_scans`): a scan of an invoice's delivery by RFID, and each tag read it kept, with the lines whose variant is the tag's | core (`tools/go/core/internal/receiving`, area `receive-scans`) |
| Agent (`ai_*`) | `ai_credentials`, `ai_settings` (`20260927T2349Z_credentials_settings`), `ai_sessions`, `ai_session_entries`, `ai_session_events` (`20260928T0107Z_sessions`), `ai_approvals`, `ai_mcp_tokens`, `ai_plugins`, `ai_audit`, `ai_payload_keys`, `ai_forgotten_subjects`, `ai_session_files`, `ai_flow_blobs`, `ai_push_*`, `ai_notify_channels`, the hosted plugins and feeds (`ai_hosted_plugins`, `ai_hosted_plugin_files`, `ai_hosted_plugin_versions`, `ai_plugin_feeds`, `ai_plugin_feed_packages`) and more | the API, which serves the agent every area through `crud.agent` routes (`scadbuddy/api/crud_agent*.py`, areas listed at `scadbuddy/api/crud_areas.py:202-248`, #5299); the agent's own SQL to these tables remains only as the fallback while an area is unlisted |

### The two migration ledgers

The rules for adding a migration are in the root
[`CLAUDE.md` "Migrations"](../../CLAUDE.md#migrations-491). In code:

- **Backend.** `migrate` (`scadbuddy/render/pg_store.py:84`) applies every file in
  `MIGRATIONS_DIR` (`:31`) not yet in `scadbuddy_migrations`, in id order, in one
  transaction under `pg_advisory_xact_lock(MIGRATION_LOCK)` ("SCADBDDY", `:27`). A file
  whose name does not match `MIGRATION_ID` (`:34`) fails at import. The API runs it first
  at start, through the settings store (`scadbuddy/main.py:2163`).
- **Agent.** `migrate_agent` (`scadbuddy/render/agent_migrations.py:105`) does the same
  for `migrations_agent/` under the lock "SCADAGNT" (`:49`), with lock and statement
  timeouts, and records each file's SHA-256 in `ai_migrations`. A changed file stops the
  start with `AgentMigrationChecksumError` (`:139-149`). The API runs it right after the
  backend's (`scadbuddy/main.py:2166`). The agent waits for no ledger (#5299 step 12); the
  agent tests' file list is `agent/test/support/expected-migrations.json`, which
  `agent/test/schema.test.ts` checks against this runner (see
  [`agent/CLAUDE.md`](../../agent/CLAUDE.md)).

### The CRUD service

Every process without a database secret reaches its rows through
`/api/v1/internal/crud/<caller>/…`, served by the API on its own port
(`SCADBUDDY_CRUD_PORT`, default 8082, `scadbuddy/core/settings.py:416`;
`scadbuddy/crud/listener.py:30-46`). Each router is `crud_router(caller)`, guarded by
`require_crud(caller)` in every auth mode (`scadbuddy/crud/guard.py:144-152`, `:44-73`).
The callers are agent, print, projects, render, storefront, intake and profile-fetch
(`scadbuddy/auth/service_auth.py:25-27`); their scopes are in
`scadbuddy/auth/service_credentials.py:100-107`. `GET …/<caller>/areas` lists what each
caller may use (`scadbuddy/api/crud_areas.py:170-236`); a worker waits for its areas
before it polls (for example `scadbuddy/worker.py:1100`). Retries are deduplicated by the
`crud_requests` ledger (`scadbuddy/crud/idempotency.py`).

## Blob store

Large bytes (render pieces, source snapshots, fonts, slices, library files, uploads,
order attachments) live in the blob store, not in Postgres. The design is in the
[template-pipelines spec §6](../superpowers/specs/2026-09-27-template-pipelines-design.md)
and the [own-store spec §4](../superpowers/specs/2026-10-16-own-store-slicer-rust-workers-design.md);
where they disagree with the code, see [Drift from specs](README.md#drift-from-specs).

### Backends

The stored setting `store_backend` (seeded from the environment, default `local`,
`scadbuddy/core/settings.py:228`) picks one at the API's start
(`scadbuddy/main.py:2192-2206`):

| Backend | Where bytes go | Code |
|---|---|---|
| `local` | files on the API's data volume; works only with the render worker in-process (a separate render worker refuses it, `scadbuddy/worker.py:222-256`) | `scadbuddy/store/local.py:22-35` |
| `bambuddy` | Bambuddy's library, one folder per template with a `Work/` folder, recorded in `store_folders`. The API does not start on it since #7257: it holds no saved output ([Saved outputs](#saved-outputs)). It stays only as a store migration's source, on the API (#7882) | `scadbuddy/store/bambuddy.py:10-21` |
| `s3` | an S3-compatible bucket, object key `<prefix>/<kind>/<sha256>` | `scadbuddy/store/s3.py:4-5`, `:47-48` |

### Keys and content addressing

`ContentStore` (`scadbuddy/store/content.py`) maps a logical key to a `BlobRef` (sha256,
kind, backend, backend id, size; `scadbuddy/store/content_models.py` `BlobRef`), indexed in
`store_blobs`. The kinds are `piece`, `snapshot`, `asset`, `font`, `slice`, `library`,
`workspace`, `media`, `output`, `tag_dump`, `scan_image`, `frontend`, `fleet_transcript`,
`fleet_file`, `fleet_shell`, `webhook`, `repaired` and `layout` (`content_models.py` `BlobKind`). A blob stays alive while a `blob_refs`
row holds it (`scadbuddy/store/refs.py:22-30`); unreferenced blobs of the swept kinds are
deleted after a grace period.

The caps (`SCADBUDDY_STORE_MAX_COUNT`, `SCADBUDDY_STORE_MAX_TOTAL_BYTES`) are checked against
`store_usage`, one snapshot per backend of the aggregate over `store_blobs` (#11193,
`scadbuddy/store/index.py` `BlobIndex.usage`, Go core's `blobstore` `usage`). One process
measures a backend at a time under an advisory lock; while it does, a reader that accepts a
snapshot answers the last one, an exact read waits for the lock and measures again, and a
reader that found no snapshot waits for the lock and answers the snapshot kept meanwhile (it
measures only when none was kept).
A put far from both caps takes a snapshot up to `ROOM_MAX_AGE` old (checked, not reserved: each other process can add up to the gap between that snapshot and `NEAR_CAP` of a cap, so together they can take the store past a cap), plus the puts its own
process let through since that snapshot (a snapshot measured later holds them, and one
measured earlier leaves the newer snapshot and its count); within `NEAR_CAP` of a cap it measures now
(`scadbuddy/store/content.py` `_require_room`). The usage route and the metrics push take a
snapshot up to `USAGE_MAX_AGE` old.

| Logical key | What | Code |
|---|---|---|
| 64-hex, `act-<40hex>`, `output-<32hex>-<n>` | a render job's pieces | `scadbuddy/api/crud_render.py:114` |
| `output-<id>-model`, `-preview`, `-thumbnail`, `-file-<hash>` | a saved output's bytes: `model.3mf`, `preview.glb`, `thumbnail.png`, and a `files/` entry, keyed by the first 32 hex digits of its name's sha256 (a save uploads each with no index row first, and the key is indexed in the row's transaction, `OutputBytes.put_folder`) | `scadbuddy/library/output_rows.py` `output_blob_key`, `output_file_key` |
| `output-<id>-thumbnail-<sha256>`, `output-<id>-plate_cover-<sha256>` | a thumbnail upload before its key names it (held by nothing); the plate cover read once out of the output's 3MF | `scadbuddy/library/output_rows.py` `staged_thumbnail_key`, `plate_cover_key` |
| `src-<slug>-<revision>` | a template's source snapshot | `scadbuddy/store/snapshots.py:65-66` |
| `asset-<id>` | an uploaded template asset | `scadbuddy/store/assets.py:30` |
| `font-<dir>` | a mirrored font | `scadbuddy/store/fonts.py:27` |
| `slice-<library_file_id>-<digest>` | a sliced 3MF | `scadbuddy/slicing/store.py:63` |
| `library-file-<id>`, `library-copy-<hash>`, `library-<id>` | print-library files and copies | `scadbuddy/print_library/native.py:52`, `scadbuddy/print_library/copy_models.py:51`, `scadbuddy/bambuddy/subject.py:102` |
| `library-upload-<sha256>` | a library upload's bytes, put while the request is received and read by its run on any replica; released once the answer is final, else swept with the claims after a day (#7373) | `scadbuddy/operations/blob_claims.py:39` |
| `quote-<sha256>`, `attachment-<sha256>` | order quotes and attachments | `scadbuddy/orders/quote.py:727`, `scadbuddy/orders/attachments.py:121` |
| `customer-preview-<sha256>`, `customer-file-<sha256>`, `listing-media-<sha256>` | storefront uploads and listing media | `scadbuddy/orders/storefront/intake.py:74`, `scadbuddy/orders/storefront/order_page.py:163`, `scadbuddy/orders/storefront/listings.py:963` |
| `workspace-<sha256>` | an agent workspace file | `scadbuddy/api/internal_workspace.py:43` |
| `tag_dump-<sha256>` | a Bambu tag's raw dump (#7905), uploaded by a service through core's shared CRUD area `blobs` (#7958); swept unless its caller holds it | `tools/go/core/internal/blobstore` `IndexKey` |
| `print-layout-<64 hex>` | a file laid out for a printer (#10278), kept by a print worker through core's shared CRUD area `blobs` under the worker's `layout_key`, for the other print workers; held by nothing, and swept once nothing read it for the grace | `tools/go/core/internal/blobstore` `LayoutKey` |
| `frontend-assets-<build id>` | one build's `assets/` as a zip (#8684), its files and storefront closure in the row's meta; kept by `publish` (not in `SWEPT_KINDS`), which removes one untouched for `RETENTION` unless it is among the `KEEP_NEWEST` touched last | `scadbuddy/store/frontend_assets.py` `publish` |
| `camera_still-<sha256>` | a printer's camera still (#9925), a JPEG the recorders make from ScadBuddy's own footage, which core reads and stores with `Blobs.Put`; held by its `camera_stills` row (`camera_still`, the row's id) until core prunes the row, then swept | `tools/go/core/internal/printrecordings` `still.go` |
| `scan_image-<sha256>` | a code scan's photo (#8155), a JPEG, PNG or WebP that the page PUTs to the store through area scan's presigned upload and commit (`POST /api/v1/scan/uploads`, #8162), or that a caller holding the bytes (the agent's label draft) sends to core, which stores it with `Blobs.Put`; held by its `code_scans` row (`code_scan`, the scan's id) until the scan is deleted, then swept | `tools/go/core/internal/scan` |

Processes without store credentials (the slicer) get short-lived transfer URLs instead:
on `s3` a presigned GET, and for the sliced 3MF a presigned POST of a staging object, its policy's `content-length-range`
bounding it at `MAX_SLICED_BYTES` (#10768), which
the slice's record step copies to a frozen key, checks against the worker's SHA-256 and
size, copies to its content key and indexes, all server side (#4231); otherwise the API's
`/api/v1/internal/blobs/{key}` with an HMAC transfer token (`scadbuddy/slicing/transfer.py`
`Transfers`, `scadbuddy/slicing/transfer_token.py`).
A service that stores bytes asks core's shared CRUD area `blobs` (#7958,
`tools/go/core/internal/blobstore`; client `internal/blobclient`) for an upload: on `s3` a
presigned PUT of a random staging object (`<prefix>/staging/<32 hex>`, the storefront's
staging form), its length, type and SHA-256 checksum signed in; the content key is never
presigned. At the commit core reads the staging object, checks its size and SHA-256, PUTs those
verified bytes to the content key unless that object is there already (never overwritten, as
`store/s3.py` `upload`; one that is not its key's bytes is a 409 `store_object_mismatch`, with
nothing indexed and the staging object kept), writes the `store_blobs` row as `BlobIndex.put` does with
`verified_at` set (`backend/tests/fixtures/blob-upload-vectors.json` pins both), and deletes
the staging object; one left behind goes with `sweep_staged` after a day. Any other backend
answers 503 `not_configured`.

On `bambuddy` and `s3`, each process that renders or reads pieces (the API and each render
worker) keeps a bounded cache of them in front of the store (`scadbuddy/store/cache.py`
`CachedBlobStore`, capped by `SCADBUDDY_WORKER_CACHE_MAX_BYTES`). It is the data volume's
`blobs/` unless `SCADBUDDY_BLOB_CACHE_DIR` puts it on a node-local volume (#7318,
`scadbuddy/store/factory.py` `build_store`); on `local` that `blobs/` is the store itself.
The cache is never shared: each replica fetches what it lacks. A job's files are named
`blobs/<key>/<file>` wherever the cache is (`scadbuddy/core/paths.py` `result_path`). A
fetch and a whole-file read are spans `blob_cache.fetch` and `blob_cache.read_file` with
`scadbuddy.cache.hit`.

## Files on the data volume

Templates are git repositories on the API's data volume (`SCADBUDDY_DATA_DIR`,
`Dockerfile:981`). The bundled models are mirrored into `_builtin/` as one commit at
start (`scadbuddy/library/catalogue.py:2940-2956`, called from `scadbuddy/main.py:1561-1565`).
Every model edit is a commit, which is what versions and history read
([features/versions-and-history.md](../features/versions-and-history.md)).

Saved outputs are not files on the volume. Their records are `outputs` rows and their
bytes are blobs ([Saved outputs](#saved-outputs)). Since release B of #7257 no code reads or
writes `data/outputs/`: it is an unread backup, and deleting it is the owner's step.

### Template records

Each template folder that has a `model.scad` also has a row of `templates` (#7317, phase 1
of the [model records spec](../superpowers/specs/2026-11-25-model-records-in-postgres-design.md),
migration `20261124T1824Z_templates.sql`): its parsed `model.json` (`meta`, or `meta_error`
and the raw `meta_text` when it cannot be read or stored), `name`, `version` (the last
commit that touched it), `inputs_version`, its `// color` parameters, its media files'
sizes, its cover and a `files_stamp` (`scadbuddy/library/template_rows.py` `TemplateRow`).
The row is derived: git stays the record, and any row can be rebuilt from the tree.
`Catalogue.slugs`, `list_models` and `record` read the rows, and so do the pin index, the
library associations (`raw_metas`), the print settings, the name check, `duplicates_of`,
and the callers that only name or filter models (`list_summaries`: the activity facets,
the print-import suggestions and the outputs' `?tag=`). Since phase 3 they read the rows
always, with no walk of the folders or of the history before a copy run has finished
(`scadbuddy/library/catalogue.py` `Catalogue._rows`). A reader with no rows open raises
`RuntimeError`; the API opens them after its migrations, before it serves. The walk lives
only in the copy. `library_users` and `library_pins` always read the files (spec §7.4).

- A database where no copy run has finished (a fresh install, a test's database) gets its
  first copy at the API's start, before the app serves (`scadbuddy/main.py`
  `_first_template_copy`). When a run has finished (every start after the first), it does
  nothing. When another replica holds the copy lock, it waits for that run up to
  `FIRST_COPY_WAIT`, inside the startupProbe's budget, and takes the lock itself when that
  run ends unfinished. A SIGTERM or SIGINT stops the copy and the wait. A copy that fails
  or ends `incomplete`, or a wait that ends, is logged at error level and the app serves
  anyway; the lists lack what the copy missed until the next copy run.
- A template with files but no row (a failed refresh, a folder made by hand on the
  volume, an older pod's create) is not in the list until the next copy run. `record`,
  its print settings and its thumbnail read it from its files at once. A write's own
  answer is read from the files too (`_fresh_record`), so it shows the write even when
  its refresh failed.
- These reads of the files stay by design: one template's files when it has no row, when
  Postgres cannot store its `model.json`, or while its row lags its media; git for one
  record's `version_pair` and `ui_version` and for every history route; the source,
  media bytes, editing, rendering, duplicate and merge; `library_users` and
  `library_pins`. The output cover's fallback to the output folders went with the
  outputs cut-over (#7257, release B).

- A row whose folder is gone (a hand removal, a delete whose row drop failed) is a 404 for
  `record` and for its thumbnail's 200, has no print settings, holds no name in the name
  check, is no duplicate in `duplicates_of` and is made from no library file (the
  associations' implied `mesh_source`): each of these readers makes one
  `Catalogue.exists` check for it (a hit is one stat; a miss also revalidates the
  directories). A thumbnail 304 makes no check, so a client that holds the tag gets 304
  until the next copy run drops the row. The list keeps such a row until then too
  (spec §10).
- A row whose `model.json` Postgres cannot store (`meta` null, `meta_error` `not storable
  (…)`: NaN, a lone surrogate) is read from its file by every reader, the list and
  `list_summaries` included. It costs reads of its own files only, never a walk. When
  its folder is gone, the list and `list_summaries` both leave it out (#7661).
- A media file that the row's `files` lacks is stat'ed only while the template's media
  changed after the row's `refreshed_at` (`TemplateRow.media_newer`, read with the row from
  `templates.media_changed_at`): every media write (an add, a removal, a reorder, a
  built-in's cover choice) sets that column in its own transaction, before the template's
  row is refreshed, so a new item is on the disk first. Once the row is newer, such a file
  is `missing` with no stat. An older pod's media write during a roll sets no
  `media_changed_at`.
- The catalogue thumbnail reads `Catalogue.thumbnail_ref`: the row's `cover`, else the
  output's plate cover (`OutputStore.plate_cover_output`), else the preview
  (`PreviewStore.preview_id`). Its `ETag` names the source: the cover's `sha256` (the hash
  of the bytes, the same value as before phase 2), `"output-<id>"` or `"preview-<id>"`. A matching
  `If-None-Match` is a 304 with no file read or stat, except for a row that lags its media,
  which is read from the files. A 200 reads the source
  (`OutputStore.plate_image`, `PreviewStore.current_image`, which reads the preview's id and
  image from one row) and carries the tag of what it read (plan decision 12). No row is
  one `Catalogue.exists` check: a template with files but no row (a failed refresh) is
  read from the files, as its record is, and one with no folder either is a 404. A row
  that lags its media is read from the files too; both are tagged by the bytes
  (`scadbuddy/api/models.py` `get_thumbnail`). A cover that someone replaces by hand on the
  volume keeps its row's old tag, so it is served stale until the next refresh or copy run
  repairs the row (spec §10).

- A write that commits writes its templates' rows in the transaction that records the
  models HEAD and sends its NOTIFY (`scadbuddy/library/history.py` `_also_record`,
  `scadbuddy/library/repo_lock.py` `_PgHold._also`, in a savepoint), so a save adds no
  Postgres commit. The rows are read and built before that transaction opens, and a
  failed read or row write costs the rows only, never the HEAD or its NOTIFY. Content
  Postgres refuses (a NUL, a `\u0000` escape) is cleaned when the row is built
  (`scadbuddy/library/catalogue.py` `_unstorable`, `_storable_text`). When git cannot
  list what a commit touched, the rows written are those of the templates the write
  named. A write that commits nothing (`ModelHistory.commit` with no change, a
  built-in's added media, a create whose commit failed) refreshes its rows under the
  models write lock in a transaction of its own (`scadbuddy/library/template_refresh.py`
  `TemplateRefresh.refresh_locked`); without git, `Catalogue.notify_change` refreshes them.
- A failed refresh never fails the write. It is logged with the template ids and counted in
  `scadbuddy_template_refresh_failures_total` (label `path`: `commit`, `no_commit` or
  `no_git`; `scadbuddy/core/metrics.py`). The next copy run repairs the row. Two other
  misses are counted under `no_commit` too: a commit that wrote its
  files but did not get the write lock, so nothing refreshed its rows
  (`scadbuddy/library/catalogue.py` `Catalogue._commit`), and a no-commit refresh for which
  git did not name a version, so the row keeps its stored one.
- Each API start copies the files to rows once (`scadbuddy/library/template_copy.py`
  `copy_templates`, one replica at a time under the advisory lock `COPY_LOCK`; a run that
  does not get it does nothing). It starts in the background during the lifespan, before
  the app serves, and goes on while the app serves, except on a start whose first copy
  (above) finished: that start does not copy again. The housekeeping sweep `housekeeping_copy_templates`
  (`workflows/housekeeping.py` `TEMPLATE_COPY_SWEEP`, directly after the activity sweep, behind
  `TEMPLATE_COPY_PATCH`) copies again on each run of the sweeps' Schedule. Each run is a
  row of `template_copy_runs`. The copy reconciles: outside the write lock it walks the
  folders, reads every version with one `git log` walk and stats each template's files; a
  template with no row, or whose stamp or version differs, is read again `BATCH` at a time,
  each batch under the write lock. Under the lock it corrects the versions of a commit made
  since its walk, and when git cannot name a version the row keeps its stored one. Then,
  under the lock, it drops each row whose folder the walk did not see and that is not there
  now.
- A run whose walk may have missed templates (a listing, stat or batch read failed, git
  failed in a batch, `models/` is missing, or the walk saw no template while rows exist)
  or whose walk of the history failed (each row then keeps its stored version, so only a
  template whose stamp changed is read again) drops no row and ends `incomplete`, with no `finished_at`. A stopped run has no
  `finished_at` either.
- A new run deletes the runs that started more than `RUN_KEPT` (30 days) before it
  (`scadbuddy/library/template_rows.py` `TemplateRows.start_run`). If every run ends
  incomplete for that period, the finished runs are deleted: `TemplateRows.copied()`
  answers false at the next start, and each start then copies before it serves (as on a
  new database).
- `GET /api/v1/model-records/copy-status` answers the last run: `started_at`,
  `finished_at`, `incomplete`, `added`, `refreshed`, `dropped`, and `unreadable`, each
  walked template whose row has a `meta_error`: its `model.json` is not JSON, cannot be
  stored, or does not validate (`scadbuddy/api/models.py`
  `template_copy_status`; 404 before any run).
- Pods on an older build write the files and commit with no rows, during a roll-out and
  after a rollback. The next housekeeping sweep repairs their rows. After a roll-out,
  confirm that every pod runs the new image (`kubectl -n bambuddy get pods -o jsonpath` on
  the images), then read the copy status: a run with a `finished_at`, not `incomplete`, that
  started after the last pod on the older build went.

### Saved outputs

A saved output's record is a row of `outputs` (#7255, phase 1 of the
[outputs-in-Postgres spec](../superpowers/specs/2026-11-23-outputs-in-postgres-design.md)):
what its `meta.json`, `params.json`, `inputs.json`, `record.json`, `manifest.json`,
`bom.json`, `arranged_from.json` and `backfill.json` held before (`scadbuddy/library/output_rows.py`
`OutputRows`). Its last print stays in `output_last_prints`.

Its bytes (`model.3mf`, `preview.glb`, `thumbnail.png`, each file in `files/`) are blobs
of kind `output` (#7256, phase 2), held in `blob_refs` by `(output, <output_id>)`. The row
names the keys (`model_blob`, `preview_blob`, `thumbnail_blob`, and one `output_files` row
per `files/` name), and `bytes_at` is set. Since release B of #7257 (phase 3), the row and
the blobs are the only record: no code reads or writes `data/outputs/`
([The cut-over](#the-cut-over)). `OutputStore` says so in its docstring
(`scadbuddy/library/outputs.py`).

A reader reads the blob that the row names. When the store has lost it, the reader raises
`OutputBytesLostError` (plan D9). It is logged at error level, and a route answers 500,
never 404, because the output exists (`outputs.py` `_lost_blob`,
`scadbuddy/api/outputs.py` `install_output_handlers`). Only a missing blob, a corrupt one,
or a 404 / `NoSuchKey` is lost (`outputs.py` `_lost`). An S3 5xx or a transport error is an
ordinary error. A key whose index row names another backend reads as lost too
(`ContentStore` raises `BlobMissingError` for it). That is the case of a store switch from
`local` to `s3` (there is no store migration from `local`,
`workflows/store_migration_models.py`); it affects dev stores only.

A save stages its files in a new folder on the spool (`ContentStore.spool`, the pod's own
disk, never the share; plan D8). It uploads them with no index row
(`OutputBytes.put_folder`, `ContentStore.stage`). Then it inserts the row, writes the index
rows of the output's keys naming those objects, its `output_files` rows and its holds, in
one transaction (`OutputStore.saving`). The staged folder goes on exit, after an error or a
cancel too. When the row fails (an id that another output holds,
`orders/quote.py` `operation_output_id`, among the causes), the save fails, and the
objects it uploaded are removed (`OutputBytes.drop_staged`; an object it reused is another
row's and stays). No key of the other output moved, so that output keeps its bytes. A put
into a full store is a 507. The save then files its 3MF in the native library from the
staged `model.3mf`, the same bytes as the model blob, so it does not download the blob
again (`scadbuddy/library/output_operations.py`). The filing's own put commits once more.

A rename changes the row's `meta` only. A delete deletes the row and releases its byte
holds in one transaction, and the content sweep removes the blobs after its grace
(`OutputRows.delete`). A thumbnail (an upload, or one drawn from the preview) is put under
a staged key first (`staged_thumbnail_key`); then one step under the output's thumbnail
lock points the thumbnail key at it (`OutputStore.put_thumbnail`, `put_drawn_thumbnail`).

The stores:

- `s3` keeps the outputs' blobs in the shared content store.
- `local` has no content store, so the outputs get one of their own under
  `data/output-blobs/`, with the shared index and spool (#7257, plan D7). It has no caps,
  as the `local` store has none.
- `bambuddy` holds no output (spec §6.4). The API does not start on it, even on an install
  with no output (`scadbuddy/main.py`; `outputs.py` `START_NEEDS_A_BLOB_STORE`). A settings
  save whose store is `bambuddy` is a 422 with `reason` `outputs-need-a-blob-store`
  (`scadbuddy/library/settings_store.py` `OUTPUTS_NEED_A_BLOB_STORE`), and so is a store
  migration to it (`scadbuddy/store/migrate.py` `refuse_outputs_to_bambuddy`). The
  Settings page does not offer it.

A save's cost in commits is one, however many files it has (#7477): the row's transaction
writes every index row. Two cases each put once handled alone have a rule of their own.
An object the save reused (the index named the same bytes already) is held only from that
transaction on; when the sweep freed it first (`ReuseLostError`), the transaction rolls
back whole, the save uploads its own copy of every object it reused
(`OutputBytes.own_copies`), and writes the transaction once more, which then reuses
nothing. A deadlock or a serialization failure runs the transaction again whole, up to
three attempts (`OutputRows.insert`); the last one's error fails the save, which removes
the objects it uploaded. Until the commit no row names an uploaded object. So
from before each upload until its commit or its failure the save holds a session advisory
lock on the object, shared (`store/index.py` `StageHold`, `object_lock_name`: one per
backend and sha256, on one pooled connection, no transaction). Any release of an object
(a failed save's, a replaced key's, the content sweep's) and the unrecorded sweep remove it
only while they hold that lock exclusively, taken without waiting, and no row names it,
checked under the lock (`ContentStore.claim_object`, `BlobIndex.claim_unnamed`): an object
another save of the same bytes has uploaded and not indexed yet stays. These are the API's
releases; the render worker's content store (over the CRUD routes) takes no lock, and its
index never admits kind `output` (`api/crud_render.py` `READ_KINDS`), so it never removes
an output's object. A connection whose unlock fails is closed, never given back to its
pool with the lock. The holds take their connections from a small pool of their own
(`scadbuddy-stage-locks`, `STAGE_LOCK_POOL_SIZE`, 4; `store/index.py` `StageLocks`), never
the API's shared pool: a save waits for one of its `STAGE_LOCK_SLOTS` (3) before its first
upload, so at most that many saves per pod are between their first upload and their
commit, and none waits mid-save for a second lock connection. A removal's exclusive lock
takes the pool's last connection (`CLAIM_LOCK_SLOTS`, 1; `StageLocks.claim_connection`),
and checks the index on it too, since it holds the lock through the backend's remove (a
round trip on S3): removals on one pod run one at a time, and none holds a
connection of the shared pool (#7756 review). A save waits for a removal's lock at most
`STAGE_LOCK_TRIES` (6) tries of `STAGE_LOCK_TIMEOUT_MS` (5 s), a `SET LOCAL lock_timeout`
in each try's transaction; then it fails with `StageLockBusyError`, closing its hold and
freeing its slot, so a hung remove never pins a save slot. On `local` the unrecorded sweep
reads an object's mtime again under its claim and keeps one written since its cutoff (a
plain put of the same bytes). A cancel cannot stop the row's transaction, which
runs in a thread: the save keeps its locks until that thread ends, then the cancel stands.
A save that dies before its commit drops its connection and
so its locks; the blob sweep's unrecorded step (`main._sweep_unrecorded`, run with
`claim`) then removes its objects once they are older than `sweep_grace`: on `s3`
(`S3ContentBackend.sweep_unrecorded`, which lists the bucket, so it finds an object no row
ever named) and on `local` in the outputs' own store (`LocalContentBackend.sweep_unrecorded`,
which walks `data/output-blobs/`).

A save that names its id (a quote's attempt, #5390) claims it in `output_claims` first
(`OutputStore.claim`, `OutputRows.claim`); no folder is made. Other saves take a new id and
no claim. A claim ends in one of three ways: the save's row deletes it in the row's
transaction, a failed save releases it (`output_operations.py`), or the hold reaper prunes
it once it is older than `ORPHAN_HOLD_GRACE` (1 hour). A release that fails is logged and
left to the prune. A save that holds a claim makes it young again every
`claim_refresh_seconds` (a quarter of the grace) while it runs (`OutputStore._keep_claim`),
so the prune never takes the claim of a live save. A failed refresh is logged, and the next
one tries again.

The hold reaper (`outputs.py` `reap_orphan_holds`) reads rows only. It first deletes the
claims older than the grace (`OutputRows.prune_claims`). Then, in one statement, it
releases the `output` holds of each holder whose oldest hold is past the grace and which
has no `outputs` row and no claim younger than the grace (`_reap_rows_only`). So the holds
of a save with a new id are kept only while they are younger than the grace.

What readers derive of the model (the geometry analysis and its attributed form, the
asset ids, the plate names, the plate cover) is kept in `output_derived`, once per output.
The plate cover is a small blob (`output-<id>-plate_cover-<sha256>`); the row names its
key, or none when the 3MF has no cover. A derive writes only while the model the reader
read is still the row's (the row's model key names the same sha256). A lost model blob
is kept as "no cover" once, so it is not read again on each ask
(`OutputStore._derive_plate_cover`).

`GET /api/v1/outputs` lists from the `outputs` rows (#7257): `name` and `source` are
columns generated from `meta`, and `params_text` is a plain column that a save writes.
Release B's migration filled the rows that a pod on the phase 2 build saved during release
A's roll, then made the column `NOT NULL DEFAULT ''`. The print links read an output's slug
from `outputs` too.

#### The copies (retired)

Two copies filled the rows and the blobs from the folders, until release B of #7257
removed them (`library/output_copy.py`, `library/output_byte_copy.py`; plan D4). The row
copy (#7255) ran at each API start and in the housekeeping sweep
`housekeeping_copy_outputs`; each run was a row of `output_copy_runs`. The byte copy
(#7256) ran after it, and in the sweep `housekeeping_copy_output_bytes`; each run was a row
of `output_byte_runs`. A housekeeping run with `OUTPUTS_CUT_OVER_PATCH` schedules neither.
#7886 removed both sweeps, their activities and their patches, and retired
`OUTPUTS_CUT_OVER_PATCH` with `workflow.deprecate_patch`
(`scadbuddy/workflows/housekeeping.py`).

#7887 (plan D11) removed the copies' state in two releases: first
`GET /api/v1/outputs/copy-status`, which answered their last runs and the cut-over
mark's time, and every read and write of what follows; then, in
`20261127T0259Z_outputs_drop_copy_state`, the tables `output_copy_runs`,
`output_byte_runs` and `output_cutover` and the copy-only columns of `outputs`
(`copied_at`, `files_stamp`, `bytes_stamp`, `damaged`). A save inserts a new row only: a
row that already holds the id is a `UniqueViolation`.

#### The cut-over

Phase 3 (#7257) stops reading and writing `data/outputs/`. It shipped as two releases,
because during a roll the pods of the old build run beside the new ones (plan
`docs/superpowers/plans/2026-11-25-outputs-cutover-phase-3.md`, D1). A phase 2 pod writes
into an output's folder on a rename, a thumbnail upload and an attributed analysis, and
fails when the folder is missing. So release A (3a) still wrote every folder, and
release B (3b) stopped the folder writes and removed the file fallback, the copies, the
directory scans and `output_index`.

Release A wrote the mark, the one row of `output_cutover` (its key column is `one`; #7887
dropped the table), in one
transaction, when both copies were done: it got both copies' advisory locks, the last row
copy run and the last byte run had a `finished_at` (the byte run with no `refused` and an
empty `failed`), and no `outputs` row had `bytes_at` NULL. Once the mark existed, both
copies did nothing. On `bambuddy` the byte copy was refused, so the mark was never written
there. Release B has no code that writes the mark.

Release B's migration (`scadbuddy/migrations/20261125T1737Z_outputs_drop_output_index.sql`)
refuses to run while the mark is missing (unless `outputs` and `output_index` are both
empty), and while any row has `bytes_at` NULL. The migration runs at the API's start, so a
refused release B pod does not start, and the release A pods go on serving. Its text names
the cause and the remedy: move the store to `s3` or `local`, let release A run the copies
until `cut_over_at` is set, then upgrade. Then it fills `params_text`, and drops
`output_index` and `output_hold_slugs`. A release A pod skips a write to either table once
it is gone, with a warning (`tolerate_dropped`). Apart from the migration, release B
refuses to start on the `bambuddy` store, even with no output ([Saved
outputs](#saved-outputs)).

During release B's roll, a release A pod still writes an output's folder as well as its row
and blobs; a release B pod reads none of it. Both claim an id in `output_claims`, so they
share one claim.

Three gaps stay open while both builds run, so avoid model deletes during the roll:

- A model delete that a release A pod handles finds the model's outputs by their folders,
  so it misses the outputs that release B pods saved (they have no folder). Their rows go
  with the model, but their native library copies, Bambuddy uploads and print links stay,
  dangling.
- When that delete's move fails, the release A pod runs `restore_rows` from the folders.
  The outputs that release B saved stay deleted, and the rows it restores have no blob
  keys.
- Each API start makes its build current on the `library` queue
  (`main._make_library_current`), so a release A pod that restarts mid-roll takes the
  housekeeping runs back. It can then replay runs that release B recorded behind
  `OUTPUTS_CUT_OVER_PATCH`, a patch its build does not have, until a release B pod starts
  and is current again.

The steps below were for release B's deploy. They read `GET /api/v1/outputs/copy-status`
and the mark, which #7887 removed after it.

After release B's roll ends:

1. Confirm that every API pod runs release B's image (`kubectl -n bambuddy get pods -o
   jsonpath` on the images). While the first new pod's migration refuses, the pod restarts
   and the release A pods keep serving. Read its log line, fix the cause on release A (the
   steps below), and the roll goes on by itself.
2. Read `GET /api/v1/outputs/copy-status`: `cut_over_at` is set, and `bytes.pending` is 0.
3. `data/outputs/` is now an unread backup. Deleting it is the owner's step.

When release B's migration refuses, on release A:

1. Read `GET /api/v1/outputs/copy-status`. When `cut_over_at` is `null`, read `bytes`
   (`refused`, `failed`, `pending`) and fix that first. Release A's next start or byte
   sweep tries the mark again.
2. When `cut_over_at` is set and `pending` is not 0, a phase 2 pod's row copy wrote a row
   after the mark (an orphan folder's row, with `bytes_at` NULL). Release A's copies no
   longer fill it. To recover, delete the mark (`DELETE FROM output_cutover`), then
   restart the API pods (`kubectl -n bambuddy rollout restart deploy scadbuddy`), because
   each process keeps the mark once it has read it. The starts then copy the rows and the
   bytes, and write the mark again when the conditions hold. Read copy-status again.

## Generated API files

The rules are in the root
[`CLAUDE.md` "Generated API files"](../../CLAUDE.md#generated-api-files). In short:

```mermaid
flowchart LR
    A[FastAPI app<br/>scadbuddy.main:create_app] -->|export_openapi| B[backend/openapi.json]
    A -->|export_openapi --storefront| C[backend/storefront-openapi.json]
    B -->|pnpm gen:api| D[frontend/src/api/schema.d.ts]
    C -->|pnpm gen:api| E[frontend/src/storefront/api/schema.d.ts]
    B -->|pnpm gen:api| F[agent/src/api/schema.d.ts]
    B -->|generate-go-client.sh| G[tools/go/scadbuddy-client/client<br/>committed]
```

The Dockerfile's `api-spec` stage runs both exports (`Dockerfile:129-130`) for the
`frontend` and `agent-build` stages. Only the Go client is committed; it covers just the
print library and operations routes (`scripts/generate-go-client.sh:40-44`).

## Temporal

Workflow inputs, outputs and histories live in Temporal, in the namespace
`SCADBUDDY_TEMPORAL_NAMESPACE`. Agent session and flow payloads are encrypted by a
per-subject codec whose keys are in `ai_payload_keys`
([agent.md](agent.md)). The queues and workflows are in [workflows.md](workflows.md).
