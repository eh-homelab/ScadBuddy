"""``/api/v1/print/…`` — the print dialog's choices, and running a spool-first print.

Kept out of ``outputs.py`` because these routes are about the print dialog rather
than about an output, and only some of them are output-scoped at all. ``POST
/outputs/{id}/send`` stays in ``outputs.py``: it only uploads (#312).
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections import Counter
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AsyncExitStack, suppress
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any
from uuid import UUID

import httpx
import psycopg
from fastapi import APIRouter, Body, Depends, Path, Query, Request, Response, status
from fastapi.responses import JSONResponse, StreamingResponse
from psycopg_pool import PoolTimeout
from pydantic import BaseModel, ConfigDict, Field
from temporalio.client import WorkflowExecutionStatus, WorkflowHandle
from temporalio.common import WorkflowIDReusePolicy
from temporalio.service import RPCError

from scadbuddy.activity.component import ACTIVITY, ActivityComponent
from scadbuddy.activity.index import attribute_request
from scadbuddy.api.accepted_fixes import Amend, FixesDep
from scadbuddy.api.accepting import accepting, prefers_async
from scadbuddy.api.components import component_dep
from scadbuddy.api.deps import (
    AppState,
    CatalogueDep,
    OutputIdPath,
    OutputsDep,
    PathsDep,
    PrintCommands,
    PrintLinksDep,
    PrintProgressDep,
    PrintRunsDep,
    RunIdPath,
    SettingsStoreDep,
    SlugPath,
    StateDep,
    UploadsDep,
)
from scadbuddy.api.filament import actor as filament_actor
from scadbuddy.api.filament import tray_on_span
from scadbuddy.api.models import require_model_exists
from scadbuddy.api.operations import (
    OPERATION_RESPONSES,
    PROBLEM_SCHEMA,
    RETRY_FOLLOWS,
    STILL_ACCEPTING_PROBLEM,
    IdempotencyKey,
    operation_answer,
    run_operation,
    temporal_problems,
    temporal_refused,
    temporal_unavailable,
)
from scadbuddy.api.output_streams import attachment
from scadbuddy.api.streaming import ClosingStreamingResponse
from scadbuddy.auth.component import CallerDep
from scadbuddy.bambuddy.catalogue import (
    catalogue_name_key,
    catalogue_refresh_claim,
    kept_catalogue,
)
from scadbuddy.bambuddy.choices import (
    ChoicesView,
    choices_for_output,
    native_choices_for,
    offering_lan_printers,
    with_lan_printers,
)
from scadbuddy.bambuddy.client import MJPEG_TYPE, client_for, maybe_client
from scadbuddy.bambuddy.component import ArchiveCacheDep
from scadbuddy.bambuddy.destinations import DefaultDestination, default_destination
from scadbuddy.bambuddy.download import THREE_MF_MEDIA_TYPE
from scadbuddy.bambuddy.filament_ids import filament_material, filament_name
from scadbuddy.bambuddy.filaments import (
    MAX_PLATES,
    FilamentOptions,
    name_held_presets,
    output_choices_key,
)
from scadbuddy.bambuddy.follow import MAX_AGE
from scadbuddy.bambuddy.models import DEFAULT_ALGORITHM, RackAlgorithm
from scadbuddy.bambuddy.output_reader import LocalOutputs, OutputNaming, invalid_meta
from scadbuddy.bambuddy.pictures import scadbuddy_picture
from scadbuddy.bambuddy.preview import (
    TOOLPATH_HEADERS,
    PreviewStarted,
    SlicePreview,
    read_preview,
    read_toolpath,
)
from scadbuddy.bambuddy.print_links import JobMatches, PrintLinkStore, ScadBuddyJob
from scadbuddy.bambuddy.print_run import (
    NATIVE_SLICER_UNAVAILABLE,
    PROCESS_VALUES_QUERY,
    PrintCheck,
    PrintRunRequest,
    RunRoute,
    all_native,
    check_for_output,
    dialog_route,
    filament_options,
    filament_options_for_output,
    first_native_route,
    lan_printers,
    read_status,
    refuse_other_source,
)
from scadbuddy.bambuddy.print_source import OutputSource, PrintSource
from scadbuddy.bambuddy.printer_export import ExportSource, opening_request, printer_export
from scadbuddy.bambuddy.printers_now import (
    NOT_ASKED,
    PrintersNow,
    PrintingItems,
    job_keys,
    needs_archive_pages,
    printers_now,
    printing_items,
    with_archive_pages,
    with_camera_live,
    with_lan_print,
    with_lan_runs,
    with_scadbuddy_jobs,
)
from scadbuddy.bambuddy.progress import (
    LanRunControl,
    PrintProgress,
    from_failed_run,
    progress_for,
    queue_url,
    queued_on_bambuddy,
)
from scadbuddy.bambuddy.projects import (
    AttachResult,
    ProjectAttach,
    ProjectChoices,
    ProjectRequest,
    ProjectView,
    _destination_folders,
    describe_projects,
)
from scadbuddy.bambuddy.runs import (
    UNEXPECTED_DETAIL,
    PrintRun,
    WaitingRow,
    failure_of,
    given_run,
    newest_failure,
    read_latest,
    run_key,
)
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.bambuddy.trays import seen_trays, tray_label, unit_type
from scadbuddy.bambuddy.uploads import BambuddyUploadStore
from scadbuddy.camera.store import CameraStore
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.problems import (
    DATABASE_ERRORS,
    DATABASE_UNAVAILABLE_PROBLEM,
    PROBLEM_MEDIA_TYPE,
    ApiError,
)
from scadbuddy.dialog_reads.component import DialogReadsDep
from scadbuddy.dialog_reads.reads import DialogReads, dialog_client, maybe_dialog_client
from scadbuddy.filament.component import Filament, FilamentDep
from scadbuddy.filament.inventory import FilamentInventory, read_sb_spools, route_trays
from scadbuddy.filament.models import TrayView
from scadbuddy.filament.presets import SpoolPresetSource
from scadbuddy.filament.unknown_tray_rows import PoolUnknownTrays
from scadbuddy.library.catalogue import Catalogue
from scadbuddy.library.outputs import OutputMeta, OutputStore, download_filename, require_output
from scadbuddy.library.presets import TEMPLATE_ID_PREFIX
from scadbuddy.library.settings_store import (
    ModelPrintChoices,
    ModelProject,
    RackAlgorithmSupersededError,
    SettingsStore,
    StoredSettings,
    model_project_scope,
)
from scadbuddy.library.slugs import MAX_SLUG_LENGTH
from scadbuddy.operations.component import OperationsDep
from scadbuddy.preview_follow.component import PreviewFollowsDep
from scadbuddy.print_library.component import PrintLibrary, PrintLibraryDep
from scadbuddy.print_library.native import NativeLibrary
from scadbuddy.printer_export.files import ExportFiles, PrinterExport, export_files
from scadbuddy.printer_export.kind import PRINTER_EXPORT_KIND, printer_export_subject
from scadbuddy.printers.component import LanCommandsDep, Printers, PrintersDep
from scadbuddy.printers.hms_text import hms_texts
from scadbuddy.printers.lan_models import LanStopped
from scadbuddy.printers.progress import (
    LanProgress,
    QueuePlace,
    idle_now,
    lan_control,
    live_place,
    printing_now,
    with_live_place,
)
from scadbuddy.printers.store import PrinterStore
from scadbuddy.printers.tray_configure import TrayConfigure, configure_tray, native_catalogue
from scadbuddy.rack.component import RackUsageDep
from scadbuddy.rack.rank import Usage, rack_color, rack_positions
from scadbuddy.rack.usage import RackUsage, RackUsageStore
from scadbuddy.slicing.component import Slicing, SlicingDep
from scadbuddy.slicing.preview import (
    FreshQuery,
    SlicerQuery,
    read_native_preview,
    read_native_toolpath,
)
from scadbuddy.slicing.profiles import Profiles
from scadbuddy.slicing.start import NativeSliceStarter
from scadbuddy.workflows.commands import (
    COMMAND_ANSWER_DEADLINE,
    CONNECT_MARGIN_SECONDS,
    DESCRIBE_SECONDS,
    FAST_ACCEPT,
    RETRY_AFTER_SECONDS,
    AlreadyClosedError,
    CommandClosedError,
    CommandStillAcceptingError,
    TemporalBusyError,
    TemporalRefusedError,
    TemporalUnavailableError,
    TemporalUnreachableError,
    execution_gone,
    follow_update,
    start_command,
    temporal_failure,
)
from scadbuddy.workflows.component import FollowsDep
from scadbuddy.workflows.print_models import (
    ACCEPTED_UPDATE,
    PLATE_CLEARED_SIGNAL,
    PRINT_RUN_WORKFLOW,
    SUPPORTS_CONFIRMED_SIGNAL,
    AcceptAnswer,
    PrintRunInput,
    SourceSpec,
    lan_sequence_id,
)

logger = logging.getLogger(__name__)

#: The `request_id`s a follow URL can carry as its Update id: the web client's hex and the
#: agent's UUIDs both match. Not `.` or `..`, which a client or proxy collapses out of a
#: path as a dot segment (review #2834).
_FOLLOWABLE_ID = re.compile(r"(?!\.{1,2}$)[A-Za-z0-9_.-]+")

#: ``TemporalRefusedError``. Not "nothing was queued": some refusals come after the start
#: was persisted, and the same request sent again follows it (review #1316 4).
TEMPORAL_REFUSED_DETAIL = (
    "ScadBuddy could not start this print; its server log says why." + RETRY_FOLLOWS
)
#: ``TemporalUnreachableError``: the first connect failed, so no request was written.
TEMPORAL_UNREACHABLE_DETAIL = (
    "ScadBuddy's background service is not answering. Nothing was queued; try again shortly."
)
#: ``TemporalUnavailableError``: no answer within the bound, or ``UNAVAILABLE``. Either
#: may follow a persisted start (review #1316 (9) 1a).
TEMPORAL_DOWN_DETAIL = "ScadBuddy's background service did not answer." + RETRY_FOLLOWS
#: ``TemporalBusyError``: Temporal answered, or gRPC ended the call, so it is not "cannot
#: reach" (review #1316 (9) 1b).
TEMPORAL_BUSY_DETAIL = "ScadBuddy's background service is busy right now." + RETRY_FOLLOWS
STILL_CHECKING_DETAIL = "ScadBuddy is still checking this print. Try again to follow it."

#: What a print run's routes answer beside the 200 and 202, built from the details the
#: route sends (review #1316 (10) 3, (11) 1, (12) 2).
PRINT_RUN_PROBLEMS: dict[int | str, dict[str, Any]] = temporal_problems(
    refused=TEMPORAL_REFUSED_DETAIL,
    unreachable=TEMPORAL_UNREACHABLE_DETAIL,
    down=TEMPORAL_DOWN_DETAIL,
    busy=TEMPORAL_BUSY_DETAIL,
    still_checking=STILL_CHECKING_DETAIL,
    unexpected=UNEXPECTED_DETAIL,
    other="Any other problem. The check's refusal passes through with its own status and"
    " type (409, 422, or Bambuddy's own, such as 404 for a library file it no longer has,"
    " 502 or 504); the route's own are 404 for an unknown output and 409 for a run whose"
    " record expired.",
)


#: The registry printer a dialog read is for (#3823): on a printer a run reaches natively
#: (plan 2026-10-18 D2) the read asks nothing of Bambuddy.
PrinterQuery = Annotated[
    str | None, Query(description="The registry printer (its id) the dialog is for")
]

#: A repeated press whose run's record has expired. The route cannot tell which route
#: that run took, so the text names no queue of Bambuddy's (#10295): on a LAN run the
#: print is the printer's and ScadBuddy's own queue's.
RUN_RECORD_EXPIRED = (
    "This print ran before, and its record has expired, so ScadBuddy cannot tell whether"
    " it was sent. Check the printer and its print queue before printing again."
)

router = APIRouter(prefix="/print", tags=["print"])


class PrinterBedTypePut(BaseModel):
    """The plate to remember on the printer the path names (#83); ``null`` forgets it."""

    bed_type: str | None = Field(default=None, max_length=64)


class PrinterBedType(BaseModel):
    """The plate remembered on one printer (#83): ``printer_id`` its Bambuddy printer,
    ``printer`` its registry printer (#4971), either ``None`` when it has none."""

    printer_id: int | None = None
    printer: str | None = None
    bed_type: str | None = None


#: The largest Bambuddy printer id (``printers.bambuddy_printer_id`` is an ``integer``).
_BAMBUDDY_ID_MAX = 2**31 - 1

#: A per-printer route's path: a registry printer's id, or a Bambuddy printer's (#4971).
PrinterIdPath = Annotated[
    str,
    Path(max_length=64, description="A registry printer's id, or a Bambuddy printer's (#4971)."),
]


@dataclass(frozen=True)
class PrinterKeys:
    """Where a per-printer settings map write lands (#4971, #5167): ``key``, the
    registry printer id (``None`` for a forget with nothing to remove), ``bambuddy_id``
    and ``printer`` the printer's two ids."""

    key: str | None
    bambuddy_id: int | None
    printer: str | None


def printer_keys(store: PrinterStore, printer_id: str, *, forget: bool) -> PrinterKeys:
    """A per-printer map's key for a route's path (#5167): the registry printer id. A
    Bambuddy id is resolved to the registry printer that links it. A forget that names
    a registry id the registry no longer holds removes that key as given, so a deleted
    printer's entry can still go. A forget that names a Bambuddy id no registry printer
    links has nothing to remove. Any other unknown id is 404."""
    if printer_id.isascii() and printer_id.isdecimal():
        bambuddy_id = int(printer_id)
        linked = store.by_bambuddy_id(bambuddy_id) if bambuddy_id <= _BAMBUDDY_ID_MAX else None
        if linked is None:
            if forget:
                return PrinterKeys(None, bambuddy_id, None)
            raise ApiError(status.HTTP_404_NOT_FOUND, f"no printer {printer_id}")
        return PrinterKeys(linked.id, bambuddy_id, linked.id)
    row = store.get(printer_id)
    if row is None:
        if forget:
            return PrinterKeys(printer_id, None, None)
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no printer {printer_id}")
    return PrinterKeys(row.id, row.bambuddy_printer_id, row.id)


class PrinterRackAlgorithmPut(BaseModel):
    """How to pick this printer's rack nozzle (#836); ``null`` forgets it."""

    algorithm: RackAlgorithm | None = None
    #: Orders saves of one printer (#1216): a save with a lower version than the stored
    #: one is refused with 409, whenever it arrives. The print dialog sends a number that
    #: only grows. Omitted, the save is unordered.
    version: int | None = Field(default=None, ge=0, le=2**53 - 1)


#: A rack-algorithm save older than the printer's stored one (#1216).
RACK_ALGORITHM_SUPERSEDED_PROBLEM = "https://scadbuddy.dev/problems/rack-algorithm-superseded"


class PrinterRackAlgorithm(BaseModel):
    """The rack algorithm in force on one printer (#836): ``printer`` its registry
    printer (#4971, #5167), ``printer_id`` the Bambuddy printer it links, if any."""

    printer_id: int | None = None
    printer: str | None = None
    algorithm: RackAlgorithm


class RackSpoolUse(BaseModel):
    """One spool's settled prints on a hotend (#2170)."""

    spool_id: int | None
    label: str | None
    material: str | None
    #: ``#RRGGBB``.
    colour: str | None
    prints: int
    grams: float
    last_used_at: datetime | None


class RackHotendUsage(BaseModel):
    """What one rack position's hotend has printed (#1298), and what it is (#2170)."""

    position: int
    #: The hotend's own serial, for Settings alone (#2170, spec 2026-10-01 §7); ``null``
    #: when the printer reports none. The usage below follows it, not the position.
    serial: str | None = None
    nozzle_diameter: str
    nozzle_type: str
    high_flow: bool
    #: As the printer reports it: Bambuddy shows it as a percentage, but the H2C reports
    #: 128 for most hotends, so the panel reads a value over 100 as not reported.
    wear: int | None = None
    #: The filament it last ran: Bambu's id (``GFA00``), its profile name and material
    #: (``bambuddy.filament_ids``), and its colour as ``#RRGGBB``. ``null`` when unknown.
    filament_id: str | None = None
    filament_name: str | None = None
    filament_material: str | None = None
    filament_colour: str | None = None
    #: Every spool that ran through it, most used first (#2170).
    spools: list[RackSpoolUse] = Field(default_factory=list)
    prints: int
    print_seconds: int
    grams: float
    #: Picks whose print has not settled yet: queued, or printing (#1079).
    pending: int
    first_seen_at: datetime | None
    last_used_at: datetime | None


class PrinterRackUsage(BaseModel):
    """The recorded use of each hotend on one printer's rack now (#1298)."""

    printer_id: int
    hotends: list[RackHotendUsage]


@router.put(
    "/models/{slug}/choices",
    response_model=ModelPrintChoices,
    summary="Remember this model's printer and spools",
)
def put_model_choices(
    slug: SlugPath, body: ModelPrintChoices, store: SettingsStoreDep
) -> ModelPrintChoices:
    """The printer and spools the picker last chose for this model (#78).

    Replaces this model's entry whole; an empty body forgets it, so the picker opens on
    the auto-match again. Needs no Bambuddy: this is ScadBuddy's own preference, stored
    per slug.
    """
    settings = store.set_model_choices(slug, body)
    return settings.model_print_choices.get(slug, ModelPrintChoices())


#: A saved preset's id or a template preset's, as ``PresetIdPath`` takes them.
PRESET_ID_PATTERN = rf"^[a-z0-9-]{{1,{len(TEMPLATE_ID_PREFIX) + MAX_SLUG_LENGTH}}}$"


class RememberedModelProject(ModelProject):
    """The project one model was last filed into with one preset, or with none (#1660)."""

    #: ``null`` is the model with no preset loaded.
    preset_id: str | None = None


class ModelProjects(BaseModel):
    """Every project remembered for one model (#1660), one per preset it was filed with."""

    projects: list[RememberedModelProject] = Field(default_factory=list)


class ModelProjectPut(BaseModel):
    """The project Generate filed this model into with ``preset_id`` (#1660); a ``null``
    ``project_id`` forgets it."""

    preset_id: str | None = Field(default=None, pattern=PRESET_ID_PATTERN)
    #: The preset's name now, which Settings shows beside the entry.
    preset_name: str | None = Field(default=None, max_length=200)
    project_id: int | None = None


def _model_projects(settings: StoredSettings, slug: str) -> ModelProjects:
    prefix = model_project_scope(slug, "")
    projects: list[RememberedModelProject] = []
    for scope, project in settings.model_projects.items():
        if scope == slug:
            preset_id = None
        elif scope.startswith(prefix):
            preset_id = scope[len(prefix) :]
        else:
            continue
        projects.append(RememberedModelProject(preset_id=preset_id, **project.model_dump()))
    return ModelProjects(projects=projects)


@router.get(
    "/models/{slug}/projects",
    response_model=ModelProjects,
    summary="The projects this model was last filed into",
)
def get_model_projects(slug: SlugPath, store: SettingsStoreDep) -> ModelProjects:
    """One per preset it was generated with, and one for no preset (#1660): the Customize
    page's Project picker moves to the one for the preset in use, and Generate asks
    before filing into another. Needs no Bambuddy."""
    return _model_projects(store.load(), slug)


@router.put(
    "/models/{slug}/project",
    response_model=ModelProjects,
    summary="Remember the project this model was filed into",
)
def put_model_project(
    slug: SlugPath, body: ModelProjectPut, store: SettingsStoreDep, catalogue: CatalogueDep
) -> ModelProjects:
    """What Generate filed this model into with the preset in use (#1660); a ``null``
    project forgets it. Answers with every project remembered for the model.

    404 for a model not in the catalogue, so a stray id leaves no entry nobody can
    trace; forgetting still works for one, so an entry left from before can go."""
    project = None
    if body.project_id is not None:
        require_model_exists(catalogue, slug)
        project = ModelProject(project_id=body.project_id, preset_name=body.preset_name)
    return _model_projects(store.set_model_project(slug, body.preset_id, project), slug)


@router.put(
    "/printers/{printer_id}/bed-type",
    response_model=PrinterBedType,
    summary="Remember the plate on this printer",
)
def put_printer_bed_type(
    printer_id: PrinterIdPath,
    body: PrinterBedTypePut,
    store: SettingsStoreDep,
    registry: PrintersDep,
) -> PrinterBedType:
    """What the picker last printed on this printer with (#83), which it opens on next.

    ScadBuddy's own memory, because Bambuddy's printer status reports no plate type.
    Needs no Bambuddy, like the model's other remembered choices. The path names a
    registry printer, so a LAN-only one remembers its plate too (#4971), or a Bambuddy
    printer by its integer id, resolved to the registry printer that links it. The plate
    is kept on the registry printer only (#5153). 404 for a registry id the registry does
    not hold, and for a Bambuddy id no registry printer links; forgetting that one's
    plate forgets nothing.
    """
    keys = printer_keys(registry.store, printer_id, forget=body.bed_type is None)
    bambuddy_id, printer = keys.bambuddy_id, keys.printer
    if printer is None and keys.key is not None:
        # A registry id the registry does not hold: 404 for a forget too.
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no printer {printer_id}")
    if printer is None:
        if body.bed_type is not None:
            raise ApiError(status.HTTP_404_NOT_FOUND, f"no printer {printer_id}")
        # On purpose: a Bambuddy id no registry printer links has no plate to forget, so
        # the forget answers `printer: None` and never calls the store.
        return PrinterBedType(printer_id=bambuddy_id, printer=None, bed_type=None)
    settings = store.set_printer_bed_type(printer, body.bed_type)
    return PrinterBedType(
        printer_id=bambuddy_id,
        printer=printer,
        bed_type=settings.bed_type_of(printer=printer, bambuddy_printer_id=bambuddy_id),
    )


@router.put(
    "/printers/{printer_id}/rack-algorithm",
    response_model=PrinterRackAlgorithm,
    summary="Remember how this printer's rack nozzle is picked",
    responses={
        status.HTTP_409_CONFLICT: {
            "description": (
                "A save with a higher `version` is already stored for this printer, so this "
                "older one changed nothing and the newer choice stays (#1216)."
            )
        },
        status.HTTP_503_SERVICE_UNAVAILABLE: {
            "description": (
                "The database did not answer within the save's bound, so it was probably not saved "
                "(#1129). Safe to resend with the same version (#1216): a save that did land is "
                "stored again unchanged, and one a newer save has overtaken answers 409."
            )
        },
    },
)
def put_printer_rack_algorithm(
    printer_id: PrinterIdPath,
    body: PrinterRackAlgorithmPut,
    store: SettingsStoreDep,
    registry: PrintersDep,
) -> PrinterRackAlgorithm:
    """The print dialog's Advanced rack algorithm (#836, spec §4), per printer. Needs no
    Bambuddy, like the printer's remembered plate. The path is a registry printer's id
    or a Bambuddy printer's (#4971). It is kept under the registry id (#5167): a
    Bambuddy id is resolved to the registry printer that links it, and is 404 when none
    does (a forget then has nothing to remove)."""
    keys = printer_keys(registry.store, printer_id, forget=body.algorithm is None)
    bambuddy_id, printer = keys.bambuddy_id, keys.printer
    if keys.key is None:
        # A forget of a Bambuddy id no registry printer links: echo the id, as the
        # bed-type route does (#6106).
        return PrinterRackAlgorithm(
            printer_id=bambuddy_id, printer=None, algorithm=DEFAULT_ALGORITHM
        )
    try:
        algorithm = store.set_printer_rack_algorithm(keys.key, body.algorithm, body.version)
    except RackAlgorithmSupersededError:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "a newer save of this printer's rack algorithm is stored, so this one was not",
            type_=RACK_ALGORITHM_SUPERSEDED_PROBLEM,
        ) from None
    except DATABASE_ERRORS as error:
        # The store gives up on purpose rather than commit after the dialog has (#1129).
        # Only a pool wait or a cancelled statement is known to have saved nothing; any
        # other lost connection may have dropped after the commit.
        logger.warning(
            "rack-algorithm save gave up on the database",
            extra={"printer_id": bambuddy_id, "printer": printer, "error": type(error).__name__},
        )
        rolled_back = isinstance(error, PoolTimeout | psycopg.errors.QueryCanceled)
        outcome = (
            "nothing was saved"
            if rolled_back
            else "could not confirm the save; resending it with the same version is safe"
        )
        # Say which failure it was (#1283): a full pool, a statement cut off, or a
        # connection that failed, rather than calling each one a timeout.
        if isinstance(error, PoolTimeout):
            cause = "no database connection came free in time"
        elif isinstance(error, psycopg.errors.QueryCanceled):
            cause = "the database did not answer in time"
        else:
            cause = "the connection to the database failed"
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            f"{outcome}: {cause} ({type(error).__name__})",
            type_=DATABASE_UNAVAILABLE_PROBLEM,
        ) from None
    return PrinterRackAlgorithm(
        printer_id=bambuddy_id,
        printer=printer,
        algorithm=algorithm,
    )


