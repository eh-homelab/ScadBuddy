from __future__ import annotations

import asyncio
import hashlib
import logging
import threading
import time
import uuid
from collections import OrderedDict
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from functools import partial
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query, Request, Response, status
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError
from temporalio.client import WorkflowUpdateFailedError

from scadbuddy.activity.component import ACTIVITY, ActivityComponent
from scadbuddy.activity.index import attribute_request
from scadbuddy.api.accepting import CommandAccepting, accepting, prefers_async
from scadbuddy.api.attachment_files import AttachmentFiles
from scadbuddy.api.components import component_dep
from scadbuddy.api.deps import (
    HEX_ID_PATTERN,
    AssetsDep,
    CatalogueDep,
    ConfigDep,
    FetcherDep,
    FontsDep,
    HistoryDep,
    JobIdPath,
    LibrariesDep,
    PathsDep,
    ReadBudgetDep,
    RenderDep,
    SlugPath,
    StateDep,
    get_state,
)
from scadbuddy.api.library_pins import pin_fixer, with_pin_fixes
from scadbuddy.api.models import etag_matches, missing_of, require_model, require_model_exists
from scadbuddy.api.operations import (
    RETRY_FOLLOWS,
    TEMPORAL_UNAVAILABLE_PROBLEM,
    IdempotencyKey,
    still_accepting,
)
from scadbuddy.api.params import require_installed_fonts, require_valid_params, schema_of
from scadbuddy.api.versions import require_history
from scadbuddy.bambuddy.library_view import plate_glb
from scadbuddy.bambuddy.print_source import ReadOutOfMemoryError
from scadbuddy.core.config import Config
from scadbuddy.core.problems import ApiError
from scadbuddy.library.assets import file_assets
from scadbuddy.library.catalogue import declares_pipeline
from scadbuddy.library.history import (
    COMMIT_ID_PATTERN,
    GitError,
    RevisionNotFoundError,
)
from scadbuddy.render.diagnostics import Diagnostic
from scadbuddy.render.geometry import NoSuchPlateError
from scadbuddy.render.glb import BoundingBox, glb_triangles, read_glb
from scadbuddy.render.inputs import InputsError, legacy_inputs, normalize_inputs
from scadbuddy.render.job_models import (
    BomEntry,
    Job,
    JobNotFoundError,
    JobState,
    PartInfo,
    PlateInfo,
    QueueFullError,
)
from scadbuddy.render.jobs import SnapshotPendingError, SnapshotUnavailableError
from scadbuddy.render.objects3mf import UnreadableObjectsError
from scadbuddy.render.read_budget import ReadBudget
from scadbuddy.render.runner import with_defaults
from scadbuddy.render.schema import ParamValue
from scadbuddy.render.submit import RenderService
from scadbuddy.render.thumbnail import (
    BREAKDOWN_TILE_SIZE,
    MAX_AZIMUTH,
    MAX_BREAKDOWN_TILE_SIZE,
    MAX_ELEVATION,
    MAX_VIEW_SIZE,
    MAX_ZOOM,
    MIN_VIEW_SIZE,
    PLATE_PNG_SIZE,
    VIEW_RENDERER_VERSION,
    Camera,
    ColourBreakdown,
    ViewName,
    render_colour_breakdown,
    render_view,
)
from scadbuddy.store.cache import materialize_result, result_file
from scadbuddy.store.content import StoreFullError
from scadbuddy.workflows.commands import (
    FAST_ACCEPT,
    CommandClosedError,
    CommandStillAcceptingError,
    TemporalBusyError,
    TemporalRefusedError,
    TemporalUnavailableError,
)
from scadbuddy.workflows.models import MigrateResult

logger = logging.getLogger(__name__)

router = APIRouter(tags=["jobs"])

#: A render whose `accepted` Update failed, or whose start Temporal refused, for a
#: reason a re-send would not change.
RENDER_UNSTARTABLE_PROBLEM = "https://scadbuddy.dev/problems/render-unstartable"
#: The `code` of a render's 409 when its revision has no snapshot to render from. The
#: backfill route answers this one 409 as its own 422 by this code (#1849).
SNAPSHOT_UNAVAILABLE = "snapshot_unavailable"

GLB_MEDIA_TYPE = "model/gltf-binary"
PNG_MEDIA_TYPE = "image/png"

ViewSize = Annotated[
    int,
    Query(
        ge=MIN_VIEW_SIZE,
        le=MAX_VIEW_SIZE,
        description="Edge of the square PNG, in pixels",
    ),
]


def _target(axis: str) -> Any:
    return Query(
        allow_inf_nan=False,
        description=(
            f"{axis.upper()} of the point the view centres on, in model mm; the bounding "
            "box's centre when left out"
        ),
    )


