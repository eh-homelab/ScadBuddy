"""``SliceWorkflow``: one native slice of a laid-out copy (plan
2026-10-16-native-slicer-rust-worker Task 11, spec 2026-10-16 §5.2, §5.5), on the
``library`` queue (the API process: the content store, the Bambuddy client and the
native library; Ruling C1).

1. ``slice_prepare`` reads the copy, stores it and the presets, holds them and mints the
   transfer URLs, or finds a completed slice of the same bytes and presets to reuse.
2. Unless reused, ``slice_plate`` on the slicer queue, retried three times (Ruling C4).
   URLs the worker refuses (``TransferRefused``: they expired in a long queue wait) are
   prepared once more and sliced once more.
   A slicer worker must take it within ``slicer_wait``, or the slice fails saying none
   did.
3. ``slice_record`` holds the sliced blob and finishes the row, completed or failed (a
   failure drops the slice's holds). A cancel is recorded as cancelled, and the
   execution then ends cancelled.

No bytes and no preset document cross the history: ``SlicePrepared`` carries URLs and
the record carries keys. On the versioned ``library`` worker it runs as
``VersionedSliceWorkflow``, AUTO_UPGRADE, so a change to the commands ``run`` issues goes
behind ``workflow.patched`` (``tests/test_slice_replay.py``).
"""

from __future__ import annotations

import asyncio
from datetime import timedelta
from typing import TYPE_CHECKING, Any, NoReturn

from temporalio import workflow
from temporalio.common import RetryPolicy, VersioningBehavior
from temporalio.exceptions import (
    ActivityError,
    ApplicationError,
    TimeoutType,
    is_cancelled_exception,
)
from temporalio.exceptions import TimeoutError as TemporalTimeoutError

if TYPE_CHECKING:
    from scadbuddy.slicing.transfer import PendingPut

with workflow.unsafe.imports_passed_through():
    from scadbuddy.slicing.models import (
        SLICER_ERROR,
        TRANSFER_REFUSED,
        VALIDATION_EXIT,
        SlicePlateOutput,
    )
    from scadbuddy.workflows.slicing_models import (
        PREPARE_ACTIVITY,
        RECORD_ACTIVITY,
        SLICE_PLATE,
        SLICE_REFUSED,
        SLICE_WORKFLOW,
        SLICER_WAIT,
        SlicePrepared,
        SliceRecordInput,
        SliceWorkflowInput,
        SliceWorkflowResult,
    )

#: One ``slice_plate`` attempt's start-to-close.
SLICE_TIMEOUT = timedelta(minutes=30)
#: A failed or cancelled slice's record gets its put, so it deletes the staged output
#: (#10764).
DISCARD_PUT_PATCH = "slice-record-discard-put-10764"
#: A record also gets the puts of the prepares before the last (a ``TRANSFER_REFUSED``
#: prepares again), so it deletes their staged outputs too (#10777).
EARLIER_PUTS_PATCH = "slice-record-earlier-puts-10777"
#: A prepare that fails after a ``TRANSFER_REFUSED`` leaves the record no prepared put,
#: so the last prepare's put goes with the earlier ones (#10830).
FAILED_PREPARE_PUT_PATCH = "slice-record-failed-prepare-put-10830"
#: "Retries three times" (spec §5.5, Ruling C4): a worker shutdown and a heartbeat
#: timeout take attempts too, and a shutdown's retry starts about at once: Rust core
#: reports a cancel for its worker's shutdown as a retryable `WorkerShutdown` failure
#: (temporalio-sdk-core 0.10.2 `worker/activities.rs`), not as a cancel. Pinned by
#: `workers/rust/bins/scadbuddy-slicer/tests/worker.rs`'s `WorkerShutdown` assertion, so
#: a core bump that changes it fails there.
SLICE_RETRY = RetryPolicy(initial_interval=timedelta(seconds=1), maximum_attempts=4)
#: The prepare downloads a whole copy from Bambuddy: its upload timeout (180 s,
#: ``DEFAULT_UPLOAD_TIMEOUT``) and a margin.
PREPARE_TIMEOUT = timedelta(minutes=5)
SHORT = timedelta(seconds=60)
READ_RETRY = RetryPolicy(
    maximum_attempts=3, initial_interval=timedelta(seconds=1), backoff_coefficient=2.0
)
#: One realistic round of a `SliceWorkflow`, which a run's ``slice_run`` waits out (Task
#: 13 review M2, bounded by the Task 14/15 ruling): the prepare's three attempts, one wait
#: of up to `SLICER_WAIT` for a slicer worker (a schedule-to-start timeout is not
#: retried, so a slice no worker takes ends after one), and four ``slice_plate`` attempts.
#: A slice can run longer (a ``TRANSFER_REFUSED`` prepares again, each retry is scheduled
#: anew); a run past this fails, and printing again joins the slice still running.
SLICE_ROUND = (
    READ_RETRY.maximum_attempts * PREPARE_TIMEOUT
    + SLICER_WAIT
    + SLICE_RETRY.maximum_attempts * SLICE_TIMEOUT
)
#: As ``printing.py``'s: a Postgres blip must not lose an outcome.
RECORD_RETRY = RetryPolicy(
    maximum_attempts=0,
    initial_interval=timedelta(seconds=1),
    maximum_interval=timedelta(seconds=30),
    backoff_coefficient=2.0,
)


