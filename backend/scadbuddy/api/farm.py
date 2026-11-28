"""``/api/v1/farm/…`` — the farm's context from Bambuddy (#1912): the queue, every
archive with its outcome and aggregate stats, and (#3742) the pictures of the queue's
items and the printers' jobs. The spool inventory is ScadBuddy's own
(``GET /filament/inventory``, #6262 Task 9).

Read only: nothing here writes to Bambuddy, and every call needs only the ``Read
Status`` scope, which a 401/403 names (``bambuddy/errors.py``). Each archive says whether
it is a ScadBuddy print (#4698), so a print to import can be found.
"""

from __future__ import annotations

import logging
from datetime import date
from typing import Annotated, Literal

from fastapi import APIRouter, Path, Query, Request, Response, status
from fastapi.responses import StreamingResponse

from scadbuddy.api.deps import PrintLinksDep, SettingsStoreDep
from scadbuddy.api.prints import MEDIA_RESPONSES, _proxy
from scadbuddy.bambuddy.client import Operation, client_for
from scadbuddy.bambuddy.farm import ArchiveOutcome
from scadbuddy.bambuddy.models import ArchiveStats, QueueItem
from scadbuddy.bambuddy.pictures import queue_item_picture
from scadbuddy.bambuddy.print_links import JobMatches, PrintLinkStore, ScadBuddyJob
from scadbuddy.core.problems import DATABASE_ERRORS, ApiError
from scadbuddy.library.settings_store import SettingsStore

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/farm", tags=["farm"])

#: The states a queue item takes (Bambuddy's ``PrintQueueItem.status``); only these are
#: forwarded, never the caller's own text.
QueueStatus = Literal["pending", "printing", "completed", "failed", "cancelled"]

PrinterFilter = Annotated[int | None, Query(description="One Bambuddy printer's id")]
DateFrom = Annotated[date | None, Query(description="First day, inclusive (created_at)")]
DateTo = Annotated[date | None, Query(description="Last day, inclusive (created_at)")]


#: The queue item states that can carry the "Queued from ScadBuddy" mark (#3741, #5833):
#: a job still to print or printing. Bambuddy's queue item states are pending, printing,
#: completed, failed, skipped and cancelled; it has no "paused" state. Source:
#: maziggy/bambuddy `backend/app/models/print_queue.py` line 140 at commit 918353a
#: (https://github.com/maziggy/bambuddy/blob/918353a945d2993a475d5cf1ce135c52c9e11932/backend/app/models/print_queue.py#L140).
#: A finished or skipped item is history and is not looked up.
MARKED_STATUSES = frozenset({"pending", "printing"})


class FarmQueueItem(QueueItem):
    """A queue item, and whether ScadBuddy queued it (#3741)."""

    #: The output or library file ScadBuddy queued this item for, found only by a record
    #: of this item: the send a run or ScadBuddy's reprint recorded, or a link that names
    #: the item. In the list, set only on a pending or printing item (`MARKED_STATUSES`);
    #: the one item's read (`get_queue_item`, #3744) looks it up in any state.
    #: ``None`` for a finished item in the list, for an item queued from Bambuddy (its
    #: reprint of an archive ScadBuddy linked too), or when ScadBuddy's records cannot be
    #: read. Never taken from Bambuddy's answer.
    scadbuddy: ScadBuddyJob | None = None
    #: The item's picture (#3742), a URL on ScadBuddy's own origin: Bambuddy's thumbnail
    #: of the item's library file or archive through this router (`bambuddy/pictures.py`),
    #: or for plate 2 or later that plate's image (#7458), whoever queued it: ScadBuddy's
    #: item holds the sliced file, drawn in the spools it prints (#8618). ScadBuddy's own
    #: picture only for its item Bambuddy has none of. ``None`` when there is none.
    picture: str | None = None


@router.get("/queue", response_model=list[FarmQueueItem], summary="Bambuddy's print queue")
async def get_queue(
    store: SettingsStoreDep,
    links: PrintLinksDep,
    printer_id: Annotated[
        int | None, Query(description="One printer's items; -1 for items not assigned to one")
    ] = None,
    status: Annotated[QueueStatus | None, Query(description="Only items in this state")] = None,
) -> list[FarmQueueItem]:
    """The queue in Bambuddy's order. Finished items stay in it, so an unfiltered read
    is mostly history: ask for ``status=pending`` or ``printing`` for what is to come.
    Each pending or printing item ScadBuddy queued carries ``scadbuddy`` (#3741); only
    those items are looked up (#5833). Each item's ``picture`` (#3742) is built from
    this one read."""
    async with client_for(store.load()) as client:
        items = await client.queue(printer_id=printer_id, status=status)
    matches = await _jobs(links, [item for item in items if item.status in MARKED_STATUSES])

    def row(item: QueueItem) -> FarmQueueItem:
        job = matches.queue_items.get(item.id)
        picture = queue_item_picture(item, job)
        return FarmQueueItem(**item.model_dump(), scadbuddy=job, picture=picture)

    return [row(item) for item in items]


