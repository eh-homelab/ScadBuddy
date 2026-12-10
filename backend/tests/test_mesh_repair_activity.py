"""The mesh repair off the caller's process (#10190): the child process, the activity's
transfers (`workflows/mesh_repair.py`) and the print worker's client
(`crud/print.py` `RemoteMeshRepairs`)."""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

import httpx
import pytest

from scadbuddy.crud.client import CrudClient, CrudRefusedError
from scadbuddy.crud.print import MeshRepairTimeoutError, RemoteMeshRepairs
from scadbuddy.crud.wire import NOT_CONFIGURED
from scadbuddy.render import repair
from scadbuddy.render.repair import RepairReport
from scadbuddy.slicing.models import TransferUrl
from scadbuddy.workflows.mesh_repair import (
    TOO_LARGE,
    ChildFailedError,
    MeshRepairActivities,
    MeshRepairInput,
    TransferFailedError,
    repair_in_child,
)
from tests.test_repair import _box, _file, _joined, _meshes

EXPIRES = "2099-01-01T00:00:00Z"
SOURCE = "https://store.example/source.3mf?X-Amz-Signature=secret-signature"
RESULT = "http://scadbuddy/api/v1/internal/blobs/pending-1"


def _with_speck(tmp_path: Path) -> bytes:
    return _file(tmp_path, _joined(_box((10, 10, 10)), _box((0.1, 0.1, 0.1), at=(15, 0, 0))))


async def test_the_child_process_repairs_a_file(tmp_path: Path) -> None:
    source = tmp_path / "source.3mf"
    source.write_bytes(_with_speck(tmp_path))
    repaired = tmp_path / "repaired.3mf"
    report = RepairReport.model_validate(await repair_in_child(source, repaired))
    assert report.summary == "1 loose piece removed"
    assert [len(mesh.faces) for mesh in _meshes(repaired.read_bytes())] == [12]


async def test_a_file_with_nothing_to_repair_writes_no_file(tmp_path: Path) -> None:
    source = tmp_path / "source.3mf"
    source.write_bytes(_file(tmp_path, _box((10, 10, 10))))
    repaired = tmp_path / "repaired.3mf"
    report = await repair_in_child(source, repaired)
    assert report["changed"] is False
    assert not repaired.exists()


async def test_a_child_past_its_time_leaves_the_file_as_found(tmp_path: Path) -> None:
    source = tmp_path / "source.3mf"
    source.write_bytes(_with_speck(tmp_path))
    assert await repair_in_child(source, tmp_path / "repaired.3mf", timeout=0.001) == TOO_LARGE


async def test_a_child_that_fails_is_an_error_to_try_again(tmp_path: Path) -> None:
    with pytest.raises(ChildFailedError, match="exited 1"):
        await repair_in_child(tmp_path / "no-such.3mf", tmp_path / "repaired.3mf")


def _input() -> MeshRepairInput:
    return MeshRepairInput(
        source=TransferUrl.model_validate({"url": SOURCE, "expires_at": EXPIRES}),
        result=TransferUrl.model_validate(
            {"url": RESULT, "headers": {"X-ScadBuddy-Transfer": "token"}, "expires_at": EXPIRES}
        ),
        pending_key="pending-1",
    )


def _activities(handler: Any) -> MeshRepairActivities:
    return MeshRepairActivities(
        http=lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))
    )


async def test_the_activity_reads_the_file_and_writes_the_repaired_one(tmp_path: Path) -> None:
    payload = _with_speck(tmp_path)
    written: dict[str, Any] = {}

    async def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            assert str(request.url) == SOURCE
            return httpx.Response(200, content=payload)
        written["url"] = str(request.url)
        written["token"] = request.headers["X-ScadBuddy-Transfer"]
        written["body"] = await request.aread()
        return httpx.Response(204)

    output = await _activities(handler).run(_input())
    assert written["url"] == RESULT and written["token"] == "token"
    assert output.pending_key == "pending-1"
    assert output.sha256 == hashlib.sha256(written["body"]).hexdigest()
    assert output.size == len(written["body"])
    assert RepairReport.model_validate(output.report).summary == "1 loose piece removed"


