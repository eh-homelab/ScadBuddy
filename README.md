# ScadBuddy

A self-hosted OpenSCAD customizer that sits next to [Bambuddy](https://github.com/maziggy/bambuddy):
pick a parametric model, fill in its parameters, preview the render, and send
the result to Bambuddy's library or print queue. It ships as one container
image built on `openscad/openscad:dev` with a Python backend and a React
frontend layered on. The design and the measured OpenSCAD behaviour it rests
on are in [`docs/superpowers/specs/2026-09-22-scadbuddy-design.md`](docs/superpowers/specs/2026-09-22-scadbuddy-design.md).

It uses the same parameter syntax as MakerWorld's Parametric Model Maker, so a
`.scad` file that works there works here unchanged. Its output is a Bambu-style
3MF with one object per colour, each assigned to its own extruder, so the colours
are mapped to filaments without any painting in the slicer.

![The customizer rendering the bundled name keychain](docs/images/customizer.png)

**The [user guide](docs/user-guide.md)** covers the parameter syntax, the
multi-colour rules, connecting Bambuddy and each feature.

## Features

- **MakerWorld-parity customizer**: tabs from `/* [Group] */`, sliders, dropdowns,
  toggles, text limits, and `// color` / `// font` pickers.
- **Presets**: save named parameter sets per template — built-ins too — and start
  from one, changing only what differs this time (a name, a colour, a size). A
  preset keeps only the values that differ from the defaults. A template defines its
  own read-only presets in the `presets` list of its `model.json`
  (`{"id": "bag-tag", "name": "Bag tag", "params": {…}}`; the `id` keeps a preset the
  same one when it is renamed or moved); **Duplicate** copies one of those, or any
  saved preset, to an editable preset of your own. Any preset can carry a short
  Markdown `description` and `tags`, shown under the picker; **Edit details** renames a
  saved one and sets them. Saved presets are kept in the database.
- **The preview is the real render**: OpenSCAD (Manifold) runs on every parameter
  change and shows per-colour parts and the bounding box.
- **Multi-colour 3MF**: one closed solid per colour, each on its own extruder, with
  plate cover images and a layout sized for the target printer's plate.
- **Send to Bambuddy**: upload to a library folder; printing is the print picker's job.
- **Print picker**: spool-first — pick spools, nozzle size, a quality tier and a plate,
  and ScadBuddy derives the printer, process and filament presets and slices and queues
  through Bambuddy. No slicer pipeline to pick or maintain; Advanced mode adds per-side
  nozzle flow and the full process list; each spool slot's panel offers a filament preset override in both modes. Also lets
  you set copies, a project, and print options.
- **Library**: print any file already in Bambuddy's library through the same print
  picker, printed as an output is: a copy laid out for the nozzle side, flow and
  spools chosen, filed in the project's folder; an author's plates are kept, and each
  plate's objects move as one group where every nozzle reaches, as Bambu Studio's
  "Adapt Settings" moves them: centred when the file was made for another bed size
  (#6820). Advanced also lists STLs, which print as one plate, and sliced
  `.gcode.3mf` files, which print from Bambuddy directly.
- **Orders**: customers with their contact points and addresses, and orders of line
  items, each pinning one template commit with its inputs, priced by hand or priced from
  the slice (every plate's grams and time at the price book's filaments and rates, kept
  with the sliced file it was read from), fulfilled, shipped and closed, with an audit
  line per order; a rough estimate from a render's volume before anything is sliced; the
  pages under Orders, the price book on the Filament page's Types tab, and the assistant's `order_*` and
  `price_book_*` tools (phases 1 and 2 of #4248).
- **Fonts**: the image's fonts, plus any Google Fonts family, which is installed on
  demand.
- **Paste source / upload**: add models from a `.scad` file or pasted source,
  parse-checked by OpenSCAD before they are saved; edit the source in the browser.
- **History and versions**: every output keeps its parameters. Every model change is
  a git commit, so revisions can be diffed, customized or restored.
- **Delete**: remove a model and its outputs; the source stays in the git history.
- **Inside Bambuddy**: one click adds ScadBuddy to Bambuddy's sidebar as an External
  Link that opens inside Bambuddy.
- **Prints ScadBuddy did not start**: History's **Import print** links such a
  print to a model, or to a file of ScadBuddy's own library (#6394), by hand (#4698). The **print watcher** does it with no user step
  (#4699). See [The print watcher](#the-print-watcher-4699).

| | |
|---|---|
| ![Catalogue](docs/images/catalogue.png) | ![Print picker](docs/images/print-picker.png) |

## The print watcher (#4699)

The print watcher imports the prints that ScadBuddy did not start. It links each print
to a model when it is sure. It puts every other print in **Unsorted imports** on
History. The code is in `backend/scadbuddy/print_watch/`.

**It is off by default** (`print_auto_import`, `backend/scadbuddy/api/settings.py`).
Switch it on in Settings › Printing › **Print watcher**
(`frontend/src/pages/settings/sections/print-watcher.tsx`). Only a person can change
these settings. The API refuses a change from the assistant with 403 `person_only`
(`api/settings.py` `PRINT_WATCH`), because the watcher reads Bambuddy, and can read the
printers, by itself.

### The settings

- **Import the prints ScadBuddy did not start**: the on/off switch. When you switch it
  on, the watcher records that time. When you switch it off, it reads nothing and
  forgets that time.
- **Take a print's 3MF from**: the sources, tried in this order. The watcher takes the
  first source that has the file (`print_watch/sweep.py`).
  1. The archive's file (the sliced file that Bambuddy keeps).
  2. The archive's slicer project.
  3. A Bambuddy library file with the same hash. A file with only the same name can be
     another version, so the watcher never takes it.
  4. The printer's storage. The watcher reads it over FTP, while the print runs. It
     takes the file only when the file's hash is the archive's hash. It keeps the file
     in Bambuddy's library inbox folder, because the printer overwrites its cache.

  The default is the first three. The printer source is off until a person checks it,
  because it reaches the printer (`library/settings_store.py` `AUTO_IMPORT_SOURCES`).
  With no source checked, every print goes to Unsorted imports.
- **Leave these printers alone**: the Bambuddy printers the watcher takes no print
  from.
- **Leave these LAN-only printers alone**: the LAN-only printers (registry printers
  with no Bambuddy link) the watcher records no print from.

### What it imports

Every 5 minutes, the watcher reads the Bambuddy archives made since it was switched
on, and at most `LOOKBACK` (2 days) back (`print_watch/sweep.py`). It takes an archive
only when the archive has a printer, has no link yet, and its printer is not skipped. It
never imports a print that ScadBuddy started: it links that print to its run and leaves
it alone. One pass takes at most 20 archives (`MAX_IMPORTS`); the next pass takes the
rest. An archive older than `LOOKBACK` that no pass took stays for Import print.

When ScadBuddy watches a Bambuddy printer over the LAN, a job start also starts a pass
about 30 s later (`print_watch/nudge.py` `NUDGE_DELAY`). Bambuddy makes the archive
only after it has read the 3MF from the printer.

If a printer read or upload (into the inbox folder) fails for a reason that can pass (no answer, 408, 429 or 5xx), the
next pass tries again. It tries until 3 hours after the print ended, or 24 hours after
the archive was made while the print has no end (`RETRY_AFTER_END`,
`RETRY_AFTER_START`). After that, and for any other failure, the print goes to Unsorted
imports with the reason.

### How a print is matched

The watcher links a print to a model only when one of these is true
(`print_watch/sweep.py`, `print_watch/lan.py` `decide`):

1. Earlier imports of the same printed file (the same hash) name one model.
2. The job's name has the words of exactly one model.

Every other print goes to Unsorted imports, with the reason and the models that the
job's name suggests. A print that no source had goes there too. A linked print is on
its model's Prints tab, as an Import print is.

### Unsorted imports

History shows **Unsorted imports** when it has prints
(`frontend/src/components/prints/UnsortedImports.tsx`). Each print shows the reason and
the suggested models ("Maybe: …").

- **Link…** opens Import print on that print. The source the watcher recorded is
  chosen when Import print lists it and can use it.
- **Dismiss** takes the print out of the inbox. The watcher never takes that archive
  again. Import print can still link it later.

### LAN-only printers

A LAN-only printer has no Bambuddy link, so Bambuddy makes no archive of its prints.
The watcher keeps its own record of each job instead (`print_watch/lan.py`). The
printer's LAN watch sees the job start, and a workflow records the job while it prints.

- It reads the job's 3MF over the printer's FTPS only when **Take a print's 3MF from**
  includes the printer's storage and `library_backend` is `native`. It keeps the file in
  ScadBuddy's own library, in the top-level folder "Unsorted imports". In all other
  cases it records the print with no file.
- It matches the print as above. A print with no file always goes to Unsorted imports;
  a matched model is first in its suggestions.

Unsorted imports lists these prints under "On printers with no Bambuddy link", with the
printer's name and the job's name.

- **Link…** opens Import print, with the same choices as for an archive: a model that
  exists, a new model from the 3MF, or a file in ScadBuddy's own library. Its one source is
  the file that the watcher kept, so there is none to choose. A print with no kept file can be
  linked to a model or a library file, but makes no new model, and the dialog says why. A
  sliced file makes no new model.
- **Dismiss** takes the print out of the inbox.

**A linked LAN-only print is not on the model's Prints tab, or in the library file's
prints.** Those list Bambuddy archives, and these prints have none. The print is in
**Activity** (kind `print_auto_import`, subject `model:<slug>` or `library:<file id>`;
`frontend/src/components/prints/prints.ts` `lanPrintsActivityPath`). Both lists say so, with
a link, when the model or the file has such prints. A print whose model or library file is
deleted goes back to Unsorted imports.

### The assistant

The assistant reads the watcher's prints with `list_auto_imports` and
`list_lan_auto_imports`. It takes a print out of the inbox with `dismiss_auto_import`
or `dismiss_lan_auto_import`. It links an archive with `import_print`, and a LAN-only
printer's print with `link_lan_auto_import`, onto what `get_lan_print_sources` suggests or
the user names (`agent/src/tools/prints.ts`). It cannot change the watcher's settings.

## Running it

```bash
docker run -d --name scadbuddy -p 8080:8080 -v scadbuddy-data:/data \
  -e SCADBUDDY_DATABASE_URL=postgresql://scadbuddy:secret@db:5432/scadbuddy \
  -e SCADBUDDY_PUBLIC_URL=http://<host>:8080 \
  ghcr.io/eh-homelab/scadbuddy:main
```

**Set `SCADBUDDY_PUBLIC_URL` to the URL you open the UI at** (#962). Writes from a
browser are only accepted from that origin, one in `SCADBUDDY_ALLOWED_ORIGINS`, or
loopback (see "Realtime" below). Left unset, with no allowed origins either, the
backend accepts a write from the page's own origin (its `Host`) so the install can
still be configured from Settings, but that leaves it open to DNS rebinding until a
public URL is saved.

**A PostgreSQL database is required** (#401): without `SCADBUDDY_DATABASE_URL`
the backend refuses to start and says so. Settings and the render jobs live
there; the schema is created and migrated at startup, so an empty database is
enough.

Then open `http://<host>:8080`, go to **Settings** and connect Bambuddy (see
[Connecting Bambuddy](docs/user-guide.md#connecting-bambuddy): the API key needs
**Manage Library**, **Manage Queue** and **Read Status**, plus **Manage Projects**
for the project picker and **Manage Archives** for print photos).

**Renders run on Temporal** (#424, #546). `SCADBUDDY_TEMPORAL_ADDRESS` (the
Temporal frontend's `host:port`) is required: without it the backend does not start.
The API submits and a separate render worker (see "Render worker" under Deploying)
runs them. The API's client connects lazily, so the API boots while Temporal is
down, and its renders wait. For a one-process dev run, let the API host the worker itself:

```bash
temporal server start-dev --namespace scadbuddy      # listens on 127.0.0.1:7233
cd backend
SCADBUDDY_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/scadbuddy \
SCADBUDDY_DATA_DIR=$HOME/.scadbuddy-data \
SCADBUDDY_TEMPORAL_ADDRESS=127.0.0.1:7233 \
SCADBUDDY_TEMPORAL_WORKER_INPROCESS=true \
  uv run --frozen uvicorn --factory scadbuddy.main:create_app --port 8080
```

`SCADBUDDY_DATA_DIR` must be writable (its default is `/data`), and a real `openscad`
must be on `PATH` (or named by `SCADBUDDY_OPENSCAD`). The API serves the UI only once
`frontend/dist` is built (`pnpm build` in `frontend/`); otherwise it serves only the API.
`SCADBUDDY_TEMPORAL_NAMESPACE` defaults to `scadbuddy` (hence `--namespace` above)
and `SCADBUDDY_TEMPORAL_TASK_QUEUE_RENDER` to `render`
(`SCADBUDDY_TEMPORAL_TASK_QUEUE_LIBRARY`, the API's own housekeeping queue, to `library`).
`SCADBUDDY_TEMPORAL_WORKER_INPROCESS` is for dev and tests only; it does not drain
on shutdown.

- **Image:** `ghcr.io/eh-homelab/scadbuddy` is a **public** GHCR package (no pull
  secret needed), built for `linux/amd64` only. It has these tags:
  `main` (latest `main`), `sha-<short>`, and `X.Y.Z` / `X.Y` for releases.
- **Sign-in is off by default.** A new install runs with `SCADBUDDY_AUTH_MODE=off`
  (#4975, D10): anyone who can reach it can add, edit and delete models, and send
  prints using the stored Bambuddy key. Keep such an install on a trusted network, as
  you would Bambuddy's slicer sidecar, or switch sign-in on and set the mode to
  `enforce` ("Signing in" below) before it is reachable by anyone you do not trust.
- **State** lives in `/data` (`SCADBUDDY_DATA_DIR`): models (a git repository),
  downloaded fonts and caches. Back up the volume. A saved output's record is in the
  database and its bytes are in the blob store; on the `local` store they are in
  `/data/output-blobs/` (#7257). No code reads or writes `/data/outputs/` since the
  cut-over's second release (#7257): it is an unread backup, and deleting it is the
  owner's step. That release does not start on the `bambuddy` store, even with no
  outputs ("Recovering an unready blob store" below). Settings and saved presets are in the
  database, not in `/data`: back that up too. The Bambuddy API key is stored there as plain text
  (it used to be a 0600 file on the volume), so it is in every database backup;
  supply it with `SCADBUDDY_BAMBUDDY_API_KEY` from a secret if that matters. The
  image carries BOSL2 at the catalogue's ref and copies it into
  `/data/libraries` at start when it is not there, so a fresh install renders
  BOSL2 models without network access (licence:
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).
- **Environment** (all optional but `SCADBUDDY_DATABASE_URL` and
  `SCADBUDDY_TEMPORAL_ADDRESS`): every variable is a field of `Settings` in `backend/scadbuddy/core/settings.py`, as
  `SCADBUDDY_<FIELD>`, with what it does in the comment beside it. The full list,
  with each type and default, is generated rather than kept here:
  `cd backend && uv run python -m scadbuddy.tools.settings_reference`. A new
  setting adds a field there, not a line here (#508). The notes below are the
  ones that need more than a comment.
  A variable whose "In Settings" column is `live` or `restart` only sets the
  starting value (#322): once a value is saved from the UI it wins, taking effect
  at once or at the next start; a field the UI never saved keeps following the
  variable, and one it cleared stays cleared (the upload limit instead goes back
  to the variable). `no` is read from the environment only.
  `SCADBUDDY_PREVIEW_RENDERS` (default `true`: a model with no thumbnail and no
  generated output is rendered at its default settings in the background, one at
  a time and behind any render someone asked for, and that plate image is its
  catalogue thumbnail; `false` renders nothing, and such a model shows no image
  until one is set or generated. The previews are kept in the
  `SCADBUDDY_DATABASE_URL` database's `model_previews` table. The pass over every
  model is the Temporal Schedule `scadbuddy-previews-library`, on the API's own
  `library` queue: every hour and once at each start, it renders the previews that
  are missing or stale, which after the first pass is none. `false` deletes it; a
  Schedule paused in the Temporal UI stays paused across restarts. Its id ends in the
  library queue's name, like the housekeeping ones);
  `SCADBUDDY_ORDERS_BUILTIN_FLOW` (default `true`: at start the API registers the
  built-in `order-fulfilment` flow as version 1 when no flow of that name ever had a
  version, and this build's script as a new version when the newest is still an unedited
  built-in one (#4673). A trigger pins its version: each trigger of an older built-in
  version moves to the new one, keeping its approved grant, only when the new script calls
  nothing its version did not that the grant does not admit; any other trigger stays, with
  the notice "A newer built-in flow exists: move this trigger to the newest version and approve its grant to use it." A person's edit or
  delete stands, and nothing runs until a person makes its
  trigger and approves its grant; `false` registers nothing; read from the environment
  only. The flow chooses no spools, so on the native (LAN) path, where the run's spools
  are the request's, each print is refused and the flow asks a person to print the item
  from the order's page);
  `SCADBUDDY_INVOICE_IMPORT_FLOW` (default `true`: at start the API registers the
  built-in `invoice-import` flow (#8774) by the same rule, with no triggers to move;
  `false` registers nothing; read from the environment only);
  `SCADBUDDY_INVOICE_BACKFILL_FLOW` (default `true`: at start the API registers the
  built-in `invoice-backfill` flow (#9868) by the same rule, with no triggers to move;
  `false` registers nothing; read from the environment only);
  `SCADBUDDY_PLATE_CLEAR_FLOW` (default `true`: at start the API registers the built-in
  `plate-clear` flow (#9889) by the same rule; `false` registers nothing; read from the
  environment only);
  `SCADBUDDY_CAMERA_BUILTIN_FLOWS` (default `true`: at start the API registers the built-in
  `print-video` flow (#10489) by the same rule; the first start that finds a version the build wrote and no `builtin_flow_triggers` row for the flow also makes its trigger on `print.recording.ended` (a trigger the shop deleted stays deleted), and a newer build moves that trigger only;
  `false` registers nothing; read from the environment only);
  `SCADBUDDY_STOREFRONT_WARM_PRICES` (default `true`: publish renders a listing's default
  variant and starts its storefront slice price, and Prepare colours starts each prepared
  variant's once its renders settle, one at a time under `storefront_slices_concurrent`,
  so the shop shows a firm price before a visitor asks, #6922; `false` starts neither, and
  a visitor's read still starts the slice; read from the environment only);
  `SCADBUDDY_OPENSCAD_LSP` (default `openscad-lsp`, the language server binary);
  `SCADBUDDY_LIBRARY_MAX_BYTES` (default 200000000, the most one added library's
  clone may take on the volume; the clone's size is measured while it runs, so it
  can overshoot by roughly one poll interval's worth of transfer, 0.2 to 2 s, plus
  one walk of the clone, which takes longer the more files it has, before it is
  stopped); `SCADBUDDY_DUPLICATE_STAGING_MAX_AGE` (default 3600 s, at least 1: how
  old a duplicate's staging copy under `/data/cache` must be before it is treated
  as a crashed copy and removed, at startup, after a duplicate and with the
  periodic upload sweep; keep it well above the longest copy, since replicas
  sharing `/data` may be mid-copy).
  Each concurrent render or check is its own `openscad` process, and each open
  source editor holds one `openscad-lsp` process for as long as it stays open,
  so size CPU and memory for the sum of all three. Past the session cap an
  editor still works, without completion and hover.
  A render's closed parts take one more `openscad` run per colour, and
  `SCADBUDDY_SOLID_CONCURRENCY` of those run at once per render. Left at 0 it is
  the CPUs the container running the renders may use (a cgroup v1 or v2 CPU limit
  counts), less `SCADBUDDY_CHECK_CONCURRENCY` where that container also serves the
  editor checks (the API; not a separate render worker), divided by
  `SCADBUDDY_RENDER_CONCURRENCY`, between 1 and 8, so renders and checks together
  stay at one process per CPU. A value saved in Settings reaches a separate render
  worker within 30 seconds (its settings cache), at its next per-colour stage. An
  in-process worker (`SCADBUDDY_TEMPORAL_WORKER_INPROCESS`) on the replica that took
  the save sees it at once, since the save invalidates that cache; on another
  replica, within the same 30 seconds. If no
  cgroup CPU controller is readable, a warning is logged at the first render and it
  sizes for every CPU it can see; set it by hand there. It reads no memory limit:
  size memory for `SCADBUDDY_RENDER_CONCURRENCY` × this many processes.
  Each of them gets the whole `SCADBUDDY_RENDER_TIMEOUT` from when it starts.
- **Uploaded files** (the SVGs and PNGs for `// file` parameters, in
  `/data/assets`):
  - `SCADBUDDY_ASSET_MAX_TOTAL_BYTES` (default 1000000000) and
    `SCADBUDDY_ASSET_MAX_COUNT` (10000), 0 for no limit: a new upload that would
    take the store past either is refused with 413. Re-uploading a file already
    stored is never refused.
  - `SCADBUDDY_ASSET_SWEEP_GRACE` (default 604800 s, a week; at least 3600): a
    file that no saved output, preset or render job references is removed once
    nothing has uploaded or used it for this long. The same grace applies to the
    blob store's pieces and snapshots (see "Blob store and render workers").
  - `SCADBUDDY_ASSET_SWEEP_INTERVAL` (default 86400 s): how often that sweep runs;
    0 turns it off. It is the interval of the Temporal Schedule
    `scadbuddy-housekeeping-library`, on the API's own `library` queue
    (`SCADBUDDY_TEMPORAL_TASK_QUEUE_LIBRARY`); 0 deletes the Schedule. Every start
    also triggers the Schedule once, a full sweep: on a remote store it
    converges the uploads with the store (reconcile and backfill), so expect that
    store traffic right after a deploy. A run still open from before the start
    goes first, and that sweep follows it. A Schedule paused in the Temporal UI stays
    paused across restarts, and a start does not trigger it: while it is paused nothing
    sweeps the uploads or reconciles them with the store, and a start only backfills
    them to the store. Settled render jobs are pruned every 300 s by a second
    Schedule, `scadbuddy-prune-library`, which 0 leaves alone; it also sweeps request
    claims, the activity record and the files of print runs' lost slice starts. The
    print dialog's background slices are removed from Bambuddy's library (6 hours after
    no run queued them) only by the first Schedule, so 0 leaves them there. Both ids end in the
    library queue's name: changing `SCADBUDDY_TEMPORAL_TASK_QUEUE_LIBRARY` leaves the
    old two Schedules starting runs on a queue nothing serves, so delete them by hand
    (`temporal schedule delete --schedule-id scadbuddy-housekeeping-<old queue>`, and
    the same for `scadbuddy-prune-<old queue>`). The same interval drives the blob
    store's sweep, which 0 also turns off, and a render worker's piece-cache
    eviction, which 0 does not: a worker then evicts every 300 s.
  - The same periodic sweep also clears old duplicate staging
    (`SCADBUDDY_DUPLICATE_STAGING_MAX_AGE`), so 0 leaves that to startup and the
    next duplicate.
  - The `library` queue's worker is versioned (#4090): each API build is a version of
    the Worker Deployment `scadbuddy-library`, and makes itself current at start, so
    the API rolls out with `RollingUpdate`. Once a new replica's build is current, the
    queue hands it every new task, a run's next sweep included; an old replica only
    finishes the activity attempts it already holds, so it never takes a sweep (or a
    library command) that only the new build registers. A new replica sets the
    Schedules up only once the queue routes to its build. Every workflow on the queue
    is auto-upgrade (Housekeeping, the preview backfill, library commands, flow trigger
    fires, the store migration): an open run moves to the current build at its next
    task and replays there, so a change to one goes behind `workflow.patched`, and
    nothing is drained on stop. A request served by the new replica in the second or
    two before its build is current may start a command of a kind only it has: the old
    build defers it until the new one is current, rather than failing it as
    unregistered (#4139, see "Rolling it" under the `bambuddy` queue). The sweep notes below
    say what a `Recreate` rollout guarded against before #4090; none needs one now.
  - **This release adds a sweep**, `housekeeping_attach_backfills` (#902's backstop:
    an output re-render whose `job.done` no API replica heard), so it needed, before
    #4090, a `Recreate` rollout. Each replica attaches a finished re-render to its
    output when it hears the job settle, and every API start runs one backstop pass
    whatever the interval, so with 0 a re-render missed while every replica was down
    waits for the next start.
  - **This release adds a sweep**, `housekeeping_reap_output_holds` (#1007): it releases
    the Parts holds of an output whose `meta.json` is gone (a delete that raced a
    write), once the hold is an hour old. Before #4090 it needed the same `Recreate`
    rollout. It releases nothing when it finds no output at all, so an unmounted data
    volume cannot hand every Part to the blob sweep.
  - **This release adds a sweep**, `housekeeping_maintain_models_git` (#2289): it runs
    `git gc` on `/data/models` once it holds 256 loose objects or 20 packs, since git's
    own `gc --auto` waits for 6700 and every model listing walks the whole history.
    Before #4090 it needed the same `Recreate` rollout. Its first run is the boot's.
  - **This release adds a sweep**, `housekeeping_sweep_lost_slices`: the files of print
    runs' lost slice starts (#2715), split out of `housekeeping_sweep_preview_slices`
    so it stays on the prune Schedule while the background-slice sweep obeys 0. Before
    #4090 it needed the same `Recreate` rollout: until it finished, a prune run whose
    sweep an old replica took failed `housekeeping_sweep_lost_slices` as unregistered,
    and that sweep waited for the next tick (300 s).
  - **This release adds a sweep**, `housekeeping_sweep_print_attachments` (#3047): it
    forgets the attachment rows of a print whose archive was deleted in Bambuddy. The
    archive photos went with it; the copies in the project's `Media/` folder stay in
    Bambuddy's library, untracked, and a copy promoted to a template stays too. It
    forgets an archive only on Bambuddy's own 404, `{"detail": "Archive not found"}`;
    any other 404 (a wrong URL, a proxy) or an outage forgets nothing for that archive,
    and the sweep goes on to the next and fails at the end. It runs on the first
    Schedule, so 0 leaves the rows. Before #4090 it needed the same `Recreate` rollout.
  - Settings shows the usage under "Uploaded files"; so do
    `GET /api/v1/assets/usage` and the `scadbuddy_assets_*` metrics.
- **Template media** (images and videos, in `/data/models/<slug>/media`):
  `SCADBUDDY_MEDIA_UPLOAD_MAX_BYTES` (default 1073741824, 1 GiB) is the largest
  single upload. Settings can change it, and a change applies at once
  (`media_upload_max_bytes`).
  The upload is streamed to the data volume, never held in memory. Images (and
  posters) are also capped at 10 MiB, since they are committed to the models'
  history; videos are not committed.
- **Reading library 3MFs** (Arrange, and a library file's preview and print checks,
  #2087): one read may spend at most `SCADBUDDY_READ_MAX_OBJECTS` distinct objects
  (default 200, at most 2000), `SCADBUDDY_READ_MAX_VISITS` objects visited through
  components (20000, at most 200000), `SCADBUDDY_READ_MAX_TRIANGLES` triangles
  (5000000, at most 10000000), `SCADBUDDY_READ_MAX_PAINT_DIGITS` digits of Bambu
  Studio painting (20000000, at most 50000000), and
  `SCADBUDDY_READ_MAX_PAINT_CODE_DIGITS` digits of painting on one triangle (65536, at most
  1000000). Settings can change each, at once
  (Projects & files, Advanced). One request may override any of them: `read_budget`
  in an arrange's or a print check's body, `?max_triangles=` and the like on
  `GET /print/library/{id}/objects` and `/preview.glb`. The ceilings bound what the
  API pod's memory holds, so neither a setting nor a request goes past them: a
  `SCADBUDDY_READ_MAX_*` past its ceiling stops the backend at start, as any
  out-of-bounds `SCADBUDDY_*` does, rather than being clamped. A file
  past a budget is refused naming it; a refusal kept for a file hash is read again by
  a request with a larger budget.
- **Render queue.** By default every render request is accepted and runs on
  Temporal: the API records the job in `render_jobs` and starts its workflow, and
  the render worker renders `SCADBUDDY_RENDER_CONCURRENCY` at once. A preview
  replaced by a newer one is cancelled, waiting or running, and identical waiting requests share
  one job. An identical OpenSCAD run (same template, revision, file and
  parameters) is rendered once and its piece kept in the blob store
  (`/data/blobs/` on the `local` store; on a remote store that is each process's
  cache, which `SCADBUDDY_BLOB_CACHE_DIR` can move), so a later job that needs it reuses it; a piece no job
  references is removed after `SCADBUDDY_JOB_TTL` (a day while it is 0, which keeps renders forever).
  - `SCADBUDDY_JOB_TTL` (seconds, `86400` by default): how long a settled render job
    and its files are kept. `0` keeps settled renders and their files forever (#6236).
    The blob sweep and the revision-export prune still wait a day at `0`, never 0
    seconds, so that a write that has not recorded its reference yet is safe.
  - `SCADBUDDY_RENDER_QUEUE_MAX` (0 = no limit): set, a request that would be a new
    job while that many already wait gets 503 with `Retry-After`. A request that
    matches a job still open (pending or running) joins it and is never refused, and
    the waiting preview a request supersedes does not count against the limit.
  - `SCADBUDDY_DATABASE_URL` (libpq URL, required): the jobs are rows in Postgres
    (`render_jobs`), so accepted renders survive a restart. A row is written by its
    workflow's first activity, so it exists only once Temporal has the render; with
    Temporal unreachable a render is refused (503 `temporal-unavailable`). A job's
    workflow is bounded (4 × `SCADBUDDY_TEMPLATE_ACTIVITY_MAX_TIMEOUT`), so a template
    pipeline that never yields times out. At start and every five minutes the API fails
    the rows nothing will settle: one whose workflow closed without settling it
    (terminated by hand, or timed out), and a pending or running one an older release
    left with no workflow running. Each pass lists the open
    `TemplatePipeline` runs from Visibility once and describes only rows over 30 s old
    that the listing leaves out; `scadbuddy_render_settle_failed_total` and
    `scadbuddy_render_settle_errors_total` count what it failed and the passes that
    could not finish.
    `SCADBUDDY_DATABASE_POOL_SIZE` (20): the most connections of the API's main pool
    (`scadbuddy-api`, which the settings, the jobs and the presets share; before #5226
    the settings and the jobs each had a pool of this size, so twice it); the print
    worker has no pool (#5298). Watch `scadbuddy_db_pool_requests_waiting{pool="scadbuddy-api"}` for a pool
    too small. The default fits `scadbuddy-db`'s `max_connections`: measured on
    2026-12-19 it was 200, for 3 replicas of the `scadbuddy` Deployment, each with this
    pool, the fixed pools below and Go core's own pool (`tools/go/core/main.go` `poolMax`).
    On prod the pool reached its old default of 10 connections in the 30 days to
    2026-12-20, and a request waited for one (Prometheus, `max_over_time` of
    `scadbuddy_db_pool_connections` and `scadbuddy_db_pool_requests_waiting`, #888).
    The schema is created and migrated at startup.
    An API process's pools hold at most that plus 18 connections: the event bus's 2,
    the features' shared `scadbuddy-rows` 6, `scadbuddy-auth` 2, `scadbuddy-rack-usage`
    2, the `LISTEN` connection (#5226), `scadbuddy-preview-follows`, the one
    connection that holds the print dialog's background-slice follow locks, so that one
    replica follows each slice (#6158, `preview_follow/claims.py`), and
    `scadbuddy-stage-locks` 4, where a saving output holds its objects' locks from its
    first upload to its commit (#7477; at most 3 saves upload at once per pod, the rest
    wait) and a removal holds an object's exclusive lock through the backend's remove
    (one at a time per pod, on the fourth connection, #7756 review). On top of the pools come short-lived
    connections of their own, one per lock or claim held at that moment: the models and
    flows repository write locks (`library/repo_lock.py`), an order's project lock
    (`orders/store.py`), a storefront publish's lock (at most 2 at once,
    `orders/storefront/listings.py`, in the gauges as `scadbuddy-storefront-publish`), a library copy's target locks (`print_library/copy_store.py`),
    the Bambuddy catalogue refresh and upload claims, the store's folder lock, the
    output backfill's claim, the service credential rotation and the flow keys. So
    leave headroom above the pools' sum. Every pool keeps only what it uses (the main
    pool one more) and closes a connection left idle for a minute, one a minute
    (psycopg_pool's `max_idle`). The `LISTEN` connection and `scadbuddy-preview-follows`
    are not pools, and neither is closed while idle: the follows' connection opens at
    the first claim and closes only after a failed statement or at shutdown. The agent sidecar
    and the agent worker hold none: they have no SQL client (#5299 step 12), and their NOTIFY
    channels reach them over the API's change stream (#5299 D4).
    `scadbuddy_db_pool_connections{pool}`, `scadbuddy_db_pool_max_connections{pool}`
    and `scadbuddy_db_pool_requests_waiting{pool}` (callers queued for a connection: a
    pool too small for its load) show each pool, and every pool names itself as its
    `application_name` in `pg_stat_activity`.
  - The **event bus** (spec §7) is in the same Postgres database (the backend
    will not start without `SCADBUDDY_DATABASE_URL`, #467): each change is appended to an `events` table and sent with
    `NOTIFY scadbuddy_events` in one transaction, and every replica's subscribers
    hear it once over the process's one `LISTEN` connection. After
    that connection drops and comes back, subscribers get a `bus.resync` event.
    The table keeps every event by default, for `Last-Event-ID` replay:
    `SCADBUDDY_EVENT_LOG_RETENTION_SECONDS` (0) and
    `SCADBUDDY_EVENT_LOG_RETENTION_ROWS` (0), 0 for no limit.
    `SCADBUDDY_EVENT_LOG_RETENTION_KINDS` is a JSON object of seconds by kind prefix
    (`{"job": 3600}`; the longest matching prefix wins, 0 keeps that kind forever), and
    an event's own `retention_seconds` beats it. The rows cap counts only the events that
    no other rule covers. Every replica prunes every 5 minutes.
    `scadbuddy_events_published_total`, `scadbuddy_events_dropped_total{reason}`,
    `scadbuddy_events_received_total`, `scadbuddy_events_resyncs_total` and
    `scadbuddy_event_log_pruned_total` show it working. NOTIFY channels are per
    database, so give each deployment its own database, not just its own schema.
  - `SCADBUDDY_RENDER_QUEUE_DEPTH_SLO` (16) and `SCADBUDDY_RENDER_LATENCY_SLO`
    (60 s): targets, not limits. They are exported with the metrics for alerts.
- `GET /healthz` reports the OpenSCAD version, whether the data directory is
  writable, the build revision, and a `temporal` object (`address`, `namespace`,
  `task_queue`, `worker_inprocess`).
- The API pushes its metrics over OTLP ("Tracing (#988)" below): render queue depth and oldest wait
  (read from the store in Postgres, so across replicas), wait time and latency
  (`scadbuddy_render_job_latency_seconds`, by `kind` (`render` or `arrange`) and
  outcome), per-stage render time, whether
  the jobs table can be read (`scadbuddy_render_store_up`), whether the process's
  `LISTEN` connection is up (`scadbuddy_render_queue_listener_connected`,
  `scadbuddy_render_queue_listener_reconnects_total`), the SLO targets, the upload store's files and bytes against its caps
  (`scadbuddy_assets_*`), and HTTP requests by route, and what `enforce` would refuse
  (`scadbuddy_auth_would_refuse_total`). It is public in every `SCADBUDDY_AUTH_MODE`, as
  `/healthz` is, so serve it only inside the cluster. Alert on `scadbuddy_render_project_retries_total` rising, not on its log
  line: a job's row write is retried without limit, and the warning is logged only at
  the 12th attempt and every 100th after, hours apart once the backoff is capped.

**Realtime.** The UI follows changes over `WS /api/v1/ws`, served by the
backend (spec §4.2, #266). A browser's `Origin` must be the stored public URL's
origin (Settings, seeded from `SCADBUDDY_PUBLIC_URL`), one of
`SCADBUDDY_ALLOWED_ORIGINS`, or a loopback origin; anything else is refused,
which stops DNS rebinding. If the socket can't connect, the header shows "Live
updates unavailable" and views poll instead. A deployment reached under more
than one hostname (a LAN host and an SSO proxy, say) lists every hostname that
is not the public URL in `SCADBUDDY_ALLOWED_ORIGINS`
(`https://scadbuddy.internal.example,https://scadbuddy.sso.example`); otherwise
the pages on the other hostname show "Live updates unavailable" while the same
pages on the public URL work, and the backend log says
`refused a realtime socket from origin ...`.

**Writes** (#962) use the same rule. A `POST`, `PUT`, `PATCH` or `DELETE` whose
`Origin` is not one of those origins gets a `403` problem whose detail names
`SCADBUDDY_PUBLIC_URL` and `SCADBUDDY_ALLOWED_ORIGINS`, before its body is read, and
the backend logs `refused a POST /api/v1/... from origin ...`. This is what stops a
page on another site from creating models, restoring revisions or printing through
a LAN user's browser. So a hostname missing from the list cannot save, render or
print, not just lose live updates. A request with no `Origin` (curl, scripts, the
agent's server-side calls) is not a browser page and is not affected. While neither
a public URL nor `SCADBUDDY_ALLOWED_ORIGINS` is configured, a write from the
request's own origin (`Origin` equal to its scheme and `Host`) is also accepted, so a
fresh install can be configured; that gives up DNS-rebinding protection until one
of the two is set. The agent reads the same variable for its own origin check
(below).

### Signing in (#4975)

ScadBuddy signs people in with its own OpenID Connect login (authorization code flow
with PKCE, against any OIDC issuer: Authentik, Keycloak, Entra ID, …) and keeps the
session in a `__Host-scadbuddy_session` cookie (`HttpOnly`, `Secure`,
`SameSite=Strict`), so it needs an https public URL. The design is
[the backend auth spec](docs/superpowers/specs/2026-11-01-backend-auth-design.md).

`SCADBUDDY_AUTH_MODE` decides what happens to a request with no session or credential.
It is read by the API and the agent, set the same on both, and never stored in Settings
(it decides who may write Settings):

| Mode | What it does |
|---|---|
| `off` (the default) | Today's behaviour: nothing is refused. Sign-in works once configured and records the person as the author. |
| `observe` | Everything is served; what `enforce` would refuse is logged once a minute per class and reason and counted in `scadbuddy_auth_would_refuse_total{class, reason}`. |
| `enforce` | Refused: a request with no live session or credential is `401` (`https://scadbuddy.dev/problems/auth/signed-out`), one whose credential does not cover the route `403` (`…/auth/forbidden`), and a socket without a session is closed before it opens. The page sends a signed-out person to sign in and back to the page they were on; inside Bambuddy's frame it asks for a click, since the sign-in is a popup. A socket whose session is revoked closes with `4401`, and the page asks to sign in again rather than reconnecting. |

The login's configuration:

- `SCADBUDDY_AUTH_OIDC_ISSUER`: the issuer URL (https; its
  `/.well-known/openid-configuration` is read). The deployment's, never a setting.
- `SCADBUDDY_AUTH_OIDC_CLIENT_ID`: ScadBuddy's client at that issuer, a confidential
  client whose redirect URI is `<public URL>/api/v1/auth/callback` (Settings › Access & security ›
  Sign-in shows it).
- `SCADBUDDY_AUTH_OIDC_PRIVATE_NETWORK=true` when the issuer is on a private address
  (inside the cluster or on the LAN). Without it every fetch to the issuer (discovery,
  keys, token) goes to public addresses only.
- `SCADBUDDY_SECRET_KEY_FILE` (the KEK): the client secret and the login's own cookie
  are sealed under it.
- In **Settings › Access & security › Sign-in**: the client secret, who may sign in (a list of
  subjects, or a group claim and value; one of them is required), and whether signing
  out also ends the issuer's session. Switching sign-in on runs discovery first and
  saves nothing if it fails, so a typo cannot lock anyone out.

**`enforce` refuses to start without a usable login**, and says which part is missing:
the two variables above, the KEK, the public URL, sign-in switched on with a client
secret saved for this issuer and client id, a sign-in rule, and the issuer's discovery
and keys answering at the start. A deploy with a broken login so fails its readiness
instead of serving a page nobody can sign in to. Configure and test the login in `off`
or `observe` first.

**Break-glass.** With the issuer down or the login misconfigured, whoever can exec into
the API's pod signs in without it:

```bash
kubectl exec deploy/scadbuddy -- python -m scadbuddy.auth.break_glass
```

prints a sign-in URL with a one-time code (ten minutes, single use). Opening it gives a
`break_glass` session for an hour, shown with a banner. The other way back is
`SCADBUDDY_AUTH_MODE=observe` and a rollout.

People mint **personal access tokens** (`sbpat_…`, read or write, with an expiry) in
Settings for `bambuddy-fs` and other clients of the API; a token reaches the API routes
but never sign-in, session or credential management.

## Mounting the library (bambuddy-fs)

`tools/go/bambuddy-fs` mounts Bambuddy's print library, through ScadBuddy's API, as a
FUSE filesystem, as a binary built from the workspace or as a container image. See
[its README](tools/go/bambuddy-fs/README.md).

## Deploying

ScadBuddy runs on the homelab cluster from
[eh-homelab/clusters](https://github.com/eh-homelab/clusters)
(`applications/scadbuddy/scadbuddy.yaml`, deployed by ArgoCD, the render
worker's `applications/scadbuddy/scadbuddy-render.yaml`, the print worker's
`applications/scadbuddy/scadbuddy-print.yaml`, and the flow runs' worker's
`applications/scadbuddy/scadbuddy-projects.yaml`). Those manifests pin the
image **by digest**; this repo's workflows are what move the pin.
Nothing here talks to the cluster.

The backend needs its database (#401): the manifest must set
`SCADBUDDY_DATABASE_URL` (the cluster's `scadbuddy-db`), or the pod never
becomes ready and its log names the missing variable. The settings live in that
database, so the Bambuddy connection a deployment needs from the first start
comes from `SCADBUDDY_BAMBUDDY_URL`, `SCADBUDDY_BAMBUDDY_API_KEY` (from a Secret)
and `SCADBUDDY_PUBLIC_URL`. Every hostname the UI is served under must be the
public URL or listed in `SCADBUDDY_ALLOWED_ORIGINS`: from any other, browser writes
are refused with a `403` and a `refused a ... from origin ...` log line (#962), and
live updates are unavailable.

Never mount a container-runtime socket (Docker, containerd, any CRI socket) or any
other privileged Unix socket into the API container. The editor's language server,
`openscad-lsp`, reads user-supplied source and is kept off the network by a seccomp
filter (`backend/scadbuddy/editor/nonet.py`), but that filter still allows `AF_UNIX`:
the process can connect to any filesystem socket the container can see, and a runtime
socket would give it root on the node.

### Payment webhooks (#4957)

The front door (Pomerium and the LAN gateway) stays in front of every route except
this one and the agent's bearer-token paths, which check their own credential: `/mcp`,
`/mcp/workspace/` and the plugin feed's three reads (`…/plugin-feeds/{feed}/marketplace.json`,
`…/plugins/{name}/versions/…` and `…/plugins/{name}/archives/…`; eh-homelab/clusters#4017
and #4368). The feed's Settings routes under the same prefix take no token and stay
behind the front door. A
payment provider must reach `POST /api/v1/payments/webhooks/<provider>` from the
internet, so route only the path prefix `/api/v1/payments/webhooks/` from the public
host to the API Service, and no other path. That route takes no session: the
provider's signature is its credential, a bad signature is a `400` that records no
event or money, and a body above 256 KiB is a `413`. Enter the webhook URL
`https://<public host>/api/v1/payments/webhooks/<provider>` in the provider's own
dashboard, where its webhooks are set up. Connecting a provider
(`PUT /api/v1/payments/providers/<provider>`, by a person signed in) needs
`SCADBUDDY_SECRET_KEY_FILE` (see "Encrypted API keys" below): the account's secret is
sealed with that key.

#### Stripe (#4958)

In the Stripe Dashboard, add a webhook endpoint with the URL
`https://<public host>/api/v1/payments/webhooks/stripe` and these events:
`checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`checkout.session.async_payment_failed`, `checkout.session.expired`, `refund.created`,
`refund.updated`, `refund.failed` and `charge.updated` ([webhooks](https://docs.stripe.com/webhooks),
[refund events](https://docs.stripe.com/refunds#refund-events)). Each refund is recorded
once, for its own amount, when Stripe says it succeeded. A recorded refund that then fails
or is cancelled ([failed refunds](https://docs.stripe.com/refunds#failed-refunds)) gets a
payment that cancels it, so the balance owed goes back up; one that fails before it
succeeded writes nothing. Then, in
Settings › Shop › Payments, connect Stripe with a secret key (`sk_…`) or a restricted key
(`rk_…`) and the endpoint's signing secret (`whsec_…`). A restricted key needs write
access to Checkout Sessions and read access to PaymentIntents and balance transactions
([restricted keys](https://docs.stripe.com/keys/restricted-api-keys)). Each payment
request is a Checkout Session for the request's amount. The customer sees the payment
methods the account has turned on, so card, and US bank account (ACH) when it is on. A
bank payment shows as `pending` until Stripe says it settled, and as `failed` when it
did not. The Stripe fee is recorded on the order's costs once Stripe's balance
transaction gives it.

#### PayPal (#4959)

In the PayPal Developer Dashboard, open the REST app (sandbox or live) and add a webhook
with the URL `https://<public host>/api/v1/payments/webhooks/paypal` and these events:
`CHECKOUT.ORDER.APPROVED`, `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.PENDING`,
`PAYMENT.CAPTURE.DECLINED` and `PAYMENT.CAPTURE.REFUNDED`
([event names](https://developer.paypal.com/api/rest/webhooks/event-names/)). Then, in
Settings › Shop › Payments, connect PayPal with the environment (`sandbox` or `live`), the app's
client ID and secret, the webhook's ID, and Venmo `off` or `on` (below). ScadBuddy checks the credentials and that the
webhook sends those events. The page then shows "Connected as PayPal app … (sandbox)" or
"(live)". Each payment request is a PayPal order for the request's amount. The customer
pays with a PayPal balance or a card on PayPal's page. When the customer approves the
payment, ScadBuddy decides whether to capture it. It captures only while the request is
open (or failed, after a declined method) and the order still takes money. The request
then reads pending, and PayPal says whether the capture completed, is pending, or was
declined. A method PayPal declines at capture leaves the request failed, and the customer
can approve the same page again with another method. A capture PayPal does not answer
(an error, or no reply in time) may still have landed, so the request stays pending, and
a cancel or a manual payment on it is refused, until PayPal's capture event or its retry of the
approval settles it. Every webhook is checked with
PayPal's verify-webhook-signature call before ScadBuddy reads it
([verify](https://developer.paypal.com/docs/api/webhooks/v1/#verify-webhook-signature_post)).
When neither comes (PayPal retries an event for 3 days), the housekeeping sweep reads the
PayPal order, from an hour after the approval, then with a backoff: a capture it finds is
recorded as its event would be, an order still approved with no capture is captured again
while the order takes money (else the request is failed), a capture still pending at
PayPal is read once a day in case its completion event is lost too, and a voided order,
one never told after about five days of reads, or a capture still pending at PayPal 30
days after the approval (an eCheck usually clears in 4 to 7 business days,
[PayPal](https://www.paypal.com/us/cshelp/article/what-is-an-echeck-help285); for a
request approved before this sweep shipped, 30 days after the upgrade) leaves the
request failed. So a pending request never blocks its order's cancel for good.
The PayPal fee comes from the capture and is recorded on the order's costs. Each refund
is recorded once, for its own amount, when PayPal says it completed. A refund that is
still pending when PayPal sends `PAYMENT.CAPTURE.REFUNDED` is read again once; PayPal
names no event for a pending refund that completes later
([event names](https://developer.paypal.com/api/rest/webhooks/event-names/)), so one still
pending then is not recorded: record it by hand when PayPal shows it completed. PayPal
has no call that voids an order. A cancel ends the request (open or failed; a pending one
is refused, because money is on its way, and so is the cancel of its order), and
ScadBuddy never captures a later approval of a cancelled request. As defence in depth,
the cancel also marks the order's `custom_id`; PayPal takes that mark only on an order
the customer has approved
([PATCH](https://developer.paypal.com/docs/api/orders/v2/#orders_patch)). When PayPal
cannot be reached then, the housekeeping sweep tries the mark again with a backoff: 5
minutes first, the wait doubling after each failed try, at most a day. A capture that
completed or was already under way before the cancel is recorded as a payment on the
cancelled request: refund it in PayPal if it is not wanted. ScadBuddy captures only orders
it made (a request id in `custom_id`), but use a REST app of its own all the same.
Disconnecting PayPal is refused while a request is open, pending or failed, since a failed
request's page can still be approved: cancel it first. A
chargeback or reversal (`PAYMENT.CAPTURE.REVERSED`) is not tracked: the request stays
paid.

#### Square (#5666)

In the Square Developer Console, open the application, choose Sandbox or Production, and
add a webhook subscription with the notification URL
`https://<public host>/api/v1/payments/webhooks/square` and the events `payment.created`,
`payment.updated`, `refund.created` and `refund.updated`
([webhooks](https://developer.squareup.com/docs/webhooks/overview)). Then, in
Settings › Shop › Payments, connect Square with the environment (`sandbox` or `production`), the
location ID that takes the payments, the notification URL exactly as the subscription
has it, the access token and the subscription's signature key. Square signs each webhook
over that URL and the body, so a URL that differs by one character refuses every webhook
([validate notifications](https://developer.squareup.com/docs/webhooks/step3validate)).
The access token needs `ORDERS_READ`, `ORDERS_WRITE`, `PAYMENTS_READ`, `PAYMENTS_WRITE`
and `MERCHANT_PROFILE_READ`
([permissions](https://developer.squareup.com/docs/oauth-api/square-permissions)).
ScadBuddy checks that the location is active and that it takes payments in the shop's
order currency ([Location](https://developer.squareup.com/reference/square/objects/Location)):
a location in another currency is refused. When the order currency is changed later,
the page warns that payment links for orders created from then on will fail (existing
orders keep their currency) until Square is connected again with a location in that
currency. A Square account connected before the location's currency was kept (#5744)
shows "Currency not checked; reconnect to check it." until it is connected again. The
page then shows
"Connected as Square location … (sandbox)" or "(production)". Each payment request is a
Square payment link for the request's amount, named for the order, with the request in
its payment note ([CreatePaymentLink](https://developer.squareup.com/reference/square/checkout-api/create-payment-link)).
A completed payment is recorded on the request, tip included; a bank (ACH) payment shows
as `pending` until it completes, and as `failed` when it does not. A declined card leaves
the request open: the customer can try again on the same link. The Square fee comes from the
payment's processing fee, which Square may add in a later `payment.updated`, and is
recorded on the order's costs once. Each refund is recorded once, for its own amount,
when Square says it completed; one that is then rejected or fails gets a payment that
cancels it. A cancelled request's payment link is deleted, which cancels its Square
order ([DeletePaymentLink](https://developer.squareup.com/reference/square/checkout-api/delete-payment-link)).
Cash needs no provider: record it as a manual payment.

#### Venmo (#4960)

Venmo is a funding source of PayPal, for US buyers paying in USD. Only PayPal's
JavaScript SDK offers it, and PayPal's own approval link never does
([Pay with Venmo](https://developer.paypal.com/docs/checkout/pay-with-venmo/)). Venmo
needs a pay page on the storefront, `/pay#<token>`, that renders PayPal's buttons for the
request's PayPal order. That page is the storefront's (#5283 phase 4) and is built. Until its sandbox
measurement is made and `PAY_PAGE_READY` flips, PayPal's connect form shows Venmo `on` as unavailable, a connect
with `on` is refused (409 `venmo_page_missing`), a connect that leaves Venmo out saves
`off`, and every PayPal request keeps PayPal's own approval link. Once it is
switched on, the link rewrite and the toggle work: with Venmo `on` (which also needs
`SCADBUDDY_STOREFRONT_PUBLIC_URL` on the API, the storefront edge's origin), each USD
PayPal request will link to that page. Its token is 32 random bytes. ScadBuddy keeps
only its sha256 and drops it as soon as the request is paid, cancelled or expired, or
is linked again without one, so a spent token never opens the page again, and turning
Venmo off ends every pay link at once. The page offers nothing while a capture is
pending (a PayPal approval moves the request there), and works again if the capture
fails, since a failed request can be approved again. While Venmo is on, a PayPal
payment is recorded with its funding source; one approved by Venmo and captured after
the shop turned Venmo off is recorded as PayPal's. Nothing links those requests again with PayPal's own approval
link, so after turning Venmo off, cancel each open PayPal request whose link was a pay
page and ask for the payment again. The new request gets PayPal's own link. The edge reads
the request through the API's `POST /api/v1/internal/crud/storefront/pay/checkout`
(storefront service credential; a bare 404 for a token that reads nothing). A payment
funded by Venmo is recorded with method `venmo` and shows as "Paid by Venmo via
PayPal"; when PayPal does not answer the read of its funding source, the capture is
recorded without a method. A Venmo payment to the shop's own username has no merchant API, so record it
by hand: the payment form's method list has Cash, Check, Bank transfer, Venmo, Zelle and
Other.

#### Bank account through Plaid (#4961)

Plaid is not a payment provider: it takes no payment. It links the shop's checking or
savings account; reading its deposits and matching them to orders is a later step of
#4961, which is why Link asks for the Transactions product
([Transactions](https://plaid.com/docs/transactions/)). In the Plaid Dashboard, get the
client ID and the Sandbox or Production secret
([quickstart](https://plaid.com/docs/quickstart/)). In Settings › Shop › Payments, under
"Bank account (Plaid)", save them with their environment; Plaid checks them before they
are kept, sealed under the key file. Then "Link a bank account" opens Plaid Link, where
the shop picks one checking or savings account
([Link](https://plaid.com/docs/link/web/)). ScadBuddy keeps the access token sealed, and
the account's name, type and mask (its last 2-4 characters) only, never an account or
routing number. "Unlink" removes the Item at Plaid
([`/item/remove`](https://plaid.com/docs/api/items/#itemremove)) and drops the token; the
keys stay until "Forget keys". When Plaid refuses the stored keys (a secret rotated in the
Dashboard), "Unlink" drops the link here only, keeps the keys, and says to remove the Item
in the Plaid Dashboard. When the keys are sealed under another key file, "Unlink" cannot
reseal them, so it forgets the keys too: remove the Item in the Plaid Dashboard, then save
the keys again. Without `SCADBUDDY_SECRET_KEY_FILE`,
"Unlink" is refused and the link stays, since the file may be mounted again. With the sweeps on, each housekeeping
run reads the account's new posted deposits
([`/transactions/sync`](https://plaid.com/docs/api/products/transactions/#transactionssync))
and suggests the orders each may pay: one whose number (`ORD-2026-12`) is in the deposit's
text, or one whose balance equals the deposit. A suggestion records nothing: the order
page lists it under "Suggested bank deposits", where "Record this deposit as payment"
records it once as a `bank_transfer` payment whose reference is Plaid's transaction id,
and "Not this order" hides it for good, after an unlink and a new link too. If the bank
later changes or removes a deposit already recorded, the order page warns until the shop
records the difference as a `bank_transfer` payment with the transaction id as reference
(payments are never edited). A cancelled order takes no payment and shows no such warning.
With `SCADBUDDY_STOREFRONT_PUBLIC_URL` (else `SCADBUDDY_PUBLIC_URL`) set, Link registers
`https://<that host>/api/v1/payments/bank/webhook` for the account's webhooks
([webhooks](https://plaid.com/docs/api/webhooks/)). The storefront's host comes first because
Plaid must reach it from the internet, and the back office may be LAN-only; the deployment
then routes that one path to the API (eh-homelab/clusters `httproute-storefront.yaml`). An
account linked before that URL was set, or while it named another host, keeps the old one
until it is linked again. Each webhook is checked by its
`Plaid-Verification` JWT
([webhook verification](https://plaid.com/docs/api/webhooks/webhook-verification/)).
`SYNC_UPDATES_AVAILABLE` reads the new deposits at once. When the bank needs the shop to
sign in again (`ITEM_LOGIN_REQUIRED`), the card shows "Reconnect", which opens Link's
update mode ([update mode](https://plaid.com/docs/link/update-mode/)). The bank's
text is kept with every run of five or more digits masked, a run going on across single
spaces or hyphens (so an IBAN printed in groups is masked); an order number is masked
too, and only the number of an order that exists is put back, written as ScadBuddy writes it
(so an account number dressed as an order number never survives). The migration
`20261109T1420Z_bank_deposits_remask.sql` masks the text stored before this rule, in
`bank_deposits` and in the notes of a payment recorded from a deposit: every order number,
and every run of four or more digits (a run going on across single spaces or hyphens). The page's Content-Security-Policy allows Link's one
script, its frame on `cdn.plaid.com` and Plaid's two API hosts. ScadBuddy cannot set the
bank Stripe pays out to: set it in the Stripe Dashboard.

### Authentication on the deployment (#4975)

What signing in is and what each `SCADBUDDY_AUTH_MODE` does is under "Signing in"
above. On the deployment, besides that login's variables (`SCADBUDDY_AUTH_MODE`,
`SCADBUDDY_AUTH_OIDC_ISSUER`, `SCADBUDDY_AUTH_OIDC_CLIENT_ID`, and
`SCADBUDDY_AUTH_OIDC_PRIVATE_NETWORK=true` for an issuer inside the cluster), every
service that calls the API presents a **service credential** (`Authorization: Bearer
sbsvc_…`): the agent sidecar, the print worker (`--queue bambuddy`) and the flow runs'
worker (`--queue projects`). None of them reads a credential view: each exchanges a proof
(below), and needs no KEK for it (#5298, #5299 step 12). Settings › Access & security › Service
credentials lists and revokes them, and rotates the agent's sealed one, which the API still
issues (`service_credentials_agent`) although the agent no longer reads it.

**The service-token exchange (#5494).** A caller can prove who it is instead, and get a
15-minute credential with no sealed copy and no database read
(`docs/superpowers/specs/2026-11-05-service-credentials-without-db-design.md`, PR #5332).
It presents its proof at `POST /api/v1/auth/service-token` (RFC 8693 form fields
`grant_type`, `subject_token`, `subject_token_type`) and renews the credential at half-life
and at once after a 401. Each caller picks its proof with one variable; setting both is a
start error, and setting neither is a start error too on every caller that holds no
database (render, print, projects and the agent, #5299 step 12):

| Proof | On the caller | On the API |
|---|---|---|
| Kubernetes | `SCADBUDDY_SERVICE_TOKEN_FILE`: a projected ServiceAccount token, audience `scadbuddy`, from a projected volume (not `subPath`) | `SCADBUDDY_SERVICE_ACCOUNT_NAMESPACE` (e.g. `bambuddy`); the API asks the apiserver with a TokenReview, with its own token, and reads the cluster's issuer discovery and JWKS. The API needs two roles: `system:auth-delegator` (TokenReview) and `system:service-account-issuer-discovery` (the discovery and the JWKS). A default ClusterRoleBinding [gives the second to every ServiceAccount](https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/#service-account-issuer-discovery) (`system:serviceaccounts`); an explicit binding to the API's ServiceAccount (eh-homelab/clusters#3246) keeps the JWKS read from depending on that default |
| Bootstrap (compose, a laptop) | `SCADBUDDY_SERVICE_BOOTSTRAP_FILE`: its random secret, at least 32 characters | `SCADBUDDY_SERVICE_BOOTSTRAP_DIR`: one file per caller, named after it (`render`, `print`, `projects`, `agent` …); only the hashes are kept. A file named `fleet-rotator` or `fleet-rotator.<machine>` is skipped with a warning: a fleet machine uses an access token of scope `fleet`, and the GitHub secret worker its ServiceAccount |

The API takes a proof only when its own variable is set. The ServiceAccounts it maps are
`scadbuddy-render` (caller `render`), `scadbuddy-print`, `scadbuddy-projects`,
`scadbuddy-agent-worker` and `scadbuddy` (both `agent`), and the others in
`SERVICE_ACCOUNTS` (`backend/scadbuddy/auth/exchange.py`); `default`, any other
ServiceAccount and any other namespace are refused, and so is a token bound to no pod.
Each Kubernetes credential is bound to its pod's name and uid. The route answers at most 6
exchanges a minute per pod and 30 per caller, then `429` with `Retry-After`. Before any
TokenReview the API checks a token offline against the cluster's JWKS, fetched from the
apiserver with its own token and kept an hour; an unknown `kid` refetches it at most
every 30 s. When the hourly refresh fails, the last good JWKS still serves for up to 24 h
after the first failure (TokenReview still decides every token, an unknown `kid` is still
refused), the refresh is retried at most every 30 s, and each such use is logged and
counted in `scadbuddy_service_jwks_stale_uses_total`; after 24 h every Kubernetes exchange
answers `503`. The check covers the signature (RS256 or ES256 only), `iss` (from the
apiserver's `/.well-known/openid-configuration`), `aud` containing `scadbuddy`,
`exp`/`nbf` with 30 s of skew, a `kubernetes.io.pod` claim with a `name` and `uid` (a
token bound to no pod is refused), and a `sub` that names a caller above. A token that fails
is refused `401` with no TokenReview and spends nothing, so forged or junk tokens never
hold a real caller back. Each API process sends at most 60 TokenReviews a minute, then
answers `429` (`result="limited"`). A bootstrap secret is checked locally against its
hash, with no budget; a `client_id` sent beside any proof must name the caller it proves.
The counter
`scadbuddy_service_token_exchanges_total{caller, proof, result}` counts them. An exchange
the API answers `404` (an older API pod during a roll) falls back to the view while the
caller still has a database URL, except on the workers that hold no database (render,
print and projects) and the agent: they take the exchange only (`exchange_source`; the
agent's `ExchangeCredential`, #6501), since the CRUD areas they wait for come only from an
API that serves the exchange (#5298). The API's own in-process `projects` worker gets its
credential minted in memory. `GET /api/v1/auth/service-credentials` returns each
credential's `proof`, `pod_name` and `pod_uid` (the Settings page does not show them, or the
`render` caller, yet), and the API also revokes every credential of a pod
(`DELETE /api/v1/auth/service-credentials/pods/{pod_uid}`) and suspends a caller
(`PUT`/`DELETE /api/v1/auth/service-callers/{caller}/suspension`), which refuses its
exchanges and revokes what it holds until it is resumed.

**The CRUD port (#5298).** The API process also listens on `SCADBUDDY_CRUD_PORT`
(default `8082`), started by the app itself, so the image's one `uvicorn` command serves
both ports. That port answers only the CRUD routes of the workers and the storefront
edge (`/api/v1/internal/crud/<caller>/…`, each refused without that caller's service
credential in every `SCADBUDDY_AUTH_MODE`), `POST /api/v1/auth/service-token` and
`/healthz`; every other path is a plain `404` there. The exchange stays on `8080` too. A
pod admitted only to `8082` (the render worker's) reaches nothing else of the API. A
second dev API on one host must set `SCADBUDDY_CRUD_PORT` (`0` picks a free port).
`GET /api/v1/internal/crud/<caller>/areas` lists the CRUD areas the pod serves to that
caller. A write that is not idempotent by itself takes an `Idempotency-Key`; its reply is
kept 24 h in `crud_requests`, written in the write's own transaction, and a retry with the
same key gets it back (another body under the same key is `422`).

**The callers' old database roles (#5210).** #5210 gave each caller a role of its own.
Those roles are retired: no caller connects as one, and the API only revokes what they
held (see the next paragraph). Each caller today:

| Caller | Role | Its `SCADBUDDY_DATABASE_URL` |
|---|---|---|
| render worker | none: the worker has no database client and ignores the URL (#5298 Task 20); the API revokes everything the role `scadbuddy_render` held at every start where the role still exists (#5298 Task 22) | none: prod sets none and has no such role (eh-homelab/clusters#3555, #3566, #3578; measured 2026-11-14) |
| print worker | none: the worker holds no pool and no KEK. It exchanges its proof only (`exchange_source`, no view fallback) and ignores `SCADBUDDY_DATABASE_URL` with a warning; with no proof it refuses to start (#5298 Task 33). The API revokes everything the role `scadbuddy_print` held at every start where the role still exists (#5298 Task 35) | none: prod sets none and has no such role (as above) |
| flow runs' worker | none: the worker has no database client and ignores the URL (#5298); the API revokes everything the role `scadbuddy_projects` held at every start where the role still exists | none: prod sets none and has no such role (as above) |
| agent sidecar and agent worker | none: nothing connected as `scadbuddy_agent` (prod's `pg_stat_activity` showed no session of it on 2026-11-05, `docs/security/trust-boundaries.md`), and the agent has no SQL client and ignores `SCADBUDDY_DATABASE_URL`, `SCADBUDDY_SECRET_KEY_FILE` and `SCADBUDDY_SECRET_KEY_PREVIOUS_FILE` with a warning (#5299 step 12). The API revokes everything the role `scadbuddy_agent` held at every start where the role still exists; eh-homelab/clusters#3965 dropped the role itself (`backend/scadbuddy/auth/revoke.py` `RETIRED_ROLES`, PR #6906) | none: eh-homelab/clusters#3965 removed the URL and the KEK from both and dropped the role (measured 2026-11-22) |

No caller gets a role of its own any more, and the API grants none: it only revokes the
retired roles (`backend/scadbuddy/auth/revoke.py` `RETIRED_ROLES`) at every start, and logs
for each one that still exists how many relations it is granted or owns and its open
sessions ("a retired caller's role still exists"), which the retirement order's checks
read (root `CLAUDE.md`, "Database access").

On 2026-11-05 the render, print and projects workers connected as their own roles (the
projects worker has made no connection since 2026-11-07, and the print worker none since
its build `sha-4d71920`, read in `pg_stat_activity` on 2026-11-14, #5298; the render
worker has had no database client since #5298 Task 20, PR #5665), and
the agent sidecar and the agent workers still connected as the owner. **The target
(#5295) replaces these roles.** A role per caller in one database is not a boundary, so
only the CRUD service (the API) will hold a database secret. Every other caller becomes an
HTTP client of it with its service credential, and loses its role and grant list: the
workers in #5298, the agent in #5299. Then #5297 authenticates `/api/v1/internal/*`,
#5296 moves untrusted template code out of pods with a database secret, and
eh-homelab/clusters#3182 limits Postgres to the CRUD service. Who holds what today, and
the zones: [docs/security/trust-boundaries.md](docs/security/trust-boundaries.md).

**The rollout** (spec §9.1), each step its own manifest change in
[eh-homelab/clusters](https://github.com/eh-homelab/clusters):

1. In `off`: set the issuer and client id, register the redirect URI at the issuer,
   save the client secret and the sign-in rule in Settings › Access & security › Sign-in, and sign
   in once to check it.
2. Give each caller its proof (`SCADBUDDY_SERVICE_TOKEN_FILE`, above) and roll them, so
   every caller presents its credential.
3. `SCADBUDDY_AUTH_MODE=observe` on the API and the agent sidecar. Nothing is refused;
   the API counts what `enforce` would refuse in `scadbuddy_auth_would_refuse_total{class,
   reason}`, and both log it once a minute (`enforce would refuse …`).
4. Watch the counter until it stops rising for every class and reason across a period in
   which every caller has run: people in the browser and in Bambuddy's frame, the agent
   (a chat, a flow run), a print, `bambuddy-fs` with a personal access token. A
   `no_credential` count on `internal.*` is a worker without its credential, and an
   `out_of_scope` count there is a credential without that class (a 403, #5514); `no_request_header`
   is a page older than the request header; `author_header` is a caller naming an author
   it may not.
5. `SCADBUDDY_AUTH_MODE=enforce` on the API and the agent sidecar. The API refuses to
   start without a usable login, so a broken login fails the new pod's readiness and the
   rollout keeps the old pods. The maintainers' own prod never takes this step, on purpose
   (the owner's decision of 2026-11-17: its front door already gates people). It runs
   `off`, or `observe` while a measurement runs (`observe` for #5297 on 2026-11-21, read
   with `kubectl -n bambuddy get deploy scadbuddy`), so its manifest is not an unfinished rollout.

The way back is `SCADBUDDY_AUTH_MODE=observe` and a rollout; with the issuer down, a
person signs in with the break-glass link
(`kubectl exec deploy/scadbuddy -- python -m scadbuddy.auth.break_glass`). The default
for a new install stays `off`.

A deploy that rolls the pod also migrates the database at startup
(`backend/scadbuddy/migrations/`: `20260928T0630Z_events.sql` adds the `events`
log, `20260928T0724Z_analyzer_decisions.sql` the print analyzers'
`analyzer_decisions`, and `20260928T0840Z_settings.sql` the settings tables). The
event log's retention is `SCADBUDDY_EVENT_LOG_RETENTION_SECONDS` /
`SCADBUDDY_EVENT_LOG_RETENTION_ROWS` / `_KINDS` (see the render queue settings above); the
defaults need no manifest change.

```mermaid
flowchart LR
    A[push to main] --> B[Build Image]
    T[publish release vX.Y.Z] --> B
    B -->|main build| C[Deploy main]
    T --> D[Deploy release]
    C --> R[deploy.reusable.yml]
    D --> R
    R -->|"PR deploy(scadbuddy): version<br/>auto-merge armed"| K[eh-homelab/clusters]
    K -->|merge| G[ArgoCD sync]
    G --> V[scadbuddy-verify-deploy.yml<br/>/healthz revision == pinned]
    V -->|comment| K
    V -->|release notes or commit comment| S[this repo]
```

### The two paths

| Path | Trigger | What gets pinned | Reports to |
|---|---|---|---|
| **Continuous** — `deploy-main.yml` | `Build Image` succeeds for a push to `main` | `scadbuddy:sha-<short>@sha256:…` | a comment on the commit |
| **Release** — `deploy-release.yml` | a GitHub release `vX.Y.Z` is published (pre-releases excluded) | `scadbuddy:X.Y.Z@sha256:…` | a `## Deployment` section appended to the release notes |

Both call `deploy.reusable.yml`, which:

1. mints an `eh-homelab-org-runners` App token scoped to `clusters`
   (contents + pull requests) — never `GITHUB_TOKEN`, which cannot write to
   another repo and whose PRs would not run clusters' own CI;
2. rewrites the image line and the three `scadbuddy.eh-homelab.io/*`
   annotations (`version`, `revision`, `source`) in `scadbuddy.yaml`, and in
   `scadbuddy-render.yaml`, `scadbuddy-print.yaml` and `scadbuddy-projects.yaml`
   (#547, #1060, #1057). The workflow tolerates a missing worker manifest, noting
   its absence and pinning the rest, from before clusters added them. Each
   file must have exactly one such image line and one of each annotation, before
   and after the rewrite, or the deploy stops. In the same PR it refreshes the
   dashboards' vendored copy in clusters (eh-homelab/clusters#3734):
   `clusters/prod/scadbuddy/grafana/` holds a byte-for-byte copy of this repo's
   `deploy/grafana/` (`kustomization.yaml` and every `*.json`) and a `.revision`
   file with the 40-hex commit it came from. The deploy fetches `deploy/grafana/`
   at the same revision through the contents API, checks each file against its
   git blob sha, replaces the copy's `kustomization.yaml` and `*.json` (so a
   removed dashboard goes too), and writes `.revision`. A revision with no
   `deploy/grafana/` keeps the copy, and the PR says so; a name other than
   `kustomization.yaml` or `[a-z0-9-]+.json`, or a subdirectory, stops the deploy.
   The copy is optional: an overlay without that directory deploys the images
   alone with a notice. Clusters used to pull `deploy/grafana` in as a remote
   kustomize resource (`…//deploy/grafana?ref=<SHA>`), which Argo CD's
   repo-server failed to fetch in prod, wedging syncs; an overlay that still
   names it, in any form, stops the deploy;
3. opens **one** PR, `deploy(scadbuddy): <version>`, on the fixed branch
   `deploy/scadbuddy`, and arms `gh pr merge --auto --squash`. A newer deploy
   first waits up to 90 minutes (two 45 minute rounds, #6368) for an older open
   one to land, and closes it and
   replaces the branch only when it cannot (a failed CI run, a conflict,
   auto-merge off) or is still open after the wait (#5168: the PR's
   checks take 15 to 40 minutes, and closing it at every merge kept prod on one
   build for hours during a run of merges). This one job carries a concurrency
   group shared by both paths, so only the wait and the branch/PR handling
   serialise — a release's image wait never holds up a main deploy. GitHub
   keeps one running and one queued job per group and drops the queued one
   when a third arrives, so the **newest** request always runs, and a burst of
   merges deploys its first and its last build; an overtaken deploy is
   reported (⚠️ on the commit or release) rather than lost, and re-running it
   deploys that build anyway.

The clusters ruleset (`CI Summary` + `claude-review`) gates the merge; the
merge is the deploy. ArgoCD then syncs the `scadbuddy` Application, and
clusters' `scadbuddy-verify-deploy.yml` (on a LAN runner, since GitHub-hosted
runners cannot reach the cluster) polls the pod's `/healthz` until it reports
the pinned `revision` — the commit stamped into the image at build time by
`SCADBUDDY_REVISION` — then posts the result on the deploy PR and back here.
That is a stronger proof than "the image field changed": the ReplicaSet rolled
and the new pod is serving that exact build.

### The API's rollout and its `library` worker (#4090)

The API rolls out with `RollingUpdate`. The `library` queue's worker inside it is
the API build's version of the Worker Deployment `scadbuddy-library`, so old and new
replicas may poll the queue side by side. At start each replica makes its build
current (retrying, as the render worker does), then waits for the queue to route to
it, up to 60 s, before it sets up the housekeeping and preview Schedules. From then on
Temporal hands every new workflow task and every new activity of the queue to the
current build: its workflows are all auto-upgrade, and an auto-upgrade run's activities
start on its target version
([Worker Versioning](https://docs.temporal.io/worker-versioning): "an Activity starts
on the Target Worker Deployment Version of the Workflow"). An old replica keeps only
the attempts it had already started. A replica does not drain on stop: an open run
moves to the current build at its next task, and an attempt cut off by the stop is
retried there. Nothing needs setting in the manifest: the deployment name is fixed and
the build id is `SCADBUDDY_REVISION`, stamped into the image. Measured on the dev
server (`tests/test_library_versioning.py`): the queue routes to a build 0.2-0.3 s after
it is made current, and a sweep released before then went to the old build.

The first rollout of #4090 itself goes from unversioned replicas to versioned ones.
Once the new build is current, unversioned workers get no more tasks, and in-flight
unversioned runs move to the versioned build at their next task
([migration guide](https://docs.temporal.io/production-deployment/worker-deployments/unversioned-to-versioned-migration)).
Those are the replay-compatible runs an unversioned worker would have replayed anyway.

A replica makes its build current once, when it first connects, not each time its
worker restarts, so a replica of an older build that restarts its worker late in a
rollout does not take the deployment back from a newer one.

**A migration the old build cannot run beside.** With `RollingUpdate`, old replicas keep
serving after the new build's migrations commit, until they stop. Two K1 changes (#6949)
had such a window (#8256):

- The property history's trigger (`20261126T0308Z_property_history_events.sql`) refuses a
  property remove with no `scadbuddy.actor`. An old replica never sets it, so its orphan
  sweep and property removes fail with "a property remove needs scadbuddy.actor".
- After the K1 inventory migrations, Go core writes the stock. An old replica still runs
  phase 2's Python stock writes until it stops.

Both windows end with the roll. A later migration of this kind says so in its PR. If the
window is not acceptable, roll the API with `Recreate` for that change.

**Rolling back to an image from before #4090** stops the `library` queue. Unversioned
workers get no tasks while `scadbuddy-library` has a current version, and the old
image never clears it. Before the old pods start, run
`temporal worker deployment set-current-version --deployment-name scadbuddy-library --unversioned`
(or set it in the Temporal UI). Housekeeping, the preview backfill, library commands,
flow trigger fires and a store migration wait until you do. clusters' PostSync promote
hook (`temporal-promote-workers.yaml`) would also try to make the old revision current
and fail that sync: take `scadbuddy-library` out of its list for such a rollback. Rolling back to any build
from #4090 on needs nothing: its pods make their own build current.

**Rolling back past a quote line's new key (#9436).** A quote's lines are stored as JSON
(`backend/scadbuddy/orders/models.py` `QuoteLine`). Since #9436 a build reads a stored line
whose keys it does not know and leaves them out. A build from before #9436 refuses such a
line, and a read of its quote answers 500: a rollback to a build from before #9434 does so for
every quote written since #9434, whose filament lines carry `filament_id`, `grams` and
`cost_per_kg`. Roll forward instead.

**Saved outputs during a roll-out (#7257).** Since the cut-over's second release, an
output's row and blobs are its only record, and no copy runs. Its migration refuses to
run until the first release wrote the cut-over mark and every row's bytes are blobs: a
refused pod restarts, and the pods of the first release go on serving. Upgrade from the
first release only, once `GET /api/v1/outputs/copy-status` named `cut_over_at` and
`bytes.pending` was 0 ([The cut-over](docs/architecture/data.md#the-cut-over)). #7887
removed that route after the second release, and its second step drops the mark's table
after the second release's migration has read it.

### Render worker (#424)

Renders run on a separate worker. It is the
**same image** run as `python -m scadbuddy.worker`, and it serves `/healthz`
(`{"ok": true, "build_id": …, "task_queue": …}`) on port **9090**.
Probe that port: the image's `HEALTHCHECK` is the API's 8080.

- **A remote store (#5298 plan D11).** The worker holds no database, so it runs only on
  the `s3` store (the API refuses the `bambuddy` store since #7257). On `local` it refuses to start, and its log says why: the
  local store runs only in-process (`SCADBUDDY_TEMPORAL_WORKER_INPROCESS`), on the API's
  own volume and git. The worker's `/data` is its own (an `emptyDir` is enough). It
  renders from the template snapshots that the API stores, writes each piece to the
  store, and keeps a cache of pieces under `/data/blobs/` (or
  `SCADBUDDY_BLOB_CACHE_DIR`, where it is set).
- **Environment:** `SCADBUDDY_TEMPORAL_ADDRESS`,
  `SCADBUDDY_TEMPORAL_NAMESPACE`, `SCADBUDDY_TEMPORAL_TASK_QUEUE_RENDER`,
  `SCADBUDDY_DATA_DIR`, `SCADBUDDY_REVISION`, which is the worker's **build
  id** (the image stamps it), `SCADBUDDY_API_INTERNAL_URL`, the API's CRUD port
  (`http://scadbuddy:8082`; the worker reads and writes all its data through it, below),
  and `SCADBUDDY_SERVICE_TOKEN_FILE` (or `SCADBUDDY_SERVICE_BOOTSTRAP_FILE`), the proof it
  exchanges for its service credential. The proof is required: without one the worker
  refuses to start, since it has no other source of a credential. It needs no database
  secret: nothing on the worker reads `SCADBUDDY_DATABASE_URL`, and when it is set the
  worker logs that it ignores it. It needs no KEK (`SCADBUDDY_SECRET_KEY_FILE`): the API
  opens the stored keys before it answers.
  The store fields seeded from the environment (`SCADBUDDY_STORE_BACKEND`, the
  Bambuddy and S3 settings, `SCADBUDDY_SOLID_CONCURRENCY` while no row is saved) come
  from the API's environment, not the worker's. Keep the render settings (`SCADBUDDY_RENDER_TIMEOUT`,
  `SCADBUDDY_RENDER_CONCURRENCY`, `SCADBUDDY_SOLID_CONCURRENCY`) the same as the
  API's: the worker runs openscad under them, and the API derives the workflows'
  timeouts from the same values.
- **No database (#5298).** The worker opens no database connection. It reads the
  store's settings (backend, S3 keys) from the API's CRUD route
  `/api/v1/internal/crud/render/settings`, which answers no Bambuddy key, neither the
  render key nor the full one (#7882): the worker runs on the `s3` store only. The API writes a job's row, its events and its activity row for it,
  through the routes under `/api/v1/internal/crud/render/jobs`, holds a done job's blobs
  and records a piece's geometry for it, through `/api/v1/internal/crud/render/blob-refs`
  and `…/render/geometry`, reads and writes the blob index for it, through
  `…/render/blob-index` (it may store, mark or delete only a render job's own pieces, and
  read only those, the library pieces Arrange lays out, snapshots, fonts and uploads; it
  may touch only its pieces, the library pieces and snapshots; every other key is the
  API's: the API drops or forgets a copy the worker cannot read, through
  `…/render/assets/{id}/drop-copy` and `…/render/blob-index/{key}/forget-copy`, and
  forgets a library piece only when its own read, bounded to a minute and made at most
  once a piece in ten minutes, finds the object gone or altered and the row still names it).
  The API reads, marks used and
  records, for the worker, the uploads it fetched, through `…/render/assets`; their files stay on the
  worker's volume, and the API writes a fetched upload's row from its own copy's metadata
  in the store. It takes, renews and releases the worker's library leases, pin holds
  and install slots, through `…/render/leases`, `…/render/pin-holds` and
  `…/render/install-slots`, under the same lock as the API's own library removal, so a
  render or a pin on the worker still holds a removal off; a renew or release must
  name the token the worker took it under, and a lease or hold lives at most five
  minutes unless renewed.
- **The role `scadbuddy_render` (#601)** is gone. The worker's Deployment holds no
  database secret, and prod dropped the role (eh-homelab/clusters#3555, #3566, #3578;
  measured 2026-11-14). The API grants the role nothing and, at every start, revokes
  what it held where it still exists (`backend/scadbuddy/auth/revoke.py`, #5298 Task
  22); with no such role, it does nothing.
- **The worker never migrates.** It waits at start, logging what it waits for,
  until the API serves its CRUD areas (`settings`, `jobs`, `refs`, `blob-index`,
  `assets`, `libraries`) and answers its first read of the store
  settings; it serves `/healthz` only after that. In a rollout where the worker comes up
  first, it starts once the API has.
- **Versioning:** workflows are pinned to the build that started them. At start
  the worker makes its own build the deployment's current version, so a new build
  receives new workflows once it is polling. It retries that for a minute after it
  starts polling, because Temporal 1.28 accepts a build only once it has a poller.
- **Shutdown:** SIGTERM (tini forwards it; no `preStop` needed) starts the
  drain. The worker keeps polling until no workflow pinned to its build is
  running. If its build is still (or again) the current one and another worker of
  that build polls the render queue (seen in the last 90 s), as on a restart of the
  same build (a manifest change, a node drain), it stops after 30 s instead, because
  that worker serves its pinned runs; it logs "stopping without draining" then. A
  current build with no other poller of it drains in full (#4869). A draining worker
  keeps polling, so at the drain's start it marks itself draining in its build
  version's metadata (an entry `draining:<identity>` holding the time, through
  `UpdateWorkerDeploymentVersionMetadata`), and a stopping worker does not count a
  poller with such a mark (#4948). So two pods of one build that stop together (a
  node drain that evicts both) both drain in full. A worker that cannot write its
  mark trusts no other poller; one that cannot read the marks drains in full, and
  one whose mark is gone when it would leave writes it again first. A mark older
  than the drain's bound plus `POLLER_SEEN_WITHIN` (`workflows/client.py`) plus
  `DRAIN_MARK_SLACK` (`worker.py`) is ignored, and each new mark removes those. A
  worker removes its own at start, since a container restarted in its pod keeps
  its identity. The drain lasts at
  most `2 × (SCADBUDDY_RENDER_TIMEOUT + 60) + 120` s. Then the
  SDK gives in-flight activities up to `SCADBUDDY_RENDER_TIMEOUT + 60` s. If the
  drain's bound passes first, the worker exits anyway (it logs "drain timed out"):
  workflows still pinned to its build then have no poller, and their jobs stay
  `running` until that build polls again. Set `terminationGracePeriodSeconds` ≥
  `3 × (SCADBUDDY_RENDER_TIMEOUT + 60) + 120` plus a little slack for teardown
  (e.g. 30 s): **690 s** at the default 120 s timeout. Roll a new build out with
  `RollingUpdate` and `maxSurge >= 1`, so the new build is current before the old
  pod drains. Under `Recreate` the old build is still current when it stops and no
  other worker of it polls, so it drains in full before the new build's pod starts.
- **Readiness (#4869):** `/readyz` on 9090 answers 503 until the render queue routes
  to this build (`/healthz` never waits on it). Point the `readinessProbe` at it (the
  liveness and startup probes stay on `/healthz`): a rolling update then stops an old
  pod only once the new build is current, so the old pod drains rather than leave its
  pinned runs to a build that cannot serve them.
- **Temporal itself** comes from the Temporal operator with a CNPG Postgres in
  `eh-homelab/clusters` (clusters#1454). `SCADBUDDY_TEMPORAL_WORKER_INPROCESS` (the
  API hosting the worker) is for dev and tests only.
- **Upgrading from a release that still had the legacy queue** (before #546): its
  pods render in-process and renew a lease in `render_jobs.heartbeat_at`, which this
  release's first start drops. Do not let one overlap a new pod: stop the old pods
  (or use a `Recreate` rollout) before the new API starts, and start the API before
  the render workers. At start the API fails every render the old queue left
  `running` (no workflow; nothing would finish it), with an error naming the
  upgrade; its `pending` renders are failed too (#1053: nothing reconciles them). From a release
  already on Temporal (#600 or later, `SCADBUDDY_TEMPORAL_ADDRESS` set) there is
  nothing to do. Nothing reads what the legacy queue left on the volume any more:
  `data/jobs/` (job files and `.work` dirs) and `models/*/.renders/` can be deleted.
- **Upgrading to the release with #1053** moves renders onto the command shape: the
  workflow `render-<render key>` inserts its own row. Do not let an older API overlap a
  new one: stop the old API pods (or use a `Recreate` rollout, as the manifest does)
  before the new API starts. An older API beside it would restart this release's
  waiting renders as its own (its reconciler) and count requests into them that the
  workflow never sees (its insert). The older render workers may keep running: they
  finish the renders pinned to their build.
- **Upgrading past #1142** (the first contract step of the durable rollout): upgrade
  from a release that already has #1053. Its migration drops the `render_jobs_pending_key`
  index and the old print watcher's `print_watches` log, which the previous release
  never names, and fails the print runs a pre-#1052 pod left `running` and the renders
  a pre-#1053 API left unsettled, as upgraded. It may roll out beside the previous
  release. `print_runs.heartbeat_at`, `render_jobs.params` and
  `workflow_definitions.script` stay, unread, until the release with #5139 drops them
  (below).
- **Upgrading past #5139** (the second contract step): deploy the release with #1142
  (#5124) everywhere first, with no API or worker of an earlier build left running,
  since an earlier build still reads the columns this one drops. Its migrations drop
  `print_runs.heartbeat_at` and `render_jobs.params`, and drop
  `workflow_definitions.script` only when every flow version names a commit. A version
  without one (an install from before #2503 whose start never moved it into git) keeps
  the column, and the migration logs a `NOTICE`
  (`workflow_definitions.script kept: N flow version(s) have no commit…`) instead of
  failing the start. Such a version reads as missing its script, and its flow takes
  no new version (409 `flow-unmigrated`) until an upgrade through a release from #2503
  to #5124 moves it.

### Bambuddy writes on the `bambuddy` queue (#1052, #1053, #1060)

Print runs and every other Bambuddy write (send, project files, projects,
timelapse pull, sidebar registration, and the inbox copies an output delete takes) run as
Temporal workflows on the `bambuddy` task queue (`SCADBUDDY_TEMPORAL_TASK_QUEUE_BAMBUDDY`),
with `FollowPrint`'s long `follow_print` activity on `<bambuddy queue>-follow`
(`bambuddy-follow` by default), so a followed print never holds a slot a print run or an
operation needs.

**The print worker (#1060)** serves both queues: the **same image** run as
`python -m scadbuddy.worker --queue bambuddy`, the Deployment `scadbuddy-print` in
clusters. It serves `/healthz` (`{"ok": true, "build_id": …, "task_queue": …}`) on
**9090**, like the render worker.

- **No volume.** It does not mount `scadbuddy-data` and runs no template code. It reads an
  output's record, its stored `model.3mf` and the names taken from the model's files from
  the API's cluster-internal routes (`/api/v1/internal/outputs/…`, and a native library
  file's record, plates and bytes from `/api/v1/internal/library/…`, #3827, where a
  native run's per-print copy is also written, #3818; neither in the OpenAPI schema), at `SCADBUDDY_API_INTERNAL_URL` (the API's Service, e.g.
  `http://scadbuddy:8080`; never the ingress). Each of those route groups takes only the
  service credential whose scope names it (#4975: the print worker's covers
  `internal.outputs`, `internal.library`, `crud.print` and, for its layouts, core's shared `crud.blobs`, #10278, and nothing else); in `SCADBUDDY_AUTH_MODE=off`
  and `observe` they still serve anyone who reaches the API, so until `enforce` they are
  internal by path only. The agent's workspace blob routes
  (`/api/v1/internal/workspace-blobs/…`, #4789) are the agent's credential's
  (`internal.workspace`) in the same way: `POST /uploads` is a write path, minting a token
  for one internal PUT of up to 128 MiB with no workflow or row behind it. An output's last print is recorded in
  Postgres (`output_last_prints`); the last print that an older `meta.json` held (now in
  the output's row) still reads for an output not printed since.
- **Environment:** `SCADBUDDY_TEMPORAL_ADDRESS`,
  `SCADBUDDY_TEMPORAL_NAMESPACE`, `SCADBUDDY_TEMPORAL_TASK_QUEUE_BAMBUDDY`,
  `SCADBUDDY_TEMPORAL_SEARCH_ATTRIBUTES`, `SCADBUDDY_API_INTERNAL_URL`, and
  `SCADBUDDY_SERVICE_TOKEN_FILE` (or `SCADBUDDY_SERVICE_BOOTSTRAP_FILE`), the proof it
  exchanges for its service credential. The proof is required: without one the worker
  refuses to start (`exchange_source`, no view fallback). It holds no Postgres pool and
  needs no database secret (#5298): nothing on it reads `SCADBUDDY_DATABASE_URL`, and when
  it is set the worker logs that it ignores it. It needs no KEK
  (`SCADBUDDY_SECRET_KEY_FILE`, `SCADBUDDY_SECRET_KEY_PREVIOUS_FILE`) either, and reads
  neither file (#5298 Task 33): the API opens every sealed value it needs. It reads the
  settings, the Bambuddy key included, from the API's CRUD route
  `GET /api/v1/internal/crud/print/settings` on every use (#5298), as the API resolves
  them, so its own Bambuddy URL and key variables are not read. That answer is
  `no-store`. Every other sealed setting (the render key, the S3 secret) is null in it,
  and so is the rest of the S3 store's connection (`PRINT_UNREAD`; the fields that take
  no null keep their defaults). Its print runs, their outcomes, its operations' records
  and the events it publishes go through the CRUD routes too
  (`/api/v1/internal/crud/print/runs`, `…/outcomes`, `…/operations`, `…/events`, #5298):
  the API writes each with its event and activity row, and takes only the
  `print.progress`, `print.settled`, `printer.report` and `printer.changed` events from
  it, each logged once by its id. Its copies in Bambuddy's library, their slices, its
  slice starts, the print dialog's background slices, the projects' printers, the
  projects without their folder yet and the destinations' touches go through them as
  well (`…/uploads`, `…/slices`, `…/slice-starts`, `…/previews`, `…/project-targets`,
  `…/folderless`, `…/destination-touches`; a slice start, a background slice and its
  claim take an `Idempotency-Key`), and so does its copy lock, a lease on the API
  (`…/copy-leases/{key}`). Its print links, the queue items its runs queued and its
  outputs' last prints go through them too (`…/links`, `…/sends`, `…/last-prints`), and
  so do the printer registry and the printers' LAN reports (`…/printers`, `…/reports`):
  a printer's access code is opened on the API and answered to the print worker's
  credential alone (`…/printers/{id}/access-code`, `no-store`, logged without the code),
  and the worker holds no KEK. The API also opens a virtual printer's sealed access code
  for the worker's run (`…/access-codes/virtual-printer`, the same `no-store` and log
  rule; the seal's key is derived from the KEK for that use alone, so the route opens no
  other secret), and says whether it can open access codes at all (`…/access-codes`): an
  API with no KEK sends an `auto` printer's run through Bambuddy and refuses a `native`
  printer's with a 503 (#5298 Task 33). The rack hotends' usage
  goes through them too (`…/rack`; a LAN start's picks, a queue item's picks, a settled print's rows and a LAN
  start's settles take an `Idempotency-Key`), so the worker holds no rack pool. Through
  them too go the SB spool in each of a native run's trays and their presets, what a LAN
  start uses of them, ScadBuddy's own filament presets and a native slice's start,
  and the SB spools Bambuddy's path offers and maps a plan by (`…/filament/trays`,
  `…/filament/presets`, `…/filament/print-uses`, `…/filament/rows`, `…/filament/bb-to-sb`,
  area `filament`;
  `…/own-presets`, `…/native-slices`; a start's uses and a run's settle take an
  `Idempotency-Key`).
  A LAN print reads a native slice's sliced 3MF by a URL the API mints for it
  (`…/transfer-urls`, #5298 Task 32): the internal blob route's, its token signed under
  the API's KEK and good for 10 minutes, on every `store_backend`, so the pod reaches the
  API only. The API mints one only for a key its content index holds live as a slicer's
  output (kind `slice` with the mark the slice's record step gives it), and only for a
  sliced file of a run in use: a running run, or a LAN run with prints still to start
  (#6122). The run's hold names the file (holder kind `print_run` in `blob_refs`, taken by
  `slice_run` for a LAN run and dropped where the run ends; a housekeeping sweep drops
  what an end left), or, for a LAN run whose result says it has prints still to start, a completed slice row
  of the run's subject does (#6586). The hold outlives
  the slice's row, which the sweep deletes 6 h after it finished: a run's later plates
  start after the earlier ones print. The print dialog's slice and an order quote's get
  no URL unless a LAN run of their subject holds them or has prints still to start. The slicer's inputs share kind `slice`
  but are refused. ScadBuddy
  strips print-host credential keys (`printhost_apikey`, `printhost_password`,
  `printhost_user`, and any key naming an API key, password, secret or token, at any
  depth) whenever it parses a preset, and never stores, forwards or writes them into a
  slicer file (`core/credentials.py` `strip_credentials`). No copy of Bambuddy's local
  presets is kept any more (#7244). One window remains: preset files that older builds put
  in the content store keep the keys until the content sweep collects them. Any other
  key is 403
  `transfer-refused`, which the print reports as "The sliced file is no longer stored.
  Print again to slice it again.", without a retry. A blob store that fails the read is
  503 `store_unavailable`, which the worker retries. The worker signs nothing. It does
  not `LISTEN`. It waits until the API lists every area in `worker.py` `PRINT_CRUD_AREAS` (`settings`, `runs`, `operations`,
  `events`, `printer-ensure`, `reprints`, `uploads`, `previews`, `copy-leases`, `links`,
  `lan-imports`, `printers`, `rack`, `spools`, `transfer-urls`, `access-codes`,
  `filament`, `filament-sync` and `filament-pull`) before
  it serves. Its
  build id is `SCADBUDDY_REVISION`, stamped in the image.
- **Versioning:** the worker deployment `scadbuddy-print`, made current at start as the
  render worker's is. Every workflow on it (`PrintRun`, `Operation`, `FollowPrint`) is
  AUTO_UPGRADE: a run moves to each new build (#2066). They were pinned, and the
  Deployment rolls with `Recreate`, so the old build was still current when its pod
  stopped, it stopped without draining, and every run pinned to it waited forever.
  So every change to them goes behind `workflow.patched`, and `tests/test_print_replay.py`
  replays committed `PrintRun` histories to hold that.
- **Rolling it (#4139):** `scadbuddy-print` may roll with `RollingUpdate`
  (`maxSurge: 1`, `maxUnavailable: 0`) beside the API's own rolling update. The hazard
  that kept it on `Recreate` (eh-homelab/clusters#2530) was the API's new pods starting
  operations of a kind only the new build has while the old print build is still
  current: the old build failed the kind's activities as unregistered, each failure an
  attempt spent. Now an `Operation` defers a kind its build does not register: before
  it schedules `op.<kind>.check`, and again before `op.<kind>.run`, it asks its worker
  which activities it registers (`workflows/registered.py`), and for a kind it lacks it
  fails its *workflow task* (`operation.UnregisteredKindError`), which schedules
  nothing and spends no attempt. Temporal retries the task, and an auto-upgrade run's
  retry goes to the current build, which the new build becomes as it starts.
  Measured on the dev server (Temporal CLI 1.8.2, server 1.31.2;
  `tests/test_operation_deferral.py`), at Temporal's default workflow task timeout of
  10 s: the first failure is retried at once, then about every 10 s (attempt 4 after
  25 s), because the SDK lets a repeated failure time out at the workflow task timeout
  rather than report it; the server logs it once. A deployed `Operation` starts with
  `SHORT_TASK_TIMEOUT` (3 s, `workflows/commands.py`, #7288), so it retries after each
  3 s timeout: on Temporal CLI 1.10.1 (server 1.32.2) attempts began at 0, 0.25, 3.1 and
  6.1 s, and from the fifth (14 s, 26 s) the server adds a growing backoff to the timeout.
  While the task fails, Temporal refuses an Update on that execution ("Workflow Task in
  failed state"); `start_command` answers that as still accepting (the route's 202 to
  follow, or 503 to send again), not as a refusal, and the re-send attaches to the
  execution, or answers from its record once it ran.
  A new activity in `PrintRun` or `FollowPrint` (behind `patched`) needs nothing
  either: its name comes from the workflow's own code, which the old build runs only
  while it is current, and the new build schedules it only once it is. Not covered: a
  new workflow type on the queue (the API starts it while the old build, which does not
  register it, is current; the SDK fails that as a task, not a workflow, but this was
  not measured, so such a release still rolls `scadbuddy-print` with `Recreate`: see
  "A release that needs `Recreate`" below), and a
  prelude kind on another queue (`output_inbox_delete`, which a library `Operation`
  runs on `bambuddy`). **Rolling back** to a build without a kind leaves that kind's
  operations still in flight deferred (their record `running`) until a build with it is
  current again; terminate them in the Temporal UI to end them, and the reconciler
  records them lost.
- **Readiness (#4146):** `/readyz` on 9090 answers 503 until the `bambuddy` queue routes
  to this build (`/healthz` never waits on it). Point a rolling update's
  `readinessProbe` at it, so the old pod stops only once the new build takes the queue.
- **Shutdown:** SIGTERM does not drain: the next build takes the runs over. Activities
  still in flight get the worker's graceful shutdown timeout.
- **The API** serves the queue itself only with `SCADBUDDY_TEMPORAL_WORKER_INPROCESS`
  (dev, tests) or `SCADBUDDY_TEMPORAL_PRINT_WORKER_INPROCESS` (a deployment without the
  `scadbuddy-print` Deployment yet), unversioned, on its own volume. Either way the API
  ends print runs and operations whose execution was terminated, and hands the old
  watcher's prints to `FollowPrint` at start.
- **Upgrading to the release with #1060**: deploy `scadbuddy-print` with it, or set
  `SCADBUDDY_TEMPORAL_PRINT_WORKER_INPROCESS=true` on the API until it exists; without
  either nothing polls the `bambuddy` queue, and prints and Bambuddy writes wait. Roll the
  API out with `Recreate`, so no old replica keeps polling the queue unversioned beside
  the new worker.
- **Upgrading to the release with #1053** adds two workflow types (`Operation`,
  `FollowPrint`) and their activities to that queue, and the `<bambuddy queue>-follow`
  queue beside it. The follow worker has `FOLLOW_SLOTS` (200, `bambuddy/follow.py`) slots
  per process: each print holds one while it moves (a poke's old attempt holds its own
  for up to about 24 s more). Past them, new prints wait on the queue unfollowed: watch
  `scadbuddy_print_follows_running`, and the warning "every follow slot is taken". This
  release **must** roll out with `Recreate` (or the old replicas scaled to 0 before the
  new ones start). The homelab deployment sets `strategy: Recreate` in
  eh-homelab/clusters#1669. A replica still on the old build takes those tasks and fails
  them as unregistered. A workflow task is retried, so an `Operation` or `FollowPrint`
  there only stalls. An activity task's failure counts against its retry policy: the
  effect of a timelapse pull or a project write runs at most once, so one such
  task on an old replica records the operation `failed` as "may have been done" although
  nothing reached Bambuddy, and a check whose three attempts all land there is refused
  with a 500.
- **Upgrading to the release with #6044** adds one workflow type, `LanAutoImport` (the
  print watcher's record of a job on a LAN-only printer,
  `backend/scadbuddy/workflows/lan_auto_import.py`), to the `bambuddy` queue. "Rolling it"
  does not cover a new workflow type, so roll `scadbuddy-print` out with `Recreate` (see
  "A release that needs `Recreate`" below). A job start during the roll can reach an old
  build that does not register it; that run's workflow task fails until the new build is
  current.
- **Upgrading to the release with #6772** adds one workflow type, `FilamentBbPull` (the
  Bambuddy pull's reads, which the API's spool refresh and `POST
  /filament/bambuddy/import` start, `backend/scadbuddy/workflows/filament_pull.py`), to the
  `bambuddy` queue, and the CRUD area `filament-pull`, which the worker waits for. Roll
  `scadbuddy-print` out with `Recreate` (see "A release that needs `Recreate`" below). A
  pull started during the roll can reach an old build that does not register it; its
  workflow task fails until the new build is current, at most the run's 4.5 minutes, and
  the next tick of the spool refresh pulls again.
- **Upgrading to the release with #7276** adds one workflow type, `LanCommand` (a printer's
  K-profile and AMS slot commands over its LAN link, started and awaited by the API,
  `backend/scadbuddy/workflows/lan_command.py`), to the `bambuddy` queue. Roll
  `scadbuddy-print` out with `Recreate` (see "A release that needs `Recreate`" below). A
  K-profile or slot request during the roll can reach an old build that does not register
  it; that run's workflow task fails until the new build is current, and the route answers
  202 with the run's id, which `GET /printers/{id}/commands/{command_id}` follows.
- **Retention:** Settings' "Keep finished Bambuddy operations for" (at least a day)
  must be at least the Temporal namespace's retention (`DescribeNamespace`'s
  `workflow_execution_retention_ttl`): a save below it is refused with a 422 beside the
  field, and while Temporal cannot be reached a changed value is refused with the
  `temporal-unavailable` 503 rather than saved unchecked (the other settings still save);
  one Temporal refuses to describe (a denied permission) is a `temporal-refused` 500.
  A retry of an operation whose record was deleted while Temporal still holds its closed
  execution would answer 409 "may have been done" instead of its outcome. Raising the
  namespace's retention after the save is not re-checked.
- **Later changes** to `PrintRun` or `Operation` are made with `workflow.patched` (see
  "Versioning" above). A new operation kind or a new activity needs nothing more
  ("Rolling it"); a release that adds a workflow type to the queue says so here and
  needs a `Recreate` rollout of `scadbuddy-print`, done as below. Where the API still serves the queue
  itself (unversioned), a new activity in `PrintRun` or `FollowPrint` needs the API
  rolled out with `Recreate` too: there any replica takes any task.
- **A release that needs `Recreate`:** the deploy PR cannot carry it, because the deploy
  pipeline (`deploy.reusable.yml`'s `pin` step) rewrites only the image and the
  `scadbuddy.eh-homelab.io/*` annotation lines. Open a clusters PR of its own that sets
  `strategy: {type: Recreate}` on the affected Deployment (`scadbuddy-print` or
  `scadbuddy-projects`) and removes its `rollingUpdate:` block, which the API server
  refuses beside `Recreate`. Merge it before the release's deploy PR, and restore
  `RollingUpdate` once the release has rolled out. The clusters manifests' comments
  describe the same steps (eh-homelab/clusters#2557).

### Flow runs on the `projects` queue (#1057)

Agent-written flows run as `ProjectWorkflow`s on the `projects` task queue
(`SCADBUDDY_TEMPORAL_TASK_QUEUE_PROJECTS`), served by
`python -m scadbuddy.worker --queue projects`, the Deployment `scadbuddy-projects` in
`applications/scadbuddy/scadbuddy-projects.yaml`, same image.

- **What it needs:** no database (#5298). Its flow runs, decisions, grants, operations,
  tasks and payload keys go through the API's CRUD routes, and it starts only once the API
  lists the `flows`, `operations`, `payload-keys` and `tasks` areas. A `SCADBUDDY_DATABASE_URL`
  that is still set is logged once and ignored. It needs the KEK
  (`SCADBUDDY_SECRET_KEY_FILE`: a flow's payloads are sealed per run, and the worker
  refuses to start without it), `SCADBUDDY_TEMPORAL_ADDRESS`/`_NAMESPACE`, and
  `SCADBUDDY_API_INTERNAL_URL`: the CRUD routes and the exchange are there, and a flow's
  `render`, `save_output`, `queue_print` and `arrange` call the API's own routes there
  (`workflows/flow_routes.py`). It also needs `SCADBUDDY_SERVICE_TOKEN_FILE` (its
  projected ServiceAccount token), or `SCADBUDDY_SERVICE_BOOTSTRAP_FILE` outside
  Kubernetes: it exchanges that proof for its service credential, and with neither it
  refuses to start. Its service credential holds `flow.host` and
  `crud.projects`, not `api` (#5298). So in `SCADBUDDY_AUTH_MODE=enforce` it reaches only
  the public routes those calls, its grant checks and its printer reads use
  (`auth/routes.py` `FLOW_HOST_ENDPOINTS`); those routes still take everyone an `api`
  route takes. No data volume
  and no Bambuddy key: nothing outward runs in it. Health and metrics on 9090.
- **Scripts are git** (#2503): each flow version is one commit in `/data/flows`
  (`<name>/flow.py`), a repository of its own beside `/data/models` on the API's data
  volume, on the same git code (`core/gitrepo.py`). Only the API reads it: a run's
  script goes to the worker as the run's input. `workflow_definitions` keeps a row per
  version naming its commit, and `workflow_runs` the commit each run ran. The builds
  from #2503 to #5124 backfilled the versions Postgres held into git at start; this one
  no longer does (#5139), so an install from before #2503 upgrades through one of those
  first. Until it does, its old versions read as missing their script, their flows
  take no new version, and the `script` column stays (the migration says so in a
  notice instead of dropping it; "Upgrading past #5139" above).
- **`tool`, `agent`, `ask_session`** run on the agent's `agent-tools` queue
  (`SCADBUDDY_TEMPORAL_TASK_QUEUE_AGENT_TOOLS`, read by the API when it starts a run).
- **Tool tiers come from the agent** (#2704), as its own turns resolve them (the tool's
  definition and its access in Settings › Tools & plugins, `off` included), never from a
  file in the image. Each `tool(...)` call first asks the activity `flow_tool_tier` on
  `agent-tools`, and the answer is the tier, raised or lowered from the one the run
  started with (#2171, behind `workflow.patched("flow-access-2171")` in
  `backend/scadbuddy/workflows/flow_tools.py`; a run recorded before it only raised). A
  call is tried up to three times only when both that tier and the tool's tier in code
  (`declared`) are `read`: a tool lowered to `read` is still the code it was. The API
  asks the `agent` container in its own pod, `GET /internal/flows/tools` on
  `SCADBUDDY_AGENT_INTERNAL_URL` (default `http://127.0.0.1:8081`; the agent answers
  only a loopback peer, and the ingress never routes that path), when a run starts, a
  grant is approved, and for the editor's tool list. If the agent does not answer, a
  start or approval is refused (503), the editor lists no tools, and a `tool(...)` call
  fails. Deploy the agent with this change before the API and the `projects` worker:
  an older agent has neither the route nor `flow_tool_tier`, so every start would be
  refused and every `tool(...)` call would fail.
- **Memory:** `pydantic-monty` keeps a process-wide pool, so the worker's memory does
  not fall back after a large script; the homelab Deployment requests 256 Mi with a
  1 Gi limit (eh-homelab/clusters#2123).
- **Versioned, auto-upgrade (#4146):** the worker is its build's version of the Worker
  Deployment `scadbuddy-projects` (build id `SCADBUDDY_REVISION`, stamped in the image;
  nothing to set in the manifest). It makes its build current once at start, retrying as
  the render and print workers do, and its `/readyz` on 9090 answers 503 until the queue
  routes to that build (`/healthz` never waits on it). Every workflow on it
  (`ProjectWorkflow`, the `flow_*` `Operation`) is auto-upgrade by the deployment's
  default (`client.projects_deployment`), never pinned, because a flow may run for weeks
  (plan 2026-10-09 Ruling 13). An open run moves to the current build at its next task
  and replays there, so every change to `ProjectWorkflow`, its host functions or the
  harness pin must still replay `backend/tests/fixtures/project_workflow_histories/`, or
  go behind `workflow.patched`. It stops without a drain.
- **Rolling it:** with the API's new pods starting runs and operations while the old
  build may still be current, the old build waits rather than fails:
  - A `flow_*` operation of a kind it does not register is deferred (#4139, as on the
    `bambuddy` queue).
  - A run whose start names a host function it does not have (the API stamps its own
    build's on each start, `FlowStart.host_functions`) is recorded and then waits before
    its script starts. Its workflow task fails until a build with the function is
    current: at once, then about every 10 s (measured,
    `tests/flows/test_projects_versioning.py`). The check comes after the run's first
    task (`flow_record`), because a failed first task loses the start's `execute`
    Update and the run would wait for a script forever.
  - The cross-queue calls still route: `ProjectWorkflow`'s `tool`/`agent` activities
    reach the agent's unversioned `agent-tools` worker, and the agent's session
    workflows' `flow_grant_check` reaches the versioned `projects` queue (both in the
    same test file).
  - Not covered: a new workflow type on the queue, which still needs a `Recreate`
    rollout of `scadbuddy-projects`, done through a clusters PR merged before the deploy
    PR ("A release that needs `Recreate`" under the `bambuddy` queue).
- **The first deploy of #4146** goes from an unversioned worker to a versioned one.
  It was deployed with `Recreate`, before eh-homelab/clusters#2557 moved the worker to
  `RollingUpdate`. The new pod makes
  `scadbuddy-projects` current, and from then on unversioned workers get no tasks. Open
  runs, all of them started unversioned, move to the versioned build at their next task
  ([migration guide](https://docs.temporal.io/production-deployment/worker-deployments/unversioned-to-versioned-migration)):
  they are the replay-compatible runs an unversioned worker would have replayed anyway.
  The agent needed nothing: its `agent-tools` worker was unversioned until #2726 Phase 11,
  which versions it in `scadbuddy-agent` (below, "SCADBUDDY_AGENT_ROLE").
- **Then, in clusters**, once a build with #4146 runs: in `scadbuddy-projects.yaml`,
  set `strategy: RollingUpdate` (`maxSurge: 1`, `maxUnavailable: 0`) and point the
  `readinessProbe` at `/readyz` (the liveness and startup probes stay on `/healthz`).
  In the PostSync promote hook (`temporal-promote-workers.yaml`), add
  `scadbuddy-projects=${PROJECTS_BUILD_ID}` to its targets, with a `replacements` entry
  in `kustomization.yaml` that copies the `scadbuddy-projects` Deployment's
  `scadbuddy.eh-homelab.io/revision` annotation into `PROJECTS_BUILD_ID`, as
  clusters#2499 does for `scadbuddy-library`, and raise `activeDeadlineSeconds` by
  400 s for the extra deployment. Added before this release runs, the hook would wait
  400 s for a build nothing polls and fail the sync.
- **Rolling back to an image from before #4146** stops the `projects` queue: unversioned
  workers get no tasks while `scadbuddy-projects` has a current version, and the old
  image never clears it. Before the old pod starts, run
  `temporal worker deployment set-current-version --deployment-name scadbuddy-projects --unversioned`
  (or set it in the Temporal UI), and take `scadbuddy-projects` out of the promote
  hook's targets, which would otherwise try to make the old revision current and fail
  the sync. Rolling back to any build from #4146 on needs nothing: its pod makes its own
  build current.
- **Without the Deployment**, `SCADBUDDY_TEMPORAL_PROJECTS_WORKER_INPROCESS=true` serves
  the queue from the API, unversioned (as the print worker's in-process one); with
  neither, flow runs wait on the queue.

### Blob store and render workers (#426)

Everything a render reads or writes (rendered pieces, template snapshots, uploaded SVGs
and PNGs, downloaded fonts) lives in the blob store. Settings › Library › Projects & files › **Blob store** picks
where. The choice is read at start, so it takes effect only when the API and the
workers restart.

- **`local`** (the default): this server's volume. Renders then run only in-process
  (`SCADBUDDY_TEMPORAL_WORKER_INPROCESS`): a render worker Deployment holds no database
  and refuses to start on `local` (#5298 plan D11; "Render worker (#424)" above).
- **`bambuddy`**: Bambuddy's library, retired (#7257, #7882). The API refuses to start
  on it, and Settings and a store migration refuse to choose it. It stays only as a store
  migration's source, read on the API with the **Render worker API key** (else the full
  key), so an install that recovered onto `local` can still copy its blobs to `s3`
  ("Switching a store that already holds blobs" below; "Recovering an unready blob
  store").
- **Render workers on `s3`** need no shared volume:
  - Give each one an `emptyDir` at `/data`. It holds the worker's piece cache (`blobs/`)
    and the snapshots, fonts, uploads and library checkouts it fetched.
  - Previews (the catalogue's default renders) render on the workers too, from the
    snapshot of the template's last commit, which the API stores before it asks.
  - At start a worker seeds the image's libraries (BOSL2 and the rest of the curated
    set) onto its volume, as the API does. A library a template pins outside the
    image is cloned on **each worker pod**, the first time it renders that template,
    so the workers need network access (egress) to those libraries' Git remotes.
  - A worker trims its cache to `SCADBUDDY_WORKER_CACHE_MAX_BYTES` (least recently
    used first) after each write that grows it (#689).
  - On the workers, set `SCADBUDDY_ASSET_SWEEP_INTERVAL` short, e.g. `900`. On that
    interval a worker trims the cache again (a backstop), removes the
    revision exports it has not used for `SCADBUDDY_JOB_TTL` (a day by default, and
    a day while it is 0, which keeps renders forever), and
    removes the uploads it has not used for `SCADBUDDY_ASSET_SWEEP_GRACE` (at least an
    hour; it fetches one again when a render names it). `0` (or unset) does not
    stop that pass: the worker falls back to a fixed 300 s.
  - Size the `emptyDir`'s `sizeLimit` for what bounds each part, plus one interval's
    writes. Past it, the kubelet evicts the pod mid-render, with no drain.

    | Part | What bounds it | Default bound |
    |---|---|---|
    | the cache after a trim | `SCADBUDDY_WORKER_CACHE_MAX_BYTES` | 10 GiB |
    | one interval's new pieces | render slots × (interval ÷ time per piece) × piece size, e.g. 2 × (900 s ÷ 30 s) × 20 MiB | 1.2 GiB |
    | uploads fetched (`assets/`) | last use: those a render named within `SCADBUDDY_ASSET_SWEEP_GRACE`; in practice no more than the API's `SCADBUDDY_ASSET_MAX_TOTAL_BYTES` | 1 GB |
    | revision exports (`cache/`) | last use: the template revisions rendered within `SCADBUDDY_JOB_TTL` (a day while it is 0, which keeps renders forever) | measure |
    | fonts (`fonts/`) and library checkouts (`libraries/`) | nothing: the families and libraries the rendered templates name, kept for the pod's life | measure |
    | **sum; `sizeLimit` with slack** | 10 + 1.2 + 0.93 (1 GB) ≈ 12.1 GiB, plus the measured rows (~1 GiB on a typical worker) ≈ 13.1 GiB | **`14Gi`: ~0.9 GiB of slack** |

    Use your own render timings and piece sizes for the second row; a longer interval
    scales it linearly. Measure the last two rows with
    `du -sh /data/cache /data/fonts /data/libraries` on a running worker. A trim may
    not bring the cache down to its cap while crash-left staging directories are
    counted (follow-up #8), so watch `scadbuddy_worker_cache_bytes` against
    `SCADBUDDY_WORKER_CACHE_MAX_BYTES`. `scadbuddy_render_data_bytes` is the whole
    data directory as allocated on disk, which is what kubelet holds an emptyDir's
    `sizeLimit` against: alert on that one before eviction (#1785). It is walked at
    most once a minute (#2020), so it can lag a push by that much.
  - Every worker watches its own event loop (#3788), and so does the API (#7245).
    `scadbuddy_event_loop_lag_seconds`
    is how late a no-op posted to it ran. A loop held for over a second counts in
    `scadbuddy_event_loop_stalls_total` and logs every thread's stack while it is
    still held (logger `scadbuddy.core.loop_watch`): that is what times workflow tasks
    out at 10 s with the pod's CPU idle. `scadbuddy_default_executor_wait_seconds`
    and `scadbuddy_default_executor_stalls_total` do the same for the pool behind
    `asyncio.to_thread`: an activity that starts with one waits for a free thread
    while the loop runs on. For a hang it does not catch,
    `kubectl exec <pod> -- sh -c 'kill -USR1 1'` writes every thread's stack to the log.
    The renders dashboard's "Worker event loops" panel charts the render, print and
    projects workers by `job=~"scadbuddy-(render|print|projects)"`. Each `job` is the
    worker's `service.name` (`worker.py` `SERVICE_NAMES`).
  - Every worker pushes the Temporal SDK's own series over OTLP (#3788, #9385;
    `backend/scadbuddy/workflows/sdk_metrics.py`): `temporal_workflow_task_execution_latency`,
    `temporal_workflow_task_schedule_to_start_latency`,
    `temporal_activity_schedule_to_start_latency` and the rest, in seconds, so Prometheus
    names them with `_seconds`. The standard `OTEL_*` variables set the exporter, as for the
    Go services ("Tracing (#988)" below): `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, or else
    `OTEL_EXPORTER_OTLP_ENDPOINT` plus `/v1/metrics`; `OTEL_SDK_DISABLED` and
    `OTEL_METRICS_EXPORTER` turn it off; `http/protobuf` unless the protocol variable says
    `grpc`; `OTEL_METRIC_EXPORT_INTERVAL` (default 60 s). With no endpoint the worker exports
    nothing, and a variable it cannot use (a malformed URL) is logged once at start and
    leaves the worker without them rather than stopping it. `service.name` is the worker's
    Deployment name and `service.instance.id` its pod's host name, so a series' `job` is the
    worker and its `instance` the pod; its `namespace` label is the Temporal namespace. The renders dashboard's "Worker Temporal tasks" panel charts them for
    the render, print and projects workers. The intake and profile-fetch workers push them
    too, as `scadbuddy-intake` and `scadbuddy-profile-fetch`.
  - Scale the Deployment freely.

  **Sweeps.** The API runs the store's sweep on its own `SCADBUDDY_ASSET_SWEEP_INTERVAL`.
  A piece or snapshot that no job references is deleted from the
  store once nothing has used it for
  `SCADBUDDY_ASSET_SWEEP_GRACE` (a week by default). The API's own upload sweep uses the
  same grace.

  `/healthz` on the API and on each worker (port 9090) carries a `store` object:
  - `multi_worker: true` says more than one replica is safe;
  - `backend` differs from `configured_backend` until the restart.

  The API refuses to start on the `bambuddy` store since #7257. If it is stored, or an
  `s3` store cannot start (no endpoint, bucket or keys), see "Recovering an unready blob
  store" below.

- **`s3`**: an S3-compatible object store, the multi-worker backend (design:
  `docs/superpowers/specs/2026-10-16-own-store-slicer-rust-workers-design.md` §4). The
  workers need no shared volume ("Render workers on `s3`" above: an `emptyDir` at
  `/data`, the cache and sweep settings). Settings › Library › Projects & files › **Blob store** takes seven
  values, each seeded by the `SCADBUDDY_<FIELD>` variable of the same name. The bucket and
  the prefix apply at restart: they name where every stored object is. The others apply
  without one (#9626): a process re-reads them on each change it reads (the API at once, a
  render worker within 30 seconds) and opens a new S3 client for its next request. The old
  client closes when the last request sent on it ends (#9668).

  | Setting | Default | What it is |
  |---|---|---|
  | `store_s3_endpoint` | none | The service's URL, e.g. a [Garage](https://garagehq.deuxfleurs.fr/) or [MinIO](https://min.io/) address. |
  | `store_s3_region` | `us-east-1` | The signing region; Garage and MinIO take whatever they are configured with. |
  | `store_s3_bucket` | none | An existing bucket. ScadBuddy never creates it. |
  | `store_s3_prefix` | `scadbuddy` | Objects are stored at `<prefix>/<kind>/<sha256>`, so one bucket can hold several instances, each under its own prefix. Leading and trailing `/` are dropped when it is saved; a blank prefix refuses the start. |
  | `store_s3_access_key_id` | none | The key's id. |
  | `store_s3_secret_access_key` | none | The key's secret, sealed under the KEK like the other secrets and never returned by the API. |
  | `store_s3_path_style` | `true` | Addresses the bucket in the path (`endpoint/bucket/key`) rather than the hostname. Garage and MinIO default to path-style ([Garage](https://garagehq.deuxfleurs.fr/documentation/), [MinIO](https://min.io/docs/minio/linux/index.html) docs); turn it off for a service that wants the bucket in the hostname. |

  A save that switches to `s3` without the endpoint, bucket and both keys is refused.
  The access key needs `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` and
  `s3:ListBucket` on the bucket: without `ListBucket` a `HEAD` of a missing object is a
  403, which the backend surfaces as an error, not a miss
  ([S3's HeadObject permissions](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html)).
  Uploads above 8 MiB go as multipart, in 8 MiB parts sent four at a time (`backend/scadbuddy/store/s3.py` `MULTIPART_THRESHOLD`, `PART_SIZE`, `PARTS_AT_ONCE`; [S3's limits](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html)).
  An object whose upload never got a row (a crash between the two) is removed by the
  blob sweep once it is older than `SCADBUDDY_JOB_TTL` (a day while it is 0, which keeps renders forever).

  **Switching a store that already holds blobs.** Changing `store_backend` alone would
  leave every existing piece, snapshot and upload behind, so the move is two phases:
  1. Save the S3 settings, leaving **Blob store** on its current backend.
  2. Start the copy: `POST /api/v1/store/migrate` with
     `{"source": "bambuddy", "target": "s3"}` (optionally `"batch": 50`), or ask the
     assistant (`store_migrate`). One `StoreMigration` workflow runs per pair, and a
     second POST joins it. It answers 409 when the saved `store_backend` already is the
     target, and 422 for an invalid pair (`local` is never a source or a target) or
     when either backend cannot be built from the saved settings (the detail says what
     to save). The copy writes each blob to the target and
     records it on the row; the running processes keep reading from the source.
  3. Follow `GET /api/v1/store/migrate?source=bambuddy&target=s3` (or
     `store_migrate_status`): `remaining`, `copied`, `failed` (up to 200 rows with the
     error), `failed_count` and `running`. A failed row is cleared by `POST`ing again:
     the new run retries the failed rows, and a copy that succeeds clears the row's
     error. A row whose object the source no longer has (a Bambuddy file deleted
     behind ScadBuddy's back, #4084) is not failed: the copy forgets it, as a read
     that misses does, and the piece re-renders when next wanted. Only once the
     source is seen serving: a batch that copied nothing, and whose source no longer
     has any object the run already copied, fails its misses instead (a wrong
     Bambuddy URL must not empty the index). The oldest rows go first, so a healthy
     source's first batch can be such misses alone: `POST` again once the copy has
     moved something, and the new run forgets them. If every row fails this way,
     check the source's settings.
  4. Only when `GET` shows both `remaining` and `failed_count` at `0`, set **Blob
     store** to `s3` and restart every replica together: the API and every render
     worker at once. After that flip no retry is possible (`POST` answers 409), so a
     row still failed then would stay on the source. The API, at its start on the new
     backend, switches every copied row onto its copy in one statement; render workers
     do not, so restart the API with (or before) the workers, never a worker alone, and
     a replica that has not restarted yet misses on those blobs until it does: do not
     roll them one at a time. A row written to the source after that last `GET` and
     before the restart stays on the source after the flip; such rows are caches that
     rebuild (a piece re-renders, an upload is re-sent through `RemoteAssets.ensure`), so
     there is no need to stop writes first: expect a few misses just after the flip.

  The migration never deletes from the source; clear the old inbox folder yourself once
  you are satisfied.

**Environment:**

| Variable | Default | What it does |
|---|---|---|
| `SCADBUDDY_STORE_BACKEND` | `local` | Seeds the stored **Blob store** setting. A value saved in Settings wins. |
| `SCADBUDDY_LIBRARY_BACKEND` | `bambuddy` | Seeds the stored **Print library** setting (`bambuddy` or `native`; applies on restart). A value saved in Settings wins. `native` keeps print files in ScadBuddy's own library, in the blob store, and needs `store_backend` `s3`: a start with `native` on the `local` store is refused, and so is a save in Settings (422, `NATIVE_LIBRARY_NOT_READY`). The `bambuddy` store is refused since #7257 (below). |
| `SCADBUDDY_BAMBUDDY_RENDER_API_KEY` | none | Seeds the stored **Render worker API key**. It is stored like `SCADBUDDY_BAMBUDDY_API_KEY` and never returned by the API. |
| `SCADBUDDY_STORE_MAX_TOTAL_BYTES` | 50 GiB | Past this, a new blob is refused (a re-put of one already stored never is). `0` is no limit. Seeds the stored setting (Settings › Library › Projects & files); a saved value applies without a restart (#9626): the API at once, a render worker within 30 seconds, and Go core at its next request. |
| `SCADBUDDY_STORE_MAX_COUNT` | 200000 | The same, counted in blobs. |
| `SCADBUDDY_WORKER_CACHE_MAX_BYTES` | 10 GiB | Each process's local piece cache on the `s3` store. It is trimmed to this after each fetch or publish (#689), and again every `SCADBUDDY_ASSET_SWEEP_INTERVAL` (on a worker, every 300 s when that is `0`). A value saved in Settings beats each process's own variable, without a restart (#9626). |
| `SCADBUDDY_DOWNLOAD_CACHE_DIR` | API: `<data>/cache/downloads`; worker: none | Whole files downloaded from Bambuddy, named by their SHA-256 (#2788). A blob this process stored or fetched, and a library 3MF Bambuddy states a hash for, is read from here rather than downloaded again. An entry is renamed in only after its bytes match its name, and every read uses a private copy whose digest was checked (or, with `SCADBUDDY_DOWNLOAD_CACHE_PRIVATE`, the entry itself, checked first), so a bad entry is a miss. **Never give a render worker write access to the API's directory**: workers run template code, which could then fill the volume. A worker with none downloads as before. |
| `SCADBUDDY_DOWNLOAD_CACHE_MAX_BYTES` | 4 GiB | Its cap, least recently used first, trimmed on each write. An entry used within the activity timeout is kept even past it, so a read under way keeps its file. `0` keeps nothing. |
| `SCADBUDDY_DOWNLOAD_CACHE_PRIVATE` | `false` | API only, and only with `SCADBUDDY_DOWNLOAD_CACHE_DIR` set (#7316). `true` says that directory is this container's alone (an `emptyDir` mounted in no other container): a hit is then checked and read in place, with no private copy. Never on a shared directory, and never on a render worker, which runs template code in its container. Each replica then keeps its own cache. |
| `SCADBUDDY_SPOOL_DIR` | `<data>/cache` | #7316. Where this process spools whole files while it works on them. `blob-spool/` holds the store's request-body spool: a cached download's private copy while it is read, the slicer worker's sliced 3MF on a store that is not S3 (`PUT /api/v1/internal/blobs/…`), the print worker's per-print library copy (`PUT /api/v1/internal/library/files`), a background slice's 3MF while it is read, a Bambuddy library file downloaded for a slice, a sliced 3MF on its way to the library, a library upload's body (`POST /api/v1/print/library/files`, put in the blob store before its run starts, #7373) and the run's copy of it on its way to Bambuddy or read for its plates, and an order item's copy of a past print's archive. `library-spool/` holds every read of a Bambuddy library file (the file route, previews, choices, analyses, Arrange, and library prints from the dialog, a batch or an order). `blob-uploads/` holds a render worker's pieces and outputs while their `BlobUpload` run sends them through core (#8741): a folder per process (`blob-uploads/<host>-<id>/`, so replicas may share it), one named file per caller, removed when the run or its caller ends; a worker's start removes only other folders' files older than the longest upload's bound plus an hour. All are this process's own: unnamed files, except the archive copy and a library upload's body, named files removed when their upload or request ends. So a node-local `emptyDir` is right. The API reads it, and so does a render worker where it is set there (`build_store`). It is set once on the download cache, so with `SCADBUDDY_DOWNLOAD_CACHE_MAX_BYTES=0` a library read spools under `<data>/cache` instead. With the `local` store, a library upload's body streams to `<data>/cache` instead and is claimed there as a file. Every other browser upload's body (media, attachments, a mesh) still streams to `<data>/cache`, since its claim is linked there for a run that may be another replica's. |
| `SCADBUDDY_BLOB_CACHE_DIR` | `<data>/blobs` | #7318. Where this process keeps its piece cache on the `s3` store: each rendered piece (and each kept file it serves by path, such as an order's attachment) it fetched or published, unpacked under `<key>/`, capped by `SCADBUDDY_WORKER_CACHE_MAX_BYTES`. The store is the record, and each process fetches what it lacks, so a node-local `emptyDir` is right: on the shared `/data` NFS volume every hit read a marker file over NFS and every miss unpacked a piece onto it. A job's files keep their stored names (`blobs/<key>/<file>`), wherever the cache is. A small file read whole (a filament preset document, a hosted plugin's zip) is read from the store in memory on a miss, with nothing unpacked. Each replica keeps its own cache, so each fetches a piece once. On the `local` store `<data>/blobs` is the store itself, so the setting is ignored there. After a move the old `<data>/blobs` is read by nothing; remove it by hand once every replica runs with the setting. The API reads it, and so does a render worker where it is set there (`build_store`). |
| `SCADBUDDY_RENDER_BLOB_UPLOADS` | `api` | #8584. How a render worker stores the pieces and outputs it writes. `api`: through core's area `blobs` (`tools/go/core/README.md`), with its own service credential, which holds `crud.blobs`: each upload is one Temporal workflow (`BlobUpload`, #8741), which asks for an upload, PUTs the bytes to the presigned URL, and commits it, each step retried by Temporal and a new upload asked for when core took no bytes; the store's keys are used only for a blob that area does not take (more than 256 MiB, an answer of `kind_not_allowed`, `upload_too_large`, `not_configured`, 403 or 404, or a missing route or stale credential that lasts past the begin's 10 s budget; any other failure, a 5xx past that budget among them, fails the run and then the render activity, which Temporal retries), each logged and marked on its `store.upload` span (`scadbuddy.blob_upload.path` `direct`, `scadbuddy.blob_upload.declined`); a blob of another kind goes up with the keys as before, with no such mark. A mesh repair's repaired file (kind `repaired`, #10217) goes up the same way and never with the keys; with `direct`, the worker keeps no repaired file and each mesh repair fails at once. A piece or output whose object the store holds already is not sent again (a HEAD with the keys; path `held`). `direct`: every blob with the store's keys, as before #8584, the fallback while a rollout needs one. The worker still reads, checks and deletes with the keys. Only a render worker reads it. |

On a node-local `emptyDir`, the download cache's free-space reserve (1 GiB) is read from the node's disk, not from the volume's `sizeLimit`, and the kubelet evicts a pod whose `emptyDir` passes its `sizeLimit` ([Kubernetes: emptyDir](https://kubernetes.io/docs/concepts/storage/volumes/#emptydir)). So size the `emptyDir` for the download cache and for every body spooled at the same time. The cache: its cap, with room for its overshoot: entries read within the activity timeout are kept past the cap, each fill under way holds up to a quarter of the cap, and each spooled copy as much again. Twice `SCADBUDDY_DOWNLOAD_CACHE_MAX_BYTES` covers that (8 GiB for the default 4 GiB). The request bodies add their own sizes, one for each under way: up to 128 MiB for a sliced 3MF, a slicer PUT or a background slice read (`bambuddy/preview.py` `MAX_SLICED_BYTES`); up to 272 MiB for a per-print library copy (`bambuddy/print_source.py` `MAX_DOWNLOAD_BYTES`, 256 MiB, plus `api/internal_library.py` `LAYOUT_HEADROOM`, 16 MiB); up to 256 MiB for a library upload's body, and as much again for its run's copy (`MAX_DOWNLOAD_BYTES`); up to 1 GiB for an order's archive copy (`orders/past_prints.py` `MAX_COPY_BYTES`); on a render worker where `SCADBUDDY_SPOOL_DIR` is set, up to 256 MiB for each piece or output upload under way, its copy in `blob-uploads/` (`store/api_uploads.py` `API_UPLOAD_KINDS`). A library read of a Bambuddy library file that is not kept spools the whole file, whatever its size: it adds its largest file. A slice of a Bambuddy library file spools up to 272 MiB (`workflows/slicing_activities.py` `MAX_INPUT_BYTES`, #7499). So start from twice the cache's cap plus 2 GiB (10 GiB for the default 4 GiB), and add more for a large library or for many prints and slices at once.

Size the piece cache's `emptyDir` (`SCADBUDDY_BLOB_CACHE_DIR`) for its cap and its overshoot. A write trims it to `SCADBUDDY_WORKER_CACHE_MAX_BYTES` (10 GiB by default), but a piece used within the activity timeout (`SCADBUDDY_RENDER_TIMEOUT` plus a margin) is kept past the cap, and each unpack under way writes the new copy before the old one is removed, so it holds a piece twice for a moment. A trim may also leave crash-left staging directories (follow-up #8). So set the `sizeLimit` to the cap plus the pieces read within one activity timeout plus slack: for the API, 12 GiB for the default 10 GiB cap, or set a smaller cap with a smaller volume. A miss holds the piece in memory while it unpacks, as before. Watch `scadbuddy_worker_cache_bytes` against the cap; the kubelet evicts a pod whose `emptyDir` passes its `sizeLimit` ([Kubernetes: emptyDir](https://kubernetes.io/docs/concepts/storage/volumes/#emptydir)).

The caps are checked, not reserved, so concurrent puts can overshoot them by one blob
each. **GET `/api/v1/store/usage`** and **Blob store usage** in Settings ›
Library › *Projects & files* show the count and size against them.

**Metrics:**
- `scadbuddy_store_*`: `operations_total{op,outcome}`, `blobs`, `bytes{kind}`,
  `max_blobs` and `max_bytes`;
- `scadbuddy_worker_cache_*`: `total{result}` (hit or miss) and `bytes`, per process.

### Recovering an unready blob store

With `store_backend` set to `bambuddy`, the API refuses to start (#7257): saved outputs
live only in the blob store, and the `bambuddy` store holds none (spec 6.4). It refuses
whether or not the install holds an output. Settings refuses to save that store (422,
reason `outputs-need-a-blob-store`), and a store migration to it is refused, but a
stored `bambuddy`, or `SCADBUDDY_STORE_BACKEND=bambuddy` with nothing stored, still
reaches a start. The same recovery holds for `s3` without its endpoint, bucket and both
keys, which Settings does not save either, and a stored value beats
`SCADBUDDY_STORE_BACKEND`. To start on the local store, run this in ScadBuddy's
database, in the schema `SCADBUDDY_DATABASE_URL` uses (the `settings` table is
unqualified: on a custom schema, `SET search_path` to it first), then set the S3 values
in Settings and choose that store again:

```sql
UPDATE settings SET value = '"local"' WHERE name = 'store_backend';
```

On `local` the render worker Deployments stay down: a worker with no database refuses
to start on the local store (#5298 plan D11), and renders run only in-process
(`SCADBUDDY_TEMPORAL_WORKER_INPROCESS`) until a remote store is set again and the
workers restart.

When nothing is stored (the refusal comes from `SCADBUDDY_STORE_BACKEND=bambuddy` or `s3`),
set `SCADBUDDY_STORE_BACKEND=local` instead.

### Choosing ScadBuddy's own print library

**Print library** in Settings › Library › *Projects & files* (`library_backend`, seeded by
`SCADBUDDY_LIBRARY_BACKEND`) picks where print files live: `bambuddy` (the default) or
`native`, ScadBuddy's own library of folders and files over the blob store. It applies
when the API restarts; no worker needs a restart, since `library_backend` is not among
the settings render workers read (`RENDER_FIELDS`) and the print worker reads a native
file through the API, which answers for the library it serves. It needs a content
store, so choose `store_backend` `s3` first; with `s3`, nothing at start needs Bambuddy
(spec 2026-10-16 §4.5, `docs/superpowers/specs/2026-10-16-own-store-slicer-rust-workers-design.md`).
The `bambuddy` store is refused since #7257 ("Recovering an unready blob store").

**A flip moves no files.** Switching to `native` starts an empty library, and Bambuddy's
files stay in Bambuddy; switching back shows Bambuddy's again. Copy anything you want
across yourself.

If the API refuses to start because `library_backend` is `native` over the local store,
run this in ScadBuddy's database, in the schema `SCADBUDDY_DATABASE_URL` uses (as above,
`SET search_path` first on a custom schema), then restart:

```sql
UPDATE settings SET value = '"bambuddy"' WHERE name = 'library_backend';
```

When nothing is stored (the refusal comes from `SCADBUDDY_LIBRARY_BACKEND=native`), set
`SCADBUDDY_LIBRARY_BACKEND=bambuddy` instead. The statement is the start-up refusal's own
(`backend/scadbuddy/library/settings_store.py` `RECOVER_BAMBUDDY_LIBRARY_SQL`), the same
form as the `store_backend` one above.

### Encrypted API keys (#602)

With **`SCADBUDDY_SECRET_KEY_FILE`** set, the backend seals the API keys it stores
(`bambuddy_api_key`, `bambuddy_render_api_key`, `google_fonts_api_key`) in the
`settings` table with envelope encryption, in the agent's format and under the same key
file that seals the agent's secrets (32 random bytes, base64; `openssl rand -base64 32`). At start the API seals any
key still stored in plaintext, once, under the migration lock, and logs
`sealed plaintext API keys`. A key that is set but unreadable or malformed stops the
start.

- Mount the file into the API only. The agent reads no KEK (#5299 step 12). The API reads the
  keys from the database and opens them; a process without the key (or with another one)
  cannot open a sealed key, logs `ignoring a stored secret this process cannot open` and
  falls back to its own `SCADBUDDY_<FIELD>`. The render and print workers need no key and
  must not mount it: they hold no settings store and read their settings, already opened,
  from the API's CRUD routes (`GET …/crud/render/settings`, `GET …/crud/print/settings`,
  #5298). Only the projects worker mounts it, for its flows' sealed payloads.
- Unset, the keys stay in plaintext as before, and the API logs
  `SCADBUDDY_SECRET_KEY_FILE is not set` once at start. The live deployment does not
  mount it yet: #1900.
- Keep a copy of the key. A key sealed under a lost one cannot be opened: enter it again
  in Settings. The file is read once per process, so a changed key takes effect only after
  a restart. Rotating the key is not supported here yet.
- Rolling back to an image older than #602 once keys are sealed: the old render worker
  cannot read a sealed key and will not start on the `bambuddy` store, and the old API
  falls back to its environment. Roll the image and the key mount back together, then
  enter the keys again in Settings (the old API stores them in plaintext).

### The agent sidecar (AI, #261)

The AI agent service in `agent/` ships as a **separate image**,
`ghcr.io/eh-homelab/scadbuddy-agent` (the Dockerfile's `--target agent`,
published by the `agent` entry of `build-image.yml` with the same tags as the
backend image). It is meant to run as a **second container in the ScadBuddy
pod**, not inside the backend image: the sidecar layout chosen in §4.1 of the
AI design spec (`docs/superpowers/specs/2026-09-27-ai-integration-design.md`,
issue #250). The two containers share the pod network, so the agent reaches
the backend on `http://127.0.0.1:8080` (§4.3).

- It listens on port `8081` and answers `GET /healthz` and, for the startup probe, `GET /readyz`
  (`agent/src/app.ts`).
- It reads only infrastructure variables (`agent/src/config.ts`; spec §9):
  `SCADBUDDY_BACKEND_URL` (default `http://127.0.0.1:8080`), its service-credential
  proof (`SCADBUDDY_SERVICE_TOKEN_FILE` or `SCADBUDDY_SERVICE_BOOTSTRAP_FILE`, required;
  "Authentication on the deployment" above), `SCADBUDDY_PUBLIC_URL`,
  `SCADBUDDY_ALLOWED_ORIGINS`, `SCADBUDDY_AGENT_TRUSTED_PROXIES` and the backend's
  `SCADBUDDY_TEMPORAL_ADDRESS`, `SCADBUDDY_TEMPORAL_NAMESPACE` and
  `SCADBUDDY_TEMPORAL_SEARCH_ATTRIBUTES`, each described below.
- **No database and no KEK** (#5299 step 12). The agent has no SQL client: all its data
  goes through the API's CRUD routes (`/api/v1/internal/crud/agent/*`) with its
  service credential, and the API applies its migrations. Do not give it
  `SCADBUDDY_DATABASE_URL`, `SCADBUDDY_SECRET_KEY_FILE` or
  `SCADBUDDY_SECRET_KEY_PREVIOUS_FILE`: when one is set it starts and logs `agent:
  ignores <names>: the agent has no database and no key-encryption key (#5299 step 12)`.
- **`SCADBUDDY_TEMPORAL_ADDRESS`** (#1055): set it as the API container has it. The
  agent then runs a Temporal worker on the `agent-tools` task queue: every tool as an
  activity for durable sessions, and the agent's own commands (installing and
  re-pinning a plugin package). `/healthz` reports
  `"temporal"`: `not configured`, `connecting`, `ok` or `unavailable`; without it,
  plugin package installs answer `503`. The pod's network policy must let the agent
  reach the Temporal frontend, as it does the API.
- **`SCADBUDDY_AGENT_ROLE`** (#2726, plan Step 6.1): `all` (the default), `api` or
  `worker`; any other value stops the container, naming it. `api` serves HTTP and runs
  no turn: it polls only its own `agent-tools.<hostname>` queue (browser calls for the
  tabs connected to it). `worker` runs the Temporal workers that run turns
  (`agent-tools`, `agent-sessions` and its own `agent-sessions.<hostname>` and
  `agent-tools.<hostname>`) and serves only `GET /healthz` and `GET /readyz` on port
  `8081`; `/readyz` is `200` once Temporal lists it on all four queues and its build is
  current (below). Run `worker` in
  a Deployment of its own, with the agent container's proof, Temporal, payload and
  backend settings, but with `SCADBUDDY_BACKEND_URL` set to the backend's cluster
  address (it is not in the API's pod), and set the API pod's `agent` container to
  `api`. Without any `worker` or `all` process, no unified session can start
  (`docs/ai/operating.md` §1, "Roles").
- **Versioning** (#2726 Phase 11): with a build id (`SCADBUDDY_BUILD_ID`, else the
  image's tag) the shared `agent-tools` and `agent-sessions` workers are one version of
  the Worker Deployment `scadbuddy-agent`, every workflow on them `AUTO_UPGRADE`. A new
  build is made current once per process, only once Temporal lists it on both queues,
  and from then on every caller's task on them goes to it, so an old replica still polling
  needs no drain. An `AgentSession`'s moves at once; an unversioned or another deployment's
  workflow's (a flow's `ProjectWorkflow`) can still reach the old build for a few seconds,
  since the queue's routing lags the switch, so a flow asks again after 2, 4 and 8 s for a
  tool or activity the replica that answered does not have (`UNREGISTERED_WAITS`,
  `backend/scadbuddy/workflows/flow_tools.py`). The host queues
  (`agent-tools.<hostname>`, `agent-sessions.<hostname>`) stay unversioned: a queue only
  one replica polls is no member of the next build, and once that build is current
  Temporal would give a versioned one's tasks to no one while the old replica still ran
  its turns. Roll the worker Deployment out with `RollingUpdate` (`maxSurge: 1`,
  `maxUnavailable: 0`) and its `readinessProbe` on `/readyz`, so an old pod stops only
  once the new build is current. That queue-based `/readyz` is the `worker` role's only: an
  `all` process (the default) serves the full app, whose `/readyz` waits only for the CRUD
  areas, not for the build to be current, so run turns in a
  `worker` Deployment for this. A release that stops polling one of these queues must
  make its build current with `ignoreMissingTaskQueues` for it (Temporal refuses a build
  that misses a queue the current one polls with recent tasks), or its rollout waits at
  `/readyz`. A rollback to a build before Phase 11 needs nothing:
  its `agent-tools` worker is unversioned, and a queue the current build does not poll
  goes to unversioned pollers (measured,
  `agent/test/temporal.versioning.temporal.test.ts`;
  `docs/superpowers/plans/2026-10-13-unified-agent-runtime-phase-11.md`).
- **The key-encryption key is the API's** (`SCADBUDDY_SECRET_KEY_FILE` on the API
  container only; "Encrypted API keys" below). The API seals and opens the Claude
  credentials and every other agent secret, and answers each plaintext or derived key to
  the agent's credential from a route for that purpose (#5299 step 4, #5342). With no KEK
  on the API, saving a credential answers `503` and `/healthz` reports
  `"ai": "disabled (no key-encryption key: …)"`. Keep a copy: a credential sealed under a
  lost key cannot be decrypted and must be entered again (`/healthz` then says it was
  sealed with a different key). A rotation mounts the old key as
  `SCADBUDDY_SECRET_KEY_PREVIOUS_FILE` on the API container only, and the API re-wraps
  every agent table at its start; then restart the agent workers too, since each agent
  process keeps the input-hash key derived from the KEK it first read (`docs/ai/operating.md` §3.3).
- `/healthz` reports `"ai": "enabled"` only when the API lists and answers every CRUD
  area the agent wants (`database` reads `ok`, else `unreachable`, and the agent logs each
  change, `agent/src/api/dataHealth.ts`), the API holds its key and a Claude credential is
  saved. Otherwise `ai` names the first missing piece (`agent/src/aiStatus.ts` `AiStatus`):
  `"unavailable (the API does not answer the agent's CRUD areas)"` until the API lists
  them, and each step that asks the API is bounded (2 s), so a slow API shows as
  `"unavailable (the API timed out)"` instead of a hung probe. Until the areas are listed,
  `/mcp` and the agent's data routes answer `503`.
- The Claude credentials (Anthropic API keys, Claude Code OAuth tokens from
  `claude setup-token`, or gateway base URLs plus tokens) are set in
  Settings › Assistant › Status & model › **Claude credentials**, a list in the order the
  assistant tries them (#1000, #1093). Each shows whether it is active, rate
  limited until a time, or disabled and why, and can be moved, tested, reset,
  renamed, given a new key or deleted. Each can have an optional name (#3710),
  shown as the row's title and in the messages that name it to you; logs and
  audit rows leave it out. Underneath, and from a loopback shell when there
  is no UI (`docs/ai/operating.md`), they are `/api/v1/ai/credentials/entries`,
  tested with `POST …/entries/{id}/test` (one test at a time, at most
  one per 10 s; otherwise `429` with `Retry-After`). No route returns the
  secret. The sealed value is bound to its `kind` and `base_url`, so editing
  either in the database makes it fail to decrypt rather than send the token
  elsewhere.
- **Where writes may come from** (`agent/src/http/origins.ts`,
  `agent/src/routes/guard.ts`). Credential writes need both:
  - HTTPS: `X-Forwarded-Proto: https` from a peer in
    **`SCADBUDDY_AGENT_TRUSTED_PROXIES`** (comma-separated CIDRs, e.g. the
    ingress controller's pod range `10.42.0.0/16`), or a loopback peer.
    `X-Forwarded-*` from any other peer is ignored; unset, it is ignored from
    everyone.
  - The UI's origin: `Origin` and the request's host (`X-Forwarded-Host` from a
    trusted proxy, else `Host`) must both be the same origin from the list:
    the origin of **`SCADBUDDY_PUBLIC_URL`**, the same variable the backend
    reads for Bambuddy's sidebar link (set it to the `https://` URL users
    open), plus any in **`SCADBUDDY_ALLOWED_ORIGINS`** (comma-separated; the
    other hostnames the same deployment answers on, which the backend also
    reads for its realtime socket). Default ports are normalised. Unset, only
    `localhost`/`127.0.0.1`/`[::1]` with the matching Origin, from a loopback
    peer, is accepted. This is what stops DNS rebinding: an attacker's page
    re-pointed at the agent sends its own name in both `Host` and `Origin`,
    which is not on the list.

  That is not authentication, and the human approval spec §8.2 asks for comes
  with #258.
- **Gateway base URLs** may be public, private (`10/8`, `172.16/12`,
  `192.168/16`, `fc00::/7`) or loopback, since a LiteLLM gateway on the LAN or
  in the cluster is the usual reason to use one. Link-local
  (`169.254.0.0/16`, `fe80::/10`) and cloud metadata hosts
  (`metadata.google.internal`, `100.100.100.200`, `fd00:ec2::254`, …) are
  refused, checked against every address the name resolves to, at save and
  again at test time (`agent/src/http/egress.ts`). Claude Code resolves the
  name again when it connects, so this narrows SSRF; an egress
  NetworkPolicy is the boundary.
- Plugins handed to the harness must not start processes of their own: command
  hooks, stdio MCP servers, LSP servers and monitors are refused
  (`agent/src/harness/plugins.ts`, spec §8.6), since they would inherit the
  credential's environment. The image carries no browser: a session that needs
  one gets Microsoft's Playwright MCP server, deployed beside ScadBuddy and added
  as a plugin endpoint below
  ([`docs/ai/headless-browser.md`](docs/ai/headless-browser.md)).
- **Plugin packages (#297, #4757)**: a Claude plugin (skills, subagents, hooks,
  `.mcp.json`) fetched from git at a pinned commit and approved by exact commit and
  content hash. You install, approve and re-pin a package, and set its items, in
  Settings › Tools & plugins → Packages: its switch, each hook, skill (its commands
  among them) and subagent `on` or `off`, each built-in an allowed package names, and
  each of its MCP servers with its tools. A change applies from the next call, in every
  turn; a hook changes from the next turn. See
  [`docs/ai/operating.md` §9](docs/ai/operating.md#9-plugin-packages-297), "Items and
  switches".
- **Plugin endpoints (#297)**: "provide an endpoint and we'll add it to the
  harness". A plugin is a remote MCP server, stored in Postgres (`ai_plugins`,
  no files) and managed through `/api/v1/ai/plugins` (below). The session
  manager takes enabled plugins for each turn (`remotePlugins`), as
  Streamable HTTP MCP servers named after the plugin, so their tools reach
  the model as `mcp__<name>__<tool>` (`main.ts` passes
  `forwardForRun(loadEnabledPlugins(…))` to the `SessionManager`; an outward
  plugin tool parks for approval like any other, #258). Sessions start from
  the assistant's chat socket and the session routes (next bullet). Rules (`agent/src/plugins/registry.ts`):
  - The URL must be `https://`; plain `http://` only when every address the
    host resolves to is loopback or private (10/8, 172.16/12, 192.168/16,
    fc00::/7), such as an in-cluster Service. Link-local and cloud metadata hosts are
    refused, including IPv6 forms that embed one (NAT64, 6to4, Teredo), as
    for gateway base URLs. It is checked at save, at test, and again each
    time a run loads the plugin. No query string, no credentials in the URL,
    no `$`.
  - **Claude Code never gets the plugin's URL or secret.** Each run registers
    its plugins with a loopback forwarder in the agent
    (`agent/src/plugins/forwarder.ts`) and hands Claude Code
    `http://127.0.0.1:<port>/p/<random token>`. The forwarder connects to the
    address the check passed (no second DNS lookup; TLS still verified
    against the hostname), follows no redirect, turns a 401 into a failure
    instead of starting OAuth discovery, and adds the auth header itself.
    This matters because Claude Code's own MCP client follows redirects and
    `WWW-Authenticate` `resource_metadata` URLs with the configured header.
    An egress NetworkPolicy on the pod is still the real boundary.
  - An optional auth header (name in the clear, value sealed with the same
    key-encryption key as the Claude credential and bound to the plugin's
    name, URL and header name). Changing the URL or the header name needs the
    value again. No route returns it; views show the header name and the last
    four characters.
  - **Every tool is `outward`, so it needs approval, until you set its access.**
    In Settings › Tools & plugins (#2171) each listed tool has one select:
    `off`, `read`, `write` or `outward`. `off` removes the tool from the
    model's view and refuses a call to it. Choosing `outward` (the default)
    resets the tool. MCP annotations such as `readOnlyHint` are shown as the
    server's claims and as a suggestion; they never change an access.
  - Claude Code renames every character outside `[A-Za-z0-9_-]` in a tool
    name to `_` (`files.list` becomes `mcp__<name>__files_list`). So only
    tools already named in that alphabet can take a tier; a renamed tool
    takes `off` or `outward` only. When two tools end up with the same name,
    both are hidden from the model and fixed `off`, and the test marks them
    `collision`.
  - A plugin's switch, tiers and disabled tools are not fields of `POST /plugins`
    or `PATCH /plugins/{name}` (a body that names one answers 400, #4828). They are
    `ai_access` rows, changed through `/api/v1/ai/capabilities` (below and
    [`docs/ai/operating.md`, "The capabilities API"](docs/ai/operating.md#the-capabilities-api)).
    The old `ai_plugins` columns were dropped by `20261101T1527Z_access_drop_columns.sql` (#5014).
  - New plugins start disabled. Run the test, review the tools, then turn the
    plugin's source switch on.

  | Route | |
  |---|---|
  | `GET /api/v1/ai/plugins`, `GET …/{name}` | list, one |
  | `POST /api/v1/ai/plugins` | register (disabled): `name`, `url`, optional `auth_header` (default `Authorization`), `secret` |
  | `PATCH /api/v1/ai/plugins/{name}` | change `url`, `auth_header` or `secret` (`secret: null` removes the header) |
  | `DELETE /api/v1/ai/plugins/{name}` | remove |
  | `POST /api/v1/ai/plugins/{name}/test` | through the forwarder: connect, one `tools/list` (10 s timeout), and report each tool with its harness name and tier |
  | `/api/v1/ai/capabilities` and its six sub-routes | Settings › Tools & plugins (#2171): every source with its tools and their access; a source's switch, a tool's access, its reset, its details, and `POST …/{source}/refresh` (the test above, which also stores the listing). See [`docs/ai/operating.md`, "The capabilities API"](docs/ai/operating.md#the-capabilities-api) |

  Writes and the test go through the same guard as credential writes (next
  bullet). Reads are guarded too (`uiReadProblem`): HTTPS through the trusted
  proxy or loopback, addressed to the public origin (or loopback), `Origin`
  checked when present, and a cross-site `Sec-Fetch-Site` refused. A generic example against a loopback peer (a shell in the pod, or
  `kubectl port-forward … 8081`; the `Origin` must match the address used):

  ```bash
  curl -sS -X POST http://127.0.0.1:8081/api/v1/ai/plugins \
    -H 'Origin: http://127.0.0.1:8081' -H 'Content-Type: application/json' \
    -d '{"name": "memory", "url": "https://memory.internal.example/mcp/",
         "secret": "Bearer <token>"}'
  curl -sS -X POST http://127.0.0.1:8081/api/v1/ai/plugins/memory/test \
    -H 'Origin: http://127.0.0.1:8081'
  curl -sS -X PUT http://127.0.0.1:8081/api/v1/ai/capabilities/remote:memory/items/search \
    -H 'Origin: http://127.0.0.1:8081' -H 'Content-Type: application/json' \
    -d '{"access": "read"}'
  curl -sS -X PUT http://127.0.0.1:8081/api/v1/ai/capabilities/remote:memory \
    -H 'Origin: http://127.0.0.1:8081' -H 'Content-Type: application/json' \
    -d '{"enabled": true}'
  ```

  **Hindsight** (the motivating example, #297). Its docs give a per-bank MCP
  endpoint at `…/mcp/<bank_id>/`, transport `http`, an optional
  `Authorization: Bearer <api key>` header for Hindsight Cloud (none for a
  local Docker deployment), and the tools `retain`, `recall` and `reflect`
  among others ([MCP memory server](https://hindsight.vectorize.io/blog/2026/03/04/mcp-agent-memory)).
  Registered as a plugin that is `{"name": "hindsight", "url":
  "https://<hindsight host>/mcp/<bank_id>/", "secret": "Bearer <api key>"}`.
  Which of its tools to lower to `read` is your call after the test lists
  them; `recall` is the obvious candidate. Not yet verified against a running
  Hindsight: the tool names and annotations a real server lists, and whether
  `reflect` writes anything.
- **Sessions and the assistant's chat** (#300, #256; `agent/src/routes/chat.ts`,
  `agent/src/routes/sessions.ts`). The browser never holds a Claude credential:
  every model call is the agent's own, and every route below acts as the browser
  user behind the same guards as the credential routes.

  | Route | |
  |---|---|
  | `GET /api/v1/ai/status` | unguarded, like `/healthz`: `{available, state, ai, reason?}`, what the UI's gate reads |
  | `GET /api/v1/ai/chat` (WebSocket) | the assistant panel's protocol (`frontend/src/agent/chat/protocol.ts`) both ways: start or continue a chat, attach (replay then follow), approve or deny, interrupt, take over, remove or edit a queued message (#6386) |
  | `GET/POST /api/v1/ai/sessions`, `GET …/{id}` | list, start (`{prompt?, title?}`; `429` past 10 new sessions a minute per owner, counted with the socket's), one (with its `queue`) |
  | `POST …/{id}/messages`, `…/interrupt`, `…/handoff` | send a turn (`{text}`; while one runs it is queued to run after it, `{turn_id, queued, position}`, and `409 queue_full` past 20 queued messages, #6386), stop the running turn (the queue stays), take the session over |
  | `GET …/{id}/queue`, `DELETE`/`PATCH …/{id}/queue/{turn_id}` | the messages queued to run after the turn (`{version, queue}`); remove one, or give it new words (`{text}`), before it starts. Owner-only (`403`); `409 not_queued` once it started or went (#6386) |
  | `GET …/{id}/events` | Server-Sent Events: the session's panel events from `Last-Event-ID` (a reconnect) or else `?after=`, then live |
  | `PATCH …/{id}` | `{title?, done?: true}` → `{session}`: rename a session or mark it done (#795). Owner-only (`403`); done is refused while a turn runs and on a durable session (`409`) |
  | `POST …/{id}/fork` | `{title?, up_to?}` → `201 {session}`: a new session with the transcript so far, or through the reply `up_to` names (an `assistant.text.done` event's `messageId`, #793), and a budget of its own (the panel's Fork, "Fork from here" and "Continue in a new chat", #790); counted like a start (`429`); `409` before the session has a transcript; audited. Through the `sessions_fork` tool, the fork instead spends from the parent's budget: the parent and all its forks share one budget, and a spent one's fork is refused (`409`, #823) |
  | `POST …/{id}/budget` | `{add_usd}` (0.01–100): adds to the budget that session spends from (shared with its forks and its parent, #823), up to $100 in all. User-only and owner-only, audited (#790) |
  | `GET/PUT /api/v1/ai/settings/session-limits` | `{budget_usd, max_turns}` (0.01–100 USD, 1–200 turns) for sessions started after a change; audited (#790) |
  | `GET/PUT /api/v1/ai/settings/model` | `{model}`: the Claude model (an alias such as `opus`, or a full id) every turn and the connection test use from the next one on, `null` for Claude Code's default; audited (#1917) |

  A write body over `JSON_BODY_MAX` (about 251 KiB: the longest message in any
  script, fully JSON-escaped, plus 64 KiB; `agent/src/routes/guard.ts`) gets `413`
  before it is read; the socket caps a frame at 256 KiB. New sessions, from the
  socket or `POST`, are limited per owner (`MAX_NEW_SESSIONS` in
  `agent/src/sessions/manager.ts`, counted in `ai_sessions`, so reconnecting or
  another replica does not reset it); the socket answers an `error` frame with
  code `rate_limited`. Approvals
  and the agent's questions are answered through
  `POST /api/v1/ai/pending-input/{request_id}` (the panel's one respond route, #815),
  which works while the panel's socket is down;
  `/api/v1/ai/approvals` still works; the socket's old `approval.decision` /
  `question.answer` are refused as malformed (#7323). A chat
  session's model gets the ScadBuddy tools in-process (`mcp__scadbuddy__*`, at
  their tiers), plus enabled plugins. Every agent response carries
  `X-ScadBuddy-Service: agent`.
- It runs as uid 10001 and writes only under `/var/lib/scadbuddy-agent`
  (mount an `emptyDir` there) and `/tmp` (another `emptyDir`; Claude Code
  uses it), so the root filesystem can be read-only
  (spec §4.4; the CI smoke test runs it with `--read-only`). At start it
  recreates `claude/`, `work/` and `plugins/` in that volume, and it exits 1 with a
  message naming the directory if it cannot (`agent/src/harness/stateDirs.ts`).
- **Routing** (spec §4.2): the ingress sends `/api/v1/ai/*`, `/mcp` and, for MCP
  OIDC, `/.well-known/oauth-protected-resource` to the agent's port `8081`, ahead
  of the backend's `/`. That keeps the SPA, the
  backend, the agent and the assistant's WebSocket on one origin, which is what
  works inside Bambuddy's iframe. The rules, an example `Ingress` and a
  `curl` check per path (every agent response carries
  `X-ScadBuddy-Service: agent`) are in `docs/ai/operating.md` §1.1.
  `frontend/vite.config.ts` routes `/api/v1/ai/*` and `/mcp` the same way for
  `pnpm dev` and `pnpm preview` (not the OIDC metadata path). The clusters
  manifest that deploys the sidecar is in eh-homelab/clusters. The image's
  publish job is `continue-on-error`, so its failure does not fail
  `build-image.yml`, but `deploy.reusable.yml` stops the deploy when the build
  published no agent image, and the new GHCR package needs the same one-time **public** visibility step as
  `scadbuddy` (see the header of `build-image.yml`).

### The agent-durable image (#1056, retired turn)

`ghcr.io/eh-homelab/scadbuddy-agent-durable` (the Dockerfile's
`--target agent-durable`, published by the `agent-durable` entry of
`build-image.yml` with the same tags) ran the Python turn: the `agent` task
queue's `DurableSession` workflow. Every session is an AgentSession on the agent
worker since plan 2026-10-13 Step 6.3, Step 7.2 moved the open DurableSessions
to it, and Step 8.1 retired the Python turn (spec 2026-10-13 §14.4). The image
keeps the Python ports of the payload codec, the secrets and the gate, tested in
CI against the agent's vector files, until a Python workload exists (decision Q9
of `docs/superpowers/plans/2026-10-13-unified-agent-runtime.md`).

- It runs no worker and needs no variables. It answers `GET /healthz` on `8082`
  with `{"status": "ok", "worker": "none"}` and logs why, and opens no other port.
- It runs as uid 10001; keep the root filesystem read-only, with an `emptyDir`
  at `/tmp`.
- clusters runs it as `scadbuddy-agent-durable.yaml`, at zero replicas since
  Step 8.3. `deploy.reusable.yml` still pins that file's image line to the
  build's digest, so scaling it up again runs the same build.

### Slicer worker (#3821)

The `slicer` task queue's worker (spec
`docs/superpowers/specs/2026-10-16-own-store-slicer-rust-workers-design.md` §7) runs on
`ghcr.io/eh-homelab/scadbuddy-slicer` (the Dockerfile's `--target slicer`, published
by the `slicer` entry of `build-image.yml` with the same tags). It is the Rust worker
`scadbuddy-slicer` with the Bambu Studio CLI, pinned by version and the AppImage's
sha256 (`BAMBU_STUDIO_VERSION` in the image), and runs as a Deployment of its own. The
weekly `bambu-studio-bump.yml` opens a PR that moves the pin when Bambu Studio publishes
a newer stable release (#8325); it is never auto-merged.

- Its whole configuration is six variables: `SCADBUDDY_TEMPORAL_ADDRESS` (required),
  `SCADBUDDY_TEMPORAL_NAMESPACE` (default `default`),
  `SCADBUDDY_TEMPORAL_TASK_QUEUE_SLICER` (default `slicer`),
  `SCADBUDDY_SLICER_CONCURRENCY` (slices at once; default half the cores, at least
  one), `SCADBUDDY_SLICER_SHUTDOWN_GRACE_SECONDS` (below) and the standard `OTEL_*`.
  `BAMBU_STUDIO_CLI` overrides where the CLI is (the image's `/opt/bambu-studio/AppRun`),
  for running the worker outside the image.
- On SIGTERM it stops taking slices and lets the running ones go on for
  `SCADBUDDY_SLICER_SHUTDOWN_GRACE_SECONDS` (default 20). Past that it cancels them:
  each CLI's process group is killed and the slice fails as a retryable
  `WorkerShutdown`, so its retry starts at once on another pod instead of after the
  heartbeat timeout (with a single replica, when the replacement pod is up). Keep the grace below the Deployment's
  `terminationGracePeriodSeconds` (Kubernetes' default is 30), with room for that
  report: if the pod is killed first, the slice is lost with it and its retry waits out
  the heartbeat timeout.
- It mounts no volume and holds no credentials: no Postgres, no store keys, no
  Bambuddy client. Each slice reads and writes its files through short-lived
  transfer URLs in the activity's payload, so the pod must reach the API's internal
  URL (`SCADBUDDY_API_INTERNAL_URL`, the API's Service) and, when `store_backend` is
  `s3`, the bucket's endpoint.
- It serves `/healthz` and `/metrics` on `9090`.
- It exports OpenTelemetry traces, metrics and logs over OTLP
  (`workers/rust/crates/sb-temporal/src/telemetry.rs`, #7667). Each signal is on when
  its endpoint is set (`OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT`, or else
  `OTEL_EXPORTER_OTLP_ENDPOINT` plus `/v1/traces`, `/v1/metrics` or `/v1/logs`), and off
  with `OTEL_SDK_DISABLED=true` or when its `OTEL_<SIGNAL>_EXPORTER` names no `otlp`. The
  protocol is `http/protobuf` unless `OTEL_EXPORTER_OTLP_PROTOCOL` (or the signal's own
  variable) says `grpc`. The metrics are cumulative and include the process's own:
  `process.cpu.time`, `process.memory.usage`, `process.unix.file_descriptor.count` and
  `process.uptime`, and the Temporal SDK's own `temporal_*` metrics (polls, task
  latencies, slots, requests; `telemetry/temporal.rs`), whose latencies are histograms
  in seconds (unit `s`) with the SDK's default bounds. Every resource has `service.name`
  (`OTEL_SERVICE_NAME`, default `scadbuddy-slicer`) and a `service.instance.id` of the
  host name unless `OTEL_RESOURCE_ATTRIBUTES` sets one. Every `tracing` event at `info` or above is also a log record, except
  an event with a field the spans drop (`error`, a URL, a path), which stays on stdout
  only; a record or a stdout JSON line logged inside a span carries its `trace_id` and
  `span_id`. On exit it flushes the three providers within 5 s, after the shutdown grace
  below. A log record that goes out carries the same fields as the stdout line; spans
  pass the scrub.
- It serves one activity, `slice_plate`. A failed slice is an `ApplicationError` of one
  of four types: `SlicerError` (the CLI failed, or exited 0 without the sliced 3MF; its
  details are always one `{"exit_code", "stderr_tail", "errors"}` object, `errors`
  being the reason in the `result.json` the CLI writes in its working directory with
  its return code (such as "Found G-code outside of the printable area. ... (return
  code -104)", #5545), then the last three `[error]` lines of the CLI's log on stdout,
  which is the only place it says a plate is empty (exit 206); exit 192, a
  validation failure, and exit 0 without the sliced 3MF are non-retryable),
  `SlicerWorkerError` (the worker's own failure, such as its temp directory or
  starting the CLI: retryable, a message and no details),
  `TransferRefused` (a transfer URL that will never work: non-retryable) and
  `TransferError` (a transfer worth another attempt). Decode details only for a
  `SlicerError`.
- The CLI gets only `PATH`, `LANG`, `LC_ALL`, `TZ`, `LD_LIBRARY_PATH` and `APPDIR` (each
  when set) and `HOME` (the slice's temp directory when `HOME` is unset or not
  writable): nothing else in the pod's environment, such as `OTEL_EXPORTER_OTLP_HEADERS`,
  reaches it.
- It runs as uid 10001 with `HOME=/tmp` and writes only under `/tmp`, so mount an
  `emptyDir` there and keep the root filesystem read-only.
- The new GHCR package needs the one-time **public** visibility step
  described above.

What the API side needs for `slicer_backend` `native` (spec §5.2–§5.4, #3822):

- The KEK (`SCADBUDDY_SECRET_KEY_FILE`) and `SCADBUDDY_API_INTERNAL_URL` on the API:
  every transfer URL's token is signed under a key derived from the KEK, and the URLs
  name the internal blob routes at that base. Without either, a native slice fails
  saying which is missing. The slicer pod must reach that URL, and so must the print
  worker, whose LAN print reads its sliced file there by a URL the API mints
  (`…/print/transfer-urls`; without either, that read fails with a 503 `not_configured`).
- `store_backend` `s3`: `local` has no content store for the slices' blobs, and a native
  slice there fails with a 503 (the `bambuddy` store is refused since #7257).
- The print worker's `SCADBUDDY_TEMPORAL_TASK_QUEUE_LIBRARY` and
  `SCADBUDDY_TEMPORAL_TASK_QUEUE_SLICER` matching the API's: the dialog's slice is
  started from the print worker onto those queues, and the API's `library` worker runs
  it.
- Bambu Studio's profiles ship in the API image (`/opt/slicer-profiles`, from the same
  download as the slicer image), so nothing else is mounted.

#### Rolling out the native slicer

1. Deploy the API images and the slicer image together, from one build: a native
   slice's preset key carries the API image's `BAMBU_STUDIO_VERSION`, which must be the
   CLI the slicer runs (spec §8).
2. On the slicer pod, `scadbuddy-slicer --check-cli` prints the CLI's version (the
   image build runs it too); its `/healthz` answers on `9090`.
3. With `slicer_backend` still `bambuddy`, slice one plate in the print dialog, so the
   deploy itself is known good before the switch.
4. In Settings › Library › Projects & files, set **Slicer** to "ScadBuddy's slicer (Bambu Studio
   CLI)". It applies at once, no restart: the next dialog slice and the next print run
   use it (a run already planned keeps the slicer it planned with). Slice a plate in the
   dialog (its progress shows as a percentage), then print one. The "Native slicer" row
   of the printing dashboard charts the slices' duration and outcomes.
5. To go back, set **Slicer** to "Bambuddy's slicer" the same way. Native slices already
   recorded stay as provenance and are swept with their rows.

### The native hot path (#3818)

A print that touches Bambuddy nowhere (its slice, its file, its printer state and its
trays all ScadBuddy's own, over the LAN) takes four switches, in this order. Each is
checked per run from the settings as they are then (`printers/hot_path.py`
`hot_path_native`), so there is no fifth switch and no restart beyond the ones noted:

1. **`store_backend` `s3`** (the blob store, restart; "Blob store and
   render workers" above), with the KEK mounted (`SCADBUDDY_SECRET_KEY_FILE`) on the API,
   which seals the printer's access code and opens it for the print worker (#5298) and
   signs a LAN print's blob reads (#5298 Task 32). The print worker holds no KEK; while
   the API has none, it takes Bambuddy's path for an `auto` printer and refuses a
   `native` one (#5298 Task 33). Only `s3` counts as native
   (`printers/hot_path.py` `NATIVE_STORES`): the API no longer starts on `bambuddy`
   (#7257). The real-stack check below runs on it.
2. **`library_backend` `native`** (Settings › Library › *Projects & files*, restart; "Choosing
   ScadBuddy's own print library" above). A native run files its laid-out copy in the
   native library; a project is a Bambuddy path's, so a native run refuses a
   `project_id`.
3. **`slicer_backend` `native`** (live; "Rolling out the native slicer" above), with the
   slicer worker and the print worker on the same build as the API.
4. **The printer**: Settings › Printers, link the printer by LAN (host and access code)
   and set `preferred_path` to `native` (or `auto`, which picks the LAN when it
   answers).

`bambuddy_url` may stay set. A native run never builds a Bambuddy client; what still
calls Bambuddy are the housekeeping sweeps and the spool refresh, which pulls Bambuddy's
spools into ScadBuddy's own (the print worker reads Bambuddy for it and the API applies the
rows, #6772; the `scadbuddy-spool-providers-<queue>` Schedule,
`spool_overlay_refresh_seconds` (live: a change sets the Schedule up again), 300 s by default;
it is also the timer of the sync's full pass to Bambuddy, which takes a change after its next
pass, and
0 leaves that pass to filament changes and Sync now; Settings › Bambuddy › Filament sync, where
a `filament_sync` with no data type set to `bb_to_sb` or `two_way` pulls no spool, #6265, and
still books the grams Bambuddy counted for each print unless `spools` and `weights` are both
`off`, #11521), on their own traces, and any run whose printer's path is `bambuddy`. The
dialog's filament step reads the loaded trays from the LAN report, each with the
ScadBuddy spool it holds (found by its RFID tag or a person's tray link, #6262).
The dialog offers, and the native slicer slices, Bambu Studio's presets and ScadBuddy's
own filament presets (`sb-<id>`); it reads no Bambuddy local preset (#7244). Bambuddy's
presets come into ScadBuddy's own through the same refresh while `filament_sync.presets`
pulls, or once with "Import presets from Bambuddy now" (Settings › Bambuddy › Imports).
Bambu Cloud user presets are not offered on a native run.
To go back, set `preferred_path` to `bambuddy` (or `slicer_backend`/`library_backend`
back); a Bambuddy print is unchanged.

The printer has no queue, so a native run of several plates or copies is one (#4541). It
slices every plate first, then starts the plates' copies one at a time, plate by plate.
Each next one starts once the printer's report says the one before ended, finished or
failed. Bambuddy's queue does the same with its defaults (`require_plate_clear` and
`require_previous_success` off). Nothing asks for the plate to be cleared between them
yet (#4939), so clear the bed before each print ends. The run succeeds at the first start.
When the printer is busy and "Queue when the printer is busy" is on (#6871), the run, even
of one print, succeeds with nothing started. It starts its first print once the printer
has ended its print and someone says the plate is clear.
The dialog and the progress show each copy still to start as queued. A start that fails,
or a cancel, stops the rest, and the progress says why. A wait longer than 7 days stops
them too. A copy counts the one before as ended only after a report has shown that print
by name, so an older report never starts the next over it. If the printer's watch was down
for the whole of a print and another print then replaced it on the printer, no report ever
named it, so the next copy waits until the 7-day bound stops the rest. Each later copy joins its
plate's slice again. Once that slice has been swept (6 hours after it finished), the plate
is sliced again with the slicer profiles the image then has, so after an image update a
later copy's G-code can differ from the first's.

To check that a deployment's hot path is clear of Bambuddy, find the run's request trace
in Tempo (`{ name = "POST /api/v1/print/outputs/{output_id}/run" }`) and then
`{ trace:id = "<its id>" && name =~ "bambuddy\\..*" }`: it returns no spans.

The same walk runs against a real stack, by hand and weekly (never on a PR):

```bash
e2e-stack/run.sh --mode both     # recorder, then no bambuddy_url; --keep leaves the stack up
```

It builds the `runtime`, `slicer` and `test` images, starts ScadBuddy on an S3 store and
the native slicer worker with a fake LAN printer (`e2e-stack/fake-printer`) and a
Bambuddy recorder (`e2e-stack/bambuddy-recorder`) that fails every call, and runs
`frontend/e2e/real-hot-path.spec.ts`: a print goes through, and in the recorder pass the
recorder saw nothing. It needs docker with compose v2, curl, python3 and the frontend's
dependencies with Playwright's chromium; the header of `e2e-stack/run.sh` has the flags.
CI runs it in `.github/workflows/hot-path-e2e.yml`'s `stack` job, weekly and on dispatch;
it is not in `CI Summary`. Its `fakes` job (the two fakes' own tests, and ruff and mypy
over them) also runs, not required, on a PR that touches `e2e-stack/**`, `backend/**` or
the workflow. The backend's native-run tests against the fake printer
(`tests/test_print_native_workflow.py`, `tests/api/test_hot_path_native.py`) run in every
`backend-pytest` shard: the Dockerfile's `test` stage carries mosquitto and both fakes.

### Storefront (#5284)

The customer storefront runs as its own Deployment, `scadbuddy-storefront`, from the same
image: `python -m scadbuddy.storefront` serves the edge on port 8083, with `GET /healthz`
for its probes. Its public host is `https://michaels-workshop.nullreference.io` (the
owner's choice on #5284). The back office keeps its own hosts. The plan is
`docs/superpowers/plans/2026-11-10-storefront-phase-5-go-live.md`, and eh-homelab/clusters
holds the manifests (until that PR merges, the deploy below skips the file with a notice).

- **No database, no key, no Temporal.** The edge refuses to start when
  `SCADBUDDY_DATABASE_URL`, `PGPASSWORD`, `PGPASSFILE`, `SCADBUDDY_SECRET_KEY_FILE` or
  `SCADBUDDY_TEMPORAL_ADDRESS` is set (`storefront/settings.py` `FORBIDDEN_ENV`, #5295).
  It is an HTTP client of the CRUD port only: `SCADBUDDY_API_INTERNAL_URL=http://scadbuddy:8082`,
  with a projected ServiceAccount token (audience `scadbuddy`) named by
  `SCADBUDDY_SERVICE_TOKEN_FILE`.
- **Environment:** `SCADBUDDY_STOREFRONT_COOKIE_KEY_FILE` (32 bytes or more; a 1Password
  item, `scadbuddy-storefront-cookie-key` in `homelab - prod`), `SCADBUDDY_STOREFRONT_PUBLIC_URL`
  (an https origin), `SCADBUDDY_TRUSTED_PROXIES` (the Envoy proxy pods' CIDRs, so render
  limits and the bot check see the visitor's address) and `SCADBUDDY_LOG_LEVEL`. The API
  also takes `SCADBUDDY_STOREFRONT_PUBLIC_URL`: it builds the mailed links from it.
- **Rolling the cookie key** signs every visitor and account out once. Change the
  1Password item, then restart the Deployment.
- **Routes on the public host:** everything goes to the storefront, except the prefix
  `/api/v1/payments/webhooks/`, which goes to the API's port 8080 so providers can reach
  their webhooks. A back-office path there answers the storefront's own page or 404, never
  the back office.
- **Network:** the API's port 8082 admits the storefront's pods. The storefront's egress
  allows DNS, the API's 8082 and the tracing endpoint, and nothing else (no 5432, no
  Temporal).
- **Deploy:** `deploy.reusable.yml` pins `applications/scadbuddy/scadbuddy-storefront.yaml`
  (`MANIFEST_STOREFRONT`) like the other workers: one digest-pinned `image:` line and the
  three `scadbuddy.eh-homelab.io/{version,revision,source}` annotations, which the
  manifest must carry or the deploy fails.

### Intake worker (#6133)

A customer's own model files are checked by their own Deployment, `scadbuddy-intake`, from
the same image: `python -m scadbuddy.intake_worker` polls the Temporal queue
`customer-files` (`SCADBUDDY_TEMPORAL_TASK_QUEUE_CUSTOMER_FILES`, which the API names too)
and answers `/healthz` on port 9090. The design is spec
`docs/superpowers/specs/2026-11-13-storefront-customer-models-design.md` §7; eh-homelab/clusters
holds the manifest (spec §12).

- **No database and no key.** It refuses to start when `SCADBUDDY_DATABASE_URL`,
  `PGPASSWORD`, `PGPASSFILE` or `SCADBUDDY_SECRET_KEY_FILE` is set
  (`intake_worker/settings.py` `FORBIDDEN_ENV`, #5295): it parses untrusted files. It is an
  HTTP client of the CRUD port (`SCADBUDDY_API_INTERNAL_URL=http://scadbuddy:8082`) with a
  projected ServiceAccount token of `scadbuddy-intake` (audience `scadbuddy`) named by
  `SCADBUDDY_SERVICE_TOKEN_FILE`, and reaches the bucket only through the URLs the API
  presigns. It holds no store credential.
- **Environment:** `SCADBUDDY_TEMPORAL_ADDRESS`, `SCADBUDDY_TEMPORAL_NAMESPACE`,
  `SCADBUDDY_INTAKE_WORK_DIR` (a writable volume for downloads, since the root file system
  is read-only; default `/tmp`) and `SCADBUDDY_LOG_LEVEL`. A pod checks one file at a time,
  fixed (spec §7, the isolation rule): scale with the Deployment's replicas.
- **Two kinds of check.** A customer's model file (`model`, the storefront's check) and an
  invoice's PDF text (`pdf_text`, activity `invoice_text_read`, #8774: core asks for it when
  a person presses Import on an invoice draft, and the worker reads the PDF with pypdfium2 in
  the sandbox's child). Both run on the queue `customer-files` in the same worker, which runs
  one activity at a time (`intake_worker/worker.py` `max_concurrent_activities`). An invoice
  read waits behind a file check, and a file check waits behind it. Core names the queue with
  `SCADBUDDY_TEMPORAL_TASK_QUEUE_CUSTOMER_FILES` (`tools/go/core/README.md`).
- **Two Deployments (spec §7, "The child's sandbox").** The worker never parses a file. It
  runs with `SCADBUDDY_INTAKE_SANDBOX=true` and `SCADBUDDY_INTAKE_SANDBOX_URL` (a plain
  `http://` URL of the sandbox's Service, e.g. `http://scadbuddy-intake-sandbox:8090`; any
  other scheme, a user, a path or a query is refused). `SCADBUDDY_INTAKE_SANDBOX` is
  required: the worker refuses to start without it, and only the dev-only value
  `unsafe-local` starts the child in the worker's own container. A second Deployment,
  `scadbuddy-intake-sandbox`, runs `python -m scadbuddy.intake_worker.sandbox`, which runs
  each check's child. The worker sends it each file over HTTP (`POST /check` on
  `SCADBUDDY_INTAKE_SANDBOX_PORT`, default 8090; `GET /healthz` there for its probes; the
  wire format is `intake_worker/runner.py`'s docstring). The two pods share no network
  namespace, no volume and no ServiceAccount token.
- **The RPC token.** Each `POST /check` carries `Authorization: Bearer <token>`; without
  the right one the sandbox answers 401 before it reads the body. Create a Secret
  `scadbuddy-intake-sandbox-rpc` holding one random token of at least 32 bytes of visible
  ASCII (e.g. `openssl rand -hex 32`), mount it in the worker's and the sandbox's pods only,
  outside `/var/run/secrets/` (e.g. at `/etc/scadbuddy-intake-rpc/token`), and set
  `SCADBUDDY_INTAKE_SANDBOX_TOKEN_FILE` to that file in both. Both refuse to start without
  the file, with an empty file or with a shorter token. The token authorizes calls to the
  sandbox and nothing else, so it is the one secret the sandbox may hold, and each check's
  parser sees an empty tmpfs over the token's directory. A request's head
  and whole body must arrive within 60 s (`REQUEST_DEADLINE`), or the sandbox drops it.
- **The sandbox's environment** is `SCADBUDDY_INTAKE_WORK_DIR` (its own `emptyDir`, where
  each check gets a box that is removed after it), `SCADBUDDY_INTAKE_SANDBOX_TOKEN_FILE`,
  `SCADBUDDY_INTAKE_SANDBOX_PORT` and `SCADBUDDY_LOG_LEVEL`, nothing else: it refuses to
  start with `SCADBUDDY_SERVICE_TOKEN_FILE`, `SCADBUDDY_SERVICE_BOOTSTRAP_FILE` or any of
  `FORBIDDEN_ENV` set, and (exit 2) with any file under `/var/run/secrets/`, so its pod
  must set `automountServiceAccountToken: false` and mount no secret there. The worker
  reads every answer as untrusted. The sandbox runs one check at a time and answers a
  second request 503 (the worker tries again for up to 60 s). Give it at least as many
  replicas as the worker: the Service sends each call to a random sandbox pod, so with
  fewer sandboxes a check can spend its whole 60 s on busy pods and lose one of its three
  attempts.
- **Memory:** each check runs in a child process capped at 4 GiB of address space and 5
  minutes, so size the sandbox's memory limit for one such child and its work volume for
  one 256 MiB upload; size the worker's work volume for one 256 MiB download.
- **The sandbox fails closed.** It starts each parse through `confine.py --strict` (its own
  user, network, mount and PID namespaces, no `/proc`, no capabilities, no new privileges,
  a seccomp filter) and exits 3 at start, logging why, when any step is refused. A container
  runtime's default seccomp profile refuses `unshare(CLONE_NEWUSER)` and `mount`, so the
  sandbox's pod runs the `Localhost` seccomp profile `deploy/security/seccomp/intake-sandbox.json`
  ([Kubernetes: seccomp](https://kubernetes.io/docs/tutorials/security/seccomp/)): the
  runtime's default plus exactly those two calls (#6779). On a node with
  `kernel.apparmor_restrict_unprivileged_userns=1` (Ubuntu 24.04's default) an
  AppArmor-unconfined pod gets no capabilities in its user namespace, and the sandbox exits 3
  ("the user namespace's id maps: Permission denied"). So the pod runs under the `Localhost`
  AppArmor profile `scadbuddy-intake-sandbox` (`deploy/security/apparmor/`): the runtime's
  default plus `userns,` and the launcher's own mounts
  ([AppArmor: unprivileged user namespace restrictions](https://gitlab.com/apparmor/apparmor/-/wikis/unprivileged_userns_restriction)).
  The nodes must have both profiles (in prod, eh-homelab/clusters
  `applications/scadbuddy/apparmor-loader.yaml`; `docs/security/trust-boundaries.md`,
  "Browser and parser pod profiles", says how they were measured). The worker's pod keeps
  `RuntimeDefault`. While the sandbox is down, busy or refusing, each check fails and
  the worker counts it in `scadbuddy_intake_sandbox_failed_total` by `reason`
  (`unauthorized`, `busy`, `unreachable`, `timeout`, `transport`, `check-timeout`,
  `crashed`, `status`, `bad-answer`). Alert on it and on the
  sandbox's restarts.
- **Pods:** `runAsNonRoot` and `readOnlyRootFilesystem` in both, and no ServiceAccount token
  automount in either. The only ServiceAccount token is the projected one the worker's
  proof needs, in the worker's pod. No `fsGroup` is needed: no volume is shared.
- **Network
  ([NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/)):**
  the worker's egress allows DNS, the API's 8082, Temporal, the bucket host and the
  sandbox's 8090 only; only the worker is on the Temporal frontend's allowlist. The
  sandbox's ingress admits the worker's pods on 8090 only, and its egress allows nothing.
  The policies ship in the eh-homelab/clusters PR, with a check that fails without the
  sandbox's.
- **Deploy:** `deploy.reusable.yml` pins `applications/scadbuddy/scadbuddy-intake.yaml`
  (`MANIFEST_INTAKE`) like the other workers, once that file is in clusters. The sandbox's
  Deployment has no image line of its own: clusters copies the worker's with a kustomize
  replacement, so one pin moves both.

### Profile-fetch worker (#6625)

A new spool type with a 3dfilamentprofiles.com (3DFP) id gets a slicer preset for each
printer model and nozzle. Two Deployments do it (#6780). `scadbuddy-profile-fetch` is the
worker: `python -m scadbuddy.profile_fetch` polls the Temporal queue `profile-fetch`
(`SCADBUDDY_TEMPORAL_TASK_QUEUE_PROFILE_FETCH`) and answers `/healthz` on port
9090. It runs no browser. `scadbuddy-profile-fetch-browser` is the browser service:
`python -m scadbuddy.profile_fetch.browser` runs Chromium on the site and answers the
worker's RPC and `/healthz` on port 8091. The plan is `docs/superpowers/plans/2026-11-18-profile-fetch-worker.md`; the spec is
`docs/superpowers/specs/2026-11-14-filament-management-design.md` §9. eh-homelab/clusters
holds the manifests (the clusters PR, plan Task 11, applies the pod settings below).

- **The flow.** The API opens a run (a row in `filament_profile_fetches`) and starts the
  `ProfileFetch` workflow `profile-fetch:<run_id>`. The worker's export activity asks the
  browser service to log in to 3DFP and to export one profile per printer model and nozzle
  from the spool page, and PUTs each file to the CRUD service. Its import activity then asks the API to import the run. The API
  checks each file, removes its G-code keys, keeps each one as the type's ScadBuddy preset
  of its key (`filament_presets`, a changed file a new version of it, #7176), sets the
  type's presets for the fetched `(printer model, nozzle)` keys to them (`sb-<id>`), reads
  K values from each LAN-linked printer's K table, read over ScadBuddy's own LAN link
  (`extrusion_cali_get`, as `GET /printers/{id}/kprofiles` sends it; `printers/native.py` `LanKTables`, #7604)
  where one matches exactly, and removes an old K value of a fetched key that the new
  preset does not match (the run's notes name each one; a printer whose K table did not
  answer keeps its values). It writes and removes only K values an earlier fetch set
  (`source` `profile_fetch`): a K value a person, the profile fill or a printer
  calibration set keeps its value and its source, and the run's notes name each one it
  kept (#6857, plan Decision 127). After the commit, while the setting
  `filament_preset_mirror` is on, the mirror copies the written presets to Bambuddy's local
  presets (`filament/preset_mirror.py`); nothing is imported into Bambuddy. The worker
  never calls Bambuddy and never has a Bambuddy key. The nozzles are the remembered setting
  `profile_fetch_nozzles` (Settings › Filament; default 0.2, 0.4, 0.6, 0.8). The
  printer models are the models of ScadBuddy's printers.
- **Search and add (#7025).** The same worker and browser service also search 3DFP
  (`POST /api/v1/filament/tdfp/search`, agent `filament_tdfp_search`) and add a filament it
  lacks (`POST /api/v1/filament/tdfp/filaments`, agent `filament_tdfp_create`, approved
  first) as the `TdfpSearch` and `TdfpCreate` workflows on the same queue, which the API
  waits for. A search's step runs on a queue and slot of its own (`profile-fetch-search`,
  #7062), so it never waits for a preset fetch; on the browser it takes its turn between the
  export's steps. The create stops on a likely duplicate in the site's own list, refuses a brand,
  material and type with no site defaults, is tried once, and sets the new id as the type's
  `tdfp_id`. Neither needs a new setting, secret or CRUD area. The plan is
  `docs/superpowers/plans/2026-11-22-3dfp-search-add.md`.
- **Who starts a fetch.** Invoice confirm starts one for each new type that has a `tdfp_id`.
  The "Fetch from 3DFP" button on the type page and the agent tool
  `filament_type_fetch_profiles` start one by hand
  (`POST /api/v1/filament/types/{id}/profile-fetch`). The agent tool
  `filament_type_profile_fetch` and `GET` on the same path read the run and the gaps. A
  start while a run is `running` joins that run, unless no worker
  serves the queue: then the API ends that run `failed` and opens a new one
  (`start_fetch` in `filament/profile_fetch.py`; see "When no worker runs" below).
- **Two pods (#6780).** The browser runs untrusted web content, so it runs in a pod that
  cannot reach Temporal or the API. Temporal's frontend has no authorizer and no mTLS here
  (#6724; eh-homelab/clusters `temporal-cluster-v2.yaml` sets no `authorization` and says
  "this cluster has no mTLS", read 2026-11-20), so a renderer escape in a Temporal worker
  could start, signal or read any workflow in the namespace. The worker
  (`backend/scadbuddy/profile_fetch/worker.py`) holds the CRUD credential, reaches Temporal
  and the API, and runs no browser. The browser service
  (`backend/scadbuddy/profile_fetch/browser.py`) holds the 3DFP login and runs Chromium.
  Between them goes an RPC (`backend/scadbuddy/profile_fetch/remote.py`): the worker asks
  for a sign-in, an "add to My Spools" or one export (3DFP id, printer model, nozzle), and
  the service answers the exported file's bytes as the HTTP body (never base64), or a
  failure kind. The worker reads every answer as untrusted: a kind it does not know is
  `browser`, the failure's text is the worker's own, the body is capped at 512 KiB and an
  encoded body is refused. Each call carries the RPC token (`Authorization: Bearer`), which
  authorizes calls to the service and nothing else; the service answers 401 without it,
  before it reads the body. The 3DFP login lives in the browser pod only, because only the
  browser types it; the worker refuses to start with it. The CRUD credential lives in the
  worker pod only; the browser service refuses to start with a proof, a Temporal or API
  address, or a mounted ServiceAccount token. When an export activity is cancelled, the
  worker closes its connection, and the service cancels the step and closes the browser. A
  cancelled search cancels only its own step and leaves the browser open, and the worker
  never sends `DELETE /session` (#7062 R-7062-3, #8712). A step that
  fails `browser` or `timeout` is closed by the service itself, while it still holds the one
  step's lock, so never under another running step; the next step signs in again
  (R-7062-4, #8712).
- **Replicas (#8712).** Several workers and several browser pods may run (the count is in
  eh-homelab/clusters), and each browser pod
  signs in to the one 3DFP account on its own. The browser Service sends each call to any
  browser pod, so one export's steps may run on different pods. That is safe because every
  step opens its own page and signs in inside the step when the site asks for the login
  (`site.py` `_signed_in`), and the one state that crosses steps, a filament in My Spools,
  belongs to the account. No worker closes a browser: a `DELETE /session` would reach any
  pod, not the one that failed. Each worker runs one export and one search at a time, and
  each browser runs one step at a time, so up to one export per worker runs at once. A step that waits
  for its pod's lock behind other steps counts toward its 600 s `STEP_REQUEST_TIMEOUT`.
- **No database and no key.** Both processes refuse to start when `SCADBUDDY_DATABASE_URL`,
  `PGPASSWORD`, `PGPASSFILE` or `SCADBUDDY_SECRET_KEY_FILE` is set (#5295). The browser
  service also refuses a `DEBUG` that turns on a Playwright channel, because that log would
  write the 3DFP password to stderr. The worker holds only a `profile-fetch` service credential. That
  credential reaches one CRUD area, `runs`, and only runs the API opened
  (`api/crud_profile_fetch.py`). The credential is a projected ServiceAccount token named by
  `SCADBUDDY_SERVICE_TOKEN_FILE`; the API URL is `SCADBUDDY_API_INTERNAL_URL`.
- **Environment:** the worker takes `SCADBUDDY_API_INTERNAL_URL`,
  `SCADBUDDY_SERVICE_TOKEN_FILE` (or `SCADBUDDY_SERVICE_BOOTSTRAP_FILE`; set exactly one),
  `SCADBUDDY_TEMPORAL_ADDRESS`, `SCADBUDDY_TEMPORAL_NAMESPACE`,
  `SCADBUDDY_PROFILE_FETCH_BROWSER_URL` (the service's plain `http://` URL, e.g.
  `http://scadbuddy-profile-fetch-browser:8091`), `SCADBUDDY_PROFILE_FETCH_BROWSER_TOKEN_FILE`
  (the RPC token's file: 32 to 1024 bytes of visible ASCII) and `SCADBUDDY_LOG_LEVEL`. The
  browser service takes `SCADBUDDY_TDFP_EMAIL`, `SCADBUDDY_TDFP_PASSWORD`,
  `SCADBUDDY_PROFILE_FETCH_BROWSER_TOKEN_FILE` (the same token),
  `SCADBUDDY_PROFILE_FETCH_BROWSER_PORT` (default 8091), `SCADBUDDY_PROFILE_FETCH_WORK_DIR`
  (a writable volume for the browser's profile, since the root file system is read-only;
  default `/tmp`) and `SCADBUDDY_LOG_LEVEL` (`profile_fetch/settings.py`). The browser
  service reads the 3DFP login from its secret at start and removes it from its
  environment. It types the login into the site's login form in
  the browser, so the browser page holds it for the login. Chromium starts with an
  allowlisted environment, so no browser process gets the login in its environment, and
  no error text, trace or HAR carries it. The browser's profile under
  `SCADBUDDY_PROFILE_FETCH_WORK_DIR` keeps the site's cookies, not the login: before each
  launch the browser service turns off Chromium's autofill, form saving, password manager and
  credentials service in the profile's `Default/Preferences`, and it sets autocomplete
  off on the login's fields. `test_the_profile_keeps_no_login_after_a_login`
  (`backend/tests/profile_fetch/test_site.py`) measures this: it logs in to the local
  replica site in headed Chromium, closes the browser, and finds neither the email nor
  the password, as UTF-8, UTF-16-LE or URL-encoded bytes, in any file under the profile
  directory. Without the two changes, the same test found the email in
  `Default/Web Data`, `Default/Login Data` and `Default/Sessions` (Playwright 1.64.1's
  Chromium). It does not check the profile while the browser runs. Each browser pod runs one
  step at a time and has its own sign-in and its own profile (an `emptyDir`), so no two
  browsers share one profile (#8712).
- **The secret.** The 1Password item "3D Filament Profiles" in the vault `homelab - prod` has
  a `password` field. It needs a text field `email` that the owner adds (the account email;
  the item's username lacks it). This is the owner's statement of 2026-11-18 (plan Decision
  15); #6625 did not read the item. The clusters PR makes a OnePasswordItem `scadbuddy-3dfp`
  that makes a Secret with the keys `email` and `password`, which become the two
  environment variables above, in the browser pod only (#6780). The RPC token is a second
  Secret, `scadbuddy-profile-fetch-browser-rpc`, from a OnePasswordItem of the same name: a
  1Password password item titled `scadbuddy-profile-fetch-browser-rpc` in `homelab - prod`,
  whose `password` field holds 64 hex characters (`openssl rand -hex 32`). The owner creates
  it by hand (the operator only reads items), and only the worker and the browser pods
  mount it, as the file `token`. To rotate it, change the field and restart both
  Deployments. Never print either value. To check that the field is there,
  read it into a variable and print a length or the word "missing", never the value:

  ```bash
  KEY=$(op.exe read "op://homelab - prod/3D Filament Profiles/email" 2>&1); case "$KEY" in *ERROR*|*"not found"*|"") echo "missing";; *) echo "${#KEY}";; esac; unset KEY
  ```

  A missing field gives op's error text, which contains `ERROR`, so the command prints
  "missing". The command prints only that word or a length. (On WSL `op.exe` can write the
  value to stderr, so the command captures both streams.) The path follows op's documented
  `op://<vault>/<item>/<field>` form and the plan's vault and item names. A live check on
  2026-11-18 timed out on 1Password authorization, so the path is not yet confirmed. Run
  the check above once the owner adds the field. A missing `op.exe` also prints "missing".
- **The browser.** It is a headed Chromium under Xvfb with a normal Chrome user agent. Plan
  Decision 5 records why. The source is `.claude/skills/filament-intake/SKILL.md`: line 82 says
  a real Chromium passes Vercel's bot check, and line 84 says the firewall answers 403 to the
  `HeadlessChrome` user agent "since 2026-11-01". The skill gives a date for the 403 only and
  no method for either claim. #6625 measured neither against the real site; its tests drive a
  local replica and never reach 3DFP. Chromium's own
  sandbox stays on. The code never passes `--no-sandbox`: a renderer exploit must not reach
  the process that holds the password (the browser pod holds no CRUD credential, #6780). If
  the sandbox cannot start, the browser does not launch and the browser service exits 1.
- **The image.** `ghcr.io/eh-homelab/scadbuddy-profile-fetch` is the Dockerfile target
  `profile-fetch` (python:3.12-slim-bookworm, `xvfb`, `tini`, Playwright's Chromium in
  `/ms-playwright`, amd64 only, uid 10001). It carries no source tree, no git and no
  database client library: its build fails when any psycopg package imports. Playwright is
  pinned exactly in the `profile-fetch` dependency group, so the app image does not carry it.
  `ENTRYPOINT` is `tini --`; `CMD` is `xvfb-run -a python -m scadbuddy.profile_fetch.browser`,
  the browser service. The worker's Deployment runs the same image with `args: [python, -m,
  scadbuddy.profile_fetch]` (#6780).
- **Pod security (applied by the clusters PR, plan Task 11).** Both pods run `runAsNonRoot`
  as uid 10001, with `allowPrivilegeEscalation: false`, every capability dropped and a
  read-only root file system. The worker runs no browser, so it runs the runtime's default
  seccomp profile. A runtime's default seccomp profile refuses the user namespaces that
  Chromium's sandbox needs ("No usable sandbox!", plan Decision 73). So the browser pod runs the
  `Localhost` seccomp profile `deploy/security/seccomp/profile-fetch.json`: the runtime's
  default plus `clone` with three namespace-flag sets, `unshare(CLONE_NEWUSER)` and `chroot`,
  each measured necessary (#6779). On Ubuntu 24.04 nodes
  (`kernel.apparmor_restrict_unprivileged_userns=1`) the pod also needs a `Localhost`
  AppArmor profile that grants `userns,`; it runs its own, `scadbuddy-profile-fetch`
  (`deploy/security/apparmor/`: the runtime's default plus `userns,`;
  [AppArmor: unprivileged user namespace restrictions](https://gitlab.com/apparmor/apparmor/-/wikis/unprivileged_userns_restriction)).
  `docs/security/trust-boundaries.md`, "Browser and parser pod profiles", says how they were
  measured; nothing has measured them on a prod node yet. The browser service sets `RLIMIT_CORE` to 0 itself, so a node that pipes core dumps
  to a collector never keeps a renderer's memory. Never add `--no-sandbox`.
- **Network.** The browser pod's NetworkPolicy allows DNS and TCP 443 to `0.0.0.0/0`
  except `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`,
  `169.254.0.0/16` and the other ranges that are not public (plan Decision 14), and admits
  only the worker's pods, on 8091. It has no rule to Temporal or the API (#6780); the
  clusters check `check-scadbuddy-intake-sandbox-policy.sh` fails when one appears. It is
  not an FQDN list, because the site loads assets from hosts nobody measured; the
  except-list keeps the browser off the LAN. The worker's policy allows DNS, the API's 8082,
  Temporal's frontend and the browser service's 8091, and nothing on the internet.
- **When no worker runs.** The export's `schedule_to_start` is 6 h, since one worker exports
  one run at a time. The API ends a `running` run `failed` ("no profile-fetch worker picked
  the fetch up") on a read or a start, once the run is 10 min old and no worker polls the
  queue (it asks Temporal's DescribeTaskQueue, kept 30 s), and cancels its workflow. A run
  older than the workflow's 24 h execution timeout plus 1 h ends `failed` too, with "the
  fetch did not end within 25 h; start it again", even while a worker polls (plan
  Decisions 62, 66, 67, 69; build Decision 119). An export that no worker started within 6 h ends
  `failed` with "no profile-fetch worker started the fetch within 6 h: none is running,
  or it is busy with other fetches" (build Decision 115).
- **What is retried.** A login that the site refuses (it sends the browser back to
  `/login`), an unknown 3DFP id, a missing export option and a file over 512 KiB are not
  retried in a fetch. A network error, a failed navigation, a timeout, a browser crash and Vercel's
  check are retried. At start the browser service logs them and starts anyway, so a network
  blip does not stop it (build Decisions 110, 116). A login refused at start is tried again
  10 s and then 30 s later (#6941); one refused on all three tries, or a browser that does
  not launch, ends it with 1. A browser service that cannot be reached is a retried
  `browser` failure.
- **Deploy:** `deploy.reusable.yml` pins `applications/scadbuddy/scadbuddy-profile-fetch.yaml`
  (`MANIFEST_PROFILE_FETCH`) like the slicer: only once that file is in clusters and names
  the image, with one image line. The browser service's Deployment has no image line of its
  own: clusters copies the worker's with a kustomize replacement, as for the intake sandbox,
  so one pin moves both. A build whose `profile-fetch` job published nothing keeps
  the pin and warns (plan Decision 74). The agent's Playwright MCP browser is pinned the same
  way (#7546): `applications/scadbuddy/playwright-mcp.yaml` (`MANIFEST_PLAYWRIGHT_MCP`,
  eh-homelab/clusters#4237) gets `ghcr.io/eh-homelab/scadbuddy-playwright-mcp` at the
  build's digest ([`docs/ai/headless-browser.md`](docs/ai/headless-browser.md#adding-it)).
  `ci.yml`'s `profile-fetch-image` job runs the driver
  tests in the never-published `profile-fetch-test` stage against a local replica of the
  site, with `--network none`, under the pod's own seccomp file and AppArmor profile.
- **First fetch.** The first real fetch is the owner's, at the next invoice import or with
  the button. Afterwards read `GET /api/v1/filament/types/{id}/profile-fetch` (GET only):
  expect `status: imported` and `gaps: []`.

### Printer cameras (#7328)

ScadBuddy records each qualifying printer's camera all the time, as fMP4 segments of about
4 s in a bucket with an index in Postgres (phase 1 of #7334). What it does, and the code, are
in [docs/features/printer-cameras.md](docs/features/printer-cameras.md); the design is
`docs/superpowers/specs/2026-11-23-printer-camera-recording-design.md`. eh-homelab/clusters
holds the manifests. Phase 1 added two Deployments, the relay and the recorders. Phase 3
(live view, #7330) adds a third, the live edge.

- **Three images.** `ghcr.io/eh-homelab/scadbuddy-camera-relay`,
  `ghcr.io/eh-homelab/scadbuddy-camera-recorder` and `ghcr.io/eh-homelab/scadbuddy-camera-edge`
  are the Dockerfile targets `camera-relay`, `camera-recorder` and `camera-edge` (python:3.12-slim-bookworm, uid 10001, `tini`, `curl`, the controller's
  venv with no database client library, and MediaMTX v1.21.4 from the `mediamtx` stage, pinned
  by sha256). Each holds its MediaMTX config at `/etc/mediamtx/mediamtx.yml`, from
  `deploy/camera/`. The recorder image sets `TZ=UTC`. MediaMTX names segment files in local
  time, and the recorder refuses any other `TZ` (`RecorderSettings.check_environment`).
  `build-image.yml`'s `camera-relay`, `camera-recorder` and `camera-edge` entries publish the
  three (amd64); `ci.yml` job `camera-image` builds and
  checks all three. `deploy.reusable.yml` pins the recorder and the edge in eh-homelab/clusters
  `applications/scadbuddy-camera/` to each build's `sha-<7>@sha256:<digest>` (#7997), both
  containers of each. It never moves the relay. The relay's pin moves by hand, in a reviewed
  clusters PR, only when the relay's code or MediaMTX changes (spec §6.1): a restart of the
  relay that leads moves the lease (below), a short gap in every printer's recording (the
  standby's next lease call, within `backend/scadbuddy/camera/relay.py` `LEASE_TICK`, plus the
  printer's RTSPS reconnect; not measured on prod).
- **Two containers per pod.** Each pod runs its image twice: MediaMTX
  (`args: [mediamtx, /etc/mediamtx/mediamtx.yml]`) and the controller (the default command,
  `python -m scadbuddy.camera.relay`, `.recorder` or `.edge`). The controller
  drives MediaMTX's control API on `127.0.0.1:9997`, and MediaMTX's hooks run `curl` against
  the controller on `127.0.0.1:9091`, so the two must share the pod. The control API and the
  metrics (`127.0.0.1:9998`) listen on localhost only (`deploy/camera/*.yml`).
- **`scadbuddy-camera-relay`.** Three replicas (#8717), on the node pool that reaches the
  printer LAN (spec §6.8). ServiceAccount `scadbuddy-camera-relay` (CRUD caller
  `camera-relay`, `auth/exchange.py` `SERVICE_ACCOUNTS`). A Service on port 8554 (RTSP)
  for the recorders, the edge and Bambuddy. Each printer still has one camera client: one
  relay holds the relay lease (core's `POST …/crud/camera-relay/lease`, area `relay-lease`,
  `tools/go/core/internal/camerarelay`, table `camera_relay_leases`, `LeaseSeconds`) and is the only one
  that reads the access codes and pulls the printers, reports feed states and exports
  `scadbuddy_camera_relay_pulling`. Each other relay puts one regex path that reads the
  leader's pod (its IP from the lease) on 8554 on demand with the relay read user, so any
  relay the Service picks serves every printer. A leader past its lead's deadline
  (`camera/relay.py` `LEAD_MARGIN` before the lease's end that its last held answer gives, and
  `OUTAGE_GRACE` more while the lease route answers nothing at all, #10877), or
  that lost the lease, deletes its pulls first, even while a reconcile holds
  the relay's lock; on SIGTERM it deletes them, then releases the lease (`camera/relay.py`
  `Leadership`). So the relays may roll
  (`RollingUpdate`) and need relay-to-relay 8554 in their NetworkPolicy, and core needs
  `relay-lease` in `SCADBUDDY_CORE_AREAS`: without it the lease call fails, and no relay
  leads or gets ready. The leader holds the printers' access codes, in memory only; it gives
  them to MediaMTX through the control API, never through a file. A standby reads no code.
- **`scadbuddy-camera-recorder`.** Three replicas with pod anti-affinity, so one node's loss
  leaves the standbys. Roll one pod at a time (`maxSurge: 0`, `maxUnavailable: 1`), with the
  readiness probe below and `minReadySeconds: 30`, and keep a PodDisruptionBudget with
  `maxUnavailable: 1`: each standby holds what the index has not reached, so one pod down
  leaves no gap. Without the readiness probe, Kubernetes counts a new recorder available at
  once and stops another one before the new one holds any video. ServiceAccount `scadbuddy-camera` (CRUD caller
  `camera`). Both containers mount one `emptyDir` at `/segments` with `sizeLimit` =
  `SCADBUDDY_CAMERA_DISK_MAX_BYTES` + 25% (2.5 GiB for the default 2 GiB): the recorder's cap
  counts finished segments only, and MediaMTX writes one open segment per printer beside
  them. `terminationGracePeriodSeconds` at least 35: on SIGTERM the recorder flushes and
  releases its printers within `SHUTDOWN_SECONDS` (25 s, `camera/recorder.py`).
- **The three environment sets.**
  - Relay controller: `SCADBUDDY_API_INTERNAL_URL`, `SCADBUDDY_SERVICE_TOKEN_FILE` (a projected
    ServiceAccount token, audience `scadbuddy`; or `SCADBUDDY_SERVICE_BOOTSTRAP_FILE`
    outside Kubernetes), `SCADBUDDY_LOG_LEVEL`, `SCADBUDDY_CAMERA_MEDIAMTX_API_URL`
    (default `http://127.0.0.1:9997`), and for the lease (#8717) `SCADBUDDY_CAMERA_RELAY_POD_IP`
    (required: the downward API's `status.podIP`), `SCADBUDDY_CAMERA_RELAY_NAME` (default: the
    pod's hostname), `SCADBUDDY_CAMERA_RELAY_READ_USER` and `SCADBUDDY_CAMERA_RELAY_READ_PASS`
    (the relay read secret, which a standby's MediaMTX reads the leader with)
    (`camera/settings.py` `RelaySettings`).
  - Recorder controller: the same, plus `SCADBUDDY_CAMERA_S3_ENDPOINT`,
    `SCADBUDDY_CAMERA_S3_BUCKET`, `SCADBUDDY_CAMERA_S3_PREFIX`,
    `SCADBUDDY_CAMERA_S3_ACCESS_KEY`, `SCADBUDDY_CAMERA_S3_SECRET_KEY` (the bucket's camera
    keys: in the recorder pods only), `SCADBUDDY_CAMERA_DISK_MAX_BYTES` (default 2 GiB),
    `SCADBUDDY_CAMERA_RELAY_RTSP_URL` (e.g. `rtsp://scadbuddy-camera-relay:8554`),
    `SCADBUDDY_CAMERA_RELAY_READ_USER`, `SCADBUDDY_CAMERA_RELAY_READ_PASS`, and
    `SCADBUDDY_CAMERA_RECORDER_NAME` (default: the pod's hostname) (`RecorderSettings`).
  - The relay's MediaMTX container: `MTX_AUTHINTERNALUSERS_0_USER` and
    `MTX_AUTHINTERNALUSERS_0_PASS`, from the relay read secret. MediaMTX reads no `$VAR` in
    its yml; it overrides a key from `MTX_<KEY>`, and a list entry by its index
    ([MediaMTX configuration](https://mediamtx.org/docs/features/configuration)). Entry 0 of
    `deploy/camera/mediamtx-relay.yml` is the read user; without the two variables it keeps a
    placeholder that no client can use. Measured 2026-11-24 on the `camera-relay` image
    (v1.21.4, arm64, Docker): with the variables set, an RTSP `DESCRIBE` with that user and
    password got past auth (404, no stream), and a wrong password or none got 401. Never set
    them on the recorder's MediaMTX: there entry 0 is the localhost control-API user, and the
    same variables replaced it, so the control API answered 401 (same date and image). The
    recorders' MediaMTX gets the read user inside each path's source URL, which the
    controller puts through the control API.
- **The relay read secret.** One user and password, in three pods: the relay's MediaMTX
  (`MTX_AUTHINTERNALUSERS_0_*`), the recorder controllers and the edge controller
  (`SCADBUDDY_CAMERA_RELAY_READ_USER`/`_PASS`). It allows reading the relay's paths over
  RTSP and nothing else.
- **`scadbuddy-camera-edge` (live view, #7330).** Several pods, each with its own MediaMTX
  (#8713; eh-homelab/clusters runs a StatefulSet of three). It pulls
  from the relay only while someone watches, and serves WebRTC (WHEP) on 8889 and LL-HLS on
  8888 to the API's proxy. Browsers never reach its HTTP ports: `GET`/`POST`/`PATCH`/`DELETE`
  `/api/v1/camera/live/{printer_id}/…` on the API's origin forwards each call
  (`api/camera.py`). A WHEP or HLS session lives on one pod, so the proxy sends every request
  of one printer to one pod: the first of `edge_order` (rendezvous hashing over the pod
  indexes, alike on every API pod), else the next one when it does not connect. A WHEP
  session's URL names its pod (`…/whep/e<index>-<session>`). A pod's loss costs its viewers
  one restart of the player on the printer's next pod. ServiceAccount `scadbuddy-camera-edge` (CRUD caller `camera`,
  `auth/exchange.py` `SERVICE_ACCOUNTS`). Its controller (`python -m scadbuddy.camera.edge`)
  puts one on-demand path per recorded printer in its MediaMTX
  (`source: rtsp://<read user>@<relay>/<printer id>`, `sourceOnDemand: true`,
  `sourceOnDemandCloseAfter: 10s`), and sets `scadbuddy_camera_viewers`. It holds no
  access code, no bucket key and no database secret, and refuses to start with one
  (`EdgeSettings.check_environment`, exit 2). The image's config is
  `deploy/camera/mediamtx-edge.yml`. Ports: 8888 (LL-HLS) and 8889 (WHEP) for the API
  only, 8189/udp (WebRTC media) for browsers, 9090 (controller probes and metrics).
  MediaMTX's control API (9997) and metrics (9998) listen on localhost only.
  - Edge controller environment: `SCADBUDDY_API_INTERNAL_URL`, `SCADBUDDY_SERVICE_TOKEN_FILE`,
    `SCADBUDDY_LOG_LEVEL`, `SCADBUDDY_CAMERA_MEDIAMTX_API_URL` (default
    `http://127.0.0.1:9997`), `SCADBUDDY_CAMERA_RELAY_RTSP_URL` and the relay read secret
    (`SCADBUDDY_CAMERA_RELAY_READ_USER`/`_PASS`) (`EdgeSettings`).
  - Edge MediaMTX container: `MTX_AUTHINTERNALUSERS_0_USER` and `MTX_AUTHINTERNALUSERS_0_PASS`
    from **the edge read secret**, a second 1Password item. Entry 0 of
    `mediamtx-edge.yml` is the read user, so HLS and WHEP fail closed: without the two
    variables it keeps a placeholder no client can use. Measured 2026-11-25 (MediaMTX
    v1.21.4, arm64, the pinned binary and the `camera-edge` image in Docker): HLS and
    WHEP answer 401 with no credentials and with a wrong password; with the right
    password HLS answers 200 and WHEP gets past auth (400 for an empty offer). Only the
    API holds this secret and adds HTTP Basic auth to every call.
  - `MTX_WEBRTCADDITIONALHOSTS`: the host name or address a browser can reach on UDP 8189
    (a comma list). WebRTC media does not pass the API. Without a reachable address the
    player falls back to LL-HLS after 6 s ([MediaMTX WebRTC](https://mediamtx.org/docs/features/webrtc-specific-features)).
    Each pod needs an address of its own: MediaMTX knows only its own ICE sessions, so a
    browser's UDP that reaches another pod is dropped. In eh-homelab/clusters each pod has a
    LoadBalancer Service of its own, and names it from its `apps.kubernetes.io/pod-index`
    label.
  - The API's four variables (all needed for `camera_live`; with one unset, the live
    routes whose own URL, or the user or password, is unset answer 503 `camera-edge-unset`, and
    `camera_live` is false, so the dialog keeps the MJPEG view):
    `SCADBUDDY_CAMERA_EDGE_WHEP_URL` (each edge pod on 8889, a comma list),
    `SCADBUDDY_CAMERA_EDGE_HLS_URL` (each on 8888, the same pods in the same order; the API
    refuses to start when the two lists differ in length), `SCADBUDDY_CAMERA_EDGE_READ_USER` and
    `SCADBUDDY_CAMERA_EDGE_READ_PASS` (the edge read secret). They are bootstrap fields;
    the Settings view shows the password as `set`, never its value.
  - Lifetime of a pull (measured 2026-11-25, v1.21.4, by the real-MediaMTX e2e): the edge
    config sets `hlsMuxerCloseAfter: 10s`. The relay's reader of the edge is gone about
    50 s after the last HLS request (48.5 s measured; 69.2 s with the default 60 s). All
    viewers of a printer share one pull from the relay (they reach one edge pod), and the
    printer sees no extra client.
- **No database and no key.** All three controllers refuse to start when
  `SCADBUDDY_DATABASE_URL`, `PGPASSWORD`, `PGPASSFILE`, `SCADBUDDY_SECRET_KEY_FILE` or
  `SCADBUDDY_SECRET_KEY_PREVIOUS_FILE` is set (exit 2, #5295; `camera/settings.py`).
- **Probes.** Each controller answers `/healthz` on 9090 (`camera/process.py` `healthy`). It
  answers 503 when MediaMTX's control API does not answer within 3 s (`CHECK_BUDGET`), when
  MediaMTX's runtime list lacks a path the controller has put, when the change follower has
  stopped, or (recorder) when its clock is more than 2 s off the API's. Before the follower
  starts (the controller waits for the CRUD service, or reads its first list), the follower
  does not count. A restart of MediaMTX's container alone loses every path; the missing-path
  rule makes the probe restart the controller, which puts them all again at its start. A
  path whose pull cannot connect still shows in the runtime list, with `ready: false`
  (measured 2026-11-24 on v1.21.4, spec §2), so a printer that is off does not fail the probe.
  Use it as the controller's liveness probe with `periodSeconds: 10`, `timeoutSeconds: 4`
  (above the 3 s check) and `failureThreshold: 3`: it restarts the controller after 30 s of
  failures. A path joins the controller's list only after MediaMTX's control API took it, so
  a put that is still in flight never counts as missing; a path MediaMTX took a moment before
  a probe could miss that one probe, and one failure restarts nothing. The probe restarts the
  controller's container only, so give the MediaMTX container an `exec` probe of its own, with
  the same numbers: `curl -fsS -o /dev/null http://127.0.0.1:9997/v3/paths/list`.
  Each controller also answers `/readyz` on 9090: 503 until the change follower runs, a full
  reconcile has put the API's paths in MediaMTX, and `/healthz` would answer 200. The
  recorder adds one rule: every printer it recorded at its first full reconcile has delivered
  a segment since the process started, or has delivered none for 120 s (`STALL_SECONDS`; a
  printer that is off sends no video to any recorder, and must not stop a rollout). A printer
  added later does not count. The relay does not wait for its pulls:
  a printer that is off must not take the relay out of its Service. Use it as the
  controller's readiness probe with the same numbers (`periodSeconds: 10`,
  `timeoutSeconds: 4`, `failureThreshold: 3`). On the recorder Deployment, set
  `minReadySeconds: 30`: Kubernetes then waits 30 s after the new pod is ready before it stops
  the other one. In that time an old leader whose upload lag is under 30 s indexes past the new
  pod's first segment, so the new pod's buffer holds the segment that contains the index's
  end, even when the old leader cannot flush at SIGTERM.
- **Clock.** Segment times come from the recorders' clocks and print times from the API's
  (spec §6.9), so every node runs NTP. The recorder compares its clock with the API's `Date`
  header. The CRUD listener is uvicorn (`crud/listener.py`), which writes `Date` in whole
  seconds and refreshes it once a second ([uvicorn 0.53.0 `server.py` `on_tick`](https://github.com/encode/uvicorn/blob/0.53.0/uvicorn/server.py#L251-L256); uvicorn 0.53.0 is the locked version). So the
  API's time at an answer lies in [Date, Date + 2 s): the recorder takes Date + 1 s against
  the middle of its own send and receive, which is right within ±1 s plus the call's
  latency. The limit stays 2 s, and the recorder decides on the smallest offset of its last
  three samples. At start it takes three samples; more than 2 s off: it logs the offset and
  exits 2. Later, each lease call adds a sample: while the offset is more than 2 s,
  `/healthz` answers 503 and every feed report carries an `error` that names it.
- **Metrics.** Each controller pushes its own over OTLP: the relay's
  `scadbuddy_camera_relay_pulling` and `scadbuddy_camera_relay_reconnects_total` (the leader's
  only: a standby exports no per-printer series) and `scadbuddy_camera_relay_leading` (1 on
  the relay that holds the lease), the
  recorders' `scadbuddy_camera_segments_indexed_total`, `_upload_lag_seconds`,
  `_backlog_bytes`, `_leader` and `_last_segment_age_seconds`, and the edge's
  `scadbuddy_camera_viewers` (MediaMTX readers of each printer's live path: one per WebRTC
  session, one for the whole HLS muxer, so not a count of people) (the "Cameras" row of the
  printing dashboard). `job` is the controller's `service.name` (`scadbuddy-camera-relay`,
  `scadbuddy-camera-recorder`, `scadbuddy-camera-edge`) and `instance` its pod.
- **Pod security.** uid 10001, `runAsNonRoot`, `allowPrivilegeEscalation: false`, every
  capability dropped, read-only root file system. Measured 2026-11-24 in Docker
  (`--read-only --cap-drop ALL`): the relay's and the recorders' MediaMTX configs start and the
  control API answers 200. Measured 2026-11-25 in Docker with the same flags, for the edge image:
  uid 10001, the HLS, WebRTC and UDP listeners come up, and the control API answers 200.
- **Network policies.** The relay: ingress on 8554 from the recorder pods only; egress to
  the printers' LAN (RTSPS, port 322 on the H2C, spec §2), the API's CRUD port 8082, the OTLP collector and DNS.
  The recorders: egress to the relay's 8554, the API's 8082, the bucket, the
  collector and DNS; no ingress. Temporal egress is phase 4's. The relay's 8554 also
  admits the edge's pods. The edge: ingress on 8888 and 8889 from the API's pods only, beside
  the edge read password. An HLS session id acts as a bearer key once made: the browser gets
  it in the proxied playlists, and the edge admits a request that names it without the read
  password, so this policy alone keeps it from being used from other pods. Also 8189/udp from the browsers' networks;
  egress to the relay's 8554, the API's 8082, the collector and DNS.

### Switching continuous deploy off

Disable the one workflow; nothing else changes:

```bash
gh workflow disable "Deploy main"   # merges to main stop deploying
gh workflow enable  "Deploy main"   # resume; the NEXT main build deploys
```

`Build Image` keeps publishing `:main` and `sha-*` images while it is off, and
releases keep deploying through `deploy-release.yml`. To deploy the current
head after re-enabling, re-run the latest `Build Image` run.

### Cutting a release

Release Drafter maintains a draft from merged PR titles. Publishing it creates
the `vX.Y.Z` tag; the tag push runs `Build Image` (which publishes `X.Y.Z` and
`X.Y`), and `deploy-release.yml` waits for that image, pins it, and writes the
deploy PR link into the release notes. There is no human step after
"Publish release".

### Reading a deploy

- **Which build is live:** `curl https://scadbuddy.internal.nullreference.io/healthz`
  reports `revision` (commit) and `version` — the same label the manifest
  pins (`X.Y.Z` for a release, `sha-<short>` for a main build), so the two
  should match the Deployment's annotations exactly.
- **What is pinned:** the annotations on the Deployments in
  `applications/scadbuddy/scadbuddy.yaml` and
  `applications/scadbuddy/scadbuddy-render.yaml` and
  `applications/scadbuddy/scadbuddy-print.yaml` and
  `applications/scadbuddy/scadbuddy-projects.yaml`; one deploy pins them all to the
  same digest.
- **Which dashboard is live:** clusters' `clusters/prod/scadbuddy/grafana/.revision`,
  which should equal the `revision` annotation.
- **No ✅ within ~20 min of a merge/publish:** look at the clusters deploy PR
  first — a red required check there means the merge never happened and
  nothing reports until it does. Failed *verification* (merged, but the pod
  never served the revision) is reported with ❌ and fails
  `scadbuddy-verify-deploy.yml` on clusters `main`.

### Manual fallback

There should be no reason for one; but the mechanism is only a PR. Editing the
image line and annotations in the clusters manifests (both, once the render
worker's exists), and copying `deploy/grafana/` at that revision over
`clusters/prod/scadbuddy/grafana/` with the full 40-character revision in its
`.revision`, by hand and merging does exactly what the pipeline does. Do not
`kubectl rollout restart` — the pin is what makes the running image knowable.

### Tracing (#988)

The Go services (scadbuddy-core, scadbuddy-fleet and bambuddy-fs, through the shared `tools/go/telemetry`)
and the Rust slicer worker export traces, metrics and logs natively over OTLP/HTTP, with
`OTEL_EXPORTER_OTLP_ENDPOINT` as the base of `/v1/traces`, `/v1/metrics` and `/v1/logs`. They
share these rules with the services below: the endpoint and per-signal endpoint variables,
`OTEL_<SIGNAL>_EXPORTER` and `OTEL_SDK_DISABLED`. Two differ: bambuddy-fs, with no endpoint, sends
to eh-homelab's collector (`--no-telemetry` turns that off; `tools/go/bambuddy-fs/README.md`
"Telemetry"), and only core samples with the rule that drops parentless client spans. See
`tools/go/core/README.md` ("Telemetry"). A request that
core forwards is one trace: core's span is the parent of the API's.

The API, the render, print and projects workers, the storefront edge, the intake worker,
the profile-fetch worker (not its browser service), the camera relay, recorder and live edge,
and the agent sidecar export OpenTelemetry traces over OTLP/HTTP when
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT` is set (in the
cluster, the `alloy-receiver`; see eh-homelab/clusters#1596). Without one, nothing is
exported. `OTEL_TRACES_EXPORTER` may be unset or `otlp` (a comma list that includes
`otlp` counts); `none` turns export off, and any other value (`console`, `zipkin`, …)
also turns it off, with a warning in the log, since only the OTLP exporter ships.
`OTEL_EXPORTER_OTLP_TRACES_HEADERS`
and `OTEL_EXPORTER_OTLP_HEADERS` apply as the SDK defines. Only standard `OTEL_*`
variables apply: `OTEL_RESOURCE_ATTRIBUTES` (add `deployment.environment`),
`OTEL_TRACES_SAMPLER` (replaces the default, which drops parentless client spans:
database queries and Bambuddy calls from background loops; it keeps everything that
starts at a request, a workflow or a named span), and `OTEL_SDK_DISABLED=true`, the kill switch for an SDK
problem. A Python worker's or edge's `service.name` is its Deployment's name (`scadbuddy-intake`,
`scadbuddy-profile-fetch`, `scadbuddy-camera-relay` and so on); the API's is `scadbuddy-api`. Design: `docs/superpowers/specs/2026-10-01-distributed-tracing-design.md`.

The API, the render, print and projects workers, the intake and profile-fetch workers and the
camera processes push their metrics to the same collector
(`backend/scadbuddy/core/metrics_push.py`), and serve no `/metrics`. The series are the ones
`core/metrics.py` and each process's module declare with `core/instruments.py`.
`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_METRICS_EXPORTER`, `OTEL_SDK_DISABLED` and
`OTEL_METRIC_EXPORT_INTERVAL` apply as for the Go services; the protocol is always
`http/protobuf`. `job` is the process's `service.name` and `instance` its pod.

The agent (the sidecar and the agent-worker) also exports metrics over OTLP/HTTP when
`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT` is set, with the Go
services' rules (`OTEL_METRICS_EXPORTER`, `OTEL_SDK_DISABLED`), always cumulative, every
`OTEL_METRIC_EXPORT_INTERVAL` milliseconds (default 60 s). The Temporal SDK's own metrics
(`temporal_*`: polls, task latencies, slots) go to the same URL, with the same headers, and `service.name`
`scadbuddy-agent` (`agent/src/telemetry/signals.ts`).

The agent starts as `node --import ./dist/telemetry.js dist/main.js` (the image's
`CMD` and `pnpm start`): the import registers the ESM loader hook and the SDK before
the app loads. A chat turn is one trace; an approval ends the turn's spans when the
call parks, and the decision is a trace of its own linked to it
(`ai_approvals.traceparent`).

**Browser spans** reach the collector through the backend: the page posts OTLP/JSON to
`POST /telemetry/v1/traces` on ScadBuddy's own origin, and the relay
(`backend/scadbuddy/telemetry/`) forwards it in the background to
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (used as is) or else
`$OTEL_EXPORTER_OTLP_ENDPOINT/v1/traces`, with `OTEL_EXPORTER_OTLP_TRACES_HEADERS` or else
`OTEL_EXPORTER_OTLP_HEADERS` sent on every post. It reads the CA file, the client
certificate and key, and the timeout (seconds) as the backend's exporter does:
`OTEL_EXPORTER_OTLP_TRACES_CERTIFICATE`, `…_CLIENT_CERTIFICATE`, `…_CLIENT_KEY` and
`…_TIMEOUT`, each else its `OTEL_EXPORTER_OTLP_` form; a file it cannot read stops the
start. It accepts only the UI's own origins (the
public URL, `SCADBUDDY_ALLOWED_ORIGINS` and loopback, as the realtime socket does; a `Sec-Fetch-Site` the browser sends must be
`same-origin`, so a page on another allowed origin is refused; a request without
`Sec-Fetch-Site`, from an older browser or a non-browser client, is admitted on `Origin`
alone), at
most 256 KiB and 512 spans a batch (and 16 `resourceSpans`, 64 `scopeSpans`, and 256 KiB
once rewritten), and rewrites every batch's resource to
`service.name=scadbuddy-web`. A page span's URLs keep no path of their own: each is
reduced to the backend route template its path matches, or to its origin (a relative
one on no route is dropped), as a server span keeps only its route; a URL on any host
but those same origins keeps only its origin, since that host has none of the routes.
No user agent and no `exception.message` is forwarded, wherever the page put it. Without an endpoint, or with `OTEL_TRACES_EXPORTER=none` or `OTEL_SDK_DISABLED=true`, it
answers `204` with `X-ScadBuddy-Tracing: off` (the browser side, the page stopping its
export, arrives with row 4 of #988). Its rate
limits are per pod (1000 batches at once and 20 a second overall; 200 and 2 a second per
client, an IPv6 client being its /64), so with more than one API replica the overall
ceiling multiplies.
**`SCADBUDDY_TRUSTED_PROXIES`** (comma-separated CIDRs, default empty) names the peers
whose `X-Forwarded-For` is believed, and then only its last value, as the agent's
`SCADBUDDY_AGENT_TRUSTED_PROXIES` does; set it to the gateway's range so each browser
gets a bucket of its own. Empty, every browser behind the gateway shares one. The
editor's language servers use the same client: with it set, one client may hold at most
2 of the `SCADBUDDY_LSP_SESSIONS` (default 4) openscad-lsp sessions; empty, that
per-client cap is off (logged at start), since behind a gateway it would count every
browser as one client and shrink the whole install to 2. It is the
only trust decision: the image starts uvicorn with `--no-proxy-headers`, so uvicorn's own
`FORWARDED_ALLOW_IPS` (loopback by default) rewrites nothing; a custom command that drops
that flag lets any loopback caller name its own client.
`scadbuddy_trace_relay_batches_total{outcome}` counts every batch a page sent:
`forwarded`, `failed` (the collector refused it or was unreachable, or the forwarding
task had died, which is logged when it happens and answered 503), `queue_full`,
`shutdown`, `rate_limited` (429) and `rejected` (400, 413, 415); any rise in an outcome
but `forwarded` means browser spans were lost.

The ScadBuddy dashboard (uid `scadbuddy`) is `deploy/grafana/`: a kustomize
directory whose `configMapGenerator` makes the ConfigMap `scadbuddy-dashboard`
in `cattle-dashboards`, labelled `grafana_dashboard: "1"`, which the
rancher-monitoring Grafana's sidecar loads. clusters' `clusters/prod/scadbuddy`
overlay lists a vendored copy of it, `grafana/` (eh-homelab/clusters#3734), and
the deploy refreshes that copy with the image (above), so the dashboard shown is
the one written for the build that is serving. The overlay must namespace its own resources with
an `unsetOnly` NamespaceTransformer, not a plain `namespace:` field, or the
ConfigMap is moved out of `cattle-dashboards` and never loads (clusters#1596
Phase 5). Datasources are the variables `DS_PROMETHEUS` and `DS_TEMPO` (default
uid `tempo`); until clusters#1596 Phase 4 adds Tempo the trace tables are empty
and the metric panels are unaffected. CI's `lint` job checks the dashboard
(`.github/scripts/lint-dashboard.sh`): every series it reads must be declared in
`core/metrics.py`, and every span name must be one the service emits.

## Development

- `backend/` — FastAPI, `uv run --frozen pytest` (tests marked
  `requires_openscad` need a real `openscad`; the Dockerfile's `test` target
  is where they run in CI).
- `test-fixtures/` — real 3MFs in Git LFS (~290 MB) for the tests marked
  `requires_fixtures`, which skip without them. With git-lfs installed a plain
  clone downloads them all; clone with `GIT_LFS_SKIP_SMUDGE=1 git clone …` and
  `git lfs pull --include "test-fixtures/**"` only when you need them.
- `frontend/` — Vite + React, `pnpm test`, `pnpm build`.
- `agent/` — the AI agent service (Node 24, Hono, Claude Agent SDK),
  `pnpm test`, `pnpm build`; see "The agent sidecar" above.
- `models/` — bundled example models; `models/<name>/verify.sh` renders one
  against `openscad/openscad:dev` and checks the result.
- `backend/openapi.json` and the frontend and agent `src/api/schema.d.ts`
  are generated at build time and not committed: `pnpm gen:api` in either
  package exports the spec (`python -m scadbuddy.tools.export_openapi`) and
  writes the client. CI posts the API diff on each PR.
  `frontend/public/mockServiceWorker.js` is committed and checked against
  msw in CI (`pnpm exec msw init public --save`).

The base image is a dated OpenSCAD nightly pinned by tag and digest, and the
Dockerfile asserts the OpenSCAD version it was verified against
(`OPENSCAD_VERSION`). To move to a newer nightly, re-verify §3 of the design
spec against it, then change the tag, digest and `OPENSCAD_VERSION` in the same
commit.
