"""The mesh repair as a Standalone Activity on the render worker (#10190).

`render/repair.py` `repair_3mf` of a large mesh needs more memory than the print worker
or a busy API pod has to spare (the measured numbers are in that module). So no caller
runs it in its own process on a deployment: the API starts :data:`MESH_REPAIR_ACTIVITY`
(`slicing/mesh_repair.py` `MeshRepairs`), which the render worker's process serves on a
queue of its own (:func:`mesh_repair_queue`, unversioned, so no worker deployment routes
it), and the print worker asks the API (`crud/print.py` `RemoteMeshRepairs`).

The activity holds no credential. It reads the file from the transfer URL it is given
and writes the repaired file to the other one (`slicing/transfer.py`), as the slicer
worker reads and writes its files. The repair itself runs in a child process
(`render/repair_child.py`).

The activity's id names the file's bytes and the repair's version
(:func:`mesh_repair_id`), so every caller of one file joins one run. Temporal retries a
failed attempt; each attempt reads the same file and writes the same bytes. A child
that was stopped (:class:`ChildStoppedError`) fails the activity with no retry and no
report, so nothing records the file as repaired or as too large. The API tells
callers of a failed run for a while and starts no new one (`slicing/mesh_repair.py`
`FAILED_HOLD`, `TRANSIENT_HOLD`)."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import sys
import tempfile
from collections.abc import AsyncIterator, Callable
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
from scadbuddy.slicing.models import TransferUrl

logger = logging.getLogger(__name__)

MESH_REPAIR_ACTIVITY = "mesh_repair"
#: How long the child process may run. The largest file the repair takes
#: (`render/repair.py` `MAX_TRIANGLES`) is several times the measured one.
CHILD_TIMEOUT_S = 600.0
#: One attempt: the read, the child and the write.
START_TO_CLOSE = timedelta(seconds=CHILD_TIMEOUT_S + 300)
#: Every attempt and the waits between them.
SCHEDULE_TO_CLOSE = timedelta(hours=1)
#: A worker that stopped is noticed after this long (`core/heartbeat.py` beats every
#: `HEARTBEAT_EVERY`).
HEARTBEAT_TIMEOUT = timedelta(seconds=45)
RETRY = RetryPolicy(maximum_attempts=4, maximum_interval=timedelta(seconds=30))
#: Repairs at once in one worker process. Each is a child process of some hundred MiB.
MAX_CONCURRENT = 2
TRANSFER_TIMEOUT = httpx.Timeout(60.0, read=120.0, write=120.0)
_CHUNK = 1024 * 1024
#: The `ApplicationError` type of a child that was stopped: not tried again.
CHILD_STOPPED = "MeshRepairChildStopped"


def mesh_repair_queue(render_queue: str) -> str:
    """The task queue the render worker's process serves the repair on."""
    return f"{render_queue}-mesh-repair"


def mesh_repair_id(sha256: str, version: int) -> str:
    """The activity id of the repair of the file with ``sha256``, at the repair's
    ``version`` (`render/repair.py` `REPAIR_VERSION`)."""
    return f"mesh-repair-{sha256}-v{version}"


class MeshRepairInput(BaseModel):
    # Its URLs' tokens stay out of a `ValidationError` (`TransferUrl` redacts its repr).
    model_config = ConfigDict(hide_input_in_errors=True)

    #: Reads the file to repair.
    source: TransferUrl
    #: Takes the repaired file, when the repair changes the file.
    result: TransferUrl
    #: What the API finds the written file by (`Transfers.finish_pending`); answered
    #: back, so a caller that joined this run reads this run's file.
    pending_key: str


class MeshRepairOutput(BaseModel):
    #: `render/repair.py` `RepairReport`, as JSON.
    report: dict[str, Any]
    #: ``pending_key`` of the input when the repaired file was written; ``None`` for a
    #: file the repair left as found.
    pending_key: str | None = None
    sha256: str | None = None
    size: int | None = None


class ChildFailedError(RuntimeError):
    """The repair's child process ended with an error of its own."""


class ChildStoppedError(RuntimeError):
    """The repair's child process ran past its time, or a signal stopped it (the
    kernel's, for its memory). The file was not repaired, and no report says it was
    looked at: the activity fails, and is not tried again by itself."""


class TransferFailedError(RuntimeError):
    """A read or write through a transfer URL failed. Its text never holds the URL: a
    presigned URL's query is a credential."""


def _answered(response: httpx.Response, what: str) -> None:
    if response.status_code >= httpx.codes.BAD_REQUEST:
        raise TransferFailedError(f"{what} answered {response.status_code}")


async def _file_chunks(path: Path) -> AsyncIterator[bytes]:
    with path.open("rb") as file:
        while chunk := await asyncio.to_thread(file.read, _CHUNK):
            yield chunk