@router.get(
    "/printers/{printer_id}/rack-usage",
    response_model=PrinterRackUsage,
    summary="What each hotend on this printer's rack has printed",
    responses={
        status.HTTP_503_SERVICE_UNAVAILABLE: {
            "description": "The recorded usage could not be read from the database."
        },
    },
)
async def get_printer_rack_usage(
    printer_id: int, store: SettingsStoreDep, rack: RackUsageDep
) -> PrinterRackUsage:
    """The counts behind the Least used rack algorithm (#1298), for the hotends the
    printer reports on its rack now. A printer with no rack lists none."""
    async with client_for(store.load()) as client:
        printer = await client.printer_status(printer_id)
    positions = rack_positions(printer.nozzle_rack)
    try:
        serials = [slot.serial_number for slot in positions.values()]
        usage = await rack.usage(serials)
        history = await rack.spool_history(serials)
    except DATABASE_ERRORS as error:
        # By type only: a database error's text can carry a serial (spec §7).
        logger.warning(
            "rack usage read gave up on the database",
            extra={"printer_id": printer_id, "error": type(error).__name__},
        )
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            f"could not read the recorded hotend usage ({type(error).__name__})",
            type_=DATABASE_UNAVAILABLE_PROBLEM,
        ) from None
    hotends = []
    for position, slot in positions.items():
        use = usage.get(slot.serial_number, Usage()) if slot.serial_number else Usage()
        spools = history.get(slot.serial_number, []) if slot.serial_number else []
        hotends.append(
            RackHotendUsage(
                position=position,
                serial=slot.serial_number or None,
                nozzle_diameter=slot.nozzle_diameter,
                nozzle_type=slot.nozzle_type,
                high_flow=slot.high_flow,
                wear=slot.wear,
                filament_id=slot.filament_id or None,
                filament_name=filament_name(slot.filament_id),
                filament_material=filament_material(slot.filament_id),
                filament_colour=rack_color(slot.filament_colour),
                spools=[RackSpoolUse(**spool.model_dump()) for spool in spools],
                prints=use.prints,
                print_seconds=use.print_seconds,
                grams=use.grams,
                pending=use.pending,
                first_seen_at=use.first_seen_at,
                last_used_at=use.last_used_at,
            )
        )
    return PrinterRackUsage(printer_id=printer_id, hotends=hotends)


class TraySpool(BaseModel):
    """The SB spool a person confirmed is in a tray (#2164), by its number (#6262 Task 7):
    a row of the filament step's ``spools``."""

    spool_id: int = Field(ge=1)