#: How long the browser keeps a picture (#3742). A library file's or an archive's
#: thumbnail is the same image while its id stands; a printer's cover is kept only when
#: its URL names the job's archive, one per print (`get_printer_cover`).
PICTURE_CACHE_CONTROL = "private, max-age=3600"
PictureId = Annotated[int, Path(ge=1)]


@router.get(
    "/library/{file_id}/thumbnail",
    response_class=StreamingResponse,
    responses=MEDIA_RESPONSES,
    summary="A Bambuddy library file's thumbnail",
)
async def get_library_thumbnail(
    file_id: PictureId, request: Request, store: SettingsStoreDep
) -> Response:
    """Bambuddy's thumbnail of a file in its own library (#3742), for a queue item not
    ScadBuddy's. Always Bambuddy's library, whichever library ScadBuddy serves: the
    queue's ids are Bambuddy's."""
    return await _proxy(
        store,
        request,
        f"/library/files/{file_id}/thumbnail",
        operation="library.thumbnail",
        what="show the file's thumbnail",
        cache_control=PICTURE_CACHE_CONTROL,
    )


@router.get(
    "/archives/{archive_id}/thumbnail",
    response_class=StreamingResponse,
    responses=MEDIA_RESPONSES,
    summary="A Bambuddy archive's thumbnail",
)
async def get_archive_thumbnail(
    archive_id: PictureId, request: Request, store: SettingsStoreDep
) -> Response:
    """Bambuddy's thumbnail of any of its archives (#3742), for a queue item not
    ScadBuddy's. ``/archives`` above already lists every archive; this serves its
    thumbnail only, none of its other files (those stay ``/prints/{id}``'s, which takes
    only an archive ScadBuddy printed)."""
    return await _proxy(
        store,
        request,
        f"/archives/{archive_id}/thumbnail",
        operation="media.thumbnail",
        what="show the thumbnail",
        cache_control=PICTURE_CACHE_CONTROL,
    )


PlateIndex = Annotated[int, Path(ge=1)]


async def _plate_or_cover(
    store: SettingsStore,
    request: Request,
    plate_path: str,
    cover_path: str,
    *,
    plate_operation: Operation,
    cover_operation: Operation,
    cover_what: str,
) -> Response:
    """Bambuddy's image of one plate, else its cover when Bambuddy has no image of that
    plate (#7458): a queue item for plate 2 or later shows its own plate."""
    try:
        return await _proxy(
            store,
            request,
            plate_path,
            operation=plate_operation,
            what="show the plate image",
            cache_control=PICTURE_CACHE_CONTROL,
        )
    except ApiError as error:
        if error.status != status.HTTP_404_NOT_FOUND:
            raise
    return await _proxy(
        store,
        request,
        cover_path,
        operation=cover_operation,
        what=cover_what,
        cache_control=PICTURE_CACHE_CONTROL,
    )


@router.get(
    "/library/{file_id}/plates/{plate}/thumbnail",
    response_class=StreamingResponse,
    responses=MEDIA_RESPONSES,
    summary="One plate's image of a Bambuddy library file",
)
async def get_library_plate_thumbnail(
    file_id: PictureId, plate: PlateIndex, request: Request, store: SettingsStoreDep
) -> Response:
    """Bambuddy's image of one plate of a file in its own library, for a queue item not
    ScadBuddy's that prints that plate (#7458); the file's thumbnail when Bambuddy has
    no image of the plate."""
    return await _plate_or_cover(
        store,
        request,
        f"/library/files/{file_id}/plate-thumbnail/{plate}",
        f"/library/files/{file_id}/thumbnail",
        plate_operation="library.plate_thumbnail",
        cover_operation="library.thumbnail",
        cover_what="show the file's thumbnail",
    )


@router.get(
    "/archives/{archive_id}/plates/{plate}/thumbnail",
    response_class=StreamingResponse,
    responses=MEDIA_RESPONSES,
    summary="One plate's image of a Bambuddy archive",
)
async def get_archive_plate_thumbnail(
    archive_id: PictureId, plate: PlateIndex, request: Request, store: SettingsStoreDep
) -> Response:
    """Bambuddy's image of one plate of any of its archives, for a queue item not
    ScadBuddy's that prints that plate (#7458); the archive's thumbnail when Bambuddy has
    no image of the plate."""
    return await _plate_or_cover(
        store,
        request,
        f"/archives/{archive_id}/plate-thumbnail/{plate}",
        f"/archives/{archive_id}/thumbnail",
        plate_operation="media.plate_thumbnail",
        cover_operation="media.thumbnail",
        cover_what="show the thumbnail",
    )


