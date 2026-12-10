"""`BlobUpload` (#8741) on a real Temporal: one run per upload, its begin, put and commit
retried by Temporal, a new begin after core took no bytes, no retry after a mismatch, and
one run for two callers of the same bytes. Core and the store are `tests.support.blob_core`'s
fakes."""

from __future__ import annotations

import asyncio
import io
import os
import uuid
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest
import pytest_asyncio
from temporalio.client import Client
from temporalio.contrib.pydantic import pydantic_data_converter
from temporalio.worker import Replayer, Worker

from scadbuddy.slicing.models import TransferUrl
from scadbuddy.store.api_uploads import ApiUploadDeclinedError, ApiUploadError, ApiUploads
from scadbuddy.store.content_models import StoreFullError
from scadbuddy.workflows.blob_upload import MAX_BEGINS, BlobUpload, upload_workflow_id
from scadbuddy.workflows.client import sandboxed_runner
from scadbuddy.workflows.mesh_repair import MeshRepairActivities, MeshRepairInput, UploadedRepairs
from tests.support.blob_core import Core, digest, problem
from tests.support.temporal import temporal_available, temporal_client
from tests.test_repair import _box, _file, _joined, _meshes

#: One dev server for the module's tests, on one loop.
pytestmark = [pytest.mark.requires_temporal, pytest.mark.asyncio(loop_scope="module")]


@pytest_asyncio.fixture(scope="module", loop_scope="module")
async def client() -> AsyncIterator[Client]:
    # A module fixture is set up before the function-scoped `requires_temporal` skip.
    if not temporal_available():
        pytest.skip("no Temporal")
    async with temporal_client() as connected:
        yield connected


class Running:
    """``core``'s uploads bound to a workflow worker and an activity worker of their own."""

    def __init__(self, core: Core, uploads: ApiUploads, spool: Path) -> None:
        self.core = core
        self.uploads = uploads
        self.spool = spool


@pytest_asyncio.fixture(loop_scope="module")
async def running(client: Client, tmp_path: Path) -> AsyncIterator[Running]:
    core = Core()
    spool = tmp_path / "spool"
    uploads = core.uploads(spool)
    queue = f"bu-{uuid.uuid4().hex[:8]}"
    workflows = Worker(
        client, task_queue=queue, workflows=[BlobUpload], workflow_runner=sandboxed_runner()
    )
    activities = await uploads.bind(client, workflow_queue=queue, process=f"test-{queue}")
    async with workflows, activities:
        # The process's own folder of the spool, where its uploads are spooled.
        yield Running(core, uploads, uploads.spool)
    await uploads.aclose()


def body() -> bytes:
    """Bytes no other test sends, so no run of another test is joined."""
    return b"a piece's zip " + os.urandom(16)


async def test_a_piece_is_begun_put_and_committed_in_one_run(
    client: Client, running: Running
) -> None:
    core, data = running.core, body()
    sha, size = digest(data)
    await running.uploads.upload("piece", data, sha256=sha, size=size)
    assert core.begins == [
        {"kind": "piece", "size": size, "sha256": sha, "media_type": "application/octet-stream"}
    ]
    assert core.puts == [data] and core.staged == data and core.commits == 1
    assert list(running.spool.iterdir()) == []
    # The run replays on this build: its commands are deterministic.
    history = await client.get_workflow_handle(upload_workflow_id("piece", sha)).fetch_history()
    await Replayer(
        workflows=[BlobUpload],
        workflow_runner=sandboxed_runner(),
        data_converter=pydantic_data_converter,
    ).replay_workflow(history)
    assert "Signature" not in str(history.to_json())


async def test_a_mesh_repairs_file_goes_up_through_core_as_a_slice(
    running: Running, tmp_path: Path
) -> None:
    """#10217: the render worker keeps a repaired file through core's area blobs, the one
    way its pod has to the API. The attempt asks core first (an upload of no bytes, never
    used), then reads the file from the store, repairs it, and sends it in one upload run."""
    core = running.core
    payload = _file(tmp_path, _joined(_box((10, 10, 10)), _box((0.1, 0.1, 0.1), at=(15, 0, 0))))
    source = "https://store.example/source.3mf?X-Amz-Signature=source-signature"
    order: list[str] = []

    def store(request: httpx.Request) -> httpx.Response:
        order.append(f"read after {len(core.begins)} begin")
        assert (request.method, str(request.url)) == ("GET", source)
        return httpx.Response(200, content=payload)

    activities = MeshRepairActivities(
        UploadedRepairs(running.uploads),
        http=lambda: httpx.AsyncClient(transport=httpx.MockTransport(store)),
    )
    output = await activities.run(
        MeshRepairInput(
            source=TransferUrl.model_validate({"url": source, "expires_at": "2099-01-01T00:00:00Z"})
        )
    )
    assert order == ["read after 1 begin"]
    assert [(begin["kind"], begin["size"]) for begin in core.begins] == [
        ("slice", 0),
        ("slice", output.size),
    ]
    assert core.begins[1]["sha256"] == output.sha256
    assert core.commits == 1 and core.staged is not None
    assert digest(core.staged) == (output.sha256, output.size)
    assert [len(mesh.faces) for mesh in _meshes(core.staged)] == [12]
    assert list(running.spool.iterdir()) == []


