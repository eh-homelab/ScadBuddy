"""``PrintRun``: the print dialog's run as a Temporal workflow (#1052, spec 2026-10-01
§5.3), the command shape of §4.2 that every later command copies.

1. ``print_check`` makes today's cheap refusals; ``print_insert`` then writes the run,
   retried on its own so a refusal never follows a committed row. A refusal answers the
   ``accepted`` Update and *fails* the execution: no record, so a retry may start.
2. From the record on, every outcome *completes* the execution and is recorded: one
   ``try`` holds the rest, and whatever an activity raised becomes ``print_fail``.
3. A run that succeeded or may have queued stays open for its repeat window, so a
   repeat (``USE_EXISTING``) gets the same row (§5.2); a cancelled one closes at once.

``print_slice_start`` and ``print_enqueue`` each start something Bambuddy does not
dedupe, so they run once (``maximum_attempts = 1``). A slice that left nothing behind
(``SLICE_LOST``) is the one exception: the workflow starts the plate's slice again, a
few times, since a second slice costs only slicer time and the plate is still queued
once (#2081). Only pure database writes retry
without limit; ``print_record`` also touches the data volume and Bambuddy, so it gives
up and the run is recorded as failed. ``print_finish`` remembers the project's printer
best effort and, like ``print_succeed``, retries without limit, so once every plate is
queued the run never ends ``failed``.

``print_plan`` uploads the 3MF and retries (``READ_RETRY``): ``ensure_uploaded`` reuses
the copy ScadBuddy recorded, and a file an attempt uploaded but died before recording is
found in the folder by its bytes and taken (``upload_copy``, #1127), so a retry leaves
no spare library file. The workflow's commands are unchanged.
"""

from __future__ import annotations

import asyncio
from contextlib import suppress
from datetime import datetime, timedelta
from functools import partial
from typing import Any, Literal

from temporalio import workflow
from temporalio.common import RetryPolicy, SearchAttributeKey, SearchAttributeUpdate
from temporalio.exceptions import (
    ActivityError,
    ApplicationError,
    FailureError,
    RetryState,
    TimeoutType,
    WorkflowAlreadyStartedError,
    is_cancelled_exception,
)
from temporalio.exceptions import TimeoutError as TemporalTimeoutError

with workflow.unsafe.imports_passed_through():
    from scadbuddy.bambuddy.dispatch import QueueOutcome, SliceStarted
    from scadbuddy.bambuddy.extruders import Side
    from scadbuddy.bambuddy.filaments import (
        FilamentPlan,
        FilamentWarning,
        needs_supports,
        slicer_warnings,
    )
    from scadbuddy.bambuddy.models import ProcessValue
    from scadbuddy.bambuddy.options import lan_calibrations
    from scadbuddy.bambuddy.print_run import PlannedRun, PlatePlan, PrintRunResult, QueuedPlate
    from scadbuddy.bambuddy.runs import PrintRun, PrintRunError
    from scadbuddy.bambuddy.subject import PrintSubject
    from scadbuddy.library.outputs import PlateSend
    from scadbuddy.printers.lan_models import (
        AwaitedSpool,
        Block,
        BlockEnd,
        BlockReason,
        HandedOver,
        LanQueued,
        LanStarted,
        LanStopped,
    )
    from scadbuddy.printers.progress import (
        AWAITING_CLEAR,
        AWAITING_SPOOLS,
        AWAITING_SUPPORTS,
        AWAITING_TRAY_READ,
        QUEUED_BUSY,
        QUEUED_PLATE,
        awaited_text,
        known_awaited,
    )
    from scadbuddy.workflows.follow import FOLLOW_WORKFLOW, POKE_SIGNAL, follow_id
    from scadbuddy.workflows.handlers import handler_wait
    from scadbuddy.workflows.print_models import (
        ACCEPTED_UPDATE,
        BLOCKS_PATCH,
        FAILED,
        LAN_CHECK_ACTIVITY,
        LAN_GIVE_WAY_ACTIVITY,
        LAN_HAND_OVER_ACTIVITY,
        LAN_HAND_OVER_WAIT,
        LAN_HANDED_START_ACTIVITY,
        LAN_PRINT_ACTIVITY,
        LAN_PROBE_TIMEOUT,
        LAN_REFUSED,
        LAN_SEQUENCE_WORKFLOW,
        LAN_SPOOLS_ACTIVITY,
        LAN_START_WAIT,
        LAN_UNSURE,
        LAN_UPLOAD_ACTIVITY,
        LAN_WAIT_ACTIVITY,
        NOTHING_SENT,
        PLATE_CLEARED_SIGNAL,
        PLATE_CLEARS_QUERY,
        PRINT_LAN_UPDATE_ACTIVITY,
        PRINT_RUN_WORKFLOW,
        REFUSED,
        SLICE_GONE,
        SLICE_LOST,
        SLICE_RUN_ACTIVITY,
        SLICED_UPLOAD_ACTIVITY,
        SUPPORTS_CONFIRMED_SIGNAL,
        AcceptAnswer,
        Accepted,
        Checked,
        CheckInput,
        EnqueueInput,
        FailInput,
        FinishInput,
        HandedWait,
        InsertInput,
        LanCheck,
        LanCheckInput,
        LanGiveWayInput,
        LanHandedStartInput,
        LanHandOverInput,
        LanPrintInput,
        LanSequenceInput,
        LanSpools,
        LanSpoolsInput,
        LanStart,
        LanUpdateInput,
        LanUploaded,
        LanUploadInput,
        LanWaitInput,
        NativeSliced,
        PlanInput,
        PrintRunInput,
        RecordInput,
        SlicedSource,
        SlicedUploadInput,
        SliceRunInput,
        SliceStartInput,
        SucceedInput,
        lan_sequence_id,
    )
    from scadbuddy.workflows.problems import object_conflict, problem_of, setting_refused
    from scadbuddy.workflows.slicing import SLICE_RETRY, SLICE_ROUND, SLICE_TIMEOUT

#: The reads and the insert: a Bambuddy blip is retried, a refusal is not.
READ_RETRY = RetryPolicy(
    maximum_attempts=3, initial_interval=timedelta(seconds=1), backoff_coefficient=2.0
)
#: What starts something Bambuddy does not dedupe runs once (§5.3).
ONCE = RetryPolicy(maximum_attempts=1)
#: Writes that touch more than Postgres: retried a while, then the run fails (§4.2).
BOUNDED_RETRY = RetryPolicy(
    maximum_attempts=5, initial_interval=timedelta(seconds=1), backoff_coefficient=2.0
)
#: The record's own writes: a Postgres blip must not lose an outcome.
RECORD_RETRY = RetryPolicy(
    maximum_attempts=0,
    initial_interval=timedelta(seconds=1),
    maximum_interval=timedelta(seconds=30),
    backoff_coefficient=2.0,
)
ACCEPT_TIMEOUT = timedelta(seconds=60)
#: How long a client keeps re-sending a print answered ``command-still-accepting``:
#: ``frontend`` ``printRunPoll.acceptingMs`` and ``agent`` ``ACCEPTING_MS`` are this, in
#: ms, and their tests say so. Past ``print_check``'s worst case (three attempts of
#: ``ACCEPT_TIMEOUT`` and the backoff between them), so a client rarely gives up on a run
#: that will still be accepted (review #1061); one whose check ends past it is refused
#: before its record, so none is (review #1061 (2) 2).
CLIENT_ACCEPTING = timedelta(seconds=240)
#: The plan lays the 3MF out, which waits its turn and may run long on a busy server
#: (`bambuddy/file_slots.py` `LAYOUT_ACTIVITY_TIMEOUT`, which this is, #10276), then
#: uploads it (``DEFAULT_UPLOAD_TIMEOUT``, 180 s) and reads the plates. It heartbeats, so
#: a worker that died is noticed within ``HEARTBEAT``.
PLAN_TIMEOUT = timedelta(minutes=20)
#: A sliced file's upload beside its copy: one 3MF (``DEFAULT_UPLOAD_TIMEOUT``, 180 s)
#: and a margin. It lays nothing out, so it does not take the plan's time.
SLICED_UPLOAD_TIMEOUT = timedelta(minutes=5)
SHORT = timedelta(seconds=60)
#: ``DEFAULT_SLICE_TIMEOUT`` (600 s) and a margin; polled inside the activity.
SLICE_WAIT_TIMEOUT = timedelta(seconds=660)
#: How many times a plate is sliced when its slices leave nothing behind (#2081), and
#: the wait before the next, times the attempt: a slicer pod's Recreate rollout or
#: restart takes about one to two minutes.
SLICE_ATTEMPTS = 3
SLICE_BACKOFF = timedelta(seconds=60)
#: The upload and the slice wait beat while they run, so a worker that died is noticed
#: within this rather than at the activity's whole budget.
HEARTBEAT = timedelta(seconds=30)
#: One ``slice_run`` attempt: every attempt the shared `SliceWorkflow` makes, and a
#: margin for its prepare and record. It beats, so a worker that died is retried at
#: `HEARTBEAT`; an attempt that ran out joins the same slice again.
SLICE_RUN_TIMEOUT = SLICE_RETRY.maximum_attempts * SLICE_TIMEOUT + timedelta(minutes=10)
#: Every ``slice_run`` attempt together (Task 13 review M2; the Task 14/15 ruling): one
#: round of the slice and a margin, about 4 h 25 min. Past it the run fails and says to
#: print again (`outlived_slice`), which joins the slice if it still runs: an open run
#: gains nothing by waiting longer.
SLICE_RUN_BOUND = SLICE_ROUND + timedelta(minutes=10)
#: Rejoining is idempotent, so every retryable failure retries until `SLICE_RUN_BOUND`.
#: No type is listed as non-retryable (Task 14/15 review I1): a listed type is never
#: retried whatever its own flag says, and a transient Bambuddy error is a retryable
#: ``FAILED``; every deliberate refusal sets ``non_retryable`` itself.
SLICE_RUN_RETRY = RetryPolicy(
    maximum_attempts=0,
    initial_interval=timedelta(seconds=1),
    maximum_interval=timedelta(minutes=1),
    backoff_coefficient=2.0,
)


def outlived_slice(error: ActivityError) -> ApplicationError | None:
    """The run's failure for a ``slice_run`` that ran out of `SLICE_RUN_BOUND` (Task 13
    review M2): a named 504, since printing again joins the slice if it still runs; None
    for any other failure. Out of it is the schedule-to-close timeout, or an attempt's
    own timeout whose retry would have landed past it (``retry_state`` ``TIMEOUT``,
    Task 14/15 review M1)."""
    cause = error.cause
    if not isinstance(cause, TemporalTimeoutError):
        return None
    if cause.type != TimeoutType.SCHEDULE_TO_CLOSE and error.retry_state != RetryState.TIMEOUT:
        return None
    detail = "The slice is still running after the run's wait: print again to wait for it."
    return ApplicationError(
        detail,
        PrintRunError(status=504, title="The slice is taking too long", detail=detail),
        type=FAILED,
        non_retryable=True,
    )


#: Why a cancelled LAN run started none of its later plate copies (#4541): the run's
#: cancel, or a stop of the rest (``POST /print/runs/{id}/stop``, #4942), which cancels
#: its ``PrintLanSequence``. The print on the printer carries on either way.
_LAN_CANCELLED = LanStopped(
    stage="cancelled",
    message="The run was stopped, so the plates still to print were not started.",
)


#: Where a LAN run's later copies stopped: waiting for a print, waiting for the plate to
#: be cleared (#4939), waiting for its spools (#8683), waiting for a person to say it may
#: print without supports (#10167), starting the next copy, or recording a plate it
#: started.
LanStep = Literal["wait", "give_way", "clear", "spools", "supports", "start", "record"]
#: A plate ready to start: its plan, sliced file, slice job, preset key and native slice.
_SlicedPlate = tuple[PlatePlan, int, int | None, str | None, NativeSliced | None]


#: How a block's text names the printer: the sequence is not told its name, and the
#: progress says the same of a printer it cannot name (`printers/progress.py`).
_PRINTER = "the printer"


class _ClearTimeoutError(Exception):
    """Nobody said the plate was clear within `LAN_WAIT_BOUND` (#4939): the gate's own
    timeout, so no other step's `TimeoutError` is read as it."""


class _SupportsTimeoutError(Exception):
    """Nobody said the run may print without supports within `LAN_WAIT_BOUND` (#10167):
    the wait's own timeout, as `_ClearTimeoutError` is the clear gate's."""


def _bound_reached(error: BaseException) -> bool:
    """Whether ``error`` is a wait that ran past its bound (#9889): the clear gate's own
    timeout, or a timeout of the activity that waited (`LAN_WAIT_BOUND`)."""
    cause: BaseException | None = error
    while cause is not None:
        if isinstance(cause, (_ClearTimeoutError, _SupportsTimeoutError, TemporalTimeoutError)):
            return True
        cause = cause.__cause__
    return False


