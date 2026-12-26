"""The mesh repair as a Standalone Activity on the render worker (#10190).

`render/repair.py` `repair_3mf` of a large mesh needs more memory than the print worker
or a busy API pod has to spare (the measured numbers are in that module). So no caller
runs it in its own process on a deployment: the API starts :data:`MESH_REPAIR_ACTIVITY`
(`slicing/mesh_repair.py` `MeshRepairs`), which the render worker's process serves on a
queue of its own (:func:`mesh_repair_queue`, unversioned, so no worker deployment routes
it), and the print worker asks the API (`crud/print.py` `RemoteMeshRepairs`).

The activity reads the file from the transfer URL it is given (`slicing/transfer.py`
`Transfers.mint_get`: on S3 a presigned GET of the store) and keeps the repaired file
through its worker's own way into the blob store (:class:`RepairedFiles`). On the render
worker that is core's area ``blobs`` (:class:`UploadedRepairs`, `store/api_uploads.py`):
its pod reaches the API on the CRUD port only, so no URL the API mints under
``SCADBUDDY_API_INTERNAL_URL`` (the internal blob route, `api/internal_blobs.py`) is one
it can use (#10217). An attempt asks whether the file can be kept before it reads or
repairs anything (`RepairedFiles.ready`). The repair itself runs in a child process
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
from collections.abc import Callable
from datetime import timedelta
from pathlib import Path
from typing import Any, Literal, Protocol

import httpx
from pydantic import BaseModel, ConfigDict
from temporalio import activity
from temporalio.client import Client
from temporalio.common import RetryPolicy
from temporalio.exceptions import ApplicationError
from temporalio.worker import Worker

from scadbuddy.core.heartbeat import heartbeating
from scadbuddy.crud.client import CrudUnavailableError
from scadbuddy.slicing.models import TransferUrl
from scadbuddy.store.api_uploads import ApiUploadDeclinedError, ApiUploadError, ApiUploads
from scadbuddy.store.content import ContentStore
from scadbuddy.store.content_models import BlobScope, StoreFullError
from scadbuddy.workflows.operation_models import HEARTBEAT_THROTTLE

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
#: The read of the file to repair. A store that cannot be reached fails the attempt
#: after ``connect`` seconds, before any repair work.
TRANSFER_TIMEOUT = httpx.Timeout(60.0, connect=10.0, read=120.0)
_CHUNK = 1024 * 1024
#: The kind the file to repair is stored as: swept when nothing holds or touches it
#: (`store/content_models.py` `SWEPT_KINDS`).
KIND: Literal["slice"] = "slice"
#: The kind a repaired file is kept as, swept as `KIND` is. A kind of its own: the render
#: worker may upload it (`store/api_uploads.py` `API_UPLOAD_KINDS`), and its credential is
#: readable by the template Python in its pod. So a run can name, as its repaired file,
#: only bytes that a mesh repair's worker held and sent, never a ``slice`` blob the API
#: stored for another caller (`slicing/mesh_repair.py` `MeshRepairs._keep`).
REPAIRED_KIND: Literal["repaired"] = "repaired"
SCOPE = BlobScope(folder="work")
#: The `ApplicationError` type of a child that was stopped: not tried again.
CHILD_STOPPED = "MeshRepairChildStopped"
#: The `ApplicationError` type of a repaired file the store takes at no size
#: (:class:`KeepRefusedError`): not tried again.
KEEP_REFUSED = "MeshRepairFileRefused"


def mesh_repair_queue(render_queue: str) -> str:
    """The task queue the render worker's process serves the repair on."""
    return f"{render_queue}-mesh-repair"


def mesh_repair_id(sha256: str, version: int) -> str:
    """The activity id of the repair of the file with ``sha256``, at the repair's
    ``version`` (`render/repair.py` `REPAIR_VERSION`)."""
    return f"mesh-repair-{sha256}-v{version}"


