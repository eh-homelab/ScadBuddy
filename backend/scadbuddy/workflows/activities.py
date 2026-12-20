"""The render activities: today's `render_job` stages, each one an activity that
reads and writes the piece's directory in the blob store (spec §3.4)."""

from __future__ import annotations

import asyncio
import functools
import hashlib
import json
import logging
import os
import sys
import uuid
import xml.etree.ElementTree as ET
import zipfile
from collections.abc import Awaitable, Callable, Coroutine, Mapping, Sequence
from concurrent.futures import Executor
from contextlib import AbstractContextManager
from dataclasses import dataclass, replace
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING, Any, Concatenate

import psycopg
from opentelemetry.trace import Status, StatusCode
from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.core.config import Config
from scadbuddy.core.metrics import Metrics, RenderOutcome, RenderStage
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.tracing import AttributeValue, annotate, span
from scadbuddy.library.assets import (
    AssetUnavailableError,
    UsesAssets,
    asset_ids_in,
    source_asset_ids,
)
from scadbuddy.library.history import ModelHistory
from scadbuddy.library.libraries import CheckoutFetcher, CheckoutGate
from scadbuddy.render.bambu3mf import ArchiveTooLargeError, TooManyTrianglesError
from scadbuddy.render.geometry_cache import (
    mesh_geometry,
    recolour_piece,
    reusable,
)
from scadbuddy.render.job_models import Job, JobNotFoundError, QueueFullError, now
from scadbuddy.render.jobs import (
    LAYOUT_NAME,
    MODEL_NAME,
    PREVIEW_NAME,
    RAW_RENDER_NAME,
    Prepared,
    _thread_to_end,
    finish_piece_stage,
    library_lease,
    prepare_source,
    render_main,
    render_solids_stage,
    source_directory,
    timed_stage,
)
from scadbuddy.render.objects3mf import UnreadableObjectsError
from scadbuddy.render.paint import PaintCodeError
from scadbuddy.render.previews import PreviewFailedError, render_preview
from scadbuddy.render.projection import (
    PROJECT_POOL_TIMEOUT,
    JobProjection,
)
from scadbuddy.render.runner import OpenSCADError, ProcessOutput, cached_schema, params_problem
from scadbuddy.render.split import MODEL_ENTRY, MaterialSplitError
from scadbuddy.store import BlobStore, PieceStateLostError
from scadbuddy.store.assets import RemoteAssets
from scadbuddy.store.content import BlobScope, template_title
from scadbuddy.store.fonts import FontMirror, model_dir, wanted_families
from scadbuddy.store.geometry import GeometryIndex
from scadbuddy.store.refs import HoldsBlobs
from scadbuddy.store.snapshots import SnapshotStore, SnapshotUnavailableError
from scadbuddy.workflows.mesh_repair import RepairedFiles
from scadbuddy.workflows.models import (
    ACCEPT_ACTIVITY,
    ACCEPT_ATTEMPTS,
    ACCEPT_TRANSIENT,
    CLAIMS_ACTIVITY,
    QUEUE_FULL,
    AcceptRender,
    Failure,
    PieceRequest,
    PieceResult,
    PrepareResult,
    Projection,
    RenderMainResult,
)

if TYPE_CHECKING:
    from scadbuddy.crud.render import RemoteGeometryIndex, RemoteJobProjection

logger = logging.getLogger(__name__)

#: The finished piece, written last: a blob that has it is never rendered again.
PIECE_NAME = "piece.json"


@dataclass
class WorkerDeps:
    config: Config
    paths: DataPaths
    assets: UsesAssets
    blobs: BlobStore
    #: The render worker's ``refs``, ``projection`` and ``geometry`` are the API's CRUD
    #: routes (#5298); the in-process worker's, SQL.
    refs: HoldsBlobs
    projection: JobProjection | RemoteJobProjection
    history: ModelHistory | None = None
    checkouts: CheckoutGate | None = None
    fetcher: CheckoutFetcher | None = None
    thumbnail_executor: Executor | None = None
    metrics: Metrics | None = None
    snapshots: SnapshotStore | None = None
    fonts_mirror: FontMirror | None = None
    remote_assets: RemoteAssets | None = None
    #: Where a piece's geometry is found for a later piece in other colours; None turns
    #: that reuse off.
    geometry: GeometryIndex | RemoteGeometryIndex | None = None
    #: `SCADBUDDY_REVISION` and `openscad --version` of this worker, for the record (§8.4).
    revision: str = ""
    openscad_version: str = ""
    #: The interpreter template activities run under: this worker's own (§5.2).
    template_python: str = sys.executable
    #: `solid_concurrency` as it is now (the store settings, re-read on their source's
    #: TTL), asked by every solids stage; None keeps `config`'s, read at start.
    stored_solid_concurrency: Callable[[], Awaitable[int]] | None = None
    #: Where this worker's mesh repairs keep a repaired file (`workflows/mesh_repair.py`);
    #: None on a worker with no way to keep one, whose repairs fail at once.
    repaired: RepairedFiles | None = None


