"""The API's side of a mesh analysis that no request waits out (#10194):
`MeshAnalyses`, this process's `render/analyser.py` `Analyser`.

The analysis is the Standalone Activity `workflows/mesh_check.py`
`MESH_CHECK_ACTIVITY` on the render worker, the one a saved output's background check
runs (#10216, `render_checks/checks.py`). Its id is the file's sha256 and the
analysis's version (`mesh_check_id`), so a print dialog that opens while that check
still runs joins its run, and so does every replica. The run is the record: a caller
that finds it running joins it, and one that finds it ended reads its result, for as
long as Temporal keeps the run. An output's analysis is also kept in its
`output_derived` row by the caller (`library/outputs.py` `OutputStore.geometry_soon`),
which outlives the run.

Every step can be made again: a put of the same bytes is the same object, and a start
joins the run of the same id."""

from __future__ import annotations

import asyncio
import hashlib
import logging
from collections.abc import Awaitable, Callable, Sequence
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from temporalio.client import ActivityExecutionStatus, ActivityFailureError, Client
from temporalio.common import ActivityIDConflictPolicy, ActivityIDReusePolicy
from temporalio.exceptions import ActivityAlreadyStartedError
from temporalio.service import RPCError, RPCStatusCode

from scadbuddy.render.analyser import MeshAnalysisError, MeshAnalysisTooLargeError
from scadbuddy.render.geometry import ANALYSIS_VERSION, GeometryAnalysis, NoSuchPlateError
from scadbuddy.slicing.transfer import Transfers
from scadbuddy.store.content import ContentStore
from scadbuddy.store.content_models import BlobScope, content_index_key
from scadbuddy.workflows.mesh_check import (
    HEARTBEAT_TIMEOUT,
    MESH_CHECK_ACTIVITY,
    RETRY,
    SCHEDULE_TO_CLOSE,
    START_TO_CLOSE,
    MeshCheckInput,
    MeshCheckOutput,
    mesh_check_id,
)
from scadbuddy.workflows.mesh_repair import mesh_repair_queue

logger = logging.getLogger(__name__)

#: The kind a file with no stored blob of its own (a repaired copy) is stored as for the
#: analysis to read: swept when nothing holds or touches it
#: (`store/content_models.py` `SWEPT_KINDS`).
KIND: Literal["slice"] = "slice"
SCOPE = BlobScope(folder="work")
#: A run in one of these states is joined: its work is not done again.
_JOINED = frozenset({ActivityExecutionStatus.RUNNING, ActivityExecutionStatus.PAUSED})
#: How long a run that ended without a result answers for its file: a caller that asks
#: within this time is told of the failure and starts nothing, so a poll cannot run an
#: analysis that just failed again and again. After it, the next caller starts one run.
FAILED_HOLD = timedelta(minutes=10)


