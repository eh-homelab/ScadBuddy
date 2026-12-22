"""The print dialog's background slice (#2169): what the choices on screen would print.

The dialog reslices after a change settles. The slice goes through the run's own path
(:func:`~scadbuddy.bambuddy.print_run.prepare_run` and
:func:`~scadbuddy.bambuddy.print_run.plan_run`): the same copy is laid out and uploaded
(``ensure_uploaded`` reuses one Bambuddy already has), the same presets are resolved,
and the same plate is sliced. Nothing is queued. Each slice is recorded
(``print_preview_slices``), and a run with the same copy and presets queues it rather
than slicing again (:func:`reusable_slice`), so the slice shown is the one printed.

A slice of the same copy and presets that already finished is answered again rather
than sliced twice, so going back to an earlier choice costs nothing. Bambuddy's job ids
are not durable (they restart from 1 with Bambuddy), so a recorded job is reused or read
only while Bambuddy still says it slices the recorded file, was created when it was,
and made a sliced file that is still there under the name it made it with.
"""

from __future__ import annotations

import asyncio
import logging
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import aclosing
from datetime import timedelta
from typing import TYPE_CHECKING, Literal

from fastapi import status
from pydantic import BaseModel, Field
from temporalio.client import Client

from scadbuddy.bambuddy import toolpath
from scadbuddy.bambuddy.catalogue import Catalogue
from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.dispatch import ReuseSlice, SlicePlan, slice_request
from scadbuddy.bambuddy.filaments import FilamentWarning
from scadbuddy.bambuddy.models import PrinterStatus, SliceJob
from scadbuddy.bambuddy.nozzle_plan import NozzlePlan
from scadbuddy.bambuddy.prime_tower import object_conflict_warning
from scadbuddy.bambuddy.print_run import (
    NATIVE_SLICER_UNAVAILABLE,
    PlannedRun,
    PlatePlan,
    PreparedPlates,
    PrintRunRequest,
    RunRoute,
    plan_run,
    prepare_run,
)
from scadbuddy.bambuddy.print_source import PrintSource, bambuddy_client
from scadbuddy.bambuddy.uploads import BambuddyUploadStore, PreviewSlice
from scadbuddy.core.problems import ApiError
from scadbuddy.filament.models import EffectivePreset, SbSpools
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.operations.kinds import await_to_end
from scadbuddy.print_library.reads import LibraryReads, reads_for
from scadbuddy.slicing import slice_info
from scadbuddy.slicing.catalogue import catalogue_for
from scadbuddy.slicing.profiles import ProfileError, ProfileImageError
from scadbuddy.slicing.start import NativeSliceStarter, start_native_slice
from scadbuddy.slicing.store import NativeSliceStore, SliceSubjectError

if TYPE_CHECKING:
    # `filament.inventory` reads Postgres; the type only here, as `print_run` takes it.
    from scadbuddy.filament.inventory import SbSpoolReads

logger = logging.getLogger(__name__)

#: A sliced file past this is not read for its filament changes.
MAX_SLICED_BYTES = 128 * 1024 * 1024


class PreviewStarted(BaseModel):
    """A background slice under way, or one already finished for these choices."""

    job_id: int
    plate_id: int
    nozzle_plan: NozzlePlan | None = None
    #: Who slices it: ``native`` is a `native_slices` row's id, read with
    #: ``?slicer=native`` (plan 2026-10-16 Task 12).
    slicer: Literal["bambuddy", "native"] = "bambuddy"


class PreviewSlot(BaseModel):
    slot_id: int
    grams: float | None = None
    #: The side the slicer put it on: the rack's (right) or the other (left).
    side: Literal["L", "R"] | None = None


