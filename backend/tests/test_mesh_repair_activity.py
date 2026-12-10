"""The mesh repair off the caller's process (#10190): the child process, the activity's
transfers (`workflows/mesh_repair.py`) and the print worker's client
(`crud/print.py` `RemoteMeshRepairs`)."""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

import httpx
import pytest
from temporalio.exceptions import ApplicationError

from scadbuddy.bambuddy import print_run
from scadbuddy.crud.client import CrudClient, CrudRefusedError
from scadbuddy.crud.print import (
    MeshRepairRunFailedError,
    MeshRepairTimeoutError,
    MeshRepairTransferError,
    RemoteMeshRepairs,
)
from scadbuddy.crud.wire import NOT_CONFIGURED
from scadbuddy.render import repair
from scadbuddy.render.repair import RepairReport
from scadbuddy.slicing.models import TransferUrl
from scadbuddy.workflows.mesh_repair import (
    CHILD_STOPPED,
    ChildFailedError,
    ChildStoppedError,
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


async def test_a_child_past_its_time_is_stopped_and_reports_nothing(tmp_path: Path) -> None:
    source = tmp_path / "source.3mf"
    source.write_bytes(_with_speck(tmp_path))
    with pytest.raises(ChildStoppedError, match="ran past its"):
        await repair_in_child(source, tmp_path / "repaired.3mf", timeout=0.001)
    assert not (tmp_path / "repaired.3mf").exists()


async def test_a_stopped_child_fails_the_activity_with_no_retry(tmp_path: Path) -> None:
    """No report says the file was looked at, so nothing records it as repaired or as
    too large; the caller asks again when it tries again."""
    payload = _with_speck(tmp_path)

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.method == "GET", "a stopped repair writes nothing"
        return httpx.Response(200, content=payload)

    activities = MeshRepairActivities(
        timeout=0.001, http=lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))
    )
    with pytest.raises(ApplicationError) as stopped:
        await activities.run(_input())
    assert (stopped.value.type, stopped.value.non_retryable) == (CHILD_STOPPED, True)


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


UPLOAD = "https://api.test/api/v1/internal/blobs/pending-1"
READ = "https://api.test/api/v1/internal/blobs/mesh-repair-x"
EXPIRES = "2026-12-10T12:00:00Z"


class _Api:
    """The API's mesh repair routes, as `CrudClient.request` answers them, and the
    internal blob route its URLs name, as the worker's own client reaches it."""

    def __init__(self, repaired: bytes, report: RepairReport, *, runs: int = 2) -> None:
        self.repaired = repaired
        self.report = report
        self.runs = runs
        self.written: bytes | None = None
        self.held: bytes | None = None
        self.calls: list[str] = []
        self.put_answer = 204

    def _status(self) -> dict[str, Any]:
        if self.held is None:
            return {"state": "missing"}
        if self.runs > 0:
            self.runs -= 1
            return {"state": "running"}
        return {"state": "done", "report": self.report.model_dump(mode="json")}

    async def request(self, method: str, path: str, **sent: Any) -> httpx.Response:
        assert "content" not in sent, "no CRUD route carries a file"
        self.calls.append(f"{method} {path.rsplit('/', 1)[-1].split('?')[0][-6:]}")
        if path.endswith("/upload"):
            url = {"url": UPLOAD, "headers": {"X-ScadBuddy-Transfer": "t"}, "expires_at": EXPIRES}
            return httpx.Response(200, json={"url": url, "pending_key": "pending-1"})
        if method == "PUT":
            assert self.written is not None
            assert sent["json"] == {"pending_key": "pending-1", "size": len(self.written)}
            self.held = self.written
            return httpx.Response(200, json=self._status())
        if path.endswith("/file"):
            url = {"url": READ, "headers": {"X-ScadBuddy-Transfer": "r"}, "expires_at": EXPIRES}
            return httpx.Response(200, json=url)
        return httpx.Response(200, json=self._status())

    def blobs(self, request: httpx.Request) -> httpx.Response:
        """The internal blob route."""
        self.calls.append(f"blob {request.method}")
        assert "Authorization" not in request.headers
        if request.method == "PUT":
            assert (str(request.url), request.headers["X-ScadBuddy-Transfer"]) == (UPLOAD, "t")
            if self.put_answer != 204:
                return httpx.Response(self.put_answer)
            self.written = request.content
            return httpx.Response(204)
        assert (str(request.url), request.headers["X-ScadBuddy-Transfer"]) == (READ, "r")
        return httpx.Response(200, content=self.repaired)


def _remote(api: Any, **options: Any) -> RemoteMeshRepairs:
    client: CrudClient = api
    if hasattr(api, "blobs"):
        options.setdefault(
            "http", lambda: httpx.AsyncClient(transport=httpx.MockTransport(api.blobs))
        )
    return RemoteMeshRepairs(client, **options)