class MeshRepairInput(BaseModel):
    # Its URL's token stays out of a `ValidationError` (`TransferUrl` redacts its repr).
    # An input with a field this build does not know is another build's (an API that
    # mints a URL for the repaired file): refused whole, never half read.
    model_config = ConfigDict(hide_input_in_errors=True, extra="forbid")

    #: Reads the file to repair.
    source: TransferUrl


class MeshRepairOutput(BaseModel):
    #: `render/repair.py` `RepairReport`, as JSON.
    report: dict[str, Any]
    #: The repaired file, kept in the blob store as the :data:`REPAIRED_KIND` blob of
    #: its bytes; both ``None`` for a file the repair left as found. The API checks what
    #: a worker says here (`slicing/mesh_repair.py` `MeshRepairs._keep`).
    sha256: str | None = None
    size: int | None = None


class ChildFailedError(RuntimeError):
    """The repair's child process ended with an error of its own."""


class ChildStoppedError(RuntimeError):
    """The repair's child process ran past its time, or a signal stopped it (the
    kernel's, for its memory). The file was not repaired, and no report says it was
    looked at: the activity fails, and is not tried again by itself."""


class TransferFailedError(RuntimeError):
    """The read of the file to repair failed. Its text never holds the URL: a presigned
    URL's query is a credential."""


class KeepFailedError(RuntimeError):
    """This worker cannot keep a repaired file in the blob store now
    (`RepairedFiles`). Its text says why and holds no URL."""


class KeepRefusedError(KeepFailedError):
    """The repaired file is larger than the blob store takes from this worker. The
    next attempt would make the same file: the activity fails with no retry."""


def _answered(response: httpx.Response, what: str) -> None:
    if response.status_code >= httpx.codes.BAD_REQUEST:
        raise TransferFailedError(f"{what} answered {response.status_code}")


class RepairedFiles(Protocol):
    """Where a worker keeps a repaired file: the blob store, as the :data:`REPAIRED_KIND`
    blob of the file's bytes, indexed by `store/content_models.py` `content_index_key`. Each
    method raises `KeepFailedError`."""

    async def ready(self) -> None:
        """Return when a file could be kept now. An attempt calls it first, so a store
        or an API it cannot reach fails the attempt before the repair's work."""

    async def keep(self, repaired: Path, *, sha256: str, size: int) -> None:
        """Keep the file at ``repaired``, which is ``size`` bytes of ``sha256``. Kept
        again, it is the same object."""


class UploadedRepairs:
    """`RepairedFiles` of the render worker: core's area ``blobs`` with the worker's own
    credential, on the CRUD port (`store/api_uploads.py` `ApiUploads`). Core checks the
    bytes and indexes them; the store's keys are never used."""

    def __init__(self, uploads: ApiUploads) -> None:
        self._uploads = uploads

    async def ready(self) -> None:
        try:
            await self._uploads.check(REPAIRED_KIND)
        except ApiUploadDeclinedError as declined:
            raise KeepFailedError(
                f"the API takes no repaired file from this worker: {declined.reason}"
            ) from None
        except (ApiUploadError, StoreFullError) as failed:
            raise KeepFailedError(f"the API takes no repaired file now: {failed}") from None

    async def keep(self, repaired: Path, *, sha256: str, size: int) -> None:
        file = await asyncio.to_thread(repaired.open, "rb")
        try:
            await self._uploads.upload(REPAIRED_KIND, file, sha256=sha256, size=size)
        except ApiUploadDeclinedError as declined:
            refused = KeepRefusedError if declined.reason == "upload_too_large" else KeepFailedError
            raise refused(f"the API did not take the repaired file: {declined.reason}") from None
        except (ApiUploadError, StoreFullError) as failed:
            raise KeepFailedError(f"the repaired file was not kept: {failed}") from None
        finally:
            await asyncio.to_thread(file.close)