class SlicePreview(BaseModel):
    """What a background slice came to, or how far it has got."""

    job_id: int
    status: str
    failure: str | None = None
    print_time_seconds: float | None = None
    filament_used_g: float | None = None
    slots: list[PreviewSlot] = Field(default_factory=list)
    #: Filament loads after the first: each is a purge (``M620 S<n>A`` in the G-code).
    #: ``None`` when the sliced file could not be read.
    filament_changes: int | None = None
    #: A native slice's total percent while it runs; ``None`` before its first beat.
    progress: int | None = None
    #: A running native slice: True while its prepare activity is pending (the slicer's
    #: own step; the file's mesh repair is over before the slice is started,
    #: `send._laid_out_for`), False while it slices or records. None when the read
    #: cannot say (`slicing.start.SliceState`), and for Bambuddy's slicer.
    preparing: bool | None = None
    warnings: list[str] = Field(default_factory=list)
    #: ScadBuddy's structured reading of the slice's ``failure`` (#6732): one
    #: ``object-conflict`` for the plate when the slicer refused it with "Object
    #: conflicts were detected" (`prime_tower.object_conflict_warning`). For a completed
    #: native slice (#10165), ``warnings`` as warnings that name the plate: a prepare
    #: warning under its own kind (`filaments.PREPARE_WARNING_KINDS`), every other text
    #: as ``slicer`` (`filaments.slicer_warnings`).
    slice_warnings: list[FilamentWarning] = Field(default_factory=list)
    slicer: Literal["bambuddy", "native"] = "bambuddy"
    #: #265: the API process follows this running slice and publishes its next change on
    #: ``preview-slice:<slicer>:<job id>`` (`preview_follow/follows.py`). False when it
    #: does not (too many slices followed at once): the caller then reads on a timer.
    #: None from a read that does not say (not through the route).
    followed: bool | None = None


def failure_warnings(failure: str | None, plate_id: int) -> list[FilamentWarning]:
    """:attr:`SlicePreview.slice_warnings` for a slice of ``plate_id`` that ended with
    ``failure``, on either slicer."""
    warning = object_conflict_warning(failure, plate_id)
    return [] if warning is None else [warning]


async def planned_slice(
    client: BambuddyClient | None,
    source: PrintSource,
    settings: StoredSettings,
    request: PrintRunRequest,
    native: NativeSliceStarter | None,
    *,
    route: RunRoute | None = None,
    title: str | None = None,
    sb: SbSpools | None = None,
    reads: SbSpoolReads | None = None,
    slot_presets: Mapping[int, Sequence[EffectivePreset]] | None = None,
    slot_colours: Mapping[int, str] | None = None,
) -> PlannedRun:
    """:func:`planned_for_printer`'s plan."""
    planned, _ = await planned_for_printer(
        client,
        source,
        settings,
        request,
        native,
        route=route,
        title=title,
        sb=sb,
        reads=reads,
        slot_presets=slot_presets,
        slot_colours=slot_colours,
    )
    return planned


async def planned_for_printer(
    client: BambuddyClient | None,
    source: PrintSource,
    settings: StoredSettings,
    request: PrintRunRequest,
    native: NativeSliceStarter | None,
    *,
    route: RunRoute | None = None,
    title: str | None = None,
    sb: SbSpools | None = None,
    reads: SbSpoolReads | None = None,
    slot_presets: Mapping[int, Sequence[EffectivePreset]] | None = None,
    slot_colours: Mapping[int, str] | None = None,
) -> tuple[PlannedRun, PrinterStatus | None]:
    """The run's own layout, upload and presets for ``request``, never into a project.
    ``slot_presets`` and ``slot_colours`` are
    :func:`~scadbuddy.bambuddy.print_run.plan_run`'s.

    On a native ``route`` (plan 2026-10-18 D2) it is the native run's plan, with no
    Bambuddy call (``client`` is ``None``, D3): its copy goes where the run's would with
    no folder chosen, the ``title``'s template folder, so a run of the same choices
    queues this slice (#2169). ``sb`` is the SB spool in each tray and their presets
    (#6262), read as the run's plan reads them (`filament/inventory.py`
    `read_sb_spools`), so it resolves as `/check` judges and as the run will. With no
    ``sb`` (a read that failed, or a quote's preview until #6262 Task 9) it plans on the
    trays alone. On Bambuddy's path the choices are the SB spools ``reads`` reads, as the
    run's (#6262 Task 7).

    With the plan comes the printer's status as the plan read it (``None`` when it could
    not be read), which is not part of the plan a run records."""
    if source.is_sliced:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "This file is sliced already, so there is nothing to slice: it prints as it is.",
        )
    request = request.model_copy(update={"project_id": None, "folder_id": None})
    lan = route is not None and route.native
    catalogue = None
    if lan:
        if native is None:
            raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, NATIVE_SLICER_UNAVAILABLE)
        profiles = native.profiles

        async def presets() -> Catalogue:
            return await catalogue_for(None, native=profiles)

        catalogue = presets
    prepared = await prepare_run(
        client,
        source,
        settings,
        request,
        refuse_manual_pick=False,
        native=source.native if lan else None,
        catalogue=catalogue,
        route=route,
    )
    plates = PreparedPlates.of(prepared)
    if lan:
        # The check's mark of a native run, which the plan keys on.
        plates = plates.model_copy(update={"lan_start": True})
    # It slices to show the toolpath: no earlier slice is looked up (#2691 review).
    planned = await plan_run(
        client,
        source,
        settings,
        request,
        plates,
        reuse_slices=False,
        native=native,
        title=title,
        held=sb if lan else None,
        presets=sb if lan else None,
        reads=reads,
        slot_presets=slot_presets,
        slot_colours=slot_colours,
    )
    if not planned.plates:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, "There is no plate to slice.")
    return planned, prepared.printer_status


