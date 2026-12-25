"""The prints API (#308, epic #305; print-history plan §2.4).

A print is one Bambuddy archive linked to one of ScadBuddy's outputs (#306), to a
Bambuddy library file ScadBuddy printed (#976), or to a model or (#6394) a native library
file a person imported it onto (#4698, `api/print_imports.py`), keyed by the archive's id.
The list is driven by those links (``print_links``, keyed by print subject since
#1750), so an
archive printed from anywhere else is never listed: this is ScadBuddy's print history,
not a copy of Bambuddy's. A library file's print has no
template, parameters or files of ScadBuddy's: only the archive's. Bambuddy stays the source of
truth for the print; its reads are kept 30 s (`ArchiveCache`) and nothing else of it
is stored.

Every URL handed out is ScadBuddy's own: the output's files under ``/api/v1/outputs``
and the archive's media through the proxy in `scadbuddy.api.prints`.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import time
from collections.abc import Awaitable, Sequence
from datetime import UTC, date, datetime, timedelta
from pathlib import PurePosixPath
from typing import Annotated, Literal

import psycopg
from fastapi import APIRouter, Header, Path, Query, Response, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, model_serializer

from scadbuddy.api.deps import (
    ConfigDep,
    FetcherDep,
    HistoryDep,
    OutputsDep,
    PathsDep,
    PrintLinksDep,
    PrintRunsDep,
    SettingsStoreDep,
    UploadsDep,
)
from scadbuddy.api.media import THUMBNAIL_VERSION
from scadbuddy.api.operations import (
    OPERATION_RESPONSES,
    IdempotencyKey,
    run_operation,
)
from scadbuddy.api.params import schema_of
from scadbuddy.api.prints import PHOTO_NAME, ArchiveIdPath
from scadbuddy.attachments.component import PrintAttachmentsDep
from scadbuddy.bambuddy import linking
from scadbuddy.bambuddy.archive_cache import ArchiveCache
from scadbuddy.bambuddy.attachments import Attachment, AttachmentStore, backfill_runs
from scadbuddy.bambuddy.client import BambuddyClient, client_for
from scadbuddy.bambuddy.component import ArchiveCacheDep
from scadbuddy.bambuddy.costs import archive_cost, run_cost
from scadbuddy.bambuddy.filaments import FilamentPlan
from scadbuddy.bambuddy.lan_files import lan_subtask, start_by_file, starts_by_files
from scadbuddy.bambuddy.linking import link_library_prints, scan_library_by_hash
from scadbuddy.bambuddy.models import (
    ArchiveDetail,
    ArchiveRun,
    LibraryFile,
    PrinterMedia,
    ProcessValue,
    TimelapseInfo,
)
from scadbuddy.bambuddy.options import PrintOptions
from scadbuddy.bambuddy.part_settings import PartSettingsMap, parts_set_only
from scadbuddy.bambuddy.prime_tower import PrimeTowerChoice
from scadbuddy.bambuddy.print_links import (
    LinkedPrint,
    PrintImport,
    PrintLinkStore,
)
from scadbuddy.bambuddy.print_source import is_sliced, printable
from scadbuddy.bambuddy.resolver import PrintChoices
from scadbuddy.bambuddy.runs import LanPending, PrintRun, PrintRunStore
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.bambuddy.supports import SupportsChoice
from scadbuddy.bambuddy.uploads import BambuddyUploadStore
from scadbuddy.core.config import Config
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.problems import ApiError
from scadbuddy.core.tracing import span
from scadbuddy.library.catalogue import PrintSequence
from scadbuddy.library.deeplink import edit_path
from scadbuddy.library.history import ModelHistory
from scadbuddy.library.libraries import CheckoutFetcher
from scadbuddy.library.output_rows import Role
from scadbuddy.library.outputs import (
    MODEL_NAME,
    PREVIEW_NAME,
    OutputMeta,
    OutputNotFoundError,
    OutputStore,
    download_filename,
)
from scadbuddy.library.settings_store import SettingsStore
from scadbuddy.library.slugs import MAX_MODEL_ID_LENGTH, MODEL_ID_PATTERN
from scadbuddy.operations.component import OperationsDep
from scadbuddy.operations.store import OperationAccepted
from scadbuddy.print_library.component import PrintLibraryDep
from scadbuddy.print_library.ids import is_native_id
from scadbuddy.print_library.native import NativeLibrary
from scadbuddy.render.runner import OpenSCADError
from scadbuddy.render.schema import ParamValue

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/prints", tags=["prints"])

#: The status of a linked archive Bambuddy no longer has (plan §2.4, #310).
DELETED_STATUS = "deleted_in_bambuddy"
#: An archive Bambuddy reports no status for.
UNKNOWN_STATUS = "unknown"
#: Bambuddy's archives page. It has no per-archive route (``App.tsx`` at 14da007).
ARCHIVES_PAGE = "/archives"
MAX_LIMIT = 100
DEFAULT_LIMIT = 50
#: How many linked prints one list request examines at most, each an archive read
#: from Bambuddy: a filter that matches little returns what it found so far, with
#: a cursor to carry on from, rather than sweeping the whole history (#609 review).
MAX_SCANNED = 200
#: How many archive reads one list request has in flight at once.
READ_CONCURRENCY = 8
#: How many template revisions' defaults one list request reads at once (#2359).
DEFAULTS_CONCURRENCY = 4
#: The days either side of a batch's links its archives are looked for in one list
#: read: Bambuddy dates an archive by its dispatch, a link is seen after it (#2359).
ARCHIVE_WINDOW_SLACK = timedelta(days=1)
#: The rows that list read asks for, per linked print in the batch: room for the
#: prints made outside ScadBuddy in the same days. The ones past it are read singly.
ARCHIVE_WINDOW_ROWS = 4
MAX_ARCHIVE_WINDOW = 500
#: A cursor is the last archive id of the page before; opaque to the client.
CURSOR_PATTERN = r"^[1-9][0-9]{0,17}$"

_PHOTO = re.compile(PHOTO_NAME)


class _Response(BaseModel):
    """A field with a default is still always sent, so the schema lists it as
    required and the generated clients need no ``?? []`` (#310, #311)."""

    model_config = ConfigDict(json_schema_serialization_defaults_required=True)


class PrintCover(_Response):
    """The image a history card shows: a photo of the print, else Bambuddy's thumbnail."""

    kind: Literal["photo", "thumbnail"]
    #: Sized for the card: a photo shrunk to a WebP (#2355), not the 1680x1080 original.
    url: str
    #: The image whole, for the lightbox.
    full_url: str


class PrintSummary(_Response):
    #: The row's key in the list, stable across pages. This handler gives
    #: ``archive:<archive id>``. Go core's answer gives the copy's id
    #: (``tools/go/core/internal/printgroups`` ``Copy.ID``): ``lan:<run>:<start>`` for every
    #: LAN start, with an archive or not, ``archive:<archive id>`` for an archived print
    #: from Bambuddy's queue or an import, ``send:<queue item>`` for a queue send with no
    #: archive yet and ``wait:<run>:<list>:<place>`` for a run still waiting to start.
    id: str
    #: The Bambuddy archive; None for a LAN start that no archive records, which only
    #: Go core's answer lists. The print page (``GET /prints/{archive_id}``) needs one.
    archive_id: int | None
    #: The ScadBuddy print run the print came from, which ties a LAN start with no
    #: archive to its printer's working job; None when the list does not read it (this
    #: handler reads none).
    run_id: str | None = None
    #: The output printed; None for a library file's print (``library_file_id``) and
    #: for an imported one.
    output_id: str | None
    #: The output's template, or the model an imported print is linked to (#4698); None
    #: for a library file's print.
    slug: str | None
    #: The Bambuddy library file printed, for a print of one (#976); else None.
    library_file_id: int | None
    #: That file's name in Bambuddy's library now (#1755); None for an output's print,
    #: and once the file is gone from Bambuddy or could not be read.
    library_file_name: str | None
    #: The queue item the print came from, when it was linked by it; None for one
    #: found by its sliced file's hash (#1751: the history's Waiting row).
    queue_item_id: int | None = None
    #: The output's name, or a library file's print's name in Bambuddy.
    output_name: str | None
    #: Bambuddy's (``completed``, ``failed``, ``printing``, …), or
    #: ``deleted_in_bambuddy`` for a linked archive Bambuddy no longer has.
    status: str
    printer_id: int | None
    #: The printer's name in Bambuddy now (#2363); in the detail, else as Bambuddy
    #: recorded it on the print's runs. None for a printer Bambuddy has no longer.
    printer_name: str | None
    started_at: datetime | None
    completed_at: datetime | None
    actual_time_seconds: int | None
    filament_used_grams: float | None
    cover: PrintCover | None
    has_timelapse: bool
    #: ScadBuddy-side attachments (#309); 0 until that lands.
    attachment_count: int
    #: The output's parameters whose value differs from the template's defaults at
    #: the revision it was rendered from (the current one when that is gone). None
    #: when no schema could be read for it, and for a library file's print.
    params_diff: dict[str, ParamValue] | None
    run_count: int
    #: The 3D preview's URL, the detail's ``preview_glb`` file: the output's preview,
    #: or the plate printed of a library file ScadBuddy can read a mesh from. None for
    #: anything else.
    preview_glb_url: str | None = None


class PrintPage(_Response):
    items: list[PrintSummary]
    #: Pass as ``cursor`` for the next page; None when no linked print is left. A
    #: page can hold fewer than ``limit`` prints, or none, and still have a cursor:
    #: one request examines at most `MAX_SCANNED` prints, so a filter that matches
    #: little is answered a stretch of history at a time.
    next_cursor: str | None = None


class PrintProvenance(_Response):
    # "model_version" trips pydantic's reserved "model_" prefix; see OutputMeta.
    model_config = ConfigDict(
        protected_namespaces=(), json_schema_serialization_defaults_required=True
    )

    slug: str
    model_version: str | None
    params: dict[str, ParamValue]
    output_id: str
    #: The "Customize from this" route of the UI (#80), relative to it.
    edit_url: str


class PrintFile(_Response):
    #: ``library_file`` is the Bambuddy library file a library print was made from
    #: (#1753); ``preview_glb`` is the output's preview, or the library file's plate.
    kind: Literal["output_3mf", "sliced", "source", "preview_glb", "library_file"]
    name: str
    size: int | None
    url: str


class PrintPhoto(_Response):
    name: str
    url: str


class TimelapseFrame(_Response):
    """A still of the timelapse: where it is in the video, and its JPEG (#2512)."""

    timestamp: float
    url: str


class PrintTimelapse(_Response):
    url: str
    #: Its first still, to show until it plays. Bambuddy extracts the stills with ffmpeg,
    #: which took 20-26 s for one print, so the detail does not wait for them (#2360).
    poster_url: str
    #: Its stills and Bambuddy's probe of it (`TimelapseFrames`), read after the detail.
    frames_url: str
    #: The name to save it under, with its own container's extension: Bambuddy keeps what
    #: the printer recorded, which is not always an MP4 (#3107).
    filename: str


class TimelapseFrames(_Response):
    #: None when Bambuddy could not probe the video; it still plays.
    info: TimelapseInfo | None
    #: None of them when Bambuddy could not extract them.
    frames: list[TimelapseFrame] = []


class PlateThumbnail(_Response):
    index: int
    url: str
    #: What the plate holds (#2055, as #929 names a plate), read from what was printed: the
    #: output's 3MF or the library file. ``None`` when nothing names it or it is unreadable.
    name: str | None = None


class PrintAttachment(_Response):
    """A photo or video added in ScadBuddy (#309, plan §2.5)."""

    id: int
    kind: Literal["photo", "video"]
    caption: str | None = None
    #: The file, through ScadBuddy (Range supported).
    url: str
    #: The file's name as it was added (its extension the type its bytes are).
    filename: str
    size_bytes: int
    #: The templates whose gallery already has a copy (``promote``).
    promoted_to: list[str] = []
    created_at: datetime | None = None
    #: The run of the print it belongs to (one of ``outcome.runs``), or None when it is
    #: not assigned to a run (#9558).
    run_id: int | None = None


def attachment_view(attachment: Attachment) -> PrintAttachment:
    return PrintAttachment(
        id=attachment.id,
        kind=attachment.kind,
        caption=attachment.caption,
        url=_prints_url(attachment.archive_id, f"attachments/{attachment.id}/file"),
        filename=attachment.filename,
        size_bytes=attachment.size_bytes,
        promoted_to=attachment.promoted_to,
        created_at=attachment.created_at,
        run_id=attachment.run_id,
    )


class PrintMedia(_Response):
    #: The photo Bambuddy captured when the print finished, named
    #: ``finish_<ts>_<hex>.jpg`` (plan L11); None when it took none.
    finish_photo: PrintPhoto | None = None
    #: Every other photo of the print, in Bambuddy's order.
    photos: list[PrintPhoto] = []
    timelapse: PrintTimelapse | None = None
    plate_thumbnails: list[PlateThumbnail] = []
    attachments: list[PrintAttachment] = []


class PrintedRun(ArchiveRun):
    """A run of the print, as Bambuddy recorded it, unless its filament reading
    cannot be this print's (#950)."""

    #: The run's grams are far over the archive's: a spool's weight, most likely,
    #: not what the print used. Its ``cost`` is then the run's own price per gram
    #: at the archive's grams, not the cost Bambuddy worked out from the reading.
    filament_reading_suspect: bool = False


class PrintOutcome(_Response):
    status: str
    failure_reason: str | None = None
    #: The slicer's estimate.
    estimated_time_seconds: int | None = None
    actual_time_seconds: int | None = None
    filament_used_grams: float | None = None
    filament_type: str | None = None
    filament_color: str | None = None
    cost: float | None = None
    printer_id: int | None = None
    printer_name: str | None = None
    #: Every run of the archive: a reprint inside Bambuddy is a run, not an archive.
    runs: list[PrintedRun] = []


class PrintFilamentSlot(_Response):
    """One filament slot the sliced file used, and how much of it (#1860)."""

    slot_id: int
    used_grams: float | None = None
    filament_type: str | None = None
    #: ``#RRGGBB``.
    color: str | None = None


class PrintSlicing(_Response):
    """What the sliced file says about the print, as Bambuddy read it (#1860)."""

    #: The printer model the file was sliced for.
    sliced_for_model: str | None = None
    bed_type: str | None = None
    layer_height_mm: float | None = None
    total_layers: int | None = None
    nozzle_diameter_mm: float | None = None
    nozzle_temperature_c: float | None = None
    bed_temperature_c: float | None = None
    #: The objects on the plate, by name.
    objects: list[str] = []
    filament_used_mm: float | None = None
    filament_slots: list[PrintFilamentSlot] = []


#: Scalars of Bambuddy's archive the detail lists under "other" (#1860): every field it
#: answers that is not one of these, nor a server path, nor a structure.
_SHOWN_ELSEWHERE = frozenset(
    {
        *ArchiveDetail.model_fields,
        "file_path",
        "f3d_path",
        "duplicates",
        "duplicate_count",
        "duplicate_sequence",
        "created_by_id",
    }
)

ScalarValue = str | int | float | bool | None

#: Names of archive fields "other" never passes on, whatever Bambuddy adds: who made it,
#: where it is on Bambuddy's disk or network, and anything that may be a credential.
_PRIVATE_FIELD = re.compile(
    r"(?:^|_)(?:path|dir|file|url|uri|ip|mac|host|address|token|secret|password|passwd"
    r"|key|apikey|auth|credential|credentials|cookie|session|user|username|email"
    r"|created_by|owner|code|serial|sn)(?:_|$)",
    re.IGNORECASE,
)
#: Names `_PRIVATE_FIELD` would hide that are known to be harmless: a currency is an ISO
#: code, not an access code.
_PUBLIC_FIELD = frozenset({"currency_code"})


class PrintRecord(_Response):
    """Bambuddy's bookkeeping of the print (#1860)."""

    project_id: int | None = None
    project_name: str | None = None
    designer: str | None = None
    makerworld_url: str | None = None
    external_url: str | None = None
    notes: str | None = None
    tags: str | None = None
    is_favorite: bool | None = None
    quantity: int = 1
    #: When Bambuddy made the archive: the print was dispatched.
    created_at: datetime | None = None
    last_run_at: datetime | None = None
    successful_run_count: int = 0
    failed_run_count: int = 0
    #: The actual time against the slicer's estimate, in percent.
    time_accuracy_percent: float | None = None
    #: What the runs used, by the spools' readings.
    filament_actual_grams: float | None = None
    energy_kwh: float | None = None
    energy_cost: float | None = None
    #: Every other scalar field Bambuddy's archive answers, by its own name, so a field
    #: ScadBuddy does not map yet is still shown; never one named for a path, an address,
    #: a user or a credential (`_PRIVATE_FIELD`).
    other: dict[str, ScalarValue] = {}


def _slicing(archive: ArchiveDetail) -> PrintSlicing:
    extra = archive.extra_data
    return PrintSlicing(
        sliced_for_model=archive.sliced_for_model,
        bed_type=archive.bed_type,
        layer_height_mm=archive.layer_height,
        total_layers=archive.total_layers,
        nozzle_diameter_mm=archive.nozzle_diameter,
        nozzle_temperature_c=archive.nozzle_temperature,
        bed_temperature_c=archive.bed_temperature,
        objects=list(extra.printable_objects.values()),
        filament_used_mm=extra.filament_used_mm,
        filament_slots=[
            PrintFilamentSlot(
                slot_id=slot.slot_id,
                used_grams=slot.used_g,
                filament_type=slot.type,
                color=slot.color,
            )
            for slot in extra.filament_slots
        ],
    )


def _record(archive: ArchiveDetail) -> PrintRecord:
    other = {
        name: value
        for name, value in sorted((archive.model_extra or {}).items())
        if name not in _SHOWN_ELSEWHERE
        and (name in _PUBLIC_FIELD or not _PRIVATE_FIELD.search(name))
        and (value is None or isinstance(value, str | int | float | bool))
    }
    return PrintRecord(
        project_id=archive.project_id,
        project_name=archive.project_name,
        designer=archive.designer,
        makerworld_url=archive.makerworld_url,
        external_url=archive.external_url,
        notes=archive.notes,
        tags=archive.tags,
        is_favorite=archive.is_favorite,
        quantity=archive.quantity,
        created_at=archive.created_at,
        last_run_at=archive.last_run_at,
        successful_run_count=archive.successful_run_count,
        failed_run_count=archive.failed_run_count,
        time_accuracy_percent=archive.time_accuracy,
        filament_actual_grams=archive.total_filament_actual_grams,
        energy_kwh=archive.energy_kwh,
        energy_cost=archive.energy_cost,
        other=other,
    )


class PrintLinks(_Response):
    #: Bambuddy's archives page; None when the archive is gone from it.
    bambuddy_url: str | None
    #: The template's customizer in the UI, relative to it (an imported print's model's
    #: too); None for a library file's.
    customize_url: str | None


class PrintAgainSeed(_Response):
    """#9480 — the choices Print again opens the print dialog on, in the shape of a run
    request (`PrintRunRequest`): this print's printer and plate, one copy, and what the
    run that queued or started it recorded. A null field was not recorded, and the dialog
    keeps its own choice for it."""

    printer_id: int | None = None
    #: The registry printer the run printed on (`PrintRun.printer`).
    printer: str | None = None
    #: The plate this print printed: an archive is one plate's print.
    plate_id: int = 1
    copies: int = 1
    project_id: int | None = None
    folder_id: int | None = None
    #: From `PrintRunResult.request` (`RecordedChoices`): null for a run recorded before it.
    filament_plan: FilamentPlan | None = None
    choices: PrintChoices | None = None
    options: PrintOptions | None = None
    print_sequence: PrintSequence | None = None
    filament_profiles: list[str] | None = None
    supports: SupportsChoice | None = None
    prime_tower: PrimeTowerChoice | None = None
    filament_process_values: bool | None = None
    repair_mesh: bool | None = None
    file_settings: bool | None = None
    part_settings: PartSettingsMap | None = None
    process_overrides: dict[str, ProcessValue] | None = None
    filament_settings: dict[int, dict[str, ProcessValue]] | None = None

    _parts_set_only = model_serializer(mode="wrap")(
        lambda self, handler: parts_set_only(handler(self), maps=("part_settings",))
    )


class PrintAgain(_Response):
    """#9480 — what Print again opens the print dialog on: one file, and the choices
    (`seed`). It runs a print run like every other print, so it takes the LAN path where
    the printer has one, and needs nothing of Bambuddy's archive."""

    #: The output it opens on; null when it opens on a library file.
    output_id: str | None = None
    #: The model of that output, which the dialog reads its remembered choices under;
    #: null when it opens on a library file.
    slug: str | None = None
    #: The library file it opens on: the print's own sliced file while the library still
    #: holds it, else the library file the print was made from; null for an output.
    library_file_id: int | None = None
    library_file_name: str | None = None
    #: The file is sliced already (#2671): the dialog queues it as it was sliced, so the
    #: seed's slicer choices and settings do not apply to it.
    sliced: bool = False
    seed: PrintAgainSeed


class PrintDetail(PrintSummary):
    archive_id: int
    #: The output the print came from; None for a library file's print and for an
    #: imported one.
    provenance: PrintProvenance | None
    #: For a print a person imported onto a model (#4698) or a library file (#6394): the
    #: source its 3MF was read from, the file's name, size and hash. None for every other
    #: print.
    imported: PrintImport | None = None
    files: list[PrintFile]
    media: PrintMedia
    outcome: PrintOutcome
    #: What the archive's printer holds (plan A5); only with ``?printer_media=1``.
    printer_media: PrinterMedia | None = None
    links: PrintLinks
    #: What the sliced file says (#1860); None once Bambuddy no longer has the archive.
    slicing: PrintSlicing | None = None
    #: Bambuddy's bookkeeping of the print (#1860); None once it no longer has it.
    record: PrintRecord | None = None
    #: The slicer settings per filament slot the print was laid out with (#5627), from
    #: the ScadBuddy run that queued it, or started it over the LAN (#5661)
    #: (``PrintRunResult.part_settings``): only the request's, which a reprint sends
    #: again; a template's ``part_print_settings`` (#5626) apply again on their own. None
    #: for none, or for a print no recorded run queued or started.
    part_settings: PartSettingsMap | None = None
    #: The process settings that run's request set (#2998,
    #: ``PrintRunResult.process_overrides``), which a reprint sends again as
    #: ``process_overrides``; the template's ``print_settings`` apply again on their own.
    #: None as ``part_settings`` is.
    process_overrides: dict[str, ProcessValue] | None = None
    #: The filament settings per slot that run's request set (#9179,
    #: ``PrintRunResult.filament_settings``), which a reprint sends again as
    #: ``filament_settings``. None as ``part_settings`` is.
    filament_settings: dict[int, dict[str, ProcessValue]] | None = None
    #: What Print again opens the print dialog on (#9480); null when nothing of the print
    #: is left to print: no sliced file, output or library file.
    print_again: PrintAgain | None = None

    _parts_set_only = model_serializer(mode="wrap")(
        lambda self, handler: parts_set_only(handler(self), maps=("part_settings",))
    )


class _ByFile:
    """The run is named by nothing but the archive's file name, which only the archive's
    read gives (`_run_by_file`)."""


_BY_FILE = _ByFile()


async def _recorded_run(
    cache: ArchiveCache,
    client: BambuddyClient,
    links: PrintLinkStore,
    runs: PrintRunStore,
    link: LinkedPrint,
) -> tuple[ArchiveDetail | None, PrintRun | None]:
    """The archive, and the run that queued or started ``link``'s print, whose result
    records its settings per slot (#5627), process settings (#2998), filament settings
    (#9179) and other choices (#9480). A
    print on Bambuddy's queue names that run through its queue item's send. A LAN print
    names it through the start it became (#5661): a recorded start, else the archive's
    file name (`_run_by_file`). The send
    and the recorded start are read while the archive is fetched; only the file name
    waits for it (#5733). The settings are None when nothing names a run exactly (a send
    recorded before #1751, a print queued outside ScadBuddy, a reprint made in Bambuddy
    under another name) or the run is pruned. A failed read of them is logged and gives
    None, so the print record still loads. A failed fetch cancels the read, and a read
    that fails with an error `_guarded` does not catch cancels the fetch."""
    # A task group, so a failed task cancels the other and waits for it: the request's
    # database read never outlives the request (#5739). The caller sees the error itself.
    try:
        async with asyncio.TaskGroup() as group:
            fetch = group.create_task(cache.archive(client, link.archive_id))
            read = group.create_task(_guarded(_named_run(links, runs, link), link))
    except ExceptionGroup as failed:
        raise failed.exceptions[0] from None
    archive, named = fetch.result(), read.result()
    run: PrintRun | None = (
        await _guarded(_run_by_file(links, runs, link, archive), link)
        if isinstance(named, _ByFile)
        else named
    )
    return archive, run


async def _guarded[T](read: Awaitable[T], link: LinkedPrint) -> T | None:
    try:
        return await read
    except (psycopg.Error, ValueError):
        logger.warning(
            "could not read a print's part settings", extra={"archive_id": link.archive_id}
        )
        return None


async def _named_run(
    links: PrintLinkStore, runs: PrintRunStore, link: LinkedPrint
) -> PrintRun | _ByFile | None:
    """The run a send or a recorded LAN start names, or `_BY_FILE` when neither is
    recorded for a link found by content hash. An imported print has no run (#4698)."""
    if link.matched_by == "import":
        return None
    if link.queue_item_id is not None:
        send = await links.send(link.queue_item_id)
        if send is None or send.run_id is None:
            return None
        return await runs.get(send.run_id)
    # A link found by content hash (a LAN print, or a reprint made inside Bambuddy) names
    # no queue item (`PrintLink.queue_item_id` is optional), so no send.
    recorded = await links.lan_start(link.archive_id)
    if recorded is None:
        return _BY_FILE
    run = await runs.get(recorded.run_id)
    # The archive can belong to another subject since the record was made: that
    # subject's print is not this run's. A pruned run gives none.
    subject = PrintSubject.parse(link.subject).run_subject
    return run if run is not None and run.output_id == subject else None


async def _run_by_file(
    links: PrintLinkStore,
    runs: PrintRunStore,
    link: LinkedPrint,
    archive: ArchiveDetail | None,
) -> PrintRun | None:
    """The run whose LAN start ``link``'s archive became (#5661), from the archive's file
    name (`lan_files.start_by_file`: exactly one start of one run of the link's own
    subject has that name, whatever the run's status: never a guess). None when another
    archive became that start already (#8306: a reprint of the file from the printer's
    own storage): the start keeps its first archive. The recorded link is kept when the
    archive is deleted later, and `_named_run` follows it."""
    subject = PrintSubject.parse(link.subject).run_subject
    if archive is None:
        return None
    subtask = lan_subtask(archive.filename)
    if subtask is None:
        return None
    found = start_by_file(
        link.archive_id, archive.filename, await runs.lan_started(subject, [subtask])
    )
    if found is None:
        return None
    run, recorded = found
    try:
        if not await links.record_lan_start(recorded):
            return None
    except psycopg.Error:
        # The run is found exactly; only the record is lost, and the next read tries again.
        logger.warning(
            "could not record a LAN print's start", extra={"archive_id": link.archive_id}
        )
    return run


async def _sliced_file_id(links: PrintLinkStore, link: LinkedPrint, run: PrintRun) -> int | None:
    """The sliced file ``link``'s print printed (#9480), as the run recorded it. A LAN
    print's start names its own (`LanStarted.sliced_library_file_id`, #8618), else a start
    of the run's first plate takes the run's (`PrintRunResult.sliced_library_file_id` is
    that plate's). A print on Bambuddy's queue takes the run's when its send is of the
    run's first plate. None when nothing names the file exactly: another plate's file is
    never this print's."""
    result = run.result
    if result is None:
        return None
    if link.queue_item_id is not None:
        send = await links.send(link.queue_item_id)
        if send is None or send.run_id != run.id or send.plate_id is None:
            return None
        sends = await links.run_sends(PrintSubject.parse(link.subject), run.id)
        first = sends[0].plate_id if sends else None
        return result.sliced_library_file_id if send.plate_id == first else None
    recorded = await links.lan_start(link.archive_id)
    if recorded is None or recorded.run_id != run.id:
        return None
    start = next((each for each in result.lan if each.subtask_name == recorded.subtask_name), None)
    if start is None:
        return None
    if start.sliced_library_file_id is not None:
        return start.sliced_library_file_id
    first_plate = result.lan[0].plate_id
    if start.plate_id is None or start.plate_id != first_plate:
        return None
    return result.sliced_library_file_id


def _again_seed(
    link: LinkedPrint, archive: ArchiveDetail | None, printer_id: int | None, run: PrintRun | None
) -> PrintAgainSeed:
    """`PrintAgainSeed`: this print's printer and plate, one copy, and what its run
    recorded (#9480)."""
    plate = archive.plate_id if archive is not None and archive.plate_id else link.plate_id
    seed = PrintAgainSeed(
        printer_id=printer_id,
        printer=run.printer if run is not None else None,
        plate_id=plate or 1,
    )
    result = run.result if run is not None else None
    if result is None:
        return seed
    seed = seed.model_copy(
        update={
            "project_id": result.project_id,
            "folder_id": result.folder_id,
            "part_settings": result.part_settings,
            "process_overrides": result.process_overrides,
            "filament_settings": result.filament_settings,
        }
    )
    chosen = result.request
    if chosen is None:
        return seed
    return seed.model_copy(
        update={
            # A plan of Bambuddy spool ids (an older client's) names no SB spool: the
            # dialog seeds its own spools then.
            "filament_plan": chosen.filament_plan if chosen.filament_plan.ids == "sb" else None,
            "choices": chosen.choices,
            "options": chosen.options,
            "print_sequence": chosen.print_sequence,
            "filament_profiles": chosen.filament_profiles,
            "supports": chosen.supports,
            "prime_tower": chosen.prime_tower,
            "filament_process_values": chosen.filament_process_values,
            "repair_mesh": chosen.repair_mesh,
            "file_settings": chosen.file_settings,
        }
    )


async def _print_again(
    links: PrintLinkStore,
    files: _LibraryFiles,
    link: LinkedPrint,
    meta: OutputMeta | None,
    file: LibraryFile | None,
    seed: PrintAgainSeed,
    run: PrintRun | None,
) -> PrintAgain | None:
    """What Print again opens the dialog on (#9480): the print's own sliced file while
    the library holds it, else the output it came from, else the library file it was
    made from (``file``); None when none of them is left."""
    sliced_id = await _sliced_file_id(links, link, run) if run is not None else None
    sliced = await files.file(sliced_id) if sliced_id is not None else None
    if sliced_id is not None and sliced is not None and is_sliced(sliced.file_type):
        return PrintAgain(
            library_file_id=sliced_id, library_file_name=sliced.filename, sliced=True, seed=seed
        )
    if meta is not None:
        return PrintAgain(output_id=meta.id, slug=meta.slug, seed=seed)
    if link.library_file_id is not None and file is not None:
        return PrintAgain(
            library_file_id=link.library_file_id,
            library_file_name=file.filename,
            sliced=is_sliced(file.file_type),
            seed=seed,
        )
    return None


async def _link_lan_prints(
    cache: ArchiveCache,
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    links: PrintLinkStore,
    runs: PrintRunStore,
) -> None:
    """Link the archives of the LAN starts no archive names yet (#5724): a LAN start has
    no queue item, so nothing else links its print. Each subject with such a start since
    `linking.LAN_LINK_WINDOW` is scanned by its slices' hashes
    (`linking.link_lan_starts`), at most `linking.LAN_SCANS_PER_CALL` per call and once per
    `linking.LAN_SCAN_INTERVAL`; the read skips the subjects scanned within it (#5749).
    Each archive found that names no start yet is read once, and the scan's archives are
    matched together (`lan_files.starts_by_files`, #8316): a start that exactly one of them
    names gets it, and one that two name (a reprint from the printer's own storage) gets
    neither, as the orders read decides (`orders/archives.py` `link_lan_archives`). A
    failure is logged, never raised: the list still loads, and a later call tries again."""
    now = time.monotonic()
    try:
        pending = await runs.lan_unnamed(
            datetime.now(UTC) - linking.LAN_LINK_WINDOW,
            linking.LAN_PENDING_LIMIT,
            skip=linking.recent_lan_scans(now),
        )
    except psycopg.Error:
        logger.exception("could not read the LAN prints to link")
        return
    claimed: list[LanPending] = []
    for row in pending:
        if len(claimed) >= linking.LAN_SCANS_PER_CALL:
            break
        if linking.claim_lan_scan(row.subject, now):
            claimed.append(row)
    gate = asyncio.Semaphore(linking.LAN_SCAN_CONCURRENCY)

    async def scan(row: LanPending) -> None:
        subject = PrintSubject.from_run_subject(row.subject)
        async with gate:
            try:
                found = await linking.link_lan_starts(
                    client, uploads, links, subject, row.first, row.last
                )
                filenames: dict[int, str | None] = {}
                for link in found:
                    if await links.lan_start(link.archive_id) is not None:
                        continue
                    archive = await cache.archive(client, link.archive_id)
                    filenames[link.archive_id] = None if archive is None else archive.filename
                subtasks = sorted(
                    {name for f in filenames.values() if (name := lan_subtask(f)) is not None}
                )
                started = await runs.lan_started(row.subject, subtasks)
                for recorded in starts_by_files(filenames, started):
                    await links.record_lan_start(recorded)
            # One failed record ends this subject's scan (#8316), on purpose: the claim
            # is released, so a later call scans the subject again.
            except (ApiError, psycopg.Error, ValueError):
                linking.release_lan_scan(row.subject)
                logger.exception("could not link a LAN print", extra={"subject": subject.key})

    await asyncio.gather(*(scan(row) for row in claimed))


def _prints_url(archive_id: int, path: str) -> str:
    return f"/api/v1/prints/{archive_id}/{path}"


def _photos(archive: ArchiveDetail) -> list[str]:
    """The photos the proxy can serve: Bambuddy's names are all of this shape."""
    return [name for name in archive.photos if _PHOTO.fullmatch(name)]


def _cover(archive: ArchiveDetail) -> PrintCover | None:
    # A print still going has no photo of its own yet: the archive's are an earlier
    # run's, when this is a reprint (#8297).
    photos = [] if archive.status in UNFINISHED_STATUSES else _photos(archive)
    if photos:
        # The one Bambuddy captured at the end of the print, when it did (plan L11).
        chosen = archive.finish_photo if archive.finish_photo in photos else photos[0]
        full = _prints_url(archive.id, f"photos/{chosen}")
        return PrintCover(
            kind="photo", url=f"{full}?size=card&v={THUMBNAIL_VERSION}", full_url=full
        )
    if archive.thumbnail_path:
        thumbnail = _prints_url(archive.id, "thumbnail")
        return PrintCover(kind="thumbnail", url=thumbnail, full_url=thumbnail)
    return None


#: Bambuddy's statuses of a print that has not finished: it fills ``completed_at`` on
#: one still printing, about when it created the archive (#2362).
#:
#: An archive's ``status`` is a free ``String(20)``, not an enum (``models/archive.py``
#: L68 at v1.2.5.6). The one in-progress value Bambuddy writes on an archive is
#: ``printing`` (``services/archive.py`` L1364-1365, ``main.py`` L3719 and L3937); its
#: finished ones are ``completed``, ``failed``, ``cancelled`` and ``archived``. The other
#: four are the queue's and the scheduler's in-progress states (``print_scheduler.py``
#: L4765 ``running``, L4827 ``pending``), kept here so one carried onto an archive never
#: reads as finished. Sources at
#: https://github.com/maziggy/bambuddy/tree/d80414b518b602448192abd74506369b523cf29b/backend/app
#: (v1.2.5.6); `test_every_recorded_archive_status_is_known` holds the list to the
#: recordings (#2904).
UNFINISHED_STATUSES = frozenset({"pending", "queued", "printing", "running", "paused"})
#: The statuses of a print that has ended, from the same sources.
FINISHED_STATUSES = frozenset({"completed", "failed", "cancelled", "archived", "aborted"})


def _completed_at(archive: ArchiveDetail) -> datetime | None:
    """When the print finished: never while it is still going, nor before it started."""
    finished = archive.completed_at
    if finished is None or archive.status in UNFINISHED_STATUSES:
        return None
    started = archive.started_at
    if started is not None and _utc(finished) < _utc(started):
        return None
    return finished


def _summary(
    link: LinkedPrint,
    meta: OutputMeta | None,
    archive: ArchiveDetail | None,
    params_diff: dict[str, ParamValue] | None,
    file_name: str | None = None,
) -> PrintSummary:
    if meta is not None:
        name = meta.name
    else:
        name = (archive.print_name if archive is not None else None) or link.name
    return PrintSummary(
        id=f"archive:{link.archive_id}",
        archive_id=link.archive_id,
        queue_item_id=link.queue_item_id,
        output_id=None if meta is None else meta.id,
        slug=link.slug if meta is None else meta.slug,
        library_file_id=link.library_file_id,
        library_file_name=file_name,
        output_name=name,
        status=DELETED_STATUS if archive is None else archive.status or UNKNOWN_STATUS,
        printer_id=(
            archive.printer_id
            if archive is not None and archive.printer_id is not None
            else link.printer_id
        ),
        printer_name=None,  # From the printers, read only for the prints that are shown.
        started_at=None if archive is None else archive.started_at,
        completed_at=None if archive is None else _completed_at(archive),
        actual_time_seconds=None if archive is None else archive.actual_time_seconds,
        filament_used_grams=None if archive is None else archive.filament_used_grams,
        cover=None if archive is None else _cover(archive),
        has_timelapse=archive is not None and archive.timelapse_path is not None,
        attachment_count=0,
        params_diff=params_diff,
        run_count=0 if archive is None else archive.run_count,
    )


class _Output(BaseModel):
    meta: OutputMeta
    params: dict[str, ParamValue]


def _read_output(outputs: OutputStore, output_id: str) -> _Output | None:
    try:
        return _Output(meta=outputs.get(output_id), params=outputs.params(output_id))
    except OutputNotFoundError:
        return None


class _Defaults:
    """The templates' default values, once per template revision per request."""

    def __init__(
        self,
        *,
        paths: DataPaths,
        history: ModelHistory,
        config: Config,
        fetcher: CheckoutFetcher,
    ) -> None:
        self._paths = paths
        self._history = history
        self._config = config
        self._fetcher = fetcher
        self._known: dict[tuple[str, str | None], dict[str, ParamValue | None] | None] = {}

    async def read(self, outputs: Sequence[_Output]) -> None:
        """Read the defaults of a page's template revisions at once, ahead of `diff`:
        each can take a schema export, and one after another they were most of a
        page's time (#2359)."""
        keys = [
            key
            for key in dict.fromkeys((o.meta.slug, o.meta.model_version) for o in outputs)
            if key not in self._known
        ]
        found = await _bounded([self._defaults(*key) for key in keys], DEFAULTS_CONCURRENCY)
        self._known.update(zip(keys, found, strict=True))

    async def diff(self, output: _Output) -> dict[str, ParamValue] | None:
        key = (output.meta.slug, output.meta.model_version)
        if key not in self._known:
            self._known[key] = await self._defaults(*key)
        defaults = self._known[key]
        if defaults is None:
            return None
        return {
            name: value
            for name, value in output.params.items()
            if name not in defaults or defaults[name] != value
        }

    async def _defaults(
        self, slug: str, version: str | None
    ) -> dict[str, ParamValue | None] | None:
        # The revision the output was rendered from, else the template as it is now
        # (a version that is a content hash, or a history rewritten under it).
        for requested in dict.fromkeys((version, None)):
            try:
                with span(
                    "prints.template_defaults",
                    attributes={"scadbuddy.slug": slug, "scadbuddy.version": requested or ""},
                ):
                    _, schema = await schema_of(
                        slug,
                        requested,
                        paths=self._paths,
                        history=self._history,
                        config=self._config,
                        version=requested,
                        fetcher=self._fetcher,
                        failure_is_fallback=True,
                    )
            except (ApiError, OpenSCADError):
                continue
            return {parameter.name: parameter.initial for parameter in schema.parameters}
        return None


class _Filters(BaseModel):
    status: str | None = None
    printer_id: int | None = None
    date_from: date | None = None
    date_to: date | None = None
    q: str | None = None


def _utc(when: datetime) -> datetime:
    """``when`` in UTC. Bambuddy's times are naive and are UTC, and are read as such
    here as in `bambuddy.hardware`; an aware one (Postgres's ``first_seen``, or a
    Bambuddy that starts sending offsets) is converted. Mixing the two unconverted
    would date one moment on two different days (#609 review)."""
    return when.replace(tzinfo=UTC) if when.tzinfo is None else when.astimezone(UTC)


def _day(link: LinkedPrint, archive: ArchiveDetail | None) -> date | None:
    """The UTC day the print started, else was dispatched; for a deleted archive, the
    day ScadBuddy first saw it."""
    when = (archive.started_at or archive.created_at) if archive is not None else None
    if when is None:
        when = link.first_seen
    return _utc(when).date() if when is not None else None


def _matches(
    filters: _Filters,
    summary: PrintSummary,
    link: LinkedPrint,
    archive: ArchiveDetail | None,
    output: _Output | None,
) -> bool:
    if filters.status is not None and summary.status != filters.status:
        return False
    if filters.printer_id is not None and summary.printer_id != filters.printer_id:
        return False
    if filters.date_from is not None or filters.date_to is not None:
        day = _day(link, archive)
        if day is None:
            return False
        if filters.date_from is not None and day < filters.date_from:
            return False
        if filters.date_to is not None and day > filters.date_to:
            return False
    if filters.q:
        needle = filters.q.casefold()
        haystack = (
            (archive.print_name or "") if archive is not None else "",
            *(
                (
                    output.meta.name or "",
                    output.meta.slug,
                    json.dumps(output.params, sort_keys=True),
                )
                if output is not None
                else (link.name or "", summary.library_file_name or "")
            ),
        )
        if not any(needle in text.casefold() for text in haystack):
            return False
    return True


def _printer_name(runs: list[ArchiveRun]) -> str | None:
    return next((run.printer_name for run in runs if run.printer_name), None)


async def _printer_names(cache: ArchiveCache, client: BambuddyClient) -> dict[int, str]:
    """Each printer's name in Bambuddy, the one the filter and the print dialog show
    (#2363). Advisory: a failed read names none, and the UI numbers them."""
    try:
        printers = await cache.printers(client)
    except (ApiError, ValueError) as error:
        logger.info("could not read the printers' names", extra={"error": type(error).__name__})
        return {}
    return {printer.id: printer.name for printer in printers}


async def _named(
    cache: ArchiveCache, client: BambuddyClient, items: list[PrintSummary]
) -> list[PrintSummary]:
    """``items`` with their printers' names: one printers read for the page (#2359)."""
    names = await _printer_names(cache, client)
    return [
        item.model_copy(
            update={
                "printer_name": names.get(item.printer_id) if item.printer_id is not None else None
            }
        )
        for item in items
    ]


def _window(batch: Sequence[LinkedPrint]) -> tuple[date | None, date | None]:
    """The days a batch's archives were created in, for one list read of them (#2359).

    Approximate: it is built from when ScadBuddy first saw each print, which for a
    library-linked print can come long after Bambuddy created the archive. Those fall
    outside the window and are read singly; ``prints.archive_window`` records how many
    the list held (#2819)."""
    seen = [_utc(link.first_seen) for link in batch if link.first_seen is not None]
    if not seen:
        return None, None
    return (min(seen) - ARCHIVE_WINDOW_SLACK).date(), (max(seen) + ARCHIVE_WINDOW_SLACK).date()


class _LibraryFiles:
    """The library files prints were made of, once per file per request (#1755). The
    file names a print and lists its files, but the print is Bambuddy's archive: a
    file its library no longer has, or a read that fails, is None, and the print is
    shown without it. A native id is read from ScadBuddy's own library (``native``,
    #6394: a print imported onto one of its files), never from Bambuddy."""

    def __init__(
        self, cache: ArchiveCache, client: BambuddyClient, native: NativeLibrary | None
    ) -> None:
        self._cache = cache
        self._client = client
        self._native = native
        self._known: dict[int, LibraryFile | None] = {}

    async def read(self, file_ids: Sequence[int | None]) -> None:
        """Read the files of a batch of prints at once, ahead of `file`."""
        wanted = [i for i in dict.fromkeys(file_ids) if i is not None and i not in self._known]
        await _bounded([self.file(file_id) for file_id in wanted], READ_CONCURRENCY)

    async def file(self, file_id: int | None) -> LibraryFile | None:
        if file_id is None:
            return None
        if file_id not in self._known:
            try:
                found = (
                    await self._native_file(file_id)
                    if is_native_id(file_id)
                    else await self._cache.library_file(self._client, file_id)
                )
            except ApiError as error:
                logger.warning(
                    "could not read a printed library file",
                    extra={"library_file_id": file_id, "status": error.status},
                )
                found = None
            self._known[file_id] = found
        return self._known[file_id]

    async def name(self, file_id: int | None) -> str | None:
        file = await self.file(file_id)
        return file.filename if file is not None else None

    async def _native_file(self, file_id: int) -> LibraryFile | None:
        if self._native is None:
            return None
        try:
            return await self._native.library_file(file_id)
        except ApiError as error:
            if error.status == status.HTTP_404_NOT_FOUND:
                return None
            raise


async def _bounded[T](calls: Sequence[Awaitable[T]], limit: int) -> list[T]:
    gate = asyncio.Semaphore(limit)

    async def run(call: Awaitable[T]) -> T:
        async with gate:
            return await call

    return list(await asyncio.gather(*(run(call) for call in calls)))


#: #10142 — a list read that wants ScadBuddy's own records only. Go core serves
#: `GET /api/v1/prints` from them and ignores this header; this handler reads Bambuddy for
#: every row, so with the header at ``1`` it answers 404 before it opens a Bambuddy client.
#: The History page sends it on the hot path's backends and takes the 404 as "not served".
RECORDS_ONLY_HEADER = "X-ScadBuddy-Records-Only"
RECORDS_ONLY_REFUSAL = (
    "this list reads Bambuddy's archives; "
    f"a request with {RECORDS_ONLY_HEADER}: 1 asks for ScadBuddy's own records only"
)


@router.get(
    "",
    response_model=PrintPage,
    summary="ScadBuddy's print history",
    description=(
        "The Bambuddy archives ScadBuddy's outputs and the Bambuddy library files it "
        "printed produced, newest first, a page at a time. Filters: the template (`slug`, "
        "which leaves out every library file's print) or one Bambuddy library file "
        "(`library_file_id`, which leaves out every output's; not both), Bambuddy's "
        "`status` (or `deleted_in_bambuddy`), `printer_id`, the day the print started "
        "(`from`, `to`, inclusive) and `q`, matched against the output's, the library "
        "file's and the print's names and the parameter values. The first page of one "
        "library file's history also looks for its reprints made inside Bambuddy, and "
        "every first page looks for the prints started over the LAN that no archive "
        "names yet. One "
        f"request examines at most {MAX_SCANNED} linked prints, so a page can be short, "
        "even empty, and still carry a `next_cursor`."
    ),
)
async def list_prints(
    links: PrintLinksDep,
    attachments: PrintAttachmentsDep,
    uploads: UploadsDep,
    outputs: OutputsDep,
    store: SettingsStoreDep,
    cache: ArchiveCacheDep,
    paths: PathsDep,
    history: HistoryDep,
    config: ConfigDep,
    fetcher: FetcherDep,
    print_runs: PrintRunsDep,
    library: PrintLibraryDep,
    slug: Annotated[
        str | None, Query(pattern=MODEL_ID_PATTERN, max_length=MAX_MODEL_ID_LENGTH)
    ] = None,
    library_file_id: Annotated[int | None, Query(ge=1)] = None,
    print_status: Annotated[str | None, Query(alias="status", max_length=64)] = None,
    printer_id: int | None = None,
    date_from: Annotated[date | None, Query(alias="from")] = None,
    date_to: Annotated[date | None, Query(alias="to")] = None,
    q: Annotated[str | None, Query(max_length=200)] = None,
    limit: Annotated[int, Query(ge=1, le=MAX_LIMIT)] = DEFAULT_LIMIT,
    cursor: Annotated[str | None, Query(pattern=CURSOR_PATTERN)] = None,
    records_only: Annotated[str | None, Header(alias=RECORDS_ONLY_HEADER)] = None,
) -> PrintPage:
    if records_only == "1":
        raise ApiError(status.HTTP_404_NOT_FOUND, RECORDS_ONLY_REFUSAL)
    if slug is not None and library_file_id is not None:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "a print is of a template's output or of a library file: filter by one",
        )
    filters = _Filters(
        status=print_status, printer_id=printer_id, date_from=date_from, date_to=date_to, q=q
    )
    subjects: list[PrintSubject] | None = None
    if slug is not None:
        output_ids = await asyncio.to_thread(outputs.ids_for, slug)
        subjects = [PrintSubject.output(output_id) for output_id in output_ids]
        # The prints a person imported onto the model (#4698).
        subjects.append(PrintSubject.model(slug))
    elif library_file_id is not None:
        subjects = [PrintSubject.library(library_file_id)]
    defaults = _Defaults(paths=paths, history=history, config=config, fetcher=fetcher)
    known: dict[str, _Output | None] = {}
    before = int(cursor) if cursor is not None else None
    items: list[PrintSummary] = []
    #: The outputs of the prints in ``items``, by index, for their ``params_diff``.
    shown: dict[int, _Output] = {}
    #: Each print in ``items``'s link and archive, by index, for its ``preview_glb_url``.
    sources: list[tuple[LinkedPrint, ArchiveDetail | None]] = []

    scanned = 0

    async def page(next_cursor: str | None = None) -> PrintPage:
        # Only for the prints that are shown: the first of each template revision can
        # take a schema export (#609 review), so they are read together (#2359).
        await defaults.read(list(shown.values()))
        diffed = [
            item
            if index not in shown
            else item.model_copy(update={"params_diff": await defaults.diff(shown[index])})
            for index, item in enumerate(items)
        ]
        library_files = [await files.file(link.library_file_id) for link, _ in sources]
        previews = await asyncio.to_thread(
            lambda: [
                _preview_glb_url(
                    outputs, shown[index].meta if index in shown else None, link, archive, file
                )
                for index, ((link, archive), file) in enumerate(
                    zip(sources, library_files, strict=True)
                )
            ]
        )
        diffed = [
            item.model_copy(update={"preview_glb_url": preview})
            for item, preview in zip(diffed, previews, strict=True)
        ]
        named = await _named(cache, client, diffed)
        return PrintPage(items=await _counted(attachments, named), next_cursor=next_cursor)

    async with client_for(store.load()) as client:
        files = _LibraryFiles(cache, client, await library.serving_native())
        if cursor is None:
            # Only the first page can show a print linked now. Any filter can show a
            # LAN print, of an output or of a library file (#5724).
            await _link_lan_prints(cache, client, uploads, links, print_runs.store)
        if cursor is None and slug is None:
            # Only the first page can show a print linked now, and a slug filter
            # leaves every library print out (#1663). The other filters can show
            # one, so they still link.
            await link_library_prints(client, links, uploads=uploads)
            if library_file_id is not None:
                # A reprint made inside Bambuddy has no queue item of ScadBuddy's; only
                # its hash names it (#1755), as an output's progress read finds one.
                await scan_library_by_hash(client, uploads, links, library_file_id)
        while True:
            wanted = min(limit, MAX_SCANNED - scanned)
            batch = await links.page(limit=wanted, before=before, subjects=subjects)
            scanned += len(batch)
            date_from, date_to = _window(batch)
            with span(
                "prints.archive_window", attributes={"scadbuddy.archives": len(batch)}
            ) as current:
                # How many were not kept already, and how many of those the list read
                # held, so a trace shows its hit rate (#2819).
                primed = await cache.prime(
                    client,
                    [link.archive_id for link in batch],
                    date_from=date_from,
                    date_to=date_to,
                    limit=min(ARCHIVE_WINDOW_ROWS * len(batch), MAX_ARCHIVE_WINDOW),
                )
                current.set_attribute("scadbuddy.archives_missing", primed.missing)
                current.set_attribute("scadbuddy.archives_listed", primed.listed)
            archives = await _bounded(
                [cache.archive(client, link.archive_id) for link in batch], READ_CONCURRENCY
            )
            await files.read([link.library_file_id for link in batch])
            for index, (link, archive) in enumerate(zip(batch, archives, strict=True)):
                before = link.archive_id
                output = None
                if link.output_id is not None:
                    if link.output_id not in known:
                        known[link.output_id] = await asyncio.to_thread(
                            _read_output, outputs, link.output_id
                        )
                    output = known[link.output_id]
                    if output is None:
                        continue  # The output went between its link and this read.
                summary = _summary(
                    link,
                    output.meta if output else None,
                    archive,
                    None,
                    await files.name(link.library_file_id),
                )
                if not _matches(filters, summary, link, archive, output):
                    continue
                if output is not None:
                    shown[len(items)] = output
                items.append(summary)
                sources.append((link, archive))
                if len(items) == limit:
                    # A further linked row, whether or not it will pass the filters:
                    # one row from Postgres, no Bambuddy read (#609 review).
                    more = index < len(batch) - 1 or bool(
                        await links.page(limit=1, before=before, subjects=subjects)
                    )
                    return await page(str(before) if more else None)
            if len(batch) < wanted:
                return await page()
            if scanned >= MAX_SCANNED:
                more = bool(await links.page(limit=1, before=before, subjects=subjects))
                return await page(str(before) if more else None)