def view_camera(
    azimuth: Annotated[
        float | None,
        Query(
            ge=-MAX_AZIMUTH,
            le=MAX_AZIMUTH,
            description=(
                "Degrees around +Z (OpenSCAD's Z-up mm) from the front view: 0 stands at -Y "
                "looking +Y (`front`), 90 at +X (`right`), 180 at +Y (`back`), -90 or 270 "
                "at -X (`left`). Counter-clockwise seen from above. Left out, the named "
                "view's (`iso` is about 28)"
            ),
        ),
    ] = None,
    elevation: Annotated[
        float | None,
        Query(
            ge=-MAX_ELEVATION,
            le=MAX_ELEVATION,
            description=(
                "Degrees above the XY plane: 90 looks straight down (`top`), -90 straight "
                "up (`bottom`). Left out, the named view's (`iso` is about 49)"
            ),
        ),
    ] = None,
    zoom: Annotated[
        float,
        Query(
            ge=1,
            le=MAX_ZOOM,
            description=(
                "Magnification of the fitted frame: 1 holds the whole model around the "
                "target, 2 half its width. The view is orthographic, so this is the distance"
            ),
        ),
    ] = 1.0,
    target_x: Annotated[float | None, _target("x")] = None,
    target_y: Annotated[float | None, _target("y")] = None,
    target_z: Annotated[float | None, _target("z")] = None,
) -> Camera | None:
    """The camera the view routes take besides their named view (#830): the named
    view's own when nothing is given, so an existing caller draws what it did."""
    target = (target_x, target_y, target_z)
    if azimuth is None and elevation is None and zoom == 1.0 and target == (None, None, None):
        return None
    return Camera(azimuth=azimuth, elevation=elevation, zoom=zoom, target=target)


ViewCamera = Annotated[Camera | None, Depends(view_camera)]


class RenderRequest(BaseModel):
    #: Template inputs (spec 2026-09-27 §4.3). Their `params` are what is rendered.
    inputs: dict[str, Any] | None = None
    #: The body before inputs: still accepted, and read as `{"params": …, "v": 0}`.
    params: dict[str, ParamValue] | None = None
    # #90's "Customize this version": render an old revision without restoring it.
    # Omitted means the revision the model is currently at.
    version: str | None = Field(default=None, pattern=COMMIT_ID_PATTERN)
    # The job this render replaces -- the preview's previous submit. Dropped unrendered
    # if no worker has taken it yet, so a slider drag does not queue every stop on
    # the way. Harmless when it has already started or finished. Needs an
    # `Idempotency-Key`: a re-send without one would release the job again (#1053).
    supersedes: str | None = Field(
        default=None,
        pattern=HEX_ID_PATTERN,
        description="The job this render replaces; needs an `Idempotency-Key` header (422 without)",
    )


class RenderAccepted(BaseModel):
    job_id: str
    status_url: str
    #: The caller's own inputs, normalised. A submit that joined a waiting job (the
    #: same `params`) shares that job, whose status keeps its creator's inputs.
    inputs: dict[str, Any] = Field(default_factory=dict)


class JobOutputSummary(BaseModel):
    """One `ctx.output` of a pipeline job (spec 2026-09-27 §5.2): what Generate saves by
    its ``index``."""

    index: int
    name: str | None
    bom: list[BomEntry] = Field(default_factory=list)
    files: list[str] = Field(default_factory=list)


class JobStatus(BaseModel):
    model_config = ConfigDict(protected_namespaces=())

    id: str
    slug: str
    status: JobState
    model_version: str | None = None
    params: dict[str, ParamValue] = Field(default_factory=dict)
    #: The inputs of the submission that created the job (spec §4.3); a caller whose
    #: submit coalesced keeps the inputs its own response returned. `{"params": …}` for
    #: a row written before inputs existed.
    inputs: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime
    started_at: datetime | None = None
    finished_at: datetime | None = None
    #: Where a pending job waits for a render worker (#1638): 1 is next. None once it
    #: has started or settled, and on every response but `GET /jobs/{id}`.
    queue_position: int | None = None
    error: str | None = None
    log_tail: list[str] = Field(default_factory=list)
    preview_url: str | None = None
    bbox_mm: BoundingBox | None = None
    colors: list[str] | None = None
    #: ScadBuddy's own warnings: a done job's result's, or what a failed one could
    #: still say (#408), say a file parameter's asset OpenSCAD could not open.
    warnings: list[str] | None = None
    #: What the template echoed as `NOTE:`/`WARNING:` on a successful render (#285).
    notes: list[str] | None = None
    parts: list[PartInfo] | None = None
    #: Every plate of a multi-plate render (spec §6.4); empty for a one-plate one.
    plates: list[PlateInfo] | None = None
    #: OpenSCAD's ERROR/WARNING lines, parsed, on a failed job as well as a done one.
    diagnostics: list[Diagnostic] = Field(default_factory=list)
    #: How many more OpenSCAD printed past the cap; 0 when ``diagnostics`` is all.
    #: A factory default, as the lists have, so the generated client reads it as
    #: optional: an older mock or cached response without it still type-checks.
    diagnostics_dropped: int = Field(default_factory=int)
    #: A pipeline job's outputs, in order; empty for a job that wrote none.
    outputs: list[JobOutputSummary] = Field(default_factory=list)
    #: The Temporal workflow running the job, for a link to it in the Temporal UI
    #: (#1293); None on a row written before renders ran as workflows.
    workflow_id: str | None = None


class ModelDiagnostics(BaseModel):
    """What the latest settled render of a model reported (#252)."""

    model_config = ConfigDict(protected_namespaces=())

    job_id: str
    status: JobState
    model_version: str | None = None
    finished_at: datetime | None = None
    error: str | None = None
    diagnostics: list[Diagnostic] = Field(default_factory=list)
    #: How many more OpenSCAD printed past the cap; 0 when ``diagnostics`` is all.
    diagnostics_dropped: int = Field(default_factory=int)