async def _start_plate(
    client: BambuddyClient | None,
    settings: StoredSettings,
    uploads: BambuddyUploadStore,
    planned: PlannedRun,
    plate: PlatePlan,
    *,
    subject: str,
    native: NativeSliceStarter | None,
    native_slices: NativeSliceStore | None,
    temporal: Client | None,
    native_reads: LibraryReads | None,
    fresh: bool = False,
) -> PreviewStarted:
    """One planned plate's background slice, recorded for ``subject``: a finished one of
    the same copy and presets answered again rather than sliced twice, unless ``fresh``
    (the dialog's Reslice, #4433) asks for a new slice on either slicer."""
    if plate.plan is None:
        # Only a sliced file's plates have no plan, and those are refused above; said
        # rather than asserted, which python -O strips (#2691 review).
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "This plate prints a file sliced already, so there is nothing to slice.",
        )
    if settings.slicer_backend == "native":
        return await _start_native(
            planned.library_file_id,
            plate.plan,
            plate.plate_id,
            planned.nozzle_plan,
            client,
            subject=subject,
            native=native,
            native_slices=native_slices,
            temporal=temporal,
            native_reads=native_reads,
            fresh=fresh,
        )
    client = bambuddy_client(client)
    key = slice_request(plate.plan, plate.plate_id).preset_key
    # A fresh slice is recorded as the newest, so a run of these choices queues it.
    job_id = None if fresh else await reusable_slice(client, uploads)(planned.library_file_id, key)
    if job_id is None:
        plan = plate.plan

        async def slice_and_record() -> int:
            accepted = await client.slice(
                planned.library_file_id, slice_request(plan, plate.plate_id)
            )
            # What Bambuddy says of the job now, so a job of the same id after a restart
            # of Bambuddy's is never taken for this one.
            job = await client.slice_job(accepted.job_id)
            await uploads.record_preview(
                PreviewSlice(
                    job_id=accepted.job_id,
                    subject=subject,
                    library_file_id=planned.library_file_id,
                    preset_key=key,
                    plate_id=plate.plate_id,
                    job_created=job.created_at,
                )
            )
            return accepted.job_id

        # Run to the end even when cancelled (#5445): a job Bambuddy accepted but no
        # row records cannot be reused, so the next attempt would slice it again.
        job_id = await await_to_end(asyncio.ensure_future(slice_and_record()))
    return PreviewStarted(job_id=job_id, plate_id=plate.plate_id, nozzle_plan=planned.nozzle_plan)


