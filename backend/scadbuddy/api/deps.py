from __future__ import annotations

import asyncio
import logging
import math
import time
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Annotated, Any

import psycopg
from fastapi import Depends, Path, Query
from psycopg import Connection
from starlette.requests import HTTPConnection
from temporalio.client import Client

from scadbuddy.bambuddy.client import client_for
from scadbuddy.bambuddy.follow import Follower
from scadbuddy.bambuddy.outcomes import PrintOutcomeStore
from scadbuddy.bambuddy.output_reader import LocalOutputs
from scadbuddy.bambuddy.print_links import PrintLinkStore
from scadbuddy.bambuddy.progress import (
    PrintProgress,
    ProgressObserver,
    lan_first,
    library_progress,
    progress_for,
    run_reader,
)
from scadbuddy.bambuddy.runs import (
    PrintRunStore,
    RecentRuns,
    TransactionalEvents,
    newest_failed_from,
)
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.bambuddy.uploads import BambuddyUploadStore
from scadbuddy.core.components import Components, Core, discover_components
from scadbuddy.core.config import INSTALL_CONCURRENCY, Config
from scadbuddy.core.events import (
    Event,
    EventBus,
    UpstreamAvailable,
    VersionCommitted,
    emit,
)
from scadbuddy.core.metrics import Metrics
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.pg_events import EventLogRetention, PgNotifyEventBus
from scadbuddy.core.settings import Settings
from scadbuddy.filament.bb_sync_nudge import FilamentSyncNudger
from scadbuddy.library.assets import AssetStore
from scadbuddy.library.catalogue import Catalogue
from scadbuddy.library.fonts import FontService
from scadbuddy.library.history import COMMIT_ID_PATTERN, ModelHistory
from scadbuddy.library.libraries import (
    CheckoutFetcher,
    CheckoutGate,
    CheckoutLeases,
    InstallPermits,
    LibraryStore,
)
from scadbuddy.library.media_store import PostgresMediaStore
from scadbuddy.library.output_prints import OutputPrintStore
from scadbuddy.library.output_rows import OutputRows
from scadbuddy.library.outputs import OUTPUT_ID_PATTERN, OutputMeta, OutputStore
from scadbuddy.library.presets import PresetStore
from scadbuddy.library.previews import PreviewStore
from scadbuddy.library.repo_lock import PgRepoCoordinator
from scadbuddy.library.repo_signal import ModelsHeadFollower
from scadbuddy.library.settings_store import SettingsStore
from scadbuddy.library.slugs import MAX_MODEL_ID_LENGTH, MODEL_ID_PATTERN
from scadbuddy.library.template_refresh import TemplateRefresh
from scadbuddy.library.template_rows import TemplateRows
from scadbuddy.library.url_import import IMPORT_TIMEOUT, RESOLVER_THREADS
from scadbuddy.printers.progress import LanProgress, lan_last_print
from scadbuddy.printers.reports import PrinterReportStore
from scadbuddy.printers.store import PrinterStore
from scadbuddy.render.previews import (
    TIMEOUT_FACTOR,
    PreviewScheduler,
)
from scadbuddy.render.projection import JobProjection
from scadbuddy.render.read_budget import (
    CEILINGS,
    ReadBudget,
    ReadBudgetOverride,
    budget_of,
)
from scadbuddy.render.solids import WRAPPER_PREFIX
from scadbuddy.render.submit import RenderService
from scadbuddy.store import BlobRefs, BlobStore
from scadbuddy.store.download_cache import DownloadCache
from scadbuddy.store.factory import StoreBundle
from scadbuddy.store.frontend_assets import SharedAssets
from scadbuddy.workflows.client import connect_lazily

logger = logging.getLogger(__name__)

STATE_ATTR = "scadbuddy"
#: A render job, a print run and an operation are all named by ``uuid.uuid4().hex``,
#: so they share one pattern rather than three copies that could drift apart (#1807).
HEX_ID_PATTERN = r"^[0-9a-f]{32}$"


