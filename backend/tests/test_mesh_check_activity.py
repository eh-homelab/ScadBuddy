"""The background mesh check off the API's process (#10216): the child process and the
activity's transfer (`workflows/mesh_check.py`)."""

from __future__ import annotations

from pathlib import Path

import httpx
import pytest
from temporalio.exceptions import ApplicationError

from scadbuddy.render.geometry import ANALYSIS_VERSION, GeometryAnalysis
from scadbuddy.slicing.models import TransferUrl
from scadbuddy.workflows.mesh_check import (
    CHILD_STOPPED,
    MeshCheckActivities,
    MeshCheckInput,
    analyse_in_child,
    mesh_check_id,
)
from scadbuddy.workflows.mesh_repair import (
    ChildStoppedError,
    TransferFailedError,
    mesh_repair_worker,
)
from tests.test_repair import _box, _file, _joined

EXPIRES = "2099-01-01T00:00:00Z"
SOURCE = "https://store.example/model.3mf?X-Amz-Signature=secret-signature"


def _with_speck(tmp_path: Path) -> bytes:
    return _file(tmp_path, _joined(_box((10, 10, 10)), _box((0.1, 0.1, 0.1), at=(15, 0, 0))))


def _input() -> MeshCheckInput:
    return MeshCheckInput(
        source=TransferUrl.model_validate({"url": SOURCE, "expires_at": EXPIRES}), warnings=[]
    )


def _serving(payload: bytes) -> MeshCheckActivities:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.method == "GET", "a check writes nothing"
        return httpx.Response(200, content=payload)

    return MeshCheckActivities(
        http=lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))
    )


async def test_the_child_process_analyses_every_plate(tmp_path: Path) -> None:
    source = tmp_path / "source.3mf"
    source.write_bytes(_with_speck(tmp_path))
    plates = await analyse_in_child(source, [])
    [analysis] = [GeometryAnalysis.model_validate(each) for each in plates]
    assert (analysis.plate, analysis.plates, analysis.version) == (1, 1, ANALYSIS_VERSION)
    assert analysis.parts


async def test_the_activity_reads_the_file_and_answers_its_analyses(tmp_path: Path) -> None:
    output = await _serving(_with_speck(tmp_path)).run(_input())
    assert output.version == ANALYSIS_VERSION
    assert [GeometryAnalysis.model_validate(each).plate for each in output.plates] == [1]


async def test_a_child_past_its_time_fails_the_activity_with_no_retry(tmp_path: Path) -> None:
    source = tmp_path / "source.3mf"
    source.write_bytes(_with_speck(tmp_path))
    with pytest.raises(ChildStoppedError, match="ran past its"):
        await analyse_in_child(source, [], timeout=0.001)
    activities = MeshCheckActivities(
        timeout=0.001,
        http=lambda: httpx.AsyncClient(
            transport=httpx.MockTransport(
                lambda request: httpx.Response(200, content=source.read_bytes())
            )
        ),
    )
    with pytest.raises(ApplicationError) as stopped:
        await activities.run(_input())
    assert (stopped.value.type, stopped.value.non_retryable) == (CHILD_STOPPED, True)


async def test_a_failed_read_names_no_url() -> None:
    activities = MeshCheckActivities(
        http=lambda: httpx.AsyncClient(
            transport=httpx.MockTransport(lambda request: httpx.Response(403))
        )
    )
    with pytest.raises(TransferFailedError) as failed:
        await activities.run(_input())
    assert "secret-signature" not in str(failed.value)


def test_the_id_names_the_file_and_the_analysis_version() -> None:
    assert mesh_check_id("ab" * 32, 4) == f"mesh-check-{'ab' * 32}-v4"


def test_the_render_workers_repair_queue_serves_the_check() -> None:
    """One worker: the check needs no queue or poller of its own."""
    import inspect

    assert "mesh_check" in inspect.getsource(mesh_repair_worker)