async def start_preview(
    client: BambuddyClient | None,
    source: PrintSource,
    settings: StoredSettings,
    uploads: BambuddyUploadStore,
    request: PrintRunRequest,
    *,
    subject: str,
    native: NativeSliceStarter | None = None,
    native_slices: NativeSliceStore | None = None,
    temporal: Client | None = None,
    native_reads: LibraryReads | None = None,
    route: RunRoute | None = None,
    title: str | None = None,
    fresh: bool = False,
    sb: SbSpools | None = None,
    reads: SbSpoolReads | None = None,
) -> PreviewStarted:
    """Lay out, upload and slice what ``request`` would print, as the run does, and
    record the slice for ``subject``; the first plate when every plate prints.
    ``fresh`` (#4433) slices again even when a finished slice of the same could answer.

    The copy goes to the inbox even when a project is chosen: the dialog slices on every
    change, and a copy filed in a project's folder is that project's record, never
    removed (#317), so trying spools would fill the project. A print into the project
    then slices its own copy."""
    planned = await planned_slice(
        client, source, settings, request, native, route=route, title=title, sb=sb, reads=reads
    )
    return await _start_plate(
        client,
        settings,
        uploads,
        planned,
        planned.plates[0],
        subject=subject,
        native=native,
        native_slices=native_slices,
        temporal=temporal,
        native_reads=native_reads,
        fresh=fresh,
    )


async def start_preview_plates(
    client: BambuddyClient | None,
    source: PrintSource,
    settings: StoredSettings,
    uploads: BambuddyUploadStore,
    request: PrintRunRequest,
    *,
    subject: str,
    native: NativeSliceStarter | None = None,
    native_slices: NativeSliceStore | None = None,
    temporal: Client | None = None,
    native_reads: LibraryReads | None = None,
    route: RunRoute | None = None,
    title: str | None = None,
    sb: SbSpools | None = None,
    reads: SbSpoolReads | None = None,
    slot_presets: Mapping[int, Sequence[EffectivePreset]] | None = None,
    slot_colours: Mapping[int, str] | None = None,
) -> list[PreviewStarted]:
    """:func:`start_preview` for every plate the source lays out (#4250 Ruling 2): a
    quote is the whole output's price, so ``request``'s ``plate_id``, ``plate_ids`` and
    ``all_plates`` are ignored and every plate is planned and sliced, each recorded for
    ``subject`` as the dialog records its one, on either slicer. One started slice per
    plate, in plate order. A plate that fails to start leaves the earlier plates'
    records to the preview sweeps, as the dialog leaves its own. A storefront price names
    a filament that is not loaded (#6574): each slot in ``slot_presets`` has no spool and
    is sliced with its filament type's preset in the file's own colour for the slot, or in
    its ``slot_colours`` entry, by slot id (#6710)."""
    every = request.model_copy(update={"all_plates": True, "plate_ids": None, "plate_id": 1})
    planned = await planned_slice(
        client,
        source,
        settings,
        every,
        native,
        route=route,
        title=title,
        sb=sb,
        reads=reads,
        slot_presets=slot_presets,
        slot_colours=slot_colours,
    )
    return [
        await _start_plate(
            client,
            settings,
            uploads,
            planned,
            plate,
            subject=subject,
            native=native,
            native_slices=native_slices,
            temporal=temporal,
            native_reads=native_reads,
        )
        for plate in planned.plates
    ]


async def _start_native(
    library_file_id: int,
    plan: SlicePlan,
    plate_id: int,
    nozzle_plan: NozzlePlan | None,
    client: BambuddyClient | None,
    *,
    subject: str,
    native: NativeSliceStarter | None,
    native_slices: NativeSliceStore | None,
    temporal: Client | None,
    native_reads: LibraryReads | None,
    fresh: bool = False,
) -> PreviewStarted:
    """The laid-out copy sliced by `SliceWorkflow` (Ruling C1: this only starts it; every
    byte moves on the ``library`` queue). Its ``job_id`` is the `native_slices` row's."""
    missing = [
        name
        for name, value in (
            ("Bambu Studio's profiles", native),
            ("the native slice store", native_slices),
            ("a Temporal client", temporal),
        )
        if value is None
    ]
    if native is None or native_slices is None or temporal is None:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            f"the native slicer is not set up here: {', '.join(missing)}",
        )
    # The copy named by its bytes as well as its id (review M6): its library's own
    # ``file_hash``, read where `reads_for` reads it.
    copy = await reads_for(library_file_id, client, native_reads).library_file(library_file_id)
    try:
        row = await start_native_slice(
            temporal,
            native_slices,
            native,
            library_file_id=library_file_id,
            plan=plan,
            plate_id=plate_id,
            subject=subject,
            client=client,
            copy_sha256=copy.file_hash,
            fresh=fresh,
        )
    except ProfileImageError as error:
        # The image's tree, not the plan (review N-b).
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, str(error)) from None
    except ProfileError as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
    except SliceSubjectError as error:
        raise ApiError(status.HTTP_409_CONFLICT, str(error)) from None
    return PreviewStarted(
        job_id=row.id, plate_id=plate_id, nozzle_plan=nozzle_plan, slicer="native"
    )


