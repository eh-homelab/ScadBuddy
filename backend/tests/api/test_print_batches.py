"""#2672 — a batch print: one stepped dialog over several library files, kept in
Postgres so a reload resumes it, and queued as each file's own library run."""

from __future__ import annotations

import asyncio
import json
import threading
import time
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from typing import Any, LiteralString, cast

import httpx
import pytest
import respx
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
from psycopg.errors import LockNotAvailable
from psycopg.types.json import Jsonb
from temporalio.client import WorkflowHandle
from temporalio.exceptions import ApplicationError
from temporalio.service import RPCError, RPCStatusCode

from scadbuddy import main
from scadbuddy.api import library_print, print_batches
from scadbuddy.api.accepted_fixes import Fixes
from scadbuddy.api.operations import STILL_ACCEPTING_PROBLEM, TEMPORAL_UNAVAILABLE_PROBLEM
from scadbuddy.api.print_batch_activities import print_batch_activities
from scadbuddy.api.print_batches import batch_request_id
from scadbuddy.api.printing import STILL_CHECKING_DETAIL, _answered
from scadbuddy.bambuddy.print_run import (
    DISAGREEING_PRINTER_PROBLEM,
    PICK_AGAIN,
    PrintRunRequest,
    _named_printer,
)
from scadbuddy.bambuddy.runs import PrintRunError, PrintRunStore
from scadbuddy.batches import queue
from scadbuddy.batches.component import PRINT_BATCHES
from scadbuddy.batches.queue import (
    FILE_ACTIVITY,
    FINISH_ACTIVITY,
    INVALID_INPUT,
    PLAN_ACTIVITY,
    queue_state,
    start_queue,
)
from scadbuddy.batches.store import (
    BatchChoice,
    BatchItem,
    BatchOutcome,
    NewBatchFile,
    PrintBatchStore,
)
from scadbuddy.core.problems import ApiError
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.main import BATCH_TTL, PENDING_BATCH_TTL
from scadbuddy.printers.component import PRINTERS
from scadbuddy.printers.models import PrinterRow
from scadbuddy.printers.store import PrinterStore
from scadbuddy.workflows.print_activities import problem
from scadbuddy.workflows.print_models import AcceptAnswer
from tests.api.test_print_filaments import queue_route, slice_routes
from tests.api.test_print_library import SLICED_RUN, sliced_3mf, sliced_file
from tests.api.test_print_run_choices import follow_run, run_routes
from tests.api.test_send import BASE, configure
from tests.api.test_settings_runtime import _state
from tests.conftest import PgPool
from tests.support.printers import linked_printer

pytestmark = pytest.mark.requires_postgres

BATCHES = "/api/v1/print/batches"
API = f"{BASE}/api/v1"


@pytest.fixture(autouse=True)
def _no_background_prune(monkeypatch: pytest.MonkeyPatch) -> None:
    """The app's prune Schedule runs once at boot whatever the sweep interval, and its
    claims sweep prunes the batches on this test's schema at any point of the test
    (#4639): it pruned the batch a test had aged before the test's own prune could, and
    deadlocked with an outcome. These tests run the prune themselves. The stub is the
    claims sweep's too, so no test here may rely on claims being swept (#4640 review)."""

    async def no_sweep(_state: object) -> None:
        return None

    monkeypatch.setattr(main, "_sweep_claims_and_batches_logged", no_sweep)


def new_batch(client: TestClient, *ids: int) -> Any:
    response = client.post(
        BATCHES,
        json={
            "files": [
                {"library_file_id": i, "filename": f"file-{i}.gcode.3mf", "sliced": True}
                for i in ids
            ]
        },
    )
    assert response.status_code == 201, response.text
    return response.json()


def choose(client: TestClient, batch_id: str, position: int, **choice: object) -> Any:
    response = client.put(f"{BATCHES}/{batch_id}/items/{position}", json=choice)
    assert response.status_code == 200, response.text
    return response.json()


#: How long a test waits for Queue all's workflow to end.
QUEUE_WAIT_S = 60.0


def settled(client: TestClient, batch_id: str) -> Any:
    """The batch once its Queue all's workflow has ended (#9479), read as the dialog reads
    it until ``queueing`` is false."""
    deadline = time.monotonic() + QUEUE_WAIT_S
    while True:
        read = client.get(f"{BATCHES}/{batch_id}")
        assert read.status_code == 200, read.text
        if not read.json()["queueing"]:
            return read.json()
        if time.monotonic() > deadline:
            pytest.fail(f"Queue all of batch {batch_id} still runs after {QUEUE_WAIT_S} s")
        time.sleep(0.1)


def queue_all(client: TestClient, batch_id: str, *, status: int = 202) -> Any:
    """Queue all, then the batch once its workflow has ended. ``status`` is the POST's: 202
    when it starts the workflow, 200 when every kept file had started already."""
    response = client.post(f"{BATCHES}/{batch_id}/queue")
    assert response.status_code == status, response.text
    assert response.json()["queueing"] is (status == 202)
    return settled(client, batch_id)


def test_a_batch_keeps_its_step_and_choices_for_a_reload(client: TestClient) -> None:
    """What each step chose, and the step in view, read back as they were left."""
    batch = new_batch(client, 104, 105, 106)
    assert [item["library_file_id"] for item in batch["items"]] == [104, 105, 106]
    assert batch["step"] == 0 and batch["status"] == "open"

    choose(
        client,
        batch["id"],
        0,
        request={**SLICED_RUN, "plate_id": 1},
        summary={"printer": "H2C", "plate": "Plate 1", "spools": ["PLA Blue"]},
        problems=["No spool for slot 2."],
    )
    choose(client, batch["id"], 1, skipped=True)
    assert client.put(f"{BATCHES}/{batch['id']}/step", json={"step": 2}).status_code == 200

    resumed = client.get(f"{BATCHES}/{batch['id']}").json()
    assert resumed["step"] == 2
    first, second, third = resumed["items"]
    assert first["request"]["printer_id"] == 1
    assert first["request"]["filament_plan"]["slots"] == [{"slot_id": 1, "spool_id": 9}]
    # What was not sent stays unsent: the run applies the remembered project.
    assert "project_id" not in first["request"] or first["request"]["project_id"] is None
    assert first["summary"]["spools"] == ["PLA Blue"]
    assert first["problems"] == ["No spool for slot 2."]
    assert second["skipped"] is True and second["request"] is None
    assert third["request"] is None and third["skipped"] is False


def test_a_batch_refuses_a_file_twice_an_unknown_step_and_an_unknown_batch(
    client: TestClient,
) -> None:
    twice = client.post(
        BATCHES,
        json={
            "files": [
                {"library_file_id": 1, "filename": "a"},
                {"library_file_id": 1, "filename": "a"},
            ]
        },
    )
    assert twice.status_code == 422
    batch = new_batch(client, 104)
    # The review is the step after the last file; nothing is past it.
    assert client.put(f"{BATCHES}/{batch['id']}/step", json={"step": 1}).status_code == 200
    assert client.put(f"{BATCHES}/{batch['id']}/step", json={"step": 2}).status_code == 422
    assert client.put(f"{BATCHES}/{batch['id']}/items/5", json={}).status_code == 404
    assert client.get(f"{BATCHES}/nope").status_code == 404
    assert client.delete(f"{BATCHES}/{batch['id']}").status_code == 204
    assert client.get(f"{BATCHES}/{batch['id']}").status_code == 404


