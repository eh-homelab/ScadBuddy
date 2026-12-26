# ScadBuddy — notes for agents

Self-hosted OpenSCAD customizer that sends multi-colour 3MFs to Bambuddy. The design,
and the measured facts it rests on, are in
`docs/superpowers/specs/2026-09-22-scadbuddy-design.md` (§3 is the verified-facts list);
the print dialog is `docs/superpowers/specs/2026-09-24-print-flow-design.md`; template-owned
UIs and pipelines on Temporal, the blob store and Arrange are
`docs/superpowers/specs/2026-09-27-template-pipelines-design.md`.
Deployment is described in `README.md` ("Deploying").

## Where the notes are

This file holds the repo-wide rules. Each area keeps its commands and layout in a
CLAUDE.md of its own, which Claude Code reads when it works on files there:

- `backend/CLAUDE.md`: backend commands and tests (Postgres, Temporal, LFS fixtures, xdist, pytest-split), and the layout of `backend/scadbuddy/` (render, meshmodel, workflows, flows, operations, slicing, printers and the hot path, store, worker, bambuddy, library, tracing, components, activity, orders).
- `frontend/CLAUDE.md`: frontend commands, Playwright e2e, and the layout of `frontend/src/` (mocks, tracing, template-owned UIs).
- `agent/CLAUDE.md`: the agent service's commands, tests and evals, the vector fixtures, and its layout (runtime, routes, harness, tools, database, Temporal, gate, payloads, workspace, plugins, built-ins).
- `agent-durable/CLAUDE.md`: the Python agent parts' commands and layout.
- `tools/go/CLAUDE.md`: the Go workspace's commands, the Go client generator, the toolchain pin, and the modules.
- `workers/rust/CLAUDE.md`: the Rust workers' commands, toolchain and crates.
- `e2e-stack/CLAUDE.md`: the real-stack e2e runs (login and native hot path) and the stack's layout.
- `models/CLAUDE.md`: the template checks (`verify.sh`, the `models` job) and the bundled models.
- `deploy/CLAUDE.md`: the Grafana dashboards and the browser pods' security profiles (`deploy/security/`).
- `plugins/CLAUDE.md`: ScadBuddy's Claude plugin.
- `app/CLAUDE.md`: the phone app (.NET MAUI, Android): its build, layout and rules.
- `docs/architecture/` (and `docs/features/`): the system map: processes, data, Temporal workflows, frontend, agent, CI and deploy, one page per feature, and where the code has drifted from the specs.