def _bare(detail: str) -> str:
    """``detail`` without `NOTHING_SENT`, which a ``lan_print`` of a build before the
    workflow added it put on every refusal (#6871)."""
    return detail.removesuffix(f" {NOTHING_SENT}")


def _lan_failed(
    error: BaseException,
    step: LanStep,
    plate_id: int,
    next_id: int,
    *,
    refused: bool = False,
    started: int = 0,
    copy: int | None = None,
) -> LanStopped:
    """Why a LAN run started none of its later plate copies (#4541): the step that failed
    on ``plate_id``, in its own words, and ``next_id`` the first plate it did not start.
    A start ``refused`` for sure (#6871: ``start_refused``) says nothing was sent: for the
    whole run when it had ``started`` none, else from that plate's ``copy`` on only, since
    the prints before it did start."""
    detail = _bare(problem_of(error).detail)
    if (
        step == "wait"
        and isinstance(error, ActivityError)
        and isinstance(error.cause, TemporalTimeoutError)
    ):
        detail = (
            f"The printer did not finish the print before plate {next_id} within"
            f" {LAN_WAIT_BOUND.days} days, so it and the plates after it were not started."
        )
        return LanStopped(stage="failed", message=detail)
    if (
        step == "give_way"
        and isinstance(error, ActivityError)
        and isinstance(error.cause, TemporalTimeoutError)
    ):
        detail = (
            f"The prints put before plate {next_id} on the printer did not all finish within"
            f" {GIVE_WAY_BOUND.days} days, so it and the plates after it were not started."
        )
        return LanStopped(stage="failed", message=detail)
    if (
        step == "spools"
        and isinstance(error, ActivityError)
        and isinstance(error.cause, TemporalTimeoutError)
        # The wait's bound only: the one read before it times out on its start-to-close,
        # and keeps its own words.
        and error.cause.type == TimeoutType.SCHEDULE_TO_CLOSE
    ):
        detail = (
            f"No tray of the printer held the spools chosen for plate {next_id} within"
            f" {LAN_WAIT_BOUND.days} days, so it and the plates after it were not started."
        )
        return LanStopped(stage="failed", message=detail)
    if isinstance(error, _SupportsTimeoutError):
        detail = (
            f"Nobody said plate {next_id} may print without supports within"
            f" {LAN_WAIT_BOUND.days} days, so it and the plates after it were not started."
        )
        return LanStopped(stage="failed", message=detail)
    if isinstance(error, _ClearTimeoutError):
        detail = (
            f"Nobody said the plate was clear within {LAN_WAIT_BOUND.days} days, so plate"
            f" {next_id} and the plates after it were not started."
        )
        return LanStopped(stage="failed", message=detail)
    if step == "record":
        message = (
            f"Plate {plate_id} is printing, but it could not be recorded, so plate"
            f" {next_id} and the plates after it were not started: {detail}"
        )
    else:
        message = f"Plate {next_id} was not started, nor the plates after it: {detail}"
        if refused and step == "start" and not started:
            message = f"{message} {NOTHING_SENT}"
        elif refused and step == "start":
            which = f"plate {next_id}" if copy is None else f"plate {next_id}, copy {copy},"
            message = (
                f"{message} Nothing was sent for {which} or the prints after it, but the"
                f" {started} before it did start: print again only what did not start."
            )
    return LanStopped(stage="failed", message=message)


KIND = SearchAttributeKey.for_keyword("ScadbuddyKind")
SUBJECT = SearchAttributeKey.for_keyword("ScadbuddySubject")
STATUS = SearchAttributeKey.for_keyword("ScadbuddyStatus")
MAY_HAVE_QUEUED = SearchAttributeKey.for_bool("ScadbuddyMayHaveQueued")


#: What a run cancelled before it printed answers, before or during its record: nothing
#: was queued.
CANCELLED = PrintRunError(
    status=409,
    title="Conflict",
    detail="This print was cancelled before it started. Nothing was queued; print again.",
)
#: What a run cancelled after its record and before its first ``POST /queue/`` records:
#: Bambuddy may have sliced a plate, but nothing was queued (review #1316 (9) 2a).
CANCELLED_UNQUEUED = PrintRunError(
    status=409,
    title="Conflict",
    detail="This print was cancelled before it was queued. Bambuddy may have sliced it,"
    " but nothing was queued; print again.",
)
#: What a run cancelled after it began queueing records: a plate may be queued.
CANCELLED_QUEUEING = PrintRunError(
    status=409,
    title="Conflict",
    detail="This print was cancelled while it was being queued, so it may be queued; check"
    " Bambuddy's queue before printing again.",
)
#: What a run answers when its check ends after every client stopped waiting for it.
UNWAITED = PrintRunError(
    status=409,
    title="Conflict",
    detail="Nobody was waiting for this print any more, so it was not started. Nothing was"
    " queued; print again.",
)


#: ``workflow.patched`` id for review #1316's cancel handling: from the last plate's
#: ``print_enqueue`` on, a cancel waits for the last activities, and a cancel the run
#: absorbed ends its repeat window. A history from before it (#1061) replays with
#: neither.
CANCEL_PATCH = "print-cancel-ends-window"
#: ``workflow.patched`` id for review #1316 (3): ``print_start_enqueue`` and every
#: plate's ``print_enqueue`` and ``print_record`` wait through a cancel, so what was
#: queued is recorded, and the run stops before the next ``POST /queue/``. A history from
#: before it cancels them, as ``CANCEL_PATCH`` alone did.
PLATES_PATCH = "print-cancel-records-every-plate"
#: ``workflow.patched`` id for review #1316 (13) 3a: ``print_fail`` is a record, and
#: waits through a cancel as the others do, so the run ends with the error it records
#: and its execution completes. A history from before it cancels ``print_fail`` and ends
#: the execution cancelled (``cancelled_during_fail_1061``).
FAIL_PATCH = "print-cancel-waits-for-fail"
#: ``workflow.patched`` id of the follow after a run succeeds (#1053, §4.4).
FOLLOW_PATCH = "follow-print"
#: ``workflow.patched`` id of a library file's follow (#1073): a library print is followed
#: and settled as an output's is. A library run from before it replays unfollowed.
LIBRARY_FOLLOW_PATCH = "follow-library-print"
#: ``workflow.patched`` id of slicing a plate again when its slice was lost (#2081). A
#: history from before it recorded the run failed at the first lost slice.
SLICE_RETRY_PATCH = "print-slice-again-when-lost"
#: ``workflow.patched`` id of a plate queued with no slice (#2671): a sliced library file,
#: or ScadBuddy's own earlier slice of the copy. Only such a plate asks, and no history
#: from before it has one.
SLICED_PATCH = "print-sliced-file"
#: ``workflow.patched`` id of slicing a plate again when the earlier slice it reused is
#: gone from Bambuddy as it is queued (#2955). Only a plate that reused a slice and was
#: refused for it asks; a history from before it recorded the run failed.
REUSED_GONE_PATCH = "print-slice-again-when-reused-gone"
#: ``workflow.patched`` id of a plate sliced on the native slicer (plan 2026-10-16 Task
#: 13): ``slice_run`` and ``print_sliced_upload`` on the ``library`` queue in place of
#: ``print_slice_start`` and ``print_slice_wait``. Only a run planned native asks, so
#: no Bambuddy run's history records it.
NATIVE_SLICER_PATCH = "native-slicer"
#: ``workflow.patched`` id of a plate printed over the LAN (plan 2026-10-16 Task 9):
#: ``lan_upload`` and ``lan_print`` in place of ``print_enqueue``. Only a run whose check
#: set ``lan_start`` asks, so no recorded run's history does.
NATIVE_PATCH = "native-print"
#: One upload of a sliced 3MF to the printer, beating.
LAN_UPLOAD_TIMEOUT = timedelta(minutes=10)
#: How many times a plate is uploaded and started when its start may not have been
#: taken (``LAN_UNSURE``, or ``lan_print`` timed out): each attempt uploads under a new
#: name, since the printer moves a started upload away (Task 7's measurement), and
#: ``lan_print`` finds a start an earlier attempt did take rather than send it again.
LAN_START_ATTEMPTS = 3
#: One ``lan_print``: its report read, its wait for the start, and a margin for its two
#: MQTT connects (90 s). No patch is needed: no released build ran ``lan_print``, so no
#: recorded history schedules it.
LAN_PRINT_TIMEOUT = timedelta(seconds=LAN_PROBE_TIMEOUT + LAN_START_WAIT + 45)
#: How long a run of several LAN plate copies waits for the printer to finish one before
#: it starts the next (#4541): a print of days, and the printer off a while between.
#: Past it the run starts none of the rest, and says so.
LAN_WAIT_BOUND = timedelta(days=7)
#: How long a run gives way to the runs a person put before it (#11779): their prints, and
#: each one's waits, are not this run's own, so the bound is longer than `LAN_WAIT_BOUND`.
GIVE_WAY_BOUND = timedelta(days=30)
#: ``workflow.patched`` id of a run that gives way (#11779, ``lan_give_way``) before a next
#: print that no one is asked about. A sequence recorded before it starts that print at once.
GIVE_WAY_PATCH = "print-lan-give-way"
#: ``workflow.patched`` id of a LAN run that waits for a cleared plate before each later
#: copy (#4939). A run planned with ``plate_clear`` asks, and so does one that gave way to
#: a run put before it (#11779, behind ``GIVE_WAY_PATCH`` too); no recorded run was either.
PLATE_CLEAR_PATCH = "print-lan-plate-clear"
#: ``workflow.patched`` id of a LAN run's hold on its sliced files (#6122): ``slice_run``
#: is sent the run's id and holds the file for it (`bambuddy/runs.py` `hold_run_file`),
#: so the print worker's read URL of the file follows the run. A history from before it
#: sends none; its run reads its file by the slice's row while that stands.
RUN_HOLD_PATCH = "print-lan-run-holds-its-files"
#: ``workflow.patched`` id of a LAN run that reads the printer before its first upload
#: and, finding it busy, sends nothing and waits for it (#6871): ``lan_check``, then the
#: run succeeds queued and its ``PrintLanSequence`` waits for the printer to be free and
#: its plate cleared before the first start. A run of one print planned so takes
#: ``_print_lan`` too. Only a run planned with ``queue_when_busy`` asks, and no recorded
#: run was.
BUSY_PATCH = "print-lan-queue-when-busy"
#: ``workflow.patched`` id of a native run that honours its plan's ``force_colour_match``
#: (#8683): before each start it reads the printer's trays (``lan_spools``) and, when no
#: tray holds a chosen spool, succeeds queued and waits in ``PrintLanSequence`` until one
#: does, then maps those trays. Only a run whose plan asks waits, and no recorded run's
#: sequence was told to (``LanSequenceInput.spool_wait``).
SPOOL_WAIT_PATCH = "print-lan-spool-wait"
#: ``workflow.patched`` id of a native run that waits for a person when its slicer warns
#: that an object needs supports the print has off (#10167, `filaments.needs_supports`):
#: every LAN run takes ``_print_lan``, which slices every plate first and, on such a
#: warning, succeeds queued with nothing started (``lan_awaiting_supports``); its
#: ``PrintLanSequence`` starts the first print once `SUPPORTS_CONFIRMED_SIGNAL` comes. A
#: run recorded before it replays on the path it took.
SUPPORT_CONFIRM_PATCH = "print-lan-support-confirm"
#: ``workflow.patched`` id of a supports answer that comes before the sequence's wait
#: begins (#11246): the sequence opens no ``supports`` block and writes no wait, and
#: records the run once with ``lan_awaiting_supports`` off. A sequence recorded before it
#: opened the block and ended it at once.
SUPPORT_EARLY_PATCH = "print-lan-support-confirm-early"
#: ``workflow.patched`` id of a run handed to a Bambuddy virtual printer (#9494):
#: ``lan_hand_over`` for each plate copy in place of ``lan_upload`` and ``lan_print``.
#: Only a run planned with ``virtual`` asks, and no recorded run was.
VIRTUAL_PATCH = "print-virtual-printer"
#: ``workflow.patched`` id of the follow of a run handed to a queue virtual printer
#: (#9500): once the run succeeds at the hand-over, its ``PrintLanSequence`` waits for
#: the target to start each copy (``lan_handed_start``). A run handed over before it
#: replays with no follow.
VIRTUAL_FOLLOW_PATCH = "print-virtual-printer-follow"
#: ``workflow.patched`` id of the copies a followed hand-over still waits for (#9834):
#: the run succeeds with them in ``PrintRunResult.handed_waiting``, so its progress
#: stays open until the last one has started and ended, and its ``PrintLanSequence``
#: takes each out as it starts and empties the list when the follow ends early. A run
#: handed over before it succeeds with none, and its sequence writes nothing more.
VIRTUAL_FOLLOW_WAITING_PATCH = "print-virtual-printer-follow-waiting"
#: One ``lan_hand_over``: the download and upload (`LAN_UPLOAD_TIMEOUT`), the answer to
#: its ``project_file`` and a margin for its MQTT connect.
LAN_HAND_OVER_TIMEOUT = LAN_UPLOAD_TIMEOUT + timedelta(seconds=LAN_HAND_OVER_WAIT + 45)
#: One ``lan_check``: its report read (`LAN_PROBE_TIMEOUT`), its MQTT connect and the
#: place read.
LAN_CHECK_TIMEOUT = timedelta(seconds=LAN_PROBE_TIMEOUT + 45)
#: ``lan_wait`` only reads, so it is taken up again whenever it stops, within the bound:
#: a heartbeat timeout (a worker that died) is retried too, and only the bound ends the
#: wait (`_lan_failed`'s wait text).
LAN_WAIT_RETRY = RetryPolicy(
    maximum_attempts=0,
    initial_interval=timedelta(seconds=5),
    maximum_interval=timedelta(minutes=1),
    backoff_coefficient=2.0,
)