async def test_the_print_worker_sends_the_file_only_when_the_api_lacks_it(
    tmp_path: Path,
) -> None:
    """It writes the file through an upload URL and names it; no CRUD route carries
    the file or the repaired file."""
    payload = _with_speck(tmp_path)
    report = RepairReport(changed=True)
    api = _Api(b"repaired", report)
    assert await _remote(api).repaired(payload) == (b"repaired", report)
    assert api.held == payload
    assert [call.split()[0] for call in api.calls] == [
        "GET",  # missing
        "POST",  # the upload URL
        "blob",  # the file, to the blob route
        "PUT",  # what was written: running
        "GET",  # running
        "GET",  # done
        "GET",  # the repaired file's URL
        "blob",  # the repaired file
    ]
    api.calls.clear()
    # The API holds it now, as after a print check's repair of the same file.
    assert await _remote(api).repaired(payload) == (b"repaired", report)
    assert [call.split()[0] for call in api.calls] == ["GET", "GET", "blob"]


async def test_a_file_the_blob_route_refuses_for_its_size_is_reported_not_repaired(
    tmp_path: Path,
) -> None:
    payload = _with_speck(tmp_path)
    api = _Api(b"", RepairReport(changed=True))
    api.put_answer = 413
    assert await _remote(api).repaired(payload) == (payload, RepairReport(skipped="too_large"))
    assert api.held is None


async def test_the_print_worker_fails_at_once_on_a_run_that_ended_without_a_result(
    tmp_path: Path,
) -> None:
    """The API answers such a run as the state `failed`, not as a 5xx the client
    retries: one read, then the error that fails the send's activity."""
    asked: list[str] = []

    class _Failed:
        async def request(self, method: str, path: str, **sent: Any) -> httpx.Response:
            asked.append(method)
            return httpx.Response(200, json={"state": "failed", "detail": "the child was stopped"})

    with pytest.raises(MeshRepairRunFailedError, match="the child was stopped") as failed:
        await _remote(_Failed()).repaired(_with_speck(tmp_path))
    assert isinstance(failed.value, repair.RepairUnavailableError)
    assert asked == ["GET"]


async def test_a_failed_write_of_the_file_is_an_error_that_names_no_url(tmp_path: Path) -> None:
    api = _Api(b"", RepairReport(changed=True))
    api.put_answer = 502
    with pytest.raises(MeshRepairTransferError) as failed:
        await _remote(api).repaired(_with_speck(tmp_path))
    assert "api.test" not in str(failed.value) and "502" in str(failed.value)
    assert isinstance(failed.value, repair.RepairUnavailableError)


async def test_the_print_worker_keeps_the_file_the_repair_left_as_found(tmp_path: Path) -> None:
    payload = _file(tmp_path, _box((10, 10, 10)))
    api = _Api(b"never read", RepairReport(), runs=0)
    api.held = payload
    assert await _remote(api).repaired(payload) == (payload, RepairReport())
    assert api.calls == ["GET " + hashlib.sha256(payload).hexdigest()[-6:]]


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

    # As a repair that could not be run (#10219), not as a CRUD error an activity
    # would fail on as an unexpected failure.
    with pytest.raises(repair.RepairUnavailableError, match="refused the repair"):
        await _remote(Failed()).repaired(b"file")


class _Source:
    is_sliced = False

    def __init__(self, payload: bytes) -> None:
        self._payload = payload

    async def fetched_3mf(self, client: object) -> bytes:
        return self._payload


class _Asked:
    repair_mesh = True


async def test_a_check_whose_repair_cannot_be_run_says_so_and_asks_again(
    tmp_path: Path,
) -> None:
    """The check answers with the file as found and `skipped: unavailable`, never a
    503, and keeps nothing: the next check asks the repairer again."""
    payload = _with_speck(tmp_path)
    asked: list[int] = []

    async def down(sent: bytes) -> tuple[bytes, RepairReport]:
        asked.append(len(sent))
        raise MeshRepairTransferError("the mesh repair's file could not be sent")

    source: Any = _Source(payload)
    repair.forget_repairs()
    previous = repair.use_repairer(lambda: down)
    try:
        for _ in range(2):
            checked = await print_run.check_repair(None, source, _Asked())
            assert checked == (
                RepairReport(
                    skipped="unavailable", detail="the mesh repair's file could not be sent"
                ),
                False,
                None,
            )
            assert RepairReport(skipped="unavailable").summary.startswith("not checked")
    finally:
        repair.use_repairer(previous)
        repair.forget_repairs()
    assert asked == [len(payload)] * 2
