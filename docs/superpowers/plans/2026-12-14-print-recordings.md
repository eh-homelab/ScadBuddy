# Print recordings and playback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every print a printer runs gets a print recording, so a person can play back any
print's video and rewind a printer's camera to an earlier time (#7329, camera phase 2).

**Architecture:** The API's report write (`printers/reports.py` `advance_in`, Python: the
process that already writes each LAN report) opens and closes `print_recordings` rows in its
own transaction from what `advance_print` decides, records each layer change, links the
ScadBuddy run, order attempt and archive, and publishes `print.recording.ended`. Reads,
playlists and the flow's steps are Go routes in `tools/go/core` (owner decision 2026-11-25,
#7667: no new Python routes). Two PRs: A (data model, backfill, reads), then B (playback).

**Tech Stack:** Postgres migrations, Python 3.12 (psycopg), Go (pgx, core's gate), React
(hls.js), Temporal.

**Spec:** `docs/superpowers/specs/2026-11-23-printer-camera-recording-design.md` §6.4,
§6.4a, §6.6, §8, §9 phase 2.

## Global Constraints

- Only the API (and core, #7667) holds SQL; new cross-service data goes through a CRUD route.
- New routes in Go (`tools/go/core`); Python changes only where an existing Python process
  must change.
- Migrations are new files only, `$(date -u +%Y%m%dT%H%MZ)_<slug>.sql`.
- A recording's key is `(printer_id, started_at)`; at most one open recording per printer.
- Start: the report's change to `RUNNING` or `PREPARE` (`status.RUNNING`, which also holds
  `SLICING` and `PAUSE`). End: `FINISH`, `FAILED`, `IDLE`, or another job's name. A pause
  does not end it.
- The retention contract (#7333): a segment is in use when a kept recording
  (`deleted_at` null) covers it: frozen, `[video_from, video_to]`; else
  `[started_at - lead, coalesce(ended_at, infinity) + tail]`.
- Lead 30 s, tail 60 s (`camera_print_lead_seconds`, `camera_print_tail_seconds`, PR B).
- Camera bucket keys stay in the recorder pods (spec D10).

## Review Focus

- A report sent again after a lost answer (the watch's owed resend): one recording, one
  event. Test `test_a_report_sent_again_starts_and_ends_nothing_more`.
- A job started while the API's replicas rolled out (an old build wrote the start): the
  first report this build writes opens it. Test `test_a_job_running_with_no_open_recording_gets_one`.
- A reprint with the same `subtask_name`: a run started long before is not linked. Test
  `test_a_run_started_long_before_is_not_linked`.
- A recording step that fails never fails the report write. Test
  `test_a_failed_recording_step_never_fails_the_report`.
- A printer merge with both printers printing: one open recording stays. Test
  `test_a_merge_moves_the_recordings_and_keeps_one_open`.

---

## PR A: the data model

### Task 1: tables, entity kind and the report write

**Files:**
- Create: `backend/scadbuddy/migrations/20261214T0900Z_print_recordings.sql`
- Create: `backend/scadbuddy/camera/recordings.py`
- Modify: `backend/scadbuddy/printers/reports.py` (`advance_in` calls `recordings.advance_on`)
- Modify: `backend/scadbuddy/printers/store.py` (`PRINTER_REFERENCES`, `_repoint_recordings`)
- Modify: `backend/scadbuddy/entities/registry.py`, `tools/go/core/internal/inventory/store/stock_entities.go`
- Modify: `backend/scadbuddy/core/events.py` (`PrintRecordingEnded`), `api/realtime.py`,
  `tools/go/core/internal/bus/kinds.go`, `event.go`, `internal/realtime/realtime.go`
- Test: `backend/tests/printers/test_print_recordings.py`, `tests/fixtures/event-stream-vectors.json`

**Interfaces:**
- Produces: `recordings.advance_on(conn, printer_id, *, running, ended_subtask, old_report, report, seen_at) -> None`;
  `recordings.link_on(conn, recording_id) -> dict[str, str]`; event
  `print.recording.ended {recording_id, printer_id, end_state, run_id?, order_attempt_id?, archive_id?}`
  on topics `print-recordings`, `print-recording:<id>`, `printers`, `printer:<id>`.

- [x] Write the tests above (start, layers, pause, resend, replace, idle, late open, links,
  failure, merge, entity kind).
- [x] Run: `uv run --frozen pytest tests/printers/test_print_recordings.py` — PASS.
- [x] Regenerate the event vectors: `UPDATE_EVENT_STREAM_VECTORS=1 uv run --frozen pytest tests/test_event_stream_vectors.py`.
- [x] `go test ./internal/bus/ ./internal/realtime/` — PASS.

### Task 2: the backfill

**Files:**
- Create: `backend/scadbuddy/migrations/20261214T0901Z_print_recordings_backfill.sql`
- Test: `backend/tests/printers/test_print_recordings_backfill.py` (seeds rows, runs the
  file's SQL, checks the recordings and links)

Sources, per printer with camera segments, from the day before its first segment:
ScadBuddy's LAN starts (`print_runs.result.lan`: start, `ended_at`, else the run's
`print_outcomes.settled_at` for its last start), the rack's settled prints
(`rack_nozzle_prints`: `settled_at - print_seconds` to `settled_at`), and the watcher's own
records (`print_lan_imports`: start only). Starts of one job within 15 minutes are one
recording. An end no record holds is the next recording's start, at most 24 h after the
start, `end_state` `UNKNOWN`. The printer's running job (`printer_reports.running_subtask`)
stays open. `source` is `backfill`; links as `LINK_SQL`.

- [x] Write the test, run it, write the file, run it (PASS), commit.

### Task 3: the read routes (Go area `print-recordings`)

**Files:**
- Create: `tools/go/core/internal/printrecordings/printrecordings.go`, `printrecordings_test.go`
- Modify: `tools/go/core/main.go` (`publicPackages`), `tools/go/core/print_recordings_test.go`,
  `tools/go/core/README.md`

Routes: `GET /api/v1/prints/recordings?printer_id=&limit=&cursor=` (`{items, next_cursor}`,
newest first, 50 by default, 200 at most) and `GET /api/v1/prints/recordings/{id}` (404
`recording_not_found` for a deleted or unknown one). A recording carries `layers` (count)
and `links`.

- [x] Tests, `go test ./internal/printrecordings/` and the area test — PASS.

### Task 4: docs

- Modify: `docs/features/printer-cameras.md` ("Print recordings"), the spec's status note.

## PR B: playback (after PR A merges)

### Task 5: settings
`camera_print_lead_seconds` (30), `camera_print_tail_seconds` (60), `camera_builtin_flows`
(on), with label and help in `setting_docs.py`.

### Task 6: presigned segment URLs
The API holds no camera key (D10). A `camera`-queue Standalone Activity on the recorders,
`camera_presign`, takes object keys and a lifetime and answers GET URLs; core runs it per
playlist request. The recorders gain a Temporal worker (address and namespace in their
settings; a clusters PR adds them and the NetworkPolicy to Temporal).

### Task 7: playlists
`GET /api/v1/prints/recordings/{id}/index.m3u8` and the rewind
`GET /api/v1/printers/{id}/camera/recorded.m3u8?from=&to=` (cap 6 h), one builder:
`EXT-X-MAP:URI=…,BYTERANGE="<init_bytes>@0"` per object, repeated after each discontinuity,
the segment as `EXT-X-BYTERANGE:<bytes-init_bytes>@<init_bytes>`, `EXT-X-PROGRAM-DATE-TIME` on
the first segment and each discontinuity, `EVENT` with no `ENDLIST` while open, `VOD` with
`ENDLIST` after. A frozen recording reads `[video_from, video_to]`.

### Task 8: produce, link, delete, the flow
`POST …/recordings/{id}/video` (`print_video_produce`: freeze, idempotent for the same
bounds, `print.video.produced`), `DELETE …/recordings/{id}` (sets `deleted_at`), and the
built-in `print-video` flow on `print.recording.ended` (wait tail, produce, link).

### Task 9: MP4 download
A `camera`-queue activity remuxes the range with `ffmpeg -c copy` and stores it as a blob.

### Task 10: UI
hls.js player on the recording's page and the print's History row; the printer page's
rewind control and recordings list. Load `frontend-design` first.

### As built (PR B, 2026-12-14)

- Tasks 5 to 8 and 10 are done, with these changes to the plan:
  - The rewind routes are `GET /api/v1/prints/footage/{printer_id}/index.m3u8?from=&to=` and
    `GET /api/v1/prints/footage/{printer_id}` (the spans), in the same Go area, not under
    `/printers/{id}/camera`, which Python serves.
  - The list takes `link=<kind>:<ref>`, so a print's History page finds its recording by
    its archive.
  - The recording's page is `/recordings/<id>`.
  - Decision (security review, 2026-12-14): `camera_presign` is sealed. Threat: every
    Temporal client of the namespace can start, poll or read an activity on the queue
    `camera`; the render worker is one and runs template Python, so without a seal it could
    get a signed URL of any key, or read the URLs from a closed activity's result. Chosen:
    AES-256-GCM over the request and the answer under `SCADBUDDY_CAMERA_PRESIGN_KEY`, held by
    core and the recorders only (a 1Password item that eh-homelab/clusters' tofu makes); the
    answer bound to the request's nonce; a request issued more than 5 minutes off refused;
    only segment keys under the recorder's prefix, for at most 6 hours. An HMAC over the
    request alone (the first proposal) would leave the signed URLs readable in Temporal's
    history; AEAD covers both. A check of each key against the index through CRUD was not
    added: only core can ask, and core asks only for indexed keys.
- Not done in #7329, filed: `camera_builtin_flows` and the `print-video` flow (Task 8's last
  part) were #10489; the MP4 download (Task 9) was #10490. Both were built on 2026-12-14
  (branch `10489-camera-flows-mp4`). Decisions there: a fire of a built-in flow's trigger runs
  as the browser actor (`flow_triggers/fire.py` `runs_as`); the trigger is made only at the
  flow's first registration, so a person's delete of it stands; the export's file is keyed by
  the SHA-256 of its segment keys, so a second download builds nothing; ffmpeg runs in the
  `camera-recorder` image, not a worker image of its own, because only the recorders hold
  the bucket keys.

### As built (#7331, timelapses, 2026-12-14)

- Decision (security review, 2026-12-14): activity inputs are untrusted. Every Temporal
  client of the namespace can start an activity, the render worker that runs template Python
  among them. So each step of core's workflow `PrintTimelapse` takes only the recording's id
  and the run's id. `print_timelapse_make` rebuilds the plan from the database with the plan
  step's own code and checks it (`checkPlan`: the printer's own folder under `camera/`,
  segment names with no `..` or leading `/`, at most `maxLayers` layer changes, 1 to 120 fps,
  an id of 64 hex digits) before it seals `camera_timelapse`'s request, so it is no seal
  oracle. It records the kept file on the recording's row (`timelapse_sha256`,
  `timelapse_bytes`, `timelapse_frames`, `timelapse_parked`, `timelapse_filename`).
  `print_timelapse_attach` and `print_timelapse_done` read the file from that row and write
  nothing unless `timelapse_status` is `running`.
- Decision (security review, 2026-12-14, second finding): the plan step cleared the kept file
  of any recording it was given, so a rogue client could wipe a finished timelapse. Only the
  route sets `pending`, with a new `timelapse_run_id` ("Make the timelapse again" included);
  the plan moves only a kept recording's `pending` run to `running`, else `not_pending`; and
  the make, attach and done steps act only on a kept recording whose run id is the input's,
  and the failed step only on the input run's `pending` or `running` timelapse. The workflow's id is `print-timelapse-<recording>-<run>`, so a new run never
  joins an old one that is still closing. The rule is in
  `docs/security/trust-boundaries.md`, "Activity inputs are untrusted".
- Measured (2026-12-14): on the H2C the park came 11.0 to 13.4 s after the report's layer
  change (12 layers of one print; spec §2 "Timelapse parking" has the method), so the frame
  is found in the footage and `PARK_WINDOW_MS` is 25 s, not 15 s.
- ffmpeg runs in the recorder pods only (the `camera-recorder` image), which already hold the
  bucket keys: the decode for the frame choice, the full-size frames and the libx264
  encode. The frames go through pipes and the file streams into a multipart upload, since
  the controller's `/tmp` is a 64 MiB emptyDir and a full-size frame is about 340 kB; each
  ffmpeg runs on one thread (the encode took 850 MB at its default on 22 cores, 200 MB on
  one, measured 2026-12-14). Core reads the file over a presigned GET inside its make step
  and keeps it as a blob through `blobstore.PublishFile`.
- UI: `frontend/src/components/recordings/RecordingTimelapse.tsx`, on the recording's page
  and under the History page's "Camera video", which also gains "Download video".

## Phase 5: footage retention and the sweep (#7333)

Spec §6.6, §8 D3 and D10, §9 phase 5. After PR B (#10515), on its settings and its seal.

- **Settings.** `camera_footage_retention_seconds` (7 days; empty keeps all footage) and
  `camera_print_video_retention_seconds` (empty: a print's video stays while its recording
  does). Env-seeded fields of `core/settings.py`, as PR B's lead and tail are: no row is the
  default, a JSON `null` row is "empty", each at least a day.
- **Where the sweep runs: Go core, not Python's `Housekeeping`.** The SQL is the CRUD
  service's, core already keeps periodic Temporal Schedules of its own (`devices.Retention`,
  `fleet.Retention`), and the owner's rule (#7667) puts new backend work in Go. So the spec's
  "a step in `Housekeeping`" is replaced: package `tools/go/core/internal/camerafootage`, two
  Schedules on core's queue `camera-footage`, the sweep every hour and the orphan pass every
  day, run when core serves the area `print-recordings` with Temporal and
  `SCADBUDDY_CAMERA_PRESIGN_KEY`.
- **Who deletes: the recorders.** Only they hold the camera bucket's keys (D10). Two new
  activities on the `camera` queue, `camera_delete` (at most 1000 keys, one S3 DeleteObject each, 16 at a time: Spaces and the blob store take single deletes) and
  `camera_list` (one ListObjectsV2 page under `<prefix>/camera/`). Core runs each as a
  Standalone Activity, as it runs `camera_presign`.
- **How a delete is authorised.** Every Temporal client of the namespace, the render worker
  among them, can start, poll or read an activity on `camera`. So both activities take only a
  request sealed with AES-256-GCM under a key derived from `SCADBUDDY_CAMERA_PRESIGN_KEY` with
  a label of their own (`camera_footage`, not `camera_presign`), the activity's name in the
  request's associated data, and the answer sealed and bound to the request's nonce. So a
  presign request, or a list request, never opens as a delete, and no other client can read a
  listing or forge a "deleted" answer. On top of the seal the recorder deletes only segment
  keys under its own prefix whose start is at least a day before its clock (`MIN_AGE_S`), so
  even a holder of the key cannot delete the last day's footage through it. A replayed
  request (within the 5 minutes `issued_at` allows) deletes again what core chose to delete.
- **No sealing oracle** (the security review of phase 4, 2026-12-14). Any Temporal client can
  start core's activities too. So core's `camerafootage.sweep` and `camerafootage.orphans` take
  no input: each pass reads what to delete from `camera_segments`, the settings and
  `print_recordings`, or from the recorder's sealed listing, and seals only that. No activity
  takes an object key, a row id or a hash from its input for a write. The rule is in
  `docs/security/trust-boundaries.md`, "Activities that any Temporal client can start"; the
  tests are `camerafootage/rogue_test.go` and `test_footage.py`'s refusals.
- **The sweep pass.** First it releases the recordings that are no longer kept (deleted, or
  ended longer ago than the print-video retention): their `timelapse` attachments and holds go;
  an order attempt's copy is its own attachment and stays. Then, with a footage retention,
  per printer, oldest first, batches of 1000 segments that started before `now - retention`
  and are not in use (the contract above): the recorder deletes the objects, then core
  deletes the rows of the keys the recorder answered as deleted. A missing object is deleted
  in S3's sense, not an error. A crash between the two leaves rows whose objects are gone,
  which the next pass sends again and then deletes.
- **The orphan pass.** Pages of `camera_list`; a segment key that started and was last
  written more than a day ago and has no row is deleted.
- **Metrics** (OTel, core's meter): `scadbuddy.camera.footage.deleted.objects`,
  `….deleted.bytes`, `….released.recordings`, `….orphans.found`, `….orphans.deleted`.
- **Tests.** Go (core's test database, an injected clock and recorder): the in-use ranges
  (frozen, open, deleted, expired), objects before rows, a crash between them, a missing
  object, the orphan pass, the release of a timelapse. Python: the seal's refusals (another
  key, a presign request, the other activity, an old request, a key outside the prefix or
  younger than a day), and both activities against moto, a missing key among them. The
  seal's vectors are `backend/tests/fixtures/camera-footage-seal-vectors.json`, read by Go.