#: A cancelled slice's row (review M4).
CANCELLED = "The slice was cancelled."


def _cancelling(error: BaseException) -> bool:
    """A cancel of this workflow, asked of the server. An activity reporting itself
    cancelled with no such request (`sb-slicer` does on any cancel of its context) is
    a failure, so the row and the execution agree (re-review N4)."""
    return is_cancelled_exception(error) and workflow.cancellation_reason() is not None


def _type(cause: BaseException | None) -> str:
    if isinstance(cause, ApplicationError):
        return cause.type or "ApplicationError"
    return type(cause).__name__


def _refused_status(cause: ApplicationError) -> int:
    """The status a ``SLICE_REFUSED`` names (``slicing_activities._refused``): 422, the
    plan's, unless it says otherwise."""
    details: Any = cause.details[0] if cause.details else None
    found = details.get("status") if isinstance(details, dict) else None
    return found if isinstance(found, int) else 422


def is_refusal(cause: BaseException | None) -> bool:
    """A refusal of the plan, not a fault: ``slice_prepare``'s own, or Bambu Studio's
    validation exit. A run reports it as the plan's 422 (Task 13)."""
    if not isinstance(cause, ApplicationError):
        return False
    if cause.type == SLICE_REFUSED:
        return _refused_status(cause) == 422
    if cause.type != SLICER_ERROR or not cause.details:
        return False
    details: Any = cause.details[0]
    return isinstance(details, dict) and details.get("exit_code") == VALIDATION_EXIT


def failure_status(cause: BaseException | None) -> int:
    """The status a run reports a failed slice with (Task 13 review M3): 422 for a
    refusal of the plan, 409 for a slice to start again (its row swept, the copy or a
    preset changed under it), 503 for what the server lacks (profiles, a content store),
    502 for any other failure."""
    if isinstance(cause, ApplicationError) and cause.type == SLICE_REFUSED:
        return _refused_status(cause)
    return 422 if is_refusal(cause) else 502


def prepare_failure(cause: BaseException | None) -> str:
    """A refusal of ``slice_prepare``'s own says why; anything else names its type only."""
    if isinstance(cause, ApplicationError) and cause.type == SLICE_REFUSED:
        return cause.message
    return f"Preparing the slice failed ({_type(cause)})."


def slice_failure(cause: BaseException | None, queue: str) -> str:
    """Ruling C4: a ``SlicerError``'s ``stderr_tail``, or when that is empty its
    ``errors`` (the CLI's own ``[error]`` log lines, which is where it says a plate is
    empty, #4638), the only details decoded (the worker's README, "Slicer worker"); with
    neither, the exit code. Any other type is named, never its message. No worker taking
    the activity in `SliceWorkflowInput.slicer_wait` says so (review M2)."""
    if isinstance(cause, ApplicationError) and cause.type == SLICER_ERROR:
        details: Any = cause.details[0] if cause.details else {}
        if not isinstance(details, dict):
            details = {}
        exit_code = details.get("exit_code")
        refused = exit_code == VALIDATION_EXIT
        prefix = "The slicer refused the plate" if refused else "The slicer failed"
        reason = next(
            (
                text.strip()
                for text in (details.get("stderr_tail"), details.get("errors"))
                if isinstance(text, str) and text.strip()
            ),
            None,
        )
        if reason is not None:
            return f"{prefix}: {reason}"
        return f"{prefix} (exit code {exit_code})." if exit_code is not None else f"{prefix}."
    if isinstance(cause, TemporalTimeoutError) and cause.type == TimeoutType.SCHEDULE_TO_START:
        return (
            "No slicer worker took the slice: is scadbuddy-slicer running, serving the"
            f" {queue} queue?"
        )
    return f"The slicer worker failed ({_type(cause)})."