async def test_a_file_is_spooled_from_where_it_is(running: Running) -> None:
    data = body()
    stream = io.BytesIO(b"head" + data)
    stream.seek(4)
    sha, size = digest(data)
    await running.uploads.upload("output", stream, sha256=sha, size=size)
    assert running.core.staged == data


@pytest.mark.parametrize(
    "answer", [problem(410, "upload_expired"), problem(409, "upload_not_received")]
)
async def test_an_upload_core_took_no_bytes_for_starts_a_new_begin_in_the_same_run(
    running: Running, answer: httpx.Response
) -> None:
    core, data = running.core, body()
    core.commit_answers = [answer]
    sha, size = digest(data)
    await running.uploads.upload("piece", data, sha256=sha, size=size)
    assert len(core.begins) == 2 and core.commits == 2
    # The new upload's PUT sends the bytes from their start again.
    assert core.puts == [data, data]


async def test_a_run_that_never_gets_the_bytes_in_fails(running: Running) -> None:
    core, data = running.core, body()
    core.commit_answers = [problem(409, "upload_not_received") for _ in range(MAX_BEGINS)]
    sha, size = digest(data)
    with pytest.raises(ApiUploadError, match="core took no bytes"):
        await running.uploads.upload("piece", data, sha256=sha, size=size)
    assert len(core.begins) == MAX_BEGINS
    assert list(running.spool.iterdir()) == []


async def test_a_passing_put_failure_is_retried_by_temporal(running: Running) -> None:
    core, data = running.core, body()
    core.put_answers = [httpx.Response(503)]
    sha, size = digest(data)
    await running.uploads.upload("piece", data, sha256=sha, size=size)
    assert len(core.begins) == 1 and core.puts == [data, data] and core.commits == 1


@pytest.mark.parametrize("reason", ["size_mismatch", "sha256_mismatch"])
async def test_a_mismatch_fails_the_run_with_no_retry(running: Running, reason: str) -> None:
    core, data = running.core, body()
    core.commit_answers = [problem(409, reason)]
    sha, size = digest(data)
    with pytest.raises(ApiUploadError, match=reason):
        await running.uploads.upload("piece", data, sha256=sha, size=size)
    assert len(core.begins) == 1 and core.commits == 1
    assert list(running.spool.iterdir()) == []


async def test_a_blob_core_declines_ends_the_run_declined(running: Running) -> None:
    core, data = running.core, body()
    core.begin_answers = [problem(404, "not_found")]
    sha, size = digest(data)
    with pytest.raises(ApiUploadDeclinedError) as raised:
        await running.uploads.upload("piece", data, sha256=sha, size=size)
    assert raised.value.reason == "not_found" and core.puts == []


async def test_a_full_store_is_refused_as_full(running: Running) -> None:
    core, data = running.core, body()
    core.begin_answers = [problem(507, "store_full") for _ in range(20)]
    sha, size = digest(data)
    with pytest.raises(StoreFullError):
        await running.uploads.upload("piece", data, sha256=sha, size=size)
    assert core.puts == []


async def test_two_callers_of_the_same_bytes_share_one_run(running: Running) -> None:
    core, data = running.core, body()
    core.gate = asyncio.Event()
    sha, size = digest(data)
    first = running.spool / f"piece-{sha}-{uuid.uuid4().hex}"
    second = running.spool / f"piece-{sha}-{uuid.uuid4().hex}"
    first.write_bytes(data)
    second.write_bytes(data)
    one = await running.uploads.start("piece", sha, size, first)
    other = await running.uploads.start("piece", sha, size, second)
    assert one.id == other.id == upload_workflow_id("piece", sha)
    assert one.result_run_id == other.result_run_id
    core.gate.set()
    assert await one.result() == await other.result()
    assert len(core.begins) == 1 and core.puts == [data] and core.commits == 1
    # The run's release removed the file it read; the joiner's own is its caller's.
    assert not first.exists() and second.exists()
