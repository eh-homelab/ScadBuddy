"""`python -m scadbuddy.worker`: the render worker (spec 2026-09-27 §3.5). The same image
as the API, run as its own Deployment; it serves `/healthz` on 9090."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import faulthandler
import logging
import os
import re
import signal
import socket
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Generator, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime, timedelta
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import httpx
import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route
from temporalio.client import Client
from temporalio.service import RPCError
from temporalio.worker import Worker

from scadbuddy.auth.service_credentials import (
    ServiceAuth,
    exchange_source,
)
from scadbuddy.bambuddy.archive_cache import ArchiveCache
from scadbuddy.bambuddy.client import BambuddyClient, client_for
from scadbuddy.bambuddy.follow import FollowActivities, Follower
from scadbuddy.bambuddy.layout_child import ChildLayouts
from scadbuddy.bambuddy.operations import bambuddy_kinds_over
from scadbuddy.bambuddy.output_reader import REMOTE_TIMEOUT, RemoteBlobs, RemoteOutputs
from scadbuddy.bambuddy.progress import (
    PrintProgress,
    ProgressObserver,
    lan_first,
    library_progress,
    progress_for,
    run_reader,
)
from scadbuddy.bambuddy.runs import newest_failed_from
from scadbuddy.bambuddy.send import Layouts, use_layouts
from scadbuddy.bambuddy.shared_layouts import ApiLayouts
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.core.config import ACTIVITY_TIMEOUT_MARGIN, INSTALL_CONCURRENCY, Config
from scadbuddy.core.logging import configure_logging
from scadbuddy.core.loop_watch import LoopWatch
from scadbuddy.core.metrics import Metrics, MetricsRole
from scadbuddy.core.metrics_push import pushing
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.settings import NoDatabaseSettings, Settings
from scadbuddy.core.tracing import configure_tracing
from scadbuddy.crud.client import READ_BUDGET, CrudClient, wait_for_areas
from scadbuddy.crud.operations import RemoteOperationStore
from scadbuddy.crud.print import (
    RemoteBbPull,
    RemoteEvents,
    RemoteFilamentPresets,
    RemoteFilamentSync,
    RemoteFilamentTrays,
    RemoteLanImports,
    RemoteMeshRepairs,
    RemoteNativeSlices,
    RemoteOutcomes,
    RemoteOutputPrints,
    RemotePrinterStore,
    RemotePrintLinks,
    RemotePrintRunStore,
    RemotePrintUses,
    RemoteRackUsage,
    RemoteReports,
    RemoteSensorNotifications,
    RemoteSettingsStore,
    RemoteUnknownTrays,
    RemoteUploadStore,
)
from scadbuddy.crud.projects import RemoteFlowStore, RemotePayloadKeys
from scadbuddy.crud.render import (
    RemoteAssetRows,
    RemoteBlobIndex,
    RemoteBlobRefs,
    RemoteCheckoutLeases,
    RemoteGeometryIndex,
    RemoteInstallSlots,
    RemoteJobProjection,
    RemoteRenderSettingsSource,
)
from scadbuddy.crud.tasks import RemoteTasks
from scadbuddy.filament.bb_pull_run import FilamentPullActivities
from scadbuddy.filament.bb_sync_run import FilamentSyncActivities, settings_loader
from scadbuddy.filament.print_uses import print_use_hook
from scadbuddy.filament.sensor_notify import SensorNotifyActivities
from scadbuddy.flows.keys import approval_key
from scadbuddy.flows.operations import flow_kinds
from scadbuddy.library.assets import RemoteAssetStore
from scadbuddy.library.fonts import FontService
from scadbuddy.library.libraries import (
    CheckoutFetcher,
    CheckoutGate,
    InstallPermits,
    LibraryStore,
)
from scadbuddy.library.library_seed import seed_libraries
from scadbuddy.library.outputs import OutputMeta
from scadbuddy.library.settings_store import (
    RenderStoreSettings,
    settings_kek,
)
from scadbuddy.print_library.reads import LibraryReads
from scadbuddy.print_library.remote import RemoteLibrary
from scadbuddy.print_watch.lan import LanImportActivities
from scadbuddy.print_watch.nudge import Nudger
from scadbuddy.printers.print_activities import LanActivities, LanDeps
from scadbuddy.printers.progress import LanProgress, lan_last_print
from scadbuddy.printers.reports import PrinterReportStore
from scadbuddy.printers.store import PrinterStore
from scadbuddy.printers.watch import WatchActivities
from scadbuddy.rack.usage import lan_settle_hook, settle_hook
from scadbuddy.render.jobs import prune_revision_exports
from scadbuddy.render.repair import RepairerSource, use_repairer
from scadbuddy.render.runner import probe_openscad_version
from scadbuddy.slicing.catalogue import slices_native, warm_catalogue
from scadbuddy.slicing.profiles import Profiles
from scadbuddy.slicing.start import native_slice_starter
from scadbuddy.store.api_uploads import PROCESS_ID_MAX, ApiUploads
from scadbuddy.store.bambuddy import StoreSettingsSource
from scadbuddy.store.cache import CachedBlobStore
from scadbuddy.store.factory import StoreBundle, apply_saved_caps, build_store, store_health
from scadbuddy.store.geometry import GeometryIndex
from scadbuddy.workflows.activities import RenderActivities, WorkerDeps
from scadbuddy.workflows.client import (
    DEPLOYMENT_NAME,
    POLLER_SEEN_WITHIN,
    PRINT_DEPLOYMENT_NAME,
    PROJECTS_DEPLOYMENT_NAME,
    any_serving,
    bambuddy_worker,
    clear_draining,
    connect,
    current_routing,
    drained,
    draining_marks,
    follow_worker,
    is_current,
    make_current,
    mark_draining,
    pollers_elsewhere,
    projects_deployment,
    render_worker,
    routes_to,
)
from scadbuddy.workflows.flow_activities import FlowActivities, FlowTaskActivities
from scadbuddy.workflows.flow_grants import FlowGrants
from scadbuddy.workflows.flow_routes import FlowRoutes, api_client
from scadbuddy.workflows.flows_client import connect_flows
from scadbuddy.workflows.mesh_repair import (
    MeshRepairActivities,
    StoredRepairs,
    UploadedRepairs,
    mesh_repair_worker,
)
from scadbuddy.workflows.operation_activities import operation_activities
from scadbuddy.workflows.pipeline_activities import PipelineActivities
from scadbuddy.workflows.pipelines import TRANSFER
from scadbuddy.workflows.print_activities import PrintActivities, PrintDeps
from scadbuddy.workflows.projects_worker import projects_worker, warm_sandbox
from scadbuddy.workflows.sdk_metrics import worker_runtime

if TYPE_CHECKING:
    from scadbuddy.api.deps import AppState

logger = logging.getLogger(__name__)

HEALTH_PORT = 9090
#: Seconds between drain checks after stop.
DRAIN_POLL = 5.0
#: How long a stopping worker whose build is still current, and polled by another
#: worker of the build, keeps serving its pinned runs before leaving them to that one.
DRAIN_CURRENT_GRACE = 30.0
#: How long past a peer's drain bound and `POLLER_SEEN_WITHIN` its drain mark still
#: counts (#4948): room for the pods' clocks to differ. A pod of one build has the same
#: drain bound as this one, and its last poll looks recent for `POLLER_SEEN_WITHIN` after
#: its drain ends, so a mark younger than the sum may be a peer still draining.
DRAIN_MARK_SLACK = 60.0
#: Making the build current, retried once the worker polls: Temporal 1.28 ignores
#: `allow_no_pollers` and answers NOT_FOUND until the build's first poll reaches it.
#: The waits between attempts, then every `MAKE_CURRENT_EVERY` until it takes or the
#: worker stops: a worker that gave up left a deployment whose current build had no
#: poller once the old pods went, and every render hung (#2341). After
#: `MAKE_CURRENT_ERROR_AFTER` seconds each failure logs an error instead of a warning.
MAKE_CURRENT_BACKOFF = (1.0, 2.0, 4.0)
MAKE_CURRENT_EVERY = 5.0
MAKE_CURRENT_ERROR_AFTER = 60.0
#: How often a make-current that is still refused past `MAKE_CURRENT_ERROR_AFTER` tries
#: again, and so logs its error: once a minute, not every `MAKE_CURRENT_EVERY` (#2538).
MAKE_CURRENT_ERROR_EVERY = 60.0
#: How long a versioned worker that reports readiness (`/readyz`, #4146) waits, once its
#: build is current, for its queue to route to it before it reports ready anyway, and
#: how often it asks. The API's library worker waits as long (`main.LIBRARY_ROUTED_WAIT`).
ROUTED_WAIT = 60.0
ROUTED_POLL = 0.5


def stored_solid_concurrency(source: StoreSettingsSource) -> Callable[[], Awaitable[int]]:
    """The Settings page's per-job colour slots, through the store settings on
    ``source``'s TTL: a worker holds no settings store, so this is how the live setting
    reaches it (#601; the API's CRUD route on a render worker, #5298). ``deps.config`` is
    the one read at start."""

    async def current() -> int:
        return (await source.current()).solid_concurrency

    return current


def worker_metrics(settings: Settings, role: MetricsRole) -> Metrics:
    """A worker's metrics: only the series ``role`` sets (#664), its build among them."""
    metrics = Metrics(role=role)
    metrics.build_info.labels(settings.version, settings.revision).set(1)
    return metrics


class LocalStoreRefusedError(ValueError):
    """The render worker was asked to start on the local store (#5298 plan D11)."""


LOCAL_STORE_REFUSED = (
    "store_backend is local, and the render worker holds no database (#5298): the local"
    " backend runs only in-process, in the API (SCADBUDDY_TEMPORAL_WORKER_INPROCESS), whose"
    " volume and git it shares (plan D11). A render worker Deployment needs a remote store:"
    " choose s3 in Settings, or run the renders in-process."
)


def build_worker_deps(
    settings: Settings,
    source: StoreSettingsSource,
    current: RenderStoreSettings,
    *,
    jobs: RemoteJobProjection,
    refs: RemoteBlobRefs,
    geometry: RemoteGeometryIndex,
    index: RemoteBlobIndex,
    assets: RemoteAssetRows,
    leases: RemoteCheckoutLeases,
    slots: RemoteInstallSlots,
    metrics: Metrics | None = None,
    blob_uploads: ApiUploads | None = None,
) -> tuple[WorkerDeps, StoreBundle]:
    """``current`` is ``source``'s first read, which the store is built from: a remote
    one (`LocalStoreRefusedError`). ``jobs`` writes the job rows, ``refs`` the job's blob
    refs, ``geometry`` the piece geometry, ``index`` the blob index, ``assets`` the
    uploads' rows, ``leases`` the library leases and pin holds, ``slots`` the install
    slots, each through the API's CRUD routes
    (#5298): the worker holds no database. Its caller closes their clients. ``blob_uploads``
    stores its pieces and outputs, and its mesh repairs' repaired files (#10217),
    through core's area blobs (#8584, `render_uploads`); the store closes it."""
    backend = current.store_backend
    if backend == "local":
        raise LocalStoreRefusedError(LOCAL_STORE_REFUSED)
    # Editor checks run in the API, never here: no CPU is kept back for them.
    config = replace(settings.to_config(), serves_checks=False)
    paths = DataPaths(root=settings.data_dir)
    paths.ensure()
    # The image's libraries (#169), as the API's boot seeds them: a worker on an
    # emptyDir would otherwise clone BOSL2 from the network for its first render.
    seed_libraries_dir = settings.resolve_seed_libraries_dir()
    if seed_libraries_dir is not None:
        try:
            seed_libraries(paths, seed_libraries_dir)
        except OSError:
            logger.exception("could not seed library checkouts from the image")
    metrics = metrics or worker_metrics(settings, "render")
    # The leases on the API, where its removals see them (#872, #5298).
    checkouts = CheckoutGate(leases)
    libraries = LibraryStore(paths, max_bytes=config.library_max_bytes)
    fetcher = CheckoutFetcher(
        libraries, InstallPermits(INSTALL_CONCURRENCY, slots=slots), checkouts
    )
    # The files on this volume, the rows the API's: a worker never uploads, so no caps.
    uploads = RemoteAssetStore(paths.assets, assets, metrics=metrics)
    store = build_store(
        backend=backend,
        current=current,
        config=config,
        paths=paths,
        pool=None,
        index=index,
        # The worker writes no upload's index key: the API drops a bad copy (#5298).
        drop_asset_copy=assets.drop_copy,
        source=source,
        # A worker has no git: the API makes the snapshots it renders from.
        history=None,
        fonts=FontService(settings.data_dir),
        metrics=metrics,
        # #2788: none unless set, and never one the API reads (README).
        downloads_dir=config.download_cache_dir,
        uploads=blob_uploads,
    )
    deps = WorkerDeps(
        config=config,
        paths=paths,
        assets=uploads,
        blobs=store.blobs,
        refs=refs,
        projection=jobs,
        geometry=geometry,
        checkouts=checkouts,
        fetcher=fetcher,
        thumbnail_executor=ThreadPoolExecutor(
            max_workers=config.render_concurrency, thread_name_prefix="thumbnail"
        ),
        metrics=metrics,
        snapshots=store.snapshots,
        fonts_mirror=store.fonts,
        remote_assets=store.remote_assets,
        stored_solid_concurrency=stored_solid_concurrency(store.source),
        # Through core's area blobs, on the one port this pod reaches (#10217); with the
        # uploads off (`render_uploads`), the worker keeps no repaired file.
        repaired=None if blob_uploads is None else UploadedRepairs(blob_uploads),
    )
    # #9626: the caps saved in Settings, now and on each change the worker reads.
    apply_saved_caps(store, config, current)

    async def caps_changed(changed: RenderStoreSettings) -> None:
        apply_saved_caps(store, config, changed)

    store.source.on_change(caps_changed)
    return deps, store


def worker_deps_from_state(state: AppState) -> WorkerDeps:
    """SCADBUDDY_TEMPORAL_WORKER_INPROCESS: the worker on the API's own stores and
    gates, so its renders lease the same checkouts the routes do. The thumbnail pool is
    its own; the lifespan shuts it down with the worker."""
    return WorkerDeps(
        config=state.config,
        paths=state.paths,
        assets=state.assets,
        blobs=state.store.blobs,
        refs=state.refs,
        projection=state.projection,
        geometry=GeometryIndex(state.refs.pool),
        history=state.history,
        checkouts=state.checkouts,
        fetcher=CheckoutFetcher(state.libraries, state.installs, state.checkouts),
        thumbnail_executor=ThreadPoolExecutor(
            max_workers=state.config.render_concurrency, thread_name_prefix="thumbnail"
        ),
        metrics=state.metrics,
        snapshots=state.store.snapshots,
        fonts_mirror=state.store.fonts,
        remote_assets=state.store.remote_assets,
        openscad_version=state.openscad_version or "",
        stored_solid_concurrency=stored_solid_concurrency(state.store.source),
        repaired=None if state.store.content is None else StoredRepairs(state.store.content),
    )


DrainOutcome = Literal["drained", "current", "timed_out", "stopped"]


async def _drain(
    still_current: Callable[[], Awaitable[bool]],
    is_drained: Callable[[], Awaitable[bool]],
    *,
    timeout: float,
    poll: float,
    grace: float,
    stop_now: asyncio.Event | None = None,
) -> DrainOutcome:
    """Poll until no run is pinned to this build (``drained``) or ``timeout`` passes
    (``timed_out``). A build that is still, or again, current with another worker of it
    polling (``still_current``, ``current``) ends it too, because that worker serves its
    pinned runs (#874, #4869); but only after ``grace``, during which this worker keeps
    serving them itself, in case the pod that replaces it is slow to come, or never
    comes. ``stop_now`` (a second signal, #605) ends it at once (``stopped``)."""
    loop = asyncio.get_running_loop()
    trust_current_at = loop.time() + grace

    async def polled() -> DrainOutcome:
        try:
            async with asyncio.timeout(timeout):
                while True:
                    if await is_drained():
                        return "drained"
                    if loop.time() >= trust_current_at and await still_current():
                        return "current"
                    await asyncio.sleep(poll)
        except TimeoutError:
            return "timed_out"

    polling = asyncio.create_task(polled())
    stopping = asyncio.create_task((stop_now or asyncio.Event()).wait())
    try:
        await asyncio.wait({polling, stopping}, return_when=asyncio.FIRST_COMPLETED)
    finally:
        polling.cancel()
        stopping.cancel()
        await asyncio.wait({polling, stopping})
    return polling.result() if not polling.cancelled() else "stopped"


def deployment_writes(
    client: Client, build_id: str, deployment_name: str
) -> tuple[Callable[[], Awaitable[None]], Callable[[], Awaitable[str | None]]]:
    """``make_current_until_polled``'s write and read for this build. Each write carries
    the conflict token of the last read that succeeded (#2538), so a rollout that lands
    between the read and the write makes Temporal refuse it rather than be overwritten;
    the next read then sees that rollout's build and the retry stops."""
    token = b""

    async def read() -> str | None:
        nonlocal token
        build, token = await current_routing(
            client, namespace=client.namespace, deployment_name=deployment_name
        )
        return build

    async def write() -> None:
        await make_current(
            client,
            namespace=client.namespace,
            build_id=build_id,
            deployment_name=deployment_name,
            conflict_token=token,
        )

    return write, read


async def make_current_until_polled(
    set_current: Callable[[], Awaitable[None]],
    *,
    build_id: str,
    backoff: Sequence[float],
    every: float,
    error_after: float,
    error_every: float | None = None,
    current: Callable[[], Awaitable[str | None]] | None = None,
) -> None:
    """Make the build current, retrying an `RPCError` until it takes; cancel it to
    stop. Failures past ``error_after`` seconds log at error level, and are retried
    every ``error_every`` (default ``every``). Any other error propagates.

    With ``current`` (the deployment's current build), it stops once a build other than
    this one and the one current when it began is made current (#2538): a newer
    rollout's worker has taken over, and a late write here would hand the deployment
    back to this old build, whose stop then skips its drain because it is current.
    (``deployment_writes`` closes the gap between the read and the write with the
    read's conflict token.)

    The build current when it began is what it never takes over from. When that first
    read fails, the first read that succeeds is taken instead: a newer rollout made
    current in between is then indistinguishable from the old build, and this one may
    still take the deployment back. Accepted: it needs a failed read and a rollout in
    the same few seconds, and the next rollout's worker makes its own build current."""
    loop = asyncio.get_running_loop()
    escalate = loop.time() + error_after
    unread = object()
    before: object = unread

    async def read() -> object:
        assert current is not None
        try:
            return await current()
        except RPCError:
            logger.warning("could not read the deployment's current build", exc_info=True)
            return unread

    if current is not None:
        before = await read()
    attempt = 0
    while True:
        attempt += 1
        if current is not None and attempt > 1:
            now = await read()
            if before is unread:
                before = now
            elif now not in (unread, None, build_id, before):
                logger.info(
                    "another build was made current; this one no longer tries to be",
                    extra={"build_id": build_id, "current": now},
                )
                return
        try:
            await set_current()
        except RPCError as error:
            late = loop.time() >= escalate
            delay = backoff[attempt - 1] if attempt <= len(backoff) else every
            if late and error_every is not None:
                delay = max(delay, error_every)
            logger.log(
                logging.ERROR if late else logging.WARNING,
                "could not make this build current yet",
                extra={"build_id": build_id, "attempt": attempt, "error": str(error)},
            )
            await asyncio.sleep(delay)
        else:
            logger.info("made this build current", extra={"build_id": build_id})
            return


async def wait_until_routed(
    client: Client,
    task_queue: str,
    *,
    deployment_name: str,
    build_id: str,
    timeout: float | None = None,
    poll: float | None = None,
) -> bool:
    """Ask `routes_to` until ``task_queue`` routes to this build (True), or ``timeout``
    (`ROUTED_WAIT`) passes (False, logged as an error: Temporal took the build but its
    queue still sends new work elsewhere). A version is current a moment before its
    queues hear of it (#4090). An `RPCError` is a no, asked again."""
    timeout = ROUTED_WAIT if timeout is None else timeout
    poll = ROUTED_POLL if poll is None else poll
    loop = asyncio.get_running_loop()
    until = loop.time() + timeout
    while loop.time() < until:
        with contextlib.suppress(RPCError):
            if await routes_to(
                client, task_queue, deployment_name=deployment_name, build_id=build_id
            ):
                return True
        await asyncio.sleep(poll)
    logger.error(
        "the queue does not route to this build yet; reporting ready anyway",
        extra={"build_id": build_id, "task_queue": task_queue},
    )
    return False


async def _poll(
    settings: Settings,
    deps: WorkerDeps,
    client: Client,
    stop: asyncio.Event,
    *,
    drain: bool,
    stop_now: asyncio.Event | None = None,
    routed: asyncio.Event | None = None,
) -> None:
    """``routed`` is set once the render queue routes to this build, for `/readyz`
    (#4869): a rollout that stops the old pods sooner finds their build still current."""
    config = deps.config
    build_id = settings.revision
    # What every output's record names (§8.4): this image and its openscad. The
    # in-process worker has the API's probe already; running openscad again here, in a
    # task beside the API's first requests, would only race them.
    deps.revision = settings.revision
    if not deps.openscad_version:
        deps.openscad_version = await probe_openscad_version(config) or ""
    worker = render_worker(
        client,
        settings.temporal_task_queue_render,
        RenderActivities(deps),
        pipeline=PipelineActivities(deps),
        build_id=build_id,
        max_concurrent_activities=config.render_concurrency,
        graceful_shutdown_timeout=timedelta(
            seconds=config.render_timeout + ACTIVITY_TIMEOUT_MARGIN
        ),
    )
    # The mesh repair's own queue (#10190), beside the render queue and outside its
    # deployment version: it polls before the render worker does and stops after it.
    async with mesh_repair_worker(
        client, settings.temporal_task_queue_render, MeshRepairActivities(deps.repaired)
    ):
        await _serve_versioned(
            client,
            [worker],
            stop,
            build_id=build_id,
            deployment_name=DEPLOYMENT_NAME,
            task_queue=settings.temporal_task_queue_render,
            drain_timeout=2 * config.activity_timeout + 120 if drain else None,
            stop_now=stop_now,
            ready=(settings.temporal_task_queue_render, routed) if routed is not None else None,
        )


async def _until_written(write: Callable[[], Awaitable[None]], failed: str) -> None:
    """Retry ``write`` on an `RPCError` (`MAKE_CURRENT_BACKOFF`, then every
    `MAKE_CURRENT_EVERY`) until it takes; cancel it to stop. A build version exists only
    once a worker of it has polled, so a metadata write just after start may be refused."""
    attempt = 0
    while True:
        try:
            await write()
        except RPCError as error:
            logger.warning(failed, extra={"attempt": attempt + 1, "error": str(error)})
            delay = (
                MAKE_CURRENT_BACKOFF[attempt]
                if attempt < len(MAKE_CURRENT_BACKOFF)
                else MAKE_CURRENT_EVERY
            )
            attempt += 1
            await asyncio.sleep(delay)
        else:
            return


async def _serve_versioned(
    client: Client,
    workers: Sequence[Worker],
    stop: asyncio.Event,
    *,
    build_id: str,
    deployment_name: str,
    task_queue: str,
    drain_timeout: float | None,
    stop_now: asyncio.Event | None = None,
    ready: tuple[str, asyncio.Event] | None = None,
) -> None:
    """Run ``workers`` (one deployment version) until ``stop``, making the build current
    beside them; then, unless ``drain_timeout`` is None, drain the build's pinned runs,
    which only another worker of the build polling ``task_queue`` ends early (#4869),
    and not one marked draining itself (#4948). ``stop_now`` cuts the drain short (#605).
    With ``ready`` (a task queue and an event), the event is set once that queue routes to
    this build (`wait_until_routed`), for `/readyz` (#4146)."""

    async def is_drained() -> bool:
        try:
            return await drained(
                client,
                namespace=client.namespace,
                build_id=build_id,
                deployment_name=deployment_name,
            )
        except RPCError:
            logger.warning("could not count this build's running workflows", exc_info=True)
            return False

    # This worker's own polls, told apart from another pod's of the same build.
    identities = {worker.config().get("identity") or client.identity for worker in workers}

    # Set once this worker's drain mark is written (#4948): until then a stopping peer
    # cannot tell this worker from one that serves, so this one trusts no peer either.
    marked = asyncio.Event()
    # `mark` and `still_current` read `drain_began` and `marked_within`, which are set
    # when the drain begins, before either runs.

    async def mark() -> None:
        await mark_draining(
            client,
            deployment_name=deployment_name,
            build_id=build_id,
            identities=identities,
            since=drain_began,
            prune_within=marked_within,
        )
        marked.set()

    async def still_current() -> bool:
        if not marked.is_set():
            return False
        try:
            if not await is_current(
                client,
                namespace=client.namespace,
                build_id=build_id,
                deployment_name=deployment_name,
            ):
                return False
            # The pollers first: with no other poller of this build, the usual rollout,
            # the poll ends here and reads no version metadata (#4998).
            others = await pollers_elsewhere(
                client,
                task_queue,
                deployment_name=deployment_name,
                build_id=build_id,
                identities=identities,
            )
            if not others:
                return False
            # One read of the marks serves both checks below (#4996), so they never
            # disagree. The start's clear, cancelled at stop, may still land after the
            # mark and remove it; a stopping peer would then count this worker. So trust
            # only a mark that is still there, and write it again when it is gone. That
            # happens only on a poll that finds a peer (#4998): with none, no worker can
            # count this one, and a peer that comes later is seen by a later poll. This
            # narrows the race but does not close it: a cancelled clear can still land
            # after this read and before the peer's own check. That residual race is
            # accepted: it needs a clear held in flight past the grace, and its worst case
            # is the one #4948 fixed, never a worse one.
            marks = await draining_marks(client, deployment_name=deployment_name, build_id=build_id)
            if not all(identity in marks for identity in identities):
                logger.warning("this worker's drain mark is gone; writing it again")
                await mark()
                return False
            return any_serving(others, marks, marked_within=marked_within)
        except RPCError:
            logger.warning(
                "could not read the deployment's current build, the drain marks or the"
                " queue's pollers",
                exc_info=True,
            )
            return False

    async with contextlib.AsyncExitStack() as running:
        for worker in workers:
            await running.enter_async_context(worker)
        # Phase 1 runs one replica: the newest worker is current. Entering the worker
        # started its polling, so the retry runs beside it; stop cancels the retry.
        set_current, read_current = deployment_writes(client, build_id, deployment_name)

        async def make_current_then_routed() -> None:
            await make_current_until_polled(
                set_current,
                build_id=build_id,
                backoff=MAKE_CURRENT_BACKOFF,
                every=MAKE_CURRENT_EVERY,
                error_after=MAKE_CURRENT_ERROR_AFTER,
                error_every=MAKE_CURRENT_ERROR_EVERY,
                current=read_current,
            )
            if ready is not None:
                queue, routed = ready
                await wait_until_routed(
                    client, queue, deployment_name=deployment_name, build_id=build_id
                )
                routed.set()

        current = asyncio.create_task(make_current_then_routed())
        stopped = asyncio.create_task(stop.wait())
        # A container restarted in its pod keeps its identity: its last life's drain mark
        # must not make a stopping peer skip it (#4948). Only a worker that drains marks.
        clearing = asyncio.create_task(
            _until_written(
                lambda: clear_draining(
                    client,
                    deployment_name=deployment_name,
                    build_id=build_id,
                    identities=identities,
                ),
                "could not clear this worker's drain mark yet",
            )
            if drain_timeout is not None
            else asyncio.sleep(0)
        )
        try:
            done, _ = await asyncio.wait({current, stopped}, return_when=asyncio.FIRST_COMPLETED)
            if current in done:
                current.result()  # an error other than RPCError stops the worker, as before
                await stopped
        finally:
            current.cancel()
            stopped.cancel()
            clearing.cancel()
            await asyncio.wait({current, stopped, clearing})
        if drain_timeout is None:
            return

        # A workflow is PINNED to the build that started it: one waiting between two
        # activities is served by no other build, so keep polling until none is left,
        # unless this build is still current and another worker of it polls: a restart
        # of the same build (a manifest change, a node drain) leaves its runs to the next
        # pod of that build. Current alone is not enough: in a rollout the new pods run
        # the next build, not yet current, and serve none of these runs (#4869). Nor is a
        # poll enough: a draining worker keeps polling, so this one marks itself first,
        # and two pods of the build that stop together each skip the other (#4948).
        logger.info(
            "stopping: draining this build's workflows",
            extra={"build_id": build_id, "timeout_s": drain_timeout},
        )
        drain_began = datetime.now(UTC)
        # A peer's mark younger than this may be a drain still going, and an older one is
        # pruned: a pod of one build drains as long as this one.
        marked_within = drain_timeout + POLLER_SEEN_WITHIN + DRAIN_MARK_SLACK
        marking = asyncio.create_task(
            _until_written(mark, "could not mark this worker draining yet")
        )
        try:
            outcome = await _drain(
                still_current,
                is_drained,
                timeout=drain_timeout,
                poll=DRAIN_POLL,
                grace=min(DRAIN_CURRENT_GRACE, drain_timeout),
                stop_now=stop_now,
            )
        finally:
            marking.cancel()
            await asyncio.wait({marking})
        if outcome == "drained":
            logger.info("drained", extra={"build_id": build_id})
        elif outcome == "current":
            logger.warning(
                "stopping without draining: this build is still current and another"
                " worker of it polls, so its pinned workflows are left to that worker",
                extra={"build_id": build_id},
            )
        elif outcome == "stopped":
            logger.warning(
                "stopping now on a second signal; exiting with workflows still running"
                " on this build",
                extra={"build_id": build_id},
            )
        else:
            logger.warning(
                "drain timed out; exiting with workflows still running on this build",
                extra={"build_id": build_id, "timeout_s": drain_timeout},
            )


class _HealthServer(uvicorn.Server):
    def __init__(self, config: uvicorn.Config, sock: socket.socket | None = None) -> None:
        super().__init__(config)
        self._sock = sock

    async def serve(self, sockets: list[socket.socket] | None = None) -> None:
        await super().serve(sockets if sockets is not None or self._sock is None else [self._sock])

    @contextlib.contextmanager
    def capture_signals(self) -> Generator[None, None, None]:
        # `main` owns SIGTERM/SIGINT: they set `stop`, which stops this server too.
        yield


def _allocated_bytes(root: Path) -> int:
    """Bytes allocated to everything under ``root``, directories included and a file
    with several links once, as ``du`` (and so kubelet, measuring an emptyDir) counts
    them. A symlink to a directory counts its own blocks, not its target's, as ``du``
    does without ``-L``. An entry removed while it is walked is skipped."""
    seen: set[tuple[int, int]] = set()
    total = 0
    for directory, dirs, files in os.walk(root):
        # `os.walk` lists a symlinked directory in `dirs` but never walks it.
        links = (name for name in dirs if os.path.islink(os.path.join(directory, name)))
        names = (*files, *links)
        for path in (directory, *(os.path.join(directory, name) for name in names)):
            with contextlib.suppress(FileNotFoundError):
                stat = os.lstat(path)
                if stat.st_nlink > 1:
                    if (stat.st_dev, stat.st_ino) in seen:
                        continue
                    seen.add((stat.st_dev, stat.st_ino))
                total += stat.st_blocks * 512
    return total


#: Seconds one walk of the data directory answers the push for (#2020). The walk
#: covers libraries, fonts and the piece cache, so a short push interval would
#: otherwise walk all of it each time; the API keeps its store walk as long (`STORE_USAGE_MAX_AGE`).
#: The gauge feeds an eviction alert that fires over minutes, so a minute stale is fine.
DATA_USAGE_MAX_AGE = 60.0


@dataclass
class _DataUsage:
    """``_allocated_bytes(root)``, walked again only once ``max_age`` has passed."""

    root: Path
    max_age: float = DATA_USAGE_MAX_AGE
    clock: Callable[[], float] = time.monotonic
    _value: int | None = field(default=None, init=False)
    _read_at: float = field(default=0.0, init=False)

    async def read(self) -> int:
        now = self.clock()
        if self._value is None or now - self._read_at >= self.max_age:
            self._value = await asyncio.to_thread(_allocated_bytes, self.root)
            self._read_at = now
        return self._value


async def _refresh_store_metrics(metrics: Metrics, store: StoreBundle, data: _DataUsage) -> None:
    """The store gauges this process owns: its whole data directory, which is an
    emptyDir evicted past its sizeLimit (#1785), and its piece cache. Neither needs the
    database. The store's usage is the API's to export (one database, one set of
    numbers)."""
    metrics.render_data_bytes.set(await data.read())
    if isinstance(store.blobs, CachedBlobStore):
        cached = await asyncio.to_thread(store.blobs.cached_bytes)
        if cached is not None:
            metrics.worker_cache_bytes.set(cached)


def _health_app(
    settings: Settings,
    metrics: Metrics,
    store: StoreBundle | None,
    task_queue: str,
    service_name: str,
    ready: asyncio.Event | None = None,
) -> Starlette:
    """The worker's health server, which also pushes its metrics as ``service_name`` while it
    runs. ``store`` is the render worker's; the print worker holds none (#1060).

    ``/readyz`` (#4146) answers 503 until ``ready`` is set: for a rolling update's
    readiness probe, so the old pod is stopped only once the queue routes to this build.
    Without ``ready`` it answers as ``/healthz``. ``/healthz`` never waits on it: a
    liveness probe must not kill a worker whose Temporal is slow to take its build."""
    data = _DataUsage(settings.data_dir)

    def _body() -> dict[str, Any]:
        return {"ok": True, "build_id": settings.revision, "task_queue": task_queue}

    async def healthz(_: Request) -> JSONResponse:
        body = _body()
        if store is not None:
            # Answers from the settings last read, with the re-read in the background (#11981,
            # test_a_settings_read_that_hangs_does_not_hold_the_workers_healthz): the read asks
            # the API, which needs the database, and a probe that times out on it restarts a
            # working worker.
            body["store"] = (await store_health(store, wait=False)).model_dump()
        return JSONResponse(body)

    async def readyz(_: Request) -> JSONResponse:
        if ready is not None and not ready.is_set():
            return JSONResponse(
                {**_body(), "ok": False, "reason": "the queue does not route to this build yet"},
                status_code=503,
            )
        return JSONResponse(_body())

    async def refresh() -> None:
        if store is not None:
            try:
                await _refresh_store_metrics(metrics, store, data)
            except Exception:
                # Like the API's: keep the last values, and push the rest.
                logger.exception("could not read the store's gauges")

    @contextlib.asynccontextmanager
    async def lifespan(_: Starlette) -> AsyncIterator[None]:
        async with pushing(service_name, metrics.registry, refresh):
            yield

    return Starlette(
        routes=[
            Route("/healthz", healthz),
            Route("/readyz", readyz),
        ],
        lifespan=lifespan,
    )


#: Where a worker serves /healthz: a port to bind, or a socket already
#: bound (#3807: a test holds its port from picking it to serving, so nothing else on
#: the runner can take it in between).
HealthListen = int | socket.socket


async def _own_client(settings: Settings, client: Client | None, service_name: str) -> Client:
    """``client``, or one this worker connects for itself on the SDK metrics Runtime.
    A client it was handed keeps the Runtime its maker chose."""
    if client is not None:
        return client
    return await connect(
        settings.temporal_address,
        settings.temporal_namespace,
        runtime=worker_runtime(service_name),
    )


def _health_server(
    settings: Settings,
    metrics: Metrics,
    store: StoreBundle | None,
    listen: HealthListen,
    task_queue: str,
    service_name: str,
    ready: asyncio.Event | None = None,
) -> _HealthServer:
    app = _health_app(settings, metrics, store, task_queue, service_name, ready)
    if isinstance(listen, socket.socket):
        config = uvicorn.Config(app, log_config=None, access_log=False)
        return _HealthServer(config, listen)
    return _HealthServer(
        uvicorn.Config(app, host="0.0.0.0", port=listen, log_config=None, access_log=False)
    )


def _upload_grace(config: Config) -> float:
    """How long an upload a worker fetched stays unused before its sweep removes it.
    The API's grace (at least `MIN_ASSET_SWEEP_GRACE`, an hour), and never less than
    one activity's whole budget: an activity marks the uploads it needs used when it
    brings them in (`RemoteAssets.ensure`), then reads them within its openscad
    timeout and its transfers, so none is swept under a render in flight. A worker
    holds no references; what it needs again comes back from the store."""
    return max(config.asset_sweep_grace, config.activity_timeout + 3 * TRANSFER.total_seconds())


def _own_volume(paths: DataPaths) -> bool:
    """Whether the volume is the worker's own. The API's /data holds the templates in
    `models/`; a worker never writes there, so one still mounting the shared volume
    leaves its uploads and exports to the API's sweeps, which know the references."""
    return not (paths.models.is_dir() and any(paths.models.iterdir()))


def _housekeep(deps: WorkerDeps) -> None:
    """One pass of the worker's sweep (final review I2): its piece cache down to
    SCADBUDDY_WORKER_CACHE_MAX_BYTES, then, on its own volume, the revision exports
    it materialized (by last use, on `Config.sweep_grace`: the API's `SCADBUDDY_JOB_TTL`,
    or a day while it is 0) and the uploads it fetched (by last use, `_upload_grace`).
    Library checkouts stay: a checkout is a pinned library, and nothing prunes those.
    Each step is best effort; the next pass retries."""
    if isinstance(deps.blobs, CachedBlobStore):
        try:
            evicted = deps.blobs.evict()
            if evicted:
                logger.info("evicted cached pieces", extra={"count": len(evicted)})
        except Exception:
            logger.exception("could not evict the piece cache")
    if not _own_volume(deps.paths):
        return
    try:
        pruned = prune_revision_exports(deps.paths, deps.config.sweep_grace)
        if pruned:
            logger.info("pruned revision exports", extra={"count": len(pruned)})
    except Exception:
        logger.exception("could not prune revision exports")
    if deps.remote_assets is not None:
        try:
            # Its copies only: the rows are the API's (#591), and its sweep decides.
            pruned_uploads = deps.assets.prune_local(grace=_upload_grace(deps.config))
            if pruned_uploads:
                logger.info("pruned fetched uploads", extra={"count": len(pruned_uploads)})
        except Exception:
            logger.exception("could not prune fetched uploads")


#: How often a worker housekeeps when the upload sweep is off (seconds): the piece
#: cache must still be evicted.
WORKER_CACHE_EVICT_INTERVAL = 300.0


async def _housekeep_periodically(deps: WorkerDeps, interval: float) -> None:
    """`_housekeep` every ``interval`` (see `_start_housekeeping`)."""
    while True:
        await asyncio.sleep(interval)
        try:
            await asyncio.to_thread(_housekeep, deps)
        except Exception:
            logger.exception("the worker's sweep failed; the next one retries")


def _start_housekeeping(deps: WorkerDeps, sweep_interval: float) -> asyncio.Task[None] | None:
    """Housekeep the worker's piece cache on a timer: every SCADBUDDY_ASSET_SWEEP_INTERVAL
    when that is on, else every `WORKER_CACHE_EVICT_INTERVAL`. Turning the upload sweep
    off never stops eviction. A render worker's blobs are always a `CachedBlobStore` (it
    runs only on a remote store, #5298 plan D11); other blobs get None."""
    if not isinstance(deps.blobs, CachedBlobStore):
        return None
    interval = sweep_interval if sweep_interval > 0 else WORKER_CACHE_EVICT_INTERVAL
    logger.info("housekeeping the worker's cache and volume every %.0f s", interval)
    return asyncio.create_task(_housekeep_periodically(deps, interval))


#: The CRUD areas the render worker calls (`api/crud_areas.py` `CRUD_AREAS`).
RENDER_CRUD_AREAS = frozenset({"settings", "jobs", "refs", "blob-index", "assets", "libraries"})


def render_crud(settings: Settings, metrics: Metrics | None = None) -> CrudClient:
    """The render worker's client of the API's CRUD routes, with its service credential,
    which it exchanges for its proof (#5494). The exchange is its only source: it holds no
    database to read a view from (#5298), and no KEK."""
    if settings.api_internal_url is None:
        raise ApiUrlMissingError(
            "SCADBUDDY_API_INTERNAL_URL is required for the render worker: it reads the"
            " store settings through the API's CRUD routes (#5298), e.g."
            " http://scadbuddy:8082"
        )
    credential = ServiceAuth(exchange_source("render", settings))
    return CrudClient(
        settings.api_internal_url, "render", credential, metrics=metrics, read_budget=READ_BUDGET
    )


def render_uploads(settings: Settings, crud: CrudClient) -> ApiUploads | None:
    """The render worker's uploads through core's area blobs, with ``crud``'s credential
    (#8584), or None when `Settings.render_blob_uploads` is ``direct``: then every blob
    goes up with the store's keys, as before."""
    if settings.render_blob_uploads == "direct":
        logger.info("SCADBUDDY_RENDER_BLOB_UPLOADS is direct: blobs go up with the store's keys")
        return None
    spool = (settings.spool_dir or DataPaths(root=settings.data_dir).cache) / "blob-uploads"
    return ApiUploads(crud, spool)


#: The length of the random part of `upload_process_id`.
UPLOAD_RANDOM_LEN = 12
#: The longest host part of `upload_process_id`: what `api_uploads.PROCESS_ID` takes, less
#: the `-` and the random part.
UPLOAD_HOST_MAX = PROCESS_ID_MAX - 1 - UPLOAD_RANDOM_LEN


def upload_process_id() -> str:
    """This process's id for its uploads (#8741): its own activity queue's suffix and its own
    folder of the spool. Only this process holds the bytes it spooled, so no other worker
    may run their activities, and the replicas may share the spool's root. The host part
    keeps only what `api_uploads.PROCESS_ID` takes: other characters become `-`, it starts
    with a letter or digit and it is cut to fit, and an empty one leaves the random part
    alone."""
    random = uuid.uuid4().hex[:UPLOAD_RANDOM_LEN]
    host = re.sub(r"[^A-Za-z0-9.-]", "-", socket.gethostname())
    host = re.sub(r"\.{2,}", ".", host).lstrip(".-")[:UPLOAD_HOST_MAX]
    return f"{host}-{random}" if host else random


async def run_worker(
    settings: Settings,
    *,
    stop: asyncio.Event | None = None,
    stop_now: asyncio.Event | None = None,
    health_port: HealthListen | None = HEALTH_PORT,
    client: Client | None = None,
    crud: CrudClient | None = None,
) -> None:
    """``python -m scadbuddy.worker``: the render worker. No database and no KEK
    (#5298): its store settings, job rows, refs, geometry, blob index,
    uploads and library leases go through the API's CRUD routes, with a credential it
    exchanges its proof for, and it runs only on a remote store (plan D11). ``crud``, the
    client of those routes, defaults to `render_crud`'s; the worker closes it when it
    ends."""
    stop = stop or asyncio.Event()
    if settings.database_url:
        logger.warning(
            "ignoring SCADBUDDY_DATABASE_URL: the render worker holds no database (#5298)"
        )
    metrics = worker_metrics(settings, "render")
    crud = crud or render_crud(settings, metrics)
    try:
        # During a roll the API pod may be older than this worker: read the store
        # settings only once it serves every area the worker calls.
        if not await wait_for_areas(crud, "render", RENDER_CRUD_AREAS, stop):
            logger.info("stopped before the API served this worker's CRUD areas")
            return
        source = RemoteRenderSettingsSource(crud)
        reading = asyncio.create_task(source.current())
        stopping = asyncio.create_task(stop.wait())
        await asyncio.wait({reading, stopping}, return_when=asyncio.FIRST_COMPLETED)
        stopping.cancel()
        await asyncio.gather(stopping, return_exceptions=True)
        if not reading.done():
            reading.cancel()
            await asyncio.gather(reading, return_exceptions=True)
            logger.info("stopped before the API answered this worker's store settings")
            return
        current = reading.result()
        # Called from the activities' threads (`asyncio.to_thread`), so blocking; one
        # client for the seven, closed with ``jobs``.
        remote = crud.blocking()
        jobs = RemoteJobProjection(remote)
        try:
            blob_uploads = render_uploads(settings, crud)
            try:
                # Off the loop, as the API's boot seeds its libraries: the seed copies trees.
                deps, store = await asyncio.to_thread(
                    build_worker_deps,
                    settings,
                    source,
                    current,
                    jobs=jobs,
                    refs=RemoteBlobRefs(remote),
                    geometry=RemoteGeometryIndex(remote),
                    index=RemoteBlobIndex(remote),
                    assets=RemoteAssetRows(remote),
                    leases=RemoteCheckoutLeases(remote),
                    slots=RemoteInstallSlots(remote),
                    metrics=metrics,
                    blob_uploads=blob_uploads,
                )
            except BaseException:
                # No store took the client, so none closes it (`ApiUploadS3Backend.aclose`).
                if blob_uploads is not None:
                    await blob_uploads.aclose()
                raise
            await _serve_render(
                settings, deps, store, stop, stop_now, health_port, client, blob_uploads
            )
        finally:
            jobs.close()
    finally:
        await crud.aclose()


async def _serve_render(
    settings: Settings,
    deps: WorkerDeps,
    store: StoreBundle,
    stop: asyncio.Event,
    stop_now: asyncio.Event | None,
    health_port: HealthListen | None,
    client: Client | None,
    uploads: ApiUploads | None = None,
) -> None:
    assert deps.metrics is not None and deps.thumbnail_executor is not None
    evicting = _start_housekeeping(deps, deps.config.asset_sweep_interval)
    try:
        client = await _own_client(settings, client, SERVICE_NAMES["render"])
        async with contextlib.AsyncExitStack() as uploading:
            if uploads is not None:
                # Before the render worker polls and after it stops: its activities wait
                # on these runs (#8741).
                await uploading.enter_async_context(
                    await uploads.bind(
                        client,
                        workflow_queue=settings.temporal_task_queue_render,
                        process=upload_process_id(),
                    )
                )
            await _serve_polling(settings, deps, store, client, stop, stop_now, health_port)
    finally:
        if evicting is not None:
            evicting.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await evicting
        await store.aclose()
        deps.thumbnail_executor.shutdown(wait=False, cancel_futures=True)


async def _serve_polling(
    settings: Settings,
    deps: WorkerDeps,
    store: StoreBundle,
    client: Client,
    stop: asyncio.Event,
    stop_now: asyncio.Event | None,
    health_port: HealthListen | None,
) -> None:
    assert deps.metrics is not None
    routed = asyncio.Event()
    server = (
        _health_server(
            settings,
            deps.metrics,
            store,
            health_port,
            settings.temporal_task_queue_render,
            SERVICE_NAMES["render"],
            routed,
        )
        if health_port is not None
        else None
    )
    serving = asyncio.create_task(server.serve()) if server is not None else None
    try:
        async with LoopWatch(deps.metrics):
            await _poll(settings, deps, client, stop, drain=True, stop_now=stop_now, routed=routed)
    finally:
        if server is not None and serving is not None:
            server.should_exit = True
            await serving


async def run_inprocess_worker(
    settings: Settings, deps: WorkerDeps, client: Client, stop: asyncio.Event
) -> None:
    """SCADBUDDY_TEMPORAL_WORKER_INPROCESS: the same worker on the API's own deps. It
    does not drain on stop: as the only worker it stays current, so new runs would hold
    the API's shutdown to the drain's bound."""
    await _poll(settings, deps, client, stop, drain=False)


@dataclass
class PrintWorkerDeps:
    """What ``--queue bambuddy`` holds (#1060, spec 2026-10-01 §5.5): the API's internal
    URL, and no Postgres pool and no KEK. It mounts no data volume and runs no template code. Every
    store it reads or writes goes through the API's CRUD routes (#5298), and it does not
    LISTEN."""

    #: The settings, read through ``crud``.
    settings_store: RemoteSettingsStore
    #: The client of the API's CRUD routes.
    crud: CrudClient
    #: Its events, posted to the API (#5298): it does not LISTEN.
    events: RemoteEvents
    outputs: RemoteOutputs
    #: The rack hotends' usage, through the API's CRUD routes (#5298 Task 30): no pool.
    rack: RemoteRackUsage
    metrics: Metrics
    print_runs: RemotePrintRunStore
    operations: RemoteOperationStore
    activities: list[Callable[..., Any]]
    follow_print: Callable[..., Any]
    #: Native library files, read through the API's internal routes (#3827).
    library: LibraryReads | None = None
    #: The printer registry (#3823): each LAN printer's watch, on the follow queue. The
    #: registry, the reports and the access codes come from the API's CRUD routes (#5298
    #: Task 29); the API also opens a virtual printer's sealed code (Task 33). No KEK.
    printers: PrinterStore | None = None
    reports: PrinterReportStore | None = None
    printer_watch: Callable[..., Any] | None = None

    async def aclose(self) -> None:
        await self.outputs.aclose()
        if isinstance(self.library, RemoteLibrary):
            await self.library.aclose()
        await self.events.aclose()
        await asyncio.to_thread(self.settings_store.close)
        await self.crud.aclose()


class ApiUrlMissingError(ValueError):
    pass


async def _given(library: RemoteLibrary) -> RemoteLibrary | None:
    return library


def build_print_deps(settings: Settings, crud: CrudClient | None = None) -> PrintWorkerDeps:
    """The print worker's stores, over the API's internal routes, with no Postgres pool
    (#5298). The Bambuddy settings, key included, are read through the API's CRUD route on
    every use, and the runs, outcomes, operations, events, uploads, slices, background
    slices, project records, print links, sends, outputs' last prints, printer rows, LAN
    reports, access codes, the rack hotends' usage, the SB spools in a native run's
    trays and what its LAN starts use of them, the kept presets, a native slice's start
    and a LAN print's read URL of its sliced file go through its CRUD routes. So do
    whether the API can open access codes and a virtual printer's sealed code, which the
    API opens (#5298 Task 33): the worker holds no KEK
    and reads no key file. ``crud``, the client of those routes, defaults to one with
    the worker's credential, exchanged for its proof (`SCADBUDDY_SERVICE_TOKEN_FILE` or
    `SCADBUDDY_SERVICE_BOOTSTRAP_FILE`) alone (`exchange_source`, no view fallback).
    Without a proof the worker refuses to start; `SCADBUDDY_DATABASE_URL` is ignored
    (`run_print_worker` warns)."""
    if settings.api_internal_url is None:
        raise ApiUrlMissingError(
            "SCADBUDDY_API_INTERNAL_URL is required for --queue bambuddy: the print worker"
            " reads outputs through the API's cluster-internal Service, e.g."
            " http://scadbuddy:8080"
        )
    # #4975 phase 4: the print worker's service credential on the internal routes,
    # exchanged for its proof only (#5494): no view, no KEK to unseal one (#5298 Task 33).
    # Every store below goes through the API's CRUD routes, so it holds no pool (#5298).
    credential = ServiceAuth(exchange_source("print", settings))
    metrics = worker_metrics(settings, "print")
    crud = crud or CrudClient(
        settings.api_internal_url, "print", credential, metrics=metrics, read_budget=READ_BUDGET
    )
    # Called from threads (`asyncio.to_thread`), so blocking. The settings store closes it.
    blocking = crud.blocking()
    settings_store = RemoteSettingsStore(blocking)
    # Its print links and sends (Q20) and its outputs' last prints (Q21) through the API
    # (#5298 Task 28): neither store has a pool.
    links = RemotePrintLinks(crud)
    prints = RemoteOutputPrints(blocking)
    # #5298: no LISTEN and no event log of its own. Its events go to the API (Q5), and
    # its runs, outcomes and operations are written there with theirs (D7).
    events = RemoteEvents(crud, metrics=metrics)
    # Its uploads, slices, slice starts, background slices and project records through
    # the API (#5298 Tasks 25, 26), and its copy lock is the API's copy lease (Task 27):
    # the store has no pool.
    uploads = RemoteUploadStore(crud)

    @contextlib.asynccontextmanager
    async def bambuddy_client() -> AsyncIterator[BambuddyClient]:
        # The settings read off the loop: a read is an HTTP call that may retry.
        async with client_for(await asyncio.to_thread(settings_store.load)) as client:
            yield client

    outputs = RemoteOutputs(
        settings.api_internal_url,
        client=httpx.AsyncClient(
            base_url=settings.api_internal_url.rstrip("/"),
            timeout=REMOTE_TIMEOUT,
            auth=credential,
        ),
    )
    # Asked of the API whichever library serves: on ``bambuddy`` it answers every native
    # id with the 404 of a file not found. A native run's copy is written through it too
    # (#3818 tier A Task 4).
    library = RemoteLibrary(
        settings.api_internal_url, httpx.AsyncClient(timeout=REMOTE_TIMEOUT, auth=credential)
    )
    # Its rack hotends' usage through the API (#5298 Task 30): no pool of its own.
    rack = RemoteRackUsage(crud)
    observer = ProgressObserver(events)

    # The runs and the operations through the API (#5298), which writes their events and
    # activity rows, and counts each operation it ends (#2295).
    print_runs = RemotePrintRunStore(crud)
    operations = RemoteOperationStore(crud, "print")
    # The registry and the LAN reports through the API (#5298 Task 29): a run's first
    # check makes or merges a row there (#4625), whose merge writes tables this worker's
    # role is never granted. The worker holds no KEK (Task 33): a printer's access code
    # and a virtual printer's sealed one are the API's to open, and the LAN path's gate
    # asks the API whether it can.
    printers = RemotePrinterStore(blocking)
    reports = RemoteReports(blocking)
    # A LAN print's progress is its printer's report (plan 2026-10-16 Task 9). The
    # worker hears no ``print.run`` (#5298), so it keeps no run (`RecentRuns`): each read
    # asks the API for the subject's newest run, and a queued run's place (#8908).
    lan = LanProgress(
        print_runs.latest_for_output, printers, reports, places=print_runs.queue_place
    )

    async def read_progress(meta: OutputMeta) -> PrintProgress | None:
        # As the API's: the follow links archives too (#306), which the rack's settle
        # hook needs (#836). A LAN print's follow builds no client (plan 2026-10-18 D3).
        async def bambuddy() -> PrintProgress | None:
            async with bambuddy_client() as client:
                return await progress_for(client, meta, uploads=uploads, links=links)

        return await lan_first(lan, meta.id, bambuddy)

    async def read_library(subject: PrintSubject) -> PrintProgress | None:
        async def bambuddy() -> PrintProgress | None:
            async with bambuddy_client() as client:
                return await library_progress(client, subject, links, uploads=uploads)

        return await lan_first(lan, subject.run_subject, bambuddy)

    # A native run's SB spools and what its LAN starts use of them, through the API
    # (#6262 Task 6, #5295): no pool, and no cache of the spools to keep.
    sb_spools = RemoteFilamentTrays(crud)
    unknown_trays = RemoteUnknownTrays(crud)
    print_uses = RemotePrintUses(crud)
    outcomes = RemoteOutcomes(crud)
    follower = Follower(
        outputs=outputs,
        observer=observer,
        read=read_progress,
        read_library=read_library,
        events=events,
        on_settled=[settle_hook(rack, links, settings_store.load)],
        # A LAN print's last print and rack picks follow its reads (#4644, #4543).
        on_read=[
            lan_last_print(prints),
            lan_settle_hook(rack),
            print_use_hook(print_uses),
        ],
        newest_failed=newest_failed_from(print_runs, settings_store.load),
        record_outcome=outcomes.record,
        # Each older run of a subject is settled on its own (#5613).
        older_runs=outcomes,
        read_run=run_reader(lan, bambuddy_client, links, uploads=uploads),
    )
    # The image's profiles, read once for the dialog's starts and the runs' reuse keys,
    # with ScadBuddy's own filament and process presets (#7176, #9991); no Bambuddy local
    # preset (#7244).
    native = native_slice_starter(
        settings,
        Profiles.installed(settings.slicer_profiles_dir, own=RemoteFilamentPresets(crud)),
    )
    kinds = bambuddy_kinds_over(
        settings_store=settings_store,
        outputs=outputs,
        uploads=uploads,
        links=links,
        archive_cache=ArchiveCache(),
        library=partial(_given, library),
        # A native slice's start runs whole on the API, under its lock (#5298 Task 31).
        native_slices=RemoteNativeSlices(crud),
        native=native,
        # A native printer's background slice is decided on its registry row, as the
        # run is (plan 2026-10-18 D2).
        printers=printers,
        reports=reports,
        sb_spools=sb_spools,
    )
    printing = PrintActivities(
        PrintDeps(
            settings_store=settings_store,
            outputs=outputs,
            prints=prints,
            uploads=uploads,
            store=print_runs,
            observer=observer,
            rack=rack,
            links=links,
            library=library,
            native=native,
            printers=printers,
            reports=reports,
            sb_spools=sb_spools,
            unknown_trays=unknown_trays,
        )
    )
    # A LAN print's sliced blob, through the API's internal route (plan 2026-10-16 Task 9)
    # by a URL the API mints for a native slice's key (#5298 Task 32): no key here.
    blobs = RemoteBlobs(crud)
    lan_printing = LanActivities(
        LanDeps(
            printers=printers,
            settings_store=settings_store,
            library=library,
            blobs=blobs,
            rack=rack,
            # A run's next plate copy waits on the printer's report (#4541).
            reports=reports,
            uses=print_uses,
            # A run queued on a busy printer says its place (#6871).
            runs=print_runs,
            unknown_trays=unknown_trays,
            # A plan's SB spools mapped to the trays that hold them at the start (#8683).
            sb_spools=sb_spools,
        )
    )
    return PrintWorkerDeps(
        settings_store=settings_store,
        crud=crud,
        events=events,
        outputs=outputs,
        rack=rack,
        metrics=metrics,
        print_runs=print_runs,
        operations=operations,
        activities=[
            *printing.all(),
            *lan_printing.all(),
            # The route prunes past the API's own retention (#5298).
            *operation_activities(operations, None, {kind.name: kind for kind in kinds}),
            # A LAN-only printer's job (#4699 phase 4): read over the printer's FTPS here,
            # kept in the library and recorded through the API, never this worker's SQL.
            LanImportActivities(
                printers, settings_store.load, partial(_given, library), RemoteLanImports(crud)
            ).lan_auto_import,
            # The ScadBuddy-to-Bambuddy filament sync's pass (#6265): SB's side through
            # the API's ``filament-sync`` routes, never this worker's SQL.
            FilamentSyncActivities(
                RemoteFilamentSync(crud), settings_loader(settings_store.load)
            ).sync_pass,
            # The Bambuddy pull's reads (#6772): Bambuddy read here, SB's side through the
            # API's ``filament-pull`` routes, so the API reads no Bambuddy for the pull.
            FilamentPullActivities(
                RemoteBbPull(crud), settings_loader(settings_store.load)
            ).pull_read,
            # The sensors' alert notifications (#6646): claimed and ended through the
            # API's ``sensor-notify`` routes, sent to Bambuddy from here.
            SensorNotifyActivities(
                RemoteSensorNotifications(crud), settings_loader(settings_store.load)
            ).deliver,
        ],
        follow_print=FollowActivities(follower, running=metrics.print_follows_running).follow_print,
        library=library,
        printers=printers,
        reports=reports,
        printer_watch=WatchActivities(
            printers,
            reports,
            events,
            rack=rack,
            settle_failed=metrics.rack_watch_settle_failed,
            # A LAN job start starts a print watcher pass on the API's library queue
            # (#4699): a Temporal start, never this worker's SQL (#5295).
            nudge=Nudger(
                settings_store.load,
                printers.get,
                settings.temporal_task_queue_library,
                settings.temporal_task_queue_bambuddy,
            ).nudge,
            write_failed=metrics.printer_watch_write_failed,
        ).printer_watch,
    )


#: The CRUD areas the print worker calls (`api/crud_areas.py` `CRUD_AREAS`).
PRINT_CRUD_AREAS = frozenset(
    {
        "settings",
        "runs",
        "operations",
        "events",
        "printer-ensure",
        "reprints",
        "uploads",
        "previews",
        "copy-leases",
        "links",
        "lan-imports",
        "printers",
        "rack",
        "spools",
        "transfer-urls",
        "access-codes",
        "filament",
        "filament-sync",
        "filament-pull",
        "sensor-notify",
        "own-presets",
        "unknown-trays",
        "mesh-repairs",
    }
)


async def run_print_worker(
    settings: Settings,
    *,
    stop: asyncio.Event | None = None,
    stop_now: asyncio.Event | None = None,
    health_port: HealthListen | None = HEALTH_PORT,
    client: Client | None = None,
    crud: CrudClient | None = None,
) -> None:
    """``python -m scadbuddy.worker --queue bambuddy``: the ``scadbuddy-print`` worker
    (#1060), versioned like the render worker but not drained: its workflows are
    AUTO_UPGRADE (`print_deployment`, #2066), so the next build takes them over.
    ``crud``, the client of the API's CRUD routes, defaults to `build_print_deps`'s; the
    worker closes it when it ends."""
    stop = stop or asyncio.Event()
    if settings.database_url:
        logger.warning(
            "ignoring SCADBUDDY_DATABASE_URL: the print worker holds no database (#5298)"
        )
    deps = await asyncio.to_thread(build_print_deps, settings, crud)
    warming: asyncio.Task[None] | None = None
    repairs_replaced: RepairerSource | None = None
    repairs_set = False
    layouts_replaced: Layouts | None = None
    child_layouts: ChildLayouts | None = None
    layouts_set = False
    try:
        # During a roll the API pod may be older than this worker: read the settings and
        # poll Temporal only once it serves every area the worker calls.
        if not await wait_for_areas(deps.crud, "print", PRINT_CRUD_AREAS, stop):
            logger.info("stopped before the API served this worker's CRUD areas")
            return
        # The image's preset catalogue, built behind the start for the first native
        # plan_run (#3818 tier A); nothing waits on it.
        warming = warm_catalogue(
            await asyncio.to_thread(Profiles.installed, settings.slicer_profiles_dir),
            slices_native(deps.settings_store),
        )
        await deps.events.start()
        # This process runs no mesh repair of its own (#10190): the API's route does.
        # It keeps no repaired file either (#10237): the blob store holds it.
        mesh_repairs = RemoteMeshRepairs(deps.crud)
        repairs_replaced = use_repairer(lambda: mesh_repairs.repaired, keep=False)
        repairs_set = True
        # Each layout runs in a child process, one at a time (#10237), and is kept in
        # the blob store, through the API, for the other print workers (#10278).
        child_layouts = ChildLayouts(shared=ApiLayouts(deps.crud))
        layouts_replaced = use_layouts(child_layouts)
        layouts_set = True
        client = await _own_client(settings, client, SERVICE_NAMES["bambuddy"])
        queue = settings.temporal_task_queue_bambuddy
        build_id = settings.revision
        workers = [
            bambuddy_worker(client, queue, deps.activities, build_id=build_id),
            follow_worker(
                client,
                queue,
                deps.follow_print,
                printer_watch=deps.printer_watch,
                build_id=build_id,
            ),
        ]
        routed = asyncio.Event()
        server = (
            _health_server(
                settings,
                deps.metrics,
                None,
                health_port,
                queue,
                SERVICE_NAMES["bambuddy"],
                routed,
            )
            if health_port is not None
            else None
        )
        serving = asyncio.create_task(server.serve()) if server is not None else None
        try:
            async with LoopWatch(deps.metrics):
                await _serve_versioned(
                    client,
                    workers,
                    stop,
                    build_id=build_id,
                    deployment_name=PRINT_DEPLOYMENT_NAME,
                    task_queue=queue,
                    drain_timeout=None,
                    stop_now=stop_now,
                    ready=(queue, routed),
                )
        finally:
            if server is not None and serving is not None:
                server.should_exit = True
                await serving
    finally:
        if layouts_set:
            use_layouts(layouts_replaced)
        if child_layouts is not None:
            # Before the client they use is closed.
            await child_layouts.aclose()
        if repairs_set:
            use_repairer(repairs_replaced)
        if warming is not None:
            warming.cancel()
            await asyncio.gather(warming, return_exceptions=True)
        await deps.aclose()


class ProjectsKeyMissingError(ValueError):
    pass


#: The CRUD areas the projects worker calls (`api/crud_areas.py` `CRUD_AREAS`).
PROJECTS_CRUD_AREAS = frozenset({"flows", "operations", "payload-keys", "tasks"})


async def run_projects_worker(
    settings: Settings,
    *,
    stop: asyncio.Event | None = None,
    health_port: HealthListen | None = HEALTH_PORT,
) -> None:
    """``python -m scadbuddy.worker --queue projects``: flow runs (#1057, spec 2026-10-01
    §4.3). No database (#5298): its flow runs, operations, tasks and payload keys go through
    the API's CRUD routes, with a credential it exchanges its proof for, and the KEK
    opens the payload keys: a flow's payloads are sealed per run, and it never runs
    unsealed. Versioned (#4146): the Worker Deployment ``scadbuddy-projects`` at
    ``SCADBUDDY_REVISION``, its build made current once at start and `/readyz` ready once
    the queue routes to it, as the print worker. Every workflow on it is AUTO_UPGRADE
    (`client.projects_deployment`), never pinned (plan 2026-10-09 Ruling 13), so it stops
    without a drain; a run in flight moves to the current build at its next task."""
    stop = stop or asyncio.Event()
    if settings.database_url:
        logger.warning(
            "ignoring SCADBUDDY_DATABASE_URL: the projects worker holds no database (#5298)"
        )
    kek = settings_kek(settings.secret_key_file)
    if kek is None:
        raise ProjectsKeyMissingError(
            "SCADBUDDY_SECRET_KEY_FILE is required for --queue projects: a flow's payloads"
            " are sealed under keys the KEK protects (spec 2026-10-01 §6.5)"
        )
    if settings.api_internal_url is None:
        raise ApiUrlMissingError(
            "SCADBUDDY_API_INTERNAL_URL is required for --queue projects: a flow's render,"
            " print and arrange call the API's cluster-internal Service, e.g."
            " http://scadbuddy:8080"
        )
    # #4975 phase 4, #5494: the service credential on the API's routes, exchanged for
    # its proof, with no view to fall back to; no proof refuses the start.
    credential = ServiceAuth(exchange_source("projects", settings))
    metrics = worker_metrics(settings, "projects")
    # #5298: no event bus. The API makes every write that announces, and the event
    # commits there.
    crud: CrudClient | None = None
    routes: FlowRoutes | None = None
    try:
        runtime = worker_runtime(SERVICE_NAMES["projects"])
        # #5298: flow runs, decisions, grants, operations, tasks and payload keys through the
        # API's CRUD routes. A key comes sealed and is opened here with the KEK (plan D10).
        crud = CrudClient(
            settings.api_internal_url,
            "projects",
            credential,
            metrics=metrics,
            read_budget=READ_BUDGET,
        )
        keys = RemotePayloadKeys(crud, kek)
        client = await connect_flows(
            settings.temporal_address, settings.temporal_namespace, keys, runtime=runtime
        )
        store = RemoteFlowStore(crud)
        tasks = RemoteTasks(crud)
        queue = settings.temporal_task_queue_projects
        kinds = {
            kind.name: kind
            for kind in flow_kinds(
                store,
                keys,
                approval_key(settings),
                api=lambda: api_client(settings.api_internal_url, credential),
                tasks=tasks,
            )
        }
        # The API ends its kinds' records and counts them (#2295, #5298); the dashboards
        # pick these kinds by name (`backend/tests/test_dashboard_operation_kinds.py`).
        decisions = operation_activities(RemoteOperationStore(crud, "projects"), None, kinds)
        api = api_client(settings.api_internal_url, credential)
        routes = FlowRoutes(api)
        grants = FlowGrants(store, api, approval_key(settings))
        build_id = settings.revision
        worker = projects_worker(
            client,
            queue,
            [
                *FlowActivities(store).all(),
                *FlowTaskActivities(tasks).all(),
                *routes.all(),
                *grants.all(),
                *decisions,
            ],
            deployment_config=projects_deployment(build_id),
        )
        routed = asyncio.Event()
        server = (
            _health_server(
                settings,
                metrics,
                None,
                health_port,
                queue,
                SERVICE_NAMES["projects"],
                routed,
            )
            if health_port is not None
            else None
        )
        serving = asyncio.create_task(server.serve()) if server is not None else None
        try:
            # During a roll the API pod may be older than this worker: poll Temporal only
            # once it serves every area the worker calls.
            if await wait_for_areas(crud, "projects", PROJECTS_CRUD_AREAS, stop):
                await asyncio.to_thread(warm_sandbox)
                async with LoopWatch(metrics):
                    await _serve_versioned(
                        client,
                        [worker],
                        stop,
                        build_id=build_id,
                        deployment_name=PROJECTS_DEPLOYMENT_NAME,
                        task_queue=queue,
                        drain_timeout=None,
                        ready=(queue, routed),
                    )
        finally:
            if server is not None and serving is not None:
                server.should_exit = True
                await serving
    finally:
        if routes is not None:
            await routes.aclose()
        if crud is not None:
            await crud.aclose()


Queue = Literal["render", "bambuddy", "projects"]

#: Each worker's ``service.name`` (#2292): the Deployment it runs as, so the render and
#: print workers are told apart in Tempo rather than all reporting as one service.
SERVICE_NAMES: dict[Queue, str] = {
    "render": "scadbuddy-render",
    "bambuddy": "scadbuddy-print",
    "projects": "scadbuddy-projects",
}


def _on_signal(stop: asyncio.Event, stop_now: asyncio.Event) -> Callable[[], None]:
    """The first SIGTERM/SIGINT stops and drains; a second cuts the drain short (#605)."""

    def handle() -> None:
        if stop.is_set():
            stop_now.set()
        else:
            stop.set()

    return handle


async def _main(settings: Settings, queue: Queue = "render") -> None:
    stop, stop_now = asyncio.Event(), asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, _on_signal(stop, stop_now))
    if queue == "bambuddy":
        await run_print_worker(settings, stop=stop, stop_now=stop_now)
    elif queue == "projects":
        await run_projects_worker(settings, stop=stop)
    else:
        await run_worker(settings, stop=stop, stop_now=stop_now)