## Cloud sessions
A Claude Code cloud session (`CLAUDE_CODE_REMOTE=true`) starts from a fresh clone, on a
machine without the packages and tools the areas' commands need. `.claude/cloud-setup.sh`
installs them, and `.claude/settings.json` runs it when a session starts or resumes. **A
thread of a Claude project does not run a repo's hooks**
([docs](https://code.claude.com/docs/en/claude-projects#what-threads-pick-up-from-your-repositories)),
so there, run it yourself before the first command:

```bash
.claude/cloud-setup.sh
```

It names what it could not install, and does nothing on any other machine
(`.claude/cloud-setup.test.sh` checks both). It holds no version: it reads `ci.yml`,
`workers/rust/rust-toolchain.toml`, `go.work` and the lockfiles, so move a pin there. It leaves these out:
- Postgres: start Docker with `(dockerd >/tmp/dockerd.log 2>&1 &)`, then the container that
  `backend/CLAUDE.md` "Commands" names. Without it most of the API's tests skip.
- The MakerWorld fixtures (Git LFS): `backend/CLAUDE.md` says when to pull them.
- OpenSCAD, which is only in the image, Playwright's browsers, and the .NET SDK with the
  Android workload (`app/CLAUDE.md`).
- The Temporal test server that `agent/test/sessionGate.temporal.test.ts` downloads from
  temporal.download. An environment's default network access did not reach that host
  (measured in a cloud session, 2026-12, #11974), so there the file fails.

## Database access (#5295)

Only the CRUD service (today's API process) gets SQL access. No untrusted code can ever
reach the database. Every other process (the render, print and projects workers, the
agent services, agent-durable) is an HTTP client of the CRUD service, with a short-lived
service credential (PR #5211). The owner decided this on 2026-11-05.

- One exception (the owner, 2026-11-25, #7667): `tools/go/core`, the API's move to Go, is a
  second database client with the API's own role while the move lasts. It runs no untrusted
  code. No other process may be one.
- Never add a new database client, a read or write of another service's tables, or a
  cross grant. A role per caller in one database is not a boundary: a table owner's
  triggers, rules, defaults and builtin-shadowing functions run with the other role's
  privileges (the review of PR #5287, closed).
- Never run untrusted code (template Python, openscad, Claude Code tools, plugin code) in
  a pod that holds a database secret.
- New data that crosses services goes through a CRUD route that requires a service
  credential from its first PR.
- Retiring a caller's role goes in this order. First add it to `auth/revoke.py`
  `RETIRED_ROLES` (the API revokes at every start) and deploy. On prod, check that it has
  0 rows in `information_schema.role_table_grants`, owns 0 relations and has 0
  `pg_stat_activity` sessions. Only then set `ensure: absent` in eh-homelab/clusters
  `cnpg-cluster.yaml`, delete its `onepassworditem-*-db.yaml`, and archive the 1Password
  item (#5298; how to read prod: `deploy/CLAUDE.md` "Prod checks").

Only the API holds a Postgres secret now. #5299 is done: the agent sidecar and the agent
worker have no SQL client and read no KEK; they reach the `ai_*` tables only through the API's
CRUD routes, need a service-credential proof to start, and ignore `SCADBUDDY_DATABASE_URL` and
`SCADBUDDY_SECRET_KEY_FILE` (and `_PREVIOUS_FILE`) with a warning. eh-homelab/clusters#3965
took both out of their containers and dropped their old role `scadbuddy_agent`, which the API
still revokes at every start where it exists; agent-durable mounts neither. Measured
2026-11-22 after that sync: in `kubectl -n bambuddy get deploy`, only the `scadbuddy`
container names `SCADBUDDY_DATABASE_URL`; CNPG's `managedRolesStatus` lists `scadbuddy_agent`
`reconciled`, and the API pods started after it log no "a retired caller's role still exists"
line for it. The render, print and projects workers hold none: #5298 is done,
and prod has no `scadbuddy_render`, `scadbuddy_print` or `scadbuddy_projects` role and no
database secret in those pods (measured 2026-11-14, after eh-homelab/clusters#3555,
#3566 and #3578). The API still revokes those roles at every start where they exist; the
agent revokes nothing since #6501. Template Python still runs in the render
worker's pod, which holds no database secret now but holds its credential (`crud.render`, and
`crud.blobs` since #8584) and the S3 keys (no Bambuddy key since #7882). Do the rest in this order: #5297 (authenticate `/api/v1/internal/*`; never `enforce` on prod, the owner's decision
of 2026-11-17), #5296 (untrusted code out of
pods with a database secret: openscad and `openscad-lsp` still run in the API's), then eh-homelab/clusters#3182 (the network). The evidence and the zones
are in [docs/security/trust-boundaries.md](docs/security/trust-boundaries.md).

## Commands (what CI runs)

Each area's commands are in its own CLAUDE.md (see "Where the notes are").

### Generated API files

Generated API files (#492): `backend/openapi.json`, `frontend/src/api/schema.d.ts` and
`agent/src/api/schema.d.ts` are gitignored and never committed. In frontend and agent,
`pnpm gen:api` (`scripts/gen-api.mjs`) exports the spec with uv, then writes the
client. `typecheck`, `test` and (in the agent) `build` run it first, so both packages need
uv and the backend tree. With `SCADBUDDY_OPENAPI_JSON` set, it reads that spec and skips
the export. That's how the Dockerfile's `frontend` and `agent-build` stages use the spec
from its `api-spec` stage. Both scripts make a defaulted property optional when only
request bodies reach its schema, with the shared `scripts/gen-api-request-defaults.mjs`
(#6602, #6660; test `agent/test/genApiRequestDefaults.test.ts`), which both stages copy to
`/src/scripts/`. The frontend's `gen:api` also writes
`src/storefront/api/schema.d.ts` (gitignored) from the storefront edge's spec
(`export_openapi --storefront`, `backend/storefront-openapi.json`, gitignored), or from
`SCADBUDDY_STOREFRONT_OPENAPI_JSON` when it is set (#5282). It also writes `src/api/eventKinds.json`
(gitignored), the event kind catalog from `EventTiming`'s `x-sb-event-kinds`, `src/api/eventLibrary.json`
(gitignored), the event library from its `x-sb-event-library`, and `src/api/settingDocs.json`
(gitignored), every setting's label and help from the spec's `SettingsView.docs` default, which the
mocks serve (#887; the text lives only in `backend/scadbuddy/core/setting_docs.py`). A frontend vitest run outside `pnpm test` (`pnpm exec vitest
<file>`) needs `pnpm gen:api` first, or `SCADBUDDY_OPENAPI_JSON` set, because some unit
tests read bounds from the exported spec (`components/settings/Printers.test.tsx`
`specAccessCodeMax`, #4502). The `freshness` job no longer commits anything. It checks
that two exports are byte-identical, checks the committed msw worker, and posts the API
diff against main as one PR comment, edited in place. The msw worker
(`public/mockServiceWorker.js`) stays committed; regenerate it after an msw bump:

```bash
cd frontend && pnpm exec msw init public --save   # --save, or it prompts and dies with no TTY
```

The Go client `tools/go/scadbuddy-client/client` is the one exception: committed (a
vendored Go module must build offline), regenerated by `scripts/generate-go-client.sh`
(Kiota's pinned image; it deletes the folder first), checked and auto-fixed by the
`freshness` job.

The Go client's generator and checks: `tools/go/CLAUDE.md`.

### Workflow/Dockerfile lint

Workflow/Dockerfile lint (the `lint` job): actionlint, hadolint with `.hadolint.yaml` and
shellcheck over every tracked script outside `vendor/`, all through `WonderForgeLabs/ci-kit/lint`, `lint-verify-labels.sh`,
`lint-dashboard.sh` (the Grafana dashboard, #988; it needs `KUSTOMIZE` pointing at
kustomize v5.8.1, which the job downloads and checks by sha256 because ArgoCD's
repo-server runs that version, measured 2026-11-18 after eh-homelab/clusters#3740), `lint-base64-images.sh` (#2479: no image is built as
base64 in JSON or text outside its allowlisted Messages API boundaries; images move as
blobs and `{name, mediaType}` pointers), `lint-action-pins.sh` (#8482: every `uses:` of
another repository in `.github/workflows/` names a full 40-character commit SHA; by convention the tag goes in a trailing comment, which Dependabot
updates), and the `.github/scripts/*.test.sh` suites. Every
`docker run` in a `verify.sh` must carry
`--label "scadbuddy-verify=${SCADBUDDY_VERIFY_LABEL:-local}"` (Python:
`"--label", "scadbuddy-verify=" + os.environ.get("SCADBUDDY_VERIFY_LABEL", "local")`) on
the same line: `verify-models.sh` reaps a timed-out template's containers by it (#302).

The template checks and the `verify.sh` label rule's runner: `models/CLAUDE.md`.

## Layout

Each area's layout is in its own CLAUDE.md (see "Where the notes are").

## Migrations (#491)

Both schemas keep one file per migration, named by UTC timestamp plus a slug, and the
API applies both at its start (#5299 D6): `backend/scadbuddy/migrations/` (ledger
`scadbuddy_migrations`, `render/pg_store.py` `migrate`), then the agent's
`backend/scadbuddy/migrations_agent/` (ledger `ai_migrations`, `render/agent_migrations.py`
`migrate_agent`, under the agent's old advisory lock "SCADAGNT"). The agent has no SQL
client and reads no ledger (#5299 step 12). The agent's tests migrate with their own runner,
`agent/test/support/migrations.ts`, and list the files in
`agent/test/support/expected-migrations.json`, so a new agent
migration is a file in `migrations_agent/` plus its entry there
(`UPDATE_EXPECTED_MIGRATIONS=1 pnpm exec vitest run test/schema.test.ts`, which also checks
that the API's runner and the tests' runner read the files alike). To add one, create a NEW file named
`$(date -u +%Y%m%dT%H%MZ)_<slug>.sql` (slug `[a-z0-9_]`) and edit nothing else (an agent
file adds its entry to `expected-migrations.json` too). Never
edit, rename or remove a merged file; the agent's ledger keeps each applied file's
sha256, and the API stops at start on a mismatch (`AgentMigrationChecksumError`). At
start every file not yet in a ledger is applied, in timestamp order, under that ledger's
advisory lock; that includes a file OLDER than ones already applied (a branch that
merged late), so a migration may depend only on files already on main. The pre-#491
positional entries are frozen as `LEGACY_VERSIONS` / `AGENT_LEGACY_VERSIONS`; a ledger
still keyed by position is rewritten to file ids once, and a positional row main never
had (a dev database that ran an unmerged branch's entry) stops the start with
`MigrationLedgerError` / `AgentMigrationLedgerError` rather than being guessed at.

The backend's migration files and its settings tables: `backend/CLAUDE.md`.

## Verified OpenSCAD facts (do not re-derive; re-measure if the base image moves)

- Base image is a pinned dated nightly, `openscad/openscad:dev.2026-12-21@sha256:…`
  (tag plus index digest; the only stable release, 2021.01, has no Manifold). The
  Dockerfile also asserts `OPENSCAD_VERSION` (currently 2026.12.21). Bump
  deliberately: re-verify spec §3 against the new build, then change the tag,
  digest and `OPENSCAD_VERSION` in the same commit. The daily `OpenSCAD Bump`
  workflow (`openscad-bump.yml`) opens that PR when a newer nightly exists; its CI
  is the re-verification, and the workflow turns on auto-merge, so the PR merges
  once `CI Summary` and `claude-review` pass (owner, 2026-12-14).
- **No Python in the base image.** The Dockerfile `apt install`s `python3` and uv
  provides 3.12. Do not switch to a Python base with OpenSCAD installed beside it —
  the facts below were measured on this exact image.
- `openscad -o model.param model.scad` exports the customizer schema as JSON.
  `// color` and `// font` annotations are *not* typed by OpenSCAD; ScadBuddy overlays
  them by scanning the source.
- `--backend=Manifold -o out.3mf` emits one object with `<basematerials>` and a
  per-triangle material index (`p1`). Ignore the `displaycolor` alpha byte (written
  as `00`).
- Splitting by `p1` gives *open* meshes wherever colours touch — fine for the preview
  only. Closed parts come from re-rendering once per colour with a wrapper that
  shadows the builtin `color` module (`render/solids.py`). `--enable=lazy-union`
  loses colour attribution; do not use it.
- `openscad --version` writes to stderr.
- Fonts: there is no family "Lobster" in the image, only "Lobster Two"; a missing
  family silently falls back to DejaVu and changes the geometry.
  Fonts named only inside a library checkout are not mirrored to render workers on
  a remote store (`store/fonts.py` `wanted_families`); pass such a font as a
  parameter or name it in the template's own source.
- Bambu Studio only reads `project_settings.config` if the 3MF claims
  `Application: BambuStudio-…`, and then segfaults unless five options are present
  (spec §3). Keep them.

## Bambuddy iframe facts

- Bambuddy has no plugin system. ScadBuddy is added as an External Link with
  `open_in_new_tab=false`, which Bambuddy renders in a sandboxed iframe at
  `/external/{id}` with `sandbox="allow-scripts allow-same-origin allow-forms
  allow-popups allow-popups-to-escape-sandbox"` (verified in the 1.2.5.5 bundle).
- Downloads (`frontend/src/lib/embed.ts`): the sandbox has no `allow-downloads`, so
  Chromium silently drops a download started in the frame, `target=_blank` or not.
  When embedded, `downloadBlob` opens a blank popup first (it escapes the sandbox via
  `allow-popups-to-escape-sandbox` and is same-origin via `allow-same-origin`, so it can
  use the frame's blob URL), fetches the file as a blob, and clicks the download anchor
  in the popup. The popup is opened before the fetch, while the click still permits it.
  A blocked popup, or one closed before the file loaded, is an error the user sees
  (`DownloadBlockedError`, `DownloadWindowClosedError`), never a fallback to the
  frame's own anchor, which would fail silently.
  `e2e/downloads.spec.ts` checks this in a replica of the frame.
- Deep links to Bambuddy use `window.open(..., '_blank')` when embedded.
- Full screen (`frontend/src/lib/useFullscreen.ts`): a cross-origin iframe gets the
  Fullscreen API only with `allow="fullscreen"`, which Bambuddy is not known to set;
  where it is refused (`document.fullscreenEnabled` is false, or the request is
  rejected) the full-screen view covers the frame instead.
- The assistant (the agent's `/api/v1/ai/*`, including its WebSockets `/api/v1/ai/chat` and,
  for the browser bridge, `/api/v1/ai/bridge`)
  is reached on ScadBuddy's own origin: the ingress routes those paths to the agent
  sidecar (AI spec §4.2, `docs/ai/operating.md` §1.1). The sandbox's
  `allow-same-origin` is what keeps the frame's `Origin` ScadBuddy's own, and the agent's
  origin allowlist requires that. This is inferred from the sandbox attribute above and
  has not been exercised inside a live Bambuddy.
- The API key never reaches the browser; every Bambuddy call is server-side. Each
  client call declares its scope (`bambuddy/errors.py` `Scope`) so a 401/403 names it.

## CI and caching rules

- Every job runs on `ubuntu-latest`. The repo is public; never move a job onto the
  self-hosted `clusters-runner*` pools (fork PRs would run code on the LAN).
- **Never use the buildx `type=gha` cache on a self-hosted pool** — it fails the build
  there. It is used on the hosted runners in `ci.yml` and `build-image.yml`.
- Node major is pinned in both the Dockerfile and `ci.yml` (`24`); change them
  together, LTS (even) majors only. That covers the Dockerfile's `frontend` and three
  `agent*` stages and the `markdown`, `frontend`, `frontend-unit`, `agent` and `freshness` jobs.
  `frontend/pnpm-workspace.yaml` and `agent/pnpm-workspace.yaml` must be copied into
  the Docker build (they hold `allowBuilds`; the agent's declines msw's install script).
- `@anthropic-ai/claude-agent-sdk` is pinned exactly in `agent/package.json`, and the
  lockfile pins the Claude Code binary it bundles. The image build checks that the
  binary reports the version the SDK declares (`agent/src/check-cli-version.ts`), so
  no second pin moves with a bump (#1540). A bump still changes the harness under
  every query: the `*.e2e`/`*.sdk` tests run the real binary, and a "measured on"
  note is re-dated only when what backs it was re-checked. A new field on a transcript
  entry fails `agent/test/durableImport.sdk.test.ts`'s field check; its comment says how
  to read and fix that (#8064).
- The `agent` jobs in `ci.yml` and `build-image.yml` use the buildx `type=gha` cache
  with `scope=agent`, so they do not overwrite the backend image's cache index.
- `build-image.yml` builds every image in one matrix job, through `WonderForgeLabs/ci-kit/image`:
  an image is one entry under `include`, and "the `slicer` job" is the job of that entry.
- Every `docker/setup-buildx-action` step, and the `buildx` part of every `ci-kit/image` step, sets `driver-opts:
  image=mirror.gcr.io/moby/buildkit:buildx-stable-1` (#3370): Docker Hub refuses some
  anonymous pulls from hosted runners, which failed jobs before any test ran. A new
  buildx step needs it too. The tag floats with buildx's own default; nothing would
  bump a digest pinned there. Each step also gives its daemon a `buildkitd-config-inline`
  `[registry."docker.io"] mirrors = ["mirror.gcr.io"]` (#4012), so the Dockerfiles'
  Docker Hub bases come through the mirror while the Dockerfiles keep their plain
  references for Dependabot and `openscad-bump.yml` (BuildKit falls back to Docker Hub
  for an image the mirror lacks; the pinned digests matched on both on 2026-10-19,
  `docker buildx imagetools inspect`). `lint-buildx-mirror.sh` checks both. The
  workflows' `postgres:18` service containers (the major prod's `scadbuddy-db` runs, #4760) are `mirror.gcr.io/library/postgres:18`;
  a service container has no such fallback, so a tag the mirror lacks fails the job.
  So they are pinned by digest, `mirror.gcr.io/library/postgres:18@sha256:…`, all one
  digest, as is `e2e-stack/compose.yaml`'s (#4729: the moving tag once reached a layer the mirror answered `unknown blob`
  for, and every backend job failed). `postgres-pin.sh` checks the pins in the `lint`
  job; with `--check`, the weekly `postgres-pin.yml` checks that the mirror holds every
  blob of the pin's amd64 image and fails when `18` has moved, saying whether the mirror
  holds the new digest's blobs yet. Move every pin together, only once it does.
- The repo's Actions cache has a ~10 GB ceiling, and it is full (9.9 GB on 2026-09-30,
  almost all `buildkit-blob`): GitHub evicts the least recently used entries. A new
  `type=gha` scope should use `mode=min` unless it needs its intermediate stages; if a
  scope's hit rate drops, move it to `type=registry` on GHCR: writes to it work only on
  pushes and same-repo PRs, not forks (#743); reads of a public package work on fork
  PRs too. The slicer image's cache is there now
  (#4059): `ghcr.io/eh-homelab/scadbuddy-slicer:buildcache`, `mode=max`, so the
  `slicer-build` stage's cargo-chef dependency layer is kept. Only `build-image.yml`'s
  `slicer` job writes it; `ci.yml`'s `slicer-image` and `hot-path-e2e.yml` only read it,
  which works on fork PRs too because the package is public. The profile-fetch image's
  cache is `ghcr.io/eh-homelab/scadbuddy-profile-fetch:buildcache` in the same way, written
  by `build-image.yml`'s `profile-fetch` job and read by `ci.yml`'s `profile-fetch-image`:
  `mode=max` keeps its `profile-fetch-venv` stage, so the layer of Python packages stays the
  same between publishes.
- No CI job builds an arm64 image (`fleetd-release.yml` cross-compiles a linux/arm64 Go
  binary on amd64, with no QEMU, #8588). `build-image.yml` (every image) and `build-go-image.yml`
  publish `linux/amd64` only, and nothing in `build-image.yml` runs on PRs. arm64
  (QEMU-emulated, with a PR-time `openscad-lsp-arm64` check, #199) was dropped; the
  Dockerfile still handles `TARGETARCH=arm64`, so re-enabling it is `platforms` plus
  `docker/setup-qemu-action`.
- A public GHCR image's tags and digest need no `read:packages` (which `gh`'s token
  lacks): `T=$(curl -s "https://ghcr.io/token?scope=repository:eh-homelab/<image>:pull" | jq -r .token)`,
  then `GET https://ghcr.io/v2/eh-homelab/<image>/tags/list`, or `HEAD …/manifests/<tag>`
  for its `docker-content-digest`, both with `Authorization: Bearer $T`.

- Go (#2686): `ci.yml`'s `go-select` (`.github/scripts/select-go.sh`, tested by
  `select-go.test.sh`) decides whether a change touched Go, and the `go` job
  runs `go-module-ci.yml` with that answer (gofmt over the tree, then vet, build and
  `test -race` per module, core's on a runner of its own, the client's module-mode vendor build, the `go work vendor`
  drift check, and each CLI image built and run once). Both are in `CI Summary`'s
  `needs`, so `go` is required on every change but a docs-only one: a skip is a
  failure there, a "no Go changes" run a pass. The
  `freshness` job also regenerates the Go client when the API or the client changed and
  pushes it to a same-repo PR with the `RUNNER_APP` token.
- Lanes: a unit or integration job runs only when its language's code or dependencies
  changed; an e2e job (`frontend-e2e`, the app image job's container smoke, real-backend
  Playwright and live mount) runs on every change but a docs-only one. `layout` reads the
  change's paths (`.github/scripts/changed-paths.sh`,
  shared with `go-select`) and `select-lanes.sh` (tested by `select-lanes.test.sh`) picks
  the lanes: `backend` (`lfs-fixtures`, `backend-pytest`, and the image job's ruff and
  mypy), `backend_migrations` (`backend-migrations`, below), `agent_durable`, `rust`
  (`rust`, `slicer-image`), `image` (`profile-fetch-image`, `camera-image` and
  `cups-image`: any
  backend change, plus `frontend/` and the Go trees its live mount runs), `android` (the
  `android` job, the phone app's tests and build: `app/`), `frontend` (`frontend`,
  `frontend-unit`: `frontend/`, the backend's API spec sources but not `backend/tests/`,
  `models/`, `test-fixtures/`) and `agent` (the `agent` job: `agent/`, `plugins/`, the API
  spec sources, `frontend/src/agent` and `/api`, the Dockerfile). A lane job skips on a change that
  does not need it; `CI Summary` re-derives the lanes from its own checkout, so a skip
  where the lane was needed is a failure. A push, the schedule, a dispatch,
  `ci.yml` or the selector selects every lane; the Dockerfile and `.dockerignore` select every
  lane but `android`, which selects on `app/`, `ci.yml` and the selector only. The exception is
  `backend_migrations`, whose tests the `backend` lane holds: `ci.yml`, the selector and its own
  scripts select it, and the others do not. A new cross-tree read (a test
  that opens a file outside its tree) needs its path in that lane's pattern; a test that
  reads a doc also needs it in `select-lanes.sh` `read_by_tests` and in `ci.yml`'s push
  `paths`, or a docs-only change skips the test (#7792).
- A new migration of Go's own tables does not run the backend suite: when all the `backend`
  lane has to check is files the change adds to `backend/scadbuddy/migrations/`, and
  `.github/scripts/migrations-off-python.sh` finds that no `.py` file under `backend/`, nor a
  `.sql` file there that is not a migration, names a table they create, index, alter or reference, `backend-migrations` runs in its place the
  tests that read the migration list or the catalogs (`migration-tests.sh`). A statement the
  script does not know (`DO`, a function, a trigger, a view, `INSERT`, `DROP TABLE`), a table
  that a migration with a function, a view or a trigger names, and an edited or removed
  migration run the whole suite; the `Detect layout` job's log says which file and why. The
  match is by name, so Python that builds a table's name in a way the script does not see
  (its header says which it does) is caught only by the whole suite on the push to `main`.
- Docs-only changes: when every changed path is `docs/**/*.md`, or a `CLAUDE.md` or
  `AGENTS.md` in any directory but a `vendor/` tree (these select no lane), and none is
  in `read_by_tests` (the design spec, which `agent/test/evalScoring.test.ts` reads, and `docs/inventory-model/README.md`, which the Go proof tests read), `select-lanes.sh` prints
  `docs_only=true`, and the `lint`, `frontend*`, `agent`, `models`, `freshness`,
  `go-select` and `go` jobs skip too; `CI Summary` re-derives it. The `markdown` job
  (`WonderForgeLabs/ci-kit/lint` over those files outside `vendor/`, config
  `.markdownlint-cli2.jsonc`, style rules off) runs on every change. A docs-only push to `main` starts neither `ci.yml`
  nor `build-image.yml` (their push `paths` exclude those files), so it builds and deploys nothing.
- `ci.yml`'s `workflow_dispatch` input `record_histories` (#6949 K1 Task 16) runs the
  backend shards with `SCADBUDDY_RECORD_HISTORIES=1` and uploads
  `backend/tests/fixtures/order_stock_histories/` as one artifact per shard
  (`order-stock-histories-<n>`): the stock workflows' replay histories, which no laptop
  without Temporal can record. Commit the files; never re-record one.
- `build-go-image.yml` publishes each `tools/go/*` CLI (every one with a `main.go`
  must have a Dockerfile) as `ghcr.io/eh-homelab/scadbuddy-<module>` on a push to main
  touching Go (a `CLAUDE.md` or `AGENTS.md` outside `vendor/` aside), a `v*` tag or a dispatch, for amd64 only: `sha-<7>` always,
  `latest` only on a push to main, the version on a tag; buildx `type=gha` cache
  `scope=go-<module>`, `mode=min`. The package must be public, as the app image's.
  The one exception is `tools/go/core` (#7667): `build-image.yml`'s `core` job publishes
  `scadbuddy-core` with every main build, under the app image's tags, and
  `deploy.reusable.yml` pins it in `scadbuddy.yaml`. `build-go-image.yml` skips it, so
  one workflow writes each tag.
- `vendor-autofix.yml` (`pull_request_target`, Dependabot's own PRs on this repo only)
  regenerates the root and client `vendor/` after a gomod bump and pushes the commit with
  the `RUNNER_APP` token, which a GITHUB_TOKEN push could not do (it starts no CI); no
  step that runs `go` holds a token. A gomod PR without it fails the `go` job's drift
  check. Once it pushes, Dependabot stops rebasing that PR (`@dependabot recreate`
  starts over).
- The `rust` job pins `dtolnay/rust-toolchain` by commit (the toolchain itself is
  `rust-toolchain.toml`'s). The action has no release tags, and Dependabot may not move
  that SHA: `rust-toolchain-pin.yml` runs `.github/scripts/rust-toolchain-pin.sh --check`
  weekly over every workflow's pin, failing (the reminder) when master has moved past
  one, naming each line to change (#4099, #4264). Move it, and its `master as of` date, in a reviewed PR.

The Go and Rust commands and toolchain notes: `tools/go/CLAUDE.md`, `workers/rust/CLAUDE.md`.

## PR conventions

- Open each PR ready for review. Open a draft only when there is a reason to hold it back, and give
  the reason in the body on a line that starts with `Draft reason:`. To wait for CI or for the
  review is not a reason.
- Turn on auto-merge when you open a PR: `gh pr merge <n> --auto --squash`. It then merges when
  `CI Summary` and `claude-review` pass, with no manual step.
- Shepherd each PR you open until it merges (skill `project-ops:shepherding-prs`): fix red checks
  and all review feedback.
- A PR that the owner holds, in words or with the
  `must-read-comments-do-not-merge-yet` label, stays on hold. While the label is there, the
  `claude-review` gate fails (`review-hold.yml` starts it again when the label comes or goes).
- Print and slicer settings: never add an allowlist of keys or a named field per setting. Any Bambu Studio key goes through one generic `process_overrides` (decision on #2998). A shorthand choice that expands into `process_overrides` (such as `prime_tower`) is allowed. A new print or quote option is also a remembered choice with a toggle (#6219).
- Conventional-commit titles (`feat(scope):`, `fix(scope):`, `docs:`, `ci:` …);
  Release Drafter labels and groups PRs by title. Body links the issue: `Fixes #N`.
- Agent-authored changes and docs cite their sources (#259): every external fact gets
  a link, every measured fact says where and how it was measured (spec §3).
  `lint-plugin.sh` checks it for plugin skills only; `link-check.yml` checks weekly that
  the links in `docs/`, `README.md`, this file, every per-directory `CLAUDE.md` and every `SKILL.md` still resolve.
- A `claude-review` comment ends with `<!-- claude-review-sha: <sha> -->`. Only the one
  whose sha is the PR's current head counts; a script that waits for the review waits for
  that one, not the newest comment.
- Required checks on `main`: **`CI Summary`** and **`claude-review`** (the ruleset
  lives in eh-homelab/clusters, so renaming either job breaks the gate silently).
  A script that reads the gate: `claude-review` is a commit status (`gh pr view --json
  statusCheckRollup` gives it `.state`, not `.conclusion`), and the gate's outstanding
  findings are in the PR comment marked `<!-- merge-gate-sticky -->`. The gate reads
  review findings only; when `CI Summary` is not green for the commit, the comment's heading and a
  **CI:** line say so (#8390).
- `claude-review` is a merge gate from [ci-kit](https://github.com/WonderForgeLabs/ci-kit),
  through `claude-review.yml`: the review runs after CI and sorts its findings into
  `## Blocking`, `## Docs and comments` and `## Non-blocking` (#8757). A classifier
  passes only when every Blocking finding in the review for *this* commit is fixed or
  tracked in an open `pr-feedback` issue for the PR. Docs and comments and Non-blocking
  findings never gate. Each Blocking finding ends with `**Fix kind:**` `mechanical` or
  `decision`. A comment or doc that **this diff made false** (text it adds that does not
  match the code, or text it leaves that describes the old code) goes under
  `## Docs and comments` with its exact replacement text, when the correct text is
  unambiguous, listed with every copy grep finds and raised once; phrasing is never a
  finding, and a copy in an untouched `docs/superpowers/plans/` file is not either.
  Cosmetic details, pre-existing problems the diff neither causes nor exposes, and
  checks the review could not run are left out (the last on one `Unverified:` line).
  Anything the diff causes is in scope wherever it surfaces, unchanged code included. A
  concrete defect is never hedged down to Non-blocking with "if that matters" (#5303 and
  #5306 did that to user-visible async races). The review reports every Blocking finding
  in one pass and marks one it missed earlier ("missed in the last review").
- The gate routes the findings. For an open same-repo PR it dispatches
  `review-remediate.yml` (on `main`'s copy) when the review lists Docs and comments
  items or `mechanical` Blocking findings. Its first job builds the allowed-file list
  from git's index of the PR head: the exact paths the review names that are regular
  files, none starting with `.git`. An agent with no shell, and no read of the
  runner's temp folder, home or `/proc`, applies the fixes; nothing runs git in its
  tree, and the job hands on plain copies of the allowed files only, from a copy of
  the list the agent never saw. A separate job, in a fresh checkout with git hooks
  off, copies in their content and pushes with the `RUNNER_APP` token. That push
  starts CI and a new review. It runs only while the PR
  head is still the reviewed SHA, and at most twice per PR (commits with a
  `Review-Remediation:` trailer). A `decision` Blocking finding adds the `needs-human`
  label. On #8624 three rounds blocked only on stale text for about 5 h; in the two
  weeks before #8757, 45% of the rounds with a Blocking finding blocked only on docs or
  comments.
- `pr-follow-up-issues.yml` files what is still open as `pr-feedback` issues: at every
  merge of a same-repo PR whose latest review lists anything, and when the
  `claude-make-follow-up-issues` label is applied (by a person, or by the gate when a
  review finishes after its PR merged). It files Blocking findings, Docs and comments
  items whose false text is still in the tree, and Non-blocking findings that name a
  real defect or a missing test, in ONE issue per PR, split only when it has more than
  five findings in unrelated areas. An issue with no Blocking finding is titled
  `(non-blocking)`.
- The review always runs `main`'s copy of `claude-review.yml`, with the PR as an input. So a
  PR that edits that file is reviewed with the old copy, and one branched before a change
  of it needs no merge of `main`. To review a PR again: `gh workflow run claude-review.yml
  -f pr_number=<n>`. After its open findings were filed as issues, add `-f gate_only=true`,
  which grades the review that is there.
- Never commit `backend/openapi.json` or either `schema.d.ts`. An API change shows up
  as the `freshness` job's diff comment on the PR, not in the PR's own diff.

## Writing docs and comments

A doc or comment must stay true when the code near it changes. In the two weeks
before #8757, half of the review's Blocking findings were docs or comments that a
diff made false. Write so that the next change cannot do that:

- No counts of things that change: tests, routes, migrations, rows, tools, callers,
  copies ("three places", "the 12 checks"). Name the things, or say "each" or
  "every". A count goes stale with no edit near it.
- No line numbers in a doc or comment. Name the file and a symbol (function, type,
  key, heading): `backend/scadbuddy/render/solids.py` `wrapper_source`. A line number
  drifts with every edit above it. Only a dated record (a plan, a spec, a measured
  fact with its date) may keep one.
- "Only", "every", "never", "always" and "the one" are claims about the whole repo.
  Write one only when a test or a lint enforces it, and name that check.
- State a fact once and link to it. Each copy is one more place a change must find.
  A version or digest lives in its pin file; the text points at the pin.
- A comment says what the code does now. History ("previously", "used to", "was
  changed to", "this PR", "new:") goes in the commit message or the issue.
- No "currently", "today", "now" or "as of" without the date and how it was
  measured (#259).
- No filler: no "note that", "it is worth noting", "importantly", no restating the
  line below, and no hedge on a measured fact.

The review lists new text that breaks these rules under `## Docs and comments`,
and the gate's fixing job rewrites it.

## Known flakes

- Frontend vitest tests can time out when the machine is under heavy load (e.g.
  several builds or agents at once). Re-run before debugging; a failure that repeats
  on an idle machine is real.

## Prod gotchas

- A merged eh-homelab/clusters change that never reaches prod: check the `scadbuddy` Argo
  CD app's `status.history[-1].deployedAt` and its PostSync hook Jobs (`kubectl -n
  bambuddy get jobs`). A Job stuck in deletion with `argocd.argoproj.io/hook-finalizer`
  blocks every sync until its finalizers are removed (clusters#3564).