class MeshAnalyses:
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

    async def _run(
        self,
        key: str,
        sha256: str,
        warnings: Sequence[str],
        stored: Callable[[], Awaitable[None]] | None,
    ) -> tuple[Any, bool]:
        """The handle of the file's run, and whether that run has ended. A run that
        still runs is joined. One that ended well at this process's analysis version is
        read. One that ended without a result less than :data:`FAILED_HOLD` ago is read
        too, for its failure. Else a run is started, after ``stored`` has put the file
        where ``key`` names it."""
        started = mesh_check_id(sha256, ANALYSIS_VERSION)
        client = self._temporal()
        last = client.get_activity_handle(started, result_type=MeshCheckOutput)
        try:
            described = await last.describe()
        except RPCError as error:
            if error.status is not RPCStatusCode.NOT_FOUND:
                raise
        else:
            if described.status in _JOINED:
                return last, False
            if described.status is ActivityExecutionStatus.COMPLETED:
                ended: MeshCheckOutput = await last.result()
                # A worker of another build answered: the run is made again.
                if ended.version == ANALYSIS_VERSION:
                    return last, True
            elif (
                described.close_time is not None
                and datetime.now(UTC) - described.close_time < FAILED_HOLD
            ):
                return last, True
        if stored is not None:
            await stored()
        try:
            run = await client.start_activity(
                MESH_CHECK_ACTIVITY,
                MeshCheckInput(
                    source=await self._transfers().mint_get(key), warnings=list(warnings)
                ),
                id=started,
                task_queue=self._queue,
                result_type=MeshCheckOutput,
                schedule_to_close_timeout=SCHEDULE_TO_CLOSE,
                start_to_close_timeout=START_TO_CLOSE,
                heartbeat_timeout=HEARTBEAT_TIMEOUT,
                retry_policy=RETRY,
                id_conflict_policy=ActivityIDConflictPolicy.USE_EXISTING,
                # A run that ended without a result, past its hold, is made again.
                id_reuse_policy=ActivityIDReusePolicy.ALLOW_DUPLICATE,
                summary=f"check the mesh of {sha256[:12]}",
            )
        except ActivityAlreadyStartedError:
            # Another caller started it between the read and this start.
            run = client.get_activity_handle(started, result_type=MeshCheckOutput)
        return run, False

    async def _analysis(
        self,
        key: str,
        sha256: str,
        plate: int,
        warnings: Sequence[str],
        wait: float,
        stored: Callable[[], Awaitable[None]] | None = None,
    ) -> GeometryAnalysis | None:
        try:
            handle, ended = await self._run(key, sha256, warnings, stored)
            # The result of a run that has ended is read whatever ``wait`` is.
            output: MeshCheckOutput = await asyncio.wait_for(
                handle.result(), None if ended else wait
            )
        except TimeoutError:
            return None
        except ActivityFailureError as failed:
            raise MeshAnalysisError(
                f"the mesh analysis failed: {failed.__cause__ or failed}"
            ) from None
        except (RPCError, OSError) as error:
            raise MeshAnalysisError(
                f"the mesh analysis could not be started or read: {type(error).__name__}"
            ) from None
        if output.version != ANALYSIS_VERSION:
            raise MeshAnalysisError(
                f"the render worker analysed at version {output.version}, not {ANALYSIS_VERSION}"
            )
        if output.too_large:
            raise MeshAnalysisTooLargeError(sha256)
        if not 1 <= plate <= len(output.plates):
            raise NoSuchPlateError(plate, len(output.plates))
        return GeometryAnalysis.model_validate(output.plates[plate - 1])

    async def stored(
        self, key: str, sha256: str, plate: int, warnings: Sequence[str], *, wait: float
    ) -> GeometryAnalysis | None:
        """`render/analyser.py` `Analyser.stored`. `BlobMissingError`
        (`slicing/transfer.py`) when the store does not hold ``key``."""
        return await self._analysis(key, sha256, plate, warnings, wait)

    async def of_bytes(
        self, payload: bytes, plate: int, warnings: Sequence[str], *, wait: float
    ) -> GeometryAnalysis | None:
        """`render/analyser.py` `Analyser.of_bytes`: ``payload`` is stored only when a
        run must be started (stored again, it is the same object)."""
        sha256 = await asyncio.to_thread(lambda: hashlib.sha256(payload).hexdigest())

        async def stored() -> None:
            try:
                await self._content.put(KIND, payload, name="mesh-analysis.3mf", scope=SCOPE)
            except Exception as error:
                # Whatever the store raised: the caller reports a mesh it cannot have
                # analysed, and the rest of its answer stands.
                logger.warning(
                    "could not store a file for its mesh analysis",
                    extra={"sha256": sha256, "error": type(error).__name__},
                )
                raise MeshAnalysisError(
                    f"the file could not be stored for its mesh analysis: {type(error).__name__}"
                ) from None

        return await self._analysis(
            content_index_key(KIND, sha256), sha256, plate, warnings, wait, stored
        )