class TrayAssigned(BaseModel):
    #: The SB spool's number, as the request named it.
    spool_id: int
    printer_id: int
    ams_id: int
    tray_id: int
    #: What was sent to the slot over ScadBuddy's LAN link (#7641); ``None`` only in an
    #: answer an older build's operation gave.
    configure: TrayConfigure | None = None


def _tray_link_refused(error: Exception) -> ApiError:
    """`FilamentInventory.link`'s refusals as problem documents, as the native path's
    link (`api/tray_spools.py`) answers them."""
    if isinstance(error, LookupError):
        return ApiError(status.HTTP_404_NOT_FOUND, str(error))
    return ApiError(status.HTTP_409_CONFLICT, str(error))


@router.post(
    "/printers/{printer_id}/trays/{ams_id}/{tray_id}/spool",
    dependencies=[Depends(tray_on_span)],
    response_model=TrayAssigned,
    summary="Record which spool is in a tray",
    description=(
        "The Bambuddy path's answer to the print dialog's question about a filled tray"
        " Bambuddy has no spool for (#2164): `spool_id` is the SB spool's number, a row of"
        " the filament step's `spools` (#6262). ScadBuddy records the spool at the tray"
        " first, with what Bambuddy's status shows in it (`FilamentInventory.link`). On a"
        " printer linked over the LAN it then configures the slot from the spool (its"
        " preset, material, colour, temperatures and K value) over ScadBuddy's own link, as"
        " `POST /printers/{id}/trays/{ams}/{tray}/configure` does with a `spool_id` (#7641);"
        " `configure` says what was sent, or why nothing was (`skipped` with a `code`:"
        " `not_lan_linked`, `printer_busy` and the configure route's other refusals,"
        " `temporal_unavailable`, `configure_failed`). The"
        " link stands either way. Nothing is written to Bambuddy. 404 for an unknown spool;"
        " 409 when the registry has no row for the Bambuddy printer yet, Bambuddy's status"
        " does not show the tray filled, or the tray's tag is on another spool. An"
        " `Idempotency-Key` sent again joins the configure it started. Never sent without"
        " the person's confirmation."
    ),
)
async def post_tray_spool(
    printer_id: int,
    ams_id: Annotated[int, Path(ge=0, le=255)],
    tray_id: Annotated[int, Path(ge=0, le=15)],
    body: TraySpool,
    store: SettingsStoreDep,
    printers: PrintersDep,
    commands: LanCommandsDep,
    filament: FilamentDep,
    slicing: SlicingDep,
    caller: CallerDep,
    idempotency_key: IdempotencyKey = None,
) -> TrayAssigned:
    """#2164, #6262 Task 7, #7641: the SB tray place first, then the slot configured
    over the LAN. A resend places nothing twice (a spool already at the tray's place
    moves nowhere)."""
    found = await asyncio.to_thread(filament.inventory.by_number, body.spool_id)
    if found is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no spool #{body.spool_id}")
    spool_id, _ = found
    row = await asyncio.to_thread(printers.store.by_bambuddy_id, printer_id)
    if row is None:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            f"Bambuddy printer {printer_id} has no ScadBuddy printer yet; open Printers first",
        )
    async with client_for(store.load()) as client:
        printer_status = await read_status(client, printer_id)
    seen = next(
        (
            tray
            for tray in (seen_trays(printer_status) if printer_status is not None else [])
            if (tray.ams_id, tray.tray_id) == (ams_id, tray_id)
        ),
        None,
    )
    if seen is None:
        kind = None if printer_status is None else unit_type(printer_status, ams_id)
        raise ApiError(
            status.HTTP_409_CONFLICT,
            f"{row.name}'s status does not show {tray_label(ams_id, tray_id, kind)} filled",
        )
    who = filament_actor(caller)
    try:
        await asyncio.to_thread(
            filament.inventory.link, UUID(row.id), ams_id, tray_id, spool_id, seen, actor=who
        )
    except (LookupError, ValueError) as error:
        raise _tray_link_refused(error) from None
    configured = await configure_tray(
        filament,
        commands,
        printers.reports,
        native_catalogue(slicing.profiles),
        row=row,
        ams_id=ams_id,
        tray_id=tray_id,
        spool_id=spool_id,
        seen=seen,
        key=idempotency_key,
        actor=who,
    )
    return TrayAssigned(
        spool_id=body.spool_id,
        printer_id=printer_id,
        ams_id=ams_id,
        tray_id=tray_id,
        configure=configured,
    )


@router.get(
    "/printers/now",
    response_model=PrintersNow,
    summary="What each printer is doing now",
    description=(
        "Every registry printer's live state (#977, #3823): what it prints, how far, "
        "time left and its HMS errors, whoever started the job, from Bambuddy's status or "
        "the printer's own LAN report (`path`). Each HMS code has Bambuddy's text, else the "
        "text of Bambu Studio's table for the printer's type (#9457, `description_source`), "
        "and its module and severity in words. A job whose archive "
        "ScadBuddy linked is `linked` (its print is `/prints/{archive_id}`); any other "
        "links its archive in Bambuddy (`bambuddy_url`): that archive's page, "
        "`/archives/{id}`, on a Bambuddy of version 1.3.0 or later but 1.3.1b1, else the "
        "archives page "
        "(#3743). A printing or paused job ScadBuddy queued or "
        "started carries `scadbuddy` (#3741): the output or library file. On a printer "
        "linked to Bambuddy, when Bambuddy's queue has a printing item on it, only "
        "ScadBuddy's record of that item matches, and when the queue cannot be read, "
        "nothing matches. Otherwise a run's LAN start on that printer under the job's name "
        "matches, until the run records that start's end. A linked archive alone is not a "
        "match, as Bambuddy's reprint of it prints the same archive. "
        "A printer whose status cannot be read is a card with `error`, never a failed page."
    ),
)
async def get_printers_now(
    state: StateDep,
    store: SettingsStoreDep,
    links: PrintLinksDep,
    printers: PrintersDep,
    runs: PrintRunsDep,
    cache: ArchiveCacheDep,
) -> PrintersNow:
    now = datetime.now(UTC)
    settings = await asyncio.to_thread(store.load)
    # The rows a run reaches natively: their cards are their LAN reports', never
    # Bambuddy's status, whatever else the strip asks Bambuddy (#4551, D4).
    native = frozenset(await lan_printers(settings, printers.store, printers.reports))
    # #9457: Bambu Studio's text for a code Bambuddy gives none, from the image's tables.
    texts = hms_texts(state.settings.slicer_profiles_dir)
    if not settings.bambuddy_url or await all_native(
        settings, printers.store, printers.reports, native=native
    ):
        # No Bambuddy (#3823), or every printer printed to natively (plan 2026-10-18 D4):
        # the cards are the LAN reports', and Bambuddy is not asked.
        cards = await printers_now(
            None, links, printers.store, printers.reports, now=now, native=native, texts=texts
        )
        printing = NOT_ASKED
    else:
        async with client_for(settings) as client:
            cards = await printers_now(
                client, links, printers.store, printers.reports, now=now, native=native, texts=texts
            )
            # #3741: the queue item each working card prints, in one read of Bambuddy's.
            printing = await printing_items(client, cards)
            # #3743: an archive's own page, where this Bambuddy has one; its version is
            # kept, so the polled strip asks it once in `VERSION_TTL`.
            if needs_archive_pages(cards):
                cards = with_archive_pages(cards, client, await cache.version(client))
    cards = with_scadbuddy_jobs(cards, await _scadbuddy_jobs(links, cards, printing), printing)
    cards = with_lan_runs(cards, await _lan_controls(runs, printers, cards))
    # #10314: what a print over the LAN does on each printer now, by the settings a new
    # run takes (`workflows/print_activities.py` `plate_clear_of`).
    queue_when_busy, plate_clear = await asyncio.to_thread(
        lambda: (store.queue_when_busy(), store.plate_clear_required())
    )
    cards = with_lan_print(cards, queue_when_busy=queue_when_busy, plate_clear=plate_clear)
    if not state.settings.camera_edge_ready():
        return cards
    return with_camera_live(cards, await _recorded_cameras(printers))


async def _recorded_cameras(printers: Printers) -> frozenset[str]:
    """The recorded printers (#7330), in one read; none when it fails, so a database blip
    costs the live view, never the strip."""
    camera = CameraStore(printers.store.pool, printers.store)
    try:
        sources = await asyncio.to_thread(camera.sources)
    except DATABASE_ERRORS:
        logger.warning("camera sources unreadable; the strip offers no live view")
        return frozenset()
    return frozenset(source.printer_id for source in sources)


async def _scadbuddy_jobs(
    links: PrintLinkStore, cards: PrintersNow, printing: PrintingItems
) -> JobMatches:
    """Which working cards' jobs ScadBuddy queued or started (#3741), in one read; none
    when its records cannot be read, so a database blip costs the badges, never the
    strip."""
    queue_items, starts = job_keys(cards, printing)
    try:
        return await links.jobs(queue_items=queue_items, lan_starts=starts)
    except DATABASE_ERRORS:
        logger.warning("print links unreadable; the strip shows no ScadBuddy marks")
        return JobMatches()


def _run_control(run: PrintRun, fresh: object, state: object = None) -> LanRunControl | None:
    """``run``'s controls by its printer's state: ``fresh``, the stored report's
    (`_report_state`), else ``state``, another read's."""
    # A queued run waits for a print only while one runs (#6871).
    now = state if fresh is None else fresh
    control = lan_control(run, printing_now(now), idle_now(now))
    if control is None or fresh is not None:
        return control
    # With no fresh report the refusal reads the run alone, and so does the offer.
    alone = lan_control(run)
    assert alone is not None  # the same run, read with no printer state
    return control.model_copy(update={"awaiting_clear": alone.awaiting_clear})


async def _lan_controls(
    runs: PrintCommands, printers: Printers, cards: PrintersNow
) -> dict[str, LanRunControl]:
    """Each card's first waiting native run (#4942), the first in its queue (#6871),
    as a person ordered it (#11779) and then the oldest;
    none when the runs cannot be read, so a database blip costs the controls, never the
    strip. It only reads: a run whose sequence is gone is recorded stopped by the sweep
    (`end_gone_sequences`) or by a control sent to it (`_to_sequence`), so the next run's
    controls show after it (review of #6882). The clear offer reads `_report_state` alone,
    as the plate clear's refusal does (#9791), so the card offers a clear exactly when
    ``POST /print/runs/{run_id}/plate-cleared`` takes it. The idle and queued flags read
    that report too, and the card's own state (Bambuddy's, on its path) when it gives none
    (#9912)."""
    try:
        waiting = await runs.store.lan_waiting([card.id for card in cards.printers])
    except DATABASE_ERRORS:
        logger.warning("print runs unreadable; the strip shows no run controls")
        return {}
    try:
        reports = await asyncio.to_thread(printers.reports.all) if waiting else {}
    except DATABASE_ERRORS:
        logger.warning("printer reports unreadable; the run controls read the runs alone")
        reports = {}
    now = datetime.now(UTC)
    states = {card.id: card.state for card in cards.printers if card.path == "bambuddy"}
    controls: dict[str, LanRunControl] = {}
    for printer, run in waiting.items():
        control = _run_control(run, _report_state(reports.get(printer), now), states.get(printer))
        if control is not None:
            controls[printer] = control
    # A queued run's place is counted now, as the progress counts it (#8908), each printer's
    # at once; `live_place` never raises.
    queued = [printer for printer, control in controls.items() if control.queued]
    places = await asyncio.gather(
        *(live_place(runs.store.queue_place, waiting[printer]) for printer in queued)
    )
    for printer, place in zip(queued, places, strict=True):
        controls[printer] = controls[printer].model_copy(update={"queue_place": place})
    return controls


@router.get(
    "/printers/{printer_id}/camera",
    response_class=Response,
    responses={200: {"content": {"image/jpeg": {}}, "description": "The current frame"}},
    summary="The printer's current camera frame",
)
async def get_printer_camera(printer_id: int, store: SettingsStoreDep) -> Response:
    """One JPEG from the printer's camera, through Bambuddy (#796): what is on the bed
    now, whoever started the print. Bambuddy's stream token never leaves the server."""
    async with client_for(store.load()) as client:
        frame = await client.camera_snapshot(printer_id)
    return Response(
        frame,
        media_type="image/jpeg",
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
    )


#: How many live streams of one printer's camera are served at once (#2752 review):
#: each holds a Bambuddy connection and an HTTP client for as long as it is watched.
#: The count is this process's, so with several API replicas the cap is per replica.
CAMERA_STREAMS_PER_PRINTER = 4
CAMERA_STREAMS_BUSY_PROBLEM = "https://scadbuddy.dev/problems/camera-streams-busy"
#: Open streams per printer id; one event loop, so a plain counter is enough.
_camera_streams: Counter[int] = Counter()


def _release_camera_stream(printer_id: int) -> None:
    _camera_streams[printer_id] -= 1
    if _camera_streams[printer_id] <= 0:
        del _camera_streams[printer_id]