@workflow.defn(name=SLICE_WORKFLOW)
class SliceWorkflow:
    def __init__(self) -> None:
        #: Whether the failure to record is a refusal (`is_refusal`).
        self.refused = False
        #: The status a run reports the failure with (`failure_status`).
        self.failure_status: int | None = None
        #: The last prepare's put, which a cancel's record deletes.
        self.put: PendingPut | None = None
        #: The puts of the prepares before the last, which every record deletes.
        self.earlier_puts: list[PendingPut] = []

    @workflow.run
    async def run(self, input: SliceWorkflowInput) -> SliceWorkflowResult:
        try:
            prepared, output, failure = await self._slice(input)
        except (ActivityError, asyncio.CancelledError) as error:
            if not _cancelling(error):
                raise
            return await self._cancelled(input, error)
        reused = prepared.reused_blob_key if prepared is not None and failure is None else None
        record = SliceRecordInput(
            slice_id=input.slice_id,
            put=(
                prepared.put
                if prepared is not None
                and (output is not None or workflow.patched(DISCARD_PUT_PATCH))
                else None
            ),
            output=output if failure is None else None,
            reused_blob_key=reused,
            failure=failure,
            reused_warnings=prepared.reused_warnings if reused is not None and prepared else [],
            refused=failure is not None and self.refused,
            failure_status=self.failure_status if failure is not None else None,
            earlier_puts=self._earlier_puts() + self._unprepared_put(prepared),
        )
        # Shielded: a cancel that lands while the record runs lets it finish, then
        # records the slice cancelled (re-review N3), rather than leaving it running.
        recording = workflow.start_activity(
            RECORD_ACTIVITY,
            record,
            start_to_close_timeout=SHORT,
            retry_policy=RECORD_RETRY,
            result_type=SliceWorkflowResult,
        )
        try:
            result: SliceWorkflowResult = await asyncio.shield(recording)
        except asyncio.CancelledError as error:
            if not _cancelling(error):
                raise
            await recording
            return await self._cancelled(input, error)
        return result

    async def _cancelled(self, input: SliceWorkflowInput, error: BaseException) -> NoReturn:
        """Record the slice cancelled (review M4), then end the execution cancelled."""
        await workflow.execute_activity(
            RECORD_ACTIVITY,
            SliceRecordInput(
                slice_id=input.slice_id,
                put=self.put if workflow.patched(DISCARD_PUT_PATCH) else None,
                output=None,
                reused_blob_key=None,
                failure=CANCELLED,
                cancelled=True,
                earlier_puts=self._earlier_puts(),
            ),
            start_to_close_timeout=SHORT,
            retry_policy=RECORD_RETRY,
            result_type=SliceWorkflowResult,
        )
        raise error

    async def _slice(
        self, input: SliceWorkflowInput
    ) -> tuple[SlicePrepared | None, SlicePlateOutput | None, str | None]:
        """The prepare and the slice: what to record. A cancel propagates."""
        prepared, failure = await self._prepare(input)
        again = True
        while prepared is not None and prepared.reused_blob_key is None:
            assert prepared.plate_input is not None
            try:
                output: SlicePlateOutput = await workflow.execute_activity(
                    SLICE_PLATE,
                    prepared.plate_input,
                    task_queue=input.slicer_queue,
                    schedule_to_start_timeout=input.slicer_wait,
                    start_to_close_timeout=SLICE_TIMEOUT,
                    heartbeat_timeout=input.slice_heartbeat,
                    retry_policy=SLICE_RETRY,
                    result_type=SlicePlateOutput,
                )
                return prepared, output, None
            except ActivityError as error:
                if _cancelling(error):
                    raise
                cause = error.cause
                if again and isinstance(cause, ApplicationError) and cause.type == TRANSFER_REFUSED:
                    again = False
                    prepared, failure = await self._prepare(input)
                    continue
                self.refused = is_refusal(cause)
                self.failure_status = failure_status(cause)
                return prepared, None, slice_failure(cause, input.slicer_queue)
        return prepared, None, failure

    async def _prepare(self, input: SliceWorkflowInput) -> tuple[SlicePrepared | None, str | None]:
        try:
            prepared: SlicePrepared = await workflow.execute_activity(
                PREPARE_ACTIVITY,
                input,
                start_to_close_timeout=PREPARE_TIMEOUT,
                retry_policy=READ_RETRY,
                result_type=SlicePrepared,
            )
        except ActivityError as error:
            if _cancelling(error):
                raise
            self.refused = is_refusal(error.cause)
            self.failure_status = failure_status(error.cause)
            return None, prepare_failure(error.cause)
        if self.put is not None:
            self.earlier_puts.append(self.put)
        self.put = prepared.put
        return prepared, None

    def _unprepared_put(self, prepared: SlicePrepared | None) -> list[PendingPut]:
        """The last prepare's put when a later prepare failed, so the record has none."""
        if prepared is not None or self.put is None:
            return []
        if not workflow.patched(FAILED_PREPARE_PUT_PATCH):
            return []
        return [self.put]

    def _earlier_puts(self) -> list[PendingPut]:
        if not self.earlier_puts or not workflow.patched(EARLIER_PUTS_PATCH):
            return []
        return list(self.earlier_puts)


@workflow.defn(name=SLICE_WORKFLOW, versioning_behavior=VersioningBehavior.AUTO_UPGRADE)
class VersionedSliceWorkflow(SliceWorkflow):
    """``SliceWorkflow`` on the versioned ``library`` worker (#4090). AUTO_UPGRADE: a
    slice may wait in the slicer queue and run four attempts of `SLICE_TIMEOUT`, longer
    than a rollout; Pinned, the old build's last replica would strand its record. Its own
    class because an unversioned worker cannot complete a workflow that declares a
    behavior (the tests' workers). Changes still go behind ``workflow.patched``, in
    ``SliceWorkflow``."""

    @workflow.run
    async def run(self, input: SliceWorkflowInput) -> SliceWorkflowResult:
        return await super().run(input)
