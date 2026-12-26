"""The mesh repair off the caller's process (#10190): the child process, the activity's
read and its keeping of the repaired file (`workflows/mesh_repair.py`, #10217) and the
print worker's client (`crud/print.py` `RemoteMeshRepairs`)."""

from __future__ import annotations

import hashlib
from datetime import timedelta
from pathlib import Path
from typing import Any, cast

import httpx
import pytest
from pydantic import ValidationError
from temporalio.client import Client
from temporalio.exceptions import ApplicationError

from scadbuddy.bambuddy import print_run
from scadbuddy.core.heartbeat import HEARTBEAT_EVERY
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
from scadbuddy.store.api_uploads import API_UPLOAD_KINDS, ApiUploads
from scadbuddy.workflows import mesh_check
from scadbuddy.workflows import mesh_repair as mesh_repair_module
from scadbuddy.workflows.mesh_repair import (
    CHILD_STOPPED,
    HEARTBEAT_TIMEOUT,
    KEEP_REFUSED,
    ChildFailedError,
    ChildStoppedError,
    KeepFailedError,
    MeshRepairActivities,
    MeshRepairInput,
    TransferFailedError,
    UploadedRepairs,
    mesh_repair_worker,
    repair_in_child,
)
from tests.support.blob_core import Core, problem
from tests.test_repair import _box, _file, _joined, _meshes

EXPIRES = "2099-01-01T00:00:00Z"
SOURCE = "https://store.example/source.3mf?X-Amz-Signature=secret-signature"


class _Kept:
    """`RepairedFiles` that keeps what it is given; ``refusal`` fails `ready`."""

    def __init__(self, refusal: str | None = None) -> None:
        self.refusal = refusal
        self.asked = 0
        self.files: list[tuple[bytes, str, int]] = []

    async def ready(self) -> None:
        self.asked += 1
        if self.refusal is not None:
            raise KeepFailedError(self.refusal)

    async def keep(self, repaired: Path, *, sha256: str, size: int) -> None:
        self.files.append((repaired.read_bytes(), sha256, size))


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
        _Kept(),
        timeout=0.001,
        http=lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler)),
    )
    with pytest.raises(ApplicationError) as stopped:
        await activities.run(_input())
    assert (stopped.value.type, stopped.value.non_retryable) == (CHILD_STOPPED, True)


def test_several_heartbeats_land_in_each_timeout_window(monkeypatch: pytest.MonkeyPatch) -> None:
    """#6920: at the SDK's default one heartbeat lands in each window, near its end, and an
    attempt whose worker is alive times out on one that Temporal records late."""
    asked: list[dict[str, Any]] = []
    monkeypatch.setattr(
        mesh_repair_module, "Worker", lambda _client, **options: asked.append(options)
    )
    mesh_repair_worker(cast(Client, None), "render", MeshRepairActivities(None))
    throttle = asked[0]["max_heartbeat_throttle_interval"]
    assert throttle * 3 <= min(HEARTBEAT_TIMEOUT, mesh_check.HEARTBEAT_TIMEOUT)
    assert timedelta(seconds=HEARTBEAT_EVERY) <= throttle


async def test_a_child_that_fails_is_an_error_to_try_again(tmp_path: Path) -> None:
    with pytest.raises(ChildFailedError, match="exited 1"):
        await repair_in_child(tmp_path / "no-such.3mf", tmp_path / "repaired.3mf")


def _input() -> MeshRepairInput:
    return MeshRepairInput(
        source=TransferUrl.model_validate({"url": SOURCE, "expires_at": EXPIRES})
    )


def _activities(handler: Any, repaired: Any = None) -> MeshRepairActivities:
    return MeshRepairActivities(
        repaired or _Kept(),
        http=lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler)),
    )


def _serves(payload: bytes, requests: list[httpx.Request] | None = None) -> Any:
    """The store's answer to the read of the file to repair, and to nothing else."""

    def handler(request: httpx.Request) -> httpx.Response:
        if requests is not None:
            requests.append(request)
        assert (request.method, str(request.url)) == ("GET", SOURCE)
        return httpx.Response(200, content=payload)

    return handler


async def test_the_activity_reads_the_file_and_keeps_the_repaired_one(tmp_path: Path) -> None:
    kept = _Kept()
    output = await _activities(_serves(_with_speck(tmp_path)), kept).run(_input())
    [(body, sha256, size)] = kept.files
    assert (output.sha256, output.size) == (sha256, size)
    assert (sha256, size) == (hashlib.sha256(body).hexdigest(), len(body))
    assert [len(mesh.faces) for mesh in _meshes(body)] == [12]
    assert RepairReport.model_validate(output.report).summary == "1 loose piece removed"


async def test_the_activity_keeps_nothing_for_a_file_left_as_found(tmp_path: Path) -> None:
    kept = _Kept()
    output = await _activities(_serves(_file(tmp_path, _box((10, 10, 10)))), kept).run(_input())
    assert kept.files == []
    assert (output.sha256, output.size) == (None, None)
    assert output.report["changed"] is False