def _digest(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as file:
        while chunk := file.read(_CHUNK):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


async def repair_in_child(
    source: Path, repaired: Path, *, timeout: float = CHILD_TIMEOUT_S
) -> dict[str, Any]:
    """The report of the repair of ``source``, run in a child process; the repaired file
    is at ``repaired`` when the report says the file changed. Raises
    `ChildStoppedError` for a child that a signal stopped (the kernel's, for its memory)
    or that ran past ``timeout``, and `ChildFailedError` for a child that failed
    otherwise. Cancelled, it stops the child."""
    report = repaired.with_suffix(".report.json")
    child = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "scadbuddy.render.repair_child",
        str(source),
        str(repaired),
        str(report),
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        _, stderr = await asyncio.wait_for(child.communicate(), timeout)
    except TimeoutError:
        raise ChildStoppedError(f"the mesh repair ran past its {timeout:.0f} s") from None
    finally:
        if child.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                child.kill()
            await child.wait()
    if child.returncode is not None and child.returncode < 0:
        # Stopped by a signal it did not ask for: the kernel's, for its memory.
        raise ChildStoppedError(
            f"the mesh repair's process was stopped by signal {-child.returncode}"
        )
    if child.returncode != 0:
        tail = stderr.decode(errors="replace")[-2000:]
        raise ChildFailedError(f"the mesh repair exited {child.returncode}: {tail}")
    read: dict[str, Any] = json.loads(await asyncio.to_thread(report.read_text))
    return read


def transfer_client() -> httpx.AsyncClient:
    """The client an attempt reads and writes its files with."""
    return httpx.AsyncClient(timeout=TRANSFER_TIMEOUT)


class MeshRepairActivities:
    def __init__(
        self,
        *,
        timeout: float = CHILD_TIMEOUT_S,
        http: Callable[[], httpx.AsyncClient] | None = None,
    ) -> None:
        self._timeout = timeout
        self._http = http

    @activity.defn(name=MESH_REPAIR_ACTIVITY)
    async def mesh_repair(self, input: MeshRepairInput) -> MeshRepairOutput:
        return await heartbeating(self.run(input))

    async def run(self, input: MeshRepairInput) -> MeshRepairOutput:
        try:
            return await self._run(input)
        except ChildStoppedError as stopped:
            # The next attempt would use the same time and memory. The API answers this
            # failure to the file's callers and starts no run for a while
            # (`slicing/mesh_repair.py` `FAILED_HOLD`).
            raise ApplicationError(str(stopped), type=CHILD_STOPPED, non_retryable=True) from None
        except httpx.HTTPError as error:
            raise TransferFailedError(
                f"the mesh repair's transfer failed: {type(error).__name__}"
            ) from None

    async def _run(self, input: MeshRepairInput) -> MeshRepairOutput:
        with tempfile.TemporaryDirectory(prefix="mesh-repair-") as folder:
            source = Path(folder) / "source.3mf"
            repaired = Path(folder) / "repaired.3mf"
            async with (self._http or transfer_client)() as http:
                async with http.stream(
                    "GET", input.source.url, headers=input.source.headers
                ) as response:
                    _answered(response, "the read of the file to repair")
                    with source.open("wb") as file:
                        async for chunk in response.aiter_bytes(_CHUNK):
                            await asyncio.to_thread(file.write, chunk)
                report = await repair_in_child(source, repaired, timeout=self._timeout)
                if not report.get("changed"):
                    return MeshRepairOutput(report=report)
                sha256, size = await asyncio.to_thread(_digest, repaired)
                written = await http.put(
                    input.result.url,
                    headers={**input.result.headers, "Content-Length": str(size)},
                    content=_file_chunks(repaired),
                )
                _answered(written, "the write of the repaired file")
            return MeshRepairOutput(
                report=report, pending_key=input.pending_key, sha256=sha256, size=size
            )


def mesh_repair_worker(
    client: Client, render_queue: str, activities: MeshRepairActivities | None = None
) -> Worker:
    """The worker of :func:`mesh_repair_queue`. Unversioned: a Standalone Activity has no
    workflow to pin, and each attempt is whole in one process."""
    # Here, not at the top: `mesh_check` imports this module.
    from scadbuddy.workflows.mesh_check import MeshCheckActivities

    return Worker(
        client,
        task_queue=mesh_repair_queue(render_queue),
        # The saved outputs' mesh_check (#10216) shares the queue and its slots.
        activities=[
            (activities or MeshRepairActivities()).mesh_repair,
            MeshCheckActivities().mesh_check,
        ],
        max_concurrent_activities=MAX_CONCURRENT,
    )
