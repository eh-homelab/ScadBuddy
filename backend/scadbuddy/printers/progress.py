"""A LAN print's progress, from the printer's own report (#3823, plan 2026-10-16 Task 9).

A plate started over the LAN has no queue item: its run's result names it by the
``subtask_name`` it was started under (`PrintRunResult.lan`), and its progress is the
printer's latest report (`PrinterReportStore`, written by its `PrinterWatch`), read
through the same `PrintProgress` the Bambuddy route answers, on the same
``print:<subject>`` topic. ``gcode_state`` is OpenBambuAPI ``mqtt.md``'s:
``PREPARE``/``SLICING``/``RUNNING`` is running, ``PAUSE`` running and paused,
``FINISH`` done, ``FAILED`` failed with its ``print_error``.

A report that stops (the printer off, its Wi-Fi gone) leaves the last one standing:
the progress stays what it said until it is `MAX_AGE` old, then settles as ``unknown``
(Review Focus 5). A report that names another ``subtask_name`` after the start says the
printer has moved on to another print, so this one settles as ``unknown`` too.

A run of several plates or copies (#4541) starts one at a time, each once the printer has
finished the one before (`lan_ended`, which the run's ``lan_wait`` polls): a start the
run waited out carries how it ended (`LanStarted.ended`), since the printer reports the
next one by then, and each start still to come (`PrintRunResult.lan_waiting`) is a copy
``queued``, as one waiting in Bambuddy's queue is, until the run stops (``lan_stopped``).
While the run waits for a cleared plate (#4939, ``lan_awaiting_clear``) and the printer
prints nothing (`lan_control`), the next one says so (`AWAITING_CLEAR`), and once the plate
is said clear, that it starts (#9155, `STARTING_NEXT`). A run queued on a busy printer
(#6871, ``lan_queued``) has started none, and says so (`QUEUED_BUSY`). A run that waits
for its spools (#8683, ``lan_awaiting_spools``) names each and where it is
(`AWAITING_SPOOLS`). The progress names the run's controls (`lan_control`, #4942): stop
the rest, and say the plate is clear. A queued run's place is read when the progress is
read (#8908, `live_place`). The place in the result was read once, when the run checked
the printer, and can be stale.

A run handed to a queue virtual printer (#9500) starts its copies as Bambuddy's queue
sends them to the target: each one not started yet (#9834, ``handed_waiting``) is a copy
``queued`` (`HANDED_WAITING`), so the run settles only once the last has started and
ended. Its follow empties the list when it ends early.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol

from scadbuddy.bambuddy.follow import MAX_AGE, ReadHook
from scadbuddy.bambuddy.progress import CopyProgress, LanRunControl, PrintProgress, from_plates
from scadbuddy.bambuddy.runs import LatestRun, PrintRun, read_latest
from scadbuddy.bambuddy.stages import Stage
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.bambuddy.trays import side_word
from scadbuddy.core.problems import DATABASE_ERRORS
from scadbuddy.printers.lan_models import (
    BUSY_STATES,
    ENDED_STATES,
    IDLE_STATES,
    AwaitedSpool,
    LanStarted,
    LanStopped,
)
from scadbuddy.printers.reports import PrinterReportStore
from scadbuddy.printers.status import RUNNING as _RUNNING
from scadbuddy.printers.status import print_error_text
from scadbuddy.printers.store import PrinterStore

logger = logging.getLogger(__name__)
PAUSED = "Paused on the printer."
MOVED_ON = "The printer has started another print since, so how this one ended is not known."
NOT_HEARD = "The printer has not reported for a while, so how this print ended is not known."


def _int(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def from_lan_report(
    report: tuple[dict[str, Any], datetime] | None,
    started: LanStarted,
    *,
    printer_name: str | None,
    now: datetime,
    max_age: timedelta = MAX_AGE,
) -> PrintProgress:
    """One LAN plate's progress from its printer's latest report (``None`` when there is
    none yet), and when that report was seen."""
    stage: Stage = "unknown"
    message: str | None = None
    waiting: str | None = None
    settled = False
    seen_at = started.started_at
    if report is not None and report[1] >= started.started_at:
        data, seen_at = report
        state = data.get("gcode_state")
        if data.get("subtask_name") != started.subtask_name:
            settled, message = True, MOVED_ON
        elif state == "FINISH":
            stage, settled = "done", True
        elif state == "FAILED":
            code = _int(data.get("print_error"))
            stage, settled = "failed", True
            message = (
                f"The printer reported print error {print_error_text(code)}."
                if code
                else "The print was stopped on the printer."
            )
        elif state in _RUNNING:
            stage = "running"
            waiting = PAUSED if state == "PAUSE" else None
    if not settled and now - seen_at > max_age:
        stage, settled, message = "unknown", True, NOT_HEARD
    copy = CopyProgress(
        printer_name=printer_name, stage=stage, message=message, waiting_reason=waiting
    )
    return PrintProgress(
        route="lan",
        stage=stage,
        settled=settled,
        copies_completed=1 if stage == "done" else 0,
        copies_failed=1 if stage == "failed" else 0,
        copies_in_progress=0 if settled else 1,
        error_message=message if stage == "failed" else None,
        copies_detail=[copy],
        # Nothing is on Bambuddy's queue to link to.
        bambuddy_url="",
    )


#: The last report of a start the printer went idle after without saying how it ended:
#: restarted, say, which clears ``FINISH`` (`lan_ended`).
IDLE_SINCE = "The printer has been idle since, so how this print ended is not known."


def shows(report: tuple[dict[str, Any], datetime] | None, started: LanStarted) -> bool:
    """Whether ``report`` names ``started``'s print (each start's name is its own)."""
    return report is not None and report[0].get("subtask_name") == started.subtask_name


def lan_ended(
    report: tuple[dict[str, Any], datetime] | None, started: LanStarted, *, seen: bool
) -> LanStarted | None:
    """``started`` with how it ended (`LanStarted.ended`), once a report seen after the
    start shows the printer no longer printing: its own ``FINISH`` or ``FAILED``, or
    another print's end, or ``IDLE``. Only its own ``FINISH`` or ``FAILED`` times the end
    (`LanStarted.ended_at`, the report's time). Another print, or ``IDLE``, says only that
    the printer has moved on by now, not when the plate ended (``unknown``, untimed as
    `lan_wait` settles it). ``None`` while it, or a print started since, runs,
    and while no report has been seen since the start. A report that stops is waited
    out, never read as an end: the next start needs the printer to answer anyway.

    Another ``subtask_name`` is read as an end (``MOVED_ON``). That holds because the
    report is whole: `PrinterWatch` asks for a ``pushall`` on every connect
    (`lan.LanPrinter.reports`) and merges each delta over it, so a report that names
    no ``subtask_name`` yet never reaches this.

    Another name, or ``IDLE`` under one, counts only once ``seen``: a report has named this
    print (`shows`). ``started_at`` is the print worker's clock and the report's time the
    watch's, maybe another pod's, and the watch may not have merged the start's delta yet,
    so a report from before the start can look newer. Read as an end, it would start the
    next copy over this one.

    A start with no name is a print a queued run waits out whose report named none
    (#6871, `busy_with`): no report can name it, so any end after the check counts."""
    if report is None or report[1] <= started.started_at:
        return None
    data, seen_at = report
    if not seen and started.subtask_name and not shows(report, started):
        return None
    state = data.get("gcode_state")
    if state in _RUNNING:
        return None
    progress = from_lan_report(report, started, printer_name=None, now=seen_at)
    if progress.settled:
        detail = progress.copies_detail
        message = detail[0].message if detail else progress.error_message
        timed = seen_at if progress.stage in ("done", "failed") else None
        return started.model_copy(
            update={"ended": progress.stage, "ended_message": message, "ended_at": timed}
        )
    if state == "IDLE":
        return started.model_copy(update={"ended": "unknown", "ended_message": IDLE_SINCE})
    return None


def ended_plate(started: LanStarted, printer_name: str | None) -> PrintProgress:
    """A start the run waited out: how it ended, as its run recorded it."""
    stage = started.ended or "unknown"
    copy = CopyProgress(printer_name=printer_name, stage=stage, message=started.ended_message)
    return PrintProgress(
        route="lan",
        stage=stage,
        settled=True,
        copies_completed=1 if stage == "done" else 0,
        copies_failed=1 if stage == "failed" else 0,
        error_message=started.ended_message if stage == "failed" else None,
        copies_detail=[copy],
        bambuddy_url="",
    )


#: A copy still to start, while the printer prints the one before (#4541).
WAITING = "Waiting for the printer to finish the print before it."
#: The next copy, once the printer has ended the one before, while the run waits for
#: someone to say the plate is clear (#4939, ``lan_require_plate_clear``).
AWAITING_CLEAR = "Waiting for someone to say the plate of {printer} is clear."
#: A run's first print while the slicer's warning that an object needs supports waits
#: for someone (#10167, ``lan_awaiting_supports``): nothing is sent to the printer until
#: someone says it may print without them.
AWAITING_SUPPORTS = (
    "Waiting for someone to say this print may start without supports: the slicer warned"
    " that it needs them. Nothing was sent to {printer} yet."
)
#: The next print once someone said the plate is clear (#9155, ``lan_clear_said``), until
#: the run records the start.
STARTING_NEXT = "The plate of {printer} was said clear: ScadBuddy starts this print."
#: A copy handed to a queue virtual printer that its target has not started yet (#9834):
#: Bambuddy's queue sends it to the printer in its turn.
HANDED_WAITING = "In Bambuddy's queue: Bambuddy starts it on {printer} in its turn."
#: A run's first print, queued because the printer was busy with another (#6871).
QUEUED_BUSY = "Queued: {printer} is busy with another print. Nothing was sent to it yet."
#: A queued run's first print once the printer holds an ended print (#6871): the print it
#: waited for ended, or it was queued for the plate alone. While the printer prints
#: again, a run queued for the plate alone shows `QUEUED_BUSY` instead (``queued_for_print``
#: follows the live state, whatever ``lan_queued.job`` says).
QUEUED_PLATE = (
    "Queued: {printer} holds a print that has ended. Nothing is sent to it until someone"
    " says its plate is clear."
)
#: The next print while the run waits for its spools (#8683, ``lan_awaiting_spools``):
#: the plan's ``force_colour_match`` is on and no tray of the printer holds each. One
#: `awaited_text` per spool follows it.
AWAITING_SPOOLS = "Waiting for {spools} to be loaded into {printer}."
#: The next print while the printer's trays could not be read (#8683, an awaited spool
#: ``unread``): whether a tray holds the spool is not known, so no one is asked to load it.
AWAITING_TRAY_READ = "Waiting to read {printer}'s trays: ScadBuddy reads them again shortly."
#: A queued run's first print once its printer reads idle (#6871, a restart, say): the
#: report no longer names the print before, but the plate may still hold it.
QUEUED_IDLE = (
    "Queued: {printer} reads idle, but its plate may still hold the print before. Clear"
    " it if so: nothing is sent to it until someone says its plate is clear."
)


def waiting_plate(
    printer_name: str | None, stopped: LanStopped | None, reason: str = WAITING
) -> PrintProgress:
    """A start still to come: ``queued`` as one in Bambuddy's queue, or, once the run has
    stopped, never to start."""
    if stopped is None:
        copy = CopyProgress(printer_name=printer_name, stage="queued", waiting_reason=reason)
        return PrintProgress(route="lan", stage="queued", copies_detail=[copy], bambuddy_url="")
    copy = CopyProgress(printer_name=printer_name, stage=stopped.stage, message=stopped.message)
    failed = stopped.stage == "failed"
    return PrintProgress(
        route="lan",
        stage=stopped.stage,
        settled=True,
        copies_failed=1 if failed else 0,
        copies_cancelled=0 if failed else 1,
        error_message=stopped.message if failed else None,
        copies_detail=[copy],
        bambuddy_url="",
    )


def printing_now(state: object) -> bool | None:
    """Whether a printer whose ``gcode_state`` is ``state`` prints now: ``True`` in
    `BUSY_STATES`, ``False`` in `ENDED_STATES` or `IDLE_STATES`, and ``None`` for no state
    or a word it does not know, so the caller falls back to what the run recorded."""
    if not isinstance(state, str):
        return None
    if state in BUSY_STATES:
        return True
    if state in ENDED_STATES or state in IDLE_STATES:
        return False
    return None


def idle_now(state: object) -> bool:
    """Whether a printer whose ``gcode_state`` is ``state`` reads idle (`IDLE_STATES`)."""
    return isinstance(state, str) and state in IDLE_STATES


def awaited_text(spool: AwaitedSpool) -> str:
    """How a reason names one spool a run waits for (#8683): "S-12 Bambu PLA Red (stored
    in Shelf A)", "… (in X1C)" when another printer's tray holds it, and "… into the left
    AMS" when only a tray on that side can feed it."""
    text = spool.label
    if spool.loaded_in:
        text = f"{text} (in {spool.loaded_in})"
    elif spool.storage_location:
        text = f"{text} (stored in {spool.storage_location})"
    if spool.side is not None:
        text = f"{text} into the {side_word(spool.side)} AMS"
    return text


def known_awaited(spools: list[AwaitedSpool]) -> list[AwaitedSpool]:
    """The awaited spools a person can load (#8683): not the ``unread`` ones, whose trays
    could not be read."""
    return [spool for spool in spools if not spool.unread]


#: A run's place among ScadBuddy's runs queued on its printer (#6871):
#: `PrintRunStore.queue_place`, or the CRUD client's copy of it.
QueuePlace = Callable[[str, str], Awaitable[int]]


async def live_place(places: QueuePlace | None, run: PrintRun) -> int | None:
    """``run``'s place in its printer's queue now (#8908), while it is queued on a busy
    printer (``lan_queued``) with prints still to start and not stopped. ``None`` for any
    other run, or when the place cannot be read. The place in the result
    (``lan_queued.place``) was read once, when the run checked the printer: an older run
    that started, stopped or went back into the queue since then does not change it. The
    place is only said, and never orders a start, so a failed read is logged, not raised."""
    result = run.result
    if (
        places is None
        or run.status != "succeeded"
        or result is None
        or result.lan_queued is None
        or not result.lan_waiting
        or result.lan_stopped is not None
        or run.printer is None
    ):
        return None
    try:
        return await places(run.printer, run.id)
    except Exception as error:
        logger.warning(
            "a queued run's place could not be read", extra={"error": type(error).__name__}
        )
        return None


async def with_live_place(places: QueuePlace | None, run: PrintRun) -> PrintRun:
    """``run`` with its result's ``lan_queued.place`` read now (`live_place`, #8908): what
    ``GET /print/runs/{run_id}`` answers. A run that is not queued comes back as it is."""
    result = run.result
    if result is None or result.lan_queued is None:
        return run
    place = await live_place(places, run)
    queued = result.lan_queued.model_copy(update={"place": place})
    return run.model_copy(update={"result": result.model_copy(update={"lan_queued": queued})})


def lan_control(
    run: PrintRun, printing: bool | None = None, idle: bool = False
) -> LanRunControl | None:
    """A succeeded native run's prints still to start and its controls (#4942, #4939);
    ``None`` once it started every one or they were stopped. ``printing`` is whether the
    printer prints now, from its live state (`printing_now`): a queued run waits for a
    print while the printer prints one, whatever it was queued behind, and not once it has
    ended (#6871); with no state read, the job the run was queued behind says so.
    ``idle`` (`idle_now`) marks a queued run whose printer reads idle, whose plate may
    still hold the print before. A run that waits for a cleared plate while the printer
    prints (a print started on the printer or in Bambuddy meanwhile) is not offered the
    clear: the plate holds that print until it ends."""
    result = run.result
    if run.status != "succeeded" or result is None or result.path != "native":
        return None
    if not result.lan_waiting or result.lan_stopped is not None:
        return None
    known = known_awaited(result.lan_awaiting_spools)
    return LanRunControl(
        run_id=run.id,
        waiting=len(result.lan_waiting),
        awaiting_clear=result.lan_awaiting_clear and printing is not True,
        queued=result.lan_queued is not None,
        queued_for_print=result.lan_queued is not None
        and (printing is True or (printing is None and result.lan_queued.job is not None)),
        printer_idle=result.lan_queued is not None and idle,
        awaiting_spools=known,
        waiting_for_trays=bool(result.lan_awaiting_spools) and not known,
        clear_said=result.lan_clear_said,
        awaiting_supports=result.lan_awaiting_supports,
    )


class LanProgress:
    """`bambuddy.progress.LanReads`: a subject's print, when its newest run printed over
    the LAN; ``None`` otherwise, and the Bambuddy route is read as before. ``latest``
    reads the newest run: a route's, read once already (`runs.given_run`), or a follow's
    `runs.RecentRuns`, which its newest-failure read shares, so a progress read adds no
    query of ``print_runs`` (#4540 review). The one exception is a queued run's place:
    ``places`` (`live_place`, #8908) counts the runs ahead of it at each read. A database
    that does not answer reads as no LAN print."""

    def __init__(
        self,
        latest: LatestRun,
        printers: PrinterStore,
        reports: PrinterReportStore,
        *,
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
        max_age: timedelta = MAX_AGE,
        places: QueuePlace | None = None,
    ) -> None:
        self.latest = latest
        self.places = places
        self.printers = printers
        self.reports = reports
        self.now = now
        self.max_age = max_age

    async def read(self, run_subject: str) -> PrintProgress | None:
        run = await read_latest(self.latest, run_subject)
        if run is None:
            return None
        return await self.read_run(run)

    async def read_run(self, run: PrintRun) -> PrintProgress | None:
        """``run``'s LAN print, whichever run of its subject is the newest (#5613: an
        older run the follow settles on its own); ``None`` when it did not print over the
        LAN."""
        if run.status != "succeeded" or run.result is None:
            return None
        started = run.result.lan
        printer = run.printer
        # A run queued on a busy printer (#6871), or for its spools (#8683), or for a
        # confirmation of its supports (#10167), or handed to a queue virtual printer
        # (#9834), has started nothing yet.
        if not (
            started
            or run.result.lan_queued
            or run.result.lan_awaiting_spools
            or run.result.lan_awaiting_supports
            or run.result.handed_waiting
        ) or (printer is None):
            return None
        try:
            report = await asyncio.to_thread(self.reports.get, printer)
            row = await asyncio.to_thread(self.printers.get, printer)
        except DATABASE_ERRORS:
            logger.warning("the printer registry is unreadable; a LAN print's progress is not read")
            return None
        name = row.name if row is not None else None
        now = self.now()
        result = run.result
        # The live state, from a report fresh enough to read (#6871): a queued run's
        # print may have ended since it was queued.
        fresh = report is not None and now - report[1] <= self.max_age
        state = report[0].get("gcode_state") if fresh and report else None
        control = lan_control(run, printing_now(state), idle_now(state))
        if control is not None and control.queued:
            place = await live_place(self.places, run)
            control = control.model_copy(update={"queue_place": place})
        plates = [
            ended_plate(plate, name)
            if plate.ended is not None
            else from_lan_report(report, plate, printer_name=name, now=now, max_age=self.max_age)
            for plate in started
        ]
        reasons = [WAITING] * len(result.lan_waiting)
        known = known_awaited(result.lan_awaiting_spools)
        if reasons and result.lan_awaiting_supports:
            reasons[0] = AWAITING_SUPPORTS.format(printer=name or "the printer")
        elif reasons and known:
            reasons[0] = AWAITING_SPOOLS.format(
                spools=", ".join(awaited_text(spool) for spool in known),
                printer=name or "the printer",
            )
        elif reasons and result.lan_awaiting_spools:
            reasons[0] = AWAITING_TRAY_READ.format(printer=name or "the printer")
        elif reasons and result.lan_clear_said:
            reasons[0] = STARTING_NEXT.format(printer=name or "the printer")
        elif reasons and control is not None and control.awaiting_clear:
            reasons[0] = AWAITING_CLEAR.format(printer=name or "the printer")
        elif reasons and control is not None and control.queued_for_print:
            reasons[0] = QUEUED_BUSY.format(printer=name or "the printer")
        elif reasons and control is not None and control.printer_idle:
            reasons[0] = QUEUED_IDLE.format(printer=name or "the printer")
        elif reasons and result.lan_queued is not None:
            reasons[0] = QUEUED_PLATE.format(printer=name or "the printer")
        plates += [waiting_plate(name, result.lan_stopped, reason) for reason in reasons]
        handed = HANDED_WAITING.format(printer=name or "the printer")
        plates += [waiting_plate(name, None, handed) for _ in result.handed_waiting]
        if len(plates) == 1:
            # A run of one print queued on a busy printer still has its controls.
            return plates[0].model_copy(update={"run_id": run.id, "lan_run": control})
        merged = from_plates(
            plates,
            [
                *(plate.plate_id or index for index, plate in enumerate(started, start=1)),
                *result.lan_waiting,
                *result.handed_waiting,
            ],
            slice_job_id=None,
            queue_item_id=None,
            bambuddy_url="",
        )
        return merged.model_copy(update={"route": "lan", "lan_run": control, "run_id": run.id})


class LanLastPrints(Protocol):
    def record_lan_progress(
        self, output_id: str, run_id: str, *, stage: Stage, settled: bool
    ) -> None: ...


def lan_last_print(prints: LanLastPrints) -> ReadHook:
    """The print follow's read hook for an output's LAN print (#4644): its last print
    (`library.output_prints`) says how the print goes, as each read finds it. A library
    file's print has no last-print row."""

    async def hook(run_subject: str, progress: PrintProgress) -> None:
        if progress.route != "lan" or progress.run_id is None:
            return
        if PrintSubject.from_run_subject(run_subject).kind != "output":
            return
        await asyncio.to_thread(
            prints.record_lan_progress,
            run_subject,
            progress.run_id,
            stage=progress.stage,
            settled=progress.settled,
        )

    return hook
