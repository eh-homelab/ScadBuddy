"""The native LAN branch's activities (#3823, plan 2026-10-16 Task 9): a sliced plate
put on the printer over implicit FTPS (``lan_upload``), then started with
``print.project_file`` over MQTT (``lan_print``). They run on the print worker's queue,
beside ``PrintRun``'s other activities.

What Task 7 measured on an H2C (firmware 01.02.00.00, 2026-10-24) shapes both: a 3MF
stored at ``/<name>`` and named ``ftp://<name>`` starts (`lan.UPLOAD_DIR`,
`lan.file_url`); once it starts, the printer moves the file to
``/cache/<name>.gcode.3mf`` and ``/<name>`` answers 550. So a start is never sent again
for an old upload: the workflow uploads again under a new name and starts that, and
``lan_print`` first reads the printer's report, taking a plate it already shows running
under its ``subtask_name`` as started rather than publishing twice. The report is a
whole ``push_status`` about every 1.8 s, sometimes out of order; `LanPrinter.reports`
merges them, so the latest merged state is what is read.

The access code is opened from the row inside each activity, never passed in its input.

A run of several plates or copies (#4541) starts the next one only once the printer has
finished the one before: ``lan_wait`` polls the printer's latest report, which its
`PrinterWatch` keeps in Postgres, until it shows that print ended (`progress.lan_ended`),
as Bambuddy's queue starts its next item once the printer is idle. It holds no
connection to the printer while it waits, so a print of hours costs a query a poll.

A rack printer's plate (hot-path Task 8): ``lan_upload`` reads the plate's rack plan from
the sliced 3MF, and ``lan_print`` ranks the rack in the report it reads as it starts
(never Bambuddy's status) and sends the picks as ``nozzle_mapping``
(`printers.nozzle_mapping`). The pick runs inside ``lan_print``, so a hotend's serial
never enters the history; whatever it cannot resolve sends no field, and the firmware
picks. What the pick says, or why the firmware picks, rides on `LanStarted.warnings` to
the run's warnings (#4545). The picks sent are saved under the run and the start's
``subtask_name`` (#4543), since a LAN start has no queue item, so Least used sees them
open; the printer's watch settles each as the report ends it (`printers.watch`, #5138),
and ``lan_wait`` (each earlier copy) and the follow (`rack.usage.lan_settle_hook`) settle
any it missed.
"""

from __future__ import annotations

import asyncio
import copy
import ftplib
import hashlib
import json
import logging
import secrets
import ssl
import tempfile
import zipfile
from collections.abc import AsyncIterator, Callable
from contextlib import aclosing
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import IO, Any, Protocol
from uuid import UUID

import aiomqtt
import httpx
from fastapi import status
from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.bambuddy.client import client_for
from scadbuddy.bambuddy.errors import UNAVAILABLE_PROBLEM
from scadbuddy.bambuddy.filaments import FilamentWarning
from scadbuddy.bambuddy.models import PrinterStatus, VirtualPrinter
from scadbuddy.bambuddy.output_reader import BlobMissingAnswerError, SlicedBlobs
from scadbuddy.bambuddy.resolver import has_one_extruder
from scadbuddy.bambuddy.runs import PrintRunError
from scadbuddy.bambuddy.trays import (
    held_tray_plan,
    not_loaded_refusal,
    seen_trays,
    sides_of,
    unheld_numbers,
)
from scadbuddy.core.heartbeat import heartbeating
from scadbuddy.core.problems import ApiError
from scadbuddy.core.tracing import annotate
from scadbuddy.crud.client import CrudUnavailableError
from scadbuddy.filament.models import HeldTrays
from scadbuddy.filament.print_uses import PrintUses, SlotUse, slot_uses
from scadbuddy.filament.unknown_tray_rows import (
    UNKNOWN_SPOOL_LOADED,
    UnknownSpoolReads,
    blocked_detail,
)
from scadbuddy.library.settings_store import SettingsReader
from scadbuddy.print_library.ids import is_native_id
from scadbuddy.print_library.reads import LibraryReads, reads_for
from scadbuddy.printers.ams_mapping import ams_mapping
from scadbuddy.printers.lan import (
    UPLOAD_DIR,
    CertificateMismatchError,
    LanPrinter,
    file_url,
    project_file_command,
)
from scadbuddy.printers.lan_command_models import LanCommandInput, LanCommandReply, tries
from scadbuddy.printers.lan_commands import no_profiles, refusal
from scadbuddy.printers.lan_models import (
    BUSY_STATES,
    HandedOver,
    LanReport,
    LanStarted,
    ProjectFile,
    busy_with,
    task_id,
)
from scadbuddy.printers.models import PrinterRow
from scadbuddy.printers.nozzle_mapping import choose_nozzles, read_rack_plan
from scadbuddy.printers.progress import lan_ended, shows
from scadbuddy.printers.reports import PrinterReportStore, report_status
from scadbuddy.printers.spool_wait import TrayReads, spools_now, unread_spools
from scadbuddy.printers.status import (
    RUNNING,
    STALE_AFTER,
    print_error_text,
    status_from_report,
)
from scadbuddy.printers.store import KekMissingError, NoAccessCodeError, PrinterStore
from scadbuddy.printers.virtual_dispatch import (
    DISPATCH_MODES,
    NO_ADDRESS_REFUSAL,
    TooLargeToNarrowError,
    only_plate,
    queued_subtask_name,
    vp_address,
)
from scadbuddy.rack.direct import SlicedFor, direct_unit, hotend_refusals
from scadbuddy.rack.rank import rack_serials
from scadbuddy.rack.usage import (
    LanRackUsage,
    PickedHotend,
    error_facts,
    group_spools,
    record_seen,
    save_lan_picks,
    settle_lan_print,
)
from scadbuddy.render.bambu3mf import PROJECT_SETTINGS_NAME
from scadbuddy.slicing.slice_info import plate_uses
from scadbuddy.workflows.print_activities import raised_as
from scadbuddy.workflows.print_models import (
    FAILED,
    LAN_CERT_CHANGED,
    LAN_CHECK_ACTIVITY,
    LAN_COMMAND_ACTIVITY,
    LAN_GIVE_WAY_ACTIVITY,
    LAN_HAND_OVER_ACTIVITY,
    LAN_HAND_OVER_WAIT,
    LAN_HANDED_START_ACTIVITY,
    LAN_NO_ANSWER,
    LAN_PRINT_ACTIVITY,
    LAN_PROBE_TIMEOUT,
    LAN_READ_PAUSE,
    LAN_REFUSED,
    LAN_SPOOLS_ACTIVITY,
    LAN_START_WAIT,
    LAN_UNSURE,
    LAN_UPLOAD_ACTIVITY,
    LAN_WAIT_ACTIVITY,
    LAN_WAIT_POLL,
    HandedWait,
    LanCheck,
    LanCheckInput,
    LanGiveWayInput,
    LanHandedStartInput,
    LanHandOverInput,
    LanPrintInput,
    LanSpools,
    LanSpoolsInput,
    LanUploaded,
    LanUploadInput,
    LanWaitInput,
    SlicedSource,
)

logger = logging.getLogger(__name__)

#: A spooled download stays in memory up to this, then goes to a temporary file.
SPOOL_IN_MEMORY = 8 * 1024 * 1024
#: The states that show the printer running a plate it took (OpenBambuAPI ``mqtt.md``).
#: ``FINISH`` is not one (#4935): the printer may name a new job's ``subtask_name`` while
#: it still says the last job's ``FINISH`` (and its ``layer_num``, #4933), so only a move
#: into one of these, seen after the command, is the start.
TAKEN_STATES = frozenset({"PREPARE", "SLICING", "RUNNING", "PAUSE"})
#: The most of ``project_settings.config`` read for the project's filament count.
MAX_SETTINGS_BYTES = 4 * 1024 * 1024