@router.get(
    "/printers/{printer_id}/camera/stream",
    response_class=StreamingResponse,
    responses={
        200: {"content": {MJPEG_TYPE: {}}, "description": "The live camera, as MJPEG"},
        429: {
            "content": {PROBLEM_MEDIA_TYPE: {"schema": PROBLEM_SCHEMA}},
            "description": f"`{CAMERA_STREAMS_BUSY_PROBLEM}`, with `Retry-After`: this"
            " printer's camera already has as many live viewers as it serves.",
        },
    },
    summary="The printer's live camera",
    description=(
        "Bambuddy's MJPEG stream of the printer's camera (#981), for an `<img>`: open "
        "until the viewer leaves, which closes Bambuddy's stream too. `fps` is capped "
        "at 15, and a printer serves at most 4 streams at once (429 past that). Read "
        "only: nothing here controls the printer or the camera."
    ),
)
async def stream_printer_camera(
    printer_id: int,
    store: SettingsStoreDep,
    fps: Annotated[int, Query(ge=1, le=15)] = 5,
) -> StreamingResponse:
    if _camera_streams[printer_id] >= CAMERA_STREAMS_PER_PRINTER:
        raise ApiError(
            429,
            f"This printer's camera already has {CAMERA_STREAMS_PER_PRINTER} live viewers;"
            " close one, or use the snapshot.",
            title="Too Many Requests",
            type_=CAMERA_STREAMS_BUSY_PROBLEM,
            headers={"Retry-After": "5"},
        )
    stack = AsyncExitStack()
    _camera_streams[printer_id] += 1
    # Released with the stack, however the stream ends: the stack is closed once.
    stack.callback(_release_camera_stream, printer_id)
    try:
        client = await stack.enter_async_context(client_for(store.load()))
        media_type, chunks = await stack.enter_async_context(
            client.camera_stream(printer_id, fps=fps)
        )
    except BaseException:
        await stack.aclose()
        raise

    async def body() -> AsyncIterator[bytes]:
        # The bytes are read outside `camera_stream`'s own try, so a stall or drop is a
        # raw httpx error here. Handing it to the stack lets `camera_stream` fail its
        # span and map it, as `api/prints.py` does (#1192).
        try:
            async for chunk in chunks:
                yield chunk
        except BaseException as error:
            try:
                await stack.__aexit__(type(error), error, error.__traceback__)
            except (ApiError, httpx.HTTPError):
                # A camera that stalls or drops mid-stream ends it; the viewer shows that.
                logger.info("camera stream ended", extra={"printer_id": printer_id})
                return
            raise
        await stack.aclose()

    return ClosingStreamingResponse(
        body(),
        media_type=media_type,
        headers={
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Accel-Buffering": "no",
        },
        closing=stack,
    )


@router.post(
    "/outputs/{output_id}/run",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=PrintRun,
    responses={
        status.HTTP_200_OK: {
            "model": PrintRun,
            "description": "A repeat of a run in flight, or one that succeeded (or failed "
            "after it tried to queue) within the last ten minutes: that run, and no new print.",
        },
        **PRINT_RUN_PROBLEMS,
    },
    summary="Slice this output with the dialog's choices and queue it, in the background",
)
async def post_run(
    output_id: OutputIdPath,
    body: PrintRunRequest,
    response: Response,
    http: Request,
    outputs: OutputsDep,
    runs: PrintRunsDep,
    activity: Annotated[ActivityComponent, component_dep(ACTIVITY)],
    fixes: FixesDep,
) -> PrintRun | JSONResponse:
    """Derive every slicer preset from the chosen spools, nozzles, quality and plate
    (spec 2026-09-27 §4), slice, then queue on one printer. No pipeline is run.

    Answers **202** with a ``running`` run once the request is accepted, and uploads,
    slices and queues in the background (#470): the slices alone can take minutes,
    longer than the proxies in front wait. Follow ``GET /print/runs/{id}`` (or the
    ``print.run`` event on the ``print:<output id>`` topic, or ``print:library:<file id>``
    for a library file's) to ``succeeded``, whose ``result`` is what this route used to
    answer, or ``failed``, whose ``error`` is the problem it used to answer with.

    Refused before any run starts, with nothing uploaded: an output with no plates, no
    printer, a printer the resolver cannot serve, and choices the resolver refuses —
    mixed nozzle sizes, no printer or process preset (422). A slot with no filament
    preset for the nozzle needs the plate's slots, which only the uploaded file
    answers, so that one is the run's ``failed`` with the same 422 and message.

    The same request for the same output again is the same run: while it is in flight,
    or for ten minutes after it succeeded or failed once it had tried to queue
    (``may_have_queued``: a queue call that timed out, or a later plate that failed
    after an earlier one was queued), this answers **200** with that run and starts
    nothing (``repeated`` is true), so a retry after a proxy timeout cannot queue the
    print twice. "The same request" includes ``request_id``: a client that makes a new
    one per deliberate Print gets a new print each time, and a retry of one press
    (same id) its run, for as long as the run's row is kept
    (``print_run_retention_seconds``).

    With ``Prefer: respond-async``, a run no worker has picked up within a few seconds
    answers **202** ``accepting`` instead of 503 ``command-still-accepting``: follow its
    ``follow_url`` to this answer (spec 2026-10-13, #2793).

    ``accepted_fixes`` (#284) are checked again against this request before the run
    starts: one no longer accepted for it, or whose diff changed, is a 409
    ``analyzer-fix-stale`` naming each in ``stale``; one whose target is unverified a 409
    ``analyzer-fix-unverified``. The rest are laid over the request's options and choices.
    """
    meta = require_output(outputs, output_id)
    refuse_other_source(body.choices_for, output_choices_key(output_id))
    return await accept_run(
        runs,
        response,
        http=http,
        subject=PrintSubject.output(meta.id),
        slug=meta.slug,
        request=body,
        source=SourceSpec(kind="output", output_id=meta.id),
        activity=activity,
        amend=fixes.for_output(meta.id),
    )


#: How long a request waits for an execution past its repeat window to close.
CLOSING_WAIT = 5.0
#: All of one accept: a start's deadline, its connect margin and the describe that
#: tells a late Update from an unreachable Temporal. Under Envoy's 15 s, so a repeat
#: that must start again never holds the request past it (review #1061).
ACCEPT_BUDGET = COMMAND_ANSWER_DEADLINE.total_seconds() + CONNECT_MARGIN_SECONDS + DESCRIBE_SECONDS
#: The least deadline a second start is given; below it the request is still accepting.
MIN_RESTART_DEADLINE = 1.0


async def accept_run(
    runs: PrintCommands,
    response: Response,
    *,
    subject: PrintSubject,
    slug: str,
    request: PrintRunRequest,
    source: SourceSpec,
    activity: ActivityComponent,
    prepare: Callable[[SourceSpec], Awaitable[SourceSpec]] | None = None,
    http: Request | None = None,
    amend: Amend | None = None,
) -> PrintRun | JSONResponse:
    """The 202-and-follow model every print run shares (#470, #742), on Temporal
    (#1052, spec 2026-10-01 §5.1).

    ``subject`` is what the run prints. It is keyed and announced under its
    ``run_subject`` (an output's id, or ``library:<file id>``), as before #1750, so a
    retry across the upgrade still finds its run. Our record is read first: a repeat
    answers 200 with its run and touches nothing else. Otherwise ``PrintRun`` is started
    (or attached to) with update-with-start, and its ``accepted`` Update answers with
    the new row (202), the run it repeats (200) or the refusal, raised as the problem it
    carries. ``prepare`` completes ``source`` for a run that is not a repeat (#2550).
    ``http`` asking for ``Prefer: respond-async`` makes a start no worker has accepted
    within `FAST_ACCEPT` a 202 to follow (spec 2026-10-13 §5.1, #2793); its Update id is
    the request's ``request_id``. A request without one, or with one a URL path cannot
    carry, keeps the 503 re-send: a repeat
    of an ended run must start anew (``ended``), which a follow cannot tell apart.
    ``amend`` lays the accepted analyzer fixes the request names over it (#284,
    ``api/accepted_fixes.py``) for a run that is not a repeat; the key stays the
    request's as sent, so a retry finds its run whatever the fixes do since.
    """
    key = run_key(subject.run_subject, request)
    has_request_id = request.request_id is not None
    repeated = await runs.store.find(key, has_request_id=has_request_id)
    if repeated is not None:
        response.status_code = status.HTTP_200_OK
        return await _shown(runs, repeated.model_copy(update={"repeated": True}))
    if request.accepted_fixes:
        if amend is None:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "this print cannot apply accepted analyzer fixes; print it from its dialog",
            )
        request = await amend(request)
    if prepare is not None:
        source = await prepare(source)
    arg = PrintRunInput(
        subject=subject.run_subject,
        slug=slug,
        key=key,
        source=source,
        request=request,
        # The store's window, so a repeat the record no longer matches starts anew.
        repeat_window_s=runs.store.repeat_window.total_seconds(),
        search_attributes=runs.search_attributes,
    )
    workflow_id = f"print-{key}"
    # Only for a press with a `request_id` (review #2834): without one, a repeat of an
    # ended run outside its window must start anew (`ended` below), which a follow of the
    # Update cannot tell from the run this request made. Those keep the 503 re-send.
    # A `request_id` is the follow URL's last path segment, so one Starlette cannot put
    # in a path (a `/`, say) keeps the 503 re-send too, rather than a 500 (#3078).
    respond_async = (
        http is not None
        and prefers_async(http)
        and request.request_id is not None
        and _FOLLOWABLE_ID.fullmatch(request.request_id) is not None
    )
    update_id = request.request_id if respond_async else None

    began = time.monotonic()

    async def start(deadline: timedelta = COMMAND_ANSWER_DEADLINE) -> AcceptAnswer:
        return await start_command(
            runs.client,
            PRINT_RUN_WORKFLOW,
            arg,
            id=workflow_id,
            task_queue=runs.task_queue,
            update=ACCEPTED_UPDATE,
            result_type=AcceptAnswer,
            reuse=(
                WorkflowIDReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY
                if has_request_id
                else WorkflowIDReusePolicy.ALLOW_DUPLICATE
            ),
            deadline=deadline,
            update_id=update_id,
        )

    async def ended(answer: AcceptAnswer) -> bool:
        """Whether ``answer`` repeats a run our record no longer repeats: it ended (the
        record is the truth: the workflow's copy of the row may not have caught up
        with the run's end yet) and `runs.store.find` did not answer it."""
        if has_request_id or not answer.repeated or answer.run is None:
            return False
        stored = await runs.store.get(answer.run.id)
        return stored is not None and stored.status != "running"

    try:
        try:
            answer = await start(FAST_ACCEPT if respond_async else COMMAND_ANSWER_DEADLINE)
        except CommandStillAcceptingError:
            if http is None or update_id is None:
                raise
            # Followed by its Update rather than sent again (#2793). Only this first
            # start: one that must start a new run past an ended one is sent again.
            return accepting(http, workflow_id, update_id)
        if await ended(answer):
            # Our record no longer repeats this ended run: its window is over and the
            # execution is closing. Let it close, then this request starts its own.
            margin = CONNECT_MARGIN_SECONDS + DESCRIBE_SECONDS
            left = ACCEPT_BUDGET - (time.monotonic() - began) - margin
            with suppress(Exception):
                await asyncio.wait_for(
                    runs.client.get_workflow_handle(workflow_id).result(),
                    max(0.0, min(CLOSING_WAIT, left - MIN_RESTART_DEADLINE)),
                )
            left = ACCEPT_BUDGET - (time.monotonic() - began) - margin
            if left < MIN_RESTART_DEADLINE:
                # The client sends it again, and that request starts the new run.
                raise CommandStillAcceptingError(workflow_id)
            answer = await start(timedelta(seconds=left))
            if await ended(answer):
                # Still open past the wait (a loaded worker had not closed it): the
                # start attached to it again. Its old run is no answer to this request;
                # the client sends it again, and that request starts the new run.
                raise CommandStillAcceptingError(workflow_id)
    except AlreadyClosedError:
        # The press's execution closed after recording its run (§4.2): that run. With
        # no row, retention pruned it: the run may well have printed (review #1061 2a).
        closed = await runs.store.find(key, has_request_id=True)
        if closed is None:
            raise ApiError(
                status.HTTP_409_CONFLICT,
                RUN_RECORD_EXPIRED,
            ) from None
        response.status_code = status.HTTP_200_OK
        return await _shown(runs, closed.model_copy(update={"repeated": True}))
    except (CommandStillAcceptingError, CommandClosedError):
        # A closed command recorded nothing, and its execution ended unsuccessfully, so
        # the same request sent again starts a new one.
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            STILL_CHECKING_DETAIL,
            type_=STILL_ACCEPTING_PROBLEM,
            headers={"Retry-After": str(RETRY_AFTER_SECONDS)},
        ) from None
    except (TemporalRefusedError, TemporalUnavailableError) as error:
        raise _temporal_problem(error) from None
    run = _answered(answer)
    await attribute_request(activity.index, f"print_run:{run.id}")
    if answer.repeated:
        response.status_code = status.HTTP_200_OK
    return await _shown(runs, run)


async def _shown(runs: PrintCommands, run: PrintRun) -> PrintRun:
    """``run`` as a route answers it: a native run queued on a busy printer has its place
    (``result.lan_queued.place``) read now, never as the run stored it (#8908, #8995).
    Any other run is answered as it is, with no read."""
    if run.result is None or run.result.lan_queued is None:
        return run
    return await with_live_place(runs.store.queue_place, run)


def _temporal_problem(error: TemporalRefusedError | TemporalUnavailableError) -> ApiError:
    if isinstance(error, TemporalRefusedError):
        # A misconfiguration, not a blip (review #1061 (3) 3).
        return temporal_refused(
            "to start a print run", TEMPORAL_REFUSED_DETAIL, may_have_started=True
        )
    if isinstance(error, TemporalUnreachableError):
        detail = TEMPORAL_UNREACHABLE_DETAIL
    elif isinstance(error, TemporalBusyError):
        detail = TEMPORAL_BUSY_DETAIL
    else:
        detail = TEMPORAL_DOWN_DETAIL
    return temporal_unavailable(
        "a print run",
        detail,
        may_have_started=not isinstance(error, TemporalUnreachableError),
    )


def _answered(answer: AcceptAnswer) -> PrintRun:
    """The run the `accepted` Update answered, or its refusal raised as its problem."""
    if answer.refusal is not None:
        refusal = answer.refusal
        raise ApiError(
            refusal.status,
            refusal.detail,
            title=refusal.title,
            type_=refusal.type,
            **refusal.extensions,
        )
    assert answer.run is not None  # the Update answers one or the other
    return answer.run.model_copy(update={"repeated": answer.repeated})