def _retried(error: Exception) -> bool:
    """Whether Temporal runs another attempt of the current activity after ``error``.
    Never for what the activities make non-retryable once the stage has raised it: an
    `OpenSCADError` (`_failure`) and an `AssetUnavailableError` (`_unavailable`, which
    retries only a copy the sweep removed, and is counted final here)."""
    if isinstance(error, (OpenSCADError, AssetUnavailableError)):
        return False
    if isinstance(error, ApplicationError) and error.non_retryable:
        return False
    info = activity.info()
    policy = info.retry_policy
    if policy is None or (policy.maximum_attempts and info.attempt >= policy.maximum_attempts):
        return False
    kind = error.type if isinstance(error, ApplicationError) else type(error).__name__
    return kind not in (policy.non_retryable_error_types or ())


def _stage(metrics: Metrics | None) -> Callable[[RenderStage], AbstractContextManager[None]]:
    """The current activity's stages: traced with its attempt, and a failed attempt
    that is retried is no failed span (#1183). Called outside an activity (a test, or
    a caller that runs the stage directly) there is no attempt, and nothing retries."""
    if not activity.in_activity():
        return timed_stage(metrics)
    return timed_stage(metrics, attempt=activity.info().attempt, retried=_retried)


#: What a piece's stages raise on a bad render that no retry changes: a raw 3MF that
#: does not split or parse, a mesh past the 3MF's limits (#604). Retrying one only
#: triples the time to the failure. A truncated cache copy cannot raise these here:
#: `_checkout` runs before the stage's ``try`` (its own errors stay retryable), and it
#: unpacks a blob into a staging directory swapped in whole (`store.archive.unpack_dir`),
#: so a stage never reads a half-written file.
DETERMINISTIC = (
    MaterialSplitError,
    PaintCodeError,
    UnreadableObjectsError,
    ArchiveTooLargeError,
    TooManyTrianglesError,
    zipfile.BadZipFile,
    ET.ParseError,
)


class IncompleteRenderError(Exception):
    """The main render left a raw 3MF that is not a whole zip (a full disk, say). Not in
    `DETERMINISTIC`, so the attempt is retried: a later stage's `zipfile.BadZipFile` on
    a published 3MF is then a bad render, not a short write (#2997 review)."""


def require_whole_3mf(path: Path) -> None:
    """Raise `IncompleteRenderError` unless ``path`` opens as a zip (its central
    directory, at the end, is what a short write loses) and its model reads back
    intact. Only the model is read: it is what `render_solids` parses, and checking
    every member of a large render would decompress all of it for nothing."""
    try:
        with zipfile.ZipFile(path) as archive, archive.open(MODEL_ENTRY) as model:
            # Read to the end: the CRC is checked there, and a mismatch raises.
            while model.read(1 << 20):
                pass
    except KeyError:
        raise IncompleteRenderError(f"{path.name} is not a whole 3MF: no {MODEL_ENTRY}") from None
    except (OSError, zipfile.BadZipFile, EOFError) as error:
        raise IncompleteRenderError(f"{path.name} is not a whole 3MF: {error}") from None


def _deterministic(error: Exception) -> ApplicationError:
    """Non-retryable, named by its own type: the workflow's failure says which stage
    raised what (`pipelines._failure_of`)."""
    return ApplicationError(str(error), type=type(error).__name__, non_retryable=True)


def _failure(error: OpenSCADError) -> ApplicationError:
    """Non-retryable: OpenSCAD said no, and it will say no again."""
    return ApplicationError(
        str(error),
        Failure(
            error=str(error),
            log_tail=list(error.log_tail),
            diagnostics=list(error.diagnostics),
            diagnostics_dropped=error.diagnostics_dropped,
            warnings=list(error.warnings),
        ),
        type="OpenSCADError",
        non_retryable=True,
    )


async def _ensure_assets(
    d: WorkerDeps, params: Mapping[str, object], source: Path
) -> set[str] | None:
    """Bring the render's uploads in from the store; the ids it could not provide, or
    None without a store (one volume: nothing to bring in). A render that then finds
    one of those missing names it as not in the store. The uploads are those the
    params name and those the template's `.scad` files under ``source`` name, since a
    `file` parameter's default can be an upload's id."""
    if d.remote_assets is None:
        return None
    wanted = asset_ids_in(params) | await asyncio.to_thread(source_asset_ids, source)
    absent = await _heartbeating(asyncio.create_task(d.remote_assets.ensure(d.assets, wanted)))
    return set(absent)


def _unavailable(error: AssetUnavailableError, missing: set[str] | None) -> ApplicationError:
    """Non-retryable: the same parameters name the same missing file on every attempt.
    The one exception is a copy `ensure` provided that went before the render read it
    (the worker's upload sweep): the next attempt brings it in again."""
    if missing is not None and error.asset_id not in missing:
        return ApplicationError(
            f"parameter {error.parameter!r} names uploaded file {error.asset_id}, whose copy"
            " on this worker went before the render read it",
            type="AssetUnavailable",
        )
    message = str(error)
    if missing is not None:
        message = (
            f"parameter {error.parameter!r} names uploaded file {error.asset_id}, which is"
            " not in the blob store"
        )
    return ApplicationError(message, type="AssetUnavailable", non_retryable=True)


