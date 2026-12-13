"""The mesh analysis that no request waits out (#10194): `slicing/mesh_analysis.py`
`MeshAnalyses` over the render worker's `mesh_check` activity (`workflows/mesh_check.py`),
and `POST /analyzers/run`, which answers before a large file's mesh is measured. The
app's in-process worker serves the activity's queue; the store is moto's S3."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import os
import secrets
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any, cast

import httpx
import pytest
import trimesh
from fastapi.testclient import TestClient

from scadbuddy.analyzers import gather as gather_module
from scadbuddy.analyzers import repaired as repaired_module
from scadbuddy.analyzers.gather import GEOMETRY_PENDING
from scadbuddy.analyzers.repaired import forget_analyses
from scadbuddy.api import analyzers as analyzers_api
from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.core.settings import Settings
from scadbuddy.library import outputs as outputs_module
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.render import repair
from scadbuddy.render.bambu3mf import write_bambu_3mf
from scadbuddy.render.geometry import analyze_3mf
from scadbuddy.render.split import ColourPart
from scadbuddy.render_checks.checks import RenderChecks
from scadbuddy.render_checks.component import RENDER_CHECKS
from scadbuddy.slicing.component import SLICING
from scadbuddy.workflows import mesh_check, mesh_repair
from scadbuddy.workflows.mesh_repair import ChildStoppedError
from tests.api.test_analyzers import _geometry_input, _ids, _run
from tests.api.test_mesh_repair import INTERNAL, _AsTheRenderPod
from tests.api.test_print_run_choices import run_request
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
    # A saved output's background check (#10216) measures the same file in the same
    # run. It is off here, so each test says which caller starts the run;
    # `test_the_checks_join_the_run_of_the_saved_outputs_background_check` starts it.
    monkeypatch.setattr(RenderChecks, "check", _nothing)
    monkeypatch.setattr(RenderChecks, "sweep", _nothing)
    # This process's kept repairs and analyses are another test's.
    repair.forget_repairs()
    forget_analyses()
    with TestClient(app) as opened:
        yield opened
    repair.forget_repairs()
    forget_analyses()


def _own_speck(path: Path) -> None:
    """One part: a cube and a speck too small to print beside it (SB1006's finding,
    which the repair removes), at a place no other file has. A file's run is named by
    its sha256 on the session's one Temporal server, so a file another test measured
    would be read here, not measured."""
    cube = trimesh.creation.box(extents=(10, 10, 5))
    speck = trimesh.creation.box(extents=(0.05, 0.05, 0.05))
    speck.apply_translation((12 + secrets.randbelow(10**6) / 10**6, 0, -2.475))
    part = cast(trimesh.Trimesh, trimesh.util.concatenate([cube, speck]))
    write_bambu_3mf([ColourPart(1, "Color 1", "#FF0000", part)], path, thumbnails=None)


#: The background check itself, for the test that runs it.
_BACKGROUND_CHECK = RenderChecks.check


async def _nothing(*args: Any, **named: Any) -> None:
    return None


class _Child:
    """`workflows/mesh_check.py` `analyse_in_child`, with the sha256 of each file it was
    given, and held while ``hold`` is set."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.calls: list[str] = []
        self.hold = threading.Event()
        self.fail: Exception | None = None
        self._real = mesh_check.analyse_in_child
        monkeypatch.setattr(mesh_check, "analyse_in_child", self)

    async def __call__(
        self, source: Path, warnings: list[str], **named: Any
    ) -> list[dict[str, Any]]:
        self.calls.append(hashlib.sha256(source.read_bytes()).hexdigest())
        while self.hold.is_set():
            await asyncio.sleep(0.02)
        if self.fail is not None:
            raise self.fail
        return await self._real(source, warnings, **named)


def _model_sha(client: TestClient, output_id: str) -> str:
    """The sha256 of the output's model file as it is now."""
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    assert client.portal is not None

    async def read() -> str:
        async with state.outputs.read_role(output_id, "model") as held:
            return hashlib.sha256(held.path.read_bytes()).hexdigest()

    sha256: str = client.portal.call(read)
    return sha256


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
    rewrite_model(client, output_id, _own_speck)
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
    measured = _model_sha(client, output_id)
    assert child.calls.count(measured) == 1

    # The output keeps it: the next run asks the render worker nothing.
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    temporal = state.components.get(SLICING).temporal()
    monkeypatch.setattr(temporal, "get_activity_handle", _not_here)
    monkeypatch.setattr(temporal, "start_activity", _not_here)
    again = _run(client, output_id, detail="advanced")
    assert again["geometry_pending"] is False and "SB1006" in _ids(again)
    assert child.calls.count(measured) == 1


