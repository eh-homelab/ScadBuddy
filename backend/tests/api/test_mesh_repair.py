"""The mesh repair on the render worker's queue, kept in the blob store, and the print
worker's routes to it (#10190): `slicing/mesh_repair.py` `MeshRepairs`,
`workflows/mesh_repair.py` and area ``mesh-repairs`` of `api/crud_print.py`. The app's
in-process worker serves the repair's queue; the store is moto's S3. The repair's
activity reaches the store and nothing under the API's internal URL, as the render
worker's pod does (`_AsTheRenderPod`, #10217)."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import os
import threading
import time
import zipfile
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from functools import partial
from pathlib import Path
from typing import Any

import httpx
import psycopg
import pytest
from fastapi.testclient import TestClient
from temporalio.common import RetryPolicy

from scadbuddy.api import crud_print
from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.api.limits import MAX_TEXT_BODY_BYTES
from scadbuddy.bambuddy.send import Target, laid_out_for
from scadbuddy.core.problems import ApiError
from scadbuddy.core.settings import Settings
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.render import repair
from scadbuddy.render.plate import DEFAULT_PLATE
from scadbuddy.slicing import mesh_repair as mesh_repair_service
from scadbuddy.slicing.component import SLICING, Slicing
from scadbuddy.slicing.mesh_repair import (
    KIND,
    REPORT_META,
    MeshRepairFailedError,
    MeshRepairs,
    MeshRepairStatus,
    repaired_key,
)
from scadbuddy.slicing.transfer import PendingPut, TransferRecordError
from scadbuddy.store.content_models import BlobRef, content_index_key
from scadbuddy.workflows import mesh_repair
from tests.test_repair import _box, _file, _joined, _meshes

pytestmark = [pytest.mark.requires_postgres, pytest.mark.requires_temporal]

INTERNAL = "http://scadbuddy"


class _AsTheRenderPod(httpx.AsyncBaseTransport):
    """What the repair's activity reaches from the render worker's pod: the store (moto's
    presigned URL) and no route under the API's internal URL, which prod's NetworkPolicy
    `scadbuddy-render-egress` drops (it admits the pod to the CRUD port only; #10217,
    measured 2026-12-10). A request there times out, as it did on prod."""

    def __init__(self) -> None:
        self._out = httpx.AsyncHTTPTransport()
        self.refused: list[str] = []

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        if request.url.host == httpx.URL(INTERNAL).host:
            self.refused.append(f"{request.method} {request.url.path}")
            raise httpx.ConnectTimeout("the render pod reaches no route under the internal URL")
        return await self._out.handle_async_request(request)


@pytest.fixture
def render_pod() -> _AsTheRenderPod:
    return _AsTheRenderPod()


@pytest.fixture
def repair_client(
    settings: Settings,
    s3: S3Settings,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    render_pod: _AsTheRenderPod,
) -> Iterator[TestClient]:
    kek = tmp_path / "kek"
    kek.write_text(base64.b64encode(os.urandom(32)).decode())
    app = create_app(
        settings.model_copy(
            update={
                "store_backend": "s3",
                "store_s3_endpoint": s3.endpoint,
                "store_s3_bucket": s3.bucket,
                "store_s3_prefix": s3.prefix,
                "store_s3_access_key_id": s3.access_key_id,
                "store_s3_secret_access_key": s3.secret_access_key,
                "secret_key_file": kek,
                "api_internal_url": INTERNAL,
            }
        )
    )
    monkeypatch.setattr(
        mesh_repair, "transfer_client", lambda: httpx.AsyncClient(transport=render_pod)
    )
    repair.forget_repairs()
    with TestClient(app) as client:
        yield client
    repair.forget_repairs()


def _call(client: TestClient, function: Any, *args: Any) -> Any:
    assert client.portal is not None
    return client.portal.call(function, *args)


def _slicing(client: TestClient) -> Slicing:
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    found: Slicing = state.components.get(SLICING)
    return found


def _repairs(client: TestClient) -> MeshRepairs:
    return _slicing(client).mesh_repairs()


def _with_speck(tmp_path: Path, at: float = 15) -> bytes:
    """A box and a speck. A run's id is the file's sha256 in a namespace the tests
    share, so a test whose run fails takes a file of its own (``at``)."""
    return _file(tmp_path, _joined(_box((10, 10, 10)), _box((0.1, 0.1, 0.1), at=(at, 0, 0))))


def test_a_file_is_repaired_on_the_render_queue_and_kept_in_the_store(
    repair_client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = _with_speck(tmp_path)
    sha256 = hashlib.sha256(payload).hexdigest()
    repairs = _repairs(repair_client)
    here: list[int] = []
    monkeypatch.setattr(repair, "repair_3mf", lambda data: here.append(len(data)))

    repaired, report = _call(repair_client, repairs.repaired, payload)

    assert here == []  # in the activity's child process, never in this one
    assert report.summary == "1 loose piece removed"
    assert [len(mesh.faces) for mesh in _meshes(repaired)] == [12]
    content = _slicing(repair_client).core.store.content
    assert content is not None
    record = _call(repair_client, content.stat, repaired_key(sha256))
    assert record is not None
    assert record.ref.sha256 == hashlib.sha256(repaired).hexdigest()
    assert record.meta[REPORT_META]["changed"] is True

    # Any replica reads the record: no second run, no Temporal.
    def no_temporal() -> Any:
        raise AssertionError("a kept repair starts no run")

    monkeypatch.setattr(repairs, "_temporal", no_temporal)
    assert _call(repair_client, repairs.repaired, payload) == (repaired, report)
    assert _call(repair_client, repairs.status, sha256).state == "done"


def test_the_send_lays_out_the_file_the_render_queue_repaired(
    repair_client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = _with_speck(tmp_path)
    assert repair.repairer() is not None
    monkeypatch.setattr(repair, "repair_3mf", lambda data: pytest.fail("repaired in the API"))
    laid = _call(repair_client, laid_out_for, payload, Target(DEFAULT_PLATE, repair=True))
    assert [len(mesh.faces) for mesh in _meshes(laid)] == [12]


def test_a_file_left_as_found_is_recorded_as_its_own_repair(
    repair_client: TestClient, tmp_path: Path
) -> None:
    payload = _file(tmp_path, _box((10, 10, 10)))
    sha256 = hashlib.sha256(payload).hexdigest()
    repairs = _repairs(repair_client)
    repaired, report = _call(repair_client, repairs.repaired, payload)
    assert repaired == payload and report.changed is False
    content = _slicing(repair_client).core.store.content
    assert content is not None
    record = _call(repair_client, content.stat, repaired_key(sha256))
    source = _call(repair_client, content.stat, content_index_key(KIND, sha256))
    assert record is not None and source is not None
    assert record.ref.backend_id == source.ref.backend_id


def test_a_repair_whose_record_was_swept_runs_again(
    repair_client: TestClient, tmp_path: Path
) -> None:
    payload = _with_speck(tmp_path)
    sha256 = hashlib.sha256(payload).hexdigest()
    repairs = _repairs(repair_client)
    first = _call(repair_client, repairs.repaired, payload)
    content = _slicing(repair_client).core.store.content
    assert content is not None
    _call(repair_client, content.delete, repaired_key(sha256))
    assert _call(repair_client, repairs.read, sha256) is None
    assert _call(repair_client, repairs.repaired, payload) == first


def test_a_repair_that_cannot_be_started_is_an_error_not_the_file_as_found(
    repair_client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repairs = _repairs(repair_client)

    def down() -> Any:
        raise OSError("temporal is down")

    monkeypatch.setattr(repairs, "_temporal", down)
    with pytest.raises(MeshRepairFailedError) as failed:
        _call(repair_client, repairs.repaired, _with_speck(tmp_path))
    assert failed.value.status == 503


def _padded(payload: bytes, size: int) -> bytes:
    """``payload`` (a 3MF) with one more stored entry of random bytes, so the file is
    over ``size`` bytes."""
    held = io.BytesIO(payload)
    with zipfile.ZipFile(held, "a", zipfile.ZIP_STORED) as archive:
        archive.writestr("Metadata/padding.bin", os.urandom(size))
    return held.getvalue()


def _written(client: TestClient, put: PendingPut, payload: bytes) -> httpx.Response:
    """``payload`` sent to an upload URL as the print worker sends it: through the
    app's own middleware, with the URL's header and no service credential."""
    path = put.url.url.removeprefix(INTERNAL)
    answered: httpx.Response = client.put(path, content=payload, headers=put.url.headers)
    return answered


def _done(client: TestClient, slicing: Slicing, sha256: str) -> MeshRepairStatus:
    status: MeshRepairStatus = _call(client, crud_print.mesh_repair_status, sha256, slicing)
    for _ in range(30):
        if status.state != "running":
            break
        status = _call(client, crud_print.mesh_repair_status, sha256, slicing, 5.0)
    return status


def test_the_print_workers_routes_follow_one_file_to_its_repaired_file(
    repair_client: TestClient, tmp_path: Path
) -> None:
    payload = _with_speck(tmp_path)
    sha256 = hashlib.sha256(payload).hexdigest()
    slicing = _slicing(repair_client)
    call = partial(_call, repair_client)

    assert call(crud_print.mesh_repair_status, sha256, slicing).state == "missing"
    with pytest.raises(ApiError) as no_record:
        call(crud_print.mesh_repair_file, sha256, slicing)
    assert no_record.value.status == 404

    put = call(crud_print.mesh_repair_upload, sha256, slicing)
    named = crud_print.MeshRepairSource(pending_key=put.pending_key, size=len(payload))
    with pytest.raises(ApiError) as nothing_written:
        call(crud_print.mesh_repair_source, sha256, named, slicing)
    assert nothing_written.value.status == 422
    assert _written(repair_client, put, payload).status_code == 204
    with pytest.raises(ApiError) as not_the_file:
        call(crud_print.mesh_repair_source, "0" * 64, named, slicing)
    assert not_the_file.value.status == 422

    started = call(crud_print.mesh_repair_source, sha256, named, slicing)
    assert started.state in {"running", "done"}
    answered = _done(repair_client, slicing, sha256)
    assert answered.state == "done" and answered.report is not None
    assert answered.report.summary == "1 loose piece removed"
    url = call(crud_print.mesh_repair_file, sha256, slicing)
    read = repair_client.get(url.url.removeprefix(INTERNAL), headers=url.headers)
    assert read.status_code == 200
    assert [len(mesh.faces) for mesh in _meshes(read.content)] == [12]

    with pytest.raises(ApiError) as bad_name:
        call(crud_print.mesh_repair_status, "../etc", slicing)
    assert bad_name.value.status == 404


def test_a_file_over_the_text_body_cap_reaches_the_repair(
    repair_client: TestClient, tmp_path: Path
) -> None:
    """The worker's file goes to the internal blob route, which has its own size limit
    in the app's `BodySizeGate` (`api/internal_blobs.py` `PUT_ROUTE_LIMIT`); a route
    without one refuses a body over `MAX_TEXT_BODY_BYTES` with 413 (#10190: prod's
    file was over it)."""
    payload = _padded(_with_speck(tmp_path), MAX_TEXT_BODY_BYTES + 1024)
    sha256 = hashlib.sha256(payload).hexdigest()
    slicing = _slicing(repair_client)
    call = partial(_call, repair_client)

    put = call(crud_print.mesh_repair_upload, sha256, slicing)
    assert _written(repair_client, put, payload).status_code == 204
    named = crud_print.MeshRepairSource(pending_key=put.pending_key, size=len(payload))
    call(crud_print.mesh_repair_source, sha256, named, slicing)
    answered = _done(repair_client, slicing, sha256)
    assert answered.state == "done" and answered.report is not None
    assert answered.report.summary == "1 loose piece removed"


def test_the_repair_is_handed_no_url_under_the_apis_internal_url(
    repair_client: TestClient,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    render_pod: _AsTheRenderPod,
) -> None:
    """#10217: the API minted the repaired file's PUT under ``SCADBUDDY_API_INTERNAL_URL``,
    a port the render worker's pod is not admitted to, so every attempt on prod failed.
    The run's input names the store only, the API mints no upload for a run, and a changed
    file is repaired and recorded with every request to the internal URL refused."""
    payload = _with_speck(tmp_path)
    repairs = _repairs(repair_client)
    sha256 = _call(repair_client, repairs.hold, payload)
    transfers = _slicing(repair_client).transfers()
    minted: list[str] = []
    mint = transfers.mint_put

    def counted(*args: Any) -> PendingPut:
        put = mint(*args)
        minted.append(put.pending_key)
        return put

    client = repairs._temporal()
    started: list[mesh_repair.MeshRepairInput] = []
    start = client.start_activity

    async def recorded(activity: str, given: Any, **named: Any) -> Any:
        started.append(given)
        return await start(activity, given, **named)

    monkeypatch.setattr(_slicing(repair_client), "transfers", lambda: transfers)
    monkeypatch.setattr(transfers, "mint_put", counted)
    monkeypatch.setattr(repairs, "_temporal", lambda: client)
    monkeypatch.setattr(client, "start_activity", recorded)
    for _ in range(60):
        status = _call(repair_client, repairs.status, sha256)
        if status.state == "done":
            break
        time.sleep(0.25)
    else:
        pytest.fail("the repair never ended")
    assert status.report is not None and status.report.changed is True
    assert minted == []
    [given] = started
    assert set(type(given).model_fields) == {"source"}
    assert not given.source.url.startswith(INTERNAL)
    assert render_pod.refused == []


def test_each_replica_reads_the_start_of_the_one_run(
    repair_client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10194: the start that a print check answers is the run's own (the Standalone
    Activity's schedule time), so a replica that joins the run later, or a dialog
    opened again, counts from the same time."""
    payload = _with_speck(tmp_path)
    repairs = _repairs(repair_client)
    sha256 = _call(repair_client, repairs.hold, payload)
    release = threading.Event()
    child = mesh_repair.repair_in_child

    async def held(*args: Any, **named: Any) -> Any:
        while not release.is_set():
            await asyncio.sleep(0.02)
        return await child(*args, **named)

    monkeypatch.setattr(mesh_repair, "repair_in_child", held)
    before = datetime.now(UTC)
    try:
        assert _call(repair_client, repairs.status, sha256).state == "running"
        here = repair.started_at(sha256)
        assert here is not None and before <= here <= datetime.now(UTC)

        # Another replica knows nothing of the start: it joins the run and reads it.
        repair.forget_repairs()
        assert repair.started_at(sha256) is None
        time.sleep(0.3)
        assert _call(repair_client, repairs.status, sha256).state == "running"
        joined = repair.started_at(sha256)
        handle = repairs._temporal().get_activity_handle(
            mesh_repair.mesh_repair_id(sha256, repair.REPAIR_VERSION)
        )
        assert joined == _call(repair_client, handle.describe).schedule_time
        # The run's start, not the time of the join.
        assert abs((joined - here).total_seconds()) < 0.3
    finally:
        release.set()
    assert _call(repair_client, partial(repairs.status, sha256, wait=60.0)).state == "done"


