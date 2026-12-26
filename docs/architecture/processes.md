# Processes

One section per deployable process: its entrypoint, its image, what it runs, the
credentials it reads (by variable name; no values), and its trust zone. The zones, the
measured state of each pod and the known gaps are in
[`docs/security/trust-boundaries.md`](../security/trust-boundaries.md): see
["What each pod holds"](../security/trust-boundaries.md#what-each-pod-holds),
["Where untrusted code runs"](../security/trust-boundaries.md#where-untrusted-code-runs) and
["Zones"](../security/trust-boundaries.md#zones). This page does not restate them. The
Kubernetes objects live in eh-homelab/clusters; how a build reaches them is in
[ci-and-deploy.md](ci-and-deploy.md).

The role of a Python process is chosen by its command, not by an environment variable;
the agent's role is chosen by `SCADBUDDY_AGENT_ROLE`. Every `SCADBUDDY_*` setting of the
backend is listed by `python -m scadbuddy.tools.settings_reference`. Paths under
`backend/scadbuddy/` are shortened to `scadbuddy/`.

| Process | Image (Dockerfile stage) | Command | Ports | Holds a database secret |
|---|---|---|---|---|
| [API (CRUD service)](#api) | `scadbuddy` (`runtime`) | `uvicorn --factory scadbuddy.main:create_app` | 8080, CRUD 8082 | yes |
| [Render worker](#render-worker) | `scadbuddy` (`runtime`) | `python -m scadbuddy.worker` | 9090 (health) | no |
| [Print worker](#print-worker) | `scadbuddy` (`runtime`) | `python -m scadbuddy.worker --queue bambuddy` | 9090 | no |
| [Projects worker](#projects-worker) | `scadbuddy` (`runtime`) | `python -m scadbuddy.worker --queue projects` | 9090 | no |
| [Storefront edge](#storefront-edge) | `scadbuddy` (`runtime`) | `python -m scadbuddy.storefront` | 8083 | no |
| [Intake worker and sandbox](#intake-worker-and-sandbox) | `scadbuddy` (`runtime`) | `python -m scadbuddy.intake_worker`, `python -m scadbuddy.intake_worker.sandbox` | 9090, 8090 | no |
| [Profile-fetch worker and browser](#profile-fetch-worker-and-browser) | `scadbuddy-profile-fetch` (`profile-fetch`) | `python -m scadbuddy.profile_fetch`, `python -m scadbuddy.profile_fetch.browser` | 9090, 8091 | no |
| [Camera relay and recorders](#camera-relay-and-recorders) | `scadbuddy-camera-relay` (`camera-relay`), `scadbuddy-camera-recorder` (`camera-recorder`), `scadbuddy-camera-edge` (`camera-edge`, #7330) | `python -m scadbuddy.camera.relay`, `.recorder`, `.edge`, each beside `mediamtx`; the edge also `scadbuddy-camera-mjpeg` (#10736) | 9090 (health); relay RTSP 8554; edge HLS 8888, WHEP 8889, MJPEG 8890, UDP 8189 | no |
| [Agent sidecar](#agent-sidecar-and-agent-worker) | `scadbuddy-agent` (`agent`) | `node dist/main.js`, role `api` | 8081 | yes (today's code) |
| [Agent worker](#agent-sidecar-and-agent-worker) | `scadbuddy-agent` (`agent`) | `node dist/main.js`, role `worker` | 8081 (health) | yes (today's code) |
| [Session sandbox and egress proxy](#session-sandbox-and-egress-proxy) | `scadbuddy-sandbox` (`sandbox`) | `node dist/sandbox/main.js` | 8090, 3128 | no |
| [agent-durable](#agent-durable) | `scadbuddy-agent-durable` (`agent-durable`) | `python -m scadbuddy_durable` | 8082 (health) | yes, mounted (today's manifests) |
| [Slicer worker](#slicer-worker) | `scadbuddy-slicer` (`slicer`) | `scadbuddy-slicer` | 9090 | no |
| [Fleet chat server](#fleet-chat-server) | `ghcr.io/eh-homelab/scadbuddy-fleet` (`tools/go/fleet/Dockerfile`) | `scadbuddy-fleet` | 8080 | no |
| [Remote desktops](#remote-desktops) | `ghcr.io/eh-homelab/scadbuddy-fleet` (`tools/go/fleet/Dockerfile`) | `scadbuddy-fleet-desktop` | 8085 | no |
| [bambuddy-fs](#bambuddy-fs) | `scadbuddy-bambuddy-fs` (`tools/go/bambuddy-fs/Dockerfile`) | `bambuddy-fs mount` | none | no |
| [Frontend](#frontend) | built into `scadbuddy` (`frontend` stage) | served by the API and the edge | | |

```mermaid
flowchart LR
    subgraph apiPod[API pod]
        API[API :8080 / CRUD :8082]
        AS[agent sidecar :8081]
    end
    Browser -->|/api/v1, SPA| API
    Browser -->|/api/v1/ai, /mcp| AS
    Visitor[Storefront visitor] --> Edge[storefront edge :8083]
    Edge -->|crud.storefront| API
    RW[render worker] -->|crud.render| API
    PW[print worker] -->|crud.print| API
    PJ[projects worker] -->|crud.projects| API
    IW[intake worker] -->|crud.intake| API
    IW --> ISB[intake sandbox]
    PF[profile-fetch worker] -->|crud.profile-fetch| API
    PF --> PFB[profile-fetch browser] --> TDFP[3dfilamentprofiles.com]
    CR[camera relay] -->|crud.camera-relay| API
    CR -->|RTSPS 322| PR
    CREC[camera recorders] -->|crud.camera| API
    CREC -->|RTSP 8554| CR
    CREC --> S3
    AW[agent worker] -->|crud.agent, api| API
    AS -->|crud.agent, api| API
    AW --> SBX[session sandbox pods] --> EG[egress proxy]
    SL[slicer] -->|transfer URLs| API
    FL[fleet chat server :8080] -->|crud.fleet| API
    CC[Claude Code sessions] -->|/mcp| FL
    API --> PG[(Postgres)]
    AS --> PG
    AW --> PG
    API & RW & PW & PJ & IW & PF & AW & AS & SL --> T[Temporal]
    API & RW --> S3[(Blob store)]
    API & PW --> BB[Bambuddy]
    PW -->|MQTT 8883, FTPS 990| PR[Printers]
    FS[bambuddy-fs] -->|/api/v1/print/library| API
```

## API

- **Runs.** `create_app` (`scadbuddy/main.py:2386`); `lifespan` (`scadbuddy/main.py:2159`)
  applies both migration ledgers, grants and revokes retired roles, opens the blob store,
  starts the in-process `library` worker (always), the print upkeep, and on its own port
  the CRUD listener (`scadbuddy/main.py:2163-2339`). Routers under `api/` are mounted
  automatically under `/api/v1` (`scadbuddy/main.py:279-297`); the built frontend is
  mounted last at `/` (`scadbuddy/main.py:2532`).
- **Go core serves some paths instead.** Core (`tools/go/core`) answers the paths of the areas
  that `SCADBUDDY_CORE_AREAS` names (`tools/go/core/main.go`). The area `filament-presets`
  (`tools/go/core/internal/filamentpresets`, #7204) serves the public
  `/api/v1/filament/presets` routes. Its reads take the preset rows and each document's blob
  from the store, and need the KEK and an `s3` store (`tools/go/core/README.md`). Its three
  writes (copy, edit, send again) write no row in Go. Each starts core's workflow
  `LibraryRun` on core's own worker. The workflow runs one Python activity on the
  `library` queue, which this API serves, so the API alone writes the rows. The writes need
  `SCADBUDDY_TEMPORAL_ADDRESS` on the core container. Without it, core starts, the reads serve,
  and each write answers 503 `writes_not_configured`. With the area off, the paths go on to
  this API, which has no handler for them.
- **Also runs untrusted code today:** openscad renders for the editor's checks and
  `openscad-lsp`, the latter under a no-network seccomp filter (`scadbuddy/editor/nonet.py:3-6`);
  #5296 moves them out.
- **Reads.** `SCADBUDDY_DATABASE_URL`, `SCADBUDDY_SECRET_KEY_FILE` (and `_PREVIOUS_FILE`),
  `SCADBUDDY_TEMPORAL_ADDRESS`, the Bambuddy URL and keys and the S3 store settings (also
  stored settings), `SCADBUDDY_AUTH_MODE` and the OIDC settings, `SCADBUDDY_AGENT_INTERNAL_URL`
  (`scadbuddy/core/settings.py:196-675`).
- **Talks to.** Postgres, Temporal, the blob store, Bambuddy, the Kubernetes API for
  token reviews (`scadbuddy/auth/exchange.py:128-129`), the OIDC issuer, Google Fonts and
  the optional git remote.
- **Zone.** The CRUD service: the only process meant to hold SQL access
  ([`CLAUDE.md` "Database access"](../../CLAUDE.md#database-access-5295)).

## scadbuddy-core (Go)

- **Runs.** `tools/go/core` (#7667) serves the areas that `SCADBUDDY_CORE_AREAS` names, in
  front of the Python API, which it forwards the rest to ([`tools/go/core/README.md`](../../tools/go/core/README.md)).
- **Inventory worker (#6949 K1).** With the area `inventory`, core also runs a Temporal worker
  on the task queue `inventory` (`SCADBUDDY_TEMPORAL_TASK_QUEUE_INVENTORY`;
  `tools/go/core/internal/inventory/activities`, `internal/temporalx`). It serves the 19
  standalone activities `inventory.<Name>`, each one write of a kind, item, lot, unit or move.
  It needs `SCADBUDDY_TEMPORAL_ADDRESS`, and the Python API reads through core's CRUD port
  (`SCADBUDDY_CORE_CRUD_URL`).
- **Library-run worker (#7204, #8489).** With `SCADBUDDY_TEMPORAL_ADDRESS` set and the area
  `filament-presets`, `unknown-trays` or `plate-documents` named, core also runs one unversioned Temporal worker
  on the task queue `filament-presets` (`SCADBUDDY_TEMPORAL_TASK_QUEUE_FILAMENT_PRESETS`;
  `tools/go/core/internal/libraryrun`). It runs the workflow `LibraryRun`, whose one step is a
  Python activity on `library`: `filament_preset_copy`, `filament_preset_edit`,
  `filament_preset_restore` (#9989), `filament_preset_mirror_again`, `filament_preset_delete` (#10123), `filament_preset_fork`,
  `filament_preset_pull`, `filament_preset_detach`, `filament_preset_rebase` (#9990) or
  `filament_resolve_unknown_tray`, `plate_document_make` (#6275), or `plate_edit_save` or `plate_edit_check` (#6276). It also runs the
  workflow `PrintBatch` (#9479, `tools/go/core/internal/printbatch`), a batch print's Queue
  all, which the API starts; its steps are Python activities on `library` too. Without the address no
  worker starts, the reads serve, and each write answers 503 `writes_not_configured` (plan
  ruling P22).
- **Devices worker (#8251).** With `SCADBUDDY_TEMPORAL_ADDRESS` set and the area `devices`
  named, core also runs an unversioned Temporal worker on the task queue `devices`
  (`SCADBUDDY_TEMPORAL_TASK_QUEUE_DEVICES`; `tools/go/core/internal/devices/retention.go`). It
  runs the workflow `DeviceRetention` and its activity `devices.sweep_retention`, which the
  Schedule `scadbuddy-device-retention-<queue>` starts every hour; core makes or updates that
  Schedule at each start. Without the address the retention does not run, and core logs that.
- **Fleet worker (#9527).** With `SCADBUDDY_TEMPORAL_ADDRESS` set and the area `fleet-logins`
  or `fleet` named, core also runs an unversioned Temporal worker on the task queue `fleet`
  (`SCADBUDDY_TEMPORAL_TASK_QUEUE_FLEET`; `tools/go/core/internal/fleet/text_expiry.go`). It
  runs the workflow `FleetTextExpiry` and its activity `fleet.clear_expired_texts`, which the
  Schedule `scadbuddy-fleet-text-expiry-<queue>` starts every 5 minutes; core makes or updates
  that Schedule at each start (with `fleet-logins`). Without the address an expired tmux send's
  text is cleared only by a request, and core logs that. It also runs a person's continue
  (#9633, `continue_target.go`): the workflow `FleetContinue` and its activity
  `fleet.continue_target`, one run per target, which core's continue route starts.
- **Terminal relay listener (#11247).** With the area `fleet-logins` and both
  `SCADBUDDY_CORE_RELAY_LISTEN` and `SCADBUDDY_CORE_RELAY_ADDR` set, core also listens on a port
  for its other pods only: it forwards a live terminal whose browser and fleetd reached two pods.
  It serves only `/relay/*`, over mutual TLS under a CA derived from the KEK, each call signed
  with a key derived from the KEK. The ingress must not route it
  ([`tools/go/core/README.md`](../../tools/go/core/README.md), "Live terminals").
- **History subscriber.** `internal/history` writes the property and parameter history from
  the event stream (row `history` of `event_subscribers`). A payload it cannot store stops
  its cursor; the row's `stopped_seq` names that event, and the API exports it as
  `scadbuddy_event_subscriber_stopped_seq` (#8074).

## Render worker

- **Runs.** `run_worker` (`scadbuddy/worker.py:1075`) on queue `render`: renders and
  template pipelines ([workflows.md](workflows.md#render-split-by-colour-3mf)).
- **Reads.** `SCADBUDDY_API_INTERNAL_URL` and a service proof,
  `SCADBUDDY_SERVICE_TOKEN_FILE` or `SCADBUDDY_SERVICE_BOOTSTRAP_FILE`; without one it
  refuses to start (`scadbuddy/auth/service_auth.py:235-256`). It ignores
  `SCADBUDDY_DATABASE_URL` (`scadbuddy/worker.py:1091-1094`) and refuses the `local` store
  (`scadbuddy/worker.py:222-256`). The S3 keys come from its
  CRUD settings route, which answers no Bambuddy key (#7882) (`scadbuddy/api/crud_render.py:199-220`).
- **Zone.** Runs template Python and openscad; holds a 15-minute credential (`crud.render`,
  and `crud.blobs` for its uploads through core since #8584) and the store keys. See trust-boundaries, "Where untrusted code runs".

## Print worker

- **Runs.** `run_print_worker` (`scadbuddy/worker.py:1511`) on `bambuddy` and
  `bambuddy-follow`: print runs, LAN upload and start, follow, printer watches
  ([workflows.md](workflows.md#print-to-the-h2c)), and the filament sync with Bambuddy,
  the Bambuddy pull and the location-sensor alerts (`FilamentBbSync`, `FilamentBbPull`,
  `SensorNotifyPass`, `scadbuddy/workflows/client.py:211-223`), and a printer's K-profile and
  AMS slot commands over its LAN link (`LanCommand`, #7276, started and awaited by the API).
- **Reads.** The API URL and a service proof as above. Its Bambuddy key comes from the
  CRUD settings route; a printer's access code is opened by the API and handed over a
  CRUD route (`scadbuddy/api/crud_print.py:2242`).
- **Talks to.** The API, Temporal, Bambuddy, printers over MQTT and FTPS
  (`scadbuddy/printers/lan.py:65-67`).
- **Memory.** A print's plan and a preview slice lay the 3MF out for the printer. Each
  layout runs in a child process, one at a time (`scadbuddy/bambuddy/layout_child.py`
  `ChildLayouts`, #10237), so the worker's own process holds the file as found, the
  repaired file and the laid-out file only, and no mesh. The worker runs no mesh repair
  (the render worker does, #10190) and keeps no repaired file. A print's plan and a
  preview slice's run take one of the process's file slots before they read the file
  (`scadbuddy/bambuddy/file_slots.py` `holding_a_file`). The measured numbers are in
  `layout_child.py`'s docstring.
- **Layouts across workers (#10278).** A worker keeps each layout its child made in the
  blob store, under the layout's key, and looks there before it starts a child
  (`scadbuddy/bambuddy/shared_layouts.py` `ApiLayouts`). It holds no store key and its
  pod reaches the API, not the store (`tools/go/core/internal/blobstore/layouts.go`
  `LayoutCallers` names the source), so the bytes pass through core's area `blobs`
  (`PUT` and `GET …/internal/crud/blobs/layouts/{key}`, `tools/go/core/README.md`), and
  the worker checks what it reads against the SHA-256 the answer names. A store or an API
  that does not answer costs nothing but the read: the worker lays the file out itself.
- **A layout's time (#10276).** A layout's limits are its child's own: its processor
  time (past it the file is refused as too large, `layout-stopped`) and the clock time
  from the child's start (past it the server was busy, `layout-busy`, which the activity
  tries again, unless the child used under `HUNG_SHARE` of that time in processor time
  and was not in an uninterruptible wait (`D`) when stopped: it hung, `layout-stopped`, refused once; `out_of_clock`). The wait for the one child slot has no
  limit of its own: the waiting activity heartbeats with what its layout does. Layouts of
  one file for one target share one child, and the worker keeps its last layouts as
  files on disk (none where memory backs its temporary directory, `on_memory`), so the
  same layout asked again starts no child. `layout_child.py`'s docstring
  has what was measured on prod.

## Projects worker

- **Runs.** `run_projects_worker` (`scadbuddy/worker.py:1597`) on `projects`: flow runs
  ([workflows.md](workflows.md#flows)).
- **Reads.** The API URL, a service proof, and the KEK (`SCADBUDDY_SECRET_KEY_FILE`,
  `scadbuddy/worker.py:1617-1622`) for flow payload keys.

## Storefront edge

- **Runs.** `python -m scadbuddy.storefront` (`scadbuddy/storefront/__main__.py:24-48`):
  the public shop's API under `/api/store/v1` and the storefront bundle
  ([features/storefront-and-payments.md](../features/storefront-and-payments.md)).
- **Reads.** `SCADBUDDY_API_INTERNAL_URL`, a service proof,
  `SCADBUDDY_STOREFRONT_COOKIE_KEY_FILE`, `SCADBUDDY_STOREFRONT_PUBLIC_URL`. It refuses to
  start with a database URL, a Postgres password, the KEK or a Temporal address
  (`scadbuddy/storefront/settings.py:18-26`).
- **Zone.** Internet-facing; every call is a `crud.storefront` route
  (`scadbuddy/crud/storefront.py:124`). Not yet in trust-boundaries' tables (see
  [Drift from specs](README.md#drift-from-specs)).

## Intake worker and sandbox

- **Runs.** `python -m scadbuddy.intake_worker` on `customer-files`
  (`scadbuddy/intake_worker/worker.py:94-101`): checks customer-uploaded models in a
  separate sandbox process (`scadbuddy/intake_worker/sandbox.py`).
- **Reads.** The API URL and a service proof; it refuses a database URL, a Postgres
  password and the KEK (`scadbuddy/intake_worker/settings.py:19-24`).

## Profile-fetch worker and browser

Fetches a new spool type's slicer presets per printer model and nozzle from
3dfilamentprofiles.com (#6625, #6780). See README
["Profile-fetch worker"](../../README.md#profile-fetch-worker-6625).

- **Worker.** `python -m scadbuddy.profile_fetch` (`scadbuddy/profile_fetch/__main__.py:32`)
  polls `profile-fetch` with the `ProfileFetch`, `TdfpSearch` and `TdfpCreate` workflows, one activity at a time, and `profile-fetch-search` for a search's activity alone, in a slot of its own (#7062, `scadbuddy/profile_fetch/worker.py` `temporal_workers`).
  It reads the API URL, a service proof and Temporal's address, reaches the API only as
  CRUD caller `profile-fetch` (area `runs`, `scadbuddy/api/crud_areas.py:250`), and calls the
  browser service over HTTP. It refuses a database secret, the KEK and the site login
  (`scadbuddy/profile_fetch/settings.py:80-93`).
- **Browser service.** `python -m scadbuddy.profile_fetch.browser`
  (`scadbuddy/profile_fetch/browser.py:364`) runs Chromium on the site and holds only the
  site login (`SCADBUDDY_TDFP_EMAIL`, `SCADBUDDY_TDFP_PASSWORD`). It refuses a service proof
  and a Temporal or API address (`scadbuddy/profile_fetch/settings.py:38`, `:96-102`).
- **Replicas (#8712).** Several of each (the count is in eh-homelab/clusters). Each browser pod signs in on its own and runs one
  step at a time; the Service sends each call to any of them, since every step opens its own
  page (`scadbuddy/profile_fetch/site.py` `_signed_in`). No worker sends `DELETE /session`;
  a browser pod closes its own browser after a step that fails `browser` or `timeout`
  (`scadbuddy/profile_fetch/browser.py` `_on_site`).
- **Image.** `scadbuddy-profile-fetch`, Dockerfile stage `profile-fetch` (`Dockerfile:654`).

## Camera relay and recorders

Record each qualifying printer's camera all the time (#7328, phase 1 of #7334). See
[features/printer-cameras.md](../features/printer-cameras.md) and README
["Printer cameras"](../../README.md#printer-cameras-7328). Each pod runs two containers of
its image: MediaMTX and the controller. They share the pod's network (the control API on
`127.0.0.1:9997`, the hooks to `127.0.0.1:9091`).

- **Relay.** `python -m scadbuddy.camera.relay` (`scadbuddy/camera/relay.py`), several
  pods that share one lease (core's `POST …/crud/camera-relay/lease`, `Leadership`, #8717).
  The relay that holds it reads the qualifying printers, access codes included, as CRUD
  caller `camera-relay` (`scadbuddy/api/crud_camera_relay.py`), and gives MediaMTX one RTSPS
  pull per printer through the control API. Each standby puts one regex path
  (`STANDBY_PATH`) that reads the leader's streams on demand. MediaMTX serves the streams to
  the recorders, the edge and the standby relays on 8554 with one read user.
- **Edge.** `python -m scadbuddy.camera.edge` (`scadbuddy/camera/edge.py`), several pods (a
  StatefulSet of three in eh-homelab/clusters, #8713), CRUD
  caller `camera` (ServiceAccount `scadbuddy-camera-edge`). Its MediaMTX pulls each recorded
  printer from the relay on demand and serves WebRTC (8889) and LL-HLS (8888) to the API's
  proxy (`scadbuddy/api/camera.py`) behind its own read user. The proxy sends each printer to
  one pod (`edge_order`), and each pod has its own WebRTC address. The controller sets
  `scadbuddy_camera_viewers`. It holds no bucket key and no access code. The same image runs
  the MJPEG server (`scadbuddy-camera-mjpeg`, Go, `tools/go/camera-mjpeg`, #10736): one ffmpeg
  per watched printer reads the edge's MediaMTX over RTSP on `127.0.0.1:8554` and serves JPEG
  frames on 8890 to Go core's `internal/cameralive`, behind the edge read user. It holds no
  service proof and calls no ScadBuddy route.
- **Recorders.** `python -m scadbuddy.camera.recorder` (`scadbuddy/camera/recorder.py`), two
  pods. Each MediaMTX reads every stream from the relay and writes fMP4 segments to a shared
  `/segments` volume. Per printer, the recorder that holds the lease puts the segments in the
  bucket and indexes them as CRUD caller `camera` (`scadbuddy/api/crud_camera.py`). Only these
  pods hold the bucket's camera keys.
- **Reads.** The API URL and a service proof; the relay, the recorders and the edge also the relay read
  user (the relay also its pod IP, `SCADBUDDY_CAMERA_RELAY_POD_IP`), and the recorders the bucket keys. The edge's MediaMTX also reads the edge read user
  (`MTX_AUTHINTERNALUSERS_0_*`). All three refuse a database secret and the KEK (`scadbuddy/camera/settings.py`).
  None reaches Temporal.
- **Images.** `scadbuddy-camera-relay`, `scadbuddy-camera-recorder` and `scadbuddy-camera-edge`,
  Dockerfile stages `camera-relay`, `camera-recorder` and `camera-edge`, all off `camera`, with MediaMTX from the `mediamtx`
  stage.

## Agent sidecar and agent worker

One image, two roles ([agent.md](agent.md#processes-and-roles)). The sidecar serves
`/api/v1/ai/*` and `/mcp` in the API pod; the worker runs the turns.

- **Reads.** `ENV_VARS` (`agent/src/config.ts`): the backend URL, Temporal, a required
  service proof and the sandbox settings. It ignores `SCADBUDDY_DATABASE_URL`,
  `SCADBUDDY_SECRET_KEY_FILE` and `SCADBUDDY_SECRET_KEY_PREVIOUS_FILE` with one warning
  (`IGNORED_VARS`).
- **Zone.** Neither role holds a database client or a KEK (#5299 step 12): the agent's data
  is the API's CRUD routes, and it is not ready until the API lists every area it wants and
  has released the input-hash key ([agent.md](agent.md#trust-zone)). Claude Code and plugin
  code run in the worker, with its service credential and its Temporal client.

## Session sandbox and egress proxy

`SCADBUDDY_SANDBOX_ROLE=exec` is one pod per assistant session that runs sandboxed `Bash`
and `PowerShell`, and their background commands and a `Monitor`'s command in background
slots (`agent/src/sandbox/slots.ts`, #5916, #7310); `egress` is those pods' CONNECT proxy
(`agent/src/sandbox/main.ts:13-19`).
The agent worker creates the pods through the Kubernetes API (`agent/src/sandbox/pods.ts:192`).

## agent-durable

Serves only `/healthz` and runs no Temporal worker
(`agent-durable/src/scadbuddy_durable/__main__.py:25-37`,
`agent-durable/src/scadbuddy_durable/worker.py:21-24`). Its Deployment is at zero replicas
and mounts no database secret and no KEK; see
[`agent-durable/CLAUDE.md`](../../agent-durable/CLAUDE.md).

## Slicer worker

The Rust `scadbuddy-slicer` serves the `slice_plate` activity on `slicer` and runs the
Bambu Studio CLI (`workers/rust/crates/sb-slicer/src/activity.rs:22-23`,
`workers/rust/crates/sb-slicer/src/runner.rs:103-135`). It reads only the Temporal and
concurrency settings and `OTEL_*` (`workers/rust/crates/sb-temporal/src/lib.rs:22-60`; traces, metrics and logs over OTLP, `workers/rust/crates/sb-temporal/src/telemetry.rs`) and
holds no credential: its inputs carry transfer URLs. See
[`workers/rust/CLAUDE.md`](../../workers/rust/CLAUDE.md).

## Fleet chat server

The agent fleet chat (spec
[`2026-11-25-agent-fleet-messaging-design.md`](../superpowers/specs/2026-11-25-agent-fleet-messaging-design.md),
feature page [agent-fleet-chat.md](../features/agent-fleet-chat.md)): an MCP server that
lets Claude Code sessions send direct messages and channel posts to each other. The Go
binary `scadbuddy-fleet` (`tools/go/fleet/main.go`, uid 10003) serves `/mcp`,
`GET /api/sessions` (the session registry's view, no secret; #7991), `GET /api/rotations`
(the login rotations and their checks, no secret; #8693), `POST /api/continue` (a person's
continue of a target's live sessions, with core's fixed text; #8693), `GET /api/channels`
and `GET /api/messages` (a person's read of fleet chat; #9465) and
`GET /healthz` on 8080. It holds no database secret and no KEK. It reaches the fleet's
tables only through core's CRUD routes under `/api/v1/internal/crud/fleet/`
(`tools/go/core/internal/fleet`; core serves them when `SCADBUDDY_CORE_AREAS` names
`fleet`) with the `crud.fleet` credential of caller `fleet`. It exchanges its proof for that
credential at `POST /api/v1/auth/service-token` (a projected token of the ServiceAccount
`scadbuddy-fleet`, `FLEETCHAT_SERVICE_TOKEN_FILE`, or a bootstrap secret,
`FLEETCHAT_SERVICE_BOOTSTRAP_FILE`) and renews it in process at half-life and after a 401
(`tools/go/fleet/sbfleet/credential.go`). It follows the change stream
`GET /api/v1/internal/crud/fleet/changes` (the Python API's `api/crud_fleet.py`, which core
forwards: the `fleet.*` events of the event log, with `Last-Event-ID` replay) to tell
subscribed inboxes of new messages. Its other settings are `FLEETCHAT_LISTEN`,
`FLEETCHAT_CORE_URL`, `FLEETCHAT_MAX_TEXT`, `FLEETCHAT_PAGE_SIZE`,
`FLEETCHAT_MAX_PAGE_SIZE` and the "ScadBuddy Fleet" GitHub
App's `FLEETCHAT_GITHUB_WEBHOOK_SECRET_FILE`
([`tools/go/fleet/README.md`](../../tools/go/fleet/README.md)). With the webhook secret file
it also serves `/github/webhook` (`tools/go/fleet/ghwebhook`, #8014). Before it reads the
body, it checks only that `X-Hub-Signature-256` is there and has the shape `sha256=<64 hex>`;
it checks the HMAC after it has read the body (at most 1 MiB). It reads no trace context from
a delivery, so each one starts a new trace, and it tells core which accounts and repositories the
App lost or gained. Apart from that signature check, the server has no auth of its own. The internet reaches only `/github/webhook`,
through the SSO host's public Exact route (eh-homelab/clusters#4432), which that signature check
guards. Every other path is open to the LAN and the cluster only: anything on the LAN may call it,
directly or through ScadBuddy's `/mcp` (the owner's decision of 2026-11-26). A NetworkPolicy
(eh-homelab/clusters `applications/scadbuddy/networkpolicy-fleet.yaml`) admits ScadBuddy's pods, the LAN's
Gateway and, for `/github/webhook`, the SSO host's Pomerium proxy. eh-homelab/clusters deploys the server and
that policy (`tools/go/fleet/README.md` "Deploying").

The same image also runs as a second process, the GitHub secret worker (`tools/go/fleet/ghrotate`,
#8194), when it is given a `fleet-rotator` proof (`FLEETCHAT_ROTATOR_TOKEN_FILE`, a projected token
of the ServiceAccount `scadbuddy-fleet-rotator`) and the App's key, id and installation id. It serves
`/healthz` alone. It claims the GitHub rotation targets from core's `…/crud/fleet-rotator/targets`
routes, gets one credential at a time, sets the Actions secret with `ghsecrets` and records the write.
It also looks for runs of the targets' workflows that failed on a usage limit, tells core, and
re-runs their failed jobs once the secret holds a usable credential (#8013).
The chat server refuses the App's key, since anything on the LAN may call it. The
worker's Deployment, `scadbuddy-fleet-rotator` in eh-homelab/clusters, is at zero replicas and has no
key (clusters `main`, 2026-12-24, #8014; `tools/go/fleet/README.md` "Deploying").

### Unknown spools in core (#7143)

Core's area `unknown-trays` (`tools/go/core/internal/unknowntrays`; core serves it when
`SCADBUDDY_CORE_AREAS` names it) has these routes. `GET /api/v1/filament/unknown-trays` lists the
trays that a printer reports as loaded and no spool holds, with ranked candidates and
`tag_read` (the report gave the tray a tag UID or tray UUID and a material, #8758, #8818),
`POST …/{id}/resolve` links a spool to one, and `POST …/{id}/dismiss` deletes a row. All three
are public routes behind the person-auth gate
(`internal/auth`). The print worker's block read is `GET
…/crud/print/filament/printers/{printer_id}/unknown-trays`, a CRUD route of caller `print`. Go
writes no spool. The resolve write is Python's Temporal activity `filament_resolve_unknown_tray`
(`backend/scadbuddy/filament/unknown_resolve.py`) on the `library` queue, which the API process
serves, because the API alone holds the database secret (#5295). The Go resolve route starts it
as a run of `LibraryRun` and waits 40 s (#8489); without `SCADBUDDY_TEMPORAL_ADDRESS` it answers
503 `writes_not_configured`. The feature is in
[spools-and-filament](../features/spools-and-filament.md#unknown-spools-7143).

### Event rules in core (#11553)

With the area `unknown-trays` and `SCADBUDDY_TEMPORAL_ADDRESS`, core also matches events that
happen within minutes of each other (`tools/go/core/internal/eventrules`). A subscriber of the
event stream (row `event_rules` of `event_subscribers`) signals one Temporal workflow per rule on
core's own queue `event-rules`, and each match is saved in `event_offers` as a suggestion for a
person. The first rule is the spool swap
([spools-and-filament](../features/spools-and-filament.md#offers-after-a-swap-11554)). How it works
is in [`tools/go/core/README.md`](../../tools/go/core/README.md), "The event rules".

## Remote desktops

`scadbuddy-fleet-desktop` ([`tools/go/fleetdesktop/README.md`](../../tools/go/fleetdesktop/README.md),
#11897) opens a remote desktop over RDP or VNC for a person, serves its picture as MJPEG and takes
their input over a WebSocket. It is built for core as its caller, and checks no credential of its
own. It is the fleet image with another command, meant for a pod of its own, because its client
`deskview` parses what remote machines send.

## bambuddy-fs

A FUSE mount of the print library on a person's own machine, through ScadBuddy's
`/api/v1/print/library` routes with an optional personal access token
(`tools/go/bambuddy-fs/internal/api/api.go:65-75`). Not deployed to the cluster. See
[`tools/go/CLAUDE.md`](../../tools/go/CLAUDE.md) and
[README "Mounting the library"](../../README.md#mounting-the-library-bambuddy-fs).

## Frontend

Built by the Dockerfile's `frontend` stage and served as static files: the back office by
the API, the storefront bundle by the edge. See [frontend.md](frontend.md).