@respx.mock
def test_queue_all_runs_each_chosen_file_and_reports_each(client: TestClient) -> None:
    """Each chosen file's own library run: a sliced file that fits and one sliced for
    another model both queue (a sliced file is never refused, #2671), a file Bambuddy no
    longer has is refused as a single print would be, one with no choices is said to be,
    and a skipped and a removed one are left out entirely."""
    configure(client)
    sliced_file(104)
    sliced_file(105, sliced_3mf(printer_model="Bambu Lab X1 Carbon"))
    respx.get(f"{API}/library/files/109").mock(return_value=httpx.Response(404))
    run_routes()
    sliced = slice_routes()
    queued = queue_route()
    batch = new_batch(client, 104, 105, 106, 107, 108, 109)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    choose(client, batch["id"], 1, request=SLICED_RUN)
    choose(client, batch["id"], 3, request=SLICED_RUN, skipped=True)
    choose(client, batch["id"], 4, request=SLICED_RUN, removed=True)
    choose(client, batch["id"], 5, request=SLICED_RUN)

    done = queue_all(client, batch["id"])

    # A file refused and one unchosen: open still, so they can be fixed and sent again.
    assert done["status"] == "open"
    outcomes = [item["outcome"] for item in done["items"]]
    assert [o and o["status"] for o in outcomes] == [
        "started",
        "started",
        "unchosen",
        None,
        None,
        "refused",
    ]
    assert outcomes[5]["detail"]
    first, other_model = (follow_run(client, outcomes[n]["run_id"]) for n in (0, 1))
    assert first["status"] == "succeeded"
    assert other_model["status"] == "succeeded"
    assert any(
        warning["kind"] == "sliced-other-model" for warning in other_model["result"]["warnings"]
    )
    assert queued.call_count == 2
    sent = sorted(json.loads(call.request.content)["library_file_id"] for call in queued.calls)
    assert sent == [104, 105]
    assert not sliced.called
    # A started file no longer changes; an unchosen one still can.
    assert client.put(f"{BATCHES}/{batch['id']}/items/0", json={}).status_code == 409
    assert client.put(f"{BATCHES}/{batch['id']}/items/2", json={}).status_code == 200


@respx.mock
def test_a_refused_file_never_stops_the_files_after_it(client: TestClient) -> None:
    """#9479: Queue all's workflow sends each kept file in order; a file refused in the
    middle is recorded, and the files after it still start. It is sent once."""
    configure(client)
    sliced_file(104)
    sliced_file(105)
    gone = respx.get(f"{API}/library/files/109").mock(return_value=httpx.Response(404))
    run_routes()
    queued = queue_route()
    batch = new_batch(client, 104, 109, 105)
    for position in range(3):
        choose(client, batch["id"], position, request=SLICED_RUN)

    done = queue_all(client, batch["id"])

    assert [i["outcome"]["status"] for i in done["items"]] == ["started", "refused", "started"]
    assert done["status"] == "open"  # the refused file can be edited and sent again
    refused_reads = gone.call_count
    for n in (0, 2):
        assert follow_run(client, done["items"][n]["outcome"]["run_id"])["status"] == "succeeded"
    assert queued.call_count == 2
    assert gone.call_count == refused_reads


@respx.mock
def test_queue_all_remembers_each_started_files_choices_and_plate(client: TestClient) -> None:
    """#9520: a started file's step choices (`remember`) are remembered for the file, and its
    printer keeps the plate of the step saved last, as a print remembers them: an earlier
    step's remembered plate does not keep a later step's out (#9762). A refused file, and a
    file chosen with nothing to remember, remember nothing."""
    configure(client)
    sliced_file(104)
    sliced_file(105)
    respx.get(f"{API}/library/files/109").mock(return_value=httpx.Response(404))
    run_routes()
    queue_route()
    batch = new_batch(client, 104, 109, 105)
    remember = {"tier": "fine", "process_name": "0.12mm Fine @BBL X1C"}

    def plate(bed_type: str) -> dict[str, Any]:
        choices = cast(dict[str, Any], SLICED_RUN["choices"])
        return {**SLICED_RUN, "choices": {**choices, "bed_type": bed_type}}

    choose(client, batch["id"], 0, request=plate("Cool Plate"), remember=remember)
    choose(client, batch["id"], 1, request=plate("Cool Plate"), remember=remember)
    choose(client, batch["id"], 2, request=plate("Engineering Plate"))
    store = _state(client).settings_store
    assert store.library_choices(104).tier is None  # nothing until the file starts

    done = queue_all(client, batch["id"])

    assert [i["outcome"]["status"] for i in done["items"]] == ["started", "refused", "started"]
    assert store.library_choices(104).tier == "fine"
    assert store.library_choices(104).process_name == "0.12mm Fine @BBL X1C"
    assert store.library_choices(109).tier is None
    assert store.library_choices(105).tier is None
    assert store.load().bed_type_of(bambuddy_printer_id=1) == "Engineering Plate"


@respx.mock
def test_queue_all_gives_a_printer_the_later_plate_of_steps_saved_at_one_instant(
    client: TestClient,
) -> None:
    """#9762: two steps whose choices were saved at the same instant: the later file
    started still sets its printer's plate."""
    configure(client)
    sliced_file(104)
    sliced_file(105)
    run_routes()
    queue_route()
    batch = new_batch(client, 104, 105)
    choices = cast(dict[str, Any], SLICED_RUN["choices"])
    for position, bed_type in enumerate(("Cool Plate", "Engineering Plate")):
        request = {**SLICED_RUN, "choices": {**choices, "bed_type": bed_type}}
        choose(client, batch["id"], position, request=request)
    _sql(
        _state(client).components.get(PRINT_BATCHES),
        "UPDATE print_batch_items SET chosen_at = '2026-01-01T00:00:00Z' WHERE batch_id = %s",
        (batch["id"],),
    )

    done = queue_all(client, batch["id"])

    assert [i["outcome"]["status"] for i in done["items"]] == ["started", "started"]
    store = _state(client).settings_store
    assert store.load().bed_type_of(bambuddy_printer_id=1) == "Engineering Plate"


@respx.mock
def test_queue_all_keeps_choices_and_a_plate_remembered_after_the_step(
    client: TestClient,
) -> None:
    """#9762: a file printed on its own after its batch step was saved keeps that print's
    remembered choices, and its printer that print's plate: Queue all writes the step's
    older ones only over values remembered before the step."""
    configure(client)
    sliced_file(104)
    run_routes()
    queue_route()
    batch = new_batch(client, 104)
    choices = cast(dict[str, Any], SLICED_RUN["choices"])
    request = {**SLICED_RUN, "choices": {**choices, "bed_type": "Cool Plate"}}
    choose(client, batch["id"], 0, request=request, remember={"tier": "fine"})
    # The single print's remembered choices and plate, saved after the step.
    single = client.put("/api/v1/print/library/104/choices", json={"tier": "draft"})
    assert single.status_code == 200, single.text
    printer = linked_printer(client, 1)
    plate = client.put(
        f"/api/v1/print/printers/{printer}/bed-type", json={"bed_type": "Textured PEI Plate"}
    )
    assert plate.status_code == 200, plate.text

    done = queue_all(client, batch["id"])

    assert done["items"][0]["outcome"]["status"] == "started", done["items"][0]
    store = _state(client).settings_store
    assert store.library_choices(104).tier == "draft"
    assert store.load().bed_type_of(bambuddy_printer_id=1) == "Textured PEI Plate"
    follow_run(client, done["items"][0]["outcome"]["run_id"])


@respx.mock
def test_queue_all_remembers_no_printer_removed_since_the_step(client: TestClient) -> None:
    """#9924: a step saved naming printer B, then B removed: Queue all on printer A
    remembers the step's other choices, and no remembered choice names B."""
    configure(client)
    sliced_file(104)
    run_routes()
    queue_route()
    gone = linked_printer(client, 7)
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN, remember={"tier": "fine", "printer": gone})
    _state(client).components.get(PRINTERS).store.delete(gone)

    done = queue_all(client, batch["id"])

    assert done["items"][0]["outcome"]["status"] == "started", done["items"][0]
    store = _state(client).settings_store
    assert store.library_choices(104).tier == "fine"
    assert store.library_choices(104).printer is None
    assert all(c.printer != gone for c in store.load().model_print_choices.values())
    follow_run(client, done["items"][0]["outcome"]["run_id"])