def test_a_run_that_ended_with_no_waiter_is_read_not_run_again(
    repair_client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = _with_speck(tmp_path)
    repairs = _repairs(repair_client)
    sha256 = _call(repair_client, repairs.hold, payload)
    # A start nobody waits on: its end writes no record.
    assert _call(repair_client, repairs.status, sha256).state in {"running", "done"}
    handle = repairs._temporal().get_activity_handle(
        mesh_repair.mesh_repair_id(sha256, repair.REPAIR_VERSION)
    )
    _call(repair_client, handle.result)

    def no_start(*args: Any, **named: Any) -> Any:
        raise AssertionError("an ended run was started again")

    client = repairs._temporal()
    monkeypatch.setattr(repairs, "_temporal", lambda: client)
    monkeypatch.setattr(client, "start_activity", no_start)
    status = _call(repair_client, repairs.status, sha256)
    assert status.state == "done" and status.report is not None
    assert status.report.summary == "1 loose piece removed"


def test_the_routes_refuse_a_deployment_with_no_internal_url(
    repair_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    slicing = _slicing(repair_client)
    transfers = slicing.transfers()
    monkeypatch.setattr(slicing, "transfers", lambda: transfers)
    monkeypatch.setattr(transfers, "internal_base_url", None)
    with pytest.raises(ApiError) as refused:
        _call(repair_client, crud_print.mesh_repair_status, "0" * 64, slicing)
    assert (refused.value.status, refused.value.extensions["reason"]) == (503, "not_configured")


@pytest.mark.parametrize(
    ("failure", "said", "at"),
    [
        (
            mesh_repair.ChildStoppedError("the repair's child process ran past its time"),
            "ran past its time",
            17,
        ),
        (
            mesh_repair.KeepRefusedError("the repaired file is larger than the store takes"),
            "larger than the store takes",
            21,
        ),
    ],
    ids=["stopped child", "keep refused"],
)
def test_a_stopped_repair_is_answered_as_failed_and_not_started_again(
    repair_client: TestClient,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    failure: Exception,
    said: str,
    at: float,
) -> None:
    """A poll after a failure the next run would repeat (`_SAME_AGAIN`: a stopped
    child, a repaired file the store refuses for its size) must not run the repair
    again (the print worker's poll did, round after round): for `FAILED_HOLD` the
    file's callers get the failure and nothing is started. After it, the next caller
    starts one run."""
    payload = _with_speck(tmp_path, at=at)
    slicing = _slicing(repair_client)
    repairs = _repairs(repair_client)
    sha256 = _call(repair_client, repairs.hold, payload)
    children: list[Path] = []

    async def stopped(source: Path, repaired: Path, *, timeout: float) -> dict[str, Any]:
        children.append(source)
        raise failure

    monkeypatch.setattr(mesh_repair, "repair_in_child", stopped)
    first = _done(repair_client, slicing, sha256)
    assert first.state == "failed" and first.report is None
    assert first.detail is not None and said in first.detail
    assert len(children) == 1  # no retry of such a failure

    # The print worker's poll, and a later check or send of the same file.
    for _ in range(3):
        again = _call(repair_client, crud_print.mesh_repair_status, sha256, slicing, 1.0)
        assert again.state == "failed"
    with pytest.raises(MeshRepairFailedError, match=said):
        _call(repair_client, repairs.repaired, payload)
    assert len(children) == 1

    # Past the short hold the failure still answers.
    monkeypatch.setattr(mesh_repair_service, "TRANSIENT_HOLD", timedelta(0))
    assert _call(repair_client, crud_print.mesh_repair_status, sha256, slicing).state == "failed"
    assert len(children) == 1

    # Past the long hold the next caller starts one run. The holds are put back before
    # the polls, or a poll after that run's end would start one more.
    monkeypatch.setattr(mesh_repair_service, "FAILED_HOLD", timedelta(0))
    _call(repair_client, crud_print.mesh_repair_status, sha256, slicing)
    monkeypatch.setattr(mesh_repair_service, "TRANSIENT_HOLD", timedelta(minutes=1))
    monkeypatch.setattr(mesh_repair_service, "FAILED_HOLD", timedelta(minutes=10))
    assert _done(repair_client, slicing, sha256).state == "failed"
    assert len(children) == 2


CHANGED = {"changed": True}
FOUND = {"changed": False}


def _put(client: TestClient, kind: Any, payload: bytes) -> BlobRef:
    """``payload`` stored as a ``kind`` blob, as its writer stores it."""
    content = _slicing(client).core.store.content
    assert content is not None
    ref: BlobRef = _call(
        client,
        partial(content.put, kind, payload, name="a.3mf", scope=mesh_repair.SCOPE),
    )
    return ref


def _recorded(client: TestClient, sha256: str, output: mesh_repair.MeshRepairOutput) -> Any:
    """The API's record of ``output`` as the repair of the held file with ``sha256``, from
    a run scheduled now."""
    return _call(client, _repairs(client)._keep, sha256, output, datetime.now(UTC))


def _aged(pg_conninfo: str, key: str) -> None:
    with psycopg.connect(pg_conninfo, autocommit=True) as conn:
        aged = conn.execute(
            "UPDATE store_blobs SET touched_at = now() - interval '1 hour' WHERE key = %s", (key,)
        )
        assert aged.rowcount == 1


def test_an_output_that_names_half_a_file_is_not_recorded(
    repair_client: TestClient, tmp_path: Path
) -> None:
    """The worker runs beside template Python: its output is checked whole (#10217)."""
    sha256 = _call(repair_client, _repairs(repair_client).hold, _with_speck(tmp_path))
    kept = _put(repair_client, mesh_repair.REPAIRED_KIND, b"a repaired file")
    for report, named, size in (
        (CHANGED, kept.sha256, None),
        (CHANGED, None, kept.size),
        (CHANGED, None, None),  # a changed file that names none: not the file as found
        (FOUND, kept.sha256, kept.size),
        (FOUND, kept.sha256, None),
    ):
        output = mesh_repair.MeshRepairOutput(report=report, sha256=named, size=size)
        with pytest.raises(TransferRecordError, match="does not name one repaired file"):
            _recorded(repair_client, sha256, output)
    assert _call(repair_client, _repairs(repair_client).read, sha256) is None


def test_an_output_with_another_size_is_not_recorded(
    repair_client: TestClient, tmp_path: Path
) -> None:
    sha256 = _call(repair_client, _repairs(repair_client).hold, _with_speck(tmp_path))
    kept = _put(repair_client, mesh_repair.REPAIRED_KIND, b"a repaired file")
    output = mesh_repair.MeshRepairOutput(report=CHANGED, sha256=kept.sha256, size=kept.size + 1)
    with pytest.raises(TransferRecordError, match="bytes"):
        _recorded(repair_client, sha256, output)
    assert _call(repair_client, _repairs(repair_client).read, sha256) is None


def test_a_blob_the_run_did_not_keep_is_not_recorded_as_its_repair(
    repair_client: TestClient, tmp_path: Path, pg_conninfo: str
) -> None:
    """A worker cannot have the API hand a caller a blob by naming its SHA-256: not a
    blob of the slicer's kind (another caller's sliced file), and not a repaired file
    that only an earlier run kept. The same file kept by this run is recorded."""
    repairs = _repairs(repair_client)
    sha256 = _call(repair_client, repairs.hold, _with_speck(tmp_path))

    sliced = _put(repair_client, KIND, b"another caller's sliced file")
    named = mesh_repair.MeshRepairOutput(report=CHANGED, sha256=sliced.sha256, size=sliced.size)
    with pytest.raises(TransferRecordError, match="is not stored"):
        _recorded(repair_client, sha256, named)

    earlier = _put(repair_client, mesh_repair.REPAIRED_KIND, b"an earlier run's repaired file")
    key = content_index_key(mesh_repair.REPAIRED_KIND, earlier.sha256)
    _aged(pg_conninfo, key)
    named = mesh_repair.MeshRepairOutput(report=CHANGED, sha256=earlier.sha256, size=earlier.size)
    with pytest.raises(TransferRecordError, match="was not kept by this run"):
        _recorded(repair_client, sha256, named)
    assert _call(repair_client, repairs.read, sha256) is None

    # This run keeps the same bytes: the put writes the row again.
    _put(repair_client, mesh_repair.REPAIRED_KIND, b"an earlier run's repaired file")
    _recorded(repair_client, sha256, named)
    read = _call(repair_client, repairs.read, sha256)
    assert read is not None and read[0] == b"an earlier run's repaired file"


def test_the_repaired_file_is_a_blob_of_its_own_kind(
    repair_client: TestClient, tmp_path: Path
) -> None:
    # A file of its own: the run of `_with_speck`'s file may be one a test above failed.
    payload = _file(tmp_path, _joined(_box((12, 10, 10)), _box((0.1, 0.1, 0.1), at=(17, 0, 0))))
    sha256 = hashlib.sha256(payload).hexdigest()
    repaired, report = _call(repair_client, _repairs(repair_client).repaired, payload)
    assert report.changed is True
    content = _slicing(repair_client).core.store.content
    assert content is not None
    record = _call(repair_client, content.stat, repaired_key(sha256))
    assert record is not None and record.ref.kind == mesh_repair.REPAIRED_KIND
    assert record.ref.sha256 == hashlib.sha256(repaired).hexdigest()
    assert _call(repair_client, content.stat, content_index_key(KIND, record.ref.sha256)) is None


def test_a_run_that_failed_for_another_reason_is_held_for_the_short_time_only(
    repair_client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failed child (not a stopped one) could pass on a later run: past
    `TRANSIENT_HOLD` the next caller starts the repair again, inside `FAILED_HOLD`."""
    payload = _with_speck(tmp_path, at=19)
    slicing = _slicing(repair_client)
    sha256 = _call(repair_client, _repairs(repair_client).hold, payload)
    children: list[Path] = []
    real = mesh_repair.repair_in_child

    async def failing(source: Path, repaired: Path, *, timeout: float) -> dict[str, Any]:
        children.append(source)
        raise mesh_repair.ChildFailedError("the repair's child process failed")

    monkeypatch.setattr(mesh_repair, "RETRY", RetryPolicy(maximum_attempts=1))
    monkeypatch.setattr(mesh_repair_service, "RETRY", RetryPolicy(maximum_attempts=1))
    monkeypatch.setattr(mesh_repair, "repair_in_child", failing)
    assert _done(repair_client, slicing, sha256).state == "failed"
    assert _call(repair_client, crud_print.mesh_repair_status, sha256, slicing).state == "failed"
    assert len(children) == 1

    monkeypatch.setattr(mesh_repair_service, "TRANSIENT_HOLD", timedelta(0))
    monkeypatch.setattr(mesh_repair, "repair_in_child", real)
    again = _done(repair_client, slicing, sha256)
    assert again.state == "done" and again.report is not None
    assert again.report.summary == "1 loose piece removed"