async def test_the_activity_writes_nothing_for_a_file_left_as_found(tmp_path: Path) -> None:
    payload = _file(tmp_path, _box((10, 10, 10)))

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.method == "GET"
        return httpx.Response(200, content=payload)

    output = await _activities(handler).run(_input())
    assert (output.pending_key, output.sha256, output.size) == (None, None, None)
    assert output.report["changed"] is False


async def test_a_failed_transfer_never_names_its_url() -> None:
    def refused(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503)

    def unreachable(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(f"no route to {request.url}")

    for handler in (refused, unreachable):
        with pytest.raises(TransferFailedError) as failed:
            await _activities(handler).run(_input())
        assert "secret-signature" not in str(failed.value)
        assert failed.value.__cause__ is None


class _Api:
    """The API's three mesh repair routes, as `CrudClient.request` answers them."""

    def __init__(self, repaired: bytes, report: RepairReport, *, runs: int = 2) -> None:
        self.repaired = repaired
        self.report = report
        self.runs = runs
        self.held: bytes | None = None
        self.calls: list[str] = []

    def _status(self) -> dict[str, Any]:
        if self.held is None:
            return {"state": "missing"}
        if self.runs > 0:
            self.runs -= 1
            return {"state": "running"}
        return {"state": "done", "report": self.report.model_dump(mode="json")}

    async def request(self, method: str, path: str, **sent: Any) -> httpx.Response:
        self.calls.append(f"{method} {path.rsplit('/', 1)[-1].split('?')[0][-4:]}")
        if method == "PUT":
            self.held = sent["content"]
            return httpx.Response(200, json=self._status())
        if path.endswith("/file"):
            return httpx.Response(200, content=self.repaired)
        return httpx.Response(200, json=self._status())


def _remote(api: Any, **options: Any) -> RemoteMeshRepairs:
    client: CrudClient = api
    return RemoteMeshRepairs(client, **options)


async def test_the_print_worker_sends_the_file_only_when_the_api_lacks_it(
    tmp_path: Path,
) -> None:
    payload = _with_speck(tmp_path)
    report = RepairReport(changed=True)
    api = _Api(b"repaired", report)
    assert await _remote(api).repaired(payload) == (b"repaired", report)
    assert api.held == payload
    assert [call.split()[0] for call in api.calls] == ["GET", "PUT", "GET", "GET", "GET"]
    api.calls.clear()
    # The API holds it now, as after a print check's repair of the same file.
    assert await _remote(api).repaired(payload) == (b"repaired", report)
    assert [call.split()[0] for call in api.calls] == ["GET", "GET"]


async def test_the_print_worker_keeps_the_file_the_repair_left_as_found(tmp_path: Path) -> None:
    payload = _file(tmp_path, _box((10, 10, 10)))
    api = _Api(b"never read", RepairReport(), runs=0)
    api.held = payload
    assert await _remote(api).repaired(payload) == (payload, RepairReport())
    assert api.calls == ["GET " + hashlib.sha256(payload).hexdigest()[-4:]]


async def test_the_print_worker_stops_following_a_repair_that_never_ends(tmp_path: Path) -> None:
    api = _Api(b"", RepairReport(changed=True), runs=10**6)
    api.held = b"held"
    ticks = iter(range(10**6))
    with pytest.raises(MeshRepairTimeoutError):
        await _remote(api, clock=lambda: float(next(ticks)), deadline=5.0).repaired(b"held")


async def test_the_print_worker_repairs_here_when_the_api_has_no_blob_store(
    tmp_path: Path,
) -> None:
    class NoStore:
        async def request(self, method: str, path: str, **sent: Any) -> httpx.Response:
            raise CrudRefusedError(503, {"reason": NOT_CONFIGURED})

    repair.forget_repairs()
    payload = _with_speck(tmp_path)
    _, report = await _remote(NoStore()).repaired(payload)
    assert report.summary == "1 loose piece removed"


async def test_a_failed_repair_reaches_the_print_worker_as_an_error() -> None:
    class Failed:
        async def request(self, method: str, path: str, **sent: Any) -> httpx.Response:
            raise CrudRefusedError(503, {"reason": "mesh_repair_failed"})

    with pytest.raises(CrudRefusedError):
        await _remote(Failed()).repaired(b"file")