def _without_one(plates: list[int], plate_id: int | None) -> list[int]:
    """``plates`` with the first ``plate_id`` taken out: one copy of that plate started."""
    if plate_id not in plates:
        return list(plates)
    index = plates.index(plate_id)
    return [*plates[:index], *plates[index + 1 :]]


def _waits_for_spools(input: PrintRunInput, planned: PlannedRun) -> bool:
    """Whether a native run waits for its chosen spools before it starts (#8683): its
    plan's ``force_colour_match`` is on (the default), behind `SPOOL_WAIT_PATCH`."""
    return (
        planned.lan_start
        and input.request.filament_plan.force_colour_match
        and workflow.patched(SPOOL_WAIT_PATCH)
    )


def _sides(planned: PlannedRun, plate: PlatePlan) -> dict[int, Side]:
    """The side each slot prints from, as the 3MF states it (`PlannedRun.nozzle_plan`,
    #2166, else a sliced file's own, `PlatePlan.sides`): what a start's tray must feed
    (#8683). Empty when neither says."""
    plan = planned.nozzle_plan
    if plan is None:
        return dict(plate.sides)
    return {slot.slot_id: slot.side for slot in plan.slots}


def _stamped(
    awaiting: list[AwaitedSpool], before: list[AwaitedSpool], now: datetime
) -> list[AwaitedSpool]:
    """``awaiting`` with each slot's ``since``: when the run first waited for it, kept
    from ``before`` (the result's last list), else ``now`` (the workflow's clock)."""
    earlier = {spool.slot_id: spool.since for spool in before if spool.since is not None}
    return [
        spool.model_copy(update={"since": earlier.get(spool.slot_id, now)}) for spool in awaiting
    ]


def _sliced_by(
    started: SliceStarted | NativeSliced,
) -> tuple[int | None, str | None, NativeSliced | None]:
    """A slice's Bambuddy job id (never a native row's: ``REUSED_GONE_PATCH`` reads a
    reused plate by its ``None``), its preset key, and the native slice if it was one."""
    if isinstance(started, NativeSliced):
        return None, started.preset_key, started
    return started.job_id, started.preset_key, None


class _PlateStarts:
    """What ``PrintRun`` and ``PrintLanSequence`` share: shielding an activity through a
    cancel, a plate's LAN start and its record, and rewriting a LAN run's result."""

    def __init__(self) -> None:
        #: Whether the run caught a cancel and carried on; it then holds no repeat
        #: window, since Temporal drops a second cancel request (review #1316 2).
        self.cancel_absorbed = False
        #: The run whose sliced files ``slice_run`` holds (`RUN_HOLD_PATCH`): a LAN run's.
        self.hold_for: str | None = None
        #: Whether the last LAN start failed having started nothing, for sure (#6871): its
        #: first attempt's upload failed, or the printer refused it (``LAN_REFUSED``).
        self.start_refused = False
        #: Whether a hand-over to a virtual printer was tried (#9494): only the first
        #: one's refusal says nothing was sent.
        self.handed_any = False
        #: What a native slice recorded of each plate this run sliced (#10165): the
        #: prepare's, then the slicer's warnings, for ``print_finish`` and each
        #: ``PrintLanSequence`` start to put in the result's warnings.
        self.slice_warnings: list[FilamentWarning] = []

    async def _lan_check(
        self, planned: PlannedRun, run_id: str, *, plate_clear: bool
    ) -> LanQueued | None:
        """Whether the printer is busy before an upload (#6871, `BUSY_PATCH`)."""
        checked: LanCheck = await workflow.execute_activity(
            LAN_CHECK_ACTIVITY,
            LanCheckInput(printer=planned.printer, run_id=run_id, plate_clear=plate_clear),
            result_type=LanCheck,
            start_to_close_timeout=LAN_CHECK_TIMEOUT,
            retry_policy=READ_RETRY,
        )
        return checked.queued

    async def _lan_spools(
        self, planned: PlannedRun, plate: PlatePlan, plan: FilamentPlan, *, wait: bool
    ) -> LanSpools:
        """``plan`` mapped to the trays that hold its spools now, or the spools no tray
        holds yet (#8683, `SPOOL_WAIT_PATCH`). With ``wait``, until a tray holds each,
        within `LAN_WAIT_BOUND`, as ``lan_wait`` waits."""
        read = LanSpoolsInput(
            printer=planned.printer,
            plan=plan,
            spools=plate.spools,
            wait=wait,
            sides=_sides(planned, plate),
        )
        if wait:
            waited: LanSpools = await workflow.execute_activity(
                LAN_SPOOLS_ACTIVITY,
                read,
                result_type=LanSpools,
                schedule_to_close_timeout=LAN_WAIT_BOUND,
                heartbeat_timeout=HEARTBEAT,
                retry_policy=LAN_WAIT_RETRY,
            )
            return waited
        checked: LanSpools = await workflow.execute_activity(
            LAN_SPOOLS_ACTIVITY,
            read,
            result_type=LanSpools,
            start_to_close_timeout=LAN_CHECK_TIMEOUT,
            retry_policy=READ_RETRY,
        )
        return checked

    async def _shielded[T](
        self, handle: workflow.ActivityHandle[T], patch: str = CANCEL_PATCH
    ) -> T:
        """``handle``'s result, waited for through a cancel: the activity is not
        cancelled. A run from before ``patch`` cancels it, as it did then."""
        try:
            return await asyncio.shield(handle)
        except asyncio.CancelledError:
            if not workflow.patched(patch):
                handle.cancel()
            else:
                self.cancel_absorbed = True
            return await handle

    def _stop_if_cancelled(self) -> None:
        """A cancel a shielded activity absorbed stops the run before what comes next."""
        if self.cancel_absorbed:
            raise asyncio.CancelledError

    async def _lan_update(
        self, input: PrintRunInput, accepted: Accepted, result: PrintRunResult
    ) -> PrintRun:
        """Record ``result`` on the succeeded run, through a cancel: the plates it names
        are printing."""
        row: PrintRun = await self._shielded(
            workflow.start_activity(
                PRINT_LAN_UPDATE_ACTIVITY,
                LanUpdateInput(run_id=accepted.run.id, slug=input.slug, result=result),
                result_type=PrintRun,
                start_to_close_timeout=SHORT,
                retry_policy=RECORD_RETRY,
            )
        )
        return row

    async def _slice_run(self, planned: PlannedRun, plate: PlatePlan, subject: str) -> NativeSliced:
        """The plate's native slice: the shared `SliceWorkflow` started or joined and
        waited for by ``slice_run`` (re-attaching is idempotent). A finished slice whose
        row still stands is joined, so its blob is held; one swept since is sliced again."""
        assert plate.plan is not None
        try:
            sliced: NativeSliced = await workflow.execute_activity(
                SLICE_RUN_ACTIVITY,
                SliceRunInput(
                    library_file_id=planned.library_file_id,
                    plan=plate.plan,
                    plate_id=plate.plate_id,
                    subject=subject,
                    run_id=self.hold_for,
                ),
                result_type=NativeSliced,
                task_queue=planned.library_queue,
                schedule_to_close_timeout=SLICE_RUN_BOUND,
                start_to_close_timeout=SLICE_RUN_TIMEOUT,
                heartbeat_timeout=HEARTBEAT,
                retry_policy=SLICE_RUN_RETRY,
            )
        except ActivityError as error:
            outlived = outlived_slice(error)
            if outlived is None:
                raise
            raise outlived from None
        # Workflow state only (#10165): it schedules nothing, so a recorded history
        # replays unchanged, and one from before `NativeSliced.warnings` adds none.
        self.slice_warnings += [
            warning
            for warning in slicer_warnings(sliced.warnings, plate.plate_id)
            if warning not in self.slice_warnings
        ]
        return sliced

    async def _follow_run(self, input: PrintRunInput) -> None:
        """Follow what the run printed, an output's or a library file's."""
        # Patched: a run started on a build without the follow replays without it
        # (review #1061); `PrintRun` runs in the wild since #1061 merged.
        if workflow.patched(FOLLOW_PATCH):
            source = input.source
            if source.kind == "output" and source.output_id is not None:
                await self._follow(source.output_id)
            elif (
                source.kind == "library"
                and source.file_id is not None
                and workflow.patched(LIBRARY_FOLLOW_PATCH)
            ):
                await self._follow(PrintSubject.library(source.file_id).run_subject)

    async def _follow(self, output_id: str) -> None:
        """Follow the print it queued (§4.4): `FollowPrint`, abandoned so it outlives
        this run, or a poke to the one already following the subject (a child start has
        no id-conflict policy). A poke that finds it closed in between starts it once more.
        ``output_id`` is the run subject: an output's id, or ``library:<file id>``."""
        for _ in range(2):
            try:
                await workflow.start_child_workflow(
                    FOLLOW_WORKFLOW,
                    output_id,
                    id=follow_id(output_id),
                    parent_close_policy=workflow.ParentClosePolicy.ABANDON,
                    cancellation_type=workflow.ChildWorkflowCancellationType.ABANDON,
                )
                return
            except WorkflowAlreadyStartedError:
                pass
            try:
                await workflow.get_external_workflow_handle(follow_id(output_id)).signal(
                    POKE_SIGNAL
                )
                return
            except FailureError:
                continue
        # Only a log, so no command: no `patched` (review #1091 3). The progress route
        # starts the follow again once someone opens the output.
        workflow.logger.warning("could not follow the print", extra={"output_id": output_id})

    async def _record_plate(
        self,
        accepted: Accepted,
        planned: PlannedRun,
        plate: PlatePlan,
        outcome: QueueOutcome,
        sent: list[PlateSend],
        index: int,
        last: int,
    ) -> list[PlateSend]:
        """``print_record`` of one plate as soon as it is queued or started."""
        record = workflow.start_activity(
            "print_record",
            RecordInput(
                source=accepted.source,
                library_file_id=planned.library_file_id,
                plate_id=plate.plate_id,
                outcome=outcome,
                project_id=planned.project_id,
                sent=sent,
                run_id=accepted.run.id,
            ),
            result_type=list[PlateSend],
            start_to_close_timeout=SHORT,
            retry_policy=BOUNDED_RETRY,
        )
        # Once the last plate is queued, a cancel waits for the rest and the run
        # still ends succeeded, as the insert is shielded (review #1316 1).
        recorded: list[PlateSend] = await (
            self._shielded(record) if index == last else self._shielded(record, PLATES_PATCH)
        )
        if index != last:
            self._stop_if_cancelled()
        return recorded

    async def _start_lan(
        self,
        input: PrintRunInput,
        accepted: Accepted,
        planned: PlannedRun,
        plate: PlatePlan,
        sliced: int,
        native: NativeSliced | None,
        *,
        last: bool,
        copy: int = 1,
        plan: FilamentPlan | None = None,
    ) -> LanStarted:
        """Upload the sliced plate to the printer and start it (`NATIVE_PATCH`). ``plan``
        is the request's mapped to the trays that hold its spools now (#8683), else the
        request's own. A start
        that may not have been taken is uploaded again under a new name and started
        again, up to `LAN_START_ATTEMPTS`; ``lan_print`` reads the report first, so one
        that was taken is not sent twice. The start is shielded as ``print_enqueue`` is:
        a cancel cannot take back a ``project_file`` in flight."""
        source = (
            SlicedSource(blob_key=native.sliced_blob_key)
            if native is not None
            else SlicedSource(library_file_id=sliced)
        )
        stem = f"scadbuddy-{accepted.run.id[:8]}-p{plate.plate_id}"
        if copy > 1:
            # Each copy is a print of its own, under a name of its own (#4541).
            stem = f"{stem}-c{copy}"
        options = planned.options
        attempt = 1
        while True:
            remote = f"{stem}.3mf" if attempt == 1 else f"{stem}-{attempt}.3mf"
            try:
                uploaded = await workflow.execute_activity(
                    LAN_UPLOAD_ACTIVITY,
                    LanUploadInput(
                        run_id=accepted.run.id,
                        printer=planned.printer,
                        sliced=source,
                        remote_name=remote,
                        plate_id=plate.plate_id,
                    ),
                    result_type=LanUploaded,
                    start_to_close_timeout=LAN_UPLOAD_TIMEOUT,
                    heartbeat_timeout=HEARTBEAT,
                    retry_policy=BOUNDED_RETRY,
                )
            except ActivityError:
                # An upload starts nothing; after an unsure attempt, one may have started.
                self.start_refused = attempt == 1
                raise
            start = workflow.start_activity(
                LAN_PRINT_ACTIVITY,
                LanPrintInput(
                    printer=planned.printer,
                    uploaded=uploaded,
                    plate_id=plate.plate_id,
                    subtask_name=stem,
                    plan=plan if plan is not None else input.request.filament_plan,
                    # The plate's type is in its sliced G-code already; "auto" is what the
                    # measured start sent (Task 7).
                    bed_type="auto",
                    timelapse=bool(options.timelapse),
                    layer_inspect=options.layer_inspect is not False,
                    # The request's, else the remembered choice, else Bambuddy's default
                    # (#8725). A new input field needs no `workflow.patched`: a replay
                    # matches an activity by its type and order, never by its input.
                    calibrations=lan_calibrations(options),
                    # The rack pick runs in `lan_print`, against the report (Task 8).
                    rack_algorithm=planned.rack_algorithm,
                    rack_position=planned.rack_position,
                    spools=plate.spools,
                    sides=_sides(planned, plate),
                ),
                result_type=LanStarted,
                start_to_close_timeout=LAN_PRINT_TIMEOUT,
                retry_policy=ONCE,
            )
            try:
                taken: LanStarted = await (
                    self._shielded(start) if last else self._shielded(start, PLATES_PATCH)
                )
            except ActivityError as error:
                cause = error.cause
                unsure = isinstance(cause, TemporalTimeoutError) or (
                    isinstance(cause, ApplicationError) and cause.type == LAN_UNSURE
                )
                if not unsure or attempt >= LAN_START_ATTEMPTS:
                    # The printer's own refusal of the first attempt started nothing
                    # (#6871); after an unsure attempt, that one may have.
                    self.start_refused = (
                        attempt == 1
                        and isinstance(cause, ApplicationError)
                        and cause.type == LAN_REFUSED
                    )
                    raise
            else:
                # The file it printed, for the card's picture (#8618). Workflow code only:
                # it schedules nothing, so a recorded history replays unchanged.
                return taken.model_copy(update={"sliced_library_file_id": sliced})
            workflow.logger.warning(
                "a LAN start may not have been taken; uploading and starting it again",
                extra={"plate_id": plate.plate_id, "attempt": attempt},
            )
            self._stop_if_cancelled()
            attempt += 1


