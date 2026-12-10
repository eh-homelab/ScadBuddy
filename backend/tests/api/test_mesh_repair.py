"""The mesh repair on the render worker's queue, kept in the blob store, and the print
worker's routes to it (#10190): `slicing/mesh_repair.py` `MeshRepairs`,
`workflows/mesh_repair.py` and area ``mesh-repairs`` of `api/crud_print.py`. The app's
in-process worker serves the repair's queue; the store is moto's S3."""

from __future__ import annotations

import base64
import hashlib
import os
from collections.abc import Iterator
from functools import partial
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from scadbuddy.api import crud_print
from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.bambuddy.send import Target, laid_out_for
from scadbuddy.core.problems import ApiError
from scadbuddy.core.settings import Settings
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.render import repair
from scadbuddy.render.plate import DEFAULT_PLATE
from scadbuddy.slicing.component import SLICING, Slicing
from scadbuddy.slicing.mesh_repair import (
    KIND,
    REPORT_META,
    MeshRepairFailedError,
    MeshRepairs,
    repaired_key,
)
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


def _with_speck(tmp_path: Path) -> bytes:
    return _file(tmp_path, _joined(_box((10, 10, 10)), _box((0.1, 0.1, 0.1), at=(15, 0, 0))))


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


class _Body:
    def __init__(self, payload: bytes) -> None:
        self._payload = payload

    async def stream(self) -> Any:
        yield self._payload[: len(self._payload) // 2]
        yield self._payload[len(self._payload) // 2 :]


def _sent(payload: bytes) -> Request:
    body: Any = _Body(payload)
    request: Request = body
    return request


def test_the_print_workers_routes_follow_one_file_to_its_repaired_file(
    repair_client: TestClient, tmp_path: Path
) -> None:
    payload = _with_speck(tmp_path)
    sha256 = hashlib.sha256(payload).hexdigest()
    slicing = _slicing(repair_client)
    call = partial(_call, repair_client)

    assert call(crud_print.mesh_repair_status, sha256, slicing).state == "missing"
    with pytest.raises(ApiError) as not_the_file:
        call(crud_print.mesh_repair_source, "0" * 64, _sent(payload), slicing)
    assert not_the_file.value.status == 422
    with pytest.raises(ApiError) as no_record:
        call(crud_print.mesh_repair_file, sha256, slicing)
    assert no_record.value.status == 404

    started = call(crud_print.mesh_repair_source, sha256, _sent(payload), slicing)
    assert started.state in {"running", "done"}
    state = started.state
    for _ in range(30):
        if state == "done":
            break
        state = call(crud_print.mesh_repair_status, sha256, slicing, 5.0).state
    answered = call(crud_print.mesh_repair_status, sha256, slicing)
    assert answered.state == "done" and answered.report is not None
    assert answered.report.summary == "1 loose piece removed"
    file = call(crud_print.mesh_repair_file, sha256, slicing)
    assert [len(mesh.faces) for mesh in _meshes(file.body)] == [12]

    with pytest.raises(ApiError) as bad_name:
        call(crud_print.mesh_repair_status, "../etc", slicing)
    assert bad_name.value.status == 404
