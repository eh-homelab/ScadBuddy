"""Saving, re-covering and deleting an output as ``library`` operations (#1054)."""

from __future__ import annotations

import uuid
from typing import Any

import httpx
import pytest
import respx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scadbuddy.api import outputs as outputs_api
from scadbuddy.api.deps import STATE_ATTR, AppState
from scadbuddy.api.operations import STILL_ACCEPTING_PROBLEM, _prelude
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.problems import ApiError
from scadbuddy.library import output_operations
from scadbuddy.library import outputs as outputs_module
from scadbuddy.library.output_operations import NATIVE_LIBRARY_OFF_PROBLEM
from scadbuddy.operations.component import OPERATIONS
from scadbuddy.operations.kinds import OPERATION_RUN
from scadbuddy.workflows.operation_models import PreludeStep
from tests.api.conftest import FAIL_WIDTH, PNG_BYTES, wait_for_job
from tests.api.test_library_copies import API, deletes, run, set_up, uploads
from tests.api.test_model_operations import _workflow_ids
from tests.support.operations import press

pytestmark = [
    pytest.mark.requires_git,
    pytest.mark.requires_postgres,
    pytest.mark.usefixtures("recorded_sb_spools"),
]


def _job(client: TestClient, slug: str, width: float = 12) -> str:
    job_id: str = client.post(
        f"/api/v1/models/{slug}/render", json={"params": {"width": width}}
    ).json()["job_id"]
    wait_for_job(client, job_id)
    return job_id


def _outputs(client: TestClient, slug: str) -> list[str]:
    """The model's saved outputs, by id: their rows (#7257)."""
    listed = client.get(f"/api/v1/models/{slug}/outputs").json()
    return sorted(item["id"] for item in listed)


def test_a_repeated_output_create_makes_one_output(
    client: TestClient, app: FastAPI, model: str, paths: DataPaths
) -> None:
    job_id = _job(client, model)
    key = uuid.uuid4().hex
    body = {"job_id": job_id, "name": "Once"}
    headers = {"Idempotency-Key": key}
    first = client.post(f"/api/v1/models/{model}/outputs", json=body, headers=headers)
    assert first.status_code == 201, first.text
    again = client.post(f"/api/v1/models/{model}/outputs", json=body, headers=headers)
    assert again.status_code == 201, again.text
    assert again.json()["id"] == first.json()["id"]
    assert _outputs(client, model) == [first.json()["id"]]
    assert len(_workflow_ids(app, "output_create")) == 1


def test_output_writes_are_operations(client: TestClient, app: FastAPI, model: str) -> None:
    created = client.post(
        f"/api/v1/models/{model}/outputs", json={"job_id": _job(client, model)}, headers=press()
    )
    assert created.status_code == 201, created.text
    output_id = created.json()["id"]
    covered = client.put(
        f"/api/v1/outputs/{output_id}/thumbnail",
        files={"file": ("t.png", PNG_BYTES, "image/png")},
        headers=press(),
    )
    assert covered.status_code == 204, covered.text
    assert client.get(f"/api/v1/outputs/{output_id}/thumbnail").content == PNG_BYTES
    # #2288 — named, then the name cleared: a blank one is no name.
    renamed = client.patch(
        f"/api/v1/outputs/{output_id}", json={"name": "  Zach blue  "}, headers=press()
    )
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["name"] == "Zach blue"
    assert client.get(f"/api/v1/outputs/{output_id}").json()["name"] == "Zach blue"
    cleared = client.patch(f"/api/v1/outputs/{output_id}", json={"name": " "}, headers=press())
    assert cleared.status_code == 200 and cleared.json()["name"] is None
    assert (
        client.patch(f"/api/v1/outputs/{'0' * 32}", json={"name": "x"}, headers=press()).status_code
        == 404
    )
    assert client.delete(f"/api/v1/outputs/{output_id}", headers=press()).status_code == 204
    assert client.get(f"/api/v1/outputs/{output_id}").status_code == 404
    for kind in ("output_create", "output_thumbnail", "output_rename", "output_delete"):
        assert _workflow_ids(app, kind), kind


def test_a_job_not_done_is_still_409_without_an_operation_record(
    client: TestClient, app: FastAPI, model: str
) -> None:
    failed = _job(client, model, FAIL_WIDTH)
    response = client.post(
        f"/api/v1/models/{model}/outputs", json={"job_id": failed}, headers=press()
    )
    assert response.status_code == 409, response.text
    assert "failed" in response.json()["detail"]
    assert _workflow_ids(app, "output_create") == []


@respx.mock
def test_an_inbox_copy_that_fails_to_delete_keeps_the_output(
    client: TestClient, app: FastAPI, model: str, paths: DataPaths
) -> None:
    output_id = set_up(client, model)
    uploads(41)
    run(client, output_id)
    respx.delete(f"{API}/library/files/41").mock(
        return_value=httpx.Response(500, json={"detail": "boom"})
    )
    response = client.delete(
        f"/api/v1/outputs/{output_id}?delete_inbox_copies=true", headers=press()
    )
    assert response.status_code >= 500, response.text
    # Bambuddy's failure, recorded: not a 503 from before the operation started.
    assert response.json()["type"] != STILL_ACCEPTING_PROBLEM, response.text
    assert len(_workflow_ids(app, "output_delete")) == 1
    assert output_id in _outputs(client, model)
    assert client.get(f"/api/v1/outputs/{output_id}").status_code == 200