def _same_job(job: SliceJob, row: PreviewSlice) -> bool:
    """Whether Bambuddy's job is still the slice ``row`` recorded. Bambuddy keeps its
    jobs in memory and numbers them from 1 again after a restart
    (``backend/app/api/routes/slice_jobs.py``: "the in-memory slice-job dispatcher"),
    so the id alone does not say: the file it slices and the time Bambuddy created it
    must be the ones recorded."""
    return (
        row.job_created is not None
        and job.created_at == row.job_created
        and job.source_id == row.library_file_id
    )


async def _still_sliced(
    client: BambuddyClient, uploads: BambuddyUploadStore, row: PreviewSlice
) -> SliceJob | None:
    """Bambuddy's job for ``row`` while it is still that slice, and once completed, its
    sliced file still the one it made; else ``None``, and a row that no longer
    describes its job is retired, for :func:`sweep_preview_slices`."""
    try:
        job = await client.slice_job(row.job_id)
    except ApiError:
        # Expired or gone with a restart: nothing to reuse or read.
        await uploads.retire_preview(row.id or 0)
        return None
    if not _same_job(job, row):
        await uploads.retire_preview(row.id or 0)
        return None
    if job.status != "completed":
        return job
    sliced = job.result.library_file_id if job.result else None
    if sliced is None or (row.sliced_file_id is not None and sliced != row.sliced_file_id):
        await uploads.retire_preview(row.id or 0)
        return None
    try:
        made = await client.library_file(sliced)
    except ApiError:
        # The sliced file was deleted.
        await uploads.retire_preview(row.id or 0)
        return None
    name = job.result.name if job.result else None
    if name is not None and made.filename != name:
        # Another file under the id of the one the job made.
        await uploads.retire_preview(row.id or 0)
        return None
    if row.sliced_file_id is None and row.id is not None:
        await uploads.preview_sliced(row.id, sliced, name)
    return job


async def preview_job(
    client: BambuddyClient, uploads: BambuddyUploadStore, job_id: int, subject: str
) -> SliceJob:
    """Bambuddy's job for background slice ``job_id`` of ``subject`` while it is still
    that slice (#4250: a quote follows its plates with this); 404 once it is not."""
    row = await uploads.preview(job_id, subject)
    job = await _still_sliced(client, uploads, row) if row is not None else None
    if job is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"there is no background slice {job_id}")
    return job


def reusable_slice(
    client: BambuddyClient, uploads: BambuddyUploadStore, *, printing: bool = False
) -> ReuseSlice:
    """A finished background slice of this copy with these presets that Bambuddy's
    job still describes and whose sliced file it still has, newest first; ``None``
    when there is none (#2169), and the run slices again. ``printing``: a run queues
    it, so it is marked printed, and the sweep never removes its sliced file."""

    async def find(library_file_id: int, preset_key: str) -> int | None:
        for row in await uploads.previews_for(library_file_id, preset_key):
            job = await _still_sliced(client, uploads, row)
            if job is None or job.status != "completed":
                continue
            if printing and not await uploads.claim_preview(row.id or 0):
                continue
            return row.job_id
        return None

    return find


