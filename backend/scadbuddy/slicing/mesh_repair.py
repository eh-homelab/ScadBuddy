"""The API's side of the mesh repair on the render worker (#10190): `MeshRepairs`.

A file's repair is kept in the blob store, by the file's sha256 and the repair's version
(:func:`repaired_key`), so every API replica and the print worker read one repair of a
file. Nothing holds the record: the content sweep removes it once nothing touched it for
its grace, and the next caller repairs the file again.

- The file to repair is the `slice` blob of its bytes (``ContentStore.put``; the
  print worker's comes through a transfer URL, `MeshRepairs.upload` then `commit`, so
  the API never holds it whole).
- The repair is the Standalone Activity `workflows/mesh_repair.py`
  `MESH_REPAIR_ACTIVITY`, one run per file and version. It reads the file through a
  transfer URL (`slicing/transfer.py` `Transfers.mint_get`) and keeps the repaired file
  itself, as the `repaired` blob of its bytes (`workflows/mesh_repair.py`
  `RepairedFiles`, `REPAIRED_KIND`): the API mints no URL for it, since the render
  worker's pod reaches no route under ``SCADBUDDY_API_INTERNAL_URL`` (#10217). The API
  takes the worker's word for nothing but the report (`MeshRepairs._keep`).
- The record is one more index key of the repaired file's blob (``ContentStore.link``;
  of the file's own blob when the repair changed nothing), with the report in its meta.

Every step can be made again: a put of the same bytes is the same object, a start joins
the run of the same id, and a link of the same blob is the same row."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from fastapi import status
from pydantic import BaseModel
from temporalio.client import ActivityExecutionStatus, ActivityFailureError, Client
from temporalio.common import ActivityIDConflictPolicy, ActivityIDReusePolicy
from temporalio.exceptions import ActivityAlreadyStartedError, ApplicationError
from temporalio.service import RPCError, RPCStatusCode

from scadbuddy.core.problems import ApiError
from scadbuddy.render.repair import (
    REPAIR_VERSION,
    RepairReport,
    RepairUnavailableError,
    note_started,
    repair_key,
)
from scadbuddy.slicing.models import TransferUrl
from scadbuddy.slicing.transfer import (
    READ_TTL,
    PendingPut,
    TransferRecordError,
    Transfers,
)
from scadbuddy.store.content import ContentStore
from scadbuddy.store.content_models import BlobRef, content_index_key
from scadbuddy.workflows.mesh_repair import (
    CHILD_STOPPED,
    HEARTBEAT_TIMEOUT,
    KEEP_REFUSED,
    MESH_REPAIR_ACTIVITY,
    REPAIRED_KIND,
    RETRY,
    SCHEDULE_TO_CLOSE,
    SCOPE,
    START_TO_CLOSE,
    MeshRepairInput,
    MeshRepairOutput,
    mesh_repair_id,
    mesh_repair_queue,
)
from scadbuddy.workflows.mesh_repair import KIND as KIND

logger = logging.getLogger(__name__)

#: The record's meta key that holds the report.
REPORT_META = "mesh_repair"
#: How often :meth:`MeshRepairs.repaired` starts the repair again after a run whose
#: file was gone before it was recorded.
RECORD_TRIES = 3
#: A run in one of these states is joined: its work is not done again.
_JOINED = frozenset(
    {
        ActivityExecutionStatus.RUNNING,
        ActivityExecutionStatus.PAUSED,
    }
)
#: How long a run that ended on a failure the next run would repeat (`_SAME_AGAIN`)
#: answers for its file: a caller that asks within this time is told of the failure and
#: starts nothing, so a poll or a retry cannot run a repair that just failed again and
#: again. After it, the next caller starts one run.
FAILED_HOLD = timedelta(minutes=10)
#: The failures the next run would repeat, held for `FAILED_HOLD`: a stopped child, and a
#: repaired file larger than the store takes (`workflows/mesh_repair.py` `KEEP_REFUSED`).
_SAME_AGAIN = frozenset({CHILD_STOPPED, KEEP_REFUSED})
#: The same for a run that ended without a result for another reason (every attempt
#: failed on a transfer or a lost worker, it timed out, it was cancelled): long enough
#: for a client's retries of one read to start nothing, short enough that the send's
#: next try runs the repair again.
TRANSIENT_HOLD = timedelta(minutes=1)
#: The ``reason`` of the 503 of a repair that could not be run.
MESH_REPAIR_FAILED = "mesh_repair_failed"


class MeshRepairFailedError(ApiError, RepairUnavailableError):
    """The repair could not be run to an answer: the activity failed every attempt, or
    Temporal did not answer. The file was not repaired; the caller tries again or fails,
    and never uses the file as found in its place. A 503 to a client."""

    def __init__(self, detail: str) -> None:
        super().__init__(status.HTTP_503_SERVICE_UNAVAILABLE, detail, reason=MESH_REPAIR_FAILED)


class _RunFailedError(Exception):
    """The file's run ended without a result."""