#: URL fetches at once per replica (#178): `POST /models/import` and, since #844,
#: `POST /models/{slug}/assets/fetch` share it. An in-process cap, because what it
#: protects -- the resolver's threads -- is per process too, so N replicas fetch up to
#: N x this. As many as the resolver has threads. Library installs share those
#: threads; a fetch that finds none free is the same retryable 503.
IMPORT_CONCURRENCY = RESOLVER_THREADS
#: `POST /models/{slug}/dependencies` reports worked out at once per replica (#253,
#: review of #740). Each reads the model's files and every model.json in a worker
#: thread; uncapped, a burst of them holds the default executor every other
#: `to_thread` route shares. A report past it waits on the loop, not in a thread.
DEPENDENCY_CHECK_CONCURRENCY = 2


class Permits:
    """`asyncio.Semaphore`'s interface (`acquire`, `release`, `locked`, ``async with``)
    with a limit that `resize` changes while permits are out, so a setting that sizes it
    applies at once (#9626). A smaller limit takes no permit back: each holder keeps its
    own, and no new one is given until fewer than the limit are held. Used on the event
    loop only."""

    def __init__(self, limit: int) -> None:
        self.limit = limit
        #: The permits taken and not yet given back.
        self.held = 0
        self._waiters: deque[asyncio.Future[None]] = deque()

    def locked(self) -> bool:
        """Whether `acquire` would wait: as many held as the limit, or a waiter first."""
        return self.held >= self.limit or any(not waiter.done() for waiter in self._waiters)

    async def acquire(self) -> bool:
        if not self.locked():
            self.held += 1
            return True
        waiter: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._waiters.append(waiter)
        try:
            await waiter
        except asyncio.CancelledError:
            if waiter.done() and not waiter.cancelled():
                # Given a permit, then cancelled before it ran: hand it on.
                self.release()
            raise
        finally:
            with suppress(ValueError):
                self._waiters.remove(waiter)
        return True

    def release(self) -> None:
        self.held -= 1
        self._wake()

    def resize(self, limit: int) -> None:
        """Hold at most ``limit`` from now on; a larger one lets waiters in at once."""
        self.limit = limit
        self._wake()

    def _wake(self) -> None:
        for waiter in self._waiters:
            if self.held >= self.limit:
                return
            if not waiter.done():
                self.held += 1
                waiter.set_result(None)

    async def __aenter__(self) -> None:
        await self.acquire()

    async def __aexit__(self, *_: object) -> None:
        self.release()


class ImportPermits:
    """The import fetch budget (#178): at most `limit` fetches at once, each
    remembered by when it started, so a refusal can say when the oldest must end
    (#631). Used on the event loop only; a fetch finds it full or takes a permit with
    no await in between."""

    def __init__(self, limit: int) -> None:
        self.limit = limit
        #: When each held permit was taken, by a token of its own.
        self._taken: dict[object, float] = {}
        #: Set when a permit is given back, then replaced.
        self._freed = asyncio.Event()

    def full(self) -> bool:
        return len(self._taken) >= self.limit

    async def wait(self) -> None:
        """Until a permit is free; take it with `hold` with no await in between."""
        while self.full():
            await self._freed.wait()

    @contextmanager
    def hold(self) -> Iterator[None]:
        token = object()
        self._taken[token] = time.monotonic()
        try:
            yield
        finally:
            del self._taken[token]
            self._freed.set()
            self._freed = asyncio.Event()

    def retry_after(self) -> int:
        """Seconds until the oldest held fetch reaches `IMPORT_TIMEOUT` and must have
        given its permit back; at least 1."""
        if not self._taken:
            return 1
        left = min(self._taken.values()) + IMPORT_TIMEOUT - time.monotonic()
        return max(1, math.ceil(left))


if TYPE_CHECKING:
    from scadbuddy.auth.front_door import FrontDoor