async def read_preview(
    client: BambuddyClient, uploads: BambuddyUploadStore, job_id: int, subject: str
) -> SlicePreview:
    """How background slice ``job_id`` for ``subject`` stands, and once finished,
    what it came to."""
    row = await uploads.preview(job_id, subject)
    job = await _still_sliced(client, uploads, row) if row is not None else None
    if row is None or job is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"there is no background slice {job_id}")
    answer = SlicePreview(
        job_id=job_id,
        status=str(job.status),
        failure=job.failure,
        slice_warnings=failure_warnings(job.failure, row.plate_id),
    )
    sliced = job.result.library_file_id if job.result else None
    if job.status != "completed" or job.result is None or sliced is None:
        return answer
    answer.print_time_seconds = job.result.print_time_seconds
    requirements = await client.filament_requirements(sliced, plate_id=row.plate_id)
    answer.slots = [
        PreviewSlot(
            slot_id=need.slot_id,
            grams=need.used_grams or None,
            side=None if need.group is None else ("R" if need.group.on_rack else "L"),
        )
        for need in requirements.filaments
        if need.used_in_plate
    ]
    answer.filament_used_g = _total_grams(answer.slots, job.result.filament_used_g)
    answer.filament_changes = await _filament_changes(client, sliced, row.plate_id)
    return answer


#: Toolpaths already read, newest last: a dialog's views ask for the same one again.
_TOOLPATHS: OrderedDict[tuple[int, int, str | None, int], bytes] = OrderedDict()
#: How many are kept: each is up to ~13 MB (``toolpath.MAX_SEGMENTS``).
TOOLPATHS_KEPT = 4
#: Toolpaths read at once.
TOOLPATH_READS = 2
_READING_TOOLPATHS = asyncio.Semaphore(TOOLPATH_READS)
#: How long a request waits for a turn to read before a 503.
TOOLPATH_WAIT_SECONDS = 20
#: How long a read may spend downloading the sliced file before it gives its turn up.
TOOLPATH_DOWNLOAD_SECONDS = 120
#: A slice's toolpath never changes, but its job id is reused once Bambuddy restarts.
TOOLPATH_HEADERS = {"Cache-Control": "private, no-cache", "X-Content-Type-Options": "nosniff"}


async def read_toolpath(
    client: BambuddyClient, uploads: BambuddyUploadStore, job_id: int, subject: str
) -> bytes:
    """#2072: the toolpath of finished background slice ``job_id``, encoded as
    :mod:`scadbuddy.bambuddy.toolpath` describes. 404 for no such slice, 409 while it
    is not finished, 422 when its sliced file has no G-code that can be read."""
    row = await uploads.preview(job_id, subject)
    job = await _still_sliced(client, uploads, row) if row is not None else None
    if row is None or job is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"there is no background slice {job_id}")
    sliced = job.result.library_file_id if job.result else None
    if job.status != "completed" or job.result is None or sliced is None:
        raise ApiError(status.HTTP_409_CONFLICT, f"background slice {job_id} has not finished")
    key = (row.id or 0, sliced, job.result.name, row.plate_id)
    return await cached_toolpath(key, lambda: _plate_gcode(client, sliced, row.plate_id))


ToolpathKey = tuple[int, int, str | None, int]


async def cached_toolpath(key: ToolpathKey, fetch: Callable[[], Awaitable[bytes | None]]) -> bytes:
    """The toolpath of the plate G-code ``fetch`` gives (None when there is none that
    can be read), cached under ``key``: Bambuddy's background slices and native ones share
    the cache, the turns and the parse."""
    if (cached := _TOOLPATHS.get(key)) is not None:
        _TOOLPATHS.move_to_end(key)
        return cached
    # A bounded number of reads at once, as each holds up to a 256 MB G-code while it
    # parses; a request that cannot get a turn soon is told to come back rather than
    # queue behind them, and a read whose download stalls gives its turn up.
    try:
        async with asyncio.timeout(TOOLPATH_WAIT_SECONDS):
            await _READING_TOOLPATHS.acquire()
    except TimeoutError:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE, "other toolpaths are being read; try again"
        ) from None
    # The turn is the parse's as well as the request's: a request cancelled while the
    # thread parses hands it to the thread, which gives it back when it is done (#2886).
    handed_off = False
    try:
        if (cached := _TOOLPATHS.get(key)) is not None:
            return cached
        try:
            async with asyncio.timeout(TOOLPATH_DOWNLOAD_SECONDS):
                gcode = await fetch()
        except TimeoutError:
            raise ApiError(
                status.HTTP_504_GATEWAY_TIMEOUT, "the sliced file took too long to download"
            ) from None
        if gcode is None:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "the sliced file has no G-code for this plate that can be read",
            )
        parsing = asyncio.ensure_future(asyncio.to_thread(_encode_toolpath, gcode))
        del gcode
        try:
            encoded = await asyncio.shield(parsing)
        except asyncio.CancelledError:
            parsing.add_done_callback(lambda _: _READING_TOOLPATHS.release())
            handed_off = True
            raise
        _TOOLPATHS[key] = encoded
        while len(_TOOLPATHS) > TOOLPATHS_KEPT:
            _TOOLPATHS.popitem(last=False)
        return encoded
    finally:
        if not handed_off:
            _READING_TOOLPATHS.release()


