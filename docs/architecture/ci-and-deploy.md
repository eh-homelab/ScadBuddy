# CI and deploy

A map of the GitHub Actions workflows and of the path an image takes to prod. The rules
(runners, caches, the buildx mirror, pins, required checks) are in the root
[`CLAUDE.md`, "CI and caching rules"](../../CLAUDE.md#ci-and-caching-rules) and
["PR conventions"](../../CLAUDE.md#pr-conventions); the operator's view of a deploy is
in [`README.md`, "Deploying"](../../README.md#deploying). This page does not repeat them.

All line numbers are for `main` at `67d7ff6` (2026-11-21).

## Images

One `Dockerfile` builds every image. `build-image.yml` publishes these stages to GHCR,
amd64 only:

| Dockerfile stage | Image | Entry | Matrix entry in `build-image.yml` |
|---|---|---|---|
| `runtime` (`Dockerfile:1087`) | `ghcr.io/eh-homelab/scadbuddy` | `tini` then `uvicorn --factory scadbuddy.main:create_app` (`Dockerfile:1105`, `:1131`); the same image runs the Python workers, the storefront and the intake worker with another command ([processes.md](processes.md)) | the `publish` matrix entry with `image: scadbuddy` (no `job`) |
| `agent` (`Dockerfile:237`) | `ghcr.io/eh-homelab/scadbuddy-agent` | `node --import ./dist/telemetry.js dist/main.js` (`Dockerfile:293`) | `agent` |
| `sandbox` (`Dockerfile:311`) | `ghcr.io/eh-homelab/scadbuddy-sandbox` | `node dist/sandbox/main.js` (`Dockerfile:370`), role `exec` or `egress` from `SCADBUDDY_SANDBOX_ROLE` (`Dockerfile:304-310`) | `sandbox` |
| `agent-durable` (`Dockerfile:377`) | `ghcr.io/eh-homelab/scadbuddy-agent-durable` | `python -m scadbuddy_durable` (`Dockerfile:439`) | `agent-durable` |
| `slicer` (`Dockerfile:555`) | `ghcr.io/eh-homelab/scadbuddy-slicer` | `scadbuddy-slicer` (`Dockerfile:609`) | `slicer` |
| `profile-fetch` (`Dockerfile:654`) | `ghcr.io/eh-homelab/scadbuddy-profile-fetch` | `tini` then the browser service by default (`Dockerfile:728-729`); the worker's Deployment runs `python -m scadbuddy.profile_fetch` ([processes.md](processes.md#profile-fetch-worker-and-browser)) | `profile-fetch` |
| `playwright-mcp` (#7027; after `67d7ff6`) | `ghcr.io/eh-homelab/scadbuddy-playwright-mcp` | `tini -s -- node /opt/scadbuddy-playwright-mcp/server.mjs`: `@playwright/mcp` with each MCP session's context built from the `X-ScadBuddy-Browser` header (`workers/playwright-mcp/`) | `playwright-mcp` |
| `camera-relay`, `camera-recorder`, `camera-edge` (after `67d7ff6`, #7328, #7330) | `ghcr.io/eh-homelab/scadbuddy-camera-relay`, `ghcr.io/eh-homelab/scadbuddy-camera-recorder`, `ghcr.io/eh-homelab/scadbuddy-camera-edge` | `tini` then the controller; each pod runs the image a second time as `mediamtx` ([processes.md](processes.md#camera-relay-and-recorders)) | `camera-relay`, `camera-recorder`, `camera-edge` |
| `tools/go/core/Dockerfile` (#7667; after `67d7ff6`) | `ghcr.io/eh-homelab/scadbuddy-core` | `scadbuddy-core`, the API in Go, run as the `core` container in the API's pod | `core` |

`openscad-lsp` (`Dockerfile:767`) and `libraries` (`Dockerfile:829`) are internal stages
copied into `app`; `test` (`Dockerfile:1007`) is the CI image. Only the API's
image (`scadbuddy`) gates the workflow: every other image is `continue-on-error`.

The Go CLIs are published by `build-go-image.yml`, one image per `tools/go/*` module with
a `main.go`, except core (`build-go-image.yml:46`, `:133`), as
`ghcr.io/eh-homelab/scadbuddy-<module>`. Nothing in this repo deploys them
([`tools/go/CLAUDE.md`](../../tools/go/CLAUDE.md)). `build-go-image.yml` skips
`tools/go/core`: `build-image.yml`'s `core` entry publishes `scadbuddy-core` with every
build, and the deploy pins it (#7667).

The phone app's APK is published by `build-app.yml` (#8376) on a push to main that changes
`app/`: a `FROM scratch` image (`app/Dockerfile`) with only `/scadbuddy.apk` and its SHA-256,
as `ghcr.io/eh-homelab/scadbuddy-app` (`sha-<7>`, `latest`). Nothing deploys it
([`app/CLAUDE.md`](../../app/CLAUDE.md)).

## How an image reaches prod

```mermaid
sequenceDiagram
    participant Main as push to main
    participant BI as build-image.yml
    participant GHCR
    participant DM as deploy-main.yml
    participant DR as deploy.reusable.yml
    participant CL as eh-homelab/clusters
    participant Argo as Argo CD
    Main->>BI: push (or v* tag)
    BI->>GHCR: 6 images, tags main, sha-<7>, version
    BI-->>DM: workflow_run completed (main only)
    DM->>GHCR: digest of scadbuddy:sha-<7>
    DM->>DR: digest, version, revision
    DR->>GHCR: agent, agent-durable, slicer, sandbox, profile-fetch, playwright-mcp, fleet, core, camera-recorder, camera-edge digests
    DR->>CL: PR on deploy/scadbuddy, image@sha256 pins, auto-merge armed
    CL->>Argo: merge (after clusters' own checks)
    Argo->>Argo: sync the scadbuddy Application
```

1. `build-image.yml` runs on a push to `main`, a `v*` tag or a dispatch, never on a PR. It tags
   every image `main` and `sha-<7>`, and every image but cups also `{{version}}` and
   `{{major}}.{{minor}}`; cups gets its own `1.0.N` instead (`.github/scripts/cups-version.sh`).
2. `deploy-main.yml` runs on the `workflow_run` of a successful `main` build
   (`.github/workflows/deploy-main.yml:25-29`, `:45-48`), resolves the API image's digest
   (`:67-77`) and calls the reusable deploy (`:82-89`). Disabling this workflow switches
   continuous deploy off ([README](../../README.md#switching-continuous-deploy-off)).
3. `deploy-release.yml` runs when a release is published (`deploy-release.yml:19-21`),
   waits for the tag's image (`:73-108`), calls the same reusable deploy (`:113-120`) and
   records the deploy in the release notes (`:143-184`).
4. `deploy.reusable.yml` is the one deploy mechanism. It checks out
   `eh-homelab/clusters` (`deploy.reusable.yml:117`) with the runner App's token and
   rewrites each image line to `image@sha256:digest`, plus the version, revision and
   source annotations (`:666-672`), in the API manifest (required) and, where they exist,
   the render, print, projects, storefront, intake, agent-worker, agent-durable, slicer,
   sandbox, profile-fetch and playwright-mcp manifests (`:116-158`, `:924-1030`; the
   playwright-mcp pin in `applications/scadbuddy/playwright-mcp.yaml` since #7546). It also
   pins the `core` image line in the API manifest once that manifest names it (#7667); a
   build with no core image keeps the pin and warns. The fleet chat server's pin in
   `applications/scadbuddy/scadbuddy-fleet.yaml` (#7903) moves the same way, but its image
   comes from `build-go-image.yml`, only for a push that touches Go, so it is looked up
   once with no wait, and a build with no fleet image keeps the pin. The camera recorders
   and live edge (#7997) are pinned in `applications/scadbuddy-camera/camera-recorder.yaml`
   and `camera-edge.yaml`, a directory of their own. Each file must have at least two image
   lines (every container, MediaMTX and the controller among them, runs one image), all
   equal. Each line moves, and so does the comment that names the API build ("the build of
   the API's sha-<7>"); the step then checks that every line moved. The
   `camera-*` jobs are continue-on-error, so a build with no image for a part keeps that file's
   pins and warns. Each camera image carries the label `io.scadbuddy.camera.inputs`, a hash
   of what it runs (`.github/scripts/camera-inputs.sh`: the `scadbuddy` modules the three
   processes import, `pyproject.toml` and `uv.lock`, the part's MediaMTX config and the
   Dockerfile's camera stages). The image copies all of `backend/scadbuddy` and carries
   build labels, so its digest moves with every build. When the new image's hash equals the
   pinned image's, the deploy keeps that file's pins with a notice, and no recorder or edge
   pod restarts. Before that, each of the 21 deploys from 22:00 to 06:20 UTC on 2026-11-26/27
   restarted them (measured on prod, #8191). The deploy never moves the camera relay: a restart of the relay that
   leads moves its lease and cuts every printer's recording briefly (#8717), so its pin in `camera-relay.yaml` moves by
   hand, in a reviewed clusters PR, when its code or MediaMTX changes (camera spec §6.1).
   The final check accepts any relay pin in that file and in no other. Where clusters keeps a
   copy of `deploy/grafana`, it replaces that copy with the files at the deployed revision
   and writes the revision into its `.revision` file (`:818-831`, `:997`). It fails on any `ghcr.io/eh-homelab/scadbuddy*` reference
   it did not pin under `applications/scadbuddy/`, `applications/scadbuddy-camera/` or the
   overlay's directory (`:1044-1071`), then opens or replaces the PR on the fixed branch
   `deploy/scadbuddy` and arms auto-merge (`:1085-1206`). Runs share one concurrency
   group that is never cancelled (`:174-189`).
5. Once the PR merges, Argo CD syncs the `scadbuddy` Application. A workflow in
   eh-homelab/clusters then checks `/healthz` for the pinned revision. Nothing in this
   repository talks to the cluster (`deploy.reusable.yml:69-74`).

How to cut a release, read a deploy or deploy by hand:
[README "Cutting a release"](../../README.md#cutting-a-release),
["Reading a deploy"](../../README.md#reading-a-deploy),
["Manual fallback"](../../README.md#manual-fallback).

## CI lanes (`ci.yml`)

`ci.yml` runs on PRs, the merge queue, pushes to `main`, a weekly schedule and dispatch
(`.github/workflows/ci.yml:48-67`). The required check is its `summary` job, **CI
Summary**, which needs every job except `lfs-fixtures` and `dispatch-review`
(`ci.yml:2670-2674`). Lane selection (`layout`,
`select-lanes.sh`, `go-select`) is described in
[`CLAUDE.md`](../../CLAUDE.md#ci-and-caching-rules).

| Lane | Jobs (`ci.yml`) | What it covers | Area notes |
|---|---|---|---|
| layout | `layout` (`:99`) | reads the changed paths and picks the lanes | root `CLAUDE.md` |
| lint | `lint` (`:199`) | actionlint, hadolint, shellcheck, the `lint-*.sh` scripts and every `.github/scripts/*.test.sh`, including the deploy workflow's shell tests (`:317`, `:322`) | root `CLAUDE.md` "Workflow/Dockerfile lint" |
| markdown | `markdown` (`:457`) | markdownlint-cli2 over `docs/**/*.md` and each `CLAUDE.md` and `AGENTS.md` outside `vendor/` (`.markdownlint-cli2.jsonc`); on a docs-only change (`docs_only`, `select-lanes.sh`) the only job that checks it | root `CLAUDE.md` "CI and caching rules" |
| frontend | `frontend` (`:447`), `frontend-unit` (`:515`), `frontend-e2e` (`:575`), `frontend-e2e-split` (`:696`) | lint, typecheck, build and vitest when lane `frontend` selects them (frontend code or deps, the backend's API spec, `models/`, `test-fixtures/`); the Playwright shards on every change but a docs-only one | [`frontend/CLAUDE.md`](../../frontend/CLAUDE.md) |
| agent | `agent` (`:747`) | the agent's tests; builds the `agent` (`:850`), `sandbox` (`:899`) and `playwright-mcp` (#7027) targets; only when lane `agent` selects it (agent code or deps, the backend's API spec, `plugins/`, the Dockerfile) | [`agent/CLAUDE.md`](../../agent/CLAUDE.md) |
| agent_durable | `agent-durable` (`:936`) | builds the `agent-durable` target (`:1012`) | [`agent-durable/CLAUDE.md`](../../agent-durable/CLAUDE.md) |
| image | `image` (`:1045`) | builds `test` and `runtime`, a container smoke test, the real-backend e2e, on every change but a docs-only one; the backend checks (ruff, mypy) only when lane `backend` selects them | [`backend/CLAUDE.md`](../../backend/CLAUDE.md) |
| backend | `lfs-fixtures` (`:1411`), `backend-pytest` (`:1443`), `backend-pytest-split` (`:1693`) | pytest in groups against Postgres and Temporal | [`backend/CLAUDE.md`](../../backend/CLAUDE.md) |
| backend_migrations | `backend-migrations` | the tests that read the migration list or the catalogs, in place of the `backend` lane when a change adds only migrations of tables no Python code names (`select-lanes.sh`, `migrations-off-python.sh`) | root `CLAUDE.md` "CI and caching rules" |
| models | `models` (`:1797`) | `verify-models.sh` over the changed templates on the `base` stage | [`models/CLAUDE.md`](../../models/CLAUDE.md) |
| go | `go-select` (`:1941`), `go` (`:1964`, calls `go-module-ci.yml`) | gofmt, vet, build, `test -race`, vendor drift, CLI images | [`tools/go/CLAUDE.md`](../../tools/go/CLAUDE.md) |
| rust | `rust` (`:1976`), `slicer-image` (`:2053`) | the Rust workspace and the `slicer` target | [`workers/rust/CLAUDE.md`](../../workers/rust/CLAUDE.md) |
| android | `android` (`:2244`) | the phone app's tests (`app/ScadBuddy.Tests`) and its .NET MAUI Android build (`app/`), JDK 17; selected by `app/`, `ci.yml` and the selector only | [`app/CLAUDE.md`](../../app/CLAUDE.md) |
| profile-fetch | `profile-fetch-image` (`:2112`) | the profile-fetch site tests in the `test` stage | [`backend/CLAUDE.md`](../../backend/CLAUDE.md) |
| image | `camera-image` (after `67d7ff6`, #7328) | builds the `camera-relay`, `camera-recorder` and `camera-edge` targets, checks MediaMTX, `curl`, `TZ`, the refusals and the relay's and the edge's read users | [`docs/features/printer-cameras.md`](../features/printer-cameras.md) |
| freshness | `freshness` (`:2255`), `go-client` (`:2642`) | the generated API files ([data.md](data.md#generated-api-files)) and the Go client | root `CLAUDE.md` "Generated API files" |
| review | `dispatch-review` (`:2837`) | dispatches `claude-review.yml` ([ci-kit](https://github.com/WonderForgeLabs/ci-kit)), which posts the `claude-review` status | root `CLAUDE.md` "PR conventions" |

Outside `ci.yml`:

- `hot-path-e2e.yml` builds `runtime`, `test` and `slicer` and runs the real stack
  (`e2e-stack/run.sh --mode both`, then `--auth`) on PRs touching `e2e-stack/**` or
  `backend/**` (a `CLAUDE.md` or `AGENTS.md` aside), weekly and on dispatch
  (`.github/workflows/hot-path-e2e.yml:29-40`,
  `:196-202`). It is not part of CI Summary. See
  [`e2e-stack/CLAUDE.md`](../../e2e-stack/CLAUDE.md).
- `merge-queue-review.yml` carries the `claude-review` verdict onto a merge-queue commit.
- `ai-evals.yml` runs the agent's live evals on dispatch only ([`docs/ai/evals.md`](../ai/evals.md)).

## Scheduled and bot workflows

| Workflow | Trigger | Does |
|---|---|---|
| `openscad-bump.yml` | daily | opens a PR moving the OpenSCAD nightly, with auto-merge on |
| `bambu-studio-bump.yml` | weekly | opens a PR moving the pinned Bambu Studio release to the newest stable one (never auto-merged, #8325) |
| `postgres-pin.yml`, `rust-toolchain-pin.yml`, `harness-pin.yml` | weekly | check pinned digests and SHAs against upstream |
| `link-check.yml` | weekly, dispatch | lychee over `docs/`, `README.md`, every `CLAUDE.md` and `SKILL.md` |
| `ghcr-cleanup.yml` | monthly | prunes untagged versions of the `scadbuddy` package only (`ghcr-cleanup.yml:63`) |
| `release-drafter.yml` | push to main, PRs | drafts the release notes and labels PRs by title |
| `claude.yml`, `issue-intake.yml` | comments, issues | the `@claude` bot (ci-kit's `claude-bot`), issue triage (`issue-intake.yml` is generated by the project-ops plugin; its settings are `.github/issue-intake/config.json` and `repo.md`) |
| `review-hold.yml` | the label `must-read-comments-do-not-merge-yet` added or removed | grades the PR's review again, so that the label holds the merge at once (a PR from a fork: at its next review) |
| `pr-follow-up-issues.yml` | a merge, a label | files a PR's open review findings as one `pr-feedback` issue |
| `review-remediate.yml` | dispatch by the merge gate | applies a review's docs and mechanical fixes to the PR branch (#8757) |
| `vendor-autofix.yml` | Dependabot gomod PRs | regenerates `vendor/` |
| `cancel-pr-workflows.yml` | PR closed | cancels its runs |

## Observability

- Seven Grafana dashboards live in [`deploy/grafana/`](../../deploy/grafana/) as ConfigMaps
  (`deploy/grafana/kustomization.yaml:33-89`); see
  [`deploy/CLAUDE.md`](../../deploy/CLAUDE.md). `lint-dashboard.sh` checks them in the
  `lint` job.
- Traces: the API, the Python workers, the agent and the slicer export OTLP when the
  standard `OTEL_*` variables are set; browser spans are relayed through the API.
  scadbuddy-core, scadbuddy-fleet, bambuddy-fs and the slicer also export metrics and logs over OTLP
  (`tools/go/telemetry`, `workers/rust/crates/sb-temporal`); the API and the Python
  workers export metrics (`backend/scadbuddy/core/metrics_push.py`), and so does the agent, the
  Temporal SDK's among them (`agent/src/telemetry/signals.ts`).
  See [README "Tracing"](../../README.md#tracing-988).