@workflow.defn(name=PRINT_RUN_WORKFLOW)
class PrintRunWorkflow(_PlateStarts):
    def __init__(self) -> None:
        super().__init__()
        self.row: PrintRun | None = None
        self.refusal: PrintRunError | None = None
        self.updates = 0
        self.search_attributes = False
        #: Whether ``_print`` has reached the first ``POST /queue/``.
        self.enqueue_attempted = False
        #: Whether ``print_start_enqueue`` wrote the row's column and the run then
        #: stopped before that POST: its record clears the column (review #1316 (8) 2).
        self.enqueue_unstarted = False
        #: The request's own ``process_overrides`` (#2998): the only keys a failed slice
        #: is matched against (`_slice`), never the template's or the shorthands'.
        self.requested_overrides: dict[str, ProcessValue] = {}

    @workflow.update(name=ACCEPTED_UPDATE)
    async def accepted(self) -> AcceptAnswer:
        self.updates += 1
        repeated = self.updates > 1
        await handler_wait(lambda: self.row is not None or self.refusal is not None)
        if self.refusal is not None:
            return AcceptAnswer(refusal=self.refusal, repeated=repeated)
        return AcceptAnswer(run=self.row, repeated=repeated)

    @workflow.run
    async def run(self, input: PrintRunInput) -> PrintRun:
        self.search_attributes = input.search_attributes
        self.requested_overrides = input.request.overrides()
        self._upsert(kind="print", subject=input.subject, status="accepting")
        # The execution's start on the server's clock, not a time the route stamped on
        # its own host: pods' clocks differ (review #1061 3).
        started_at = workflow.info().workflow_start_time
        try:
            checked = await workflow.execute_activity(
                "print_check",
                CheckInput(input=input, started_at=started_at),
                result_type=Checked,
                start_to_close_timeout=ACCEPT_TIMEOUT,
                retry_policy=READ_RETRY,
            )
        except (ActivityError, asyncio.CancelledError) as error:
            # Nothing was written: the execution fails, and a retry may start again. A
            # cancel answers the Update too, so it is never outlived by its execution.
            cancelled = is_cancelled_exception(error)
            refusal = CANCELLED if cancelled else problem_of(error)
            await self._refuse(refusal)
            if cancelled:
                raise
            raise ApplicationError(refusal.detail, type=REFUSED, non_retryable=True) from None
        if workflow.now() - started_at > CLIENT_ACCEPTING:
            # The point of no return: a check that ended after every client stopped
            # re-sending this run would print it with nobody watching (review #1061 (2) 2).
            await self._refuse(UNWAITED)
            raise ApplicationError(UNWAITED.detail, type=REFUSED, non_retryable=True)
        insert = workflow.start_activity(
            "print_insert",
            InsertInput(input=input, checked=checked),
            result_type=PrintRun,
            start_to_close_timeout=SHORT,
            retry_policy=RECORD_RETRY,
        )
        cancelled = False
        # The insert does not heartbeat, so a cancel would return here while it may
        # still commit, leaving a `running` row nothing ends (review #1061 2). It
        # finishes, and its row is recorded cancelled.
        try:
            run = await asyncio.shield(insert)
        except asyncio.CancelledError:
            cancelled = self.cancel_absorbed = True
            run = await insert
        accepted = Accepted(run=run, source=checked.source, prepared=checked.prepared)
        if cancelled:
            self.row = await self._fail(input, accepted, CANCELLED)
        else:
            self.row = accepted.run
            self._upsert(status="running")
            try:
                self.row = await self._print(input, accepted)
            except (ActivityError, ApplicationError, asyncio.CancelledError) as error:
                # The record exists: whatever happened is recorded, and the execution
                # completes. A cancel is recorded as one (review #1061 (3) 1).
                if not is_cancelled_exception(error):
                    problem = problem_of(error)
                    # Only a start that started nothing for sure says so (#6871, ruling
                    # 4): after an unsure attempt, that one may have started. The text
                    # is only the record's input, so a history replays as before.
                    detail = _bare(problem.detail)
                    if self.start_refused:
                        detail = f"{detail} {NOTHING_SENT}"
                    problem = problem.model_copy(update={"detail": detail})
                else:
                    self.cancel_absorbed = True
                    # The row exists and a plate may be sliced: never "before it
                    # started" (review #1316 (9) 2a).
                    problem = CANCELLED_QUEUEING if self.enqueue_attempted else CANCELLED_UNQUEUED
                self.row = await self._fail(input, accepted, problem)
        self._upsert(status=self.row.status, may_have_queued=self.row.may_have_queued)
        if (self.row.status == "succeeded" or self.row.may_have_queued) and not (
            self.cancel_absorbed and workflow.patched(CANCEL_PATCH)
        ):
            # Repeats of a body-only key inside the window get this row (§5.2). A cancel
            # ends the window early; a re-sent request still does not print twice: for a
            # body-only key (`ALLOW_DUPLICATE`) `accept_run`'s `runs.store.find` answers
            # this row inside its repeat window, and for a `request_id` key the
            # failed-only reuse policy refuses a second start (review #1316 (2) 2).
            with suppress(asyncio.CancelledError):
                await workflow.sleep(timedelta(seconds=input.repeat_window_s))
        await workflow.wait_condition(workflow.all_handlers_finished)
        return self.row

    async def _fail(
        self, input: PrintRunInput, accepted: Accepted, error: PrintRunError
    ) -> PrintRun:
        record: workflow.ActivityHandle[PrintRun] = workflow.start_activity(
            "print_fail",
            FailInput(
                run_id=accepted.run.id,
                slug=input.slug,
                error=error,
                # Every LAN start of a `PrintRun` is its first: one that started nothing
                # for sure queued nothing (#6871, ruling 4). Only the record's input
                # changes, so a history replays as before.
                unqueued=self.enqueue_unstarted or self.start_refused,
            ),
            result_type=PrintRun,
            start_to_close_timeout=SHORT,
            retry_policy=RECORD_RETRY,
        )
        return await self._shielded(record, FAIL_PATCH)

    async def _refuse(self, refusal: PrintRunError) -> None:
        """Answer the Update with ``refusal``; nothing was written."""
        self.refusal = refusal
        self._upsert(status="refused")
        await workflow.wait_condition(workflow.all_handlers_finished)

    async def _slice(
        self, planned: PlannedRun, plate: PlatePlan, subject: str
    ) -> tuple[SliceStarted | NativeSliced, int]:
        """:meth:`_slice_plate`, with a slicer's failure whose text names one of the
        request's own process overrides answered as a 422 naming that key (#2998,
        ``problems.setting_refused``). The template's settings, the filament profiles'
        and the shorthands' keys are not matched: the user did not type them. A failure
        that is Bambu Studio's "Object conflicts were detected" also carries one
        ``object-conflict`` warning for the plate (#6732, ``problems.object_conflict``),
        also when it is a refused setting's 422 (#6736).
        Only the failure's problem changes; the commands are the same, so a history
        replays as before."""
        try:
            return await self._slice_plate(planned, plate, subject)
        except (ActivityError, ApplicationError) as error:
            if is_cancelled_exception(error):
                raise
            problem = problem_of(error)
            refused = (
                setting_refused(problem, self.requested_overrides)
                if self.requested_overrides
                else None
            )
            # The 422 keeps the slicer's words, so a refusal that is also an object
            # conflict carries the warning too (#6736).
            changed = object_conflict(refused or problem, plate.plate_id) or refused
            if changed is None:
                raise
            raise ApplicationError(
                changed.detail, changed, type=FAILED, non_retryable=True
            ) from None

    async def _slice_plate(
        self, planned: PlannedRun, plate: PlatePlan, subject: str
    ) -> tuple[SliceStarted | NativeSliced, int]:
        """Slice one plate: its job and the sliced file; on the native slicer, the
        `native_slices` row and the file uploaded from it (`NATIVE_SLICER_PATCH`). A
        slice that left nothing behind (``SLICE_LOST``: the sidecar died under it,
        Bambuddy restarted and forgot it, or could not be reached to start it) is started
        again after :data:`SLICE_BACKOFF`, up to :data:`SLICE_ATTEMPTS` in all (#2081). Starting it
        again is safe: nothing was queued, and the run queues each plate once, from the
        slice that finished. Any other failure ends the run as before."""
        if plate.plan is None:
            # Only a plate with a sliced file has no plan, and it is never sliced; a
            # non-retryable failure rather than an assert python -O strips (#2691 review).
            raise ApplicationError(
                f"plate {plate.plate_id} has no slice plan", type=REFUSED, non_retryable=True
            )
        if planned.slicer == "native" and workflow.patched(NATIVE_SLICER_PATCH):
            return await self._slice_native(planned, plate, subject)
        attempt = 1
        while True:
            try:
                started = await workflow.execute_activity(
                    "print_slice_start",
                    SliceStartInput(
                        library_file_id=planned.library_file_id,
                        plan=plate.plan,
                        plate_id=plate.plate_id,
                    ),
                    result_type=SliceStarted,
                    start_to_close_timeout=SHORT,
                    retry_policy=ONCE,
                )
                sliced = await workflow.execute_activity(
                    "print_slice_wait",
                    started.job_id,
                    result_type=int,
                    start_to_close_timeout=SLICE_WAIT_TIMEOUT,
                    heartbeat_timeout=HEARTBEAT,
                    retry_policy=READ_RETRY,
                )
            except ActivityError as error:
                lost = isinstance(error.cause, ApplicationError) and error.cause.type == SLICE_LOST
                # A history from before the retry ended the run here (`SLICE_RETRY_PATCH`).
                if not lost or attempt >= SLICE_ATTEMPTS or not workflow.patched(SLICE_RETRY_PATCH):
                    raise
                workflow.logger.warning(
                    "a slice left nothing behind; slicing the plate again",
                    extra={"plate_id": plate.plate_id, "attempt": attempt},
                )
                await workflow.sleep(SLICE_BACKOFF * attempt)
                attempt += 1
                continue
            return started, sliced

    async def _slice_native(
        self, planned: PlannedRun, plate: PlatePlan, subject: str
    ) -> tuple[NativeSliced, int]:
        """The shared `SliceWorkflow`, started or joined and waited for by ``slice_run``
        (re-attaching is idempotent), then its file uploaded beside the copy."""
        native = await self._slice_run(planned, plate, subject)
        # An upload's budget, beating (review I1): a sliced 3MF carries its G-code.
        # ``subject`` (#4337) needs no `workflow.patched`: a replay matches a scheduled
        # activity by its type and order, never by its input, so a run recorded before
        # the field replays unchanged; its default (``None``) covers an attempt such a
        # history scheduled (#5157).
        uploaded = await workflow.execute_activity(
            SLICED_UPLOAD_ACTIVITY,
            SlicedUploadInput(
                planned=planned, plate_id=plate.plate_id, sliced=native, subject=subject
            ),
            result_type=int,
            task_queue=planned.library_queue,
            start_to_close_timeout=SLICED_UPLOAD_TIMEOUT,
            heartbeat_timeout=HEARTBEAT,
            retry_policy=READ_RETRY,
        )
        return native, uploaded

    async def _print(self, input: PrintRunInput, accepted: Accepted) -> PrintRun:
        planned = await workflow.execute_activity(
            "print_plan",
            PlanInput(input=input, accepted=accepted),
            result_type=PlannedRun,
            start_to_close_timeout=PLAN_TIMEOUT,
            heartbeat_timeout=HEARTBEAT,
            retry_policy=READ_RETRY,
        )
        if planned.lan_start and workflow.patched(RUN_HOLD_PATCH):
            self.hold_for = accepted.run.id
        if planned.lan_start and planned.virtual is not None and workflow.patched(VIRTUAL_PATCH):
            return await self._print_virtual(input, accepted, planned)
        if planned.lan_start and (
            (len(planned.plates) * planned.copies > 1 and workflow.patched(NATIVE_PATCH))
            or (planned.queue_when_busy and workflow.patched(BUSY_PATCH))
            or _waits_for_spools(input, planned)
            or workflow.patched(SUPPORT_CONFIRM_PATCH)
        ):
            return await self._print_lan(input, accepted, planned)
        outcomes: list[QueueOutcome] = []
        queued: list[QueuedPlate] = []
        sent: list[PlateSend] = []
        last = len(planned.plates) - 1
        for index, plate in enumerate(planned.plates):
            job_id: int | None = None
            preset_key: str | None = None
            native: NativeSliced | None = None
            if plate.sliced_file_id is not None and workflow.patched(SLICED_PATCH):
                # Sliced already (#2671): queued as it is.
                sliced = plate.sliced_file_id
            else:
                started, sliced = await self._slice(planned, plate, input.subject)
                job_id, preset_key, native = _sliced_by(started)
            if not self.enqueue_attempted:
                await self._start_enqueue(accepted)
            # Keyed on the check's own mark, never `path`: a run checked by an older build
            # may plan `path="native"` without the gate (#4540 review).
            if planned.lan_start and workflow.patched(NATIVE_PATCH):
                lan = await self._start_lan(
                    input, accepted, planned, plate, sliced, native, last=index == last
                )
                outcome = QueueOutcome(
                    slice_job_id=job_id,
                    sliced_library_file_id=sliced,
                    preset_key=preset_key,
                    native_slice_id=native.slice_id if native is not None else None,
                    sliced_blob_key=native.sliced_blob_key if native is not None else None,
                    queue_item_ids=[],
                    printer_id=planned.printer_id,
                    lan=lan,
                )
                outcomes.append(outcome)
                sent = await self._record_plate(
                    accepted, planned, plate, outcome, sent, index, last
                )
                continue
            enqueue = workflow.start_activity(
                "print_enqueue",
                EnqueueInput(
                    planned=planned,
                    plate=plate,
                    sliced=sliced,
                ),
                result_type=QueuedPlate,
                start_to_close_timeout=SHORT,
                retry_policy=ONCE,
            )
            # A cancel cannot take back a POST /queue/ in flight, so it waits for it: on
            # the last plate the run goes on to succeed (review #1316 (2) 1); before it,
            # the plate is recorded and the run stops (review #1316 (3) 1).
            try:
                queued_plate = await (
                    self._shielded(enqueue)
                    if index == last
                    else self._shielded(enqueue, PLATES_PATCH)
                )
            except ActivityError as error:
                gone = isinstance(error.cause, ApplicationError) and error.cause.type == SLICE_GONE
                # Only a reused slice is gone this way (`print_enqueue` checks), and the
                # POST /queue/ that said so queued nothing: slice it now and queue that.
                if not gone or job_id is not None or not workflow.patched(REUSED_GONE_PATCH):
                    raise
                workflow.logger.warning(
                    "a reused slice is gone from Bambuddy; slicing the plate again",
                    extra={"plate_id": plate.plate_id, "sliced_library_file_id": sliced},
                )
                # The POST that said so queued nothing. On the first plate nothing is
                # queued at all until the new slice is sent, so a cancel until then says
                # so, as one before any POST does (#3495 review).
                if index == 0:
                    self.enqueue_attempted, self.enqueue_unstarted = False, True
                self._stop_if_cancelled()
                started, sliced = await self._slice(planned, plate, input.subject)
                self.enqueue_attempted, self.enqueue_unstarted = True, False
                job_id, preset_key, native = _sliced_by(started)
                again = workflow.start_activity(
                    "print_enqueue",
                    EnqueueInput(planned=planned, plate=plate, sliced=sliced),
                    result_type=QueuedPlate,
                    start_to_close_timeout=SHORT,
                    retry_policy=ONCE,
                )
                queued_plate = await (
                    self._shielded(again) if index == last else self._shielded(again, PLATES_PATCH)
                )
            outcome = QueueOutcome(
                slice_job_id=job_id,
                sliced_library_file_id=sliced,
                preset_key=preset_key,
                native_slice_id=native.slice_id if native is not None else None,
                sliced_blob_key=native.sliced_blob_key if native is not None else None,
                queue_item_ids=[queued_plate.item_id],
                printer_id=planned.printer_id,
            )
            outcomes.append(outcome)
            queued.append(queued_plate)
            sent = await self._record_plate(accepted, planned, plate, outcome, sent, index, last)
        result: PrintRunResult = await self._shielded(
            workflow.start_activity(
                "print_finish",
                FinishInput(
                    input=input,
                    run_id=accepted.run.id,
                    planned=planned,
                    outcomes=outcomes,
                    queued=queued,
                    slice_warnings=self.slice_warnings,
                ),
                result_type=PrintRunResult,
                start_to_close_timeout=SHORT,
                # Every plate is queued: from here a settings read that fails for a while
                # delays the run and never fails it (review #1061 1).
                retry_policy=RECORD_RETRY,
            )
        )
        # Only the record is left, and it does not give up either (review #1061).
        finished: PrintRun = await self._shielded(
            workflow.start_activity(
                "print_succeed",
                SucceedInput(input=input, run_id=accepted.run.id, result=result),
                result_type=PrintRun,
                start_to_close_timeout=SHORT,
                retry_policy=RECORD_RETRY,
            )
        )
        await self._follow_run(input)
        return finished

    async def _print_virtual(
        self, input: PrintRunInput, accepted: Accepted, planned: PlannedRun
    ) -> PrintRun:
        """A run handed to a Bambuddy virtual printer (#9494, `VIRTUAL_PATCH`). Every
        plate is sliced first, so a slice that fails hands nothing over. Then each plate's
        copies are handed over in turn (``lan_hand_over``), with no wait between them:
        Bambuddy queues, archives or keeps each file as it arrives
        (`printers/virtual_dispatch.py`). A hand-over is never tried again, since a file
        the virtual printer took is in Bambuddy already. The run succeeds once every copy
        is handed over: the virtual printer reports nothing more, and a queued file may
        wait hours for its turn.

        A copy a queue virtual printer took is followed from there (#9500,
        `VIRTUAL_FOLLOW_PATCH`) by the run's ``PrintLanSequence``, left to run past this
        run: it waits for the target's own LAN report to name the copy, under the
        ``subtask_name`` Bambuddy starts it with (`virtual_dispatch.queued_subtask_name`),
        then records it as a LAN start, whose progress, spool use and settle are a
        ``lan_print`` start's. Nothing reads Bambuddy's queue. The run succeeds with the
        copies to follow in ``handed_waiting`` (#9834, `VIRTUAL_FOLLOW_WAITING_PATCH`), so
        its progress stays open until the last one has started and ended. A copy an
        archive or review virtual printer took is not followed: neither starts a print."""
        assert planned.virtual is not None  # `_print` takes this branch only then
        plates: list[_SlicedPlate] = []
        for plate in planned.plates:
            if plate.sliced_file_id is not None and workflow.patched(SLICED_PATCH):
                plates.append((plate, plate.sliced_file_id, None, None, None))
            else:
                started, sliced = await self._slice(planned, plate, input.subject)
                plates.append((plate, sliced, *_sliced_by(started)))
        await self._start_enqueue(accepted)
        outcomes: list[QueueOutcome] = []
        sent: list[PlateSend] = []
        last = len(plates) - 1
        for index, (plate, sliced, job_id, preset_key, native) in enumerate(plates):
            first: QueueOutcome | None = None
            for copy in range(1, planned.copies + 1):
                if outcomes:
                    self._stop_if_cancelled()
                handed = await self._hand_over(
                    input,
                    accepted,
                    planned,
                    plate,
                    sliced,
                    native,
                    copy=copy,
                    last=index == last and copy == planned.copies,
                )
                # The file the start's card draws (#8618). Workflow code only: it
                # schedules nothing, so a recorded history replays unchanged.
                handed = handed.model_copy(update={"sliced_library_file_id": sliced})
                outcome = QueueOutcome(
                    slice_job_id=job_id,
                    sliced_library_file_id=sliced,
                    preset_key=preset_key,
                    native_slice_id=native.slice_id if native is not None else None,
                    sliced_blob_key=native.sliced_blob_key if native is not None else None,
                    queue_item_ids=[],
                    printer_id=planned.printer_id,
                    handed_over=handed,
                )
                outcomes.append(outcome)
                first = first or outcome
            assert first is not None  # `copies` is at least 1
            # One record per plate, as Bambuddy's path records a plate of several copies.
            sent = await self._record_plate(accepted, planned, plate, first, sent, index, last)
        result: PrintRunResult = await self._shielded(
            workflow.start_activity(
                "print_finish",
                FinishInput(
                    input=input,
                    run_id=accepted.run.id,
                    planned=planned,
                    outcomes=outcomes,
                    queued=[],
                    slice_warnings=self.slice_warnings,
                ),
                result_type=PrintRunResult,
                start_to_close_timeout=SHORT,
                retry_policy=RECORD_RETRY,
            )
        )
        spools = {plate.plate_id: plate.spools for plate in planned.plates}
        waiting = [
            HandedWait(
                subtask_name=took.subtask_name,
                plate_id=took.plate_id,
                spools=spools.get(took.plate_id, {}),
                grams_by_slot=took.grams_by_slot,
                length_by_slot=took.length_by_slot,
                sliced_library_file_id=took.sliced_library_file_id,
                named_before=took.named_before,
                task_before=took.task_before,
            )
            for outcome in outcomes
            if (took := outcome.handed_over) is not None
            and took.subtask_name is not None
            and took.plate_id is not None
        ]
        if waiting and workflow.patched(VIRTUAL_FOLLOW_WAITING_PATCH):
            result = result.model_copy(
                update={"handed_waiting": [wait.plate_id for wait in waiting]}
            )
        finished: PrintRun = await self._shielded(
            workflow.start_activity(
                "print_succeed",
                SucceedInput(input=input, run_id=accepted.run.id, result=result),
                result_type=PrintRun,
                start_to_close_timeout=SHORT,
                retry_policy=RECORD_RETRY,
            )
        )
        # A cancel the run absorbed is followed too: it stops only the copies ScadBuddy
        # had still to hand over, and Bambuddy prints the ones it holds anyway.
        if not waiting or not workflow.patched(VIRTUAL_FOLLOW_PATCH):
            return finished
        self.row = finished
        return await self._start_sequence(
            accepted,
            finished,
            LanSequenceInput(
                input=input,
                accepted=accepted,
                planned=planned,
                starts=[],
                result=finished.result or result,
                handed=waiting,
            ),
        )

    async def _hand_over(
        self,
        input: PrintRunInput,
        accepted: Accepted,
        planned: PlannedRun,
        plate: PlatePlan,
        sliced: int,
        native: NativeSliced | None,
        *,
        copy: int,
        last: bool,
    ) -> HandedOver:
        """One plate copy handed to the virtual printer (``lan_hand_over``), shielded as
        a LAN start is: a cancel cannot take back a file in flight. Run once: a
        failure fails the run, and a first copy's refusal handed nothing over."""
        assert planned.virtual is not None
        source = (
            SlicedSource(blob_key=native.sliced_blob_key)
            if native is not None
            else SlicedSource(library_file_id=sliced)
        )
        stem = f"scadbuddy-{accepted.run.id[:8]}-p{plate.plate_id}"
        if copy > 1:
            stem = f"{stem}-c{copy}"
        options = planned.options
        hand: workflow.ActivityHandle[HandedOver] = workflow.start_activity(
            LAN_HAND_OVER_ACTIVITY,
            LanHandOverInput(
                printer=planned.virtual,
                target=planned.printer,
                run_id=accepted.run.id,
                sliced=source,
                remote_name=f"{stem}.3mf",
                plate_id=plate.plate_id,
                subtask_name=stem,
                plan=input.request.filament_plan,
                timelapse=bool(options.timelapse),
                layer_inspect=options.layer_inspect is not False,
                calibrations=lan_calibrations(options),
                rack_algorithm=planned.rack_algorithm,
                rack_position=planned.rack_position,
                spools=plate.spools,
                sides=_sides(planned, plate),
            ),
            result_type=HandedOver,
            start_to_close_timeout=LAN_HAND_OVER_TIMEOUT,
            heartbeat_timeout=HEARTBEAT,
            retry_policy=ONCE,
        )
        try:
            return await (self._shielded(hand) if last else self._shielded(hand, PLATES_PATCH))
        except ActivityError as error:
            cause = error.cause
            self.start_refused = (
                not self.handed_any
                and isinstance(cause, ApplicationError)
                and cause.type == LAN_REFUSED
            )
            raise
        finally:
            self.handed_any = True

    async def _start_enqueue(self, accepted: Accepted) -> None:
        """Before the first POST /queue/ (or LAN start): from here a failure may have
        queued. The flag follows the row's column, so a cancel's message agrees with it.
        A cancel it absorbed stops the run before that POST, so it is recorded as
        queueing nothing, and the column is cleared (review #1316 (8) 2)."""
        try:
            await self._shielded(
                workflow.start_activity(
                    "print_start_enqueue",
                    accepted.run.id,
                    start_to_close_timeout=SHORT,
                    retry_policy=RECORD_RETRY,
                ),
                PLATES_PATCH,
            )
        except (ActivityError, asyncio.CancelledError):
            # As #1061 did, which counted the run as queueing from here on. A cancel
            # reaches here only on its histories, whose `print_fail` it replays (review
            # #1316 (9) 2b).
            self.enqueue_attempted = True
            raise
        self.enqueue_unstarted = self.cancel_absorbed
        self._stop_if_cancelled()
        self.enqueue_attempted = True

    async def _print_lan(
        self, input: PrintRunInput, accepted: Accepted, planned: PlannedRun
    ) -> PrintRun:
        """A LAN run of several plates or copies (#4541), of one print planned with
        ``queue_when_busy`` (#6871), or of one print whose plan's ``force_colour_match``
        is on (#8683, `SPOOL_WAIT_PATCH`). The printer has no queue, and a
        second ``project_file`` replaces the print it runs, so the run is the queue, as
        Bambuddy's is on its path: every plate is sliced first (a slice that fails then
        starts nothing), then each plate's copies start in turn, plate by plate as
        Bambuddy expands a ``quantity``, each once ``lan_wait`` sees the printer finish
        the one before. As Bambuddy's queue does with its defaults
        (``require_plate_clear`` and ``require_previous_success`` off), the next starts
        whether the one before finished or failed.

        The run succeeds once the first is started, so the dialog and the follow see it
        print, and its result names each start still to come (``lan_waiting``). The rest
        are ``PrintLanSequence``'s, a child left to run past this run, which closes after
        its repeat window as any run does: a repeat of the request is answered as one of
        any run is, never kept waiting days for the last copy.

        With ``queue_when_busy`` the run first reads the printer (``lan_check``). When it
        is busy (#6871), the run succeeds with nothing started: its result names every
        print in ``lan_waiting`` and the wait in ``lan_queued``, and ``PrintLanSequence``
        waits for the printer and a cleared plate before the first start.

        When a slice warns that an object needs supports the print has off (#10167,
        `SUPPORT_CONFIRM_PATCH`), the run reads neither the printer nor its trays: it
        succeeds with nothing started (``lan_awaiting_supports``), and
        ``PrintLanSequence`` waits for someone to say it may print without them, then
        reads the printer and the trays before the first start."""
        plates: list[tuple[PlatePlan, int, int | None, str | None, NativeSliced | None]] = []
        for plate in planned.plates:
            if plate.sliced_file_id is not None and workflow.patched(SLICED_PATCH):
                plates.append((plate, plate.sliced_file_id, None, None, None))
            else:
                started, sliced = await self._slice(planned, plate, input.subject)
                plates.append((plate, sliced, *_sliced_by(started)))
        starts = [(entry, copy) for entry in plates for copy in range(1, planned.copies + 1)]
        # Every plate is sliced, so every warning of the slices is known (#10167): one
        # that says an object needs supports holds the whole run for a person. The
        # sequence reads the printer and the trays once that person has answered.
        confirm = bool(
            needs_supports([*planned.warnings, *self.slice_warnings])
        ) and workflow.patched(SUPPORT_CONFIRM_PATCH)
        queued: LanQueued | None = None
        if not confirm and planned.queue_when_busy and workflow.patched(BUSY_PATCH):
            # Read before the upload (#6871, ruling 2), and before the start counts as
            # queueing: a check that fails sent nothing.
            queued = await self._lan_check(
                planned, accepted.run.id, plate_clear=planned.plate_clear
            )
        spool_wait = _waits_for_spools(input, planned)
        mapped: FilamentPlan | None = None
        awaiting: list[AwaitedSpool] = []
        if queued is None and spool_wait and not confirm:
            # The chosen spools in this printer's trays (#8683): one no tray holds queues
            # the run, which waits for it. Read before the start counts as queueing.
            checked = await self._lan_spools(
                planned, starts[0][0][0], input.request.filament_plan, wait=False
            )
            mapped, awaiting = checked.plan, checked.awaiting
        await self._start_enqueue(accepted)
        if queued is not None or awaiting or confirm:
            return await self._queue_lan(
                input,
                accepted,
                planned,
                starts,
                queued,
                awaiting,
                spool_wait=spool_wait,
                confirm_supports=confirm,
            )
        (plate, sliced, job_id, preset_key, native), _ = starts[0]
        first_plate = plate.plate_id
        # As the last plate of a run's would: a cancel waits for the start, and the run
        # then succeeds with the rest stopped (review #1316 (2) 1).
        first = await self._start_lan(
            input, accepted, planned, plate, sliced, native, last=True, plan=mapped
        )
        first = first.model_copy(update={"plate_id": plate.plate_id})
        outcome = QueueOutcome(
            slice_job_id=job_id,
            sliced_library_file_id=sliced,
            preset_key=preset_key,
            native_slice_id=native.slice_id if native is not None else None,
            sliced_blob_key=native.sliced_blob_key if native is not None else None,
            queue_item_ids=[],
            printer_id=planned.printer_id,
            lan=first,
        )
        sent = await self._record_plate(accepted, planned, plate, outcome, [], 0, 0)
        result: PrintRunResult = await self._shielded(
            workflow.start_activity(
                "print_finish",
                FinishInput(
                    input=input,
                    run_id=accepted.run.id,
                    planned=planned,
                    outcomes=[outcome],
                    queued=[],
                    slice_warnings=self.slice_warnings,
                ),
                result_type=PrintRunResult,
                start_to_close_timeout=SHORT,
                retry_policy=RECORD_RETRY,
            )
        )
        result = result.model_copy(
            update={
                "lan_waiting": [entry[0].plate_id for entry, _ in starts[1:]],
                "lan_stopped": _LAN_CANCELLED if self.cancel_absorbed else None,
            }
        )
        row: PrintRun = await self._shielded(
            workflow.start_activity(
                "print_succeed",
                SucceedInput(input=input, run_id=accepted.run.id, result=result),
                result_type=PrintRun,
                start_to_close_timeout=SHORT,
                retry_policy=RECORD_RETRY,
            )
        )
        # The row a repeat of the request is answered with, from here on.
        self.row = row
        try:
            await self._follow_run(input)
        except asyncio.CancelledError:
            # The progress route starts the follow again once someone opens the output.
            self.cancel_absorbed = True
        if self.cancel_absorbed:
            # A cancel after `print_finish` (during `print_succeed` or the follow) stops
            # the rest too, so the waiting copies never read as queued for good.
            return await self._lan_stop(input, accepted, row, row.result or result)
        if len(starts) == 1:
            # One print, taken here through `BUSY_PATCH`, `SPOOL_WAIT_PATCH` or
            # `SUPPORT_CONFIRM_PATCH`: nothing is left to start.
            return row
        later = [
            LanStart(
                plate=plate,
                sliced=sliced,
                slice_job_id=job_id,
                preset_key=preset_key,
                native=native,
                copy_number=copy,
            )
            for (plate, sliced, job_id, preset_key, native), copy in starts[1:]
        ]
        return await self._start_sequence(
            accepted,
            row,
            LanSequenceInput(
                input=input,
                accepted=accepted,
                planned=planned,
                starts=later,
                result=row.result or result,
                recorded=[first_plate],
                sent=sent,
                spool_wait=spool_wait,
            ),
        )

    async def _queue_lan(
        self,
        input: PrintRunInput,
        accepted: Accepted,
        planned: PlannedRun,
        starts: list[tuple[_SlicedPlate, int]],
        queued: LanQueued | None,
        awaiting: list[AwaitedSpool],
        *,
        spool_wait: bool,
        confirm_supports: bool = False,
    ) -> PrintRun:
        """The printer was busy (#6871, ruling 1), no tray of it holds a spool the run
        chose (#8683, ``awaiting``), or the slicer warned that an object needs supports
        (#10167, ``confirm_supports``): nothing was uploaded or sent. The run succeeds
        queued, every print waiting (``lan_waiting``, with ``lan_queued`` or
        ``lan_awaiting_spools``), and its ``PrintLanSequence`` starts the first once the
        printer is free and someone says the plate is clear, and a tray holds each
        spool. It is followed from that start, the first thing to follow."""
        result: PrintRunResult = await self._shielded(
            workflow.start_activity(
                "print_finish",
                FinishInput(
                    input=input,
                    run_id=accepted.run.id,
                    planned=planned,
                    outcomes=[],
                    queued=[],
                    slice_warnings=self.slice_warnings,
                ),
                result_type=PrintRunResult,
                start_to_close_timeout=SHORT,
                retry_policy=RECORD_RETRY,
            )
        )
        result = result.model_copy(
            update={
                "lan_waiting": [entry[0].plate_id for entry, _ in starts],
                "lan_queued": queued,
                "lan_awaiting_spools": _stamped(awaiting, [], workflow.now()),
                "lan_awaiting_supports": confirm_supports,
                "lan_stopped": _LAN_CANCELLED if self.cancel_absorbed else None,
            }
        )
        row: PrintRun = await self._shielded(
            workflow.start_activity(
                "print_succeed",
                SucceedInput(input=input, run_id=accepted.run.id, result=result),
                result_type=PrintRun,
                start_to_close_timeout=SHORT,
                retry_policy=RECORD_RETRY,
            )
        )
        self.row = row
        if self.cancel_absorbed:
            return await self._lan_stop(input, accepted, row, row.result or result)
        later = [
            LanStart(
                plate=plate,
                sliced=sliced,
                slice_job_id=job_id,
                preset_key=preset_key,
                native=native,
                copy_number=copy,
            )
            for (plate, sliced, job_id, preset_key, native), copy in starts
        ]
        return await self._start_sequence(
            accepted,
            row,
            LanSequenceInput(
                input=input,
                accepted=accepted,
                planned=planned,
                starts=later,
                result=row.result or result,
                queued=queued,
                spool_wait=spool_wait,
                confirm_supports=confirm_supports,
            ),
        )

    async def _start_sequence(
        self, accepted: Accepted, row: PrintRun, sequence: LanSequenceInput
    ) -> PrintRun:
        """Start the run's ``PrintLanSequence`` with the prints still to start."""
        # Left to run past this run, which closes after its repeat window as any run
        # does: its next start may be days away (`LAN_WAIT_BOUND`). The start is waited
        # for through a cancel, which the child is then sent: it records the stop itself.
        start = asyncio.ensure_future(
            workflow.start_child_workflow(
                LAN_SEQUENCE_WORKFLOW,
                sequence,
                id=lan_sequence_id(accepted.run.id),
                parent_close_policy=workflow.ParentClosePolicy.ABANDON,
                cancellation_type=workflow.ChildWorkflowCancellationType.ABANDON,
            )
        )
        try:
            await asyncio.shield(start)
        except asyncio.CancelledError:
            self.cancel_absorbed = True
            await start
            await workflow.get_external_workflow_handle(lan_sequence_id(accepted.run.id)).cancel()
        return row

    async def _lan_stop(
        self, input: PrintRunInput, accepted: Accepted, row: PrintRun, result: PrintRunResult
    ) -> PrintRun:
        """``row``, the succeeded run, with its waiting copies stopped by a cancel."""
        if result.lan_stopped is not None or not result.lan_waiting:
            return row
        self.row = await self._lan_update(
            input, accepted, result.model_copy(update={"lan_stopped": _LAN_CANCELLED})
        )
        return self.row

    def _upsert(
        self,
        *,
        kind: str | None = None,
        subject: str | None = None,
        status: str | None = None,
        may_have_queued: bool | None = None,
    ) -> None:
        """§4.2's attributes: identifiers and states only, never content."""
        if not self.search_attributes:
            return
        pairs: list[SearchAttributeUpdate[Any]] = []
        if kind is not None:
            pairs.append(KIND.value_set(kind))
        if subject is not None:
            pairs.append(SUBJECT.value_set(subject))
        if status is not None:
            pairs.append(STATUS.value_set(status))
        if may_have_queued is not None:
            pairs.append(MAY_HAVE_QUEUED.value_set(may_have_queued))
        workflow.upsert_search_attributes(pairs)