@dataclass
class AppState:
    settings: Settings
    config: Config
    paths: DataPaths
    history: ModelHistory
    catalogue: Catalogue
    outputs: OutputStore
    #: An output's uploads to Bambuddy's file library (#455), on the projection's
    #: Postgres pool.
    uploads: BambuddyUploadStore
    #: Which Bambuddy archives an output's prints produced (#306), on the same pool.
    print_links: PrintLinkStore
    presets: PresetStore
    settings_store: SettingsStore
    fonts: FontService
    libraries: LibraryStore
    #: Uploads for `// file` parameters, with their caps (#296).
    assets: AssetStore
    #: Submits renders to Temporal and reads them back from the projection (#546).
    render: RenderService
    #: The `render_jobs` projection and the blob references.
    projection: JobProjection
    refs: BlobRefs
    #: Default-render previews: the thumbnail of a model with none and no output.
    #: None when they are off (SCADBUDDY_PREVIEW_RENDERS).
    previews: PreviewScheduler | None
    #: Where every state change is published (spec §7): `PgNotifyEventBus` on
    #: #241's database, or `InProcessEventBus` in a test that builds one itself.
    events: EventBus
    #: Publishes ``print.*`` from the progress reads the backend makes.
    print_progress: ProgressObserver
    #: What `FollowPrint`'s activity reads with (#1053), on the follow worker.
    print_follower: Follower
    #: The print dialog's runs (#470), on Temporal (#1052): the record, and where to
    #: start them.
    print_runs: PrintCommands
    #: Tells the filament sync's workflow that ScadBuddy's filament changed (#6265).
    filament_sync: FilamentSyncNudger
    metrics: Metrics
    #: Caps the openscad runs that do NOT go through a render — the editor's
    #: parse check and the schema derivation behind it. Its own budget, not the render
    #: one: the worker's cap is its activity slots, so there is no semaphore to share, and
    #: the pod's worst case is render_concurrency + check_concurrency + lsp_sessions.
    checks: Permits = field(default_factory=lambda: Permits(1))
    #: At most INSTALL_CONCURRENCY library clones at once, across every process that
    #: shares the database (#1131). Each runs in a worker thread for up to the git
    #: timeout; uncapped, a burst of installs would hold the default executor that
    #: every other `to_thread` route shares. More than one, so
    #: a long clone (NopSCADlib) doesn't hold up adding another library. Nothing
    #: orders two clones of the same library: each runs in full, and the one whose
    #: commit is already checked out gives way to it (`LibraryStore._clone`); the pin
    #: itself is written under the history's write lock. A queued install waits on
    #: the loop, not in a thread.
    installs: InstallPermits = field(default_factory=lambda: InstallPermits(INSTALL_CONCURRENCY))
    #: At most IMPORT_CONCURRENCY `POST /models/import` and `POST
    #: /models/{slug}/assets/fetch` fetches at once on this replica, together. Held for
    #: the fetch only -- an import's parse check takes `checks` like any create, an
    #: asset's sanitising runs after it -- and a fetch that finds it full is refused at
    #: once, not queued.
    imports: ImportPermits = field(default_factory=lambda: ImportPermits(IMPORT_CONCURRENCY))
    #: At most DEPENDENCY_CHECK_CONCURRENCY dependency reports at once.
    dependency_checks: asyncio.Semaphore = field(
        default_factory=lambda: asyncio.Semaphore(DEPENDENCY_CHECK_CONCURRENCY)
    )
    #: Pins and renders share it; deleting a checkout takes it alone (#253). The
    #: in-process worker holds the same one.
    checkouts: CheckoutGate = field(default_factory=CheckoutGate)
    #: #8684: every deployed build's frontend assets, for a chunk this pod's bundle
    #: lacks (the SPA mount, and the storefront edge's CRUD route); None without a bundle.
    frontend_assets: SharedAssets | None = None
    #: One permit per open editor's openscad-lsp process (``SCADBUDDY_LSP_SESSIONS``),
    #: held for as long as the editor stays open rather than for one piece of work —
    #: the third term in the pod's worst case above.
    language_servers: Permits = field(default_factory=lambda: Permits(1))
    #: One permit per open realtime socket (``SCADBUDDY_REALTIME_SOCKETS``, #266).
    realtime_sockets: Permits = field(default_factory=lambda: Permits(1))
    #: Pomerium's signed identity check (#9444), which the gate and a front-door caller's
    #: realtime socket read; None where the app built none.
    front_door: FrontDoor | None = None
    #: Sets the library queue's Schedules up again from the settings in effect (#9626);
    #: None until the library worker has connected, and after it stops.
    reschedule: Callable[[], None] | None = None
    openscad_version: str | None = field(default=None)
    #: Read through :attr:`components`. An ``__init__`` field, so ``dataclasses.replace``
    #: carries the built registry over to the copy rather than dropping it.
    _components: Components | None = field(default=None, kw_only=True, repr=False)

    @property
    def components(self) -> Components:
        """Every feature service that is a component (`core/components.py`), built over
        this state by `build_state`: a new service goes there, not in a field here."""
        if self._components is None:
            raise RuntimeError("the components are not built yet: use build_state")
        return self._components

    @components.setter
    def components(self, value: Components) -> None:
        self._components = value

    #: The blob store (#426), built in the lifespan once the settings pool is open;
    #: nothing reads it earlier. `blobs` is its piece store, set with it.
    store: StoreBundle = field(init=False)
    blobs: BlobStore = field(init=False)
    #: The in-process worker's client (SCADBUDDY_TEMPORAL_WORKER_INPROCESS), which the
    #: lifespan connects eagerly: a worker cannot run on the API's lazy one.
    temporal: Client | None = field(default=None)


