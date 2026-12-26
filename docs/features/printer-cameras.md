# Printer cameras

## What it does

ScadBuddy records the camera of each printer that qualifies, all the time, as fMP4 segments
of about 4 s in the blob store, with an index in Postgres. Phase 1 of
[#7334](https://github.com/eh-homelab/ScadBuddy/issues/7334) ([#7328](https://github.com/eh-homelab/ScadBuddy/issues/7328))
records and indexes only. Phase 3
([#7330](https://github.com/eh-homelab/ScadBuddy/issues/7330)) adds the live view (see "Live
view" below). Phase 2 ([#7329](https://github.com/eh-homelab/ScadBuddy/issues/7329)) keeps a
print recording for each print (see "Print recordings" below); its playback comes in a second
part. Phase 4 ([#7331](https://github.com/eh-homelab/ScadBuddy/issues/7331)) makes each
print's timelapse from that footage (see "Timelapses" below), and phase 5
([#7333](https://github.com/eh-homelab/ScadBuddy/issues/7333)) deletes the footage no print
needs (see "Footage retention" below) (spec
[§9](../superpowers/specs/2026-11-23-printer-camera-recording-design.md#9-phases-each-one-issue-under-one-new-epic)).

A printer qualifies when all four are true (`camera/store.py` `CameraStore.sources`):

- it is a physical printer (`kind` `physical`). A Bambuddy virtual printer has a LAN link
  and the report of the printer it forwards to, but no camera (#7996);
- its LAN link has a sealed access code;
- its last LAN report's `ipcam.rtsp_url` starts with `rtsps://`;
- its toggle `printers.camera_recording` is on. The default is on. The API's
  `PATCH /api/v1/printers/{id}` sets it (`printers/models.py` `PrinterPatch`), from the
  "Record the camera" switch on a physical printer in Settings › Printers
  (`frontend/src/components/settings/Printers.tsx`, #8231) or from the agent's
  `update_printer` (`agent/src/tools/printers.ts`). Off, the printer is not recorded, so
  its page has no live view either (see "Live view").

## How it works

Three processes do the work. Each runs beside its own MediaMTX in one pod. The design is in
the spec
[§6.1](../superpowers/specs/2026-11-23-printer-camera-recording-design.md#61-parts); the
plan is `docs/superpowers/plans/2026-11-23-printer-camera-recording.md`.

```mermaid
flowchart LR
    PR[Printer RTSPS :322] -->|pull, access code| RM[relay MediaMTX :8554]
    RC[relay controller] -->|control API 127.0.0.1:9997| RM
    RM -->|hooks, curl 127.0.0.1:9091| RC
    RC -->|crud.camera-relay| API
    RM -->|RTSP, read user| M1[recorder 1 MediaMTX] & M2[recorder 2 MediaMTX]
    M1 -->|/segments| C1[recorder 1 controller]
    M2 -->|/segments| C2[recorder 2 controller]
    C1 & C2 -->|crud.camera: lease, index, feed| API
    C1 & C2 -->|put segment| S3[(Bucket)]
    RM -->|RTSP, read user, on demand| EM[edge MediaMTX :8888 :8889 :8189/udp]
    EC[edge controller] -->|control API 127.0.0.1:9997| EM
    EC -->|crud.camera| API
    API -->|WHEP and LL-HLS, edge read user| EM
    API -->|MJPEG, edge read user| MJ[edge MJPEG server :8890]
    MJ -->|ffmpeg, RTSP 127.0.0.1:8554, read user| EM
    Browser -->|/api/v1/camera/live/...| API
    Browser -.->|WebRTC media, UDP 8189| EM
```

- **The relay** (`python -m scadbuddy.camera.relay`, `camera/relay.py`) is the only part
  that holds access codes. It reads the qualifying printers from
  `/api/v1/internal/crud/camera-relay/printers`, the only routes that return a code
  (`api/crud_camera_relay.py`). It gives MediaMTX one RTSPS pull per printer through the
  control API, never through a file. The path name is the printer id. MediaMTX's
  `runOnAvailable` and `runOnUnavailable` hooks call the relay's hook server, and the relay
  reports the feed state (`pulling`, `retrying`) to the API. Each hook command gives up after
  `HOOK_MAX_SECONDS` (`backend/scadbuddy/camera/process.py` `hook_command`), so a stopping
  MediaMTX never waits long on a busy controller; the hook server still finishes the action
  (#10980).
- **Three relays, one leader (#8717).** Three relay pods run, and each printer still has one
  camera client. Every `LEASE_TICK` (`backend/scadbuddy/camera/relay.py`) each relay asks core's `POST
  /api/v1/internal/crud/camera-relay/lease` (`tools/go/core/internal/camerarelay`, table
  `camera_relay_leases`, `LeaseSeconds` from the database's clock) with its pod name and pod IP
  (`Leadership`). Each answer says how long the lease has left (`expires_in`). A standby's
  call is a read, and so is the leader's while its lease has `RenewBelow` or more left, so the
  lease costs one commit every `LeaseSeconds - RenewBelow` seconds (#10482). Only the relay
  that holds it does everything above. Each other relay is a standby: it reads no printer and no code, reports nothing and exports no per-printer series.
  It puts one MediaMTX path, the regex `STANDBY_PATH` (every printer id), whose source is
  `rtsp://<read user>@<leader IP>:8554/$G1`, on demand. So a reader that the relay Service
  sends to a standby gets the leader's stream. A leader past its lead's deadline, or that the
  answer says lost the lease, deletes its printer paths before it does anything else. The
  deadline is `LEAD_MARGIN` before the lease's end that its last held answer gives: that
  call's send plus its `expires_in`. Core counts `expires_in` from its transaction, which
  starts after the send, so the leader stops before another relay can take the lease. An
  answer that comes late still counts from its send; a failed renew is asked again after
  `RENEW_RETRY`. While the lease route answers nothing at all (no connection, a lost answer,
  core's 503 for a database out of reach, or a call cut at its time: `relay.py`
  `is_outage`), the leader keeps pulling past that deadline for up to `OUTAGE_GRACE`
  (#10877): only that route grants the lease, so no other relay can take it meanwhile. Any
  answer ends that: held, it leads on; held by another relay, it stops at once; a refusal or
  any other 5xx stops it too. The same deadline cuts its start as leader
  (`Relay.lead`), so a reconcile that holds the relay's lock while it waits on the API cannot
  keep a pull past the lease. On SIGTERM it deletes them, then releases the lease; when the
  delete fails, it keeps the lease until the lease runs out.
  Measured 2026-11-28 UTC on MediaMTX v1.21.4 (two local instances): a regex path added
  through the control API with `$G1` in `source` serves the other instance's path of the same
  name on demand, and a name the other lacks answers the reader 400;
  `tests/camera/test_e2e_mediamtx.py` keeps that check.
- **A silent source (#8081).** The H2C can keep its RTSPS session open and send no media.
  MediaMTX then keeps the path `ready`, and its `readTimeout` does not close it: on
  2026-11-26 and 2026-11-27 the path's `bytesReceived` stayed flat for hours while the relay
  reported `pulling`. The H2C's session can also go silent when another RTSPS client of the
  printer disconnects (#10491). Every `SILENT_TICK` the relay reads each ready path's
  `bytesReceived` from MediaMTX's runtime list (`Relay.check_silence`). When it has not
  changed for `SILENT_SECONDS`, the relay restarts the pull, as `camera.reconnect` does. The
  camera sends a key frame about every second, so a few seconds with no byte is a silent
  source. While the source stays silent, the wait doubles after each restart, up to
  `SILENT_MAX`, and goes back to `SILENT_SECONDS` once bytes come.
- **The recorders** (`python -m scadbuddy.camera.recorder`, `camera/recorder.py`) run as three
  pods (eh-homelab/clusters `applications/scadbuddy-camera/camera-recorder.yaml`). Each MediaMTX reads every recorded printer from the relay with the read user and
  writes fMP4 segments under `/segments`. MediaMTX's `runOnRecordSegmentComplete` hook calls
  the controller. For each printer, the recorder that holds the lease (`camera_leases`,
  `camera/store.py` `LEASE_SECONDS`, asked every 5 s) is the leader. A standby's call, and the
  holder's while `RENEW_BELOW` or more of its lease is left, answer from a read and write
  nothing, so a printer's lease costs one commit every `LEASE_SECONDS - RENEW_BELOW` seconds
  (#10488). Each answer says how long the lease has left (`expires_in`), and a recorder leads
  until its held call's send plus that, less `LEAD_MARGIN`, so a slow API does not move the
  lease. A recorder that dies keeps the lease until it runs out; a graceful stop releases it.
  The leader puts each segment in the bucket, oldest
  first, then indexes it (`POST …/crud/camera/printers/{id}/segments`). The standby keeps the
  segments that the index has not reached yet, so a handover leaves no gap. The object key is
  `<prefix>/camera/<printer_id>/<yyyy>/<mm>/<dd>/<HHMMSS.ffffff>.mp4`, by the segment's UTC
  start (`camera/uploads.py`). The API refuses an index call that names a key outside
  `camera/<printer_id>/` (422 `foreign_object_key`, `store.py` `in_camera_folder`).
- **A stalled leader (#7407).** The lease renewal runs in a task of its own, so a leader whose
  uploads or indexes are stuck still renews. When a leader has indexed no segment in 6
  renewals in a row (`STALLED_LEAD_TICKS`, 30 s) while its MediaMTX says the path is ready
  (`ready` in `GET /v3/paths/list`), it releases the lease and acquires none for 10 s
  (`START_HOLDOFF`), so the standby takes over. A path that is not ready (the printer is off)
  is no stall. 30 s is past the longest a healthy leader goes without an index while video
  arrives: a lost hook's file waits `ADOPT_AGE` (12 s), then an upload pass (5 s) and at most
  `INDEX_EVERY` (8 s) of puts. `/v3/paths/list` is read at most once per half tick: the
  stall checks in that time share the read, including one still in flight. Each release adds one to `scadbuddy_camera_stall_releases_total`.
  When no recorder can index (the bucket is down, or the API answers the lease route but fails the index route), they hand the lease back
  and forth every 25 to 30 s (a leader releases at its sixth stalled tick, and another
  recorder takes the lease at its next tick), and that counter shows it in the "Stall
  releases" panel of the dashboard's "Cameras" row (#7998, #8187). If the API
  does not answer at all, no lease moves: the leader stops leading once its last held
  answer's lease, less `LEAD_MARGIN`, has run out, no recorder takes over, and the counter
  stays flat.
- **The edge** (`python -m scadbuddy.camera.edge`, `camera/edge.py`) is the live view's
  server. Its controller puts one on-demand path per recorded printer in its MediaMTX
  (`source` is the relay's RTSP URL with the relay read user, `sourceOnDemand: true`,
  `sourceOnDemandCloseAfter: 10s`), and never puts an unchanged path again, so a resync cuts no
  viewer. Its MediaMTX serves WebRTC (WHEP) on 8889, LL-HLS on 8888 and WebRTC media on UDP
  8189, behind the edge read user. The edge holds no access code and no bucket key. It sets
  `scadbuddy_camera_viewers`. It runs several pods (#8713); every pod puts every printer's
  path, and the proxy sends each printer's viewers to one of them (below). Each pod offers
  browsers a WebRTC address of its own, since a pod knows only its own ICE sessions. The
  same image also runs the edge's MJPEG server (`scadbuddy-camera-mjpeg`, Go,
  `tools/go/camera-mjpeg`, #10736), which reads the edge's paths over RTSP on
  `127.0.0.1:8554` (see "MJPEG" in "Live view").
- **Changes.** The controllers follow a filtered change stream
  (`GET …/crud/camera[-relay]/changes`, `camera/follow.py`). On `resync` they read the full
  list again; they never act on a stale row.
- **The two containers of a pod.** Each pod runs its image twice: MediaMTX
  (`mediamtx /etc/mediamtx/mediamtx.yml`) and the controller (the image's default command).
  This keeps one process per container. The controller reaches MediaMTX's control API on
  `127.0.0.1:9997`, and MediaMTX's hooks run `curl` against the controller's hook server on
  `127.0.0.1:9091` (`camera/process.py` `HOOK_PORT`), so both containers must share the pod's
  network. The recorder's two containers also share `/segments`, an `emptyDir`.
- **Health.** Each controller answers `/healthz` and `/readyz` on port 9090
  (`camera/process.py` `serve_health`, `healthy`). `/healthz` answers 503 when:
  - MediaMTX's control API does not answer within 3 s (`CHECK_BUDGET`);
  - MediaMTX's runtime list (`GET /v3/paths/list`) lacks a path the controller has put
    (`Relay.wanted`, `Recorder.wanted`). This is how a restart of MediaMTX's container alone,
    which loses every path, is repaired: the probe restarts the controller, and the
    controller puts every path again at its start;
  - the change follower has stopped;
  - (recorder) its clock is more than 2 s off the API's (see "Clock" below).

  Before the follower starts (the controller waits for the CRUD service, or reads its first
  list), the follower does not count: it answers 200 when MediaMTX answers and holds the
  paths (and, in the recorder, the clock is within 2 s), because a restart cannot bring the
  API back. A liveness probe on `/healthz`
  restarts the controller's container only; MediaMTX's container needs its own probe
  (README ["Printer cameras (#7328)"](../../README.md#printer-cameras-7328)).
- **Readiness and rolling updates.** Each controller also answers `/readyz` on 9090
  (`serve_health`'s `ready` check). It answers 503 until the change follower runs, a full
  reconcile has put the API's paths in MediaMTX (`Relay.ready`, `Recorder.ready`), and
  `/healthz` would answer 200. The recorder is ready only when every printer it recorded at
  its first full reconcile has delivered a segment since the process started, or has
  delivered none for 120 s (`STALL_SECONDS`): a printer that is off sends no video to any
  recorder, so it must not stop a rollout. A printer added later does not count, so adding a
  printer does not take a running recorder out of ready. The relay does not wait for its
  pulls, so a printer that is off does not take the relay out of its Service.

  This is what makes a rolling update of the recorders gapless. The Deployment rolls one pod
  at a time (`maxSurge: 0`, `maxUnavailable: 1`). With a liveness probe only, Kubernetes
  counts a new pod available at once and stops the other pod, which may be the leader, before
  the new pod holds any video. With the readiness probe, the old pod stops only after the new
  one records every printer that sends video, and `minReadySeconds: 30` adds 30 s more. In that
  time an old leader whose upload lag is under 30 s indexes past the new pod's first segment.
  So when the new pod takes the lease, its buffer holds the segment that contains the index's
  end (spec D14), even when the old leader cannot flush at SIGTERM. The probe numbers are in the
  README.
- **Deleted printers.** The lease and feed routes answer 404 `printer_not_found` for a printer
  that was deleted (their rows need the printer's row). The feed senders stop on a 4xx (a 429
  is retried with back-off, and a state wanted while the refused post was on its way is still
  posted), and a recorder that gets a 404 on a lease call leads that printer no more. A
  recorder that stops
  leading drops the feed state it has not posted yet (`FeedSender.forget`), so it does not
  overwrite the new leader's report.
- **Clock (spec
  [§6.9](../superpowers/specs/2026-11-23-printer-camera-recording-design.md#69-operation)).**
  Segment times come from the recorders' clocks; print times come from the API's. The
  recorder compares its clock with the `Date` header of the API's answers. The API's CRUD
  listener is uvicorn (`crud/listener.py`, `date_header` left at its default `True`), which
  writes `Date` in whole seconds and refreshes it once a second ([uvicorn 0.53.0 `server.py` `on_tick`](https://github.com/encode/uvicorn/blob/0.53.0/uvicorn/server.py#L251-L256)). So the API's time at
  an answer lies in [Date, Date + 2 s), and the recorder takes Date + 1 s against the middle of
  its own send and receive (`Recorder._sample`): ±1 s plus the call's latency. It decides on
  the smallest offset of its last three samples, so one slow answer does not count. At start,
  after the CRUD service answers, it takes three samples; more than 2 s off refuses the
  start: the recorder logs the offset and exits 2 (`Recorder.check_clock`). After that, each
  lease call adds a sample. While the offset is more than 2 s, `/healthz` answers 503 and every
  feed report carries an `error` that names it (`Recorder._note_clock`,
  `FeedSender.set_error`).

## Live view

A printer's camera on its page, `/printers/<id>` (`PrinterCamera.tsx`), shows a live player when `GET /api/v1/printers/now` marks
the printer `camera_live`. That is true when the printer is recorded and the API has all four
settings `SCADBUDDY_CAMERA_EDGE_WHEP_URL`, `SCADBUDDY_CAMERA_EDGE_HLS_URL`,
`SCADBUDDY_CAMERA_EDGE_READ_USER` and `SCADBUDDY_CAMERA_EDGE_READ_PASS` (spec
[§6.7](../superpowers/specs/2026-11-23-printer-camera-recording-design.md#67-live-view)).
Otherwise the page shows Bambuddy's MJPEG view, but only for a printer that is not on the
native path: the native path asks Bambuddy nothing, so such a printer shows no camera
(`PrinterCamera.tsx` `canShowCamera`). A printing row on History offers the same camera
under its Camera | Model switch (`components/prints/JobMedia.tsx`, #9561), by the same
`canShowCamera`, and plays its stream while the row is on screen.

- **The proxy** (`api/camera.py`). The browser calls only the API's origin. The API forwards
  to the edge with HTTP Basic auth of the edge read user on every call, and forwards no
  browser header (no cookie, no `Authorization`). Routes:
  - `POST /api/v1/camera/live/{printer_id}/whep` (an SDP offer, `application/sdp`, 64 KiB at
    most), and `PATCH`/`DELETE …/whep/{session}`. The edge's `Location` is rewritten to the
    API's path, with the pod's index in front of the session (`e<index>-<session>`); any
    other `Location` is dropped. A session with an index goes to that pod only; an index past
    the configured pods is a 404 that reaches no edge.
  - **One pod per printer** (#8713). `SCADBUDDY_CAMERA_EDGE_WHEP_URL` and `_HLS_URL` are comma
    lists, one URL per edge pod. A WHEP or HLS session, and an HLS muxer's playlists and
    segments, exist on one MediaMTX only, so every request of a printer goes to the first pod
    of `edge_order(printer)`: the indexes sorted by `sha256(printer, index)`, the same on every
    API pod with no shared state. A request that does not connect (a pod that is not Ready has
    no DNS record) goes to the next pod in that order; one that connected is never sent again.
    When a pod goes, its printers' players restart on the next pod: hls.js gets
    `camera-live-session-ended` and starts again at `index.m3u8`, and WebRTC falls back to
    HLS. When it comes back, those printers move back to it, with one more restart.
  - `GET …/hls/{name}` (LL-HLS). It passes the query keys `_HLS_msn`, `_HLS_part`,
    `_HLS_skip`, `session` and `cookieCheck`, and no others. The name is
    `[A-Za-z0-9_-]{1,128}.(m3u8|mp4|m4s)`. A 302 to a path of the same printer is rewritten into
    the proxy; any other redirect is a 502.
  - `GET /api/v1/printers/{id}/camera` (the feed states and `live`) and
    `POST …/camera/reconnect` (202; the relay replaces that printer's path, `camera.reconnect`
    event, `Relay.restart`). After the 202 the page starts its player again only when the
    relay next reports `pulling` (a report newer than the one it read before), or after 20 s
    (`PrinterCamera.tsx` `CameraFeeds`). A player that started at once would attach to the old
    pull while the relay removes it.
- **Problem types.** `camera-edge-unset` (503: the route's own URL, or the user or password, is unset; `camera_live` is then false), `camera-edge-unreachable`
  (502), `camera-edge-refused` (502: the edge refused the read user, or sent a redirect that
  the proxy does not pass), `camera-live-session-ended` (404: MediaMTX dropped the HLS session;
  the player starts again), `camera-not-recorded` (409 on reconnect; 404 on the live routes).
- **The live routes' check.** Each live request checks that the printer is recorded
  (`api/camera.py` `_recorded`). A process keeps a yes for `RECORDED_KEPT_S`, so a viewer's
  playlist and part requests share one database read; a no is never kept (#10614).
- **The player** (`liveEngine.ts`, shown by `LivePlayer.tsx`). It tries WebRTC first. It falls back to LL-HLS (hls.js,
  loaded on demand) after 6 s without a connected ICE state, after 6 s of ICE `disconnected`,
  `WEBRTC_FRAME_WAIT_MS` after the first connected ICE state with no frame (#9796; a
  reconnect keeps that deadline), or at once when the offer is refused or ICE fails. After `HLS_WAIT_MS` of HLS with no frame it
  moves on (below). The wait covers a cold edge muxer, which
  answers its first playlist only after a whole segment: up to two key-frame intervals of the
  camera (#9674; the measurements are at `HLS_WAIT_MS`). A fatal HLS error before the first frame is retried
  after 1 s inside that wait. Close and a change of printer end the WHEP session and destroy
  hls.js. A WHEP answer that comes after the fallback is ended at once.
  A video frame is a frame the browser shows (`requestVideoFrameCallback`) or a play time that
  moves (`timeupdate`, a seek's jump aside), not `loadeddata` alone (#10736). A frame wait that
  ends while the tab is hidden waits again, as a hidden tab may show no frames.
  After `HLS_WAIT_MS` of HLS with no frame, or when the browser cannot play HLS, it plays MJPEG
  in an `<img>` (#10736). After `MJPEG_WAIT_MS` with no MJPEG frame it shows "Camera
  unavailable" with "Try again". A user agent that contains `Tesla/` starts at MJPEG: Tesla's
  browser blocks `<video>` while the car is in Drive, but not `<img>`. The badge names the
  transport that plays: WebRTC, HLS or MJPEG.
- **Full screen and zoom** (#11644). The live player and Bambuddy's camera image show in one frame,
  `frontend/src/components/video/VideoFrame.tsx`. The frame goes full screen, not the `<video>`,
  so the badge, "Camera unavailable" and an MJPEG `<img>` come along, and the stream plays on.
  Where the page may not use the Fullscreen API (inside Bambuddy's frame, Safari on an iPhone)
  the frame covers the window instead (`lib/useFullscreen.ts`), lifted to the top layer as a
  popover. The zoom (`lib/useZoomPan.ts`, 1x to 8x) is a CSS transform of the picture alone. It
  takes the buttons, Ctrl or Cmd with the wheel, a double click or double tap and a pinch; a
  plain wheel and one finger stay the page's until the picture is pressed or zoomed. With the
  focus in the frame, F is full screen, + and - zoom, 0 shows the whole picture and the arrows
  move a zoomed one. A History row's camera is too narrow to zoom in place, so it zooms in full
  screen. Zoom enlarges the pixels that came: MJPEG is `SCADBUDDY_MJPEG_WIDTH` wide.
  A recording (`RecordedPlayer.tsx`) and a timelapse (`video/VideoFile.tsx`: ScadBuddy's own and
  Bambuddy's) have the same frame, with ScadBuddy's own controls under the picture
  (`video/VideoControls.tsx`): play or pause, a line to seek on, the time and the speed, up to 16
  times for a recording. The browser's own are part of the `<video>`, so a zoom would scale them.
  Space plays or pauses, and Left and Right seek while the whole picture shows.
  The videos added to a print, an order or another record show in it too, with a sound button once
  the browser knows the file has sound. The gallery's lightbox and the shop's pages keep the
  browser's player.
- **The mini player** (#11644, `video/MiniPlayer.tsx`). "Mini player" on a camera, a recording or a
  timelapse floats it over every page. What plays a video lives outside React: an engine
  (`video/engine.ts`; `prints/liveEngine.ts`, `prints/recordedEngine.ts`) owns its `<video>` or
  `<img>` and its stream, and a view only shows it. So the mini player takes over the page's
  elements with the stream they have: no second WHEP session, no new HLS session, and a recording
  keeps its place and speed. `video/EnginePlayer.tsx` is the page's side: it ends its engine when
  the page goes, unless it floats, and shows "Playing in the mini player" with "Bring it back"
  while it does. `video/floating.ts` holds the one floating video, since a live camera costs a
  stream as long as it plays; a second one ends the first. Closing the mini player gives the video
  back to its page if that is open, and else ends the stream. A camera that floats is not stopped
  when its History row leaves the screen or its task block hides. `AppShell` mounts the mini
  player in `<main>` beside the page, so it keeps clear of the sidebar and the open assistant;
  its corner and width are kept in `localStorage` (`video/miniPlace.ts`). A reload ends it.
  "Keep on top" opens the browser's own picture in picture over the same `<video>`
  (`video/useOnTop.ts`), which stays over other tabs and apps. It shows only where the browser
  has one and the video has a picture: not for an MJPEG `<img>`, nor in Firefox. The browser
  shows the whole picture there, not the zoom.
- **A recording left paused** (#11644). Its segments' signed URLs run out after some hours. A
  player that has played and then fails reads its playlist again and goes on from its place, once
  in `REREAD_AFTER_MS` (`recordedEngine.ts`).
- **MJPEG** (#10736). `GET /api/v1/camera/live/{printer_id}/mjpeg` is Go core's
  (`tools/go/core/internal/cameralive`, area `camera-live-mjpeg`), on the API's origin with the
  same session cookie as the HLS route. Core checks that the printer is recorded with the rule
  of `CameraStore._sources` (a yes kept for 10 s, as `RECORDED_KEPT_S`), picks the edge pod by
  the same `edge_order`, tries the next pod only when one does not connect, and sends the edge
  read user and no browser header. It passes on only a `multipart/x-mixed-replace` answer with
  a boundary. Problem types: `camera-edge-unset` (503: `SCADBUDDY_CAMERA_EDGE_MJPEG_URL`, the
  read user or its password is unset), `camera-not-recorded` (404), `camera-edge-unreachable`
  and `camera-edge-refused` (502), `camera-live-busy` (429 or 503, `Retry-After: 5`) and
  `camera-live-no-frame` (504). A stream with no byte for `IdleTimeout` ends.
  On each edge pod the MJPEG server (`tools/go/camera-mjpeg`) runs one ffmpeg per printer,
  shared by all its viewers. It starts with the first viewer and stops `Linger` after the last
  one leaves, and on shutdown, by its own process only. ffmpeg reads the printer's edge path
  over RTSP on localhost and writes JPEG frames at `SCADBUDDY_MJPEG_FPS` (4 by default, 1 to
  5), scaled to `SCADBUDDY_MJPEG_WIDTH` (640 px by default, 160 to 1280), with one thread.
  The bounds: `SCADBUDDY_MJPEG_VIEWERS_PER_PRINTER` (429 past it) and
  `SCADBUDDY_MJPEG_PRINTERS` (503 past it; a transcoder that is stopping counts until its
  process has exited, and a viewer that arrives then gets a new one); a first frame, made after the viewer came, within
  `Defaults.FirstFrame` (else 504, so a stalled feed shows no old frame); a transcoder with no frame for `Defaults.Stall` is started again, with a backoff, and
  given up after `Defaults.Restarts` failures in a row (502); a viewer with no new frame for
  `Defaults.Idle` ends, and every stream ends at `Defaults.Lifetime`. All are in
  `tools/go/camera-mjpeg/config.go`. The player asks again after an `<img>` error (each second
  before a first frame, within its wait) and every `MJPEG_RENEW_MS`, as an `<img>` reports no
  stalled or ended multipart stream. Each renewal waits `MJPEG_WAIT_MS` for its first frame
  again, so a renewal the route keeps refusing ends as `failed`.
- **An HLS session** (MediaMTX v1.21.4, measured 2026-11-25, edge e2e and curl). A request for
  `index.m3u8` with no query gets a 302 to `index.m3u8?cookieCheck=1` and a cookie. The proxy
  forwards no cookie, so the next answer names the session in the query key `session`
  (`video1_stream.m3u8?session=<uuid>`, each segment and part too). A request without the
  session gets 401 "session not found". Once made, the session id works without credentials at
  MediaMTX, so it acts as a bearer key. The browser gets it in the playlists, through the
  proxy, and sends it back in the query. The edge admits a request that names it without the
  read password, so only the NetworkPolicy (the API's pods only on 8888) keeps it from being
  used outside the proxy.
- **The session's address.** MediaMTX also binds an HLS session to the client's IP
  (`internal/servers/hls/server.go` `findNonCDNSession`). Prod runs three API pods, and one
  browser's requests reach the edge from each of them. A session made through one pod got 401
  "session not found" through another, so the player kept starting over (measured 2026-11-26
  on prod, with `httpx` from two API pods). So the proxy sends the viewer's address in
  `X-Forwarded-For` (`core/proxies.py` `client_address`: a trusted proxy's last value, else
  the peer; none when it is not an IP), and the edge believes it from private and loopback
  addresses (`hlsTrustedProxies`). WHEP sessions are not bound to an address.
- **Lifetime of a pull** (same date and method). With `hlsMuxerCloseAfter: 10s` the muxer is
  gone 10 s after the last HLS request, the session stays a reader until about 40 s, and the
  relay lost the edge's reader 48.5 s after the last request (69.2 s with the default 60 s).
  So a viewer who leaves the printer's page costs the relay about 50 s of one RTSP client.
- **Metrics.** `scadbuddy_camera_viewers{printer}` counts MediaMTX readers of the printer's
  edge path: one per WebRTC session, one for the whole HLS muxer, one for the printer's MJPEG
  transcoder. It is not a count of people.
  Each edge pod reports its own readers (a `pod` label per series), so a printer's total is
  the sum over the pods. The "Live viewers" panel in the "Cameras" row shows it.
- **Measured on prod** (2026-12-14 UTC, #8210). Method: the Playwright browser on the dev
  host (on the LAN) opened the H2C's printer page, with an init script that logged each
  `RTCPeerConnection`'s states and the `<video>` element's `playing` events, and
  `page.on('response')` for the camera routes; the API pods' `uvicorn.access` logs and the
  edge's MediaMTX logs for the same times.
  - **WebRTC media reaches the browser over UDP 8189.** The edge's answer offered host
    candidates on 127.0.0.1, the pod's IP and 192.168.10.10, the address of that pod's
    LoadBalancer Service (eh-homelab/clusters
    `applications/scadbuddy-camera/camera-edge.yaml`), each on UDP 8189. The selected pair
    was the browser's UDP host candidate to 192.168.10.10:8189: round trip 4 ms, 1680×1080
    at 30 fps, no packet lost. The WHEP `POST` took 0.65 s, 3.5 s and 6.0 s in three timed
    tries. With 0.65 s, ICE connected 0.8 s after the `POST` started and the video played
    after 1.3 s. The 6.0 s answer came after `WEBRTC_WAIT_MS`, so the player went to LL-HLS.
  - **A live session ends when the relay's pull is cut.** WebRTC played from 09:37:46 to
    09:39:28 UTC and stopped when the leading relay lost its lease (09:39:25, #10482). The
    edge had already ended the WHEP session (the player's `DELETE` got 404), and the player
    went on with LL-HLS.
  - **An HLS session works across the API pods** (#8024). Session `5d12c110` played from
    09:39:41 to 09:43:49 UTC. Its requests went through all three API pods (418, 139 and
    364 answers of 200), and none got 401. It ended with 404
    `camera-live-session-ended` 4 s after the edge's muxer stopped with
    `unable to extract DTS: too many reordered frames` (#10492).

### MediaMTX facts (v1.21.4)

The release is pinned by version and sha256 in the Dockerfile's `mediamtx` stage. The
facts the code relies on, with how each was measured, are in the spec
[§2](../superpowers/specs/2026-11-23-printer-camera-recording-design.md#2-measured-and-known-facts).
The official image `bluenviron/mediamtx:1.21.4` has one layer and the entrypoint
`/mediamtx`, and has no `sh` and no `curl` (measured 2026-11-24 with `docker image inspect`
and `docker run --entrypoint sh`/`curl`, which both fail with "executable file not found").
The hooks need `curl`, so the camera images take the release binary on
`python:3.12-slim-bookworm` with `curl` from apt.

## Print recordings

A print recording is one job as the printer's LAN report shows it, whoever started it:
ScadBuddy, the Bambuddy queue, Bambu Studio or the printer's screen (spec
[§6.4](../superpowers/specs/2026-11-23-printer-camera-recording-design.md#64-prints-and-their-hls-playlists)).
Its video is the camera footage of its time range; no bytes are copied.

- **Start and end.** The API's report write (`printers/reports.py` `advance_in`, the CRUD
  route `PUT …/crud/print/reports/{printer_id}` that the printer watch calls) runs
  `camera/recordings.py` `advance_on` in its transaction, after `advance_print` has decided
  which job runs. A report that starts a job (`PREPARE`, `RUNNING`) opens a recording at the
  report's time. A report that ends it (`FINISH`, `FAILED`, `IDLE`, or another job's name)
  closes it with that state as `end_state` (`REPLACED` for another job). A pause does not end
  it. The report write holds the printer's report lock, and the route's ledger answers a
  report sent again, so a watcher restart, a handover or an owed resend makes no second
  recording. A report that shows a job running while the printer has no open recording (the
  start was written by an older build while the API rolled out) opens one at that report's
  time. A failed step is logged ("a print recording could not be written") and never fails
  the report.
- **Layers.** While a recording is open, each new `layer_num` is a row of
  `print_recording_layers` with the time of the first report that showed it (for the
  timelapse, see "Timelapses").
- **Links.** At the end, `link_on` stores what the recording was (`print_recording_links`):
  each ScadBuddy run with a LAN start of the same `subtask_name` on the printer, from 15
  minutes before the recording's start to its end; each order attempt of such a run
  (`order_item_fulfilments.print_run_id`); and each Bambuddy archive `lan_print_archives`
  records for the run and job.
- **The event.** The end publishes `print.recording.ended` (`core/events.py`
  `PrintRecordingEnded`: the ids, `end_state`, and the first run, order attempt and archive
  linked) in the same transaction, on the topics `print-recordings`,
  `print-recording:<id>`, `printers` and `printer:<id>`.
  The start publishes `print.recording.started` (the ids) the same way.
- **Trigger kinds.** `print.recording.started`, `print.recording.ended` and
  `print.video.produced` are flow trigger kinds (`camera/event_kinds.py`), subject `printer`;
  a flow reads the event with `bus_event()`.
- **The built-in flow `print-video`** (#10489, spec §6.4a, `camera/builtin_flows.py`). At
  each API start, while the setting `camera_builtin_flows` is on (the default;
  `SCADBUDDY_CAMERA_BUILTIN_FLOWS`), the printers component registers it as the order flow
  is registered (`flows/builtin.py` `ensure_builtin`), with an event trigger on
  `print.recording.ended` that it makes once: the first start that finds a version the build wrote and no `builtin_flow_triggers` row for the flow makes it (`TriggerStore.make_builtin`). A new build's
  version moves only the triggers the build made; a person's edit of the flow stops that.
  A trigger whose standing grant a person approved keeps it through the move
  (`camera/builtin_flows.py` `_move_own`, over `flows/builtin.py` `move_keeping_grant`), and
  stays on its version with a notice when the new version calls what the grant does not admit,
  or when a person pinned it to a version of their own. In the first case, approving a grant
  that admits the new calls moves it then (`move_camera_after_approval`); a pinned one stays,
  whatever its grant.
  A run waits for the tail (`camera_print_tail_seconds`) plus 30 s for the last segments'
  index, then calls the agent tool `print_video_produce` (core's
  `POST …/{id}/video`), which freezes the video and publishes `print.video.produced`. A
  call that fails with no refusal (`flows/builtin.py` `REFUSAL_SOURCE`, the order flow's
  check too; an agent replica stops at each deploy) is asked again
  (`ASK_AGAIN_S`, #11657), here and in `print-timelapse`: every tool they call is safe to
  repeat. No
  step is outward, and a second produce changes nothing. A fire runs as the browser actor.
- **An entity.** `print_recording:<id>` is an entity kind (`entities/registry.py`), so files
  and links can hang off a recording.
- **The backfill** (`migrations/20261214T0901Z_print_recordings_backfill.sql`) made the
  recordings of the prints before this, from ScadBuddy's LAN starts, the rack's settled
  prints and the watcher's records of jobs started elsewhere, for printers with footage
  (`source` `backfill`). An end no record held is the printer's next print's start, at most
  24 hours later (`end_state` `UNKNOWN`). A print that none of those tables recorded (a
  Bambuddy-queue print on a printer with no rack, a print with no settle) has no backfilled
  recording.
- **Reads** (Go, area `print-recordings`, `tools/go/core/internal/printrecordings`):
  `GET /api/v1/prints/recordings?printer_id=&link=&limit=&cursor=` (newest first; `link` is
  `<kind>:<ref>`, a print run, an order attempt or a Bambuddy archive) and
  `GET /api/v1/prints/recordings/{id}`. A deleted recording is not served.
- **Footage in use** (the rule "Footage retention" keeps to). A segment is in use
  when a kept recording (`deleted_at` null) covers it: once its video is produced,
  `[video_from, video_to]`; before, `[started_at - lead, coalesce(ended_at, infinity) +
  tail]`, with the lead and tail of the settings below.

## Print conditions

A print's conditions (#9261) are the printer's heaters at its start and end and each AMS
unit's humidity and temperature around it, kept per recording in
`print_recording_conditions` (`20261221T2048Z_print_recording_conditions.sql`). A recording
is kept, while the print runs that `print_runs` names are pruned, so the conditions hang off
the recording.

- **Heaters.** The report that opens a recording writes its `start_heaters`, and the report
  that ends it writes its `end_heaters` (`camera/recordings.py` `heaters_of`, in
  `advance_on`'s transaction): the bed and the chamber as the report shows them,
  `{"temp", "target"}` in °C, the target null while a heater is off. A heater the report
  does not show is left out. A replaced job ends with the heaters of the report that
  replaced it. A recording made before this has a row with no heaters.
- **Drying.** Each report write keeps, per AMS unit, the last time the report gave minutes of
  drying left (`ams_unit_drying`, `20261222T0033Z_ams_unit_drying.sql`; `camera/recordings.py`
  `note_drying_on`, at most once a minute per unit, so the time is within a minute). The
  report that opens a recording writes `start_drying` (`start_drying_on`): for each unit of
  that report, by its AMS id, the minutes of drying left (null when it does not dry) and that
  last drying time; a unit that does not dry and never dried is left out. A printer merge keeps
  the later time of a unit both printers have (`printers/store.py` `_repoint_ams_drying`).
- **AMS readings.** Once a recording has ended, core's pass (`printrecordings`
  `RunConditions`, a goroutine of core's start, every 30 s, rows taken
  `FOR UPDATE SKIP LOCKED`) keeps the readings of the printer's AMS sensors
  (`filament_location_sensors` of source `ams`, archived ones too) from the lead before the start to
  the end, grouped by unit, in `ams`. The lead is the setting
  `print_conditions_lead_seconds` (24 hours by default, 7 days at most). For each humidity
  and temperature: the value at the start (the newest reading at or before it), the minimum
  and maximum over the print, the mean weighted by how long each value held, and the points,
  at most `MaxPoints` of them (more are averaged over spans of time). Every AMS unit of the
  printer is listed; which units fed the print is not worked out. A unit is named by the
  place of its newest reading. A recording whose keep fails is logged and passed over: a pass
  reads on past the failures, a page at a time, until it has kept a batch or none is left, so
  the recordings after them are still kept, however many fail. Each is tried again at each pass. A printer merge joins
  two rows that are the same printer: it moves the gone row's recordings
  (`printers/store.py` `_repoint_recordings`) and its AMS sensors (`filament/sensors.py`
  `repoint_printer_sensors`) to the kept row. So a moved recording whose readings were not
  kept yet is read against both rows' sensors, and a unit that both rows reported is one
  series of both.
- **Read.** `GET /api/v1/prints/recordings/{id}/conditions` (Go, area `print-recordings`):
  the heaters, `start_drying`, `ams` (null until the pass kept it) and `ams_pending`; 404
  `recording_not_found` for a deleted recording.
- **The page.** The print page's "Conditions" section (`components/recordings/PrintConditions.tsx`)
  shows the heaters at the start and end and each unit's range, mean and value at the
  start, and whether it dried at the start or how long before it last dried ("Dried 5 h
  before the start"), with its readings over time folded under "Readings over time". When Settings ›
  Administration names a Grafana (`grafana_url`), the fold also links to the unit's panels
  on the Filament dashboard over the kept time (`lib/grafanaLink.ts` `grafanaAmsUrl`: the
  dashboard's `printer` and `ams` variables take the printer's and the unit's names).
- **Grafana.** Core reports each live AMS unit's newest humidity and temperature as the
  gauges `scadbuddy.ams.humidity` and `scadbuddy.ams.temperature`
  (`internal/printrecordings` `ObserveAMS`, read from `filament_location_sensors` at each
  collection; a sensor with no reading in 20 minutes is left out). Prometheus stores them as
  `scadbuddy_ams_humidity_percent` and `scadbuddy_ams_temperature_celsius`, which the
  Filament dashboard's "AMS humidity" and "AMS temperature" panels chart
  (`deploy/grafana/scadbuddy-filament.json`).

## Playback and rewind

- **The playlists** (Go, `internal/printrecordings` `Playlist`). Each is an HLS media
  playlist built from `camera_segments`: version 7, one `EXT-X-MAP` with a `BYTERANGE` over
  the init section at the start of each object (`init_bytes` long) and each segment as the
  rest of its object, again after each break. A break is a segment marked `discontinuity`
  or a gap over 500 ms; each gets `EXT-X-DISCONTINUITY`, `EXT-X-PROGRAM-DATE-TIME` and a new
  `EXT-X-MAP`. A segment whose init section differs from the one mapped gets a new `EXT-X-MAP`
  only. A range that may still grow is `EVENT` with no `ENDLIST`; a
  closed one is `VOD` with `ENDLIST`.
  - `GET /api/v1/prints/recordings/{id}/index.m3u8`: the recording's video, its frozen
    bounds once produced, else `[started_at - lead, ended_at + tail]` (at most 72 hours).
    It stays `EVENT` while the print runs and until its tail has passed.
  - `GET /api/v1/prints/footage/{printer_id}/index.m3u8?from=&to=`: the rewind, any range
    of a printer's footage of at most 6 hours; with no `to`, or one in the future, it runs
    on to now as `EVENT`, and once now is more than 6 hours after `from` it is `VOD` up to
    `from` + 6 hours.
  - `GET /api/v1/prints/footage/{printer_id}?from=&to=`: the spans with footage (no gap
    over 500 ms) in a range of at most 7 days, the last 24 hours by default, for the track
    under the camera.
- **Signed URLs.** The segment URLs are presigned GETs on the camera bucket; the API sends
  no video bytes. The bucket keys stay in the recorder pods (spec D10): each recorder is
  also a Temporal worker on the queue `camera` (`SCADBUDDY_TEMPORAL_TASK_QUEUE_CAMERA`) and
  serves the activity `camera_presign` (`camera/activities.py`, signing in
  `camera/presign.py`: SigV4 query signing, path-style). It signs only segment keys under its
  own `camera_s3_prefix` (`uploads.object_key`'s shape), for at most 6 hours. Core starts it
  as a standalone activity in batches and keeps each URL for its reuse window
  (`internal/printrecordings` `CameraSigner`: URLs live 6 hours and are reused for 2). With
  no Temporal or no presign key, the playlists answer 503 `footage_not_configured`; a failed
  signing answers 503 `footage_unsigned`.
- **Only core may ask, and only core may read the answer.** Every Temporal client of the
  namespace can start an activity on the queue `camera`, poll it, or read a closed
  activity's input and result. The render worker is one, and it runs template Python. So
  the request and the answer are sealed with AES-256-GCM under a key that only core and the
  recorders hold, `SCADBUDDY_CAMERA_PRESIGN_KEY` (`camera/presign_seal.py`, Go's copy
  `internal/printrecordings/seal.go`, both held to
  `backend/tests/fixtures/camera-presign-seal-vectors.json`). A request that does not open
  under the key is refused, and so is one issued more than 5 minutes from the recorder's
  clock. The answer is bound to the request's nonce, so a poller without the key cannot hand
  core URLs of its own. A recorder with no key does not serve the queue; core with no key
  answers the playlists 503. The browser
  fetches the segments from the bucket by range, so the bucket needs a CORS rule that allows
  `GET` with `Range` from ScadBuddy's origin. The page's CSP must allow the bucket too:
  `SCADBUDDY_CAMERA_FOOTAGE_URL` names the bucket's folder (such as
  `https://atl1.digitaloceanspaces.com/eh-scadbuddy-camera/`), which `api/static.py`
  `page_csp` adds to `connect-src` and `media-src` with its path (#10609). Unset, the browser
  refuses every segment.
- **Produce and delete.** `POST /api/v1/prints/recordings/{id}/video` (body `{}` or
  `{from, to}`) freezes the video's bounds (`frozen_at`, `video_from`, `video_to`) and
  publishes `print.video.produced` (the ids, the bounds, the segment count, the duration and
  the gaps), on the same topics as `print.recording.ended`. It answers 409 `recording_open`
  while the print runs, and 422 for bounds that start more than an hour before the print or
  end more than an hour after it (`MaxVideoEdge`); the same bounds again change nothing and
  publish nothing.
  `DELETE /api/v1/prints/recordings/{id}` sets `deleted_at` (204, again 204); its footage is
  then kept only as unused footage is.
- **Download as one MP4** (#10490). `POST /api/v1/prints/recordings/{id}/video.mp4` (Go,
  `internal/printrecordings/export.go`) names the video's segments (its frozen bounds, else
  its default range) and starts the recorders' activity `camera_export`
  (`camera/activities.py`, `camera/export.py`) on the queue `camera`, sealed as
  `camera_presign` is, with its own associated data (`presign_seal.py` `EXPORT`). The
  recorder copies the segments into one fragmented MP4 with ffmpeg (`-c copy`, never encoded
  again), reading each over a presigned GET and writing ffmpeg's output into a multipart
  upload, so no copy lands on its disk. The file is
  `<prefix>/camera-exports/<recording id>/<export id>.mp4`, where the export id is the
  SHA-256 of the segment keys: a second download of the same video within a day signs the file that
  exists (an older one is built again), and each build first deletes the exports older than a day plus the longest URL life (`export.py` `EXPORT_KEEP` plus `URL_LIFE`, 6 hours). The answer is a
  presigned GET for 1 hour with `Content-Disposition: attachment`. All asks for one file join
  one activity (its id is `camera-export-` followed by the export id's first 40 characters); a request that joined another request's run
  cannot open that run's sealed answer, so it starts the activity again, which finds the file.
  The route waits 20 s, then answers 202 `{status: building}` while the file is made; it
  answers 409 `recording_open` while the video may still grow, 404 `no_footage`, 422
  `video_too_long` past 20000 segments (about 27 hours), and 503 `export_failed` when the
  recorders fail. ffmpeg runs in the `camera-recorder` image only: the recorders already
  hold the bucket's keys and serve the queue, so no other image gets them.
- **Settings** (Settings › Printing): `camera_print_lead_seconds` (30) and
  `camera_print_tail_seconds` (60), from 0 to 3600, live. Core reads them at each request.
- **The UI.** The printer's card shows its camera behind a Show camera button, a remembered
  choice (`components/printers/cameraShown.ts`, #10975). The camera
  (`components/printers/PrinterCamera.tsx` `CameraLive`) has one line of tools under it: the
  feed states and Reconnect (with the Printers page's Advanced switch; without it, only while
  a feed is not receiving), Rewind and Recordings. Rewind opens the track (`CameraRewind.tsx`):
  the footage of the last hour, 6 hours or day with the prints on it; a pick or "Back 1 min /
  5 min / 30 min" plays the footage from there in `components/prints/RecordedPlayer.tsx`
  (hls.js, the frame's wall time in its corner), and "Back to live", or closing the track,
  returns to the live view. Recordings opens `/recordings?printer=<id>`
  (`pages/RecordingsPage.tsx`, `components/recordings/RecordingList.tsx`: every printer's
  recordings, or one printer's), which History links too; each opens its page, `/recordings/<id>`
  (`pages/RecordingPage.tsx`: the video, its facts and links, "Keep this video" (the
  produce), "Download video" (the MP4: the window opens at the click, and the page asks
  again while the answer is 202) and Delete). A print's History page shows "Camera video" when a recording is
  linked to its archive. Mocks `frontend/src/mocks/features/printRecordings.ts`.

## Timelapses

A print recording's timelapse (#7331, spec
[§6.5](../superpowers/specs/2026-11-23-printer-camera-recording-design.md#65-timelapses))
is one frame for each layer change, taken from the camera footage where the toolhead parks,
as an H.264 MP4. Bambuddy and the printer's own timelapse take no part in it.

- **Start.** `POST /api/v1/prints/recordings/{id}/timelapse` (Go,
  `internal/printrecordings/timelapse.go`; body `{}` or `{"again": true}`) sets
  `timelapse_status` `pending` with a new `timelapse_run_id` and starts core's workflow
  `PrintTimelapse` (`print-timelapse-<recording>-<run>`, on core's library-run queue). It
  answers 202 with the recording, or 200 when the timelapse is made and `again` is not
  set. A second ask while a run is pending or running joins it. It answers 409
  `recording_open` while the print runs, 422 `no_layers` for a print with no layer change,
  503 `timelapse_not_configured` when core has no Temporal or presign key, and 503
  `timelapse_not_started` when the start failed (the status is then `failed`).
- **The built-in flow `print-timelapse`** (`camera/builtin_flows.py`, spec §6.4a) runs on
  `print.video.produced` and calls the agent tool `print_timelapse_make`, which is that
  route. It is registered as `print-video` is, while `camera_builtin_flows` is on.
- **How many at once** (#11607). A timelapse encodes video; a
  print's MP4 is copied. `camera_timelapses_at_once` (Settings › Printing, 3 by default, 1 to
  16) bounds how many run at once over all the recorders. The plan step takes the turn under
  one advisory lock: with that many `running`, it refuses `no_turn`, the timelapse stays
  `pending`, and Temporal asks again every 15 seconds, for up to 7 days. The wait is not in
  the make's time. A `running` row whose workflow is over (terminated by hand) holds no
  turn. Each recorder also makes one at a time (`camera/activities.py`
  `TIMELAPSES_AT_ONCE`), so a number above the count of recorders adds nothing. It takes them
  from a queue of their own, `<camera queue>-timelapse` (`recorder.py` `timelapse_worker`),
  and only while it makes none, so a free recorder takes the next one (#11758).
- **The steps.** `print_timelapse_plan` moves the run from `pending` to `running` (only a
  kept recording's, only that run's; else `not_pending`), once it has a turn. `print_timelapse_make` builds the
  plan from the database (the video's segments, the layer changes, the frame rate), checks
  it, and starts the recorders' activity `camera_timelapse` (`camera/activities.py`, sealed
  as `camera_export` is, `presign_seal.py` `TIMELAPSE`). The recorder makes the file and
  answers a presigned GET of it. `camera_timelapse` has one attempt, since a retry would repeat
  a sealed request past its skew; the make tries again with a fresh one, also when no recorder
  started the request within `timelapse.go` `timelapseStartWait`. A stop of core or of
  a recorder does not fail a timelapse: the make is tried again until the end of its time
  (`timelapse.go` `makeWait`). It fails when a recorder says `recorderTries` times, with
  `refusalPause` between them, that it cannot make the file (#11627, #11656), and when
  `brokenTries` tries broke: an error of the bucket in the recorder, or in core's read or keep
  of the file (#11688). The recorder signs each segment's URL when it reads it and tries a failed
  read again (`timelapse.py` `READ_RETRY_S`,
  about 10 minutes when each read stalls), since a print of hundreds of layers takes hours
  and thousands of reads. The recorder keeps what it has done in the camera bucket, beside the
  file it makes (`activities.py` `_KeptProgress`, `timelapse.py` `CHUNK_LAYERS` layer changes at
  a time), so the next try goes on from there on any recorder (#11870); it deletes that when the
  file is made. It heartbeats from its start, and stops after `STALL_S` with no progress. Core reads the file, checks its SHA-256, keeps it as the
  blob `attachment-<sha256>` and records it on the recording's row (`timelapse_sha256`,
  `timelapse_bytes`, `timelapse_frames`, `timelapse_parked`, `timelapse_filename`).
  `print_timelapse_attach` (Python, `camera/timelapse_attach.py`) makes it the recording's
  one attachment of role `timelapse` and copies it onto each linked order attempt that holds
  no copy of a Bambuddy archive's timelapse.
  `print_timelapse_done` sets `done` and publishes `print.timelapse.produced` (`core/events.py`
  `PrintTimelapseProduced`) in the same transaction, on the recording's topics. A failed run
  sets `failed`.
- **Activity inputs are untrusted.** Any Temporal client of the namespace can start an
  activity, so every step takes only the recording's id and the run's id and reads the rest
  from rows core wrote; a step for another run, or for a recording that is deleted or not
  running, writes nothing ([trust boundaries](../security/trust-boundaries.md), "Activity
  inputs are untrusted"). The run's id binds a step to its run. It is no secret from a
  client that can read the workflow's history.
- **The frame** (`camera/timelapse.py` `choose`). For each layer change the recorder samples
  the window after it, up to `PARK_WINDOW_MS` and cut at the next change, at 10 fps as small
  grey frames. It keeps the stillest frames of each window, finds the park's look (the
  still frame nearest the other windows' still frames) and takes the window's still frame
  nearest that look, when it is clearly nearer than the window's usual frames. Else (no
  park: a print with `timelapse` off, a pause) it takes the frame nearest the change. On the
  H2C the park came 11.0 to 13.4 s after the report's layer change (spec §2 "Timelapse
  parking", measured 2026-12-14). Each picked frame is read again at full size and piped
  into one libx264 encode at `camera_timelapse_fps` (Settings › Printing, 30 by default, 1
  to 120), whose fragmented MP4 streams into a multipart upload: nothing lands on the
  recorder's disk. Each ffmpeg runs on one thread, so the encode stays near 200 MB
  (measured 2026-12-14 on 60 frames of the H2C; the controller's limit is 512 MiB).
- **Order attempts.** An attempt whose print recording has a timelapse made, pending or
  running takes the recording's and pulls no timelapse from its Bambuddy archives
  (`orders/archives.py` `_skipped`, `orders/store.py` `RECORDING_TIMELAPSE`). So does one
  whose recording is open or ended less than an hour ago with no run yet, the time the
  built-in flows take to start one. A recording that stays open longer than
  `OPEN_RECORDING_MAX` (a recorder that never closed it) no longer counts. An attempt with
  no recording, or whose recording's timelapse failed, had no run an hour after the end,
  stayed open past that bound, or was deleted with the recording, keeps the archive's; the
  media sweep reads it again after that. An attempt that holds the archive's timelapse gets
  no copy of the recording's, which a recording closed after that bound can still make
  (#10656). An attempt that holds a copy of the recording's timelapse pulls none from its
  archives, also after the recording is deleted or past those bounds (#10671,
  `orders/store.py` `recording_copy`).
- **The UI.** The recording's page and a print's History page ("Camera video") show the
  timelapse in a player under the video (`components/recordings/RecordingTimelapse.tsx`),
  with "Download timelapse", "Make the timelapse" (an ended print with layer changes and no
  timelapse) and "Make the timelapse again". While a run is pending or running the page reads
  the recording again on its topic and every few seconds. The History page also has
  "Download video".
- **Agent.** `print_timelapse_make` (write; `again`) and `get_print_recording` (read),
  `agent/src/tools/printRecordings.ts`.
## Camera stills

A printer's camera still (#9925, spec 2026-12-05 G3, G4) is one JPEG of ScadBuddy's own
footage. A flow task's `camera` block shows it, and the task's push shows it as its image
([Flows](flows.md#questions-to-a-person)). Bambuddy takes no part in it.

- **Make.** Core's activity `camera_still_keep` (`internal/printrecordings/still.go`, on core's
  library-run queue, one at a time per printer, id `camera-still-keep-<printer>`) takes only
  the printer's id. It reads the printer's newest segment from `camera_segments`, which must
  have ended in the last 2 minutes (else the refusal `no_footage`). It starts the recorders'
  activity `camera_still` (`camera/activities.py`, `camera/still.py`, sealed as
  `camera_export` is, `presign_seal.py` `STILL`). The recorder runs ffmpeg once on the
  segment's presigned GET and takes its first frame as a JPEG of at most 4 MiB: a segment
  starts at a key frame, so ffmpeg decodes one frame only. It keeps the JPEG under
  `<prefix>/camera-stills/<still id>.jpg` in the camera bucket for a day, once per still id
  (core's SHA-256 of the segment's key), and answers a presigned GET with its SHA-256 and
  size. Core reads it, checks both, keeps it as the blob `camera_still-<sha256>`
  (`blobstore.Put`) and records a `camera_stills` row. A segment's still is made once (the
  row's `segment_key`). Each new still removes the printer's rows older than a day, all but its
  newest.
- **When.** When a task opens with a `camera` block (`task.changed`, state `open`), core's
  watch of the event stream (`still.go` `WatchTaskStills`) starts `camera_still_keep` for each
  printer the blocks name. Every core replica watches; each start joins the printer's
  running activity. An event core did not hear (the process was away) asks for no still there;
  the push's read asks instead (below, #10852).
- **Routes** (Go, area `print-recordings`): `GET /api/v1/printers/{printer_id}/camera/still`
  is the newest still, `{name, mediaType, taken_at}`, or 404 `no_still`.
  `POST` on the same path starts or joins `camera_still_keep` and waits up to 25 s: 200 with
  the still, 202 `{status: making}` while the recorders make it, 409 `no_footage`, 503
  `still_not_configured` (core has no Temporal or presign key) or `still_failed`.
  `GET /api/v1/printers/{printer_id}/camera/stills/{name}` is the JPEG, for an `<img>` (a
  scriptless route), only for a name of that printer's rows.
  `GET /api/v1/tasks/{task_id}/camera-still` (#10852) is the still the task's push carries (the
  rule under **Push**), `{printer_id, name, mediaType, taken_at, url}`, or 404 `no_still`.
- **Signed URL** (#10852, `tools/go/core/internal/stillurl`, Python's copy
  `backend/scadbuddy/camera/still_url.py`, both held to
  `backend/tests/fixtures/still-url-vectors.json`).
  `GET /api/v1/printers/{printer_id}/camera/stills/{name}/signed?expires=&signature=` is the
  same JPEG with no session: the route's class is `public`, and the URL is its credential. The
  signature is the hex HMAC-SHA256 of the printer, the still's name and the expiry, under a key
  HKDF derives from the KEK (`scadbuddy:camera:still-url:v1`), so making one takes the KEK
  (`SCADBUDDY_SECRET_KEY_FILE`), and the KEK before a rotation still checks. It names one still of one printer and lives
  20 minutes (`stillurl.Life`): a push service holds a push 15 minutes (the agent's
  `PUSH_TTL_S`) and the phone loads the image when it shows the notice, with 5 minutes more
  for the send and the replicas' clocks. A URL whose expiry lies further ahead is refused. The
  signature is checked before any read: a bad, expired or other still's URL is 403
  `still_link_refused` and says nothing of the still; no KEK is 503 `not_configured`. Nobody
  has checked whether a browser sends its cookies with a notification image's fetch, so the
  notice does not depend on it. A leaked URL (an access log keeps the query) shows that one
  still until it expires.
- **Push.** `GET …/push/waiting` (core's area `notify`, `internal/notify/waiting.go`, and
  Python's copy `api/crud_agent_notify.py` `push_waiting`) gives an
  open notify task with a `camera` block the still of its first camera's printer, made at most
  2 minutes before the task opened, as `still {printer_id, name, mediaType, url}`, `url` its
  signed URL (none without a KEK). It leaves the task out for up to a minute while that printer
  has no such still and has footage from the last 2 minutes. A task left out takes no place in
  the read's limit, so it never pushes a listed task off the page. Core's copy also starts or
  joins that printer's `camera_still_keep` at each read that leaves a task out (`askStills`,
  after the read has answered), so a task whose open event core missed still gets its still
  before its push; Python's copy asks for none. The agent pushes the URL as `still_url` (`notify/dispatcher.ts` `pushPayload`), and
  the push worker (`frontend/public/push-sw.js` `stillOf`) shows it as the notice's image, a
  URL on its own origin and the signed route only; with none it shows the session route's.
- **Open tab.** While a tab is hidden, its notice for a task with a `camera` block
  (`lib/needsYou.ts` `useTaskStills`, `agent/attentionNotifications.ts`) shows the same still by
  its signed URL. The page reads `GET /api/v1/tasks/{task_id}/camera-still` for a task at most 2
  minutes old, again every 5 s while the still is not made, at most 12 times, and stops when the
  tab's notices turn off; a still that comes after the notice replaces it under the same tag,
  with no second alert.
- **The UI.** `CameraBlock.tsx` reads the newest still and its time. Refresh (or "Take a still"
  when there is none) posts the route; on a 202 it reads the still again every 3 s, up to 10
  reads, and on a 409 it says that ScadBuddy is not recording the printer now.

## Footage retention

- **Settings** (Settings, Printing): `camera_footage_retention_seconds` (default 7 days) keeps
  footage that no print uses that long; `camera_print_video_retention_seconds` (default empty)
  keeps a print recording's footage that long after the print ended. Empty keeps all, and an
  empty value beats the deployment's until it is reset. Both are at least a day. The help names
  the cost: about 21.5 GB a day per H2C (spec §2).
- **The sweep** (Go, `tools/go/core/internal/camerafootage`, README "Camera footage retention
  (#7333)"). Core runs it on Temporal Schedules while it serves the area `print-recordings` with
  Temporal and `SCADBUDDY_CAMERA_PRESIGN_KEY`: every hour, the recordings no longer kept
  (deleted, or past the video retention) lose their `timelapse` attachments, and each printer's
  segments that overlap no kept recording's range and that started before the footage retention
  are deleted, oldest first, a batch at a time. The objects go first, then the rows of the keys the
  recorder answered as deleted. A key that is already gone counts as deleted; a crash between
  the two leaves rows that the next pass deletes. A key the bucket does not delete waits for the
  next pass, and the pass goes on to the printer's later segments; a batch the recorder refuses
  for good skips that printer until the next pass. Every day, the orphan pass lists the camera
  folder and deletes each segment object more than a day old that has no row.
- **The deletes** run on the recorders, which hold the camera bucket's keys: the activities
  `camera_delete` and `camera_list` (`backend/scadbuddy/camera/footage.py`) on the queue
  `camera`. Their requests and answers are sealed under a key derived from the presign secret
  with a label of their own, and the activity's name in the associated data
  (`camera/footage_seal.py`, Go `camerafootage/seal.go`), so a Temporal client without the
  secret can neither ask for a delete or a listing nor read an answer. The recorder refuses any
  key outside its camera folder, any key that is not a segment's, and any segment that started
  less than a day ago (`footage.py` `MIN_AGE_S`).
- **Space**: the camera bucket keeps versions, and a deleted object's noncurrent version expires
  after 30 days (eh-homelab/clusters `infra/digitalocean/scadbuddy/buckets.tf`), so the space
  comes back about 30 days after the delete.

## Code

- Processes: `backend/scadbuddy/camera/relay.py`, `recorder.py`, `edge.py`, shared `process.py` (hook
  server, `/healthz`, `/readyz`, `main_with`), `follow.py`, `feed.py`, `mediamtx.py` (control API
  client), `uploads.py` (bucket), `mp4.py` (init section parse), `settings.py`
  (`RelaySettings`, `RecorderSettings`, `EdgeSettings`).
- Print recordings: `backend/scadbuddy/camera/recordings.py`, called by
  `printers/reports.py` `advance_in`; the routes `tools/go/core/internal/printrecordings`
  (`printrecordings.go` the reads, `video.go` the playlists, produce and delete,
  `playlist.go` the builder, `signer.go` the signing, `export.go` the MP4 download,
  `timelapse.go` the timelapse's route and workflow, `still.go` the camera still); the
  activities `backend/scadbuddy/camera/activities.py` (`presign.py`, `export.py`,
  `timelapse.py`, `still.py`), served by
  `recorder.py` `camera_worker`; the trigger kinds `camera/event_kinds.py` and the built-in
  flows `camera/builtin_flows.py`, registered by `printers/component.py`; the timelapse's
  attach step `camera/timelapse_attach.py`; the agent tools `print_video_produce`,
  `print_timelapse_make` and `get_print_recording` (`agent/src/tools/printRecordings.ts`).
- Footage retention: `tools/go/core/internal/camerafootage` (`sweep.go`, `orphans.go`,
  `recorder.go`, `seal.go`, `schedule.go`); the recorders' activities
  `backend/scadbuddy/camera/footage.py` and `footage_seal.py`.
- API side: `backend/scadbuddy/camera/store.py` (`CameraStore`), `models.py`,
  `backend/scadbuddy/api/crud_camera.py`, `api/crud_camera_relay.py`; the callers in
  `auth/exchange.py` `SERVICE_ACCOUNTS` (`scadbuddy-camera`, `scadbuddy-camera-relay`,
  `scadbuddy-camera-edge`); the browser's routes `backend/scadbuddy/api/camera.py` and
  `api/streaming.py` (`ClosingStreamingResponse`).
- MJPEG: `tools/go/camera-mjpeg` (`jpeg.go` the frame split, `hub.go` the transcoders,
  `server.go` the routes, `config.go` the settings and bounds, `cmd/scadbuddy-camera-mjpeg`);
  the browser's route `tools/go/core/internal/cameralive`.
- Frontend: `frontend/src/components/video/VideoFrame.tsx`, `MiniPlayer.tsx`, `frontend/src/components/prints/LivePlayer.tsx`, `liveEngine.ts`, `recordedEngine.ts`, `hlsLoader.ts`, `JobMedia.tsx`,
  `printers/PrinterCamera.tsx` (`CameraLive`, `CameraFeeds`, `CameraStream`), `src/mocks/features/camera.ts`.
- Agent: `agent/src/tools/printers.ts` `update_printer` (`write`: its `camera_recording` is the
  toggle), `agent/src/tools/print.ts` `get_printer_camera_state` (`read`) and
  `reconnect_printer_camera` (`write`: it restarts ScadBuddy's own pull and sends nothing to the
  printer, so it needs no approval). The live routes are `NOT_A_TOOL` entries in
  `agent/src/tools/coverage.ts`; an agent reads a frame with `get_printer_camera`.
- MediaMTX configs: `deploy/camera/mediamtx-relay.yml`, `mediamtx-recorder.yml`,
  `mediamtx-edge.yml`.
- Images: Dockerfile stages `mediamtx`, `camera-deps`, `camera`, `camera-relay`,
  `camera-recorder`, `camera-mjpeg-build`, `camera-edge`; published by `build-image.yml`'s `camera-*` entries, checked by `ci.yml` job
  `camera-image`.

## Data

- Tables: `camera_segments`, `camera_leases`, `camera_feeds`, and the column
  `printers.camera_recording` (`backend/scadbuddy/migrations/20261124T0059Z_camera_recording.sql`);
  `camera_relay_leases`, the relays' one lease row (`20261128T2110Z_camera_relay_lease.sql`,
  #8717).
- `print_recordings`, `print_recording_layers` and `print_recording_links`
  (`20261214T0900Z_print_recordings.sql`, #7329); the timelapse's run and file columns
  (`20261214T1531Z_print_recording_timelapse.sql`, #7331); `camera_stills`, a pointer per
  segment's still and never its bytes (`20261214T2343Z_camera_stills.sql`, #9925).
- `print_recording_conditions`, one row per recording (`20261221T2048Z_print_recording_conditions.sql`,
  #9261; "Print conditions"); its `start_drying` and `ams_unit_drying`, each AMS unit's last
  drying time (`20261222T0033Z_ams_unit_drying.sql`).
- Events: `camera.feed` (a feed state changed, `core/events.py` `CameraFeedEvent`) and
  `camera.reconnect` (the browser's Reconnect, `CameraReconnectEvent`; the relay's follower
  replaces that printer's path, `api/crud_camera.py` `CAMERA_KINDS`). The browser also gets
  `camera.feed` on the topic `printer:<id>` (`api/realtime.py`).
- Blobs: one object per segment, under `<prefix>/camera/` in the camera bucket, and each
  MP4 download for a day, under `<prefix>/camera-exports/`. Only the recorder pods hold its
  keys. A timelapse is the blob store's `attachment-<sha256>`, held by its attachments. A
  camera still is the recorders' JPEG for a day under `<prefix>/camera-stills/`, then the blob
  store's `camera_still-<sha256>`, held in `blob_refs` by its `camera_stills` row
  (`camera_still`, the row's id) until the row goes.
- Metrics. The relay (`camera/relay.py`): `scadbuddy_camera_relay_pulling` (1 while the
  pull is ready, 0 while MediaMTX tries it) and `scadbuddy_camera_relay_reconnects_total`
  (each time the pull is ready again after it was not; a replaced path counts too) and
  `scadbuddy_camera_relay_silent_restarts_total` (each restart of a silent pull; see "A silent source" in "How it works"),
  all three the leader's only, and `scadbuddy_camera_relay_leading` (1 on the relay that holds
  the lease, 0 on a standby). The
  recorders (`camera/recorder.py`): `scadbuddy_camera_segments_indexed_total`,
  `scadbuddy_camera_upload_lag_seconds`, `scadbuddy_camera_backlog_bytes`,
  `scadbuddy_camera_leader`, `scadbuddy_camera_last_segment_age_seconds` and
  `scadbuddy_camera_stall_releases_total`. All are per printer. The edge (`camera/edge.py`
  `Viewers`) sets `scadbuddy_camera_viewers`, read from MediaMTX's path list at
  each push. The "Cameras" row of `deploy/grafana/scadbuddy-printing.json` shows them
  all but the stall releases. Core's sweep counts `scadbuddy.camera.footage.deleted.objects`,
  `….deleted.bytes`, `….released.timelapses`, `….orphans.found`, `….orphans.deleted` and
  `….orphans.deleted.bytes`.

## Tests

- Backend: `backend/tests/camera/` (relay, recorder, follower, uploads, mp4, store,
  settings, `/healthz` and `/readyz` in `test_process.py`), `backend/tests/api/test_crud_camera.py`,
  `test_crud_camera_changes.py`.
- Real MediaMTX: `backend/tests/camera/test_e2e_mediamtx.py`. ffmpeg publishes a stream, and
  real MediaMTX processes on the `deploy/camera/` configs run the relay and two recorders with
  their `curl` hooks; the test kills the leader and checks that the index has no gap. The
  Dockerfile's `test` stage has ffmpeg and MediaMTX, so it fails there instead of skipping.
  The same file has the edge test: with no viewer the relay path has 0 readers; HLS through the
  edge answers 200; the relay then shows 1 reader, gone 60 s after the last request at most;
  HLS and WHEP answer 401 without the edge read password; no log holds a password.
- Print recordings: `backend/tests/printers/test_print_recordings.py`,
  `test_print_recordings_backfill.py`, `tools/go/core/internal/printrecordings`
  (`export_test.go` the download); the built-in flow `backend/tests/camera/test_camera_flows.py`
  and `test_recording_trigger_events.py`; the export `backend/tests/camera/test_export.py`
  (moto and the real ffmpeg on `fixtures/seg.mp4`); the page `frontend/src/pages/RecordingPage.test.tsx`.
- Timelapses: `backend/tests/camera/test_timelapse.py` (the frame choice and the real
  ffmpeg), `backend/tests/orders/test_timelapse_attach.py` (the attach, and every refusal of a
  step that is not the run's), `backend/tests/orders/test_archives.py` (no archive pull for a
  recorded attempt), `tools/go/core/internal/printrecordings/timelapse_test.go` (the route,
  the workflow and each step's refusals), `agent/test/printRecordings.test.ts`, and the
  pages `RecordingPage.test.tsx` and `PrintDetailPage.test.tsx`.
- Camera stills: `backend/tests/camera/test_still.py` (moto and the real ffmpeg: the first
  frame, made once per still id, each refusal), `backend/tests/camera/test_presign.py` (the
  seal's vectors), `tools/go/core/internal/printrecordings/still_test.go` (the keep, the
  checks of the recorder's file, the prune, the routes, the signed route behind the gate in
  `enforce`, the task's still, the task watch), `tools/go/core/internal/stillurl/stillurl_test.go`
  and `backend/tests/camera/test_still_url.py` (the signed URL's vectors and refusals),
  `tools/go/core/internal/notify/waiting_test.go` (the push list's still, its URL, its wait and
  the ask for a held task's still), `backend/tests/api/test_crud_agent_notify.py`,
  `agent/test/waitingNotices.test.ts`, `frontend/src/pushSw.test.ts`,
  `frontend/src/agent/attentionNotifications.test.ts`, `frontend/src/lib/needsYou.test.ts` and
  `frontend/src/components/flows/ContextBlocks.test.tsx`.
- Footage retention: `backend/tests/camera/test_footage.py` (the recorders' activities: the
  deletes, the listing, each refusal, the seal's vectors), `tools/go/core/internal/camerafootage`
  (the in-use ranges, the order and batches, a crash between bucket and index, a missing object,
  the orphan pass, the timelapse release, the seal, a rogue start that names keys),
  `backend/tests/api/test_settings.py`.
- API proxy: `backend/tests/api/test_camera_live.py` (a mock edge, and one walk through the proxy
  to a real MediaMTX edge: `index.m3u8`, its redirect, the variant, the init and a segment, and one
  blocking reload), `test_camera_routes.py`.
- Player: `frontend/src/components/prints/LivePlayer.test.tsx` (a fake `RTCPeerConnection` and hls.js;
  what counts as a frame, the hidden tab, MJPEG and the Tesla user agent),
  `printers/PrinterCamera.test.tsx`, and Playwright `frontend/e2e/camera-live.spec.ts` (the fallback to HLS
  and then MJPEG through msw, the 302, the feed list, Reconnect, no reads after leaving the printer's
  page, no live view once Settings turns the recording off, and a Tesla user agent).
- MJPEG: `tools/go/camera-mjpeg` (the frame split; a fake ffmpeg for the sharing, the linger, the
  bounds, the restarts and the shutdown; a real ffmpeg for the rate and the size, skipped without
  one), `tools/go/core/internal/cameralive` (the edge order against Python's, the problems, the
  failover, the headers passed, the idle end, and the recorded rule on Postgres), and `ci.yml` job
  `camera-image` step "MJPEG through the edge" (the image's ffmpeg and server, frames from a
  published test stream, 401 without the read user, no ffmpeg left after the viewer).
- The toggle: `frontend/src/components/settings/Printers.test.tsx`, `agent/test/printers.test.ts`,
  `backend/tests/api/test_printers.py`, `backend/tests/printers/test_store.py`.
- Images: `ci.yml` job `camera-image` (MediaMTX's version, `curl`, `TZ=UTC`, the recorder's
  ffmpeg with `https` and none in the relay, the refusals,
  MediaMTX on each config, the relay's read user from `MTX_AUTHINTERNALUSERS_0_*`, and the
  edge's: HLS and WHEP answer 401 without or with a wrong password, and 404 with the right one).

## Limits and known issues

- The stream (spec
  [§2](../superpowers/specs/2026-11-23-printer-camera-recording-design.md#the-stream-phase-0-7327),
  measured 2026-12-14 on the H2C and the H3C): H.264 High, 1680×1080, 30 fps, a keyframe
  every 0.998 s, no audio, about 2 Mbit/s, so about 21 GB a day per printer. The H2C
  accepted nine RTSPS sessions at once with no refusal.
- When another RTSPS client of the H2C disconnects (Bambu Studio, Handy, an `ffprobe`), the
  relay's pull can go silent. The relay restarts it after `SILENT_SECONDS` (`camera/relay.py`).
  With a 30 s wait, each such event left a gap of about 40 s in the recording (measured on
  prod 2026-12-14, spec §2, #10491).
- The live edge's LL-HLS muxer stops when the stream's timestamps step back, and every HLS
  viewer of the printer starts over (#10492).
- Timelapse parking (spec §2 "Timelapse parking"): whether the H2C parks with its own
  recording off is not measured; it needs a print.
- Liveness does not see a dead task inside a healthy controller: a printer's renewal or
  upload task, a relay feed sender, or the hook server. Each loop logs and goes on after an
  error, so only a bug ends one.
- After MediaMTX's container restarts alone, recording stops until the controller's probe
  fails enough times to restart it (3 failures, 10 s apart, in the README's probe numbers).
- A recording past `camera_print_video_retention_seconds` stays in the list and on its print's
  page; once the sweep has deleted its footage, its playlist has no segments.
- Footage retention needs core's area `print-recordings` with Temporal and the presign
  secret; without them nothing is deleted, and core logs a warning at start.
- A restart of the relay that leads moves the lease (#8717): a short gap in every printer's
  recording, the standby's next lease call (within `relay.py` `LEASE_TICK`) plus the printer's RTSPS reconnect, not
  measured on prod. A leader that crashes keeps the lease until it runs out, up to
  `camerarelay.LeaseSeconds`, and no relay pulls meanwhile. Readers on the
  stopped pod reconnect through the Service. The relay's image is still not rolled with
  ScadBuddy's releases: its pin
  moves by hand, in a reviewed clusters PR, only when the relay's code or MediaMTX changes
  (spec §6.1). `deploy.reusable.yml` moves the recorders' and the edge's pins with each build
  (#7997), and never the relay's. So a merged relay fix is not on prod until someone moves
  that pin: on 2026-12-14 prod still ran the relay of 2026-11-28 (`sha-0a34f64`, read with
  `kubectl -n bambuddy get deploy scadbuddy-camera-relay`), without #9088 and #9145, and its
  leader dropped every pull when two lease calls ran into its 5 s cut (#10482).
- A leader keeps pulling while core's lease calls fail or answer late, until `LEAD_MARGIN`
  before the end of the lease of its last held answer (`camerarelay.LeaseSeconds` less
  `LEAD_MARGIN` after a renew that wrote), and while the route answers nothing at all, for
  `relay.py` `OUTAGE_GRACE` more (#10877). An API that answers no lease call for longer than
  that still drops every pull. When the route answers another relay but not the leader, that
  relay can take the lease once it ends, and two relays pull each printer for up to
  `OUTAGE_GRACE` less `LEAD_MARGIN`.
- Deployment lives in eh-homelab/clusters (`applications/scadbuddy-camera/`). Each edge
  pod has its own LoadBalancer Service for UDP 8189 on a LAN address (`camera-edge.yaml`),
  so WebRTC media reaches only browsers on the LAN (measured from the dev host, "Measured
  on prod" in "Live view"). A browser off the LAN falls back to LL-HLS after 6 s, which
  needs no UDP; that path from off the LAN is not measured.
- The WHEP answer can take longer than `WEBRTC_WAIT_MS`, and the player then plays LL-HLS:
  6.0 s once on 2026-12-14, 4 s after the relay's lease moved (#10482).
- hls.js through the real proxy's 302 is proven only against mocks (msw in Playwright). The
  proxy and a real MediaMTX are tested together with an HTTP client (TestClient, which follows
  the 302), not with a browser.
- Go core (`tools/go/core`) fronts the API and forwards the WHEP and HLS routes to Python. A
  blocking HLS request takes about 20 s there: the Python proxy waits up to 20 s for a blocking
  playlist, so the front's forward must allow that.
- A WHEP session that the browser's 6 s timer ends while the edge still creates it is ended by
  the player when the answer comes. If the page closes first, MediaMTX's own timeout ends it.
- A later ICE `disconnected` is covered by a 6 s timer; a `disconnected` that clears keeps
  WebRTC.
- The WHEP and HLS proxy has no cap on live viewers per printer (Bambuddy's MJPEG view through
  ScadBuddy has 4, and ScadBuddy's own MJPEG has `SCADBUDDY_MJPEG_VIEWERS_PER_PRINTER`). Each HLS
  request runs one query of the recorded printers, and LL-HLS asks for a part many times a second.
- MJPEG costs the edge image Debian's ffmpeg, about 171 MB compressed (the recorder's ffmpeg
  layer, read from the GHCR manifest of `scadbuddy-camera-recorder:main` on 2026-12-19). ffmpeg's
  arguments hold the edge read password, which only a process in the edge container can read;
  its error text is logged with the password taken out (`hub.go` `redact`).
- An `<img>` reports no stall: a stream that stalls shows its last frame until the edge's
  `Defaults.Idle`, core's `IdleTimeout` or the player's `MJPEG_RENEW_MS` ends it.
- There is no manual choice of the transport; the player picks it.