async def follow_run(runs: PrintCommands, workflow_id: str, update_id: str) -> PrintRun:
    """The run a print-run route answered 202 for (spec 2026-10-13 §5.3, #2793): its
    `accepted` Update's outcome, answered as `accept_run` answers it. Still not answered,
    `CommandStillAcceptingError`; not known, `CommandResendError`."""
    try:
        answer = await follow_update(runs.client, workflow_id, update_id, result_type=AcceptAnswer)
    except (TemporalRefusedError, TemporalUnavailableError) as error:
        raise _temporal_problem(error) from None
    return await _shown(runs, _answered(answer))


class WaitingPrint(BaseModel):
    """A native run with prints still to start, as History lists it (#11777)."""

    #: What it waits for, how many prints wait, and what a person can do about them.
    control: LanRunControl
    #: What the run prints: the output's name or the library file's. ``None`` when
    #: ScadBuddy has none (a file of Bambuddy's library, or one deleted since).
    name: str | None
    output_id: str | None
    library_file_id: int | None
    #: The output's template; ``None`` for a library file.
    slug: str | None
    #: ScadBuddy's picture of the next plate to print (`bambuddy/pictures.py`).
    picture: str | None
    #: The registry printer it waits on; ``None`` when it was deleted since.
    printer: str | None
    printer_name: str | None
    created_at: datetime


def _waiting_picture(run: PrintRun, subject: PrintSubject) -> str | None:
    result = run.result
    assert result is not None and result.lan_waiting  # `waiting_prints` lists no other
    return scadbuddy_picture(
        ScadBuddyJob(
            subject=subject.key,
            output_id=subject.output_id,
            library_file_id=subject.file_id,
            matched_by="lan_start",
            # The run's sliced file is its first plate's.
            sliced_library_file_id=None if result.lan else result.sliced_library_file_id,
        ),
        result.lan_waiting[0],
    )


# Before `/runs/{run_id}`, which would take `waiting` for a run id.
@router.get(
    "/runs/waiting",
    response_model=list[WaitingPrint],
    summary="The prints ScadBuddy has still to start",
)
async def get_waiting_prints(runs: PrintRunsDep, printers: PrintersDep) -> list[WaitingPrint]:
    """Every native run with prints still to start (#11777): it waits for a spool, for a
    busy printer, for a clear plate, or to be told it may print without supports. By
    printer, each printer's in the order ``PUT /print/runs/waiting/order`` set, then
    the oldest first; one that waits for a spool or for an answer about supports holds up
    none behind it. Read from
    ScadBuddy's own records and the printers' stored reports: neither Bambuddy nor a
    printer is asked. So with no fresh report of its printer, what a queued run waits for
    is what the run recorded, where the printer's card (``GET /print/printers/now``), which
    asks Bambuddy, may say more. Bambuddy's queue
    is ``/farm/queue``. Stop a run's waiting prints with
    ``POST /print/runs/{run_id}/stop``."""
    rows = await runs.store.waiting_prints()
    try:
        reports = await asyncio.to_thread(printers.reports.all) if rows else {}
    except DATABASE_ERRORS:
        logger.warning("printer reports unreadable; the waiting prints read their runs alone")
        reports = {}
    now = datetime.now(UTC)

    async def shown(row: WaitingRow) -> WaitingPrint | None:
        run = row.run
        report = reports.get(run.printer) if run.printer is not None else None
        control = _run_control(run, _report_state(report, now))
        if control is None:
            return None
        if control.queued:
            place = await live_place(runs.store.queue_place, run)
            control = control.model_copy(update={"queue_place": place})
        subject = PrintSubject.parse(run.subject)
        return WaitingPrint(
            control=control,
            name=row.name,
            output_id=subject.output_id,
            library_file_id=subject.file_id,
            slug=row.slug,
            picture=_waiting_picture(run, subject),
            printer=run.printer,
            printer_name=row.printer_name,
            created_at=run.created_at,
        )

    listed = await asyncio.gather(*(shown(row) for row in rows))
    return [waiting for waiting in listed if waiting is not None]


class WaitingOrderIn(BaseModel):
    """The order one printer's waiting prints start in (#11779)."""

    printer: UUID
    #: Every waiting run of the printer, the one to start first first.
    run_ids: list[RunIdPath] = Field(min_length=1, max_length=500)


@router.put(
    "/runs/waiting/order",
    response_model=list[WaitingPrint],
    summary="Set the order a printer's waiting prints start in",
)
async def put_waiting_order(
    body: WaitingOrderIn, runs: PrintRunsDep, printers: PrintersDep
) -> list[WaitingPrint]:
    """Put one printer's waiting native runs in the order of ``run_ids`` (#11779). The
    printer's card then offers the first one's controls, so "the plate is clear" there
    starts it, and a run of several copies that starts its next with no one asked gives way
    to a run put before it. A run that waits for a spool or for an answer about supports
    holds up none behind it. An id that waits no more is passed over, and the waiting runs
    not named follow in the order they had.
    Answers the waiting prints of every printer, as ``GET /print/runs/waiting`` does."""
    await runs.store.order_waiting(str(body.printer), body.run_ids)
    return await get_waiting_prints(runs, printers)


@router.get(
    "/runs/{run_id}",
    response_model=PrintRun,
    summary="How a print run is going",
)
async def get_run(run_id: RunIdPath, runs: PrintRunsDep) -> PrintRun:
    """A run ``POST /print/outputs/{id}/run`` or ``/print/library/{file_id}/run`` accepted,
    from any replica (#470, #742).

    ``running`` until it ends as ``succeeded`` (with ``result``) or ``failed`` (with
    ``error``). A ``failed`` run with ``may_have_queued`` had tried to queue the print,
    so it may be on Bambuddy's queue anyway. A run whose process went away reads as
    ``failed``, and its message says whether it could have queued.
    Once ``succeeded``, an output's print is followed by ``/outputs/{id}/progress``; a
    library file's has no ScadBuddy progress, and its result links to Bambuddy's queue.
    A native run queued on a busy printer has its place (``result.lan_queued.place``)
    read now, never as the run stored it (#8908): ``null`` when it cannot be read.
    """
    run = await runs.store.get(run_id)
    if run is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"there is no print run {run_id}")
    return await _shown(runs, run)


#: Why a stop or a plate-cleared finds nothing to act on (#4942, #4939).
NOTHING_WAITING = (
    "This run has no prints still to start: it started every one, or they were stopped."
)
NOT_AWAITING_CLEAR = "This run is not waiting for the plate to be cleared."
NOT_AWAITING_SUPPORTS = "This run is not waiting to be told it may print without supports."
#: The `code` of the 409 for a plate-clear naming a block that is not open or not a
#: plate-clear wait (#9889).
BLOCK_ENDED = "block_ended"
BLOCK_ENDED_DETAIL = "That wait has ended, so nothing was sent."
PRINTER_PRINTING = (
    "The printer is printing, so its plate is in use: say it is clear once that print ends."
)
SEQUENCE_GONE = (
    "This run's later prints are no longer running in ScadBuddy's background service, so"
    " they will never start; the run now records them as stopped."
)
#: How long `end_gone_sequences` waits on one run's describes and record.
SEQUENCE_CHECK_TIMEOUT = timedelta(seconds=10)
#: What a run whose sequence closed without recording its end records: its controls
#: would otherwise stand for good, each answering `SEQUENCE_GONE`.
SEQUENCE_GONE_STOP = LanStopped(
    stage="cancelled",
    message="The run's later prints stopped running in ScadBuddy's background service,"
    " so the plates still to print were not started.",
)
#: What both routes answer beside the 202.
LAN_CONTROL_RESPONSES: dict[int | str, dict[str, Any]] = {
    status.HTTP_404_NOT_FOUND: {"description": "There is no such run."},
    status.HTTP_409_CONFLICT: {
        "description": f"Nothing to act on: {NOTHING_WAITING} {NOT_AWAITING_CLEAR}"
        f" {NOT_AWAITING_SUPPORTS} {PRINTER_PRINTING} {SEQUENCE_GONE}"
    },
    status.HTTP_503_SERVICE_UNAVAILABLE: {
        "description": f"{TEMPORAL_DOWN_DETAIL} Nothing was sent; send it again."
    },
}


async def _waiting_run(runs: PrintCommands, run_id: str) -> PrintRun:
    """The succeeded native run ``run_id`` with prints still to start, or the 404 or 409
    that says why there is none."""
    run = await runs.store.get(run_id)
    if run is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"there is no print run {run_id}")
    if lan_control(run) is None:
        raise ApiError(status.HTTP_409_CONFLICT, NOTHING_WAITING)
    return run


async def end_gone_sequences(runs: PrintCommands, budget: timedelta | None = None) -> None:
    """Record every native run with prints still to start whose ``PrintLanSequence`` is
    gone as stopped (`SEQUENCE_GONE_STOP`), as a control sent to it would (#4337): a
    sequence terminated, or never started, writes no end of its own, and its run would
    otherwise keep its subject's files in use for good. Only once the run's own
    ``PrintRun`` execution has closed: until then it may still start the sequence, which
    it does after it records the run succeeded (`workflows/printing.py`).

    Each run's check (its describes and its record) is bounded by
    `SEQUENCE_CHECK_TIMEOUT`; one that fails or does not answer in time is skipped and
    left waiting. The whole pass is bounded by ``budget`` (the caller's share of its own
    activity timeout): the runs it did not reach wait for the next pass, so the sweep that
    calls this (the run-holds reap, #6871) goes on within its timeout however many runs
    hang."""
    try:
        async with asyncio.timeout(budget.total_seconds() if budget is not None else None):
            for run_id, workflow_id in await runs.store.lan_waiting_runs():
                if workflow_id is None:
                    continue
                try:
                    async with asyncio.timeout(SEQUENCE_CHECK_TIMEOUT.total_seconds()):
                        if await _execution_open(runs, workflow_id):
                            continue
                        await _to_sequence(runs, run_id, _leave_running)
                except TimeoutError:
                    logger.warning("a LAN run's sequence did not answer; it is left waiting")
                except Exception as error:
                    logger.warning(
                        "a LAN run's sequence could not be checked; it is left waiting",
                        extra={"error": type(error).__name__},
                    )
    except TimeoutError:
        logger.warning("the LAN runs' sequence checks ran out of time; the rest wait")


async def _execution_open(runs: PrintCommands, workflow_id: str) -> bool:
    """Whether workflow ``workflow_id``'s latest execution is running; one gone (past
    its retention) is not."""
    try:
        described = await runs.client.get_workflow_handle(workflow_id).describe()
    except RPCError as error:
        if execution_gone(error):
            return False
        raise
    return described.status == WorkflowExecutionStatus.RUNNING


async def _leave_running(handle: WorkflowHandle[Any, Any]) -> None:
    """A running sequence is asked nothing."""


async def _to_sequence(
    runs: PrintCommands,
    run_id: str,
    send: Callable[[WorkflowHandle[Any, Any]], Awaitable[None]],
    *,
    ask_first: bool = True,
) -> PrintRun | None:
    """``send`` to the run's ``PrintLanSequence``; ``None`` once it is sent. A sequence
    that closed, or never started, without recording its end is the run with its prints
    still to start recorded stopped (`SEQUENCE_GONE_STOP`): nothing will start them. With
    ``ask_first`` the sequence is asked first, since Temporal takes a cancel of a closed
    one as done; a signal needs no ask (#9155), as Temporal answers one to a closed
    sequence NOT_FOUND."""
    handle = runs.client.get_workflow_handle(lan_sequence_id(run_id))
    try:
        running = True
        if ask_first:
            described = await handle.describe()
            running = described.status == WorkflowExecutionStatus.RUNNING
        if running:
            await send(handle)
    except Exception as error:
        if not (isinstance(error, RPCError) and execution_gone(error)):
            failure = temporal_failure(error, handle.id)
            if isinstance(failure, TemporalUnavailableError):
                raise temporal_unavailable(
                    "a native run's later prints", TEMPORAL_DOWN_DETAIL, may_have_started=None
                ) from None
            raise
        running = False
    if running:
        return None
    return await runs.store.record_lan_stopped(run_id, SEQUENCE_GONE_STOP)


@router.post(
    "/runs/{run_id}/stop",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=PrintRun,
    responses=LAN_CONTROL_RESPONSES,
    summary="Stop the prints a native run has not started yet",
)
async def post_stop_run(run_id: RunIdPath, runs: PrintRunsDep) -> PrintRun:
    """A native run of several plates or copies starts each once the printer has ended
    the one before (#4541); a run queued on a busy printer (#6871, ``lan_queued``), even
    of one print, has started none yet. This stops the ones it has not started (#4942): it cancels
    the run's ``PrintLanSequence``, which records the stop on the run (``lan_stopped``),
    and the progress shows them cancelled. The print on the printer carries on; one
    being started as the stop arrives still starts. Answers **202** with the run as it
    was read; follow it, or the output's progress, for the stop. A sequence that is no
    longer running had stopped them already: the run records so and is the answer. A run
    queued on a busy printer has its place read now, as ``GET /print/runs/{run_id}`` reads
    it (#8995)."""
    run = await _waiting_run(runs, run_id)
    stopped = await _to_sequence(runs, run_id, lambda handle: handle.cancel())
    return await _shown(runs, stopped or run)


def _report_state(report: tuple[dict[str, Any], datetime] | None, now: datetime) -> object:
    """A printer's ``gcode_state`` from its stored LAN report when that report is as fresh
    as the progress reads (`LanProgress`, `MAX_AGE`), else ``None``. The card's clear
    offer (`_lan_controls`) and the clear's refusal (`_printing`) both read it (#9791)."""
    if report is None or now - report[1] > MAX_AGE:
        return None
    return report[0].get("gcode_state")


async def _printing(printers: Printers, printer: str | None) -> bool | None:
    """Whether ``printer`` prints now (`printing_now`) by `_report_state`; ``None`` with no
    printer, no such report, or a registry that cannot be read, as `lan_control` takes
    it."""
    if printer is None:
        return None
    try:
        report = await asyncio.to_thread(printers.reports.get, printer)
    except DATABASE_ERRORS:
        logger.warning("the printer's report is unreadable; a plate clear reads the run alone")
        return None
    return printing_now(_report_state(report, datetime.now(UTC)))