#: `workflows.models.ArrangeInputs.notes`, read alone with its type
#: (`test_arrange_recolour` pins the name and the type to the model): a job's status
#: reads only that field, never the whole arrange (every item, the provenance), on every
#: poll. So a row whose other fields this build cannot read still says its notes.
_NOTES_FIELD = "notes"
_ARRANGE_NOTES: TypeAdapter[list[str]] = TypeAdapter(list[str])
#: The jobs whose unreadable notes this process logged: once per job per process (each
#: replica, and each restart, logs a job once), not on every poll. Bounded, forgetting
#: the job least recently polled (each poll moves its job to the end), so a long-running
#: API never grows it without end and a job still being polled stays. Checked and filled
#: under `_UNREADABLE_LOCK`: `get_job` is a sync route, so two polls of one job can run
#: at once on FastAPI's threadpool.
_UNREADABLE_LOGGED: OrderedDict[str, None] = OrderedDict()
_UNREADABLE_LOGGED_MAX = 1024
_UNREADABLE_LOCK = threading.Lock()


def forget_unreadable_notes_logs() -> None:
    """Forget which jobs' unreadable notes were logged: each test starts with none
    (`tests/conftest.py`), as `forget_out_of_memory_logs` does for its own record."""
    with _UNREADABLE_LOCK:
        _UNREADABLE_LOGGED.clear()


def _arranged_notes(job: Job) -> list[str]:
    """An arrange's own notes (`ArrangeInputs.notes`): what its request asked for that it
    leaves out, said beside the result's warnings."""
    if job.kind != "arrange" or not job.inputs:
        return []
    try:
        return _ARRANGE_NOTES.validate_python(job.inputs.get(_NOTES_FIELD, []))
    except ValidationError:
        # A row this build cannot read: no notes to say, but a drift between builds shows,
        # once per job per process.
        with _UNREADABLE_LOCK:
            first = job.id not in _UNREADABLE_LOGGED
            if first:
                _UNREADABLE_LOGGED[job.id] = None
                if len(_UNREADABLE_LOGGED) > _UNREADABLE_LOGGED_MAX:
                    _UNREADABLE_LOGGED.popitem(last=False)
            else:
                _UNREADABLE_LOGGED.move_to_end(job.id)
        if first:
            logger.warning("an arrange job's notes are unreadable", extra={"job_id": job.id})
        return []


def _warnings(job: Job) -> list[str] | None:
    """A done job's result's warnings, else what a failed one could still say (#408),
    with an arrange's notes after them. With none: a result's empty list, and ``None``
    for a job with no result yet, as the field always said."""
    base = job.result.warnings if job.result else job.warnings
    every = [*base, *_arranged_notes(job)]
    if every:
        return every
    return job.result.warnings if job.result else None


def _job_status(job: Job, preview_url: str | None) -> JobStatus:
    result = job.result
    return JobStatus(
        id=job.id,
        slug=job.slug,
        status=job.state,
        model_version=job.model_version,
        params=job.params,
        inputs=job.inputs or legacy_inputs(job.params),
        created_at=job.created_at,
        started_at=job.started_at,
        finished_at=job.finished_at,
        error=job.error,
        log_tail=job.log_tail,
        preview_url=preview_url if result is not None else None,
        bbox_mm=result.bbox_mm if result else None,
        colors=result.colors if result else None,
        warnings=_warnings(job),
        notes=result.notes if result else None,
        parts=result.parts if result else None,
        plates=result.plates if result else None,
        diagnostics=job.diagnostics,
        diagnostics_dropped=job.diagnostics_dropped,
        outputs=[
            JobOutputSummary(index=i, name=o.name, bom=o.bom, files=o.files)
            for i, o in enumerate(job.outputs)
        ],
        workflow_id=job.workflow_id,
    )


async def _resolve_version(history: HistoryDep, slug: str, version: str | None) -> str | None:
    """Validate an explicitly requested revision. ``None`` leaves the caller to fall
    back to whatever the model is currently at."""
    if version is None:
        return None
    require_history(history)
    try:
        # `git rev-parse` is a subprocess, and this runs from an `async def`.
        return await asyncio.to_thread(history.resolve, version)
    except RevisionNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no revision {version!r}") from None
    except GitError as error:
        raise ApiError(status.HTTP_500_INTERNAL_SERVER_ERROR, str(error)) from None


def require_job(render: RenderService, job_id: str) -> Job:
    try:
        return render.store.read(job_id)
    except JobNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no job with id {job_id!r}") from None


def plain_render() -> bool:
    """What `render_model` is asked through its route: a plain render (#4870)."""
    return True