async def _counted(attachments: AttachmentStore, items: list[PrintSummary]) -> list[PrintSummary]:
    """Each print with how many photos and videos were added to it (#309)."""
    counts = await attachments.counts(
        [item.archive_id for item in items if item.archive_id is not None]
    )
    return [
        item
        if item.archive_id is None
        else item.model_copy(update={"attachment_count": counts.get(item.archive_id, 0)})
        for item in items
    ]


async def _require_print(links: PrintLinksDep, archive_id: int) -> LinkedPrint:
    linked = await links.linked(archive_id)
    if linked is None:
        raise ApiError(
            status.HTTP_404_NOT_FOUND,
            f"archive {archive_id} is not a print of any ScadBuddy output",
        )
    return linked


async def _require_known(links: PrintLinksDep, archive_id: int) -> None:
    """A read that needs no owner: linked, or claimed by an order attempt
    (`PrintLinkStore.known`), as the media proxy's gate."""
    if not await links.known(archive_id):
        raise ApiError(
            status.HTTP_404_NOT_FOUND,
            f"archive {archive_id} is not a print of any ScadBuddy output",
        )


def _files(
    outputs: OutputStore,
    meta: OutputMeta | None,
    archive: ArchiveDetail | None,
    library: list[PrintFile],
) -> list[PrintFile]:
    files = library if meta is None else _output_files(outputs, meta)
    if archive is None:
        return files
    files.append(
        PrintFile(
            kind="sliced",
            name=archive.filename or f"print-{archive.id}.3mf",
            size=archive.file_size,
            url=_prints_url(archive.id, "files/sliced"),
        )
    )
    if archive.source_3mf_path:
        files.append(
            PrintFile(
                kind="source",
                name=PurePosixPath(archive.source_3mf_path).name,
                size=None,
                url=_prints_url(archive.id, "files/source"),
            )
        )
    return files