class PlateClearedIn(BaseModel):
    """What a plate-clear says about its wait (#9889): ``block_id`` the block it clears
    (``PrintRunResult.blocks``); ``null`` clears whichever wait the run is in."""

    block_id: str | None = None


@router.post(
    "/runs/{run_id}/plate-cleared",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=PrintRun,
    responses=LAN_CONTROL_RESPONSES,
    summary="Say the plate is clear, so a native run starts its next print",
)
async def post_plate_cleared(
    run_id: RunIdPath,
    runs: PrintRunsDep,
    printers: PrintersDep,
    body: Annotated[PlateClearedIn | None, Body()] = None,
) -> PrintRun:
    """With ``lan_require_plate_clear`` on (#4939), a native run of several prints waits,
    once the printer has ended each, for someone to say the plate is clear, as Bambuddy's
    queue does with its ``require_plate_clear``. A run queued on a busy printer
    (#6871, ``lan_queued``), even of one print, waits so before its first print whatever
    the setting says. While it waits its result says so (``lan_awaiting_clear``). This
    tells it the plate is clear, and it starts the next print. The run records the clear
    at once (#9155, ``lan_clear_said``, with ``lan_awaiting_clear`` false), so a read
    before the start offers no second clear. Answers **202** with the run as recorded;
    409 when the run is not waiting for a clear, when the printer prints now (#9673: a
    print started on the printer or in Bambuddy meanwhile holds the plate, as
    `lan_control` says), or when its sequence is no longer running (the run then records
    its prints still to start as stopped). A clear the sequence took is a 202 even when
    the record of it fails (#9648): the run is then answered as read, still awaiting the
    clear, until the sequence's next record. A run queued on a busy printer has its place
    read now, as ``GET /print/runs/{run_id}`` reads it (#8995).

    With ``block_id`` (#9889) the clear is for that wait only: 409 with ``code``
    ``block_ended``, and no signal, unless the run's stored open block has that id and
    waits for a plate clear. The stored run can lag the sequence, which counts a named
    signal only while that block is open, so its check is the last guard."""
    run = await _waiting_run(runs, run_id)
    assert run.result is not None  # `_waiting_run` answers a run with a result
    block_id = body.block_id if body is not None else None
    if block_id is not None:
        block = run.result.open_block()
        if (
            block is None
            or block.block_id != block_id
            or block.reason != "plate_clear"
            or not run.result.lan_awaiting_clear
        ):
            raise ApiError(status.HTTP_409_CONFLICT, BLOCK_ENDED_DETAIL, code=BLOCK_ENDED)
    if not run.result.lan_awaiting_clear:
        raise ApiError(status.HTTP_409_CONFLICT, NOT_AWAITING_CLEAR)
    if await _printing(printers, run.printer) is True:
        raise ApiError(status.HTTP_409_CONFLICT, PRINTER_PRINTING)
    # The prints started when the person saw it, so a late one never clears a later wait.
    starts = len(run.result.lan)
    gone = await _to_sequence(
        runs,
        run_id,
        lambda handle: (
            handle.signal(PLATE_CLEARED_SIGNAL, starts)
            if block_id is None
            else handle.signal(PLATE_CLEARED_SIGNAL, args=[starts, block_id])
        ),
        ask_first=False,
    )
    if gone is not None:
        raise ApiError(status.HTTP_409_CONFLICT, SEQUENCE_GONE)
    try:
        said = await runs.store.record_clear_said(run_id, starts)
    except DATABASE_ERRORS:
        # The sequence has the clear: its next record fixes the row (#9648).
        logger.warning("the said clear is unrecorded; the run answers as it was read")
        said = None
    return await _shown(runs, said or run)


class SupportsConfirmedIn(BaseModel):
    """What a confirmation says about its wait: ``block_id`` the ``supports`` block it
    answers (``PrintRunResult.blocks``); ``null`` answers the run's wait, whichever block
    holds it."""

    block_id: str | None = None


@router.post(
    "/runs/{run_id}/supports-confirmed",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=PrintRun,
    responses=LAN_CONTROL_RESPONSES,
    summary="Say a native run may print without the supports its slicer warned of",
)
async def post_supports_confirmed(
    run_id: RunIdPath,
    runs: PrintRunsDep,
    body: Annotated[SupportsConfirmedIn | None, Body()] = None,
) -> PrintRun:
    """When the slicer warns that an object of a native run needs supports the print has
    off (#10167: Bambu Studio's support necessity warning, `filaments.needs_supports`),
    the run sends nothing to the printer. Its result says it waits
    (``lan_awaiting_supports``) until someone says it may print without them. This says
    so, and the run reads the printer and starts its first print. To print with supports
    instead, stop the run and print again with supports on. Answers **202** with the run
    as recorded: the answer is recorded at once, so it shows no wait and its ``supports``
    block ended. 409
    when the run does not wait for this, or when its sequence is no longer running (the
    run then records its prints still to start as stopped).

    With ``block_id`` the answer is for that wait only: 409 with ``code``
    ``block_ended``, and no signal, unless the run's stored open block has that id and
    waits for this answer."""
    run = await _waiting_run(runs, run_id)
    assert run.result is not None  # `_waiting_run` answers a run with a result
    block_id = body.block_id if body is not None else None
    if block_id is not None:
        block = run.result.open_block()
        if (
            block is None
            or block.block_id != block_id
            or block.reason != "supports"
            or not run.result.lan_awaiting_supports
        ):
            raise ApiError(status.HTTP_409_CONFLICT, BLOCK_ENDED_DETAIL, code=BLOCK_ENDED)
    if not run.result.lan_awaiting_supports:
        raise ApiError(status.HTTP_409_CONFLICT, NOT_AWAITING_SUPPORTS)
    gone = await _to_sequence(
        runs,
        run_id,
        lambda handle: (
            handle.signal(SUPPORTS_CONFIRMED_SIGNAL)
            if block_id is None
            else handle.signal(SUPPORTS_CONFIRMED_SIGNAL, block_id)
        ),
        ask_first=False,
    )
    if gone is not None:
        raise ApiError(status.HTTP_409_CONFLICT, SEQUENCE_GONE)
    try:
        said = await runs.store.record_supports_said(run_id)
    except DATABASE_ERRORS:
        # The sequence has the answer: its next record fixes the row.
        logger.warning("the supports answer is unrecorded; the run answers as it was read")
        said = None
    return await _shown(runs, said or run)


@router.post(
    "/outputs/{output_id}/check",
    response_model=PrintCheck,
    summary="What the run would refuse for the dialog's choices, before Print",
)
async def post_check(
    output_id: OutputIdPath,
    body: PrintRunRequest,
    outputs: OutputsDep,
    uploads: UploadsDep,
    store: SettingsStoreDep,
    rack: RackUsageDep,
    library_catalogue: CatalogueDep,
    paths: PathsDep,
    printers: PrintersDep,
    slicing: SlicingDep,
    library: PrintLibraryDep,
    filament: FilamentDep,
    dialog_reads: DialogReadsDep,
    process_values: Annotated[bool, Query(description=PROCESS_VALUES_QUERY)] = False,
) -> PrintCheck:
    """The run's own pre-upload refusals for the body the run would take (#755, #760), so
    the dialog can say before Print what the run would refuse. ``errors`` is exactly the
    run's 422 for the plates, printer, choices or nozzles, after the run's 409 for a
    model.json that refuses its print settings (#5649); ``warnings`` the nozzle
    advisories it would carry back.

    Nothing is uploaded, sliced or queued; the used slots are read from the local 3MF.
    The presets are the dialog's kept catalogue, as ``/choices`` reads them (#4196).
    """
    meta = require_output(outputs, output_id)
    refuse_other_source(body.choices_for, output_choices_key(output_id))
    settings = store.load()
    # The template's defaults, by-object printing among them (#2976), and the run's
    # 409 for a model.json that refuses them, from the reads the run's naming makes
    # (#5649, #5653, #5662); with a refusal the rest of the check judges the request
    # alone.
    reader = LocalOutputs(outputs, library_catalogue)
    print_settings, refusal = await reader.print_settings(meta)
    # The template's settings per slot (#5626), only for a check that asks for the slots'
    # defaults (#5627): the read needs the output's params and colours.
    part_settings = await reader.part_settings(meta) if process_values else None
    # The path first (D2): a native run's check builds no client (D3), so it answers
    # with no Bambuddy configured at all (AC2).
    route = await dialog_route(
        settings,
        printers.store,
        printers.reports,
        printer=body.printer,
        printer_id=body.printer_id,
        asked=body.path,
    )
    bare = names_no_printer(settings, body.printer, body.printer_id)
    # The printer and file reads `choices` made a moment before are used again (#4196).
    async with maybe_dialog_client(
        settings, dialog_reads, native=route is not None or bare
    ) as client:
        check = await check_for_output(
            client,
            outputs,
            uploads,
            meta,
            settings,
            body,
            rack=rack,
            print_settings=print_settings,
            printers=printers.store,
            reports=printers.reports,
            catalogue=None
            if client is None
            else kept_catalogue(
                client,
                paths.cache,
                store.kek,
                catalogue_refresh_claim(store.defaults.database_url),
            ),
            # A native run's check (plan 2026-10-18 D2) reads these, never `client`.
            profiles=slicing.profiles,
            native=await library.serving_native(),
            process_values=process_values,
            part_settings=part_settings,
            # ScadBuddy's own spools (#6262): the SB spool in each tray and its presets,
            # and (Task 7) the spools Bambuddy's path offers.
            sb_trays=filament.inventory,
            sb_presets=filament.presets,
            sb_reads=filament.reads,
            unknown_trays=PoolUnknownTrays(filament.spools.pool),
        )
    if refusal is not None:
        check.errors.insert(0, refusal)
    return check


@router.post(
    "/outputs/{output_id}/preview-slice",
    response_model=PreviewStarted,
    summary="Slice the dialog's choices in the background, without queueing",
    responses=OPERATION_RESPONSES,
)
async def post_preview_slice(
    output_id: OutputIdPath,
    body: PrintRunRequest,
    response: Response,
    outputs: OutputsDep,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
    fresh: FreshQuery = False,
) -> PreviewStarted | JSONResponse:
    """#2169: what the dialog's choices would print, sliced through the run's own path
    and never queued. Follow ``GET /print/preview-slices/{job_id}``. A run of the same
    choices queues this slice rather than slicing again. ``fresh`` (the dialog's
    Reslice, #4433) slices again even when a finished slice of the same choices exists.
    On a native route it resolves with the SB spool in each tray and its presets, as
    `/check` and the run do (#6262), read where the slice runs."""
    require_output(outputs, output_id)
    refuse_other_source(body.choices_for, output_choices_key(output_id))
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["preview_slice"],
        subject=output_id,
        request={
            "output_id": output_id,
            "request": body.model_dump(mode="json"),
            **({"fresh": True} if fresh else {}),
        },
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, PreviewStarted)


@router.get(
    "/outputs/{output_id}/preview-slices/{job_id}",
    response_model=SlicePreview,
    summary="How a background slice stands, and what it came to",
)
async def get_preview_slice(
    output_id: OutputIdPath,
    job_id: int,
    outputs: OutputsDep,
    store: SettingsStoreDep,
    uploads: UploadsDep,
    slicing: SlicingDep,
    follows: PreviewFollowsDep,
    slicer: SlicerQuery = "bambuddy",
) -> SlicePreview:
    """#2169: grams per slot, print time, the side each filament went to and how many
    filament changes the slice makes, once it has finished. Only a slice started for
    this output, while Bambuddy's job is still that slice; else 404. ``slicer`` is the
    one `PreviewStarted` named: a native slice's id is a `native_slices` row's."""
    meta = require_output(outputs, output_id)
    subject = PrintSubject.output(meta.id).run_subject

    async def read() -> SlicePreview:
        if slicer == "native":
            return await read_native_preview(slicing, job_id, subject)
        async with client_for(store.load()) as client:
            return await read_preview(client, uploads, job_id, subject)

    # #265: the slice is followed from here, so the dialog hears of each change.
    return await follows.read(slicer, job_id, subject, read)


@router.get(
    "/outputs/{output_id}/preview-slices/{job_id}/toolpath",
    response_class=Response,
    responses={
        200: {
            "content": {"application/octet-stream": {}},
            "description": "The toolpath, as `scadbuddy.bambuddy.toolpath` encodes it",
        }
    },
    summary="The toolpath of a finished background slice",
)
async def get_preview_toolpath(
    output_id: OutputIdPath,
    job_id: int,
    outputs: OutputsDep,
    store: SettingsStoreDep,
    uploads: UploadsDep,
    slicing: SlicingDep,
    slicer: SlicerQuery = "bambuddy",
) -> Response:
    """#2072: every move of the sliced plate, from its G-code, for the plate preview's
    Speed, Movement and Layers views: a binary header and float32 segments. 409 while
    the slice is under way; 422 when its G-code cannot be read."""
    meta = require_output(outputs, output_id)
    if slicer == "native":
        body = await read_native_toolpath(slicing, job_id, PrintSubject.output(meta.id).run_subject)
        return Response(body, media_type="application/octet-stream", headers=TOOLPATH_HEADERS)
    async with client_for(store.load()) as client:
        body = await read_toolpath(
            client, uploads, job_id, PrintSubject.output(meta.id).run_subject
        )
    return Response(body, media_type="application/octet-stream", headers=TOOLPATH_HEADERS)


def names_no_printer(settings: StoredSettings, printer: str | None, printer_id: int | None) -> bool:
    """Whether a dialog request names no printer and Settings none either: the check then
    has nothing to judge, and reads nothing (`check_print`)."""
    return (
        printer is None
        and (printer_id or settings.printer_id) is None
        and settings.default_printer is None
    )