@router.post(
    "/models/{slug}/render",
    response_model=RenderAccepted,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Queue a render",
    responses={
        status.HTTP_202_ACCEPTED: {
            "model": RenderAccepted | CommandAccepting,
            "description": (
                "`RenderAccepted`: the job. With `Prefer: respond-async`, a render not yet"
                " accepted is `CommandAccepting` instead (`status: accepting`): follow it"
                " at its `follow_url` (POST) to the job (spec 2026-10-13, review #2805)"
            ),
        },
        status.HTTP_409_CONFLICT: {
            "description": (
                "a remote blob store has no commit of the template to snapshot for the"
                " render (`code` `snapshot_unavailable`)"
            )
        },
        status.HTTP_503_SERVICE_UNAVAILABLE: {
            "description": (
                "SCADBUDDY_RENDER_QUEUE_MAX renders are already waiting (only when that "
                "limit is set); or Temporal, where renders run, is unreachable or could not "
                "take the start now (`temporal-unavailable`; `may_have_started` is false "
                "only when nothing reached Temporal, and true means send the same request "
                "again with the same `Idempotency-Key` to follow a start it may hold); or "
                "the render is "
                "still being accepted (`command-still-accepting`: send the same request "
                "again, with the same `Idempotency-Key`, to follow it as one request; "
                "without a key, each send is one more claim on the job); or, on a "
                "remote blob store, the revision's first snapshot is still uploading "
                "(problem `code` `snapshot_pending`). Retry after `Retry-After` seconds"
            )
        },
        status.HTTP_500_INTERNAL_SERVER_ERROR: {
            "description": (
                "The render's execution, or Temporal, refused it (`render-unstartable`: "
                "a configuration error, see the logs). With `may_have_started` true "
                "(Temporal refused, after a start it may have persisted), send the same "
                "request again with the same `Idempotency-Key` to follow it; false, the "
                "render's first step failed and no job exists"
            )
        },
        status.HTTP_507_INSUFFICIENT_STORAGE: {
            "description": "the blob store has no room for the template's source snapshot"
        },
    },
)
async def render_model(
    slug: SlugPath,
    body: RenderRequest,
    request: Request,
    catalogue: CatalogueDep,
    history: HistoryDep,
    paths: PathsDep,
    config: ConfigDep,
    render: RenderDep,
    assets: AssetsDep,
    fetcher: FetcherDep,
    fonts: FontsDep,
    activity: Annotated[ActivityComponent, component_dep(ACTIVITY)],
    # A dependency, not read here off `request`: the backfill calls this with its own
    # request, and cannot hand its caller a 202 to follow (#3042).
    respond_async: Annotated[bool, Depends(prefers_async)],
    # #4870: a request through the route needs only the job, so a finished one of its
    # key will do. A caller whose work follows the run it starts passes False.
    reuse_finished: Annotated[bool, Depends(plain_render)],
    idempotency_key: IdempotencyKey = None,
) -> RenderAccepted | JSONResponse:
    if body.supersedes is not None and idempotency_key is None:
        # A re-send without a key would release the job once more, and with it another
        # request's claim (review #1066 2.1). Checked before a key is made below: a made
        # one is new on every send, so it would let each re-send release again (#2805).
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "a render that supersedes another needs an Idempotency-Key header",
        )
    if respond_async and idempotency_key is None:
        # What the 202 follows is this request's Update, so it needs an id (#2340).
        idempotency_key = uuid.uuid4().hex
    require_model_exists(catalogue, slug)
    requested = await _resolve_version(history, slug, body.version)
    source, schema = await schema_of(
        slug,
        requested,
        paths=paths,
        history=history,
        config=config,
        version=body.version,
        fetcher=fetcher,
    )
    try:
        normalized = normalize_inputs(body.inputs, body.params)
    except InputsError as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
    params = normalized.params
    try:
        # A `file` value may name an entity attachment: it is an asset id from here on,
        # before anything checks the params or keys the render.
        params = await AttachmentFiles(get_state(request)).resolve(slug, schema, params)
    except ValueError as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
    inputs = {**normalized.data, "params": params}
    # A pipeline passes params to the pieces it renders, each of which checks its own
    # (§5.2); only the built-in pipeline renders `model.scad` with them.
    pipeline = await asyncio.to_thread(declares_pipeline, source.scad.parent, slug)
    if not pipeline:
        require_valid_params(schema, params)
        # A family that is not installed is a 422 here, not a render in the default font.
        await require_installed_fonts(schema, params, fonts)
    try:
        # A `file` parameter's value must name an upload or one of the revision's
        # own sample files (#204): checked here, so a bad one is a 422 rather than a
        # job that fails later or renders without it.
        await asyncio.to_thread(file_assets, schema, params, assets, source.scad.parent)
    except ValueError as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
    if not pipeline:
        # #4774: every caller (the browser, the agent, a flow) reaches the render through
        # here, and the key is made from the params: an omitted default takes its value
        # from this revision's schema, so a sparse request is the same render as a full
        # one. A pipeline's params need not be `model.scad`'s, so they stay as sent.
        params = with_defaults(schema, params)
        inputs = {**inputs, "params": params}

    # Refused only when SCADBUDDY_RENDER_QUEUE_MAX is set and reached; by default
    # the queue accepts every render and works through them.
    with submit_problems():
        try:
            job = await render.submit(
                slug,
                params,
                inputs=inputs,
                model_version=source.version,
                supersedes=body.supersedes,
                whole_inputs=pipeline,
                request_id=idempotency_key,
                accept_within=FAST_ACCEPT if respond_async else None,
                reuse_finished=reuse_finished,
            )
        except CommandStillAcceptingError as error:
            if not respond_async:
                raise
            # The client follows the Update rather than sending the render again
            # (spec 2026-10-13 §5.1); the supersede waits for its answer.
            assert idempotency_key is not None
            return accepting(
                request, str(error.args[0]), idempotency_key, supersedes=body.supersedes
            )
    await attribute_request(activity.index, f"render:{job.id}")
    return RenderAccepted(
        job_id=job.id,
        status_url=request.url_for("get_job", job_id=job.id).path,
        inputs=inputs,
    )