Connect = Callable[[str, str, str, str], LanPrinter]


#: Tries of each read a hand-over makes before its upload (#9494): Bambuddy's view of the
#: virtual printer and its CA, and the sliced file. ``lan_hand_over`` runs once, since an
#: attempt that times out after the upload began may have handed the file over, so these
#: reads are tried again inside it, with `HAND_OVER_READ_BACKOFF_S` doubled between tries.
HAND_OVER_READ_TRIES = 3
HAND_OVER_READ_BACKOFF_S = 2.0


def _transient(error: BaseException) -> bool:
    """Whether a read before the upload failed in a way another try may not: Bambuddy or
    the API unavailable or answering 5xx, the CRUD route past its budget, or the
    connection lost."""
    if isinstance(error, ApiError):
        return error.type == UNAVAILABLE_PROBLEM or error.status >= 500
    if isinstance(error, httpx.HTTPStatusError):
        return error.response.status_code >= 500
    return isinstance(error, (CrudUnavailableError, httpx.TransportError))


async def _read_again(attempt: int) -> None:
    """The wait before a hand-over read's next try, heartbeating."""
    activity.heartbeat()
    await asyncio.sleep(HAND_OVER_READ_BACKOFF_S * 2 ** (attempt - 1))
    activity.heartbeat()


def _failed(
    detail: str, *, status_code: int = status.HTTP_502_BAD_GATEWAY, code: str | None = None
) -> ApplicationError:
    title = "Bad Gateway" if status_code == status.HTTP_502_BAD_GATEWAY else "Print refused"
    extensions = {"code": code} if code else {}
    return ApplicationError(
        detail,
        PrintRunError(status=status_code, title=title, detail=detail, extensions=extensions),
        type=FAILED,
        non_retryable=True,
    )


def _refused(detail: str, *, status_code: int = status.HTTP_502_BAD_GATEWAY) -> ApplicationError:
    """The printer refused this start, so this attempt prints nothing: ``LAN_REFUSED``
    (#6871). Whether the run printed nothing is the workflow's to say (`NOTHING_SENT`):
    an earlier, unsure attempt may have started. A start ScadBuddy refuses itself before
    it sends the printer anything (#8683, a 422) is said the same way."""
    title = "Bad Gateway" if status_code == status.HTTP_502_BAD_GATEWAY else "Print refused"
    return ApplicationError(
        detail,
        PrintRunError(status=status_code, title=title, detail=detail),
        type=LAN_REFUSED,
        non_retryable=True,
    )


def _unsure(detail: str) -> ApplicationError:
    """A start that may not have been taken: the workflow uploads and starts again."""
    return ApplicationError(
        detail,
        PrintRunError(
            status=status.HTTP_504_GATEWAY_TIMEOUT, title="Gateway Timeout", detail=detail
        ),
        type=LAN_UNSURE,
        non_retryable=True,
    )


def _left_to_printer(why: str) -> FilamentWarning:
    """No ``nozzle_mapping`` was sent, so the printer picks the rack's hotends (#4545)."""
    return FilamentWarning(
        kind="rack-left-to-bambuddy", message=f"Rack pick left to the printer: {why}"
    )


def _another_task(wait: HandedWait, report: tuple[dict[str, Any], datetime]) -> bool:
    """Whether ``report`` names another print than the one ``wait``'s target showed under
    its name before the hand-over (``HandedWait.task_before``, #9878): both ids known and
    unequal."""
    now = task_id(report[0])
    return wait.task_before is not None and now is not None and now != wait.task_before