def _library_files(
    link: LinkedPrint, archive: ArchiveDetail | None, file: LibraryFile | None
) -> list[PrintFile]:
    """A library print's own files, as an output's print lists its 3MF and preview
    (#1753): the library file it was made from, and a preview of the plate printed,
    read from that file as a print of it reads it. None once the file is gone."""
    file_id = link.library_file_id
    if file_id is None or file is None:
        return []
    base = f"/api/v1/print/library/{file_id}"
    files = [
        PrintFile(kind="library_file", name=file.filename, size=file.file_size, url=f"{base}/file")
    ]
    preview = _library_preview_url(link, archive, file)
    if preview is not None:
        stem = PurePosixPath(file.filename).stem or f"library-{file_id}"
        files.append(PrintFile(kind="preview_glb", name=f"{stem}.glb", size=None, url=preview))
    return files


def _library_preview_url(
    link: LinkedPrint, archive: ArchiveDetail | None, file: LibraryFile | None
) -> str | None:
    """The preview of the plate a library print printed, read from the file as a print
    of it reads it; None once the file is gone."""
    file_id = link.library_file_id
    if file_id is None or file is None:
        return None
    # A sliced file has no mesh ScadBuddy reads (#2671): its preview would be a 422.
    if not printable(file.file_type) or is_sliced(file.file_type):
        return None
    plate = (archive.plate_id if archive is not None else None) or link.plate_id or 1
    return f"/api/v1/print/library/{file_id}/preview.glb?plate={plate}"