def test_the_checks_join_the_run_of_the_saved_outputs_background_check(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10216 measures each saved output on the render worker. A dialog that opens
    while that run still runs joins it: the file is measured once."""
    output_id = make_output(client, model)
    rewrite_model(client, output_id, _own_speck)
    child = _Child(monkeypatch)
    child.hold.set()
    monkeypatch.setattr(outputs_module, "analyze_3mf", _not_here)
    monkeypatch.setattr(analyzers_api, "RUN_GEOMETRY_WAIT_S", 0.05)
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    checks = state.components.get(RENDER_CHECKS)
    assert client.portal is not None
    background = client.portal.start_task_soon(_BACKGROUND_CHECK, checks, output_id)
    try:
        deadline = time.monotonic() + 60
        while not child.calls:
            assert time.monotonic() < deadline, "the background check never started"
            time.sleep(0.02)
        early = _run(client, output_id, detail="advanced")
    finally:
        child.hold.clear()

    assert early["geometry_pending"] is True
    background.result(timeout=60)
    ready = _until_measured(client, output_id)
    assert "SB1006" in _ids(ready)
    assert child.calls.count(_model_sha(client, output_id)) == 1


def test_the_worker_measures_what_the_api_would(client: TestClient, model: str) -> None:
    """The analysis that comes back from the child process is `analyze_3mf`'s own."""
    output_id = make_output(client, model)
    rewrite_model(client, output_id, _own_speck)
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
    rewrite_model(client, output_id, _own_speck)
    child = _Child(monkeypatch)

    first = _until_measured(client, output_id, request={"plate_id": 7})
    second = _until_measured(client, output_id, request={"plate_id": 7})

    for report in (first, second):
        assert _geometry_input(report)["available"] is False
        assert "there is no plate 7" in _geometry_input(report)["reason"]
    # One run measured the file's plates; the second answer read that run.
    assert child.calls.count(_model_sha(client, output_id)) == 1


def test_an_analysis_whose_child_was_stopped_is_said_and_not_started_again(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A child that was stopped (its time, or the kernel for its memory) fails the run
    with no retry. For `FAILED_HOLD` each run of the checks answers that failure and
    starts nothing, so the dialog's polls do not run it again and again."""
    output_id = make_output(client, model)
    # A file of its own: the saved output's background check (#10216) measured the
    # file it was saved with.
    rewrite_model(client, output_id, _own_speck)
    child = _Child(monkeypatch)
    child.fail = ChildStoppedError("the mesh analysis's process was stopped by signal 9")

    first = _until_measured(client, output_id)
    second = _until_measured(client, output_id)

    for report in (first, second):
        assert _geometry_input(report)["available"] is False
        assert "stopped by signal 9" in _geometry_input(report)["reason"]
    assert child.calls.count(_model_sha(client, output_id)) == 1


def test_with_the_repair_on_the_worker_measures_the_repaired_copy(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10191 on a blob store: the repaired copy is analysed on the render worker too,
    and a run that does not wait for it says `geometry_pending`."""
    output_id = make_output(client, model)
    rewrite_model(client, output_id, _own_speck)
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


def _wait_briefly(monkeypatch: pytest.MonkeyPatch) -> None:
    """The callers that must have the analysis give up on it at once."""
    monkeypatch.setattr(gather_module, "GEOMETRY_WAIT_END_S", 0.05)
    monkeypatch.setattr(repaired_module, "GEOMETRY_WAIT_END_S", 0.05)


def test_a_fix_of_a_file_still_measured_says_so_not_that_its_finding_is_gone(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The fix routes wait for the measurement for a bounded time. Past it a mesh
    finding is not reported yet, which is not "not reported any more"."""
    output_id = make_output(client, model)
    rewrite_model(client, output_id, _own_speck)
    child = _Child(monkeypatch)
    child.hold.set()
    _wait_briefly(monkeypatch)
    body = {
        "target": {"output_id": output_id},
        "request": {},
        "diagnostic_key": "SB1006",
        "fix_id": "repair_mesh",
    }
    try:
        early = client.post("/api/v1/analyzers/fixes/preview", json=body)
    finally:
        child.hold.clear()

    assert early.status_code == 503, early.text
    assert "still being measured" in early.json()["detail"]
    # Once the file is measured, a finding that is not there is a 404 again.
    _until_measured(client, output_id)
    gone = client.post("/api/v1/analyzers/fixes/preview", json={**body, "diagnostic_key": "SB0000"})
    assert gone.status_code == 404, gone.text


def test_a_print_with_accepted_fixes_of_a_file_still_measured_is_refused_and_says_so(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A print's accepted fixes are checked against the mesh checks. While those have
    not run the print is refused with the reason, and nothing is sliced or sent."""
    output_id = make_output(client, model)
    rewrite_model(client, output_id, _own_speck)
    child = _Child(monkeypatch)
    child.hold.set()
    _wait_briefly(monkeypatch)
    try:
        refused = client.post(
            f"/api/v1/print/outputs/{output_id}/run",
            json={**run_request(), "accepted_fixes": ["0" * 32]},
        )
    finally:
        child.hold.clear()

    assert refused.status_code == 503, refused.text
    assert "still being measured" in refused.json()["detail"]
    assert "accepted fixes" in refused.json()["detail"]