@contextmanager
def submit_problems() -> Iterator[None]:
    """What a route answers when `RenderService` does not accept its job: a full queue,
    a start still accepting, Temporal out of reach, or the store or a snapshot
    unready. The render route and Arrange share it."""
    try:
        yield
    except QueueFullError as error:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            str(error),
            headers={"Retry-After": str(error.retry_after)},
            retry_after=error.retry_after,
        ) from None
    except (CommandStillAcceptingError, CommandClosedError):
        # The render's first activity has not answered yet, or its execution ended before
        # it did (review #1061); the same request joins it or starts it again.
        raise still_accepting() from None
    except (TemporalUnavailableError, TemporalRefusedError) as error:
        raise _temporal_problem(error) from None
    except WorkflowUpdateFailedError as error:
        # The worker's failure text is for the log, not the client (review #1066 5.1).
        logger.error("the render could not be started: %s", error.cause, exc_info=True)
        # The run answered (`RENDER_UNSTARTABLE`, review #1066 (10) 1): no job exists.
        raise ApiError(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            "the render could not be started",
            type_=RENDER_UNSTARTABLE_PROBLEM,
            may_have_started=False,
        ) from None
    except StoreFullError as error:
        # `submit` pins the template's snapshot in the blob store before the job exists.
        raise ApiError(
            status.HTTP_507_INSUFFICIENT_STORAGE,
            f"the blob store has no room for this template's source: {error}",
        ) from None
    except SnapshotUnavailableError as error:
        # A remote store renders from a snapshot of a commit, and there is none.
        raise ApiError(status.HTTP_409_CONFLICT, str(error), code=SNAPSHOT_UNAVAILABLE) from None
    except SnapshotPendingError as error:
        # The revision's first snapshot is still uploading (#686); it carries on.
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            str(error),
            headers={"Retry-After": str(error.retry_after)},
            retry_after=error.retry_after,
            code="snapshot_pending",
        ) from None


def _temporal_problem(
    error: TemporalUnavailableError | TemporalRefusedError,
) -> ApiError:
    """What the route answers when Temporal did not take the render's start, as the
    print route does: only a failed connect wrote nothing; any other may follow a start
    Temporal persisted, which the same request sent again follows (review #1066 (8) 2).
    ``may_have_started`` says which, as #1316's routes do: the browser re-sends the same
    `Idempotency-Key` when it is true, so a detail tells a client to send again only
    then (review #1066 (10) 3, 4)."""
    if isinstance(error, TemporalRefusedError):
        # A wrong namespace or a denied permission: configuration. Temporal's message
        # stays in the log. The refusal may still follow a start it persisted.
        logger.error("Temporal refused to start a render", exc_info=error)
        return ApiError(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            "ScadBuddy could not start this render; its server log says why." + RETRY_FOLLOWS,
            type_=RENDER_UNSTARTABLE_PROBLEM,
            may_have_started=True,
        )
    logger.warning("could not start a render on Temporal", exc_info=error)
    started = not isinstance(error.__cause__, RuntimeError)
    if not started:
        # The lazy client's first connect failed (`start_command`): nothing was sent.
        detail = (
            "ScadBuddy's background service is not answering. Nothing was queued; try"
            " again shortly."
        )
    elif isinstance(error, TemporalBusyError):
        # Temporal answered, but could not take the start now (`temporal_failure`).
        detail = "ScadBuddy's background service is busy right now." + RETRY_FOLLOWS
    else:
        detail = "ScadBuddy's background service did not answer." + RETRY_FOLLOWS
    return ApiError(
        status.HTTP_503_SERVICE_UNAVAILABLE,
        detail,
        type_=TEMPORAL_UNAVAILABLE_PROBLEM,
        headers={"Retry-After": "5"},
        may_have_started=started,
    )


@router.get("/jobs/{job_id}", response_model=JobStatus, summary="Render job state")
def get_job(job_id: JobIdPath, request: Request, render: RenderDep) -> JobStatus:
    job = require_job(render, job_id)
    view = _job_status(job, request.url_for("get_job_preview", job_id=job_id).path)
    view.queue_position = render.store.queue_position(job)
    return view


@router.post(
    "/jobs/{job_id}/withdraw",
    response_model=JobStatus,
    summary="Withdraw a render request",
    description=(
        "Withdraw the caller's claim on a render job (#4968): its execution is sent "
        "`release` with `cancelled`. While another request still claims the job it goes "
        "on with one claim fewer; the last claim withdrawn cancels it (`status` "
        "`cancelled`) and its run ends. A settled job is answered unchanged. Needs an "
        "`Idempotency-Key` header, so a re-send withdraws once."
    ),
    responses={
        status.HTTP_404_NOT_FOUND: {"description": "no job with that id"},
        status.HTTP_422_UNPROCESSABLE_CONTENT: {
            "description": "no `Idempotency-Key` header: each send would take a claim"
        },
        status.HTTP_503_SERVICE_UNAVAILABLE: {
            "description": (
                "Temporal is unreachable (`temporal-unavailable`), or the withdrawal is "
                "still being taken (`command-still-accepting`): send it again with the "
                "same `Idempotency-Key` after `Retry-After` seconds"
            )
        },
    },
)
async def withdraw_job(
    job_id: JobIdPath,
    request: Request,
    render: RenderDep,
    idempotency_key: IdempotencyKey = None,
) -> JobStatus:
    if idempotency_key is None:
        # Without a key a re-send would take a second claim, another caller's.
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "withdrawing a render needs an Idempotency-Key header",
        )
    with submit_problems():
        try:
            job = await render.withdraw(job_id, request_id=idempotency_key)
        except JobNotFoundError:
            raise ApiError(status.HTTP_404_NOT_FOUND, f"no job with id {job_id!r}") from None
    view = _job_status(job, request.url_for("get_job_preview", job_id=job_id).path)
    view.queue_position = await asyncio.to_thread(render.store.queue_position, job)
    return view