@router.get(
    "/printers/{printer_id}/cover",
    response_class=StreamingResponse,
    responses=MEDIA_RESPONSES,
    summary="The cover of a printer's job",
)
async def get_printer_cover(
    printer_id: PictureId,
    request: Request,
    store: SettingsStoreDep,
    archive: Annotated[
        int | None,
        Query(ge=1, description="The job's archive, one per print: the browser keeps it"),
    ] = None,
    job: Annotated[
        str | None,
        Query(max_length=512, description="The job's name, with no archive: never kept"),
    ] = None,
) -> Response:
    """Bambuddy's cover image of the job a Bambuddy printer prints (#3742), the status's
    ``cover_url``: maziggy/bambuddy f9080d1 ``backend/app/api/routes/printers.py``
    lines 506-509 (set while it runs or is paused) and 1128 (the route, which takes an
    API key with ``printers:read``). Neither ``archive`` nor ``job`` is sent to Bambuddy:
    they key the browser's copy (`bambuddy/pictures.py` `printer_cover`). Only a cover
    keyed by its archive is kept; job names repeat, so one keyed by its name, or by
    nothing, is fetched again on each load (``no-store``)."""
    del job
    return await _proxy(
        store,
        request,
        f"/printers/{printer_id}/cover",
        operation="printers.cover",
        what="show the cover of the printer's job",
        cache_control=PICTURE_CACHE_CONTROL if archive is not None else "no-store",
    )


@router.get(
    "/queue/{item_id}",
    response_model=FarmQueueItem,
    summary="One item of Bambuddy's print queue",
    responses={404: {"description": "Bambuddy has no such queue item (any more)"}},
)
async def get_queue_item(
    item_id: Annotated[int, Path(ge=1)], store: SettingsStoreDep, links: PrintLinksDep
) -> FarmQueueItem:
    """One queue item, whoever queued it, in any state (#3744): Bambuddy's own
    ``GET /queue/{id}``, one call. A job ScadBuddy queued carries ``scadbuddy`` even
    once it has finished, so its page can go on to the print. A 404 is an item Bambuddy
    no longer has: deleted, or gone with its archive. Its ``picture`` (#3742) is the
    list's."""
    async with client_for(store.load()) as client:
        item = await client.queue_item(item_id)
    job = (await _jobs(links, [item])).queue_items.get(item.id)
    picture = queue_item_picture(item, job)
    return FarmQueueItem(**item.model_dump(), scadbuddy=job, picture=picture)


async def _jobs(links: PrintLinkStore, items: list[QueueItem]) -> JobMatches:
    """Which of ``items`` ScadBuddy queued, in one read; none when its records cannot be
    read, so a database blip costs the marks, never the queue."""
    if not items:
        return JobMatches()
    try:
        return await links.jobs(queue_items=[item.id for item in items])
    except DATABASE_ERRORS:
        logger.warning("print links unreadable; the queue shows no ScadBuddy marks")
        return JobMatches()


@router.get("/stats", response_model=ArchiveStats, summary="The farm's print statistics")
async def get_stats(
    store: SettingsStoreDep, date_from: DateFrom = None, date_to: DateTo = None
) -> ArchiveStats:
    """Totals over every archive, or over those created within the window: prints by
    outcome, time, filament, cost, and counts by filament type and by printer."""
    async with client_for(store.load()) as client:
        return await client.archive_stats(date_from=date_from, date_to=date_to)


class FarmArchive(ArchiveOutcome):
    """An archive, and whether it is a ScadBuddy print (#4698)."""

    #: Whether a print link names it: a print ScadBuddy queued or started, or one a person
    #: imported (``POST /print-imports/{id}``). ``False`` is an archive to import;
    #: ``None`` when ScadBuddy's records cannot be read.
    scadbuddy_print: bool | None = None


@router.get(
    "/archives", response_model=list[FarmArchive], summary="Bambuddy's archives with outcomes"
)
async def get_archives(
    store: SettingsStoreDep,
    links: PrintLinksDep,
    printer_id: PrinterFilter = None,
    project_id: Annotated[int | None, Query(description="One Bambuddy project's id")] = None,
    date_from: DateFrom = None,
    date_to: DateTo = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 20,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> list[FarmArchive]:
    """Every archive Bambuddy has, ScadBuddy's or not (``GET /prints`` is ScadBuddy's
    own), each with its status, times, filament, cost, failure reason and run counts,
    and ``scadbuddy_print``. A page shorter than ``limit`` is the last."""
    async with client_for(store.load()) as client:
        # Strict, unlike the print history's list read (#3477 review): this page *is*
        # the rows, so one that does not parse fails the read rather than vanish from it.
        rows = await client.archive_outcomes(
            printer_id=printer_id,
            project_id=project_id,
            limit=limit,
            offset=offset,
            date_from=date_from,
            date_to=date_to,
        )
    linked: set[int] | None
    try:
        linked = await links.linked_among([row.id for row in rows])
    except DATABASE_ERRORS:
        logger.warning("print links unreadable; the archives show no ScadBuddy marks")
        linked = None
    return [
        FarmArchive(
            **ArchiveOutcome.of(row).model_dump(),
            scadbuddy_print=None if linked is None else row.id in linked,
        )
        for row in rows
    ]