@dataclass(frozen=True)
class PrintCommands:
    """What the print routes need (#1052): our record, and the client and queue that
    ``PrintRun`` starts on. The client is the API's lazy one, so the API boots while
    Temporal is down; a print then answers 503 until it is back."""

    store: PrintRunStore
    client: Client
    task_queue: str
    search_attributes: bool = False
    #: How each print ended (#2665): the API's follow records it, and the print worker's
    #: through the CRUD route (#5298).
    outcomes: PrintOutcomeStore | None = None


class _Immediate:
    """``publish_in`` for a bus that has no transaction of its own (the in-process bus
    of a test): publishes at once, before the caller's transaction commits, so a
    subscriber that re-reads the row may see it as it was (review #1061 5)."""

    def __init__(self, bus: EventBus) -> None:
        self.bus = bus

    def publish_in(self, conn: Connection[Any], event: Event) -> None:
        emit(self.bus, event)


def transactional_events(events: EventBus) -> TransactionalEvents:
    return events if isinstance(events, PgNotifyEventBus) else _Immediate(events)


def announce_commits(events: EventBus, catalogue: Catalogue) -> Callable[[str, list[str]], None]:
    """The history's commit hook: ``version.committed`` for each template a commit
    touched, and ``upstream.available`` for every duplicate of one that still exists.

    Runs on the committing thread after the write lock is released, so reading the
    duplicates' ``model.json`` here cannot deadlock against the commit.
    """

    def on_commit(commit: str, touched: list[str]) -> None:
        for model_id in touched:
            emit(events, VersionCommitted(slug=model_id, commit=commit))
            try:
                if not catalogue.exists(model_id):
                    continue  # deleted: its duplicates' upstream is gone, not updated
                duplicates = catalogue.duplicates_of(model_id)
            except (OSError, psycopg.Error):
                # The rows' read failed (Task 8 review M4): skip this one, as a file's.
                logger.exception("could not list duplicates", extra={"slug": model_id})
                continue
            for duplicate in duplicates:
                emit(events, UpstreamAvailable(slug=duplicate, upstream=model_id, commit=commit))

    return on_commit


def build_state(settings: Settings) -> AppState:
    """The core services, then every discovered component over them."""
    state = _build_core(settings)
    state.components = Components(state, discover_components())
    state.components.build_all()
    return state


