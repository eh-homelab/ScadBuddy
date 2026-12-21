"""Following a print to its queue entries (#89).

A print leaves ScadBuddy by one route, slice then queue: a slice job finishes, and a
queue item per plate carries ``quantity``. The send bar's old pipeline route (#312)
is gone; a record left by it reads as never printed (``OutputMeta``).

**The fix that applies is derived from where it failed, not from the wording.** A
failure's own text is Bambuddy's and is shown verbatim; the suggested action is chosen
by which stage produced it, so it stays right when Bambuddy rewords a message.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Sequence
from contextlib import AbstractAsyncContextManager
from typing import TYPE_CHECKING, Literal, Protocol

import psycopg
from pydantic import BaseModel, Field

from scadbuddy.bambuddy.client import BambuddyClient, BambuddyConfig
from scadbuddy.bambuddy.linking import link_by_hash, link_item, scan_library_by_hash
from scadbuddy.bambuddy.models import QueueItem, SliceJob
from scadbuddy.bambuddy.print_links import PrintLinkStore, PrintSend
from scadbuddy.bambuddy.stages import Stage, stage_of
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.bambuddy.uploads import BambuddyUploadStore
from scadbuddy.core.events import EventBus, PrintEvent, emit
from scadbuddy.core.problems import ApiError
from scadbuddy.crud.client import CrudRefusedError, CrudUnavailableError
from scadbuddy.library.outputs import OutputMeta, PrintRoute
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.printers.lan_models import AwaitedSpool

if TYPE_CHECKING:
    # Annotations only: runs imports this module.
    from scadbuddy.bambuddy.runs import PrintRun

logger = logging.getLogger(__name__)

QUEUE_PATH = "/queue"


class CopyProgress(BaseModel):
    """One copy of a print: where it went and what it is doing.

    The queue route has one per plate, because Bambuddy's queue models repeats through
    ``quantity`` rather than through separate rows.
    """

    copy_index: int | None = None
    #: Which plate of an all-plates print this entry is (#200); ``None`` otherwise.
    plate_id: int | None = None
    printer_name: str | None = None
    queue_entry_id: int | None = None
    stage: Stage = "unknown"
    #: Bambuddy's own text, never paraphrased.
    message: str | None = None
    #: Why it is not printing *yet* — Bambuddy's ``waiting_reason``. Waiting is not
    #: failing, and showing it as an error turns every normal queue wait into one.
    waiting_reason: str | None = None


class LanRunControl(BaseModel):
    """A native run's prints still to start (#4541), and what a person can do about
    them: stop the rest (``POST /print/runs/{run_id}/stop``, #4942), and, while the run
    waits for it (#4939), say the plate is clear (``POST …/plate-cleared``), or that it
    may print without supports (#10167, ``POST …/supports-confirmed``)."""

    run_id: str
    #: How many prints the run has still to start.
    waiting: int
    #: The printer has ended the last print, and the next waits for a cleared plate.
    awaiting_clear: bool = False
    #: The run has started nothing: the printer was busy, so it waits for it (#6871).
    queued: bool = False
    #: A queued run that waits for the print the printer is running to end. It follows
    #: the printer's live state (`printers.progress.printing_now`): ``True`` while the
    #: printer prints, whatever ``lan_queued.job`` says (a print someone started after a
    #: plate-only queue), ``False`` once it has ended or reads idle. With no state read,
    #: it follows ``job``: ``False`` for a run queued for an ended print's plate alone.
    queued_for_print: bool = False
    #: A queued run whose printer reads ``IDLE`` now (a restart, say): the print it was
    #: queued behind is gone from the report, but its plate may still hold it.
    printer_idle: bool = False
    #: The spools the run waits for before its next print (#8683,
    #: ``PrintRunResult.lan_awaiting_spools``): no tray of the printer holds each yet.
    awaiting_spools: list[AwaitedSpool] = Field(default_factory=list)
    #: The run waits for its spools, but the printer's trays could not be read, so no
    #: spool is known to be missing (#8842: every awaited spool is ``unread``, and
    #: ``awaiting_spools`` is empty). The reason then says `printers.progress.AWAITING_TRAY_READ`.
    waiting_for_trays: bool = False
    #: A queued run's place among ScadBuddy's runs queued on its printer, from 1, read
    #: when the progress is read (#8908, `printers.progress.live_place`). ``None`` for a
    #: run that is not queued, or when the place could not be read.
    queue_place: int | None = None
    #: The plate was said clear and the run starts its next print (#9155,
    #: ``PrintRunResult.lan_clear_said``): no clear is offered again.
    clear_said: bool = False
    #: The run waits for someone to say it may print without the supports its slicer
    #: warned of (#10167, ``PrintRunResult.lan_awaiting_supports``):
    #: ``POST …/supports-confirmed``.
    awaiting_supports: bool = False


class PrintProgress(BaseModel):
    """What the send bar shows until every copy is queued, failed or cancelled."""

    #: ``run`` is a print whose run failed before it queued anything (#1049): there is
    #: no slice job or queue item, only the run's own refusal in ``error_message``.
    #: ``lan`` is one started over the LAN (plan 2026-10-16 Task 9), read from the
    #: printer's report (`printers/progress.py`); its ``bambuddy_url`` is ``""``.
    route: PrintRoute | Literal["run", "lan"]
    stage: Stage = "unknown"
    #: True when nothing further will change without another print. Polling stops here.
    settled: bool = False
    slice_job_id: int | None = None
    queue_item_id: int | None = None
    copies: int = 1
    copies_completed: int = 0
    copies_failed: int = 0
    copies_cancelled: int = 0
    copies_in_progress: int = 0
    #: Bambuddy's own failure text, verbatim.
    error_message: str | None = None
    #: What to do about it, chosen by the stage that failed rather than by the wording.
    fix: str | None = None
    copies_detail: list[CopyProgress] = Field(default_factory=list)
    bambuddy_url: str
    #: A native run's prints still to start, and its controls (``route`` ``lan``); ``None``
    #: once none is left to start, or the run stopped them.
    lan_run: LanRunControl | None = None
    #: The run whose print this is, on a LAN print (``route`` ``lan``); ``None`` on any
    #: other. The output's last print and the rack's picks are keyed by it (#4644, #4543).
    run_id: str | None = None


#: The fix per failing stage. Each is an action the user can actually take from the
#: dialog, and each is tied to *where* the failure happened, not to what it said.
SLICE_FIX = (
    "Bambuddy could not slice this plate. Change the plate or print settings, or fix the "
    "model, and print again."
)
QUEUED_THEN_FAILED_FIX = (
    "The queue entry was created and then refused. Check the filament mapping and the "
    "loaded spools, then retry it from Bambuddy's queue."
)


#: A run that failed before queueing anything (#1049): nothing reached Bambuddy's queue.
RUN_FAILED_FIX = "Nothing was queued. Fix what it says, then print again."


def queue_url(settings: StoredSettings) -> str:
    """Where a browser finds Bambuddy's queue, for a run that failed before it queued;
    ``""`` with no Bambuddy configured, as a LAN print's progress has (#3818 tier A, AC2):
    such a failure is a native run's, and its progress needs no client."""
    if not settings.bambuddy_url:
        return ""
    return BambuddyConfig.from_settings(settings).web_url(QUEUE_PATH)


def queued_on_bambuddy(meta: OutputMeta) -> bool:
    """Whether ``meta``'s last print went to Bambuddy's queue, the one route
    :func:`progress_for` reads from Bambuddy: anything else is never printed there, and
    reads as ``None`` with no client built."""
    route = meta.print_route
    if route is None and meta.queue_item_id is not None:
        # Records written before #89 carry no route; a queue item is this route's.
        route = "slice_queue"
    return route == "slice_queue"


def from_failed_run(detail: str, *, bambuddy_url: str) -> PrintProgress:
    """The progress of a print whose run failed before it queued anything (#1049).

    Such a run records no print route on the output, so without this the output reads
    as never printed, and the failure is in a row only its run id finds."""
    return PrintProgress(
        route="run",
        stage="failed",
        settled=True,
        error_message=detail,
        fix=RUN_FAILED_FIX,
        bambuddy_url=bambuddy_url,
    )


def from_queue(
    item: QueueItem | None,
    *,
    slice_job: SliceJob | None = None,
    slice_job_id: int | None = None,
    bambuddy_url: str,
) -> PrintProgress:
    """The slice-and-queue route, in the same shape.

    The slice is reported first because it is where this route actually fails: a queue
    item only exists once the plate has sliced, so an unfinished or failed slice is the
    whole state there is.
    """
    if slice_job is not None and slice_job.failure is not None:
        return PrintProgress(
            route="slice_queue",
            stage="failed",
            settled=True,
            slice_job_id=slice_job_id,
            error_message=slice_job.failure,
            fix=SLICE_FIX,
            bambuddy_url=bambuddy_url,
        )
    if item is None:
        running = slice_job is not None and not slice_job.finished
        return PrintProgress(
            route="slice_queue",
            stage="running" if running else "unknown",
            slice_job_id=slice_job_id,
            bambuddy_url=bambuddy_url,
        )

    stage = stage_of(item.status)
    copy = CopyProgress(
        printer_name=item.printer_name,
        queue_entry_id=item.id,
        stage=stage,
        message=item.error_message,
        waiting_reason=item.waiting_reason,
    )
    return PrintProgress(
        route="slice_queue",
        stage=stage,
        settled=stage in ("done", "failed", "cancelled"),
        slice_job_id=slice_job_id,
        queue_item_id=item.id,
        copies_completed=1 if stage == "done" else 0,
        copies_failed=1 if stage == "failed" else 0,
        copies_cancelled=1 if stage == "cancelled" else 0,
        copies_in_progress=1 if stage in ("queued", "running", "unknown") else 0,
        error_message=item.error_message,
        fix=QUEUED_THEN_FAILED_FIX if stage == "failed" else None,
        copies_detail=[copy],
        bambuddy_url=bambuddy_url,
    )


#: How long after an output's archive scan by hash (#306) a later progress read skips
#: it. Kept in memory: after a restart the next read scans once more, which is harmless.
HASH_SCAN_INTERVAL = 600.0
_last_hash_scan: dict[str, float] = {}

#: What recording a link can fail with. Linking is a side effect of the progress read:
#: none of these may fail the read, nor another plate's read beside it (#522 review).
#: The print worker records over the API's CRUD routes (#5298), the API over SQL.
_LINK_ERRORS = (ApiError, psycopg.Error, CrudUnavailableError, CrudRefusedError)


def _claim_hash_scan(output_id: str, now: float) -> bool:
    """Claim an output's hash scan; False when one ran within HASH_SCAN_INTERVAL.

    Entries past the interval are dropped here, so the map holds only recent scans.
    """
    last = _last_hash_scan.get(output_id)
    if last is not None and now - last < HASH_SCAN_INTERVAL:
        return False
    for stale in [key for key, at in _last_hash_scan.items() if now - at >= HASH_SCAN_INTERVAL]:
        del _last_hash_scan[stale]
    _last_hash_scan[output_id] = now
    return True


class _Linker:
    """Records the archives a progress read comes across (#306): the one a queue item
    reports, or, when an item is gone, those found by the sliced file's hash.

    Best effort: a failure is logged and the read goes on as if nothing were linked.
    """

    def __init__(
        self,
        client: BambuddyClient,
        meta: OutputMeta,
        uploads: BambuddyUploadStore,
        links: PrintLinkStore,
    ) -> None:
        self.client = client
        self.meta = meta
        self.uploads = uploads
        self.links = links
        self._searched = False

    async def item(self, item: QueueItem, plate_id: int | None) -> None:
        try:
            await link_item(self.links, self.meta.id, item, plate_id=plate_id)
        except _LINK_ERRORS:
            logger.exception(
                "could not link a queue item's archive",
                extra={"output_id": self.meta.id, "queue_item_id": item.id},
            )

    async def gone(self, queue_item_id: int | None) -> None:
        """Look for a print by hash once Bambuddy has dropped its queue item, or its
        slice job before any queue item was recorded (``None``, #898)."""
        try:
            await self._gone(queue_item_id)
        except _LINK_ERRORS:
            logger.exception(
                "could not link a gone queue item's archives",
                extra={"output_id": self.meta.id, "queue_item_id": queue_item_id},
            )

    async def _gone(self, queue_item_id: int | None) -> None:
        if self._searched:
            return
        # An item linked before it went needs nothing; another plate's gone item still
        # may, so this item's own link must not spend the read's one scan (#522 review).
        if queue_item_id is not None:
            known = await self.links.for_subject(PrintSubject.output(self.meta.id))
            if any(link.queue_item_id == queue_item_id for link in known) or self._searched:
                return
        # Once per read, however many plates' items are gone: one scan covers them all.
        # Plates' tasks run concurrently, but nothing awaits between the re-check above
        # and this assignment, so only one of them gets past it.
        self._searched = True
        # And at most once per output every HASH_SCAN_INTERVAL: a settled print is read
        # again whenever its dialog opens, and each scan pages Bambuddy's archive list.
        if not _claim_hash_scan(self.meta.id, time.monotonic()):
            return
        await link_by_hash(self.client, self.uploads, self.links, self.meta)


async def _queued_progress(
    client: BambuddyClient,
    slice_job_id: int | None,
    queue_item_id: int | None,
    url: str,
    *,
    linker: _Linker | None = None,
    plate_id: int | None = None,
) -> PrintProgress:
    """One slice job and the queue item it became, read off Bambuddy.

    A queue item is recorded only once its slice job has finished, so with one the
    slice job is not read at all (#898): Bambuddy expires slice jobs and restarts their
    ids, so the id kept may name nothing, or another output's job.
    """
    slice_job = None
    if slice_job_id is not None and queue_item_id is None:
        try:
            slice_job = await client.slice_job(slice_job_id)
        except ApiError as error:
            if error.status != 404:
                raise
            # Gone from Bambuddy, it will never report again: polling on would read as
            # "waiting" forever. It may still have printed, so look for that by hash.
            if linker is not None:
                await linker.gone(None)
            return PrintProgress(
                route="slice_queue",
                stage="unknown",
                settled=True,
                slice_job_id=slice_job_id,
                error_message=error.detail,
                bambuddy_url=url,
            )
    item = None
    if queue_item_id is not None:
        try:
            item = await client.queue_item(queue_item_id)
        except ApiError as error:
            if error.status != 404:
                raise
            # Bambuddy keeps a queue item after its print; it is gone when someone
            # deleted it, or deleted its archive. That is not a failure of the print,
            # and reporting one would contradict what the user can see in Bambuddy.
            if linker is not None:
                await linker.gone(queue_item_id)
            return PrintProgress(
                route="slice_queue",
                stage="done",
                settled=True,
                slice_job_id=slice_job_id,
                queue_item_id=queue_item_id,
                copies_completed=1,
                bambuddy_url=url,
            )
    if item is not None and linker is not None:
        await linker.item(item, plate_id)
    return from_queue(item, slice_job=slice_job, slice_job_id=slice_job_id, bambuddy_url=url)


#: How far along an unsettled plate is; a slicing plate already reads as ``running``.
_UNSETTLED_RANK: dict[Stage, int] = {"unknown": 0, "queued": 1, "running": 2}


def from_plates(
    plates: list[PrintProgress],
    plate_ids: list[int],
    *,
    slice_job_id: int | None,
    queue_item_id: int | None,
    bambuddy_url: str,
) -> PrintProgress:
    """Every plate of an all-plates print as one progress (#200).

    Each plate is its own slice job and queue item, so each is read on its own and the
    counters summed. The print is settled only once every plate is, and the first
    failing plate supplies the error and the fix. Each plate's entries are tagged with
    its ``plate_id`` so the panel can say which plate is doing what.
    """
    detail: list[CopyProgress] = []
    for plate_id, plate in zip(plate_ids, plates, strict=True):
        copies = plate.copies_detail or [
            CopyProgress(queue_entry_id=plate.queue_item_id, stage=plate.stage)
        ]
        detail += [copy.model_copy(update={"plate_id": plate_id}) for copy in copies]
    failed = next((plate for plate in plates if plate.stage == "failed"), None)
    # Plates settle out of order across printers, so the print reads as its most advanced
    # unsettled plate: one running (or still slicing) outranks one waiting in the queue.
    unsettled = max(
        (plate for plate in plates if not plate.settled),
        key=lambda plate: _UNSETTLED_RANK.get(plate.stage, 0),
        default=None,
    )
    if failed is not None:
        stage: Stage = "failed"
    elif unsettled is not None:
        stage = unsettled.stage
    elif any(plate.stage == "cancelled" for plate in plates):
        # A cancelled plate did not print, so the print as a whole did not finish.
        stage = "cancelled"
    else:
        stage = "done"
    return PrintProgress(
        route="slice_queue",
        stage=stage,
        settled=unsettled is None,
        slice_job_id=slice_job_id,
        queue_item_id=queue_item_id,
        copies=len(plates),
        copies_completed=sum(plate.copies_completed for plate in plates),
        copies_failed=sum(plate.copies_failed for plate in plates),
        copies_cancelled=sum(plate.copies_cancelled for plate in plates),
        copies_in_progress=sum(plate.copies_in_progress for plate in plates),
        error_message=failed.error_message if failed else None,
        fix=failed.fix if failed else None,
        copies_detail=detail,
        bambuddy_url=bambuddy_url,
    )


class LanReads(Protocol):
    """A subject's LAN print (`printers/progress.py` `LanProgress`): its progress when
    its newest run printed over the LAN, else ``None``."""

    async def read(self, run_subject: str) -> PrintProgress | None: ...


async def lan_first(
    lan: LanReads,
    run_subject: str,
    bambuddy: Callable[[], Awaitable[PrintProgress | None]],
) -> PrintProgress | None:
    """A subject's LAN print's progress from its printer's report, else ``bambuddy``'s
    read: a follow of a native run never builds a Bambuddy client (#3818 tier A, plan
    2026-10-18 D3)."""
    native = await lan.read(run_subject)
    if native is not None:
        return native
    return await bambuddy()


class LanRunReads(Protocol):
    """One run's LAN print (`printers/progress.py` `LanProgress.read_run`)."""

    async def read_run(self, run: PrintRun) -> PrintProgress | None: ...


def run_reader(
    lan: LanRunReads,
    client: Callable[[], AbstractAsyncContextManager[BambuddyClient]],
    links: PrintLinkStore,
    *,
    uploads: BambuddyUploadStore | None = None,
) -> Callable[[PrintSubject, PrintRun], Awaitable[PrintProgress | None]]:
    """The follow's read of one run (#5613, ``Follower.read_run``): an older run of a
    subject printed again before it settled. A LAN run is read from its printer's report;
    a library file's run on Bambuddy's queue by that run's own sends, as
    :func:`library_progress` reads the newest run's. An output's older run on Bambuddy's
    queue reads as ``None``: an output's queue items are its last print's
    (``output_last_prints``), not kept per run. ``client`` builds a Bambuddy client only
    when a queue item is read."""

    async def read(subject: PrintSubject, run: PrintRun) -> PrintProgress | None:
        native = await lan.read_run(run)
        if native is not None:
            return native
        if subject.kind != "library":
            return None
        sends = await links.run_sends(subject, run.id)
        if not sends:
            return None
        async with client() as bambuddy:
            return await library_progress(bambuddy, subject, links, uploads=uploads, sends=sends)

    return read


async def progress_for(
    client: BambuddyClient,
    meta: OutputMeta,
    *,
    uploads: BambuddyUploadStore | None = None,
    links: PrintLinkStore | None = None,
    lan: LanReads | None = None,
) -> PrintProgress | None:
    """Read the progress of whatever this output last printed, or ``None``.

    ``None`` means the output has never been printed — not an error, and not something
    to retry.

    A read that 404s is reported as such rather than swallowed: an id ScadBuddy recorded
    and Bambuddy no longer has is a real thing to tell the user, not a blank panel.

    With ``uploads`` and ``links``, the archives the print produced are linked to the
    output as they appear (#306).

    With ``lan``, a print whose newest run started it over the LAN (``route="lan"``) is
    read from the printer's report instead (plan 2026-10-16 Task 9).
    """
    if lan is not None and (native := await lan.read(meta.id)) is not None:
        return native
    if not queued_on_bambuddy(meta):
        return None
    url = client.config.web_url(QUEUE_PATH)
    linker = (
        _Linker(client, meta, uploads, links) if uploads is not None and links is not None else None
    )

    if len(meta.plates) > 1:
        # Polled together. A failing read cancels the other plates' reads, and the
        # caller sees that read's own error rather than an ExceptionGroup.
        try:
            async with asyncio.TaskGroup() as group:
                tasks = [
                    group.create_task(
                        _queued_progress(
                            client,
                            plate.slice_job_id,
                            plate.queue_item_id,
                            url,
                            linker=linker,
                            plate_id=plate.plate_id,
                        )
                    )
                    for plate in meta.plates
                ]
        except ExceptionGroup as grouped:
            # The group is in completion order; the earliest failing plate is the
            # one reported, so the same failures always surface the same error.
            failures = [
                error
                for task in tasks
                if task.done() and not task.cancelled() and (error := task.exception()) is not None
            ]
            raise (failures or grouped.exceptions)[0] from None
        return from_plates(
            [task.result() for task in tasks],
            [plate.plate_id for plate in meta.plates],
            slice_job_id=meta.slice_job_id,
            queue_item_id=meta.queue_item_id,
            bambuddy_url=url,
        )
    return await _queued_progress(client, meta.slice_job_id, meta.queue_item_id, url, linker=linker)


async def library_progress(
    client: BambuddyClient,
    subject: PrintSubject,
    links: PrintLinkStore,
    *,
    uploads: BambuddyUploadStore | None = None,
    lan: LanReads | None = None,
    sends: Sequence[PrintSend] | None = None,
) -> PrintProgress | None:
    """The progress of a library file's print (#1073), read as an output's is: each of
    its last run's queue items (`PrintLinkStore.last_run`, #1751), as one progress over
    its plates. ``None`` when the file has no send. Each item that names its archive is
    linked to the file on the way, so the settle hooks find it
    (`linking.link_library_prints` does the same for the prints list); one Bambuddy no
    longer has reads as done, as an output's does, and with ``uploads`` has the file's
    archives looked for by hash (#1755), as an output's gone item does. With ``lan``,
    a LAN print is read from the printer's report, as `progress_for` reads one. ``sends``
    is the last run's, when the caller has read it already."""
    if lan is not None and (native := await lan.read(subject.run_subject)) is not None:
        return native
    if sends is None:
        sends = await links.last_run(subject)
    if not sends:
        return None
    url = client.config.web_url(QUEUE_PATH)

    async def linked(work: Awaitable[None], queue_item_id: int) -> None:
        # As an output's read: a link that cannot be recorded never fails the read.
        try:
            await work
        except _LINK_ERRORS:
            logger.exception(
                "could not link a library print's queue item",
                extra={"subject": subject.key, "queue_item_id": queue_item_id},
            )

    async def read(queue_item_id: int) -> PrintProgress:
        try:
            item = await client.queue_item(queue_item_id)
        except ApiError as error:
            if error.status != 404:
                raise
            await linked(links.library_gone(queue_item_id), queue_item_id)
            if uploads is not None and subject.file_id is not None:
                await scan_library_by_hash(client, uploads, links, subject.file_id)
            return PrintProgress(
                route="slice_queue",
                stage="done",
                settled=True,
                queue_item_id=queue_item_id,
                copies_completed=1,
                bambuddy_url=url,
            )
        if item.archive_id is not None:
            await linked(
                links.link_library(queue_item_id, item.archive_id, item.library_file_name),
                queue_item_id,
            )
        return from_queue(item, bambuddy_url=url)

    plates = await asyncio.gather(*(read(send.queue_item_id) for send in sends))
    if len(plates) == 1:
        return plates[0]
    return from_plates(
        list(plates),
        [send.plate_id or 1 for send in sends],
        slice_job_id=sends[-1].slice_job_id,
        queue_item_id=sends[-1].queue_item_id,
        bambuddy_url=url,
    )


#: Which print a progress read was of: its LAN run's id, and its queue items.
_PrintIds = tuple[str | None, frozenset[int]]


def _print_of(progress: PrintProgress) -> _PrintIds:
    items = {copy.queue_entry_id for copy in progress.copies_detail}
    items.add(progress.queue_item_id)
    return progress.run_id, frozenset(item for item in items if item is not None)


def _is_of(ids: _PrintIds, run_id: str | None, queue_item_ids: frozenset[int]) -> bool:
    """Whether a read of ``ids`` was of the print run ``run_id`` started or queued as
    ``queue_item_ids``."""
    read_run, read_items = ids
    if run_id is not None and read_run == run_id:
        return True
    return bool(read_items) and read_items <= queue_item_ids


#: Outputs whose last observed progress :class:`ProgressObserver` remembers.
OBSERVED_OUTPUTS = 256


class ProgressObserver:
    """Turns the progress reads the backend makes into ``print.*`` events.

    Its reads come from each print's `FollowPrint` (#1053, ``bambuddy/follow.py``) and
    from the progress route, which the UI still calls when it subscribes and
    while its realtime socket is down. Each read is compared with the last one seen
    for that output, so a read that finds nothing new publishes nothing, and
    ``print.settled`` is published once, on the read that first finds the print
    settled. Once per process, not once per print, and with no outcome: what acts on a
    print ending (flow triggers) hears ``print.outcome`` instead (#2665, ``outcomes.py``).

    A run's end is recorded before its print is marked started, and a read can land in
    between (#5521). Told which print the run started, `started_subject` keeps a read
    of that print, so the next read that finds nothing new publishes nothing; a read of
    any other print (the previous one, read before the end) is forgotten.
    """

    def __init__(self, events: EventBus | None, *, capacity: int = OBSERVED_OUTPUTS) -> None:
        self.events = events
        self.capacity = capacity
        #: Per output: the last progress seen, as JSON, whether it was settled, and
        #: which print it was of (`_print_of`).
        self._seen: OrderedDict[str, tuple[str, bool, _PrintIds]] = OrderedDict()
        self._lock = threading.Lock()

    def started(
        self,
        meta: OutputMeta,
        *,
        run_id: str | None = None,
        queue_item_ids: frozenset[int] = frozenset(),
    ) -> None:
        """A print of ``meta`` was just started: whatever was seen before is stale, unless
        it is of this print, which run ``run_id`` started over the LAN or queued as
        ``queue_item_ids``."""
        self.started_subject(meta.id, meta.slug, run_id=run_id, queue_item_ids=queue_item_ids)

    def started_subject(
        self,
        key: str,
        slug: str,
        *,
        run_id: str | None = None,
        queue_item_ids: frozenset[int] = frozenset(),
    ) -> None:
        """A print of the run subject ``key`` (an output's id, or ``library:<file id>``,
        #1751) was just started: whatever was seen before is stale, unless it is of
        this print, which run ``run_id`` started over the LAN or queued as
        ``queue_item_ids``."""
        with self._lock:
            seen = self._seen.get(key)
            if seen is None or not _is_of(seen[2], run_id, queue_item_ids):
                self._seen.pop(key, None)
        emit(self.events, PrintEvent(kind="print.progress", output_id=key, slug=slug))

    def observe(self, meta: OutputMeta, progress: PrintProgress | None) -> bool:
        """Publish what changed since the last read of ``meta``; True if anything did."""
        return self.observe_subject(meta.id, meta.slug, progress)

    def observe_subject(self, key: str, slug: str, progress: PrintProgress | None) -> bool:
        """Publish what changed since the last read of the run subject ``key`` (an
        output's id, or ``library:<file id>``, #1751) on ``print:<key>``; True if
        anything did."""
        if progress is None:
            return False
        fingerprint = progress.model_dump_json()
        # Compare, decide and record under one hold of the lock, so two reads of the
        # same print racing each other (two tabs polling) cannot both decide they are
        # the first to see it settled. Only the publishing happens outside it.
        kinds: list[Literal["print.progress", "print.settled"]] = []
        with self._lock:
            previous = self._seen.pop(key, None)
            self._seen[key] = (fingerprint, progress.settled, _print_of(progress))
            while len(self._seen) > self.capacity:
                self._seen.popitem(last=False)
            if previous is None or previous[0] != fingerprint:
                kinds.append("print.progress")
                was_settled = previous is not None and previous[1]
                if progress.settled and not was_settled:
                    kinds.append("print.settled")
        for kind in kinds:
            emit(self.events, PrintEvent(kind=kind, output_id=key, slug=slug))
        return bool(kinds)
