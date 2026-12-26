"""The controls of a native run's prints still to start: stop the rest (#4942), and say
the plate is clear (#4939). Each route reads the run's record, then sends its
``PrintLanSequence`` a cancel or the ``plate_cleared`` signal; the Printers page's selected printer
names the run whose controls they are.

The sequence here is a stand-in execution of the same id on a queue no worker polls:
the routes only send to it, and what they sent is in its history."""

from __future__ import annotations

import asyncio
import contextlib
import threading
import uuid
from collections.abc import Callable, Coroutine, Iterator
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any

import httpx
import psycopg
import pytest
import respx
from fastapi import Response
from fastapi.testclient import TestClient
from temporalio.api.enums.v1 import EventType
from temporalio.client import WorkflowHandle
from temporalio.service import RPCError

from scadbuddy import main as app_main
from scadbuddy.activity.component import ACTIVITY
from scadbuddy.api import printing as printing_api
from scadbuddy.api.deps import STATE_ATTR, AppState
from scadbuddy.bambuddy.filaments import FilamentPlan
from scadbuddy.bambuddy.follow import MAX_AGE
from scadbuddy.bambuddy.print_run import PrintRunRequest, PrintRunResult
from scadbuddy.bambuddy.resolver import NozzleChoice, PrintChoices
from scadbuddy.bambuddy.runs import PrintRun, run_key
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.printers.component import PRINTERS, Printers
from scadbuddy.printers.lan_models import AwaitedSpool, Block, LanQueued, LanStarted, LanStopped
from scadbuddy.printers.models import LanLink, PrinterCreate
from scadbuddy.workflows.commands import AlreadyClosedError
from scadbuddy.workflows.print_models import (
    LAN_SEQUENCE_WORKFLOW,
    PLATE_CLEARED_SIGNAL,
    SUPPORTS_CONFIRMED_SIGNAL,
    AcceptAnswer,
    SourceSpec,
    lan_sequence_id,
)
from tests.api.test_printers_now import NOW, SERIAL, printer, status
from tests.api.test_printers_now import configure as configure_strip
from tests.api.test_send import API
from tests.printers.conftest import KEK
from tests.support.temporal import WorkflowReaper

pytestmark = pytest.mark.requires_postgres

STARTED = LanStarted(subtask_name="scadbuddy-run-p1", started_at=datetime.now(UTC), plate_id=1)
WAITING = PrintRunResult(
    library_file_id=41, copies=3, path="native", lan=[STARTED], lan_waiting=[1, 1]
)


def _state(client: TestClient) -> AppState:
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    return state


def _printer(client: TestClient) -> str:
    printers: Printers = _state(client).components.get(PRINTERS)
    printers.store.kek = KEK
    row = printers.store.create(PrinterCreate(serial="01P00A000000001", name="Garage"))
    printers.store.link_lan(
        row.id, LanLink(host="10.0.0.9", access_code="12345678"), cert_sha256="ab" * 32
    )
    return row.id


def _run(
    client: TestClient,
    reaper: WorkflowReaper,
    result: PrintRunResult = WAITING,
    *,
    printer: str | None = None,
    key: str | None = None,
    subject: PrintSubject = PrintSubject.output("o" * 32),  # noqa: B008 (frozen)
) -> str:
    """A succeeded run of ``subject`` with ``result``, as its ``PrintRun`` records one,
    keyed ``key`` (its id when omitted)."""
    store = _state(client).print_runs.store
    run_id = uuid.uuid4().hex
    reaper.run(
        store.insert_accepted(
            run_id,
            subject=subject,
            key=key or run_id,
            slug="demo",
            workflow_id=f"print-{run_id}",
            workflow_run_id="w",
            retention=None,
            printer=printer,
        )
    )
    reaper.run(store.succeed(run_id, "demo", result))
    return run_id


@pytest.fixture
def sequences(workflow_reaper: WorkflowReaper) -> Iterator[list[WorkflowHandle[Any, Any]]]:
    """Each stand-in sequence a test starts, terminated after it."""
    started: list[WorkflowHandle[Any, Any]] = []
    yield started
    for handle in started:
        # A test may have closed it already.
        with contextlib.suppress(RPCError):
            workflow_reaper.run(handle.terminate())


def _sequence(
    reaper: WorkflowReaper, run_id: str, started: list[WorkflowHandle[Any, Any]]
) -> WorkflowHandle[Any, Any]:
    assert reaper.client is not None
    handle = reaper.run(
        reaper.client.start_workflow(
            LAN_SEQUENCE_WORKFLOW,
            "stand-in",
            id=lan_sequence_id(run_id),
            task_queue=f"nobody-{uuid.uuid4().hex[:8]}",
        )
    )
    started.append(handle)
    return handle


def _events(reaper: WorkflowReaper, handle: WorkflowHandle[Any, Any]) -> list[Any]:
    return list(reaper.run(handle.fetch_history()).events)