#: A done job's plate cut, which never changes: the piece its 3MF is in is keyed by
#: its content. A done job's views use it too (#9510).
PLATE_GLB_CACHE_CONTROL = "private, max-age=86400, immutable"
#: The most bytes of plate cuts this process keeps (#2913): the plate picker invites
#: switching back and forth, and each cut re-reads and re-cuts the whole 3MF.
PLATE_GLB_CACHE_BYTES = 64 * 1024 * 1024


class _PlateCache:
    """The most recently cut plates, least recently used out first, up to a byte cap."""

    def __init__(self, max_bytes: int) -> None:
        self.max_bytes = max_bytes
        self._items: OrderedDict[tuple[str, int], bytes] = OrderedDict()
        self._size = 0

    def get(self, key: tuple[str, int]) -> bytes | None:
        data = self._items.get(key)
        if data is not None:
            self._items.move_to_end(key)
        return data

    def put(self, key: tuple[str, int], data: bytes) -> None:
        if len(data) > self.max_bytes or key in self._items:
            return
        self._items[key] = data
        self._size += len(data)
        while self._size > self.max_bytes:
            _, dropped = self._items.popitem(last=False)
            self._size -= len(dropped)


_PLATE_GLBS = _PlateCache(PLATE_GLB_CACHE_BYTES)


@router.get(
    "/jobs/{job_id}/preview.glb",
    response_class=FileResponse,
    responses={200: {"content": {GLB_MEDIA_TYPE: {}}}},
    summary="Render job preview mesh",
    description=(
        "The render's preview mesh, every plate at once; with `plate`, that one plate of "
        "its 3MF, where the file places it (#2731: the preview's plate picker, as an "
        "output's `preview.glb?plate=` is). 404 for a plate the render lacks."
    ),
)
async def get_job_preview(
    job_id: JobIdPath,
    render: RenderDep,
    paths: PathsDep,
    state: StateDep,
    budget: ReadBudgetDep,
    plate: Annotated[int | None, Query(ge=1)] = None,
) -> Response:
    job = await asyncio.to_thread(require_job, render, job_id)
    if job.result is None:
        raise ApiError(
            status.HTTP_404_NOT_FOUND, f"job {job_id!r} is {job.state} and has no preview"
        )
    await materialize_result(state.store.blobs, job.result)
    if plate is not None:
        key = (job.result.model_3mf, plate)
        data = _PLATE_GLBS.get(key)
        if data is None:
            model = result_file(state.store.blobs, paths.root, job.result.model_3mf)
            try:
                payload = await asyncio.to_thread(model.read_bytes)
            except FileNotFoundError:
                raise ApiError(
                    status.HTTP_404_NOT_FOUND, f"the 3MF of job {job_id!r} is gone"
                ) from None
            try:
                data = await asyncio.to_thread(plate_glb, payload, plate, budget)
            except NoSuchPlateError as error:
                raise ApiError(status.HTTP_404_NOT_FOUND, str(error)) from None
            except UnreadableObjectsError as error:
                raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
            except ReadOutOfMemoryError as error:
                # #2767: refused as an output's plate is (outputs.py), not a 500.
                raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
            _PLATE_GLBS.put(key, data)
        # A done job's result never changes, so the browser keeps the cut too (#2913).
        return Response(
            data, media_type=GLB_MEDIA_TYPE, headers={"Cache-Control": PLATE_GLB_CACHE_CONTROL}
        )
    preview = result_file(state.store.blobs, paths.root, job.result.preview_glb)
    if not preview.is_file():
        raise ApiError(status.HTTP_404_NOT_FOUND, f"the preview for job {job_id!r} is gone")
    return FileResponse(preview, media_type=GLB_MEDIA_TYPE)