class StoredRepairs:
    """`RepairedFiles` of a worker inside the API's process
    (``SCADBUDDY_TEMPORAL_WORKER_INPROCESS``): the API's own content store."""

    def __init__(self, content: ContentStore) -> None:
        self._content = content

    async def ready(self) -> None:
        """The store is this process's own: there is nothing to ask."""

    async def keep(self, repaired: Path, *, sha256: str, size: int) -> None:
        file = await asyncio.to_thread(repaired.open, "rb")
        try:
            await self._content.put(
                REPAIRED_KIND, file, name="mesh-repaired.3mf", scope=SCOPE, digest=(sha256, size)
            )
        except StoreFullError as full:
            raise KeepFailedError(f"the repaired file was not kept: {full}") from None
        finally:
            await asyncio.to_thread(file.close)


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
    """The client an attempt reads the file to repair with."""
    return httpx.AsyncClient(timeout=TRANSFER_TIMEOUT)


class MeshRepairActivities:
    def __init__(
        self,
        repaired: RepairedFiles | None,
        *,
        timeout: float = CHILD_TIMEOUT_S,
        http: Callable[[], httpx.AsyncClient] | None = None,
    ) -> None:
        """``repaired`` is where this worker keeps a repaired file; with ``None`` every
        attempt fails at once."""
        self._repaired = repaired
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
        except KeepRefusedError as refused:
            raise ApplicationError(str(refused), type=KEEP_REFUSED, non_retryable=True) from None
        except httpx.HTTPError as error:
            raise TransferFailedError(
                f"the read of the file to repair failed: {type(error).__name__}"
            ) from None
        except CrudUnavailableError as error:
            raise KeepFailedError(f"the API did not answer this worker: {error.failure}") from None

    async def _run(self, input: MeshRepairInput) -> MeshRepairOutput:
        if self._repaired is None:
            raise KeepFailedError(
                "this worker has no way to keep a repaired file: it stores its blobs"
                " with SCADBUDDY_RENDER_BLOB_UPLOADS=direct"
            )
        # Before the read and the repair: an attempt that could not keep its file ends
        # here, in seconds.
        await self._repaired.ready()
        with tempfile.TemporaryDirectory(prefix="mesh-repair-") as folder:
            source = Path(folder) / "source.3mf"
            repaired = Path(folder) / "repaired.3mf"
            async with (
                (self._http or transfer_client)() as http,
                http.stream("GET", input.source.url, headers=input.source.headers) as response,
            ):
                _answered(response, "the read of the file to repair")
                with source.open("wb") as file:
                    async for chunk in response.aiter_bytes(_CHUNK):
                        await asyncio.to_thread(file.write, chunk)
            report = await repair_in_child(source, repaired, timeout=self._timeout)
            if not report.get("changed"):
                return MeshRepairOutput(report=report)
            sha256, size = await asyncio.to_thread(_digest, repaired)
            await self._repaired.keep(repaired, sha256=sha256, size=size)
            return MeshRepairOutput(report=report, sha256=sha256, size=size)


def mesh_repair_worker(
    client: Client, render_queue: str, activities: MeshRepairActivities
) -> Worker:
    """The worker of :func:`mesh_repair_queue`. Unversioned: a Standalone Activity has no
    workflow to pin, and each attempt is whole in one process."""
    # Here, not at the top: `mesh_check` imports this module.
    from scadbuddy.workflows.mesh_check import MeshCheckActivities

    return Worker(
        client,
        task_queue=mesh_repair_queue(render_queue),
        # The saved outputs' mesh_check (#10216) shares the queue and its slots.
        activities=[activities.mesh_repair, MeshCheckActivities().mesh_check],
        max_concurrent_activities=MAX_CONCURRENT,
        # Both activities heartbeat against `HEARTBEAT_TIMEOUT` (#6920).
        max_heartbeat_throttle_interval=HEARTBEAT_THROTTLE,
    )