def test_only_a_delete_of_the_inbox_copies_waits_on_the_print_worker(client: TestClient) -> None:
    """#1060: the inbox copies go on the `bambuddy` queue, as `output_delete`'s prelude;
    a plain delete names none, so it never waits on the print worker."""
    app_state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    ops = app_state.components.get(OPERATIONS)
    kind = ops.kinds["output_delete"]
    request = {"output_id": "a" * 32, "delete_inbox_copies": False}

    assert _prelude(ops, kind, request) is None
    assert _prelude(ops, kind, {**request, "delete_inbox_copies": True}) == PreludeStep(
        kind="output_inbox_delete",
        task_queue=ops.queues["bambuddy"],
        run_attempts=3,
        # Its own "where", for a prelude that fails after its effect may have happened.
        where=ops.kinds["output_inbox_delete"].where,
    )
    assert ops.kinds["output_inbox_delete"].queue == "bambuddy"


@respx.mock
def test_a_delete_started_without_a_prelude_still_takes_the_inbox_copies(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, model: str
) -> None:
    """The rollout window (#1060): an API from before the prelude starts the delete with
    none, and the library worker that runs it deletes the inbox copies itself."""
    output_id = set_up(client, model)
    uploads(41)
    delete = deletes()
    run(client, output_id)
    monkeypatch.setattr("scadbuddy.api.operations._prelude", lambda *_: None)

    response = client.delete(
        f"/api/v1/outputs/{output_id}?delete_inbox_copies=true", headers=press()
    )

    assert response.status_code == 204, response.text
    assert [call.request.url.path for call in delete.calls] == ["/api/v1/library/files/41"]


def test_a_native_filing_on_the_bambuddy_library_is_its_own_409(client: TestClient) -> None:
    """#4507: `output_native_file` with `library_backend=bambuddy` names its own problem."""
    app_state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    kind = app_state.components.get(OPERATIONS).kinds["output_native_file"]
    assert client.portal is not None
    with pytest.raises(ApiError) as refused:
        client.portal.call(kind.check, {"output_id": "a" * 32, "folder_id": 1_000_000_001})
    assert (refused.value.status, refused.value.type) == (409, NATIVE_LIBRARY_OFF_PROBLEM)


def _app_state(client: TestClient) -> AppState:
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    return state


def _saved(client: TestClient, model: str) -> str:
    created = client.post(
        f"/api/v1/models/{model}/outputs", json={"job_id": _job(client, model)}, headers=press()
    )
    assert created.status_code == 201, created.text
    output_id: str = created.json()["id"]
    return output_id


def test_an_output_create_that_saved_then_failed_saves_one_output(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, model: str
) -> None:
    """#8473: the run saves under the operation's id, so the attempt after one that saved
    the output and then failed (its answer lost) answers that output and saves no
    second."""
    job_id = _job(client, model)
    detail = outputs_api.detail
    calls = 0

    def saved_then_lost(*args: Any, **kwargs: Any) -> Any:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("the worker stopped after the save")
        return detail(*args, **kwargs)

    monkeypatch.setattr(outputs_api, "detail", saved_then_lost)
    created = client.post(
        f"/api/v1/models/{model}/outputs", json={"job_id": job_id, "name": "Once"}, headers=press()
    )

    assert created.status_code == 201, created.text
    assert calls >= 2
    assert created.json()["name"] == "Once"
    assert _outputs(client, model) == [created.json()["id"]]


def test_one_save_run_twice_in_an_operation_is_one_output(client: TestClient, model: str) -> None:
    """#8473: the same request run twice under one operation names one output; the second
    run answers the first one's."""
    job_id = _job(client, model)
    create = _app_state(client).components.get(OPERATIONS).kinds["output_create"]
    request = {"slug": model, "job_id": job_id, "name": "Once", "inputs": None, "index": 0}

    async def twice() -> tuple[dict[str, Any], dict[str, Any]]:
        token = OPERATION_RUN.set("output-create-8473")
        try:
            return await create.run(request, {}), await create.run(request, {})
        finally:
            OPERATION_RUN.reset(token)

    assert client.portal is not None
    first, again = client.portal.call(twice)

    assert again == first
    assert _outputs(client, model) == [first["id"]]


def test_a_thumbnail_put_that_failed_after_its_write_is_tried_again(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, model: str
) -> None:
    """#8473: the attempt after one that wrote the thumbnail and then failed writes it
    again; the last write wins, so the output has the one image."""
    output_id = _saved(client, model)
    store = _app_state(client).outputs
    put = store.put_thumbnail
    calls = 0

    async def put_then_lost(output_id: str, png: bytes) -> None:
        nonlocal calls
        calls += 1
        await put(output_id, png)
        if calls == 1:
            raise RuntimeError("the worker stopped after the write")

    monkeypatch.setattr(store, "put_thumbnail", put_then_lost)
    covered = client.put(
        f"/api/v1/outputs/{output_id}/thumbnail",
        files={"file": ("t.png", PNG_BYTES, "image/png")},
        headers=press(),
    )

    assert covered.status_code == 204, covered.text
    assert calls == 2
    assert client.get(f"/api/v1/outputs/{output_id}/thumbnail").content == PNG_BYTES


def test_an_output_delete_that_failed_after_the_delete_answers_the_delete(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, model: str
) -> None:
    """#8473: the attempt after one that deleted the output and then failed (its answer
    lost) finds the output gone, runs the steps after the delete again and answers the
    delete, not a 404."""
    output_id = _saved(client, model)
    release = outputs_module.release_parts
    calls = 0

    def released_then_lost(*args: Any) -> None:
        nonlocal calls
        calls += 1
        release(*args)
        if calls == 1:
            raise RuntimeError("the worker stopped after the delete")

    monkeypatch.setattr(output_operations, "release_parts", released_then_lost)
    deleted = client.delete(f"/api/v1/outputs/{output_id}", headers=press())

    assert deleted.status_code == 204, deleted.text
    assert calls == 2
    assert client.get(f"/api/v1/outputs/{output_id}").status_code == 404
    assert output_id not in _outputs(client, model)