def _output_url(output_id: str, route: str) -> str:
    return f"/api/v1/outputs/{output_id}/{route}"


def _preview_glb_url(
    outputs: OutputStore,
    meta: OutputMeta | None,
    link: LinkedPrint,
    archive: ArchiveDetail | None,
    file: LibraryFile | None,
) -> str | None:
    """The URL `_files` gives the print's ``preview_glb`` file, or None when it lists
    none. Blocking."""
    if meta is not None:
        return _output_url(meta.id, PREVIEW_NAME) if outputs.has_role(meta.id, "preview") else None
    return _library_preview_url(link, archive, file)


def _output_files(outputs: OutputStore, meta: OutputMeta) -> list[PrintFile]:
    """The output's 3MF and preview, each sized from the blob index (#7256, #7257).
    Blocking."""
    files: list[PrintFile] = []
    name = download_filename(meta)
    own: tuple[tuple[Literal["output_3mf", "preview_glb"], Role, str, str], ...] = (
        ("output_3mf", "model", MODEL_NAME, name),
        ("preview_glb", "preview", PREVIEW_NAME, name.removesuffix(".3mf") + ".glb"),
    )
    for kind, role, route, download in own:
        size = outputs.role_size(meta.id, role)
        if size is not None:
            files.append(
                PrintFile(
                    kind=kind,
                    name=download,
                    size=size,
                    url=_output_url(meta.id, route),
                )
            )
    return files