def remembered_printer(
    printer: str | None, printer_id: int | None, remembered: ModelPrintChoices | None
) -> tuple[str | None, int | None]:
    """The request's printer, else the one the subject last printed on (#4971): its
    registry id and the Bambuddy printer that one links now (#5167)."""
    if printer is None and not printer_id and remembered is not None:
        return remembered.printer, remembered.printer_id
    return printer, printer_id


async def opening_route(
    settings: StoredSettings,
    printers: Printers,
    *,
    printer: str | None,
    printer_id: int | None,
) -> RunRoute | None:
    """`dialog_route`, and with no printer named (by the request, the remembered choice
    or Settings), the first registry row a run reaches natively (#3818 tier A, AC1 and
    AC2, `first_native_route`), whether or not Bambuddy is configured: Bambuddy's
    choices would open on a printer of its own, a Bambuddy call on the hot path (#4601),
    and with no Bambuddy cannot be read at all. The dialog then opens on that row, as it
    does on a LAN-only one (``lan_printers``). A Settings printer, the configured
    default, still wins; with no native row the reads are Bambuddy's as before."""
    if names_no_printer(settings, printer, printer_id):
        return await first_native_route(settings, printers.store, printers.reports)
    return await dialog_route(
        settings, printers.store, printers.reports, printer=printer, printer_id=printer_id
    )


@router.get(
    "/outputs/{output_id}/filaments",
    response_model=FilamentOptions,
    summary="Spools that can print this output, and what the plate needs",
)
async def get_filaments(
    output_id: OutputIdPath,
    outputs: OutputsDep,
    uploads: UploadsDep,
    store: SettingsStoreDep,
    printers: PrintersDep,
    filament: FilamentDep,
    printer_id: Annotated[int | None, Query()] = None,
    printer: PrinterQuery = None,
    plate_id: Annotated[int, Query(ge=1)] = 1,
    all_plates: Annotated[bool, Query()] = False,
    plate_ids: Annotated[
        list[Annotated[int, Field(ge=1)]] | None, Query(max_length=MAX_PLATES)
    ] = None,
) -> FilamentOptions:
    """ScadBuddy's own spools, each under its SB number, joined to where each is loaded
    (#87, #6262 Task 7).

    One route rather than three calls from the browser, because the join is the part
    with the traps in it: a spool's tray may be any printer's while
    ``inventory-remain`` covers one, ``remain: -1`` means unknown and so does
    ``used_grams: 0``.

    ``printer_id`` is what turns "the inventory" into "the inventory, and where it is on
    this printer": without one the spools are still listed, with their tray, but
    Bambuddy's reconciled remaining weights are not. It is also what reads the mounted
    nozzles (#78).

    ``all_plates`` answers for an all-plates print: one row per slot any plate uses, in
    place of ``plate_id``'s, so a slot only a later plate uses still gets a spool.
    ``plate_ids`` answers the same way for just those plates (#3652).
    """
    meta = require_output(outputs, output_id)
    settings = store.load()
    route = await opening_route(settings, printers, printer=printer, printer_id=printer_id)
    if route is not None:
        # A native run's filaments (#3818 tier A, D1): the trays, with the SB spool in
        # each (#6262), and no Bambuddy call.
        return await native_filaments(
            OutputSource(store=outputs, meta=meta, uploads=uploads, settings=settings),
            route,
            filament.inventory,
            presets=filament.presets,
            plate_id=plate_id,
            all_plates=all_plates,
            plate_ids=plate_ids,
        )
    async with client_for(settings) as client:
        return await filament_options_for_output(
            client,
            outputs,
            uploads,
            meta,
            settings,
            printer_id=printer_id,
            plate_id=plate_id,
            all_plates=all_plates,
            plate_ids=plate_ids,
            reads=filament.reads,
        )


@router.get(
    "/outputs/{output_id}/choices",
    response_model=ChoicesView,
    summary="What the print dialog offers for this output",
)
async def get_choices(
    output_id: OutputIdPath,
    outputs: OutputsDep,
    uploads: UploadsDep,
    store: SettingsStoreDep,
    rack: RackUsageDep,
    paths: PathsDep,
    printers: PrintersDep,
    filament: FilamentDep,
    slicing: SlicingDep,
    dialog_reads: DialogReadsDep,
    printer_id: Annotated[int | None, Query()] = None,
    printer: PrinterQuery = None,
) -> ChoicesView:
    """Printers, installed nozzles, quality tiers and processes, plates with the last one
    used, and the filament step — one read for the whole dialog (spec §3). On a printer
    a run reaches natively (``printer``, plan 2026-10-18 D2) nothing is read of Bambuddy."""
    meta = require_output(outputs, output_id)
    settings = store.load()
    remembered = settings.model_print_choices.get(meta.slug)
    # The remembered printer opens a native route only: Bambuddy's choices fall back
    # from a remembered printer that is gone themselves (`choices_for`).
    opening, opening_id = remembered_printer(printer, printer_id, remembered)
    route = await opening_route(settings, printers, printer=opening, printer_id=opening_id)
    reads = ChoiceReads(
        outputs, uploads, store, rack, paths, printers, filament, slicing, dialog_reads
    )
    return await _output_choices(meta, settings, route, reads, printer_id=printer_id)


@dataclass(frozen=True)
class ChoiceReads:
    """What `get_choices` reads an output's choices from."""

    outputs: OutputStore
    uploads: BambuddyUploadStore
    store: SettingsStore
    rack: RackUsageStore
    paths: DataPaths
    printers: Printers
    filament: Filament
    slicing: Slicing
    dialog_reads: DialogReads


def _choice_reads(
    outputs: OutputsDep,
    uploads: UploadsDep,
    store: SettingsStoreDep,
    rack: RackUsageDep,
    paths: PathsDep,
    printers: PrintersDep,
    filament: FilamentDep,
    slicing: SlicingDep,
    dialog_reads: DialogReadsDep,
) -> ChoiceReads:
    return ChoiceReads(
        outputs, uploads, store, rack, paths, printers, filament, slicing, dialog_reads
    )


async def _output_choices(
    meta: OutputMeta,
    settings: StoredSettings,
    route: RunRoute | None,
    reads: ChoiceReads,
    *,
    printer_id: int | None,
    all_plates: bool = False,
) -> ChoicesView:
    """`get_choices` for an output once its opening ``route`` is known: a native
    route's from the registry and ScadBuddy's own spools, else Bambuddy's for
    ``printer_id``. Its filaments are plate 1's slots, or with ``all_plates`` every slot
    any plate prints (#10171)."""
    if route is not None:
        native_view = await native_choices(
            OutputSource(store=reads.outputs, meta=meta, uploads=reads.uploads, settings=settings),
            settings,
            route,
            remembered=settings.model_print_choices.get(meta.slug),
            profiles=reads.slicing.profiles,
            registry=reads.printers,
            inventory=reads.filament.inventory,
            presets=reads.filament.presets,
            rack=reads.rack,
            all_plates=all_plates,
        )
        return await with_lan_printers(native_view, settings, reads.printers)
    async with (
        offering_lan_printers(settings, reads.printers),
        dialog_client(settings, reads.dialog_reads) as client,
    ):
        view = await choices_for_output(
            client,
            reads.outputs,
            reads.uploads,
            meta,
            settings,
            printer_id=printer_id,
            cache=reads.paths.cache,
            catalogue_key=catalogue_name_key(reads.store.kek),
            refresh_claim=catalogue_refresh_claim(reads.store.defaults.database_url),
            rack=reads.rack,
            reads=reads.filament.reads,
            all_plates=all_plates,
        )
    return await with_lan_printers(view, settings, reads.printers)


def _export_files(state: StateDep) -> ExportFiles:
    return export_files(state)


def _registry_id(printer: str | None) -> str | None:
    """``printer`` in the registry's spelling of a row's id, as `PrintRunRequest` reads
    it. A value that is not a UUID is a 422 that names the parameter (#10193)."""
    if printer is None:
        return None
    try:
        return str(UUID(printer))
    except ValueError:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"`printer` must be a printer's id, a UUID as the printers list gives it;"
            f" {printer[:64]!r} is not one. For a Bambuddy printer's number, send `printer_id`.",
        ) from None


async def _require_printer(printers: Printers, printer: str) -> None:
    """A 404 for a ``printer`` the registry has no row for (#10193). The dialog's reads
    fall back from such a printer to Bambuddy's configured one, which is right for a
    remembered choice and wrong for a file made for the printer the caller named."""
    if await asyncio.to_thread(printers.store.get, printer) is None:
        raise ApiError(
            status.HTTP_404_NOT_FOUND,
            f"There is no printer {printer}. Send the `id` of a printer the printers list gives.",
        )


@router.get(
    "/outputs/{output_id}/printer.3mf",
    response_class=Response,
    responses={200: {"content": {THREE_MF_MEDIA_TYPE: {}}}},
    summary="Download the 3MF as a Bambu Studio project for a printer",
)
async def download_for_printer(
    output_id: OutputIdPath,
    reads: Annotated[ChoiceReads, Depends(_choice_reads)],
    library_catalogue: CatalogueDep,
    library: PrintLibraryDep,
    printer_id: Annotated[int | None, Query()] = None,
    printer: PrinterQuery = None,
) -> Response:
    """#10164: the output as the Bambu Studio project a print of it would slice, in one
    request that stays open while the file is made. `POST
    /print/outputs/{output_id}/printer-export` makes the same file as an operation to
    follow (#10194), which a caller that cannot hold a request open uses. For
    ``printer`` (or ``printer_id``), else the printer in Settings, else the first
    printer a run reaches over the LAN. It is laid out for that printer as a print's
    copy is, each slot any plate prints takes the spool the print dialog opens on (the
    model's remembered spool while its colour fits, else the colour match), and
    ``Metadata/project_settings.config`` holds the whole printer, process and filament
    presets with the model's remembered process overrides, so Bambu Studio needs no
    preset installed (`bambuddy/printer_export.py`). Nothing is uploaded, sliced or
    queued. A ``printer`` that is not a UUID is a 422, and one the registry has no row
    for a 404 (#10193). Any other refusal is the run's own: 422 for a slot with no
    spool, a layout that does not fit or a 3MF that cannot be read, 409 for a
    model.json that refuses its print settings, 503 without Bambu Studio's profiles.
    `GET /outputs/{output_id}/model.3mf` is the saved file."""
    payload, name = await export_for_printer(
        ExportReads(reads, library_catalogue, library),
        output_id,
        printer=_registry_id(printer),
        printer_id=printer_id,
    )
    return Response(
        payload,
        media_type=THREE_MF_MEDIA_TYPE,
        headers={"content-disposition": attachment(name), "cache-control": "no-store"},
    )


@dataclass(frozen=True)
class ExportReads:
    """What the export for a printer reads: the route's dependencies, or the same
    services as the operation's run takes them from the state
    (`printer_export/operations.py`)."""

    choices: ChoiceReads
    catalogue: Catalogue
    library: PrintLibrary


async def _export_naming(
    reads: ExportReads, output_id: str, printer: str | None
) -> tuple[OutputMeta, StoredSettings, NativeSliceStarter, OutputNaming]:
    """The export's refusals that read no 3MF: an output or a printer that does not
    exist, no native slicer, a model.json that refuses its print settings. The
    operation's check makes them before it writes a record."""
    meta = require_output(reads.choices.outputs, output_id)
    settings = reads.choices.store.load()
    if printer is not None:
        await _require_printer(reads.choices.printers, printer)
    starter = reads.choices.slicing.starter
    if starter is None:
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, NATIVE_SLICER_UNAVAILABLE)
    naming = await LocalOutputs(reads.choices.outputs, reads.catalogue).naming(meta)
    if naming.invalid_meta is not None:
        raise invalid_meta(naming.invalid_meta)
    return meta, settings, starter, naming


async def refuse_printer_export(reads: ExportReads, output_id: str, printer: str | None) -> None:
    await _export_naming(reads, output_id, printer)


def printer_export_name(meta: OutputMeta) -> str:
    return download_filename(meta).removesuffix(".3mf") + "-printer.3mf"


async def export_for_printer(
    export: ExportReads, output_id: str, *, printer: str | None, printer_id: int | None
) -> tuple[bytes, str]:
    """The file `download_for_printer` answers and the name it is saved under.
    ``printer`` is in the registry's spelling (`_registry_id`)."""
    reads, library = export.choices, export.library
    meta, settings, starter, naming = await _export_naming(export, output_id, printer)
    route = await opening_route(settings, reads.printers, printer=printer, printer_id=printer_id)
    source = ExportSource(
        store=reads.outputs,
        meta=meta,
        uploads=reads.uploads,
        settings=settings,
        stem=None,
        print_settings=naming.print_settings,
        part_settings=naming.part_settings,
        native=await library.serving_native() if route is not None else None,
    )
    # Before any read of Bambuddy: no library copy stands in for a 3MF that cannot be read.
    await source.require_readable()
    # Every slot any plate prints (#10171): the project is the whole file's.
    view = await _output_choices(
        meta, settings, route, reads, printer_id=printer_id, all_plates=True
    )
    request = opening_request(
        view,
        settings.model_print_choices.get(meta.slug),
        printer=route.row.id if route is not None and route.row is not None else printer,
        printer_id=printer_id,
    )
    sb = None
    if route is not None:
        # As the run's plan reads them (`bambuddy/operations.py` `preview_run`).
        sb = await read_sb_spools(
            reads.filament.reads, route.row, route.status, request.filament_plan
        )
    async with maybe_client(settings, native=route is not None) as client:
        payload = await printer_export(
            client,
            source,
            settings,
            request,
            starter,
            route=route,
            sb=sb,
            reads=reads.filament.reads,
        )
    return payload, printer_export_name(meta)


class PrinterExportRequest(BaseModel):
    """Which printer the file is made for; with neither, the route picks as
    `GET /print/outputs/{output_id}/printer.3mf` does."""

    model_config = ConfigDict(extra="forbid")

    printer: str | None = Field(
        default=None, max_length=64, description="A printer's id, as the printers list gives it."
    )
    printer_id: int | None = Field(default=None, description="A Bambuddy printer's number.")


