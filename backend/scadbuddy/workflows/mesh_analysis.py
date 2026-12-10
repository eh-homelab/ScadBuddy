"""The mesh analysis as a Standalone Activity on the render worker (#10194).

`render/geometry.py` `analyze_3mf` of a large mesh takes most of a minute of one core
(the measured numbers are in `docs/features/print-dialog-and-slicing.md`, "The check
answers before the slow parts"). On a deployment with a blob store the API does
not run it in its own process: it starts :data:`MESH_ANALYSIS_ACTIVITY`
(`slicing/mesh_analysis.py` `MeshAnalyses`), which the render worker's process serves on
a queue of its own (:func:`mesh_analysis_queue`, unversioned, as the mesh repair's,
`workflows/mesh_repair.py`).

The activity holds no credential. It reads the file from the transfer URL it is given
(`slicing/transfer.py`) and answers the analysis as its result. The analysis itself
runs in a child process (`render/geometry_child.py`).

The activity's id names the file's bytes, the plate, the render's warnings and the
analysis's version (:func:`mesh_analysis_id`), so every caller of one file joins one
run, and a run that ended answers the next caller for as long as Temporal keeps it.
Temporal retries a failed attempt; each attempt reads the same file. A child that was
stopped fails the activity with no retry."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import sys
import tempfile
from collections.abc import Callable, Sequence
from datetime import timedelta
from pathlib import Path
from typing import Any

import httpx
from pydantic import BaseModel, ConfigDict
from temporalio import activity
from temporalio.client import Client
from temporalio.common import RetryPolicy
from temporalio.exceptions import ApplicationError
from temporalio.worker import Worker

from scadbuddy.core.heartbeat import heartbeating
from scadbuddy.render.geometry import ANALYSIS_VERSION
from scadbuddy.slicing.models import TransferUrl
from scadbuddy.workflows.mesh_repair import (
    ChildFailedError,
    ChildStoppedError,
    TransferFailedError,
    transfer_client,
)

logger = logging.getLogger(__name__)

MESH_ANALYSIS_ACTIVITY = "mesh_analysis"
#: How long the child process may run.
CHILD_TIMEOUT_S = 600.0
#: One attempt: the read and the child.
START_TO_CLOSE = timedelta(seconds=CHILD_TIMEOUT_S + 180)
#: Every attempt and the waits between them.
SCHEDULE_TO_CLOSE = timedelta(hours=1)
#: A worker that stopped is noticed after this long (`core/heartbeat.py` beats every
#: `HEARTBEAT_EVERY`).
HEARTBEAT_TIMEOUT = timedelta(seconds=45)
RETRY = RetryPolicy(maximum_attempts=4, maximum_interval=timedelta(seconds=30))
#: Analyses at once in one worker process. Each is a child process that holds its mesh.
MAX_CONCURRENT = 2
_CHUNK = 1024 * 1024
#: The `ApplicationError` type of a child that was stopped: not tried again.
CHILD_STOPPED = "MeshAnalysisChildStopped"


def mesh_analysis_queue(render_queue: str) -> str:
    """The task queue the render worker's process serves the analysis on."""
    return f"{render_queue}-mesh-analysis"


def mesh_analysis_id(sha256: str, plate: int, warnings: Sequence[str]) -> str:
    """The activity id of the analysis of ``plate`` of the file with ``sha256``, read
    with the render's ``warnings``, at `render/geometry.py` `ANALYSIS_VERSION`."""
    told = hashlib.sha256(json.dumps(list(warnings)).encode()).hexdigest()[:16]
    return f"mesh-analysis-{sha256}-p{plate}-w{told}-v{ANALYSIS_VERSION}"


class MeshAnalysisInput(BaseModel):
    # Its URL's token stays out of a `ValidationError` (`TransferUrl` redacts its repr).
    model_config = ConfigDict(hide_input_in_errors=True)

    #: Reads the 3MF to analyse.
    source: TransferUrl
    plate: int = 1
    #: The render's warnings, which say which parts are split fallbacks.
    warnings: list[str] = []


