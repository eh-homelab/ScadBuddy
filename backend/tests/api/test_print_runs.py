"""#470: ``POST /print/outputs/{id}/run`` answers 202 and prints in the background.

The run used to upload, slice, wait for every slice and queue inside the one request,
which the proxies in front cut after 15-100 s while the backend went on and queued the
print anyway. Now the request makes only the refusals it can make cheaply, answers 202
with a run, and ``GET /print/runs/{id}`` follows it. A repeat of the same request finds
that run rather than queueing a second print.
"""

from __future__ import annotations

import asyncio
import dataclasses
import hashlib
import json
import threading
import time
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import psycopg
import pytest
import respx
from fastapi import FastAPI
from fastapi.testclient import TestClient
from temporalio.api.enums.v1 import EventType
from temporalio.service import RPCError, RPCStatusCode

from scadbuddy.api import commands as commands_api
from scadbuddy.api import operations as operations_api
from scadbuddy.api import printing as printing_api
from scadbuddy.api.accepting import COMMAND_RESEND_PROBLEM
from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.bambuddy.errors import UNAVAILABLE_PROBLEM
from scadbuddy.bambuddy.print_run import PrintRunRequest
from scadbuddy.bambuddy.runs import UNEXPECTED_DETAIL, PrintRun, PrintRunError, run_key
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.settings import Settings
from scadbuddy.main import create_app
from scadbuddy.workflows import commands as commands_module
from scadbuddy.workflows.client import connect_lazily
from scadbuddy.workflows.commands import (
    CommandClosedError,
    CommandResendError,
    CommandStillAcceptingError,
    TemporalUnavailableError,
    TemporalUnreachableError,
    temporal_failure,
)
from scadbuddy.workflows.print_models import AcceptAnswer
from scadbuddy.workflows.printing import CANCELLED_QUEUEING, CANCELLED_UNQUEUED
from tests.api.test_print_filaments import prepared, queue_route, slice_kept, slice_routes
from tests.api.test_print_run_choices import (
    API,
    body,
    follow_run,
    run_request,
    run_routes,
)
from tests.api.test_send import configure, died_after_the_upload, stored_files, upload_route
from tests.bambuddy.conftest import recording
from tests.support.saved_outputs import rewrite_model
from tests.support.sb_rows import seed_app_sb_spools
from tests.support.temporal import WorkflowReaper, namespace_not_found_error
from tests.test_bambu3mf import add_plate

pytestmark = [pytest.mark.requires_postgres, pytest.mark.usefixtures("recorded_sb_spools")]


class Gate:
    """Holds every slice job at ``running`` until opened, from the test's thread."""

    def __init__(self) -> None:
        self._open = threading.Event()
        #: Set once a slice job's poll is held. respx records a call only after it is
        #: answered, so a held poll never shows as ``called``.
        self.reached = threading.Event()

    def open(self) -> None:
        self._open.set()

    async def slice_job(self, request: httpx.Request) -> httpx.Response:
        self.reached.set()
        # Async, so the app's loop keeps serving the status route while this waits.
        while not self._open.is_set():
            await asyncio.sleep(0.01)
        return httpx.Response(
            200,
            json={
                "id": 9,
                "status": "completed",
                "result": {"library_file_id": 77, "filament_used_g": 12.0},
            },
        )


def gated_slice_routes(gate: Gate) -> respx.Route:
    posted = respx.route(method="POST", path__regex=r"/api/v1/library/files/\d+/slice").mock(
        return_value=httpx.Response(200, json={"job_id": 9, "status": "pending"})
    )
    respx.get(f"{API}/slice-jobs/9").mock(side_effect=gate.slice_job)
    # The sliced file, read once it is queued for the hash a reuse checks (#2691 review).
    slice_kept()
    return posted


@pytest.fixture
def gate() -> Iterator[Gate]:
    opened = Gate()
    yield opened
    opened.open()  # never leave a run parked in the background


def follow_until_answered(client: TestClient, url: str, *, tries: int = 10) -> httpx.Response:
    """Follow an accepting run's ``url`` until it answers more than 202. A follow waits
    `FOLLOW_WAIT` and answers 202 while the Update still runs, as on a loaded CI runner:
    a client follows again."""
    answered: httpx.Response = client.post(url)
    for _ in range(tries):
        if answered.status_code != 202:
            break
        answered = client.post(url)
    return answered


def start(client: TestClient, output_id: str, request: dict[str, Any]) -> httpx.Response:
    response: httpx.Response = client.post(f"/api/v1/print/outputs/{output_id}/run", json=request)
    return response


