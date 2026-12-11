"""The mesh analysis on the render worker's queue (#10194): `slicing/mesh_analysis.py`
`MeshAnalyses`, `workflows/mesh_analysis.py`, and `POST /analyzers/run`, which answers
before a large file's mesh is measured. The app's in-process worker serves the
analysis's queue; the store is moto's S3."""

from __future__ import annotations

import asyncio
import base64
import os
import threading
import time
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from scadbuddy.analyzers.gather import GEOMETRY_PENDING
from scadbuddy.analyzers.repaired import forget_analyses
from scadbuddy.api import analyzers as analyzers_api
from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.core.settings import Settings
from scadbuddy.library import outputs as outputs_module
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.render import repair
from scadbuddy.render.geometry import analyze_3mf
from scadbuddy.slicing.component import SLICING
from scadbuddy.workflows import mesh_analysis, mesh_repair
from scadbuddy.workflows.mesh_repair import ChildStoppedError
from tests.api.test_analyzers import _geometry_input, _ids, _run, _speck_beside_a_cube
from tests.api.test_mesh_repair import INTERNAL, _AsTheRenderPod
from tests.api.test_send import make_output
from tests.support.saved_outputs import rewrite_model

pytestmark = [pytest.mark.requires_postgres, pytest.mark.requires_temporal]


