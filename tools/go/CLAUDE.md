# Go tools — notes for agents

These notes cover `tools/go/`; paths are repo-relative; the root `CLAUDE.md` has the repo-wide rules.

## Commands
Go tools (`tools/go/`, one `go.work` at the root, dependencies vendored in `vendor/`):

```bash
go work vendor                                   # after a go.mod change
scripts/generate-go-client.sh [--check]          # the ScadBuddy client; needs docker, uv, jq
cd tools/go/<m> && go vet ./... && go test -race ./...
docker build -f tools/go/bambuddy-fs/Dockerfile -t bambuddy-fs:dev .   # repo root as context
```

The generator vendors the client in module mode (`GOWORK=off go mod tidy && go mod
vendor`, for consumers outside the workspace) and then runs `go work vendor`; it never
runs `go work sync`, which would move a lagging client's `go.mod` past its own
`vendor/modules.txt` and edit bambuddy-fs's `go.mod` on a client-only change (#2686).
bambuddy-fs's mount tests need `/dev/fuse` and `fusermount3` (they skip without the
device). core's tests need `SCADBUDDY_TEST_DATABASE_URL` (they skip without it;
CI sets `SCADBUDDY_TEST_POSTGRES_REQUIRED`). The Go toolchain is pinned in these places, moved together: `go.work`'s
`toolchain`, the golang tag in `tools/go/bambuddy-fs/Dockerfile`, `tools/go/core/Dockerfile`, `tools/go/fleet/Dockerfile`, `tools/go/fleetd/Dockerfile` and the root `Dockerfile`'s `camera-mjpeg-build` and `gooey-pages` stages, and `GOTOOLCHAIN` in
`go-module-ci.yml` and `fleetd-release.yml`, in `ci.yml`'s two freshness steps and in its `go-client` job.