async def test_an_attempt_that_cannot_keep_its_file_ends_before_the_read_and_the_repair(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10217: on prod each attempt repaired the file for a minute, then waited out a
    60 s connect timeout on a route its pod cannot reach. The attempt asks first."""
    requests: list[httpx.Request] = []

    async def no_child(*args: Any, **named: Any) -> dict[str, Any]:
        raise AssertionError("the repair ran")

    monkeypatch.setattr("scadbuddy.workflows.mesh_repair.repair_in_child", no_child)
    for repaired in (_Kept("the API takes no repaired file now"), None):
        activities = MeshRepairActivities(
            repaired,
            http=lambda: httpx.AsyncClient(
                transport=httpx.MockTransport(_serves(_with_speck(tmp_path), requests))
            ),
        )
        with pytest.raises(KeepFailedError):
            await activities.run(_input())
    assert requests == []


class _Bound(ApiUploads):
    """`ApiUploads` as a worker that serves its upload runs holds it (`ApiUploads.bind`),
    with no Temporal: enough for `check`, which starts no run."""

    def __init__(self, core: Core, spool: Path) -> None:
        super().__init__(core.crud(), spool, store=core.store())
        self._client = cast(Client, object())


async def test_the_render_worker_asks_core_for_an_upload_before_any_work(
    tmp_path: Path,
) -> None:
    """The render worker's way to keep a file is core's area blobs with its own credential
    (`tests.support.blob_core` asserts the bearer), never a URL the API minted."""
    core = Core()
    requests: list[httpx.Request] = []
    activities = _activities(
        _serves(_file(tmp_path, _box((10, 10, 10))), requests),
        UploadedRepairs(_Bound(core, tmp_path / "spool")),
    )
    output = await activities.run(_input())
    assert output.report["changed"] is False
    assert [(begin["kind"], begin["size"]) for begin in core.begins] == [("repaired", 0)]
    assert core.puts == [] and core.commits == 0  # the asked upload is never used
    assert len(requests) == 1


@pytest.mark.parametrize(
    "answers",
    [
        [problem(422, "kind_not_allowed")],  # a core older than this worker
        [problem(403, "wrong_caller")],  # a credential without crud.blobs
        [problem(503, "not_configured")],  # a store that takes no uploads
        [problem(507, "store_full") for _ in range(20)],
        [httpx.Response(502) for _ in range(20)],  # no API behind the port
    ],
)
async def test_a_core_that_takes_no_repaired_file_fails_the_attempt_before_the_read(
    tmp_path: Path, answers: list[httpx.Response]
) -> None:
    core = Core()
    core.begin_answers = list(answers)
    requests: list[httpx.Request] = []
    activities = _activities(
        _serves(_with_speck(tmp_path), requests),
        UploadedRepairs(_Bound(core, tmp_path / "spool")),
    )
    with pytest.raises(KeepFailedError) as failed:
        await activities.run(_input())
    assert requests == [] and core.puts == []
    assert "sig" not in str(failed.value) and failed.value.__cause__ is None


async def test_a_repaired_file_too_large_for_core_is_not_tried_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every attempt would make the same file, which core refuses at any time."""
    monkeypatch.setitem(API_UPLOAD_KINDS, "repaired", 16)
    core = Core()
    activities = _activities(
        _serves(_with_speck(tmp_path)), UploadedRepairs(_Bound(core, tmp_path / "spool"))
    )
    with pytest.raises(ApplicationError) as refused:
        await activities.run(_input())
    assert (refused.value.type, refused.value.non_retryable) == (KEEP_REFUSED, True)
    assert "upload_too_large" in str(refused.value) and core.puts == []


async def test_a_worker_with_no_upload_runs_keeps_no_file(tmp_path: Path) -> None:
    core = Core()
    uploads = UploadedRepairs(core.uploads(tmp_path / "spool"))  # never bound
    with pytest.raises(KeepFailedError, match="no_worker"):
        await uploads.ready()
    assert core.begins == []


def test_an_input_of_another_build_is_refused_whole() -> None:
    """An API that still mints a URL for the repaired file (#10200's) is not half read:
    the attempt fails, and no file is recorded as repaired from a run that wrote none."""
    source = {"url": SOURCE, "expires_at": EXPIRES}
    with pytest.raises(ValidationError) as refused:
        MeshRepairInput.model_validate(
            {"source": source, "result": source, "pending_key": "pending-1"}
        )
    assert "secret-signature" not in str(refused.value)


async def test_a_failed_transfer_never_names_its_url() -> None:
    def refused(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503)

    def unreachable(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(f"no route to {request.url}")

    for handler in (refused, unreachable):
        with pytest.raises(TransferFailedError, match="the read of the file to repair") as failed:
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
            assert checked == print_run.RepairChecked(
                report=RepairReport(
                    skipped="unavailable", detail="the mesh repair's file could not be sent"
                )
            )
            assert RepairReport(skipped="unavailable").summary.startswith("not checked")
    finally:
        repair.use_repairer(previous)
        repair.forget_repairs()
    assert asked == [len(payload)] * 2