@pytest.fixture
def client(
    model: str,
    settings: Settings,
    s3: S3Settings,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[TestClient]:
    """The app on a blob store, with an internal URL and a key to sign transfers with:
    its meshes are analysed on the render worker's queue. The worker's activities reach
    what a render pod reaches: the store, and no route under the internal URL
    (#10217)."""
    render_pod = _AsTheRenderPod()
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
    monkeypatch.setattr(
        mesh_analysis, "transfer_client", lambda: httpx.AsyncClient(transport=render_pod)
    )
    # This process's kept repairs and analyses are another test's.
    repair.forget_repairs()
    forget_analyses()
    with TestClient(app) as opened:
        yield opened
    repair.forget_repairs()
    forget_analyses()


class _Child:
    """`workflows/mesh_analysis.py` `analysis_in_child`, counted, and held while
    ``hold`` is set."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.calls: list[int] = []
        self.hold = threading.Event()
        self.fail: Exception | None = None
        self._real = mesh_analysis.analysis_in_child
        monkeypatch.setattr(mesh_analysis, "analysis_in_child", self)

    async def __call__(
        self, source: Path, plate: int, warnings: Sequence[str], **named: Any
    ) -> dict[str, Any]:
        self.calls.append(plate)
        while self.hold.is_set():
            await asyncio.sleep(0.02)
        if self.fail is not None:
            raise self.fail
        return await self._real(source, plate, warnings, **named)


def _not_here(*args: Any, **named: Any) -> Any:
    raise AssertionError("the API analysed a mesh in its own process")


def _until_measured(client: TestClient, output_id: str, **body: Any) -> Any:
    deadline = time.monotonic() + 60
    while True:
        report = _run(client, output_id, detail="advanced", **body)
        if not report["geometry_pending"]:
            return report
        assert time.monotonic() < deadline, "the mesh analysis never ended"
        time.sleep(0.1)


def test_the_checks_answer_before_a_long_mesh_analysis_and_read_it_later(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10194: the run starts the analysis on the render worker's queue, waits
    `RUN_GEOMETRY_WAIT_S` and answers `geometry_pending` with the rest of the report.
    The analysis runs on, once, and a later run reads it. The API's process analyses
    nothing."""
    output_id = make_output(client, model)
    rewrite_model(client, output_id, _speck_beside_a_cube)
    child = _Child(monkeypatch)
    child.hold.set()
    monkeypatch.setattr(outputs_module, "analyze_3mf", _not_here)
    monkeypatch.setattr(analyzers_api, "RUN_GEOMETRY_WAIT_S", 0.05)
    try:
        first = _run(client, output_id, detail="advanced")
        second = _run(client, output_id, detail="advanced")
    finally:
        child.hold.clear()

    for early in (first, second):
        assert early["geometry_pending"] is True
        assert _geometry_input(early) == {
            "name": "geometry",
            "available": False,
            "reason": GEOMETRY_PENDING,
        }
        assert "SB1006" not in _ids(early)
        skipped = {row["id"]: row for row in early["skipped"]}
        assert [row["name"] for row in skipped["SB1006"]["missing"]] == ["geometry"]
        # The rest of the report is whole.
        assert early["output_id"] == output_id and early["base"] is not None

    ready = _until_measured(client, output_id)
    assert _geometry_input(ready)["available"] is True
    assert "SB1006" in _ids(ready)
    assert child.calls == [1]

    # The output keeps it: the next run asks the render worker nothing.
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    temporal = state.components.get(SLICING).temporal()
    monkeypatch.setattr(temporal, "get_activity_handle", _not_here)
    monkeypatch.setattr(temporal, "start_activity", _not_here)
    again = _run(client, output_id, detail="advanced")
    assert again["geometry_pending"] is False and "SB1006" in _ids(again)
    assert child.calls == [1]


def test_the_worker_measures_what_the_api_would(client: TestClient, model: str) -> None:
    """The analysis that comes back from the child process is `analyze_3mf`'s own."""
    output_id = make_output(client, model)
    rewrite_model(client, output_id, _speck_beside_a_cube)
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    assert client.portal is not None

    async def here() -> Any:
        async with state.outputs.read_role(output_id, "model") as read:
            return await asyncio.to_thread(analyze_3mf, read.path)

    expected = client.portal.call(here)
    _until_measured(client, output_id)

    kept = client.portal.call(state.outputs.geometry, output_id)
    assert kept.model_dump(mode="json") == expected.model_dump(mode="json")


def test_a_plate_the_file_does_not_have_is_said_not_retried(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    output_id = make_output(client, model)
    child = _Child(monkeypatch)

    report = _until_measured(client, output_id, request={"plate_id": 7})

    reason = _geometry_input(report)["reason"]
    assert _geometry_input(report)["available"] is False
    assert "there is no plate 7" in reason
    assert child.calls == [7]


def test_an_analysis_whose_child_was_stopped_is_said_and_not_started_again(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A child that was stopped (its time, or the kernel for its memory) fails the run
    with no retry. For `FAILED_HOLD` each run of the checks answers that failure and
    starts nothing, so the dialog's polls do not run it again and again."""
    output_id = make_output(client, model)
    child = _Child(monkeypatch)
    child.fail = ChildStoppedError("the mesh analysis's process was stopped by signal 9")

    first = _until_measured(client, output_id)
    second = _until_measured(client, output_id)

    for report in (first, second):
        assert _geometry_input(report)["available"] is False
        assert "stopped by signal 9" in _geometry_input(report)["reason"]
    assert child.calls == [1]


def test_with_the_repair_on_the_worker_measures_the_repaired_copy(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10191 on a blob store: the repaired copy is analysed on the render worker too,
    and a run that does not wait for it says `geometry_pending`."""
    output_id = make_output(client, model)
    rewrite_model(client, output_id, _speck_beside_a_cube)
    child = _Child(monkeypatch)
    child.hold.set()
    monkeypatch.setattr(analyzers_api, "RUN_GEOMETRY_WAIT_S", 0.05)
    asked = {"repair_mesh": True}
    try:
        deadline = time.monotonic() + 60
        while True:
            early = _run(client, output_id, detail="advanced", request=asked)
            if early["mesh"] == "repaired":
                break
            assert time.monotonic() < deadline, "the mesh repair never ended"
            time.sleep(0.1)
    finally:
        child.hold.clear()

    assert early["geometry_pending"] is True
    assert _geometry_input(early)["reason"] == GEOMETRY_PENDING

    ready = _until_measured(client, output_id, request=asked)
    assert ready["mesh"] == "repaired"
    assert _geometry_input(ready)["available"] is True
    # The speck is gone from the mesh the checks read.
    assert "SB1006" not in _ids(ready)