def _build_core(settings: Settings) -> AppState:
    config = settings.to_config()
    paths = DataPaths(root=settings.data_dir)
    # Every replica commits to the one repository on the share: the lock and the HEAD
    # each writer leaves are in Postgres (#2385).
    history = ModelHistory(
        paths.models,
        wrapper_prefix=WRAPPER_PREFIX,
        timeout=config.git_timeout,
        coordinator=PgRepoCoordinator(settings.database_url),
    )
    metrics = Metrics()
    metrics.build_info.labels(settings.version, settings.revision).set(1)
    # Nothing connects here: the settings pool opens first thing in the lifespan, and
    # the event bus's in `PgNotifyEventBus.start`. One role, so one pool (#5226): the
    # settings store owns it, closing it last, and the projection, the presets and
    # everything that takes the projection's pool (the previews, #454) share it.
    settings_store = SettingsStore(settings, pool_name="scadbuddy-api")
    projection = JobProjection(
        settings.database_url, pool_size=settings.database_pool_size, pool=settings_store.pool
    )
    # The plain settings cached while the shared listener listens (#7384).
    settings_store.follow(projection.pg_listener)
    pool = projection.pool
    # Registered on the shared listener before the bus (#2507): a commit's HEAD is
    # refreshed here before the bus delivers the events the writer published after
    # it, and a reconnect refreshes before subscribers are told to resync.
    follower = ModelsHeadFollower(paths, history, projection.pg_listener)
    # One LISTEN connection per process: the bus shares the projection's.
    events = PgNotifyEventBus(
        settings.database_url,
        listener=projection.pg_listener,
        metrics=metrics,
        retention=EventLogRetention(
            seconds=settings.event_log_retention_seconds,
            rows=settings.event_log_retention_rows,
            kinds=settings.event_log_retention_kinds,
        ),
    )
    # Job events commit with the job change that they describe.
    projection.events = events
    preview_store = PreviewStore(pool.connection)
    # The outputs' blob store is the store's, which the lifespan builds: it sets
    # `outputs.bytes` there, or refuses to start (`OutputStoreUnusableError`, #7257).
    outputs = OutputStore(paths, rows=OutputRows(pool), bytes=None, prints=OutputPrintStore(pool))
    uploads = BambuddyUploadStore(pool)
    # Render leases in Postgres, so a removal here sees the render worker's (#872).
    checkouts = CheckoutGate(CheckoutLeases(pool, paths.libraries))
    installs = InstallPermits(INSTALL_CONCURRENCY, pool)
    libraries = LibraryStore(paths, max_bytes=config.library_max_bytes)
    assets = AssetStore(
        paths.assets,
        pool,
        max_total_bytes=config.asset_max_total_bytes,
        max_count=config.asset_max_count,
    )
    # The outputs feed the catalogue's fallback thumbnail (#179), and the previews
    # stand in behind them. Off, the catalogue serves no preview at all -- including
    # ones rendered while it was on, which stay stored until their model goes.
    # The media list (#274) shares the projection's pool, opened in the lifespan.
    # Nothing connects here either: the lifespan opens it.
    presets = PresetStore(paths, settings.database_url, pool=pool)
    catalogue = Catalogue(
        paths,
        history,
        outputs,
        preview_store,
        duplicate_staging_max_age=config.duplicate_staging_max_age,
        presets=presets,
        wrapper_prefix=WRAPPER_PREFIX,
        serve_previews=settings.preview_renders,
        media_store=PostgresMediaStore(pool),
    )
    history.on_commit = announce_commits(events, catalogue)
    # The history gets it only after the migrations (`main._start_render`, #7317).
    catalogue.refresh = TemplateRefresh(
        catalogue,
        TemplateRows(pool),
        on_failure=lambda path: metrics.template_refresh_failures.labels(path).inc(),
    )
    follower.catalogue = catalogue
    # Lazy, so the API boots while Temporal is down: a render is then refused with
    # `temporal-unavailable` (#1053) until it is back.
    temporal = connect_lazily(settings.temporal_address, settings.temporal_namespace)
    render = RenderService(
        projection=projection,
        client=temporal,
        task_queue=settings.temporal_task_queue_render,
        config=config,
        paths=paths,
        metrics=metrics,
        search_attributes=settings.temporal_search_attributes,
    )
    previews = (
        build_previews(catalogue, outputs, render, config) if settings.preview_renders else None
    )
    # Told of every settings write from here on: nothing writes one before the lifespan.
    settings_store.events = events
    print_progress = ProgressObserver(events)
    print_links = PrintLinkStore(pool)
    print_run_store = PrintRunStore(pool, events=transactional_events(events))
    # A LAN print's progress is its printer's report (plan 2026-10-16 Task 9): the
    # registry's rows and reports, read only, so no key.
    # The follow's newest-failure read shares its newest-run query (#4540 review).
    recent_runs = RecentRuns(print_run_store)
    # A subject's ``print.run`` drops its kept run (#4541).
    events.add_listener(recent_runs.heard)
    lan = LanProgress(
        recent_runs.latest,
        PrinterStore(pool, None),
        PrinterReportStore(pool),
        places=print_run_store.queue_place,
    )

    async def read_progress(meta: OutputMeta) -> PrintProgress | None:
        # The follow links archives too (#306), so a print nobody watches is found.
        async def bambuddy() -> PrintProgress | None:
            async with client_for(settings_store.load()) as client:
                return await progress_for(
                    client,
                    meta,
                    uploads=uploads,
                    # Load-bearing for the rack settle hook (#836): without ``links=`` a
                    # fast print's archive is never linked, so its rack use goes
                    # uncounted, and no test catches it (the P3 settle test builds its
                    # own reader).
                    links=print_links,
                )

        # A LAN print's follow builds no client (plan 2026-10-18 D3).
        return await lan_first(lan, meta.id, bambuddy)

    async def read_library(subject: PrintSubject) -> PrintProgress | None:
        # A library print is linked by its sends (#1073).
        async def bambuddy() -> PrintProgress | None:
            async with client_for(settings_store.load()) as client:
                return await library_progress(client, subject, print_links, uploads=uploads)

        return await lan_first(lan, subject.run_subject, bambuddy)

    outcomes = PrintOutcomeStore(pool, transactional_events(events))
    return AppState(
        settings=settings,
        config=config,
        paths=paths,
        history=history,
        catalogue=catalogue,
        outputs=outputs,
        uploads=uploads,
        print_links=print_links,
        presets=presets,
        settings_store=settings_store,
        fonts=FontService(
            paths.root,
            api_key=config.google_fonts_api_key,
            catalogue_ttl=config.fonts_catalogue_ttl,
        ),
        libraries=libraries,
        assets=assets,
        render=render,
        previews=previews,
        metrics=metrics,
        events=events,
        print_progress=print_progress,
        print_follower=Follower(
            outputs=LocalOutputs(outputs, catalogue),
            observer=print_progress,
            read=read_progress,
            read_library=read_library,
            events=events,
            newest_failed=newest_failed_from(
                print_run_store, settings_store.load, latest=recent_runs.latest
            ),
            record_outcome=outcomes.record,
            # A LAN print's last print follows its reads (#4644); the rack registers its
            # own read hook (`rack/component.py`, #4543).
            on_read=[lan_last_print(OutputPrintStore(pool))],
            # Each older run of a subject is settled on its own (#5613).
            older_runs=outcomes,
            read_run=run_reader(
                lan, lambda: client_for(settings_store.load()), print_links, uploads=uploads
            ),
        ),
        print_runs=PrintCommands(
            store=print_run_store,
            client=temporal,
            task_queue=settings.temporal_task_queue_bambuddy,
            search_attributes=settings.temporal_search_attributes,
            outcomes=outcomes,
        ),
        filament_sync=FilamentSyncNudger(
            lambda: temporal, settings_store.read, settings.temporal_task_queue_bambuddy
        ),
        checkouts=checkouts,
        installs=installs,
        checks=Permits(config.check_concurrency),
        language_servers=Permits(config.lsp_sessions),
        realtime_sockets=Permits(config.realtime_sockets),
        projection=projection,
        refs=BlobRefs(pool),
    )