def _gated_starts(monkeypatch: pytest.MonkeyPatch) -> tuple[threading.Event, list[int]]:
    """Each file's start waits for the returned gate, and records its file id first."""
    gate = threading.Event()
    started: list[int] = []
    real = library_print.start_library_run

    async def gated(file_id: int, request: PrintRunRequest, **rest: Any) -> Any:
        started.append(file_id)
        await asyncio.to_thread(gate.wait, QUEUE_WAIT_S)
        return await real(file_id, request, **rest)

    monkeypatch.setattr(print_batches, "start_library_run", gated)
    return gate, started


@respx.mock
def test_queue_all_answers_once_its_workflow_starts_and_the_files_go_on_after(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9479: Queue all no longer sends the files inside the request. It answers 202 once
    the workflow has started, and the batch says it is queueing while the files go out."""
    gate, started = _gated_starts(monkeypatch)
    configure(client)
    sliced_file(104)
    sliced_file(105)
    run_routes()
    queued = queue_route()
    batch = new_batch(client, 104, 105)
    for position in range(2):
        choose(client, batch["id"], position, request=SLICED_RUN)

    response = client.post(f"{BATCHES}/{batch['id']}/queue")

    assert response.status_code == 202, response.text
    assert response.json()["queueing"] is True
    assert response.json()["status"] == "open"
    assert client.get(f"{BATCHES}/{batch['id']}").json()["queueing"] is True
    gate.set()
    done = settled(client, batch["id"])
    assert [i["outcome"]["status"] for i in done["items"]] == ["started", "started"]
    assert done["status"] == "queued"
    assert started == [104, 105]
    for item in done["items"]:
        follow_run(client, item["outcome"]["run_id"])
    assert queued.call_count == 2


@respx.mock
def test_queue_all_sent_again_while_it_runs_joins_it(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9479: a second Queue all (a reload, a second press) while the workflow runs joins
    that run: each file is started once."""
    gate, started = _gated_starts(monkeypatch)
    configure(client)
    sliced_file(104)
    sliced_file(105)
    run_routes()
    queued = queue_route()
    batch = new_batch(client, 104, 105)
    for position in range(2):
        choose(client, batch["id"], position, request=SLICED_RUN)
    assert client.post(f"{BATCHES}/{batch['id']}/queue").status_code == 202

    again = client.post(f"{BATCHES}/{batch['id']}/queue")

    assert again.status_code == 202, again.text
    gate.set()
    done = settled(client, batch["id"])
    assert started == [104, 105]
    assert done["status"] == "queued"
    for item in done["items"]:
        follow_run(client, item["outcome"]["run_id"])
    assert queued.call_count == 2


def test_a_read_of_an_unknown_batch_asks_temporal_nothing(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10943: the 404 does not wait on the workflow's describe."""
    asked: list[str] = []

    async def describe(client: Any, batch_id: str) -> bool | None:
        asked.append(batch_id)
        return None

    monkeypatch.setattr(print_batches, "queue_state", describe)
    assert client.get(f"{BATCHES}/nope").status_code == 404
    assert asked == []


@respx.mock
def test_a_read_that_says_queue_all_ended_shows_what_it_did(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10929: a read that answers ``queueing`` false shows the batch as Queue all left
    it. The workflow ends while the read runs: its describe opens the gate and answers
    only once the workflow has closed, so a batch read before the describe is stale."""
    gate, started = _gated_starts(monkeypatch)

    async def closes_meanwhile(client: Any, batch_id: str) -> bool | None:
        gate.set()
        async with asyncio.timeout(QUEUE_WAIT_S):
            while (state := await queue_state(client, batch_id)) is not False:
                await asyncio.sleep(0.05)
        return state

    configure(client)
    sliced_file(104)
    run_routes()
    queued = queue_route()
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    assert client.post(f"{BATCHES}/{batch['id']}/queue").status_code == 202
    monkeypatch.setattr(print_batches, "queue_state", closes_meanwhile)

    read = client.get(f"{BATCHES}/{batch['id']}")

    assert read.status_code == 200, read.text
    assert read.json()["queueing"] is False
    assert started == [104]
    assert read.json()["status"] == "queued", read.json()
    follow_run(client, read.json()["items"][0]["outcome"]["run_id"])
    assert queued.call_count == 1


@respx.mock
def test_a_steps_accepted_fixes_are_applied_as_a_single_prints(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9479: a step's saved request carries its ``accepted_fixes``; Queue all checks and
    applies them for that file, as ``POST /print/library/{id}/run`` does, rather than
    refusing them (422)."""
    amended: list[tuple[int, list[str]]] = []

    def for_library(self: Fixes, file_id: int) -> Any:
        async def amend(request: PrintRunRequest) -> PrintRunRequest:
            amended.append((file_id, list(request.accepted_fixes)))
            return request

        return amend

    monkeypatch.setattr(Fixes, "for_library", for_library)
    configure(client)
    sliced_file(104)
    run_routes()
    queue_route()
    batch = new_batch(client, 104)
    fix = "a" * 32
    choose(client, batch["id"], 0, request={**SLICED_RUN, "accepted_fixes": [fix]})

    done = queue_all(client, batch["id"])

    assert done["items"][0]["outcome"]["status"] == "started", done["items"][0]
    assert amended == [(104, [fix])]
    follow_run(client, done["items"][0]["outcome"]["run_id"])


def test_queue_all_with_temporal_out_of_reach_is_a_503(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9479: a workflow that could not be started is said, to press again; nothing was
    marked pending."""

    async def down(*_: Any, **__: Any) -> None:
        raise RPCError("unavailable", RPCStatusCode.UNAVAILABLE, b"")

    monkeypatch.setattr(print_batches, "start_queue", down)
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)

    response = client.post(f"{BATCHES}/{batch['id']}/queue")

    assert response.status_code == 503, response.text
    assert response.json()["type"] == TEMPORAL_UNAVAILABLE_PROBLEM
    assert client.get(f"{BATCHES}/{batch['id']}").json()["items"][0]["outcome"] is None


@pytest.mark.parametrize(
    ("name", "raw"),
    [
        (PLAN_ACTIVITY, {}),
        (PLAN_ACTIVITY, "b1"),
        (FILE_ACTIVITY, {"batch_id": "b1"}),
        (FILE_ACTIVITY, {"batch_id": "b1", "position": -1}),
        (FILE_ACTIVITY, {"batch_id": "b1", "position": True}),
        (FINISH_ACTIVITY, {"batch_id": ""}),
    ],
)
async def test_a_step_refuses_an_input_no_retry_mends(name: str, raw: object) -> None:
    """Go's workflow sends JSON objects; one that names no batch or position is a
    non-retryable ``invalid_input``, before any state is read."""

    def no_state() -> Any:
        raise AssertionError("state read for a bad input")

    [step] = [a for a in print_batch_activities(no_state) if a.__name__ == name]
    with pytest.raises(ApplicationError) as raised:
        await step(raw)
    assert (raised.value.type, raised.value.non_retryable) == (INVALID_INPUT, True)


@respx.mock
def test_queue_all_sent_again_queues_nothing_twice(client: TestClient) -> None:
    """A Queue all retried (a reload mid-request, a second press) leaves a started file
    as it is."""
    configure(client)
    sliced_file(104)
    run_routes()
    queued = queue_route()
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    first = queue_all(client, batch["id"])
    follow_run(client, first["items"][0]["outcome"]["run_id"])

    # Every kept file has started: answered at once, with no workflow.
    again = queue_all(client, batch["id"], status=200)

    assert again["items"][0]["outcome"] == first["items"][0]["outcome"]
    assert queued.call_count == 1
    # Every file started: the batch is queued, and nothing in it changes.
    assert (first["status"], again["status"]) == ("queued", "queued")
    assert client.put(f"{BATCHES}/{batch['id']}/items/0", json={}).status_code == 409


@respx.mock
def test_still_checking_is_pending_and_queue_all_follows_the_same_run(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2718 review: a 503 "still checking" is not a refusal; the run may go on. The
    file is pending, the batch stays open, and Queue all again sends the same request_id
    rather than starting a second print."""
    configure(client)
    sliced_file(104)
    run_routes()
    queued = queue_route()
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    real = library_print.start_library_run
    sent: list[str | None] = []

    async def still_checking_once(file_id: int, request: PrintRunRequest, **rest: Any) -> Any:
        sent.append(request.request_id)
        if len(sent) == 1:
            raise ApiError(503, STILL_CHECKING_DETAIL, type_=STILL_ACCEPTING_PROBLEM)
        return await real(file_id, request, **rest)

    monkeypatch.setattr(print_batches, "start_library_run", still_checking_once)

    first = queue_all(client, batch["id"])

    assert first["status"] == "open"
    assert first["items"][0]["outcome"]["status"] == "pending"
    # Pending may be running: its choices cannot change into a second print.
    assert client.put(f"{BATCHES}/{batch['id']}/items/0", json={}).status_code == 409

    again = queue_all(client, batch["id"])

    assert again["items"][0]["outcome"]["status"] == "started"
    assert again["status"] == "queued"
    assert sent[0] is not None and sent == [sent[0], sent[0]]
    follow_run(client, again["items"][0]["outcome"]["run_id"])
    assert queued.call_count == 1


@pytest.mark.parametrize(
    ("error", "outcome"),
    [
        (ApiError(503, "Temporal is down.", may_have_started=False), "pending"),
        (ApiError(500, "Temporal refused.", may_have_started=True), "pending"),
        (ApiError(500, "Temporal refused.", may_have_started=False), "refused"),
        (ApiError(422, "No such plate."), "refused"),
        # Not an answer at all: pending, so the rest of the batch still goes (#2718 review).
        (RuntimeError("the run store went away"), "pending"),
    ],
)
async def test_only_an_answer_that_is_not_a_refusal_is_pending(
    monkeypatch: pytest.MonkeyPatch, error: Exception, outcome: str
) -> None:
    async def answers(*_: Any, **__: Any) -> Any:
        raise error

    monkeypatch.setattr(print_batches, "start_library_run", answers)
    item = BatchItem(
        position=0,
        library_file_id=104,
        filename="a",
        request=PrintRunRequest.model_validate(SLICED_RUN),
    )
    result = await print_batches._queue_one("b1", item, 0, *([None] * 6))  # type: ignore[arg-type]
    assert result.status == outcome


class _OneRow:
    """A registry of one row, ``Garage``, linked to ``linked`` (no Bambuddy printer by
    default, #4516)."""

    def __init__(self, linked: int | None = None) -> None:
        self.linked = linked

    def get(self, id: str) -> PrinterRow | None:
        now = datetime.now(UTC)
        return PrinterRow(
            id=id,
            serial="S",
            name="Garage",
            bambuddy_printer_id=self.linked,
            created_at=now,
            updated_at=now,
        )


@pytest.mark.parametrize(
    ("linked", "why"),
    [
        (None, "Garage is not linked to Bambuddy printer 1."),
        # #4577 review: re-linked to another Bambuddy printer since, the other refusal.
        (2, "Garage is Bambuddy printer 2 now, not 1."),
    ],
    ids=["unlinked", "relinked"],
)
async def test_a_step_whose_printer_was_unlinked_or_relinked_says_which_step_to_edit(
    monkeypatch: pytest.MonkeyPatch, linked: int | None, why: str
) -> None:
    """#4551: a stored step naming a row unlinked from Bambuddy since, or linked to
    another, is refused (#4516); its row says to edit that file's step and pick the
    printer there. The refusal is `_named_printer`'s own, carried as the run's refusal
    is, through the workflow's problem document and back."""

    refused: list[PrintRunError] = []

    async def answers(*_: Any, **__: Any) -> Any:
        try:
            await _named_printer("garage", 1, StoredSettings(), cast(PrinterStore, _OneRow(linked)))
        except ApiError as error:
            refusal = problem(error)
            refused.append(refusal)
            _answered(AcceptAnswer(refusal=refusal))
        raise AssertionError("the named printer was not refused")

    monkeypatch.setattr(print_batches, "start_library_run", answers)
    item = BatchItem(
        position=2,
        library_file_id=104,
        filename="bracket.3mf",
        request=PrintRunRequest.model_validate(SLICED_RUN),
    )
    result = await print_batches._queue_one("b1", item, 0, *([None] * 6))  # type: ignore[arg-type]
    assert (result.status, result.detail) == (
        "refused",
        f"disagreeing printer: {why} Edit bracket.3mf and pick its printer again.",
    )
    # #4589: either branch is the one problem type, its reason without PICK_AGAIN, and
    # both survive the problem document the batch reads the refusal from.
    [refusal] = refused
    assert (refusal.type, refusal.extensions["reason"]) == (
        DISAGREEING_PRINTER_PROBLEM,
        f"disagreeing printer: {why}",
    )


async def test_only_a_disagreeing_printer_names_the_step(monkeypatch: pytest.MonkeyPatch) -> None:
    """The step is named off the refusal's problem type, not its wording: another 422
    that happens to end the same way is the file's row word for word."""
    detail = f"Some other refusal. {PICK_AGAIN}"

    async def answers(*_: Any, **__: Any) -> Any:
        raise ApiError(422, detail)

    monkeypatch.setattr(print_batches, "start_library_run", answers)
    item = BatchItem(
        position=0,
        library_file_id=104,
        filename="bracket.3mf",
        request=PrintRunRequest.model_validate(SLICED_RUN),
    )
    result = await print_batches._queue_one("b1", item, 0, *([None] * 6))  # type: ignore[arg-type]
    assert (result.status, result.detail) == ("refused", detail)


def test_a_file_that_fails_to_start_twice_is_refused_so_it_can_be_left(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2718 review: an error that is not an answer leaves the file pending, which keeps
    it from being edited, skipped or removed and its batch from Cancel. The same request
    failing that way again is a fault, not an outage: refused, the file can be left."""

    async def broken(*_: Any, **__: Any) -> Any:
        raise RuntimeError("the run store went away")

    monkeypatch.setattr(print_batches, "start_library_run", broken)
    configure(client)
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)

    first = queue_all(client, batch["id"])["items"][0]["outcome"]
    assert first["status"] == "pending"
    assert client.put(f"{BATCHES}/{batch['id']}/items/0", json={"skipped": True}).status_code == 409

    again = queue_all(client, batch["id"])["items"][0]["outcome"]

    assert again["status"] == "refused"
    assert client.put(f"{BATCHES}/{batch['id']}/items/0", json={"skipped": True}).status_code == 200


@respx.mock
def test_a_start_that_answers_a_follow_is_a_refusal_not_an_outage(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#3886: an `assert` took the run's type on trust; failed, it read as an outage
    (pending). Queue all never asks for a follow, so one is a fault, shown as one."""

    async def follow(*_: Any, **__: Any) -> Any:
        return JSONResponse({"follow": "/print/runs/x"}, status_code=202)

    monkeypatch.setattr(print_batches, "start_library_run", follow)
    configure(client)
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)

    outcome = queue_all(client, batch["id"])["items"][0]["outcome"]

    assert outcome["status"] == "refused"
    assert outcome["detail"] == print_batches.NOT_A_RUN


def test_a_files_press_is_its_choices() -> None:
    """The same choices are the same run (a repeat re-attaches); changed ones after a
    refusal are a new one."""
    item = BatchItem(
        position=2,
        library_file_id=104,
        filename="a",
        request=PrintRunRequest.model_validate(SLICED_RUN),
    )
    same = item.model_copy(update={"request": PrintRunRequest.model_validate(SLICED_RUN)})
    other = item.model_copy(
        update={"request": PrintRunRequest.model_validate({**SLICED_RUN, "printer_id": 2})}
    )
    assert batch_request_id("b1", item) == batch_request_id("b1", same)
    assert batch_request_id("b1", item) != batch_request_id("b1", other)
    assert batch_request_id("b1", item).startswith("batch:b1:2:")
    assert len(batch_request_id("b" * 32, item)) <= 128


def test_a_choice_moves_the_step_in_the_same_write(client: TestClient) -> None:
    """#2718 review: Next saved the choice, then moved the step in a second PUT, so a
    failed second write left a saved choice on a step that had not moved. One write
    now carries both, and a step past the end refuses the choice with it."""
    batch = new_batch(client, 104, 105)

    moved = choose(client, batch["id"], 0, request=SLICED_RUN, step=1)

    assert moved["step"] == 1
    assert moved["items"][0]["request"] is not None
    past = client.put(f"{BATCHES}/{batch['id']}/items/1", json={"skipped": True, "step": 3})
    assert past.status_code == 422, past.text
    kept = client.get(f"{BATCHES}/{batch['id']}").json()
    assert (kept["step"], kept["items"][1]["skipped"]) == (1, False)
    # Without a step, the step stays where it is.
    assert choose(client, batch["id"], 1, skipped=True)["step"] == 1


@respx.mock
def test_a_queued_batchs_step_no_longer_moves(client: TestClient) -> None:
    configure(client)
    sliced_file(104)
    run_routes()
    queue_route()
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    assert queue_all(client, batch["id"])["status"] == "queued"

    moved = client.put(f"{BATCHES}/{batch['id']}/step", json={"step": 0})

    assert moved.status_code == 409, moved.text


async def test_a_batch_nobody_touched_for_a_week_is_forgotten(client: TestClient) -> None:
    """#2718 review: a batch closed without Cancel or Done (the tab closed) would stay
    for good; the claims sweep forgets one untouched past BATCH_TTL."""
    stale, fresh = new_batch(client, 104), new_batch(client, 105)
    store = _state(client).components.get(PRINT_BATCHES)
    _sql(
        store,
        "UPDATE print_batches SET updated_at = now() - %s WHERE id = %s",
        (BATCH_TTL + timedelta(hours=1), stale["id"]),
    )

    assert (await store.prune(BATCH_TTL, pending_older_than=PENDING_BATCH_TTL)).count == 1

    assert client.get(f"{BATCHES}/{stale['id']}").status_code == 404
    assert client.get(f"{BATCHES}/{fresh['id']}").status_code == 200


def _age(client: TestClient, batch_id: str, by: timedelta) -> None:
    store = _state(client).components.get(PRINT_BATCHES)
    _sql(store, "UPDATE print_batches SET updated_at = now() - %s WHERE id = %s", (by, batch_id))


async def test_a_batch_following_a_pending_file_is_kept_longer_and_named(
    client: TestClient,
) -> None:
    """#3798: the prune took a batch with a file still being checked, the very batch that
    follows that file's run, so a new batch could send it again. It is kept until
    PENDING_BATCH_TTL, then pruned by name so the log says which."""
    week, month = new_batch(client, 104), new_batch(client, 105)
    store = _state(client).components.get(PRINT_BATCHES)
    for batch in (week, month):
        await store.record_outcome(batch["id"], 0, BatchOutcome(status="pending"))
    _age(client, week["id"], BATCH_TTL + timedelta(hours=1))
    _age(client, month["id"], PENDING_BATCH_TTL + timedelta(hours=1))

    pruned = await store.prune(BATCH_TTL, pending_older_than=PENDING_BATCH_TTL)

    assert (pruned.count, pruned.pending) == (1, [month["id"]])
    assert client.get(f"{BATCHES}/{week['id']}").status_code == 200


async def test_a_batch_following_a_pending_file_cannot_be_deleted(client: TestClient) -> None:
    """#3798: only the dialog's close kept such a batch; the route deleted it for any
    other caller. It answers 409 now, and deletes it once nothing is pending."""
    batch = new_batch(client, 104)
    store = _state(client).components.get(PRINT_BATCHES)
    await store.record_outcome(batch["id"], 0, BatchOutcome(status="pending"))

    refused = client.delete(f"{BATCHES}/{batch['id']}")
    assert refused.status_code == 409, refused.text
    assert client.get(f"{BATCHES}/{batch['id']}").status_code == 200

    await store.record_outcome(batch["id"], 0, BatchOutcome(status="refused", detail="no"))
    assert client.delete(f"{BATCHES}/{batch['id']}").status_code == 204
    assert client.delete(f"{BATCHES}/{batch['id']}").status_code == 404


@respx.mock
def test_a_batch_whose_queue_all_runs_cannot_be_deleted(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9573: between two files no file is pending, but the workflow still has files to
    send. A delete then would leave them unsent with no error: it is refused until the
    workflow ends."""
    gate, _started = _gated_starts(monkeypatch)
    configure(client)
    sliced_file(104)
    run_routes()
    queue_route()
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    assert client.post(f"{BATCHES}/{batch['id']}/queue").status_code == 202

    refused = client.delete(f"{BATCHES}/{batch['id']}")

    assert refused.status_code == 409, refused.text
    assert refused.json()["type"] == print_batches.QUEUE_RUNNING_PROBLEM
    gate.set()
    done = settled(client, batch["id"])
    follow_run(client, done["items"][0]["outcome"]["run_id"])
    assert client.delete(f"{BATCHES}/{batch['id']}").status_code == 204


def test_a_batch_whose_queue_all_temporal_cannot_describe_is_kept(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9573: when Temporal does not answer, the batch's Queue all may still run, so the
    delete is refused and the read says it is queueing, so the dialog keeps following.
    The real ``queue_state`` reads a describe that hangs past its bound (#9737)."""
    batch = new_batch(client, 104)
    monkeypatch.setattr(queue, "READ_TIMEOUT_S", 0.3)
    real = WorkflowHandle.describe

    async def hangs(*_: Any, **__: Any) -> Any:
        await asyncio.Event().wait()

    monkeypatch.setattr(WorkflowHandle, "describe", hangs)

    refused = client.delete(f"{BATCHES}/{batch['id']}")

    assert refused.status_code == 409, refused.text
    assert refused.json()["type"] == print_batches.QUEUE_UNKNOWN_PROBLEM
    assert client.get(f"{BATCHES}/{batch['id']}").json()["queueing"] is True
    monkeypatch.setattr(WorkflowHandle, "describe", real)
    assert client.delete(f"{BATCHES}/{batch['id']}").status_code == 204


@respx.mock
def test_a_queue_all_sent_during_a_deletes_check_keeps_the_batch(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9737: a Queue all that lands after the delete has read Temporal, and before it
    deletes, keeps the batch: the delete sees its claim and refuses, so the workflow it
    starts never finds the batch gone (#9754: the delete holds no row while it reads)."""
    configure(client)
    sliced_file(104)
    run_routes()
    queue_route()
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    answers: list[httpx.Response] = []
    sender = threading.Thread(
        target=lambda: answers.append(client.post(f"{BATCHES}/{batch['id']}/queue"))
    )

    async def then_queue_all(*args: Any) -> bool | None:
        state = await queue_state(*args)
        sender.start()
        await asyncio.to_thread(sender.join, QUEUE_WAIT_S)
        return state

    monkeypatch.setattr(print_batches, "queue_state", then_queue_all)

    refused = client.delete(f"{BATCHES}/{batch['id']}")

    assert refused.status_code == 409, refused.text
    assert refused.json()["type"] == print_batches.QUEUE_STARTING_PROBLEM
    assert [answer.status_code for answer in answers] == [202], [a.text for a in answers]
    monkeypatch.setattr(print_batches, "queue_state", queue_state)
    done = settled(client, batch["id"])
    assert done["items"][0]["outcome"]["status"] == "started", done["items"][0]
    follow_run(client, done["items"][0]["outcome"]["run_id"])
    assert client.delete(f"{BATCHES}/{batch['id']}").status_code == 204


@respx.mock
def test_a_queue_all_start_that_times_out_keeps_the_batch_until_it_is_sure(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9754: a start that times out may still be taken by Temporal. A delete in the
    meantime is refused, so the start that lands after it finds its batch and sends its
    files. Once ``QUEUE_UNSURE`` has passed, the delete goes ahead."""
    configure(client)
    sliced_file(104)
    run_routes()
    queue_route()
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    accept = threading.Event()
    late: list[asyncio.Task[None]] = []

    async def times_out(temporal: Any, batch_id: str, **rest: Any) -> None:
        async def lands_later() -> None:
            await asyncio.to_thread(accept.wait, QUEUE_WAIT_S)
            await start_queue(temporal, batch_id, **rest)

        late.append(asyncio.get_running_loop().create_task(lands_later()))
        raise TimeoutError

    monkeypatch.setattr(print_batches, "start_queue", times_out)
    response = client.post(f"{BATCHES}/{batch['id']}/queue")
    assert response.status_code == 503, response.text

    refused = client.delete(f"{BATCHES}/{batch['id']}")

    assert refused.status_code == 409, refused.text
    assert refused.json()["type"] == print_batches.QUEUE_STARTING_PROBLEM
    accept.set()
    for _ in range(int(QUEUE_WAIT_S / 0.1)):
        if late[0].done():
            break
        time.sleep(0.1)
    late[0].result()
    done = settled(client, batch["id"])
    assert done["items"][0]["outcome"]["status"] == "started", done["items"][0]
    follow_run(client, done["items"][0]["outcome"]["run_id"])
    assert client.delete(f"{BATCHES}/{batch['id']}").status_code == 409
    store = _state(client).components.get(PRINT_BATCHES)
    _sql(
        store,
        "UPDATE print_batches SET queue_unsure_until = now() - interval '1 second' WHERE id = %s",
        (batch["id"],),
    )
    assert client.delete(f"{BATCHES}/{batch['id']}").status_code == 204


@respx.mock
def test_a_later_queue_all_answered_keeps_an_earlier_unanswered_start_unsure(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9754 review: Queue all A times out, Queue all B is answered and its run ends. B's
    answer must not end A's wait: a delete is refused until ``QUEUE_UNSURE`` has passed,
    so A's start that lands late still finds its batch."""
    configure(client)
    sliced_file(104)
    run_routes()
    queue_route()
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    accept = threading.Event()
    late: list[asyncio.Task[None]] = []

    async def times_out(temporal: Any, batch_id: str, **rest: Any) -> None:
        async def lands_later() -> None:
            await asyncio.to_thread(accept.wait, QUEUE_WAIT_S)
            await start_queue(temporal, batch_id, **rest)

        late.append(asyncio.get_running_loop().create_task(lands_later()))
        raise TimeoutError

    monkeypatch.setattr(print_batches, "start_queue", times_out)
    assert client.post(f"{BATCHES}/{batch['id']}/queue").status_code == 503
    monkeypatch.setattr(print_batches, "start_queue", start_queue)
    done = queue_all(client, batch["id"])
    assert done["items"][0]["outcome"]["status"] == "started", done["items"][0]
    follow_run(client, done["items"][0]["outcome"]["run_id"])

    refused = client.delete(f"{BATCHES}/{batch['id']}")

    assert refused.status_code == 409, refused.text
    assert refused.json()["type"] == print_batches.QUEUE_STARTING_PROBLEM
    accept.set()
    for _ in range(int(QUEUE_WAIT_S / 0.1)):
        if late[0].done():
            break
        time.sleep(0.1)
    late[0].result()
    settled(client, batch["id"])
    store = _state(client).components.get(PRINT_BATCHES)
    _sql(
        store,
        "UPDATE print_batches SET queue_unsure_until = now() - interval '1 second' WHERE id = %s",
        (batch["id"],),
    )
    assert client.delete(f"{BATCHES}/{batch['id']}").status_code == 204


@respx.mock
def test_a_queue_all_whose_claim_is_not_settled_answers_that_it_runs(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9924: Temporal took the start, then the claim's settle failed. The answer is still
    202, ``queueing``, and the claim stays unanswered: a delete is refused until
    ``QUEUE_UNSURE`` has passed, and then only while the workflow runs."""
    configure(client)
    sliced_file(104)
    run_routes()
    queue_route()
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    store = _state(client).components.get(PRINT_BATCHES)

    async def fails(batch_id: str, claim: int) -> None:
        raise ConnectionError("the database did not answer")

    monkeypatch.setattr(store, "settle_queue", fails)
    response = client.post(f"{BATCHES}/{batch['id']}/queue")

    assert response.status_code == 202, response.text
    assert response.json()["queueing"] is True
    refused = client.delete(f"{BATCHES}/{batch['id']}")
    assert refused.status_code == 409, refused.text
    assert refused.json()["type"] == print_batches.QUEUE_STARTING_PROBLEM
    done = settled(client, batch["id"])
    assert done["items"][0]["outcome"]["status"] == "started", done["items"][0]
    follow_run(client, done["items"][0]["outcome"]["run_id"])
    assert client.delete(f"{BATCHES}/{batch['id']}").status_code == 409
    _sql(
        store,
        "UPDATE print_batches SET queue_unsure_until = now() - interval '1 second' WHERE id = %s",
        (batch["id"],),
    )
    assert client.delete(f"{BATCHES}/{batch['id']}").status_code == 204


def _row_free(store: PrintBatchStore, batch_id: str) -> bool:
    """Whether another transaction can lock the batch's row at once: no transaction of
    the store holds it."""
    with store._pool.connection() as conn, conn.transaction():
        try:
            conn.execute("SELECT 1 FROM print_batches WHERE id = %s FOR UPDATE NOWAIT", (batch_id,))
        except LockNotAvailable:
            return False
    return True


@respx.mock
def test_queue_all_and_a_delete_hold_no_row_while_temporal_answers(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9754: a slow Temporal held a pool connection, in a transaction on the batch's row,
    for each Queue all start and each delete's describe."""
    configure(client)
    sliced_file(104)
    run_routes()
    queue_route()
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    store = _state(client).components.get(PRINT_BATCHES)
    free: list[bool] = []

    async def start_checked(*args: Any, **rest: Any) -> None:
        free.append(await asyncio.to_thread(_row_free, store, batch["id"]))
        await start_queue(*args, **rest)

    async def read_checked(*args: Any) -> bool | None:
        free.append(await asyncio.to_thread(_row_free, store, batch["id"]))
        return await queue_state(*args)

    monkeypatch.setattr(print_batches, "start_queue", start_checked)
    done = queue_all(client, batch["id"])
    follow_run(client, done["items"][0]["outcome"]["run_id"])
    # Only once Queue all has ended: its steps' own writes lock the row while it runs.
    monkeypatch.setattr(print_batches, "queue_state", read_checked)

    assert client.delete(f"{BATCHES}/{batch['id']}").status_code == 204
    assert free == [True, True]


async def test_a_claim_waits_for_a_delete_then_finds_no_batch(pg_pool: PgPool) -> None:
    """#9737: a Queue all claim that lands while a delete holds the batch's row waits for
    it, then finds no batch, so no workflow starts on a batch that is gone."""
    store = PrintBatchStore(pg_pool)
    batch = await store.create([NewBatchFile(library_file_id=104, filename="a.gcode.3mf")])
    with pg_pool.connection() as delete, delete.transaction():
        delete.execute("SET LOCAL lock_timeout = '20s'")
        pid = delete.execute("SELECT pg_backend_pid() AS pid").fetchone()
        assert pid is not None
        delete.execute("SELECT 1 FROM print_batches WHERE id = %s FOR UPDATE", (batch.id,))
        claiming = asyncio.create_task(store.claim_queue(batch.id, print_batches.QUEUE_UNSURE))
        for _ in range(200):
            if await asyncio.to_thread(_blocked_by, pg_pool, pid["pid"]):
                break
            await asyncio.sleep(0.05)
        else:
            pytest.fail("the claim never waited on the delete's lock")
        delete.execute("DELETE FROM print_batches WHERE id = %s", (batch.id,))
    assert await claiming is None


async def test_the_pending_batches_are_read_together(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#3798: each pending batch was read on its own (two queries and a pool checkout
    apiece). They are read in one go, each with its own files."""
    first, second = new_batch(client, 104, 105), new_batch(client, 106)
    store = _state(client).components.get(PRINT_BATCHES)
    for batch in (first, second):
        await store.record_outcome(batch["id"], 0, BatchOutcome(status="pending"))

    def one_at_a_time(*_: Any, **__: Any) -> Any:
        raise AssertionError("a pending batch was read on its own")

    monkeypatch.setattr(store, "_get", one_at_a_time)
    found = {
        batch.id: [item.library_file_id for item in batch.items]
        for batch in await store.with_pending()
    }

    assert found == {first["id"]: [104, 105], second["id"]: [106]}


async def test_an_edited_refusal_says_it_is_of_other_choices(client: TestClient) -> None:
    """#3798: after a refused file was edited, its row still read "Not queued: <the old
    refusal>" against choices that were not the ones refused. The refusal is kept, with
    its attempt, and marked stale; the same choices saved again leave it as it is."""
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    store = _state(client).components.get(PRINT_BATCHES)
    refusal = BatchOutcome(status="refused", detail="No spool for slot 2.", attempt=1)
    await store.record_outcome(batch["id"], 0, refusal)

    same = choose(client, batch["id"], 0, request=SLICED_RUN)["items"][0]["outcome"]
    assert same["stale"] is False
    edited = choose(client, batch["id"], 0, request={**SLICED_RUN, "copies": 2})
    outcome = edited["items"][0]["outcome"]

    assert (outcome["status"], outcome["attempt"], outcome["stale"]) == ("refused", 1, True)


async def test_an_edit_back_to_the_refused_choices_is_not_stale(client: TestClient) -> None:
    """#3932 review: once stale, a refusal stayed stale after the file was edited back
    to the very choices refused, and the row said they were others. Stale compares
    against the choices the refusal was of, not the last edit."""
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    store = _state(client).components.get(PRINT_BATCHES)
    refusal = BatchOutcome(status="refused", detail="No spool for slot 2.", attempt=1)
    await store.record_outcome(batch["id"], 0, refusal)

    away = choose(client, batch["id"], 0, request={**SLICED_RUN, "copies": 2})
    assert away["items"][0]["outcome"]["stale"] is True
    back = choose(client, batch["id"], 0, request=SLICED_RUN)["items"][0]["outcome"]

    assert (back["status"], back["attempt"], back["stale"]) == ("refused", 1, False)


async def test_a_queued_batchs_step_holds_against_a_late_move(client: TestClient) -> None:
    """#3798: the step's write took the batch open on an earlier read, so a Queue all
    landing in between still moved a queued batch's step."""
    batch = new_batch(client, 104)
    store = _state(client).components.get(PRINT_BATCHES)
    _sql(store, "UPDATE print_batches SET status = 'queued' WHERE id = %s", (batch["id"],))

    assert await store.set_step(batch["id"], 1) is None
    assert (await store.get(batch["id"])).step == 0  # type: ignore[union-attr]


async def test_a_step_move_racing_a_queue_all_is_a_409(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#3932 review: the route read the batch open, a Queue all queued it, then the step's
    write found it queued. The route answers 409 and the step holds."""
    batch = new_batch(client, 104)
    store = _state(client).components.get(PRINT_BATCHES)
    real = store.set_step

    async def queued_first(batch_id: str, step: int) -> object:
        _sql(store, "UPDATE print_batches SET status = 'queued' WHERE id = %s", (batch_id,))
        return await real(batch_id, step)

    monkeypatch.setattr(store, "set_step", queued_first)
    response = client.put(f"{BATCHES}/{batch['id']}/step", json={"step": 1})

    assert response.status_code == 409
    assert "queued already" in response.json()["detail"]
    assert (await store.get(batch["id"])).step == 0  # type: ignore[union-attr]


def _sql(store: PrintBatchStore, query: LiteralString, params: Sequence[object]) -> None:
    """The one place these tests write the tables under the store (#4068): a state its
    interface never makes (a batch untouched for a week, queued between a route's read
    and its write, a run failed after its 202)."""
    with store._pool.connection() as conn:
        conn.execute(query, params)


def _fail_run(client: TestClient, run_id: str, *, may_have_queued: bool) -> None:
    """The run failed after the 202 (a slice or an upload), as the workflow records it."""
    store = _state(client).components.get(PRINT_BATCHES)
    error = {"status": 502, "title": "Bad Gateway", "detail": "Bambuddy's slice failed."}
    _sql(
        store,
        "UPDATE print_runs SET status = 'failed', result = NULL, error = %s,"
        " enqueue_attempted = %s WHERE id = %s",
        (Jsonb(error), may_have_queued, run_id),
    )


@respx.mock
def test_a_run_that_failed_after_the_202_can_be_edited_and_sent_again_as_a_new_run(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2718 review: a started file stayed started when its run then failed, so it could
    neither change nor be sent again, and the batch never settled."""
    configure(client)
    sliced_file(104)
    run_routes()
    queued = queue_route()
    batch = new_batch(client, 104, 105)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    real = library_print.start_library_run
    sent: list[str | None] = []

    async def recorded(file_id: int, request: PrintRunRequest, **rest: Any) -> Any:
        sent.append(request.request_id)
        return await real(file_id, request, **rest)

    monkeypatch.setattr(print_batches, "start_library_run", recorded)
    first = queue_all(client, batch["id"])
    run_id = first["items"][0]["outcome"]["run_id"]
    follow_run(client, run_id)
    _fail_run(client, run_id, may_have_queued=False)

    read = client.get(f"{BATCHES}/{batch['id']}").json()

    failed = read["items"][0]["outcome"]
    assert (failed["status"], failed["run_id"]) == ("failed", run_id)
    assert failed["detail"] == "Bambuddy's slice failed."
    # Editable, as a refusal is.
    choose(client, batch["id"], 0, request=SLICED_RUN)

    again = queue_all(client, batch["id"])

    retried = again["items"][0]["outcome"]
    assert retried["status"] == "started" and retried["run_id"] != run_id
    assert retried["attempt"] == 1
    # The same choices, yet a new request_id: never re-attached to the failed run.
    assert len(sent) == 2 and sent[0] != sent[1]
    follow_run(client, retried["run_id"])
    assert queued.call_count == 2


@respx.mock
def test_a_run_that_may_have_queued_before_failing_stays_started(client: TestClient) -> None:
    """A run that failed after it tried to queue may be on Bambuddy's queue: sending it
    again could print it twice, so it is not reopened."""
    configure(client)
    sliced_file(104)
    run_routes()
    queue_route()
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    run_id = queue_all(client, batch["id"])["items"][0]["outcome"]["run_id"]
    follow_run(client, run_id)
    _fail_run(client, run_id, may_have_queued=True)

    read = client.get(f"{BATCHES}/{batch['id']}").json()

    assert read["items"][0]["outcome"]["status"] == "started"
    assert client.put(f"{BATCHES}/{batch['id']}/items/0", json={}).status_code == 409


async def test_queue_all_and_a_choice_never_cross(client: TestClient) -> None:
    """#2718 review: Queue all read a file, then sent it, so a PUT landing in between
    changed choices that were never what got sent. Queue all marks the file pending only
    while it is as read, and a choice never lands on a pending or started file."""
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    store = _state(client).components.get(PRINT_BATCHES)

    async def item() -> BatchItem:
        read = await store.get(batch["id"])
        assert read is not None
        return read.items[0]

    read = await item()
    choose(client, batch["id"], 0, request={**SLICED_RUN, "printer_id": 2})

    sending = BatchOutcome(status="pending")
    assert not await store.record_outcome(batch["id"], 0, sending, if_unchanged=read)
    assert (await item()).outcome is None

    now = await item()
    assert await store.record_outcome(batch["id"], 0, sending, if_unchanged=now)
    assert await store.choose(batch["id"], 0, BatchChoice(skipped=True)) is None
    assert (await item()).skipped is False


async def test_queue_all_counts_as_touching_the_batch(client: TestClient) -> None:
    """#2718 review: recording an outcome left ``updated_at`` alone, so a batch last
    queued a week after its last choice was pruned as untouched."""
    batch = new_batch(client, 104)
    store = _state(client).components.get(PRINT_BATCHES)
    _sql(
        store,
        "UPDATE print_batches SET updated_at = now() - %s WHERE id = %s",
        (BATCH_TTL + timedelta(hours=1), batch["id"]),
    )

    await store.record_outcome(batch["id"], 0, BatchOutcome(status="unchosen"))

    assert (await store.prune(BATCH_TTL, pending_older_than=PENDING_BATCH_TTL)).count == 0


async def test_reading_a_batch_counts_as_touching_it(client: TestClient) -> None:
    """#2718 review: a batch someone keeps reopening on its review, changing nothing,
    was pruned as untouched."""
    batch = new_batch(client, 104)
    store = _state(client).components.get(PRINT_BATCHES)
    _sql(
        store,
        "UPDATE print_batches SET updated_at = now() - %s WHERE id = %s",
        (BATCH_TTL + timedelta(hours=1), batch["id"]),
    )

    assert client.get(f"{BATCHES}/{batch['id']}").status_code == 200

    assert (await store.prune(BATCH_TTL, pending_older_than=PENDING_BATCH_TTL)).count == 0


async def test_a_batch_is_queued_only_while_every_kept_file_has_started(
    client: TestClient,
) -> None:
    """#2718 review: Queue all checked the batch settled, then marked it queued. A failed
    run reopening it in between was overwritten; the mark now checks as it lands."""
    batch = new_batch(client, 104, 105)
    store = _state(client).components.get(PRINT_BATCHES)
    started = BatchOutcome(status="started", run_id="r1")
    await store.record_outcome(batch["id"], 0, started)
    await store.record_outcome(batch["id"], 1, BatchOutcome(status="failed", run_id="r2"))

    assert not await store.mark_queued(batch["id"])
    assert (await store.get(batch["id"])).status == "open"  # type: ignore[union-attr]

    await store.record_outcome(batch["id"], 1, started.model_copy(update={"run_id": "r3"}))
    assert await store.mark_queued(batch["id"])
    assert (await store.get(batch["id"])).status == "queued"  # type: ignore[union-attr]


async def test_a_batchs_started_runs_are_read_in_one_go(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2718 review: one read for every started run, not one each per GET or save."""
    batch = new_batch(client, 104, 105)
    store = _state(client).components.get(PRINT_BATCHES)
    for position in (0, 1):
        await store.record_outcome(
            batch["id"], position, BatchOutcome(status="started", run_id=f"run-{position}")
        )
    asked: list[list[str]] = []

    async def get_many(self: Any, run_ids: list[str]) -> dict[str, Any]:
        asked.append(run_ids)
        return {}

    async def get(self: Any, run_id: str) -> None:
        raise AssertionError("read one at a time")

    monkeypatch.setattr(PrintRunStore, "get_many", get_many)
    monkeypatch.setattr(PrintRunStore, "get", get)

    assert client.get(f"{BATCHES}/{batch['id']}").status_code == 200
    assert asked == [["run-0", "run-1"]]


async def test_a_batch_kept_for_a_pending_file_is_listed_to_resume(client: TestClient) -> None:
    """#2718 review: Cancel keeps a batch with a file still being checked, so Queue all
    can follow its run; this list is how the Library finds it again. A batch with
    nothing pending, or queued, is not listed."""
    kept = new_batch(client, 104, 105)
    new_batch(client, 106)  # nothing sent yet
    store = _state(client).components.get(PRINT_BATCHES)
    await store.record_outcome(kept["id"], 1, BatchOutcome(status="pending"))

    listed = client.get(BATCHES)

    assert listed.status_code == 200, listed.text
    assert [batch["id"] for batch in listed.json()] == [kept["id"]]


def test_a_removed_files_step_cannot_be_shown(client: TestClient) -> None:
    """#2718 review: the strip no longer shows a removed file, so its step is refused,
    on its own or moved with a choice, and so is the step of the file a choice removes."""
    batch = new_batch(client, 104, 105, 106)
    choose(client, batch["id"], 1, removed=True)
    step = f"{BATCHES}/{batch['id']}/step"

    assert client.put(step, json={"step": 1}).status_code == 422
    assert client.put(f"{BATCHES}/{batch['id']}/items/0", json={"step": 1}).status_code == 422
    assert (
        client.put(f"{BATCHES}/{batch['id']}/items/2", json={"removed": True, "step": 2})
    ).status_code == 422
    assert client.put(step, json={"step": 2}).status_code == 200
    assert client.put(step, json={"step": 3}).status_code == 200  # the review


@respx.mock
def test_a_run_that_fails_after_the_batch_is_queued_reopens_it_to_edit_and_send_again(
    client: TestClient,
) -> None:
    """#2718 review (Blocking): Queue all marks the batch queued once every run has its
    202, long before a slice can fail. A run failing after that left the batch queued,
    so its file could not be edited (409) or sent again, and the dialog showed Done."""
    configure(client)
    sliced_file(104)
    run_routes()
    queued = queue_route()
    batch = new_batch(client, 104)
    choose(client, batch["id"], 0, request=SLICED_RUN)
    first = queue_all(client, batch["id"])
    assert first["status"] == "queued"
    run_id = first["items"][0]["outcome"]["run_id"]
    follow_run(client, run_id)
    _fail_run(client, run_id, may_have_queued=False)

    read = client.get(f"{BATCHES}/{batch['id']}").json()

    assert read["status"] == "open"
    assert read["items"][0]["outcome"]["status"] == "failed"
    choose(client, batch["id"], 0, request=SLICED_RUN)
    again = queue_all(client, batch["id"])
    assert again["items"][0]["outcome"]["status"] == "started"
    assert again["items"][0]["outcome"]["run_id"] != run_id
    assert again["status"] == "queued"
    follow_run(client, again["items"][0]["outcome"]["run_id"])
    assert queued.call_count == 2


def test_queue_all_with_every_file_left_out_queues_nothing(client: TestClient) -> None:
    """#2718 review: with every file skipped or removed, Queue all marked a batch with
    nothing in it queued."""
    batch = new_batch(client, 104, 105)
    choose(client, batch["id"], 0, skipped=True)
    choose(client, batch["id"], 1, removed=True)

    response = client.post(f"{BATCHES}/{batch['id']}/queue")

    assert response.status_code == 422, response.text
    assert "nothing to queue" in response.json()["detail"]
    assert client.get(f"{BATCHES}/{batch['id']}").json()["status"] == "open"


def _blocked_by(pool: PgPool, pid: int) -> bool:
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE %s = ANY(pg_blocking_pids(pid)))"
            " AS blocked",
            (pid,),
        ).fetchone()
    assert row is not None
    return bool(row["blocked"])


@pytest.mark.parametrize("write", ["record_outcome", "choose"])
async def test_a_write_to_a_file_never_deadlocks_with_the_prune(
    pg_pool: PgPool, write: str
) -> None:
    """#4639: an outcome or a choice updated the file's row, then the batch's; the prune
    (and the route's delete) deletes the batch's row, whose cascade then takes the
    files'. Opposite orders: a write landing during the sweep's prune deadlocked, a 500.
    Here the prune's DELETE is played in its own two steps, the batch's row locked first
    (as the DELETE does), its cascade once the write waits on it."""
    store = PrintBatchStore(pg_pool)
    batch = await store.create([NewBatchFile(library_file_id=104, filename="a.gcode.3mf")])
    with pg_pool.connection() as prune, prune.transaction():
        prune.execute("SET LOCAL lock_timeout = '20s'")
        pid = prune.execute("SELECT pg_backend_pid() AS pid").fetchone()
        assert pid is not None
        prune.execute("SELECT 1 FROM print_batches WHERE id = %s FOR UPDATE", (batch.id,))
        writing = asyncio.create_task(
            store.record_outcome(batch.id, 0, BatchOutcome(status="unchosen"))
            if write == "record_outcome"
            else store.choose(batch.id, 0, BatchChoice(skipped=True))
        )
        for _ in range(200):
            if await asyncio.to_thread(_blocked_by, pg_pool, pid["pid"]):
                break
            await asyncio.sleep(0.05)
        else:
            pytest.fail("the write never waited on the prune's lock")
        prune.execute("DELETE FROM print_batches WHERE id = %s", (batch.id,))
    # The prune won: the write finds no batch, and says so rather than failing.
    assert not await writing
    assert await store.get(batch.id) is None