def _encode_toolpath(gcode: bytes) -> bytes:
    return toolpath.parse(gcode).encode()


def _total_grams(slots: list[PreviewSlot], reported: float | None) -> float | None:
    """The plate's filament: the sum of its slots' grams when every slot has them.
    Bambuddy's ``filament_used_g`` is the first filament's alone (#2450: 5.2 g reported
    for slots of 5.2, 5.6 and 0.3 g), so it is used only when the slots cannot say. The
    slots' grams are the sliced plate's own (``filament-requirements`` for that plate),
    never the whole file's, so their sum is this plate's need."""
    if slots and all(slot.grams is not None for slot in slots):
        return round(sum(slot.grams or 0.0 for slot in slots), 2)
    return reported


async def _filament_changes(client: BambuddyClient, sliced: int, plate_id: int) -> int | None:
    """How many times the sliced plate changes filament, read from its G-code."""
    gcode = await _plate_gcode(client, sliced, plate_id)
    if gcode is None:
        return None
    return slice_info.filament_changes(gcode)


async def _plate_gcode(client: BambuddyClient, sliced: int, plate_id: int) -> bytes | None:
    """The sliced plate's G-code (``Metadata/plate_N.gcode``); None past
    :data:`MAX_SLICED_BYTES` or when the file has none for the plate."""
    data = bytearray()
    try:
        async with aclosing(client.download_library_file(sliced)) as chunks:
            async for chunk in chunks:
                data += chunk
                if len(data) > MAX_SLICED_BYTES:
                    return None
        # One copy of the archive, not two (#2886): ``bytes`` copies it, and the
        # downloaded buffer goes before the G-code member is read beside it.
        payload = bytes(data)
        data.clear()
        return slice_info.plate_gcode(payload, plate_id)
    except ApiError as error:
        logger.info("the sliced file could not be read", extra={"error": type(error).__name__})
        return None


#: How long a background slice no run queued is kept: a dialog left open that long
#: slices again when its print starts.
PREVIEW_GRACE = timedelta(hours=6)


async def sweep_preview_slices(
    client: BambuddyClient, uploads: BambuddyUploadStore, *, grace: timedelta = PREVIEW_GRACE
) -> int:
    """Remove from Bambuddy's library the sliced files of background slices no run
    queued, once retired or past ``grace``, with their rows; a printed one's row only
    (its file is the print's). A file is removed only while it still carries the name
    its job gave it, so nothing else under a reused id goes. How many were removed."""
    removed = 0
    for row in await uploads.previews_to_sweep(grace):
        if row.id is None:
            continue
        if row.printed:
            await uploads.forget_preview(row.id)
            continue
        if not await uploads.take_preview(row.id):
            continue  # a run claimed it meanwhile
        sliced, name = row.sliced_file_id, row.sliced_name
        if sliced is None and not row.retired:
            try:
                job = await client.slice_job(row.job_id)
            except ApiError:
                continue
            if _same_job(job, row) and job.status == "completed" and job.result is not None:
                sliced, name = job.result.library_file_id, job.result.name
        if sliced is None or name is None:
            continue
        try:
            made = await client.library_file(sliced)
        except ApiError:
            continue
        if made.filename != name:
            continue
        await client.delete_library_file(sliced)
        removed += 1
    return removed