@workflow.defn(name=LAN_SEQUENCE_WORKFLOW)
class LanSequenceWorkflow(_PlateStarts):
    """A LAN run's later plate copies (#4541), each started once ``lan_wait`` sees the
    printer finish the one before, then recorded on the run (``print_lan_update``). The
    run has succeeded, so nothing here fails it: a wait or a start that fails, or a
    cancel, stops the rest, and the run's result says why (``lan_stopped``).

    A run planned with ``plate_clear`` (#4939) then waits, as Bambuddy's queue does with
    ``require_plate_clear`` on, for `PLATE_CLEARED_SIGNAL` before each later copy: its
    result says so (``lan_awaiting_clear``) until it comes.

    A run queued on a busy printer (#6871, ``queued``) has started nothing: the sequence
    starts every print, the first included. Before the first it waits for the printer's
    print to end and for a cleared plate, whatever ``plate_clear`` says, then reads the
    printer again and waits again while it is busy.

    A run that honours its plan's ``force_colour_match`` (#8683, ``spool_wait``) reads
    the printer's trays before each start (``lan_spools``). While no tray holds a spool
    it chose, or a tray it chose no longer holds the planned colour, it waits
    (``lan_awaiting_spools``), then reads the printer again and waits out a print another
    run started meanwhile, as a busy printer's queue does. It starts with each slot
    mapped to the tray that holds its spool, so ``ams_mapping`` gets tray ids only. A run
    queued for its spools alone has started nothing either: its sequence starts every
    print, as a busy one's does.

    A run whose slicer warned that an object needs supports the print has off (#10167,
    ``confirm_supports``) has started nothing: before its first start it waits for
    `SUPPORTS_CONFIRMED_SIGNAL` (``lan_awaiting_supports``, a ``supports`` block), then
    reads the printer as a run planned with ``queue_when_busy`` does, whatever its plan
    says."""

    #: The run's row as the sequence last recorded it: what it ends with.
    row: PrintRun

    def __init__(self) -> None:
        super().__init__()
        #: The most prints a plate-cleared signal said had started (`plate_cleared`).
        self.cleared = 0
        #: How many plate-cleared signals came (#6871): a queued run's wait, before its
        #: first start, opens on one that came after it began.
        self.clears = 0
        #: What the loop was doing when it stopped, for the reason it records.
        self.step: LanStep = "wait"
        #: The plate is said clear since the printer's last print ended (#8683): set when
        #: a wait takes a plate-cleared signal, reset when this run starts a print or when
        #: a read shows the printer printing again. A read that judges the ended plate
        #: (`_lan_check` with ``plate_clear``) asks for a clear only while it is false.
        self.plate_is_clear = False
        #: Whether the run records its waits as blocks (#9889, `BLOCKS_PATCH`).
        self.blocks = False
        #: The run's id, which each block's id starts with.
        self.run_id = ""
        #: The result as the last block opened or ended left it (#9889): the
        #: plate-cleared signal reads its open block.
        self.held: PrintRunResult | None = None
        #: Someone said the run may print without supports (#10167,
        #: `SUPPORTS_CONFIRMED_SIGNAL`).
        self.supports_confirmed = False

    @workflow.signal(name=PLATE_CLEARED_SIGNAL)
    def plate_cleared(self, starts: int, block_id: str | None = None) -> None:
        """The plate is clear after the run's ``starts``-th print: a confirmation sent
        for an earlier wait than the current one starts nothing. One that names a block
        (#9889) counts only while that block is the run's open one and waits for a
        cleared plate."""
        if block_id is not None:
            held = self.held.open_block() if self.held is not None else None
            if held is None or held.block_id != block_id or held.reason != "plate_clear":
                return
        self.cleared = max(self.cleared, starts)
        self.clears += 1

    @workflow.signal(name=SUPPORTS_CONFIRMED_SIGNAL)
    def supports_ok(self, block_id: str | None = None) -> None:
        """The run may print without the supports its slicer warned of (#10167). One that
        names a block counts only while that block is the run's open one and waits for
        this answer."""
        if block_id is not None:
            held = self.held.open_block() if self.held is not None else None
            if held is None or held.block_id != block_id or held.reason != "supports":
                return
        self.supports_confirmed = True

    @workflow.query(name=PLATE_CLEARS_QUERY)
    def plate_clears(self) -> int:
        """How many plate-cleared signals the run counted (#9889): not the ones it
        ignored."""
        return self.clears

    def _open_block(
        self,
        result: PrintRunResult,
        reason: BlockReason,
        detail: str,
        waiting: int,
        spools: list[AwaitedSpool] | None = None,
    ) -> PrintRunResult:
        """``result`` with a new open block (#9889), ``<run id>:<n>`` for the run's
        ``n``-th. The caller records it (``_lan_update``)."""
        block = Block(
            block_id=f"{self.run_id}:{len(result.blocks) + 1}",
            reason=reason,
            detail=detail,
            waiting=waiting,
            spools=spools or [],
            since=workflow.now(),
        )
        self.held = result.model_copy(update={"blocks": [*result.blocks, block]})
        return self.held

    def _close_block(self, result: PrintRunResult, how: BlockEnd) -> PrintRunResult:
        """``result`` with its open block ended ``how`` (#9889), or as it is when none is
        open. The caller records it (``_lan_update``)."""
        held = result.open_block()
        if held is None:
            return result
        ended = held.model_copy(update={"ended_at": workflow.now(), "how": how})
        blocks = [ended if block is held else block for block in result.blocks]
        self.held = result.model_copy(update={"blocks": blocks})
        return self.held

    async def _wait_supports(
        self, input: PrintRunInput, accepted: Accepted, result: PrintRunResult
    ) -> PrintRunResult:
        """Until someone says the run may print without the supports its slicer warned of
        (#10167, `SUPPORTS_CONFIRMED_SIGNAL`), within `LAN_WAIT_BOUND`. The result it
        returns says no such wait, and is recorded, with its ``supports`` block ended. An
        answer that came before the wait began (`SUPPORT_EARLY_PATCH`) opens no block."""
        if self.supports_confirmed and workflow.patched(SUPPORT_EARLY_PATCH):
            result = result.model_copy(update={"lan_awaiting_supports": False})
            self.row = await self._lan_update(input, accepted, result)
            self._stop_if_cancelled()
            return result
        result = result.model_copy(update={"lan_awaiting_supports": True})
        if self.blocks:
            result = self._open_block(
                result,
                "supports",
                AWAITING_SUPPORTS.format(printer=_PRINTER),
                len(result.lan_waiting),
            )
        self.row = await self._lan_update(input, accepted, result)
        self._stop_if_cancelled()
        self.step = "supports"
        try:
            await workflow.wait_condition(lambda: self.supports_confirmed, timeout=LAN_WAIT_BOUND)
        except TimeoutError:
            raise _SupportsTimeoutError from None
        result = result.model_copy(update={"lan_awaiting_supports": False})
        if self.blocks:
            result = self._close_block(result, "answered")
        self.row = await self._lan_update(input, accepted, result)
        self._stop_if_cancelled()
        return result

    def _cleared_since(self, clears: int) -> bool:
        return self.clears > clears

    def _cleared_after(self, starts: int) -> bool:
        return self.cleared >= starts

    async def _wait_busy(
        self,
        input: PrintRunInput,
        accepted: Accepted,
        planned: PlannedRun,
        queued: LanQueued,
        result: PrintRunResult,
    ) -> PrintRunResult:
        """Until the printer is free and its plate said clear (#6871): a run queued on a
        busy printer, before its first start, or a run whose spool wait ended with the
        printer busy (#8683). The result it returns says neither wait, and ends the
        blocks it opened (#9889): ``printer_busy`` while the other print runs, then
        ``plate_clear``."""
        while True:
            if queued.job is not None:
                # Another print runs: its plate is not clear once it ends.
                self.plate_is_clear = False
                self.step = "wait"
                if self.blocks and result.open_block() is None:
                    result = self._open_block(
                        result,
                        "printer_busy",
                        QUEUED_BUSY.format(printer=_PRINTER),
                        len(result.lan_waiting),
                    )
                    self.row = await self._lan_update(input, accepted, result)
                    self._stop_if_cancelled()
                await workflow.execute_activity(
                    LAN_WAIT_ACTIVITY,
                    LanWaitInput(printer=planned.printer, started=queued.job),
                    result_type=LanStarted,
                    schedule_to_close_timeout=LAN_WAIT_BOUND,
                    heartbeat_timeout=HEARTBEAT,
                    retry_policy=LAN_WAIT_RETRY,
                )
                if self.blocks:
                    result = self._close_block(result, "printer")
            # Counted before the wait is recorded, so a confirmation sent as soon as the
            # run says it waits is never missed.
            clears = self.clears
            result = result.model_copy(update={"lan_awaiting_clear": True, "lan_queued": queued})
            if self.blocks:
                result = self._open_block(
                    result,
                    "plate_clear",
                    QUEUED_PLATE.format(printer=_PRINTER),
                    len(result.lan_waiting),
                )
            self.row = await self._lan_update(input, accepted, result)
            self._stop_if_cancelled()
            self.step = "clear"
            try:
                await workflow.wait_condition(
                    partial(self._cleared_since, clears), timeout=LAN_WAIT_BOUND
                )
            except TimeoutError:
                raise _ClearTimeoutError from None
            self.plate_is_clear = True
            if self.blocks:
                result = self._close_block(result, "answered")
            self.step = "start"
            # Read again before the upload: a print started meanwhile is waited out too.
            # The plate was just said clear.
            again = await self._lan_check(planned, accepted.run.id, plate_clear=False)
            if again is None:
                # Recorded with the run's next record; the route that sent the signal
                # ended the block already (`PrintRunStore.record_clear_said`).
                return result.model_copy(update={"lan_awaiting_clear": False, "lan_queued": None})
            queued = again
            result = result.model_copy(update={"lan_awaiting_clear": False, "lan_queued": queued})
            if self.blocks and queued.job is not None:
                # Recorded here, so the loop opens no second one.
                result = self._open_block(
                    result,
                    "printer_busy",
                    QUEUED_BUSY.format(printer=_PRINTER),
                    len(result.lan_waiting),
                )
            self.row = await self._lan_update(input, accepted, result)
            self._stop_if_cancelled()

    async def _wait_spools(
        self,
        input: PrintRunInput,
        accepted: Accepted,
        planned: PlannedRun,
        plate: PlatePlan,
        result: PrintRunResult,
    ) -> tuple[FilamentPlan, PrintRunResult]:
        """The request's plan mapped to the trays that hold its spools now (#8683,
        ``spool_wait``), once a tray of the printer holds each: until then the result
        names them (``lan_awaiting_spools``). A run that waited reads the printer again,
        as its first check did, and waits it out while it is busy: another run may have
        printed meanwhile, whatever ``lan_queue_when_busy`` says. It asks for a cleared
        plate there only while none was said since the printer's last print ended
        (``plate_is_clear``). The result it returns names no spool. Each wait is a block
        (#9889): ``trays`` while every awaited spool is ``unread``, else ``spools``, ended
        ``printer`` once the trays hold them."""
        waited = list(result.lan_awaiting_spools)
        while True:
            self.step = "spools"
            checked = await self._lan_spools(
                planned, plate, input.request.filament_plan, wait=False
            )
            if not checked.awaiting:
                # Recorded with the run's next record, after the slice and the start.
                return checked.plan, result.model_copy(update={"lan_awaiting_spools": []})
            waited = _stamped(checked.awaiting, waited, workflow.now())
            result = result.model_copy(update={"lan_awaiting_spools": waited})
            if self.blocks:
                result = self._spools_block(result, waited)
            self.row = await self._lan_update(input, accepted, result)
            self._stop_if_cancelled()
            loaded = await self._lan_spools(planned, plate, input.request.filament_plan, wait=True)
            if self.blocks:
                result = self._close_block(result, "printer")
            if loaded.printed:
                # The printer printed while the run waited: a plate said clear before
                # that print is not clear now.
                self.plate_is_clear = False
            self.step = "start"
            # The printer still reads FINISH from the print before until the next one
            # starts, so a plate said clear since it ended is not asked for again.
            busy = await self._lan_check(
                planned,
                accepted.run.id,
                plate_clear=planned.plate_clear and not self.plate_is_clear,
            )
            if busy is not None:
                result = await self._wait_busy(
                    input,
                    accepted,
                    planned,
                    busy,
                    result.model_copy(update={"lan_awaiting_spools": []}),
                )

    def _spools_block(self, result: PrintRunResult, waited: list[AwaitedSpool]) -> PrintRunResult:
        """``result`` with the spool wait's block open (#9889), worded as the run's
        progress words it (`printers/progress.py`)."""
        known = known_awaited(waited)
        if not known:
            return self._open_block(
                result,
                "trays",
                AWAITING_TRAY_READ.format(printer=_PRINTER),
                len(result.lan_waiting),
            )
        detail = AWAITING_SPOOLS.format(
            spools=", ".join(awaited_text(spool) for spool in known), printer=_PRINTER
        )
        return self._open_block(result, "spools", detail, len(result.lan_waiting), waited)

    async def _follow_handed(self, sequence: LanSequenceInput) -> PrintRun:
        """A run handed to a queue virtual printer (#9500): each copy recorded as a LAN
        start once the target's report names it (``lan_handed_start``, which books its
        spool use), and the follow poked, as a start this sequence makes is. Before the
        next copy, ``lan_wait`` waits out the one before and records how it ended, since
        the report names the next one by then. Bambuddy's queue picks the order, so the
        wait takes whichever copy starts first. The run has succeeded, so nothing here
        fails it: a wait that fails or runs past `LAN_WAIT_BOUND` (a copy deleted from
        Bambuddy's queue, say), or a cancel, ends the follow, and the copies it never saw
        start stay as handed over.

        A run that succeeded with its copies in ``handed_waiting`` (#9834,
        `VIRTUAL_FOLLOW_WAITING_PATCH` in ``PrintRun``) has each taken out as it starts,
        and the list emptied when the follow ends early, so the run's progress settles. A
        sequence from before it is sent none, and writes nothing more."""
        input, accepted, planned = sequence.input, sequence.accepted, sequence.planned
        result = sequence.result
        waiting = list(sequence.handed)
        self.row = accepted.run
        try:
            while waiting:
                self.step = "wait"
                started: LanStarted = await workflow.execute_activity(
                    LAN_HANDED_START_ACTIVITY,
                    LanHandedStartInput(
                        printer=planned.printer, run_id=accepted.run.id, waiting=waiting
                    ),
                    result_type=LanStarted,
                    schedule_to_close_timeout=LAN_WAIT_BOUND,
                    heartbeat_timeout=HEARTBEAT,
                    retry_policy=LAN_WAIT_RETRY,
                )
                waiting = [wait for wait in waiting if wait.subtask_name != started.subtask_name]
                result = result.model_copy(
                    update={
                        "lan": [*result.lan, started],
                        "handed_waiting": _without_one(result.handed_waiting, started.plate_id),
                    }
                )
                self.row = await self._lan_update(input, accepted, result)
                await self._follow_run(input)
                self._stop_if_cancelled()
                if not waiting:
                    break
                ended: LanStarted = await workflow.execute_activity(
                    LAN_WAIT_ACTIVITY,
                    LanWaitInput(printer=planned.printer, started=started),
                    result_type=LanStarted,
                    schedule_to_close_timeout=LAN_WAIT_BOUND,
                    heartbeat_timeout=HEARTBEAT,
                    retry_policy=LAN_WAIT_RETRY,
                )
                result = result.model_copy(update={"lan": [*result.lan[:-1], ended]})
                self.row = await self._lan_update(input, accepted, result)
                self._stop_if_cancelled()
        except (ActivityError, ApplicationError, asyncio.CancelledError) as error:
            workflow.logger.warning(
                "the follow of a run handed to a virtual printer ended",
                extra={"step": self.step, "error": type(error).__name__},
            )
        if result.handed_waiting:
            # The copies the follow never saw start are no longer shown as to come.
            try:
                self.row = await self._lan_update(
                    input, accepted, result.model_copy(update={"handed_waiting": []})
                )
            except (ActivityError, ApplicationError, asyncio.CancelledError) as error:
                workflow.logger.warning(
                    "the end of the follow of a run handed to a virtual printer was not recorded",
                    extra={"error": type(error).__name__},
                )
        return self.row

    @workflow.run
    async def run(self, sequence: LanSequenceInput) -> PrintRun:
        input, accepted, planned = sequence.input, sequence.accepted, sequence.planned
        if sequence.handed:
            # Only a run handed to a queue virtual printer sends one (#9500), behind
            # `VIRTUAL_FOLLOW_PATCH` in `PrintRun`; no recorded sequence has it.
            return await self._follow_handed(sequence)
        if workflow.patched(RUN_HOLD_PATCH):
            self.hold_for = accepted.run.id
        self.blocks = workflow.patched(BLOCKS_PATCH)
        self.run_id = accepted.run.id
        queued = sequence.queued
        if queued is not None and not workflow.patched(BUSY_PATCH):
            queued = None
        result = sequence.result
        self.held = result
        recorded = set(sequence.recorded)
        sent = sequence.sent
        self.row = accepted.run
        self.step = "wait"
        plate_id = 0
        copy: int | None = None
        try:
            for start in sequence.starts:
                # A cancel a start, a record or an update absorbed stops the next start.
                self._stop_if_cancelled()
                plate, native = start.plate, start.native
                plate_id = plate.plate_id
                copy = start.copy_number if planned.copies > 1 else None
                self.step = "wait"
                if sequence.confirm_supports and not result.lan:
                    # The slicer warned that an object needs supports (#10167): nothing
                    # is read or sent until someone says it may print without them. The
                    # printer is read then, whatever `queue_when_busy` says: the wait may
                    # have lasted days, and the printer may have started another print.
                    result = await self._wait_supports(input, accepted, result)
                    if workflow.patched(BUSY_PATCH):
                        queued = await self._lan_check(
                            planned, accepted.run.id, plate_clear=planned.plate_clear
                        )
                if queued is not None and not result.lan:
                    # The run's first start, queued on a busy printer (#6871): until the
                    # printer is free and its plate said clear.
                    result = await self._wait_busy(input, accepted, planned, queued, result)
                elif result.lan:
                    ended = await workflow.execute_activity(
                        LAN_WAIT_ACTIVITY,
                        LanWaitInput(printer=planned.printer, started=result.lan[-1]),
                        result_type=LanStarted,
                        schedule_to_close_timeout=LAN_WAIT_BOUND,
                        heartbeat_timeout=HEARTBEAT,
                        retry_policy=LAN_WAIT_RETRY,
                    )
                    result = result.model_copy(update={"lan": [*result.lan[:-1], ended]})
                    # With a clear asked for, the person who gives it picks the run.
                    gives_way = not planned.plate_clear and workflow.patched(GIVE_WAY_PATCH)
                    gave_way = False
                    if gives_way:
                        # Recorded first: the wait may last days, and this print has ended.
                        self.row = await self._lan_update(input, accepted, result)
                        self._stop_if_cancelled()
                        self.step = "give_way"
                        gave_way = await workflow.execute_activity(
                            LAN_GIVE_WAY_ACTIVITY,
                            LanGiveWayInput(printer=planned.printer, run_id=accepted.run.id),
                            result_type=bool,
                            schedule_to_close_timeout=GIVE_WAY_BOUND,
                            heartbeat_timeout=HEARTBEAT,
                            retry_policy=LAN_WAIT_RETRY,
                        )
                    # After it gave way to a run put before it (#11779) the plate is asked for
                    # whatever the setting says, as before a queued run's first start.
                    asks = planned.plate_clear or gave_way
                    gate = asks and workflow.patched(PLATE_CLEAR_PATCH)
                    if gate:
                        result = result.model_copy(update={"lan_awaiting_clear": True})
                        if self.blocks:
                            result = self._open_block(
                                result,
                                "plate_clear",
                                AWAITING_CLEAR.format(printer=_PRINTER),
                                len(result.lan_waiting),
                            )
                    if gate or not gives_way:
                        self.row = await self._lan_update(input, accepted, result)
                    self._stop_if_cancelled()
                    if gate:
                        self.step = "clear"
                        try:
                            await workflow.wait_condition(
                                partial(self._cleared_after, len(result.lan)),
                                timeout=LAN_WAIT_BOUND,
                            )
                        except TimeoutError:
                            raise _ClearTimeoutError from None
                        self.plate_is_clear = True
                        # The route that sent the signal records the clear and ends the
                        # block (`PrintRunStore.record_clear_said`); this result carries
                        # it into the run's next record, after the spool wait, the slice
                        # and the start, and that record keeps the block's first end.
                        result = result.model_copy(update={"lan_awaiting_clear": False})
                        if self.blocks:
                            result = self._close_block(result, "answered")
                # A run queued for its spools alone (#8683) has started nothing and waited
                # for no print: its first start waits for the spools below.
                mapped: FilamentPlan | None = None
                if sequence.spool_wait:
                    mapped, result = await self._wait_spools(
                        input, accepted, planned, plate, result
                    )
                self.step = "start"
                if native is not None and plate.plan is not None:
                    # Days may have passed: the slice's row, and its hold on the blob, is
                    # swept `PREVIEW_GRACE` after it finished, and the blob a day later
                    # unless the run holds it (`RUN_HOLD_PATCH`). Joining it again keeps
                    # the blob, or slices the plate again.
                    native = await self._slice_run(planned, plate, input.subject)
                taken = await self._start_lan(
                    input,
                    accepted,
                    planned,
                    plate,
                    start.sliced,
                    native,
                    last=True,
                    copy=start.copy_number,
                    plan=mapped,
                )
                taken = taken.model_copy(update={"plate_id": plate_id})
                # This print's plate is not clear once it ends.
                self.plate_is_clear = False
                # A queued run's first start (#6871, #8683) names the slice and its file,
                # as a run that started at once does (`finish_run`): only a queued run's
                # sequence starts with no print started.
                first: dict[str, Any] = (
                    {"slice_job_id": start.slice_job_id, "sliced_library_file_id": start.sliced}
                    if not result.lan
                    else {}
                )
                # On the run before anything else, so whatever fails next never reads a
                # copy the printer is printing as one it never started.
                result = result.model_copy(
                    update={
                        **first,
                        "lan": [*result.lan, taken],
                        "lan_waiting": result.lan_waiting[1:],
                        # The start's own, and what a plate sliced again here was
                        # warned of (#10165, `_slice_run`).
                        "warnings": [
                            *result.warnings,
                            *(
                                w
                                for w in [*taken.warnings, *self.slice_warnings]
                                if w not in result.warnings
                            ),
                        ],
                    }
                )
                self.row = await self._lan_update(input, accepted, result)
                # `FollowPrint` ends a day after nothing changed: a poke, or a new one,
                # follows this copy too.
                await self._follow_run(input)
                if plate_id not in recorded:
                    # A plate is recorded once, by its first copy, as Bambuddy's one
                    # queue item stands for all of a plate's copies.
                    recorded.add(plate_id)
                    self.step = "record"
                    outcome = QueueOutcome(
                        slice_job_id=start.slice_job_id,
                        sliced_library_file_id=start.sliced,
                        preset_key=start.preset_key,
                        native_slice_id=native.slice_id if native is not None else None,
                        sliced_blob_key=native.sliced_blob_key if native is not None else None,
                        queue_item_ids=[],
                        printer_id=planned.printer_id,
                        lan=taken,
                    )
                    sent = await self._record_plate(accepted, planned, plate, outcome, sent, 0, 0)
        except (
            ActivityError,
            ApplicationError,
            asyncio.CancelledError,
            _ClearTimeoutError,
            _SupportsTimeoutError,
        ) as error:
            cancelled = is_cancelled_exception(error)
            if cancelled:
                self.cancel_absorbed = True
            if not result.lan_waiting:
                # Every copy started: nothing is left to stop.
                workflow.logger.warning(
                    "a LAN run's last step failed after its last start",
                    extra={"step": self.step, "plate_id": plate_id},
                )
                return self.row
            stopped = (
                _LAN_CANCELLED
                if cancelled
                else _lan_failed(
                    error,
                    self.step,
                    plate_id,
                    result.lan_waiting[0],
                    refused=self.start_refused,
                    started=len(result.lan),
                    copy=copy,
                )
            )
            if self.blocks and self.held is not None:
                # A wait's own copy of the result holds its open block.
                how: BlockEnd = "other" if _bound_reached(error) else "stopped"
                result = self._close_block(
                    result.model_copy(update={"blocks": self.held.blocks}), how
                )
            self.row = await self._lan_update(
                input,
                accepted,
                result.model_copy(
                    update={
                        "lan_stopped": stopped,
                        "lan_awaiting_clear": False,
                        "lan_awaiting_spools": [],
                        "lan_awaiting_supports": False,
                    }
                ),
            )
        return self.row