@router.get(
    "/models/{slug}/diagnostics",
    response_model=ModelDiagnostics,
    summary="Diagnostics of the latest render",
    description=(
        "OpenSCAD's warnings and errors, with the file and line each names, from the "
        "model's most recently settled render (done or failed). A 404 when no render of "
        "it is on record: jobs are kept for `SCADBUDDY_JOB_TTL` (forever when it is 0)."
    ),
)
async def get_model_diagnostics(
    slug: SlugPath,
    catalogue: CatalogueDep,
    render: RenderDep,
    paths: PathsDep,
    libraries: LibrariesDep,
) -> ModelDiagnostics:
    require_model_exists(catalogue, slug)
    # Reads every job file on the PVC; off the loop.
    job = await asyncio.to_thread(render.store.latest_finished, slug)
    if job is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no finished render of {slug!r} is on record")
    # A missing library file says which library to pin, against the pins of now (#8638).
    diagnostics = await asyncio.to_thread(
        with_pin_fixes,
        job.diagnostics,
        missing_of,
        partial(pin_fixer, slug, catalogue, paths, libraries),
    )
    return ModelDiagnostics(
        job_id=job.id,
        status=job.state,
        model_version=job.model_version,
        finished_at=job.finished_at,
        error=job.error,
        diagnostics=diagnostics,
        diagnostics_dropped=job.diagnostics_dropped,
    )


class ViewOverBudgetError(Exception):
    """A preview with more triangles than the read budget allows."""


def draw_view(
    glb: Path,
    view: ViewName,
    size: int,
    camera: Camera | None,
    budget: ReadBudget | None = None,
) -> bytes | None:
    """``glb`` drawn from ``view``, or None when it holds no geometry. With ``budget``,
    a preview past its triangle limit is :class:`ViewOverBudgetError` before any mesh
    is loaded, and running out of memory is :class:`ReadOutOfMemoryError`."""
    if budget is not None:
        limit = budget.limit("max_triangles")
        if limit is not None and (count := glb_triangles(glb)) > limit:
            raise ViewOverBudgetError(
                budget.refusal("max_triangles", f"has {count:,} triangles", subject="the preview")
            )
    try:
        parts = read_glb(glb)
        return render_view(parts, view, size, camera) if parts else None
    except MemoryError:
        if budget is None:
            raise
        raise ReadOutOfMemoryError from None


async def preview_view(
    glb: Path,
    view: ViewName,
    size: int,
    *,
    config: Config,
    owner: str,
    camera: Camera | None = None,
    budget: ReadBudget | None = None,
    headers: dict[str, str] | None = None,
) -> Response:
    """``glb`` drawn from ``view`` as a PNG, with the plate cover's rasteriser, sent
    with ``headers`` (``Cache-Control: no-store`` without them).

    Off the loop and under the render budget, for the reasons `plate_thumbnails`
    gives: it is seconds of numpy on a large mesh, and has no child to kill. With
    ``budget``, a preview past it is a 422, as the plate GLB route's read is.
    """
    if not await asyncio.to_thread(glb.is_file):
        raise ApiError(status.HTTP_404_NOT_FOUND, f"the preview for {owner} is gone")
    try:
        png = await asyncio.wait_for(
            asyncio.to_thread(draw_view, glb, view, size, camera, budget),
            timeout=config.render_timeout,
        )
    except (ViewOverBudgetError, ReadOutOfMemoryError) as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
    except TimeoutError:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            f"drawing the {view} view took longer than {config.render_timeout:g}s",
        ) from None
    if png is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"the preview for {owner} has no geometry")
    return Response(
        png, media_type=PNG_MEDIA_TYPE, headers=headers or {"Cache-Control": "no-store"}
    )


@router.get(
    "/jobs/{job_id}/views/{view}.png",
    response_class=Response,
    responses={
        200: {"content": {PNG_MEDIA_TYPE: {}}},
        304: {"description": "The view named by `If-None-Match` is still current"},
    },
    summary="Render job preview from a named view or a camera",
    description=(
        "The job's preview mesh drawn from `view` (iso, front, back, left, right, top, "
        "bottom) as a shaded PNG, so the geometry can be checked without a 3D viewer. "
        "`azimuth`, `elevation`, `zoom` and `target_*` turn and frame it further: an angle "
        "left out is the named view's, so `front` with `elevation=30` looks down at 30 "
        "degrees from the front. A done job's view never changes: it is sent with an "
        "`ETag` and kept by the browser, and a matching `If-None-Match` is a 304. The "
        "preview is read under the read budget (`?max_triangles=`), a 422 past it."
    ),
)
async def get_job_view(
    job_id: JobIdPath,
    view: ViewName,
    request: Request,
    render: RenderDep,
    paths: PathsDep,
    config: ConfigDep,
    state: StateDep,
    budget: ReadBudgetDep,
    camera: ViewCamera,
    size: ViewSize = PLATE_PNG_SIZE,
) -> Response:
    job = await asyncio.to_thread(require_job, render, job_id)
    if job.result is None:
        raise ApiError(
            status.HTTP_404_NOT_FOUND, f"job {job_id!r} is {job.state} and has no preview"
        )
    headers = None
    if job.state == "done":
        drawn = f"{VIEW_RENDERER_VERSION}|{job.result.preview_glb}|{view}|{size}|{camera!r}"
        etag = f'"{hashlib.sha256(drawn.encode()).hexdigest()}"'
        headers = {"Cache-Control": PLATE_GLB_CACHE_CONTROL, "ETag": etag}
        if etag_matches(request.headers.get("if-none-match"), etag):
            return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=headers)
    await materialize_result(state.store.blobs, job.result)
    return await preview_view(
        result_file(state.store.blobs, paths.root, job.result.preview_glb),
        view,
        size,
        config=config,
        owner=f"job {job_id!r}",
        camera=camera,
        budget=budget,
        headers=headers,
    )