async def _heartbeating[T](work: asyncio.Task[T], every: float = 5.0) -> T:
    """Heartbeat while a long openscad run is on. When Temporal cancels the activity,
    cancel `work` and await it so the runner kills the openscad process group before
    the activity returns. Called outside an activity (a test, or a caller that runs the
    stage directly), as `_stage` allows, there is nothing to beat to."""
    # A local activity has no heartbeat of its own: the workflow task it runs in is
    # kept alive by the SDK, and its bound is its start-to-close.
    beating = activity.in_activity() and not activity.info().is_local
    try:
        while True:
            done, _ = await asyncio.wait({work}, timeout=every)
            if done:
                return work.result()
            if beating:
                activity.heartbeat()
    finally:
        if not work.done():
            work.cancel()
            await asyncio.wait({work})
            if not work.cancelled():
                work.exception()  # retrieved, so asyncio does not log it as lost


def heartbeated[S, **P, T](
    fn: Callable[Concatenate[S, P], Coroutine[Any, Any, T]],
) -> Callable[Concatenate[S, P], Coroutine[Any, Any, T]]:
    """An activity that heartbeats from its start to its end (#4199), not only around
    its downloads and openscad runs. Its workflow gives it a `heartbeat_timeout`, so a
    slow stretch (a store upload or Postgres write, a template's code) no longer fails a
    live attempt, and a lost attempt (its worker gone, or a task the server recorded as
    started that no worker ran) is freed at that timeout rather than its
    start-to-close. The beat therefore no longer catches a hung body: a stuck store call
    or template keeps beating, and only the activity's start-to-close ends it, so each
    one must stay as tight as its work allows. Applied under `activity.defn`. The
    `_heartbeating` calls inside the body stay, nested in this one: each beats only
    while its own work runs (the SDK throttles the beats), and a cancel reaches the
    inner work through the outer, which cancels and awaits it."""

    @functools.wraps(fn)
    async def beating(self: S, /, *args: P.args, **kwargs: P.kwargs) -> T:
        return await _heartbeating(asyncio.create_task(fn(self, *args, **kwargs)))

    return beating


def _prepared(result: PrepareResult) -> Prepared:
    return Prepared(
        Path(result.scad),
        result.version,
        tuple(Path(path) for path in result.library_path),
        Path(result.schema_cache),
        tuple(result.libraries),
    )


def _main_result(output: ProcessOutput) -> RenderMainResult:
    return RenderMainResult(
        returncode=output.returncode,
        duration_s=output.duration_s,
        plates=output.plates,
        objects=output.objects,
        log_tail=list(output.log_tail),
        diagnostics=list(output.diagnostics),
        diagnostics_dropped=output.diagnostics_dropped,
        notes=list(output.notes),
        missing_files=list(output.missing_files),
    )


async def _scope(req: PieceRequest, prepared: PrepareResult) -> BlobScope:
    """Where the piece's blob goes: its template's folder, named by `model.json` in
    the template's root (a piece in `parts/` reads the root's, not `parts/`).

    Reading `model.json` is file I/O, so it runs in a thread, off the activity's loop.
    """
    root = model_dir(Path(prepared.scad), req.file)
    title = await asyncio.to_thread(template_title, root, req.slug)
    return BlobScope(slug=req.slug, title=title)


def _parameter_error(message: str) -> ApplicationError:
    """Non-retryable: the same file and parameters are refused on every attempt."""
    return ApplicationError(
        message, Failure(error=message), type="ParameterError", non_retryable=True
    )


def _render_file(prepared: Prepared, file: str) -> Prepared:
    """``prepared`` for the template's file ``file`` rather than `model.scad`: a
    `.scad` file inside the template's directory, with a schema cache of its own."""
    # Canonical only: the template root is later derived from this string
    # (`model_dir`), so `parts/../model.scad`, `./model.scad` or an absolute path would
    # root the fonts scan and the store folder elsewhere even though they resolve inside.
    path = PurePosixPath(file)
    if (
        path.is_absolute()
        or any(part in (".", "..") for part in file.split("/"))
        or path.as_posix() != file
    ):
        raise _parameter_error(
            f"{file} is not a file of the template: name it by its plain path inside"
            " the template, e.g. parts/roof.scad"
        )
    if file == "model.scad":
        return prepared
    root = prepared.scad.parent.resolve()
    scad = (root / file).resolve()
    if not scad.is_relative_to(root) or scad.suffix != ".scad" or not scad.is_file():
        raise _parameter_error(f"{file} is not a file of the template")
    cache = prepared.schema_cache
    digest = hashlib.sha256(file.encode()).hexdigest()[:12]
    return replace(
        prepared, scad=scad, schema_cache=cache.with_name(f"{cache.stem}.{digest}{cache.suffix}")
    )


async def _checkout(blobs: BlobStore, key: str) -> str | None:
    """The piece an earlier stage published, for this stage to continue; its sha is the
    publish baseline. Non-retryable when the store lost it: a retry would find nothing
    either, and the next submit renders the piece from the start."""
    try:
        return await _heartbeating(asyncio.create_task(blobs.checkout(key)))
    except PieceStateLostError:
        raise ApplicationError(
            f"piece {key} is no longer in the store; an earlier stage's output was lost",
            type="PieceStateLost",
            non_retryable=True,
        ) from None