def _int(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def project_filament_count(file: IO[bytes]) -> int:
    """The project's filament slots (`ams_mapping`'s count): the longest of
    ``project_settings.config``'s ``filament_colour`` and ``filament_type``, at least 1."""
    count = 1
    try:
        with zipfile.ZipFile(file) as archive:
            if PROJECT_SETTINGS_NAME not in archive.namelist():
                return count
            with archive.open(PROJECT_SETTINGS_NAME) as entry:
                settings = json.loads(entry.read(MAX_SETTINGS_BYTES))
    except (zipfile.BadZipFile, ValueError, OSError):
        return count
    if not isinstance(settings, dict):
        return count
    for name in ("filament_colour", "filament_type"):
        values = settings.get(name)
        if isinstance(values, list):
            count = max(count, len(values))
    return count


ConnectVirtual = Callable[[str, str, str, str], LanPrinter]


def virtual_printer(host: str, serial: str, access_code: str, ca_pem: str) -> LanPrinter:
    """A Bambuddy virtual printer over the LAN (#9494): checked against Bambuddy's CA,
    not a pin (`lan.ca_context`)."""
    return LanPrinter(host, serial, access_code, "", ca_pem=ca_pem)


class QueuePlaces(Protocol):
    """Where a run queued on a busy printer stands among the printer's queued runs
    (#6871): `PrintRunStore`, or the print worker's `RemotePrintRunStore`."""

    async def queue_place(self, printer: str, run_id: str) -> int: ...

    async def moved_ahead(self, printer: str, run_id: str) -> bool: ...


@dataclass
class LanDeps:
    printers: PrinterStore
    settings_store: SettingsReader
    #: Where a native library file is read (#3827); ``None`` reads Bambuddy's only.
    library: LibraryReads | None = None
    #: A native slice's blob (plan 2026-10-16-native-slicer-rust-worker): the API's
    #: internal route on the print worker, the content store in the API's process.
    blobs: SlicedBlobs | None = None
    connect: Connect = LanPrinter
    #: A Bambuddy virtual printer's connection (#9494).
    connect_virtual: ConnectVirtual = virtual_printer
    start_wait: float = LAN_START_WAIT
    #: Rack hotend usage (#836): ranks a rack print's pick (hot-path Task 8).
    #: Its picks are saved and settled there too (#4543).
    rack: LanRackUsage | None = None
    #: The printers' latest reports, which ``lan_wait`` polls (#4541).
    reports: PrinterReportStore | None = None
    #: Seconds between ``lan_wait``'s reads of the report.
    wait_poll: float = LAN_WAIT_POLL
    #: Where a start books what it uses of the SB spools in its trays (#4643, #6262):
    #: the API's Postgres in-process, the CRUD routes on the print worker (#5295);
    #: ``None`` books nothing.
    uses: PrintUses | None = None
    #: A queued run's place (#6871); ``None`` leaves it unread.
    runs: QueuePlaces | None = None
    #: The printer's unknown trays (#7143): the API's Postgres in-process, the CRUD route
    #: on the print worker; ``None`` blocks nothing.
    unknown_trays: UnknownSpoolReads | None = None
    #: The SB spool in each of the printer's trays (#8683, `filament/inventory.py`
    #: `SbSpoolReads`): the API's Postgres in-process, the CRUD route on the print worker.
    #: A plan that names an SB spool is mapped to the tray that holds it at the start,
    #: and ``lan_spools`` waits for one no tray holds; ``None`` maps nothing, so such a
    #: plan is refused at the start and waits for good.
    sb_spools: TrayReads | None = None


class LanActivities:
    def __init__(self, deps: LanDeps) -> None:
        self.d = deps

    async def _printer(
        self, printer_id: str, *, then: str = ", then print again"
    ) -> tuple[PrinterRow, LanPrinter]:
        """The row and its LAN printer. ``then`` ends the unlinked refusal's detail: a
        print's says to print again, a command's (`lan_command`, #7276 P5) says nothing
        more."""
        row = await asyncio.to_thread(self.d.printers.get, printer_id)
        if row is None or row.lan_host is None or row.lan_cert_sha256 is None:
            raise _failed(
                "This printer is no longer linked over the LAN. Link it again in Settings >"
                f" Printers{then}.",
                status_code=status.HTTP_409_CONFLICT,
            )
        try:
            code = await asyncio.to_thread(self.d.printers.open_access_code, printer_id)
        except KekMissingError as error:
            # The process that opens the code lacks the key: the API's on the print
            # worker (#5298 Task 29), which says so.
            raise _failed(str(error), status_code=status.HTTP_503_SERVICE_UNAVAILABLE) from None
        except NoAccessCodeError:
            raise _failed(
                f"{row.name} has no LAN access code. Link it again in Settings > Printers.",
                status_code=status.HTTP_409_CONFLICT,
            ) from None
        return row, self.d.connect(row.lan_host, row.serial, code, row.lan_cert_sha256)

    async def _sliced(self, sliced: SlicedSource) -> AsyncIterator[bytes]:
        if sliced.blob_key is not None:
            if self.d.blobs is None:
                raise _failed(
                    "This worker cannot read the native slicer's files: the API has no"
                    " content store (set store_backend to s3).",
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                )
            async with aclosing(self.d.blobs.stream(sliced.blob_key)) as chunks:
                async for chunk in chunks:
                    yield chunk
            return
        file_id = sliced.library_file_id
        assert file_id is not None  # `SlicedSource` holds one of the two
        if is_native_id(file_id) and self.d.library is not None:
            # ScadBuddy's own file: no Bambuddy client is opened for it.
            async with aclosing(self.d.library.download_library_file(file_id)) as chunks:
                async for chunk in chunks:
                    yield chunk
            return
        async with client_for(await asyncio.to_thread(self.d.settings_store.load)) as client:
            reads = reads_for(file_id, client, self.d.library)
            async with aclosing(reads.download_library_file(file_id)) as chunks:
                async for chunk in chunks:
                    yield chunk

    @activity.defn(name=LAN_UPLOAD_ACTIVITY)
    async def lan_upload(self, input: LanUploadInput) -> LanUploaded:
        """The sliced 3MF, spooled as it downloads (heartbeating per chunk), then sent to
        the printer as ``input.remote_name`` in `UPLOAD_DIR`. Nothing starts here, so an
        attempt that fails is safe to try again under the same name. The printer's read
        (a CRUD call on the print worker) and the read URL's wait heartbeat, so a slow API
        or Bambuddy never ends the attempt as a heartbeat timeout (#5298 Task 32)."""
        _, lan = await heartbeating(self._printer(input.printer))
        with tempfile.SpooledTemporaryFile(max_size=SPOOL_IN_MEMORY) as spool:
            size = 0
            try:
                async for chunk in self._sliced(input.sliced):
                    await asyncio.to_thread(spool.write, chunk)
                    size += len(chunk)
                    activity.heartbeat()
            except ApiError as error:
                retry = error.type == UNAVAILABLE_PROBLEM
                raise raised_as(error, FAILED, non_retryable=not retry) from None
            except BlobMissingAnswerError:
                raise _failed(
                    "The sliced file is no longer stored. Print again to slice it again.",
                    status_code=status.HTTP_410_GONE,
                ) from None
            spool.seek(0)
            count = project_filament_count(spool)
            spool.seek(0)
            rack = read_rack_plan(spool, input.plate_id)
            uses = plate_uses(spool, input.plate_id)  # type: ignore[arg-type]
            spool.seek(0)
            try:
                md5 = await heartbeating(lan.upload(spool, f"{UPLOAD_DIR}{input.remote_name}"))  # type: ignore[arg-type]
            except CertificateMismatchError as error:
                raise _failed(str(error), status_code=status.HTTP_409_CONFLICT) from None
        return LanUploaded(
            remote_name=input.remote_name,
            md5=md5,
            bytes=size,
            filament_count=count,
            rack=rack,
            run_id=input.run_id,
            grams_by_slot=uses.grams_by_slot,
            length_by_slot=uses.length_by_slot,
        )

    async def _virtual(
        self, printer_id: str, target_id: str
    ) -> tuple[PrinterRow, PrinterRow, VirtualPrinter, LanPrinter]:
        """The virtual printer's row, its target's, Bambuddy's view of it now, and its
        connection (#9494). Everything here refuses before anything is sent: a virtual
        printer gone, turned off, stopped, with no target in Bambuddy, moved to another
        target (in the registry, or in Bambuddy since the last sync) or to a mode
        ScadBuddy does not print to (`virtual_dispatch.DISPATCH_MODES`), or with no
        address. The access code is the target's, which Bambuddy gives every virtual
        printer with a target (`printers/virtual_dispatch.py`)."""
        row = await asyncio.to_thread(self.d.printers.get, printer_id)
        if row is None or row.kind != "bambuddy_virtual" or row.bambuddy_vp_id is None:
            raise _refused(
                "This Bambuddy virtual printer is gone from the registry. Print again.",
                status_code=status.HTTP_409_CONFLICT,
            )
        if row.forwards_to != target_id:
            raise _refused(
                f"{row.name} forwards to another printer since this print was planned."
                " Print again.",
                status_code=status.HTTP_409_CONFLICT,
            )
        target = await asyncio.to_thread(self.d.printers.get, target_id)
        if target is None:
            raise _refused(
                f"{row.name}'s target is gone from the registry. Print again.",
                status_code=status.HTTP_409_CONFLICT,
            )
        for attempt in range(1, HAND_OVER_READ_TRIES + 1):
            try:
                async with client_for(
                    await asyncio.to_thread(self.d.settings_store.load)
                ) as client:
                    vp = await client.virtual_printer(row.bambuddy_vp_id)
                    ca = await client.virtual_printer_ca()
                break
            except (ApiError, CrudUnavailableError, httpx.HTTPError) as error:
                # Nothing is sent yet, so every failure here refuses (`LAN_REFUSED`):
                # the run then reads as having sent nothing.
                if _transient(error) and attempt < HAND_OVER_READ_TRIES:
                    await _read_again(attempt)
                    continue
                why = error.detail if isinstance(error, ApiError) else type(error).__name__
                raise _refused(
                    f"Bambuddy did not say how to reach {row.name}: {why}",
                    status_code=status.HTTP_502_BAD_GATEWAY,
                ) from None
        if vp.target_printer_id is None:
            # An "any <model>" virtual printer: a sync cannot give it a target.
            raise _refused(
                f"{row.name} has no target printer in Bambuddy. Set one in Bambuddy's"
                " virtual printer settings, then print again.",
                status_code=status.HTTP_409_CONFLICT,
            )
        if vp.target_printer_id != target.bambuddy_printer_id:
            # The access code is the target's as the registry has it: one Bambuddy
            # retargeted since the last sync would refuse the FTPS login.
            raise _refused(
                f"{row.name} forwards to another printer in Bambuddy than ScadBuddy last"
                " read. Sync the printers from Bambuddy in Settings > Printers, then print"
                " again.",
                status_code=status.HTTP_409_CONFLICT,
            )
        reason: str | None = None
        if not vp.enabled:
            reason = "it is turned off in Bambuddy"
        elif not vp.status.running:
            reason = "it is not running in Bambuddy"
        elif vp.mode not in DISPATCH_MODES:
            reason = f"its mode is {vp.mode}, which ScadBuddy does not print to"
        host = vp_address(vp.remote_interface_ip, vp.bind_ip)
        if reason is None and host is None:
            reason = NO_ADDRESS_REFUSAL
        if reason is not None or host is None:
            raise _refused(
                f"{row.name} cannot take a print: {reason}.",
                status_code=status.HTTP_409_CONFLICT,
            )
        try:
            code = await asyncio.to_thread(self.d.printers.open_access_code, target.id)
        except KekMissingError as error:
            raise _failed(str(error), status_code=status.HTTP_503_SERVICE_UNAVAILABLE) from None
        except NoAccessCodeError:
            raise _refused(
                f"{target.name}, {row.name}'s target, has no LAN access code. Link it again"
                " in Settings > Printers.",
                status_code=status.HTTP_409_CONFLICT,
            ) from None
        lan = self.d.connect_virtual(host, vp.serial or row.serial, code, ca.pem)
        return row, target, vp, lan

    @activity.defn(name=LAN_HAND_OVER_ACTIVITY)
    async def lan_hand_over(self, input: LanHandOverInput) -> HandedOver:
        """Hand one plate to a Bambuddy virtual printer (#9494), as Bambu Studio sends a
        print to one: the sliced 3MF over FTPS, then ``print.project_file`` with the
        print's options (``ams_mapping`` from the target's trays, the calibrations).

        Every check that can refuse runs before the upload: the virtual printer
        (`_virtual`), the target's report and unknown trays, and the trays its SB spools
        are in. The virtual printer's ``226`` hands the file over: Bambuddy queues,
        archives or keeps it then, whatever the MQTT does (`printers/virtual_dispatch.py`).
        So nothing after it raises: a ``project_file`` with no answer is a warning, and
        the workflow never sends the file twice. ``project_file`` names the file in its
        ``file`` key, which a queue virtual printer keeps the options under."""
        row, target, vp, lan = await heartbeating(self._virtual(input.printer, input.target))
        report = (
            None
            if self.d.reports is None
            else await heartbeating(asyncio.to_thread(self.d.reports.get, target.id))
        )
        if report is None:
            raise _refused(
                f"{target.name} has not reported over the LAN, so its trays are not known.",
                status_code=status.HTTP_409_CONFLICT,
            )
        printer = report_status(target, report, now=datetime.now(UTC))
        # Only a queue virtual printer starts a print; an archive or review one keeps the
        # file for a person, so nothing is followed (`virtual_dispatch`).
        subtask = queued_subtask_name(input.remote_name) if vp.mode == "queue" else None
        named_before = subtask is not None and report[0].get("subtask_name") == subtask
        task_before = task_id(report[0]) if named_before else None
        await heartbeating(self._refuse_unknown(target))
        with (
            tempfile.SpooledTemporaryFile(max_size=SPOOL_IN_MEMORY) as downloaded,
            tempfile.SpooledTemporaryFile(max_size=SPOOL_IN_MEMORY) as narrowed,
        ):
            md5, size = await self._hand_over_download(input.sliced, downloaded)
            # A queue virtual printer queues each plate the file lists: the plate's own
            # alone goes (`virtual_dispatch.only_plate`, #9500).
            try:
                one = await heartbeating(
                    asyncio.to_thread(only_plate, downloaded, input.plate_id, narrowed)
                )
            except TooLargeToNarrowError as error:
                raise _refused(
                    "The sliced file lists other plates and is too large to send with "
                    "this plate alone. Slice this plate on its own, then print again.",
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                ) from error
            spool = downloaded if one is None else narrowed
            if one is not None:
                md5, size = one
            spool.seek(0)
            count = project_filament_count(spool)
            spool.seek(0)
            rack = read_rack_plan(spool, input.plate_id)
            uses = plate_uses(spool, input.plate_id)  # type: ignore[arg-type]
            uploaded = LanUploaded(
                remote_name=input.remote_name,
                md5=md5,
                bytes=size,
                filament_count=count,
                rack=rack,
                run_id=input.run_id,
            )
            start = LanPrintInput(
                printer=target.id,
                uploaded=uploaded,
                plate_id=input.plate_id,
                subtask_name=input.subtask_name,
                plan=input.plan,
                timelapse=input.timelapse,
                layer_inspect=input.layer_inspect,
                calibrations=input.calibrations,
                rack_algorithm=input.rack_algorithm,
                rack_position=input.rack_position,
                spools=input.spools,
                sides=input.sides,
            )
            start = await heartbeating(self._tray_mapped(target, printer, start))
            command, warnings, _ = await heartbeating(self._command(target, printer, start))
            command["print"]["file"] = input.remote_name
            spool.seek(0)
            try:
                await heartbeating(lan.upload(spool, f"{UPLOAD_DIR}{input.remote_name}"))  # type: ignore[arg-type]
            except ssl.SSLCertVerificationError:
                # A failed check refuses the TLS handshake, before a byte of the file is
                # sent. Any other TLS error (a reset, the read of the ``226``) may come
                # after the file was taken, so it is the "check Bambuddy" failure below.
                raise _refused(
                    f"{row.name}'s certificate is not signed by Bambuddy's CA, so nothing"
                    " was sent.",
                    status_code=status.HTTP_409_CONFLICT,
                ) from None
            except (OSError, EOFError, ftplib.Error) as error:
                # Never sent again: a file the virtual printer took is in Bambuddy already.
                raise _failed(
                    f"{row.name} did not take the file ({type(error).__name__}). Check"
                    " Bambuddy before you print again.",
                ) from None
        handed_at = datetime.now(UTC)
        seq = str(command["print"]["sequence_id"])
        reply: dict[str, Any] | None = None
        try:
            # Heartbeating: its connect, wait and close can together reach `HEARTBEAT`,
            # and a heartbeat timeout here would fail a run whose file Bambuddy holds.
            reply = await heartbeating(
                lan.request(command, name="project_file", seq=seq, wait=LAN_HAND_OVER_WAIT)
            )
        except (OSError, aiomqtt.MqttError, TimeoutError, ConnectionError) as error:
            logger.info(
                "a virtual printer's project_file was not sent",
                extra={"printer": row.id, "error": type(error).__name__},
            )
        taken = reply is not None and refusal(reply) is None
        if not taken:
            warnings = [
                *warnings,
                FilamentWarning(
                    kind="virtual-options-not-taken",
                    message=(
                        f"{row.name} took the file but did not answer its print options,"
                        " so Bambuddy uses its own defaults for the trays and calibrations."
                    ),
                ),
            ]
        return HandedOver(
            printer=row.id,
            name=row.name,
            mode=vp.mode,
            remote_name=input.remote_name,
            handed_at=handed_at,
            plate_id=input.plate_id,
            options_taken=taken,
            warnings=warnings,
            subtask_name=subtask,
            named_before=named_before,
            task_before=task_before,
            grams_by_slot=uses.grams_by_slot,
            length_by_slot=uses.length_by_slot,
        )

    async def _hand_over_download(self, sliced: SlicedSource, spool: IO[bytes]) -> tuple[str, int]:
        """The sliced file spooled for a hand-over, with its MD5 and size. A transient
        failure (`_transient`) reads it again from the start, at most
        `HAND_OVER_READ_TRIES` times: nothing has gone to the virtual printer yet."""
        for attempt in range(1, HAND_OVER_READ_TRIES + 1):
            spool.seek(0)
            spool.truncate()
            md5 = hashlib.md5(usedforsecurity=False)
            size = 0
            try:
                async for chunk in self._sliced(sliced):
                    await asyncio.to_thread(spool.write, chunk)
                    md5.update(chunk)
                    size += len(chunk)
                    activity.heartbeat()
                return md5.hexdigest(), size
            except BlobMissingAnswerError:
                raise _failed(
                    "The sliced file is no longer stored. Print again to slice it again.",
                    status_code=status.HTTP_410_GONE,
                ) from None
            except (ApiError, CrudUnavailableError, httpx.HTTPError) as error:
                if _transient(error) and attempt < HAND_OVER_READ_TRIES:
                    await _read_again(attempt)
                    continue
                if isinstance(error, ApiError):
                    raise raised_as(error, FAILED, non_retryable=True) from None
                raise
        raise AssertionError("unreachable")  # pragma: no cover

    @activity.defn(name=LAN_CHECK_ACTIVITY)
    async def lan_check(self, input: LanCheckInput) -> LanCheck:
        """The printer's state before a run's first upload (#6871, ruling 2): whether it
        runs another print, or holds an ended one whose plate must be cleared first
        (`lan_models.busy_with`), and the run's place among those queued on it. A printer
        that cannot be read is not busy here: ``lan_print`` reads it again as it starts,
        and says it could not be reached, as before."""
        row, lan = await self._printer(input.printer)
        try:
            report = await lan.probe(timeout=LAN_PROBE_TIMEOUT)
        except CertificateMismatchError as error:
            raise _failed(str(error), status_code=status.HTTP_409_CONFLICT) from None
        except (OSError, aiomqtt.MqttError, TimeoutError, ConnectionError):
            logger.info("the printer was not read before the upload", extra={"printer": row.id})
            return LanCheck()
        queued = busy_with(report.print, report.received_at, plate_clear=input.plate_clear)
        if queued is None:
            return LanCheck()
        place = await self._place(row.id, input.run_id)
        return LanCheck(queued=queued.model_copy(update={"place": place}))

    async def _place(self, printer: str, run_id: str) -> int | None:
        """The run's place in the printer's queue; ``None`` when it cannot be read: it
        is only said, and never orders a start."""
        if self.d.runs is None:
            return None
        try:
            return await self.d.runs.queue_place(printer, run_id)
        except Exception as error:
            logger.warning(
                "a queued run's place could not be read", extra={"error": type(error).__name__}
            )
            return None

    @activity.defn(name=LAN_SPOOLS_ACTIVITY)
    async def lan_spools(self, input: LanSpoolsInput) -> LanSpools:
        """The run's plan mapped to the trays that hold its spools now, or the spools no
        tray holds yet (#8683, `spool_wait.spools_now`). Without ``wait``, from the
        printer's fresh report (its stored one when it cannot be reached). With ``wait``,
        it polls the stored report until a tray holds every one, heartbeating each read;
        the workflow bounds the wait."""
        row, lan = await self._printer(input.printer)
        report: tuple[dict[str, Any], datetime] | None = None
        printed = False
        if not input.wait:
            try:
                fresh = await lan.probe(timeout=LAN_PROBE_TIMEOUT)
                report = (fresh.print, fresh.received_at)
            except CertificateMismatchError as error:
                raise _failed(str(error), status_code=status.HTTP_409_CONFLICT) from None
            except (OSError, aiomqtt.MqttError, TimeoutError, ConnectionError):
                logger.info("the printer was not read for its spools", extra={"printer": row.id})
        while True:
            if report is None and self.d.reports is not None:
                report = await asyncio.to_thread(self.d.reports.get, input.printer)
            if report is not None:
                printed = printed or report[0].get("gcode_state") in BUSY_STATES
                printer = report_status(row, report, now=datetime.now(UTC))
                checked = await spools_now(
                    self.d.sb_spools, row, printer, input, describe=not input.wait
                )
                if not input.wait or not checked.awaiting:
                    return checked.model_copy(update={"printed": printed})
            elif not input.wait:
                # Nothing read: each SB slot waits unread, to be read again, as a failed
                # read of the trays' SB spools does. A plan of trays only goes on, and the
                # start reads the printer again and maps it.
                return unread_spools(row, input)
            report = None
            activity.heartbeat()
            await asyncio.sleep(self.d.wait_poll)

    @activity.defn(name=LAN_PRINT_ACTIVITY)
    async def lan_print(self, input: LanPrintInput) -> LanStarted:
        """Start the uploaded plate and wait up to `LanDeps.start_wait` for the printer to
        report it under ``input.subtask_name``. A non-zero ``print_error`` it reports
        after the start is ``FAILED`` with the code, and a refused ``project_file`` is
        ``LAN_REFUSED`` with the printer's reason; no word from it at all is
        ``LAN_UNSURE``, which the workflow answers by uploading and starting again, and
        the report read first finds a start it did take."""
        annotate({"printer_id": input.printer, "plate_id": input.plate_id})
        row, lan = await self._printer(input.printer)
        try:
            first = await lan.probe(timeout=LAN_PROBE_TIMEOUT)
        except CertificateMismatchError as error:
            raise _failed(str(error), status_code=status.HTTP_409_CONFLICT) from None
        except (OSError, aiomqtt.MqttError, TimeoutError, ConnectionError):
            raise _unsure(f"{row.name} could not be reached over the LAN.") from None
        printer = status_from_report(row, first, now=first.received_at)
        # The rack's hotends seen, once per report read (#836), under the printer's
        # registry id (#4971, #5167): whatever the plate prints from, as prepare_run does.
        await record_seen(self.d.rack, row.id, printer)
        before = first.print
        error_before = _int(before.get("print_error"))
        if before.get("subtask_name") == input.subtask_name:
            # An earlier attempt's start was taken: never sent twice.
            state = before.get("gcode_state")
            if state == "FAILED":
                code = _int(before.get("print_error"))
                if code != 0:
                    raise self._print_error(row, code)
                raise _failed(f"{row.name} reports this print stopped.")
            if state in TAKEN_STATES:
                # Its pick was saved by the attempt that sent it; its spool use is saved
                # again, which keeps what that attempt saved.
                await self._save_uses(input, first.received_at)
                return self._named(
                    LanStarted(subtask_name=input.subtask_name, started_at=first.received_at),
                    input,
                )
            if state == "FINISH":
                # Either the printer names it over the last job's FINISH and never moved
                # (#4935), or it printed and ended while the earlier attempt was unsure:
                # that attempt and its re-upload can take minutes, as long as a short
                # print. The report cannot tell which, so neither is assumed: sent again,
                # it might print over a finished part; read as printed, it may never have.
                raise _failed(
                    f"{row.name} shows this print as finished, but ScadBuddy did not see it"
                    " start, so it cannot tell whether it printed. Check the printer and"
                    " its bed, then print again if it did not.",
                    status_code=status.HTTP_409_CONFLICT,
                )
        await self._refuse_unknown(row)
        input = await self._tray_mapped(row, printer, input)
        command, warnings, picks = await self._command(row, printer, input)
        try:
            started = await self._taken(row, lan, input, command, error_before)
        except ApplicationError as error:
            if error.type == LAN_UNSURE:
                # The printer may have taken it: its pick counts until it settles or
                # ages out, and the start sent again, if it was not, replaces it.
                await self._save_picks(row, input, picks)
            raise
        await self._save_picks(row, input, picks)
        await self._save_uses(input, started.started_at)
        return self._named(started.model_copy(update={"warnings": warnings}), input)

    async def _tray_mapped(
        self, row: PrinterRow, printer: PrinterStatus, input: LanPrintInput
    ) -> LanPrintInput:
        """``input`` with each SB spool its plan names mapped to the tray that holds it
        now (#8683), from the report this start read: ``ams_mapping`` takes tray ids
        only. A spool that no tray on its slot's side holds (``input.sides``), or trays
        that cannot be read, refuse the start with a 422 that names the spool, and the
        side when one counts."""
        if not any(slot.spool_id > 0 for slot in input.plan.slots):
            return input
        held: HeldTrays | None = None
        if self.d.sb_spools is not None:
            try:
                held = await self.d.sb_spools.trays(UUID(row.id), seen_trays(printer))
            except Exception as error:
                # Its type only: on the print worker it is a CRUD call's error.
                logger.warning(
                    "the SB spools in the trays could not be read before a LAN start",
                    extra={"printer": row.id, "error": type(error).__name__},
                )
        # Only a tray that feeds the nozzle the slice prints the slot from (#8683, the
        # owner's decision of 2026-11-29): a spool on the other side is not loaded.
        plan = held_tray_plan(input.plan, held, printer, input.sides)
        side_of_number = {
            slot.spool_id: sides_of(slot.slot_id, input.sides, printer) for slot in plan.slots
        }
        refused = [
            not_loaded_refusal(number, row.name, side_of_number.get(number))
            for number in unheld_numbers(plan)
        ]
        if refused:
            raise _refused(" ".join(refused), status_code=status.HTTP_422_UNPROCESSABLE_CONTENT)
        return input.model_copy(update={"plan": plan})

    async def _refuse_unknown(self, row: PrinterRow) -> None:
        """Refuse the start while the printer holds an unknown tray (#7143). A read that
        fails is logged and the start goes on: the block is a guard, not a gate."""
        reads = self.d.unknown_trays
        if reads is None:
            return
        try:
            refs = await reads.blocking(row.id)
        except Exception as error:
            logger.warning(
                "the unknown trays could not be read before a LAN start",
                extra={"error": type(error).__name__},
            )
            return
        if refs:
            raise _failed(
                blocked_detail(row.name, refs),
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                code=UNKNOWN_SPOOL_LOADED,
            )

    async def _save_uses(self, input: LanPrintInput, started_at: datetime) -> None:
        """What the start uses of the SB spools in its trays (#4643, #6262), under its run
        and its ``subtask_name``: an estimate at the plate's start, which the ledger
        takes off at once, settled once the run's print settles
        (`filament.print_uses.print_use_hook`). Advisory, never raising."""
        run_id = input.uploaded.run_id
        uses = slot_uses(
            input.spools,
            input.uploaded.grams_by_slot,
            started_at,
            input.uploaded.length_by_slot,
        )
        if run_id is not None:
            await self._book(run_id, input.subtask_name, uses)

    async def _book(self, run_id: str, subtask_name: str, uses: list[SlotUse]) -> None:
        """``uses`` recorded under the run and the start's ``subtask_name``. Advisory,
        never raising."""
        store = self.d.uses
        if not uses or store is None:
            return
        try:
            await store.record_uses(run_id, subtask_name, uses)
        except Exception as error:
            logger.warning(
                "could not save what a LAN print uses of its SB spools",
                extra={"run_id": run_id, "error": type(error).__name__},
            )

    @staticmethod
    def _named(started: LanStarted, input: LanPrintInput) -> LanStarted:
        """``started`` with its run and plate (#4543, #4644), which the run's record,
        its last print and ``lan_wait``'s settle of the rack picks read, and the plate's
        sliced grams per slot (#8321), which an order attempt reads (`orders/archives.py`
        `lan_facts`)."""
        return started.model_copy(
            update={
                "run_id": input.uploaded.run_id,
                "plate_id": input.plate_id,
                "grams_by_slot": dict(input.uploaded.grams_by_slot),
            }
        )

    async def _save_picks(
        self, row: PrinterRow, input: LanPrintInput, picks: list[PickedHotend]
    ) -> None:
        """The rack picks sent with the start (#4543), under its run and its
        ``subtask_name``: a LAN start has no queue item. Advisory, never raising."""
        run_id = input.uploaded.run_id
        if run_id is None or not picks:
            return
        await save_lan_picks(self.d.rack, run_id, input.subtask_name, row.id, picks)

    async def _taken(
        self,
        row: PrinterRow,
        lan: LanPrinter,
        input: LanPrintInput,
        command: dict[str, Any],
        error_before: int,
    ) -> LanStarted:
        """The start, from the reports after ``command``, within `LanDeps.start_wait`;
        with none seen by then, ``LAN_UNSURE``."""
        try:
            async with asyncio.timeout(self.d.start_wait):
                async for report in lan.reports(command=command):
                    started = self._started(row, report, input, error_before)
                    if started is not None:
                        return started
        except TimeoutError:
            raise _unsure(
                f"{row.name} did not report the print within {self.d.start_wait:.0f} s."
            ) from None
        except (OSError, aiomqtt.MqttError, ConnectionError):
            raise _unsure(f"{row.name}'s LAN connection dropped while it was started.") from None
        raise _unsure(f"{row.name} closed its LAN connection while it was started.")

    @activity.defn(name=LAN_WAIT_ACTIVITY)
    async def lan_wait(self, input: LanWaitInput) -> LanStarted:
        """Until the printer's report shows ``input.started``'s print ended, then that
        start with how (`LanStarted.ended`). Heartbeats every read, so a worker that dies
        is noticed and the wait taken up again; the workflow bounds the whole wait."""
        reports = self.d.reports
        if reports is None:
            raise _failed(
                "This worker cannot read the printers' reports, so it cannot tell when a"
                " print ends and start the next.",
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            )
        # Whether a report has named this print (`lan_ended`'s ``seen``), kept across a
        # retry in the heartbeat's details. Only a hint: Temporal throttles heartbeats,
        # so a worker that dies just after it flips may retry with it unset, which costs
        # nothing while the report still names the print.
        details = activity.info().heartbeat_details
        seen = bool(details and details[0])
        while True:
            report = await asyncio.to_thread(reports.get, input.printer)
            seen = seen or shows(report, input.started)
            ended = lan_ended(report, input.started, seen=seen)
            if ended is not None:
                if ended.run_id is not None:
                    # The copy's rack picks (#4543), as the printer ends it: the next copy
                    # is picked with its wear counted. Timed when the report said so.
                    await settle_lan_print(
                        self.d.rack,
                        ended.run_id,
                        ended.subtask_name,
                        timed=ended.ended != "unknown",
                    )
                return ended
            activity.heartbeat(seen)
            await asyncio.sleep(self.d.wait_poll)

    @activity.defn(name=LAN_GIVE_WAY_ACTIVITY)
    async def lan_give_way(self, input: LanGiveWayInput) -> bool:
        """Until no run a person put before ``input.run_id`` waits on the printer (#11779),
        and the printer prints none of theirs; whether it waited at all. Each heartbeat
        says that it waits, so a retry reads the printer before the run goes on. So does a
        retry with no such heartbeat: a run put before this one may have started its last
        print while no worker ran. An order that cannot be read holds up a run only while
        it waits already. The workflow bounds the whole wait."""
        info = activity.info()
        held = bool(info.heartbeat_details and info.heartbeat_details[0])
        retried = info.attempt > 1
        # When the printer itself last said that it prints; ``None`` asks it.
        asked: datetime | None = None
        while True:
            ahead = await self._moved_ahead(input.printer, input.run_id, held)
            if ahead is True or (held and ahead is None):
                # Its print is still to start, so what the printer said before is old.
                asked = None
            elif not (held or retried):
                return held
            else:
                prints = None if asked is None else await self._stored_prints(input.printer, asked)
                if prints is None:
                    prints = await self._prints(input.printer)
                    asked = datetime.now(UTC)
                if not prints:
                    return held
            held = True
            activity.heartbeat(held)
            await asyncio.sleep(self.d.wait_poll)

    async def _moved_ahead(self, printer: str, run_id: str, held: bool) -> bool | None:
        """`PrintRunStore.moved_ahead`; ``None`` when it cannot be read."""
        if self.d.runs is None:
            return False
        try:
            return await heartbeating(self.d.runs.moved_ahead(printer, run_id), details=(held,))
        except Exception as error:
            logger.warning(
                "the order of a printer's waiting runs could not be read",
                extra={"error": type(error).__name__},
            )
            return None

    async def _prints(self, printer: str) -> bool:
        """Whether ``printer`` runs a print now, read afresh: the stored report may not
        show yet the start that ended a wait. One that cannot be reached counts as
        printing: nothing could start on it."""
        _, lan = await self._printer(printer)
        try:
            report = await heartbeating(lan.probe(timeout=LAN_PROBE_TIMEOUT), details=(True,))
        except CertificateMismatchError as error:
            raise _failed(str(error), status_code=status.HTTP_409_CONFLICT) from None
        except (OSError, aiomqtt.MqttError, TimeoutError, ConnectionError):
            return True
        return busy_with(report.print, report.received_at, plate_clear=False) is not None

    async def _stored_prints(self, printer: str, asked: datetime) -> bool | None:
        """Whether ``printer``, which said at ``asked`` that it prints or gave no answer,
        prints now: by the report its watch keeps, so a print of hours opens no connection at
        each poll. Only a report newer than ``asked`` can say that the print ended. With none, it
        prints until ``asked`` is `STALE_AFTER` old, then ``None``: ask the printer again."""
        reports = self.d.reports
        stored = (
            None
            if reports is None
            else await heartbeating(asyncio.to_thread(reports.get, printer), details=(True,))
        )
        oldest = datetime.now(UTC) - STALE_AFTER
        if stored is not None and stored[1] > max(asked, oldest):
            return busy_with(*stored, plate_clear=False) is not None
        return True if asked > oldest else None

    @activity.defn(name=LAN_HANDED_START_ACTIVITY)
    async def lan_handed_start(self, input: LanHandedStartInput) -> LanStarted:
        """Until the target's report names a copy a queue virtual printer took (#9500),
        then that copy as a LAN start: Bambuddy started it, under the ``subtask_name``
        `virtual_dispatch.queued_subtask_name` gives, and from here it is followed as a
        start of ``lan_print`` is (`printers/progress.py`). Its use of the SB spools in
        its trays is booked as ``lan_print`` books it (``_save_uses``), at the report that
        named it. Any state counts, ``FINISH`` too: only Bambuddy's start of the file
        makes the target name it, and a print that ended between two reads still
        printed.

        A copy the target named before its hand-over (``HandedWait.named_before``, an
        earlier print of a file of that name, #9834) starts at a report that names it
        running after one that showed it not running or named another print: the earlier
        print ends first, as Bambuddy starts a queued file only on an idle printer. The
        report's time cannot tell them apart, since the watch moves it while the printer
        stays connected. Each such copy whose earlier print was seen ended goes in every
        heartbeat, so a retried attempt keeps it. A report that names the copy with
        another ``task_id`` than the earlier print's (``HandedWait.task_before``, #9878) is
        the copy's start in any state, so a copy that starts and ends between two reads
        is still matched. A printer that reports no ``task_id`` (`task_id`) leaves such a
        copy unmatched, and the workflow's bound ends the wait. Heartbeats every read; the
        workflow bounds the whole wait."""
        reports = self.d.reports
        if reports is None:
            raise _failed(
                "This worker cannot read the printers' reports, so it cannot tell when the"
                " printer starts a print Bambuddy queued.",
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            )
        waiting = {wait.subtask_name: wait for wait in input.waiting}
        details = activity.info().heartbeat_details
        ended: set[str] = {str(name) for name in details[0]} if details else set()
        while True:
            report = await asyncio.to_thread(reports.get, input.printer)
            name = None if report is None else report[0].get("subtask_name")
            state = None if report is None else report[0].get("gcode_state")
            named = waiting.get(str(name)) if name else None
            if (
                named is not None
                and named.named_before
                and not (named.subtask_name in ended and state in RUNNING)
                and not (report is not None and _another_task(named, report))
            ):
                named = None
            if name and state is not None:
                # A report that shows a copy's earlier print not running (or another
                # print) ends it; one that says too little ends nothing.
                ended.update(
                    wait.subtask_name
                    for wait in input.waiting
                    if wait.named_before and (name != wait.subtask_name or state not in RUNNING)
                )
            if report is not None and named is not None:
                seen_at = report[1]
                await self._book(
                    input.run_id,
                    named.subtask_name,
                    slot_uses(named.spools, named.grams_by_slot, seen_at, named.length_by_slot),
                )
                return LanStarted(
                    subtask_name=named.subtask_name,
                    started_at=seen_at,
                    plate_id=named.plate_id,
                    grams_by_slot=dict(named.grams_by_slot),
                    run_id=input.run_id,
                    sliced_library_file_id=named.sliced_library_file_id,
                )
            activity.heartbeat(sorted(ended))
            await asyncio.sleep(self.d.wait_poll)

    async def _nozzle_mapping(
        self, row: PrinterRow, printer: PrinterStatus, input: LanPrintInput
    ) -> tuple[list[int] | None, list[FilamentWarning], list[PickedHotend]]:
        """The rack pick from the report's status, as the wire (``None`` sends no field),
        what the run says about it (#4545), and the picks sent with their spools (#4543;
        none when no field is sent). It never raises: on any failure it logs the type,
        and the firmware picks."""
        plan = input.uploaded.rack
        if plan is None or not plan.on_rack or plan.direct:
            return None, [], []
        try:
            usage = {}
            if self.d.rack is not None and input.rack_algorithm != "bambuddy":
                try:
                    usage = await self.d.rack.usage(rack_serials(printer.nozzle_rack))
                except Exception as exc:
                    # Usage only ranks (#1043): ranked as if no hotend had printed.
                    logger.warning(
                        "rack usage unreadable; ranked without it",
                        extra={"printer": row.id, **error_facts(exc)},
                    )
            chosen = choose_nozzles(
                plan,
                printer,
                algorithm=input.rack_algorithm,
                manual_position=input.rack_position,
                usage=usage,
                spools=input.spools,
                chosen={slot.slot_id: slot.spool_id for slot in input.plan.slots},
            )
            # Only the picks behind a sent wire print: `choose_nozzles` names none else.
            picks = [
                PickedHotend(
                    group_id=pick.group_id,
                    position=pick.position,
                    serial=pick.serial,
                    spools=group_spools(plan.filaments, input.spools, pick.group_id),
                )
                for pick in chosen.picks
            ]
        except Exception as exc:
            # Never str(exc): an error's text can carry a serial (spec 2026-10-01 §7).
            logger.warning(
                "nozzle_mapping not sent: the rack pick failed",
                extra={"printer": row.id, "error": type(exc).__name__},
            )
            return None, [_left_to_printer("the rack pick failed.")], []
        for warning in chosen.warnings:
            logger.info("rack pick: %s", warning.kind, extra={"printer": row.id})
        if chosen.mapping is not None:
            return chosen.mapping, chosen.warnings, picks
        if chosen.declined:
            logger.info(
                "nozzle_mapping not sent: the rack algorithm leaves the hotends to the printer",
                extra={"printer": row.id},
            )
            return (
                None,
                [
                    *chosen.warnings,
                    _left_to_printer("Let Bambuddy pick sends no hotends over the LAN."),
                ],
                [],
            )
        logger.warning(
            "nozzle_mapping not sent: the rack pick placed not every rack group",
            extra={"printer": row.id},
        )
        # Nothing is sent, so what the pick said about its positions is not what prints.
        return (
            None,
            [_left_to_printer("ScadBuddy could not pick a hotend for every rack group.")],
            [],
        )

    @staticmethod
    def _refuse_hotends(row: PrinterRow, printer: PrinterStatus, input: LanPrintInput) -> None:
        """Refuse a start on a direct rack (the H3C, `rack/direct.py`) unless every filament
        the file prints is in an AMS-3H slot whose hotend is the one it was sliced for. The
        file itself says which nozzle that is: the slicer can give two filaments of one
        print different flows. Nothing is guessed: a file that does not say, one for another
        kind of printer, or a printer that reports no AMS-3H is refused too (#10333)."""
        rack = input.uploaded.rack
        if direct_unit(printer) is None:
            refused = [f"{row.name} reports no AMS-3H, so its hotends' slots are not known."]
        elif rack is None or not rack.direct:
            refused = [
                f"The sliced file does not say which of {row.name}'s nozzles each filament"
                " is for. Slice it for this printer, then print again."
            ]
        else:
            trays = {slot.slot_id: slot.spool_id for slot in input.plan.slots}
            refused = [
                f"Filament {filament.slot_id} has no AMS slot chosen."
                for filament in rack.filaments
                if filament.slot_id not in trays
            ] + hotend_refusals(
                printer,
                [
                    SlicedFor(
                        filament.slot_id,
                        trays[filament.slot_id],
                        filament.group.nozzle_diameter,
                        filament.group.volume_type,
                    )
                    for filament in rack.filaments
                    if filament.slot_id in trays and filament.group is not None
                ],
            )
        if refused:
            raise _refused(" ".join(refused), status_code=status.HTTP_422_UNPROCESSABLE_CONTENT)

    async def _command(
        self, row: PrinterRow, printer: PrinterStatus, input: LanPrintInput
    ) -> tuple[dict[str, Any], list[FilamentWarning], list[PickedHotend]]:
        direct = direct_unit(printer) is not None
        if direct or has_one_extruder(row.model):
            self._refuse_hotends(row, printer, input)
        # At least the largest slot chosen (`ams_mapping`'s rule for the count).
        count = max([input.uploaded.filament_count, *(c.slot_id for c in input.plan.slots)])
        try:
            mapping = ams_mapping(
                input.plan,
                count,
                dual_nozzle=len(printer.nozzles) > 1,
                printer_has_ams=bool(printer.ams),
                ams_types={unit.id: unit.ams_type for unit in printer.ams},
            )
        except ValueError as error:
            raise _failed(
                f"The filaments chosen do not map to {row.name}'s trays: {error}.",
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            ) from None
        nozzle_mapping, warnings, picks = await self._nozzle_mapping(row, printer, input)
        file = ProjectFile(
            url=file_url(input.uploaded.remote_name),
            param=f"Metadata/plate_{input.plate_id}.gcode",
            subtask_name=input.subtask_name,
            use_ams=mapping.use_ams,
            ams_mapping=mapping.ams_mapping,
            ams_mapping2=[slot.model_dump() for slot in mapping.ams_mapping2] if direct else None,
            bed_type=input.bed_type,
            timelapse=input.timelapse,
            layer_inspect=input.layer_inspect,
            md5=input.uploaded.md5,
            nozzle_mapping=nozzle_mapping,
            calibrations=input.calibrations,
            dual_nozzle=direct or len(printer.nozzles) > 1,
        )
        return project_file_command(file, str(secrets.randbelow(10**9))), warnings, picks

    def _started(
        self, row: PrinterRow, report: LanReport, input: LanPrintInput, error_before: int
    ) -> LanStarted | None:
        data = report.print
        if data.get("command") == "project_file" and data.get("result") == "FAIL":
            reason = data.get("reason")
            detail = f"{row.name} refused the print"
            raise _refused(f"{detail}: {reason}." if isinstance(reason, str) else f"{detail}.")
        ours = data.get("subtask_name") == input.subtask_name
        code = _int(data.get("print_error"))
        # The baseline's error is the last job's, which a printer left in FAILED may still
        # report over this job's name (#4935); any other is this start's.
        if code != 0 and code != error_before:
            raise self._print_error(row, code)
        if ours and data.get("gcode_state") in TAKEN_STATES:
            # When the printer moved into it: a report of the last job's state under this
            # name came before, so `progress.from_lan_report` never reads it as this one's.
            return LanStarted(subtask_name=input.subtask_name, started_at=report.received_at)
        return None

    def _print_error(self, row: PrinterRow, code: int) -> ApplicationError:
        return _failed(f"{row.name} reported print error {print_error_text(code)}.")

    @activity.defn(name=LAN_COMMAND_ACTIVITY)
    async def lan_command(self, input: LanCommandInput) -> LanCommandReply:
        """Send one command over the printer's LAN link and wait for its reply (#7276,
        plan 2026-11-25 Task 2). Each try gets a fresh ``sequence_id`` (R-7276-10) and a
        connection of its own (`LanPrinter.request`), and only a reply with the same
        ``command`` and ``sequence_id`` counts. A refusal (``result: fail``) is
        ``LAN_REFUSED`` with the printer's reason, except a K-profile read that found no
        profile (`no_profiles`), which is answered as the empty table it is. No reply, or a
        connection dropped after the publish (P30): a write answers ``confirmed: false``
        (sent, not acknowledged: older firmware may not answer, R-7276-9), and is never sent
        twice; a read is tried `LAN_READ_TRIES` times, as Bambuddy's ``get_kprofiles``, then
        is ``LAN_NO_ANSWER``. A printer that cannot be reached before the publish is
        ``LAN_UNSURE``, and another certificate ``LAN_CERT_CHANGED``. The reply wait and
        the close both end before the start-to-close (the close by a second before it,
        keeping `lan.CLOSE_RESERVE` for itself), so the activity answers rather than being
        timed out (P30). The reply is returned only: no report is written."""
        # The deadline counts from the activity's start: the row and code reads too.
        loop = asyncio.get_running_loop()
        timeout = activity.info().start_to_close_timeout
        until = None if timeout is None else loop.time() + timeout.total_seconds() - 1.0
        row, lan = await self._printer(input.printer_id, then="")
        for attempt in range(tries(input)):
            if attempt:
                if until is not None and loop.time() + LAN_READ_PAUSE >= until:
                    break
                await asyncio.sleep(LAN_READ_PAUSE)
            seq = str(secrets.randbelow(10**9))
            payload = copy.deepcopy(input.payload)
            payload["print"]["sequence_id"] = seq
            try:
                reply = await lan.request(
                    payload, name=input.name, seq=seq, wait=input.wait_s, until=until
                )
            except CertificateMismatchError as error:
                raise ApplicationError(
                    str(error), type=LAN_CERT_CHANGED, non_retryable=True
                ) from None
            except (OSError, aiomqtt.MqttError, TimeoutError, ConnectionError):
                raise _unsure(f"{row.name} could not be reached over the LAN.") from None
            if reply is None:
                continue
            reason = refusal(reply)
            if reason is not None and not no_profiles(reply):
                raise ApplicationError(
                    f"{row.name} refused {input.name}: {reason}.",
                    type=LAN_REFUSED,
                    non_retryable=True,
                )
            return LanCommandReply(confirmed=True, reply=reply, received_at=datetime.now(UTC))
        if input.kind == "write":
            return LanCommandReply(confirmed=False)
        raise ApplicationError(
            f"{row.name} did not answer {input.name} over the LAN.",
            type=LAN_NO_ANSWER,
            non_retryable=True,
        )

    def all(self) -> list[Callable[..., Any]]:
        return [
            self.lan_upload,
            self.lan_hand_over,
            self.lan_check,
            self.lan_spools,
            self.lan_print,
            self.lan_wait,
            self.lan_give_way,
            self.lan_handed_start,
            self.lan_command,
        ]