@router.post(
    "/outputs/{output_id}/printer-export",
    response_model=PrinterExport,
    summary="Make the 3MF as a Bambu Studio project for a printer, as an operation",
    responses=OPERATION_RESPONSES,
)
async def start_printer_export(
    output_id: OutputIdPath,
    body: PrinterExportRequest,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> PrinterExport | JSONResponse:
    """#10194: the file of `GET /print/outputs/{output_id}/printer.3mf`, made without
    a request held open. The answer is 202 with the operation once its checks passed;
    follow `GET /operations/{id}` until its `status` is `succeeded` or `failed`. Its
    `result` (and a 200 here, for a repeat of a finished request) names the file: `url`
    is where to `GET` it, `name` what to save it as, with its `size` and `sha256`. The
    file is kept for a limited time, so read it when the operation ends. A refusal that
    needs no 3MF read answers here, as the GET route answers it (404, 409, 422 for a
    `printer` that is not a UUID, 503); any other is the operation's `error`. Send an
    `Idempotency-Key`; the same key and body never make the file twice."""
    request = {
        "output_id": output_id,
        "printer": _registry_id(body.printer),
        "printer_id": body.printer_id,
    }
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds[PRINTER_EXPORT_KIND],
        subject=printer_export_subject(output_id),
        request=request,
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, PrinterExport)


@router.get(
    "/outputs/{output_id}/printer-exports/{sha256}/printer.3mf",
    response_class=Response,
    responses={200: {"content": {THREE_MF_MEDIA_TYPE: {}}}},
    summary="Download a finished printer export",
)
async def download_printer_export(
    output_id: OutputIdPath,
    sha256: Annotated[str, Path(pattern="^[0-9a-f]{64}$")],
    outputs: OutputsDep,
    files: Annotated[ExportFiles, Depends(_export_files)],
) -> Response:
    """The file a `printer_export` operation made for this output (its result's
    `url`). 404 for an output that does not exist, and for a file that was never made
    for it or is no longer kept: start the export again."""
    meta = require_output(outputs, output_id)
    found = await files.open(output_id, sha256)
    if found is None:
        raise ApiError(
            status.HTTP_404_NOT_FOUND,
            "This printer export is not kept any more, or was never made for this output."
            " Start it again with POST /print/outputs/{output_id}/printer-export.",
        )
    # The store's read is closed however the response ends, a caller gone early included.
    closing = AsyncExitStack()
    closing.push_async_callback(found.chunks.aclose)
    return ClosingStreamingResponse(
        found.chunks,
        closing=closing,
        media_type=THREE_MF_MEDIA_TYPE,
        headers={
            "content-disposition": attachment(printer_export_name(meta)),
            "content-length": str(found.size),
            "cache-control": "no-store",
        },
    )


async def _held_in(inventory: FilamentInventory, route: RunRoute) -> TrayView | None:
    """The SB spool in each of ``route``'s trays and the shelf, a Postgres read (#6262)."""
    assert route.row is not None and route.status is not None, "a native route is a report's"
    return await route_trays(inventory, route.row, route.status)


async def _named(
    options: FilamentOptions, route: RunRoute, presets: SpoolPresetSource
) -> FilamentOptions:
    """``options`` with each SB spool's preset named for the printer's mounted nozzle
    (`name_held_presets`, #9094), so the dialog says which preset a slot slices with. The
    names are a label only: a failed read is logged and ``options`` answered unnamed."""
    assert route.status is not None
    numbers = [option.sb_number for option in options.spools if option.sb_number is not None]
    nozzle = route.status.nozzles[0].nozzle_diameter if route.status.nozzles else None
    if not numbers or not nozzle:
        return options
    try:
        held = await presets.presets(numbers)
    except DATABASE_ERRORS as error:
        logger.warning(
            "could not read the spools' presets to name them",
            extra={"printer_id": route.printer_id, "error": type(error).__name__},
        )
        return options
    return name_held_presets(options, held, nozzle, route.printer.model)


async def native_filaments(
    source: PrintSource,
    route: RunRoute,
    inventory: FilamentInventory,
    *,
    plate_id: int,
    all_plates: bool,
    plate_ids: list[int] | None,
    presets: SpoolPresetSource | None = None,
) -> FilamentOptions:
    """The filament step on a native run (#3818 tier A, D1): no Bambuddy call. With
    ``presets``, each SB spool's preset is named (`_named`) for the dialog."""
    assert route.status is not None
    options = await filament_options(
        None,
        source,
        printer_id=route.printer_id,
        plate_id=plate_id,
        all_plates=all_plates,
        plate_ids=plate_ids,
        trays_from=route.status,
        held=await _held_in(inventory, route),
    )
    return options if presets is None else await _named(options, route, presets)


async def native_choices(
    source: PrintSource,
    settings: StoredSettings,
    route: RunRoute,
    *,
    remembered: ModelPrintChoices | None,
    profiles: Profiles | None,
    registry: Printers,
    inventory: FilamentInventory,
    presets: SpoolPresetSource,
    rack: RackUsage | None,
    all_plates: bool = False,
) -> ChoicesView:
    """The dialog's choices on a native run (D2-D5): the registry, the report, the
    image's presets and the trays with the SB spool in each; no Bambuddy call.
    ``all_plates`` is `choices_for`'s."""
    view = await native_choices_for(
        source,
        settings,
        route,
        remembered=remembered,
        profiles=profiles,
        rows=await asyncio.to_thread(registry.store.list),
        held=await _held_in(inventory, route),
        rack=rack,
        all_plates=all_plates,
    )
    view.filaments = await _named(view.filaments, route, presets)
    return view


async def failed_before_queueing(state: AppState, run_subject: str) -> str | None:
    """`newest_failure` over this process's print runs."""
    return await newest_failure(state.print_runs.store, run_subject)


async def newest_run(state: AppState, run_subject: str) -> PrintRun | None:
    """The subject's newest run, read once for its failure and its LAN print (#4540
    review); ``None`` with a database that does not answer."""
    return await read_latest(state.print_runs.store.latest_for_output, run_subject)


def lan_reads(registry: Printers, latest: PrintRun | None, places: QueuePlace) -> LanProgress:
    """A LAN print's progress from its printer's report (plan 2026-10-16 Task 9), over
    the newest run read already: no second read of the run. A queued run's place is
    counted at the read (``places``, #8908)."""
    return LanProgress(given_run(latest), registry.store, registry.reports, places=places)


@router.get(
    "/outputs/{output_id}/progress",
    response_model=PrintProgress | None,
    summary="How the last print of this output is going",
)
async def get_progress(
    output_id: OutputIdPath,
    outputs: OutputsDep,
    uploads: UploadsDep,
    links: PrintLinksDep,
    store: SettingsStoreDep,
    observer: PrintProgressDep,
    follows: FollowsDep,
    state: StateDep,
    registry: PrintersDep,
) -> PrintProgress | None:
    """Follow this output's last print, slice then queue (#89), or over the LAN
    (``route: "lan"``, from the printer's report).

    ``null`` means this output has never been printed — that is an answer, not an
    error, and the send bar shows nothing rather than a failure.

    When the output's newest run failed before it queued anything, that failure is the
    progress (``route: "run"``, #1049): such a run leaves no slice job or queue item to
    follow, and read as never printed once the dialog that started it was gone.

    ``settled`` is what says the polling can stop.
    """
    meta = require_output(outputs, output_id)
    latest = await newest_run(state, meta.id)
    failed = failure_of(latest)
    progress: PrintProgress | None
    places = state.print_runs.store.queue_place
    lan = None if failed is not None else await lan_reads(registry, latest, places).read(meta.id)
    if lan is not None:
        # A LAN print's progress is its printer's report: no client is built (D3).
        progress = lan
    elif failed is not None:
        # Nothing was queued, so nothing of Bambuddy's is read (AC2).
        progress = from_failed_run(failed, bambuddy_url=queue_url(store.load()))
    elif not queued_on_bambuddy(meta):
        progress = None  # never printed, or only over the LAN: no client (AC2)
    else:
        async with client_for(store.load()) as client:
            progress = await progress_for(client, meta, uploads=uploads, links=links)
    observer.observe(meta, progress)
    # Someone is looking at a print that is still moving: make sure it is followed
    # (#268, #1053). Its follow may have given up on a quiet print, or been sent before
    # there was one. In the background: a Temporal that does not answer never holds this
    # read up. It needs only the client and queue, never the print runs' store.
    if progress is not None and not progress.settled:
        follows.ensure(meta.id)
    return progress


#: Asks for a native print's destinations (#3818 tier A Task 5, D6).
NativeQuery = Annotated[
    bool,
    Query(
        description="A print on the native path: ScadBuddy's own library folders, no projects,"
        " and Bambuddy is not asked"
    ),
]


async def _serving_native(library: PrintLibraryDep) -> NativeLibrary:
    native = await library.serving_native()
    if native is None:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "ScadBuddy's own library does not serve (library_backend is bambuddy), so a"
            " native print has no destinations",
        )
    return native


@router.get("/projects", response_model=ProjectChoices, summary="Bambuddy's projects and folders")
async def get_projects(
    store: SettingsStoreDep,
    uploads: UploadsDep,
    library: PrintLibraryDep,
    native: NativeQuery = False,
) -> ProjectChoices:
    """Every Bambuddy project, with the library folder that belongs to it (#79), and
    every library folder of no project, a destination of its own (#3651).

    Also the default project (``last_project_id``), which only Settings changes (#3188),
    the picker's sort, and when each destination was last touched. ScadBuddy models no
    relationship between a model and a project: which prints belong to a project is on
    the project's own page, and keeping a second answer here would be a copy that goes
    stale.
    """
    settings = store.load()
    touches = await uploads.destination_touches()
    if native:
        # D6: a native print is filed in a native folder; projects are Bambuddy's.
        folders = await (await _serving_native(library)).folders()
        return ProjectChoices(
            folders=_destination_folders(folders, touches, None),
            sort=settings.destination_sort,
        )
    async with client_for(settings) as client:
        return await describe_projects(
            client,
            last_project_id=settings.last_project_id,
            sort=settings.destination_sort,
            touches=touches,
            inbox_id=settings.library_folder_id,
        )


#: The most content one default asks about: a batch of library files, or an arrange's.
MAX_DEFAULT_CONTENT = 100


@router.get(
    "/projects/default",
    response_model=DefaultDestination,
    summary="Where some content is filed by default",
)
async def get_default_project(
    store: SettingsStoreDep,
    uploads: UploadsDep,
    outputs: OutputsDep,
    output_id: Annotated[list[str] | None, Query(max_length=MAX_DEFAULT_CONTENT)] = None,
    library_file_id: Annotated[list[int] | None, Query(max_length=MAX_DEFAULT_CONTENT)] = None,
    native: NativeQuery = False,
) -> DefaultDestination:
    """The project a print or Generate of these outputs and library files opens on
    (#3651): the one project they are all in already, else the Settings default
    (``last_project_id``, #3188), else none. ``reason`` says which. A native print has
    no project (D6): none, with nothing asked of Bambuddy."""
    if native:
        return DefaultDestination()
    metas = [require_output(outputs, one) for one in dict.fromkeys(output_id or [])]
    settings = store.load()
    async with client_for(settings) as client:
        return await default_destination(
            client,
            uploads,
            settings,
            outputs=metas,
            library_file_ids=list(dict.fromkeys(library_file_id or [])),
        )


#: A new project's subject keeps this much of its name (#3856): enough to tell it apart.
PROJECT_NAME_SUBJECT_CHARS = 200


def project_subject(body: ProjectRequest) -> str:
    """The project linked, or the name of the one created: one completion label per project on the
    Activity page, not one for them all (#3856). The name is prefixed, so one that reads
    like a model's slug or ``library:89`` never shares that subject's completion label.

    The name is what a person typed, and it is shown to everyone who reads the
    operations record or the Activity facets, as the project itself is in Bambuddy.

    The create keeps this subject once the project has an id, so its completion label is apart
    from the ``project:<id>`` one its later links share: the record says what was
    asked for, and the id is not known until Bambuddy answers. Two creates of one name
    share a completion label, as two asks for the same thing would."""
    if body.project_id is not None:
        return f"project:{body.project_id}"
    if body.name:
        return f"project-name:{body.name[:PROJECT_NAME_SUBJECT_CHARS]}"
    return "project"


@router.post(
    "/projects",
    response_model=ProjectView,
    summary="Create or link a project",
    responses=OPERATION_RESPONSES,
)
async def post_project(
    body: ProjectRequest,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> ProjectView | JSONResponse:
    """``POST /api/v1/projects/`` and ``POST /api/v1/library/folders/`` with
    ``project_id``, which is the pairing Bambuddy's own UI makes.

    With ``project_id`` an existing project is linked instead of created, and its folder
    is left alone if it already has one — linking twice must not leave Bambuddy with two
    folders of the same name.
    """
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["create_project"],
        subject=project_subject(body),
        request=body,
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, ProjectView)


@router.post(
    "/outputs/{output_id}/project",
    response_model=AttachResult,
    summary="File this output's queue entries under its project",
    responses=OPERATION_RESPONSES,
)
async def post_attach_project(
    output_id: OutputIdPath,
    body: ProjectAttach,
    response: Response,
    outputs: OutputsDep,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> AttachResult | JSONResponse:
    """``add-queue`` now, and ``add-archives`` for whatever the entries have produced.

    Separate from the run because neither id exists when a print starts: a plate's
    queue item only exists once it has sliced, and an archive only exists once a print
    has finished. Calling this again later is how the archives eventually land on the
    project's page, and attaching the same id twice is Bambuddy's to dedupe.
    """
    require_output(outputs, output_id)
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["attach_project"],
        subject=output_id,
        # Unset fields stay unset: an omitted project_id is the remembered one (#317).
        request={"output_id": output_id, "body": body.model_dump(mode="json", exclude_unset=True)},
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, AttachResult)