def build_previews(
    catalogue: Catalogue,
    outputs: OutputStore,
    render: RenderService,
    config: Config,
) -> PreviewScheduler | None:
    """The preview scheduler, hooked to every change that can call for a new preview;
    ``None`` for a catalogue with no preview store, where there is nowhere to keep one.
    A preview is a render on Temporal like any other (`RenderService.render_preview`)."""
    if catalogue.previews is None:
        return None
    previews = PreviewScheduler(
        catalogue,
        catalogue.previews,
        render.render_preview,
        timeout=config.render_timeout * TIMEOUT_FACTOR,
    )
    # Everything that can change whether a model needs a preview, or which one.
    catalogue.on_change = previews.request
    outputs.on_change = previews.request
    return previews


def set_previews(state: AppState, enabled: bool) -> None:
    """Turn the default-render previews on or off. A scheduler it builds is not started:
    the boot starts it, and a change in a running process (`api/runtime.py`
    `_switch_previews`, #9626) starts it and closes the one it replaced."""
    state.catalogue.serve_previews = enabled
    state.outputs.draw_thumbnails = enabled
    if enabled and state.previews is None:
        state.previews = build_previews(state.catalogue, state.outputs, state.render, state.config)
    elif not enabled and state.previews is not None:
        state.previews = None
        state.catalogue.on_change = None
        state.outputs.on_change = None


