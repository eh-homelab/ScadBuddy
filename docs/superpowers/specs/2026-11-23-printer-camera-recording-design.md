# Printer cameras: always-on recording, per-print video and timelapses (design)

Status: draft for the owner's review, 2026-11-23. Brainstormed in this session. This is the
first of three designs for printer monitoring. The other two (printer alerts, and a printer
dashboard as the home page that links to inventory epic #6949) come after it and use what
this one builds.

## 1. Intent

ScadBuddy reads each printer's camera itself, records it all the time, and makes each
print's video and timelapse from that recording. Bambuddy and the printer do none of it.

Why:

- The owner wants ScadBuddy free of Bambuddy for printer monitoring (the direction of
  epic #3818).
- Bambuddy decodes the printer's H.264 and re-encodes it as MJPEG at 5 fps
  (`/app/backend/app/services/camera.py` in the Bambuddy 1.3.x image, read 2026-11-23 with
  `kubectl -n bambuddy exec deploy/bambuddy -- grep`). That costs CPU and bandwidth, and the
  feed is choppy.
- The printer's own timelapse lives on the printer's storage. Today a person or a script
  pulls it through Bambuddy (`POST /prints/{archive_id}/timelapse/pull`) before an order
  attempt can copy it. The owner wants timelapses made on ScadBuddy's infrastructure.
- A continuous recording also shows what happened between prints: a plate taken off, a
  failure in the prep stage, a pause on an HMS error.

## 2. Measured and known facts

- The H2C reports its stream in its LAN report: `ipcam.rtsp_url =
  "rtsps://172.16.0.187:322/streaming/live/1"`
  (`.claude/skills/h2c-print-from-scadbuddy/evals/decode-mapping-from-printer-report/files/printer-report-boys1.json:953`).
  The login is user `bblp` with the printer's LAN access code.
- Bambuddy's tests say that the X1, H2 and P2S models serve RTSPS on port 322, and that the
  A1 and P1 models serve JPEG frames over TLS on port 6000
  (`/app/backend/tests/unit/services/test_virtual_printer.py:4409` in the Bambuddy image,
  read 2026-11-23).
- The shop runs the H2C now and plans the H3C (inventory spec §3). Both are RTSPS models.
- The H2C's RTSPS port 322 presents the same TLS certificate as MQTT port 8883: DER sha256
  `81ebfc1fa4d01310d253f667533456dbe80e493219934971951d456620fab32c` on both, measured
  2026-11-24 from the dev host with `openssl s_client -connect 172.16.0.187:<port> | openssl
  x509 -outform DER | sha256sum`. So the relay's `sourceFingerprint` (the LAN link's stored
  `cert_sha256`) matches.
- The H2C's LAN report says `ipcam.resolution` `"1080p"`
  (`.claude/skills/h2c-print-from-scadbuddy/evals/decode-mapping-from-printer-report/files/printer-report-boys1.json:952`),
  and the H3C's report says the same (prod's `printer_reports`, read 2026-12-14). The stream
  itself is 1680×1080 (below).

### The stream (phase 0, #7327)

Measured 2026-12-14. The live stream: `ffprobe -rtsp_transport tcp` on the H2C's RTSPS URL
from the dev host (ffmpeg 6.1.1, the access code from 1Password), then a 60 s
`ffmpeg -c copy` of it read with `ffprobe -show_packets`. The recordings: segments of the H2C
(3DP-31B-598) and the H3C (3DP-32X-898) from 2026-12-13 and 2026-12-14, fetched from the
camera bucket with a recorder pod's own key (`kubectl exec`, read only) and read with
`ffprobe`. The live stream and the segments of both printers gave the same values:

- **Codec:** H.264, High profile, level 4.1, yuv420p, progressive. No B-frames
  (`has_b_frames=0`), one reference frame. So DTS equals PTS, and the phase 1 copy with no
  re-encode holds.
- **Resolution:** 1680×1080, not 1920×1080.
- **Frame rate:** 30 fps (`r_frame_rate=30/1`; the 60 s copy held 1805 frames).
- **Keyframe interval:** 30 frames, 0.998 s. Each 4.991 s segment has 5 keyframes.
- **Audio:** none. The session's SDP and each segment have one stream, the video.
- **Bitrate:** 2.00 Mbit/s for the H2C's 60 s copy, and 2.00 to 2.02 Mbit/s in its
  segments. The H3C's segments were 1.65 to 1.89 Mbit/s.
- **Growth per day:** read-only SQL on prod's `camera_segments`, `sum(bytes)` and
  `sum(duration_ms)` per UTC day. From 2026-11-28 to 2026-12-13, the H2C recorded 21.2 to
  21.7 GB a day at 2.01 Mbit/s. The H3C recorded 13.2 GB in 15.5 h on 2026-12-13, its first
  day, at 1.90 Mbit/s. So a printer adds about 21 GB a day, and about 150 GB at the default
  retention of 7 days (§6.6).
- **RTSP clients:** the H2C accepts at least nine sessions at once. Beside the relay's pull,
  the dev host opened 8 RTSPS sessions (`ffmpeg -c copy -f null` with `-progress`), one
  every 18 to 20 s from 09:09:10 UTC, and each one received video until all were stopped
  together at 09:11:43. No session was refused, so the limit, if there is one, was not
  reached. Each session adds about 2 Mbit/s of the printer's uplink.
- **A closed session can silence another.** Three times that day (09:00:42, 09:11:43 and
  09:15:14 UTC) the relay's pull of the H2C stopped receiving media right after dev-host
  sessions closed. The relay's controller logged `got no bytes for 30 s; restarting it`, and
  the H2C's recording had a gap of 38 to 48 s each time, while the H3C's had none. Once
  (09:14:50) a dev-host session closed and the other dev-host session kept receiving. So it
  does not happen at every close. #10491 tracks a shorter wait than `SILENT_SECONDS`.
- The check of recording gaps during these tests was confounded: from about 07:00 UTC that
  day both printers had 20 to 40 gaps an hour from the relays' lease handovers (#10482). The
  gaps above are the ones only the H2C had, each right after a close.

### Timelapse parking (phase 0, §6.5)

Read 2026-12-14 from prod, with no new print:

- **The H2C's prints start with `timelapse` on.** ScadBuddy's remembered option for the H2C
  is `timelapse: true` (`GET /api/v1/settings/print-options`, its `printers` scope), and the
  H2C's last LAN report has `ipcam.timelapse` `"enable"` (`printer_reports`). Bambuddy holds
  the printer's own timelapse (`video_<date>.mp4`) for archives 360, 361, 362, 383, 384, 385
  and 387 (`GET /api/v1/prints/{id}?printer_media=true`).
- **The printer parks the toolhead for its own frames.** Archive 383 (2026-12-08, 525
  layers, 15.1 h) has a printer timelapse of 564 frames, 1680×1080 at 24 fps, 10.1 MB. In
  each of the 12 frames sampled across it, the toolhead is at the back of the chamber,
  behind the print. So leaving the printer's own recording on costs about 10 MB of printer
  storage for a 15 h print.
- **In ScadBuddy's recording the park is short.** Method: the recording of archive 383 from
  06:00:03 to 06:06:03 UTC (72 segments, no gap), at 10 fps, scaled to 168×108 grey, each
  frame compared with every frame of the printer's timelapse by mean squared difference.
  The median frame scored 966. Close matches (under 150) came only from 06:04:22 to
  06:04:52, in runs of 0.1 to 0.5 s, and those frames show the toolhead at the back. So the
  toolhead stays at the park position for half a second or less, and the activity should pick
  the frame inside that run, not at a fixed time after the report's layer change.
- **The park comes 11.0 to 13.4 s after the report's layer change** (measured 2026-12-14,
  #7331). Method: the H2C's print "(Profile)Santas-butter" (recording
  `261c5698-4323-45dd-ad74-a076585200f4`, 12:55 to 13:41 UTC), whose layer changes
  `print_recording_layers` holds with the time of the first report that showed each. For
  the 12 layer changes from 13:06:01 to 13:10:27 UTC (layers 357 to 368, about 24 s apart),
  the 61 segments from 13:05:59 to 13:11:00 were read from the camera bucket in a recorder
  pod, and `backend/scadbuddy/camera/timelapse.py` `choose` picked a parked frame in each
  window: 11.8, 11.1, 11.5, 11.6, 11.9, 11.0, 11.0, 11.6, 11.3, 12.0, 12.1 and 13.4 s after the
  change (with a 15 s window; with 25 s, the same within 0.2 s). Each pick was checked by
  eye at full size: the toolhead is at the back of the chamber, as in the printer's own
  frames, and a frame 0.5 s after the change shows it over the print. So the activity looks
  up to `PARK_WINDOW_MS` (25 s) after each change, cut at the next change.
- **Not measured: parking with the printer's own recording off.** Every print above had
  `timelapse` on. Whether the H2C parks when the print asks for parking but the printer
  records nothing needs a print with that setting.

### MediaMTX v1.21.4 (phase 1)