def _frame_url(archive_id: int, index: int, timelapse_path: str) -> str:
    """Versioned by the timelapse it is a still of (#2903): the browser keeps a still a
    day, and a replaced timelapse must not show the old one's."""
    version = hashlib.sha256(timelapse_path.encode()).hexdigest()[:12]
    return _prints_url(archive_id, f"timelapse/frames/{index}?v={version}")


def _video_suffix(path: str) -> str:
    """The timelapse file's own extension, lower-cased; ``.mp4`` when it has none a file
    name can carry."""
    suffix = PurePosixPath(path).suffix.lower()
    return suffix if re.fullmatch(r"\.[a-z0-9]{1,8}", suffix) else ".mp4"


def _media(link: LinkedPrint, archive: ArchiveDetail, added: list[Attachment]) -> PrintMedia:
    timelapse = None
    if archive.timelapse_path is not None:
        timelapse = PrintTimelapse(
            url=_prints_url(archive.id, "timelapse"),
            poster_url=_frame_url(archive.id, 0, archive.timelapse_path),
            frames_url=_prints_url(archive.id, "timelapse/frames"),
            filename=f"print-{archive.id}-timelapse{_video_suffix(archive.timelapse_path)}",
        )
    plate = archive.plate_id if archive.plate_id is not None else link.plate_id
    # A photo added in ScadBuddy is in the archive's photos too; it is listed once, as
    # an attachment, with its caption.
    attached = {each.archive_photo for each in added if each.archive_photo is not None}
    photos = [
        PrintPhoto(name=name, url=_prints_url(archive.id, f"photos/{name}"))
        for name in _photos(archive)
        if name not in attached
    ]
    finish = next((photo for photo in photos if photo.name == archive.finish_photo), None)
    return PrintMedia(
        finish_photo=finish,
        photos=[photo for photo in photos if photo is not finish],
        timelapse=timelapse,
        plate_thumbnails=(
            [PlateThumbnail(index=plate, url=_prints_url(archive.id, f"plates/{plate}/thumbnail"))]
            if plate is not None and plate >= 1
            else []
        ),
        attachments=[attachment_view(each) for each in added],
    )