class MeshRepairStatus(BaseModel):
    #: ``missing``: the API does not hold the file, so the caller sends it. ``running``:
    #: the repair has not ended. ``done``: the report, and the repaired file to read.
    #: ``failed``: the file's run ended without a result less than `FAILED_HOLD` ago (a
    #: failure in `_SAME_AGAIN`) or `TRANSIENT_HOLD` ago (any other end),
    #: and ``detail`` says why; nothing was started, and the caller fails or asks later.
    state: Literal["missing", "running", "done", "failed"]
    report: RepairReport | None = None
    detail: str | None = None


#: How far the database's clock, which stamps a blob's row, may be behind Temporal's,
#: which stamps a run's schedule time, before a file the run kept reads as older than
#: the run (`MeshRepairs._keep`).
CLOCK_SLACK = timedelta(minutes=1)


def repaired_key(sha256: str) -> str:
    """The index key of the record of the repair of the file with ``sha256``."""
    return f"mesh-repair-{sha256}-v{REPAIR_VERSION}"


class MeshRepairs:
    def __init__(
        self,
        content: ContentStore,
        transfers: Callable[[], Transfers],
        temporal: Callable[[], Client],
        render_queue: str,
    ) -> None:
        self._content = content
        self._transfers = transfers
        self._temporal = temporal
        self._queue = mesh_repair_queue(render_queue)

    async def _record(self, sha256: str) -> tuple[BlobRef, RepairReport] | None:
        stat = await self._content.stat(repaired_key(sha256))
        if stat is None or REPORT_META not in stat.meta:
            return None
        # Wanted now: the sweep leaves it for another grace.
        await self._content.touch(stat.key)
        return stat.ref, RepairReport.model_validate(stat.meta[REPORT_META])

    async def _kept(self, sha256: str, output: MeshRepairOutput, scheduled: datetime) -> BlobRef:
        """The blob to record as the repair of the file with ``sha256``, from the output
        of the run scheduled at ``scheduled``. The worker runs beside template Python, so
        its output is checked, not trusted (#10217):

        - A file left as found is the file's own blob, whose key the API makes from
          ``sha256``; the output names none.
        - A changed file is named whole (a SHA-256 and a size, with a report that says
          it changed), and is a :data:`REPAIRED_KIND` blob of that SHA-256 and size.
          Only a mesh repair's worker writes that kind. On the render worker, core's
          commit of the worker's upload reads the bytes and finds their SHA-256
          (`tools/go/core/internal/blobstore` `CommitUpload`). In the API's own process
          the activity hashes the file itself (`workflows/mesh_repair.py` `_digest`)
          before `ContentStore.put`, and that process runs no template code. So the
          worker cannot name a blob it did not hold.
        - The blob's row was written or written again after the run was scheduled: a
          blob only an earlier run kept is not this run's.

        `TransferRecordError` otherwise, or when the blob is stored no more."""
        changed = RepairReport.model_validate(output.report).changed
        if output.sha256 is None and output.size is None and not changed:
            source = await self._content.stat(content_index_key(KIND, sha256))
            if source is None:
                raise TransferRecordError(f"the file {sha256} is no longer stored")
            return source.ref
        if output.sha256 is None or output.size is None or not changed:
            raise TransferRecordError(
                "the mesh repair's output does not name one repaired file: a changed file"
                " has a sha256 and a size, a file left as found has neither"
            )
        key = content_index_key(REPAIRED_KIND, output.sha256)
        kept = await self._content.stat(key)
        if kept is None:
            raise TransferRecordError(f"the repaired file {key} is not stored")
        ref = kept.ref
        if (ref.kind, ref.sha256, ref.size) != (REPAIRED_KIND, output.sha256, output.size):
            raise TransferRecordError(
                f"the repaired file {key} is {ref.size} bytes of kind {ref.kind},"
                f" not {output.size} bytes"
            )
        if kept.touched_at < scheduled - CLOCK_SLACK:
            raise TransferRecordError(f"the repaired file {key} was not kept by this run")
        return ref

    async def _keep(self, sha256: str, output: MeshRepairOutput, scheduled: datetime) -> None:
        """Record ``output``, of the run scheduled at ``scheduled``, as the repair of the
        file with ``sha256``. `TransferRecordError` when the output names no file this
        run kept (:meth:`_kept`)."""
        report = RepairReport.model_validate(output.report)
        ref = await self._kept(sha256, output, scheduled)
        await self._content.link(
            repaired_key(sha256),
            ref,
            scope=SCOPE,
            meta={REPORT_META: report.model_dump(mode="json")},
        )

    async def _run(self, sha256: str, *, fresh: bool) -> tuple[Any, bool]:
        """The handle of the file's run, and whether that run has ended. The file is
        stored. A run that still runs is joined. One that ended well with no record of
        it yet (no caller waited at its end) is read, so its work is not done twice;
        ``fresh`` starts a run in its place, because that run's file was gone before
        its record. One that ended without a result is read too, for its failure, and
        nothing is started, while its hold lasts (:meth:`_held`)."""
        started = mesh_repair_id(sha256, REPAIR_VERSION)
        client = self._temporal()
        last = client.get_activity_handle(started, result_type=MeshRepairOutput)
        try:
            described = await last.describe()
        except RPCError as error:
            if error.status is not RPCStatusCode.NOT_FOUND:
                raise
        else:
            if described.status in _JOINED:
                # The run's own start, the same on every replica that joins it.
                note_started(sha256, described.schedule_time)
                return last, False
            if described.status is ActivityExecutionStatus.COMPLETED:
                if not fresh:
                    return last, True
            elif await self._held(last, described.close_time):
                return last, True
        try:
            started_run = await client.start_activity(
                MESH_REPAIR_ACTIVITY,
                MeshRepairInput(
                    source=await self._transfers().mint_get(content_index_key(KIND, sha256))
                ),
                id=started,
                task_queue=self._queue,
                result_type=MeshRepairOutput,
                schedule_to_close_timeout=SCHEDULE_TO_CLOSE,
                start_to_close_timeout=START_TO_CLOSE,
                heartbeat_timeout=HEARTBEAT_TIMEOUT,
                retry_policy=RETRY,
                id_conflict_policy=ActivityIDConflictPolicy.USE_EXISTING,
                # A run that ended, with no record of it left, is made again.
                id_reuse_policy=ActivityIDReusePolicy.ALLOW_DUPLICATE,
                summary=f"repair the mesh of {sha256[:12]}",
            )
        except ActivityAlreadyStartedError:
            # Another caller started it between the read and this start: the next
            # status read joins it and reads its start.
            started_run = client.get_activity_handle(started, result_type=MeshRepairOutput)
        else:
            # The start may have joined a run another replica started first
            # (`USE_EXISTING`), so the run says when it began, not this clock.
            try:
                began: datetime = (await started_run.describe()).schedule_time
            except (RPCError, OSError):
                # The run stands; the next status read notes its own start.
                began = datetime.now(UTC)
            note_started(sha256, began)
        return started_run, False

    async def _held(self, last: Any, closed: datetime | None) -> bool:
        """Whether the run of ``last``, which ended without a result at ``closed``,
        still answers for its file: :data:`FAILED_HOLD` after a failure the next run
        would repeat (:data:`_SAME_AGAIN`: a stopped child, a repaired file the store
        refuses for its size), :data:`TRANSIENT_HOLD` after any other end."""
        if closed is None:
            return False
        age = datetime.now(UTC) - closed
        if age < TRANSIENT_HOLD:
            return True
        if age >= FAILED_HOLD:
            return False
        try:
            await last.result()
        except ActivityFailureError as failed:
            cause = failed.__cause__
            return isinstance(cause, ApplicationError) and cause.type in _SAME_AGAIN
        return False

    async def _ended(self, sha256: str, wait: float | None, *, fresh: bool) -> bool:
        """Start or join the file's run (:meth:`_run`), wait up to ``wait`` seconds for
        it (``None``: to its end) and record it. False when it still runs. The result
        of a run that has ended is read whatever ``wait`` is, so a poll that does not
        wait still sees the end."""
        try:
            handle, ended = await self._run(sha256, fresh=fresh)
            output: MeshRepairOutput = await asyncio.wait_for(
                handle.result(), None if ended else wait
            )
            scheduled: datetime = (await handle.describe()).schedule_time
        except TimeoutError:
            return False
        except ActivityFailureError as failed:
            raise _RunFailedError(f"the mesh repair failed: {failed.__cause__ or failed}") from None
        except (RPCError, OSError) as error:
            raise MeshRepairFailedError(
                f"the mesh repair could not be started or read: {type(error).__name__}"
            ) from None
        await self._keep(sha256, output, scheduled)
        return True

    async def status(self, sha256: str, *, wait: float = 0.0) -> MeshRepairStatus:
        """Where the repair of the file with ``sha256`` is, starting it when the API
        holds the file and no record. Waits up to ``wait`` seconds for a run to end. A
        run that ended without a result is the state ``failed`` and not an error, so a
        client that retries errors does not start it again while its hold lasts
        (:meth:`_held`)."""
        fresh = False
        for _ in range(RECORD_TRIES):
            kept = await self._record(sha256)
            if kept is not None:
                return MeshRepairStatus(state="done", report=kept[1])
            if await self._content.stat(content_index_key(KIND, sha256)) is None:
                return MeshRepairStatus(state="missing")
            try:
                if not await self._ended(sha256, wait, fresh=fresh):
                    return MeshRepairStatus(state="running")
            except _RunFailedError as failed:
                return MeshRepairStatus(state="failed", detail=str(failed))
            except TransferRecordError as gone:
                # The run's file was swept before this record: run it again.
                logger.warning("a mesh repair's file was gone before its record: %s", gone)
                fresh = True
        raise MeshRepairFailedError("the mesh repair's file could not be recorded")

    async def hold(self, payload: bytes) -> str:
        """Store ``payload`` as the file to repair; its sha256. Stored again, it is the
        same object, wanted now."""
        ref = await self._content.put(KIND, payload, name="mesh-repair.3mf", scope=SCOPE)
        return ref.sha256

    def upload(self) -> PendingPut:
        """Where a caller with no store of its own writes a file to repair
        (`Transfers.mint_put`: the internal blob route, which streams it to the store).
        :meth:`commit` then names the file."""
        return self._transfers().mint_put()

    async def commit(self, sha256: str, pending_key: str, size: int) -> None:
        """Check that the body written to ``pending_key`` (:meth:`upload`) is ``size``
        bytes of ``sha256`` and is stored as the file to repair. `TransferRecordError`
        when nothing was written there, or other bytes, or it is stored no more."""
        key = await self._transfers().finish_pending(pending_key, sha256=sha256, size=size)
        if key != content_index_key(KIND, sha256):
            raise TransferRecordError(f"{pending_key} is not a file to repair")

    async def read_url(self, sha256: str) -> TransferUrl | None:
        """A URL that reads the repaired file recorded for the file with ``sha256``, for
        the print worker: the internal blob route's, as its other reads
        (`Transfers.internal_get`, `READ_TTL`). ``None`` with no record."""
        if await self._record(sha256) is None:
            return None
        return self._transfers().internal_get(repaired_key(sha256), READ_TTL)

    async def read(self, sha256: str) -> tuple[bytes, RepairReport] | None:
        """The repaired file and report recorded for the file with ``sha256``."""
        kept = await self._record(sha256)
        if kept is None:
            return None
        return await self._content.read(kept[0]), kept[1]

    async def repaired(self, payload: bytes) -> tuple[bytes, RepairReport]:
        """`render/repair.py` `Repairer`: the repair of ``payload``, from its record or
        run to its end on the render worker."""
        sha256 = await asyncio.to_thread(repair_key, payload)
        for _ in range(RECORD_TRIES):
            kept = await self.read(sha256)
            if kept is not None:
                return kept
            await self.hold(payload)
            ended = await self.status(sha256, wait=SCHEDULE_TO_CLOSE.total_seconds())
            if ended.state == "failed":
                raise MeshRepairFailedError(ended.detail or "the mesh repair failed")
        raise MeshRepairFailedError("the repaired file could not be read")