## Layout
- `tools/go/` — Go modules in one workspace (#2686): `go.work` and the root `vendor/`
  at the repo root, so every build is offline. `scadbuddy-client/` is the
  Kiota-generated client (`client/`, committed, plus its own `vendor/` for module-mode
  consumers); `bambuddy-fs/` is the FUSE mount of Bambuddy's library over it
  (`internal/api` the client wrapper, `internal/fsys` the tree, cache, writes and the
  unsent queue, `internal/telemetry` its spans and metrics; README there). Its unsent
  writes are the only copy of a save, under the state directory, never the cache. `core/`
  is the API in Go (#7667): the areas it has, over Postgres, and a forward of the rest to
  Python (`internal/crud` the CRUD guard, `internal/<area>` the routes, such as
  `internal/labelprint`, the IPP client that sends label PDFs to CUPS, #7170, and
  `internal/librarysearch`, the native library's ranked search over pg_trgm, #7336, and
  `internal/settingscatalogue`, Bambu Studio's slicer settings read from its source, #6273,
  below; README there).
  Since #6949 K1 it also holds the inventory's base model: `internal/inventory` (`model`,
  `handlers`, `store`, `flow`, `activities`, `routes`, `modeldata`: the kinds, items, lots,
  units and moves, written by Temporal standalone activities, and the proof test of
  `docs/inventory-model/`), `internal/temporalx` (core's Temporal client and worker settings)
  and `internal/history` (the subscriber that writes the property and parameter history from
  the event stream). `internal/costing` answers a filament's cost per kg from its spools
  (the activity `inventory.Cost`, and the print dialog's `POST /api/v1/filament/use-costs`,
  `internal/usecost`, #10757), and `internal/pricebook` is the `price_book` subscriber
  that runs Python's price book import through `internal/libraryrun` when spools, spool
  types or price settings change (#9301). The Temporal SDK (`go.temporal.io/sdk`, `go.temporal.io/api`) is vendored
  in the root `vendor/` like every Go dependency, so `go work vendor` follows a bump.
  `fleetchat/` is the agent fleet chat library (MCP tools over a host's `Store` and `Bus`,
  imports nothing else from this repo; README there). `fleet/` is ScadBuddy's host of it,
  the image `ghcr.io/eh-homelab/scadbuddy-fleet`: `sbfleet` (a `Store` and the session registry's reads, `Registry`, over core's
  `…/crud/fleet/` routes and a `Bus` over the API's fleet change stream, with the `fleet`
  credential; it imports nothing from `core/`), `ghsecrets` (the "ScadBuddy Fleet" GitHub
  App's Actions secret writer, #8012: a token scoped to each write, a sealed-box `PUT`, and
  the secret's `updated_at`; it imports nothing else from this
  repo, so fleetd can reuse it), `ghrotate` (the GitHub secret worker, #8194: the same binary as
  its own process, chosen by `FLEETCHAT_ROTATOR_TOKEN_FILE` or `FLEETCHAT_ROTATOR_CREDENTIAL_FILE`, the only holder of the App's key; it also re-runs the workflow runs that failed on a usage limit, #8013), `ghwebhook` (the App's webhook receiver at
  `/github/webhook`, #8014: POST only, `X-Hub-Signature-256` first, installation events
  logged, counted and told to core) and the server binary (`/mcp`, `/api/sessions`, `/api/rotations`, `/api/continue`, `/api/channels`, `/api/messages`, `/healthz`, `FLEETCHAT_*` settings;
  README there).
  `fleetd/` is the fleet's machine service (#7987), a systemd user service on each Linux
  machine: `internal/discover` (the hashed machine id, live sessions from
  `<config dir>/sessions` and `/proc`, transcript paths by name only, git facts, the
  account uuid, the ended sessions under `projects/` and each session's files (#8612)),
  `internal/registry` (the client of core's `…/crud/fleet-rotator/machines` routes and the
  blob store's presigned PUT, a `fleet` PAT from `--token-file`, https only),
  `internal/report` (changed rows only, the live ones all every 5 minutes except a row core
  refused with 422, which waits until it changes),
  `internal/upload` (transcripts in line-ended chunks past core's offset, whole files by
  SHA-256, the backfill capped, an archived or refreshed session's files first once a newer full scan can answer for them, #11410, then the live ones', then a just-ended session's; what waits is a SQLite queue in `--state-dir`, #11763, with copies of small tmp files while core is down, #11769), `internal/watch` (inotify), `internal/update` (auto-update
  from signed releases, #8588), `internal/rotator` (transcript credential events and the
  login rotation over core's lease routes, a lease or a shared use, #7988, #7989; its state in `--state-dir`, never a
  token), `internal/tmux` (a session's tmux pane from `/proc`, the typed text, a new detached
  session, `/remote-control` after a rotation, over a `Runner` that tests fake, #9413),
  `internal/tmuxcmd` (core's command queue: list, claim, run, report; `adopt.go` brings a session
  into tmux, and never while its old process lives), `internal/remotecontrol` (a `claude remote-control`
  server in each folder a person listed, #11804), `internal/afterboot` (the sessions that ran before a
  reboot, opened again, #11817) and `internal/terminal`
  (live terminals, #11247: core's control socket, a viewer session that holds only the
  session's window, a tmux client of it in a PTY, and the stream of its bytes) and `internal/shell`
  (`fleetd shell`, the pane's program of a recorded shell, #11495: a PTY, its asciicast v3 recording
  streamed to core, never written to disk; its own process, so a fleetd release never ends it); README there.

## The settings catalogue (#6273)

`tools/go/core/internal/settingscatalogue` serves `settings-catalogue.json`, which
`Generate` reads from Bambu Studio's `PrintConfig.cpp`, `PrintConfig.hpp`, `Tab.cpp` and
`Preset.cpp` at the tag the root `Dockerfile` pins (`BAMBU_STUDIO_VERSION`). Those files
are committed under `testdata/bambu-studio/v<version>/`, so the build and the tests read no
network. The package's tests regenerate the JSON from them and fail when it differs, when its
version is not the pin, or when `testdata/bambu-studio/` holds another version. The go lane
runs on a `Dockerfile` change for this (`select-go.sh`).

`bambu-studio-bump.sh` does not refresh them: it runs no Go, and its PR is checked by hand
before it merges. After a pin bump, from the repo root:

```bash
v=$(sed -n 's/^ARG BAMBU_STUDIO_VERSION=//p' Dockerfile)
d=tools/go/core/internal/settingscatalogue/testdata/bambu-studio
git rm -rq "$d" && mkdir -p "$d/v$v"
for f in src/libslic3r/PrintConfig.cpp src/libslic3r/PrintConfig.hpp src/slic3r/GUI/Tab.cpp src/libslic3r/Preset.cpp; do
  curl -fsSL -o "$d/v$v/${f##*/}" "https://raw.githubusercontent.com/bambulab/BambuStudio/v$v/$f"
done
(cd tools/go/core && SCADBUDDY_UPDATE_SETTINGS_CATALOGUE=1 go test ./internal/settingscatalogue/ && go test ./internal/settingscatalogue/)
```

`Generate` refuses a form it cannot read (a new directive, key expression, condition or
field value) rather than drop a field; extend `source.go` for it, then regenerate.

After a pin bump the first `go test` fails even though it writes `settings-catalogue.json`: its
test binary embeds the JSON from before the rewrite, so `TestCatalogueIsOfThePinnedVersion` sees
the old version, and the `&&` stops the second run. Before you run the second `go test` on its
own, add the new version to `source_test.go` `printOptionCounts`. Count the literals of
`s_Preset_print_options` in the new `Preset.cpp` by hand, less the `HAS_PRESSURE_EQUALIZER`
block and the commented-out ones (#10934).

## fleetd releases (#8588)

`.github/workflows/fleetd-release.yml` publishes each main build of fleetd as the GitHub
release `fleetd-<sha7>`: `fleetd-linux-amd64`, `fleetd-linux-arm64` (`CGO_ENABLED=0`,
`-X main.version=<full sha>`), `SHA256SUMS` (first line `commit <full sha>`, then the
binaries' sums) and `SHA256SUMS.sig` (ed25519 over SHA256SUMS, raw 64 bytes, base64, by
`FLEETD_RELEASE_SIGNING_KEY`). The key is a secret of the environment `fleetd-release`,
whose deployment branch policy allows only `main`. It is never a repo secret. The `build`
job holds no secret and uploads the binaries as an artifact. The `release` job runs in that
environment: it checks the artifact's sha256 against `build`'s output, signs and publishes.
Running fleetds take the newest one (`internal/update`). They refuse it unless the signed
commit line is the release tag's commit, which is also the commit the compare API said is
ahead. arm64 here is a Go cross-compile on a hosted
amd64 runner, with no QEMU and no image, so the root "No CI job builds an arm64 image" rule
still holds. The run fails on an empty secret or one whose public half is not
`internal/update`'s `publicKey`; it never publishes unsigned. It runs on main only (a
branch release could pass fleetd's "ahead" check), one run at a time, and a re-run of a
published commit does nothing. A change to the paths in its `on.push.paths` (fleetd,
claudecreds, telemetry, `go.work`, `vendor/`) cuts a release, which every machine installs
within `--update-interval`.
  `claudecreds/` is a library for Claude Code logins (#7981): `ParseEntry` and `Tail`, the
  rate-limit and credential events in transcripts (#7988), and `ResetFromText`, the reset a
  usage-limit text names, in UTC or an IANA zone, held to the agent's
  `rate-limit-reset-vectors.json` with the TypeScript and Python ports (#7986), and
  `Rotate`, which replaces a config dir's login under Claude Code's own locks (#7989;
  README there).
  `pluginpkg/` is a library for Claude Code plugin packages, standard library only and
  importing nothing else from this repo, for Go programs outside ScadBuddy: the file list
  and content hash of `agent/src/plugins/packages/hash.ts`, the checks of `vet.ts` and
  `harness/plugins.ts` (`Vet`, each check with its own switch, all on by default), and the
  package's manifest, skills, commands, agents, hooks and MCP servers (`ReadPackage`;
  README there). Its tests, `agent/test/pluginPackageParity.test.ts` and the backend's
  hash test read `test-fixtures/plugin-package/`.
  `camera-mjpeg/` is the live camera's MJPEG server (#10736): one ffmpeg per printer over the
  camera edge's RTSP on localhost, shared by that printer's viewers, built into the root
  `Dockerfile`'s `camera-edge` image (stage `camera-mjpeg-build`), not an image of its own;
  core's `internal/cameralive` is its browser route (`docs/features/printer-cameras.md`,
  "MJPEG"). Its real-ffmpeg test skips without `ffmpeg` on `PATH`.
  `fleetdesktop/` is the Fleet's remote desktops (#11897): `scadbuddy-fleet-desktop`, which opens a
  desktop at a host and port over RDP or VNC and serves it as MJPEG, and `helper/deskview.c`, its C
  client over FreeRDP and libvncclient, one process per desktop. `tools/go/fleet/Dockerfile` builds
  both into the fleet image, so it is no image of its own (its command is under `cmd/`); README
  there. Its tests against real servers skip without a built `deskview` in `DESKVIEW`.
  `gooeypages/` is ScadBuddy's Gooey pages that run in the browser (#11784), and the printers' notices that core's `internal/devices` also runs for the phone (`GET /api/v1/devices/notices`, #11911): one Go program for the browser,
  `cmd/gooeypages`, compiled for `GOOS=js GOARCH=wasm` by `frontend/scripts/gen-gooey.mjs`
  (in the image, by the root `Dockerfile`'s `gooey-pages` stage), not an image of its own.
  Each page is a package that knows no browser (`printers/`: the status page in `printers.gooey`, the printers' notices for the web's bell and the phone in `notice.go`,
  the values from the API's JSON, and when it reads), so its tests run on Linux with
  `serve.Open`; only `cmd/gooeypages` touches `syscall/js` (`notice.go` has the JSON of a snapshot from `serve/browser`, which builds everywhere). A page has the signed-in person's
  own rights: it calls the API as the web page does and holds no credential. Its gooey and
  the frontend's `@wonderforgelabs/gooey-react` speak one contract, so move both in one
  change. Why these pages are not served from core, and why the phone's notices are: the served UI spec, §11.
  `telemetry/` is the OpenTelemetry setup every module uses (#7667): traces, metrics and
  logs over OTLP from the `OTEL_*` variables (off, at no cost, with no endpoint), the
  server and client HTTP wrappers, the slog bridge, the runtime and process metrics, and
  `pgxtrace` for pgx. A new Go service starts it with `telemetry.Start` and flushes it
  with `Shutdown`.

## See also

- The Go client is the exception to the root "Generated API files"; Go CI rules: root "CI and caching rules".