async def _plate_names(
    link: LinkedPrint, outputs: OutputStore, client: BambuddyClient, native: NativeLibrary | None
) -> dict[int, str]:
    """#2055 — each plate's name, from what this print was of. Advisory: an unreadable
    source names nothing, and the caption keeps the plate's number."""
    if link.output_id is not None:
        return await outputs.plate_names(link.output_id)
    if link.library_file_id is None:
        return {}
    reads = native if native is not None and is_native_id(link.library_file_id) else client
    try:
        plates = await reads.library_plates(link.library_file_id)
    # The client maps transport failures to ApiError; a body that is not the expected
    # shape is a ValueError (pydantic's ValidationError, or undecodable JSON).
    except (ApiError, ValueError) as error:
        logger.info(
            "could not read a printed library file's plate names",
            extra={"library_file_id": link.library_file_id, "error": type(error).__name__},
        )
        return {}
    return {plate.index: plate.name for plate in plates.plates if plate.name}


async def _with_runs(
    store: AttachmentStore, archive_id: int, added: list[Attachment], runs: list[ArchiveRun]
) -> list[Attachment]:
    """#9558: the attachments, each one made before runs given the run whose window holds
    its ``created_at`` when exactly one does (`backfill_runs`), and that run kept."""
    found = backfill_runs(added, runs)
    if not found:
        return added
    await store.assign_runs(archive_id, found)
    return [
        each.model_copy(update={"run_id": found[each.id], "run_settled": True})
        if each.id in found
        else each
        for each in added
    ]