def get_state(connection: HTTPConnection) -> AppState:
    """For a request or a WebSocket alike: both are an ``HTTPConnection``."""
    state: AppState = getattr(connection.app.state, STATE_ATTR)
    return state


StateDep = Annotated[AppState, Depends(get_state)]


def get_config(state: StateDep) -> Config:
    return state.config


def downloads_of(state: Core) -> DownloadCache | None:
    """The shared cache of Bambuddy downloads (#2788); None before the store is built,
    or when this process keeps none."""
    bundle: StoreBundle | None = getattr(state, "store", None)
    return bundle.downloads if bundle is not None else None


def get_downloads(state: StateDep) -> DownloadCache | None:
    return downloads_of(state)


def get_paths(state: StateDep) -> DataPaths:
    return state.paths


def get_catalogue(state: StateDep) -> Catalogue:
    return state.catalogue


def get_history(state: StateDep) -> ModelHistory:
    return state.history


def get_outputs(state: StateDep) -> OutputStore:
    return state.outputs


def get_uploads(state: StateDep) -> BambuddyUploadStore:
    return state.uploads


def get_print_links(state: StateDep) -> PrintLinkStore:
    return state.print_links


def get_presets(state: StateDep) -> PresetStore:
    return state.presets


def get_settings_store(state: StateDep) -> SettingsStore:
    return state.settings_store


def get_fonts(state: StateDep) -> FontService:
    return state.fonts


def get_libraries(state: StateDep) -> LibraryStore:
    return state.libraries


def get_assets(state: StateDep) -> AssetStore:
    return state.assets


def get_render(state: StateDep) -> RenderService:
    return state.render


def get_events(state: StateDep) -> EventBus:
    return state.events


def get_print_progress(state: StateDep) -> ProgressObserver:
    return state.print_progress


def get_print_runs(state: StateDep) -> PrintCommands:
    return state.print_runs


def get_checks(state: StateDep) -> Permits:
    return state.checks


def get_installs(state: StateDep) -> InstallPermits:
    return state.installs


def get_dependency_checks(state: StateDep) -> asyncio.Semaphore:
    return state.dependency_checks


def get_imports(state: StateDep) -> ImportPermits:
    return state.imports


def get_checkouts(state: StateDep) -> CheckoutGate:
    return state.checkouts