def test_stop_cancels_the_runs_sequence(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    run_id = _run(client, workflow_reaper)
    handle = _sequence(workflow_reaper, run_id, sequences)

    response = client.post(f"/api/v1/print/runs/{run_id}/stop")

    assert response.status_code == 202, response.text
    assert response.json()["id"] == run_id
    kinds = [event.event_type for event in _events(workflow_reaper, handle)]
    assert EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CANCEL_REQUESTED in kinds


@pytest.mark.parametrize(
    "result",
    [
        PrintRunResult(library_file_id=41, copies=1, path="native", lan=[STARTED]),
        WAITING.model_copy(
            update={"lan_stopped": LanStopped(stage="cancelled", message="Stopped.")}
        ),
        WAITING.model_copy(update={"path": "bambuddy"}),
    ],
    ids=["all-started", "stopped", "bambuddy"],
)
def test_stop_with_nothing_waiting_is_a_409(
    client: TestClient, workflow_reaper: WorkflowReaper, result: PrintRunResult
) -> None:
    run_id = _run(client, workflow_reaper, result)
    response = client.post(f"/api/v1/print/runs/{run_id}/stop")
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == printing_api.NOTHING_WAITING


def test_stop_of_an_unknown_run_is_a_404(client: TestClient) -> None:
    assert client.post(f"/api/v1/print/runs/{uuid.uuid4().hex}/stop").status_code == 404


def test_a_sequence_that_closed_records_the_rest_stopped(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """A sequence that ended without recording it (terminated, say), or none at all:
    nothing will start the rest, so the run records them stopped (#4990 review), and its
    controls go. A stop is then done; a plate-cleared is the 409 that says why."""
    awaiting = WAITING.model_copy(update={"lan_awaiting_clear": True})
    run_id = _run(client, workflow_reaper, awaiting)
    handle = _sequence(workflow_reaper, run_id, sequences)
    workflow_reaper.run(handle.terminate())
    response = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared")
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == printing_api.SEQUENCE_GONE
    recorded = client.get(f"/api/v1/print/runs/{run_id}").json()["result"]
    assert recorded["lan_stopped"] == printing_api.SEQUENCE_GONE_STOP.model_dump()
    assert recorded["lan_awaiting_clear"] is False
    assert client.post(f"/api/v1/print/runs/{run_id}/stop").status_code == 409

    unstarted = _run(client, workflow_reaper, WAITING)
    response = client.post(f"/api/v1/print/runs/{unstarted}/stop")
    assert response.status_code == 202, response.text
    assert response.json()["result"]["lan_stopped"] == printing_api.SEQUENCE_GONE_STOP.model_dump()


def test_a_gone_sequence_stops_using_its_runs_files(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """#4337: before the per-print copies' sweep reads which subjects are in use, a run
    whose sequence is gone (terminated, or never started) records the rest stopped, so
    its subject's files are not kept for good. A run whose sequence is running keeps
    them, and so does one whose own ``PrintRun`` execution is still open: it starts its
    sequence only after it records the run succeeded."""
    state = _state(client)
    gone = _run(client, workflow_reaper)
    never = _run(client, workflow_reaper)
    alive = _run(client, workflow_reaper)
    starting = _run(client, workflow_reaper)
    workflow_reaper.run(_sequence(workflow_reaper, gone, sequences).terminate())
    _sequence(workflow_reaper, alive, sequences)
    assert workflow_reaper.client is not None
    parent = workflow_reaper.run(
        workflow_reaper.client.start_workflow(
            "PrintRun", "stand-in", id=f"print-{starting}", task_queue=f"nobody-{starting[:8]}"
        )
    )
    sequences.append(parent)

    stopped = printing_api.SEQUENCE_GONE_STOP.model_dump()
    # A pass skips a sequence whose check did not answer in time, as on a loaded runner,
    # and leaves it for the next pass: a few passes stand for the next ones (#7773, #7811).
    for _ in range(5):
        workflow_reaper.run(printing_api.end_gone_sequences(state.print_runs))
        if all(_lan_stopped(client, run_id) == stopped for run_id in (gone, never)):
            break
    for run_id in (gone, never):
        assert _lan_stopped(client, run_id) == stopped
    for run_id in (alive, starting):
        assert _lan_stopped(client, run_id) is None
    waiting = workflow_reaper.run(state.print_runs.store.lan_waiting_runs())
    assert sorted(run_id for run_id, _ in waiting) == sorted([alive, starting])
    assert "o" * 32 in workflow_reaper.run(state.print_runs.store.subjects_in_use())


def test_plate_cleared_signals_how_many_prints_had_started(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    run_id = _run(client, workflow_reaper, WAITING.model_copy(update={"lan_awaiting_clear": True}))
    handle = _sequence(workflow_reaper, run_id, sequences)

    response = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared")

    assert response.status_code == 202, response.text
    [signal] = [
        event.workflow_execution_signaled_event_attributes
        for event in _events(workflow_reaper, handle)
        if event.event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED
    ]
    assert signal.signal_name == PLATE_CLEARED_SIGNAL
    assert signal.input.payloads[0].data == b"1"


def _clear_block(block_id: str, *, ended: bool = False, reason: str = "plate_clear") -> Block:
    since = datetime.now(UTC)
    return Block(
        block_id=block_id,
        reason=reason,  # type: ignore[arg-type]
        detail="Waiting for the plate.",
        waiting=2,
        since=since,
        ended_at=since if ended else None,
        how="answered" if ended else None,
    )


def _signals(reaper: WorkflowReaper, handle: WorkflowHandle[Any, Any]) -> list[Any]:
    return [
        event.workflow_execution_signaled_event_attributes
        for event in _events(reaper, handle)
        if event.event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED
    ]


def test_plate_cleared_for_the_open_block_signals_it(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    result = WAITING.model_copy(
        update={"lan_awaiting_clear": True, "blocks": [_clear_block("r:1")]}
    )
    run_id = _run(client, workflow_reaper, result)
    handle = _sequence(workflow_reaper, run_id, sequences)

    response = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared", json={"block_id": "r:1"})

    assert response.status_code == 202, response.text
    [signal] = _signals(workflow_reaper, handle)
    assert signal.signal_name == PLATE_CLEARED_SIGNAL
    assert [p.data for p in signal.input.payloads] == [b"1", b'"r:1"']


def test_a_second_confirm_for_the_same_block_is_refused(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    result = WAITING.model_copy(
        update={"lan_awaiting_clear": True, "blocks": [_clear_block("r:1")]}
    )
    run_id = _run(client, workflow_reaper, result)
    handle = _sequence(workflow_reaper, run_id, sequences)
    url = f"/api/v1/print/runs/{run_id}/plate-cleared"
    assert client.post(url, json={"block_id": "r:1"}).status_code == 202

    again = client.post(url, json={"block_id": "r:1"})

    assert again.status_code == 409, again.text
    assert again.json()["code"] == printing_api.BLOCK_ENDED
    assert len(_signals(workflow_reaper, handle)) == 1


@pytest.mark.parametrize(
    "blocks",
    [
        [_clear_block("r:1", ended=True)],
        [_clear_block("r:1", reason="spools")],
        [_clear_block("r:2")],
        [],
    ],
    ids=["ended", "other-reason", "other-id", "no-blocks"],
)
def test_plate_cleared_for_a_block_that_is_not_open_is_a_409_with_no_signal(
    client: TestClient,
    workflow_reaper: WorkflowReaper,
    sequences: list[Any],
    blocks: list[Block],
) -> None:
    result = WAITING.model_copy(update={"lan_awaiting_clear": True, "blocks": blocks})
    run_id = _run(client, workflow_reaper, result)
    handle = _sequence(workflow_reaper, run_id, sequences)

    response = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared", json={"block_id": "r:1"})

    assert response.status_code == 409, response.text
    assert response.json()["code"] == printing_api.BLOCK_ENDED
    assert _signals(workflow_reaper, handle) == []


def test_plate_cleared_with_a_block_for_an_unknown_run_is_a_404(client: TestClient) -> None:
    response = client.post(
        f"/api/v1/print/runs/{uuid.uuid4().hex}/plate-cleared", json={"block_id": "r:1"}
    )
    assert response.status_code == 404, response.text


def test_plate_cleared_with_a_block_for_a_run_with_nothing_waiting_is_the_usual_409(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    result = PrintRunResult(
        library_file_id=41, copies=1, path="native", lan=[STARTED], blocks=[_clear_block("r:1")]
    )
    run_id = _run(client, workflow_reaper, result)
    handle = _sequence(workflow_reaper, run_id, sequences)

    response = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared", json={"block_id": "r:1"})

    assert response.status_code == 409, response.text
    assert response.json()["detail"] == printing_api.NOTHING_WAITING
    assert _signals(workflow_reaper, handle) == []


def test_plate_cleared_without_a_block_behaves_as_before(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    result = WAITING.model_copy(
        update={"lan_awaiting_clear": True, "blocks": [_clear_block("r:1")]}
    )
    for body in (None, {}, {"block_id": None}):
        run_id = _run(client, workflow_reaper, result)
        handle = _sequence(workflow_reaper, run_id, sequences)
        url = f"/api/v1/print/runs/{run_id}/plate-cleared"
        response = client.post(url) if body is None else client.post(url, json=body)
        assert response.status_code == 202, response.text
        [signal] = _signals(workflow_reaper, handle)
        assert [p.data for p in signal.input.payloads] == [b"1"]


def test_plate_cleared_records_the_clear_at_once(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """#9155: the run records the clear before its sequence reads the printer or starts
    the print, so a read after a refresh says the next print starts, offers no second
    clear, and a second click is the 409 with no second signal."""
    printer = _printer(client)
    run_id = _run(
        client,
        workflow_reaper,
        WAITING.model_copy(update={"lan_awaiting_clear": True}),
        printer=printer,
    )
    handle = _sequence(workflow_reaper, run_id, sequences)

    response = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared")

    assert response.status_code == 202, response.text
    for result in (
        response.json()["result"],
        client.get(f"/api/v1/print/runs/{run_id}").json()["result"],
    ):
        assert result["lan_awaiting_clear"] is False
        assert result["lan_clear_said"] is True
    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]
    assert card["lan_run"]["awaiting_clear"] is False
    assert card["lan_run"]["clear_said"] is True
    assert card["awaiting_plate_clear"] is False

    again = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared")
    assert again.status_code == 409, again.text
    signals = [
        event
        for event in _events(workflow_reaper, handle)
        if event.event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED
    ]
    assert len(signals) == 1


def test_the_sequences_next_record_ends_the_said_clear(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """#9155: the clear is recorded only while the run still waits for it, and the
    sequence's next record (the start) ends it."""
    store = _state(client).print_runs.store
    run_id = _run(client, workflow_reaper, WAITING.model_copy(update={"lan_awaiting_clear": True}))
    # A clear for an earlier wait than the run's own changes nothing.
    stale = workflow_reaper.run(store.record_clear_said(run_id, starts=0))
    assert stale is not None and stale.result is not None
    assert stale.result.lan_awaiting_clear and not stale.result.lan_clear_said
    said = workflow_reaper.run(store.record_clear_said(run_id, starts=1))
    assert said is not None and said.result is not None and said.result.lan_clear_said
    started = WAITING.model_copy(update={"lan": [STARTED, STARTED], "lan_waiting": [1]})
    row = workflow_reaper.run(store.update_result(run_id, "demo", started))
    assert row.result is not None and not row.result.lan_clear_said
    assert workflow_reaper.run(store.record_clear_said(uuid.uuid4().hex, starts=1)) is None


def test_plate_cleared_asks_the_sequence_nothing_before_it_signals(
    client: TestClient,
    workflow_reaper: WorkflowReaper,
    sequences: list[Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9155: the click's answer waits on the signal alone, not on a describe first: a
    signal to a closed sequence says it is gone (the 409 test above)."""
    run_id = _run(client, workflow_reaper, WAITING.model_copy(update={"lan_awaiting_clear": True}))
    _sequence(workflow_reaper, run_id, sequences)

    async def never(self: Any, *args: Any, **kwargs: Any) -> None:
        raise AssertionError("plate-cleared described the sequence")

    monkeypatch.setattr(WorkflowHandle, "describe", never)
    response = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared")
    assert response.status_code == 202, response.text


def test_plate_cleared_while_not_waiting_for_one_is_a_409(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    run_id = _run(client, workflow_reaper)
    handle = _sequence(workflow_reaper, run_id, sequences)
    response = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared")
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == printing_api.NOT_AWAITING_CLEAR
    kinds = [event.event_type for event in _events(workflow_reaper, handle)]
    assert EventType.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED not in kinds


def test_plate_cleared_while_the_printer_prints_is_a_409(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """#9673: a run waits for a clear, but a print started on the printer or in Bambuddy
    meanwhile holds the plate. The card and the progress offer no clear then, and a direct
    POST (or the agent's `confirm_plate_clear`) is refused, with no signal sent. Once that
    print ends the clear is taken."""
    printer = _printer(client)
    printers: Printers = _state(client).components.get(PRINTERS)
    run_id = _run(
        client,
        workflow_reaper,
        WAITING.model_copy(update={"lan_awaiting_clear": True}),
        printer=printer,
    )
    handle = _sequence(workflow_reaper, run_id, sequences)

    printers.reports.put(printer, {"gcode_state": "RUNNING"}, datetime.now(UTC))
    response = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared")
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == printing_api.PRINTER_PRINTING
    kinds = [event.event_type for event in _events(workflow_reaper, handle)]
    assert EventType.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED not in kinds
    run = client.get(f"/api/v1/print/runs/{run_id}").json()
    assert run["result"]["lan_awaiting_clear"] is True
    assert run["result"]["lan_clear_said"] is False

    printers.reports.put(printer, {"gcode_state": "FINISH"}, datetime.now(UTC))
    response = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared")
    assert response.status_code == 202, response.text


@pytest.mark.parametrize(
    ("report", "age", "takes"),
    [
        ({"gcode_state": "RUNNING"}, timedelta(0), False),
        ({"gcode_state": "RUNNING"}, MAX_AGE + timedelta(minutes=1), True),
        ({"gcode_state": "FINISH"}, timedelta(0), True),
        (None, timedelta(0), True),
    ],
    ids=["running", "running-stale", "finished", "no-report"],
)
def test_the_card_offers_a_clear_exactly_when_the_route_takes_it(
    client: TestClient,
    workflow_reaper: WorkflowReaper,
    sequences: list[Any],
    report: dict[str, Any] | None,
    age: timedelta,
    takes: bool,
) -> None:
    """#9791: the card's offer and the route's refusal read one report (`_report_state`).
    A RUNNING report older than `MAX_AGE` says nothing of the printer now, so the clear
    falls back to the run: the card offers it and the route takes it."""
    printer_id = _printer(client)
    printers: Printers = _state(client).components.get(PRINTERS)
    run_id = _run(
        client,
        workflow_reaper,
        WAITING.model_copy(update={"lan_awaiting_clear": True}),
        printer=printer_id,
    )
    _sequence(workflow_reaper, run_id, sequences)
    if report is not None:
        printers.reports.put(printer_id, report, datetime.now(UTC) - age)

    (card,) = client.get(NOW).json()["printers"]
    assert card["lan_run"]["awaiting_clear"] is takes
    response = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared")
    assert (response.status_code == 202) is takes, response.text


@respx.mock
def test_a_bambuddy_path_card_offers_no_clear_the_route_would_refuse(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """#9791: a printer whose card is Bambuddy's status (no fresh LAN report) reads idle
    there, while its stored LAN report, within `MAX_AGE`, says it prints. The route refuses
    the clear on that report, so the card offers none either."""
    configure_strip(client)
    # A serial Bambuddy withholds gives the row a synthetic one, which takes no LAN link.
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(200, json=[{**printer(1), "serial_number": SERIAL}])
    )
    respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=status(1, state="IDLE"))
    )
    (first,) = client.get(NOW).json()["printers"]
    printers: Printers = _state(client).components.get(PRINTERS)
    # Only a LAN-linked row keeps a report (`PrinterReportStore.advance_in`).
    printers.store.kek = KEK
    printers.store.link_lan(
        first["id"], LanLink(host="10.0.0.9", access_code="12345678"), cert_sha256="ab" * 32
    )
    run_id = _run(
        client,
        workflow_reaper,
        WAITING.model_copy(update={"lan_awaiting_clear": True}),
        printer=first["id"],
    )
    _sequence(workflow_reaper, run_id, sequences)
    printers.reports.put(
        first["id"], {"gcode_state": "RUNNING"}, datetime.now(UTC) - timedelta(minutes=5)
    )

    (card,) = client.get(NOW).json()["printers"]
    assert card["path"] == "bambuddy"
    assert card["lan_run"]["awaiting_clear"] is False
    response = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared")
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == printing_api.PRINTER_PRINTING


@respx.mock
@pytest.mark.parametrize(
    ("state", "idle", "queued_for_print"),
    [("IDLE", True, False), ("FINISH", False, False), ("RUNNING", False, True)],
)
def test_a_queued_runs_flags_read_the_card_when_no_lan_report_says(
    client: TestClient,
    workflow_reaper: WorkflowReaper,
    sequences: list[Any],
    state: str,
    idle: bool,
    queued_for_print: bool,
) -> None:
    """#9912: a Bambuddy-path card with no stored LAN report takes the idle and queued
    flags from Bambuddy's state, so a queued run's text turns to the plate once the print
    ends. The clear offer still reads the run alone, as the route does: it takes the
    clear."""
    configure_strip(client)
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(200, json=[{**printer(1), "serial_number": SERIAL}])
    )
    respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=status(1, state=state))
    )
    # A RUNNING card makes the page read Bambuddy's printing queue.
    respx.get(f"{API}/queue/").mock(return_value=httpx.Response(200, json=[]))
    (first,) = client.get(NOW).json()["printers"]
    queued = PrintRunResult(
        library_file_id=41,
        copies=1,
        path="native",
        lan_waiting=[1],
        lan_queued=LanQueued(state="RUNNING", job=STARTED, place=1),
        lan_awaiting_clear=True,
    )
    run_id = _run(client, workflow_reaper, queued, printer=first["id"])
    _sequence(workflow_reaper, run_id, sequences)

    (card,) = client.get(NOW).json()["printers"]
    assert card["path"] == "bambuddy" and card["state"] == state
    lan_run = card["lan_run"]
    assert lan_run["queued"]
    # Without the card's state the run's recorded job would keep it waiting for a print.
    assert (lan_run["printer_idle"], lan_run["queued_for_print"]) == (idle, queued_for_print)
    assert lan_run["awaiting_clear"] is True
    response = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared")
    assert response.status_code == 202, response.text


def test_a_clear_the_sequence_took_is_a_202_when_its_record_fails(
    client: TestClient,
    workflow_reaper: WorkflowReaper,
    sequences: list[Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9648: the sequence has the signal before the route records the clear. A failed
    record is logged, and the route answers 202 with the run as read: the sequence's next
    record fixes the row."""
    run_id = _run(client, workflow_reaper, WAITING.model_copy(update={"lan_awaiting_clear": True}))
    handle = _sequence(workflow_reaper, run_id, sequences)

    async def fails(*_: object) -> None:
        raise psycopg.OperationalError("the database went away")

    monkeypatch.setattr(_state(client).print_runs.store, "record_clear_said", fails)
    response = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared")

    assert response.status_code == 202, response.text
    assert response.json()["result"]["lan_awaiting_clear"] is True
    kinds = [event.event_type for event in _events(workflow_reaper, handle)]
    assert EventType.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED in kinds


def test_the_printers_card_offers_no_clear_while_the_printer_prints(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """#9673: `with_lan_runs` through `/print/printers/now`, the route behind the bug seen
    on prod. A run that waits for a clear on a printer that prints makes no plate warning
    and offers no clear; once the printer is idle, it does both."""
    printer = _printer(client)
    printers: Printers = _state(client).components.get(PRINTERS)
    run_id = _run(
        client,
        workflow_reaper,
        WAITING.model_copy(update={"lan_awaiting_clear": True}),
        printer=printer,
    )
    _sequence(workflow_reaper, run_id, sequences)

    printers.reports.put(printer, {"gcode_state": "RUNNING"}, datetime.now(UTC))
    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]
    assert card["lan_run"]["run_id"] == run_id
    assert card["lan_run"]["awaiting_clear"] is False
    assert card["awaiting_plate_clear"] is False

    printers.reports.put(printer, {"gcode_state": "IDLE"}, datetime.now(UTC))
    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]
    assert card["lan_run"]["awaiting_clear"] is True
    assert card["awaiting_plate_clear"] is True


def test_the_printers_card_names_the_runs_controls(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """The Printers page's card of the printer a run waits on: its controls, and, while the
    run waits for a clear, the plate warning the Bambuddy path shows too."""
    printer = _printer(client)
    printers: Printers = _state(client).components.get(PRINTERS)
    printers.reports.put(printer, {"gcode_state": "FINISH"}, datetime.now(UTC))
    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]
    assert card["lan_run"] is None and card["awaiting_plate_clear"] is False

    run_id = _run(
        client,
        workflow_reaper,
        WAITING.model_copy(update={"lan_awaiting_clear": True}),
        printer=printer,
    )
    _sequence(workflow_reaper, run_id, sequences)
    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]
    assert card["lan_run"] == {
        "run_id": run_id,
        "waiting": 2,
        "awaiting_clear": True,
        "queued": False,
        "queued_for_print": False,
        "printer_idle": False,
        "awaiting_spools": [],
        "waiting_for_trays": False,
        "queue_place": None,
        "clear_said": False,
        "awaiting_supports": False,
    }
    assert card["awaiting_plate_clear"] is True


RUNS_WAITING = "/api/v1/print/runs/waiting"


def test_every_waiting_print_is_listed_with_what_it_needs(
    client: TestClient, workflow_reaper: WorkflowReaper
) -> None:
    """#11777: the printer's card names one waiting run; this lists each, with its print
    and its printer. A run that started every print, or was stopped, waits for nothing."""
    printer = _printer(client)
    printers: Printers = _state(client).components.get(PRINTERS)
    printers.reports.put(printer, {"gcode_state": "RUNNING"}, datetime.now(UTC))
    assert client.get(RUNS_WAITING).json() == []
    with printers.store.pool.connection() as conn:
        conn.execute(
            "INSERT INTO outputs (output_id, slug, meta, created_at)"
            " VALUES (%s, 'demo', %s, now())",
            ("o" * 32, '{"name": "Name tag"}'),
        )
    spool = AwaitedSpool(slot_id=1, sb_number=29, label="S-29 PLA Red", storage_location="Shelf 2")
    needs_spool = _run(
        client,
        workflow_reaper,
        PrintRunResult(
            library_file_id=41,
            copies=1,
            path="native",
            lan_waiting=[2],
            lan_awaiting_spools=[spool],
        ),
        printer=printer,
    )
    queued = _run(
        client,
        workflow_reaper,
        PrintRunResult(
            library_file_id=41,
            copies=2,
            path="native",
            lan_waiting=[1, 1],
            lan_queued=LanQueued(state="RUNNING", job=STARTED, place=7),
        ),
        printer=printer,
        subject=PrintSubject.library(41),
    )
    stopped = LanStopped(stage="cancelled", message="stopped")
    _run(client, workflow_reaper, WAITING.model_copy(update={"lan_stopped": stopped}))
    _run(client, workflow_reaper, WAITING.model_copy(update={"lan_waiting": []}))

    listed = client.get(RUNS_WAITING)
    assert listed.status_code == 200, listed.text
    first, second = listed.json()
    assert first["control"]["run_id"] == needs_spool
    (awaited,) = first["control"]["awaiting_spools"]
    assert (awaited["label"], awaited["storage_location"]) == ("S-29 PLA Red", "Shelf 2")
    named = ("name", "output_id", "library_file_id", "slug", "printer", "printer_name")
    assert [first[k] for k in named] == ["Name tag", "o" * 32, None, "demo", printer, "Garage"]
    assert (
        first["picture"] == f"/api/v1/outputs/{'o' * 32}/plates/2/thumbnail?cover_if_missing=true"
    )
    control = second["control"]
    assert (control["run_id"], control["waiting"]) == (queued, 2)
    # The place is counted now, never the run's stored one.
    assert (control["queued_for_print"], control["queue_place"]) == (True, 2)
    # A file of Bambuddy's library has no name here.
    assert [second[k] for k in named] == [None, None, 41, None, printer, "Garage"]


def test_each_waiting_print_of_an_idle_printer_offers_its_own_start(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """#11872: "Plate is clear" names one run, so a print behind the first offers it too, and
    the clear starts that print: the first one keeps its own offer."""
    printer = _printer(client)
    printers: Printers = _state(client).components.get(PRINTERS)
    printers.reports.put(printer, {"gcode_state": "IDLE"}, datetime.now(UTC))
    queued = WAITING.model_copy(
        update={
            "lan": [],
            "lan_awaiting_clear": True,
            "lan_queued": LanQueued(state="RUNNING", job=STARTED, place=1),
        }
    )
    first, second = (_run(client, workflow_reaper, queued, printer=printer) for _ in range(2))
    controls = [one["control"] for one in client.get(RUNS_WAITING).json()]
    shown = ("run_id", "queue_place", "awaiting_clear", "printer_idle", "queued_for_print")
    assert [[control[k] for k in shown] for control in controls] == [
        [first, 1, True, True, False],
        [second, 2, True, True, False],
    ]

    _sequence(workflow_reaper, second, sequences)
    assert client.post(f"/api/v1/print/runs/{second}/plate-cleared").status_code == 202
    said = {
        one["control"]["run_id"]: (one["control"]["awaiting_clear"], one["control"]["clear_said"])
        for one in client.get(RUNS_WAITING).json()
    }
    assert said == {first: (True, False), second: (False, True)}


def test_a_waiting_print_with_no_fresh_report_reads_its_run_alone(
    client: TestClient, workflow_reaper: WorkflowReaper
) -> None:
    """#11872: the list asks neither Bambuddy nor the printer, so with only a report past
    `MAX_AGE` it says what the run recorded: the print it was queued behind."""
    printer = _printer(client)
    printers: Printers = _state(client).components.get(PRINTERS)
    printers.reports.put(printer, {"gcode_state": "IDLE"}, datetime.now(UTC) - MAX_AGE * 2)
    queued = LanQueued(state="RUNNING", job=STARTED, place=1)
    result = WAITING.model_copy(update={"lan": [], "lan_queued": queued})
    _run(client, workflow_reaper, result, printer=printer)
    (waiting,) = client.get(RUNS_WAITING).json()
    control = waiting["control"]
    assert (control["queued_for_print"], control["printer_idle"]) == (True, False)


def test_a_waiting_print_whose_printer_was_deleted_is_still_listed(
    client: TestClient, workflow_reaper: WorkflowReaper, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11777: it can still be stopped, and unreadable reports cost the live state only."""
    run_id = _run(client, workflow_reaper, WAITING.model_copy(update={"lan_awaiting_clear": True}))
    printers: Printers = _state(client).components.get(PRINTERS)

    def fails() -> None:
        raise psycopg.OperationalError("the database went away")

    monkeypatch.setattr(printers.reports, "all", fails)
    (waiting,) = client.get(RUNS_WAITING).json()
    assert waiting["control"]["run_id"] == run_id
    assert waiting["control"]["awaiting_clear"] is True
    assert (waiting["printer"], waiting["printer_name"]) == (None, None)


def _lan_stopped(client: TestClient, run_id: str) -> Any:
    return client.get(f"/api/v1/print/runs/{run_id}").json()["result"]["lan_stopped"]


def _card_after_sweeps(
    client: TestClient, workflow_reaper: WorkflowReaper, state: AppState, expected: str
) -> str:
    """The card's run once the sweep's passes have recorded what they can: a check that
    does not answer in `SEQUENCE_CHECK_TIMEOUT` (a loaded runner) is skipped and left for
    the next pass (`end_gone_sequences`), so a few passes stand for the next ones (#7773).
    The card's run when ``expected`` never heads it."""
    shown = ""
    for _ in range(5):
        workflow_reaper.run(printing_api.end_gone_sequences(state.print_runs))
        (card,) = client.get("/api/v1/print/printers/now").json()["printers"]
        shown = card["lan_run"]["run_id"]
        if shown == expected:
            break
    return shown


def test_a_gone_oldest_run_gives_way_once_the_sweep_records_it(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """#6871 (reviews of #6882): the card shows a printer's oldest waiting run, and its
    read writes nothing. A run whose sequence closed without recording its end (and whose
    ``PrintRun`` has closed) is recorded stopped by the sweep, and the next run's controls
    show. A run whose ``PrintRun`` is still open may yet start its sequence, so it stays
    first."""
    printer = _printer(client)
    gone = _run(client, workflow_reaper, printer=printer)
    starting = _run(client, workflow_reaper, printer=printer)
    alive = _run(client, workflow_reaper, printer=printer)
    _sequence(workflow_reaper, alive, sequences)
    assert workflow_reaper.client is not None
    parent = workflow_reaper.run(
        workflow_reaper.client.start_workflow(
            "PrintRun", "stand-in", id=f"print-{starting}", task_queue=f"nobody-{starting[:8]}"
        )
    )
    sequences.append(parent)
    state = _state(client)

    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]
    assert card["lan_run"]["run_id"] == gone
    assert client.get(f"/api/v1/print/runs/{gone}").json()["result"]["lan_stopped"] is None

    assert _card_after_sweeps(client, workflow_reaper, state, starting) == starting

    workflow_reaper.run(parent.terminate())
    assert _card_after_sweeps(client, workflow_reaper, state, alive) == alive


def test_the_prune_passes_run_holds_sweep_ends_a_gone_run(
    client: TestClient,
    workflow_reaper: WorkflowReaper,
    sequences: list[Any],
    app_run_holds_sweep_off: Callable[[AppState], Coroutine[Any, Any, None]],
) -> None:
    """#6871 (review of #6939): the run-holds sweep, on the prune Schedule every
    `PRUNE_INTERVAL` whatever the asset sweep's interval, records a run whose sequence is
    gone as stopped, so the next run heads the printer's card within minutes."""
    printer = _printer(client)
    gone = _run(client, workflow_reaper, printer=printer)
    alive = _run(client, workflow_reaper, printer=printer)
    _sequence(workflow_reaper, alive, sequences)
    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]
    assert card["lan_run"]["run_id"] == gone

    workflow_reaper.run(app_run_holds_sweep_off(_state(client)))

    stopped = printing_api.SEQUENCE_GONE_STOP.model_dump()
    assert client.get(f"/api/v1/print/runs/{gone}").json()["result"]["lan_stopped"] == stopped
    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]
    assert card["lan_run"]["run_id"] == alive


def test_a_queued_runs_card_reads_whether_the_print_it_waits_for_still_runs(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """#6871 (review of #6939): `queued_for_print` follows the card's live state, so the
    text turns to the plate once the print the run was queued behind has ended."""
    printer = _printer(client)
    printers: Printers = _state(client).components.get(PRINTERS)
    queued = PrintRunResult(
        library_file_id=41,
        copies=1,
        path="native",
        lan_waiting=[1],
        # A stale stored place (#8908): what is shown is counted when it is read.
        lan_queued=LanQueued(state="RUNNING", job=STARTED, place=3),
    )
    run_id = _run(client, workflow_reaper, queued, printer=printer)
    _sequence(workflow_reaper, run_id, sequences)

    printers.reports.put(printer, {"gcode_state": "RUNNING"}, datetime.now(UTC))
    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]
    assert card["lan_run"]["queued"] and card["lan_run"]["queued_for_print"]
    assert card["lan_run"]["queue_place"] == 1
    answer = client.get(f"/api/v1/print/runs/{run_id}").json()
    assert answer["result"]["lan_queued"]["place"] == 1

    printers.reports.put(printer, {"gcode_state": "FINISH"}, datetime.now(UTC))
    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]
    assert card["lan_run"]["queued"] and not card["lan_run"]["queued_for_print"]


def test_a_queued_runs_controls_answer_its_place_read_now(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """#8995: a plate-cleared and a stop answer the run with its place counted when they
    answer, as ``GET /print/runs/{run_id}`` does, never the stale place the run stored."""
    printer = _printer(client)
    queued = PrintRunResult(
        library_file_id=41,
        copies=1,
        path="native",
        lan_waiting=[1],
        lan_awaiting_clear=True,
        # A stale stored place: no older run waits on the printer now.
        lan_queued=LanQueued(state="FINISH", job=None, place=3),
    )
    run_id = _run(client, workflow_reaper, queued, printer=printer)
    _sequence(workflow_reaper, run_id, sequences)

    cleared = client.post(f"/api/v1/print/runs/{run_id}/plate-cleared")
    assert cleared.status_code == 202, cleared.text
    assert cleared.json()["result"]["lan_queued"]["place"] == 1

    stopped = client.post(f"/api/v1/print/runs/{run_id}/stop")
    assert stopped.status_code == 202, stopped.text
    assert stopped.json()["result"]["lan_queued"]["place"] == 1


def test_a_queued_runs_start_repeat_answers_its_place_read_now(
    client: TestClient, workflow_reaper: WorkflowReaper
) -> None:
    """#8995: a start sent again with its ``request_id`` answers the run it made (200) with
    the place counted now, never the stale place the run stored."""
    printer = _printer(client)
    subject = PrintSubject.output("o" * 32)
    request = PrintRunRequest(
        filament_plan=FilamentPlan(slots=[]),
        choices=PrintChoices(nozzles=[NozzleChoice(size="0.4")]),
        request_id=uuid.uuid4().hex,
    )
    queued = PrintRunResult(
        library_file_id=41,
        copies=1,
        path="native",
        lan_waiting=[1],
        # A stale stored place: no older run waits on the printer now.
        lan_queued=LanQueued(state="FINISH", job=None, place=3),
    )
    run_id = _run(
        client,
        workflow_reaper,
        queued,
        printer=printer,
        key=run_key(subject.run_subject, request),
    )
    state = _state(client)
    response = Response()

    repeated = workflow_reaper.run(
        printing_api.accept_run(
            state.print_runs,
            response,
            subject=subject,
            slug="demo",
            request=request,
            source=SourceSpec(kind="output", output_id="o" * 32),
            activity=state.components.get(ACTIVITY),
        )
    )

    assert isinstance(repeated, PrintRun)
    assert response.status_code == 200
    assert repeated.id == run_id and repeated.repeated
    assert repeated.result is not None and repeated.result.lan_queued is not None
    assert repeated.result.lan_queued.place == 1


def test_a_queued_runs_follow_answers_its_place_read_now(
    client: TestClient, workflow_reaper: WorkflowReaper, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9020: a start answered 202 and then followed (``follow_run``, as
    ``POST /api/v1/commands/{workflow_id}/updates/{update_id}`` follows it) answers the run
    with the place counted now, never the stale place the run stored. The ``accepted``
    Update answers the stored run."""
    printer = _printer(client)
    queued = PrintRunResult(
        library_file_id=41,
        copies=1,
        path="native",
        lan_waiting=[1],
        # A stale stored place: no older run waits on the printer now.
        lan_queued=LanQueued(state="FINISH", job=None, place=3),
    )
    run_id = _run(client, workflow_reaper, queued, printer=printer)
    state = _state(client)
    stored = workflow_reaper.run(state.print_runs.store.get(run_id))
    assert stored is not None

    asked: list[tuple[Any, ...]] = []

    async def answered(*args: Any, **kwargs: Any) -> AcceptAnswer:
        asked.append(args)
        return AcceptAnswer(run=stored)

    monkeypatch.setattr(printing_api, "follow_update", answered)

    followed = workflow_reaper.run(
        printing_api.follow_run(state.print_runs, f"print-{run_id}", "u")
    )

    # The followed Update is the one asked for: the run's workflow and update id.
    assert [(workflow_id, update_id) for _, workflow_id, update_id in asked] == [
        (f"print-{run_id}", "u")
    ]
    assert followed.id == run_id
    assert followed.result is not None and followed.result.lan_queued is not None
    assert followed.result.lan_queued.place == 1


def test_a_queued_runs_closed_start_repeat_answers_its_place_read_now(
    client: TestClient, workflow_reaper: WorkflowReaper, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9020: a start sent again after its execution closed (``AlreadyClosedError``)
    answers the run our record holds (200) with the place counted now, never the stale
    place the run stored. The first look finds no row, as when the row was written after
    it; the look after the closed start finds it."""
    printer = _printer(client)
    subject = PrintSubject.output("o" * 32)
    request = PrintRunRequest(
        filament_plan=FilamentPlan(slots=[]),
        choices=PrintChoices(nozzles=[NozzleChoice(size="0.4")]),
        request_id=uuid.uuid4().hex,
    )
    queued = PrintRunResult(
        library_file_id=41,
        copies=1,
        path="native",
        lan_waiting=[1],
        # A stale stored place: no older run waits on the printer now.
        lan_queued=LanQueued(state="FINISH", job=None, place=3),
    )
    run_id = _run(
        client,
        workflow_reaper,
        queued,
        printer=printer,
        key=run_key(subject.run_subject, request),
    )
    state = _state(client)
    store = state.print_runs.store
    find = store.find
    looks: list[str] = []

    async def found_after_the_first(key: str, *, has_request_id: bool) -> PrintRun | None:
        looks.append(key)
        if len(looks) == 1:
            return None
        return await find(key, has_request_id=has_request_id)

    async def closed(*args: Any, **kwargs: Any) -> AcceptAnswer:
        raise AlreadyClosedError

    monkeypatch.setattr(store, "find", found_after_the_first)
    monkeypatch.setattr(printing_api, "start_command", closed)
    response = Response()

    repeated = workflow_reaper.run(
        printing_api.accept_run(
            state.print_runs,
            response,
            subject=subject,
            slug="demo",
            request=request,
            source=SourceSpec(kind="output", output_id="o" * 32),
            activity=state.components.get(ACTIVITY),
        )
    )

    assert len(looks) == 2
    assert isinstance(repeated, PrintRun)
    assert response.status_code == 200
    assert repeated.id == run_id and repeated.repeated
    assert repeated.result is not None and repeated.result.lan_queued is not None
    assert repeated.result.lan_queued.place == 1


def test_a_hanging_describe_never_stops_the_hold_reap(
    monkeypatch: pytest.MonkeyPatch,
    app_run_holds_sweep_off: Callable[[AppState], Coroutine[Any, Any, None]],
) -> None:
    """#6871 (review of #6948): each run's sequence check is bounded, and one that does
    not answer is skipped, so the run-holds reap after it still runs."""

    class Hanging:
        async def describe(self) -> None:
            await asyncio.sleep(3600)

    class Client:
        def get_workflow_handle(self, workflow_id: str) -> Hanging:
            return Hanging()

    class Store:
        async def lan_waiting_runs(self) -> list[tuple[str, str | None]]:
            return [("r1", "print-r1"), ("r2", "print-r2")]

    reaped: list[object] = []

    def reap(refs: object) -> int:
        reaped.append(refs)
        return 0

    monkeypatch.setattr(printing_api, "SEQUENCE_CHECK_TIMEOUT", timedelta(milliseconds=50))
    monkeypatch.setattr(app_main, "reap_run_holds", reap)
    state = SimpleNamespace(print_runs=SimpleNamespace(store=Store(), client=Client()), refs="refs")
    asyncio.run(asyncio.wait_for(app_run_holds_sweep_off(state), timeout=5))  # type: ignore[arg-type]
    assert reaped == ["refs"]


def test_the_gone_checks_stop_within_their_budget_however_many_hang(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#6871 (review of #6948): many hanging describes, each within its own bound, still
    end within the pass's budget, so the hold reap after them runs inside its timeout."""

    class Hanging:
        async def describe(self) -> None:
            await asyncio.sleep(3600)

    class Client:
        def get_workflow_handle(self, workflow_id: str) -> Hanging:
            return Hanging()

    class Store:
        async def lan_waiting_runs(self) -> list[tuple[str, str | None]]:
            return [(f"r{n}", f"print-r{n}") for n in range(50)]

    monkeypatch.setattr(printing_api, "SEQUENCE_CHECK_TIMEOUT", timedelta(seconds=1))
    runs = SimpleNamespace(store=Store(), client=Client())

    async def check() -> float:
        loop = asyncio.get_running_loop()
        began = loop.time()
        await printing_api.end_gone_sequences(runs, timedelta(milliseconds=300))  # type: ignore[arg-type]
        return loop.time() - began

    took = asyncio.run(asyncio.wait_for(check(), timeout=10))
    assert took < 2  # 50 runs at 1 s each would take 50 s


def test_a_plate_only_queued_run_waits_for_a_print_started_since(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """#6871 (review of #6948): a run queued for an ended print's plate alone, on a
    printer someone then started printing on, waits for that print on the card."""
    printer = _printer(client)
    printers: Printers = _state(client).components.get(PRINTERS)
    queued = PrintRunResult(
        library_file_id=41,
        copies=1,
        path="native",
        lan_waiting=[1],
        lan_queued=LanQueued(state="FINISH", job=None, place=1),
    )
    run_id = _run(client, workflow_reaper, queued, printer=printer)
    _sequence(workflow_reaper, run_id, sequences)

    printers.reports.put(printer, {"gcode_state": "FINISH"}, datetime.now(UTC))
    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]
    assert card["lan_run"]["queued"] and not card["lan_run"]["queued_for_print"]

    printers.reports.put(printer, {"gcode_state": "RUNNING"}, datetime.now(UTC))
    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]
    assert card["lan_run"]["queued_for_print"]


def test_two_passes_at_once_record_a_gone_run_stopped_once(
    client: TestClient, workflow_reaper: WorkflowReaper, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#6871 (review of #6948): the run-holds reap and the native-copies sweep may check
    the same gone run at once; the row lock in `record_lan_stopped` lets only one record
    and announce its stop. A barrier just after the run's read makes both passes read
    before either writes, unless the lock holds the second one back: without it, both
    would record (checked by removing ``FOR UPDATE`` once)."""
    store = _state(client).print_runs.store
    gone = _run(client, workflow_reaper, printer=_printer(client))
    announced: list[str] = []
    announce = store._announce

    def counted(conn: Any, run: Any, slug: str, row: Any, before: list[Any]) -> None:
        announced.append(run.id)
        announce(conn, run, slug, row, before)

    monkeypatch.setattr(store, "_announce", counted)
    # With the lock, the second read waits for the first write, so the first pass's
    # wait times out and breaks the barrier; both then go on. 1 s is long enough for both
    # passes to read when the lock is missing on an idle runner; on a loaded one the second
    # pass may start later, and the test would then miss a lost lock.
    barrier = threading.Barrier(2, timeout=1)
    pool = store._pool

    class Paused:
        def __init__(self, conn: Any) -> None:
            self._conn = conn

        def __getattr__(self, name: str) -> Any:
            return getattr(self._conn, name)

        def execute(self, query: Any, *args: Any, **kwargs: Any) -> Any:
            cursor = self._conn.execute(query, *args, **kwargs)
            if "slug FROM print_runs WHERE id = %s" in str(query):
                with contextlib.suppress(threading.BrokenBarrierError):
                    barrier.wait()
            return cursor

    class PausedPool:
        def __getattr__(self, name: str) -> Any:
            return getattr(pool, name)

        @contextlib.contextmanager
        def connection(self, *args: Any, **kwargs: Any) -> Iterator[Paused]:
            with pool.connection(*args, **kwargs) as conn:
                yield Paused(conn)

    monkeypatch.setattr(store, "_pool", PausedPool())

    async def both() -> None:
        runs = _state(client).print_runs
        await asyncio.gather(
            printing_api.end_gone_sequences(runs), printing_api.end_gone_sequences(runs)
        )

    workflow_reaper.run(both())
    stopped = printing_api.SEQUENCE_GONE_STOP.model_dump()
    assert client.get(f"/api/v1/print/runs/{gone}").json()["result"]["lan_stopped"] == stopped
    assert announced == [gone]


#: A run held for a confirmation of its supports (#10167): nothing started.
HELD = PrintRunResult(
    library_file_id=41, copies=1, path="native", lan_waiting=[1], lan_awaiting_supports=True
)


def test_supports_confirmed_signals_the_sequence(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """#10167: the confirmation is the sequence's signal, with no argument when it names
    no block."""
    run_id = _run(client, workflow_reaper, HELD)
    handle = _sequence(workflow_reaper, run_id, sequences)

    response = client.post(f"/api/v1/print/runs/{run_id}/supports-confirmed")

    assert response.status_code == 202, response.text
    assert response.json()["id"] == run_id
    [signal] = _signals(workflow_reaper, handle)
    assert signal.signal_name == SUPPORTS_CONFIRMED_SIGNAL
    assert list(signal.input.payloads) == []


def test_supports_confirmed_records_the_answer_at_once(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    """#10167: the answer is recorded before the sequence reads the printer, so the reply
    and a read after it show no wait and the block ended, and a second click is the 409
    with no second signal."""
    result = HELD.model_copy(update={"blocks": [_clear_block("r:1", reason="supports")]})
    run_id = _run(client, workflow_reaper, result)
    handle = _sequence(workflow_reaper, run_id, sequences)

    response = client.post(f"/api/v1/print/runs/{run_id}/supports-confirmed")

    assert response.status_code == 202, response.text
    for shown in (
        response.json()["result"],
        client.get(f"/api/v1/print/runs/{run_id}").json()["result"],
    ):
        assert shown["lan_awaiting_supports"] is False
        [block] = shown["blocks"]
        assert block["ended_at"] is not None and block["how"] == "answered"
    again = client.post(f"/api/v1/print/runs/{run_id}/supports-confirmed")
    assert again.status_code == 409, again.text
    assert len(_signals(workflow_reaper, handle)) == 1


def test_a_supports_answer_is_recorded_only_while_the_run_waits(
    client: TestClient, workflow_reaper: WorkflowReaper
) -> None:
    store = _state(client).print_runs.store
    started = HELD.model_copy(update={"lan": [STARTED], "lan_waiting": []})
    run_id = _run(client, workflow_reaper, started)
    kept = workflow_reaper.run(store.record_supports_said(run_id))
    assert kept is not None and kept.result is not None and kept.result.lan_awaiting_supports
    assert workflow_reaper.run(store.record_supports_said(uuid.uuid4().hex)) is None


def test_supports_confirmed_for_the_open_block_names_it(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    result = HELD.model_copy(update={"blocks": [_clear_block("r:1", reason="supports")]})
    run_id = _run(client, workflow_reaper, result)
    handle = _sequence(workflow_reaper, run_id, sequences)

    response = client.post(
        f"/api/v1/print/runs/{run_id}/supports-confirmed", json={"block_id": "r:1"}
    )

    assert response.status_code == 202, response.text
    [signal] = _signals(workflow_reaper, handle)
    assert [p.data for p in signal.input.payloads] == [b'"r:1"']


@pytest.mark.parametrize(
    "blocks",
    [
        [_clear_block("r:1", ended=True, reason="supports")],
        [_clear_block("r:1")],
        [_clear_block("r:2", reason="supports")],
        [],
    ],
    ids=["ended", "other-reason", "other-id", "no-blocks"],
)
def test_supports_confirmed_for_a_block_that_is_not_open_is_a_409_with_no_signal(
    client: TestClient,
    workflow_reaper: WorkflowReaper,
    sequences: list[Any],
    blocks: list[Block],
) -> None:
    run_id = _run(client, workflow_reaper, HELD.model_copy(update={"blocks": blocks}))
    handle = _sequence(workflow_reaper, run_id, sequences)

    response = client.post(
        f"/api/v1/print/runs/{run_id}/supports-confirmed", json={"block_id": "r:1"}
    )

    assert response.status_code == 409, response.text
    assert response.json()["code"] == printing_api.BLOCK_ENDED
    assert _signals(workflow_reaper, handle) == []


def test_supports_confirmed_while_not_waiting_for_it_is_a_409(
    client: TestClient, workflow_reaper: WorkflowReaper, sequences: list[Any]
) -> None:
    run_id = _run(client, workflow_reaper, WAITING.model_copy(update={"lan_awaiting_clear": True}))
    handle = _sequence(workflow_reaper, run_id, sequences)

    response = client.post(f"/api/v1/print/runs/{run_id}/supports-confirmed")

    assert response.status_code == 409, response.text
    assert response.json()["detail"] == printing_api.NOT_AWAITING_SUPPORTS
    assert _signals(workflow_reaper, handle) == []


def test_supports_confirmed_to_a_gone_sequence_records_the_rest_stopped(
    client: TestClient, workflow_reaper: WorkflowReaper
) -> None:
    run_id = _run(client, workflow_reaper, HELD)

    response = client.post(f"/api/v1/print/runs/{run_id}/supports-confirmed")

    assert response.status_code == 409, response.text
    assert response.json()["detail"] == printing_api.SEQUENCE_GONE
    run = client.get(f"/api/v1/print/runs/{run_id}").json()
    assert run["result"]["lan_stopped"] is not None
    assert run["result"]["lan_awaiting_supports"] is False


def test_a_printers_waiting_prints_can_be_put_in_another_order(
    client: TestClient, workflow_reaper: WorkflowReaper
) -> None:
    """#11779: the first one is the one the printer's card offers to start."""
    printer = _printer(client)
    printers: Printers = _state(client).components.get(PRINTERS)
    printers.reports.put(printer, {"gcode_state": "FINISH"}, datetime.now(UTC))
    queued = WAITING.model_copy(
        update={"lan": [], "lan_awaiting_clear": True, "lan_queued": LanQueued(state="FINISH")}
    )
    old, new = (_run(client, workflow_reaper, queued, printer=printer) for _ in range(2))
    body = {"printer": printer, "run_ids": [new, old]}
    answer = client.put(f"{RUNS_WAITING}/order", json=body)
    assert answer.status_code == 200, answer.text
    places = [(w["control"]["run_id"], w["control"]["queue_place"]) for w in answer.json()]
    assert places == [(new, 1), (old, 2)]
    assert client.get(RUNS_WAITING).json() == answer.json()
    (card,) = client.get("/api/v1/print/printers/now").json()["printers"]
    assert card["lan_run"]["run_id"] == new
    for bad in ({"printer": "x", "run_ids": [new]}, {"printer": printer, "run_ids": []}):
        assert client.put(f"{RUNS_WAITING}/order", json=bad).status_code == 422