def _trace_settled(job: Job) -> None:
    """The job's outcome as a span of the run's trace (spec 2026-10-01 §6): ERROR
    exactly when the write that settled the row settled it `failed`. Temporal's
    workflow spans cannot say it: `RunWorkflow:*` ends when the run starts, and a run
    whose job failed may complete (#1062)."""
    attributes: dict[str, AttributeValue] = {
        "scadbuddy.job_id": job.id,
        "scadbuddy.slug": job.slug,
        "scadbuddy.job_state": job.state,
    }
    # `render-<render key>` (`workflow_id_for_key`); an older build's run is
    # `render-<job id>`, or its row names none: no render key.
    workflow_id = job.workflow_id or ""
    if workflow_id.startswith("render-") and workflow_id != f"render-{job.id}":
        attributes["scadbuddy.render_key"] = workflow_id.removeprefix("render-")
    with span("render.settled", attributes=attributes) as current:
        if job.state == "failed":
            current.set_status(Status(StatusCode.ERROR))


def _write_piece(work: Path, piece: PieceResult) -> None:
    staging = work / f".{PIECE_NAME}.{uuid.uuid4().hex}"
    staging.write_text(piece.model_dump_json(), encoding="utf-8")
    os.replace(staging, work / PIECE_NAME)


def _read_piece(path: Path) -> PieceResult | None:
    if not path.is_file():
        return None
    try:
        return PieceResult.model_validate_json(path.read_text(encoding="utf-8"))
    except ValueError as error:  # a pydantic ValidationError too: an older release wrote it
        logger.warning(
            "unreadable finished piece; rendering it again",
            extra={"path": str(path), "error": str(error)},
        )
        return None


def _process_output(main: RenderMainResult) -> ProcessOutput:
    return ProcessOutput(
        returncode=main.returncode,
        log_tail=list(main.log_tail),
        duration_s=main.duration_s,
        missing_files=tuple(main.missing_files),
        diagnostics=tuple(main.diagnostics),
        diagnostics_dropped=main.diagnostics_dropped,
        notes=tuple(main.notes),
        plates=main.plates,
        objects=main.objects,
    )


def _observe_settled(metrics: Metrics, job: Job) -> None:
    """What a settled render records: its outcome, the latency from the submit, and
    the render's own duration (from `mark_started`)."""
    assert job.state in ("done", "failed") and job.finished_at is not None
    outcome: RenderOutcome = job.state
    metrics.render_finished.labels(job.kind, outcome).inc()
    metrics.job_latency.labels(job.kind, outcome).observe(
        max(0.0, (job.finished_at - job.created_at).total_seconds())
    )
    started = job.started_at or job.created_at
    metrics.render_duration.labels(job.kind, outcome).observe(
        max(0.0, (job.finished_at - started).total_seconds())
    )


#: The attempt at which a still-failing ``project`` is logged: PROJECT_RETRY never gives
#: up, so past here (some three minutes in) the write is likely failing for good (#857).
PROJECT_RETRY_WARN_ATTEMPT = 12


def _note_project_retry(metrics: Metrics | None, projection: Projection) -> None:
    """Count a retried ``project`` and log one that keeps failing (#857)."""
    attempt = activity.info().attempt if activity.in_activity() else 1
    if attempt <= 1:
        return
    if metrics is not None:
        metrics.project_retries.inc()
    if attempt == PROJECT_RETRY_WARN_ATTEMPT or attempt % 100 == 0:
        logger.warning(
            "a render job's row has not been written after %d attempts",
            attempt - 1,
            extra={"job_id": projection.job_id, "state": projection.state},
        )