ConfigDep = Annotated[Config, Depends(get_config)]
PathsDep = Annotated[DataPaths, Depends(get_paths)]
DownloadsDep = Annotated[DownloadCache | None, Depends(get_downloads)]
CatalogueDep = Annotated[Catalogue, Depends(get_catalogue)]
HistoryDep = Annotated[ModelHistory, Depends(get_history)]
OutputsDep = Annotated[OutputStore, Depends(get_outputs)]
UploadsDep = Annotated[BambuddyUploadStore, Depends(get_uploads)]
PrintLinksDep = Annotated[PrintLinkStore, Depends(get_print_links)]
PresetsDep = Annotated[PresetStore, Depends(get_presets)]
SettingsStoreDep = Annotated[SettingsStore, Depends(get_settings_store)]
FontsDep = Annotated[FontService, Depends(get_fonts)]
LibrariesDep = Annotated[LibraryStore, Depends(get_libraries)]
AssetsDep = Annotated[AssetStore, Depends(get_assets)]
RenderDep = Annotated[RenderService, Depends(get_render)]
EventsDep = Annotated[EventBus, Depends(get_events)]
PrintProgressDep = Annotated[ProgressObserver, Depends(get_print_progress)]
PrintRunsDep = Annotated[PrintCommands, Depends(get_print_runs)]
ChecksDep = Annotated[Permits, Depends(get_checks)]
InstallsDep = Annotated[InstallPermits, Depends(get_installs)]
DependencyChecksDep = Annotated[asyncio.Semaphore, Depends(get_dependency_checks)]
ImportsDep = Annotated[ImportPermits, Depends(get_imports)]
CheckoutsDep = Annotated[CheckoutGate, Depends(get_checkouts)]


def get_fetcher(state: StateDep, libraries: LibrariesDep) -> CheckoutFetcher:
    """Over the request's store, with the app's install permits and checkout gate."""
    return CheckoutFetcher(libraries, state.installs, state.checkouts)


FetcherDep = Annotated[CheckoutFetcher, Depends(get_fetcher)]


def get_read_budget(
    state: StateDep,
    max_objects: Annotated[int | None, Query(gt=0, le=CEILINGS["max_objects"])] = None,
    max_visits: Annotated[int | None, Query(gt=0, le=CEILINGS["max_visits"])] = None,
    max_triangles: Annotated[int | None, Query(ge=0)] = None,
    max_paint_digits: Annotated[int | None, Query(gt=0, le=CEILINGS["max_paint_digits"])] = None,
    max_paint_code_digits: Annotated[
        int | None, Query(gt=0, le=CEILINGS["max_paint_code_digits"])
    ] = None,
) -> ReadBudget:
    """What a GET's read of a library 3MF may spend (#2087): the settings in effect, then
    any budget the query overrides, each at most its ceiling."""
    override = ReadBudgetOverride(
        max_objects=max_objects,
        max_visits=max_visits,
        max_triangles=max_triangles,
        max_paint_digits=max_paint_digits,
        max_paint_code_digits=max_paint_code_digits,
    )
    return budget_of(state.settings, override)


ReadBudgetDep = Annotated[ReadBudget, Depends(get_read_budget)]

# A template id: a slug of mine, or `builtin:<slug>`.
SlugPath = Annotated[str, Path(pattern=MODEL_ID_PATTERN, max_length=MAX_MODEL_ID_LENGTH)]
JobIdPath = Annotated[str, Path(pattern=HEX_ID_PATTERN)]
OutputIdPath = Annotated[str, Path(pattern=OUTPUT_ID_PATTERN)]
RunIdPath = Annotated[str, Path(pattern=HEX_ID_PATTERN)]
OperationIdPath = Annotated[str, Path(pattern=HEX_ID_PATTERN)]
# Abbreviated ids are accepted the way git accepts them; the API always answers
# with the full 40 characters.
CommitPath = Annotated[str, Path(pattern=COMMIT_ID_PATTERN)]