@respx.mock
def test_a_run_answers_202_before_the_slice_finishes_and_ends_with_its_result(
    client: TestClient, model: str, gate: Gate
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    gated_slice_routes(gate)
    queued = queue_route()

    began = time.monotonic()
    response = start(client, output_id, body())
    assert time.monotonic() - began < 5

    assert response.status_code == 202, response.text
    run = response.json()
    assert run["status"] == "running"
    assert run["output_id"] == output_id
    assert run["result"] is None and run["error"] is None
    assert client.get(f"/api/v1/print/runs/{run['id']}").json()["status"] == "running"
    assert not queued.called

    gate.open()
    ended = follow_run(client, run["id"])

    assert ended["status"] == "succeeded"
    assert ended["finished_at"] is not None
    assert ended["result"]["queue_item_ids"] == [51]
    assert ended["result"]["route"] == "slice_queue"
    assert isinstance(ended["result"]["warnings"], list)
    assert ended["result"]["bambuddy_url"].endswith("/queue")
    assert queued.call_count == 1


@respx.mock
def test_a_plan_retried_after_its_upload_adopts_that_file_rather_than_uploading_again(
    client: TestClient, model: str, gate: Gate, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#1127: ``print_plan`` retries under ``READ_RETRY``. An attempt that died after
    Bambuddy stored the upload, and before it was recorded, left the file in the inbox;
    the retry records it rather than leaving a spare beside a second upload."""
    output_id = prepared(client, model)
    upload = upload_route()
    stored_files(upload)
    run_routes()
    gated_slice_routes(gate)
    gate.open()
    queued = queue_route()
    asked = died_after_the_upload(monkeypatch)

    response = start(client, output_id, body())
    assert response.status_code == 202, response.text
    ended = follow_run(client, response.json()["id"])

    assert ended["status"] == "succeeded", ended
    assert upload.call_count == 1
    assert asked == [41, 41]
    assert queued.call_count == 1


@respx.mock
def test_a_retry_while_the_run_is_in_flight_returns_that_run(
    client: TestClient, model: str, gate: Gate
) -> None:
    output_id = prepared(client, model)
    uploaded = upload_route()
    run_routes()
    sliced = gated_slice_routes(gate)
    queued = queue_route()

    first = start(client, output_id, body())
    second = start(client, output_id, body())

    assert first.status_code == 202
    assert second.status_code == 200, second.text
    assert second.json()["id"] == first.json()["id"]
    gate.open()
    assert follow_run(client, first.json()["id"])["status"] == "succeeded"
    assert uploaded.call_count == 1
    assert sliced.call_count == 1
    assert queued.call_count == 1


@respx.mock
def test_a_retry_after_the_run_succeeded_returns_it_and_queues_nothing_more(
    client: TestClient, model: str, gate: Gate
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    gated_slice_routes(gate)
    queued = queue_route()
    gate.open()

    first = start(client, output_id, body())
    follow_run(client, first.json()["id"])
    again = start(client, output_id, body())

    assert again.status_code == 200
    assert again.json()["id"] == first.json()["id"]
    assert again.json()["repeated"] is True
    assert again.json()["status"] == "succeeded"
    assert again.json()["result"]["queue_item_ids"] == [51]
    assert first.json()["repeated"] is False
    assert client.get(f"/api/v1/print/runs/{first.json()['id']}").json()["repeated"] is False
    assert queued.call_count == 1


@respx.mock
def test_a_retry_with_the_same_request_id_returns_its_run(
    client: TestClient, model: str, gate: Gate
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    gated_slice_routes(gate)
    queued = queue_route()
    gate.open()
    press = {**body(), "request_id": str(uuid.uuid4())}

    first = start(client, output_id, press)
    follow_run(client, first.json()["id"])
    again = start(client, output_id, press)

    assert again.status_code == 200, again.text
    assert again.json()["id"] == first.json()["id"]
    assert again.json()["repeated"] is True
    assert queued.call_count == 1


@respx.mock
def test_a_deliberate_reprint_with_the_same_choices_is_a_new_print(
    client: TestClient, model: str, gate: Gate
) -> None:
    """The user prints, deletes the item in Bambuddy, and prints again with the same
    choices inside the repeat window: a new ``request_id`` is a new print."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    gated_slice_routes(gate)
    slice_kept()
    queued = queue_route()
    gate.open()

    first = start(client, output_id, {**body(), "request_id": str(uuid.uuid4())})
    follow_run(client, first.json()["id"])
    second = start(client, output_id, {**body(), "request_id": str(uuid.uuid4())})

    assert second.status_code == 202, second.text
    assert second.json()["id"] != first.json()["id"]
    assert follow_run(client, second.json()["id"])["status"] == "succeeded"
    assert queued.call_count == 2


@respx.mock
def test_another_request_for_the_same_output_is_another_run(
    client: TestClient, model: str, gate: Gate
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    gated_slice_routes(gate)
    slice_kept()
    queued = queue_route()
    gate.open()

    first = start(client, output_id, run_request(copies=1))
    follow_run(client, first.json()["id"])
    second = start(client, output_id, run_request(copies=2))

    assert second.status_code == 202, second.text
    assert second.json()["id"] != first.json()["id"]
    follow_run(client, second.json()["id"])
    assert queued.call_count == 2


@respx.mock
def test_a_slot_error_found_after_the_upload_is_the_runs_failure(
    client: TestClient, model: str
) -> None:
    """Only a library file answers a plate's slots, so this refusal comes after the
    202: the run fails with the 422 and the message the route used to answer with."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = respx.route(method="POST", path__regex=r"/api/v1/library/files/\d+/slice")

    response = start(client, output_id, {**body(), "filament_plan": {"slots": []}})
    assert response.status_code == 202, response.text
    run = follow_run(client, response.json()["id"])

    assert run["status"] == "failed"
    assert run["result"] is None
    assert run["error"]["status"] == 422
    assert "Slot 1 has no spool chosen." in run["error"]["detail"]
    assert not sliced.called


@respx.mock
def test_a_run_that_failed_after_its_202_is_the_outputs_progress(
    client: TestClient, model: str
) -> None:
    """#1049: a run that failed before it queued anything recorded no print route, so
    ``/progress`` answered ``null`` ("never printed") and the failure lived only in a
    row nothing outside the dialog could find. It is now the output's progress."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    assert client.get(f"/api/v1/print/outputs/{output_id}/progress").json() is None

    response = start(client, output_id, {**body(), "filament_plan": {"slots": []}})
    run = follow_run(client, response.json()["id"])
    assert run["status"] == "failed"

    progress = client.get(f"/api/v1/print/outputs/{output_id}/progress")

    assert progress.status_code == 200, progress.text
    answer = progress.json()
    assert answer["route"] == "run"
    assert answer["stage"] == "failed"
    assert answer["settled"] is True
    assert answer["error_message"] == run["error"]["detail"]
    assert answer["queue_item_id"] is None


@respx.mock
def test_a_print_after_a_failed_run_is_the_progress_again(client: TestClient, model: str) -> None:
    """#1049: the failure is the progress only while it is the output's latest run."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    slice_routes()
    queue_route()
    respx.get(f"{API}/queue/51").mock(
        return_value=httpx.Response(
            200,
            json={"id": 51, "printer_id": 1, "printer_name": "3DP-31B-598", "status": "pending"},
        )
    )

    failed = start(client, output_id, {**body(), "filament_plan": {"slots": []}})
    assert follow_run(client, failed.json()["id"])["status"] == "failed"
    printed = start(client, output_id, body())
    assert follow_run(client, printed.json()["id"])["status"] == "succeeded"

    progress = client.get(f"/api/v1/print/outputs/{output_id}/progress").json()

    assert progress["route"] == "slice_queue"
    assert progress["error_message"] is None


@respx.mock
def test_the_output_listing_says_which_outputs_failed_before_queueing(
    client: TestClient, model: str
) -> None:
    """#1831: such a run records nothing else on the output, so the History tab could not
    tell the output had been printed at all. The listing says so until a later run."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    slice_routes()
    queue_route()

    def listed() -> bool:
        [output] = [
            entry
            for entry in client.get(f"/api/v1/models/{model}/outputs").json()
            if entry["id"] == output_id
        ]
        flag: bool = output["failed_before_queueing"]
        return flag

    assert listed() is False
    failed = start(client, output_id, {**body(), "filament_plan": {"slots": []}})
    assert follow_run(client, failed.json()["id"])["status"] == "failed"
    assert listed() is True
    assert client.get(f"/api/v1/outputs/{output_id}").json()["failed_before_queueing"] is True

    printed = start(client, output_id, body())
    assert follow_run(client, printed.json()["id"])["status"] == "succeeded"
    assert listed() is False


def test_the_output_listing_answers_when_print_runs_are_unreadable(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2137: a Postgres hiccup reading ``print_runs`` lists the outputs without the
    flag rather than turning History, and every page that lists outputs, into a 500."""
    output_id = prepared(client, model)

    async def unreadable(output_ids: list[str]) -> set[str]:
        raise psycopg.OperationalError("connection lost")

    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    monkeypatch.setattr(state.print_runs.store, "failed_before_queueing", unreadable)

    listing = client.get(f"/api/v1/models/{model}/outputs")
    single = client.get(f"/api/v1/outputs/{output_id}")

    assert listing.status_code == 200, listing.text
    assert output_id in {output["id"] for output in listing.json()}
    assert all(output["failed_before_queueing"] is False for output in listing.json())
    assert single.status_code == 200, single.text
    assert single.json()["failed_before_queueing"] is False


@respx.mock
def test_a_failed_slice_is_the_runs_failure_in_bambuddys_words(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    respx.route(method="POST", path__regex=r"/api/v1/library/files/\d+/slice").mock(
        return_value=httpx.Response(200, json={"job_id": 9, "status": "pending"})
    )
    respx.get(f"{API}/slice-jobs/9").mock(
        return_value=httpx.Response(
            200, json={"id": 9, "status": "failed", "error": "object floats above the bed"}
        )
    )
    queued = queue_route()

    response = start(client, output_id, body())
    run = follow_run(client, response.json()["id"])

    assert run["status"] == "failed"
    assert run["error"]["status"] == 502
    assert "object floats above the bed" in run["error"]["detail"]
    assert run["error"]["extensions"] == {"slice_job_id": 9}
    assert not queued.called


@respx.mock
def test_a_retry_after_a_failure_before_any_enqueue_starts_a_new_run(
    client: TestClient, model: str
) -> None:
    """Nothing was queued (a slot error comes before any slice), so the key is free."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    request = {**body(), "filament_plan": {"slots": []}}

    first = start(client, output_id, request)
    failed = follow_run(client, first.json()["id"])
    assert failed["status"] == "failed"
    assert failed["may_have_queued"] is False
    second = start(client, output_id, request)

    assert second.status_code == 202, second.text
    assert second.json()["id"] != first.json()["id"]
    follow_run(client, second.json()["id"])


@respx.mock
def test_a_queue_call_that_timed_out_holds_the_key_so_a_retry_queues_nothing(
    client: TestClient, model: str, gate: Gate
) -> None:
    """The ``POST /queue/`` timed out (a 504): Bambuddy may have created the item, so
    the run says it may be queued and a retry answers with it instead of queueing."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    gated_slice_routes(gate)
    gate.open()
    queued = respx.post(f"{API}/queue/").mock(side_effect=httpx.ReadTimeout("slow"))

    first = start(client, output_id, body())
    failed = follow_run(client, first.json()["id"])
    assert failed["status"] == "failed"
    assert failed["error"]["status"] == 504
    # The problem's type, as the synchronous 504 carried it, so a client can tell a
    # Bambuddy call that may have gone through from any other failure.
    assert failed["error"]["type"] == UNAVAILABLE_PROBLEM
    assert failed["may_have_queued"] is True

    again = start(client, output_id, body())
    assert again.status_code == 200, again.text
    assert again.json()["id"] == first.json()["id"]
    assert again.json()["may_have_queued"] is True
    assert queued.call_count == 1


@respx.mock
def test_a_later_plate_failing_after_an_earlier_one_queued_holds_the_key(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """All plates: plate 1 is queued, then plate 2's slice fails. A retry must not
    queue plate 1 again."""
    output_id = prepared(client, model)
    rewrite_model(client, output_id, lambda path: add_plate(path, 2))
    upload_route()
    run_routes()
    respx.route(method="POST", path__regex=r"/api/v1/library/files/\d+/slice").mock(
        side_effect=[
            httpx.Response(202, json={"job_id": 9, "status": "pending"}),
            httpx.Response(202, json={"job_id": 10, "status": "pending"}),
        ]
    )
    respx.get(f"{API}/slice-jobs/9").mock(
        return_value=httpx.Response(
            200, json={"id": 9, "status": "completed", "result": {"library_file_id": 52}}
        )
    )
    slice_kept(52)
    respx.get(f"{API}/slice-jobs/10").mock(
        return_value=httpx.Response(200, json={"id": 10, "status": "failed", "error": "no fit"})
    )
    queued = queue_route()
    request = run_request(all_plates=True)

    first = start(client, output_id, request)
    failed = follow_run(client, first.json()["id"])
    assert failed["status"] == "failed"
    assert failed["error"]["status"] == 502
    assert failed["may_have_queued"] is True

    again = start(client, output_id, request)
    assert again.status_code == 200, again.text
    assert again.json()["id"] == first.json()["id"]
    assert queued.call_count == 1


@respx.mock
def test_a_refusal_the_choices_decide_is_still_answered_before_any_run(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    uploaded = upload_route()
    run_routes()

    response = start(client, output_id, body(nozzles=[{"size": "0.2"}, {"size": "0.4"}]))

    assert response.status_code == 422
    assert "different sizes" in response.json()["detail"]
    assert not uploaded.called


@respx.mock
def test_two_posts_that_race_get_one_run(client: TestClient, model: str, gate: Gate) -> None:
    """Both reach Temporal before either has a record: one execution (USE_EXISTING),
    one row, and the second answer is the first's run (#1052, spec 2026-10-01 §5.1)."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    gated_slice_routes(gate)
    queued = queue_route()
    answers: list[httpx.Response] = []

    def post() -> None:
        answers.append(start(client, output_id, body()))

    racers = [threading.Thread(target=post) for _ in range(2)]
    for racer in racers:
        racer.start()
    for racer in racers:
        racer.join()

    assert sorted(answer.status_code for answer in answers) == [200, 202]
    assert len({answer.json()["id"] for answer in answers}) == 1
    gate.open()
    follow_run(client, answers[0].json()["id"])
    assert queued.call_count == 1


@respx.mock
def test_a_request_id_retry_after_a_recorded_failure_returns_that_run(
    client: TestClient, model: str
) -> None:
    """One press is one print (§5.2): its retry, however late, gets the run as
    recorded, here a failure found after the upload, and starts nothing."""
    output_id = prepared(client, model)
    uploaded = upload_route()
    run_routes()
    request = {**body(), "filament_plan": {"slots": []}, "request_id": uuid.uuid4().hex}

    first = start(client, output_id, request)
    assert first.status_code == 202, first.text
    failed = follow_run(client, first.json()["id"])
    assert failed["status"] == "failed"
    calls = uploaded.call_count

    retry = start(client, output_id, request)

    assert retry.status_code == 200, retry.text
    assert retry.json()["id"] == first.json()["id"]
    assert retry.json()["repeated"] is True
    assert uploaded.call_count == calls


@respx.mock
def test_a_request_id_retry_after_retention_pruned_its_run_does_not_invite_a_reprint(
    client: TestClient,
    model: str,
    app: FastAPI,
    pg_conninfo: str,
    workflow_reaper: WorkflowReaper,
    gate: Gate,
) -> None:
    """Review #1061 2a: a request_id's run answers its retries only while its row is
    kept (``print_run_retention_seconds``). Past that, a retry that finds the closed
    execution says the record expired and points at Bambuddy's queue, never "print
    again", and queues nothing."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    gated_slice_routes(gate)
    gate.open()
    queued = queue_route()
    request = {**body(), "request_id": uuid.uuid4().hex}
    store = getattr(app.state, STATE_ATTR).print_runs.store
    window, store.repeat_window = store.repeat_window, timedelta(0)
    try:
        first = start(client, output_id, request)
        assert first.status_code == 202, first.text
        assert follow_run(client, first.json()["id"])["status"] == "succeeded"
    finally:
        store.repeat_window = window
    with psycopg.connect(pg_conninfo) as conn:
        row = conn.execute(
            "SELECT workflow_id FROM print_runs WHERE id = %s", (first.json()["id"],)
        ).fetchone()
        assert row is not None
        assert workflow_reaper.client is not None
        workflow_reaper.run(workflow_reaper.client.get_workflow_handle(row[0]).result())
        conn.execute("DELETE FROM print_runs WHERE id = %s", (first.json()["id"],))

    retry = start(client, output_id, request)

    assert retry.status_code == 409, retry.text
    detail = retry.json()["detail"]
    assert detail == printing_api.RUN_RECORD_EXPIRED
    # #10295: the route is not known here, so the text names no queue of Bambuddy's.
    assert "expired" in detail and "Bambuddy" not in detail
    assert "Print again" not in detail
    assert queued.call_count == 1


def test_temporal_unreachable_is_a_503_and_writes_nothing(
    client: TestClient, model: str, app: FastAPI, pg_conninfo: str
) -> None:
    output_id = prepared(client, model)
    state = getattr(app.state, STATE_ATTR)
    runs = state.print_runs
    state.print_runs = dataclasses.replace(runs, client=connect_lazily("127.0.0.1:1", "default"))
    try:
        response = start(client, output_id, body())
    finally:
        state.print_runs = runs

    assert response.status_code == 503, response.text
    assert response.json()["type"].endswith("/temporal-unavailable")
    assert response.headers["Retry-After"] == "5"
    # Which failure it is depends on the host: a refused port fails the first connect at
    # once (CI: `TemporalUnreachableError`, nothing written), while one that hangs runs
    # into the route's bound, which cannot say whether a start got through. Either way
    # the flag and the detail agree (review #1316 (13) 1a); each path is pinned by the
    # stub tests below.
    problem = response.json()
    if problem["may_have_started"]:
        assert problem["detail"] == printing_api.TEMPORAL_DOWN_DETAIL
    else:
        assert problem["detail"] == printing_api.TEMPORAL_UNREACHABLE_DETAIL
    with psycopg.connect(pg_conninfo) as conn:
        assert conn.execute("SELECT count(*) FROM print_runs").fetchone() == (0,)


def _failure(error: BaseException) -> Exception:
    failure = temporal_failure(error, "print-x")
    assert failure is not None
    return failure


@respx.mock
def test_only_a_failed_connect_says_nothing_was_queued(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`TemporalUnreachableError` is the lazy client's failed first connect, which wrote
    no request, so only it says nothing was queued (review #1316 (9) 1a)."""
    output_id = prepared(client, model)

    async def failing_start(*args: Any, **kwargs: Any) -> AcceptAnswer:
        raise TemporalUnreachableError("blip")

    monkeypatch.setattr(printing_api, "start_command", failing_start)

    response = start(client, output_id, body())

    assert response.status_code == 503, response.text
    assert response.json()["type"].endswith("/temporal-unavailable")
    assert "background service" in response.text and "Temporal" not in response.text
    assert "Nothing was queued" in response.text
    assert response.json()["may_have_started"] is False


@pytest.mark.parametrize(
    "error",
    [
        # An `UNAVAILABLE` response, or a bound that expired with Temporal down: either
        # may follow a persisted start (review #1316 (9) 1a).
        TemporalUnavailableError("blip"),
        temporal_failure(RPCError("blip", RPCStatusCode.UNAVAILABLE, b""), "x"),
    ],
)
@respx.mock
def test_an_unavailable_temporal_may_have_started_the_run(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch, error: Exception
) -> None:
    output_id = prepared(client, model)

    async def failing_start(*args: Any, **kwargs: Any) -> AcceptAnswer:
        raise error

    monkeypatch.setattr(printing_api, "start_command", failing_start)

    response = start(client, output_id, body())

    assert response.status_code == 503, response.text
    assert response.json()["type"].endswith("/temporal-unavailable")
    assert "background service" in response.text and "Temporal" not in response.text
    assert "Nothing was queued" not in response.text
    assert "a retry picks this request up" in response.text
    # The client re-sends the same request_id, never a new one (review #1316 (13) 1a).
    assert response.json()["may_have_started"] is True


@pytest.mark.parametrize(
    "code",
    [
        RPCStatusCode.DEADLINE_EXCEEDED,
        # A namespace past its rate limit, or a busy server (review #1316 4).
        RPCStatusCode.RESOURCE_EXHAUSTED,
        # The rest of the codes Temporal's own client retries, and a cancelled call
        # (review #1316 1a).
        RPCStatusCode.ABORTED,
        RPCStatusCode.INTERNAL,
        RPCStatusCode.UNKNOWN,
        RPCStatusCode.DATA_LOSS,
        RPCStatusCode.OUT_OF_RANGE,
        RPCStatusCode.CANCELLED,
    ],
)
@respx.mock
def test_a_transient_rpc_error_is_temporal_unavailable(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch, code: RPCStatusCode
) -> None:
    output_id = prepared(client, model)

    async def failing_start(*args: Any, **kwargs: Any) -> AcceptAnswer:
        # What `start_command` raises for it (`tests/test_commands.py`).
        raise _failure(RPCError("blip", code, b""))

    monkeypatch.setattr(printing_api, "start_command", failing_start)

    response = start(client, output_id, body())

    assert response.status_code == 503, response.text
    assert response.json()["type"].endswith("/temporal-unavailable")
    # Each may follow a persisted start, as `DEADLINE_EXCEEDED` does (review #1316 (8) 1).
    assert "Nothing was queued" not in response.text
    assert "a retry picks this request up" in response.text
    # The client re-sends the same request_id, never a new one (review #1316 (13) 1a).
    assert response.json()["may_have_started"] is True
    # Temporal answered (or gRPC ended the call): not a network problem (review #1316
    # (9) 1b).
    assert "answer" not in response.json()["detail"]
    assert "busy right now" in response.text


@respx.mock
def test_a_missing_namespace_is_temporal_unavailable(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A namespace Temporal does not (yet) know is read as the reconciler reads it:
    worth sending again, never a 500 (review #1316 (12) 1)."""
    output_id = prepared(client, model)

    async def failing_start(*args: Any, **kwargs: Any) -> AcceptAnswer:
        raise _failure(namespace_not_found_error())

    monkeypatch.setattr(printing_api, "start_command", failing_start)

    response = start(client, output_id, body())

    assert response.status_code == 503, response.text
    assert response.json()["detail"] == printing_api.TEMPORAL_BUSY_DETAIL
    assert response.json()["may_have_started"] is True


@pytest.mark.parametrize(
    "code",
    [
        RPCStatusCode.NOT_FOUND,
        RPCStatusCode.PERMISSION_DENIED,
        RPCStatusCode.UNAUTHENTICATED,
        RPCStatusCode.INVALID_ARGUMENT,
        RPCStatusCode.FAILED_PRECONDITION,
        RPCStatusCode.UNIMPLEMENTED,
    ],
)
@respx.mock
def test_a_permanent_rpc_error_is_a_500_logged_at_error(
    client: TestClient,
    model: str,
    app: FastAPI,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    code: RPCStatusCode,
) -> None:
    """Review #1061 (3) 3: a refusal is a misconfiguration, not a blip, so it is never
    "try again shortly", and its own problem type says so (review #1316 (2) 7)."""
    output_id = prepared(client, model)

    async def failing_start(*args: Any, **kwargs: Any) -> AcceptAnswer:
        raise _failure(RPCError("permission denied", code, b""))

    monkeypatch.setattr(printing_api, "start_command", failing_start)

    with caplog.at_level("ERROR"):
        response = TestClient(app, raise_server_exceptions=False).post(
            f"/api/v1/print/outputs/{output_id}/run", json=body()
        )

    assert response.status_code == 500, response.text
    assert response.json()["type"].endswith("/temporal-refused")
    assert response.json()["may_have_started"] is True
    assert "permission denied" not in response.text
    # Some refusals come after the start was persisted (review #1316 4).
    assert "Nothing was queued" not in response.text
    assert any(record.levelname == "ERROR" for record in caplog.records)


def _insert_run(conninfo: str, output_id: str, key: str) -> str:
    run_id = uuid.uuid4().hex
    with psycopg.connect(conninfo) as conn:
        conn.execute(
            "INSERT INTO print_runs (id, output_id, idempotency_key, status)"
            " VALUES (%s, %s, %s, 'running')",
            (run_id, output_id, key),
        )
    return run_id


def test_a_live_run_found_by_its_key_is_returned_without_touching_bambuddy(
    client: TestClient, model: str, pg_conninfo: str
) -> None:
    """Our record is read first (§4.2): a retry answers with the run in flight, even
    with Bambuddy unreachable (no route is mocked here) and without calling Temporal."""
    output_id = prepared(client, model)
    request = body()
    key = run_key(output_id, PrintRunRequest.model_validate(request))
    live = _insert_run(pg_conninfo, output_id, key)

    response = start(client, output_id, request)

    assert response.status_code == 200, response.text
    assert response.json()["id"] == live
    assert response.json()["status"] == "running"


@respx.mock
def test_the_run_survives_the_app_that_accepted_it(
    settings: Settings, model: str, gate: Gate
) -> None:
    """The process that answered 202 goes away mid-slice; the next one, on the same
    database and queue, finishes the run (#1052: run 3c241a88 was lost this way)."""
    with TestClient(create_app(settings)) as first:
        seed_app_sb_spools(first)
        output_id = prepared(first, model)
        upload_route()
        run_routes()
        gated_slice_routes(gate)
        queued = queue_route()
        run_id = start(first, output_id, body()).json()["id"]
    gate.open()
    with TestClient(create_app(settings)) as second:
        ended = follow_run(second, run_id, timeout=90)
    assert ended["status"] == "succeeded", ended
    assert queued.call_count == 1


def test_the_key_is_the_output_and_the_request_not_its_spelling() -> None:
    one = PrintRunRequest.model_validate(json.loads(json.dumps(body())))
    reordered = PrintRunRequest.model_validate(dict(reversed(list(body().items()))))
    assert run_key("a" * 32, one) == run_key("a" * 32, reordered)
    assert run_key("a" * 32, one) != run_key("b" * 32, one)
    assert run_key("a" * 32, one) != run_key(
        "a" * 32, PrintRunRequest.model_validate(run_request(copies=2))
    )


def test_the_request_id_is_part_of_the_key_and_its_absence_keeps_the_old_key() -> None:
    plain = PrintRunRequest.model_validate(body())
    one = PrintRunRequest.model_validate({**body(), "request_id": "one"})
    two = PrintRunRequest.model_validate({**body(), "request_id": "two"})
    assert len({run_key("a" * 32, r) for r in (plain, one, two)}) == 3
    # An older client that sends none keeps the key it had before the field existed.
    before = json.dumps(
        plain.model_dump(
            mode="json",
            exclude={
                "request_id": True,
                "print_sequence": True,
                "rack_position": True,
                "rack_algorithm": True,
                "filament_profiles": True,
                "supports": True,
                "prime_tower": True,
                "plate_ids": True,
                "folder_id": True,
                "printer": True,
                "accepted_fixes": True,
                # #5352: a field the old model did not have, so not in its dump.
                "path": True,
                # #5571: nor this one.
                "part_settings": True,
                # #2998: nor these.
                "process_overrides": True,
                "dropped_settings": True,
                # #9179: nor this one.
                "filament_settings": True,
                # #9992: nor this one.
                "filament_process_values": True,
                # #10166: nor this one.
                "repair_mesh": True,
                # #11654: nor this one.
                "file_settings": True,
                # #10312: nor this one.
                "choices_for": True,
                # #6262 Task 7 review I1: nor the plan's ``ids``, here its default "bb".
                "filament_plan": {"ids"},
            },
        ),
        sort_keys=True,
        separators=(",", ":"),
    )
    assert run_key("a" * 32, plain) == hashlib.sha256(f"{'a' * 32}\n{before}".encode()).hexdigest()


def test_a_folder_is_part_of_the_key_only_when_chosen() -> None:
    """#3651: a print into a library folder is not the same run as one into the inbox."""
    plain = PrintRunRequest.model_validate(body())
    into = PrintRunRequest.model_validate({**body(), "folder_id": 30})
    other = PrintRunRequest.model_validate({**body(), "folder_id": 31})
    assert len({run_key("a" * 32, r) for r in (plain, into, other)}) == 3


def test_the_print_sequence_is_part_of_the_key_only_when_chosen() -> None:
    """#907: a request with no sequence keeps the key it had before the field existed,
    and each sequence is a print of its own."""
    plain = PrintRunRequest.model_validate(body())
    by_object = PrintRunRequest.model_validate({**body(), "print_sequence": "by object"})
    by_layer = PrintRunRequest.model_validate({**body(), "print_sequence": "by layer"})
    assert len({run_key("a" * 32, r) for r in (plain, by_object, by_layer)}) == 3
    assert "print_sequence" not in json.dumps(plain.model_dump(mode="json", exclude_none=True))


def test_filament_profiles_are_part_of_the_key_only_when_chosen() -> None:
    """#717: no profiles keeps the key from before the field existed; a profile makes a
    print of its own, however often it is named."""
    plain = PrintRunRequest.model_validate(body())
    silk = PrintRunRequest.model_validate({**body(), "filament_profiles": ["silk-pla"]})
    twice = PrintRunRequest.model_validate({**body(), "filament_profiles": ["silk-pla"] * 2})
    empty = PrintRunRequest.model_validate({**body(), "filament_profiles": []})
    assert run_key("a" * 32, plain) == run_key("a" * 32, empty)
    assert run_key("a" * 32, plain) != run_key("a" * 32, silk)
    assert run_key("a" * 32, silk) == run_key("a" * 32, twice)


def test_supports_are_part_of_the_key_only_when_chosen() -> None:
    """#1899: no choice keeps the key from before the field existed, and each choice
    is a print of its own."""
    plain = PrintRunRequest.model_validate(body())
    tree = PrintRunRequest.model_validate({**body(), "supports": {"enabled": True}})
    none = PrintRunRequest.model_validate({**body(), "supports": {"enabled": False}})
    assert len({run_key("a" * 32, r) for r in (plain, tree, none)}) == 3


def test_the_prime_tower_is_part_of_the_key_only_when_chosen() -> None:
    """#3628: no choice keeps the key from before the field existed, and each choice
    is a print of its own."""
    plain = PrintRunRequest.model_validate(body())
    on = PrintRunRequest.model_validate({**body(), "prime_tower": {"enabled": True}})
    sparse = PrintRunRequest.model_validate(
        {**body(), "prime_tower": {"enabled": True, "no_sparse_layers": True}}
    )
    off = PrintRunRequest.model_validate({**body(), "prime_tower": {"enabled": False}})
    assert len({run_key("a" * 32, r) for r in (plain, on, sparse, off)}) == 4
    # Off is off, whatever "No sparse layers" came with it (#3648 review).
    off_sparse = PrintRunRequest.model_validate(
        {**body(), "prime_tower": {"enabled": False, "no_sparse_layers": True}}
    )
    assert run_key("a" * 32, off_sparse) == run_key("a" * 32, off)


def test_the_run_key_is_unchanged_without_the_field() -> None:
    """#9992: a request that does not name "Apply filament process values" keys as it did
    before the field existed; each choice is a print of its own."""
    plain = PrintRunRequest.model_validate(body())
    unset = PrintRunRequest.model_validate({**body(), "filament_process_values": None})
    on = PrintRunRequest.model_validate({**body(), "filament_process_values": True})
    off = PrintRunRequest.model_validate({**body(), "filament_process_values": False})
    assert run_key("a" * 32, plain) == run_key("a" * 32, unset)
    assert len({run_key("a" * 32, r) for r in (plain, on, off)}) == 3


def test_chosen_plates_are_part_of_the_key_only_when_sent() -> None:
    """#3652: no plate list keeps the key from before the field existed; the same plates
    in another order or named twice are the same print."""
    plain = PrintRunRequest.model_validate(body())
    some = PrintRunRequest.model_validate({**body(), "plate_ids": [1, 3]})
    again = PrintRunRequest.model_validate({**body(), "plate_ids": [3, 1, 3]})
    other = PrintRunRequest.model_validate({**body(), "plate_ids": [1, 2]})
    assert "plate_ids" not in json.dumps(plain.model_dump(mode="json", exclude_none=True))
    assert run_key("a" * 32, some) == run_key("a" * 32, again)
    assert len({run_key("a" * 32, r) for r in (plain, some, other)}) == 3


def test_one_chosen_plate_is_that_plates_print() -> None:
    """#3762 review: `plate_ids=[2]` queues what `plate_id=2` does, so it is the same
    run, under the key from before plate lists existed."""
    alone = PrintRunRequest.model_validate({**body(), "plate_ids": [2, 2]})
    by_id = PrintRunRequest.model_validate({**body(), "plate_id": 2})
    assert (alone.plate_id, alone.plate_ids) == (2, None)
    assert run_key("a" * 32, alone) == run_key("a" * 32, by_id)
    # A body without plates keeps its set fields, so `exclude_unset` dumps (a batch's
    # request id) are what they were before the fold (#3768 review).
    plain = PrintRunRequest.model_validate(body())
    assert not {"plate_id", "plate_ids"} & plain.model_fields_set
    assert "plate_id" not in plain.model_dump(exclude_unset=True)
    # Several plates move `plate_id` to the first without marking it sent, so a dump
    # re-reads to the same request; one plate marks it, so the dump names that plate.
    several = PrintRunRequest.model_validate({**body(), "plate_ids": [3, 2]})
    assert several.plate_id == 2 and "plate_id" not in several.model_fields_set
    assert PrintRunRequest.model_validate(several.model_dump(exclude_unset=True)) == several
    assert "plate_id" in alone.model_fields_set
    assert PrintRunRequest.model_validate(alone.model_dump(exclude_unset=True)) == alone
    # All plates still wins over a chosen one.
    every = PrintRunRequest.model_validate({**body(), "all_plates": True, "plate_ids": [2]})
    assert every.asked_plates() is None


def test_the_rack_pick_is_part_of_the_key_only_when_chosen() -> None:
    """#836: a request with no rack position or algorithm keeps the key it had before
    the fields existed, and each choice is a print of its own."""
    plain = PrintRunRequest.model_validate(body())
    by_hand = PrintRunRequest.model_validate({**body(), "rack_position": 3})
    other_hand = PrintRunRequest.model_validate({**body(), "rack_position": 4})
    oldest = PrintRunRequest.model_validate({**body(), "rack_algorithm": "oldest_first"})
    keys = {run_key("a" * 32, r) for r in (plain, by_hand, other_hand, oldest)}
    assert len(keys) == 4
    dumped = json.dumps(plain.model_dump(mode="json", exclude_none=True))
    assert "rack_position" not in dumped and "rack_algorithm" not in dumped


def test_an_unknown_run_is_a_404(client: TestClient) -> None:
    response = client.get(f"/api/v1/print/runs/{uuid.uuid4().hex}")
    assert response.status_code == 404
    assert client.get("/api/v1/print/runs/not-a-run").status_code == 422


@respx.mock
def test_a_repeat_of_an_ended_run_never_holds_the_request_past_its_budget(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review #1061 F2: the second start after a closing run gets what is left of one
    budget under the proxy's 15 s, or the request is answered still-accepting."""
    output_id = prepared(client, model)
    ended_run = PrintRun(
        id="run-old",
        subject=f"output:{output_id}",
        status="succeeded",
        created_at=datetime.now(UTC),
    )
    starts: list[timedelta] = []

    async def slow_start(
        *args: Any, deadline: timedelta = timedelta(seconds=10), **kwargs: Any
    ) -> AcceptAnswer:
        starts.append(deadline)
        await asyncio.sleep(1.0)
        return AcceptAnswer(run=ended_run, repeated=True)

    async def stored(run_id: str) -> PrintRun:
        return ended_run

    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    monkeypatch.setattr(printing_api, "ACCEPT_BUDGET", 1.5)
    monkeypatch.setattr(printing_api, "start_command", slow_start)
    monkeypatch.setattr(state.print_runs.store, "get", stored)

    response = start(client, output_id, body())

    assert response.status_code == 503, response.text
    assert response.json()["type"] == operations_api.STILL_ACCEPTING_PROBLEM
    assert len(starts) == 1


@respx.mock
def test_a_repeat_of_an_ended_run_still_open_after_the_wait_is_still_accepting(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Our record no longer repeats the ended run, and its execution outlived
    `CLOSING_WAIT` (a loaded worker had not closed it yet): the second start attached to
    it again and answered its old run, so a deliberate reprint got the last print's
    copy back (`test_a_copy_deleted_in_bambuddy_is_dropped_and_uploaded_again`). The
    client is told to send it again instead, and that request starts the new run."""
    output_id = prepared(client, model)
    ended_run = PrintRun(
        id="run-old",
        subject=f"output:{output_id}",
        status="succeeded",
        created_at=datetime.now(UTC),
    )
    starts: list[timedelta] = []

    async def still_open(
        *args: Any, deadline: timedelta = timedelta(seconds=10), **kwargs: Any
    ) -> AcceptAnswer:
        starts.append(deadline)
        return AcceptAnswer(run=ended_run, repeated=True)

    async def stored(run_id: str) -> PrintRun:
        return ended_run

    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    monkeypatch.setattr(printing_api, "CLOSING_WAIT", 0.1)
    monkeypatch.setattr(printing_api, "start_command", still_open)
    monkeypatch.setattr(state.print_runs.store, "get", stored)

    response = start(client, output_id, body())

    assert response.status_code == 503, response.text
    assert response.json()["type"] == operations_api.STILL_ACCEPTING_PROBLEM
    assert len(starts) == 2


@respx.mock
def test_an_execution_ended_before_it_answered_is_still_accepting(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review #1061 1c: an execution terminated before its Update answered recorded
    nothing, so the client is told to send the same request again, never a bare 500."""
    output_id = prepared(client, model)

    async def closed_start(*args: Any, **kwargs: Any) -> AcceptAnswer:
        raise CommandClosedError("print-x")

    monkeypatch.setattr(printing_api, "start_command", closed_start)

    response = start(client, output_id, body())

    assert response.status_code == 503, response.text
    assert response.json()["type"] == operations_api.STILL_ACCEPTING_PROBLEM


@pytest.mark.parametrize(
    "path", ["/api/v1/print/outputs/{output_id}/run", "/api/v1/print/library/{file_id}/run"]
)
def test_the_run_routes_document_their_temporal_problems(app: FastAPI, path: str) -> None:
    """Review #1316 (10) 3: the 500 and 503 problem types reach ``openapi.json``."""
    spec = app.openapi()
    responses = spec["paths"][path]["post"]["responses"]
    for code, problems in (
        ("500", [operations_api.TEMPORAL_REFUSED_PROBLEM]),
        (
            "503",
            [operations_api.TEMPORAL_UNAVAILABLE_PROBLEM, operations_api.STILL_ACCEPTING_PROBLEM],
        ),
    ):
        declared = responses[code]
        assert all(problem in declared["description"] for problem in problems)
        schema = declared["content"]["application/problem+json"]["schema"]
        assert {"type", "status", "detail"} <= set(schema["required"])
    # Each detail the route sends is the one its description quotes (review #1316 (11) 1,
    # (12) 2), and the 500 names the check's unexpected failure too.
    assert printing_api.TEMPORAL_REFUSED_DETAIL in responses["500"]["description"]
    assert "about:blank" in responses["500"]["description"]
    assert UNEXPECTED_DETAIL in responses["500"]["description"]
    for detail in (
        printing_api.TEMPORAL_UNREACHABLE_DETAIL,
        printing_api.TEMPORAL_DOWN_DETAIL,
        printing_api.TEMPORAL_BUSY_DETAIL,
        printing_api.STILL_CHECKING_DETAIL,
    ):
        assert detail in responses["503"]["description"]
    assert "did not answer or could not start it" in responses["503"]["description"]
    assert "may_have_started" in responses["503"]["description"]
    assert "may_have_started" in responses["500"]["description"]
    # The check's refusals pass through with their own status.
    assert "own status" in responses["default"]["description"]


def wait_for(condition: Any, timeout: float = 60.0) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < deadline, "timed out waiting"
        time.sleep(0.02)


def cancel_run(reaper: WorkflowReaper, conninfo: str, run_id: str) -> None:
    """Cancel the run's execution, as the Temporal UI does, and wait until its history
    holds the request."""
    with psycopg.connect(conninfo) as conn:
        row = conn.execute("SELECT workflow_id FROM print_runs WHERE id = %s", (run_id,)).fetchone()
    assert row is not None and reaper.client is not None
    handle = reaper.client.get_workflow_handle(row[0])
    reaper.run(handle.cancel())

    def requested() -> bool:
        history = reaper.run(handle.fetch_history())
        return any(
            event.event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CANCEL_REQUESTED
            for event in history.events
        )

    wait_for(requested)


@respx.mock
def test_a_cancel_before_anything_is_queued_is_a_409_that_says_so(
    client: TestClient, model: str, gate: Gate, pg_conninfo: str, workflow_reaper: WorkflowReaper
) -> None:
    """#1312: a cancel while the slice runs, before any enqueue, is recorded as a
    cancel (409), never the 500 "failed unexpectedly while preparing"."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    gated_slice_routes(gate)
    queued = queue_route()

    run = start(client, output_id, body()).json()
    assert gate.reached.wait(60)
    cancel_run(workflow_reaper, pg_conninfo, run["id"])
    gate.open()
    ended = follow_run(client, run["id"])

    assert ended["status"] == "failed"
    assert ended["error"]["status"] == 409
    assert ended["error"]["detail"] == CANCELLED_UNQUEUED.detail
    assert ended["may_have_queued"] is False
    assert not queued.called


@respx.mock
def test_a_cancel_after_plate_1_is_queued_says_it_may_be_queued_and_queues_no_more(
    client: TestClient,
    model: str,
    paths: DataPaths,
    gate: Gate,
    pg_conninfo: str,
    workflow_reaper: WorkflowReaper,
) -> None:
    """#1312: all plates; plate 1 is queued, then the run is cancelled while plate 2
    slices. The run is a 409 that says a plate may be queued, and plate 2 is not."""
    output_id = prepared(client, model)
    rewrite_model(client, output_id, lambda path: add_plate(path, 2))
    upload_route()
    run_routes()
    respx.route(method="POST", path__regex=r"/api/v1/library/files/\d+/slice").mock(
        side_effect=[
            httpx.Response(202, json={"job_id": 9, "status": "pending"}),
            httpx.Response(202, json={"job_id": 10, "status": "pending"}),
        ]
    )
    respx.get(f"{API}/slice-jobs/9").mock(
        return_value=httpx.Response(
            200, json={"id": 9, "status": "completed", "result": {"library_file_id": 52}}
        )
    )
    slice_kept(52)
    respx.get(f"{API}/slice-jobs/10").mock(side_effect=gate.slice_job)
    queued = queue_route()

    run = start(client, output_id, run_request(all_plates=True)).json()
    assert gate.reached.wait(60)
    assert queued.call_count == 1
    cancel_run(workflow_reaper, pg_conninfo, run["id"])
    gate.open()
    ended = follow_run(client, run["id"])

    assert ended["status"] == "failed"
    assert ended["may_have_queued"] is True
    assert ended["error"]["status"] == 409
    assert ended["error"]["detail"] == CANCELLED_QUEUEING.detail
    assert queued.call_count == 1


@respx.mock
def test_a_cancel_while_the_last_plate_is_queued_still_ends_succeeded(
    client: TestClient, model: str, pg_conninfo: str, workflow_reaper: WorkflowReaper
) -> None:
    """#1312: the cancel arrives while the only plate's ``POST /queue/`` is in flight.
    That POST is not undone, so the run is recorded as it queued: ``succeeded``."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    gated_slice_routes(opened := Gate())
    opened.open()
    queue_gate = threading.Event()
    reached = threading.Event()

    async def slow_queue(request: httpx.Request) -> httpx.Response:
        reached.set()
        while not queue_gate.is_set():
            await asyncio.sleep(0.01)
        return httpx.Response(
            200,
            json={
                "id": 51,
                "printer_id": 1,
                "library_file_id": 77,
                "position": 1,
                "status": "queued",
                "plate_id": 1,
            },
        )

    queued = respx.post(f"{API}/queue/").mock(side_effect=slow_queue)
    try:
        run = start(client, output_id, body()).json()
        assert reached.wait(60)
        cancel_run(workflow_reaper, pg_conninfo, run["id"])
    finally:
        queue_gate.set()
    ended = follow_run(client, run["id"])

    assert ended["status"] == "succeeded", ended
    assert ended["error"] is None
    assert ended["result"]["queue_item_ids"] == [51]
    assert queued.call_count == 1


@respx.mock
def test_a_run_no_worker_has_accepted_yet_is_followed_to_its_run(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2793 (spec 2026-10-13): with `Prefer: respond-async` a run whose `accepted`
    Update has not answered within `FAST_ACCEPT` is a 202 to follow, not a 503 to send
    again; following that Update answers the run once it is recorded, and it prints
    once. The check's printer read is held to keep the Update from answering."""
    monkeypatch.setattr(printing_api, "FAST_ACCEPT", timedelta(seconds=1))
    monkeypatch.setattr(commands_module, "FOLLOW_WAIT", timedelta(seconds=1))
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    slice_routes()
    queued = queue_route()
    held = threading.Event()
    printers = recording("printers.json")

    async def held_printers(request: httpx.Request) -> httpx.Response:
        while not held.is_set():
            await asyncio.sleep(0.01)
        return httpx.Response(200, json=printers)

    respx.get(f"{API}/printers/").mock(side_effect=held_printers)
    request_id = uuid.uuid4().hex
    try:
        posted = client.post(
            f"/api/v1/print/outputs/{output_id}/run",
            json={**body(), "request_id": request_id},
            headers={"Prefer": "respond-async"},
        )
        assert posted.status_code == 202, posted.text
        accepting = posted.json()
        assert accepting["status"] == "accepting"
        assert accepting["update_id"] == request_id
        assert accepting["workflow_id"].startswith("print-")

        still = client.post(accepting["follow_url"])
        assert still.status_code == 202, still.text
    finally:
        held.set()
    answered = follow_until_answered(client, accepting["follow_url"])

    assert answered.status_code == 200, answered.text
    run = answered.json()
    assert run["status"] == "running" and run["repeated"] is False
    assert follow_run(client, run["id"])["status"] == "succeeded"
    assert queued.call_count == 1


def test_only_a_press_with_a_request_id_is_offered_the_202(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review #2834: without a `request_id`, a repeat of an ended run must start anew
    (`ended`), which a follow cannot tell from this request's own run. Such a request
    keeps the 503 re-send even when it asks to follow."""
    output_id = prepared(client, model)

    async def slow(*args: Any, **kwargs: Any) -> AcceptAnswer:
        raise CommandStillAcceptingError("print-x")

    monkeypatch.setattr(printing_api, "start_command", slow)
    prefer = {"Prefer": "respond-async"}
    anonymous = client.post(f"/api/v1/print/outputs/{output_id}/run", json=body(), headers=prefer)
    pressed = client.post(
        f"/api/v1/print/outputs/{output_id}/run",
        json={**body(), "request_id": "r" * 32},
        headers=prefer,
    )

    assert anonymous.status_code == 503, anonymous.text
    assert anonymous.json()["type"] == operations_api.STILL_ACCEPTING_PROBLEM
    assert pressed.status_code == 202, pressed.text
    assert pressed.json()["update_id"] == "r" * 32


@pytest.mark.parametrize("request_id", ["press/1", ".", ".."])
def test_a_request_id_a_follow_url_cannot_carry_keeps_the_resend(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch, request_id: str
) -> None:
    """#3078: the `request_id` is the follow URL's last segment, and Starlette asserts on a
    `/` in one, so such a press is the 503 re-send it was, not a 500. A dot-only one is
    collapsed out of the path by clients and proxies (review #2834)."""
    output_id = prepared(client, model)

    async def slow(*args: Any, **kwargs: Any) -> AcceptAnswer:
        raise CommandStillAcceptingError("print-x")

    monkeypatch.setattr(printing_api, "start_command", slow)
    response = client.post(
        f"/api/v1/print/outputs/{output_id}/run",
        json={**body(), "request_id": request_id},
        headers={"Prefer": "respond-async"},
    )

    assert response.status_code == 503, response.text
    assert response.json()["type"] == operations_api.STILL_ACCEPTING_PROBLEM


def test_a_followed_run_is_the_whole_run_and_attributed_as_the_route_does(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review #2834: the follow answers a `PrintRun` with every field (not some other
    member of its response union), and attributes it in Activity as the run route does."""
    run = PrintRun(
        id="run-followed",
        subject="output:x",
        status="succeeded",
        created_at=datetime.now(UTC),
        finished_at=datetime.now(UTC),
    )

    async def answered(*args: Any, **kwargs: Any) -> AcceptAnswer:
        return AcceptAnswer(run=run)

    attributed: list[str] = []

    async def attribute(index: object, activity_id: str) -> None:
        attributed.append(activity_id)

    monkeypatch.setattr(printing_api, "follow_update", answered)
    monkeypatch.setattr(commands_api, "attribute_request", attribute)
    response = client.post("/api/v1/commands/print-x/updates/r1")

    assert response.status_code == 200, response.text
    assert response.json() == run.model_dump(mode="json")
    assert attributed == ["print_run:run-followed"]


def test_following_a_refused_run_answers_the_refusal(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The follow answers a refusal as the run route would have (review #2834)."""

    async def refused(*args: Any, **kwargs: Any) -> AcceptAnswer:
        return AcceptAnswer(
            refusal=PrintRunError(
                type="about:blank", status=422, title="Unprocessable", detail="no 0.2 nozzle"
            )
        )

    monkeypatch.setattr(printing_api, "follow_update", refused)
    response = client.post("/api/v1/commands/print-x/updates/r1")
    assert response.status_code == 422, response.text
    assert response.json()["detail"] == "no 0.2 nozzle"


def test_following_a_run_temporal_does_not_know_says_to_send_it_again(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def unknown(*args: Any, **kwargs: Any) -> AcceptAnswer:
        raise CommandResendError("print-x")

    monkeypatch.setattr(printing_api, "follow_update", unknown)
    response = client.post("/api/v1/commands/print-x/updates/r1")
    assert response.status_code == 409, response.text
    assert response.json()["type"] == COMMAND_RESEND_PROBLEM


def test_a_library_press_with_a_request_id_is_offered_the_202(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review #2834: the library route hands its request to `accept_run` as the output
    route does, so a slow start of a library file's run is a 202 to follow too."""
    configure(client)

    async def slow(*args: Any, **kwargs: Any) -> AcceptAnswer:
        raise CommandStillAcceptingError("print-x")

    monkeypatch.setattr(printing_api, "start_command", slow)
    pressed = client.post(
        "/api/v1/print/library/89/run",
        json={**body(), "request_id": "r" * 32},
        headers={"Prefer": "respond-async"},
    )

    assert pressed.status_code == 202, pressed.text
    assert pressed.json()["update_id"] == "r" * 32
    assert pressed.headers["preference-applied"] == "respond-async"


@respx.mock
def test_a_followed_run_the_check_refuses_answers_the_refusal(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review #2834, end to end on a real worker: a run answered 202 whose check then
    refuses it (Bambuddy has no such printer) is that refusal when followed, and
    nothing is sent to the printer."""
    monkeypatch.setattr(printing_api, "FAST_ACCEPT", timedelta(seconds=1))
    monkeypatch.setattr(commands_module, "FOLLOW_WAIT", timedelta(seconds=1))
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    slice_routes()
    queued = queue_route()
    held = threading.Event()

    async def no_printers(request: httpx.Request) -> httpx.Response:
        while not held.is_set():
            await asyncio.sleep(0.01)
        return httpx.Response(200, json=[])

    respx.get(f"{API}/printers/").mock(side_effect=no_printers)
    try:
        posted = client.post(
            f"/api/v1/print/outputs/{output_id}/run",
            json={**body(), "request_id": uuid.uuid4().hex},
            headers={"Prefer": "respond-async"},
        )
        assert posted.status_code == 202, posted.text
    finally:
        held.set()
    answered = follow_until_answered(client, posted.json()["follow_url"])

    assert answered.status_code == 422, answered.text
    assert "has no printer 1" in answered.json()["detail"]
    assert queued.call_count == 0


def test_a_print_follow_refuses_a_supersedes(client: TestClient) -> None:
    """Review #2834: `supersedes` is a render's; on a print's follow it is refused, not
    silently ignored."""
    response = client.post("/api/v1/commands/print-x/updates/r1", params={"supersedes": "j"})
    assert response.status_code == 422, response.text