def _run(run: ArchiveRun, archive_grams: float | None) -> PrintedRun:
    cost, suspect = run_cost(run, archive_grams)
    if not suspect:
        return PrintedRun(**run.model_dump())
    return PrintedRun(**run.model_dump(exclude={"cost"}), cost=cost, filament_reading_suspect=True)


def _with_open_run(archive: ArchiveDetail, runs: list[ArchiveRun]) -> list[ArchiveRun]:
    """``runs`` with the archive's run still printing first, when the list lacks it
    (#8297). Bambuddy's run list hides a run that has not ended (``models/print_log.py``
    ``_hide_open_runs``), while the archive's status and start are that run's
    (``services/print_log.py`` ``mirror_latest_run``) and ``latest_run_id`` names it, at
    https://github.com/maziggy/bambuddy/tree/d3be761f3bd0b6bac78045dc53599331d64c3672/backend/app."""
    latest = archive.latest_run_id
    if (
        latest is None
        or archive.status not in UNFINISHED_STATUSES
        or any(run.id == latest for run in runs)
    ):
        return runs
    still_printing = ArchiveRun(
        id=latest,
        archive_id=archive.id,
        printer_id=archive.printer_id,
        status=archive.status or UNKNOWN_STATUS,
        started_at=archive.started_at,
    )
    return [still_printing, *runs]


def _outcome(
    summary: PrintSummary, archive: ArchiveDetail | None, runs: list[ArchiveRun]
) -> PrintOutcome:
    if archive is None:
        return PrintOutcome(status=summary.status, printer_id=summary.printer_id)
    shown = [_run(run, archive.filament_used_grams) for run in _with_open_run(archive, runs)]
    # Bambuddy's cost includes what it worked out from a suspect reading (#950).
    cost = archive_cost(archive.cost, archive.filament_used_grams, runs)
    return PrintOutcome(
        status=summary.status,
        failure_reason=archive.failure_reason,
        estimated_time_seconds=archive.print_time_seconds,
        actual_time_seconds=archive.actual_time_seconds,
        filament_used_grams=archive.filament_used_grams,
        filament_type=archive.filament_type,
        filament_color=archive.filament_color,
        cost=cost,
        printer_id=summary.printer_id,
        printer_name=summary.printer_name,
        runs=shown,
    )


