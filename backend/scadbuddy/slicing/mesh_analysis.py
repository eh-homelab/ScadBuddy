"""The API's side of the mesh analysis on the render worker (#10194): `MeshAnalyses`,
this process's `render/analyser.py` `Analyser`.

An analysis is the Standalone Activity `workflows/mesh_analysis.py`
`MESH_ANALYSIS_ACTIVITY`, one run per file, plate, warnings and analysis version
(`mesh_analysis_id`). The run is the record: a caller that finds it running joins it,
and one that finds it ended reads its result, for as long as Temporal keeps the run. An
output's analysis is also kept in its `output_derived` row by the caller
(`library/outputs.py` `OutputStore.geometry_soon`), which outlives the run.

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

from scadbuddy.render.analyser import MeshAnalysisError
from scadbuddy.render.geometry import GeometryAnalysis, NoSuchPlateError
from scadbuddy.render.geometry_child import NO_SUCH_PLATE
from scadbuddy.slicing.transfer import Transfers
from scadbuddy.store.content import ContentStore
from scadbuddy.store.content_models import BlobScope, content_index_key
from scadbuddy.workflows.mesh_analysis import (
    HEARTBEAT_TIMEOUT,
    MESH_ANALYSIS_ACTIVITY,
    RETRY,
    SCHEDULE_TO_CLOSE,
    START_TO_CLOSE,
    MeshAnalysisInput,
    MeshAnalysisOutput,
    mesh_analysis_id,
    mesh_analysis_queue,
)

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
        self._queue = mesh_analysis_queue(render_queue)

    async def _run(
        self,
        key: str,
        sha256: str,
        plate: int,
        warnings: Sequence[str],
        stored: Callable[[], Awaitable[None]] | None,
    ) -> tuple[Any, bool]:
        """The handle of the analysis's run, and whether that run has ended. A run that
        still runs is joined. One that ended well is read. One that ended without a
        result less than :data:`FAILED_HOLD` ago is read too, for its failure. Else a
        run is started, after ``stored`` has put the file where ``key`` names it."""
        started = mesh_analysis_id(sha256, plate, warnings)
        client = self._temporal()
        last = client.get_activity_handle(started, result_type=MeshAnalysisOutput)
        try:
            described = await last.describe()
        except RPCError as error:
            if error.status is not RPCStatusCode.NOT_FOUND:
                raise
        else:
            if described.status in _JOINED:
                return last, False
            if described.status is ActivityExecutionStatus.COMPLETED or (
                described.close_time is not None
                and datetime.now(UTC) - described.close_time < FAILED_HOLD
            ):
                return last, True
        if stored is not None:
            await stored()
        try:
            run = await client.start_activity(
                MESH_ANALYSIS_ACTIVITY,
                MeshAnalysisInput(
                    source=await self._transfers().mint_get(key),
                    plate=plate,
                    warnings=list(warnings),
                ),
                id=started,
                task_queue=self._queue,
                result_type=MeshAnalysisOutput,
                schedule_to_close_timeout=SCHEDULE_TO_CLOSE,
                start_to_close_timeout=START_TO_CLOSE,
                heartbeat_timeout=HEARTBEAT_TIMEOUT,
                retry_policy=RETRY,
                id_conflict_policy=ActivityIDConflictPolicy.USE_EXISTING,
                # A run that ended without a result, past its hold, is made again.
                id_reuse_policy=ActivityIDReusePolicy.ALLOW_DUPLICATE,
                summary=f"analyse the mesh of {sha256[:12]}, plate {plate}",
            )
        except ActivityAlreadyStartedError:
            # Another caller started it between the read and this start.
            run = client.get_activity_handle(started, result_type=MeshAnalysisOutput)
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
            handle, ended = await self._run(key, sha256, plate, warnings, stored)
            # The result of a run that has ended is read whatever ``wait`` is.
            output: MeshAnalysisOutput = await asyncio.wait_for(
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
        if output.problem == NO_SUCH_PLATE:
            raise NoSuchPlateError(plate, output.plates or 0)
        if output.analysis is None:
            raise ValueError(output.detail or "the 3MF cannot be analysed")
        return GeometryAnalysis.model_validate(output.analysis)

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
            await self._content.put(KIND, payload, name="mesh-analysis.3mf", scope=SCOPE)

        return await self._analysis(
            content_index_key(KIND, sha256), sha256, plate, warnings, wait, stored
        )
