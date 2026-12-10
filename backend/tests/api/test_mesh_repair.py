"""The mesh repair on the render worker's queue, kept in the blob store, and the print
worker's routes to it (#10190): `slicing/mesh_repair.py` `MeshRepairs`,
`workflows/mesh_repair.py` and area ``mesh-repairs`` of `api/crud_print.py`. The app's
in-process worker serves the repair's queue; the store is moto's S3."""

from __future__ import annotations

import base64
import hashlib
import io
import os
import time
import zipfile
from collections.abc import Iterator
from datetime import timedelta
from functools import partial
from pathlib import Path
from typing import Any

import httpx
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
from scadbuddy.slicing.transfer import PendingPut
from scadbuddy.store.content_models import content_index_key
from scadbuddy.workflows import mesh_repair
from tests.test_repair import _box, _file, _joined, _meshes

pytestmark = [pytest.mark.requires_postgres, pytest.mark.requires_temporal]

INTERNAL = "http://scadbuddy"


class _Routed(httpx.AsyncBaseTransport):
    """The API's internal URL goes to the test's app; any other URL (moto's presigned
    one) goes out."""

    def __init__(self, app: Any) -> None:
        self._app = httpx.ASGITransport(app=app)
        self._out = httpx.AsyncHTTPTransport()

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        inside = request.url.host == "scadbuddy"
        return await (self._app if inside else self._out).handle_async_request(request)


@pytest.fixture
def repair_client(
    settings: Settings, s3: S3Settings, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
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
        mesh_repair, "transfer_client", lambda: httpx.AsyncClient(transport=_Routed(app))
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


def test_a_status_read_of_a_running_repair_mints_no_upload(
    repair_client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Only a start mints the run's PUT; a poll joins the run."""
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

    monkeypatch.setattr(_slicing(repair_client), "transfers", lambda: transfers)
    monkeypatch.setattr(transfers, "mint_put", counted)
    for _ in range(60):
        if _call(repair_client, repairs.status, sha256).state == "done":
            break
        time.sleep(0.25)
    else:
        pytest.fail("the repair never ended")
    assert len(minted) == 1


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


def test_a_stopped_repair_is_answered_as_failed_and_not_started_again(
    repair_client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A poll after a stopped child must not run the repair again (the print worker's
    poll did, round after round): for `FAILED_HOLD` the file's callers get the failure
    and nothing is started. After it, the next caller starts one run."""
    payload = _with_speck(tmp_path, at=17)
    slicing = _slicing(repair_client)
    repairs = _repairs(repair_client)
    sha256 = _call(repair_client, repairs.hold, payload)
    children: list[Path] = []

    async def stopped(source: Path, repaired: Path, *, timeout: float) -> dict[str, Any]:
        children.append(source)
        raise mesh_repair.ChildStoppedError("the repair's child process ran past its time")

    monkeypatch.setattr(mesh_repair, "repair_in_child", stopped)
    first = _done(repair_client, slicing, sha256)
    assert first.state == "failed" and first.report is None
    assert first.detail is not None and "ran past its time" in first.detail
    assert len(children) == 1  # no retry of a stopped child

    # The print worker's poll, and a later check or send of the same file.
    for _ in range(3):
        again = _call(repair_client, crud_print.mesh_repair_status, sha256, slicing, 1.0)
        assert again.state == "failed"
    with pytest.raises(MeshRepairFailedError, match="ran past its time"):
        _call(repair_client, repairs.repaired, payload)
    assert len(children) == 1

    # Past the short hold a stopped child still answers.
    monkeypatch.setattr(mesh_repair_service, "TRANSIENT_HOLD", timedelta(0))
    assert _call(repair_client, crud_print.mesh_repair_status, sha256, slicing).state == "failed"
    assert len(children) == 1

    monkeypatch.setattr(mesh_repair_service, "FAILED_HOLD", timedelta(0))
    assert _done(repair_client, slicing, sha256).state == "failed"
    assert len(children) == 2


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