class MigrateInputsRequest(BaseModel):
    inputs: dict[str, Any]
    #: The template revision to migrate for, as the render route takes it; the live
    #: template by default.
    version: str | None = Field(default=None, pattern=COMMIT_ID_PATTERN)


@router.post(
    "/models/{slug}/inputs/migrate",
    response_model=MigrateResult,
    summary="Migrate saved inputs",
    responses={
        status.HTTP_413_CONTENT_TOO_LARGE: {"description": "the inputs are too large to carry"},
        status.HTTP_503_SERVICE_UNAVAILABLE: {"description": "the render service is unavailable"},
        status.HTTP_504_GATEWAY_TIMEOUT: {"description": "the migration ran out of time"},
    },
)
async def migrate_inputs(
    slug: SlugPath,
    body: MigrateInputsRequest,
    render: RenderDep,
    catalogue: CatalogueDep,
    history: HistoryDep,
) -> MigrateResult:
    """Bring saved inputs up to the template's `INPUTS_VERSION` (§8.2)."""
    # 404 for an unknown template, as `get_model`. Off the loop: it reads the row, the
    # files and git (#7317 Task 7 review M5).
    record = await asyncio.to_thread(require_model, catalogue, slug)
    v = body.inputs.get("v", 0)
    if record.pipeline is None and record.pipeline_raw is None:
        # No pipeline, so no `migrate` to run, at any revision: the inputs are as they are.
        current = v if isinstance(v, int) else 0
        return MigrateResult(inputs=body.inputs, from_version=current, to_version=current)
    if body.version is None and isinstance(v, int) and v == record.inputs_version:
        # Already current: no worker.
        return MigrateResult(inputs=body.inputs, from_version=v, to_version=v)
    version = await _resolve_version(history, slug, body.version)
    try:
        return await render.migrate_inputs(slug, body.inputs, version=version)
    except InputsError as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None


#: The header naming a breakdown's tiles, row by row.
COLOURS_HEADER = "X-ScadBuddy-Colours"
#: The header giving the breakdown grid's width in tiles, so a caller reads the
#: layout rather than working it out again (#750 review).
COLUMNS_HEADER = "X-ScadBuddy-Colour-Columns"


def _draw_breakdown(
    glb: Path,
    view: ViewName,
    size: int,
    order: list[str],
    deadline: float,
    camera: Camera | None,
) -> ColourBreakdown | None:
    parts = read_glb(glb)
    if not parts:
        return None
    return render_colour_breakdown(parts, view, size, order, deadline=deadline, camera=camera)


@router.get(
    "/jobs/{job_id}/colours.png",
    response_class=Response,
    responses={
        200: {
            "content": {PNG_MEDIA_TYPE: {}},
            "headers": {
                COLOURS_HEADER: {
                    "description": "The tiles' colours, comma-separated, row by row",
                    "schema": {"type": "string"},
                },
                COLUMNS_HEADER: {
                    "description": "Tiles per row of the grid",
                    "schema": {"type": "integer"},
                },
            },
        }
    },
    summary="Render job preview, one tile per colour",
    description=(
        "The job's preview mesh drawn once per colour from `view`, in a near-square grid: "
        "on each tile that colour's parts are in their colour and every other part in "
        "light grey, so a vision model can check which colour goes where (#252). "
        f"`{COLOURS_HEADER}` names the tiles, row by row, in the job's `colors` "
        f"(extruder) order, and `{COLUMNS_HEADER}` how many are in a row. At "
        "most 16 colours (422 above). The camera parameters are the view route's."
    ),
)
async def get_job_colours(
    job_id: JobIdPath,
    render: RenderDep,
    paths: PathsDep,
    config: ConfigDep,
    state: StateDep,
    camera: ViewCamera,
    view: ViewName = "iso",
    size: Annotated[
        int,
        Query(ge=MIN_VIEW_SIZE, le=MAX_BREAKDOWN_TILE_SIZE, description="Edge of each tile"),
    ] = BREAKDOWN_TILE_SIZE,
) -> Response:
    job = await asyncio.to_thread(require_job, render, job_id)
    if job.result is None:
        raise ApiError(
            status.HTTP_404_NOT_FOUND, f"job {job_id!r} is {job.state} and has no preview"
        )
    await materialize_result(state.store.blobs, job.result)
    glb = result_file(state.store.blobs, paths.root, job.result.preview_glb)
    if not glb.is_file():
        raise ApiError(status.HTTP_404_NOT_FOUND, f"the preview for job {job_id!r} is gone")
    # Off the loop and bounded, as `preview_view`: one raster per colour. The wait
    # cannot stop the thread, so the thread stops itself at the same deadline.
    deadline = time.monotonic() + config.render_timeout
    try:
        drawn = await asyncio.wait_for(
            asyncio.to_thread(
                _draw_breakdown, glb, view, size, job.result.colors, deadline, camera
            ),
            timeout=config.render_timeout,
        )
    except TimeoutError:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            f"drawing the breakdown took longer than {config.render_timeout:g}s",
        ) from None
    except ValueError as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
    if drawn is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"the preview for job {job_id!r} has no geometry")
    return Response(
        drawn.png,
        media_type=PNG_MEDIA_TYPE,
        headers={
            "Cache-Control": "no-store",
            COLOURS_HEADER: ",".join(drawn.colours),
            COLUMNS_HEADER: str(drawn.columns),
        },
    )