Phase 1 runs MediaMTX v1.21.4, pinned by sha256 in the Dockerfile's `mediamtx` stage
([release](https://github.com/bluenviron/mediamtx/releases/tag/v1.21.4)). Each fact says how
it was found: measured in Docker with that version (on `bluenviron/mediamtx:1`, then v1.21.4,
the release binary, or the `camera-relay`/`camera-recorder` images), or read from the
release's own files where it says "read".

- **The official image has no shell and no curl.** `bluenviron/mediamtx:1.21.4` has one layer
  and the entrypoint `/mediamtx`; `docker run --entrypoint sh` and `--entrypoint curl` both
  fail with "executable file not found" (2026-11-24). The hooks run `curl`, so the camera images
  take the release binary on a Debian base with `curl`.
- **Hook keys.** `runOnAvailable` and `runOnUnavailable` fire when a path's source becomes
  available or unavailable; `runOnRecordSegmentComplete` fires once per finished segment, and
  once more for the last one when the stream stops. MediaMTX expands `$MTX_PATH`,
  `$MTX_SEGMENT_PATH` and `$MTX_SEGMENT_DURATION` itself, with no shell: a
  `touch /w/flag-avail-$MTX_PATH` hook made `flag-avail-live`, and the recorder's `curl` hook
  reached its hook server with each value in the query. MediaMTX logs no deprecation for
  these keys (2026-11-24, Tasks 7 and 8 of the plan, an ffmpeg test source). `runOnReady` and `runOnNotReady` still load but
  are deprecated: in the yml, MediaMTX logs `parameter 'runOnReady' is deprecated and has been
  replaced with 'runOnAvailable'`; through the control API it logs nothing (2026-11-24, Task 7).
  The v1.21.4
  [OpenAPI](https://github.com/bluenviron/mediamtx/blob/v1.21.4/api/openapi.yaml) marks
  `runOnReady` and `runOnNotReady` `deprecated: true` (read 2026-11-24).
- **`MTX_SEGMENT_DURATION` is in seconds**, as a decimal: a 14 s ffmpeg test source with
  `recordSegmentDuration: 4s` gave `4.8`, `4`, `4`, then `0.9` for the last segment when the
  stream stopped (2026-11-24, Task 8 of the plan, a `sh -c "echo … $MTX_SEGMENT_DURATION"` hook).
- **`GET /v3/paths/list`** items carry `name, confName, ready, readyTime, available,
  availableTime, online, onlineTime, source{type,id}, tracks, tracks2, readers, inboundBytes,
  outboundBytes, inboundFramesInError, bytesReceived, bytesSent`. `ready` is false for a pull
  that cannot connect and true while an ffmpeg publisher sends (2026-11-24, Task 7).
- **Credentials are redacted in the lists.** `GET /v3/config/paths/list` shows a source as
  `rtsps://<redacted>:<redacted>@…` (2026-11-24, Task 7), so the relay compares paths with
  its own copy. `GET /v3/config/global/get` shows each `authInternalUsers` pass as
  `<redacted>` (2026-11-24, on the `camera-relay` image).
- **Each segment's init holds a `moov/udta/mtxi` box** with the stream id, the segment number,
  the DTS and the NTP time, so no two inits are byte-identical. Every other init box was the
  same across 4 segments of one ffmpeg stream (2026-11-23, Task 9). The recorder's init digest
  leaves `udta` out (`camera/mp4.py`).
- **Segment files are named in the container's local time** (`recordPath`
  `%Y-%m-%d_%H-%M-%S-%f`); under `TZ=UTC` the names were UTC (2026-11-24, Task 8 of the plan).
  So the recorder image sets `TZ=UTC`.
- **`readTimeout` defaults to 10 s.** Read, not measured: the release tarball's
  [mediamtx.yml](https://github.com/bluenviron/mediamtx/blob/v1.21.4/mediamtx.yml) sets
  `readTimeout: 10s` (read 2026-11-24). Both configs pin it; the recorder's `ADOPT_AGE`
  (12 s) assumes it.
- **A list entry is set from the environment by its index.** MediaMTX reads no `$VAR` in its
  yml ([configuration](https://mediamtx.org/docs/features/configuration)). With
  `MTX_AUTHINTERNALUSERS_0_USER` and `_PASS` set on the relay's config, an RTSP `DESCRIBE`
  with that user got past auth (404, no stream), and a wrong password or none got 401. On the
  recorder's config the same variables replaced its entry 0, the localhost control-API user,
  and the control API answered 401 (2026-11-24, `camera-relay` and `camera-recorder` images on
  arm64, a raw `DESCRIBE` with Basic auth from Python in the container).
- **Read-only root file system.** Both configs start with `--read-only --cap-drop ALL`, and
  the control API answers 200 (2026-11-24, Docker).

## 3. Goals

- G1. **One pull per printer, always on.** One process pulls each RTSPS-camera printer's
  stream. It copies the H.264 unchanged; nothing re-encodes it.
- G2. **Continuous recording to the bucket.** The stream is cut into short fMP4 segments at
  keyframes and written to the S3-compatible bucket (DigitalOcean Spaces on prod), with an
  index of every segment in Postgres.
- G3. **Per-print HLS video.** Each print gets an HLS playlist over the segments between its
  start and its end. The playlist ends with `EXT-X-ENDLIST` when the print ends. No bytes
  are copied or re-encoded for a print.
- G4. **Live view** from the same pull, with low latency, for any number of viewers. The
  dashboard design uses it.
- G5. **Timelapses on our side.** After a print, ScadBuddy takes one frame at each layer
  change from the recording and encodes a timelapse video. It becomes the print's
  `timelapse` attachment.
- G6. **Configurable retention**, with deletion that can be turned off completely (§6.6).
- G7. **Room for restreaming later.** The design must not block a later push to YouTube,
  TikTok or Facebook, or an OBS pull.

## 4. Non-goals

- Restreaming to YouTube, TikTok, Facebook or OBS. It is a later wish; G7 only keeps the
  door open.
- Cameras on A1 and P1 printers (the port-6000 JPEG protocol). The shop runs none. The
  recorder's source is one interface so that a later source can be added.
- External (third-party) cameras.
- Failure detection from the image (spaghetti detection). A later design can read the same
  segments.
- Printer alerts and the dashboard: their own designs.
- Audio.

## 5. Anti-goals

- Any re-encode on the live or recording path. Only the timelapse encode decodes video,
  once per print, after the print.
- A copy of the video per print. A print's video is a playlist, not a file.
- A Bambuddy call anywhere in camera, recording or timelapse code.
- Deletion of a segment that a kept print still uses.
- A database secret or untrusted code in any camera pod (CLAUDE.md "Database access").

## 6. Design

### 6.1 Parts

One pull from each printer, multiplexed inside the cluster (owner's decision, option A):

```
printer ──1 RTSPS pull──▶ relay (scadbuddy-camera-relay, 1 replica)
                            │ RTSP inside the cluster: fan-out, no re-encode
              ┌─────────────┼───────────────┐
              ▼             ▼               ▼
        recorder A     recorder B      live edge (scadbuddy-camera-edge)
        (leader)       (standby)        WebRTC / LL-HLS to viewers
              │  (scadbuddy-camera-recorder, 2 replicas)
              ├──segments──▶ bucket (Spaces)
              └──index (CRUD route)──▶ API ──playlists, flows, retention sweep
```

- **Relay** (deployment `scadbuddy-camera-relay`, one replica, `Recreate`). MediaMTX plus a
  small controller.
  - It is the only part that talks to a printer: one RTSPS pull per printer, pinned by the
    certificate fingerprint ScadBuddy already pins at LAN link. It re-serves each stream
    over RTSP inside the cluster to any number of readers.
  - It does not record, upload or serve viewers.
  - Its controller follows the change stream (§6.2), gets the access codes from
    `GET /api/v1/internal/crud/camera-relay/printers` with the `crud.camera-relay` credential, and writes
    MediaMTX's paths through MediaMTX's local control API. The access codes stay in this
    pod's memory only.
  - It runs a pinned MediaMTX and almost no ScadBuddy code, and it is not rolled with
    ScadBuddy's releases (its image changes only when its own code or MediaMTX changes).
    So it restarts almost never. A relay restart is the one planned cause of a gap: the
    pod restart plus the RTSPS reconnect, about 10 to 30 seconds. A standby relay with a
    lease (option B) can be added later if relay restarts happen in practice.
  - As built (#8717): three relays share one lease (core's `POST …/camera-relay/lease`,
    table `camera_relay_leases`). Only the leader pulls the printers and holds their codes;
    each standby reads the leader's paths on demand through one regex path, so any relay
    the Service picks serves every printer and each printer still has one session. A
    restart of the leader moves the lease: the gap is the standby's next lease call (2 s)
    plus the RTSPS reconnect. `docs/features/printer-cameras.md` "Three relays, one leader".
    Since #7997 the deploy moves the recorders' and the edge's pins with each build, and
    never the relay's: the relay's pin moves by hand, in a reviewed clusters PR.
- **Recorders** (deployment `scadbuddy-camera-recorder`, two replicas, on different
  nodes). Each runs MediaMTX, which reads RTSP from the relay and records fMP4 segments
  with no re-encode, and the recorder controller (Python, D7), which uploads, indexes and
  holds the leases.
  - **Leader and standby, per printer.** The leader of a printer holds its lease, a row
    behind a CRUD route (D13). Its MediaMTX cuts segments at keyframes; its controller
    uploads them, indexes them (§6.3) and then deletes the local files.
  - The standby also records the stream from the relay (free inside the cluster; the
    printer does not see it) to its local disk, uploading nothing. It deletes each local
    segment that ends before the index's last end, which each lease call answers. So it
    keeps what the leader has not indexed yet: a few seconds while the leader is healthy
    (its upload lag plus one renewal tick, 5 s), more while the leader is behind.
  - When the leader dies or is redeployed, its lease expires or is released. The standby
    takes the lease, reads the index's last segment end for the printer, and uploads from
    its buffer starting at the segment that contains that end (D14). So a recorder
    restart or a ScadBuddy deploy leaves no gap; up to one segment repeats, and the
    handover segment is marked `discontinuity`.
  - A rolling update replaces one replica at a time, so one recorder is always running.
    A leader that is stopping releases its leases after its last upload.
  - Leases are per printer, so the two replicas can share the printers. The builder picks
    the balancing rule.
  - Each recorder holds the `crud.camera` credential and the bucket's camera keys. It holds
    no access code (it reads the relay with an in-cluster relay credential), no database
    secret, and runs no untrusted code.
- **Live edge** (deployment `scadbuddy-camera-edge`). MediaMTX that reads each printer's
  stream from the relay and serves WebRTC and LL-HLS to viewers (§6.7). Many viewers, or a
  viewer on a bad link, never load the relay. Later restreaming (YouTube, OBS, G7)
  attaches here. It holds only the relay read credential and `crud.camera`.
- **API (CRUD service):** the segment index, the routes, the playlists, retention and the
  flows' records. It is the only process with SQL.
- **Camera worker:** the recorders are also Temporal workers on a new `camera` queue. Its
  activities read segments from the bucket and run `ffmpeg` (timelapse, MP4 download).
  Footage is sensitive, so the bucket's camera keys stay in the recorder pods only. No pod
  that runs untrusted code (the render worker runs template Python) gets them.
- **Two built-in flows** (§6.4a): `print-video` produces a print's HLS playlist when the
  print ends; `print-timelapse` produces its timelapse when that succeeds. They run as
  every flow does, as `ProjectWorkflow` on the projects worker, and call the API's routes.

Why MediaMTX: it pulls RTSPS, serves WebRTC and LL-HLS, records fMP4 segments, and can push
RTMP or SRT later (G7), all without a re-encode. Writing this ourselves (approach B in §7)
would rebuild the same parts.

### 6.2 Which printers are recorded

- A printer is recorded when it has a LAN link (host and sealed access code), its last LAN
  report names an RTSPS stream (`ipcam.rtsp_url` starts with `rtsps://`), and its
  `camera_recording` toggle is on. The toggle defaults to on. The report decides it, not a
  list of models (the anti-goal of an allowlist in code): the H2C's report has
  `rtsp_url: "rtsps://172.16.0.187:322/streaming/live/1"` and `resolution: "1080p"`
  (`.claude/skills/h2c-print-from-scadbuddy/evals/decode-mapping-from-printer-report/files/printer-report-boys1.json:952-953`).
  The relay connects to the link's pinned host with the URL's port and path.
  A report that adds, drops or changes the URL also emits `printer.changed`. This is new:
  `printers/watch.py` gains the comparison with the last announced URL (plan Task 2).
  Today it emits only `printer.report`. The camera streams do not
  carry `printer.report`, which fires on every progress change.
- The relay's controller reads the list, with access codes, from `GET
  /api/v1/internal/crud/camera-relay/printers` (and one printer from
  `…/camera-relay/printers/{id}`): each printer's id, host, certificate fingerprint and
  access code. It follows `crud_print_access_code`
  (`backend/scadbuddy/api/crud_print.py:905`): only the `crud.camera-relay` credential
  reaches these routes. The recorders and the edge read `GET
  /api/v1/internal/crud/camera/printers` (and `…/camera/printers/{id}`) with
  `crud.camera`: the same list with no access code, to know which relay paths exist. Below, "the controller" is any of
  them; each follows the bus the same way.
- **No polling: the controller follows the event bus.** It uses the agent's pattern
  (#5299 D4): one server-sent event stream from the CRUD service, opened with its service
  credential, as `GET /api/v1/internal/crud/agent/changes` is for the agent
  (`agent/src/events/changeStream.ts`, `backend/scadbuddy/api/crud_agent_changes.py`). A
  new `GET /api/v1/internal/crud/camera/changes` (`crud.camera`), and the same stream at
  `…/camera-relay/changes` (`crud.camera-relay`), carry only the events the controllers
  need: `printer.changed` and `camera.reconnect` (§6.9; the route that emits it comes with
  live view, phase 3). No camera setting is read by the relay or the recorders in
  phase 1; the retention settings (phase 5) are read by the API's sweep. The API already emits
  `printer.changed` with the printer's id for every case that matters here: a new printer
  (`create_printer`, `backend/scadbuddy/api/printers.py:136`), a printer the Bambuddy sync
  creates or changes (`printers/bambuddy_sync.py`), a LAN link added
  (`printers/lan_link.py:58`) or removed (`unlink_lan`), a rename or path change
  (`patch_printer`), and a delete (`delete_printer`). The new `camera_recording` toggle
  emits it too. On each event the controller re-reads that one printer (the relay from
  `…/camera-relay/printers/{id}`, the others from `…/camera/printers/{id}`) and acts:
  - an id it does not record yet that now qualifies (§6.2's rule): start its path, so a
    new printer is recorded as soon as it has a LAN link;
  - a recorded printer whose host, access code, fingerprint or model changed: replace its
    path;
  - a recorded printer that no longer qualifies (toggle off, LAN link gone, not an RTSPS
    model) or is gone (404): stop its path, upload what is left on disk, report `stopped`;
  - otherwise nothing.

  It reads the whole list:
  - once at start;
  - after every reconnect, and on `resync`, because it may have missed events. It sends
    `Last-Event-ID`, so the API replays the log when it can.
  It reconnects with the agent's back-off (500 ms doubling to 30 s, with jitter) and treats
  a stream silent past the keepalive as dead. It runs no timer that re-reads the list.
- **The feed publishes events too.** Each part reports its own state for a printer on its
  own caller's route: the relay its pull (`pulling`, `retrying`, `stopped`, with the error)
  through `POST /api/v1/internal/crud/camera-relay/printers/{printer_id}/feed`, the leader
  recorder its recording through `POST /api/v1/internal/crud/camera/printers/{printer_id}/feed` (leader
  replica, last segment time, upload lag, buffered bytes). A report is sent on a change of
  state, not on a timer. The API stores it and emits `camera.feed` on `printers` and
  `printer:<id>`. The UI and the alerts design follow that event; nothing polls the feed.
  Segments do not each emit an event (one about every 4 seconds per printer would flood the bus);
  a playlist reader re-reads the index.
- A printer that does not answer keeps its relay path; MediaMTX retries the pull. A gap in
  the recording is normal and is visible in the index (§6.3).

### 6.3 Segments and the index

- **Format:** fMP4, H.264 copied unchanged. A segment is cut at a keyframe. The target
  length is 4 seconds. The keyframe interval is 0.998 s (§2), so 4 intervals fall just short
  of 4 s, and MediaMTX cuts at the fifth: prod's segments are 4.991 s long. That length
  needs no change. A cut lands within 1 s of any wanted time, which is all the per-print
  video and the timelapse need. Each segment file MediaMTX writes starts with its own init
  (`ftyp` + `moov`), D15.
- **Object keys:** `<prefix>/camera/<printer_id>/<yyyy>/<mm>/<dd>/<HHMMSS.ffffff>.mp4`,
  the segment's start in UTC.
- **Index table** `camera_segments`: `printer_id`, `started_at` (wall-clock time of the
  segment's first frame on the recording recorder's clock, from MediaMTX's file name, not
  the printer's clock), `duration_ms`, `object_key`, `bytes`, `init_bytes` (the init's
  length at the start of the object), `init_sha256`, `recorder` (the replica that recorded
  it), and `discontinuity` (true for the first segment after a gap, a new init, or a
  handover, D14).
- **Route:** `POST /api/v1/internal/crud/camera/printers/{printer_id}/segments`
  (`crud.camera`), refused with 409 to a recorder that does not hold the printer's lease.
  It takes a batch, so a backlog after an API outage uploads quickly. The upload to the bucket happens before the
  index row; a row always names an object that exists.
- An object with no row (the controller died between upload and index) is found and deleted
  by the retention sweep's orphan pass (§6.6).

### 6.4 Prints and their HLS playlists

- **What a print is.** The video belongs to a new record, the **print recording**: one job
  as the printer's LAN report shows it, whoever started it (ScadBuddy, the Bambuddy queue,
  Bambu Studio, the printer's screen). Its start is the report's change to `RUNNING` or
  `PREPARE`; its end is the change to `FINISH`, `FAILED` or `IDLE`. A pause does not end it.
  The new table `print_recordings` keeps `id`, `printer_id`, `started_at`, `ended_at` (null
  while it prints), `subtask_name` (for display only; it repeats on a reprint, so it is not
  a key), `frozen_at` and `timelapse_status`. Its key is `(printer_id, started_at)`.
- **An entity.** A print recording is a new entity kind, `print_recording`, in the
  `entities` table (inventory phase 1). The timelapse, and any photo or note a person adds,
  are its entity attachments. It does not use `print_archive:<id>`, which is Bambuddy's id
  and whose files ScadBuddy does not write.
- **Links to runs, archives and order attempts.** A ScadBuddy run, an order attempt or a
  Bambuddy archive finds its recording by printer and time: the recording on the same
  printer whose `[started_at, ended_at]` contains the run's start. The API stores the link
  when it is first found (`print_recording_links`), so a later lookup does not depend on
  the time match. An order attempt copies the timelapse from its recording, with no
  Bambuddy call.
- **Playlist.** `GET /api/v1/prints/recordings/{id}/index.m3u8` builds an HLS media
  playlist from the index rows in `[started_at - lead, ended_at + tail]`. `lead` and `tail`
  are settings (§6.6), default 30 seconds and 60 seconds. The playlist:
  - uses `EXT-X-MAP` for the init segment and repeats it after each discontinuity;
  - writes `EXT-X-PROGRAM-DATE-TIME` on each discontinuity, so the player can show the
    clock time;
  - while the print runs, is an `EVENT` playlist without `EXT-X-ENDLIST`, so a person can
    watch the print so far; after it ends, is `VOD` and ends with `EXT-X-ENDLIST`.
- **Segment URLs** in the playlist are presigned bucket URLs, so the API does not proxy the
  bytes. Their lifetime is longer than a typical viewing (the builder chooses it; a
  playlist is built on each request, so an expired one is fixed by a reload).
- **Player:** hls.js in the browser (Safari plays HLS natively).
- As built (#7329, part one): the tables, the start and end from the report write, the
  layers, the links, `print.recording.ended`, a backfill and the reads.
  `docs/features/printer-cameras.md` "Print recordings".
- As built (#7329, part two): the playlists (a recording's, and the rewind over any range of
  a printer's footage), the produce and the delete routes, the lead and tail settings, the
  player, the rewind under the live camera and the recordings' pages. The segment URLs are
  presigned by the recorders' `camera`-queue activity, so the bucket keys stay in the
  recorder pods (D10). The activity's request and answer are sealed under a key only core
  and the recorders hold, because any client of the Temporal namespace (the render worker
  among them) can start or read it. `docs/features/printer-cameras.md` "Playback and rewind".
- As built (#10489, #10490, 2026-12-14): the `print-video` flow with its trigger on
  `print.recording.ended` and the setting `camera_builtin_flows` (§6.4a), and the MP4
  download: the recorders' activity `camera_export`, sealed as `camera_presign` with its own
  associated data, remuxes the segments into one file in the camera bucket per set of
  segments, kept for a day, and answers a presigned GET of it. ffmpeg is in the
  `camera-recorder` image, the one that holds the bucket keys. `docs/features/printer-cameras.md`
  "Print recordings" and "Playback and rewind".
- **Download:** a print's video can be downloaded as one MP4. The API starts a
  `camera`-queue activity that builds it with a remux (`ffmpeg -c copy`), not a re-encode.

### 6.4a Two flows: `print-video`, then `print-timelapse` (owner's decision)

The owner's words: "on print finish/fail/etc event, produce an hls playlist for timestamps
X=>Y", and "on print video produced successfully: run flow to produce timelapse". So the
work is two flows chained by an event. The shop sees each run on the Workflows page, can
edit either script, and can hang its own flows on either event later (post the timelapse
to an order, send it to a customer, restream).

**Both flows are built-ins.** The API registers each at start as version 1 of an ordinary
flow, with its trigger, as it registers `order-fulfilment`
(`backend/scadbuddy/orders/builtin_flow.py`, #4252, #4673): a build updates one only while
its newest version is the built-in's own; once the shop edits or deletes it, no build
rewrites it. One setting, `camera_builtin_flows` (default on), turns both registrations
off, as `orders_builtin_flow` does. None of their steps is outward, so no step waits for
approval.

**Flow 1, `print-video`**

- **Trigger:** a new bus event, `print.recording.ended`, when a print recording gets its
  `ended_at` (end state `FINISH`, `FAILED`, `IDLE` or a cancel). Its facts: `recording_id`,
  `printer_id`, `started_at`, `ended_at`, the end state, and the linked run, order attempt
  and archive when known. The existing `print.finished` and `print.failed` events stay;
  they cover only ScadBuddy's runs, and this one covers every job.
- **Steps** (each a CRUD route):
  1. Wait for `tail`, so the segments after the end are indexed.
  2. `print_video_produce` with `from = started_at - lead` and `to = ended_at + tail`:
     writes the recording's frozen manifest (object keys, durations, discontinuities, init
     hashes for the segments in `[from, to]`) and marks those segments in use (§6.6). From
     then on, the playlist route serves that manifest as a VOD playlist with fresh
     presigned URLs and `EXT-X-ENDLIST`. The flow may pass other bounds (a person can cut a
     video by hand the same way).
  3. `print_recording_link`: stores the links to the run, order attempt and archive that
     the API can find.
- **Result:** when step 2 succeeds, the API emits `print.video.produced` with
  `recording_id`, `printer_id`, `from`, `to`, the segment count, the duration and any gaps.

**Flow 2, `print-timelapse`**

- **Trigger:** `print.video.produced`.
- **Steps:**
  1. `print_recording_timelapse`: starts the timelapse activity (§6.5) on the produced
     video's range and waits for it.
- **Result:** the timelapse is the recording's attachment with role `timelapse`. The API
  emits `print.timelapse.produced`, so a later flow can act on it.

**Retries and failures**

- Each step is idempotent: producing a video that has a manifest with the same bounds
  returns it; a timelapse of a recording that has one returns it.
- If `print-video` is off or fails, the playlist route still builds the playlist from the
  index (§6.4), so no video is lost, and the retention sweep never deletes a segment inside
  an ended recording that has no manifest (§6.6). No `print.video.produced` fires, so no
  timelapse is made. A person can run `print-video` again from the recording's page.
- If `print-timelapse` fails, the video stays. A person can run it again from the
  recording's page.

### 6.5 Timelapses

1. While a print runs, ScadBuddy records each layer change from the LAN report
   (`layer_num` and its time) in `print_recording_layers`.
2. The `print-timelapse` flow starts a `camera`-queue activity. It takes the frame
   nearest each layer change from the segments, using `ffmpeg` with a seek in each segment
   it needs. It decodes only those segments.
3. It encodes the frames as an H.264 MP4 (30 fps by default; a setting) and stores it as a
   blob.
4. It attaches the video to the print recording as an entity attachment with role
   `timelapse` (`backend/scadbuddy/api/entity_attachments.py`). Order attempts copy it from
   the recording, with no pull from the printer.

**Open risk, phase 0 measures it:** a clean timelapse needs the toolhead out of the
picture. Bambu printers park the toolhead at each layer only when the print starts with
`timelapse` on, and the printer then also records its own video. Phase 0 measures on the
H2C:

- whether the print can start with the parking on and the printer's own recording off;
- if it cannot, whether the printer's own recording does any harm (storage space on the
  printer) when ScadBuddy ignores it;
- the time between the layer change in the report and the toolhead at its park position, so
  the frame is taken at the right moment.

Phase 0's results are in §2 "Timelapse parking". The printer parks with `timelapse` on,
and its own video costs about 10 MB for a 15 h print. In ScadBuddy's recording the park
lasts half a second or less, and comes 11.0 to 13.4 s after the report's layer change (#7331).
The first point is not measured yet; §2 names the print that measures it.

Without parking, the timelapse still works, but the toolhead is in each frame.

As built (#7331, 2026-12-14): the frame is found in the footage, not at a fixed delay. For
each layer change the recorders' activity `camera_timelapse` samples the window after it
at 10 fps as small grey frames, keeps its stillest frames, finds the park's look as the
still frame nearest the other layer changes' still frames, and takes the still frame
nearest that look when it is clearly nearer than the window's usual frames; else the frame
nearest the change (`backend/scadbuddy/camera/timelapse.py`). It encodes with libx264 at
`camera_timelapse_fps` in the recorder pod, which holds the bucket keys. Core's workflow
`PrintTimelapse` runs the steps, keeps the file as a blob and attaches it with role
`timelapse`; an order attempt with a print recording copies that and pulls no printer
timelapse. Every step takes only the recording's id and the run's id and reads the rest
from rows core wrote. `docs/features/printer-cameras.md` "Timelapses".

If parking needs the print's `timelapse` flag (designer's call, owner to check): ScadBuddy
starts its own prints with `timelapse` on, as a remembered print option with a toggle
(#6219), default on. ScadBuddy ignores the printer's own video. Prints started elsewhere
keep whatever their sender chose.

### 6.6 Retention (follows the existing retention settings)

The pattern is `print_run_retention_seconds` and `operation_retention_seconds`
(`backend/scadbuddy/core/setting_docs.py:77`): a seconds value, shown in days, where empty
keeps everything.

| Setting | Label | Default | Meaning |
|---|---|---|---|
| `camera_footage_retention_seconds` | Keep camera footage that no print uses for (days) | 7 days | Empty keeps all footage. A number deletes unused segments older than that. |
| `camera_print_video_retention_seconds` | Keep print videos for (days) | empty | Empty keeps a print's video while the print exists. A number releases a print's segments that long after the print ended; they are then unused footage. |
| `camera_print_lead_seconds` | Start a print's video early by (seconds) | 30 | §6.4 |
| `camera_print_tail_seconds` | End a print's video late by (seconds) | 60 | §6.4 |
| `camera_timelapse_fps` | Timelapse frames per second | 30 | §6.5 |
| `camera_timelapses_at_once` | Most print timelapses made at once | 3 | #11607: over all the recorders; another waits, `pending`. |

- With both retention settings empty, ScadBuddy never deletes footage. That is the "deletion
  off" case. The setting's help says how fast the bucket grows at the measured bitrate.
- **What "kept" means.** A print recording is kept until a person deletes it, or until
  `camera_print_video_retention_seconds` has passed since its `ended_at`. Its life does not
  follow print runs (`print_run_retention_seconds`), Bambuddy archives or order records. A
  run or archive that is pruned only loses its link.
- A segment is **in use** when a kept recording's `[started_at - lead, ended_at + tail]`
  covers it: a frozen recording through its manifest, a running or not-yet-frozen one
  through its time range. While a print runs, every segment after its start is in use.
- A recording that is released (deleted or expired) loses its timelapse attachment too,
  unless an order attempt copied it (the copy is the attempt's own attachment).
- The timelapse is a separate blob. It follows the attachment's life, not these settings.
- **Sweep:** a new step in the `Housekeeping` Temporal workflow
  (`backend/scadbuddy/workflows/housekeeping.py`), as the other prunes are. It deletes the
  bucket objects first, then their index rows, in batches. A crash between the two leaves
  rows whose objects are gone; the next pass deletes those rows. An object that is already
  gone is not an error. The orphan pass lists objects under `camera/` older than one day
  that have no row and deletes them.
  As built (#7333, 2026-12-14): the sweep runs in Go core (`tools/go/core/internal/camerafootage`)
  on two Temporal Schedules of its own, not in `Housekeeping`, because the index's SQL belongs to
  the CRUD service and new backend work is Go (#7667). Core asks the recorders, which alone hold
  the bucket's keys, to delete and list through the sealed activities `camera_delete` and
  `camera_list` (`docs/features/printer-cameras.md` "Footage retention").
- Deleting a print releases its segments to the unused-footage rule.

### 6.7 Live view

- The live edge's MediaMTX serves WebRTC (WHEP) and LL-HLS for each printer's path.
- The browser reaches it on ScadBuddy's own origin, under `/api/v1/camera/live/...`, so the
  Bambuddy iframe facts in CLAUDE.md still hold (same origin, no new CORS). The API checks
  the session and then proxies the WHEP exchange; the media goes over WebRTC.
- **Needs measuring in phase 3:** whether WebRTC's UDP media reaches the browser from the
  cluster. If it does not, the fallback is LL-HLS through the same proxy (1 to 2 seconds of
  delay). The builder measures it and picks. Measured 2026-12-14 (#8210): from a browser on
  the LAN it does, over UDP 8189 to the edge pod's own LoadBalancer address; the player
  keeps LL-HLS as its fallback. Method and timings: `docs/features/printer-cameras.md`,
  "Measured on prod".
- The existing camera dialog (`frontend/src/components/prints/NowPrinting.tsx:416`) moves
  to the new source. The Bambuddy MJPEG routes stay until the dashboard design removes
  them.

### 6.8 Security and network

- Only the relay must reach the printers' LAN. It runs where the native LAN path already
  reaches them (the builder confirms which node pool and network policy;
  eh-homelab/clusters#3182 is the network work). The recorders and the edge reach only the
  relay, the API, the bucket and Temporal.
- What each part holds:

  | Part | Access codes | Bucket camera keys | Credential |
  |---|---|---|---|
  | Relay | yes, in memory | no | `crud.camera-relay` |
  | Recorders | no | yes | `crud.camera` |
  | Live edge | no | no | `crud.camera` |

  None holds a database secret or runs untrusted code.
- Access codes are never written to disk or logged. MediaMTX gets them through its control
  API, not a config file on disk.
- The relay's RTSP port needs a read credential (an in-cluster secret) and a network policy
  that admits only the recorders and the edge. MediaMTX's control and metrics ports listen
  on localhost only in every part. The edge's HTTP port (WHEP signalling and LL-HLS)
  admits only the API's proxy. Its WebRTC media port must be reachable from browsers:
  as built, UDP 8189 on one LoadBalancer address per edge pod, on the LAN (§6.7).

### 6.9 Operation

- **Restarts.** A recorder restart or deploy leaves no gap (§6.1). A relay restart leaves
  a gap of about 10 to 30 seconds, marked as a discontinuity. As built (#8717, §6.1), a
  restart of the leading relay moves the lease to a standby, a shorter gap. An edge restart drops live
  viewers, who reconnect; it does not touch the recording.
- **Health and alerts.** Each part exports metrics per printer: pull state and reconnects
  (relay); leader, last segment age, upload lag and local backlog (recorders); viewers
  (edge). A Grafana panel shows them. A printer that should be recorded but has no new
  segment for 2 minutes is a `camera.feed` state `stalled`; the alerts design turns it into
  an alert.
- **Upload backlog.** If the bucket or the API is down, the leader keeps segments on a
  size-limited local disk and retries oldest first: the upload before the index, as §6.3
  says. Near the limit it drops the oldest unuploaded segments and records the gap, so a
  long outage loses its oldest footage, never the newest.
- **Clock.** Segment times come from the recorders' clocks; print start and end come from
  the API's. All nodes must run NTP. The recorder rejects (and reports) a clock offset from
  the API larger than 2 seconds, which it learns from the API's `Date` header.
- **Manual reconnect.** The printer's page shows the feed state, with a "Reconnect" button.
  It calls `POST /api/v1/printers/{id}/camera/reconnect`, which emits an event that tells
  the relay to restart that printer's path.

## 7. Approaches considered

- **A. MediaMTX relay plus ScadBuddy recorders (chosen).** One pull per printer, live
  view and later restreaming come from one maintained component. We write the recorders,
  the upload, the index, the playlists, retention and the timelapse.
- **High availability** (owner chose option A of three):
  - **A (chosen).** One relay; two recorders, leader and standby, per printer. Only a relay
    restart leaves a gap.
  - **B.** A plus a standby relay with a lease that does not pull. A relay failure then
    leaves a gap of about 5 to 15 seconds. Can be added later.
  - **C.** Two relays, both pulling (hot-hot). No gap from a relay failure, but it needs
    the printer to accept two clients. Phase 0 measured that the H2C accepts at least nine
    sessions, but a closed session can silence another (§2).
  - **One pod doing everything** (the first draft) was replaced: every deploy left a gap.
- **B. Our own ingest worker** (Go or Rust, one ffmpeg remux per printer) that writes the
  segments directly. Full control, but we would build the fan-out, the reconnects, the live
  WebRTC and the later restreaming ourselves.
- **C. Keep MJPEG.** Rejected: it needs a re-encode, which is the cost this design removes.
- **Per-print recording** (start a recorder only while a print runs). Rejected by the
  owner: continuous recording also keeps what happens between prints, and a print's video
  becomes a playlist with no copy.

## 8. Decisions

By the owner, 2026-11-23:

- One always-on recording per printer, sent to the Spaces bucket.
- A print's video is its own HLS playlist over that recording, from its start time to its
  end time, closed at the end of the print.
- Timelapses are made on ScadBuddy's infrastructure, not by Bambuddy or the printer.
- Retention is configurable, and deletion can be turned off completely, following the
  existing retention settings.
- ScadBuddy handles all of it: recording, index, retention, deletion and timelapses.

By the designer (owner to check):

- D1. MediaMTX as the relay, the recorders' segmenter and the live edge; Python controllers (D7, §6.1).
- D2. 4-second fMP4 segments, each carrying its own init (D15, §6.3).
- D3. Defaults only; both are settings the shop changes (§6.6): unused footage
  (`camera_footage_retention_seconds`) 7 days, empty keeps it all; print videos
  (`camera_print_video_retention_seconds`) empty, so kept while the recording exists.
- D4. Lead 30 s, tail 60 s (§6.4).
- D5. Presigned bucket URLs in playlists; the API does not proxy video bytes (§6.4).
- D6. Live view through the API's origin, WebRTC first, LL-HLS fallback (§6.7).
- D7. The relay controller and the recorder controller are Python processes in
  `backend/scadbuddy/camera/` (`python -m scadbuddy.camera.relay`, `…camera.recorder`),
  as the profile-fetch worker is (`backend/scadbuddy/profile_fetch/`): the service
  credential exchange (`auth/service_auth.py`), the CRUD client (`crud/client.py`) and the
  Temporal worker pattern exist only in Python. The Go client has none of them. All video
  work is MediaMTX's: the recorders run MediaMTX too, with recording on, and the
  controller only uploads, indexes and holds leases.
- D13. A recorder's lease is a row behind CRUD routes (`camera_leases`, compare-and-set
  with an expiry), not a Kubernetes Lease: no RBAC on the API server, and it works the same
  outside Kubernetes (dev, e2e). Renewing it answers the index's last segment end for the
  printer, which each recorder uses to drop its local segments.
- D14. A handover never loses footage: the new leader uploads from its local segment that
  contains the index's last end, so up to one segment repeats, marked `discontinuity`.
- D15. MediaMTX's fMP4 segment files each start with their own init (`ftyp` + `moov`). The
  index stores each segment's init length and init sha256, and the playlist uses
  `EXT-X-MAP` and the segment with `BYTERANGE` on the same object. No separate init
  objects.
- D8. A print's video belongs to a new `print_recording` entity keyed by printer and start
  time from the LAN report, not to a Bambuddy archive or a ScadBuddy run (§6.4).
- D9. A recording lives until a person deletes it or its retention passes; runs, archives
  and orders do not shorten it (§6.6).
- D10. The camera bucket keys stay in the recorder pods; the timelapse and download run
  there on a `camera` queue. The access codes stay in the relay (§6.1, §6.8).
- D11. The `print-video` and `print-timelapse` built-in flows register their own
  triggers, since none of their steps is outward; one setting turns both off (§6.4a).
- D12. If parking needs the `timelapse` flag, ScadBuddy's own prints start with it on, as a
  remembered option with a toggle (§6.5).

By the owner, 2026-11-23 (later): the print video slicing is a flow. On a print's
end, one flow produces its HLS playlist for its time range; when that succeeds, a second
flow produces the timelapse (§6.4a).

By the owner, 2026-11-23 (later):

- The always-on pull may block Bambu Handy, Bambu Studio and Bambuddy from the camera if
  the printer accepts too few clients. That is acceptable; ScadBuddy becomes the way to
  view the camera.
- One pull per printer, multiplexed in the cluster: one relay, two recorders (leader and
  standby), a live edge (§6.1, §7 option A).
- The controllers follow the event bus; nothing polls (§6.2).

## 9. Phases (each one issue, under one new epic)

0. **Measure.** `ffprobe` the H2C stream: codec, profile, resolution, frame rate, bitrate,
   keyframe interval, audio. Count the RTSP clients it accepts. Measure the timelapse
   parking (§6.5). Write the results into §2 with the date and method. Done 2026-12-14
   (#7327), except parking with the printer's own recording off, which needs a print (§2
   "Timelapse parking"). The park's delay after the layer change was measured with #7331.
1. **Record.** The relay (MediaMTX plus its controller) and the recorders (leader and
   standby with leases, the handover from the buffer), the `crud.camera` and
   `crud.camera-relay` credentials and their routes, the change stream
   `GET /api/v1/internal/crud/camera/changes`, `camera_segments`, upload and index, feed state and the
   `camera.feed` event, the toggle, the deployments and network policies in
   eh-homelab/clusters, metrics and a Grafana panel (§6.9). A test kills the leader during
   recording and checks that the index has no gap.
2. **Per-print video.** `print_recordings` and its entity kind, start and end from the LAN
   report, the `print.recording.ended` and `print.video.produced` events, the
   `print-video` built-in flow, the playlist route, the player on the recording's page and the print's
   page, the MP4 download.
3. **Live view.** The live edge, the WebRTC proxy (or LL-HLS fallback), the camera
   dialog on the new source, the feed state and "Reconnect" on the printer's page.
4. **Timelapse.** Layer times, the `camera`-queue activity, the `print-timelapse` built-in
   flow and the `print.timelapse.produced` event, the attachment, order attempts copy it from the recording; stop pulling the printer's
   timelapse.
5. **Retention.** The settings, the sweep, the orphan pass. It must merge before phase 1
   runs long on prod, or the default 7 days does not apply yet (with no sweep, nothing is
   deleted, which is safe but grows the bucket).

## 10. Left to the builder

The exact table columns and indexes, the route shapes beyond those named, the flow
script's exact text, how the recorders share printers' leases, the presigned URL lifetime, the MediaMTX version
and its config, the frame-selection details, and the UI layout (load `frontend-design`).