def parse_queue(argv: Sequence[str] | None = None) -> Queue:
    parser = argparse.ArgumentParser(prog="python -m scadbuddy.worker")
    parser.add_argument(
        "--queue",
        choices=("render", "bambuddy", "projects"),
        default="render",
        help="render: the render worker (scadbuddy-render); bambuddy: the print worker"
        " (scadbuddy-print, #1060); projects: flow runs (scadbuddy-projects, #1057)",
    )
    queue: Queue = parser.parse_args(argv).queue
    return queue


def main() -> None:
    queue = parse_queue()
    settings = NoDatabaseSettings()
    configure_logging(settings.log_level)
    # parse_queue returns a Queue, and SERVICE_NAMES must name every one (#2894).
    if queue not in SERVICE_NAMES:
        # Not an assert, which python -O strips (#3020 review).
        raise SystemExit(f"queue {queue!r} has no service name")
    configure_tracing(SERVICE_NAMES[queue], version=settings.version, revision=settings.revision)
    # `kill -USR1 1` in the pod writes every thread's stack to stderr (#3788): the
    # loop watch logs a stall by itself, this is for a hang it does not see.
    faulthandler.register(signal.SIGUSR1, all_threads=True)
    try:
        asyncio.run(_main(settings, queue))
    except LocalStoreRefusedError as error:
        _write_termination_message(str(error))
        raise


#: Kubernetes shows this file's text as the container's last termination message
#: (`kubectl describe pod`), so a render Deployment left up on `local` says why it
#: crash-loops (plan D11). Absent outside a pod.
TERMINATION_LOG = Path("/dev/termination-log")


def _write_termination_message(message: str) -> None:
    with contextlib.suppress(OSError):
        TERMINATION_LOG.write_text(message)


if __name__ == "__main__":
    main()