class MeshAnalysisOutput(BaseModel):
    #: `render/geometry.py` `GeometryAnalysis`, as JSON; ``None`` with a ``problem``.
    analysis: dict[str, Any] | None = None
    #: `render/geometry_child.py` `NO_SUCH_PLATE` or `INVALID`: what the file is, not a
    #: failure of the run.
    problem: str | None = None
    detail: str | None = None
    #: How many plates the file has, with `NO_SUCH_PLATE`.
    plates: int | None = None


async def analysis_in_child(
    source: Path, plate: int, warnings: Sequence[str], *, timeout: float = CHILD_TIMEOUT_S
) -> dict[str, Any]:
    """What `render/geometry_child.py` answers for ``plate`` of ``source``, run in a
    child process. Raises `ChildStoppedError` for a child that a signal stopped (the
    kernel's, for its memory) or that ran past ``timeout``, and `ChildFailedError` for
    a child that failed otherwise. Cancelled, it stops the child."""
    told = source.with_suffix(".warnings.json")
    result = source.with_suffix(".analysis.json")
    await asyncio.to_thread(told.write_text, json.dumps(list(warnings)))
    child = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "scadbuddy.render.geometry_child",
        str(source),
        str(plate),
        str(told),
        str(result),
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        _, stderr = await asyncio.wait_for(child.communicate(), timeout)
    except TimeoutError:
        raise ChildStoppedError(f"the mesh analysis ran past its {timeout:.0f} s") from None
    finally:
        if child.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                child.kill()
            await child.wait()
    if child.returncode is not None and child.returncode < 0:
        # Stopped by a signal it did not ask for: the kernel's, for its memory.
        raise ChildStoppedError(
            f"the mesh analysis's process was stopped by signal {-child.returncode}"
        )
    if child.returncode != 0:
        tail = stderr.decode(errors="replace")[-2000:]
        raise ChildFailedError(f"the mesh analysis exited {child.returncode}: {tail}")
    read: dict[str, Any] = json.loads(await asyncio.to_thread(result.read_text))
    return read


class MeshAnalysisActivities:
    def __init__(
        self,
        *,
        timeout: float = CHILD_TIMEOUT_S,
        http: Callable[[], httpx.AsyncClient] | None = None,
    ) -> None:
        self._timeout = timeout
        self._http = http

    @activity.defn(name=MESH_ANALYSIS_ACTIVITY)
    async def mesh_analysis(self, input: MeshAnalysisInput) -> MeshAnalysisOutput:
        return await heartbeating(self.run(input))

    async def run(self, input: MeshAnalysisInput) -> MeshAnalysisOutput:
        try:
            return await self._run(input)
        except ChildStoppedError as stopped:
            # The next attempt would use the same time and memory.
            raise ApplicationError(str(stopped), type=CHILD_STOPPED, non_retryable=True) from None
        except httpx.HTTPError as error:
            raise TransferFailedError(
                f"the mesh analysis's read failed: {type(error).__name__}"
            ) from None

    async def _run(self, input: MeshAnalysisInput) -> MeshAnalysisOutput:
        with tempfile.TemporaryDirectory(prefix="mesh-analysis-") as folder:
            source = Path(folder) / "source.3mf"
            async with (
                (self._http or transfer_client)() as http,
                http.stream("GET", input.source.url, headers=input.source.headers) as response,
            ):
                if response.status_code >= httpx.codes.BAD_REQUEST:
                    raise TransferFailedError(
                        f"the read of the file to analyse answered {response.status_code}"
                    )
                with source.open("wb") as file:
                    async for chunk in response.aiter_bytes(_CHUNK):
                        await asyncio.to_thread(file.write, chunk)
            answered = await analysis_in_child(
                source, input.plate, input.warnings, timeout=self._timeout
            )
            return MeshAnalysisOutput.model_validate(answered)


def mesh_analysis_worker(
    client: Client, render_queue: str, activities: MeshAnalysisActivities | None = None
) -> Worker:
    """The worker of :func:`mesh_analysis_queue`. Unversioned: a Standalone Activity has
    no workflow to pin, and each attempt is whole in one process."""
    return Worker(
        client,
        task_queue=mesh_analysis_queue(render_queue),
        activities=[(activities or MeshAnalysisActivities()).mesh_analysis],
        max_concurrent_activities=MAX_CONCURRENT,
    )
