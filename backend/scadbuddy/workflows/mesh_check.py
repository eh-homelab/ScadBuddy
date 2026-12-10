"""The mesh check of a saved output as a Standalone Activity on the render worker
(#10216).

`render/geometry.py` `analyze_3mf` of a large mesh takes tens of seconds (the measured
numbers are in that module and on #10194). So the API does not run it when an output is
saved: it starts :data:`MESH_CHECK_ACTIVITY` (`analyzers/render_checks.py`
`RenderChecks`), which the render worker's process serves on the mesh repair's queue
(`workflows/mesh_repair.py` `mesh_repair_worker`).

The activity holds no credential. It reads the file from the transfer URL it is given
(`slicing/transfer.py`) and answers every plate's analysis; the API keeps them. The
analysis itself runs in a child process (`render/geometry_child.py`).

The activity's id names the file's bytes and the analysis's version
(:func:`mesh_check_id`), so every caller of one file joins one run. Temporal retries a
failed attempt; each attempt reads the same file and answers the same analyses. A child
that was stopped fails the activity with no retry."""

from __future__ import annotations

import asyncio
import contextlib
import json
import sys
import tempfile
from collections.abc import Callable
from datetime import timedelta
from pathlib import Path
from typing import Any

import httpx
from pydantic import BaseModel, ConfigDict
from temporalio import activity
from temporalio.common import RetryPolicy
from temporalio.exceptions import ApplicationError

from scadbuddy.core.heartbeat import heartbeating
from scadbuddy.render.geometry import ANALYSIS_VERSION
from scadbuddy.slicing.models import TransferUrl
from scadbuddy.workflows import mesh_repair
from scadbuddy.workflows.mesh_repair import (
    ChildFailedError,
    ChildStoppedError,
    TransferFailedError,
)

MESH_CHECK_ACTIVITY = "mesh_check"
#: The longest one file's analysis may run in its child.
CHILD_TIMEOUT_S = 600.0
START_TO_CLOSE = timedelta(seconds=CHILD_TIMEOUT_S + 300)
SCHEDULE_TO_CLOSE = timedelta(hours=1)
HEARTBEAT_TIMEOUT = timedelta(seconds=45)
RETRY = RetryPolicy(maximum_attempts=4, maximum_interval=timedelta(seconds=30))
_CHUNK = 1024 * 1024
#: The ``type`` of the failure of a check whose child was stopped.
CHILD_STOPPED = "MeshCheckChildStopped"
#: The most JSON the activity answers, under Temporal's payload limit of 2 MiB
#: (https://docs.temporal.io/cloud/limits#per-message-grpc-limit). A larger answer is
#: ``too_large``: the API keeps nothing, and the print dialog measures the file itself.
MAX_RESULT_BYTES = 1024 * 1024


def mesh_check_id(sha256: str, version: int) -> str:
    """The activity id of the check of the file with ``sha256``, at the analysis's
    ``version`` (`render/geometry.py` `ANALYSIS_VERSION`)."""
    return f"mesh-check-{sha256}-v{version}"


class MeshCheckInput(BaseModel):
    # A presigned URL's query is a credential: a validation error must not quote it.
    model_config = ConfigDict(hide_input_in_errors=True)

    source: TransferUrl
    #: The render's warnings, which say which parts are split fallbacks.
    warnings: list[str] = []


class MeshCheckOutput(BaseModel):
    version: int
    #: Each plate's `GeometryAnalysis` as JSON, in plate order; empty when ``too_large``.
    plates: list[dict[str, Any]] = []
    too_large: bool = False


async def analyse_in_child(
    source: Path, warnings: list[str], *, timeout: float = CHILD_TIMEOUT_S
) -> list[dict[str, Any]]:
    """Every plate's analysis of ``source``, run in a child process. Raises
    `ChildStoppedError` for a child that a signal stopped or that ran past ``timeout``,
    and `ChildFailedError` for a child that failed otherwise. Cancelled, it stops the
    child."""
    result = source.with_suffix(".analysis.json")
    warnings_path = source.with_suffix(".warnings.json")
    await asyncio.to_thread(warnings_path.write_text, json.dumps(warnings))
    child = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "scadbuddy.render.geometry_child",
        str(source),
        str(warnings_path),
        str(result),
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        _, stderr = await asyncio.wait_for(child.communicate(), timeout)
    except TimeoutError:
        raise ChildStoppedError(f"the mesh check ran past its {timeout:.0f} s") from None
    finally:
        if child.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                child.kill()
            await child.wait()
    if child.returncode is not None and child.returncode < 0:
        raise ChildStoppedError(
            f"the mesh check's process was stopped by signal {-child.returncode}"
        )
    if child.returncode != 0:
        tail = stderr.decode(errors="replace")[-2000:]
        raise ChildFailedError(f"the mesh check exited {child.returncode}: {tail}")
    read: dict[str, Any] = json.loads(await asyncio.to_thread(result.read_text))
    plates: list[dict[str, Any]] = read["plates"]
    return plates


class MeshCheckActivities:
    def __init__(
        self,
        *,
        timeout: float = CHILD_TIMEOUT_S,
        http: Callable[[], httpx.AsyncClient] | None = None,
    ) -> None:
        self._timeout = timeout
        self._http = http

    @activity.defn(name=MESH_CHECK_ACTIVITY)
    async def mesh_check(self, input: MeshCheckInput) -> MeshCheckOutput:
        return await heartbeating(self.run(input))

    async def run(self, input: MeshCheckInput) -> MeshCheckOutput:
        try:
            return await self._run(input)
        except ChildStoppedError as stopped:
            raise ApplicationError(str(stopped), type=CHILD_STOPPED, non_retryable=True) from None
        except httpx.HTTPError as error:
            # The error's text can hold the URL, whose query is a credential.
            raise TransferFailedError(
                f"the mesh check's transfer failed: {type(error).__name__}"
            ) from None

    async def _run(self, input: MeshCheckInput) -> MeshCheckOutput:
        with tempfile.TemporaryDirectory(prefix="mesh-check-") as folder:
            source = Path(folder) / "source.3mf"
            async with (
                (self._http or mesh_repair.transfer_client)() as http,
                http.stream("GET", input.source.url, headers=input.source.headers) as response,
            ):
                if response.status_code >= httpx.codes.BAD_REQUEST:
                    raise TransferFailedError(
                        f"the read of the file to check answered {response.status_code}"
                    )
                with source.open("wb") as file:
                    async for chunk in response.aiter_bytes(_CHUNK):
                        await asyncio.to_thread(file.write, chunk)
            plates = await analyse_in_child(source, input.warnings, timeout=self._timeout)
        if len(json.dumps(plates)) > MAX_RESULT_BYTES:
            return MeshCheckOutput(version=ANALYSIS_VERSION, too_large=True)
        return MeshCheckOutput(version=ANALYSIS_VERSION, plates=plates)
