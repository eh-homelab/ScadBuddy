# Backend — notes for agents

These notes cover `backend/`; paths are repo-relative; the root CLAUDE.md has the repo-wide rules (migrations, CI, PR conventions, OpenSCAD facts).

- Events: a table that a migration adds is listed in `tests/core/event_coverage.py`, under the event kind that announces it or the reason it needs none; `tests/core/test_event_library.py` fails until it is. Raise one with the trigger function `scadbuddy_row_event` and a `row_event` entry in the feature's `event_kinds.py` (docs/superpowers/specs/2026-12-24-event-library-design.md, "Add an event").
- Migrations: see root "Migrations (#491)". Generated API files: see root "Generated API files".
- Real `openscad` only in the image, and the verified OpenSCAD facts: root "Verified OpenSCAD facts".
- The frontend side of orders and activity: frontend/CLAUDE.md. The agent's side (tools): agent/CLAUDE.md.
- The native hot path's real-stack e2e (the recorder pass): e2e-stack/CLAUDE.md. The slicer worker: workers/rust/CLAUDE.md.

## Database access

The rule is in the root CLAUDE.md, "Database access (#5295)". Today the API connects as the
database owner and runs SQL on the agent's `ai_*` tables. No caller has a role or a grant
list: the API revokes what the retired roles held, the agent's `scadbuddy_agent` among them
(#5299 step 12), at every start (`auth/revoke.py` `RETIRED_ROLES`), and logs what each one
that still exists is granted, owns and has open (`retired_state`). The print worker holds no Postgres pool (#5298
Task 31): every store it uses goes through CRUD routes, it has no grant list, and the API
revokes what its old role `scadbuddy_print` held at every start (`auth/revoke.py`, #5298
Task 35). It holds no KEK either (#5298 Task 33): it exchanges its proof only (`exchange_source`, no
view fallback), refuses to start without one, and ignores `SCADBUDDY_DATABASE_URL` with a
warning; the API opens every sealed value it needs (area `access-codes`: whether the API
opens access codes, and a virtual printer's sealed code). The projects and render workers have no database client
(#5298): they reach their data through CRUD routes. Neither has a grant list. The API
revokes what the projects worker's old role `scadbuddy_projects` held at every start
(`auth/revoke.py`; the agent no longer revokes or grants anything, #6501), and what
the render worker's old role `scadbuddy_render` held (#5298 Task 22). The render
worker also holds no KEK and runs only on a remote store (plan D11). Its blob-index
routes take an allowlist (`api/crud_render.py` `RENDER_KEY`, `HELD_KEY`): it writes only
a render job's own `piece` keys, never a meta key of the slicer's output mark
(`SLICED_OUTPUT_META`, #6179), an output only while its job runs (`_open_jobs_only`),
and a ref only at the object its bytes name, read and hashed by the API unless a row it
verified (`store_blobs.verified_at`) names it (`_verified`, #6233).
Its settings route releases no Bambuddy key, neither
the render key nor the full one (`withheld`, #7882). Template `pipeline/`
Python runs in the render worker's pod, and openscad and `openscad-lsp` run in the API's
pod.

Under the rule the API becomes the CRUD service: the only process with SQL access, and
nothing untrusted in its pod. Each worker is now an HTTP client of it, with a service
credential, and has lost its database secret, role and grant list (#5298, done: prod has
no worker role or worker database secret since 2026-11-14). The `ai_*` reads
become routes (#5299). Every `/api/v1/internal/*` route gets a guard that refuses a request
without a service credential in every mode (#5297 part 1); prod never runs `enforce` (the owner's decision of 2026-11-17). Template Python and openscad move to a pod without a
database secret (#5296). Never add a worker table grant, a cross-service table read or a
new database client; add a CRUD route that requires a service credential instead.

A caller gets its service credential from `auth/service_credentials.py` `token_source`: with
`SCADBUDDY_SERVICE_TOKEN_FILE` or `SCADBUDDY_SERVICE_BOOTSTRAP_FILE` it exchanges that proof
at `POST /api/v1/auth/service-token` (`ExchangeReader`; route `api/service_token.py`, class
`exchange`; verifiers `auth/exchange.py`: TokenReview, bootstrap hashes) for a 15-minute
credential, falling back to its view on a 404 while it has a database URL; otherwise it
reads its sealed one from its view (`TokenReader`), as before (#5494). A caller with no database
(the projects, render and print workers, #5298) takes `exchange_source` instead: the exchange
only, with no view, and no proof refuses its start. The agent's `ExchangeCredential` reads no
view either (#6501), and the agent refuses to start without a proof (#5299 step 12).
`ExchangeReader`, `exchange_source` and `ServiceAuth`
live in `auth/service_auth.py`, which imports no Postgres code (`service_credentials.py`
re-exports them), so the storefront edge (`python -m scadbuddy.storefront`, #5282; it holds
no database secret and refuses to start with one) can use them. The API's own in-process callers use
`InProcessProvider` (`proof = inprocess`). A new caller-side client takes a `token_source`,
never a `TokenReader` of its own.

## Commands

Backend (`backend/`, Python 3.12, uv). CI runs these inside the Dockerfile's `test`
image with `--no-sync`; locally drop that flag:

```bash
cd backend
uv run --frozen ruff check .
uv run --frozen ruff format --check .
uv run --frozen mypy              # strict; files = scadbuddy, tests
uv run --frozen pytest -n auto  # pytest-xdist; drop -n to run serially
```

Tests marked `requires_openscad` / `requires_git` skip when the binary is not on
PATH. The backend will not start without `SCADBUDDY_DATABASE_URL` (#401: the settings
live only in Postgres), so every test that builds the app takes the `pg_conninfo`
fixture (a throwaway database, cloned from one migrated per pytest process; empty for a
test marked `pg_empty`), and it and the `requires_postgres` tests (the render
queue, template media's `template_media`) skip unless `SCADBUDDY_TEST_DATABASE_URL`
points at a Postgres they can create databases in, e.g.
`docker run -d -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=scadbuddy_test -p 5432:5432
postgres:18` and `SCADBUDDY_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/scadbuddy_test`.
Without Docker, a native Postgres 18 works:

```bash
initdb -D "$PGDATA" -U postgres --auth=trust
pg_ctl -D "$PGDATA" -o "-p 55432 -c timezone=UTC -c unix_socket_directories=''" start
createdb -h 127.0.0.1 -p 55432 -U postgres scadbuddy_test
# SCADBUDDY_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/scadbuddy_test
```

`timezone='UTC'` is required, or a timezone test fails. TCP only
(`unix_socket_directories=''`) is needed when the data directory is on a long path.
Measured on 2026-11-14 on WSL2 with Homebrew `postgresql@18` (#6322): the `timezone` and
long-path findings. The commands above are that recipe written out in full, not re-run as one script.
Without `SCADBUDDY_TEST_DATABASE_URL` most of `tests/api` skips. CI runs them against a `postgres:18` service
container. A `Settings` for an app that never starts uses `tests.conftest.UNUSED_DATABASE_URL`.
Tests marked `requires_fixtures` (#2146) use the real MakerWorld 3MFs in
`test-fixtures/makerworld/` (Git LFS, ~290 MB; `git lfs pull --include "test-fixtures/**"`;
`manifest.json` says what each covers) and skip, naming every missing file, without
them; with `SCADBUDDY_TEST_FIXTURES` set (a directory holding `makerworld/`, as CI sets
it) they fail instead. With git-lfs installed, a plain clone downloads all of them:
clone with `GIT_LFS_SKIP_SMUDGE=1 git clone …` (or set
`git config lfs.fetchexclude 'test-fixtures/**'` in a clone) and pull them only when
you run those tests (#2489). CI's `lfs-fixtures` job pulls them once into the Actions
cache and each shard mounts them at `/app/test-fixtures`; a shard whose restore misses
pulls them itself (#2488). Add or change a fixture only on a
branch of this repo: a fork's LFS objects live in the fork's store, which that job's
`git lfs pull` cannot reach.
Tests marked `requires_temporal` skip unless `SCADBUDDY_TEST_TEMPORAL_ADDRESS` names a
running Temporal (e.g. `temporal server start-dev`) or a `temporal` CLI is on `PATH`
(`SCADBUDDY_TEST_TEMPORAL_DEV_SERVER` can point at one; the test image ships
`/usr/local/bin/temporal`), from which the tests start their own dev server.
That CLI is pinned by version and amd64 sha256 in the Dockerfile's `test` stage
(`TEMPORAL_CLI_VERSION`, `TEMPORAL_CLI_SHA256_AMD64`, with the arm64 digest and its REST
API asset id `TEMPORAL_CLI_ASSET_ARM64`, the arm64 fallback's URL, #5706), in `ci.yml`'s
two "Install the Temporal CLI" steps; move all three together.
Tests marked `requires_chromium` (the 3DFP driver, `tests/profile_fetch/test_site.py`,
#6625) drive Playwright's Chromium against the local replica in
`tests/profile_fetch/site/`, never the real site. They skip without that Chromium
(`uv run --frozen playwright install chromium`) and fail instead when
`SCADBUDDY_TEST_CHROMIUM_REQUIRED=1`. One of them,
`test_the_profile_keeps_no_login_after_a_login` (R-F12), drives headed Chromium, since
headless saves no form data to find: it needs a `DISPLAY` (`xvfb-run -a`, as CI's
`profile-fetch-image` job runs it) and skips without one unless that variable is set.
Playwright is pinned exactly in the
`profile-fetch` dependency group, which `dev` includes.
Under pytest-xdist each worker works in databases of its own: `<test db>_gw<N>`
(`tests/conftest.py::_pg_database_url`), one migrated template made from it
(`_pg_template`), and a clone of that template per test (`pg_conninfo`; an empty database
for a test marked `pg_empty`), all named after `<test db>_gw<N>`. That is
because advisory locks and NOTIFY channels are per database: workers sharing one would
serialise every `migrate` and hear each other's events. So the test role needs
`CREATEDB` (the `postgres` superuser above has it). Each worker also starts its own
Temporal dev server.
CI runs the suite in eight `backend-pytest` jobs (#1167, #6783), each `--splits 8 --group N
--splitting-algorithm least_duration` (pytest-split) by the timings in
`backend/.test_durations`; `least_duration`, not the default `duration_based_chunks`,
because chunks cut the collection order and a stale file then put the slow `tests/api`
modules in one shard (#6596); `backend-pytest-split`
checks that the eight selections add up to the whole collection and that each
shard ran what it selected. A test missing from
the file is placed by the average, so a stale file only unbalances the shards. The
timings must be CI's own (a file stored on a faster machine left one shard ten minutes
early): each shard stores the tests it ran (`--store-durations --clean-durations
--durations-path=/results/durations.json`, a copy of the committed file it also splits
by) and `backend-pytest-split` merges them (`.github/scripts/merge-test-durations.sh`)
into the `backend-test-durations` artifact. To refresh, download that artifact from a
green run on main, unzip it into `backend/` and commit; the file is in `.dockerignore`,
so a refresh leaves the image's layers alone. Never pass `--durations-path <path>` as
two words: pytest takes the path for its rootdir and drops `pyproject.toml`'s settings.
Mixing `tests/` and `tests/api/` paths in one pytest command is fine two at a time,
but an api module after a non-api module that itself follows an api module loses
`tests/api/conftest.py`: `uv run --frozen pytest tests/api/test_health.py
tests/test_config.py tests/api/test_jobs.py` errors at setup of `test_jobs.py`'s tests
with `fixture 'client' not found`. Put the `tests/api/` paths together.
A test's result must not depend on runner speed or the date. A retry budget gets an
injected clock (`CrudClient(clock=..., sleep=...)`, a fake `sleep` that advances it):
on the real clock a slow runner spent a 0.5 s budget in one try (#6252, #6294).
A call from a test to a server the test runs on a thread of its own (moto, a uvicorn
`_remote`) may take a longer timeout than the default or the production bound, because
that thread shares the GIL with the test on a loaded runner: set it in the test or a test
helper, cite the issue, and keep one test on the production bound where the bound is what
it checks (the owner's decision of 2026-11-25; #7503, #7556, #7619). A
"today" is read at each call, never at import: a shard that loads before midnight UTC
and makes orders after it dated every fake deposit a day early (#6307). A shard builds
in 2 to 3 minutes. With six shards it tested in 27 to 46, and slow runners hit
`backend-pytest`'s limit of 55 (#6288, #6783: runs 44785128035, 44800511189); eight
shards on fresh timings give about 25 minutes of tests each. Never raise the limit:
add a shard, or refresh the timings. `ci.yml` runs at most four shards at a time
(`max-parallel: 4`, #7510), so the lane takes two waves of shards; the limit is per job,
so a longer lane is not a slow runner.
Renders run on Temporal, and `SCADBUDDY_TEMPORAL_ADDRESS` is required (#546), like
`SCADBUDDY_DATABASE_URL`; `python -m scadbuddy.worker` is the worker (or
`SCADBUDDY_TEMPORAL_WORKER_INPROCESS=true` for a one-process dev run). A `Settings` for
an app whose renders never run uses `tests.conftest.UNUSED_TEMPORAL_ADDRESS`.
`tests/api` renders on Temporal too, and skips without one: one dev server per session
(`tests/api/conftest.py::temporal_address`), and each test's app runs its own in-process
worker on a task queue of its own (the api `settings` fixture), because every test has
its own data directory and database (a clone of the migrated template, `pg_conninfo`). The render is the real pipeline behind the fake
openscad (`FAKE_3MF`, `FAKE_STDERR` in `fake-env.json`; `width=999` fails). Every
test's queue registers with one worker-deployment version, so the dev server raises
`matching.maxTaskQueuesInDeploymentVersion` past Temporal's default of 100 (past it,
renders never start); a server named by `SCADBUDDY_TEST_TEMPORAL_ADDRESS` needs the same.
The fixture terminates the workflows a test leaves open, since an abandoned piece
would be joined by the next test that renders it. The dev server's store is a SQLite
file (on `/dev/shm` when it has room): in memory it was lost mid-session under load.
Each dev server runs with a 10 s task-queue idle time and `GOGC=25` (`tests/support/temporal.py`
`DEV_SERVER_DYNAMIC_CONFIG` and `DEV_SERVER_GOGC`, #7527, #7549) and keeps Temporal's four
partitions per queue, as real servers do: with the defaults it kept about 3 MiB per test's queue and
reached 2 GiB per xdist worker, which took a CI shard to its 13 GiB container cap.
Backend schema changes are new files in `backend/scadbuddy/migrations/`
(`<yyyymmdd>T<hhmm>Z_<slug>.sql`, UTC; never edit a merged one); the settings tables are
`20260928T0840Z_settings.sql`. A PR whose only backend change is a new migration of tables no
Python code names runs CI's `backend-migrations` instead of the shards (root CLAUDE.md "CI and
caching rules"). A one-off fix of named rows belongs in a migration only when
no route can make it and the new code would act wrongly on those rows before it ran; guard
each row by its id and the values it must still have, so the file is a no-op elsewhere
(`20261114T1607Z_filaments_alpha_effect.sql`, #6209). Otherwise make it through the API. The only place a real `openscad` exists is the image:
`docker build --target test -t scadbuddy:test . && docker run --rm scadbuddy:test`.
A retry or deadline test drives `CrudClient(clock=..., sleep=...)` with a fake clock that
only the sleeps move; a budget on the real clock fails on a slow runner (#6252).


## Layout
- `backend/scadbuddy/render/` — the render pipeline: `runner.py` (openscad invocation,
  `-D` building), `schema.py` (`.param` → customizer schema), `split.py` (3MF split by
  per-triangle material), `solids.py` (one closed solid per colour via a `color()`
  wrapper), `bambu3mf.py` (Bambu-style 3MF writer), `plate_document.py` (the plate
  document, #6275: `read_document` and `write_3mf`, which writes through `bambu3mf.py`'s
  pieces; `library/plate_documents.py` keeps it in the blob store, and Go core's area
  `plate-documents` serves it), `plate_ops.py` (#6276: a document's edits as an operation list,
  `PlateOp` and `apply_ops`, which replays them on a copy and returns the mesh blobs a split
  writes; tests `tests/test_plate_ops.py`; `library/plate_edits.py` holds the `library` activities
  `plate_edit_save` and `plate_edit_check`, which core's area `plate-documents` starts: the save
  applies them to an output's or a library file's document, saves the result as a new output
  under the id the caller names, and gives an order item a revision naming it only when the body
  names the item; both answer the rule warnings (clearances from `Settings.slicer_profiles_dir`)
  and the unknown-setting warnings, and the check writes nothing;
  tests `tests/test_plate_edits.py`), `glb.py`, `thumbnail.py` (numpy
  rasteriser for plate cover images), `plate.py`/`plate_profiles.py`, `plate_rules.py`
  (Bambu Studio's by-object rules as warnings, each with its source line at the pinned
  tag, and `clearances_for`, a printer's clearances from the image's profile tree, else
  `plate_profiles.CLEARANCES`, #6274; its cases are also `tests/vectors/plate_rules/`), `jobs.py`
  (the render stages the worker's activities run; `render_job` runs them in one
  process, which the pipeline tests use), `job_models.py` (`Job`, `render_key`,
  `QueueFullError`), `submit.py` (`RenderService`, what the routes type against as
  `RenderDep`: submit starts `render-<render_key>` with update-with-start; the
  workflow's first (local) activity inserts the row, identical requests join it as
  claims, and a supersede sends the old execution `release`, #1053; a withdrawal
  (`withdraw`, `POST /jobs/{id}/withdraw` with an `Idempotency-Key`, the agent's
  `withdraw_render`, the Customize page's Cancel) sends it `release` with `cancelled`,
  and the last claim withdrawn cancels the job, #4968; with `reuse_finished`
  (the render route, an order's quote) a `done` job of the key whose refs still hold its
  result answers at once, its `reused_at` keeping it from the prune,
  `JobProjection.reuse_done`, #4870; a caller whose work follows the run, as the output
  backfill's attach does, leaves it off; a submit that joins an open `render-<key>` or
  `piece-<key>` execution keeps that run's Temporal priority, not its own, so never start a
  render at a low priority that another caller may join by key, #6299), `projection.py` (`render_jobs` as a projection
  the workflow writes in place through the `project` activity), `pg_store.py` (the
  backend's migrations), `agent_migrations.py` (the agent's, which the API applies at
  start after the backend's, `main._migrate_agent_at_start`; root CLAUDE.md "Migrations
  (#491)"; a test's app skips them unless the test is marked `agent_migrations`,
  `tests/conftest.py`; a table or other object an agent migration creates belongs to the
  role the API connects as; the agent has no SQL client and reaches them only through the
  API's CRUD routes (#5299 step 12), and the API revokes its old role `scadbuddy_agent` at
  every start (`auth/revoke.py` `RETIRED_ROLES`, PR #6906)); the render worker holds no database (#5298,
  `tests/test_render_worker_nodb.py`; the API revokes its old role `scadbuddy_render` at
  every start, `auth/revoke.py`): it reads the store settings and
  writes its job rows, their events and activity rows, their blob refs, the piece geometry, the blob index, its uploads' `assets` rows (`library/assets.py` `RemoteAssetStore`, the files on its own volume) and its library leases, pin holds and install slots (`RemoteCheckoutLeases`, `RemoteInstallSlots`, under the API's `REMOVAL_LOCK`) only through the API's CRUD routes, `crud/render.py`. The legacy in-process queue, its file and Postgres stores
  and its `.renders/<key>` cache are gone (#546): the Temporal path's cache is the blob
  store's piece (`piece.json`), and nothing writes or prunes `models/<slug>/.renders/`
  any more (it stays hidden and git-ignored for volumes that still hold one).
- `backend/scadbuddy/meshmodel/` — mesh models (#2146, spec 2026-10-11): `scene.py`,
  `compile.py`, `edits.py`, `shared.py` (what `edits` shares with the render and geometry
  analysis, which must not import `edits`: `JointSpec`, `WALL`, `MeshOf`, `SceneEditError`,
  `transform_matrix`), `operations.py` (the `library` kinds), `paint.py` (paint
  transfer: a painted part's `.paint.json` codes carried onto its rendered solid by the
  render's `paint` stage, `render/jobs.py` `paint_layout`; a layout part names its carried
  codes file, `PartSource.paint`), `locate.py` (the scene object a weak joint is in).
  `render/geometry.py` `weak_joints` finds where a print snaps; its `bed_gaps`,
  `floating_starts` and `_loose_pieces` (#10166) measure a part off the bed, a layer island
  with nothing under it and specks too small to print, which `analyzers/builtin.py` reports
  as SB1004, SB1005 and SB1006 (the method and its time bounds are in the module's
  docstring; a change to what the analysis stores raises `ANALYSIS_VERSION`). The agent's
  `print_output` runs the analyzers before a print and refuses an open error finding
  (`agent/src/tools/print.ts` `analysePrint`); the print dialog blocks on none.
  `render/repair.py` `repair_3mf` (#10166) is the print's "Repair the mesh"
  (`PrintRunRequest.repair_mesh`, a remembered choice, off when omitted): with Manifold
  (`manifold3d`) it rebuilds each part of a ScadBuddy-layout 3MF as a closed solid, drops
  specks and zero-area triangles, unites pieces that overlap or share a face, trims below the bed and cuts out
  small floating starts, and reports what it changed (`RepairReport`, which the check
  answers as `PrintCheck.mesh_repair`, or `mesh_repair_pending`, with the run's start, while a long repair
  runs; `repaired_3mf` keeps a file's repair by its hash for the check, the tower check
  and the send). On a deployment with a blob store, an internal URL and a
  transfer key no caller runs it in its own process (#10190): `repaired` sends it to the process's repairer (`use_repairer`), the API's
  `slicing/mesh_repair.py` `MeshRepairs` (the Standalone Activity `mesh_repair` on the
  render worker's queue `<render queue>-mesh-repair`, `workflows/mesh_repair.py`, in a
  child process `render/repair_child.py`; the repaired file kept in the blob store by
  the file's sha256 and `REPAIR_VERSION`; the render worker sends it through core's area
  `blobs` as a `repaired` blob, #10217) or the print worker's `crud/print.py`
  `RemoteMeshRepairs` (area `mesh-repairs`). Tests: `tests/test_mesh_repair_activity.py`,
  `tests/api/test_mesh_repair.py`. The background mesh check of a saved output (#10216,
  `render_checks/`, `docs/features/print-dialog-and-slicing.md` "The background mesh
  check"): the API hears `output.created` (`main._flow_triggers`,
  `render_checks/checks.py` `listen_for_outputs`) and `RenderChecks.check` measures the
  model on the same queue (the Standalone Activity `mesh_check`,
  `workflows/mesh_check.py`, in a child process `render/geometry_child.py`; with no blob
  store the API measures it), keeps each plate's analysis where `OutputStore.geometry`
  reads it (`keep_geometry`), judges `MESH_RULES` with the decisions applied, and records
  one `render_checks` row per file and analysis version (`render_checks/store.py`; after
  an `ANALYSIS_VERSION` bump the sweep checks each file again, and the file's older
  verdict is read until then, #10442; the sweep also runs at each housekeeping tick,
  `workflows/housekeeping.py` `MESH_CHECKS_SWEEP` on both Schedules, which only starts
  it in the API process, `RenderChecks.sweep_soon`). A verdict that changes the listed notices is a
  `needs_you.changed` of source `mesh_checks`. Routes `api/render_checks.py`; settings
  `render_mesh_check` and `render_mesh_check_severity`. Tests:
  `tests/test_mesh_check_activity.py`, `tests/api/test_render_checks.py`. With `AnalysisRequest.repair_mesh` on, the analyzers judge that repaired
  copy (#10191, `analyzers/repaired.py` `judge_repaired`, called by `api/analyzers.py`
  `analysis_context`), and `AnalysisReport.mesh` says which mesh they judged. On an S3
  store where the mesh repair runs on the render worker (`slicing/component.py`
  `Slicing.analyser`), `POST /analyzers/run` measures an output's mesh off the API
  process (#10194): it joins
  or starts the file's `mesh_check` run (`workflows/mesh_check.py`, #10216; API side
  `slicing/mesh_analysis.py` `MeshAnalyses`, hook `render/analyser.py` `use_analyser`),
  and the report says `geometry_pending` until it ends
  (`docs/features/print-dialog-and-slicing.md` "The check answers before the slow parts";
  test `tests/api/test_mesh_analysis.py`). `bambuddy/send.py` `_laid_out_for` runs it on the
  copy the print slices when `Target.repair` is set; a change that makes an older repaired
  copy wrong raises `REPAIR_VERSION`, which is part of the copy's key. The print worker
  runs each layout (`send.laid_out_for`) in a child process, one at a time
  (`bambuddy/layout_child.py` `ChildLayouts`, set with `send.use_layouts` by
  `worker.run_print_worker`, #10237), and keeps no repaired file in its process
  (`use_repairer` `keep`): a layout's memory stays in the arena of the thread that ran
  it, which took the worker to its memory limit after a few preview slices (the measured
  numbers are in `layout_child.py`). A layout's limits are its child's own run (#10276:
  processor time, `layout-stopped`; clock time, `layout-busy`, which `errors.tried_again`
  and `print_activities.plan_failed` have an activity try again, unless the child used
  under `HUNG_SHARE` of it in processor time and was not in an uninterruptible wait (`D`)
  when stopped, which is `layout-stopped` too,
  `out_of_clock`), never its wait for the slot; layouts with one `layout_key` share one
  child and the last ones are kept as files, except in a directory that memory backs
  (`on_memory`). A layout is also kept in the blob store for the other print workers
  (#10278: `layout_child.SharedLayouts`, `bambuddy/shared_layouts.py` `ApiLayouts`, the
  blob kind `layout` through core's area `blobs`, `tools/go/core/internal/blobstore`
  `layouts.go`): a worker looks there, checks the bytes' SHA-256, and only then starts a
  child; any failure there leaves the layout to the worker. A change that makes
  `send._laid_out_for` give other bytes raises `layout_child.LAYOUT_VERSION`, which is
  part of `layout_key`. Tests: `tests/bambuddy/test_shared_layouts.py`. An exception of a
  layout, in a child or in a thread, is one typed refusal that no activity tries again
  (#10311, `send.py` `LayoutRefusedError`, `LAYOUT_FAULTS`; `tests/test_layout_refusal.py`).
  A print's plan and a preview slice's run, which
  read the whole 3MF, take one of the process's file slots first
  (`bambuddy/file_slots.py` `holding_a_file`, `FILE_SLOTS`). Tests:
  `tests/bambuddy/test_layout_child.py` (`test_a_process_that_lays_out_file_after_file_stays_level` runs
  `tests/bambuddy/layout_memory_probe.py` and fails when a process grows with its
  layouts). The API's process uses the same `ChildLayouts` (#10249, set in
  `slicing/component.py` `_run` unless the process serves the print queue itself) for
  the tower judgement (`tower_check.tower_checked`), plate fit of a multi-plate output
  (`analyzers/builtin.py` `lay_out_for_plate_fit`) and the printer export, except a
  check's layout of a small file (`send.checks_in_child`), and its threads share one
  malloc arena (`core/memory.py` `share_one_arena`, called by `main.create_app`). The
  measured numbers are in `docs/features/print-dialog-and-slicing.md`, "The API lays
  large files out in a child process". Tests: `tests/bambuddy/test_api_layouts.py`
  (`test_an_api_process_that_checks_and_exports_file_after_file_stays_level` runs
  `tests/bambuddy/api_layout_memory_probe.py`). What a check derives from a file's bytes is
  kept by its sha256 (#10293, `render/file_facts.py`: `Kept`, the memos of
  `bambu3mf.layout_of`, `stated_tower_off` and `filaments3mf.filaments_of`), and the API
  reads a large file's in a fact worker process first (`FactWorkers`, `warm`); plate
  fit's layout of a multi-plate file answers `plate_fit_pending` past the run's wait.
  Tests: `tests/test_file_facts.py`. `render/meshmatch.py`
  matches points and triangles in numpy (trimesh's proximity needs rtree, not installed).
- `backend/scadbuddy/workflows/arrange.py` — Arrange's packer (spec 2026-09-27 §7): goals,
  quarter turns, filament signatures, every plate checked with `plate.fit_problem`;
  `Arrange` in `workflows/pipelines.py` runs a `kind='arrange'` row (`POST /outputs/arrange`).
  It keeps room for a prime tower on each plate with more than one colour, unless the body's
  `prime_tower` (`bambuddy/prime_tower_choice.py` `PrimeTowerChoice`, print_output's) is
  `enabled: false`: then it packs and writes no tower and states `enable_prime_tower` `"0"`
  in the 3MF (#3770). The slicer's process preset replaces the file's own process keys, so
  the print run sends that "0" as a process override when the print sets no tower of its
  own (`print_run.plan_run`, `bambu3mf.stated_tower_off`, `prime_tower.file_tower_overrides`),
  and `replate_3mf` keeps no room at send. A print that turns the tower on (its `prime_tower`
  or its `process_overrides`) gets room for one instead (`replate_3mf` `tower_on`), or a
  `PlateFitError` when it does not fit. Plate fit (`analyzers/builtin.py` SB4001) judges
  an output, and is skipped for a library file (`analyzers/gather.py` `LIBRARY_NO_OUTPUT`),
  whose tower the print check judges with its author's settings (#11724). Plate fit judges
  the tower as the send does, by the file, the template's `print_settings` and
  `AnalysisRequest`'s `prime_tower`, `print_sequence` and `process_overrides` (the run's,
  `api/accepted_fixes.py` `analysis_request`), its "No sparse layers" by the send's own
  `prime_tower.slice_no_sparse`; a one-plate output's tower is sized as the print check
  sizes it (`tower_check.chosen_tower`: rib wall, width and side scrape too, #9639). The
  tower is `render/plate.py`
  `tower_footprint` (#6735): Bambu Studio's own estimate from the plate's filaments, the prime
  volume and the height (a rib-wall square, 36 mm for two filaments on the H2C, 65 mm for
  eight), and with `wipe_tower_no_sparse_layers` the slicer's keep-out (about 100 mm on the
  H2C from objects taller than `nozzle_height`, `plate_profiles.py` `TOWER_KEEP_OUTS`).
  Arrange packs for that keep-out when its `prime_tower` asks for no sparse layers, and the
  send keeps it, with the rod band (`TowerFootprint.rod_gap`), when the slice compacts the
  tower (`send.Target.no_sparse_layers`, from `prime_tower.no_sparse_asked`: the print's
  choice and process overrides over the source's `print_settings` (a template's, or the
  settings a library file's author changed, `bambuddy/file_settings.py`, #11654); a value the
  file merely states, unchanged by its author, the slice's process preset replaces). The print dialog's own choice is judged before the
  slice (#6758, `bambuddy/tower_check.py`, `print_run.check_tower`, the check's
  `PrintCheck.prime_tower`): the file laid out as the send lays it out, its towers judged by
  the tower the request chooses (`prime_tower`, `process_overrides`, the template's
  `print_settings`), and a conflicting tower's free spot (`tower_beside`) given as a fix,
  `wipe_tower_x`/`wipe_tower_y` process overrides (one value per plate), which the dialog's
  "Move the prime tower" and the agent's `print_output` `move_prime_tower` send. The process and filament presets are not known there, so it takes
  BBL's defaults or largest values (0.2 mm layers, 45 mm³ prime volume).
  It packs with `packing.py` `GAP_MM` (5 mm) and ignores Bambu's by-object clearance, so a
  by-object plate fails "too close to others" (#6246). A template plate with no
  `echo(objects = N)` is written as the objects `render/jobs.py` `template_objects` finds
  (`render/split.py` `group_shells`: connected shells joined within `GAP_MM`, #6245); a plate
  with a painted or negative part, or past `group_shells`' caps or the default read budget's
  object count (`core/config.py` `DEFAULT_READ_MAX_OBJECTS`, over the whole file, #9663),
  stays one object with colour parts, and a template's placed copy in an Arrange layout is one object (#956). The print check
  says so: a by-object print of a plate that is one object of several filaments gets a
  `by-object-one-object` warning with the plate id, never a refusal (`bambuddy/clearance.py`
  `one_object_warnings`, #6781).
- `backend/scadbuddy/workflows/` — renders on Temporal (#424): `pipelines.py`
  (`TemplatePipeline`, its `RenderPiece` children, `RenderPreview`), `activities.py`
  (the render stages as activities, `WorkerDeps`), `client.py` (`connect`,
  `render_worker`, `bambuddy_worker`, `make_current`, `drained`), `models.py` (what crosses
  the history). Printing (#1052): `printing.py` (`PrintRunWorkflow`), `print_activities.py`
  (`PrintActivities`, `PrintDeps`), `print_models.py`; `commands.py` (`start_command`,
  update-with-start, the one way a route starts a command, spec 2026-10-01 §4.2). The
  `bambuddy` queue's worker runs inside the API process until #1060.
  Housekeeping (#1054): `housekeeping.py` (`Housekeeping`, `ensure_schedule`), the
  periodic sweeps as Temporal Schedules (every sweep, and `PRUNE_SWEEPS` on its own
  300 s one: the render prune, claims, lost slice starts and activity) on the `library`
  queue (`SCADBUDDY_TEMPORAL_TASK_QUEUE_LIBRARY`), whose worker also runs inside the API
  process (it holds the data volume). That worker is versioned (#4090): deployment
  `scadbuddy-library` (`client.library_deployment`, no default behavior), each API build
  made current at start (`main._make_library_current`, which also waits for the queue to
  route to it before the Schedules are set up), never drained. Every workflow on it is
  AUTO_UPGRADE through a `Versioned*` subclass (`main.LIBRARY_WORKFLOWS`; an unversioned
  worker cannot complete a workflow that declares a behavior), so each stays
  replay-compatible behind `patched`; a new one needs its own behavior or the worker
  refuses to build. The outputs' copies are gone: the row copy (#7255) and the
  byte copy (#7256) stopped at `OUTPUTS_CUT_OVER_PATCH` (#7257), and #7886 removed their
  sweeps, activities and patches. `Housekeeping.run` keeps that patch as
  `workflow.deprecate_patch`, so a run recorded with it replays. The API's start copies nothing either (docs/architecture/data.md
  "The cut-over"). Sweeps off (`asset_sweep_interval` 0) deletes the
  first, so only `PRUNE_SWEEPS` still run; the print dialog's background slices
  (`housekeeping_sweep_preview_slices`) are not among them. A new periodic pass is an
  activity in its `SWEEPS`, never a loop in the API. The preview backfill (#1054): `previews.py`
  (`PreviewBackfill`, `ensure_preview_schedule`), the pass over every model for missing
  default-render previews, on its own hourly Schedule on the same queue; the per-change
  requests stay in-process (`render/previews.py` `PreviewScheduler`). A customer's staged
  file (#6133): `staged_file.py` (`StagedFile`, one watcher per upload on the same queue,
  started by the presign route, not a sweep; "A customer's own models" below).
  Generic commands (#1053): `operation.py` (`OperationWorkflow`: check, insert, run,
  finish; a kind its worker does not register fails the workflow task until a build that
  has it is current, #4139, told by `registered.py` `RegisteredActivities`),
  `operation_activities.py`, `operation_models.py`; `problems.py` (`problem_of`).
  Flows (#1057, plan `docs/superpowers/plans/2026-10-09-durable-phase-6-flows.md`):
  `project.py` (`ProjectWorkflow`, a model-free temporal-agent-harness agent that runs
  the script in Code Mode), `flow_tools.py` (the host functions, harness tools; no
  `from __future__ import annotations`), `flow_steps.py` (each host call's step on the
  row), `flow_entries.py` (a parked entry's timer, ended by the harness's own Update:
  a callback answered `timed out`, an approval denied at the run's approval timeout),
  `flow_routes.py` (`render`, `save_output`, `queue_print` and `arrange` call the API's
  own routes at `SCADBUDDY_API_INTERNAL_URL` with a key per call; not `print`, which
  Monty's builtin shadows); `tool(name, args)` takes one of the agent's own tools, its
  tier asked of the agent per call (`flow_tool_tier`, agent `temporal/flowTools.ts`; the
  API reads the same from the agent sidecar's loopback `GET /internal/flows/tools`,
  `flows/agent_tools.py`; never a file, #2704), or a
  `<server>__<tool>` turn tool (a remote plugin's, `scadbuddy_http__http_request`;
  #2320, behind `patched("flow-turn-tools-2320")`) that the agent's `turn_tool_tier`
  tiers and names the queue of, as the run's starter;
  `flow_activities.py` (the run's row, and the `flow_task_open`, `flow_task_answered` and
  `flow_task_close` of a prompt's or a `wait_for_human`'s task), `flow_models.py`,
  `projects_worker.py`, on the `projects` queue
  (`SCADBUDDY_TEMPORAL_TASK_QUEUE_PROJECTS`), versioned AUTO_UPGRADE in its own
  Deployment (#4146, `client.projects_deployment`, never pinned; unversioned in-process),
  so a run moves to each new build and a change must replay
  `tests/fixtures/project_workflow_histories/`. `wait_for_human` and `prompt` (#7364, "Tasks"
  below) wait with no default limit (`_wait_s`, `OPEN_WAIT`); `WAIT_OPEN_PATCH` keeps the old
  timer of a recorded `wait_for_human`, one patch id per call. A later change of what
  `prompt` takes, stricter or looser, goes behind a patch (`_prompt_task`). A run whose start names a host function
  (`FlowStart.host_functions`) its worker lacks waits after `flow_record` for a build
  that has it (`project.offers_host_functions`); a workflow cancel ends that wait on the
  build that lacks it (`HOST_WAIT_CANCEL_PATCH`, #7377). A flow's payloads are sealed per run
  (`payload_codec.py`, `flows_client.py`), so flows need `SCADBUDDY_SECRET_KEY_FILE`.
- `backend/scadbuddy/flows/` — flow versions and runs (`store.py`: `workflow_definitions`,
  `workflow_runs`, the latter written only by the run's workflow, with `result_value`, the
  run's JSON end capped at `workflows/flow_models.py` `RESULT_VALUE_MAX`, #8774), `builtin.py` (`ensure_builtin`,
  the registration of each built-in flow, tried again on a failure, `REGISTER_TRIES`, #9928;
  `move_builtin_triggers` and `move_after_approval`, the trigger moves of each built-in;
  `stored_script`; the invoice import's script is
  `inventory/invoice_import_flow.py`; with its input `receive` the same flow
  receives a delivery by RFID, #8778: `SOURCE` is the script, `SCRIPT = stored_script(SOURCE)` is
  what the flow registers (the same lines less docstrings and comment-only lines, to stay under
  `flows/typecheck.py` `MAX_SCRIPT_BYTES`), and its pure functions run in Monty in
  `tests/flows/test_invoice_import_flow_sandbox.py`. `SCRIPT`'s size against that cap is
  checked by `test_the_stored_script_drops_only_docstrings_and_comments` in that file; it had
  little room left on 2026-12-05 (`len(SCRIPT.encode())` against the cap), so a change that
  adds to the flow may need to strip more or move code out of the script.
  `docs/features/inventory.md` "Receive by RFID" says what it does; the invoice back-fill's
  script is `inventory/invoice_backfill_flow.py`, #9868, whose `SOURCE` takes the import's
  constants and pure functions by name, `SHARED`, from the import's `SOURCE`, so a rename
  there fails the back-fill's import, and its pure functions run in Monty in
  `tests/flows/test_invoice_backfill_flow_sandbox.py`; `docs/features/inventory.md`
  "Back-fill with the flow"), `agent_reads.py` (the
  agent's questions about the flow tables, read only, for `api/crud_agent.py` area `flows`,
  #5299 D7: the queries the agent ran over SQL, of which the agent's tests keep a copy,
  `agent/test/support/sqlFlowRunReads.ts`; the API revokes the agent's grants on
  `workflow_runs` and `workflow_run_decisions`, `auth/revoke.py`), `typecheck.py` (a
  script's check at registration and at each start), `history.py` (a Reset's preview: the
  outward sends past a point, by activity id), `component.py` (`FLOWS`; runs the
  `projects` worker in-process with `SCADBUDDY_TEMPORAL_WORKER_INPROCESS` or
  `SCADBUDDY_TEMPORAL_PROJECTS_WORKER_INPROCESS`), `forget.py` (`DELETE
  /workflow-runs/{id}`: key, then workflow, then row), `sweep.py` (the housekeeping
  sweep for runs whose execution closed). Routes `api/flows.py`. An outward call's
  approval timeout resolves from the run, its flow, then `flow_approval_timeout_seconds`
  (0 is never). `operations.py` has the answers: `flow_answer` (a text, for a
  `wait_for_human` from before #8062), `task_answer` (a prompt's or, since #8062, a
  `wait_for_human`'s, #7364) and `flow_agent_answer` (an agent's answer, text or task, that
  `flow_answerers` or the run's grant admitted, #7471), and the decisions: `flow_decide` (a person's) and `flow_escalate` (the
  starter session's). A print, an arrange or a ScadBuddy tool runs only on an approval on
  record (`flow_decision`, #7588); the agent checks the row for its own tools and a plugin's. `store.py` moves a run's tasks in the transaction of the run's own write:
  an end cancels the open ones, a Reset makes them match (`TaskStore.cancel_for_run_in`,
  `match_waiting_in`, `reopen_in`).
- Tasks (#7364): `backend/scadbuddy/tasks/`, the typed questions that flows ask (`prompt`, and
  `wait_for_human` since #8062);
  the rules a person sees are in `docs/features/flows.md` "Questions to a person".
  `models.py` (`TaskOpen` checks what a flow gives; `TaskQuestion` is a `Task` without its
  answer), `schema.py` (`prompt_schema_problems`: `core/input_schema.py` with `formats`),
  `validate.py` (`validate_answer`: its problems never quote a value), `widgets.py`
  (`x-sb-widget`, `expects` and the context blocks: `widget_problems`, `context_problems`,
  `expects_entries`; no I/O, a workflow imports it), `answer_check.py` (the scan, photo, file
  and library file fields of an answer, which need the database), `store.py`
  (`TaskStore`, the table `tasks`), `component.py` (`TASKS`, `TasksDep`). Routes
  `api/tasks.py`: `GET /tasks` (`TaskQuestion`s, by `state`, `place`, `code`, `assignee=me` and `notify`; a task keeps its
  scan fields' `expects` and its `assignee`), `GET /tasks/{id}` and `POST /tasks/{id}/answer`
  (a person, or an agent that `flow_answerers` or the run's grant admits, `api/flows.py` `answerer` and `admit`;
  the answer sealed into the operation). The projects
  worker's area `tasks` is `api/crud_tasks.py` (`…/projects/tasks`, its `/{id}/close` and
  `/{id}/answered`), client `crud/tasks.py` `RemoteTasks`; the area is in the worker's
  `PROJECTS_CRUD_AREAS`. Event `task.changed` (`core/events.py` `TaskChanged`), realtime
  topics `tasks`, `task:<id>` and `tasks:<place>`. A run's own mark (`final`) wins over the
  operation's. Lock order: the run's row, then the task's, then the event log; a task write
  inside a run's write comes before the run's own event (`cancel_for_run_in`). Nothing logs
  a schema, a context or an answer. A task of `source` `pending_input` (#9275) is an entry the
  assistant parked on a person, with no run: Go core's area `pending-tasks` opens and closes
  it for the agent, and `api/tasks.py` `_answer_pending` keeps a person's answer on it
  (`TaskStore.answer_pending`) for the agent's respond path; `docs/features/flows.md`, "The
  assistant's entries".
  A task may name a print block (`block_id`, #9889) and be a notice (`notify`), behind
  `flow_tools.PROMPT_BLOCK_PATCH`. `tasks/block_end.py` ends it as `ended` (with
  `ended_reason`) when the block ends: the API hears `print.unblocked` beside the trigger
  listener (`main._flow_triggers`), marks the task, then resolves its call with
  `BLOCK_ENDED_ERROR`, which `prompt` raises as `BlockEnded` (a script sees an `Exception`
  whose message starts with `flow_tools.BLOCK_ENDED_PREFIX`); the listener's start and each
  `bus.resync` sweep the ends it missed, and so does the housekeeping sweep
  `BLOCK_TASKS_SWEEP` on both Schedules, which also resolves a call an end could not. `TaskStore.open` refuses a block that has ended (`BlockEndedError`), reading
  the print run's row `FOR SHARE`.
- `backend/scadbuddy/agent_data/` — the agent's settings, Claude credentials and payload data
  keys behind the CRUD service (#5299 step 4, D5; #5342), for `api/crud_agent_secrets.py`
  (class `crud.agent`, areas `settings`, `credentials`, `payload-keys`): `credentials.py` is
  `agent/src/credentials.ts` `CredentialStore` statement for statement (the AAD, the table
  lock, the `FOR UPDATE` health write, the warm-evict NOTIFY), sealed and opened here with the
  KEK; `settings.py` a write with the NOTIFYs in its transaction and, with `expect`, a
  compare-and-set under the table's lock; `payload_keys.py` a subject's data key released
  (made first under the subject's advisory lock, never for a subject in
  `ai_forgotten_subjects`), never the KEK; `audit.py` the `ai_audit` row each reveal
  (kind `credential`; a redaction's once per `REDACT_AUDIT_WINDOW`) and release (kind `payload_key`, once per subject and
  `RELEASE_AUDIT_WINDOW`) writes in its transaction; `rotation.py` the re-wrap of the credentials and payload
  keys at the API's start (`main._rotate_agent_secrets`). For `api/crud_agent_forget.py` (area
  `forget`, #5299 step 6): `forget.py` a subject's tombstone, its flow images and its key in one
  transaction under its lock, a session's forks first taking their ranges of its transcript,
  events and images (`transcripts.py` `copy_fork_ranges`, #5299 step 9, part c; refused,
  `ForksTakeRangesError`, only with no KEK when a fork takes transcript entries, and the agent
  copies them itself), a browser call's key dropped and the
  hourly sweep of the keys no forget deletes; `flow_blobs.py` a flow run's images kept (sealed by
  the agent, sent as multipart bytes; the tombstone check and `FLOW_IMAGES_MAX` under the lock)
  and read. For `api/crud_agent_workspace.py` (area `workspace`, #5299 step 7): `workspace.py`
  is the agent's `workspace/store.ts` `SessionFiles` on the API, with the sealing
  (`seal_file`, `open_file`; the agent's tests keep a copy of the format, `agent/test/support/sql/workspaceSealing.ts`) and the file keys
  wrapped and opened here under the session's payload key (`payload_keys.py` `key_in`, no
  audit row: the key never leaves the API) or the KEK; each write's row, its blob's
  `blob_refs` hold and its `workspace.file` events in one transaction, the reconcile one
  transaction under `RECONCILE_LOCK`, and `rewrap` at a rotation. Go's copy is
  `tools/go/core/internal/workspace` (area `workspace`, #8131), held to Python's sealing by
  `tests/fixtures/workspace-seal-vectors.json`, which `tests/test_workspace_seal_vectors.py` writes
  with `UPDATE_WORKSPACE_SEAL_VECTORS=1`. `api/crud_agent_blobs.py`
  (areas `session-blobs`, `attachments`, `http-bodies`, #5299 step 7) is the agent's
  `sessions/blobs.ts`, `attachments/store.ts` and `sessions/httpBodies.ts` statement for
  statement: an image's name and signature checked from its bytes, a tool call's images
  replaced whole, a fenced write checked `FOR SHARE`, a queued message's images deleted by
  `…/session-blobs/deletes` only when its own write made them and no write stored them since
  (every write sets `created_at`, #6413), a fork's read through its chain, an
  attachment's caps under its owner's lock, a saved body read by range (tests
  `tests/crud/test_crud_agent_blobs.py`). `flows/forget.py` and `flows/images.py` run the same statements on the API's own
  tables, with no fallback for a database the agent never migrated (the API applies its files
  first, #5299 D6). Its tests make the agent's tables
  with the agent's own migration files (`render/agent_migrations.py` `migrate_agent`) and open
  the credential vectors `tests/fixtures/secret-vectors.json`, a copy that
  `lint-codec-copies.sh` keeps equal to the agent's. `notify.py` re-wraps the agent's Web Push
  keys and notification channels' tokens (#5299 step 5) in the same rotation. `background.py` and `operations.py` are
  the agent's background tasks (with a Monitor's events, a Workflow's journal and child chats)
  and its command record `ai_operations`, for `api/crud_agent_tasks.py` (areas
  `background-tasks`, `operations`, #5299 step 8): the agent's `BackgroundTaskStore` and
  `OperationStore` statement for statement, a task's create under the session's
  `bgtask:<session>` advisory lock; an operation's insert or end writes its `activity` row in
  the same transaction (`ActivityIndex.ingest_agent_operation_in`), and the bus's
  `ai_operation.changed` stays only for an agent pod still on SQL. `sessions.py` is a
  session's row as the agent's session manager reads and writes it and what its calls touched,
  for `api/crud_agent_sessions.py` (areas `sessions`, `session-resources`, #5299 step 9): the
  agent's `PgSessionRows` and `PgResourceRows` statement for statement, an insert counted under
  the owner's `ai_sessions.start:<kind>:<id>` lock and a fork's checked under its parent's
  payload-key lock, shared, so an agent pod still on SQL excludes it (tests
  `tests/crud/test_crud_agent_sessions.py`). `transcripts.py` is a session's transcript, for
  `api/crud_agent_transcripts.py` (area `transcripts`, #5299 step 9, part b): the agent's
  `PgTranscriptRows` statement for statement, each entry sealed and opened here under the
  session's payload key (`payload_keys.py` `key_in`, no audit row) with the agent's AAD
  (`ai_session_entries:<session>:<subpath>:<uuid or #id>`, so the ids are reserved with `nextval`
  first); an append's tombstone check (under the subject's payload-key lock, shared), its fence
  (`turn_attempt`, `durable_turn_id`, `FOR SHARE`) and its insert are one transaction, and a
  fork's transcript is read through its chain (`LEAST(bound, cut)`) in one snapshot, read again
  when an ancestor was forgotten meanwhile (tests `tests/crud/test_crud_agent_transcripts.py`).
  `events.py` is a session's event log, for `api/crud_agent_events.py` (area `session-events`,
  #5299 step 9, part b): the agent's `PgEventRows` statement for statement except the
  read, which gives the same answers through a LATERAL per chain row on the primary key
  (#11391), a seq taken from
  `ai_sessions.event_seq` in the insert's statement, a turn's append fenced `FOR UPDATE` on its
  placement, a fork's read through its chain (`LEAST(bound, cut)`) in one statement, and a new
  fork's log under its parent's payload-key lock, shared (tests
  `tests/crud/test_crud_agent_events.py`). `order_costs.py` is the order items a session revised
  and its spend's report, for `api/crud_agent_order_costs.py` (area `session-order-costs`, #5299
  step 9, part c): the agent's `PgOrderCostRows`, a report's writes each checking in its
  transaction that the caller's token holds the session's lease (`leases.py`
  `order-cost:<session id>`, whose acquire also tries the SQL pod's advisory lock) (tests
  `tests/crud/test_crud_agent_order_costs.py`). `turns.py` is a durable turn's writes of its
  session's row, for `api/crud_agent_turns.py` (area `session-turns`, #6449): the agent's
  `PgTurnRows` statement for statement, each with its events (`events.py` `append_in`) in one
  transaction: a send's claim and its give-back (only while the row runs that turn), a
  placement's claim (the only writer of `turn_attempt`, only while the row runs the turn), its
  spend (once per key, `ai_turn_spend_keys`, so a write sent again after its answer was lost is
  added once), the turn's end only while the row
  runs that turn (its closing events worded with the lineage's spend and budget read `FOR UPDATE`,
  `word_tail`, as the agent's `wordTail`) with the queue's head claimed in the same transaction,
  and the running sweep's end of a lost turn only at the `event_seq` it read; a write waits at most
  `LOCK_TIMEOUT_MS` (10 s) for the row's lock, else 503 `row_busy`, and a call at most
  `POOL_WAIT_S` (10 s) for a connection, else 503 `pool_busy` (tests
  `tests/crud/test_crud_agent_turns.py`). `edits.py` is an edit of a session, for `api/crud_agent_edits.py` (area
  `session-edits`, #6449): the agent's `PgEditRows` transaction, under the row's lock and only
  while the principal owns it, with its warm eviction, an archive's `done` summaries dismissed and
  their events; a newly done session needs `told`, checked last (`untold`), so that answer means
  the edit would pass: the agent then tells its workflow and sends it again (tests
  `tests/crud/test_crud_agent_edits.py`).
- The agent's small stores (#5299 step 5): `api/crud_agent_stores.py` (areas
  `activity-kinds`, `browser-origins`, `bridge-tabs`, `pairings`, `mcp-tokens`) and
  `api/crud_agent_notify.py` (area `notify`, sealed with the KEK under the agent's AAD), each
  route one method of the agent's store and its SQL, a transaction as one transaction: the
  pairing request's advisory lock, the accept's `FOR UPDATE` with the code hash compared in
  constant time, a push subscription under its endpoint row's lock. A tab image's bytes are
  the request's and the answer's body, checked against its sha256 name. Tests
  `tests/api/test_crud_agent_stores.py`, `test_crud_agent_notify.py`. The plugin stores
  (#5299 step 5): `api/crud_agent_access.py` (areas `access` and `plugin-sessions`: the tool
  access, each write with its warm-evict NOTIFY in one transaction; the tool listings, a
  connection test's stored only while its lease holds, under the plugin's or the package's
  row lock; the leases `…/agent/leases/{key}`, `agent_data/leases.py` over the API's own
  table `agent_leases`, as `bambuddy/copy_leases.py`, whose acquire also tries the old
  session advisory lock so an SQL-path agent pod's test makes it `busy`; the upstream MCP
  sessions), `api/crud_agent_plugins.py` (area `plugins`: the remote plugins and their
  OAuth sign-ins, sealed and opened with the KEK under the agent's AAD,
  `agent_data/plugins.py`, which also re-wraps them in the rotation; a token refresh is
  stored only while the lease `plugin-oauth:<plugin>` holds; Go's copy is
  `tools/go/core/internal/plugins`, area `remote-plugins`, held to Python's AADs by
  `tests/fixtures/plugin-seal-vectors.json`, which `tests/test_plugin_seal_vectors.py`
  writes with `UPDATE_PLUGIN_SEAL_VECTORS=1`, #8048) and `api/crud_agent_packages.py`
  (area `plugin-packages`: each write with `agent_data/packages.py` `prune_stale_rows`, the
  agent's `pruneStaleRows`; area `package-mirrors`, #6935: an archive or npm pin's file kept
  as the blob `plugin-mirror-<sha256>` by `agent_data/package_mirrors.py`, a bytes pin
  stored only while its mirror is held, and each package write releasing the holds no row
  names after a day; #7907: a commit pin's files as a zip there too, recorded by
  `POST …/plugin-packages/{name}/mirror` as `mirror_sha256` or `pending_mirror_sha256`
  only for the commit and content hash the row names and only while the package holds
  it, the approval of a re-pin moving the pending one; Go's copy is
  `tools/go/core/internal/packages`, which serves area `plugin-packages` on prod). `agent_data/access.py` holds the access writes they share.
  Tests `tests/api/test_crud_agent_access.py`, `test_crud_agent_plugins.py`,
  `test_crud_agent_packages.py`.
- Hosted plugins (#6932, spec `2026-11-21-hosted-plugin-feeds-design.md` §6.1 to §6.3):
  `hosted_plugins/` (`rules.py` the draft's paths, names and caps; `bundle.py` the publish's
  checks, the generated `plugin.json`, the deterministic zip and the content hash, a port of
  the agent's `hash.ts` pinned by `tests/fixtures/hosted-plugin-hash-vectors.json`, a copy of
  the agent's, `agent/test/hostedPluginHashVectors.test.ts`; `store.py` the SQL) over the
  agent-schema tables `ai_hosted_plugins`, `ai_hosted_plugin_files` (the draft) and
  `ai_hosted_plugin_versions` (never updated; a trigger refuses it), and `ai_plugin_feeds`.
  The bytes are blobs `attachment-<sha256>` held in `blob_refs` by holder `hosted_plugin`.
  Routes `api/hosted_plugins.py` (`/hosted-plugins`, `api` class; `GET /{name}/versions` lists
  the versions newest first for Settings' editor, #6937) and the agent's area
  `hosted-plugins` in `api/crud_agent_packages.py` (a plugin's latest version, a version's
  zip). Tests `tests/hosted_plugins/`, `tests/api/test_hosted_plugins.py`. Each committed
  hosted-plugin create, change, publish and delete, and each `plugin-packages` write (install,
  re-pin, discard, approve, enable, delete), publishes `plugin_packages.changed`
  (`core/events.py` `PluginPackagesChanged`, the name only) on the realtime topic
  `plugin-packages`, which Settings › Tools & plugins follows (#7460). A marketplace
  feed's packages are `ai_plugin_feed_packages` (#6933; a package's delete removes its rows),
  read by the agent through area `plugin-feeds` (`GET …/agent/plugin-feeds/{feed}`, the same
  module: each package at its current pin, whether it is approved, and a hosted one's version
  as its pin names it (`version`), listed only while that version's content hash is the
  pin's; `?package=` reads one package; #6936: `pin_kind`, `bytes_sha256` and
  `allow_refused` too, and `PUT`/`DELETE …/plugin-feeds/{feed}/packages/{name}` add and
  remove a package, 404 `feed-not-found` or `package-not-found`); the agent serves the feed
  itself. Test `tests/api/test_crud_agent_plugin_feeds.py`. A hosted package (#6934) is
  `source_kind` `hosted`, `pin_kind` `version`: its install and re-pin are stored only when
  that version of the hosted plugin has the content hash sent (409
  `hosted-version-mismatch`), a package of another kind cannot take a hosted plugin's name
  (409 `hosted-name-taken`; both checks and the hosted create take
  `hosted_plugins/store.py` `lock_name`), and each row answered carries
  `hosted_latest_version`.
- The agent's tool-call gate (#5299 step 10): `api/crud_agent_gate.py` (area `gate`) over
  `agent_data/gate.py`, the agent's `gate/store.ts` writers statement for statement, each one
  transaction: an entry opened (the Reset's cancels first, in their own), resolved, or decided
  against its row's record by the gate's validator under the row's lock (`gate_validate.py` and
  `gate_canonical.py`, byte copies of agent-durable's, kept so by `lint-codec-copies.sh`, with the
  shared vectors in `tests/fixtures/`), a flow's refusal, and a run grant's approval checked
  against `flow_grants` and `flow_grant_uses` under the grant row's share lock. The API builds the
  session events as the agent did, appends them in the write's transaction, and answers them
  (`logged`), which the agent hands to its event log. A decide that must know the row's run is
  live answers `live_check` and writes nothing, and the agent asks again naming the run it found
  running. Tests `tests/crud/test_crud_agent_gate.py`, `test_gate_vectors.py`.
  `api/crud_agent_pending.py` (area `pending-input`) over `agent_data/pending_input.py` is the
  rest of the gate's SQL statement for statement: the agent's `gate/projection.ts` reads, the
  orphan sweep (`gate/sweep.ts`; each cancel one transaction with its events, the session's
  `idle` and an approval's audit row), a durable turn's response read and its parked call's span
  mark (only while the turn's `turn_attempt` and `durable_turn_id` hold the session, checked `FOR
  SHARE` in the mark's transaction), and a call's recorded approval (`PgApprovalRecords`). Tests
  `tests/crud/test_crud_agent_pending.py`.
  `api/crud_agent_audit.py` (area `audit`) over `agent_data/audit_log.py` is the agent's
  `audit/log.ts` `AuditLog`: a row written (a tool call's approver copied from `ai_approvals` or
  its request's `approved` response in the same statement), a page listed, and the prune, the one
  DELETE the table's trigger lets through. Tests `tests/crud/test_crud_agent_audit.py`.
  `api/crud_agent_approvals.py` (area `approvals`) over `agent_data/approvals.py` is the agent's
  `approvals/service.ts` `ApprovalService` SQL: its reads, a pending approval made (with its
  session events), a decision written once (the guarded UPDATE, the span's context the agent
  sends, the session events and the `approval` audit row in one transaction), a prepared action
  used once by its asker for its input hash (that use given back, `approvals/release`, when the action may still run, #9994), and an MCP prepare's bounds under its advisory lock.
  Who may see or decide stays the agent's check. Tests `tests/crud/test_crud_agent_approvals.py`.
  `api/crud_agent_questions.py` (area `questions`) over `agent_data/questions.py` is the agent's
  `gate/questions.ts` `QuestionService` SQL: its reads, a `done` summary's dismissal (the guarded
  UPDATE, its events and its `question` audit row in one transaction), the attention rate limit's
  count (only while the caller holds the lease `attention-rate`, `agent_data/leases.py`, whose
  acquire also tries the SQL path's `scadbuddy:attention-rate` transaction lock; 409 `lease-lost`
  otherwise, never a count), a turn's `done` facts (`gate/doneSummary.ts` `loadDoneSummary`'s two
  reads; the text is the agent's, which redacts the turn's secrets) and its post (only while the
  turn's `turn_attempt` and `durable_turn_id` hold the session, read `FOR UPDATE`, and the session
  is the browser user's; at most `DONE_POSTS_PER_TURN`, a refusal audited `rate_limited`; the
  summaries it replaces, the events and their audit rows in the same transaction). Tests
  `tests/crud/test_crud_agent_questions.py`.
  `api/crud_agent_escalations.py` (area `escalations`) over `agent_data/escalations.py` is the
  agent's `flows/escalations.ts` `Escalations` SQL and `flows/queue.ts`'s read of a run's child
  entries: a parent's pass up and a deny's claim and release (each only while the entry is at hop
  `parent` for the session named), the hop's timeout sweep, and a delivery's claim, hand back and
  skip, with the record of a run's own calls sent. Who may answer stays the agent's check. Tests
  `tests/crud/test_crud_agent_escalations.py`.
  `api/crud_agent_mcp.py` (area `mcp-relay`, #5299 step 11) is the agent's `mcp/relayRows.ts`
  `PgRelayRows` statement for statement: the /mcp session directory (`ai_mcp_sessions`), a relay
  message's body row and its `scadbuddy_mcp` NOTIFY in one transaction (the header checked against
  the relay's shapes and the NOTIFY payload cap), a row taken or withdrawn once, and the sweep.
  Tests `tests/crud/test_crud_agent_mcp.py`.
- The agent's change stream (#5299 D4, step 11): `agent_changes/hub.py` (`ChangeHub`, component
  `agent_changes/component.py` `CHANGES`) registers the agent's five NOTIFY channels on the
  process's one `PgListener` (before it runs) and taps `PgNotifyEventBus` (`taps`) for
  `scadbuddy_events`, so it opens no connection; `api/crud_agent_changes.py` (area `changes`,
  `GET …/agent/changes`) serves each agent process one server-sent event stream of them, in the
  listener's order. A reconnect's `Last-Event-ID` (a logged event's id, or `0`) is replayed from
  the `events` log (`position`, `replay`, at most `REPLAY_MAX`; else `resync`) before `ready`. A
  stream's queue is bounded (`QUEUE_MAX`): a reader that falls behind loses it and gets a replay
  and `reconnected`, as every stream does when the listener reconnects, and the listener never
  waits on a reader. `STREAMS_PER_CREDENTIAL` (per credential and peer address, `stream_key`)
  and `STREAMS_MAX` cap them (429). uvicorn waits for open responses before the lifespan's
  shutdown, so the component chains a SIGTERM/SIGINT handler
  in front of uvicorn's that ends every stream first. Tests `tests/crud/test_crud_agent_changes.py`.
  `api/crud_agent_publish.py` (areas `publish` and `session-reads`, #6501): the NOTIFYs the
  agent sent outside a store's write, a `session.*` bus event on `scadbuddy_events` (each field
  checked, so the payload stays small) and a warm eviction on `scadbuddy_warm_evict`; and two
  reads of a session's own events in `agent_data/events.py`, its open calls (`open_calls`) and a
  child's text before a call (`reasoning_deltas`), the agent's statements. Tests
  `tests/crud/test_crud_agent_publish.py`.
  `api/crud_agent_sweeps.py` (areas `session-sweeps` and `forget-rows`, #6501): which of up to
  `LIVE_IDS_MAX` session ids still have an `ai_sessions` row, for the agent's directory sweeps;
  and a forget's last step, only for a session with an `ai_forgotten_subjects` row (409
  `not-forgotten` otherwise): its `ai_session_entries` rows and its row in one transaction, then
  the `ai_session_file_bytes` no file names (a failure left to the agent's sweep) and the
  warm-evict NOTIFY. Tests `tests/crud/test_crud_agent_sweeps.py`.
- `backend/scadbuddy/flow_triggers/` — runs started on a schedule or an event (#2484,
  spec 2026-10-11 §12): `store.py` (`flow_triggers`, their standing grants and fires),
  `fire.py` (the `flow_trigger_fire` activity on the `library` queue), `events.py` (the
  event bus to `FlowTriggerFire`, one per trigger and event, an order event one per
  trigger and status change, `_change_fires`); the workflow and the
  Schedules are `workflows/flow_triggers.py`, routes `api/flow_triggers.py`. A fire reads
  everything from the trigger's row (the Schedule carries the trigger id only) and runs
  as its creator, with a run grant only from a standing grant a person approved; never
  take an author or a grant status from a body. A trigger pins a version; any edit
  returns its standing grant to requested (the one exception: a built-in flow's move,
  `flows/builtin.py` `move_keeping_grant`, which `move_builtin_triggers` and
  `camera/builtin_flows.py` `_move_own` call, #4673, #9928, #10619), and an approval names the state it saw
  (`seen`); a fire is admitted, and a standing grant spent, under row locks.
  The `orders` bound (#4252, orders spec §7.2): `GrantRule.orders` (ids, or `"any"`)
  bounds `queue_print` and `tool` by the order the call names (`CallFacts.order_id`: an
  order tool's `order_id`, a line item print's source); a run grant seeded for an order's
  event is `narrowed_to_order` (each rule keeps its index, which the standing grant's
  counters are kept by). `queue_print`'s source `{"order_id", "order_item_id"}` posts to
  `order_item_print` with the call's key and follows the attempt's run; a refusal before
  it starts is the outcome `refused` with `problem` (`requote_needed`), and
  `RouteRefusedError.problem` carries a route's problem `type`.
  Order events (#4252, orders spec §7.1): the kinds `order.changed` and
  `order_item.changed` fire once per row of `order_status_changes` (kept by a trigger on
  `orders` and `order_items`; keys `order:<id>:<status>:<change>` and
  `order_item:<id>:<status>:<change>`), never per event: an event reads the newest
  `CHANGES_HEARD` rows of its order or item (`events.py` `_change_fires`), so a plain edit,
  a hold or a release fires nothing, a return to a status fires again, and a change before
  the trigger's `live_since` (made, its event last edited, or last resumed) or already fired is
  skipped. An item
  attempt recorded with no status change fires nothing. `EventTiming.subject` `{kind, id?}` (the kinds `EventKindSpec.subjects` may list are `SUBJECT_KINDS`, `backend/scadbuddy/core/event_kinds.py`) (a stored
  or sent `slug` reads as a template subject; no migration) and `match` (the fields and
  values the kind's `EventKindSpec.matchable` lists, `core/event_kinds.py`), both applied in
  `TriggerStore.event_triggers` before a fire starts; an order fire's `customer_id` is
  read from the order's row (`order_facts`), and an item event for an item gone since
  fires nothing. `trigger()` returns `OrderChanged` /
  `OrderItemChanged`.
  Print blocks (#9889, spec `docs/superpowers/specs/2026-12-05-queue-blocked-flows-design.md`):
  `print.blocked` and `print.unblocked` fire once per block (key `block:<block id>`,
  `events.py` `_block_fires`), their facts read from the run's record of the block
  (`TriggerStore.print_block`: `PrintRunStore.block`, the run's printer and its name, and
  the run's own `print_runs.slug`); subjects `printer` and `template`,
  `match` on `reason`. A `print.blocked` fire whose block has ended is skipped "block ended"
  in `fire.py` `_decide`, before `admit`, so it takes none of the hourly cap. `trigger()`
  returns `PrintBlocked` / `PrintUnblocked`.
- `backend/scadbuddy/operations/` — the `operations` record (`store.py`, the table
  `operations`), `kinds.py` (`OperationKind`: a kind's check, its effect, its
  attempts, and its queue) and `component.py` (`OPERATIONS`, `OperationsDep`). A
  feature registers its kinds by exporting `OPERATION_KINDS` (a `KindsBuild`) from its
  `scadbuddy/<feature>/operations.py`, found like components, never by editing a list.
  Each worker serves only its queue's kinds: the Bambuddy kinds are
  `bambuddy/operations.py` (queue `bambuddy`); the flows' are `flows/operations.py` (queue
  `projects`); `library/operations.py` (queue
  `library`, #1054) exports the library pins with a model's lifecycle
  and edits (`library/model_operations.py` `model_kinds`: create, import, patch,
  duplicate, delete, source, README, thumbnail, sibling files, restore and upstream; an
  upstream merge that would conflict is refused by the route, so its merged text never
  enters a history), a model's media (`media_operations.py`), outputs
  (`output_operations.py`: create, thumbnail, delete with its inbox copies until #1060
  splits the Bambuddy part out), assets (`asset_operations.py`: upload, fetch), font
  install (`font_operations.py`) and the preset writes that run openscad
  (`preset_operations.py`; a preset delete stays a plain route). Request bytes too large
  for a workflow payload (a create's source, thumbnail, README, a patch's presets, an
  import's or asset fetch's URL, an asset, an output's thumbnail, a media upload) go
  by claim check: `operations/claims.py` `ClaimStore`, under `cache/claims/`, named by
  sha256 so a re-send keeps its key. A media upload is streamed, never read into
  memory: `ClaimStore.hold_file` moves the streamed file in under the digest hashed
  while it streamed, and the run links it (`ClaimStore.link`) to a staging file of its
  own, so the claim stays for its release. `run_operation(..., claimed=)` releases them once
  the answer is final: only what its own `hold` created, unless a later put rewrote it
  or a running operation names the digest; the rest go to the
  `housekeeping_sweep_claims` sweep (on the prune Schedule, so sweeps off still sweeps
  them). A library upload (`POST /print/library/files`) on a remote store is claimed in
  the blob store instead (#7373, `operations/blob_claims.py` `BlobClaims`): its body is
  spooled node-local (`ContentStore.spool`), hashed as it streams and put once as the
  `library` blob `library-upload-<sha256>` (`ContentStore.put(..., digest=)`, so no second
  hash), and the run reads that blob on any replica (`store: "blob"` in the request; a
  native file indexes the same object, `NativeLibrary.adopt`). A release removes the row
  only while its `touched_at` is the request's own put; the claims sweep removes one older
  than `CLAIM_MAX_AGE` (`sweep_upload_blobs`), and `sweep_library` leaves it alone. A
  request with no `store` (the local store's, or an older build's) is a claim file, as
  before. `run_operation` refuses an inline request over `MAX_REQUEST_BYTES` (128 KB)
  with 413. A kind reads the state when it runs, never a route dependency, so a test
  replaces a store on the state (`state.libraries = store`). `api/operations.py`
  `run_operation` is how a route runs a kind (`Idempotency-Key` header; 202 with the
  operation past the deadline) and serves `GET /operations/{id}`. The browser's
  `command()` (`frontend/src/api/client.ts`) and the agent's (`agent/src/tools/command.ts`)
  send the
  key, re-send it after an answer that never arrived, and follow a 202.
  A change to how a result's 3MF is written that makes a cached one wrong raises
  `render/job_models.py` `PLATE_WRITER` (#9663): `piece_key` takes it, and `reuse_done`
  skips a job an older one wrote. Raising it also adds a new patch id for it to
  `workflows/models.py` `PLATE_WRITER_PATCHES` and keeps the older entries: a run recorded
  at an older writer replays with that writer's piece key (`workflows/ctx.py`
  `piece_writer`), and `PieceRequest` takes only those writers' keys
  (`tests/test_workflow_models.py` checks that the newest entry is `PLATE_WRITER`).
  `render_key` coalesces identical *jobs*; `piece_key` dedupes identical *openscad
  renders* across jobs. Never swap them. A third key, `geometry_key`
  (`render/geometry_cache.py`, the `piece_geometry` table), is a mesh model's only: its
  `scene.json` with each colour reduced to which colours are equal, its meshes and its
  parameters, so a recolour edit (a new revision, a new piece key) keeps it. On a hit
  `RenderPiece` runs `reuse_geometry` (the rendered piece's files copied, `layout.json`
  and `preview.glb` recoloured) and then `finish_piece`, never openscad. A `.scad`
  template gets no geometry key: its colours can flow into anything the program
  computes, so only rendering it tells. Template pipelines (#427): `TemplatePipeline`
  runs a template's `pipeline/pipeline.py`, or the built-in default, `exec`'d in the
  workflow sandbox; `MigrateInputs`; `ctx.py` (the `ctx` a pipeline gets),
  `pipeline_activities.py` (`load_pipeline`, `pack`, `write_output`,
  `run_template_activity`, `migrate_inputs`), `template_process.py`/`template_runner.py`
  (template Python in its own process group, env allowlisted), `verify_pipeline.py`
  (for `verify.sh`). `scadbuddy/template.py` is the surface a template's
  `activities.py` imports.
- `backend/scadbuddy/slicing/` — the native slicer's Python side (#3822, spec 2026-10-16
  §5, plan `docs/superpowers/plans/2026-10-16-native-slicer-rust-worker.md`), on
  `slicer_backend` `native`: `models.py` (`slice_plate`'s payloads, pinned to the Rust
  worker by a vector file), `profiles.py` (Bambu Studio's tree in the API image,
  `/opt/slicer-profiles` from the Dockerfile's `slicer-dist`; `Profiles.version` keys the
  slices), `presets.py` (a `SlicePlan` built into machine, process and filament files,
  `native_preset_key`), `slice_info.py` (grams and G-code from the sliced 3MF),
  `transfer.py` and `transfer_token.py` (the slicer worker's transfer URLs: presigned S3
  GET or the internal blob routes, a token MACed under a KEK-derived key; on S3 the sliced
  3MF's upload is a presigned POST of a staging object, its policy's `content-length-range`
  bounding it at `MAX_SLICED_BYTES` (#10768), `Transfers.mint_output_put`, which
  `finish_put` freezes, checks and copies to its content key server side, #4231; never log one;
  the print worker's LAN read URL is minted by the API too, `POST …/print/transfer-urls`,
  always the internal route's, `READ_TTL`, only for a key the content index holds live as
  a slicer's output (`SLICE_KIND` with `SLICED_OUTPUT_META`, which `Transfers.finish_put`
  merges and `store/index.py` `put_in` keeps, under the content-addressed key of its
  bytes, `store/content_models.py` `content_index_key`, #6179; never the slicer's inputs)
  that is a sliced file of a run in use (`bambuddy/runs.py` `PrintRunStore.transferable`,
  #6122: the run's `print_run` hold in `blob_refs`, which `slice_run` takes for a LAN run,
  the run's end drops and `reap_run_holds` sweeps, or a completed slice row of its
  subject while the run's result marks it a LAN run with prints still to start, #6586; the hold outlives the row), else 403 `transfer-refused`; ScadBuddy strips print-host credential keys
  whenever it parses a preset, and never stores, forwards or writes them into a slicer
  file (`core/credentials.py` `strip_credentials`, applied at parse in `bambuddy/models.py`
  `LocalPresetDetail`, nested keys too); no copy of Bambuddy's local presets is kept
  (#7244); one window remains: preset files that older builds put in the
  content store keep the keys until the content sweep collects them; the print worker, which holds the Bambuddy key,
  can still read Bambuddy's local presets, including any such keys, in the bytes Bambuddy
  sends, and what protects them is the Bambuddy key's scope; a backend that
  fails the read is 503 `store_unavailable`, #5298 Task 32),
  `store.py` (`native_slices`; its blobs held in `blob_refs` while the row stands),
  `start.py` (`start_native_slice`: one running execution per copy, subject, copy sha256
  and presets, which the dialog and the run share; the dialog's Reslice gives a
  completed slice a new row of its own, `reslice_of`, #4433; the lost-row repair), `preview.py` (the
  dialog's reads under `?slicer=native`) and `component.py` (`SLICING`).
  `project.py` (#10164) joins a plan's preset files into one Bambu Studio project config
  (`project_config`), for "Download for printer": `bambuddy/printer_export.py` and the
  route `GET /print/outputs/{output_id}/printer.3mf` (`docs/features/preview-and-3mf.md`).
  The page and the agent make that file as the operation `printer_export` (#10194,
  `printer_export/operations.py`, route `POST /print/outputs/{output_id}/printer-export`),
  and read the finished file from `printer_export/files.py` `ExportFiles`.
  The export plans every plate and joins the plates' plans (`printer_export.project_plan`,
  #10171); `project_config` refuses presets that are not one per filament of the file
  (`ProjectFilamentsError`), and writes each value as Bambu Studio writes its option's type
  (`studio_value`, #10229; the types are the generated `option_types.py`,
  `scripts/generate_option_types.py <version>`, which a Bambu Studio bump runs again).
  The export also states the printer's own nozzles and AMS units
  (`bambuddy/machine_state.py`); a print's file does not (`tests/api/test_printer_export.py` `test_the_file_a_print_slices_keeps_its_own_nozzle_stats`). With `SCADBUDDY_TEST_BAMBU_STUDIO` naming a Bambu Studio CLI
  (a program that takes its arguments), `tests/api/test_printer_export.py`
  `test_bambu_studio_slices_every_plate_of_an_export` slices real exports with it;
  `ci.yml`'s `backend-pytest` names the test image's `/opt/bambu-studio/AppRun` (#10227).
  `process_values.py` `applied_to_copy` applies the filament presets' process
  values to a copy; the slice's prepare and that export both call it.
  What a native slice keeps of a file: `--load-settings` (ScadBuddy's process preset)
  replaces the file's own process keys, `enable_support`, `support_filament` and
  `support_interface_filament` among them; the supports option passes only enable, type and
  build-plate-only (`supports.py` `SCALAR_KEYS`). An author layout (`render/bambu3mf.py`
  `layout_of`: a `print_settings_id` other than ScadBuddy's placeholder) keeps its scale.
  Each plate's objects move as one group, by translation only, as Bambu Studio's "Adapt
  Settings" moves them
  ([`update_objects_position_when_select_preset`](https://github.com/bambulab/BambuStudio/blob/8e524a39d4c4cd0541801c1c46d2f77debb0bf1d/src/slic3r/GUI/Plater.cpp#L20417)):
  when the file's bed is another size, their box is centred on the area every extruder
  reaches (`PlateGeometry.usable`); on a bed of the same size, only a box outside that
  area moves, by the smallest shift; a box that does not fit keeps its place, where Bambu
  Studio re-arranges it (`objects_within_reach`, #6820). An A1 mini layout at x 0..180
  failed on the H2C, whose right nozzle reaches x 25..330, with "Found G-code in
  unprintable area" and T65535; the same file moved to x 75..255 sliced (measured
  2026-11-20, BambuStudio 02.08.02.61). It keeps its tower unless the target's extruders cannot reach it, it stands on
  its plate's objects' box (#3770), or the print asks for "No sparse layers" and the tower
  is inside that keep-out or rod band of them (#6735, `send.Target.no_sparse_layers`); the tower is judged at the size the slice builds,
  `tower_footprint` with each plate's own filaments (`send.plate_filaments`; every filament the file lists when a plate's cannot be read) and the file's rib wall (`towers_within_reach`, in
  `bambuddy/send.py` `_laid_out_for`). A sliced file, another
  slicer's, or one past the caps (`layout_of` `as_is`) prints as it is. The headless CLI
  draws no plate covers (its GLFW is Wayland-only) and copies the input's (#6170).
  `workflows/slicing.py` is `SliceWorkflow` on the `library` queue (activities in
  `workflows/slicing_activities.py`, the run's `slice_run` and `print_sliced_upload`
  among them); the print worker only starts it. `api/internal_blobs.py` is the hidden
  `GET`/`PUT /api/v1/internal/blobs/{key}` the worker reads through, and writes through
  off S3.
  `SliceWorkflow` histories replay from `tests/fixtures/slice_workflow_histories/`; a
  change goes behind `workflow.patched`. The worker is `workers/rust/`
  (`scadbuddy-slicer`, README "Slicer worker").
- `backend/scadbuddy/printers/hot_path.py` — the native hot path (#3818 tier A, plan
  `docs/superpowers/plans/2026-10-18-hot-path-without-bambuddy.md`): a print that
  touches Bambuddy nowhere. `hot_path_native(settings, path)` decides per run from the
  stored backends (`slicer_backend`, `library_backend` `native`, `store_backend` `s3`,
  `NATIVE_STORES`) and
  the printer row's resolved path; there is no stored switch of its own.
  One request may choose (#5352, print-flow spec §2 "As built: the request picks the
  path"): `PrintRunRequest.path` `bambuddy` is Bambuddy's queue whatever the row says
  (`run_route`/`ensured_route` `asked`, no LAN report read; the printer must link
  Bambuddy), and `native` is refused when the run would not go over the LAN
  (`LAN_PATH_REFUSAL`). Every reader that takes the request passes it: the dialog's
  checks (`dialog_route` `asked`), the background and quote slices (`slice_route`
  `asked`, `SliceQuoteRequest.path`) and the analyzers (`AnalysisRequest.path`). The LAN
  start sends all four calibrations (#8725, `printers/lan.py` `calibration_fields`, keys
  from Bambuddy's `start_print`, cited there): the run's resolved options (the request's,
  else the remembered choice), else Bambuddy's default (`options.lan_calibrations`: bed
  levelling, flow dynamics and nozzle offset `auto`, vibration on), carried to `lan_print`
  in `LanPrintInput.calibrations`. No route refuses a calibration. An order print
  with `path` `bambuddy` of a quote sliced over the LAN slices again (orders spec §5.4). A
  native run passes `client=None` (`bambuddy/client.py` `maybe_client`), reads printer
  state from the LAN report (`printers/reports.py`), and its filaments are the loaded
  trays, each with the SB spool it holds (#6262: `FilamentInventory.trays`, found by its
  tag or a person's tray link; its presets by `sb_number`, `filament/presets.py`). The
  run's plan and the dialog's background slice read them alike where they run
  (`filament/inventory.py` `read_sb_spools`: the API's Postgres, or the print worker's
  CRUD routes `…/print/filament/trays` and `…/filament/presets`, area `filament`,
  `RemoteFilamentTrays`),
  the run from the printer's stored report; a failed read plans on the trays alone. On
  Bambuddy's path the picker offers SB spools too (#6262 Task 7: `build_options` over
  `FilamentInventory.rows`, each placed by a printer's report, else by Bambuddy's
  assignment of its linked spool), so a plan names SB numbers (`FilamentPlan.ids`
  `"sb"`); a `"bb"` plan (an old client, an in-flight workflow's input) is mapped at read
  by `filaments.sb_plan` (`bb_to_sb`), in activities and routes only, never in workflow
  code, an unlinked slot dropped. The worker reads both through `…/filament/rows` and
  `…/filament/bb-to-sb`. The tray question's answer
  (`POST /print/printers/{id}/trays/{ams}/{tray}/spool`) takes the SB number, places it
  at the tray, then, on a printer linked over the LAN, configures the slot with the spool's
  values over ScadBuddy's own link (#7641, `printers/tray_configure.py` `configure_tray`;
  its answer's `configure` says what was sent, or why nothing was). It writes nothing to
  Bambuddy. A
  LAN start books its slots' grams as `print_started` estimates at the plate's start in
  `filament_spool_events`, and a print end the report times books its `print_ended` at that time (`filament/prints.py`); the run's settle books any start still open as its actual
  (`done`) or 0 (`filament/print_uses.py`, `print_use_hook`; on the worker through
  `…/filament/print-uses`, `RemotePrintUses`). ScadBuddy's own spools are the `filament_*`
  tables (#6261). The `native` provider, its `/native-spools` routes, the `native_spool_*`
  agent tools and Settings' editor are gone (#6262; the old anchor `#native-spools` lands
  on Settings' Filament section), and so is the spool providers' overlay: the print dialog reads the
  SB spools. A migration carried each person's tray link to the SB
  spool's tray place, and the old tables (`native_spools`, `native_spool_uses`,
  `physical_spools`, `spool_provider_records`, `spool_record_links`,
  `spool_provider_refreshes`, `tray_spool_links`) were dropped in #6348
  (`20261118T1235Z_drop_native_spool_tables.sql`).
  `printers/ams_mapping.py` computes `ams_mapping`/`ams_mapping2` from the
  plan's trays and `printers/nozzle_mapping.py` an H2C rack print's `nozzle_mapping`
  (measured values in the spec's §2); `printers/lan.py` is the FTPS upload, the MQTT
  command and `LanPrinter.request` (a command sent and its reply awaited, #7276).
  A printer's K-profiles and AMS slots go over the same link (#7276, plan
  `docs/superpowers/plans/2026-11-25-filament-hardware-off-bambuddy.md`):
  `printers/lan_commands.py` (the MQTT payload builders, pure; each names its Bambuddy
  `bambu_mqtt.py` lines at the pinned commit), `printers/native.py` (`lan_row`, the 409
  `not_lan_linked` gate, the stored-report status and the `LanCommandSender`),
  `printers/kprofiles.py` (the K-profile bodies and their LAN steps), `printers/ams_slots.py`
  (the slot bodies, the guard and the configure values), `printers/command_data.py` (ScadBuddy's
  own K-profile notes and slot presets, on the rows pool) and `workflows/lan_command.py`
  (`LanCommand` on the `bambuddy` queue, AUTO_UPGRADE; histories replay from
  `tests/fixtures/lan_command_histories/` in `tests/test_lan_command_replay.py`, so a change to
  its commands goes behind `workflow.patched`). It is a new workflow type: roll
  `scadbuddy-print` with `Recreate` (README, "A release that needs `Recreate`"). Routes:
  `api/printer_kprofiles.py` and `api/printer_slots.py`. The type profile fill and the 3DFP
  fetch read a printer's K table over the same link (#7604, `printers/native.py` `LanKTables`,
  the `Printers.k_tables` property): only printers linked over the LAN
  (`filament/types.py` `LAN_LINKED`) are read. `BambuddyClient` has no call to a printer's K
  table; its `put_spool_k_profiles` is the filament sync's push of a spool's K values.
  `slicing/catalogue.py` and `slicing/values.py` give a native run the image's
  presets and a process preset's values in Bambuddy's shapes, with ScadBuddy's own
  filament and process presets as `local` `sb-<id>` refs (`Profiles.own`, #7176, #9991). No Bambuddy local
  preset is offered, valued or sliced (#7244, the owner's decision of 2026-11-23: the kept
  copy `held_local_presets` was dropped in #7275; a binding or override
  that names one is refused, `presets.py` `bambuddy_local_refusal`, and the dialog says so,
  `resolver.py` kind `no-preset`); cloud user presets are not offered, D5. `print_library/copies.py` files the laid-out per-print copy in the
  native library, marked with its run's subject (`library_files.print_subject`, as is
  its slice); `print_library/sweep.py` `sweep_print_copies` (housekeeping
  `NATIVE_COPIES_SWEEP`, #4337) trashes a folder's superseded copies and what nothing
  records, as Bambuddy's inbox keeps its copies; a moved, restored or copied one is the
  person's (no subject). The Customize page, the dialog's
  first read and its analysis, and History ask Bambuddy nothing on these
  backends (#4601, #4629); History reads Bambuddy's queue only after its button, and
  its print list asks for ScadBuddy's own records only, which Python's route refuses
  (#10142, `docs/features/print-history-and-watcher.md`).
  A LAN print's records (#4644, #4543): `print_succeed` writes its `output_last_prints`
  row (`print_route` `lan`), and `lan_print` saves its rack picks keyed by run and
  `subtask_name` (`rack_nozzle_*`'s `lan_run_id`, `lan_subtask`); the follow's read hooks
  (`Follower.on_read`: `printers/progress.py` `lan_last_print`, `rack/usage.py`
  `lan_settle_hook`) move the row and settle the picks, `lan_wait` each earlier copy's;
  first, the printer's watch settles each start's picks as its report ends it, timed to
  that report (`printers/reports.py` `advance_print`, #5138, #5142). A LAN print keeps
  `output_last_prints.sent_to_bambuddy`, so the output still says "Send again" (#5143).
  A run of several plates or copies is its own queue (#4541, `workflows/printing.py`
  `_print_lan`): it succeeds at its first start (a queued run, below, before it), then `lan_wait` (`printers/print_activities.py`,
  over the watch's `printer_reports`) waits out each print before the next starts, and
  `print_lan_update` rewrites the result (`PrintRunResult.lan_waiting`, `lan_stopped`).
  A busy printer (#6871, plan Decisions 8-21): a run planned with the stored setting
  `lan_queue_when_busy` (on by default; one print too) reads the printer first
  (`lan_check`, behind `BUSY_PATCH`). When it is busy the run succeeds with nothing
  started (`PrintRunResult.lan_queued`, every print in `lan_waiting`), and its
  `PrintLanSequence` waits for the printer and a cleared plate before the first start.
  A run's spools (#8683): a native run honours its plan's `force_colour_match` (on by
  default, behind `SPOOL_WAIT_PATCH`). It reads the printer's trays before each start
  (`lan_spools`, `printers/spool_wait.py`, `bambuddy/trays.py` `spools_in_trays`); while no
  tray holds a chosen SB spool, or a planned tray lost its colour, the run succeeds queued
  (`PrintRunResult.lan_awaiting_spools`) and its sequence waits, reads the printer again,
  then starts with those trays mapped. Off, the check and `print_plan` refuse a chosen
  spool in no tray with a 422, and `lan_print` maps SB numbers to trays (`_tray_mapped`).
  At a start only a tray that feeds the nozzle the slice prints the slot from counts
  (`LanSpoolsInput.sides` and `LanPrintInput.sides`, from `PlannedRun.nozzle_plan`, or
  for a file sliced already from its plate's nozzle table, `PlatePlan.sides`;
  `trays.sides_of`, `feeds_side`; every tray with the Filament Track Switch): a spool or
  colour on the other side waits, named with its side ("… into the left AMS"), or with
  the flag off is refused by side. The run never slices again (the owner's decision of
  2026-11-29 on #8683). A failed read of the trays' SB spools is tried again, then marks
  each SB slot `unread`: the run waits and reads again, and asks no one to load it. A
  first check with no report of the printer at all (fresh or stored) does the same
  (`spool_wait.unread_spools`, #8842). While every awaited spool is `unread`, the run's
  `LanRunControl.waiting_for_trays` is true and the strip says the trays are read again.
  The plan carries at most `filament/models.py` `OTHER_SPOOLS_MAX` of the SB spools no
  tray holds (`read_sb_spools`, #8842), and every spool the plan names besides; the
  dialog's list (`route_trays`) is not bounded.
  The card (`PrintRuns.lan_waiting`) puts such a run, and one that waits for an answer
  about supports, after the runs that can print, and
  `queue_place` still counts it, as it may go back to the busy queue ahead of newer runs.
  A queued run's place is counted when it is shown (#8908, `printers/progress.py`
  `live_place`): every print route that answers a run to a client
  (`GET /print/runs/{run_id}`, the run's start and its follow, `…/stop` and
  `…/plate-cleared`, #8995; `api/printing.py` `_shown`) answers `result.lan_queued.place` read again, and the progress gives it as
  `lan_run.queue_place`. The place a run stored when it checked the printer can be stale,
  so no reply shows it (only the print worker's CRUD routes answer the stored value).
  A slice that says an object needs supports (`bambuddy/filaments.py` `needs_supports`)
  holds a native run before its first start (#10167, `SUPPORT_CONFIRM_PATCH`,
  `PrintRunResult.lan_awaiting_supports`, `LanRunControl.awaiting_supports`): its sequence
  waits for the `supports_confirmed` signal (`POST /print/runs/{id}/supports-confirmed`),
  then reads the printer and its trays; `docs/features/print-dialog-and-slicing.md` has the rest.
  A native run that waits for a tray's planned colour (no SB number) is listed for
  "Needs you" by `GET /filament/awaited-trays` (#8841, `filament/spools.py`
  `awaited_trays`): the run's printer, the slot, the material and colour (`label`), the
  nozzle side and `since`, never an `unread` one.
  The sequence asks for a cleared plate only while none was said since the printer's last
  print ended (`LanSequenceWorkflow.plate_is_clear`); `GET /filament/spools?awaited=true` lists the awaited spools for "Needs you",
  each with `awaited_since` (the earliest `AwaitedSpool.since`) and `awaited_by` (the runs, with the names of the print and the printer), never an `unread` one.
  A change to what a native run reads must keep `e2e-stack/`'s recorder pass at zero.
  A native file's associations (#6395): `print_library/associations.py` (`RELATIONS`, the
  one list; `library_file_associations`), routes `api/library_associations.py`, which adds
  the implied ones read live (a model's `mesh_source`, an output's copy). A trashed file's
  rows are hidden, not deleted (a restore shows them again); a purge deletes them by FK, and
  a model's delete (`api/models.py` `delete_template`) deletes the model's.
  The native library's ranked search (#7336) is Go core's (`tools/go/core/internal/librarysearch`,
  area `library-search`, `GET /api/v1/library/search`); Python's `GET /print/library/search`
  stays the name-only search of either library, and clients fall back to it. The migration
  `20261216T0030Z_library_search_trigram.sql` creates `pg_trgm` (trusted, so the database owner
  may) and the trigram indexes on `lower(name)` of `library_files` and `library_folders`.
  Copies between the two libraries (#5355): `print_library/copy.py` (the plan's walk,
  the batch, the ``library`` queue activities), `copy_models.py`, `copy_store.py`
  (`library_copies`, `library_copy_files`), `workflows/library_copy.py` (`LibraryCopy`,
  AUTO_UPGRADE, one execution per distinct request: `copy_id`; its histories replay from
  `tests/fixtures/library_copy_histories/`, so a change goes behind `workflow.patched`), routes
  `api/library_copy.py` (`POST`/`GET /print/library-copies`, and `/print/bambuddy-library`,
  Bambuddy's library browsed as a source on `native`). A file whose SHA-256 the target
  holds is skipped (Bambuddy's `file_hash` and the native rows' `sha256` compare
  directly), each selected folder's path is kept, nothing at the target is deleted or
  overwritten. The bytes go into Bambuddy through `send.upload_raw`, the one raw upload
  path (`ensure_raw_copy` uses it too), and into the native library through
  `NativeLibrary.upload` (`StoreFullError` is a failed row naming the 507). Each file
  counts its own tries (`attempts`, limit `MAX_FILE_TRIES`: every try, whether the
  library answered, did not answer, answered 429 or the try never ended) and, apart, its
  5xx answers (`server_errors`, 507 aside, limit `FILE_ATTEMPTS`); any other answer fails
  the file at once, except a 401 or 403, which fails the whole copy (`CopyRefusedError`).
  A session advisory lock per target library and SHA-256 (`TargetLocks`) keeps two
  copies from putting the same bytes twice, and the status route matches the execution by the
  row's `run_id`; a row with no run id falls back to `close_time >= started_at +
  NO_RUN_ID_MARGIN` (5 min) (#5424). Agent
  `copy_library_files` and `get_library_copy` (`agent/src/tools/libraryCopy.ts`);
  `list_library`'s `source: bambuddy`; frontend `components/library/LibraryCopyDialog.tsx`.
  A native run of several prints starts the later ones in `PrintLanSequence`
  (`print-lan-<run id>`, `workflows/printing.py` `LanSequenceWorkflow`), and a run queued
  on a busy printer (#6871) starts all of them there, the first included; its controls
  (#4942, #4939) are `POST /print/runs/{id}/stop` (cancels the sequence, which records
  `lan_stopped`) and `…/plate-cleared` (the `plate_cleared` signal, for a run planned with
  the stored setting `lan_require_plate_clear`, behind `PLATE_CLEAR_PATCH`, for a run
  without it that gave way to a run put before it (#11779, `lan_give_way`), behind
  `GIVE_WAY_PATCH` and `PLATE_CLEAR_PATCH`, and for a run
  queued on a busy printer, whatever that setting says, behind `BUSY_PATCH`). The strip
  shows each printer's first waiting run (the order a person set,
  `PrintRunStore.order_waiting`, then the oldest) and only reads; a run whose sequence is gone is
  recorded stopped (`end_gone_sequences`) by the run-holds sweep (`RUN_HOLDS_SWEEP`, on the
  prune Schedule, so within `PRUNE_INTERVAL`, 300 s, sweeps off too), by the native-copies
  sweep, or at once by a control sent to it. A queued run's `queued_for_print` is read
  from the printer's live state (`printers/progress.py` `printing_now` over its stored LAN
  report within `MAX_AGE`, `api/printing.py` `_report_state`, else on the strip the card's
  own state, #9912), so its text turns to the plate once the print it waited for ends. The
  strip's clear offer reads `_report_state` alone, as the plate clear's refusal does
  (#9791). `components/print/LanRunControls.tsx` shows the controls from
  `PrintProgress.lan_run` and `PrinterNow.lan_run`; the agent's are `stop_print_run` and
  `confirm_plate_clear`.
- `backend/scadbuddy/filament/` — the filament data model (#6261, epic #6260, spec
  2026-11-14): `catalog.py` (configurable catalogs, no code enums; materials, subtypes,
  brands, categories and effects keep names and aliases in `filament_<kind>_names`, one key
  space per catalog, a subtype's per material, filled by a trigger and `set_aliases`; every
  name lookup goes through `find_by_key` or `resolve_or_add`, the type match
  `SpoolTypeStore.match` included, #6706), `types.py`
  (`effective()`: spool → type → subtype → material, the one resolver; a type's save
  looks up its price-book row by identity, alpha included, and writes no book row; a spool
  overrides a type's `drying_temp_c` and `drying_hours` as any other value: a spool's
  `drying_defaults` and a `dried` event that leaves them out take the spool's, else the
  type's, else the subtype's, else the material's, #6720, R-6714-18; each type K row has a
  `source`, `person`, `profile`, `printer_calibration` or `profile_fetch`, R-6714-19; the
  3DFP fetch writes and removes only `profile_fetch` rows, `merge_k_values`, #6857),
  `profile_fill.py` (#6714, #6720, plan
  `docs/superpowers/plans/2026-11-20-filament-type-from-profile.md`: a type's empty print and
  drying values from its slicer profile, but not a drying value its subtype or material sets
  (a refresh offers it, R-6714-20); its linked Bambuddy spools' K values while it has none,
  then each LAN-linked printer's K calibrations of a preset's `filament_id`, read over
  ScadBuddy's LAN link and validated entry by entry (#7604), into a key with no row or over an older `printer_calibration` row only,
  `SpoolTypeStore.add_k_values`, so a person's K value stands),
  `spools.py`
  (instances and tag bindings; every writer locks the tag before the spool; archive closes
  the open binding, and since #7684 takes a `reason` (`finished`, `respooled`, `damaged`,
  `other`; optional on the API, the sync's archives record `other`) and a final weighing
  (`final_reading_g` or `final_grams`, booked as a `weighed` event just before the
  `archived` one by `add_event`'s rules), and the `archived` event's `data` keeps the
  closing, `ledger.closing`: `started_g` and `started_from`, `ledger_consumed_g`,
  `final_filament_g`, `scale_consumed_g` and `drift_g`; a person's archive that leaves grams on the spool, unless the reason is `respooled`, books them as a
  `non_print_waste` event just before the `archived` one (#7167, `archive_on`; the metrics
  keep them apart from `wasted_g` as `non_print_waste_g`, and the Prometheus series is
  `scadbuddy_filament_non_print_waste_grams`); `GET /spools/{id}/closing` is the
  archive dialog's preview with its notices against the setting
  `filament_weighing_finished_left_g`; a `SpoolDraft.continued_from` (a respooled spool,
  archived) links the new spool's `created` event and the source's `archived` event,
  `continued_from` and `continued_as`, 422 `continued_from_not_archived` otherwise;
  `detail()` is the spool page's read: tags, last tag and its holder, the
  grams `basis`, `in_use`, an archived spool's `closing`; `ledger()` pages every spool's events by an opaque `(at, seq)`
  cursor; `low_stock` is computed per spool against its effective `low_stock_pct`, else the setting `filament_low_stock_pct` (20 by default, read once per call, before the store takes a pool connection, by its `defaults` reader (`FilamentDefaults`); the summary's `value_left` is Go's cost of each spool's grams left (`filament/values.py`), which falls back to `filament_default_cost_per_kg` when the spool's own cost and its type's are not above 0; Settings › Filament), `presets.py` (a spool's own presets and K values over its type's, by key; `preset_for` is exact, never a near nozzle; no key is `*`: the 0706Z migration made each `*` row one `migrated` row per model and nozzle, `drop_migrated` deletes them when a spool gets its first type; a ScadBuddy preset's row carries its mirror's Bambuddy id, `EffectivePreset.bambuddy_id`, and every path that hands a preset to Bambuddy sends `for_bambuddy()`), `sb_presets.py` (ScadBuddy's own filament presets, #7176, plan `docs/superpowers/plans/2026-11-23-scadbuddy-filament-presets.md`: `filament_presets`, each document a blob held by `filament_preset` per version, a changed document a new version of the same id; a binding names one by `sb-<id>` in `slicer_filament`, a foreign key through the generated `preset_id` column, refs in `slicing/own_presets.py`; Bambuddy's presets come in only by `import_presets` (`refresh_bambuddy` versions a `bambuddy` preset whose Bambuddy `updated_at` moved, `adopt_held` moves every binding that names a Bambuddy local preset to a ScadBuddy one, each from a `PresetSource`, `LivePresets` reading `GET /local-presets` itself; #7244, the owner's decisions of 2026-11-23: ScadBuddy owns the presets, Bambuddy is at most a mirror target or an import's source, and no copy is kept): in the spool refresh's `filament_bambuddy_pull` activity after the pull while `filament_sync.presets` is `bb_to_sb` or `two_way` (`spools/activities.py`, within the activity's deadline), by hand whatever the direction (`POST /filament/presets/bambuddy-import`, 409 `not_configured` or `instance_changed`, agent `filament_bambuddy_presets_import`), at the API's start for the bindings that still name a Bambuddy local id (`adopt_at_start`, from `slicing/component.py`, retried every `ADOPT_RETRY_S`, on one replica at a time (the session try-lock `ADOPT_LOCK`); nothing bound, or links recorded for another Bambuddy (`links_elsewhere_on`), no call); a 3DFP fetch writes ScadBuddy presets itself and adopts nothing (#7201); the native slicer reads them through `Profiles.own`, on the print worker over `…/print/own-presets`, area `own-presets`, `RemoteFilamentPresets`; Go core reads them for the Presets view (#7204), in `tools/go/core/internal/filamentpresets`, area `filament-presets`: Python has no handler for those three GET paths, and `tests/filament/test_filament_preset_vectors.py` writes `tests/fixtures/filament-preset-vectors.json` with `UPDATE_FILAMENT_PRESET_VECTORS=1` from Python's own `is_credential`, `strip_credentials`, `is_host_side` and `HOST_SIDE_KEYS` (#10069) and the rule of `_changed_keys`, which the Go tests read, so a change to one of those needs the vectors rewritten and `.github/scripts/select-go.sh` names the file; its writes (#7204, plan rulings R7, R11, R12, P16 to P18, P24) are the `library` activities of `preset_writes.py`: `filament_preset_copy`, `filament_preset_edit`, `filament_preset_mirror_again`, `filament_preset_restore` (#9989) and `filament_preset_delete` (#10123: a soft delete, `deleted_at`, refused `preset_in_use` while something names the preset (`UsedBy`: a type, a spool, an AMS slot, a fork, a remembered print choice's `process_name`, or the setup of a slice quote an open order item may still print; `REF_TABLES` locked before the check), its Bambuddy copy deleted first under the mirror's `LOCK`, and a commit removing its file, `preset_history.commit_deletes`; every read of `sb_presets.py`, the mirror, the adoption, the refresh and the 3DFP fetch leave a deleted preset out, and the migration `filament_preset_deletes`' trigger keeps bindings off it; tests `tests/filament/test_preset_deletes.py`; Go core's preset detail counts the remembered choices and open quotes `used_by_on` lists, `used_by_choices` and `used_by_quotes` (#10158), held to it by `tests/fixtures/preset-use-vectors.json`, which `tests/filament/test_preset_use_vectors.py` writes with `UPDATE_PRESET_USE_VECTORS=1` and `.github/scripts/select-go.sh` names, so a change to that rule needs the vectors rewritten and Go's `uses.go` changed) (`PRESET_WRITE_ACTIVITIES`, listed by `main._preset_write_activities`), which Go's workflow `LibraryRun` runs, one attempt each, so Python has no route for them; each takes one JSON object and checks it in its body (`_parsed`), so a bad input is a non-retryable `invalid_input` and never a decode failure Temporal retries; a copy, an edit and a restore run their write through `idempotent_write` under the actor, the key and the preset (a repeat reads its stored reply first, `stored`; the same key with another body is `idempotency_key_reused`), take `lock_presets_on` and the row `FOR UPDATE`, refuse an edit or a restore of a preset that is not `manual` (`not_manual`) or not at `expected_version` (`version_moved`, with the current version), and a copy and an edit keep the document as a blob first (`keep_document`; a blob kept for a refused write stays unheld and the sweep reclaims it); a restore makes the old version's document the next version, holding the old version's blob (`version_not_found` for a version the preset never had; a restore of the document the preset holds writes no version and answers `changed` false); a copy, an edit and a restore take an optional `message` (`CommitMessage`: 1 to `MAX_MESSAGE` characters with no NUL, its first line the commit subject, at most `MAX_SUBJECT` and not blank), and a restore with none stores `Restore sb-<id> to version <n>` (`preset_history.restore_message`); after the commit they send the preset (`mirror_pending`) bounded by `WRITE_MIRROR_TIMEOUT` (30 s), and `preset_mirror.mirror_again` bounded by `RESEND_TIMEOUT` (60 s) for a send again, which answers `sent`, `failed`, `busy`, `in_sync` or `pending` and refuses with `preset_not_found`, `not_mirrored`, `mirror_off`, `not_configured` or `instance_changed`; a timeout is `pending` and a mirror failure never fails the write; tests `tests/filament/test_preset_writes.py` and `test_preset_mirror.py`; a fork (#9990, plan `docs/superpowers/plans/2026-12-06-preset-forks-and-pulls.md`) is a `manual` preset that pins a base preset at a version (`base_id`, `base_version`) and owns some keys (`own_keys`, `name` always among them), its version blob the merged document, the base's at the pin under its own keys (`preset_forks.py` `merge`), so the mirror and the slicer read it as any preset; its writes are the `library` activities of `preset_fork_writes.py` (`FORK_ACTIVITIES`, also listed by `main._preset_write_activities`): `filament_preset_fork`, `filament_preset_pull` (the base's version it names, 409 `base_moved` when the base is not at it, each `take_base` conflict taking the base's value), `filament_preset_detach` (the same blob with no pin) and `filament_preset_rebase` (a `manual` preset made a fork that owns what differs from the base), on the copy's, edit's and restore's helpers, an edit and a restore of a fork keeping or restoring its pin; `tests/filament/test_preset_fork_vectors.py` writes `tests/fixtures/preset-fork-vectors.json` from `preset_forks.py`'s rules with `UPDATE_PRESET_FORK_VECTORS=1`, for Go to apply the same rules (`.github/scripts/select-go.sh` names the file), so a change to those rules needs the vectors rewritten; a preset's `kind` is `filament` or `process` (#9991; a process preset is a `manual` row whose git file is `process/<id>.json`, `create_on(kind=...)`; a copy, an edit or a fork that would name a process preset as the preset it `inherits` is refused `invalid_input`, `preset_writes._not_its_own_parent`); `process_presets.py` holds its two `library` activities, `filament_preset_system_list` (the `standard` process rows of the image's tree, `slicing/catalogue.py` `native_process_rows`, which flattens no filament preset) and `filament_preset_from_system` (a copy over a system preset of its `kind`, `process` or `filament` (#9992 Ruling 16): `{name, inherits, compatible_printers}`; a filament copy is mirrored as any manual one, a process copy never; refusals `no_system_presets` and `system_preset_not_found`), listed by `main._preset_write_activities`; every version is also one commit in the git repository `data/filament-presets` (#9989, `preset_history.py`, `Filament.history`): the copy, the edit, the restore, the fork writes, the 3DFP import and the Bambuddy import run `commit_written` (`commit_pending`) after their transaction, bounded by `WRITE_COMMIT_TIMEOUT` and `WRITE_COMMIT_LIMIT`, a git failure or the bound running out never fails the write and leaves the row's `commit` NULL, a copy's, an edit's, a restore's or a fork write's reply carries `commit` read back from the row, a version's message is split at its first newline into the commit's subject and body (`split_message`), `create_on` and `version_on` take the version's `message` (an import's `Import sb-<id> from 3DFP` or `from Bambuddy`, `import_message`), the API's start makes the repository and commits what has no commit on one replica (`backfill_at_start`, try-lock `BACKFILL_LOCK`, from `slicing/component.py`), and the housekeeping sweep `PRESET_HISTORY_SWEEP` on both Schedules commits the rest, then packs the repository, `GitRepo.maintain`), `ledger.py` (`filament_spool_events`, the one source of grams left:
  the newest absolute reading, then the deltas after it (`basis()` returns that anchor and those
  deltas, and `grams_left()` is built on it); events carry their physical time,
  ordered by `(at, delta before reading, seq)` (a paired plate's `print_run` is skipped for its `bb_usage` row); a time-less event gets a clock-step guard because the WSL clock
  steps back; #7682: a `weighed` event sent with `reading_g` keeps its breakdown in `data`,
  `reading_g`, `empty_g`, `empty_source` (`insert`, or `person` when the client took something
  else off), `empty_basis`, `empty_name`, `expected_g` (`expected_before`: `grams_left` over the
  events before the weighing's `at`, plus the deltas at that instant) and `drift_g`
  (`breakdown`), and `refresh_derived` copies the newest weighing's `drift_g` to
  `filament_spools.last_drift_g`, from which `_hydrate` sets `drift_notice` against the live
  setting `filament_weighing_drift_notice_g`; `bb` weighings record none),
  `empty_weight.py` (#7682: `effective_on`, the one resolver of a spool's effective empty
  weight, today the spool's insert type's, else its type's, with `placeholder` decided by
  `is_placeholder`; #7278's parts join there, callers do not change; `add_event` takes it off
  a `reading_g` sent without `grams`, `NoEmptyWeightError`, 422 `no_empty_weight`, when there
  is none, `ReadingBelowEmptyError`, 422 `reading_below_empty`, when the reading is under it), `insert_weights.py` (#7280: an insert's empty weight from new spools'
  weighings, one row per spool and `kind` in `filament_insert_weight_readings`, the mean of
  them with `filament_insert_types.empty_weight_basis` `derived`; #7300: an empty spool's
  reading, `empty` on the check and the accept, is a row of kind `empty_spool` and gives the
  basis `weighed_empty` from the mean of those rows, `BASIS`, `_empty_check`; routes `…/insert-weight-offer` and
  `…/insert-weight`; a spool's delete takes its row out of a derived mean, `forget_spool_on`, #7450; #7683: `check_on` answers `below_label` for a new spool read under its
  label, with `shortfall_g`, the `resolutions` (`below_label()`: `tared`, `short`,
  `label_wrong`, each with its `filament_g`) and the `default`; `add_event` takes a
  weighing's `resolution` with `reading_g` alone, checks it again under the row locks,
  `NoBelowLabelError`, 422 `no_below_label`, books `short`'s `added_full` false or
  `label_wrong`'s own `label_weight_g` as an `edited` event before the weighing, and keeps
  `resolution` and `shortfall_g` in its `data`, with `expected_g` but no `drift_g`; a
  `tared` weighing's `empty_source` is `tared`), `locations.py` (a spool moves only through `move()`; AMS trays are keyed by
  printer, AMS and tray, never by name; `move_on` refuses a full dry box, #7167),
  `dry_box.py` (#7167: what a dry box is, `BOX`, `occupant_on`, 409 `box_full` and 422
  `box_has_many`; capacity is enforced for a box only) and `homes.py` (the home return:
  `move_into` with `if_occupied` `refuse` or `replace`, which needs `expected_occupant_id`,
  and `answers`; a replace archives the box's spool at 0 g and books its grams as a
  `non_print_waste` event with `cause` `replaced`; capture's `_put_back` parks only a spool
  that came from a live box and sets `home_asked_at`, and `GET /filament/spools?awaiting_home=true`
  lists them), `bambuddy_pull.py` (import and the scheduled pull,
  the BB to SB side only: it writes nothing to Bambuddy (the push is `bb_sync_*.py` below, tags go through `rfid_push.py`); each `filament_sync` data type gates what the pull takes, through `Pulls.of(sync)` (#6265 Decision 3; `weights` since #6268), and BB's suppliers and locations are read only under `pulls(suppliers)` and `pulls(locations)`; it skips a BB spool whose tag an open binding of an SB spool linked elsewhere holds, warned once, and remembers it in `filament_bb_ignored` (the push clears its tag later, and the next pull would otherwise make a second SB spool; nothing un-ignores a row, so a person deletes it by hand, plan Decision 29); it never changes a held binding's `override` (`bind_on` with `override=None`); the Schedule's pull takes no spool when none of the six `filament_sync` data types pulls, read per run (#6262 Task 13, widened by #6265 plan Decision 3, F1; `bb_pull_apply.pull_start`), and then still reads and books Bambuddy's usage rows alone unless `spools` and `weights` are both `off` (`PullStart.usage`, #11521); after a pull it runs `reconcile_trays`, #6713. Since #6772 (plan Decisions 172-186) the CRUD service reads no Bambuddy for the pull: `bb_pull_models.py` is the wire (`PullStart`, the bodies, `BbPullApi`, and `Pulls` and `PullReport`, which `bambuddy_pull` re-exports), `bb_pull_run.py` the print worker's reads in the old order (`run_pull`, `read_and_pull`, `read_catalog`, `read_ha_sensors`, `reconcile_trays`), and `bb_pull_apply.py` the API's apply (`LocalBbPull`, `pull_start`, `execute_pull`); `workflows/filament_pull.py` is `FilamentBbPull` on the `bambuddy` queue (AUTO_UPGRADE; one activity `filament_bb_pull_read`, run once; replays `tests/fixtures/filament_pull_histories/`, so a change to its commands goes behind `workflow.patched`). The spool refresh's `filament_bambuddy_pull` activity (`spools/activities.py`; its commands in `SpoolRefresh` unchanged) and `POST /filament/bambuddy/import` start it and wait; the worker sends what it read to the CRUD area `filament-pull` (`…/print/filament/pull`, `…/pull/usage`, `…/pull/ha-states`, `…/pull/trays`, `…/pull/colours`; client `crud/print.py` `RemoteBbPull`), whose bodies the app's `BodySizeGate` caps at 8 MiB (`api/limits.py` `MAX_TEXT_BODY_BYTES`, 413 on the headers; Decision 182): the five routes carry their own `RouteLimit` (`api/crud_print.py` `PULL_ROUTE_LIMIT`), so the cap holds whatever the content type, header left out included (#6861) and name the Bambuddy instance read (409 `instance_changed` for another than the configured one) and the run's id, never an actor: the import route keeps the person under that id in `filament_pull_actors` (`remember_actor`), the routes read it there, else `bambuddy` (Decision 181); the route drops the row only once the read answered (a report or a problem); a row left behind is deleted by a later `remember_actor` once it is an hour old (`ACTOR_KEPT`, Decision 183). Tests: `tests/filament/pull_support.py` runs both halves in one process for the old pull tests, `test_bb_pull_run.py` the reads, `tests/crud/test_crud_filament_pull.py` the routes), `csv_import.py` (the spools CSV import, #6262 Task 15:
  rows the caller parsed, as text cells; a dry run reads only, so it adds no catalog row and
  takes no spool number; a write is one transaction, refused whole when a line is an error,
  and its `Idempotency-Key` reply is kept in `crud_requests` under caller `filament`; a
  `location` cell is a `move_on`), `inventory.py` (`read_sb_spools`: which SB spool is in
  each AMS tray, by tag or by the spool placed there with the tray's fingerprint, and the shelf;
  `reconcile_trays`, #6713: an untagged tray whose placed spool disagrees with the fresh
  report (`tray_agreement`: `material_key` and `CLOSE_COLOUR`, alpha ignored) takes the linked,
  unarchived spool Bambuddy assigns it when that one agrees, both moves by
  `system:tray-reconcile` with `data.reason`; when neither agrees nothing moves and `view`'s
  tray carries `mismatch`), `sensors.py` (location sensors, #6268, plan `docs/superpowers/plans/2026-11-18-filament-weights-sensors.md`: `SensorStore`; `apply_ha_states_on` reads Home Assistant's states, which the print worker fetches for the pull through Bambuddy's `/location-ha-sensors/entities` once per run, only while a Home Assistant sensor is set up (#6772); `capture_ams_on` runs in a savepoint of `printers/reports.py` `advance_in` and makes an AMS unit's place and its two sensors; a reading is stored when the value changed or after 15 minutes; `repoint_printer_sensors` serves the printer merge; a stored reading that opens or closes the alert of a sensor with `notify` on queues one `filament_sensor_notifications` row with its title and message under the row lock (`alert_open`, #6646; an alert opens at once and closes only after `ALERT_CLEAR_AFTER`, 10 minutes, of inside readings, `next_alert`); the print worker sends them: `claim_on` (CRUD area `sensor-notify`, `…/print/filament/sensor-notifications/claim` under an `Idempotency-Key`, and `…/{id}/end`, `api/crud_print.py`; client `crud/print.py` `RemoteSensorNotifications`) first ends `interrupted` a row `sending` past `INTERRUPTED_AFTER`, `cancelled` a row whose sensor's `notify` is off or that or its place is archived, and `superseded` every queued row of a sensor but its newest, and `sensor_notify.py` `SensorNotifyActivities` (activity `sensor_notify_send`) sends each claimed row at most once through Bambuddy's `POST /notifications/app-message` (`BambuddyClient.send_app_message`, scope "Send notifications"), a failure kept as a fixed code (`m.SendError`: 401 `unauthorized`, 403 `scope`, 404 `not_found`); `workflows/sensor_notify.py` `SensorNotifyPass` runs it on the `bambuddy` queue from the Schedule `scadbuddy-sensor-notify-<queue>` every minute, which the API sets up at boot (a new workflow type: roll `scadbuddy-print` with `Recreate`, README "A release that needs `Recreate`"); the API's in-process print worker uses `PoolSensorNotifications`; the sensor read carries the newest by `read_at` as `last_notification`; the housekeeping's activity sweep (`main._sweep_activity_logged`) prunes rows older than `NOTIFICATION_TTL`, 30 days, except each sensor's newest and a row `sending` (`SensorStore.prune_notifications`); plan Decisions 29-50), `dry_hours.py` (hours outside dry storage from `moved` events since the last `dried`, and `needs_drying` against the material's `max_hours_outside_dry`), `print_uses.py` (a LAN print's grams as
  ledger events, and since #7685 its metres as `data.length_m` from the sliced plate's
  `used_m`, `slicing/slice_info.py` `plate_uses`), `prints.py` (a print's open plates and their end: `plate_ended` books the end as a ledger event, #6263), `tags.py` (#7273, spec `docs/superpowers/specs/2026-11-23-web-nfc-tags-design.md`: the one tag read, `read_on` and `seen_on`, for a phone, an agent's NFC job and the AMS capture, which marks the tag seen by its source; a 4-byte UID is stored as the AMS's `<uid>00000100` (`spools/models.py` `clean_tag_uid`, #8042; the browser's copy `frontend/src/lib/tagUid.ts`, both held to `test-fixtures/filament/tag-uid-vectors.json`); a tag is found by any of its UIDs in `filament_tag_uids` (#8148; a trigger adds `filament_tags.tag_uid`), and a MIFARE read and every read's row in the append-only `filament_tag_reads` are core's (`tools/go/core/internal/tagreads`), so Python's route answers a read with `mifare_blocks` 503 `mifare_needs_core`; the append-only `filament_tag_backups` (`back_up`, `valid_backup`, a backup covers one write for 10 minutes); the records a spool write sends and its check-and-bind, `records_for_spool` and `written`, which warns when the message (`ndef_message_bytes`, the page's `ndefMessageBytes`) is larger than the tag's last known `max_ndef_bytes`; a read's `chip`, `max_ndef_bytes` and `writable` from the ScadBuddy app, kept on the tag with `chip_read_at` by `_mark` (#8366; a value left out keeps the last one, and core's fold keeps the newer read's); a backup's restore; the agent's `filament_nfc_jobs`, `create_job` to `finish_job` and `cancel_job`), `tag_formats.py` (#7273: the OpenSpool and OpenTag3D records, `encode`, `decode` and `pick_format`; a tag is untrusted, so numbers and strings are bounded before use), `capture.py` (`reconcile`: a printer report's tray changes become `loaded`, `unloaded`, `moved` and `ams_reading` events, of which `reconcile` books `loaded` and `unloaded`, and `LocationStore.move_on` and `FilamentInventory.place_on` add `moved`, each tray place named by `bambuddy/trays.py` `place_label`; the report write runs it in a savepoint; `sync_ams_weights` books the AMS's `remain` as forced `ams_reading` events, #6268), `bambuddy_usage.py` (Bambuddy's usage rows booked as `bb_usage` events, paired with SB's own plates, on the same spool by `ledger.basis` and, when Bambuddy booked the plate on another spool than SB's estimate, by a covering `print_ended` on the estimate's spool (`_cover`, #6598, in the savepoint of the row's own booking, `data.covered_by` the BB event); the pull runs it (`bb_pull_run.read_and_pull` sends the rows, `LocalBbPull.book_usage` books them), on linked spools: the Schedule's in any direction of `filament_sync` `spools` or `weights` but both `off` (#11521), a person's import always). `rfid_push.py` (#6264: SB first, Bambuddy second. A binding change queues the tag in `filament_bb_tag_pending` (`enqueue_tag`); `push_pending` drains it only when `pushes(tags)` (`filament_sync.tags` `sb_to_bb` or `two_way`), under the try-lock `scadbuddy:filament:rfid_push`, and recomputes SB's wish against Bambuddy's state, never replaying a payload; `error_label` stores `internal` for a non-`ApiError`), `rfid_mode.py` (override mode in the one row `filament_rfid_state`: `reconcile_mode` turns Bambuddy's `auto_add_unknown_rfid` off and restores the saved value; the stored-only setting `filament_auto_add_unknown_rfid` off is a second hold on that value, read in SQL in the same statements (`_HOLDS`), and the value goes back only when neither holds; `PUT /settings` reconciles when it changes (#7156, R-7156-1 to R-7156-4); its SQL guards are conditional, and the session advisory lock `scadbuddy:filament:rfid_mode` serialises it, a PUT waiting 5 s then answering `busy`; with no Bambuddy the status is pending, `no Bambuddy`; `blocked` is the mapped `ADMIN_SETTINGS` refusal), `rfid_slots.py` (an override tag's AMS slot configured over ScadBuddy's own LAN link, never Bambuddy (#7276 Task 9: `ams_slots.configure_values` and `configure_commands` run by a `printers/native.py` `LanCommandSender`, on LAN-linked printers with a fresh report; the runs go out together, at most `MAX_CONCURRENT_RUNS` at once and one per printer (P58), each under its slot's key, which the row takes before the run is sent, and none starts past the caller's deadline (`start_deadline`: the route's `ROUTE_BUDGET_S`, the activity's timeout less `ACTIVITY_MARGIN_S`); a run still open or unacknowledged counts `unconfirmed` (row `last_error` `unconfirmed`; a run that may still be open, cancelled or raising included, keeps its key in `run_key` for the next pass to join; any other error of a run counts `failed` alone), a guard refusal or a slot past the deadline `waiting`), state-based, under the lock `scadbuddy:filament:rfid_slots`; temperatures fall back to the tray's own, none at all counts `no_temps`; a holder that no longer qualifies gets no write and its `filament_override_slots` row is deleted; a warning after 3 identical acknowledged reconfigures). The refresh Schedule's step `filament_rfid_reconcile` (`spools/activities.py`) runs the mode, the push and the slots, each failing alone. "the BB to SB side only" above holds for the pull only; `FilamentSync.tags` (`bb_to_sb` by default since #6265, plan Decision 3) lets a binding reach Bambuddy only when `pushes(tags)`; the override mode (`rfid_mode.py`) writes Bambuddy whatever `tags` says, and the slot step (`rfid_slots.py`) writes the printer over the LAN whatever it says. The activity has one `start_to_close_timeout` (6 min) for all three steps, and `drain_tags` takes the rows with the fewest attempts first, so a row that always fails cannot starve the rest. `SpoolRefresh` also runs a capture backstop activity (`spools/activities.py` `capture_backstop_activity`: reconciles SB's own trays from each printer's fresh stored report, not gated by `filament_sync.spools`). Colour is `#RRGGBBAA` (`colour.py`). The colour catalog's sources (#6907, plan `docs/superpowers/plans/2026-11-18-filament-bb-sync.md` Decisions 206-223): `colour_catalog.py` `upsert_colours`, the one writer (identity: maker, name and the source's `material_name`, archived rows included; a row a person made or edited (`synced_at` NULL: a person's write of a value a sync writes clears it; a re-order or an archive does not; an archived row is `kept` too, Decision 217) is `kept`; nothing deleted), fed by the pull (`bb_pull_run._pull_colours` reads `GET /inventory/colors` under `pulls(spools)` and posts `…/print/filament/pull/colours`, failing alone; links by `bb_colour_id`, which `reset_links` clears), and by the `filament_colour_sync` operation on the `library` queue (`filament/operations.py`; `POST`/`GET /filament/colour-syncs`, runs in `filament_colour_syncs`): filamentcolors.xyz pages (version-checked, retried, a failure is a `failed` run with its reason) and Bambu Studio's colour codes (`colour_codes.ColourCodes.all`). Routes: `api/filament.py`; the ledger
  route `GET /filament/events` takes `since` (included) and `until` (excluded), so two ranges
  tile, with `spool_id`, `kind`, `source` and a cursor. The price book (the `filaments` rows
  that `orders/pricebook.py` prices) is edited on Filament → Types (`components/orders/FilamentsEditor.tsx`),
  not in Settings. Core's `price_book` subscriber (`tools/go/core/internal/pricebook`, #9301)
  keeps it current: a `spool.changed`, `spool_type.changed` or `price_settings.changed`
  event (the last published by a trigger on `settings` for a write of a price setting, in
  the writer's transaction, #9433), or a `settings.changed` event of section `connection`
  (or of no section), past its cursor runs the `library` activity `price_book_import` once per batch, while
  the setting `price_book_auto_update` is on. Go's `inventory.Cost` (`internal/costing`)
  gives each group's cost, and each priced type identity's (a type query), by
  `price_book_spool_cost`. A row whose `cost_source` is `manual` keeps its cost (the
  import under `orders/` below).
  The pull, widened (#6265 Task 9, plan `docs/superpowers/plans/2026-11-18-filament-bb-sync.md`
  Decisions 138-152): the pull reads `spool_rows(include_archived=True)` (on the print worker since #6772). A linked
  spool takes BB's archive and restore, K values (under `pulls(presets)`, a person's rows
  stay), and BB's location moves; suppliers and locations are pulled rows of their own,
  on their own setting, whatever `spools` is (Decision 16). "Newer change wins" is
  `bb_sync_plan.sb_changed_at` (Decision 142). Seed first (R-T9-3, R-T9-5, Decisions 150
  and 152): a link whose `bb_seen` has no `location_id` or no `archived_at` only has that
  value seeded from BB (`_write_seen`): the archive state on its first pull, the location
  on the first pull where BB's `location_id` is null or maps to an open SB location in no
  printer's place (Decisions 164 and 171; a seed of a BB place SB has never mapped, in
  any state, counts as absent). A pull that seeds neither moves nor archives or restores it, so no link made before #6265 is archived or moved by the
  first pull. A spool in a printer place (an AMS unit, a tray, the external spool place)
  is never moved by BB (R-T9-4, Decision 151). The pull writes `bb_seen` as a merge
  (R-T4-28), and takes nothing for a field both sides changed since `bb_seen`, counted in
  `PullReport.conflicts` (R-T4-33).
  Sync to Bambuddy (#6265, same plan; Decisions 1, 7-13, 17, 19): `bb_sync_models.py`
  (the wire models and `seen_row`), `bb_sync_plan.py` (`plan`: desired values, field
  hashes, `sb_changed_at`, create intents in `filament_bb_creates`), `bb_sync_results.py`
  (`apply_results`: links, hashes, the echo event, errors), `bb_sync_run.py` (the pass on
  the print worker: one read of Bambuddy, at most 4 plan rounds and 200 writes, through
  `FilamentSyncApi`, the protocol of `bb_sync_models.py`, for SB's side) and `bb_sync_nudge.py` (`instance_for`, the
  signal-with-start). A linked spool, supplier, location, insert type or filament entry
  missing from a complete listing gets one `probe`, `GET` only (a supplier, location or
  insert type has no `GET` by id, so its listing is read again); only a definite 404 drops
  the link, and the next round makes the row again under its direction, while a spool that
  names such a row waits (#6688, plan Decisions 187-192 and 200-205). A supplier is the
  exception: it is made again only when it has a filament product, a filament invoice or an
  open create intent; one with none of these stays unlinked (`bb_sync_plan.py`
  `_suppliers`; inventory spec §6.5, D16, #7067). `workflows/filament_sync.py` is the workflow `FilamentBbSync`, one per
  Bambuddy instance, on the `bambuddy` queue (AUTO_UPGRADE; a change to its commands goes
  behind `workflow.patched`, and `tests/test_filament_sync_replay.py` replays
  `tests/fixtures/filament_sync_histories/`). The API nudges after a write on
  `api/filament.py`, `api/filament_purchasing.py` and `api/tray_spools.py` and after a
  settings save that changes `filament_sync`; capture, `sync_ams_weights` and the worker's
  CRUD `filament` writes are not nudged and reach Bambuddy on the timer, and the Bambuddy
  import (`api/filament.py` `NOT_NUDGED`) has nothing to push, nor have the phone's tag routes
  (#7273, also in `NOT_NUDGED`: the backups, `tag-records`, the restore and the NFC job
  routes), and `POST /tags/reads` nudges only when it binds (`SKIP_NUDGE` otherwise), and the printer
  labels (#6955, also in `NOT_NUDGED`) make only places capture makes too. The print worker
  reaches SB through the CRUD area `filament-sync` (`api/crud_print.py`, `…/print/filament/sync/directions`, `plan`, `results` and `pass`;
  client `RemoteFilamentSync` in `crud/print.py`), and the routes `GET /filament/sync/status`
  and `POST /filament/sync/run` (`api/filament.py`) serve people and the agent. At prod's
  size (#6902): `plan` reads every spool's SB data in a fixed number of queries
  (`bb_sync_plan.SpoolFacts`), and `apply_results` records a round in one transaction, a
  savepoint per result. Both take the instance's sync try-lock (`hold_sync`): another call
  of the instance meanwhile is 503 `sync_busy`, which the client waits out within
  `RemoteFilamentSync.BUSY_BUDGET` (the API's in-process pass, which has no route, waits
  out `SyncBusyError` itself: `bb_sync_results.InProcessFilamentSync`). Both routes, and the pull's `…/pull` and `…/pull/usage`,
  run under `api/disconnect.py` `until_disconnect`: when the worker goes away the running
  statement is cancelled and the work rolls back, unless it had already passed its last
  check, just before its commit (`core/cancel.py`; Postgres ignores a cancel between
  statements). A retry is safe because each call is natural, not because the call rolled
  back. The pull keeps the BB spools it pulled before, each its own transaction, and a
  round locks its spools up front in id order. The client gives `plan` and
  `results` `ROUND_TIMEOUT` (120 s), and the pass heartbeats while one runs
  (`bb_sync_run.CALL_BEAT_S`). After the
  Bambuddy URL changes the status says `instance_changed` and the sync stops until
  `POST /filament/sync/reset-links` (#6773, plan Decisions 165-170; `GET` is its dry run)
  deletes the old instance's links, hashes, seen copies, intents, error rows, ignored BB
  spools and recorded instance in one transaction (`bb_sync_results.reset_links`; it takes
  `confirm_instance`, 409 otherwise, and deletes no SB row), then nudges a full pass; a
  plan or results call for another instance than the configured one does nothing
  (`LocalFilamentSync`), and the pull takes no spool data (`bambuddy_pull.links_elsewhere`:
  `pull_start` asks for none, the import is 409 `instance_changed`, and `LocalBbPull`
  refuses a spool, usage or trays body with 409 `instance_changed`, #6845). The dry run
  reads the configured Bambuddy's spools (a failed read is `bambuddy_unreadable: true`);
  when it is the links' own Bambuddy at a new URL (`bb_sync_results.same_bambuddy`: every
  linked BB id there, none older than its link's `bb_updated_at`, one exactly that, at
  least half the links timed on both sides; with no spool linked, the presets' links by the
  same rule over Bambuddy's local presets and each preset's `bb_updated_at` (Bambuddy's `updated_at`
  as ScadBuddy last took it: the mirror's last write, or for a preset imported from Bambuddy,
  its last import that took Bambuddy's name; a preset that kept its name keeps the stamp it
  had, and the proof takes the later of that and its current version's, which holds
  Bambuddy's of the last refresh also after a rename only, `_preset_links`, #10105, #10109),
  `wants_preset_listing`, #7343), a reset with `expect_kept: true` reads them
  again and, while that holds, deletes nothing, records the configured instance and answers
  `kept: true` (and `configured_instance`); else 409 `proof_changed`, nothing written. The dry run's `changed_since_pull` is
  true when every linked spool is there, none is older than its link, at least half the links have a time on both sides (Decision 199), and each one with a time on both sides changed since its link (none exactly as seen; untimed links are skipped), so the dialog can say why no keep is offered; with no spool linked, the same over the linked filament presets (#7343). A mirrored preset sent before the mirror kept Bambuddy's time has none until its next mirror write (R-7343-5). `expect_kept: false` deletes
  without reading Bambuddy (#6845, plan Decisions 193-199). Agent `filament_sync_reset_links` (outward).
  Every pass is also a row of `filament_bb_sync_passes` (#6905, `bb_sync_passes.py`):
  `record_pass` inserts it in the state row's transaction, keyed by the worker's `pass_id` so a
  resent record adds none (an `instance_changed` pass gets the history row only); `run_pass`
  records a pass whose step raised (a CRUD `plan` or `results` timeout, the settings read) with
  `failure_label` (`crud_unavailable:<failure>`, `crud_refused:<status>`, `internal`) and the
  counts its rounds reached, and raises it again, so the activity's retries are unchanged; the workflow sends the pass's `trigger`
  (`timer`, `change`, `full`, `more`) in the activity's input only, so its commands are
  unchanged. `GET /filament/sync/passes` pages them newest first by cursor (agent
  `filament_sync_passes`), and the housekeeping's activity sweep deletes rows older than the
  stored setting `filament_sync_pass_ttl_days` (30 by default), at most `PRUNE_BATCH` a run
  (`SyncPassStore.prune`). A new
  workflow type: roll `scadbuddy-print` with `Recreate` (README, "A release that needs
  `Recreate`").
  History and metrics (#6269, spec §5.7; plan `docs/superpowers/plans/2026-11-18-filament-history-metrics.md`,
  which holds the decisions): `provenance.py` (`current_by`: who made the call, `data.author`
  on every ledger event, from `orders/actor.py` `current_actor()`), `metrics.py` (pure: plates by
  §5.5 rule 3, burn, empty and reorder days, the AMS error, the grams-left series; #7685: each
  plate's `length_m` from its end's `data.length_m`, the spool's `used_m` and the density the
  lengthed plates imply, `implied_density`, against the type's, `DENSITY_TOLERANCE` 5 %),
  `metrics_models.py` (plain `BaseModel`s), `metrics_store.py` (`MetricsStore`: the spool history,
  forecast and inventory reads, on a `MetricsSettings` callable; the purchasing metrics are
  Go's, `store/purchasing_metrics.go`) and
  `metrics_export.py` (the filament gauges from one snapshot, at most every 60 s per process;
  labels are catalog names, 20 values at most, the rest `other`, null `none`, so a rename starts
  a new series). Routes: `GET /filament/spools/{id}/history`, `/filament/forecast`,
  `/filament/metrics`, `/filament/metrics/purchasing` and `/filament/metrics/material-numbers` (#7152, by type code, case folded; ranges over 1096 days are a 422); `GET /filament/cost-per-kg` (#7152) is the cost calculator, a read in the shop's currency; since #9006 K3 both `metrics/purchasing` and `cost-per-kg` forward to Go (`/inventory/metrics/purchasing`, `/inventory/cost-per-unit` with `uom=g`) through `filament/purchasing_projection.py`.
  Purchasing (#6266, spec §5.8; plan `docs/superpowers/plans/2026-11-17-filament-suppliers.md`;
  #9006 K3, plan `docs/superpowers/plans/2026-11-29-inventory-k3-purchasing-go.md`): scadbuddy-core
  owns the suppliers, offers, price points, invoices, their lines and links
  (`tools/go/core/internal/inventory`), and `tests/test_no_python_stock_writes.py` keeps Python's
  SQL off them. The routes forward to Go: `api/filament_purchasing.py` keeps the `/filament`
  contract through `filament/purchasing_projection.py` (a product is a filament item's offer, a
  line's `type_id` its item, `update_spool_ids` the spools of its `adopt_ids`, `spool_ids` the
  spools of what it `made`; money as 4-place strings), and `api/inventory_purchasing.py` serves
  `/inventory/suppliers`, `/inventory/invoices` and the prices for every item
  (`inventory/purchasing_models.py`). A write takes an `Idempotency-Key`; a product edit
  that changes fields and the archive state is one `OfferUpdate` (R-K3-16). The invoice file is kept as the blob `attachment-<sha256>` either by this process (`keep_invoice_file`, the multipart route) or by core's area `invoice-file-uploads` (`tools/go/core/internal/invoicefiles` `uploads.go`, a presigned upload, #9283), and Go records its key (`InvoiceSetFile`, read back by `GET
  …/inventory/invoices/{id}/file`). Confirm is Go's `inventory.InvoiceConfirm`; after it the
  API starts a profile fetch for each of its `new_type_ids` but a Bambu Lab type whose
  system filament id has an image preset for a printer to fetch for (`confirm_with_go`; for a confirm that answered 202,
  `inventory/confirm_fetches.py` on its `inventory_operation.changed`; `profile_fetch.py`
  `with_no_system_id`, #10431), then
  the workflow `FilaPresets` (`workflows/fila_presets.py`, one per invoice and set of new
  types, `workflow_id`, on the `library` queue), whose activity `invoice_fila_presets`
  (`filament/fila_presets.py` `set_fila_presets`) sets the image's presets of each new type
  whose proposed type has a `bambu_fila_id`, or whose brand is Bambu Lab and whose material and
  subtype name a system filament (`filament/bambu_system.py` `system_fila_id`, #10431; no match
  is a gap with its reason, `FilaPresetsDone.gaps`), and no presets, checked under the type's row
  lock (`types.py` `set_presets_if_none`, #8774); a failure of that step never fails the confirm.
  The housekeeping sweep `SYSTEM_PRESETS_SWEEP` (`filament/system_presets.py`, both Schedules)
  gives every Bambu Lab type whose material and subtype name a system filament (`bambu_system.py`
  `system_fila_id`) the rest: each printer model and nozzle never offered for that filament,
  written only where the type has no preset, or where the preset is one an offer of another
  filament wrote and no one changed since (#10641), and recorded in
  `filament_system_preset_offers` with the filament and the preset written
  (`SpoolTypeStore.offer_system_presets`). Every
  refusal is a 409 with Go's code and message. `invoice_money.py` keeps `unit_cost`
  only, for the spool page (#9301; the tax, shipping and per-kg arithmetic is Go's), and
  `shopping.py` keeps the shopping list's one Python write (R-K3-7; Go owns the list,
  `store/shopping.go`, and `/filament/shopping-list` forwards to it): #6868, an empty spool adds
  its type, `add_for_empty_on`, called by `ledger.record` in the emptying write's transaction,
  once per type while an item is `pending`; the stored-only setting
  `filament_shopping_auto_add_empty`, on by default; plan Decisions 18-30. The undo of an
  archive takes its pending item off again (`remove_for_undo_on`, #11547), unless the spool
  is still empty after it.
  `metrics/purchasing` shows the filament items' series only. The agent's tools are `agent/src/tools/purchasing.ts` (an invoice edit is
  a PATCH then a PUT, not atomic).
  The invoice import (#6267, plan `docs/superpowers/plans/2026-11-18-filament-invoice-import.md`):
  `colour_codes.py` (`ColourCodes`, Bambu Studio's `filaments_color_codes.json` read from
  `slicer_profiles_dir`/`BBL/filament/`, cached per process; `GET /filament/bambu-colour-codes?code=`
  answers 404 for an unknown code and 503 for a missing table; with `fila_id` and `rgba` in place
  of `code` it is `ColourCodes.find`, the one code of a Bambu tag's material ID and colours, which
  core's tag draft asks for, #8271), the candidates (`GET
  /filament/invoices/{id}/candidates`, Go's: per line, the spools of its material and colour that
  no invoice line received, uncosted and costed), and `InvoicePatch.import_run_id` with the
  conditional `if_import_run_id`.
  The agent's session blobs accept `application/pdf` (6 MiB, migration
  `20261118T0811Z_session_blobs_pdf.sql`) and store it (`crud_agent_blobs.py` stores and checks the bytes only; the attachment header is set by the agent's sessions route).
- Unknown spools (#7143, spec `docs/superpowers/specs/2026-11-23-unknown-spool-flow-design.md`):
  a tray that a printer reports as loaded and that no spool holds is a row of
  `filament_unknown_trays` (migration `20261126T1936Z_filament_unknown_trays.sql`). Python keeps
  `filament/unknown_tray_rows.py` (`note_on`, `clear_on`, `rows_on`, the wire types of the print
  block, `PoolUnknownTrays`) and `filament/unknown_resolve.py`. `note_on` moves `seen_at` only when
  a reported field changes (D1): it is a version of the tray, not a heartbeat. Capture's step
  `unknown_trays` (`capture.note_unknown`) runs after `reconcile` in the report write's savepoint
  and in the backstop (`reconcile_all`, `BACKSTOP_ACTOR`). A tray with an RFID key gets a spool at
  once (`_spool_from_tag`: the type `SpoolTypeStore.match_tray` finds, else a spool with a material
  and a colour only; its `created` event has `data.by` `rfid_capture`, `RFID_MADE`). An untagged
  tray gets a row and its place. The external holder gets no row (D2). Every `clear_on` and every
  make takes `try_tray_lock` first: a busy lock leaves the tray to the next report (D11). A tray
  that is empty, or that a spool holds, loses its row. A tray whose unit the report does not show
  keeps its row until that unit returns; a printer's merge or delete drops it. Resolve is the
  Temporal activity `filament_resolve_unknown_tray` (`unknown_resolve.py`, G5) on the `library`
  queue, which the API process serves (`main._unknown_tray_activities`; the API alone holds the
  database secret). In one transaction it takes the tray's advisory lock, the row `FOR UPDATE`,
  then `FilamentInventory.link_on`'s own locks (G9: the lock order stays in Python), links the
  spool, books the first weight and deletes the row. Only a spool with no event beyond `created`,
  `edited`, `moved`, `tag_bound` and `tag_unbound` takes the filament (`reading_g` less the spool's
  effective empty weight, `empty_weight.effective_on`, or `net_weight_g` as sent; #8760) as its
  label weight (D4); the `weighed` event is booked either way. Each failure is a non-retryable
  `ApplicationError` whose `type` is `tray_changed`, `code_unknown`, `spool_archived`,
  `no_ams_kind`, `spool_missing`, `tag_clash`, `no_empty_weight` or `reading_below_empty`. It publishes no event. The Go routes (list,
  resolve, dismiss, and the print worker's block read) are `tools/go/core/internal/unknowntrays`
  (`tools/go/core/README.md`). Go's resolve route checks the body and starts the activity through
  core's workflow `LibraryRun` (`internal/libraryrun`, #8489), one attempt with a 30 s timeout.
  Until `SCADBUDDY_CORE_AREAS` names `unknown-trays`, the dialog's and the tool's resolve get a
  404. The existing link paths still clear the row (`link_on`: the print
  dialog's tray question, the place page's "New spool from this tray", the agent's
  `link_tray_spool`). The block (D9): `print_run.refuse_unknown_spools`, called by `prepare_run`
  (and so by the check, whose `PrintCheck.unknown_trays` lists the trays) refuses a run with 422
  `unknown_spool_loaded`; on Bambuddy's path it drops a tray whose slot the lazy `read_inventory`
  gives an SB spool. `printers/print_activities.py` `_refuse_unknown` does the same for `lan_print`.
  The print worker reads the block from the CRUD route `…/print/filament/printers/{id}/unknown-trays`
  (`crud/print.py` `RemoteUnknownTrays`, a 2 s budget on a missing route); the API's own runs read
  Postgres (`PoolUnknownTrays`). `prepare_run` goes on when the route is missing
  (`CrudUnavailableError`, G3); `lan_print` goes on when the read fails for any reason. So the
  worker-side block works only once `SCADBUDDY_CORE_AREAS` names `unknown-trays`. A print started
  in Bambuddy or on the printer is not blocked. Tests: `tests/filament/` (capture, rows, resolve),
  `tests/printers/test_unknown_spool_block.py` and `tests/crud/test_crud_unknown_trays.py`
  (the block).
- `backend/scadbuddy/profile_fetch/` — the 3DFP profile-fetch worker and its browser service
  (#6625, #6780, plan `docs/superpowers/plans/2026-11-18-profile-fetch-worker.md`): `python -m
  scadbuddy.profile_fetch` (`worker.py`) polls the queue `profile-fetch`, serves `/healthz`
  on 9090, holds the CRUD credential and runs no browser; it refuses `FORBIDDEN_ENV`
  and the 3DFP login (`settings.py`) and imports no Postgres code and no Playwright (neither
  `psycopg` nor `playwright` is in `sys.modules`, #6815). `python -m scadbuddy.profile_fetch.browser` (`browser.py`) is the browser
  service, a pod of its own with no route to Temporal or the API: it holds the 3DFP login and
  the RPC token, refuses a proof, a Temporal or API address, a mounted ServiceAccount token and a
  `DEBUG` that turns on a Playwright channel, imports no Temporal or CRUD client, sets
  `RLIMIT_CORE` to 0 and signs in at start. `remote.py` is the RPC (`RemoteSite`, the worker's
  `steps.Site` over HTTP on 8091 with the token, each step bounded whole by `STEP_REQUEST_TIMEOUT`; the export's bytes are the answer's body, a
  failure crosses as its kind only and the worker writes its text). `site.py` drives
  3dfilamentprofiles.com with a headed Chromium (Playwright for Python, under Xvfb) and maps each failure to a
  `SiteError` kind. `steps.py` imports no Playwright and holds the `Site` protocol, the
  `SiteHolder` that keeps one signed-in browser, `SiteError` and its kinds (`login_failed`, only when the site sends the browser back to
  `/login`; `tdfp_not_found`, `option_missing`, `file_too_large`, an export over 512 KiB,
  which the driver refuses from the text's length before it reads the text (`_read_export`,
  #6726; the page's blob hook's flag is a first filter only), `bot_check`, `timeout`, `browser`,
  and the 3DFP create's (#7025) `no_defaults`, no site defaults for the brand, material and
  type (422), and `not_created`, Save Filament did not open the new filament's page, so it may
  exist (502)); `activities.py` has the export, import and
  `failed` activities, and `TdfpActivities`; `workflow.py` is the `ProfileFetch` workflow, and `TdfpSearch` and `TdfpCreate`; `wire.py` is the bodies
  shared with the CRUD routes; `site.py`'s `browser_env` is the allowlisted environment that
  Chromium launches with (no login, no token path). The API side is `filament/profile_fetch.py`
  (`ProfileFetches`: `open`, `get`, `latest`, `gaps`, `fail_unstarted`, `running_age`,
  `fail_unserved`; the module functions `start_fetch`, `store_file`, `import_run`, `mark_failed`
  and `end_unserved`; the run is the table `filament_profile_fetches`, its files
  are `blob_refs` held by kind `profile_fetch`; since #7176 `import_run` writes ScadBuddy's own
  presets, `sb_presets.py`, and imports nothing into Bambuddy: the mirror, `preset_mirror.py`, sends
  each written preset after the commit while the stored setting `filament_preset_mirror` is on, and
  again at the end of each scheduled pull, whatever `filament_sync` says, `mirror_after_pull`; the
  type's nozzle range wins, #7142,
  `apply_type_temps`; a silk subtype's preset takes a silk's temperature and cooling, #9092,
  `apply_silk`) and `api/crud_profile_fetch.py` (`crud_router(
  "profile-fetch")`, area `runs`: `PUT …/runs/{run_id}/files/{sha256}`, `POST …/runs/{run_id}/import`
  and `…/failed`). The public routes are `POST` and `GET /filament/types/{id}/profile-fetch`
  (`api/filament.py`). Invoice confirm starts a fetch for each new type with a `tdfp_id`, except a Bambu Lab type whose system filament id has an image preset (`filament/profile_fetch.py` `with_no_system_id`).
  3DFP search and add (#7025, plan `docs/superpowers/plans/2026-11-22-3dfp-search-add.md`):
  the workflows `TdfpSearch` and `TdfpCreate` on the same queue (`workflow.py`; a search's activity
  runs on `search_queue`, a second worker in the same process, `worker.temporal_workers`, #7062), their
  activities `TdfpActivities` (no CRUD call: the API awaits the outcome, `filament/tdfp.py`
  `TemporalTdfp`), the browser service's ``POST /search`` and ``/create`` (JSON answers the
  worker validates), `site.py` `search` and `create`, and `duplicates.py` (the likely-duplicate
  rule the create stops on, R-7025-5). The routes are `POST /filament/tdfp/search` and
  `POST /filament/tdfp/filaments` (an `Idempotency-Key`; one workflow per caller, key, type and ask,
  `create_workflow_id`, R-7025-12; the create is never retried, and a failure before Save
  Filament fails its workflow, so the same key runs it again, `workflow.BEFORE_SAVE`, R-7025-11).
- `backend/scadbuddy/camera/` — printer camera recording and live view (phase 1, #7328, plan
  `docs/superpowers/plans/2026-11-23-printer-camera-recording.md`, feature page
  `docs/features/printer-cameras.md`; phase 3, #7330, plan
  `docs/superpowers/plans/2026-11-25-printer-camera-live-view.md`). Three processes, each beside
  its own MediaMTX in one pod, none with a database secret (`settings.py` refuses `FORBIDDEN_ENV` and
  `SCADBUDDY_SECRET_KEY_PREVIOUS_FILE`; the recorder also refuses a `TZ` other than `UTC`):
  `python -m scadbuddy.camera.relay` (`relay.py`, CRUD caller `camera-relay`, the only part that
  holds access codes; it gives MediaMTX one RTSPS pull per printer through the control API;
  `Relay.restart` replaces one printer's path on a `camera.reconnect` event, `follow.py`
  `on_reconnect`; three pods, one leader by core's lease `…/camera-relay/lease`, `Leadership`,
  #8717: only the leader reads codes, pulls, reports and exports per-printer series, each
  standby reads the leader's paths through one regex path), `python -m scadbuddy.camera.edge` (`edge.py`, CRUD caller `camera`, the
  service account `scadbuddy-camera-edge`: one on-demand path per recorded printer from the
  relay with the relay read secret, WebRTC and LL-HLS for the API's proxy only, behind the edge
  read user `MTX_AUTHINTERNALUSERS_0_*`; `Viewers` reads MediaMTX's path
  list at each push into `scadbuddy_camera_viewers`, an `ObservedGauge`; `EdgeSettings`) and
  `python -m scadbuddy.camera.recorder` (`recorder.py`, CRUD caller `camera`, three pods: leases,
  upload before index, handover from a standby's buffer, the disk cap, the clock check
  against the API's `Date` header: uvicorn refreshes it once a second, so a sample is Date + 1 s
  against the middle of the call, ±1 s plus latency; the smallest of the last three samples more
  than 2 s off refuses the start with exit 2 (three samples at start), and later fails
  `/healthz` and puts an `error` on its feed reports). Both declare `scadbuddy_camera_*`
  metrics on `core/instruments.py` `REGISTRY`, which `lint-dashboard.sh` reads.
  `process.py` holds the hook server MediaMTX's `curl` hooks call (127.0.0.1:9091), `/healthz` and
  `/readyz` on 9090, and `main_with` (a `CameraRefusal` from `run` exits 2). `/healthz`
  (`healthy`) answers 503 when MediaMTX's control API does not answer within 3 s, when its
  runtime list lacks a path the controller put (`wanted()`: a MediaMTX-only restart), when the
  change follower has stopped, or (recorder) when the clock is off. Before the follower
  starts it answers 200 when MediaMTX answers and holds the paths and, in the recorder, the
  clock is within 2 s: the follower does not count yet. `/readyz` answers 503 until the
  follower runs, a full reconcile has put the paths and `/healthz` would pass; the recorder
  also waits until every printer it recorded at its first full reconcile has delivered a
  segment since start, or none for `STALL_SECONDS` (120 s); a printer added later does not
  count. So a rolling update (with `minReadySeconds: 30`) stops the other
  recorder only once this one holds video. `follow.py` follows the filtered change stream,
  `feed.py` sends feed states, `mediamtx.py` is the control API client, `uploads.py` the bucket
  (`Uploader`, the object key), `mp4.py` the init section parse (`moov/udta` left out of the
  digest). The API side is `store.py` (`CameraStore`: sources, leases, the index, feeds),
  `models.py`, `api/crud_camera.py` and `api/crud_camera_relay.py`. MediaMTX's configs are
  `deploy/camera/`; the images are the Dockerfile's `camera-relay`, `camera-recorder` and
  `camera-edge`. The browser's side is `api/camera.py` (`GET /printers/{id}/camera`, `POST
  …/camera/reconnect`, the proxy `/camera/live/{printer_id}/whep` and `/hls/{name}`, which
  adds the edge read user's Basic auth and forwards no browser header; the two URLs are comma
  lists, one per edge pod, `Settings.camera_edges`, and `edge_order` sends each printer to one
  pod, #8713), set by
  `camera_edge_whep_url`, `camera_edge_hls_url`, `camera_edge_read_user` and
  `camera_edge_read_pass` (`Settings.camera_edge_ready()`: `PrinterNow.camera_live` is true only
  with all four); the player is `frontend/src/components/prints/LivePlayer.tsx`.
  Print recordings (#7329, `docs/features/printer-cameras.md` "Print recordings"):
  `recordings.py` (`advance_on`, run by `printers/reports.py` `advance_in`; `link_on`), and
  the footage's signing: with `SCADBUDDY_TEMPORAL_ADDRESS` and `SCADBUDDY_CAMERA_PRESIGN_KEY`
  set, the recorder is also a Temporal worker on the queue `camera` (`recorder.py`
  `serve_camera_queue`, which never stops the recording), serving `activities.py`
  `camera_presign`, which signs GET URLs of segment keys under its own prefix with the
  recorder's bucket keys (`presign.py` `presign_gets`, checked against botocore by
  `tests/camera/test_presign.py`). Go core calls it for the playlists. Its request and answer
  are sealed under the key core and the recorders share (`presign_seal.py`; vectors
  `tests/fixtures/camera-presign-seal-vectors.json`, written with
  `UPDATE_CAMERA_PRESIGN_SEAL_VECTORS=1`, read by Go's `seal_test.go`), because any Temporal
  client of the namespace, the render worker among them, can start or read an activity there.
  The same worker serves `camera_export` (#10490, `export.py`): the MP4 download, a remux
  with ffmpeg (`-c copy`) of the segments into `<prefix>/camera-exports/`, sealed with its
  own associated data (`presign_seal.py` `EXPORT`). `camera/event_kinds.py` makes
  `print.recording.started`, `print.recording.ended` and `print.video.produced` trigger kinds, and
  `camera/builtin_flows.py` is the built-in flow `print-video` (#10489), registered by
  `printers/component.py` while `camera_builtin_flows` is on.
  Timelapses (#7331, `docs/features/printer-cameras.md` "Timelapses"): the same worker serves
  `camera_timelapse` (`timelapse.py`: the park frame of each layer change, found in the
  footage, encoded with libx264; sealed with `presign_seal.py` `TIMELAPSE`), which core's
  workflow `PrintTimelapse` (`tools/go/core/internal/printrecordings/timelapse.go`) starts;
  its attach step is the `library` activity `print_timelapse_attach`
  (`camera/timelapse_attach.py`), and `builtin_flows.py` adds the flow `print-timelapse` on
  `print.video.produced`. Each step takes only the recording's and the run's ids and reads
  the rest from rows core wrote (`docs/security/trust-boundaries.md`, "Activity inputs are
  untrusted"); a new step must do the same.
  Camera stills (#9925, `docs/features/printer-cameras.md` "Camera stills"): the same worker
  serves `camera_still` (`still.py`: the first frame of one segment as a JPEG under
  `<prefix>/camera-stills/`, sealed with `presign_seal.py` `STILL`), which core's activity
  `camera_still_keep` (`tools/go/core/internal/printrecordings/still.go`) starts; core keeps
  the JPEG as a `camera_still` blob (`store/content_models.py` `SWEPT_KINDS`).
  The same worker serves `footage.py` `camera_delete` and `camera_list`, which delete and list
  the camera folder's segment objects for core's footage retention (#7333,
  `tools/go/core/internal/camerafootage`); they refuse a segment younger than a day
  (`MIN_AGE_S`). Their envelope is `footage_seal.py`, under a key of its own label and with the
  activity's name in the associated data (vectors `tests/fixtures/camera-footage-seal-vectors.json`,
  written with `UPDATE_CAMERA_FOOTAGE_SEAL_VECTORS=1`).
  Tests: `tests/camera/` (the real-MediaMTX e2e `test_e2e_mediamtx.py` needs MediaMTX and
  ffmpeg, which the `test` stage has; locally it fetches the pinned MediaMTX itself).
- Agent fleet chat (spec `docs/superpowers/specs/2026-11-25-agent-fleet-messaging-design.md`):
  the `fleet` CRUD caller (ServiceAccount `scadbuddy-fleet`, scope `crud.fleet`, areas `changes`
  and `fleet`) and the migration `*_fleet.sql` (`fleet_agents`, `fleet_channels`,
  `fleet_members`, `fleet_messages`, `fleet_deliveries`; it also adds `fleet` to the two caller
  CHECKs, which every new caller needs). Python serves only `api/crud_fleet.py`, `GET
  …/changes`, the stream of events whose kind starts with `fleet.` (an `OpaqueEvent`, its frame
  data the stored payload) with a budget of its own (`FLEET_STREAMS_MAX`); the `fleet` area's
  routes are core's (Go). Test: `tests/api/test_crud_fleet_changes.py`. The session registry
  (#7985): the `fleet-rotator` CRUD caller (scope `crud.fleet-rotator`, area `fleet`; its
  proof is the ServiceAccount `scadbuddy-fleet-rotator` of the in-cluster GitHub secret worker
  (#8194), and no bootstrap file mints its credential: `auth/exchange.py` `CLUSTER_ONLY_CALLERS`
  skips one with a warning, and the CHECK of `20261224T1520Z_retire_machine_proofs.sql` refuses the
  row, #8367) and `*_fleet_session_registry.sql`
  (`fleet_machines`, `fleet_session_hosts`); its routes are core's. `fleetd` sends a personal access
  token of scope `fleet` (#8041; `auth/personal_tokens.py` `TokenScope`, migration
  `20261127T2101Z_fleet_token_scope.sql`), which core's two rotator `PUT`s take alone (not `POST /virtual-messages`, which stays service-only)
  and record as the machine's owner (`fleet_machines.token_id`). Python serves none of those
  routes, so `auth/check.py` `auth_check` refuses a `fleet` token (403 `out_of_scope`) on every
  route Python serves, in every mode, and `auth/routes.py` `would_refuse` says so for every
  class but `crud.fleet-rotator` (#8179); the shared `tests/fixtures/auth-vectors.json` holds
  core to the same. The login rotator's lease,
  write-back, release, event and rotation routes (#7984) are core's too (area `fleet-logins`,
  `tools/go/core/README.md`), with the migration `20261128T1445Z_fleet_credential_events_rotations.sql`
  (`fleet_credential_events`, one row per transcript entry uuid; `fleet_rotations`; `fleet_login_uses`,
  a config dir's shared use of a login when no login is free to lease: a lease is optional) and the agent
  migration `20261128T1530Z_credential_lease_dir_expiry.sql` (`ai_credentials.lease_dir`,
  `lease_expires_at`: a lease per config dir that ends 24 hours after its last renew or write-back). Python
  serves none of them and keeps its `agent_data/credentials.py` `agent=False` path unused; a person
  adds a fleet login through core's `POST /api/v1/fleet/logins`, which calls Go's own `agent=False`
  insert. fleetd captures a machine's login with core's `POST …/fleet-rotator/machines/{machine_id}/logins`
  (#9063) while the stored setting `fleet_capture_logins` is on, bound to that machine by a row of
  `fleet_login_machines` (migrations `20261130T0336Z_fleet_login_machines.sql` and
  `20261201T0725Z_fleet_login_machines_organization.sql`: one per machine, account and
  organization). Core's retention (#9617) deletes old ended sessions' uploads by the stored
  settings `fleet_uploads_max_age_days` and `fleet_uploads_max_total_bytes` (`null`, the default, and
  0 are no limit; Python keeps only the settings, test `tests/api/test_settings.py`) and records each
  in `fleet_swept_sessions` (migration `20261203T2312Z_fleet_swept_sessions.sql`;
  `tools/go/core/README.md` "Retention (#9617)"). A person forgets a
  machine with core's `DELETE /api/v1/fleet/machines/{machine_id}` (#8450); the stored setting
  `fleet_forget_any_machine` (off by default) lets every person forget any machine. A person asks
  a machine's fleetd to check its logins again with core's `POST
  /api/v1/fleet/machines/{machine_id}/rescan` (#9297, migration
  `20261201T0658Z_fleet_machine_rescans.sql`); the stored setting `fleet_rescan_any_machine` (off
  by default) lets every person ask any machine. A person chooses a machine's login, or locks the
  machine to it so that no rotation moves it, or only among a set of logins (#11548, migration
  `20261224T1540Z_fleet_machine_login_sets.sql`), with core's `PUT
  /api/v1/fleet/machines/{machine_id}/login` (#11537, #11538, migration
  `20261224T1433Z_fleet_machine_logins.sql`; `tools/go/core/README.md` "A person chooses and locks a
  machine's login"); the stored setting `fleet_login_any_machine` (off by default) lets every
  person do so for any machine. A person starts Claude Code in a tmux session on a
  machine or types into a session's pane through core's command queue (#9413, migration
  `20261201T1540Z_fleet_tmux_commands.sql`: `fleet_machine_commands`,
  `fleet_session_hosts.tmux_pane`, `fleet_rotations.remote_control`; `tools/go/core/README.md`
  "tmux commands"). The folders where a machine keeps a Remote Control server (#11803, migration
  `20261225T2037Z_fleet_remote_control_folders.sql`) are core's too ("Remote Control folders"). Python keeps only its stored settings, each off by default and changed
  only by a person (`api/settings.py` `FLEET_TMUX`, 403 `person_only`): `fleet_tmux_spawn`,
  `fleet_tmux_send`, `fleet_tmux_terminal`, `fleet_tmux_shell`, `fleet_desktops`, `fleet_tmux_any_person` and `fleet_remote_control_after_rotation`; test
  `tests/api/test_fleet_tmux_settings.py`.
- `backend/scadbuddy/filament/` labels and printer places (#6955, plan
  `docs/superpowers/plans/2026-11-22-printer-location-labels.md`). A location has a `number`
  (identity, never reused; its code is `L-<n>`; migration `20261122T0603Z_filament_location_numbers.sql`).
  A printer's own place is the row with `printer_root` true; its kind is the one flagged
  `filament_location_kinds.printer` (seeded on "Printer"; the flag finds it, never the name;
  migration `20261122T0700Z_filament_printer_place.sql`). A unique index allows one unarchived
  root per printer. `LocationStore.ensure_printer_on` makes or finds the root (409
  `no_printer_kind` through `NoPrinterKindError` when no kind has the flag) and moves the
  printer's AMS unit places and external holder under it when they have no parent or an archived
  one. Capture calls it through `_printer_parent` when it makes a unit or the external holder, and
  `reconcile` calls `hang_orphans_on` first, which calls it when a unit place or the external
  holder has no live parent, so an older install gets its root on its next tray capture. A
  "beside the printer" place keeps `printer_root` false and is not touched. In
  `repoint_printer_locations` (the printer merge) a root clashes only with a root, and a root
  only the merged printer has moves and takes the kept printer's name (#7081). Every `ensure_*`
  first takes the printer's place lock (`lock_printer_on`, a transaction-scoped advisory lock
  keyed on the printer id; no kind needed), so the labels route and capture make a printer's
  places one at a time and cannot deadlock (#7081).
  `filament/labels.py`: `label_base_url` (setting `filament_label_base_url`, else `public_url`
  reduced to its https origin, else `None`) and `printer_labels` (root, units with slots, external
  holder; not "beside" places; it first makes each unit, slot and external holder the printer's
  latest `printer_reports` row lists, and answers `no_report` for a printer with none). Routes in `api/filament.py`: `GET /filament/locations/{id}`
  (`LocationDetail`) and `POST /filament/printer-labels` (a POST because it may make places; 422
  for an unknown printer; in `NOT_NUDGED`). The labels PDF (#7157, plan
  `docs/superpowers/plans/2026-11-23-label-templates-pdf.md`): `filament/label_templates.py`
  (`TEMPLATES`, SB's 50 x 25 mm roll, the 2 x 1 in roll `roll_2x1in` (50.8 x 25.4 mm, #7170) and Bambuddy's six; `LabelTemplateChoice`, the stored-only
  setting `filament_label_template` and the PDF body's `template`). `label_printing.py` (#7170) holds three stored-only settings for printing labels through CUPS: `filament_label_server_url`, `filament_label_queue` and `filament_label_job_options`. Only a person changes the server (`api/settings.py` `LABEL_PRINTER`, 403 `person_only`). Go's `internal/labelprint` reads `filament_label_server_url` by name; the Labels page reads and saves the queue and the job options. Also in the PDF code: `labels.py` `pdf_labels`
  (the labels from SB's rows; a code label (a place, spool type, item or kind, #7169) needs `label_base_url`, else 409 `no_label_base`,
  never the request's host; a spool label's QR is `spool_payload`, `<label base>/x/S-<n>`, else
  `scadbuddy:spool:<id>` with no base or over 84 bytes, as the browser's `labelSheet.ts`
  `spoolPayload` writes it, both pinned by `test-fixtures/filament/spool-payload-vectors.json`,
  #8648) and `label_pdf.py` (ReportLab: the browser label's lines and a vector
  QR code; its text in `label_fonts.py`, below). Routes `GET /filament/label-templates` and `POST
  /filament/labels` (route `render_labels`: the file as the body, at most 100 labels; in
  `NOT_NUDGED`). The labels as PNG (#7216, plan
  `docs/superpowers/plans/2026-11-25-label-outputs.md` R-7216-5 to R-7216-8):
  `label_output.py` `LabelOutput` (`format` `pdf` or `png`, `dpi` 203, 300 or 600, and the
  spool label's `fields`), the stored-only setting `filament_label_output`, which a body's
  own `format`, `dpi` and `fields` outrank. The fields (R-7216-9, R-7216-10): `LabelField`,
  `ALL_FIELDS` (`number`, `material`, `colour`, `hex`, `brand`, `location`, `temps`, `weight`,
  `note`, `added`, `qr`, the order the lines print; a validator puts any list in it and
  refuses none or a repeat), `DEFAULT_FIELDS` (`number`, `material`, `colour`, `brand`, `qr`,
  what labels printed before); `labels.py` `pdf_labels` fills each value (`temps_text`;
  `added` is the row's `created_at` day in UTC). `label_pdf.py` `fit_lines` drops the last
  lines while the block is taller than the label less 2 x `PAD_MM`, from line heights only
  (`NUMBER_MM`, `CODE_MM`, `FIELD_MM`, `LEADING`, `BIG_LEADING`, `GAP_MM`; the big text
  counted at its full size), never a chosen number or a place's code; the browser label
  (`frontend/src/components/filament/labelSheet.ts` `fitLines`) must use the same values:
  `test-fixtures/filament/label-fit-vectors.json` holds them and fit cases, and
  `tests/filament/test_label_fit_vectors.py` and the frontend's `labelFitVectors.test.ts` check
  both sides against it (R-7216-19).
  With no `qr` the text column starts at `QUIET_MM`. Place labels ignore the fields.
  `label_png.py` rasterises the PDF with pypdfium2, every
  PDFium call under one process lock (`_PDFIUM_LOCK`: PDFium is not thread-safe), a request's
  on the one-thread executor `_PDFIUM` (`rasterise`, R-7216-20), so a request that waits for
  PDFium holds no worker of the shared `to_thread` pool; each page a
  greyscale PNG that carries its dpi. One page answers `labels.png` (`image/png`), more
  pages `labels.zip` (`application/zip`, stored, every entry dated 1980-01-01; a roll's
  entries `spool-<number>.png` and `<code>.png` (`L-<n>`, `T-<n>`, `I-<n>`, `K-<n>`, `U-<n>`), a sheet's `sheet-<n>.png`). `png_pixels`
  counts every page before anything is drawn: past `MAX_PNG_PIXELS` (400 megapixels) the
  route answers 422 `png_too_large`. The text (#7216 R-7216-1 to R-7216-4): `label_fonts.py`
  draws each line as runs of one font each, DejaVu Sans (`DEJAVU`), else the first font of the
  Noto chain `FALLBACKS` in `FALLBACK_DIR` that holds the character, else U+FFFD from DejaVu;
  each font is loaded and registered with ReportLab once per process, when a character needs
  it, and embedded as a subset; `label_pdf.py` measures every width through
  `label_fonts.width_mm`. A missing DejaVu file is `LabelFontMissingError`, which the route
  answers 503 `label_font_missing`, never Helvetica; a missing Noto file is skipped and logged
  once. No shaping, no right-to-left order and no CJK font: #7707. The tests read the text back
  with pypdfium2; a test that needs a Noto file skips when it is absent, and fails instead with
  `SCADBUDDY_TEST_FONTS_REQUIRED=1`, which CI's `backend-pytest` sets (the `test` image has
  `fonts-noto-core`). Saved sheet grids (#7216 R-7216-11 to R-7216-13): `label_sheets.py`
  (`LabelSheetStore`, the API's own table `label_sheets`, through `Filament.label_sheets` on the
  filament pool; `SheetLayout` holds the bounds and the fit on the page; a name is unique by
  `name_key`, NFC then casefold, a unique index; a create counts and inserts under a
  transaction advisory lock, at most `MAX_SAVED_SHEETS`). `LabelTemplateChoice` takes
  `template` `saved` with `sheet_id`, and `resolve` reads the row once per labels request, so
  the PDF and the PNG use one grid and an edit applies to the next print; a deleted sheet is
  409 `label_sheet_gone`. Routes `POST /filament/label-sheets`, `PUT` and `DELETE
  /filament/label-sheets/{sheet_id}` (409 `label_sheet_name_taken`, `too_many_label_sheets`;
  in `NOT_NUDGED`); `GET /filament/label-templates` lists them as `saved`. Agent tools:
  `filament_code_resolve`, `filament_location_get`,
  `filament_printer_labels` and `filament_label_templates` (all `read`), and
  `filament_label_sheet_upsert` and `filament_label_sheet_delete` (`write`, #7216
  R-7216-14); the PDF route has none
  (`agent/src/tools/coverage.ts` `NOT_A_TOOL`, R-7157-10).
- `backend/scadbuddy/codes/` — typed label codes (#6955). `parse.py` `parse_code` and `format_code`
  (`L-12`, `S-142`, `T-4`, `I-9`, `K-3`, `U-2`; any case, dash optional, at most 10 digits, number 1 to 2^31-1), `resolve.py` `PREFIXES`
  (`L` is `filament_locations`, `S` is `filament_spools`, `K` is `item_kinds`, kind `item_kind`, `T` is `filament_spool_types`, kind `spool_type`, `I` is `items`, kind `item`, #7169; `U` is `stock_units`, kind `unit`, which names no spool's unit and is archived once the unit is retired, scrapped, sold or ended (#8419);
  `NAME_SQL` is each table's name; the item kind is #6949) and `resolve` (`{kind, id, code, name, archived}`; an archived row still resolves; an
  item kind's `id` is its text id). Route `GET /api/v1/codes/{code}` (`api/codes.py`,
  404 `code_unknown`). A new prefix is an entry in `codes/resolve.py` `PREFIXES` and in Go
  `tools/go/core/internal/codes/resolve.go` `prefixes`.
- `backend/scadbuddy/store/` — the blob store. Phase 1: the directory-shaped `BlobStore`
  Protocol and `LocalBlobStore` (`local.py`, a piece in `data/blobs/<piece_key>/`),
  `BlobRefs` (`refs.py`, the `blob_refs` table that keeps a blob alive) and `sweep_blobs`
  (the grace-period sweep). Phase 3 (#426, spec §6): `content.py`/`content_models.py`
  (`ContentStore`, content-addressed keys over a backend), `index.py` (the Postgres index
  with CAS), `archive.py` (a directory as one object), `cache.py` (`CachedBlobStore`, the
  worker's and the API's bounded local copy, under `SCADBUDDY_BLOB_CACHE_DIR` when set, #7318:
  a `JobResult` still names its files `blobs/<key>/<file>`, so read them through
  `cache.py` `result_file` or `core/paths.py` `result_path`, never `paths.root / name`;
  a small file read whole goes through `BlobStore.read_file`, `orders/attachments.py`
  `read_blob`, which unpacks nothing on a miss), `bambuddy.py` (the store settings' sources,
  `StoreSettingsSource`, and `BambuddyContentBackend`, Bambuddy's library as the backend: retired
  by #7257, the API refuses to start on it, and kept only as a store migration's source on the
  API, its folders over SQL; `verify_bambuddy.py` its check), `locks.py`, `fonts.py`
  (`FontMirror`), `snapshots.py` (revision snapshots for workers) and `assets.py`
  (`RemoteAssets`, uploads reaching workers). `frontend_assets.py` (#8684) keeps every
  deployed build's hashed frontend assets: each API start puts its `assets/` as one
  `frontend` blob, `frontend-assets-<build id>` (its files and storefront closure in the
  row's meta; one untouched for `RETENTION`, 30 days, is removed by the next start unless
  it is one of the `KEEP_NEWEST`, 5, touched last), and `SharedAssets` serves a chunk the
  pod's image lacks (`api/static.py` `SPAStaticFiles` `shared`). The storefront edge asks
  for one through area `assets` (`…/storefront/assets/{name}`, a build's storefront closure
  only), remembers a refused name for `MISS_TTL_S` (`storefront/static.py` `MissingNames`; with the API's
  list floor `LIST_EVERY_S`, a just-published build's chunk 404s for at most their sum while the API's list reads succeed, #8817)
  and gives one client at most `FALLBACK_MISSES` refused asks a minute (`storefront/ratelimit.py`
  `FallbackMisses`). The pack is staged in the pod's cache, not beside the image's bundle. `factory.py` builds the `StoreBundle` that
  wires them, reading `store_backend` (a stored setting) at start, through `backends.py`
  (`build_backend`, and `UnrecordedSweeper`, the sweep of objects an upload left without a
  row). `s3.py` is `S3ContentBackend` (`store_backend` `s3`, above 8 MiB in parts, four at a time, #11639).
  `migrate.py` and `workflows/store_migration.py` copy blobs between backends in two
  phases (copy and record, then flip `store_backend` and restart; `api/store.py`
  `/store/migrate`). `api_uploads.py` (#8584) is the render worker's upload of its pieces and
  outputs through core's area `blobs`: each upload is one Temporal workflow,
  `workflows/blob_upload.py` `BlobUpload` (#8741, id `blob-upload:<kind>:<sha256>`, so callers of the
  same bytes share a run; PINNED on the render queue), whose begin, put and commit activities
  (`UploadActivities`) run on the process's own queue (`worker.py` `upload_process_id`), where the
  bytes are spooled (`<spool>/blob-uploads/<process id>/`, a folder per process, since replicas may
  share the spool; a start removes only other folders' files older than `STALE_AFTER`); Temporal retries them, and a commit's
  `upload_expired` or `upload_not_received` starts a new begin in the run (`ApiUploads`,
  `ApiUploadS3Backend`), with the store's keys only for a blob that area does not take, as
  `SCADBUDDY_RENDER_BLOB_UPLOADS` says (README); the worker's reads and deletes still use the keys.

  `python -m scadbuddy.store.verify_bambuddy` re-measures §6.3; it has not yet been
  run against a live Bambuddy (`tests/bambuddy/recordings/README.md`).
- `backend/scadbuddy/core/instruments.py`, `metrics.py`, `metrics_push.py` — the metrics.
  `instruments.py` has `Counter`, `Gauge`, `ObservedGauge`, `Histogram` and `Registry` on the
  OpenTelemetry SDK, `metrics.py` declares the API's and the workers' series, and
  `metrics_push.py` `pushing` refreshes and sends them over OTLP while a process runs. No
  process serves `/metrics`. A test reads a registry with `tests/support/metrics.py`.
- `backend/scadbuddy/worker.py` — `python -m scadbuddy.worker`: the render worker,
  `/healthz` on 9090; makes its build current at start and drains its
  pinned workflows on SIGTERM. No database and no KEK (#5298, `NoDatabaseSettings`): it
  waits for its CRUD areas (`RENDER_CRUD_AREAS`), gets its credential from
  `exchange_source`, and refuses the local store (`LocalStoreRefusedError`, plan D11). `run_inprocess_worker` is the API's
  `SCADBUDDY_TEMPORAL_WORKER_INPROCESS` mode (no drain). `--queue bambuddy`
  (`run_print_worker`, #1060) is the print worker, deployment `scadbuddy-print`: no data
  volume and no Postgres pool, `SCADBUDDY_API_INTERNAL_URL` only (`build_print_deps`,
  `NoDatabaseSettings`, `tests/test_print_worker_nodb.py`), and no KEK (#5298 Task 33): it
  exchanges its proof only (`exchange_source`, no view fallback), refuses to start
  without one, and ignores `SCADBUDDY_DATABASE_URL` with a warning; its
  settings, the Bambuddy key among them, come from the API's CRUD route
  (`crud/print.py` `RemoteSettingsStore`, a `SettingsReader`; route `api/crud_print.py`,
  every sealed field but `PRINT_SECRETS` null, #5298), never from its own SQL; its print
  runs, their outcomes, its operations and the events it publishes go through the same
  routes (`RemotePrintRunStore`, `RemoteOutcomes`, `crud/operations.py`
  `RemoteOperationStore`, `RemoteEvents`; the API writes each with its event and
  activity row, and logs a posted event once by its id, of `EVENT_KINDS` only), as do
  its Bambuddy uploads, their slices, its slice starts, the dialog's background slices,
  the projects' printers, folderless projects and destination touches
  (`RemoteUploadStore`, a `BambuddyUploadStore` with no pool, whose copy lock is the API's
  copy lease, `bambuddy/copy_leases.py`, #5298 Task 27; a method only the API calls raises `ApiOnlyError`; a slice start, a background slice and
  its claim take an `Idempotency-Key`), and its print links, sends and outputs' last
  prints (`RemotePrintLinks`, a `PrintLinkStore` with no pool, and `RemoteOutputPrints`,
  an `OutputPrintStore` with no pool, area `links`, #5298 Task 28; each refuses the
  methods only the API calls with `ApiOnlyError`, `pending_library` among them), and its
  printer registry, LAN reports and printers' access codes (`RemotePrinterStore`, a
  `PrinterStore` with no pool, and `RemoteReports`, area `printers`, #5298 Task 29: a
  printer merge runs on the API alone; the access code is opened there and answered to
  `crud.print` only, `no-store`, never logged; a report's write (`advance`, which answers
  the print it ended and the one it started, the nudge's start) and a virtual printer's
  sync take an `Idempotency-Key`; a virtual printer's sealed access code is opened on the API too,
  `POST …/print/access-codes/virtual-printer`, and the LAN path's gate asks
  `GET …/print/access-codes` whether the API opens access codes, area `access-codes`,
  Task 33: with no KEK on the API an `auto` printer goes through Bambuddy and a `native`
  one is 503 `LAN_NEEDS_KEK`), and its rack hotends' usage (`RemoteRackUsage`, a
  `RackUsageStore` with no pool, area `rack`, #5298 Task 30: a LAN start's picks are one
  route and one transaction on the API; every write but `seen` takes an
  `Idempotency-Key`; `spool_history` is the API's), and a native slice's start
  (`RemoteNativeSlices`, area `spools`, #5298 Task 31: each write runs whole on the API
  under its lock), and ScadBuddy's own filament presets (`RemoteFilamentPresets`,
  area `own-presets`), and the
  SB spools in a native run's trays and what its LAN starts use of them
  (`RemoteFilamentTrays`, `RemotePrintUses`, area `filament`, #6262 Task 6: an area of its
  own, so the worker waits for an API that serves it; a start's uses and a run's settle
  take an `Idempotency-Key`), and the filament sync's plan, results and pass report
  (`RemoteFilamentSync`, area `filament-sync`, #6265: `build_print_deps` registers the
  `FilamentSyncActivities` pass; the area is in the worker's `wait_for_areas` set), and
  what it read of Bambuddy for the pull (`RemoteBbPull`, area `filament-pull`, #6772:
  `build_print_deps` registers `FilamentPullActivities`; the area is in that set too), and a LAN print's read URL of a native slice's file (`RemoteBlobs`
  asks the API, area `transfer-urls`, #5298 Task 32; it signs nothing), and it
  does not LISTEN, so it keeps no `RecentRuns`; every
  workflow on it AUTO_UPGRADE (`print_deployment`'s default, #2066; `FollowPrint` names
  it itself as `VersionedFollowPrint`, since an unversioned worker refuses a versioning
  behavior), so an `Operation` moves to the current build, which #4139's deferral
  needs. The API serves `bambuddy` itself, unversioned, only with
  `SCADBUDDY_TEMPORAL_WORKER_INPROCESS` or `SCADBUDDY_TEMPORAL_PRINT_WORKER_INPROCESS`.
  `--queue projects` (`run_projects_worker`, #1057) serves flow runs, deployment
  `scadbuddy-projects` (#4146; `/readyz` once the queue routes to it, as the print
  worker's): no database (#5298), the KEK, and a credential exchanged for
  `SCADBUDDY_SERVICE_TOKEN_FILE` or `SCADBUDDY_SERVICE_BOOTSTRAP_FILE`; it refuses to
  start without the KEK or a proof, and ignores `SCADBUDDY_DATABASE_URL` with a warning
  (`core/settings.py` `NoDatabaseSettings`). It waits for its CRUD areas
  (`PROJECTS_CRUD_AREAS`: `flows`, `operations`, `payload-keys`, `tasks`).
- MakerWorld import (#6119, #1254): `api/makerworld.py` (`/makerworld/status`, `/resolve`,
  `/import`) calls Bambuddy's own MakerWorld routes with the API's key
  (`BambuddyClient.makerworld_*`; Bambuddy's 400 for a link it refuses is a 422). The
  assistant imports only through these routes (agent `get_makerworld_status`,
  `resolve_makerworld_url`, `import_makerworld_model`): the agent worker has no route to
  Bambuddy and never holds its key. The `makerworld-import` flow is not in this repo:
  its versions are prod's `data/flows/makerworld-import/flow.py`, written only through
  the API's `/workflows` routes (`POST /workflows` registers a version; restore and
  delete commit too), never from this repo. Since version 2 its `import_one` calls `resolve_makerworld_url`,
  `create_print_project` and `import_makerworld_model` (#6340). A command tool
  (`agent/src/tools/command.ts`: `create_print_project`, `import_makerworld_model`)
  answers `{status: "running", operation_id, next}` once its follow window ends, which a
  script follows with `get_operation`; version 2 read `folder_id` straight off
  `create_print_project` and failed `'folder_id'`. A flow run's call keys its commands on
  its gate request id (`agent/src/temporal/toolActivities.ts` `runCall`, #6350), the same
  on every attempt of that call; each `tool(...)` call the script makes is a new call with
  a new key. A keyed tool (both of these) whose only attempt lost its heartbeat is asked
  once more under that key (`workflows/flow_tools.py` `FLOW_KEYED_RETRY_PATCH`, #6345).
  After `may have run` or `StartToClose` reaches the script, it checks state
  (`list_print_projects`) before it sends the write again. The import is the `makerworld_import` operation on the
  `library` queue (`makerworld/operations.py`): Bambuddy downloads the 3MF (up to
  `MAKERWORLD_IMPORT_TIMEOUT`), then on `library_backend` native `makerworld/imports.py`
  copies it into the native library as a `bb_to_sb` copy does
  (`print_library/copy.py` `copy_file_to_native`: skipped for bytes it holds), so
  `library_file_id` is the id the order and print routes take. `folder_id` is a native
  folder (refused 422 on `bambuddy`); `bambuddy_folder_id` is Bambuddy's, such as a print
  project's `folder_id`. A resolve on native maps Bambuddy's earlier imports to native
  files by SHA-256.
- Import print (#4698): `bambuddy/print_import.py` finds every place an archive's 3MF can
  be (the archive's file and slicer project, Bambuddy library files by name and hash, the
  printer's storage only when asked) and reads the one chosen; `api/print_imports.py`
  links the archive to a model as a `print_links` row with the subject `model:<slug>` and
  `matched_by` `import`, beside its `print_imports` row (`PrintLinkStore.record_import`).
  #6394: or to a native library file that stands and is no run's per-print copy (a 422:
  the sweep would trash it), checked again in the import's transaction
  (`require_import_target`) (a file trashed and added again is a 404 `library-file-gone`
  whose `replacement` is the live file of the same SHA-256, which the dialog offers, #7335; `GET /print-imports/library-files/{file_id}` answers the file or the same refusals, for the dialog's check on focus)
  (`library_file_id`, subject `library:<id>`;
  `print_imports.subject` is the target, while `library_file_id` and `source` stay where
  the 3MF was read from, and `slug` is NULL). The print watcher and `slugs_by_hash` read
  model imports only. A link of ScadBuddy's own print of that file takes the import's row
  over and forgets its `print_imports` row (`_TAKE_OVER_IMPORT`, `_take_over`). A native
  file purged from the trash forgets its imports (`print_library/store.py`
  `purge_trashed`, `forget_library_imports`); a file only trashed keeps them, so a
  restore loses nothing.
  Both routes first run the link passes for the one archive (`linking.link_archive`), so a
  print ScadBuddy made is linked to its run and refused (409), never imported; a run's
  link found later still owns the print (`_OWNER_ORDER` puts every `import` link last). One import
  of an archive runs at a time (`PrintLinkStore.import_lock`); one that waits past
  `IMPORT_LOCK_WAIT_S` (30 s) is a 409 to send again. Every owner lookup (`archive_origin`,
  `archive_run_plates`) orders as `_OWNER_ORDER` does.
  Only a source the listing finds is read. A printer file is kept as a Bambuddy library
  file in the inbox folder. A model's delete forgets its imports (`delete_models`).
  Agent `get_print_sources` and `import_print`; frontend: History's "Import
  print" (`components/prints/ImportPrintDialog.tsx`, the unlinked archives through
  `PastPrintsPicker` `unlinkedOnly`), mocks `src/mocks/features/printImports.ts`.
- The print watcher (#4699, phase 1; the design and the later phases are comments on
  the issue): `print_watch/` imports the prints ScadBuddy did not start, with no user
  step. `sweep.py` is one pass, the housekeeping sweep `housekeeping_auto_import_prints`
  (both Schedules, behind `AUTO_IMPORT_PATCH`, history `auto_import.json`), run in the
  API's `library` worker. It obeys its own stored setting, `print_auto_import` (off by
  default; off, it calls nothing and forgets its floor), and takes only the Bambuddy
  archives made since it was switched on (`print_auto_import_watch`), at most `LOOKBACK`
  back, that have a printer not in `print_auto_import_skip_printers`, no link and no row.
  It links the library prints once a pass (`link_library_prints`), then, under
  `import_lock`, runs `link_archive` with `library_prints=False` (ScadBuddy's own print
  is left alone), takes the first allowed source in a fixed order (archive, slicer
  project, a library file by hash only; then, only when `print_auto_import_sources`
  names `printer`, a printer file over FTP whose bytes hash to the archive's
  `content_hash`, compared before it is kept in the library inbox folder; an archive with
  no hash takes none), and links a model only when earlier imports of the same printed
  file (`print_imports.content_hash`, the archive's, whatever the source; `sha256` for a
  row from before it) name one model (`earlier_import`) or the job's name has exactly one
  slug's words (`print_import.exact_slugs`, `job_name`). Anything else goes to the inbox
  with `reason` and `suggested`. An archive whose import raises is logged and skipped;
  a printer read or upload that fails with no answer, 408, 429 or 5xx (`sweep.retryable`)
  raises, so the next pass tries it again, until `RETRY_AFTER_END` (3 h) after the print
  ended, or `RETRY_AFTER_START` (24 h) after its archive was made while it has no end
  (`past_retries`); then, and for any other failure (401, 403, 404, 413, 422, a hash
  that differs), the print is an inbox row with the reason. A pass takes at most
  `MAX_IMPORTS` archives: first those whose import never raised, oldest first, then the
  failed ones, the oldest failure first, so a printer down for hours never holds a pass's
  slots (#6023; `print_auto_import_failures`, written by `AutoImportStore.failed`,
  deleted with the archive's row, forgotten past `LOOKBACK`). Under the lock
  the pass checks `known` again, as both Schedules run it (#6011).
  `PUT /settings` writes the floor when it switches the watcher on, and forgets it off.
  `AutoImportStore.floor` reads the switch from `settings` and writes the floor in one
  transaction under `FLOOR_LOCK`, for the pass and the route both (#6011). `store.py` `AutoImportStore`
  writes the `print_auto_imports` row, its link (`print_links.import_in`, the body of
  `record_import`) and its `print_auto_import` activity row (`activity.py`) in one
  transaction; a re-archived job (same printer, hash and start) is never taken twice.
  The three settings are a person's only (`api/settings.py` `PRINT_WATCH`, 403
  `person_only`). `GET /print-imports/auto` lists the rows (`state` `linked` or `inbox`;
  an inbox row a link names since is left out, and a linked row whose model link a model
  delete removed is shown as an inbox row, reason `MODEL_GONE`); the agent reads it with `list_auto_imports`
  (`agent/src/tools/prints.ts`).
  Phase 2: `POST /print-imports/auto/{archive_id}/dismiss` (`AutoImportStore.dismiss`, under
  the archive's import lock) sets an inbox row's state to `dismissed` and `dismissed_at`
  (migration `20261111T0618Z_print_auto_imports_dismissed.sql`). The row stays, so the
  watcher never takes the archive again. The same transaction rewrites its
  `print_auto_import` activity row (title "Dismissed print …", facet `state` `dismissed`).
  A row a link names is 409 (`AutoImportLinkedError`); no row is 404; a second dismiss
  gives the same answer and writes nothing. A person or an agent may call it
  (agent `dismiss_auto_import`, `write`): it reaches no printer and no Bambuddy, and Import
  print can still link the print. When Import print links an archive the watcher took (a
  dismissed or an inbox row), it rewrites that `print_auto_import` activity row in the
  link's transaction (#6029: `record_import`'s `also`, `AutoImportStore.imported_in`,
  `activity.py` `imported_row`): facet `state` `linked`, `matched_by` `import`, the source
  the person chose. The `print_auto_imports` row stays as the watcher wrote it. `GET /print-imports/auto` takes `state=dismissed` too; a
  dismissed row that a link names since is in no list, as an inbox row is.
  The activity repair restores `print_auto_import` rows from `print_auto_imports`
  (`activity/index.py` `_RepairSource`, keyed by `archive_id`, timed by `seen_at`). The
  frontend: Settings › Printing › Print watcher (`pages/settings/sections/print-watcher.tsx`)
  and History's "Unsorted imports" (`components/prints/UnsortedImports.tsx`, which
  opens `ImportPrintDialog` with `start`, the watcher's recorded source chosen); mocks
  `src/mocks/features/printWatch.ts`.
  Phase 3, the LAN nudge (`print_watch/nudge.py`): a printer's LAN watch hands each job
  start to `Nudger.nudge` (`WatchActivities` `nudge`). A start is a report write whose
  running print is new (`printers/reports.py` `PrinterReportStore.advance`,
  `started_print`); `running_subtask` changes once per job under its row lock, so one job
  is one nudge, across reconnects and watch attempts. It starts a pass only when no
  native run claims the job (`claimed`: the `scadbuddy-<run id[:8]>-p<plate>[-c<copy>]`
  name `_start_lan` gives every LAN start), the watcher is on, and the printer row links a
  Bambuddy printer not in `print_auto_import_skip_printers` (`wanted`). The pass is a
  `Housekeeping` run with `AUTO_IMPORT_SWEEP` only on the `library` queue (`start_pass`;
  `Housekeeping.run` already takes its sweeps, so no patch), workflow id `nudge_id` with
  `USE_EXISTING` (one nudge run in flight; a start meanwhile joins it) and `start_delay`
  `NUDGE_DELAY` (30 s: Bambuddy makes the archive only once it has read the 3MF from the
  printer). A pass that still runs before the archive exists loses nothing: the prune
  Schedule's next pass takes it. The watch runs in the print worker (or the API
  in-process), so the nudge is a Temporal start: no new SQL, grant or route; it reads
  the settings over the CRUD route and the row through the watch's own
  `PrinterStore.get`, the read each watch attempt already makes (in the print worker
  `RemotePrinterStore.get`, over the CRUD route, #5298 Task 29). The settings read is
  bounded by `SETTINGS_TIMEOUT` (5 s, #6034), the row read by `PRINTER_TIMEOUT` (3 s,
  #6037: `PrinterStore.get`'s `timeout`, on the API one deadline for the pool wait and a
  `SET LOCAL statement_timeout` on the store's own pool, in the print worker the route's
  request with its retries; it bounds a slow or locked read, not a dead server or a
  dropped TCP link). Each nudge is a task of its own, off the
  watch's loop (its heartbeat, next report and rack settle never wait for it), cancelled
  past `watch.NUDGE_TIMEOUT` (10 s) or when its attempt ends. A nudge that fails is
  logged and never ends the watch.
  Phase 4, LAN-only printers (`print_watch/lan.py`, `lan_store.py`,
  `workflows/lan_auto_import.py`): a physical printer with no Bambuddy link gets no
  archive, so the watcher keeps its own record, ``print_lan_imports`` (migration
  `20261111T1313Z_print_lan_imports.sql`; `id` bigserial, unique on `printer_key` (the
  registry id the job was recorded for, never null), `subtask_name` and `started_at`, the
  received time of the report that showed the start; the FK `printer` is `ON DELETE SET
  NULL` and in `PRINTER_REFERENCES`, so a resend for a printer deleted before or between
  sends still finds its row by the key; a merge moves `printer` and also `printer_key`,
  except where the kept printer has a row of the same job; and where the gone printer
  has two rows of one job (one keyed by an older id), only the one keyed by the gone
  printer moves, `_repoint_lan_imports`, #6045). The nudge gets
  a `reports.JobStart` (name, time, `gcode_file`); for a LAN-only row not in
  `print_auto_import_skip_lan_printers` (registry ids, person-only like the other three,
  `api/settings.py` `PRINT_WATCH`; a printer's merge moves its id there and its delete
  drops it, `printers/store.py` `PRINTER_LISTED_SETTINGS`) it starts `LanAutoImport` on the ``bambuddy`` queue
  (`wanted_lan`, `start_lan_import`: id `lan_import_id`, a hash of the name and start,
  `USE_EXISTING` and `REJECT_DUPLICATE`, so one run per job). Its one activity
  (`LanImportActivities`, registered in the print worker and the API's in-process print
  worker) reads the job's 3MF over the printer's own FTPS while it prints, only when
  `print_auto_import_sources` names `printer` and `library_backend` is `native` (checked
  before the read; otherwise the print is recorded with no file, `NOT_SERVED`): `/cache`
  then `/`, the job's name with
  `.gcode.3mf` then `.3mf` (`printer_paths`; a name with a separator or a control
  character reads nothing, as it goes into an FTP command), at most `MAX_DOWNLOAD_BYTES`
  (`LanPrinter.download` `max_bytes`). The printer gives no hash, so a file is the job's
  only when it holds the plate G-code the report named (`printed_file`). It keeps the
  file in ScadBuddy's own library, top-level folder `INBOX_FOLDER` ("Unsorted imports"),
  unmarked (`RemoteLibrary.upload` without `print_subject`, so no per-print sweep takes
  it), reusing a copy of the same name and hash (it lists only that name's files:
  `library_listing` ``filename``, the internal route's `filename`). Then it records through `LanRecorder`: in the print worker
  `crud/print.py` `RemoteLanImports`, the CRUD route `POST /internal/crud/print/lan-imports`
  (area `lan-imports`, service credential `crud.print`), which runs `StoreLanRecorder` on
  the API (the same confident match, `decide`: earlier imports of the same SHA-256 in
  `print_imports` or a linked LAN record, else the job's name word for word; a link onto a
  library file names no model); in-process
  the API calls `StoreLanRecorder` itself. The record and its `print_auto_import`
  activity row (`activity.py` `lan_row_of`, id `print_auto_import:lan:<id>`, repaired from
  the table) are one transaction; a record sent again answers the first. A read or a
  keep that may pass (no answer, a 5xx) raises for `LAN_IMPORT_RETRY` (6 attempts over
  about 15 minutes); the read and keep are bounded by `CAPTURE_TIMEOUT` (the attempt's
  timeout less a minute; a cancelled `LanPrinter.download` cuts its FTPS session, so a
  stalled login or `RETR` ends at once and only a TCP connect still in progress waits,
  at most `FTP_TIMEOUT`, #6049), and the last attempt records the print in the inbox with the
  reason whatever they raised, so only a record the API never takes is lost; a 530, a certificate that is not the pinned one or a file past the cap is recorded at
  once. A linked LAN record writes no `print_links` row (that table is keyed by
  archive), so it is not on the model's Prints tab; it is in the activity list.
  #6041: `GET /print-imports/auto/lan` lists the records (`LanImportStore.page`, response
  `LanPrintRecord` with the printer's name; `state`, `slug`, `before` the record's own id,
  never mixed with the archive ids; a linked record whose model is not in the catalogue's
  slugs is shown as an inbox record, reason `MODEL_GONE`). `POST …/lan/{id}/dismiss` and
  `POST …/lan/{id}/link` lock the row and rewrite its activity row in the same transaction;
  a person or an agent may call them. #11567: a link takes the targets Import print takes
  (`ImportTarget`: `slug`, `new_model` made from the kept file, or `library_file_id`, with
  the same refusals; `matched_by` `import`; 409 for a record linked to another target that
  is there; with no kept file only `new_model` is refused, #11637), and `GET …/lan/{id}/sources` answers for the dialog what
  `GET /print-imports/{archive_id}/sources` does, with the kept file as the one source. A
  library file target is `linked_library_file_id` (`library_file_id` is the kept file; the
  table's check allows one target); while that file is in the trash or purged the record is
  shown in the inbox, reason `FILE_GONE`, and a restore links it again. Neither suggestion
  list offers a file under `INBOX_FOLDER`: the watcher's own copy has every word of the
  job's name. Agent `list_lan_auto_imports`, `get_lan_print_sources`, `dismiss_lan_auto_import`
  and `link_lan_auto_import`; the frontend lists them in Unsorted imports and links them in
  the Import print dialog, and a model's Prints tab and a library file's prints say (when
  there is one) that they are in Activity. `LanAutoImport` is a new workflow type: a
  nudge during a roll may reach a print worker build without it, whose workflow task
  then fails until the new build is current (README, "Rolling it").
- `backend/scadbuddy/bambuddy/` — httpx client (`client.py`), send/print routes
  (`send.py`, `dispatch.py`, `print_run.py`, `filaments.py`, `projects.py`), scope-aware
  error mapping (`errors.py`). Everything on the `bambuddy` queue reads outputs through
  `output_reader.py`'s `OutputReader` (#1060): `LocalOutputs` in the API process,
  `RemoteOutputs` through the API's hidden `/api/v1/internal/outputs/…` routes
  (`api/internal.py`). An output's last print is `output_last_prints` in Postgres
  (`library/output_prints.py`), laid over the `outputs` row's `meta` (what an older
  `meta.json` held). A kind may name a
  `prelude`, another kind run first on its own queue: `output_delete` (library) names
  `output_inbox_delete` (bambuddy). How a print ended is `print_outcomes`
  (`outcomes.py`, #2665): the follow's settled read (`Follower.record_outcome`, every
  path) records it once against the run that queued or started it and publishes
  `print.outcome` in that transaction; `print.finished`/`print.failed` triggers fire on
  it, never on the per-process `print.settled`. Each run is settled on its own (#5613,
  orders spec §3.3): the subject's one follow also reads each older open run of the
  subject by that run (`Follower.read_run`, `progress.py` `run_reader`: a library file's
  run by its own sends, a LAN run by its printer's report; `PrintOutcomeStore.older_open`,
  within `OPEN_RUN_WINDOW`) and records it with `record_run`, and ends only once none is
  open. This lives in the activity: `FollowPrint`'s commands are unchanged, and its
  histories replay from `tests/fixtures/follow_print_histories/`, so a change to them
  goes behind `workflow.patched`.
- `backend/scadbuddy/dialog_reads/` — the print dialog's kept Bambuddy reads (#4196, the
  `DIALOG_READS` component): the printer list, a printer, a library file and its plates
  are kept for `DIALOG_TTL` (5 s) per Bambuddy and key, so a check uses what `choices`
  read. So a printer renamed in Bambuddy can show in a check up to 5 s late. Status, AMS,
  inventory, spool assignments and the download are always read. The run never uses it.
- `backend/scadbuddy/core/gitrepo.py` — `GitRepo`, the hermetic git core (#2503) under
  model history (`library/history.py` `ModelHistory`), flow scripts
  (`flows/repository.py` `FlowHistory`: `data/flows/<name>/flow.py`, one commit per
  version, each with an optional message and body; `<name>/flow.json` is the flow's
  display name and description, each change a commit of its own that no version or
  restore changes, except that restoring a deleted flow brings back the ones it had at
  the restored commit, in the version's own commit, `PATCH /workflows/names/{name}`, #3186; `flows/reconcile.py` indexes a commit whose row was never written;
  `flows/history.py` is the Reset preview, not git) and filament presets
  (`filament/preset_history.py` `PresetHistory`: `data/filament-presets/filament/<id>.json`, one
  commit per version, #9989). Each repository is shared by every replica over NFS, so each
  writer holds a Postgres lock that carries the last HEAD (`library/repo_lock.py`:
  `models_repo_head`, `flows_coordinator`'s `flows_repo_head`, and
  `presets_coordinator`'s `presets_repo_head`).
  A models repository made from #7314 on keeps its meshes (`*/meshes/*.3mf`) in Git LFS:
  `ModelHistory` passes the filter on every call (required, so a mesh it cannot read is an
  error and never its pointer), writes `.gitattributes` only in a repository with no commit,
  and its push sends the LFS objects first, to the remote's own endpoint whatever a
  `.lfsconfig` says (`tests/test_history_lfs.py`).
  `library/models_next.py` (`python -m scadbuddy.library.models_next build` and `check`,
  in the API's image) makes a second such repository from an older one, in
  `data/models-next`: every version of every template, and the lost ones that an order, a
  listing, an output or a `model.json` names, each with an `Imported-From` trailer. It only
  reads the old one and the database. Its `push --branch models-trial[-<name>]` sends
  the build to the git remote in Settings, and to no other branch.
  `library/models_switch.py` (`preflight`, `run --dump <dir>`, `rollback --dump <dir>`; in
  that image while no API runs) puts the second in the place of the first, with each row
  that holds an old commit id (an output's is its `outputs.meta`; the dump is `FORMAT` 2,
  with no `meta.json`, #7257); never run it on prod but by
  `docs/models-switch-runbook.md`. A new column that holds a models commit goes into its
  `COLUMNS` and `_plan_rows`.
  The off-box copy (#4974) is `git_remote/` (`push.py` `RemotePush`, `store.py`
  `git_remote_pushes`): `GitRepo.after_commit` asks for a push on a thread once the write
  lock is released, the `housekeeping_push_git_remote` sweep (prune Schedule too) retries,
  `GET /settings/git-remote` is the lag. `GitRepo.push` never forces, allows only the URL's
  protocol and hands the token (`git_remote_token`, a sealed secret; a save needs the KEK)
  to git through `CREDENTIAL_HELPER` from the child's env, never the argv. A refusal no
  retry fixes (`push.py` `explain`: size, pre-receive, non-fast-forward, auth) stores the
  head as `refused_commit` and a short cause first in `error` (the refusing file for a
  size limit); that head is not pushed again until it moves or `REFUSED_BACKOFF` (6 h)
  passes, shown as the lag's `retry_after` (#7388). A timeout or connection failure is
  tried at every sweep.
- `backend/scadbuddy/library/` — catalogue, outputs, git-backed model history
  (`history.py`), fonts (`fonts.py`, `googlefonts.py`), per-template presets
  (`presets.py`: saved ones in Postgres, the `saved_presets` table (#332), outside git so
  a save never moves a template's revision; a template's own read-only ones in the `presets` list of its
  `model.json`, with a legacy `presets.json` still read), uploads for `// file`
  parameters (`assets.py`: the bytes under `data/assets/`, the metadata, last use and
  usage in the `assets` table (#591); a blob with no row is an orphan the sweep removes;
  a render worker's `RemoteAssetStore` keeps its copies and reads the rows through CRUD routes, #5298).
  Saved outputs (outputs-in-Postgres spec 2026-11-23): the record is an `outputs` row
  (`output_rows.py` `OutputRows`, #7255), and the bytes (`model.3mf`, `preview.glb`,
  `thumbnail.png`, `files/`) are blobs of kind `output` held by `(output, <id>)`
  (`output_bytes.py` `OutputBytes`, #7256). Since #7257 (release B) the row and the
  blobs are the only record: no code reads or writes `data/outputs/`, which stays on the
  share as the owner's unread backup (data.md "The cut-over"). A save stages its files on
  the spool (`ContentStore.spool`, the pod's disk), uploads them with no index row, then
  writes the row, the keys' index rows and holds in one transaction (`OutputStore.saving`).
  Until that commit it holds a shared stage lock on each object it uploaded, on a pool of
  its own (`store/index.py` `StageLocks`, `scadbuddy-stage-locks`): `STAGE_LOCK_SLOTS` (3)
  saves and `CLAIM_LOCK_SLOTS` (1) removal at a time per pod (data.md "Saved outputs").
  A blob the row names and the store lost is `OutputBytesLostError`: logged at error
  level, a 500 (`api/outputs.py` `install_output_handlers`), never a 404. The API does not
  start on the `bambuddy` store (`START_NEEDS_A_BLOB_STORE`), even with no output, and a
  settings save or a store migration to it is a 422 (`OUTPUTS_NEED_A_BLOB_STORE`); on
  `local` the outputs have a content store of their own under `data/output-blobs/`. A save
  that names its id (a quote's attempt, #5390) claims it in `output_claims` first
  (`OutputStore.claim`), and makes the claim young again every `claim_refresh_seconds`
  while it runs; the hold reaper reads rows only (`reap_orphan_holds`): it prunes claims
  older than `ORPHAN_HOLD_GRACE` (1 hour) and releases the `output` holds past it of each
  output with no row and no young claim. A save with a new id takes no claim, so its holds
  are kept only while they are younger than the grace. The release's migration
  (`20261125T1737Z_outputs_drop_output_index.sql`) refuses to run without the cut-over
  mark, and drops `output_index` and `output_hold_slugs`. The next one
  (`20261127T0259Z_outputs_drop_copy_state.sql`, #7887) drops the mark, the copies' run
  tables and the copy-only columns of `outputs`, and `GET /outputs/copy-status` is gone. A
  reader that needs a path
  opens `OutputStore.local_role` or `read_role` (`async with`: the blob as a temporary
  file under `ContentStore.spool`, #7316) and runs its sync reader in a thread; there
  is no blocking helper for sync callers. What a reader derives of the model is kept in `output_derived`, and
  a derive writes only while the model sha256 it read is the row's
  (`OutputRows.write_derived_many`); the plate cover's key names its own sha256
  (`plate_cover_key`). The render worker's blob-index allowlist (`api/crud_render.py` `READ_KINDS`) never
  admits `output`.
  Template records (#7317, spec `2026-11-25-model-records-in-postgres-design.md`, phase 1;
  `docs/architecture/data.md` "Template records"): `template_rows.py` (`TemplateRows`, the
  derived `templates` rows and the `template_copy_runs` ledger; git stays the record),
  `template_refresh.py` (`TemplateRefresh`, the models history's hook: a commit's rows in
  its HEAD transaction, a no-commit write's under the write lock; a failure is logged and
  counted in `scadbuddy_template_refresh_failures_total`, never raised) and
  `template_copy.py` (`copy_templates`, at each API start and in the housekeeping sweep
  `TEMPLATE_COPY_SWEEP`, under the advisory lock `COPY_LOCK`, `BATCH` templates per hold
  of the write lock; `GET /model-records/copy-status` answers its last run).
  Phase 3: the catalogue's readers read only the rows, with no walk of the files before
  a copy run has finished (the list, the record, the ids, `list_summaries`, `raw_metas`,
  the pin index, the print settings, the name check, `duplicates_of`; `Catalogue._rows`,
  which raises `RuntimeError` when no rows are open). One template's files are still
  read when it has no row, when Postgres cannot store its `model.json`, or while its row
  lags its media; `library_users` and `library_pins` still read the files. A database
  where no run has finished gets its first copy before the app serves
  (`main._first_template_copy`). A test's app runs that first copy too, but skips the
  background start copy unless the test is marked `template_copy` (`tests/conftest.py`).
  A test that writes template files by hand after its app started calls
  `tests/support/template_rows.py` `sync_template_rows` (or `copy_template_rows` for a
  catalogue it made itself), or the lists do not show the edit. The thumbnail's `ETag` names
  its source (`Catalogue.thumbnail_ref`: the cover's sha256, `"output-<id>"`,
  `"preview-<id>"`), so a 304 reads no file (except for a row that lags its media,
  `TemplateRow.media_newer`, which is read from the files); a 200 tags what it read.
- `backend/scadbuddy/editor/` — the language server's guards (#95): `nonet.py`, the
  launcher every openscad-lsp start goes through (`nonet.command`; a seccomp filter, no
  network sockets), and `component.py`, the per-client session cap (on only with
  `SCADBUDDY_TRUSTED_PROXIES` set). The bridge itself is `library/lsp.py`.
- The storefront's bot check (#5283, storefront spec §5.8): Cloudflare Turnstile, on while
  `storefront_turnstile_site_key` is set. Only the CRUD service holds the secret
  (`storefront_turnstile_secret`, a `SECRET_FIELDS` member; a save needs the KEK, as
  `git_remote_token`'s does), and only it calls Siteverify (`orders/storefront/turnstile.py`
  `verify`; the Cloudflare facts are its docstring). The edge's `storefront/turnstile.py`
  `require_turnstile(request, action)` forwards the page's `X-Turnstile-Token` to `POST
  …/crud/storefront/turnstile/verify` (area `turnstile`) and refuses 403
  `bot_check_failed` or 503 `bot_check_unavailable`. It fails closed: a site key with no
  secret this process can open is `unavailable`, never a pass. A client (IPv4
  address, IPv6 /64) with `FAILED_CHECKS` (10) failed checks in 10 minutes, or any client
  of a prefix (IPv4 /24, IPv6 /48) with 100, is refused with no Siteverify call
  (`FailedChecks`; it never evicts a block, and when full of blocks it checks new clients
  without tracking them, never refusing them). A send with no token is refused but not
  counted: it costs no Siteverify call. A
  design request checks its upload allowance first, and only a passed check spends it.
  The edge asks for the verdict once, never retried, with 15 s to answer; no answer is
  503 and never counts as a failed check. While the edge's `SiteKey` read no key within
  `SITE_KEY_TTL` (30 s), the check passes with no call, so a newly set key takes effect
  within 30 s. A form route awaits it
  before it reads its body. Design requests (`request`), submit (`submit`), code requests
  (`sign_up`) and sign-ins (`sign_in`) take it. The edge's page CSP (`storefront/static.py`) names
  `challenges.cloudflare.com` in `script-src` and `frame-src` only while a site key is set,
  and until the edge's first site-key read succeeds (`SiteKey.ever_read`).
- `backend/scadbuddy/api/` — FastAPI routes under `/api/v1`; `core/` — config/settings
  (every env var is `SCADBUDDY_<FIELD>`, see `core/settings.py`).
- `backend/scadbuddy/core/tracing.py` — OpenTelemetry (#988): the provider from the
  standard `OTEL_*` variables, the sampler (parentless `CLIENT` spans dropped), and the
  helpers every traced file uses (`span`, `detached_span` for a span exited in another
  task such as a stream, `traced_thread` for an `asyncio.to_thread` call whose span says how
  long it waited for a free thread (`scadbuddy.thread_wait_ms`, #7245), `current_traceparent`,
  `link_to`, `use_traceparent`). The S3 backend makes its own CLIENT span per request
  (`S3.<Operation>`, `store/s3.py` `_request`, whose docstring says why not the
  `AiobotocoreInstrumentor`).
  `core/trace_scrub.py` strips exception messages and status
  descriptions before anything is exported; never record a parameter value, a log
  line or anything Bambuddy returns. Tests share one provider (`tests/conftest.py`,
  fixture `spans`); the Bambuddy client injects no trace headers.
  The browser relay (`POST /telemetry/v1/traces`, route `api/telemetry.py`, feature
  `scadbuddy/telemetry/`): `admission.py` (same-origin checks and the rate limits; the
  client by `core/proxies.py` and `SCADBUDDY_TRUSTED_PROXIES`, the agent's rules),
  `payload.py` (rebuilds, caps and scrubs the page's spans), `forwarder.py` (the queue
  and the one uninstrumented httpx client; never retries), `target.py` (the collector URL
  and headers from the `OTEL_*` variables, `None` unless `traces_export_enabled()`).
- A new backend service is a `Component` (`core/components.py`) in a `component.py`
  beside its feature (`scadbuddy/<feature>/component.py`, discovered), never a new
  `AppState` field; routes read it through `api/components.py` `component_dep` (#508).
- Postgres pools (#5226): every one is made by `core/pg_pool.py` (`row_pool`,
  `async_pool`: `min_size` 0, idle connections closed after a minute, the pool's name
  as `application_name`), never a `ConnectionPool(...)` of a feature's own. A feature's
  short statements on the API's role go on the shared `scadbuddy-rows` pool
  (`rows/component.py` `ROWS`). `tests/test_pg_pools.py` sums an API process's pools
  and fails on any new or bigger one; change it, and README "Running it", on purpose.
  The agent's lease acquire (`api/crud_agent_access.py`) runs on the settings store's pool.
  During a roll, a `plugin-oauth:` acquire whose grant row an SQL-path agent pod holds keeps
  one of its connections for up to the request's `wait_s` (at most `MAX_WAIT`, 25 s). At
  most `MAX_ROW_WAITS` (2) acquires of a process wait so; the rest poll without waiting.
- One plain setting (#7384): `SettingsStore.get(KEY)` with a typed key of
  `library/settings_store.py` (`Setting[T]`, e.g. `OPERATION_RETENTION_SECONDS`; never a
  secret, an own-table or a registry field) answers as `load` does, from the API's cache of
  the plain rows (`core/settings_cache.py`): no query while warm. The cache is kept only
  while the process's one `PgListener` listens on `scadbuddy_settings`, which a trigger on
  `settings` NOTIFYs at every write's commit (`20261124T1216Z_settings_changed_notify.sql`);
  a TTL (10 s) backs a lost notification, and a writer in the process drops it itself
  (`SettingsStore._changed`, `settings_written` for the printer registry). `load` and
  `snapshot` never read the cache: they read the secrets and the other tables in one
  snapshot. A hot path that needs one plain value calls `get`, not `load()`.
- A dict read from a `jsonb` column (e.g. `storefront_listings.params`) has no key order:
  Postgres stores the keys shortest first. Never show or answer its keys in that order;
  order them by the template schema's parameters (#6302).
- Activity (principal jobs, spec `2026-10-09-principal-jobs-design.md`): the `activity`
  table is one row per piece of background work, written by the sources (render, operation,
  print run, agent operation, flow run) through `ActivityIndex.upsert_in` (`backend/scadbuddy/activity/`:
  `index.py`, `kinds.py` the registry, `models.py`, `component.py` `ACTIVITY`), under a
  savepoint so a failed write never fails the work. A feature registers kinds by exporting
  `ACTIVITY_KINDS` from its `scadbuddy/<feature>/activity.py` (found like components;
  `agent.*` keys are the agent's). A route attributes the job it starts with
  `attribute_request(activity.index, "<source>:<id>")` (author headers, else `browser`), as
  `render_model`, `post_run` and `arrange_outputs` do. The author's flow run
  (`AgentAuthor.flow_run`) is the row's `flow_run` (#11073; migration
  `20261221T0002Z_activity_flow_run.sql`), set once as `principal` is, from that route path,
  an operation's `OperationAuthor` and an inventory operation's actor `run_id`; its `parent_id`
  is then the run's own row, `flow_run:<run id>` (`index.py` `FLOW_RUN_PREFIX`), which a later
  write that names no parent keeps (#11115). That row is the run's: `flows/store.py`
  `FlowStore._index` writes it (`flows/activity.py` `row_of`) with each write of the run's
  row (from `_announce`, and from the sweep's `_follow_run`), with `reopen`, so a Reset opens it again. `api/activity.py` serves
  `/activity`, `/activity/facets` and `/activity/{id}`, and the realtime `activity` topic;
  both read everything, as the browser does. `/activity` with `subject` repeated (at most
  `MAX_SUBJECTS`, 200) reads each subject's newest `limit` rows in one query
  (`ActivityIndex.list_per_subject`, a keyset walk per subject of the expression index
  `activity_subject_key`), with `subject_cursors` to page one subject (#5596). The `housekeeping_activity` sweep (last in
  `SWEEPS`, behind `workflow.patched("housekeeping-activity")`) repairs, then prunes, on the
  prune Schedule (settings `activity_ttl_seconds`, `activity_repair_window_seconds`,
  `activity_follow`). Table size (#5599): the prune (`ActivityIndex._prune`) deletes a row
  `activity_ttl_seconds` after its `finished_at` (default `ACTIVITY_TTL_DEFAULT`, 30 days;
  the setting is at least one day, `library/settings_store.py`) and a placeholder after
  the repair window (default one day), every `PRUNE_INTERVAL` (300 s,
  `workflows/housekeeping.py` `PRUNE_SWEEPS`). So the table holds about 30 days of
  finished jobs plus the jobs still running: one row per job, never one per event. An
  operator who raises the TTL makes the table grow by the same factor. The migration
  `20261107T0625Z_activity_subject_key.sql` builds its index with a plain `CREATE INDEX`.
  That takes a `SHARE` lock: reads go on, but every insert, update and delete of
  `activity` waits until the index is built
  ([PostgreSQL docs](https://www.postgresql.org/docs/18/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY)).
  `render/pg_store.py` `migrate` runs all pending files in one transaction, so the lock
  holds until they all commit, and `CONCURRENTLY` cannot run there. On a table
  bounded to 30 days the build is short. A new index on `activity` with a much larger
  TTL needs another plan; never edit a merged migration. The agent: `src/activity/kinds.ts` (its kinds) and `tools/activity.ts`
  (`activity_list`, `activity_get`, `activity_watch`), the tier boundary: a caller without
  `outward` sees only its own principal's. Frontend: `pages/ActivityPage.tsx`,
  `components/activity/` (table, query box and time range picker, drawer and its `renderers/`, `ActivityBell`) and
  `mocks/features/activity.ts`.
- `backend/scadbuddy/inventory/` — the item core (#7067, spec
  `docs/superpowers/specs/2026-11-21-inventory-and-purchasing-design.md` §6.4-6.6; page
  `docs/features/inventory.md`): `models.py` (the Pydantic models), `core_client.py`
  (`InventoryCore`, #6949 K1: the kind, item, lot, unit and move routes read over
  scadbuddy-core's CRUD routes and write by starting its `inventory.<Name>` activity on the
  queue `inventory`, with the id `inventory.<Name>:<key>`; the input's `key` (the operation
  id) is the scoped `Idempotency-Key`; a write past the 15 s wait answers 202, followed at
  `GET /inventory/operations/{id}`), `activity.py` (the Activities
  tab's `inventory.<Name>` kinds), `kinds.py` (`merged_schema`, `item_schema` and
  `keys_in_use` of the `item_kinds` tree; Go writes the kinds and items now),
  `purchasing_models.py` (the generic purchasing contract, #9006 K3; Go writes the offers and
  price points), `stock.py` (reads only since #6949 K1 Task 16: `estimate_unit_cost`, and
  `parts_moved`, the one reader of job cost's parts figure; Go writes every stock row, and
  `tests/test_no_python_stock_writes.py` keeps it so; phase 2's writes live on as the tests' stand-in
  for Go, `tests/support/python_stock.py`), `problems.py` (the 4xx problems, `refused`) and
  `component.py` (`InventoryComponent`).
  Only filament reaches Bambuddy: nothing here calls it, and `bb_sync_plan._suppliers()` keeps a
  supplier made for offers out of it (D16, R-P2-8 to R-P2-10). Tests: `backend/tests/inventory/`.
- `backend/scadbuddy/entities/` — files, links and key-value properties on any row
  (#6950, #7026, inventory spec
  `docs/superpowers/specs/2026-11-21-inventory-and-purchasing-design.md` §6.1-6.3a, plan
  `docs/superpowers/plans/2026-11-21-inventory-phase-1-entities.md`): `refs.py`
  (`EntityRef`, the `kind:ref` form), `registry.py` (`KINDS`, each kind's owner table,
  `item`, `lot` and `unit` among them since #7067, and one kind per filament catalog, such
  as `insert_type`; `EntityStore`: an `entities` row made by
  `ensure` only for an owner row that exists, and `orphans`, the rows whose owner is gone
  and that no stock move names; `repoint_entity` moves no stock move since #6949 K1 Task 16:
  a printer merge moves them first through `MergePrinter`, Go's `inventory.Repoint`),
  `attachments.py` (`EntityAttachmentStore` over
  `entity_attachments`, the old `order_attachments`: an order's files are its rows with an
  `order_id`, written only through the order routes, `ORDER_KINDS`; a print archive's files
  are Bambuddy's `print_attachments`, read in the same shape), `links.py` (`EntityLinkStore`
  over `entity_links`, http(s) URLs only), `sweep.py` (`sweep_orphan_entities`, the
  housekeeping step `ENTITY_ORPHANS_SWEEP`: an orphan's files and holds, then its row and
  links; an order's kinds only once they hold no file; an orphan that a
  `stock_moves.entity_id` names stays in place, since that foreign key keeps it as the
  move's history, R-P2-4), `properties.py` (#7026,
  `entity_properties` and `entity_property_schemas`; the rules are in
  `docs/features/spools-and-filament.md` "Properties"; `history` and `schema_history` read the
  tables the Go history subscriber fills, #6949), `actor.py` (`set_actor`: every writer that
  removes a property or deletes an entity calls it first in its transaction, before any row
  lock, since it takes the event log's lock; the triggers refuse a remove without it;
  `SWEEP_ACTOR`), `operations.py` (the
  `entity_attachment_add` kind on the `library` queue), `activity.py`, `problems.py` and
  `component.py` (`ENTITIES`). Routes `api/entity_attachments.py` and `api/entity_links.py`
  under `/entities/{kind}:{ref}`, and `api/entity_properties.py`
  (`/entities/{ref}/properties`, `…/properties/history`, `/entity-kinds/{kind}/properties`,
  `…/property-schema`, `…/property-schema/history`); the file and thumbnail GETs are scriptless
  (`auth/routes.py` `SCRIPTLESS_GETS`). Go core's area `entity-property-history` serves the two
  history GETs too (`tools/go/core/internal/entityhistory`, #8206), held to Python's bytes by
  `tests/fixtures/entity-history-vectors.json`, which `tests/api/test_entity_history_vectors.py`
  writes with `UPDATE_ENTITY_HISTORY_VECTORS=1` and `.github/scripts/select-go.sh` names; the
  file also lists `entities/registry.py` `KINDS`, which Go's entity kinds must equal, so a new
  kind needs the vectors rewritten and Go's `inventory/store` `entityKinds` changed. The migration `20261122T0426Z_entities.sql` keeps
  `order_attachments` as a view, with a trigger that fills `entity_id`, for the previous
  build's replicas during the roll; `20261123T0651Z_drop_order_attachments_view.sql` drops them (#6960).
- `backend/scadbuddy/orders/` — orders phase 1 (#4249, epic #4248, spec
  `2026-10-18-orders-design.md`, plan `2026-10-19-orders-phase-1-customers-and-orders.md`):
  customers, orders and line items as ScadBuddy's own records. A library-file item has no
  design revisions (409 "it has no design revisions"): to change one after acceptance, add
  a new item (`POST …/{order_id}/items/after-acceptance`, the agent's
  `order_item_add_after_acceptance`) and cancel the old one. An item made with
  `archive_id` is a library-file item from a copy of the archive's file
  (`origin_archive_ids`); its archive quote needs the archive `completed`. `component.py` `ORDERS`
  (`OrdersComponent`: `store` over the shared `scadbuddy-rows` pool (`rows/component.py`),
  opened on first use, `lifecycle` over the core's bus; `OrdersDep`), `models.py` (the wire and row shapes; money is integer minor
  units, `*_minor`), `store.py` (`OrderStore`, plain CRUD per table; `transaction()` and
  `lock_order`; a customer's contacts and addresses replaced whole but kept by id, so an open
  order's address pointer survives an edit), `numbers.py` (`ORD-<yyyy>-<n>` from the
  `order_numbers` counter row under `FOR UPDATE` in the insert's transaction: gapless, never a
  sequence), `reference.py` (`resolve_reference`: the slug exists, the commit is expanded to
  its full id and must have touched the slug's directory, the inputs normalise against that
  commit's schema; an output's commit, libraries and colours when made from one; a deleted
  template is `TemplateDeletedError`), `lifecycle.py` (`Lifecycle`: every transition opens a
  transaction, takes the order's row lock, checks, writes, derives the status past `accepted`
  with the pure `derive` (`in_production` from an attempt, `ready`, `shipped` once shipments
  cover every fulfilled item), writes the audit row (`order_events`, one per status change)
  and publishes after commit; a refusal is `LifecycleError(slug, items, shipments)`, which
  `api/orders.py` maps to a 409 problem `https://scadbuddy.dev/problems/orders/<slug>`; on
  hold every transition that advances the order is `order_on_hold`, never release, a cancel,
  a payment or a plain edit), `actor.py` (`created_by` and an audit row's `by` from the
  author header, never a body). The bus events are `OrderChanged` (`order.changed`) and
  `OrderItemChanged` (`order_item.changed`), ids and the new status only, on the realtime
  topics `orders` and `order:<id>`; a frame for a cart the draft sweep deleted also
  carries `deleted: true` (and `cart`, a flag flow triggers read, marks a storefront cart). Every item's `inputs` join `referenced_asset_ids`, and
  `main.sweep_assets` skips the pass when they cannot be read. Routes `api/customers.py`,
  `api/orders.py` (plain reads and writes; the slice quote is phase 2). Agent tools
  `agent/src/tools/orders.ts` (`read` lists and gets, `write` records the shop keeps,
  `outward` what commits it to the customer: accept, a quote's acceptance, fulfil, ship,
  close, cancel, a deposit, shipping without full payment). Frontend: `pages/OrdersPage.tsx`, `OrderPage.tsx`, `CustomersPage.tsx`,
  `CustomerPage.tsx` over `components/records/` (`DataTable`, `RecordDrawer`, extracted from
  the Activity components, which wrap them), `components/search/` (`ListSearch`, the query box,
  #9487) and `components/orders/`; the
  Customize page's "Add to order…" and an output's "Order this" (`AddToOrderDialog`); mocks
  `src/mocks/features/orders/`; `lib/ordersQuery.ts` keeps the list's filters in the URL.
  Phase 4, flows (#4252): `builtin_flow.py` is the built-in `order-fulfilment` flow (its
  script, inputs `notify`, `send` and `settle_hours`), registered by
  `ensure_builtin_flow` at the component's start when the name never had a version
  (`FlowDefinitions.register_new`, `FlowExistsError`), and as a new version when the newest
  is still an unedited built-in one with another script (#4673, `_upgraded`:
  `FlowDefinitions.upgrade_builtin`, which writes only while the newest is the one it
  read, `expect_head`, and never over a delete), so a person's edit or delete stands.
  A trigger pins its version, so `move_triggers` then moves each trigger of an older
  built-in version to the newest (`TriggerStore.move_builtin`, under the row lock, its
  approved grant kept) only when the grant is in force and admits, by function and tool,
  every call the new script makes that its version did not (`script_calls`; `agent(`
  never); any other trigger gets `NEWER_NOTICE` in `flow_triggers.notice`, which an edit of
  its version clears, and only while it still runs the version read; it runs again after a
  person approves a built-in trigger's grant (`flows/builtin.py` `move_after_approval`);
  `SCADBUDDY_ORDERS_BUILTIN_FLOW` (a bootstrap field, on by default, off in the tests'
  settings) switches it. It prints each approved or failed item through `queue_print`
  with an `order_item_id` source; a refusal (`order_on_hold`, `requote_needed`, any
  other) or print choices it cannot read (no output, or one gone) asks a person to fix it and answer `print`, and an unanswered or skipped item
  is passed over, never the run's end. It never re-quotes: on an accepted order a new
  quote opens only after a person's revision after acceptance. A print run ends once
  its plates are queued, so it then reads `order_get` (`sleep` between reads, from
  `POLL_S` doubling to `POLL_MAX_S`, so a run's history stays bounded: it has no
  continue-as-new) until no printed item is `queued` or `printing`, for at most the
  input `settle_hours` (default 48; past it the run ends with a summary and no check);
  an item a failed print left `queued` anyway counts as printed. Only then does it ask
  the agent to record the attempts under a grant kept to the order, and with `notify`,
  once the re-read order is `ready`, call `order_notify_customer` (`read`: it composes the text and sends nothing),
  and with `send` too (#5660) and the answer's `send_ready`, `order_notify_customer_send` (`outward`,
  so the trigger's grant must name it); the result's `send` says `sent`, `skipped`, `refused` (the agent's refusal only),
  `unknown` (a failure that may have sent it) or `not_sent`, and none ends the run. `ensure_builtin_flow` runs as a task beside the
  component's start; it reads the versions first (a name with any registers nothing,
  unless the newest is an unedited older built-in), then runs `check_script` and registers nothing that fails it, and the version's commit names the built-in
  (`ScadBuddy-Flow-Builtin`), so the versions list and reconcile read its author as the
  build (`flows/reconcile.py` `created_by`).
  Phase 2, pricing (#4250, plan `2026-10-22-orders-phase-2-pricing.md`): the price book is
  `filaments` rows (`pricebook.py` `PriceBookReader`, the store's `*_filament` methods) and
  the stored settings `pricing_*` and `rough_estimate_factor` (`live`), behind `GET`/`PUT
  /orders/price-book` and `…/price-book/filaments` (an archived filament comes back, its id
  kept, through `…/{id}/unarchive`, 409 `filament_exists` when its identity was taken since,
  #4977); `currency.py` is the one table of
  minor-unit exponents (ISO 4217), published as `minor_exponent` on every order and on the
  book (the browser's `lib/money.ts` takes it as an argument and never asks `Intl` for the
  digits), and `orders_currency` refuses a code with no minor unit. `pricing.py` is the
  arithmetic on `Decimal` (one rounding per line, `to_major`'s difference a `rounding`
  line). A slice quote is the `order_item_quote` kind of `operations.py` on the `library`
  queue (`POST /orders/{id}/items/{item}/quote`, subject `order_item:<id>`, 30-minute
  `QUOTE_TIMEOUT`), its steps `quote.py`: the check writes nothing; the run writes the
  body's filaments onto the item (`update_item`'s `filaments`, a repin only when a slot
  changes), renders and saves an output through `output_create`'s run when the item has
  none matching (`ensure_output` over `rendering.py` `outputs_for_reference`, its first output, #5701 PR 5; #6324: a
  `Reference` to its output, no item needed; given one, `AttachTo` sets it on the item with
  no new revision and no quote dropped), slices every plate through `bambuddy/preview.py` `start_preview_plates`
  (the dialog's background slice, either slicer), keeps each plate's sliced file as the
  directory blob `quote-<sha256>` held by `blob_refs (order_item_quote, <quote id>)`
  before the quote's row exists, reads each plate with `read_sliced` and prices it (these
  steps are `quote.py` `slice_and_price`, the one slice and price, which a storefront price
  runs too, #6153), then records it (`Lifecycle.record_slice_quote`). The quote records its print setup (#4673, order operations spec §5): `choices`
  (`quote.py` `print_setup`: printer, path, `PrintChoices`, the `prime_tower`, `supports`,
  `print_sequence` and `process_overrides` (#2998) the body takes in `PrintRunRequest`'s shapes, which `operations.py`
  `preview_request` slices with) and `filament_plan`, null on a manual or archive quote and on a `storefront` quote (#9086: its slice names no spools; it records `choices` and `part_settings`).
  Its `accepted_fixes` (#9492) are laid over that slice's request by `PreviewSlicer._fixed`
  and over the item print's run by `accept_run`'s `amend`, both through
  `api/accepted_fixes.py` `Fixes.of`, as a single print's run applies them; a quote recorded
  before them reads as none (`_compared`).
  An item's print (`ItemPrintRequest`, `{}` included) takes every part of that setup and
  the spools it omits from the quote's (`printing.py` `QUOTED_SETUP`, `quoted_setup`;
  `operations.py` `filled`); one sent that differs is `requote_needed` with `reason`
  `setup_differs` and `differs` (`setup_differences`: not `path`, a printer name left
  null, or the spools; the dialog adds its hint only then), a quote's `native` path taken
  on a printer no longer on the LAN is `requote_needed` naming that
  (`quoted_path_refusal`), and a quote
  with no setup needs `choices` and `filament_plan` sent (422 `print_setup_missing`); a `storefront` quote records its setup and no spools, so its print needs `filament_plan` sent (#9086). The
  quote route's body (`ItemSliceQuoteRequest`) also takes `inputs` and `commit`: a design
  that differs from the item's is made a revision first (`api/orders.py` `_slice_revision`,
  through `Lifecycle.add_revision`, after acceptance for an accepted item on a
  `TAKES_ITEMS` order) in `run_operation`'s `before_start`, after the quote's check of
  the body alone (`quote_check` `body_only`: the filaments named, never the new design's
  slots, which the run judges after the render with the support slots, so a 422 writes
  nothing); the render's slots
  take the item's earlier filaments (`carried_filaments`, unkeyed), and a slot the new
  design adds that neither the item nor the body covers is refused after the revision is
  written; the quote is of it (`revision_id` in the operation's request;
  409 `revision_superseded` once another is current, the record's locked check
  included; a cart is refused `order_not_submitted` first). The page (#4673 PR 4): the
  row's "Quote from a slice…" and the drawer's print setups (`QuoteEditor`, `printSetups.ts`,
  `DesignInputs.tsx` for the inputs), each plate's image from the quote's sliced file
  (`GET …/quotes/{quote}/plates/{plate}/thumbnail`, `quote.py` `plate_image`). The lifecycle drops the quote holders §3.4 releases
  after each commit, and `housekeeping_reap_quote_holds` (both Schedules, behind its patch)
  drops any holder older than `QUOTE_TIMEOUT` that no standing quote names. `GET
  /orders/estimate` is the rough estimate from every plate's part volumes, never a record.
  The agent's `order_item_quote` takes `manual` or `slice`, beside `price_book_get`,
  `price_book_set` and `order_estimate`. Frontend: the Settings page's Orders section
  (`components/orders/FilamentsEditor.tsx`), `PrintPicker`'s `quote` mode with
  `SlotPricing` in each slot's panel and `QuoteSupport` (both
  `components/orders/QuoteFilaments.tsx`; "Quote from a slice…" in `QuoteEditor`), and the estimate in
  `AddToOrderDialog`; mocks `src/mocks/features/orders/priceBook.ts`.
  An item's render (#6324, order operations spec §5 "#6324, as built"): the
  `order_item_render` kind of `operations.py` on the `library` queue (`POST
  /orders/{id}/items/{item}/render`, subject `order_item:<id>`, check `render_check`, the
  quote's refusals; the output saved under `render_output_id`, one per operation), which
  renders the item's reference and sets the output on it, and saves every later output of a
  pipeline's render under `later_output_id` (`kit_output_id`, or the storefront's ids for a
  line that holds the storefront's output, #8481; #5701 PR 5, `outputs_for_reference`). A
  storefront line takes the output its slice saved (`storefront_output`) at add or submit,
  and its render takes it too, with no render job. "Quote from a slice…" on an item with a design
  and no output starts it, then opens the print dialog on the new output (`useSliceQuotes`
  `render`, the run's `stage` `rendering`); the agent's `order_item_quote` needs none.
  Attachments (#4251, spec §6.2 "As built"): any file on an order, a line item or a print attempt,
  rows of `entity_attachments` with an `order_id` and the `entity_id` of their subject (#6950; the table was `order_attachments`) (subject `order:<id>` / `order_item:<id>` / `order_item_fulfilment:<id>`, an attempt's file listed
  under its item through `attempt_item_id`; `POST …/fulfilments/{f}/attachments`; typed by its bytes in
  `orders/attachments.py` `sniff`; only `orders/models.py` `INLINE` types are served as
  themselves, the rest as downloads; the spec carries the type sets, which
  `attachmentMedia.test.ts` checks the browser's copy against), uploaded through the claim store and the `order_attachment_add` kind (the
  blob `attachment-<sha256>`, its `blob_refs` row written in the attachment's own
  transaction), routes `api/order_attachments.py`; an item's `delivered_attachment_id`
  (`PUT …/items/{item}/delivered`) is its picture. Frontend `components/orders/OrderAttachments.tsx`,
  `ItemPicture.tsx`; mocks `src/mocks/features/orders/attachments.ts`.
  Attempt media (#7233, #7234, #7236; spec `2026-11-05-attempt-media-auto-import-design.md`,
  orders spec §8.2): an attempt's archives' latest `finish_` photo and timelapse are imported
  as its attachments with no click. `workflows/attempt_media.py` `AttemptMedia` (one run per
  attempt, id `attempt-media:<fulfilment id>`, `library` queue, AUTO_UPGRADE through
  `VersionedAttemptMedia`), started by `orders/attempt_media.py` `start_media`
  (`USE_EXISTING`, `ALLOW_DUPLICATE`; a failed start is logged, never raised). Its step,
  activity `attempt_media_step`, is `orders/archives.py` `mirror_attempt`: `mirror_archives`,
  then `mirror_media` (each medium its own try, written by the attempt's `created_by`, as
  there is no system actor, Ruling 12), then `media_checked_at` stamped. The triggers: a
  hand attempt with `archive_id` (`api/orders.py` `_with_archive_facts`, after the facts, and
  only while a Bambuddy is linked) and a heard `print.outcome` (`mirror_run`, also when its
  archive read failed) start it with retries (steps now, at +2 min and at +15 min, ending
  once nothing is missing). A start with retries is a signal-with-start of `with_retries`
  (`RETRIES_SIGNAL`), so a one-step run it joins steps again at +2 and +15 min from the
  signal. `GET …/fulfilments/{f}/archives` starts one step when an archive offers a medium
  the attempt lacks; and the housekeeping sweep `housekeeping_import_attempt_media` (#7234,
  `ATTEMPT_MEDIA_SWEEP` in `SWEEPS` and `PRUNE_SWEEPS`, behind `ATTEMPT_MEDIA_PATCH`;
  `sweep_media` over `OrderStore.attempts_missing_media`) starts one step for each attempt of
  the last 14 days that still lacks a medium and was not checked in the last hour, at most
  `SWEEP_BATCH` (40) a pass, least lately checked first, so a pass of slow starts
  (`START_TIMEOUT` each) fits `ATTEMPT_MEDIA_TIMEOUT` (#7453); the partial index
  `order_item_fulfilments_media_sweep` serves its read, whose WHERE repeats the index's
  predicate. Each step rewrites the attempt's rows of `order_attempt_media_not_offered`
  (`record_media_not_offered`, from `_not_offered`): the media an archive past `FRESH` does
  not offer, which the sweep leaves out and nothing else reads (#7453). Each pass adds the
  starts it asked for to the counter `scadbuddy_attempt_media_sweep_starts` (#7491;
  `main._import_attempt_media_logged`). A step's
  `missing` (`_missing`) is true when no archive was read, or an archive lacks a medium
  that is neither present nor refused, and the archive offers it or may still offer it (its
  `completed_at` is null or under an hour old, `FRESH`). Refusals: a medium the import refused as larger than the
  upload limit is a row of `order_attempt_media_refusals` (`fulfilment_id`, `archive_id`,
  `archive_media`, `limit_bytes`, `refused_at`; `record_media_refusal`). While
  `media_upload_max_bytes` is at most `limit_bytes`, the steps, the read and the sweep skip
  it and it is not missing (`media_refused`; `attempt_archives` and `sweep_media` take a
  required keyword `limit`); a higher limit tries it again. The copy route ignores the table.
  Provenance: every copy,
  imported or by the copy route, writes `entity_attachments.archive_id` and `archive_media`
  (`finished_photo` or `timelapse`), and its audit line carries `source: archive`; a medium
  is present when the attempt or its item has a row with that pair, whatever its name
  (`archive_media_present`), so nothing is downloaded to find that out. A partial unique
  index on `(subject, archive_id, archive_media, filename)` makes a race one row: the loser
  writes nothing and `copy_in` answers the winner's row. The read answers
  `finished_attachment_id` and `timelapse_attachment_id` per archive, what is attached now,
  and `finished_too_large` and `timelapse_too_large`, a refusal at the current limit; the
  order page then says to attach that medium by hand and offers no copy.
  Trap: `GET …/fulfilments/{f}/archives` is not a pure read. It copies the archives' facts
  and can start an import that downloads a timelapse of up to `media_upload_max_bytes`. Only
  a timelapse Bambuddy's archive already has is imported; ScadBuddy never asks Bambuddy to
  scan the printer for one. `POST …/archives/{archive_id}/copy` stays, for a chosen `name`
  and as the fallback; `what` is `finished_photo` or `timelapse` (#7232).
  Undo (spec §3.5 "Undo"): `Lifecycle.reopen_order` (a closed order back to what
  `derive` gives its rows; a cancelled one back to the status its cancel's audit row
  recorded, with the items it took) and `reopen_item` (a cancelled item back to what its
  quotes and attempts give it), each taking its quotes' sliced-file holds again (`_hold`);
  `POST /customers/{id}/unarchive`. Agent `order_reopen` (outward, as a cancel),
  `customer_upsert`'s `unarchive` and `price_book_set`'s filament `unarchive`. `Lifecycle.unfulfil_item` (#4952, `POST
  …/items/{item}/unfulfil`, agent `order_item_unfulfil`, outward) clears the latest
  accepted attempt's `accepted_at` (the row stays) and sets the item to what its latest
  attempt gives; refused for an item on a shipment (`order_item_shipped`) and on hold.
  The browser's row menu and drawer (`components/orders/Unfulfil.tsx`) confirm first.
  The stored setting `orders_allow_unfulfil` (#4953, live, default on) turns it off:
  the route passes it as `allowed` and the lifecycle answers `unfulfil_disabled`.
  `OrderTotals` counts an item with no accepted quote at its newest quote's unit price
  times its quantity (`orders/totals.py` `item_price`, the browser's `components/orders/price.ts`),
  with `pending_minor` and `unpriced_items`; accepting still needs every quote accepted.
  With the order and its payment requests (`order_totals(..., order=, requests=)`, as `GET
  /orders/{id}` reads them) it also gives `deposit_due_minor` (the deposit less what is
  paid, 0 with none or a waived one) and `shipping_held` (`balance_unpaid`'s rule,
  `totals.balance_due` over `has_standing_balance`); `totals_of`, the lifecycle's read,
  leaves them at 0 and False.
  Deposits, the balance, auto tax and shipping options (#5281, storefront spec §8-§9,
  plan `2026-11-07-storefront-phase-2-payments-deposits.md`, migration
  `…_order_deposits_tax.sql`): `orders.deposit_minor`, `.deposit_waived_reason` and
  `.balance_waived_reason`; `order_charges.auto` (the one tax row ScadBuddy computes,
  `Lifecycle._retax`) and `.shipping_option_id`. `set_deposit` and `apply_deposit_policy`
  (`PUT /orders/{id}/deposit`, `POST …/deposit/policy`, gap 7; a policy rule skipped
  for the order's currency is named as `skipped` on the `deposit.set` row, and only such
  rules is 409 `deposit_policy_currency`) work while `draft` or
  `quoted`: they cancel the open and failed `deposit` requests and open one for the
  deposit less what is paid on the default provider (gap 4); a pending one refuses them
  (`payment_in_flight`). Until the deposit is paid (gap 3) or waived (`POST
  …/deposit/waive`, a reason of 1 to 500 characters), a revision is not sent and a test
  print is not claimed (`deposit_unpaid`). `accept_order` leaves an order that asked for
  money (a deposit, or a request not cancelled) with one open `balance` request for the
  rest, cancelling its other open or failed requests (gap 1), and is refused
  `payment_in_flight` while one is pending. While a `balance` request stands, the balance
  is above zero and no one waived it (`POST …/balance/waive`, once accepted, else
  `order_not_accepted`), a shipment, or a shipment edit that raises a quantity, is
  `balance_unpaid` (gap 2). The routes that cancel requests (accept, a deposit set or
  applied, an order's cancel, gap 5) run through `Payments.run_closing`, which closes each
  cancelled request's provider page after the commit and never a kept one's; accept and
  the two deposit calls then call `link_pending` to link the new request (an order's
  cancel opens none and does not). A storefront cart refuses (`order_not_submitted`) a
  deposit set or applied, both waivers and accept, and refuses its shipping option and its
  charges (`PATCH` with `charges`) to anyone but the visitor (`check_visitors_cart`): the
  back office never acts on a visitor's cart. The `housekeeping_sweep_storefront_drafts`
  sweep (both Schedules, behind its patch) deletes a cart idle past
  `storefront_draft_ttl_days` (`Lifecycle.sweep_drafts`: neither the order nor its visitor
  seen since; one transaction per cart, `FOR UPDATE SKIP LOCKED`, checked again under the
  order's and the visitor's locks (`claim_idle_draft`) before its attachments go through
  `delete_attachment`, then the order), then the visitors idle as long with no order and
  the `storefront_renders` rows past a day (`VisitorStore.sweep`), 200 of each a run, then
  the backstop of a customer's staged files (#6133, `staged_files.sweep_staged`). A cancelled order reopened past `quoted`
  that had asked for money gets its balance request again (`_open_balance(reopened=True)`),
  and an accepted order whose deposit paid the whole total opens one once its balance is
  above zero (`_regate_balance`, from `_retax`; never after the shop cancelled the balance
  request, and it cancels nothing). Every route whose lifecycle call reaches `_retax`
  links such a request after the commit, and only the requests that call opened, so an
  older one whose link failed waits for `POST …/link` (`Payments.run_linking` under
  `api/orders.py` `_run_linked` and the shipping-option route; `request_ids` and
  `link_opened` around the archive quote): adding items, an
  item's edit, delete, cancel and reopen, a revision and its answer, a manual or archive
  quote and its acceptance, a duplicate, the charges, and the order's reopen. The slice
  quote's run (an operation) does not: a request it opens is linked by the next linked
  call or `POST …/payment-requests/{id}/link`. A request's cancel takes an optional
  `reason` (1 to 500 characters), kept on its `payment_request.cancelled` audit row:
  cancelling the balance request lifts `balance_unpaid`, so the reason says why. The tax
  row is `orders_tax_percent` of the items plus, with `orders_tax_shipping`, the shipping
  charges, rounded half up; a typed `tax` charge removes it (gap 6). A charges replace
  (`PATCH` and `…/charges/after-acceptance`) writes the typed charges only: the auto row
  sent back as read (marked by `auto` or its `id`, whatever the amount) is dropped and
  the auto row is kept and recomputed (`Lifecycle._typed`); any other `tax` charge,
  whatever its label, is typed, and a charge's `shipping_option_id` is kept when
  sent. A charges replace also keeps the `purchase` and `handling` rows and drops a body's
  (#6133, `store.py` `LIFECYCLE_CHARGES`; the browser's `ChargesEditor` shows them
  read-only and never sends them, and the mock's `typedCharges` drops them). `OrdersComponent.rules` reads only its seven
  settings (`SettingsStore.read`, one
  query, no secret unsealed), and `_retax` writes nothing at 0 percent with no auto row.
  `PUT …/shipping-option` (`set_shipping_option`, `{option_id}`, null
  for none) writes the order's one `shipping` charge from Settings › Shop › Orders'
  `storefront_shipping_options` while `draft` or `quoted`: an unknown id is 422 on
  `option_id`, an option that ships needs the shipping address
  (`shipping_address_required`), a pickup does not (gap 15), and `PATCH` does not clear
  the address while such an option stays (`_no_option_ships`, the same slug). An order
  not in the shop's currency (`orders_currency`) takes no option: 409
  `shipping_currency_mismatch` (`_shipping_in_currency`; null still removes). A storefront
  cart holds no amount, so its submit takes the shop's currency first
  (`OrderStore.claim_draft`), and its draft view shows that currency and its options. A payment
  that reaches the deposit pays the open and failed `deposit` requests (#4959: a failed
  page can be approved again), a provider's as a manual one
  (`_close_deposit`), and their pages are closed after the commit. Routes in
  `api/order_payments.py`; agent `order_deposit_set` and `order_balance_waive` (outward),
  `order_deposit_waive` and `order_shipping_option_set` (write).
  The storefront's mail (#5283, spec 2026-11-02 §5.7, migration
  `20261109T0751Z_storefront_mail.sql`): `orders/storefront/mail.py`, `mail_templates.py`
  (plain text), `links.py` (an order's links: `create_order_link` keeps the token's sha256
  and the token sealed under the KEK, AAD `storefront_order_links:<id>`;
  `revoke_order_links` drops the sealed token) and `addresses.py` (`check_address`: exactly
  one addr-spec, else `EmailInvalidError`, slug `email_invalid`). A change writes a
  `storefront_mail` row in its own transaction (`queue_mail`), so a rollback leaves none;
  `orders/store.py` `MAIL_QUEUED` stays set until `Lifecycle._told` kicks
  `StorefrontMail.send_queued` on the API's loop (a top-level rollback clears it). A pass
  (one at a time per process; one asked for meanwhile runs after it, also when asked for
  at the release; a call and the passes it takes on stop claiming `PASS_BUDGET` after the
  call started) leases one row at a time (`lease_until`, `FOR UPDATE SKIP LOCKED`,
  committed), sends with no connection held, and stamps the result. A server or setup
  failure (anything the SMTP session raises that is not the recipient's: connect, TLS and
  a certificate error, login and a non-ASCII password, sender, timeout; or a password
  bound to another connection) charges no row: the process backs off (1 min, doubling to
  1 h; the backoff is per process, which fits the one API replica: several replicas
  would each back off on their own, while the shared `storefront_mail_server` row stays
  the shop's view of the last error) and keeps the error in `storefront_mail_server` (`GET /storefront/mail`). One the
  server answered to the row's own mail counts on the row (`server_failures`): at 3 in a
  row it charges the row an attempt, so one crafted row cannot hold the queue's head. A
  recipient refusal (`SMTPRecipientsRefused`, or a 5xx `SMTPDataError` about the
  recipient or the message, by `_recipients_fault`'s rule: a reply naming the row's
  `to_address` as a whole address is the row's; one naming the sender as a whole
  address, or with a setup word outside the recipient's address, is the server's)
  charges the row (`next_attempt_at` 1, 2, 4 ... min, at most
  1 h; given up after 8); a message that cannot be built (a template or header error, a
  revoked link, `link_revoked`) fails it at once. Every order mail names its link (`link_id`, never the token) and
  carries `{storefront_public_url}/o#{token}`. The
  `housekeeping_send_storefront_mail` sweep (both Schedules, behind its patch) sends what
  is left. `send_revision` (`revision_ready`), a recorded quote or an unaccepted custom
  price (`price_ready`), `open_payment_request` (`payment_requested`) and `add_shipment`
  (`shipped`) queue only when `storefront_mail_covers` (a live link and a ready
  mail config: `storefront_mail_host` and `storefront_mail_sender`), to the link's `sent_to`. The SMTP settings are env-seeded
  `storefront_mail_*` (Settings › Shop › Customer mail), a person's to change
  (`api/settings.py` `MAIL_CONNECTION`, 403 `person_only`). One setting picks the TLS,
  `storefront_mail_tls`: `starttls` (the server must offer it; without it, a server
  failure, never plain), `implicit` (`SMTP_SSL`) or `none` (plain, only with no user:
  `SettingsStore.save` refuses a user with it, 422, on the merged result, and the sender
  refuses it as a server failure). The password is sealed in `storefront_mail_secret`,
  bound to the host, port, user and TLS mode it was saved for (columns and AAD);
  `PUT`/`DELETE /storefront/mail/password` are a person's only. A `sign_in_code` row's
  context carries `code` and `link` (`{storefront_public_url}/account/sign-in#code=<code>`,
  built by the caller), both required by the template. One not sent within `CODE_TTL`
  (10 min) of `created_at` is given up as `expired` with both cleared, at the start of
  every pass (the sweep's too), and the claim never takes one.
  The customer link (#5283, spec §5.2 "Order link"): `mail.py` `issue_link` is the one way
  to a new link (revoke the live ones, `create_order_link`, queue `order_link`), for
  `Lifecycle.submit_order` and the back office's `POST /orders/{id}/customer-link`
  (`send_customer_link`: `to`, or the customer's first email contact that is one address,
  primary first, a malformed one skipped; 422
  `no_customer` (an order with no customer: every customer write runs as it), `no_email`,
  `email_invalid`, 409 `kek_missing`; audit `order.customer_link_sent`). A live link is
  replaced only when the body says `replace: true`: without it the route answers 409
  `link_live` and changes nothing, so a stale page cannot revoke a live link.
  `DELETE` revokes (`order.customer_link_revoked`, only when one was live); `GET` and
  both writes answer `links.py` `LinkState`, never the token or its hash. Both writes run
  under the order's lock; the GET takes none. Agent `order_customer_link_get` (read),
  `order_customer_link_send` (outward), `order_customer_link_revoke` (write).
  `GET /orders/{id}/mail` (`Lifecycle.order_mail`, `mail.py` `order_mail`, no lock) lists the
  order's outbox rows, newest first, as `OrderMail`: never the body, context, link or token, and no
  sign-in code. Agent `order_mail_list` (read).
  The customer's order page (#5283, spec §5.6): `orders/storefront/order_page.py`, CRUD
  area `order` (`POST …/storefront/order/view`, `…/revisions/{id}/answer`,
  `…/quotes/{id}/accept`, `…/cancel`), the edge's `/api/store/v1/order/*`, the page `/o#<token>`.
  The reader travels in the body only. `resolve` takes a `ByLink` (the token: the live link
  by its sha256, `links.link_by_token`) or a `ByAccount` (`/o?order=<id>`: the signed-in
  account must own the submitted order, `accounts.account_owns_order`), and any reader that
  reads nothing is a 404 with no body on both sides. The first view stamps `opened_at` (`mark_opened`). The
  view (`CustomerOrderView`) is allowlisted: every field is in `storefront/wire.py`
  `ORDER_VIEW_FIELDS`, which the edge filters by (`routes.py` `_shown`) and
  `test_order_page.py` pins. `payment_instructions` is the shop's `storefront_payment_instructions`
  text (plain text), set only while an open payment request has no provider; `_read` reads that one
  setting then, in the CRUD process (the edge only forwards it). A revision's pictures (its `render` and `test_print` files and
  the customer's `reference` files, never another role) are copied once from the packed
  blob to `customer-file-<sha256>` on S3, held by every attachment that shows them, and
  presigned; one that cannot be shown (a failed copy, past `MAX_PICTURE_COPY_BYTES`, a store
  that is not S3) is listed with no URL, never a 500. Its caption is the shop's caption or
  "Design N, picture K", never the file name. Each revision lists its colour slots with
  the price book's names. Writes take an `Idempotency-Key` and run as `customer_actor`
  (session `link:<link id>`, or `account:<account id>` for a signed-in reader) inside the ledger's transaction (`Lifecycle` `InTransaction`,
  told by `Lifecycle.tell` after commit; the pre-lock checks and `ensure_revision` run on
  that connection too). The customer's cancel is refused 409 `order_approved` once anything
  is approved (`Lifecycle.approved_anything`) and 409 `order_paid` once a payment is
  recorded, a deposit included (`payments.store.has_payment`).
  An item added after acceptance (#5349, spec §3.5 "As built"): `POST
  …/items/after-acceptance` (`Lifecycle.add_item`/`add_request_item`/`add_custom_item`
  with `after_acceptance`, checked by `_takes_item`) on an `accepted`, `in_production` or
  `ready` order not on hold (`TAKES_ITEMS`); refused `order_not_accepted` before that,
  `item_locked` once shipped. The item starts unpriced (a custom one `quoted`, `accept:
  true` 422), its audit row is `item.added_after_acceptance`, and `derive` sets the status
  (`ready` goes back to `in_production`). Past `quoted` the lock is per item (`item_open`,
  `_open_for_item`, `quote.py` `quote_check`): an item with no accepted quote takes
  revisions, edits, quotes and an accept; an accepted one stays pinned (until #5350's
  revision after acceptance, below). A cancelled
  unpriced item reopens (alone, or with its cancelled order) as `draft` or `quoted` on
  such an order too; only a `shipped` one refuses it (`item_not_priced`). The two state
  sets are in `orders/models.py` and the spec (`Order.status`'s `x-open-for-edits`,
  `x-takes-items`), which `afterAcceptance.test.ts` checks the browser's copy against. Agent
  `order_item_add_after_acceptance` (outward; `order_item_add` stays write); frontend
  `components/orders/afterAcceptance.ts` (the rules, the confirm text) in `AddItemDialog`,
  `AddToOrderDialog`, the order page and its custom item row (#5541); the item drawer
  accepts a custom item's quoted price (`QuoteEditor` `acceptPending`).
  The charges changed after acceptance (#5351, spec §3.5 "As built"): `PUT
  …/charges/after-acceptance` (`Lifecycle.replace_charges_after_acceptance`, body
  `{charges}`) on a `TAKES_ITEMS` order not on hold; refused `order_not_accepted` before
  that, `order_not_editable` once shipped. Its audit row
  `charges.replaced_after_acceptance` holds the charges before and after. `PATCH` with
  charges past `quoted` names the route. Agent `order_charges_update_after_acceptance`
  (outward); frontend `ChargesEditor` with `addMode` and `chargesWarning`. A no-charge
  item is #5349's custom item at price 0; job cost shows its cost as a `loss`.
  An accepted item's new design (#5350, spec §3.5 "As built"): `POST
  …/items/{item}/revisions/after-acceptance` (`Lifecycle.add_revision` with
  `after_acceptance`, checked by `_revisable_after_acceptance`), the plain revision body,
  for an item with an accepted quote on a `TAKES_ITEMS` order not on hold; refused
  `order_not_accepted`, `item_locked`, `item_not_open`, `item_not_priced`, `item_custom`,
  `print_in_flight` and, once an attempt is accepted, `item_partly_fulfilled` (#5592). `_revise` keeps the accepted quote (the old price stands in the
  totals), sets `order_items.revised_after_acceptance`, puts a `REQUOTED` item back to
  `draft` (no print or fulfilment at the old quote) and writes
  `revision.added_after_acceptance` (with `accepted_quote_id`). While the mark stands the
  lock is `requote_open` (`_open_for_requote`, and `quote_check`): quotes, a quote's
  acceptance, a customer's answer and more revisions, never the quantity. `_accept_quote`
  clears the mark; `_reopened_status` gives such an item `quoted` or `draft`.
  `accept_fulfilment` refuses an attempt made before the accepted quote's revision
  (`fulfilment_stale`, `_before_priced_design`, #5582); the rule is `stale_attempt`,
  which `GET /orders/{id}` also gives each attempt as `stale` (`ItemAttempt`, #5592;
  the drawer's "Old design", `FulfilmentForm`). Agent
  `order_item_revision_add_after_acceptance` (outward; `order_item_revision_add` stays
  write); frontend `afterAcceptance.ts` `reviseMode`, `priceOpen`, `reviseWarning` in
  `RevisionsPanel` and `AddItemDialog` (`revise` with `mode`).
  Job cost phase 1 (#5326, spec `2026-11-05-job-cost-design.md`, plan
  `2026-11-05-job-cost-phase-1.md`): `order_time_entries` and `order_cost_entries`, written
  only through `Lifecycle.add_time_entry`/`remove_time_entry`/`add_cost_entry`/`remove_cost_entry`
  in every order status, ended and on hold included, except that adding one to a storefront cart not yet submitted is 409 `order_not_submitted` (`time.added`, `cost.removed`, … on the
  audit line); a time entry copies `pricing_labour_rate_per_hour` (null outside the shop's
  currency), and an entry's `source` (a timer's `timer:<item or order>:<started_at>`, a form's
  `manual:<uuid>`, a writer's id) makes a retry write once (200 with the first entry; a time
  entry's is unique per order whatever its kind, a cost entry's per order and kind). An item with entries is never deleted, only
  cancelled (`delete_item`, `item_has_entries`), and a cancelled order is charged nothing, its
  charges included (§5). `orders/costs.py`
  `order_costs(..., CostRates)` computes on read each attempt's filament and machine cost
  (`estimated`/`unknown` when a figure is not measured), each item's labour (entries, else
  a default), other costs, `revenue_minor`, margin and `margin_state`, and the order's sums
  with its shipments' cost and every charge but tax. Settings `pricing_labour_rate_per_hour`,
  `pricing_usd_rate`, `orders_thin_margin_percent` (live). Routes `POST`/`DELETE
  /orders/{id}/time-entries` and `…/cost-entries`; agent `order_time_add`, `order_cost_add`
  (write); the order page's `components/orders/OrderCosts.tsx` and `CostEntryForms.tsx`.
  Every attempt counts, test prints (#5280) too (`OrderStore.cost_rows`, every purpose).
  Job cost phase 5 (#5330): the assistant's spend arrives from the agent service on its own
  CRUD route, `POST /api/v1/internal/crud/agent/orders/{id}/assistant-cost` (`api/crud_agent.py`,
  class `crud.agent`, area `order-costs`; only the `agent` credential), a session's USD
  figure that `Lifecycle.add_assistant_cost` converts at `pricing_usd_rate` (`UsdRate`: 1
  for a USD order, the rate for the shop's currency, else 409 `currency_unconvertible`; a
  visitor's unsubmitted cart is 409 `order_not_submitted`; an item gone or not the order's
  puts the entry on the order) into
  one `assistant` entry, source `ai_session:<id>`, its note keeping the USD figure; a
  repeat returns the first entry, and a first report under one minor unit writes nothing
  (`entry: null`, which the agent keeps to report with more spend). The backend reads no `ai_*` table for it.
  Job cost phase 2 (#5327): `GET /orders` rows (`OrderRow`) carry `margin_minor`,
  `margin_percent`, `margin_state` and `margin_estimated`, and the list takes `margin_state`
  repeated. `costs.py` `order_margins` and the per-order read are one computation
  (`_order_costs`) over `OrderStore.cost_rows`, which reads every table once for all the
  orders given (one order for the page, a page for the list); never a second formula. A
  margin is not stored, so the filter computes each store page's margins until the page is
  full or `MAX_SCAN_PAGES` pages were read (`api/orders.py` `_order_page`, #5515): a page
  can be short or empty while a cursor remains. Frontend: the list's Margin column, its sort (the
  rows loaded, `components/orders/marginSort.ts`) and the "Loss or thin" chip
  (`lib/ordersQuery.ts` `margin=loss_thin`); agent `order_list`'s `margin_state`.
  Job cost phase 3 (#5328, §6.3): `GET /orders/history/unit-cost?slug=` (`orders/history.py`
  `unit_cost_history`, `OrderStore.fulfilled_items`): the slug's last 10 items `fulfilled`
  within 365 days of their last accepted attempt, on orders not cancelled, in one currency;
  each item's cost is `_order_costs`'s, never a second formula. It gives the unit cost, the
  main reason, the suggested price and, with `unit_price_minor`, `warning`. Advice only.
  Frontend `components/orders/QuoteWarning.tsx` in `QuoteEditor` (mock
  `mocks/features/orders/history.ts`); agent `order_item_quote` adds `price_warning`.
  Job cost phase 4 (#5329, §6.4): `GET /orders/reports/profit?from=&to=&group=model`
  (`orders/report.py` `profit_report`): the orders accepted in `[from, to)` (default the
  last 90 days), cancelled ones too, per currency (never summed across currencies) and per
  product (`product_of`: a model `slug`, else a `sku`, else `custom`, an empty SKU too;
  the list's `custom` filter matches `sku` null or `''`). Each row sums its
  items' figures from `_order_costs`, never a second formula. Waste is the cost of test and
  failed attempts. The `order` row is each order's read less its items' (entries, shipping
  cost, charges), over the orders with figures of their own; it has no list link. `total`
  is the orders' reads summed. It reads batches of `REPORT_BATCH`
  (`OrderStore.accepted_orders`, index `orders_accepted_at`) and stops at
  `MAX_REPORT_ORDERS` (`complete`, `read_from`). `GET /orders` takes `product`, `accepted_from`, `accepted_to` and
  `currency` (`OrderFilter`, `models.py` `Product`), which list a row's orders. Frontend
  `pages/ProfitPage.tsx` (`/orders/profit`, tab `components/orders/OrdersTabs.tsx`, links
  `components/orders/profit.ts`; mock `mocks/features/orders/report.ts`); agent
  `orders_profit_report` (read) and `order_list`'s new filters.
  Job cost phase 6, parts (#5543, §11; since #7067 a part is an inventory item whose kind
  tracks lots): `orders/parts.py` (`PartStore`: the `model_part_rules` and `order_item_parts`
  rows, over `item_id`; `part_id` is read the same for one release), routes `api/parts.py`
  (`GET /orders/{id}/parts`, `PUT /orders/{id}/items/{item}/parts`, the rule routes). The
  `/parts` part-row alias routes (`/parts`, `/parts/{id}`, its `stock`, `adjust` and `moves`) are gone
  (#6949, K1 5/7): the inventory routes do their work, and the part bodies went with them.
  `Lifecycle.add_item` copies the model's rule. The stock workflows (#6949 K1 Task 16,
  `workflows/order_stock.py` on the `library` queue, steps `orders/stock_activities.py`, starts
  `orders/stock_start.py`): `accept_fulfilment` or `fulfil_items` making an item `fulfilled`,
  and `unfulfil_item`, are `FulfilOrderItem` (ids `order_item:<id>:parts:<n>`, `…:return`, and
  `order:<id>:fulfil:<Idempotency-Key>` for the bulk route): the route's checks with no lock, then
  the start; its first step commits the order change and sets `order_items.parts_workflow_id`
  (`OrderItem.parts_settling`), then Go's `Take` (or `GiveBack`) of each part, then the record
  (`parts.used`, `parts.returned`, `parts.stock_refused`). A route answers 202 `WorkflowAccepted`
  after 15 s; it ends by itself. A refusal in the first step fails the run, writes nothing and
  answers as before (R-K1-32). No cost entry is written: job cost reads the moves as
  `parts_minor` (`costs.py`). A fulfilled item's parts are fixed (`item_parts_used`).
  `POST /inventory/lots/{id}/recost` is `RecostLot` (`item.parts_recosted`); a printer merge whose
  gone row stock names is `MergePrinter` (Go's `Repoint`, then the merge). The app tests run them
  in line (`tests/support/order_stock.py`); the real ones are `tests/workflows/test_order_stock.py`
  (`requires_temporal`) and replay `tests/fixtures/order_stock_histories/`.
  To record the histories again (only after a change to the commands a workflow issues, which
  goes behind `workflow.patched`; an old history is never re-recorded), dispatch `ci.yml` with
  the input `record_histories`. Each backend shard sets `SCADBUDDY_RECORD_HISTORIES=1` and
  uploads the artifact `order-stock-histories-<shard>`. Download the artifacts and commit their
  files into `tests/fixtures/order_stock_histories/`; `tests/test_order_stock_replay.py` replays
  them on every run. A closed stock workflow that holds its item is taken over: the waiting
  workflow's step restarts it, at most 3 times (`TAKEOVERS`; the `takeover` history). The kind `inventory_operation.changed` is a typed,
  NOTIFY-only event that scadbuddy-core sends (`tools/go/core/internal/bus/event.go`,
  `agent_changes/hub.py`); `activity/` ingests it as the Activities tab rows. The test image
  copies the Go vectors that the backend reads (the `COPY tools/go/core/internal/...` lines
  in the `Dockerfile`, next to `bus/testdata/history`); a new cross-tree vector needs its
  own line there. The
  unit-cost history takes `item_id` (`parts_unit_minor`, `parts_unknown`). Agent `part_list` (an order's
  parts), `order_item_parts_set`.
  The machine rate (#4625, order operations spec 2026-11-07 §6): per registry printer,
  `orders/machine_rate.py` (`compute`, pure; `MachineRateStore` over
  `printer_cost_profiles`, `printer_wear_parts` and `printer_maintenance_costs`, each in
  `printers/store.py` `PRINTER_REFERENCES`; `MachineRates`, `OrdersComponent.machine_rates`).
  Each part per hour is rounded to 0.0001 and the rate is their sum. A printer linked to
  Bambuddy takes its tasks and intervals from `GET /maintenance/printers/{id}` (the seam's
  `maintenance_tasks`, `Read Status`; calendar and disabled tasks are listed, not counted)
  and keeps the counted tasks' intervals on its task rows (`interval_read_at`; every other
  row's is cleared), which price it when Bambuddy does not answer (`intervals` `stored`):
  the stored path counts only those rows (`compute`'s `read_tasks`; a task not read yet is
  `not_read`), so it gives the rate last read live. No profile is the book's
  `machine_rate_per_hour`. A merge of the three tables runs on the API only: the print
  worker's run makes or merges its printer row through `POST
  /api/v1/internal/crud/print/printers/ensure-bambuddy` (`crud/print.py`
  `RemotePrinterStore`, area `printer-ensure`, #5298 Task 29). Routes
  `GET`/`PUT`/`DELETE /printers/{id}/machine-rate` (`api/machine_rates.py`). Actuals
  (#5774, spec `2026-11-17-machine-rate-actuals-design.md`): a linked printer with a
  profile reads each Bambuddy task's log (`GET /maintenance/items/{id}/history`, the seam's
  `maintenance_history`, `Read Status`) after the view's live task read, on `POST
  …/machine-rate/import` and in the sweep `housekeeping_import_maintenance` (the sweeps'
  Schedule only, behind its patch); each row is kept once as an imported task event
  (`MachineRateStore.import_events`, source `bambuddy:<history id>`, which a ScadBuddy
  event may not take), and a read that fails keeps the stored events and
  `printer_maintenance_reads.read_at` (`events_read_at`). A quote never reads the log. A slice quote
  is priced at the rate of the printer it sliced for (`QuoteRun.machine_rate`,
  `MachineRates.for_quote`: `printer`, else the printer linked to `printer_id`, else the
  default printer) and records `printer` and `machine_rate_breakdown`. A quote's
  `support_filaments` price each sliced slot that is no colour slot of the item as its own
  `Support, …` filament line (`support_check` in the quote's check). The money view
  prices an attempt with no quote's rate at its printer's stored rate, or the book's for a
  printer with no profile (by its kept `printer_serial` when that row was merged away,
  `CostRates.serial_rates`); an attempt naming no registry printer at the default
  printer's, else the book's (`CostRates.printer_rates`, `MachineRates.money_rates`).
  Printing an item (#4719, spec §5.4 "As built"): the `order_item_print` kind
  (`POST /orders/{id}/items/{item}/print`, `library` queue, check `orders/printing.py`
  `print_check`, `requote_needed` when the accepted slice quote's file is gone or changed)
  starts the item's output's print through `api/printing.py` `accept_run`, never a path of
  its own, its `request_id` from the operation's key. `POST /orders/{id}/items/{item}/quotes/{quote}/print`
  (#9090, `print_requoted_item`) runs the same kind with the request key `REQUOTE`
  (`orders/operations.py`): the check also checks the settings re-quote
  (`Lifecycle.check_settings_requote`) and the print against that quote (`print_check`
  `quote_id`), and the run accepts it first with the price policy
  (`accept_requote_to_print`; `order_requote_price` when the body names none; `absorb`
  rewrites the accepted re-quote's price to the agreed one and records `absorbed_minor`,
  `store.py` `price_requote`). `docs/features/orders-and-quotes.md` "Print and update the
  quote". Its body's `path` and `options` are
  the print route's (#5352): with `path` `bambuddy` the print files under the item's
  project (`item_project_of` judges the route with `asked`) and the calibrations and
  timelapse reach the queue item. The item is claimed first, under the
  order's lock (`Lifecycle.claim_print`: the attempt keyed by `print_request_id`, the quote's
  file held by `(order_item_fulfilment, <id>)`, the item `queued`), so one print starts per
  item; then the run is attached (`attach_print`) or a refused start releases the claim
  (`release_print`); a retry re-checks a run-less claim before it starts (refused, it
  attaches the run its request made if one exists, else releases), a key's claim on
  another item is `print_request_conflict`, and a run-less claim's `PATCH` waits for its
  operation (`print_starting`). The item follows the run from
  `print_runs` and `print_outcomes` only (`Lifecycle.follow_print`, the component's
  `listen_for_prints`), never by asking a printer or Bambuddy. Agent `order_item_print`
  (outward); frontend `components/orders/PrintItem.tsx` over `PrintPicker`'s `itemPrint`.
  A library file item (#5544, spec §3.3 "As built"): `kind` `library_file`,
  `OrderItem.library_file` `{id, filename, library}` (columns `library_file_id`,
  `library_filename`, `library_source`, check `order_items_library_file`); no reference,
  output or revisions (`lifecycle.py` `NO_REVISIONS`, `has_design`). `POST …/items` and
  `…/items/after-acceptance` take `library_file_id` (any other source or kind is 422), read
  the file from the library that serves as the library print route does (`orders/served_library.py`
  `ServedLibrary`: 422 on `library_file_id` for one it lacks or does not print), then
  `Lifecycle.add_library_item`. The slice quote is `quote.py` `_library_quote`
  (`Slicer.start_library`; the first quote gives the item its slots, `library_colours`; the
  quote names no revision); the print starts `api/library_print.py` `start_library_run`
  (subject `library:<id>`; the check returns `library_file_id`). A file gone since is 409
  `library_file_gone` in the quote's check and run and the print's check (a storefront
  item's print restores its held copy instead, below). Its slots'
  filaments are written on the item (`OrderStore.set_library_colours`). Agent
  `order_item_add`'s `library_file_id`. Frontend: `AddItemDialog`'s "Library file" source
  (`components/library/LibraryFilePicker.tsx`, #7337), the items
  grid's file line, and `QuoteEditor` and `PrintItem` on a `library` print source; mock
  `mocks/features/orders/orders.ts` `addLibraryItem`.
  Recent renders (#4777, order operations spec 2026-11-07 §3.1): `GET /outputs` lists every
  model's saved outputs, newest first, as `OutputDetail`s, filtered by `from`/`to`, `slug`,
  `tag` (the model's catalogue tags), `q` (name, or the params that differ from the cached
  schema's defaults as `name=value`) and `ordered`; 50 a page by default. It reads the
  `outputs` rows only (`OutputRows.query`, #7257: `name` and `source` generated from
  `meta`, `params_text` written by a save; both lists share `output_query.py`
  `query_ids`), and forgets nothing. Release B dropped the `output_index` table and
  `OutputIndex` (#7257). A model's outputs go with it: `Catalogue._forget_outputs` →
  `OutputStore.forget_indexed` drops the slug's `outputs` rows and releases their byte
  holds (a model's delete, the orphan sweep and a reused slug). Each output has a `source`
  (#6371; `OutputMeta.source`, generated as `outputs.source`): `back_office`, or
  `storefront` for the outputs the storefront slice run saves (`outputs_for_reference`'s
  `source`, which only `slice_price.py` sets; an order's render and a quote keep the
  default). `GET /outputs` and `GET /models/{slug}/outputs` leave the storefront's out
  unless `include_storefront` is true, and so do the agent's `list_recent_outputs` and
  `list_outputs`; a read by id (`GET /outputs/{id}`, an item's `output_id`, the print
  dialog, slicing, printing, job cost) finds either. `POST /orders/{id}/items/batch` and
  `…/items/after-acceptance/batch` (`ItemBatch`, at most `MAX_BATCH_ITEMS` 50) add
  `ItemCreate`s through `Lifecycle.add_items`, the one transaction every single add now
  uses (`NewModelItem`, `NewLibraryItem`, `NewCustomItem`, `NewRequestItem`); a body
  refused before the add names its place, `item_index`. Agent `list_recent_outputs`
  and `order_item_add`'s `items`; frontend `components/orders/RecentRendersPicker.tsx`
  ("Recent renders" in `AddItemDialog`), mocks `mocks/features/recentOutputs.ts` and
  `orders/orders.ts` `addItems`.
  Past prints (#4777, §3.2): `ItemCreate.archive_id` alone (any other source or `kind` is
  422) makes a Bambuddy archive an item (`api/orders.py` `_archive_item`): a `model` item of
  the output whose `print_links` row owns it, else a `library_file` item of the library file
  that owns it, else (an output or file gone since, an output whose template was deleted,
  or a print imported onto a model, #4698, falls through too) a `library_file` item of
  a copy of its printed file (`/archives/{id}/download`) in the native library,
  `orders/past_prints.py` `copied_file`, one per archive (`archive_library_copies`, reused while
  the file is not trashed); 409 `archive_gone`, and `archive_copy_not_native` when a copy is
  needed and the Bambuddy library serves. The copy's download makes the spool directory
  first, and a pick that loses a race to record its copy trashes its own. The item keeps `origin_archive_ids` (the archive and
  its print run's other linked plates, `OrderStore.archive_run_plates`). Quote source
  `archive`: `POST …/items/{item}/quotes/archive` (`ArchiveQuoteRequest`: `archive_id`,
  default the item's first origin, one of its origins or printed by its output or library
  file, else 422; `filaments`; `filament_id` for every slot the print used; `units`, the
  units of the item the run made, 1 to `ARCHIVE_UNITS_MAX`, default 1, #6336), `quote_from_archive`: the slice quote's
  check, then every plate archive of the run (`print_sends` by `run_id`, `print_links` by
  queue item; 409 `archive_plates_missing` for a plate with none, `archive_not_succeeded` for
  a status other than `completed`, `archive_gone`), grams per slot from
  `extra_data.filament_slots` (slot id less one), the actual seconds else the estimate, each
  plate an `ArchivePlate` naming its archive, its grams and seconds divided by `units`
  (`_per_unit`: grams to the hundredth, seconds to the second, half up; the setup line
  stays per plate and the labour line per item), recorded by `Lifecycle.record_archive_quote`
  (no sliced file; printing it re-slices, as a manual quote). A library file item with no
  slots gets the slots the print used (`archive_colours`). Job cost reads an `archive`
  quote's plates as a slice quote's, and a `storefront` quote's too (`models.py`
  `MEASURED_SOURCES`). Agent
  `order_item_add`'s `archive_id`, `order_item_quote`'s `archive`; frontend
  `components/orders/PastPrintsPicker.tsx` ("Past prints" in `AddItemDialog`, over
  `GET /farm/archives`; status and name filter the listed page), `ArchiveQuote.tsx` ("Quote
  from the print" in `QuoteEditor`), the grid's "From past print" line; mocks
  `orders/pastPrints.ts`, `orders.ts` `addArchiveItem` and `priceBook.ts`.
  The items card's writes (#4955, §4.2): `POST …/items/{item}/duplicate`
  (`Lifecycle.duplicate_item`, body `{after_acceptance}`: the item's kind, current design,
  past print archives, quantity, title, notes, SKU and per-unit parts, added as `add_items`
  adds one; no quote copied but a custom item's own price; 409 `template_deleted` for a
  model item whose template is gone, checked by the route; audit `item.duplicated`) and `POST
  /orders/{id}/fulfil` (`Lifecycle.fulfil_items`, `FulfilLine`s: per item an attempt by hand
  of `quantity`, `succeeded`, recorded and accepted through the same `_insert_attempt` and
  `_accept_attempt` as the single routes, in one transaction; an item not `approved` or
  `failed`, or named twice, refuses all). Both refuse a visitor's cart (`order_not_submitted`).
  Customer messages (#5660, spec `2026-11-08-order-notify-customer-design.md` §7): the agent
  sends through a messaging plugin and the API keeps the record, `order_messages`
  (`orders/messages.py` `OrderMessages`, shapes `orders/message_models.py`, routes
  `api/order_messages.py`), each write under the order's lock with its `order_events` row
  (`message.sending`, `.sent`, `.failed`, `.unknown`, `.marked_sent`). The agent claims a
  `sending` row under its `Idempotency-Key` before it calls the plugin (a key seen before
  answers its row, 200), then posts the outcome, taken from `sending` or `unknown` only. One
  template is told once per status change (`episode`, the order's newest
  `order_status_changes` row): a second claim is `already_notified` unless it names
  `resend_of`; `GET …/messages/check` answers the same and writes nothing. A `sending` row
  older than `STALE_SENDING_MINUTES` reads `unknown`, is never sent again by itself and has
  no sweep; only a person marks it sent (`…/mark-sent`, `PERSON_ENDPOINTS`). The plugin
  binding is the stored setting `orders_customer_messaging` (`MessagingBinding`; no secret,
  a secret-looking `fixed_args` key is refused; an unreadable one loads as none). The
  storefront overlap (spec §8): a `quoted` or `shipped` claim is recorded `skipped`, reason
  `storefront_mail`, audit row `message.skipped`, when `storefront_mail_covers` says the
  storefront mails that news to the order itself (`STOREFRONT_EVENT`, asked with the
  lifecycle's `mail_ready`), unless the body sets `also_when_storefront_mails`; the check
  answers it as `storefront_mail`.
  Bambuddy (phase 5, #4253, spec §8): `orders/bambuddy.py` is the one file in `orders/`
  that imports `bambuddy.client` (`tests/test_orders_bambuddy_seam.py`), reached through
  `orders/integrations.py` `OrderIntegrations` (`OrdersComponent.integrations`, chosen for
  the running `bambuddy_url`; `NotLinked` without one). It is an adapter (#7467): a library
  file's reads and the held copy's shelf go through `orders/served_library.py`
  (`ServedLibrary`, `served_shelf`, `NativeShelf`, which load no Bambuddy client), and a
  quote's slice through `orders/quote_preview.py`; each loads `orders/bambuddy.py` only
  where Bambuddy's library serves or the slice is on Bambuddy's path
  (`tests/test_orders_library_seam.py`). Never import it at a module's top. The orders read ScadBuddy's own spools, never Bambuddy's (#6262 Task 9):
  `OrdersComponent.inventory` is the filament component's `FilamentInventory`, and of
  spools `OrderIntegrations` keeps only `local_densities` (Bambuddy's local presets, `{}`
  when Bambuddy refuses) and `spool_assignments` (Bambuddy's tray assignments,
  `filament/bambuddy_pull.py` `read_assignments`, `[]`, logged, when Bambuddy refuses,
  answers no JSON or does not answer within `ASSIGNMENTS_TIMEOUT` (2.5 s, inside an item
  print check's 6 s `CHECK_BUDGET_SECONDS`; the read is a `waiting_on_bambuddy` wait, so a
  check cut short in it names Bambuddy)). `POST /orders/price-book/import-spools`
  (`orders/price_book_activity.py` `run_price_book_import`, also the `library` activity
  `price_book_import` that core's `price_book` subscriber starts) makes or updates filament
  records from the SB spools, with or without Bambuddy (`PriceBook.spool_import` is always
  true); a group is the spools' effective names and `#RRGGBBAA` (#6316: an opaque and a
  translucent spool of one hue are two records), its `spool_ids` are spool numbers, and Go's
  `inventory.Cost` prices it (`InventoryCore.costs`, #9301), unless a person set the
  record's cost (`filaments.cost_source` `manual`). Its type pass (`spool_import.py`
  `_type_pass`) links every unarchived spool type to its identity's record and makes or
  prices a record that only priced types hold (a type's save writes no record).
  `GET /filament/inventory` and
  `GET /filament/spools/{spool_id}/summary` (`api/filament.py`, `filament/inventory.py`
  `view`, `summary`) replace the removed `/farm/inventory` and `/farm/spools/{id}/summary`;
  they, and an item print's fill on the Bambuddy path, place a spool by the tray a
  registry printer's report holds it in, else, while Bambuddy is linked, by Bambuddy's
  assignment of its linked BB spool (plan Decision 3, until #6263; a failed read places by
  the reports alone; a settings or spool read that fails is a 503). A record with no density gets one there, from a manual add sent with
  no density, and from `POST …/price-book/fill-densities` (#6136, `orders/density.py`,
  Task 9 review ruling), from the spools of its names and `#RRGGBBAA`: the newest spool's
  own effective density (`ScadBuddy spool #N`), else its slicer preset's density
  (Bambuddy's local preset's while linked, else the image's Bambu Studio preset's), else
  that of the preset id (`tray_info_idx`) the tray holding it reports
  (`FilamentInventory.tray_presets`). The K-profile and Bambuddy-catalogue steps are gone.
  No preset is found by a subtype's name. A density read Bambuddy refuses leaves the
  density empty and fails nothing; a spool read that fails is a 503. `filaments.density_profile` keeps where it came from; a
  person's density clears it. An estimate reads only the record's own density.
  A record's whole colour (#6209, migration `20261114T1607Z_filaments_alpha_effect.sql`):
  `colour` stays `#RRGGBB` (the render splits parts by it; a clear filament is its RGB with
  `alpha` 0), beside `alpha`, `extra_colours` (at most 8 stops) and `effect` (Bambuddy's
  `effect_type` set), all on `Filament` and the storefront's `PublicFilament`. The
  identity index holds `alpha` too (#6261, `20261115T0154Z_filaments_identity_alpha.sql`):
  a spool type's book row (`orders/spool_import.py` `_type_pass`) is one per alpha.
  `colour_source` is `import` or `manual`: a look sent by a person that differs from the
  record's makes it `manual`, and the import never sets a `manual` record's look;
  `colour_source: "import"` in a PATCH hands it back; the editor's "Use spool colour"
  sends it only for a record an import linked to spools (`Filament.spool_linked`:
  `spool_colour` or `spool_ids` set). The import matches only a record of
  the group's material, subtype and brand: by its link to the group's spools (`spool_ids`,
  whatever the spools' alpha: a link by id is not a match by colour), else by the spools'
  own `#RRGGBBAA` at the last import (`spool_colour`, written as `#RRGGBBAA` since
  `20261116T0300Z_filament_spool_colour_rgba.sql`, which converted the old `#RRGGBB` with
  the record's alpha and the two stand-ins to `#00000000`; an old `#RRGGBB` an API on the
  old code still writes during a rollout reads with the record's alpha, as the migration
  converts it, `orders/spools.py` `link_rgba`), else, for a record with no link, by its own `colour` plus `alpha` (never
  a spool of another alpha, `filament/colour.py` `same_opacity`), so a colour a person set on a linked record is
  never matched, it makes no duplicate, and a spool whose material was corrected is
  another filament's (`spool_import.py` `_matches`, in three passes over every group, so
  the groups' order never decides: a record linked to a group whose `#RRGGBBAA` its spools
  had, then a record linked to any group's spools, then a record by colour
  (`_by_colour`); a spool link always wins over a colour. `_movers` picks the matched
  `import` records whose `#RRGGBBAA` changes and whose new `#RRGGBBAA` no staying record
  of their names holds (a record held back stays too,
  until none changes); the import parks them out of the identity index
  (`OrderStore.park_filaments`, `archived_at` set inside its transaction) and puts each
  back with its new colour (`set_import_look` `unpark`), so a chain or a swap of colours
  settles in one import. A matched record held back keeps its whole look with
  `colour_taken`. The matched groups are written before the new ones, and a new group
  whose colour and alpha are another record's is skipped `colour_taken`). The migration
  sets no link (`spool_colour` NULL, `spool_ids` empty) on every existing record but two:
  the two prod stand-ins for clear spools (ids and colours pinned in it) get
  `colour_source` `manual` and `spool_colour` `#000000`, which found them by their
  spools' RGB at the first import after it; that import set their `spool_ids` (SB numbers
  since `20261116T0034Z_filament_plan_spool_numbers.sql`), and the import and an item
  print now find them by those, whatever the alpha: they are opaque records (alpha 255)
  of clear spools (`#00000000`); with those spools archived, a new clear spool is theirs
  by their `spool_colour` `#00000000`. The next import links every other record by its own
  `colour`. Until that
  first import after the deploy, a record with no link is found only by its own colour:
  change its colour by hand before then, and the import makes a second record of its
  spools' colour. So run "Import from spools" once after the deploy, before any colour
  edit (#6211 review). Until that import also after #6262 Task 9's deploy, an opaque
  record whose link an import before #6316 wrote over both alphas' spools (it grouped by
  RGB) may take the translucent spool for an item print, by its `spool_ids`; the import
  relinks it to its own alpha's spools. An old pod's import during the rollout writes
  7-char links again (the RGB of a group of either alpha), which read with the record's
  alpha until the next import on the new code writes `#RRGGBBAA`. An item
  print's spools are matched the same way (`orders/spools.py` `_of`, the store's
  `spool_links`), so a hand-set colour still finds its spools; `item_plan` fills SB spool
  numbers (`ids: "sb"`) from the SB rows of the registry printer, and maps an older
  `ids: "bb"` plan through `bb_to_sb`.
- A storefront render's price (#6153, spec 2026-11-13 §5.4, §5.6): `orders/storefront/slice_price.py`,
  migration `20261115T0825Z_storefront_slice_prices.sql`. The price is firm, and it comes
  from a slice through the back office's quote path: `quote.py` `slice_and_price` (the same
  slice, `read_plate` and `price_plates` a quote uses, at the book's policy and the profile
  printer's machine rate, `MachineRates.for_quote`), never a second formula
  (`test_slice_price.py` checks a storefront price equals a quote to the cent). The variant
  is rendered to an output by `rendering.py` `outputs_for_reference` (saved as
  `library/outputs.py` `storefront_output_id(render_key)`, `source` `storefront`, #6371) and sliced by `operations.py` `PreviewSlicer`, so the
  template gives the support and process settings. A variant names one subject
  (`SliceVariant.reference` or `.library_file`, #6710 §7.1): a file listing's file is a
  `held_file.py` `PricedFile`, sliced by `start_library` as a back-office quote of a
  `library_file` item is, but over the listing's held copy (`HeldFile`, a `LibraryReads`
  over `listing-file-<sha256>` in the content store, `SliceRun.content`; a missing copy is
  `FILE_GONE`), never the live library file: `start_library_quote_preview(held=…)` loads
  `LibrarySource(held=True)`, whose `origin_id` is None (never sliced in place) and whose
  copies' `target_key` starts `v=<sha256>|` (`Printable.version`, `send.py` `versioned`,
  `of_version`), so a held copy and a live copy, recorded under one `library:<id>`, are
  never reused, read or superseded for each other. A file's used slots (from 0) reach the
  slicer as slot ids from 1, each in its filament's colour (`SliceVariant.slot_colours`).
  A pipeline template's listing (#5701, `orders/storefront/pipeline_inputs.py`, spec
  2026-11-17) keeps the pipeline's own inputs (`ListingInput.inputs`, less `params` and
  `v`): publish checks them against the commit's `pipeline.inputs` schema, migrates older
  ones on the render worker (`RevisionSchema.pipeline`, `api/versions.py`, gives the editor the
  same `pipeline_facts` at a revision), and `listing_reference` writes the snapshot's around the
  customer's `params`. A price, a preview and a cart line are of the listing's design while
  `shows_design` says so: the slug and commit, and a pipeline's own inputs and `v` by value. A
  render of several outputs is one variant (spec 2026-11-17 §7.4): `kit_colours` (one colour,
  one slot across the outputs), `kit_digest` (every output's 3MF), each output saved under
  `storefront_output_id(render_key, index)` and sliced whole with its own slots' presets, and
  one `price_plates` over every plate (`slice_and_price`'s `place`). Every path gives that
  price, since the order makes every output (#5701 PR 5): the item's render
  (`order_item_render`) and its slice quote (`ensure_output`) save each later output under
  `orders/rendering.py` `kit_output_id(<the item's output>, index)` (`later_output_id`: a
  line that holds the storefront's first output finds its `storefront_output_id(render_key,
  index)` ones, #8481), `kit_output_ids` finds them by that id and the job (`ItemDetail.kit_outputs`), and the item's print refuses a kit
  (409 `item_kit`; also by the output's render job while it lasts, `kit_count`, which the
  order read gives as `ItemDetail.kit_count`), whose outputs the order page prints one by one. A pipeline's cart line needs its row's
  `every_output`. A file listing has no `inputs`.
  A file listing (#6710 PR 3, `orders/storefront/file_listings.py`) is published from a held
  copy, `listing-file-<sha256>`, held under (`storefront_listing_kept`, listing id) and named by
  the listing's pin. It is on the public site (#6710 PR 6): `public_card` and `public_listing`
  show it with `source`, `slots` (`PublicSlot`, the offered slots, "Part 1"…, each starting at
  the listing filament closest to the file's colour in the first material the listing offers a
  colour of, `listings.py` `_offered_file`) and `previews` (edge paths
  `/api/store/v1/listings/{id}/preview/{plate}.glb`); `GET …/listings/{id}/preview/{plate}.glb`
  (`file_listings.py` `held_preview`) streams the plate's held GLB, and the edge relays it. A
  render, a variant and the prepare run still take a template listing only. A visitor's
  call of a published listing that sells the other source (the shop switched it since the
  page read it) is 409 `listing_changed` (`published_listing`'s `source`), so the page
  offers "Load the latest version"; an unpublished or unknown one is 404
  `listing_not_found`, and the held preview of a template listing too. Its price read and cart line are `file_prices.py` (#6710 §7.5, §7.6):
  `POST …/listings/{id}/price` (area `file-prices`; edge `/api/store/v1/listings/{id}/price`,
  counted as a read) takes `ListingPriceBody` (a listing colour per offered slot, one
  material, `file_choice`; a support slot takes the snapshot's lock) and answers
  `planned_estimate` of `held_file.py` `priced_file(snapshot)`, or, while that is `pending`, the
  file's last firm price as `last` (`SlicePrices.listing_last`: the listing's own rows, the
  chosen material's first, else another published listing's of the chosen material and the
  same `setup_key`, #7523); over the limit that `last` carries the limit's `retry_after`, and
  429 is only for a listing with none. A read that would claim a new
  slice first takes one render of the visitor's rates (`RenderLimits.admit_slice`, a
  `storefront_renders` row of `kind` `slice` with no job, which render concurrency never
  counts), refunded when it claims none or its start gives the claim back. The cart add
  makes a `library_file` item with those colours and `LibraryFileRef.sha256` and
  `copy_key` (columns `library_sha256`, `library_copy_key`), holding the copy under
  (`order_item`, item id) in the add's transaction, only while the listing still pins
  that sha256 under a share lock, else 409 `listing_changed` (dropped with a
  draft item or a draft); `price_of` reads it by the same `priced_file` while the listing
  is still that file at that sha256, so the read, the add and the checkout make one key.
  The print prints the held copy (#6710 §10.2, PR 4): `printing.py` `_library_stands` checks
  a storefront item's file by its pinned sha256 (the stated `file_hash`, else a download's
  digest, skipped when the stated size is not the held copy's) and answers `restore` when it is gone or other bytes while the held copy is in the
  content store (else `library_file_gone`; there is no "changed" refusal), and the run
  (`operations.py` `item_print_run`, `restored_file`) first calls `held_print.py`
  `restore_held`: under one advisory lock (`OrderStore.restore_lock`, so racing prints make
  one folder and one copy), the copy is found by sha256 in the library's top-level folder
  "Storefront", or uploaded there (`NativeLibrary.upload`, or Bambuddy's `send.upload_raw`
  through `orders/bambuddy.py` `BambuddyShelf`), the item moved to
  the new id and the library's name for it (`Lifecycle.move_library_file`, event `item.library_file_restored` naming both
  ids), and `library:<old>`'s remembered choices copied to an empty `library:<new>`
  (`SettingsStore.copy_library_choices`). The run's subject, `existing` and `start` take the
  new id; a retry reuses the check, finds the item moved or the file in "Storefront", and
  uploads nothing, unless the file it moved to is gone since (`Shelf.stands`): then the held
  copy is put back again. The find skips a run's per-print copy (`per_print`), and a wait
  for the lock past `PROJECT_LOCK_TIMEOUT_MS` is a 503 `UNAVAILABLE_PROBLEM` the operation
  tries again. The variant is sliced with the
  choices and presets a back-office quote of a spool of the same filament type on the same
  printer gets (#6574, `test_slice_parity.py`). The shop slice profile gives only the
  printer and a filament type per material (`slice_profile.py`, a
  `filament_spool_types` id, #6262; migration
  `20261117T1557Z_storefront_slice_profile_presets.sql` made each old SB spool entry its
  spool's type and dropped the rest, keeping the printer). The profile holds no preset of
  its own: each slot has no spool and takes its type's preset for the H2C and the chosen
  nozzle (`filament_spool_type_presets`, `filament/presets.py` `preset_for`, the row a
  spool of the type with no own row takes), in the render's own colour for the slot
  (`bambuddy/resolver.py` `resolve` `slot_presets`, by slot id, read by `slice_price.py`
  `read_type_presets` and carried in `SliceVariant.slot_presets` to `PreviewSlicer.start`
  and `preview.py` `start_preview_plates`; only a storefront price passes it, and a print
  still needs a spool per slot). A type with no preset for that nozzle gives no price
  (`NO_TYPE_PRESET`). The rest are the choices the print dialog opens on (`bambuddy/choices.py`
  `opening_choices(remembered, status, bed_type)`, which `choices_for` also uses for
  `ChoicesView.opening_choices`): the model's remembered nozzles, tier and process, else
  `default_nozzles` of the printer's live status, read as the dialog reads it
  (`printer_opening`: the LAN report on a native route, else Bambuddy's status and last
  plate; `slice_price.py` `live_opening` keeps a read status `RATE_TTL`; the plate
  remembered on the printer is read each time, `PrinterOpening.bed_type`). The remembered
  entry is the subject's scope's: the model's slug, or `library:<file id>`, else the copy
  publish took (`PricedFile.remembered`). From it `slice_profile.py` `slice_request` also
  takes what the dialog seeds (#6710 §7.2): `print_sequence`, `process_overrides` and
  `part_settings`. A status that
  cannot be read gives no price (`STATUS_UNREAD`), never a standard-flow guess. One row
  per variant in `storefront_slice_prices`, keyed by `price_key` (`KEY_VERSION` 5, #9301):
  a sha256 of the file the slice reads (the render's 3MF content, or a file
  listing's pinned sha256), the subject's kind (`key_subject`), each slot's material,
  colour and the type's preset it is sliced with, the
  profile, the choices and the remembered setup (`key_setup`; for a render also the template's
  own `print_settings` and `part_print_settings`, each only when not empty, or a mark that
  the model.json refused them; read once in `planned_variant`, kept `TEMPLATE_TTL` (5 s) per
  process by `live_template_settings`, and carried to the run as
  `SliceVariant.template_settings`, which the slice takes in place of a live read, #7633).
  The key holds no filament row, cost, policy, currency or machine rate: each read prices
  the row's plates with the price book and the live machine rate as they stand then
  (`slice_price.py` `priced`; the rate from `for_quote` through `live_rate`, read again at
  most once a minute per process, `RATE_TTL`). A change to what the slicer gets is a new
  key; the row holds no job id and no bytes, so it
  outlives the render prune. `GET …/renders/{job}/estimate` (`renders.py`
  `render_estimate`, `slice_estimate`) answers `StoreEstimate`: `source` `slice` with the
  price of one, `pending` (with `retry_after`) while the slice runs or waits, or `none`
  (no profile, no type or type preset for a slot's material, a printer status not read, a colour with no listing filament, files
  lost, a failed slice, or a render whose slug or commit is no longer the listing's). A
  price is only ever for the visitor's own geometry (#6370 review): the run checks that the
  3MF it rendered is the one the key names (`SliceRun.rendered_sha256`, the render job's
  3MF, not the stamped output's), else `GEOMETRY_DIFFERS` and no price. The read starts the slice, only for the render on screen, as the
  operation `storefront_slice_price` on the `library` queue (`orders/operations.py`,
  3 attempts, `QUOTE_TIMEOUT`); a re-read joins it. `SlicePrices.claim` admits at most
  `storefront_slices_concurrent` `running` rows, under one advisory lock; a running row
  whose operation ended without writing it is failed at the next claim (`_settle_ended`),
  one past `LOST_AFTER` frees its place, and a failed one is tried again after
  `RETRY_FAILED_AFTER` (1 h); with no room, a read that cannot claim answers `pending`.
  Each claim makes its own `claim_key`, which is the operation's `Idempotency-Key`, so a
  later claim never meets an earlier claim's operation; a start that fails puts the row
  back as it was before the claim (no row if the claim made it), and one whose answer says
  the operation may still run (`api/operations.py` `may_still_run`) keeps it `running`
  (#6370 review). Only deterministic refusals record `failed` (`QuoteError`, a 4xx such as
  the 0 g `sliced_plate`, a preset that does not fit the nozzle, a gone filament); a 5xx,
  408 or 429 is raised as `SliceUnavailableError`, so the operation tries again. The CRUD answer keeps `price_key`, `grams`
  and `print_seconds` for the shop and the checkout (`estimate.py` `SHOP_ONLY_FIELDS`); the
  edge sends only `routes.py` `ESTIMATE_FIELDS`. The volume analysis (`storefront_job_parts`)
  is no longer read; `rough_estimate` stays for the back office.
  The instant read (#6921, migration `20261122T0128Z_storefront_variant_prices.sql`): the
  visitor's choices have a key known before any render, `renders.py` `variant_key` (the
  sha256 of the listing id, its `updated_at` and the choices as `checked_choice` settled
  them: the render's values, the material and the body's slot filaments). The render row
  keeps it (`storefront_renders.variant_key`), the slice's operation carries it
  (`SliceVariant.variant_key`, with its `listing_id`), and its `done` row records them with
  the slot filaments, the slot colours and the output the slice saved (`variant_key`,
  `listing_id`, `slot_filaments`, `slot_colours`, `output_id`; a finish that names none of
  these keeps the row's, `coalesce`); a `done` row from before takes the key and listing of
  the first render whose estimate reads it (`SlicePrices.adopt`, no output). The instant
  read, the preview and the cart add all take one row of the key,
  `SlicePrices.variant_row`: the newest that names an output, else the newest. `POST …/listings/{id}/variant`
  (area `variants`; edge `/api/store/v1/listings/{id}/variant`, counted as a read,
  `ratelimit.py` `READ_POSTS`) takes the render's body, checks it as the render does,
  starts no render and no slice, and answers `StoreVariant`: `price` from
  `slice_price.py` `instant_price` (that row, re-keyed with
  `price_key` from its `model_sha256` and slot filaments and the shop's settings now:
  `slice` when that key has a `done` row, else that row's price as `last`, else
  `none`; each read runs `_planned`, whose live rate and printer opening are kept
  `RATE_TTL` per process), `preview` (that row's output, while it is of
  the listing's design (`shows_design`), as `/api/store/v1/variants/{key}/preview.glb`, which
  `…/variants/{key}/preview.glb` streams; 404 `variant_not_found` for none, or when the
  row's listing is not published; never the output id), `render` (the visitor's own render of these choices while it is held) and
  `values`. `last` is never a line's price: `firm_price` and `line_prices.py` read by key
  only. A cart add with no done render of the visitor's takes the variant a priced slice
  recorded, while its output is of the listing's design (`line_prices.py`
  `_priced_variant`; its slot colours, `drafts.py` `_render_colours`), and still reads the
  firm price by key.
  Checkout charges that price (#6153 PR B, `orders/storefront/line_prices.py`, migration
  `20261115T1823Z_storefront_item_prices.sql`). The server never takes a price from the
  browser: `add_listing_item` makes the line's key as the estimate does
  (`slice_price.py` `firm_price`, read only: it starts no slice) from the visitor's own
  done render (`variant_at_add`, `renders.py` `variant_of`) and keeps the listing, the 3MF
  sha256, the slot filaments and the price it found in `storefront_item_prices`. The
  draft view answers each item's `price` (`firm` with `unit_price_minor` and
  `total_minor`, else `by_hand` and no number) and `pay_now` (every item firm). The
  submit prices each line again (`reprice`: a fresh key from the kept variant, no price
  when the listing is gone, unpublished or of another design (`shows_design`), or a slot
  filament is gone or archived). A price that changed, came or went is written and
  refused 409 `prices_changed`, with `items` of `{id, price}` (`firm` or `by_hand`), so
  the customer sees a price that went before the shop prices the line; the next submit
  sends it to the shop's check. `Lifecycle.submit_order(firm=...)` records a `storefront`
  quote (`QuoteSource`, no sliced file, so a print slices again) of each firm line, with
  the slice's plates (`storefront_slice_prices.plates`, else one plate of the row's
  `print_seconds` and `grams`, else none, so job cost reads unknown, never zero) and the
  machine rate's breakdown the slice was priced at (`storefront_slice_prices.machine_rate_breakdown`,
  #5774; never the live rate read again; none on a row stored before it). When
  every open item has one it skips the deposit policy, accepts the items and the order
  as the customer (`_accepted_by_the_last`), and the answer's `pay_now` is true; else
  the deposit policy runs as before. The submit runs under `Payments.run_closing_linked`, so the balance
  request's page is linked and the deposit request it replaced is closed. A storefront
  customer's last accept now always opens the balance request (`_accept_order(balance=True)`,
  decision 11), deposit or not. The order page shows a `storefront` quote with no design
  sent, and lets the customer accept it on a `together` item.
- Prepared colour combinations (#6237): `orders/storefront/prepare.py`, routes `GET`/`POST
  /storefront/listings/{id}/prepare` (`api/storefront.py`). The combinations are enumerated
  per printable material (of the listing's effective materials, in order, #6258, those
  `inputs.py` `printable_materials` keeps: each locked colour and a choice of each offered
  colour, #6302 review): for one
  material, a combination is one colour per offered colour parameter (that material's
  customer filaments' colours, support excluded, in each spelling the page can send: each
  filament's own `colour`, as `ParamField.tsx` sends it, and the effective default when no
  filament spells it so, #6299 review). Each is built by the visitor's render path
  (`listing_values`, `resolve_choice`, `listing_reference`), a colour at its effective
  default (same spelling) left out as the page leaves it out, so a visitor's render of the
  same picks has its render key and reuses the prepared job. A clash
  (`ColoursClashError`) is left out; a listing no material can print
  (`LockedColoursClashError`) has no combination. The list is one combination per render key (the
  first in material order); `count` is the number of keys. The list is built once per
  listing, price book and materials (a small in-process cache), so an index names one
  combination; above `ENUMERATION_LIMIT` (16384) picks it is not built and `count` is the
  picks. The POST starts the workflow
  `PrepareListing` (`workflows/prepare_listing.py`, `library` queue, id
  `prepare-listing:<listing id>`, `USE_EXISTING`: a second POST joins it; AUTO_UPGRADE as
  `VersionedPrepareListing`) and answers at once (`{count, started}`). The run submits by
  index (activity `prepare_listing_submit`, `RenderService.submit_answer(...,
  reuse_finished=True)` at the default priority, #6299 review: a visitor's render of the same
  key joins the prepared execution, so a lower priority would hold the visitor up) and keeps
  at most `PREPARE_IN_FLIGHT` (2) open, reading them with a backoff
  (`prepare_listing_settled`). A done job is skipped, a full queue waited out, a failed
  submit's index kept in the memo `failed_to_start` (a list; a run from before the patch
  `prepare-failed-indices` keeps a count); it continues as new every 50 submits, carrying
  the memo. Each render's claim (`request_id`) is `prepare:<listing>:<run id>:<key>`: a
  retry of one submit joins it, a new run makes a new one, so "Prepare again" renders a
  failed combination again (#6299 review). The POST's `started` comes from the start's own
  answer (its run id against the open run's, or its chain's first run id). No
  table: the GET reads the newest `render_jobs` row of each render key, and the run's state
  (`running`, and `failed_to_start`: how many of the memo's indices have no done job) only
  when `0 < count <= cap`; a failed Temporal read gives
  `running: false`, not an error. Capped by `storefront_prepare_cap` (default 256; 422
  `listing_combinations_over_cap` with `count` and `cap`, `listing_no_colours`, 409
  `listing_not_published`). Prepared renders follow `job_ttl`; there is no keep mark.
  Warming the prices (#6922): once every render settled, the run (behind the patch
  `prepare-warm-prices`) asks for each combination's storefront slice price in turn
  (activity `prepare_listing_warm`, `prepare.py` `warm`): its newest done render, through
  `renders.py` `estimate_of` (the visitor's `render_estimate` path, so `slice_estimate`
  claims and starts the slice under `storefront_slices_concurrent`), with the combination's
  variant key (`Combination.variant_key`, the key a visitor's page has for those picks: no
  slot filament chosen). A variant with a `done` row starts none. A `running` slice, or no
  room yet (`waiting`), is asked for again after a backoff up to `WARM_POLL_MAX` (30 s), so
  a run holds at most one slice and leaves the rest of the cap to visitors (review of
  #6970); after `WARM_TRIES` (240) asks of one index it goes on. It continues as new with
  `warm_index` and `warm_tries`, so the count holds across runs. While it prices, the
  GET still reads `running: true`. Publish (and a pictures change that republishes) starts
  a run of its own for the default combination only (`warm_default`, id
  `prepare-listing-default:<listing id>`, `default_only`, `TERMINATE_EXISTING`: the listing
  may have moved; `default_combination`, a listing with no colour parameter included), so
  the instant read has a firm price before any visitor asks. A file listing's run submits no
  render and prices the colours its page opens on, with no visitor charge (`_warm_file`,
  `file_prices.py` `default_choice`, `listings.py` `page_colours`, a copy of the page's
  `fileParts.ts` `partFilaments` with no pick, both tested on
  `test-fixtures/storefront/file-page-colours.json`, #7523). A start that fails, or takes
  more than `WARM_START_TIMEOUT` (5 s), is logged, never the publish's error (a start
  given up on is logged as given up: it may still have reached Temporal). What publish did
  not price (a listing published before #6922, a failed start, a run that ended with no
  price) the housekeeping sweep does (#7665, `warm_unpriced`, `WARM_LISTINGS_SWEEP`, both
  Schedules, behind `WARM_LISTINGS_PATCH`): a published listing, template or file, whose
  default choices have no `done` row gets its default run (`restart=False`, which joins an
  open one), at most `WARM_SWEEP_BATCH` (2) open at once. It keeps no table: a listing whose
  newest default run Temporal holds started since its `updated_at` is left alone, so one
  with no price to find is tried once per version and again only past Temporal's
  retention. `SCADBUDDY_STOREFRONT_WARM_PRICES` (a bootstrap field, on by
  default, off in the tests' settings; `tests/api/test_storefront_warm_prices.py` turns it
  on) switches all three.
- A customer's own models (#6133, spec 2026-11-13; migration
  `20261113T1547Z_storefront_customer_models.sql`): `orders/storefront/model_requests.py`,
  CRUD area `models`, the edge's `POST /api/store/v1/uploads` and `…/draft/models`. The files
  never pass through ScadBuddy (#5295): `presign_uploads` writes one `storefront_uploads` row
  per file and answers a presigned PUT of `<prefix>/staging/<id>` (`store/s3.py`
  `presign_put`, a Signature V4 client of its own so `content-length;content-type` are
  signed, 15 minutes); the browser PUTs straight to the bucket. `add_model_request` claims the
  uploads (each the visitor's and unclaimed, frozen by a server-side copy with a SHA-256
  checksum to `<prefix>/staging/<id>.<nonce>.frozen`, a nonce per claim attempt, which no
  presigned URL names, whose `HEAD` must be exactly its declared size; its key, ETag and
  SHA-256 kept in `storefront_uploads.frozen_key`, `frozen_etag`, `frozen_sha256`; a losing
  or refused attempt deletes its copies, `_drop_losers`; the writable original
  deleted after the commit; no byte read; the check and the import read only the copy) and adds a `request` item, its `order_item_model_requests` row (the colours asked
  for) and its `order_item_sources` (files `checking`; links as text only, typed by
  `orders/customer_links.py`: `makerworld` `open`, any other print link `manual`, a purchase
  `pending`), in one transaction. Caps (`storefront/wire.py`): 256 MiB a file, 20 files, 10
  print links, 5 purchase links, 1 GiB a request. The edge's presign takes the design
  requests' `UploadAllowance` and Turnstile action `model`, and so does the edge's
  `…/draft/models` when it names no upload (links only); both are 404 `requests_disabled`
  while requests are off; the page's CSP names the bucket
  in `connect-src` from `GET …/uploads/config` (`storefront/upload_origin.py`
  `UploadOrigin`, a bare origin only). The S3 store is required (503 `storefront_needs_s3`).
  Each upload has a watcher, the workflow `StagedFile` (`workflows/staged_file.py`, `library`
  queue, id `staged-file:<upload id>`, AUTO_UPGRADE as `VersionedStagedFile`, so a change to
  its commands goes behind `workflow.patched`), which owns the file's life. The presign
  starts it before it answers any URL (`staged_files.watch`; a failed start is 503
  `uploads_unavailable`, no URL, the new rows dropped). Its one activity,
  `staged_file_step` (`orders/storefront/staged_files.py` `step`), reads the file's state
  under the order's lock and cleans it up when due, in the same transaction, then deletes
  the object and its preview: a slot never claimed `UNCLAIMED_GRACE` (1 h) past its URL's
  expiry, a claim whose line is gone, a claimed file of a cart not submitted `STAGING_TTL`
  (72 h) after its claim (its source reads `refused`, `EXPIRED`), a declined file, and a
  file of a submitted order cancelled or closed `ENDED_GRACE` (30 days) before (#6164; its
  source reads `declined`, `ENDED`; a reopen within the grace clears `cancelled_at` and
  `closed_at`, so the file waits again). A live submitted order's file has no deadline. The routes signal it after their commits
  (`staged_files.poke`: `claimed`, `unclaimed`, `submitted`; an order's cancel and close
  `closed`, its reopen `retry`), but the database is the truth,
  so a lost signal costs time, never a file; the step retries with no limit.
  `sweep_staged` (in the storefront drafts sweep) is only the backstop: a staging object no
  row names past `ORPHAN_AGE` (1 day) is deleted, and a row that old whose watcher is not
  running gets one started again, and a file source still `checking` past `CHECK_STALE`
  (1 h) whose check is not running gets its check started again, each counted in
  `scadbuddy_staged_files_repaired`. A pass checks at most 1000 rows and 1000 waiting sources (`SWEEP_PASS_BATCHES`)
  and the next goes on from there.
  The check (#6133 PR 2, spec §7) runs in the intake worker, `python -m
  scadbuddy.intake_worker` (`intake_worker/`), which holds no database secret or KEK and
  refuses to start with one (`settings.py` `FORBIDDEN_ENV`); its worker process imports no
  database code (`tests/intake_worker/test_worker.py`). The claim starts one
  `CustomerFileCheck` per file source on `temporal_task_queue_customer_files`
  (`orders/storefront/intake.py` `start_checks`, best effort; the backstop above). Its
  activity reads the staged file through the CRUD routes of caller `intake` (area
  `sources`, `api/crud_intake.py`: a presigned GET, a presigned PUT of the preview, the
  verdict; the GET is of the frozen copy, `If-Match` its ETag), checks it in a child process
  (`child.py`: `RLIMIT_AS`, non-dumpable, started by its launcher `confine.py`: non-dumpable,
  new user, network, mount and PID namespaces (the parser forked as PID 1 with
  `PR_SET_PDEATHSIG`, `/proc` under a tmpfs), the spool under a tmpfs with the box bind-mounted inside it,
  `PR_SET_NO_NEW_PRIVS`, a seccomp filter, then `execv` as a non-root uid, which clears every
  capability; a timeout, its own process group; `check.py`: the kind by content, the zip's
  directory, the read within the read budget) and posts `ready`, `refused` or, once its
  attempts are spent, `failed`. The worker is non-dumpable from its start (`hardening.py`).
  `SCADBUDDY_INTAKE_SANDBOX` is required (no default): `true` runs the child in the intake
  sandbox, a Deployment of its own (`python -m scadbuddy.intake_worker.sandbox`, `sandbox.py`;
  no ServiceAccount token, proof or secret but the RPC token, its own `emptyDir`, nothing
  shared with the worker's pod; it exits 2 with any file under `/var/run/secrets/`,
  `SECRETS_DIR`),
  never in the worker's, and needs `SCADBUDDY_INTAKE_SANDBOX_URL` (a plain `http://` URL of
  its Service); only the dev-only `unsafe-local` runs it in the worker's container. The
  worker hands each file over HTTP (`POST /check` on `SCADBUDDY_INTAKE_SANDBOX_PORT`,
  default 8090; the body the file, the request JSON in `X-Intake-Request`, whose `kind` is `model` or `pdf_text`; the answer
  binary-framed: `X-Intake-Verdict-Bytes` bytes of verdict JSON, then the preview PNG; the
  wire format and every cap in `runner.py`'s docstring). Each check carries the RPC token,
  `Authorization: Bearer <token>`: both processes read it from
  `SCADBUDDY_INTAKE_SANDBOX_TOKEN_FILE` (`runner.read_token`; the Secret
  `scadbuddy-intake-sandbox-rpc`, mounted outside `/var/run/secrets/`) and refuse to start
  without a file, with an empty one or a token under 32 bytes. It authorizes calls to the
  sandbox only, so it is the one secret the sandbox may hold. The sandbox compares it with
  `hmac.compare_digest` and answers 401 before it reads the body, then closes. A request's
  head and whole body arrive within `sandbox.REQUEST_DEADLINE` (60 s) or the sandbox drops
  it and frees the slot. Its NetworkPolicy admits only the worker's pods, and the worker
  reads every answer as untrusted (`runner._read_answer`: the echoed `X-Intake-Id`, each length within
  its cap, the verdict validated by `parse_verdict`, the PNG signature and `IHDR` checked).
  The sandbox fails closed: it runs the launcher with `--strict` (a refused step is exit
  126, no parse) and exits 3 at start when its probe is refused (`probe_isolation`); the
  worker counts failed calls, `scadbuddy_intake_sandbox_failed_total` by `reason`.
  One tenant per pod: the worker and the sandbox each run one check at a time,
  fixed (a second request is 503, which the worker tries again for up to `BUSY_WAIT`), and
  the sandbox kills any process of an earlier check before the next (it is the child
  subreaper; one that survives makes it exit 4); scale with replicas. Each check gets a
  fresh `box/` (0700, the upload made `O_EXCL | O_NOFOLLOW`), removed after it; a client
  that goes away, or the timeout, kills the child's group. The RPC tests are
  `tests/intake_worker/test_sandbox.py`. The
  API stores the preview as opaque bytes, `customer-preview-<sha256 of the preview's bytes>`
  (never the worker's reported hash), held by the source
  (`blob_refs` holder `order_item_source`; the trigger of
  `20261114T0603Z_intake_worker.sql` drops it with the source). The worker is not
  versioned: a change to `intake_worker/workflow.py`'s commands goes behind
  `workflow.patched`.
  `S3ContentBackend.sweep_unrecorded` never touches `staging/`.
  Purchases, the handling fee and the gate (#6133 PR 3, spec §10; migration
  `20261114T1156Z_order_purchase_charges.sql`): `ChargeKind` gains `purchase` and
  `handling`; `order_charges.purchase_link_id` (UNIQUE, FK to `order_item_sources`) is
  set exactly on a `purchase` row (`order_charges_purchase_link`), and an order has at
  most one `handling` row (`order_charges_handling`). Only the lifecycle writes them:
  `Lifecycle.record_purchase` (one transaction under the order's lock: a cost entry on
  the link's item, kind `material` or `other`, source `purchase:<source id>`, or with
  `invoice_line_id` no entry, the source naming the line link's `invoice_line:<line id>`
  entry (`invoice_line_not_linked`, `invoice_line_taken`); a `purchase` charge of the
  entry's amount (with `invoice_line_id`, `amount_minor` when given) labelled `purchase_label`; the source `recorded` with both ids; `_rehandle` and `_retax`; the audit row `purchase.recorded`;
  a second record of a recorded link with the same amount and cost kind writes nothing,
  one that differs is `purchase_recorded`), `update_purchase` (the entry and
  the charge together, or only the charge for an invoice line purchase,
  `purchase.updated`) and `decline_purchase` (the charge removed, and the entry unless it
  is an invoice line link's, the source `not_needed` with `shop_note`,
  `purchase.declined`; a second decline writes nothing). All three work only while `draft` or `quoted` (`purchase_locked`), never on
  a cart; record refuses a `not_needed` link (`purchase_not_pending`), update one not
  recorded (`purchase_not_recorded`). A cost entry with a `purchase:` source is neither
  removed nor added by hand (`purchase_cost_linked`), nor is one with an `invoice_line:`
  source (`invoice_line_cost_linked`), and its item's delete is
  `item_has_entries`, whose text names the decline. The handling fee is
  `money.handling_minor`: Settings › Shop › Orders' `orders_purchase_fee_flat_minor` per
  recorded purchase (only for an order in `orders_currency`) plus
  `orders_purchase_fee_percent` (0 to 100, two decimals) of their sum, rounded half up
  once, the row removed at 0; both settings are env-seeded and live, and neither the
  purchases nor the fee are in the auto tax's base. A change to either setting reprices
  no order by itself: an order's `handling` row follows it at that order's next record,
  update or decline. The gate `_no_pending_purchase`
  (`purchase_pending`, 409, the problem's `sources` and `items` name the pending links)
  counts only links of items not `cancelled` (`store.py` `pending_purchases`; a reopen
  brings the link back) and refuses `_accept_quote` (every caller), `_accept_order` (so `_accepted_by_the_last`
  writes `order.accept_skipped`) and a `balance` payment request; a `deposit` request
  is not gated. The customer's order view offers no accept while one is pending, and
  no answer to a `together` item's design, whose accept accepts the quote too
  (`order_page.py` `_Rows.purchase_pending`). Routes `api/order_purchases.py`: `GET
  /orders/{id}/purchases`, `POST …/purchases/{source}/record` (201, 200 for a repeat),
  `PATCH …/purchases/{source}`, `POST …/purchases/{source}/decline`, the three writes
  each under `_run_linked`; no `Idempotency-Key` (the `purchase:` source and the link's state make
  a repeat safe). Agent `order_purchases` (read), `order_purchase_record`,
  `order_purchase_update`, `order_purchase_decline` (write). A design request takes up
  to `MAX_PURCHASE_LINKS` things to buy too: the multipart part `purchase_links`, a JSON
  list of `{url, note}` that both sides read with `storefront/uploads.py`
  `checked_purchase_links` (`too_many_links`, `link_invalid` with `index`, also for a
  lone surrogate, `draft_body_invalid`); the CRUD side holds each link to `checked_link` and stores it
  as a `pending` `manual` purchase source (`model_requests.checked_purchase_links`,
  `insert_links`).
  The UI's routes (#6133 PR 4, spec §4.3, §7 "Serving the preview", §10.5, §11): a
  preview is served only by a route that sends `storefront/wire.py` `PREVIEW_HEADERS`
  (`image/png`, `inline`, `nosniff`, `private, no-cache`), never a presigned URL; the
  CRUD side reads it (`intake.read_preview`, capped at `MAX_PREVIEW_BYTES`) and the edge
  streams it (`routes.py` `_relayed_preview`, any refusal a 404 with no body). The cart's
  is `GET …/draft/sources/{id}/preview` (the visitor's unsubmitted cart only,
  `intake.draft_preview`); the order page's is `POST …/order/sources/{id}/preview` with the
  reader in the body (`order_page.preview`). `GET …/models/colours` lists the price book's
  filaments with no price (the edge keeps `FILAMENT_FIELDS`). Submit refuses a cart with a
  refused or expired file, 409 `model_file_refused` with `sources` (`submit.py`
  `_no_refused_file`). The customer's view gains `charges` and `items[].sources`
  (`CustomerSource`; `customer_reason` only for `ENDED`, `order_page.CUSTOMER_REASONS`). The
  back office: `api/order_sources.py` (`…/sources/{source}/preview`, `/download` (a
  presigned GET of the frozen copy, 5 minutes, an attachment), `/check`
  (`Lifecycle.recheck_source`, then `intake.start_checks`), `/decline`
  (`Lifecycle.decline_source`, then `poke` `declined`) and `/retry-import`
  (`Lifecycle.retry_import`, then `poke` `retry`); no `Idempotency-Key`, a repeat writes
  nothing). `GET /orders/{id}` adds `sources` (`OrderItemSource`, `OrderStore.item_sources`,
  with `import_stuck` and the reason `models.py` `IMPORT_STUCK`, an hour past the submit)
  and `model_requests`; `GET /orders` takes `own_model`, `purchase_pending` and
  `import_stuck`. Agent `order_item_source_decline`, `order_item_source_check_again`,
  `order_item_source_retry_import` (write); the preview and download are the page's
  (`coverage.ts`).
- Storefront accounts (#5283, spec 2026-11-02 §5.2): `orders/storefront/accounts.py`, a
  passwordless sign-in on the caller's connection (migration `…_storefront_accounts.sql`).
  - `request_code` makes a sixteen-character code from `CODE_ALPHABET` (Crockford's
    base32 less `0` and `1`), shown `XXXX-XXXX-XXXX-XXXX`; `verify_code` reads it with
    case, spaces and hyphens ignored. It does the same for every address, whether or not
    an account exists (enumeration-safe). Only a salted sha256 is kept. A code dies only
    when used or after an hour (`CODE_TTL`); wrong guesses never spend it, and a correct
    live code signs in from any client. No address can be locked: requests are limited
    per address and client (3 an hour) and per client (10), wrong guesses per client and
    address (20 an hour) and per client (200), never per address, and a client is
    `core/proxies.py` `client_key` (IPv4 address, IPv6 /64), so one guesser on a shared
    network does not stop sign-in at other addresses. The mail cap is 20 live codes per
    address: past it `request_code` returns None, raises nothing, and the caller answers
    as usual and sends no mail; the refused request still counts toward the client's
    limits (a used, expired row). A full cap
    means 20 live codes in the owner's inbox, and a sign-in marks them all used, freeing
    it. `verify_code` always makes 20 compares, padding with a dummy digest. The bound is
    the code (about 10^-17 an hour per address; the arithmetic is in the docstring).
    `request_code` and `verify_code` each hold transaction locks on the client, then the
    address, so call them in a transaction. The verify route takes Turnstile
    (`sign_in`) whenever a site key is set, and the code route takes it (`sign_up`).
    `POST …/account/code` (`api/crud_storefront.py` `account_code`; the edge sends it
    once, with no retry) answers 204 for every address: one with an account, one with
    none, and one past the mail cap. Only when `request_code` made a code does it queue a
    `sign_in_code` mail (`queue_mail`) in the code's own transaction, with the link
    `{storefront_public_url}/account/sign-in#code=<code>`, and kick the sender after the
    commit; with no `storefront_public_url` it queues none and logs it. An address that
    is not one is 422 `account_body_invalid`, and a client past its limits is 429
    `sign_in_limited`; neither depends on an account.
  - `verify_code` makes the account at the first sign-in. It links the one unarchived
    customer with that email contact, else makes a new customer. It joins a visitor of no
    account, rotates the session (the old row is deleted), and stores only the 256-bit
    token's sha256.
  - What an account sees is `orders_of_account`: its visitors' orders plus `attach_order`'s.
    The order page attaches an order whose link was opened while signed in, in its own
    transaction, and only for an explicit view (never the view that answers a write). A
    link-made `storefront_account_orders` row holds its link's id (`link_id`, FK with
    ON DELETE CASCADE); a submit's row has none. `attach_order` is INSERT … ON CONFLICT
    DO NOTHING, so a row is never changed: a submit row always wins. `revoke_order_links`
    deletes the link-made rows of the links it revokes, in its transaction; a later view
    through another live link attaches again. Only a revoke removes such a row, never an
    expiry. `/o?order=<id>` also needs a submitted order: a cart is the same empty 404.
  - Old code and failure rows are pruned as new rows are written, and every expired
    session at each sign-in. There is no sweep. The visitor sweep keeps a visitor that
    joined an account.
  - The routes: the edge's `storefront/accounts.py` keeps the session in the
    `sb_session` cookie (`s1.<token>.<mac>` under the edge's cookie key; HttpOnly,
    Secure, SameSite=Lax) and sends its token as `X-ScadBuddy-Store-Session`. On the
    CRUD side, area `accounts` (`api/crud_storefront.py`): `store_account` resolves the
    session, never from a body. Submit takes the account from it (the edge sends the
    cookie's session on): the order takes the account's customer, makes none (unless the shop archived that
    customer: then it makes a new one and the account links to it; the account's row is
    locked first, then the customer's, so two submits at once make one), and is
    attached to the account (`attach_order`); a cart whose visitor joined another account
    is 404 `draft_not_found`. The order page takes it too (`/o?order=<id>`, `order_page.ByAccount`).
    `POST …/account/verify` (Turnstile `sign_in` at the edge, sent once with no retry)
    answers the new token in that header only, never in a body. `POST …/account/sign-out`
    deletes the session, and the edge also gives the browser a new visitor. When the CRUD
    side does not answer, the edge still signs the device out but answers 503
    `sign_out_incomplete`, and `storefront/sign_out.py` `SignOutRetries` tries the
    revocation again in the background: five tries over about ten minutes, each logged,
    from an in-memory queue of at most 1000; every give-up is logged. When the queue is
    full, nothing is queued and the 503's text says the session ends on its own instead.
    An edge restart drops the queue, and such a session ends at its expiry (30 days). A code is single-use: a sign-in whose answer is
    lost spends it. `GET
    …/account` answers the account's email or null, and `…/account/orders` lists
    submitted orders only, with no cost or note.
- `backend/scadbuddy/payments/` — the payments seam (#4957, epic #4962, spec
  `2026-11-02-storefront-design.md`, plan `2026-11-07-storefront-phase-2-payments-deposits.md`):
  a payment request asks the customer for money through a provider's hosted page, or by
  hand with no provider. `models.py` (`PaymentRequest`, the storefront's shape with no
  `provider_ref`; `PaymentRequestView`, the back office's; `ProviderEvent`), `store.py`
  (SQL in the caller's transaction; `open_requests_for_order`), `provider.py` (the
  `PaymentProvider` protocol, `Verified`: `verify`'s account label and, when the account
  takes one currency, that currency, `BadSignatureError`, `ProviderError`), `registry.py` (the
  offered providers; the fake one only with the bootstrap
  `SCADBUDDY_PAYMENTS_FAKE_PROVIDER`), `fake.py` (`signed_event` for tests and dev),
  `stripe.py` (#4958: a request is a Checkout Session; `Stripe-Signature` checked by our
  own code, no SDK; the facts it rests on, each with its Stripe link, are its docstring),
  `paypal.py` (#4959: a request is an Orders v2 order to capture; `CHECKOUT.ORDER.APPROVED`
  is the `approved` event, and ScadBuddy captures it (`CapturingProvider.capture_request`):
  under the order lock the lifecycle moves an open or failed request of an order that
  still takes money to `pending` and commits, then `Payments._capture` calls PayPal with no
  lock held; a capture PayPal refused or declined puts the request back to `failed` in a
  second transaction (`Lifecycle.capture_failed`), and one whose outcome is unknown (no
  answer) leaves it `pending` and keeps the event's row, so PayPal's retry reads `replayed`
  and captures again under the same key, only for the approval that last moved it to `pending` (named on that audit row,
  `Lifecycle.approval_pending`) and
  never on an order ended since. When PayPal stops retrying, the
  `housekeeping_settle_payment_captures` sweep (both Schedules, behind its patch) calls
  `Payments.settle_captures`: the requests an approval moved to `pending`
  (`capture_pending_at`, set by `mark_capture_pending`, cleared once the request leaves
  `pending`) whose wait is over (`captures_due`: `CAPTURE_SETTLE_FIRST_MINUTES` after the
  approval or the last read, doubled per unknown read, at most a day; claimed `FOR UPDATE
  SKIP LOCKED`), read with no lock held (`CapturingProvider.read_capture`). A capture
  found is recorded through `record_provider_event` (keyed `capture:<id>:<kind>`, so a pending read and a later paid one are two events; a later webhook
  writes no second payment, matched by the order) and its closes run, and one that leaves
  the request `pending` (`currency_mismatch`, `ignored`, `unmatched`) counts as an
  unknown read; a pending one is read once a day (`CAPTURE_DAILY_ATTEMPTS`), not
  counted, and is `failed` (`capture_pending_unsettled`) once `capture_pending_at` (the
  latest approval, or the backfill's run) is `CAPTURE_PENDING_GIVE_UP_DAYS` (30) old; a request whose settling raises is logged and counted, and
  the batch (`CAPTURE_SETTLE_BATCH`, 4) goes on; an `APPROVED` order with no capture is captured again under the approval's
  key once `Lifecycle.recapture_key` says, under the order lock, that the order takes money
  (else `failed`, reason `order_not_taking_money`); a voided order, a refused capture, or
  `CAPTURE_GIVE_UP_ATTEMPTS` unknown reads (`capture_unsettled`) mark it `failed`. The capture's events record the money.
  An approval whose webhook never arrives (#8676, ORD-2026-26) is read at PayPal
  (`CapturingProvider.read_approval`: an `APPROVED` order ScadBuddy made with no capture,
  keyed `approval:<order>:<hash of update_time>`), recorded and captured as the webhook's
  would be, and its capture read back (`Payments._take_approval`): by the same sweep after
  its captures (`read_approvals` over `approvals_due`, the open and failed requests
  `APPROVAL_READ_FIRST_MINUTES` after they opened, doubled per read up to a day, for
  `APPROVAL_READ_GIVE_UP_DAYS`, `APPROVAL_READ_BATCH` a run, the requests never read first, the
  oldest first, then every other one by its due time, the earliest first, so a read
  request's wait is bounded, #8992; migration
  `…_payment_approval_reads.sql`), and by the storefront's return page (`/o?token=<PayPal
  order>`, edge `POST /pay/return`, CRUD area `pay-return`, `Payments.settle_return`): only
  a submitted storefront order's request (`storefront_request_by_ref`, checked before any
  claim or call), at most once in `APPROVAL_RETURN_COOLDOWN_SECONDS` (`claim_approval_read`),
  the approval's read and its capture each tried `RETURN_TRIES` times (the capture under its
  idempotent key), the capture read back once, the page answered after
  `RETURN_BUDGET_SECONDS` while the work goes on. `GET /payments/providers/{id}/webhook`
  is Settings' webhook address: the storefront's (else the back office's) origin and
  `/api/v1/payments/webhooks/<id>`, beside the URL PayPal holds for the stored webhook id
  (`registered_webhook_url`). Each
  webhook is checked by PayPal's verify-webhook-signature call with the raw body; the
  OAuth token is cached in memory, never stored; a cancel ends open and failed requests
  (`CAPTURABLE`) and marks the order's `custom_id` as defence in depth (a failed mark is
  tried again by the housekeeping sweep below, with a backoff); the facts, each with its
  PayPal link, are its docstring),
  `square.py` (#5666: a request is a quick-pay payment link and its reference is the link's
  Square order id, which each payment carries; `x-square-hmacsha256-signature` checked by our
  own code over the notification URL setting and the raw body; a cancel finds the order's
  link by listing the links and deletes it; a payment is `paid` under Square's event id each
  time it is told, and its fee comes from `processing_fee`; only an ACH payment's `PENDING`
  and `FAILED` move the request, a declined card leaves it open, and a payment or refund
  with no order is `other`; `verify` gives back the location's currency; the facts, each with its Square
  link, are its docstring),
  `venmo.py` (#4960: once `PAY_PAGE_READY` flips (#5283 phase 4 built the storefront's `/pay#<token>`
  page; the flag stays false until its PayPal sandbox measurement is made), a USD PayPal request from a shop with the `venmo`
  setting on will link to it; until it is on no link is rewritten and a connect with `venmo`
  `on` is `VenmoPageMissingError`, 409 `venmo_page_missing`, while a connect that leaves
  it out takes `off` (`ProviderField.default`; `ProviderField.unavailable` makes the form
  show `on` disabled, with why). Only the token's sha256 is kept, in
  `payment_requests.pay_token_hash`, read while the request is open or failed (not
  pending), dropped when it is paid, cancelled or expired, or linked again
  without one; `venmo_checkout` is what the edge's CRUD route reads,
  `POST /api/v1/internal/crud/storefront/pay/checkout` (`api/crud_storefront.py`, area
  `pay`, the token in the body, a bare 404 for None); a Venmo-funded capture is
  `ProviderEvent.method` `venmo`, and one whose order PayPal does not answer is recorded
  with no method),
  `credentials.py` (`PaymentCredentials`: the shop's account per provider, the secret
  sealed with `core/secrets.py` under AAD `payment_credentials:<id>:<provider>`; without
  a KEK `connect` raises `KekMissingError`, which `api/payments.py` answers 409
  `kek_missing`), `service.py` (`Payments`, what the routes call; `connect` refuses an
  account whose `Verified.currency` is not the shop's `orders_currency`,
  `CurrencyMismatchError`, 409 `currency_mismatch`, #5666, and keeps it on the row,
  `payment_credentials.currency`, given back as `ProviderStatus.currency`; Settings › Shop ›
  Payments warns when `orders_currency` moved away from it since, and the settings
  route does not refuse that move; a provider whose account takes one currency
  (`PaymentProvider.reports_currency`, Square's) with a row of no currency, connected
  before it was kept, is asked to reconnect; such a provider whose `verify` names no
  currency is refused, `CurrencyUnknownError`, 409 `currency_unknown`) and
  `component.py` (`PAYMENTS`, which reads `ORDERS`; `PaymentsDep`). Tables
  `payment_requests`, `payment_events` (one row per provider and event id, so a replayed
  webhook records one payment; no body column) and `payment_credentials`, plus
  `order_payments.provider` and `.payment_request_id` (migration `…_payments_seam.sql`),
  all on the orders pool. The lifecycle (`open_payment_request`, `cancel_payment_request`,
  `set_request_link`, `record_provider_event`, `add_payment(payment_request_id=…)`) writes
  the rows under the order's lock, with an audit line for each but `set_request_link` (the
  link is the provider's, not a person's decision). A named provider's credential row is
  held `FOR SHARE` while a request opens, so a disconnect waits and then refuses; a
  default provider no longer offered (`Lifecycle.offered_providers`) is no provider. A
  provider is called only after
  that commit (`Payments.link`), with the request id as its idempotency key, and a
  failure stays on the open request as `link_error` (`POST …/payment-requests/{id}/link`
  retries). A provider's `paid` event with a fee writes a `payment_fee` cost entry,
  `source` `payment:<payment id>`, in the payment's own transaction (job cost spec
  §4.4); a manual payment writes none. A `fee` event (#4958, Stripe's balance transaction made after the
  payment) writes the same entry later, once (`_late_fee`, under the order lock, on the
  unique `(order_id, kind, source)` index); one that arrives before its payment is
  `EventTooEarlyError`, which writes nothing and answers 503, so the provider sends it again,
  only while the request is open or pending and the event (`ProviderEvent.created_at`) is
  younger than `FEE_RETRY_WINDOW` (24 hours); after that it is recorded as `ignored`. A
  `paid` event for a request on which this provider already recorded its payment (same
  provider, request and reference, `Lifecycle._provider_payment`, whatever the request's
  `payment_id`) writes no money; with a fee it writes that payment's fee once (#5666:
  Square adds the fee in a later update). A `pending` event (a bank debit on its way)
  moves an open request to `pending`, and `failed` moves an open or pending one to
  `failed`; neither writes money, a pending request is never cancelled or closed by a
  manual payment, and refuses its order's cancel (`payment_in_flight`). A disconnect is
  refused while a request is pending or failed: a failed one holds its provider until it is
  cancelled (#4959; PayPal's page of a failed request can still be approved, and
  `ProviderStatus.reapprovable` says so, which the order page's note reads). A cancel (of
  the request or its order) ends a `failed` request as well as an open one, and asks its
  provider to close its page too (Stripe's `cancel_request` reads a completed session as
  closed). A `refund_failed`
  event (#5681; Stripe sends it for every `failed` or `canceled` Refund) names the
  refund's event id (`ProviderEvent.reverses`, kept on its `payment_events` row). When
  that refund was recorded, it writes a positive payment that cancels the refund's row,
  with the amount, provider, request and reference of that row, never the event's
  (`Lifecycle._reverse_refund`). When the refund was not told yet, the failure is kept
  at once as `ignored` (no payment, no retry, no `OrderChanged`), and the refund told after it is
  `ignored` (`payments.reversed_by_failure`), so the two cancel out in either order. A
  refund told without money is `ignored`; no request's status changes. `parse_webhook` is
  async and may call its provider once the signature holds; a failed call is
  `ProviderUnavailableError`, a 503 that records nothing, so the provider sends it again. Routes: `api/order_payments.py`
  (`/orders/{id}/payment-requests`, and the deposit, waiver and shipping-option routes of
  #5281 above), `api/payments.py` (`/payments/providers`; connect,
  disconnect and the default are `PERSON_ENDPOINTS`) and `api/payment_webhooks.py`
  (`POST /payments/webhooks/{provider}`, the one public back-office route: raw body at
  most 256 KiB, a bad signature 400 with no event or money written, the actor `provider`
  `payment:<id>`). A failed webhook keeps only a fixed category on its credential row
  (`last_webhook_error`: `signature`, `provider_unavailable` or `handler_error`, and
  `last_webhook_error_at`; #5684; a failure to write it is logged, never raised over the
  webhook's own), never a
  provider's text; the same category stamped within `WEBHOOK_ERROR_QUIET` (60 s) is not
  written again (one conditional UPDATE), so a flood of unsigned POSTs writes once a
  minute. The trade-off: a same-category failure skipped inside the window after a
  success began keeps the older stamp, so that success clears it; the next failure after
  the clear is written at once. An `EventTooEarlyError` (a late fee within `FEE_RETRY_WINDOW`) is a
  bounded wait, not a failure, and keeps none. The next success clears it only when the
  failure is older than that success's start; both times are the database's
  `clock_timestamp()` (`PaymentCredentials.now`), never a replica's clock. A reconnect
  clears it; Settings shows it
  (`components/settings/WebhookError.tsx`). No route, log, problem or audit row carries a secret.
  Every delivery to a provider ScadBuddy offers is kept (#8675, `payments/deliveries.py`,
  migration `…_payment_webhook_deliveries.sql`), whatever the route answered: a row of
  `payment_webhook_deliveries` (provider, time, body length, the signature's verdict
  `WebhookReceipt`, the answer, the event id and its `payment_events` row) and, as a `webhook`
  blob held `(payment_webhook_delivery, <id>)`, the exact body and every header in order,
  sealed under the KEK (`seal_secret_bytes`, AAD `payment_webhook_deliveries:<id>:<provider>`).
  The row is written first, `pending`; a delivery whose signature did not hold is counted and
  written under the provider's transaction lock, so at most `UNVERIFIED_PER_HOUR` of them keep
  a body (`limited` past it). No KEK, the local store, a failed or slow put
  (`STORE_TIMEOUT_S`), a 413 or a provider not connected keep the row with no payload and say
  why (`payload_missing`); keeping never changes the answer. The activity sweep prunes rows
  past the stored setting `payment_webhook_retention_days` (30) with their holds. `GET
  /payments/webhook-deliveries`, `…/{id}` (the headers) and `…/{id}/body` (the bytes) are
  gated in the handler: a person's own session, or an agent's when the stored setting
  `payment_webhook_readers` (only a person changes it) is `people_and_agents`; else 403
  `person_only`.
  A provider payment keeps the provider's details (#8685, `orders/models.py`
  `PaymentDetails`, migration `…_payment_provider_details.sql`): the ids, the payer, the
  status, gross, fee and net, the times, the invoice and custom ids, Stripe's receipt link
  (PayPal documents no transaction link). An adapter puts them on its event
  (`ProviderEvent.details`: PayPal's `_details` from the capture and its order's payer,
  Stripe's from the session, its Charge and the balance transaction); the lifecycle writes them
  with the payment and lays a later telling's over them (`OrderStore.add_details`: a field
  told replaces, one left out is kept). Each answer to a capture (`capture_request`'s
  `answers`, `Payments._captured`) is kept sealed as a delivery is, in
  `payment_provider_answers` (`WebhookDeliveries.keep_answer`, AAD
  `payment_provider_answers:<id>:<provider>`, held `(payment_provider_answer, <id>)`, pruned
  with the deliveries), and its details go on the request (`payment_requests.provider_details`,
  `store.add_request_details`) and the request's own provider payment (found by its provider,
  request and reference, never by `payment_id`, which may name a payment by hand); the payment
  that pays a request starts from them. `GET /payments/order-payments/{id}/payloads` (gated as
  the deliveries are) opens the capture answers and the deliveries behind one payment
  (`for_payment`), headers and JSON keys that name a credential or a signature masked
  (`SECRET_NAME`); a body that is not JSON is shown as text with its secret-named pairs masked
  (`masked_text` names the shapes), a JSON subtree deeper than
  `deliveries.py` `JSON_DEPTH_MAX` is replaced with `TOO_DEEP`, and a body too deep to parse
  is not shown (`unavailable` `too_deep`).
  A provider's page to close (#5700): `store.set_request_status` is the one place that
  marks it, setting `payment_requests.close_pending_at` when a request with a
  `provider_ref` is cancelled, or paid by a payment that is not its own provider's (by
  hand, or another request's payment that cleared the balance); its own provider's
  payment clears the mark. After the commit, a cancel and a manual payment close the
  pages they marked (`Payments.cancel_request`, `cancel_order`, `add_payment`); a
  webhook's payment hands its closes to the route's `BackgroundTasks` (`handle_webhook`
  `after`), so they run once the answer is sent. `Payments._close_page` clears the mark once the
  provider confirms (`close_confirmed`) and counts a failed try (`close_failed`:
  `close_attempts`, `close_tried_at`), each only while the request still holds the
  reference it tried. The `housekeeping_retry_payment_closes` sweep (both Schedules, behind
  its patch) calls `Payments.retry_closes`: up to `CLOSE_RETRY_BATCH` marked pages whose
  wait is over (`closes_due`: `CLOSE_RETRY_FIRST_MINUTES` after the mark or the last try,
  doubled per failed try, at most a day), claimed `FOR UPDATE SKIP LOCKED` with
  `close_tried_at` stamped as they are taken, so the two Schedules' runs never try one
  page at once (a sweep that dies between the claim and `close_failed` leaves the page
  waiting one full backoff with no try counted, on purpose). The first try, at or after
  the `CLOSE_GIVE_UP_ATTEMPTS`th (10; the tenth comes about 66.5 hours, 2.8 days, after
  the cancel), that finds the provider not connected gives the page up
  (`close_abandoned_at`); any other failure is tried again at most a day apart. Connecting the provider again (`PaymentCredentials.connect`,
  `resume_closes`) starts its marked pages' tries over, given up or not, and a new or
  cleared mark (`set_request_status`) clears the give-up and the tries. It never runs the
  lifecycle again. The order page says "Close not yet confirmed" while the mark stands,
  and "Could not close; close it at <provider>" once given up, only while the mark stands
  (`PaymentRequests.tsx`). A page the provider made after its request was cancelled or
  paid by hand (`Payments.link`'s race) is kept with its `provider_ref`, no `hosted_url`,
  and the mark (`Lifecycle.set_request_link`, `store.set_request_link` `close_pending`),
  so the sweep retries it like any other. A late page whose reference another request
  holds names that request's live page: it is not kept, not marked and not closed.
  The shop's bank account through Plaid (#4961) sits beside the seam, not in it: Plaid
  opens no payment request, so it is not in `registry.py` and not a `payment_credentials`
  row. `payments/plaid.py` (the stateless Plaid calls: link token, public-token exchange,
  `/accounts/get` of the chosen account, `/item/remove`; keys in the `PLAID-CLIENT-ID` and
  `PLAID-SECRET` headers; the facts, each with its Plaid link, are its docstring),
  `payments/bank.py` (`BankLinks`, `PaymentsComponent.bank`: one `bank_links` row, the keys
  and the access token sealed under AAD `bank_links:<id>`, and in the clear only Plaid's
  ids and the account's name, type and mask; Plaid is called outside every transaction, and
  a link that lost a race, chose an account that is not checking or savings, or failed to
  store removes its Item at Plaid (the page sends Link's token with every chosen id, and
  `link` exchanges it before refusing none or several, `BankChoiceError`, so no Item Link
  made is left behind; Plaid not answering is `PlaidUnavailableError`, 503
  `plaid_unavailable`; a linked row with no access token is `AccessTokenMissingError`,
  whose unlink drops the link and keeps the keys, `TOKEN_MISSING`) (`bank_keys_changed` when the keys were replaced or
  forgotten meanwhile); new keys are refused while linked, `bank_linked`; two first saves
  at once meet on the `singleton` column and the second updates the first's row; every
  Postgres call of an async method runs in `asyncio.to_thread`; an unlink Plaid does not
  answer keeps the token, an unlink without the key file is 409 `kek_missing` and keeps
  the row (the file may come back), and one whose keys Plaid refuses
  (`plaid.KEYS_REFUSED`) drops the link here only and keeps the keys (`REMOVE_AT_PLAID`),
  while one whose keys are sealed under another key file deletes the row, keys and all
  (`KEYS_UNREADABLE`: remove the Item in the Plaid Dashboard, then save the keys again);
  either way `BankUnlinked.note` says what to do), routes `api/bank_link.py` (`/payments/bank`; every write in
  `PERSON_ENDPOINTS`), frontend `components/settings/BankAccount.tsx` and
  `lib/plaidLink.ts` (Link's script from `cdn.plaid.com`, which `api/static.py` `PAGE_CSP`
  allows with its frame and Plaid's two API hosts), mocks `src/mocks/features/bank.ts`.
  Tests replay `tests/payments/plaid_payloads/` (Plaid's sandbox examples) through respx.
  The deposit sync (`payments/deposits.py` `sync_deposits`) is the housekeeping sweep
  `housekeeping_sync_bank_deposits` (the sweep Schedule only, behind its patch, never a loop
  in the API): `/transactions/sync` from `bank_links.sync_cursor`, at most `MAX_PAGES` pages,
  the loop started again from its first cursor on a mutation during pagination (an update
  `MAX_PAGES` cut short keeps that first cursor in `sync_loop_cursor` for the next run); each
  open order's balance is read once per sync (`_Balances`); keys that will not open, or a
  link with no access token, set `sync_error` instead of failing every run; the cursor
  is stored only when the link and the cursor are still the ones it started from. Posted
  deposits on the linked account only, kept in `bank_deposits` with the bank's text masked
  (`mask`: every run of five or more digits, a run going on across single spaces or
  hyphens; an order number is a run too, and only the canonical `ORD-yyyy-n` of an
  order that exists is put back, `_existing`, with digits run on after it still masked; rows stored before that rule were re-masked by
  `20261109T1420Z_bank_deposits_remask.sql`, every order number and every run of four or more digits, counted as
  `mask` counts them, in `bank_deposits.description` and in the notes of the payment a confirmed
  deposit recorded; `order_events.detail` holds ids only) and suggested in `bank_deposit_matches`
  (`order_number`, or `amount`: the balance of an order past `draft`, made on or before the
  deposit's date); nothing is recorded. A Plaid failure keeps its `error_code` as
  `bank_links.sync_error`, which Settings shows. Unlink drops the Item's deposits but the
  recorded ones (`bank.py` `_drop_deposits`), which keep their warnings below, and every
  suggestion; nothing prunes a kept row while its payment stands.
  The order page (`api/order_bank_deposits.py`, `GET /orders/{id}/bank-deposits`; frontend
  `components/orders/DepositSuggestions.tsx`, mocks `src/mocks/features/orders/bankDeposits.ts`)
  lists an order's suggestions; "Record this deposit as payment" (`…/{tx}/record`,
  `deposits.record_deposit`) is `Lifecycle.add_payment` through `Payments.add_payment`,
  method `bank_transfer`, reference the transaction id, under the deposit's row lock, so a
  deposit is recorded once on any order (`deposit_recorded`; `deposit_currency` for another
  currency; `deposit_changed` when a sync changed its amount meanwhile); the lock is taken in the payment's own transaction (`add_payment`'s
  `on_insert`), so a confirmation holds one connection. "Not this order" (`…/{tx}/dismiss`)
  writes a `bank_deposit_dismissals` row (transaction id and order), kept apart from the
  Item's deposits, so a later sync, an unlink and a new link all keep it. Both are in
  `PERSON_ENDPOINTS`; a deposit already recorded (by `bank_transfer` and its reference) is
  never suggested again, after a new link too. A recorded deposit Plaid changed since is
  listed with `reason` `changed`, and one Plaid removed (its row kept, `removed_at`) with
  `removed`, each with `recorded_minor`, the sum of the order's `bank_transfer` payments
  whose reference is the transaction id, while that sum is not the deposit's amount (0 when
  removed), and only once the bank moved it (removed, or `changed_at`: set the first time a
  sync reads a new amount for a recorded deposit and kept, so a change back after the
  shop's correction warns again). Payments are never edited, so the page's warning asks the shop to
  record the difference with that reference, which clears it. A cancelled order takes no
  payment and shows no such warning; a removed row whose payment is gone is deleted by the
  next sync. A sync emits `order.bank_deposits` (`OrderBankDepositsChanged`,
  topic `order:<id>`) per order it suggested a deposit for, and per order of a recorded
  deposit whose amount it changed or that it removed, so an open order page reloads.
  Plaid's webhook (`POST /payments/bank/webhook`, in `PUBLIC_ENDPOINTS`; the link token
  names it from `storefront_public_url`, else `public_url`, `PaymentsComponent._webhook_url`, #7976) is checked by its
  `Plaid-Verification` JWT before it is read (`plaid.webhook_key_id`, `verification_key`,
  `verify_webhook`: ES256 only, a `kid` shaped as a UUID (`KID_SHAPE`) before Plaid is
  asked, `iat` at most 5 minutes old and at most `WEBHOOK_MAX_SKEW_SECONDS` (60) ahead,
  the body's SHA-256 compared in constant time; `BankLinks.handle_webhook`, which reads the
  `bank_links` row only after the key caches and the bucket, so a forged `kid` costs no
  database read or unseal); a bad one is 400 and changes nothing, a key Plaid could not
  give, or a link whose keys or access token cannot be read, is 503 (Plaid sends it
  again). Only a key that verified a webhook is kept by `kid`
  (at most `MAX_WEBHOOK_KEYS`, least recently used dropped first), and asked for again
  `KEY_RECHECK_SECONDS` (a day) after Plaid gave it; a key with `expired_at` set verifies
  nothing and is kept with the unknown ones; a `kid` Plaid does not
  have (`INVALID_WEBHOOK_VERIFICATION_KEY_ID`) is 400 and goes in a cache of its own for
  `UNKNOWN_KEY_SECONDS`, so forged `kid`s never evict a verified key. A `kid` in neither
  cache takes a token from `_KEY_LOOKUPS` (`KeyLookups`): the sender's bucket first (the
  address `relay_client` trusts, never a raw `X-Forwarded-For`), then the process's
  (a burst of `KEY_LOOKUP_BURST`); a refusal is 429 with `Retry-After`, which Plaid honours
  ([webhook retries](https://plaid.com/docs/api/webhooks/#webhook-retries)). A webhook
  whose `kid` is already being looked up waits for that lookup and takes no token.
  `SYNC_UPDATES_AVAILABLE` runs `sync_deposits` after the answer (`BackgroundTasks`), the
  sync's cursor check keeping it apart from the sweep's; an `ITEM` `ERROR` with
  `ITEM_LOGIN_REQUIRED` (or a sync that gets that code) sets `bank_links.login_required_at`
  and Settings shows "Reconnect": the link token is then for Link's update mode (the
  Item's `access_token`, no `products`; a linked row with no token is 409
  `access_token_missing`, never a fresh Link), and `POST …/reconnected` (person) clears it,
  with a `sync_error` that was `ITEM_LOGIN_REQUIRED`, and syncs after the answer;
  `LOGIN_REPAIRED` clears both too, and any sync that reads Plaid clears it. A webhook for another Item is `ignored`.