@router.get(
    "/{archive_id}",
    response_model=PrintDetail,
    summary="One print: provenance, files, media and outcome",
    description=(
        "The print's summary, with the output it came from (template, revision, "
        "parameters; none for a library file's print), every file (ScadBuddy's 3MF and "
        "preview mesh, the sliced file and slicer project Bambuddy kept), its photos, "
        "timelapse and plate image, its outcome and runs, and the slicer settings per "
        "filament slot (`part_settings`), the process settings (`process_overrides`) and "
        "the filament settings per slot (`filament_settings`) the ScadBuddy run that "
        "queued or started it set. "
        "`printer_media=1` also lists what the printer holds for it, which asks the printer."
    ),
)
async def get_print(
    archive_id: ArchiveIdPath,
    links: PrintLinksDep,
    attachments: PrintAttachmentsDep,
    outputs: OutputsDep,
    store: SettingsStoreDep,
    cache: ArchiveCacheDep,
    paths: PathsDep,
    history: HistoryDep,
    config: ConfigDep,
    fetcher: FetcherDep,
    print_runs: PrintRunsDep,
    library: PrintLibraryDep,
    printer_media: bool = False,
) -> PrintDetail:
    link = await _require_print(links, archive_id)
    output = None
    if link.output_id is not None:
        output = await asyncio.to_thread(_read_output, outputs, link.output_id)
        if output is None:
            raise ApiError(
                status.HTTP_404_NOT_FOUND,
                f"the output that printed archive {archive_id} is gone",
            )
    defaults = _Defaults(paths=paths, history=history, config=config, fetcher=fetcher)
    meta = output.meta if output is not None else None
    imported = await links.import_of(archive_id) if link.matched_by == "import" else None

    async with client_for(store.load()) as client:
        archive, run = await _recorded_run(cache, client, links, print_runs.store, link)
        result = run.result if run is not None else None
        diff = await defaults.diff(output) if output is not None else None
        native = await library.serving_native()
        library_files = _LibraryFiles(cache, client, native)
        file = await library_files.file(link.library_file_id)
        summary = _summary(link, meta, archive, diff, file.filename if file else None)
        media = PrintMedia()
        runs: list[ArchiveRun] = []
        on_printer = None
        added = await attachments.for_archive(archive_id)
        summary = summary.model_copy(update={"attachment_count": len(added)})
        if archive is not None:
            runs = (await cache.runs(client, archive_id)).items
            added = await _with_runs(attachments, archive_id, added, runs)
            media = _media(link, archive, added)
            if media.plate_thumbnails:
                names = await _plate_names(link, outputs, client, native)
                media.plate_thumbnails = [
                    thumbnail.model_copy(update={"name": names.get(thumbnail.index)})
                    for thumbnail in media.plate_thumbnails
                ]
            if printer_media:
                on_printer = await client.printer_media(archive_id)
        # The name the list and the filter show, else the one Bambuddy recorded on the
        # print's runs, for a printer it has no longer (#2363).
        printers = await _printer_names(cache, client)
        printer_name = printers.get(summary.printer_id) if summary.printer_id is not None else None
        summary = summary.model_copy(update={"printer_name": printer_name or _printer_name(runs)})
        own_files = _library_files(link, archive, file) if meta is None else []
        again = await _print_again(
            links,
            library_files,
            link,
            meta,
            file,
            _again_seed(link, archive, summary.printer_id, run),
            run,
        )
        files = await asyncio.to_thread(_files, outputs, meta, archive, own_files)
        preview = next((f.url for f in files if f.kind == "preview_glb"), None)
        summary = summary.model_copy(update={"preview_glb_url": preview})
        bambuddy_url = client.config.web_url(ARCHIVES_PAGE) if archive is not None else None

    return PrintDetail(
        **summary.model_dump(),
        provenance=(
            PrintProvenance(
                slug=output.meta.slug,
                model_version=output.meta.model_version,
                params=output.params,
                output_id=output.meta.id,
                edit_url=edit_path(output.meta.id),
            )
            if output is not None
            else None
        ),
        files=files,
        media=media,
        outcome=_outcome(summary, archive, runs),
        printer_media=on_printer,
        slicing=_slicing(archive) if archive is not None else None,
        record=_record(archive) if archive is not None else None,
        part_settings=result.part_settings if result is not None else None,
        process_overrides=result.process_overrides if result is not None else None,
        filament_settings=result.filament_settings if result is not None else None,
        print_again=again,
        imported=imported,
        links=PrintLinks(
            bambuddy_url=bambuddy_url,
            customize_url=(
                f"/m/{output.meta.slug}"
                if output is not None
                else f"/m/{link.slug}"
                if link.slug is not None
                else None
            ),
        ),
    )


#: A still is the same for as long as its timelapse is, which its URL's ``v`` names: the
#: browser keeps it a day.
FRAME_CACHE_CONTROL = "private, max-age=86400"


async def _timelapse_path(cache: ArchiveCache, client: BambuddyClient, archive_id: int) -> str:
    archive = await cache.archive(client, archive_id)
    if archive is None or archive.timelapse_path is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"print {archive_id} has no timelapse")
    return archive.timelapse_path


async def _frames(
    cache: ArchiveCache, client: BambuddyClient, archive_id: int, path: str
) -> list[tuple[float, bytes]]:
    try:
        return await cache.timelapse_frames(client, archive_id, path)
    except ApiError as error:
        logger.info(
            "could not read a timelapse's stills",
            extra={"archive_id": archive_id, "status": error.status},
        )
        return []


@router.get(
    "/{archive_id}/timelapse/frames",
    response_model=TimelapseFrames,
    summary="The timelapse's stills and Bambuddy's probe of it",
    description=(
        "Read apart from the detail (#2360): Bambuddy extracts the stills with ffmpeg and "
        "probes the video with ffprobe, which can take tens of seconds. Each still is a "
        "JPEG at its `url`. No stills, and no `info`, when Bambuddy could not make them; "
        "404 when the print has no timelapse."
    ),
)
async def get_timelapse_frames(
    archive_id: ArchiveIdPath,
    links: PrintLinksDep,
    store: SettingsStoreDep,
    cache: ArchiveCacheDep,
) -> TimelapseFrames:
    await _require_known(links, archive_id)
    async with client_for(store.load()) as client:
        path = await _timelapse_path(cache, client, archive_id)

        async def probe() -> TimelapseInfo | None:
            try:
                return await cache.timelapse_info(client, archive_id, path)
            except ApiError:
                return None

        info, frames = await asyncio.gather(probe(), _frames(cache, client, archive_id, path))
    return TimelapseFrames(
        info=info,
        frames=[
            TimelapseFrame(timestamp=at, url=_frame_url(archive_id, index, path))
            for index, (at, _) in enumerate(frames)
        ],
    )


@router.get(
    "/{archive_id}/timelapse/frames/{index}",
    response_class=Response,
    responses={200: {"content": {"image/jpeg": {}}}},
    summary="One still of the timelapse",
    description="A JPEG; 404 past the last one, or when Bambuddy could not make them.",
)
async def get_timelapse_frame(
    archive_id: ArchiveIdPath,
    index: Annotated[int, Path(ge=0, le=999)],
    links: PrintLinksDep,
    store: SettingsStoreDep,
    cache: ArchiveCacheDep,
) -> Response:
    await _require_known(links, archive_id)
    async with client_for(store.load()) as client:
        path = await _timelapse_path(cache, client, archive_id)
        frames = await _frames(cache, client, archive_id, path)
    if index >= len(frames):
        raise ApiError(status.HTTP_404_NOT_FOUND, f"the timelapse has no still {index}")
    return Response(
        frames[index][1],
        media_type="image/jpeg",
        headers={"Cache-Control": FRAME_CACHE_CONTROL},
    )


async def _forget(store: SettingsStore, cache: ArchiveCache, archive_id: int) -> None:
    """Drop this process's reads of an archive an operation changed. Its run forgets
    them in the worker's own cache, which on ``scadbuddy-print`` is not this one (#1060)."""
    async with client_for(store.load()) as client:
        cache.forget(client, archive_id)


class TimelapsePull(BaseModel):
    #: A ``remote_files[].name`` of the detail's ``printer_media`` (a bare file name).
    filename: str = Field(min_length=1, max_length=255, pattern=r"^[^/\\]+$")


@router.post(
    "/{archive_id}/timelapse/pull",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    responses=OPERATION_RESPONSES,
    summary="Pull a timelapse off the printer onto the print",
    description=(
        "Downloads `filename` from the printer and attaches it to the archive as its "
        "timelapse (Bambuddy's `timelapse/select`, which fetches it over FTP). Only on "
        "an explicit request. The name is one of the detail's "
        "`printer_media.remote_files` (read with `printer_media=1`); Bambuddy answers "
        "404 for a name the printer does not have, and ScadBuddy 409 for an archive "
        "deleted in Bambuddy. The key needs Read Status (the archive is "
        "read first) and Manage Archives; a refusal names the one that was missing."
    ),
)
async def pull_timelapse(
    archive_id: ArchiveIdPath,
    body: TimelapsePull,
    response: Response,
    links: PrintLinksDep,
    ops: OperationsDep,
    store: SettingsStoreDep,
    cache: ArchiveCacheDep,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    await _require_print(links, archive_id)
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["timelapse_pull"],
        subject=f"archive:{archive_id}",
        request={"archive_id": archive_id, "filename": body.filename},
        idempotency_key=idempotency_key,
    )
    await _forget(store, cache, archive_id)
    if isinstance(result, OperationAccepted):
        return JSONResponse(result.model_dump(mode="json"), status_code=status.HTTP_202_ACCEPTED)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