class RenderActivities:
    def __init__(self, deps: WorkerDeps) -> None:
        self.deps = deps

    def all(self) -> Sequence[Callable[..., Any]]:
        return [
            self.cached_piece,
            self.prepare,
            self.reuse_geometry,
            self.render_main,
            self.render_solids,
            self.finish_piece,
            self.project,
            self.render_preview_png,
            self.render_accept,
            self.render_claims,
        ]

    def _config(self, prepared: PrepareResult) -> Config:
        # What `prepare_source` returned: the one field it sets is the library path.
        return replace(
            self.deps.config, library_path=tuple(Path(path) for path in prepared.library_path)
        )

    async def _solids_config(self, prepared: PrepareResult) -> Config:
        """`_config` with the per-job colour slots in effect now: a live setting, which
        the standalone worker, holding no settings store (#601), reads here. 0 derives
        them from this worker's CPUs."""
        config = self._config(prepared)
        if self.deps.stored_solid_concurrency is None:
            return config
        return replace(config, solid_concurrency=await self.deps.stored_solid_concurrency())

    @activity.defn(name="cached_piece")
    @heartbeated
    async def cached_piece(self, req: PieceRequest) -> PieceResult | None:
        """The piece as a finished render left it, so it is never rendered in place again."""
        annotate({"piece_key": req.piece_key})
        piece = await self._cached_piece(req)
        annotate({"cache_hit": piece is not None})
        return piece

    async def _cached_piece(self, req: PieceRequest) -> PieceResult | None:
        blobs = self.deps.blobs
        # Phase 1's guard (85b83de0) stays: without a revision the key stands for a
        # live source that can change under it.
        if req.revision is None:
            return None
        if not await _heartbeating(asyncio.create_task(blobs.fetch(req.piece_key))):
            return None
        return await asyncio.to_thread(_read_piece, blobs.dir_for(req.piece_key) / PIECE_NAME)

    async def materialize(self, slug: str, revision: str | None) -> None:
        """The revision's snapshot, from the store onto this worker's volume.

        Every activity that reads the source calls it, not only `prepare`: the
        `PrepareResult` names a path under this volume's ``cache/revisions/``, and
        the next activity may run on another worker (its own emptyDir) or after the
        prune took the export, which left `render_solids` reading a `model.scad`
        that was not there (#1884). A populated export costs a touch."""
        d = self.deps
        if d.snapshots is None or revision is None:
            return
        found = await _heartbeating(asyncio.create_task(d.snapshots.materialize(slug, revision)))
        if found:
            return
        if d.history is None or not d.history.available:
            # Nothing to export it from here, and no retry will find it: fail now. The
            # next submit's `pin` (on the API, with git) stores it.
            raise ApplicationError(
                f"the template's source at {revision} is no longer in the store; render again",
                type=SnapshotUnavailableError.__name__,
                non_retryable=True,
            )
        # No snapshot, but git: export it from history, as `prepare_source` does, so the
        # activities that call only this get the source too (#2130). The current
        # revision is the live directory, which needs no export.
        await _heartbeating(
            asyncio.create_task(source_directory(slug, revision, paths=d.paths, history=d.history))
        )

    async def sync_fonts(self, scad: Path | str, req: PieceRequest) -> None:
        """The fonts the template could name, from the store onto this worker. Only
        those families: a fresh worker does not download the whole font library for its
        first piece. Every activity that runs OpenSCAD calls it, not only `prepare`, for
        the reason `materialize` gives: the next activity may run on a worker that never
        had them, and a missing family falls back to DejaVu, which changes the geometry
        (spec §3, #2012). A family already here costs a check."""
        d = self.deps
        if d.fonts_mirror is None:
            return
        source = model_dir(Path(scad), req.file)
        families = await asyncio.to_thread(wanted_families, source, req.params)
        await _heartbeating(asyncio.create_task(d.fonts_mirror.sync(families)))

    @activity.defn(name="prepare")
    @heartbeated
    async def prepare(self, req: PieceRequest) -> PrepareResult:
        annotate({"piece_key": req.piece_key})
        d = self.deps
        await self.materialize(req.slug, req.revision)
        try:
            with _stage(d.metrics)("source"):
                prepared, _ = await _heartbeating(
                    asyncio.create_task(
                        prepare_source(
                            req.slug,
                            req.revision,
                            config=d.config,
                            paths=d.paths,
                            history=d.history,
                            fetcher=d.fetcher,
                        )
                    )
                )
        except OpenSCADError as error:
            raise _failure(error) from None
        prepared = _render_file(prepared, req.file)
        result = PrepareResult(
            version=prepared.version,
            scad=str(prepared.scad),
            library_path=[str(path) for path in prepared.library_path],
            schema_cache=str(prepared.schema_cache),
            libraries=list(prepared.libraries),
        )
        await self.sync_fonts(prepared.scad, req)
        # The parameters are checked here, against the file's own schema: the API checked
        # them against model.scad's, and a pipeline's `ctx.render` passes any (#432).
        try:
            async with library_lease(d.checkouts, f"piece:{req.piece_key}", prepared.library_path):
                schema = await _heartbeating(
                    asyncio.create_task(
                        cached_schema(
                            prepared.scad, prepared.schema_cache, config=self._config(result)
                        )
                    )
                )
        except OpenSCADError as error:
            raise _failure(error) from None
        problem = params_problem(schema, req.params)
        if problem is not None:
            raise _parameter_error(problem)
        if req.revision is not None:
            geometry = await asyncio.to_thread(
                mesh_geometry,
                req.slug,
                req.file,
                model_dir(prepared.scad, req.file),
                prepared.libraries,
                req.params,
            )
            if geometry is not None:
                result.geometry_key, result.colours = geometry
        return result

    @activity.defn(name="reuse_geometry")
    @heartbeated
    async def reuse_geometry(
        self, req: PieceRequest, prepared: PrepareResult
    ) -> RenderMainResult | None:
        """The piece as an earlier piece's geometry in its own colours, ready for
        `finish_piece`; None when no finished piece shares its geometry key."""
        annotate({"piece_key": req.piece_key})
        d = self.deps
        key = prepared.geometry_key
        if d.geometry is None or key is None:
            return None
        row = await asyncio.to_thread(d.geometry.get, key)
        if (
            row is None
            or row.piece_key == req.piece_key
            or len(row.colours) != len(prepared.colours)
        ):
            return None
        # Fetched first: on one volume `dir_for` would make the directory it looks for.
        found = await _heartbeating(asyncio.create_task(d.blobs.fetch(row.piece_key)))
        source = d.blobs.dir_for(row.piece_key)
        if not found or not (source / PIECE_NAME).is_file():
            await asyncio.to_thread(d.geometry.forget, key, row.piece_key)
            return None
        try:
            layout = json.loads(await asyncio.to_thread((source / LAYOUT_NAME).read_text, "utf-8"))
            usable = reusable(layout, row.colours)
        except (FileNotFoundError, ValueError, KeyError, TypeError) as error:
            # As unreusable: every retry would read the same file (#3449). Its
            # `piece.json` was found just above, so the volume is there and only the
            # layout is missing, unreadable or not a layout (an older or partial publish).
            # A volume that reports a transient blip as ENOENT (a remote one can) is
            # trusted too: a wrong guess costs this one cache row, rendered once more.
            logger.warning(
                "the geometry's source layout is missing or unreadable; forgetting the"
                " geometry and rendering the piece",
                extra={"piece_key": req.piece_key, "error": type(error).__name__},
            )
            usable = False
        except OSError as error:
            # Perhaps the volume's blip: a miss for this render only, the row kept.
            logger.warning(
                "could not read the geometry's source layout this time; keeping the"
                " geometry and rendering the piece",
                extra={"piece_key": req.piece_key, "error": type(error).__name__},
            )
            return None
        if not usable:
            # Forgotten, or every later recolour of this geometry fetches it again only
            # to refuse it again (#3449). `finish_piece` records no such row now; one an
            # older build recorded is dropped here.
            await asyncio.to_thread(d.geometry.forget, key, row.piece_key)
            return None
        baseline = await _heartbeating(asyncio.create_task(d.blobs.checkout_fresh(req.piece_key)))
        work = d.blobs.dir_for(req.piece_key)
        with _stage(d.metrics)("recolour"):
            await _heartbeating(
                asyncio.create_task(
                    _thread_to_end(
                        recolour_piece,
                        source,
                        work,
                        layout,
                        RAW_RENDER_NAME,
                        classes=row.colours,
                        colours=prepared.colours,
                        skip=frozenset({PIECE_NAME, MODEL_NAME, LAYOUT_NAME, PREVIEW_NAME}),
                        layout_name=LAYOUT_NAME,
                        preview_name=PREVIEW_NAME,
                    )
                )
            )
        await _heartbeating(
            asyncio.create_task(
                d.blobs.publish_fresh(
                    req.piece_key, scope=await _scope(req, prepared), expected=baseline
                )
            )
        )
        logger.info(
            "piece recoloured from an earlier piece's geometry",
            extra={"piece_key": req.piece_key, "source": row.piece_key},
        )
        return RenderMainResult.model_validate(row.main)

    @activity.defn(name="render_main")
    @heartbeated
    async def render_main(self, req: PieceRequest, prepared: PrepareResult) -> RenderMainResult:
        annotate({"piece_key": req.piece_key})
        d = self.deps
        await self.materialize(req.slug, req.revision)
        await self.sync_fonts(prepared.scad, req)
        # It renders into a directory it never fetched: the compare-and-swap baseline is
        # what the index holds now, and the directory is no hit until this publishes.
        # Heartbeated as `_checkout` is: it waits on the key's lock, which another fetch
        # of the same key in this process may hold for a whole transfer.
        baseline = await _heartbeating(asyncio.create_task(d.blobs.checkout_fresh(req.piece_key)))
        missing = await _ensure_assets(d, req.params, model_dir(Path(prepared.scad), req.file))
        work = asyncio.create_task(
            render_main(
                _prepared(prepared),
                req.params,
                d.blobs.dir_for(req.piece_key),
                config=self._config(prepared),
                assets=d.assets,
                checkouts=d.checkouts,
                holder=f"piece:{req.piece_key}",
                stage=_stage(d.metrics),
            )
        )
        try:
            output = await _heartbeating(work)
        except OpenSCADError as error:
            raise _failure(error) from None
        except AssetUnavailableError as error:
            raise _unavailable(error, missing) from None
        # Never published short: what `render_solids` reads is then whole.
        await asyncio.to_thread(require_whole_3mf, d.blobs.dir_for(req.piece_key) / RAW_RENDER_NAME)
        await _heartbeating(
            asyncio.create_task(
                d.blobs.publish_fresh(
                    req.piece_key, scope=await _scope(req, prepared), expected=baseline
                )
            )
        )
        return _main_result(output)

    @activity.defn(name="render_solids")
    @heartbeated
    async def render_solids(
        self, req: PieceRequest, prepared: PrepareResult, main: RenderMainResult
    ) -> None:
        annotate({"piece_key": req.piece_key})
        d = self.deps
        await self.materialize(req.slug, req.revision)
        await self.sync_fonts(prepared.scad, req)
        # The main 3MF may have been rendered on another worker.
        baseline = await _checkout(d.blobs, req.piece_key)
        missing = await _ensure_assets(d, req.params, model_dir(Path(prepared.scad), req.file))
        work = asyncio.create_task(
            render_solids_stage(
                _prepared(prepared),
                req.params,
                d.blobs.dir_for(req.piece_key),
                _process_output(main),
                config=await self._solids_config(prepared),
                assets=d.assets,
                checkouts=d.checkouts,
                holder=f"piece:{req.piece_key}",
                stage=_stage(d.metrics),
            )
        )
        try:
            await _heartbeating(work)
        except OpenSCADError as error:
            raise _failure(error) from None
        except AssetUnavailableError as error:
            raise _unavailable(error, missing) from None
        except DETERMINISTIC as error:
            raise _deterministic(error) from None
        # Against the sha this stage checked out, so a zombie attempt is refused.
        await _heartbeating(
            asyncio.create_task(
                d.blobs.publish_fresh(
                    req.piece_key, scope=await _scope(req, prepared), expected=baseline
                )
            )
        )

    @activity.defn(name="finish_piece")
    @heartbeated
    async def finish_piece(
        self, req: PieceRequest, prepared: PrepareResult, main: RenderMainResult
    ) -> PieceResult:
        annotate({"piece_key": req.piece_key})
        d = self.deps
        await self.materialize(req.slug, req.revision)
        await self.sync_fonts(prepared.scad, req)
        baseline = await _checkout(d.blobs, req.piece_key)
        source = _prepared(prepared)
        work = d.blobs.dir_for(req.piece_key)
        try:
            # The schema is derived here, from the checkouts: hold them. The lease is per
            # activity, as in `render_main` and `render_solids`, because each activity is
            # its own unit of work, possibly on another worker, so no lease can span two.
            # It is safe because every lease re-checks its checkouts (`require_checkouts`),
            # so a removal between two activities fails the next one fast and, once the
            # fetcher restores the pin, its retry renders.
            # #867 — as `render_main`'s: a cancel (a timeout) returns once the stage has.
            async with library_lease(d.checkouts, f"piece:{req.piece_key}", source.library_path):
                finished = await _heartbeating(
                    asyncio.create_task(
                        finish_piece_stage(
                            source,
                            req.params,
                            work,
                            _process_output(main),
                            config=self._config(prepared),
                            paths=d.paths,
                            slug=req.slug,
                            thumbnail_executor=d.thumbnail_executor,
                            stage=_stage(d.metrics),
                            blobs_root=d.blobs.root,
                        )
                    )
                )
        except OpenSCADError as error:
            raise _failure(error) from None
        except DETERMINISTIC as error:
            raise _deterministic(error) from None
        result = finished.result
        annotate(
            {
                "colour_count": len(result.colors),
                "triangle_count": finished.triangle_count,
                "size_bytes": (await asyncio.to_thread((work / MODEL_NAME).stat)).st_size,
            }
        )
        piece = PieceResult(result=result, log_tail=main.log_tail)
        # Last, and atomically: from here on the piece is answered by `cached_piece`.
        await asyncio.to_thread(_write_piece, work, piece)
        await _heartbeating(
            asyncio.create_task(
                d.blobs.publish_fresh(
                    req.piece_key, scope=await _scope(req, prepared), expected=baseline
                )
            )
        )
        # Here, not at the top: `crud.client` imports the API, which imports this module.
        from scadbuddy.crud.client import CrudRefusedError, CrudUnavailableError

        if d.geometry is not None and prepared.geometry_key is not None:
            # A cache's hint, after the piece is published: losing it costs a later
            # recolour its shortcut, never this render. A recoloured piece comes with
            # no key: its copied raw render keeps its source's colours. A piece
            # `reusable` refuses (a painted one) is never a source, so no recolour
            # fetches it (#3449); nor is one whose layout cannot be read (#3748).
            try:
                layout = json.loads(
                    await asyncio.to_thread((work / LAYOUT_NAME).read_text, "utf-8")
                )
                if not reusable(layout, prepared.colours):
                    return piece
                await asyncio.to_thread(
                    d.geometry.put,
                    prepared.geometry_key,
                    req.piece_key,
                    prepared.colours,
                    main.model_dump(mode="json"),
                )
            except (
                psycopg.Error,
                CrudUnavailableError,
                CrudRefusedError,
                OSError,
                ValueError,
                KeyError,
                TypeError,
            ) as error:
                logger.warning(
                    "could not record the piece's geometry",
                    extra={"piece_key": req.piece_key, "error": type(error).__name__},
                )
        return piece

    @activity.defn(name="render_preview_png")
    @heartbeated
    async def render_preview_png(self, slug: str, revision: str | None = None) -> bytes:
        """As `prepare` then the render, for the default parameters: on the bambuddy
        store the worker has no volume, so the source is the pinned revision's
        snapshot, and its fonts and the uploads its `file` parameters' defaults name
        come from the store (final review C1)."""
        d = self.deps
        await self.materialize(slug, revision)
        source = (
            d.paths.model_revision_dir(slug, revision)
            if revision is not None
            else d.paths.model_dir(slug)
        )
        if d.fonts_mirror is not None:
            families = await asyncio.to_thread(wanted_families, source, {})
            await _heartbeating(asyncio.create_task(d.fonts_mirror.sync(families)))
        missing = await _ensure_assets(d, {}, source)
        work = asyncio.create_task(
            render_preview(
                slug,
                revision=revision,
                config=d.config,
                paths=d.paths,
                history=d.history,
                assets=d.assets,
                executor=d.thumbnail_executor,
                checkouts=d.checkouts,
                fetcher=d.fetcher,
            )
        )
        try:
            return await _heartbeating(work)
        except OpenSCADError as error:
            raise _failure(error) from None
        except AssetUnavailableError as error:
            raise _unavailable(error, missing) from None
        except PreviewFailedError as error:
            # Deterministic too (no plate image to keep): not retried, and typed so
            # the scheduler records it against the source (`is_render_error`).
            raise ApplicationError(
                str(error), Failure(error=str(error)), type="PreviewFailedError", non_retryable=True
            ) from None

    @activity.defn(name=ACCEPT_ACTIVITY)
    async def render_accept(self, accept: AcceptRender) -> Job:
        """`TemplatePipeline`'s first step (#1053): the execution's row, or the full
        queue's refusal with nothing written."""
        start = accept.start
        job = Job(
            id=uuid.uuid4().hex,
            slug=start.slug,
            params=dict(start.params),
            inputs=dict(start.inputs),
            model_version=start.model_version,
            kind=start.kind,
            created_at=now(),
            traceparent=start.traceparent,
        )
        # Here, not at the top: `crud.client` imports the API, which imports this module.
        from scadbuddy.crud.client import CrudUnavailableError

        try:
            return await asyncio.to_thread(
                self.deps.projection.accept,
                job,
                start.render_key,
                workflow_id=accept.workflow_id,
                run_id=accept.run_id,
                max_pending=start.max_pending,
                supersedes=start.supersedes,
            )
        except QueueFullError as error:
            raise ApplicationError(
                str(error), error.depth, type=QUEUE_FULL, non_retryable=True
            ) from None
        except psycopg.OperationalError as error:
            # Postgres out of reach (a pool timeout is one too): a state that passes
            # (review #1066 (11)).
            raise ApplicationError(str(error), type=ACCEPT_TRANSIENT) from error
        except CrudUnavailableError as error:
            # A state that passes passes here too: the API out of reach, its database out
            # of reach, a credential refused until the exchange's hold-off ends (or the
            # caller is resumed). A 5xx of the route (an unexpected SQL error there) fails
            # the attempt. So does a read timeout (the write may have run) but on the last
            # attempt, where a slow API passes too (`pipelines.ACCEPT_RETRY`): the others
            # retry in this run, where the row is found by its workflow ids.
            slow = error.failure == "transport" and activity.info().attempt >= ACCEPT_ATTEMPTS
            if not (error.passes or slow):
                raise
            raise ApplicationError(str(error), type=ACCEPT_TRANSIENT) from error

    @activity.defn(name=CLAIMS_ACTIVITY)
    async def render_claims(self, job_id: str, claims: int) -> None:
        await asyncio.to_thread(self.deps.projection.set_claims, job_id, claims)

    @activity.defn(name="project")
    async def project(self, projection: Projection) -> bool:
        """Move the row forward; a no-op when it is already past this state or gone.
        For ``running``, whether the row is still open: an older build's API commits
        the row before it starts the run, so a release may have settled it first, and
        the run then renders nothing (#603). Every other state answers True."""
        _note_project_retry(self.deps.metrics, projection)
        p = self.deps.projection
        if projection.state == "running":
            started = await asyncio.to_thread(p.mark_started, projection.job_id)
            # Only the call that moved the row records it: a retry finds it running.
            if started is not None and started.started_at is not None and self.deps.metrics:
                self.deps.metrics.queue_wait.labels(started.kind).observe(
                    max(0.0, (started.started_at - started.created_at).total_seconds())
                )
            if started is not None:
                return True
            try:
                job = await asyncio.to_thread(
                    p.read, projection.job_id, pool_timeout=PROJECT_POOL_TIMEOUT
                )
            except JobNotFoundError:
                # Gone (pruned): nothing to render into. Unlike the writes below, where
                # a missing row lets the pipeline carry on, here False stops it.
                return False
            return job.state == "running"
        if projection.state is None:
            if projection.steps is not None:
                await asyncio.to_thread(p.set_steps, projection.job_id, projection.steps)
            return True
        try:
            job = await asyncio.to_thread(
                p.read, projection.job_id, pool_timeout=PROJECT_POOL_TIMEOUT
            )
        except JobNotFoundError:
            return True
        # The API cancelled it first: its error says why, the workflow's does not.
        keep_error = projection.state == "cancelled" and job.state == "cancelled"
        job.state = projection.state
        job.pipeline_version = projection.pipeline_version
        if projection.steps is not None:
            job.steps = projection.steps
        if projection.result is not None:
            job.result = projection.result
            job.log_tail = projection.log_tail
            job.warnings = list(projection.result.warnings)
            job.diagnostics = list(projection.result.diagnostics)
            job.diagnostics_dropped = projection.result.diagnostics_dropped
        if projection.failure is not None:
            failure = projection.failure
            if not keep_error:
                job.error = failure.error
            job.log_tail = failure.log_tail
            job.diagnostics = failure.diagnostics
            job.diagnostics_dropped = failure.diagnostics_dropped
            job.warnings = failure.warnings
        if projection.state == "done":
            job.outputs = projection.outputs
            # Before `finish`, so a sweep between the two cannot take a blob.
            keys = [*projection.blob_keys, *([projection.blob_key] if projection.blob_key else [])]
            for key in dict.fromkeys(keys):
                await asyncio.to_thread(self.deps.refs.add, key, "job", job.id)
        job.finished_at = job.finished_at or now()
        if not await asyncio.to_thread(p.finish, job):
            logger.debug(
                "job already settled; projection ignored",
                extra={"job_id": job.id, "state": projection.state},
            )
            return True
        _trace_settled(job)
        if self.deps.metrics is not None and job.state in ("done", "failed"):
            _observe_settled(self.deps.metrics, job)
        return True
