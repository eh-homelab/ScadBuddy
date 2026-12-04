"""The rack nozzle routes (#836): the remembered algorithm, the preview, the manual pick."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Iterable, Sequence
from datetime import UTC, datetime
from typing import Any

import httpx
import psycopg
import pytest
import respx
from fastapi.testclient import TestClient
from google.protobuf import text_format
from psycopg_pool import PoolTimeout
from temporalio.client import Client
from temporalio.service import RPCError, RPCStatusCode

from scadbuddy.api.components import getter_for
from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.api.printing import RACK_ALGORITHM_SUPERSEDED_PROBLEM
from scadbuddy.core.problems import DATABASE_UNAVAILABLE_PROBLEM
from scadbuddy.core.settings import Settings
from scadbuddy.library import settings_store
from scadbuddy.library.settings_store import SettingsStore
from scadbuddy.rack.component import RACK_USAGE
from scadbuddy.rack.rank import Usage
from scadbuddy.rack.usage import PickedHotend, PickedSpool, RackUsageStore
from tests.api.test_print_filaments import prepared, queue_route, slice_routes
from tests.api.test_print_library import (
    flow_copy_routes,
    library_3mf,
    library_file,
    one_color,
    run_library,
)
from tests.api.test_print_run_choices import (
    API,
    body,
    grouped_requirements_route,
    run_print,
    run_routes,
)
from tests.api.test_send import configure, upload_route
from tests.bambuddy.conftest import recording
from tests.rack.helpers import INVENTED_SERIALS, invented_status, serial
from tests.support.printers import linked_printer
from tests.support.rack_guard import foreign_rack_errors
from tests.support.sb_rows import seed_app_sb_spools
from tests.support.temporal import WorkflowReaper

pytestmark = [pytest.mark.requires_postgres, pytest.mark.usefixtures("recorded_sb_spools")]


def test_the_rack_algorithm_is_remembered_per_printer_and_forgotten(client: TestClient) -> None:
    printer = linked_printer(client, 1)
    put = client.put("/api/v1/print/printers/1/rack-algorithm", json={"algorithm": "newest_first"})
    assert put.status_code == 200, put.text
    assert put.json() == {"printer_id": 1, "printer": printer, "algorithm": "newest_first"}
    remembered = client.get("/api/v1/settings/remembered").json()
    assert remembered["printer_rack_algorithms"] == {printer: "newest_first"}

    forgot = client.put("/api/v1/print/printers/1/rack-algorithm", json={"algorithm": None})
    assert forgot.json() == {"printer_id": 1, "printer": printer, "algorithm": "least_used"}
    assert client.get("/api/v1/settings/remembered").json().get("printer_rack_algorithms", {}) == {}


def test_an_older_rack_algorithm_save_is_a_409_and_the_newer_choice_stays(
    client: TestClient,
) -> None:
    """#1216: the dialog's version orders its saves, whatever order they arrive in."""
    printer = linked_printer(client, 1)
    path = "/api/v1/print/printers/1/rack-algorithm"
    newer = client.put(path, json={"algorithm": "bambuddy", "version": 2})
    assert newer.status_code == 200, newer.text
    older = client.put(path, json={"algorithm": "oldest_first", "version": 1})
    assert older.status_code == 409, older.text
    assert older.json()["type"] == RACK_ALGORITHM_SUPERSEDED_PROBLEM
    remembered = client.get("/api/v1/settings/remembered").json()
    assert remembered["printer_rack_algorithms"] == {printer: "bambuddy"}
    put = client.get("/openapi.json").json()["paths"][
        "/api/v1/print/printers/{printer_id}/rack-algorithm"
    ]["put"]
    assert "409" in put["responses"]
    assert "same version" in put["responses"]["503"]["description"]


@pytest.mark.parametrize(
    ("error", "cause"),
    [
        (psycopg.errors.QueryCanceled("canceling statement"), "did not answer in time"),
        (PoolTimeout("no connection"), "no database connection came free in time"),
        (
            psycopg.OperationalError("server closed the connection unexpectedly"),
            "the connection to the database failed",
        ),
    ],
    ids=["write", "pool", "dropped"],
)
def test_a_rack_algorithm_save_that_failed_is_a_503_problem_naming_its_cause(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, error: Exception, cause: str
) -> None:
    """#1129 review: the bounded save's failures are expected, not a crash, and the 503
    says which one happened (#1283) rather than calling every one a timeout."""

    def failed(*_: object, **__: object) -> None:
        raise error

    monkeypatch.setattr(SettingsStore, "set_printer_rack_algorithm", failed)
    linked_printer(client, 1)
    response = client.put("/api/v1/print/printers/1/rack-algorithm", json={"algorithm": "bambuddy"})
    assert response.status_code == 503, response.text
    assert response.json()["type"] == DATABASE_UNAVAILABLE_PROBLEM
    assert cause in response.json()["detail"]


def test_a_dropped_connection_does_not_claim_nothing_was_saved(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """#1189 review: a connection lost mid-save may have committed, so the 503 must not
    say nothing was saved; a timeout that rolled back can."""

    def dropped(*_: object, **__: object) -> None:
        raise psycopg.OperationalError("server closed the connection unexpectedly")

    monkeypatch.setattr(SettingsStore, "set_printer_rack_algorithm", dropped)
    linked_printer(client, 1)
    with caplog.at_level(logging.WARNING, logger="scadbuddy.api.printing"):
        response = client.put(
            "/api/v1/print/printers/1/rack-algorithm", json={"algorithm": "bambuddy"}
        )
    assert response.status_code == 503, response.text
    assert response.json()["type"] == DATABASE_UNAVAILABLE_PROBLEM
    assert "nothing was saved" not in response.json()["detail"]
    [record] = [r for r in caplog.records if r.name == "scadbuddy.api.printing"]
    assert getattr(record, "printer_id", None) == 1
    assert getattr(record, "error", None) == "OperationalError"
    assert record.exc_info is None


def test_a_rack_algorithm_save_held_up_in_postgres_answers_503_and_saves_nothing(
    client: TestClient, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#1129 review: the whole route, against a real row lock, not a stubbed store."""
    monkeypatch.setattr(settings_store, "RACK_ALGORITHM_WRITE_TIMEOUT", 0.2)
    printer = linked_printer(client, 1)
    path = "/api/v1/print/printers/1/rack-algorithm"
    assert client.put(path, json={"algorithm": "oldest_first"}).status_code == 200
    with psycopg.connect(settings.database_url) as holder, holder.transaction():
        holder.execute("SELECT 1 FROM settings WHERE name = 'printer_rack_algorithms' FOR UPDATE")
        response = client.put(path, json={"algorithm": "bambuddy"})
    assert response.status_code == 503, response.text
    assert response.json()["type"] == DATABASE_UNAVAILABLE_PROBLEM
    remembered = client.get("/api/v1/settings/remembered").json()
    assert remembered["printer_rack_algorithms"] == {printer: "oldest_first"}


def test_a_rack_algorithm_save_with_the_pool_full_answers_503_and_saves_nothing(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#1264: the pool-wait half against the app's real pool, not a stubbed store."""
    monkeypatch.setattr(settings_store, "RACK_ALGORITHM_WRITE_TIMEOUT", 0.2)
    printer = linked_printer(client, 1)
    path = "/api/v1/print/printers/1/rack-algorithm"
    assert client.put(path, json={"algorithm": "oldest_first"}).status_code == 200
    pool = getattr(client.app.state, STATE_ATTR).settings_store.pool  # type: ignore[attr-defined]
    held = [pool.getconn(timeout=5) for _ in range(pool.max_size)]
    try:
        response = client.put(path, json={"algorithm": "bambuddy"})
    finally:
        for conn in held:
            pool.putconn(conn)
    assert response.status_code == 503, response.text
    assert response.json()["type"] == DATABASE_UNAVAILABLE_PROBLEM
    assert "no database connection came free in time" in response.json()["detail"]
    remembered = client.get("/api/v1/settings/remembered").json()
    assert remembered["printer_rack_algorithms"] == {printer: "oldest_first"}


def test_the_rack_algorithm_routes_503_is_declared(client: TestClient) -> None:
    put = client.get("/openapi.json").json()["paths"][
        "/api/v1/print/printers/{printer_id}/rack-algorithm"
    ]["put"]
    assert "503" in put["responses"]


def test_an_unknown_algorithm_is_refused(client: TestClient) -> None:
    response = client.put("/api/v1/print/printers/1/rack-algorithm", json={"algorithm": "random"})
    assert response.status_code == 422


def rack_usage(client: TestClient) -> RackUsageStore:
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    store: RackUsageStore = state.components.get(RACK_USAGE)
    return store


def invented_rack_route() -> None:
    """The recorded rack with invented serials; replaces ``hardware_routes``' answer
    (respx re-uses a route registered again with the same pattern)."""
    respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=invented_status())
    )


@respx.mock
def test_the_check_records_the_racks_hotends_as_seen(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    invented_rack_route()

    response = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())

    assert response.status_code == 200, response.text
    usage = asyncio.run(rack_usage(client).usage([serial(17), serial(0), serial(1)]))
    assert usage[serial(17)].first_seen_at is not None
    assert usage[serial(0)].first_seen_at is not None
    assert usage[serial(1)].first_seen_at is None  # the left hotend is not a rack hotend


@respx.mock
def test_the_check_lists_each_positions_open_picks(client: TestClient, model: str) -> None:
    """#1079: the dialog can say why a hotend with fewer settled prints was passed over."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    invented_rack_route()
    asyncio.run(
        rack_usage(client).record_picks(
            51, None, [PickedHotend(group_id=0, position=2, serial=serial(17))]
        )
    )

    options = check(client, output_id)["rack"]["options"]

    assert {option["position"]: option["pending"] for option in options}[2] == 1
    assert {option["pending"] for option in options if option["position"] != 2} == {0}


def assert_seen(client: TestClient) -> None:
    usage = asyncio.run(rack_usage(client).usage([serial(17), serial(0)]))
    assert usage[serial(17)].first_seen_at is not None
    assert usage[serial(0)].first_seen_at is not None


@respx.mock
def test_the_output_choices_record_the_racks_hotends_as_seen(
    client: TestClient, model: str
) -> None:
    """Final review deferred #77: ``/choices`` forwards ``rack=`` to ``choices_for``."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    invented_rack_route()

    response = client.get(f"/api/v1/print/outputs/{output_id}/choices?printer_id=1")

    assert response.status_code == 200, response.text
    assert_seen(client)


@respx.mock
def test_the_library_choices_record_the_racks_hotends_as_seen(client: TestClient) -> None:
    configure(client)
    library_file(89)
    run_routes()
    invented_rack_route()

    response = client.get("/api/v1/print/library/89/choices?printer_id=1")

    assert response.status_code == 200, response.text
    assert_seen(client)


class BrokenUsage(RackUsageStore):
    """Reads work as an empty history; the picks write fails."""

    def __init__(self) -> None:
        pass

    async def seen(self, printer: str | None, serials: Iterable[str]) -> None:
        return None

    async def usage(self, serials: Iterable[str]) -> dict[str, Usage]:
        return {}

    async def record_picks(
        self,
        queue_item_id: int,
        printer: str | None,
        picks: Sequence[PickedHotend],
        *,
        copies: int = 1,
    ) -> int:
        raise psycopg.OperationalError("the database went away")

    def close(self) -> None:
        return None


@respx.mock
def test_a_failed_picks_write_still_returns_the_queued_run(client: TestClient, model: str) -> None:
    """Spec §5: the item is queued, so the write is advisory."""
    client.app.dependency_overrides[getter_for(RACK_USAGE)] = BrokenUsage  # type: ignore[attr-defined]
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    grouped_requirements_route()
    slice_routes()
    queued = queue_route()

    response = run_print(client, output_id, json=body(nozzles=[{"size": "0.4"}], tier="standard"))

    assert response.status_code == 200, response.text
    assert response.json()["queue_item_ids"] == [51]
    assert json.loads(queued.calls.last.request.content)["nozzle_rack_choice"] == {"0": 4}


@respx.mock
def test_the_picks_are_recorded_against_the_queue_item(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    invented_rack_route()
    grouped_requirements_route()
    slice_routes()
    queue_route()

    response = run_print(client, output_id, json=body(nozzles=[{"size": "0.4"}], tier="standard"))

    assert response.status_code == 200, response.text
    assert asyncio.run(rack_usage(client).picked_items([51])) == {51}
    # Spec §5/§7: the result reports the picks sent, by position, never by serial.
    assert response.json()["rack_picks"] == [{"plate_id": 1, "group_id": 0, "position": 4}]
    assert serial(19) not in response.text
    # #2170: and the group's spool, with the slicer's grams, for the hotend's history.
    with rack_usage(client)._ready().connection() as conn:
        spools = conn.execute(
            "SELECT group_id, slot_id, grams FROM rack_nozzle_pick_spools WHERE queue_item_id = 51"
        ).fetchall()
    assert [(row["group_id"], row["slot_id"], float(row["grams"])) for row in spools] == [
        (0, 1, 3.2)
    ]


@respx.mock
def test_a_multi_copy_print_records_its_copies_on_the_pick(client: TestClient, model: str) -> None:
    """#2134: copies are one queue item, so the pick carries how many, for Least used's
    pending count."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    invented_rack_route()
    grouped_requirements_route()
    slice_routes()
    queue_route()

    response = run_print(
        client,
        output_id,
        json={**body(nozzles=[{"size": "0.4"}], tier="standard"), "copies": 3},
    )

    assert response.status_code == 200, response.text
    assert asyncio.run(rack_usage(client).usage([serial(19)]))[serial(19)].pending == 3


@respx.mock
def test_no_serial_enters_the_runs_workflow_history(
    client: TestClient, model: str, pg_conninfo: str, workflow_reaper: WorkflowReaper
) -> None:
    """Spec 2026-10-01 §7 (#1032): the pick runs inside the enqueue activity, and only
    positions cross into history, where every activity's input and result is kept. So
    neither the run's history nor its children's (FollowPrint) names a hotend."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    invented_rack_route()
    grouped_requirements_route()
    slice_routes()
    queue_route()

    response = run_print(client, output_id, json=body(nozzles=[{"size": "0.4"}], tier="standard"))
    assert response.status_code == 200, response.text
    assert asyncio.run(rack_usage(client).picked_items([51])) == {51}

    with psycopg.connect(pg_conninfo) as conn:
        rows = conn.execute("SELECT workflow_id FROM print_runs").fetchall()
    assert len(rows) == 1
    assert workflow_reaper.client is not None
    pending, positions = [rows[0][0]], 0
    while pending:
        handle = workflow_reaper.client.get_workflow_handle(pending.pop())
        history = workflow_reaper.run(handle.fetch_history())
        # Payloads are bytes; the text format prints their ASCII as it is. That assumes
        # the default (JSON) payload converter: a binary or compressed one would hide
        # both the serials and the positions, and this test would need to decode them.
        text = "\n".join(text_format.MessageToString(event) for event in history.events)
        positions += text.count('\\"position\\"')
        for invented in INVENTED_SERIALS:
            assert invented not in text, f"{invented} in {handle.id}'s history"
        pending += [
            event.start_child_workflow_execution_initiated_event_attributes.workflow_id
            for event in history.events
            if event.HasField("start_child_workflow_execution_initiated_event_attributes")
        ]
    # The pick's position did cross, so the check above read the payloads.
    assert positions >= 1


async def started(temporal: Client, workflow_id: str) -> None:
    """Wait for ``workflow_id`` to exist, for up to 30 s."""
    async with asyncio.timeout(30):
        while True:
            try:
                await temporal.get_workflow_handle(workflow_id).describe()
                return
            except RPCError as error:
                if error.status != RPCStatusCode.NOT_FOUND:
                    raise
            await asyncio.sleep(0.1)


@respx.mock
def test_a_library_print_credits_its_hotend_like_an_outputs(
    client: TestClient, pg_conninfo: str, workflow_reaper: WorkflowReaper
) -> None:
    """#1073: a library-file print is printed, followed and settled as an output's is,
    so the hotend it picked is credited with the print's time. The run records its pick,
    starts the file's `FollowPrint`, and the app's follower settles it through the rack's
    hook, keyed by the print's subject."""
    configure(client)
    one_color(89)
    flow_copy_routes()
    library_file(89)
    run_routes()
    invented_rack_route()
    grouped_requirements_route()
    slice_routes()
    queued = queue_route()

    response = run_library(
        client,
        89,
        json={
            **body(nozzles=[{"size": "0.4"}], tier="standard"),
            "filament_plan": {"slots": [{"slot_id": 1, "spool_id": 9}]},
        },
    )

    assert response.status_code == 200, response.text
    assert json.loads(queued.calls.last.request.content)["nozzle_rack_choice"] == {"0": 4}
    assert asyncio.run(rack_usage(client).picked_items([51])) == {51}
    # The run records its outcome before it starts the follow, so the follow may start
    # just after the run reads as succeeded.
    assert workflow_reaper.client is not None
    workflow_reaper.run(started(workflow_reaper.client, "follow-print-library:89"))

    respx.get(f"{API}/queue/51").mock(
        return_value=httpx.Response(
            200,
            json={
                **recording("queue-item.json"),
                "id": 51,
                "status": "completed",
                "archive_id": 101,
            },
        )
    )
    respx.get(f"{API}/archives/101").mock(
        return_value=httpx.Response(
            200,
            json={
                "id": 101,
                "status": "completed",
                "actual_time_seconds": 75,
                "filament_used_grams": 1.5,
            },
        )
    )
    follower = getattr(client.app.state, STATE_ATTR).print_follower  # type: ignore[attr-defined]
    assert asyncio.run(follower.follow("library:89", follower.now(), read_now=True)) == "settled"

    with psycopg.connect(pg_conninfo) as conn:
        rows = conn.execute(
            "SELECT archive_id, print_seconds, grams FROM rack_nozzle_prints"
            " WHERE queue_item_id = 51"
        ).fetchall()
    assert rows == [(101, 75, 1.5)]


def test_the_rack_feature_hooks_the_settle_write_into_the_follow(client: TestClient) -> None:
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    assert len(state.print_follower.on_settled) == 1


CHECK_04 = {"nozzles": [{"size": "0.4"}], "tier": "standard"}


def check(client: TestClient, output_id: str, **extra: Any) -> dict[str, Any]:
    response = client.post(
        f"/api/v1/print/outputs/{output_id}/check", json={**body(**CHECK_04), **extra}
    )
    assert response.status_code == 200, response.text
    result: dict[str, Any] = response.json()
    return result


@respx.mock
def test_the_check_previews_the_rack_sides_eligible_positions(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()

    rack = check(client, output_id)["rack"]

    assert [option["position"] for option in rack["options"]] == [2, 4, 6]
    assert {option["flow"] for option in rack["options"]} == {"standard"}
    assert rack["position"] in (2, 4, 6) and rack["reason"]
    assert rack["group_id"] is None and "plate_id" not in rack


@respx.mock
def test_the_check_reads_the_spools_once_for_the_plan_and_the_rack(
    client: TestClient, model: str
) -> None:
    """#2936: the rack preview reuses the check's inventory read (Bambuddy's assignments
    since #6262 Task 7, which place the SB spools)."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    assignments = respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(200, json=recording("inventory-assignments.json"))
    )

    assert check(client, output_id)["rack"] is not None

    assert assignments.call_count == 1


@respx.mock
def test_a_manual_pick_that_fits_is_previewed_and_sent(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    grouped_requirements_route(color="#00629B")  # position 2's color: the ranking prefers 2
    slice_routes()
    queued = queue_route()

    rack = check(client, output_id, rack_position=6)["rack"]
    assert (rack["position"], rack["reason"]) == (6, "chosen by hand")

    response = run_print(client, output_id, json={**body(**CHECK_04), "rack_position": 6})
    assert response.status_code == 200, response.text
    assert json.loads(queued.calls.last.request.content)["nozzle_rack_choice"] == {"0": 6}


@respx.mock
def test_a_manual_pick_that_does_not_fit_is_refused_before_anything_is_sliced(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = slice_routes()

    message = (
        "Rack position 1 holds a 0.2 mm Standard nozzle, and this prints with a 0.4 mm "
        "Standard nozzle. Choose another position, or Automatic."
    )
    assert check(client, output_id, rack_position=1)["errors"] == [message]
    response = run_print(client, output_id, json={**body(**CHECK_04), "rack_position": 1})
    assert (response.status_code, response.json()["detail"]) == (422, message)
    assert not sliced.called


@respx.mock
def test_a_high_flow_choice_on_the_rack_side_is_judged_as_high_flow(
    client: TestClient, model: str
) -> None:
    """#484: the slice carries the flow chosen for the right, the side the rack swaps
    onto, so with High Flow chosen there an HH position is offered and accepted, and an
    HS one is not."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    high_flow = {"nozzles": [{"size": "0.4", "flow": "high_flow"}], "tier": "standard"}

    accepted = client.post(
        f"/api/v1/print/outputs/{output_id}/check", json={**body(**high_flow), "rack_position": 3}
    )
    refused = client.post(
        f"/api/v1/print/outputs/{output_id}/check", json={**body(**high_flow), "rack_position": 2}
    )

    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["errors"] == []
    assert accepted.json()["rack"]["position"] == 3
    assert [o["position"] for o in accepted.json()["rack"]["options"]] == [3, 5]
    assert refused.json()["errors"] == [
        "Rack position 2 holds a 0.4 mm Standard nozzle, and this prints with a 0.4 mm "
        "High Flow nozzle. Choose another position, or Automatic."
    ]


@respx.mock
def test_a_standard_choice_refuses_a_high_flow_rack_position(
    client: TestClient, model: str
) -> None:
    """The rack side is sliced Standard, so a High Flow hotend picked from the rack is
    refused. One flow is chosen for both sides (#4272)."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    standard = {"nozzles": [{"size": "0.4", "flow": "standard"}], "tier": "standard"}

    response = client.post(
        f"/api/v1/print/outputs/{output_id}/check", json={**body(**standard), "rack_position": 3}
    )

    assert response.status_code == 200, response.text
    assert response.json()["errors"] == [
        "Rack position 3 holds a 0.4 mm High Flow nozzle, and this prints with a 0.4 mm "
        "Standard nozzle. Choose another position, or Automatic."
    ]
    assert [o["position"] for o in response.json()["rack"]["options"]] == [2, 4, 6]


@respx.mock
def test_an_abrasive_spool_is_warned_about_in_the_preview(client: TestClient, model: str) -> None:
    """The material table ships empty, so a CF spool always warns (spec §8, #1011)."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    spools = recording("inventory-spools.json")
    for spool in spools:
        spool["material"], spool["subtype"] = "PLA", "CF"
        spool["updated_at"] = "2026-12-01T00:00:00Z"  # newer: the SB spools take it
    seed_app_sb_spools(client, spools)

    result = check(client, output_id)

    assert result["rack"]["unsafe_material"] is True
    assert "rack-unsafe-material" in {w["kind"] for w in result["warnings"]}


@respx.mock
def test_an_unreadable_rack_previews_nothing_and_refuses_nothing(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(503))

    result = check(client, output_id, rack_position=3)

    assert (result["rack"], result["errors"]) == (None, [])


@respx.mock
def test_a_clear_spool_is_no_color_in_the_preview(client: TestClient, model: str) -> None:
    """Zero alpha is no color, never black: a Clear spool (``00000000``) does not prefer
    a hotend loaded with black."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    status = recording("printer-status-rack.json")
    for entry in status["nozzle_rack"]:
        if entry["id"] == 21:  # position 6
            entry["filament_color"] = "000000FF"
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=status))
    clear = {"slots": [{"slot_id": 1, "spool_id": 15}]}

    response = client.post(
        f"/api/v1/print/outputs/{output_id}/check",
        json={**body(**CHECK_04), "filament_plan": clear},
    )

    assert response.status_code == 200, response.text
    rack = response.json()["rack"]
    assert rack["position"] == 2
    assert rack["reason"] != "already loaded with this color"


@respx.mock
def test_no_serial_appears_anywhere_in_the_check_body(client: TestClient, model: str) -> None:
    """Spec §5, §9: searched as a string over the whole JSON, options included."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    invented_rack_route()

    response = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body(**CHECK_04))

    assert response.status_code == 200, response.text
    assert response.json()["rack"]["options"], "the check must have ranked a rack to be a real test"
    assert not [s for s in INVENTED_SERIALS if s in response.text]


@respx.mock
def test_a_refused_manual_pick_is_an_error_and_not_also_a_warning(
    client: TestClient, model: str
) -> None:
    """Review M2: the refusal is said once, in ``errors``; no ``rack-manual-partial``
    repeats it beside the preview."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()

    result = check(client, output_id, rack_position=1)

    assert len(result["errors"]) == 1
    assert "rack-manual-partial" not in {w["kind"] for w in result["warnings"]}
    assert result["rack"] is not None


@respx.mock
def test_an_empty_rack_previews_nothing_and_refuses_a_manual_position(
    client: TestClient, model: str
) -> None:
    """Review M3: a readable status with an empty ``nozzle_rack`` has no rack to preview,
    and a hand pick on it is refused, on /check and /run alike, saying the printer has no
    rack rather than that one position is empty (claude-review on #1043, finding 1)."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = slice_routes()
    status = recording("printer-status-rack.json")
    status["nozzle_rack"] = []
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=status))
    message = (
        "Rack position 2 was chosen, but this printer reports no nozzle rack. Choose Automatic."
    )

    result = check(client, output_id, rack_position=2)
    response = run_print(client, output_id, json={**body(**CHECK_04), "rack_position": 2})

    assert (result["rack"], result["errors"]) == (None, [message])
    assert (response.status_code, response.json()["detail"]) == (422, message)
    assert not sliced.called


class LeakyUsage(BrokenUsage):
    """Every read fails with a serial in its text, as a database error's might."""

    async def usage(self, serials: Iterable[str]) -> dict[str, Usage]:
        raise RuntimeError(f"duplicate key value: (serial)=({INVENTED_SERIALS[2]})")


@pytest.mark.rack_injects_errors
@respx.mock
def test_an_unreadable_usage_still_previews_the_rack_without_logging_a_serial(
    client: TestClient, model: str, caplog: pytest.LogCaptureFixture
) -> None:
    """Spec §4, §7: usage only ranks, so the preview is built without it (claude-review on
    #1043, finding 2), and the failed read logs its type only."""
    client.app.dependency_overrides[getter_for(RACK_USAGE)] = LeakyUsage  # type: ignore[attr-defined]
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    invented_rack_route()

    with caplog.at_level(logging.DEBUG):
        response = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body(**CHECK_04))

    assert response.status_code == 200, response.text
    assert response.json()["rack"]["options"]
    assert "rack usage unreadable; ranked without it" in [r.getMessage() for r in caplog.records]
    for record in caplog.records:
        text = f"{record.getMessage()} {record.__dict__!r}"
        assert not [s for s in INVENTED_SERIALS if s in text], record.getMessage()
        # ScadBuddy's own records carry no traceback. Another library's may: on a slow
        # runner Temporal's deadlock detector logs one with its own (#6529).
        if record.name == "scadbuddy" or record.name.startswith("scadbuddy."):
            assert record.exc_info is None and record.exc_text is None, record.getMessage()
    assert not [s for s in INVENTED_SERIALS if s in response.text]
    # The real fallback reaches the guard (#1086 review, finding 4).
    assert foreign_rack_errors(caplog.records) == ["RuntimeError"]


@respx.mock
def test_a_printer_without_a_rack_makes_no_rack_pick(client: TestClient, model: str) -> None:
    """claude-review on #1043, finding 3.1: a readable status with no nozzle rack (an X1C,
    a P1S) reads no sliced requirements for the rack and carries no rack warning, even
    when that read would have failed. The slice check's one read (#4013) is all there
    is, and its failure only goes unchecked."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    slice_routes()
    queue_route()
    status = recording("printer-status-rack.json")
    status["nozzle_rack"] = []
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=status))
    base = recording("filament-requirements.json")
    sliced_reads = respx.route(
        method="GET", path__regex=r"/api/v1/library/files/\d+/filament-requirements"
    )

    def answer(request: httpx.Request) -> httpx.Response:
        if "/library/files/77/" in request.url.path:
            return httpx.Response(503, json={"detail": "down"})
        return httpx.Response(200, json=base)

    sliced_reads.mock(side_effect=answer)

    response = run_print(client, output_id, json=body(**CHECK_04))

    assert response.status_code == 200, response.text
    assert len([c for c in sliced_reads.calls if "/library/files/77/" in c.request.url.path]) == 1
    assert not [w for w in response.json()["warnings"] if w["kind"].startswith("rack-")]


def _both_sides_high_flow() -> None:
    """The rack recording with a 0.4 High Flow mounted on both sides (#1238)."""
    status = invented_status()
    high_flow = {"nozzle_type": "HH01", "nozzle_diameter": "0.4"}
    status["nozzles"] = [high_flow, high_flow]
    for entry in status["nozzle_rack"]:
        if entry["id"] in (0, 1):
            entry.update(high_flow)
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=status))


def _high_flow_sides(warnings: list[dict[str, Any]]) -> set[str]:
    return {
        side
        for warning in warnings
        if warning["kind"] == "hf-mounted"
        for side in ("left", "right")
        if warning["message"].startswith(f"The {side} nozzle")
    }


@respx.mock
def test_a_rack_pick_drops_the_rack_sides_high_flow_warning(client: TestClient, model: str) -> None:
    """#1238: the rack swaps a Standard hotend onto the rack side (the right), so the
    mounted High Flow there no longer matters. Nor does the left's: Standard is chosen,
    and only the right has it, in its spares, so only the right is offered (#834)."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    _both_sides_high_flow()

    result = check(client, output_id)

    assert result["rack"]["position"] in (2, 4, 6)
    assert _high_flow_sides(result["warnings"]) == set()


@respx.mock
def test_without_a_rack_pick_the_rack_sides_high_flow_warning_stands(
    client: TestClient, model: str
) -> None:
    """Left to Bambuddy, nothing is picked here, so nothing says what the right gets."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    _both_sides_high_flow()

    result = check(client, output_id, rack_algorithm="bambuddy")

    assert result["rack"]["position"] is None
    assert _high_flow_sides(result["warnings"]) == {"right"}


@respx.mock
def test_a_run_that_picked_from_the_rack_drops_the_rack_sides_high_flow_warning(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    _both_sides_high_flow()
    grouped_requirements_route()
    slice_routes()
    queue_route()

    response = run_print(client, output_id, json=body(**CHECK_04))

    assert response.status_code == 200, response.text
    assert response.json()["rack_picks"]
    assert _high_flow_sides(response.json()["warnings"]) == set()


@respx.mock
def test_a_library_files_rack_pick_drops_the_rack_sides_high_flow_warning(
    client: TestClient,
) -> None:
    """As an output's (#1752, B3, B4): its copy states the side offered, the right alone
    (#834), and the rack pick drops the right's warning (#1238), so none is left."""
    configure(client)
    one_color(89)
    library_file(89)
    run_routes()
    _both_sides_high_flow()

    check = client.post(
        "/api/v1/print/library/89/check",
        json={**body(**CHECK_04), "filament_plan": {"slots": [{"slot_id": 1, "spool_id": 9}]}},
    )

    assert check.status_code == 200, check.text
    assert check.json()["rack"]["position"] in (2, 4, 6)
    assert _high_flow_sides(check.json()["warnings"]) == set()


def _library_high_flow(**extra: Any) -> dict[str, Any]:
    return {
        **body(nozzles=[{"size": "0.4", "flow": "high_flow"}], tier="standard"),
        "filament_plan": {"slots": [{"slot_id": 1, "spool_id": 9}]},
        **extra,
    }


@respx.mock
def test_a_sliced_library_file_with_high_flow_chosen_is_judged_as_standard(
    client: TestClient,
) -> None:
    """A library file that is sliced already cannot state the flow chosen (#484), so it
    is sliced with its own, Standard unless its author saved it High Flow (#313). So the
    mounted High Flow left is warned of, the preview picks a Standard hotend for the
    right, and a High Flow position is refused, as Bambuddy's dispatch would refuse it."""
    configure(client)
    one_color(89)
    library_file(89, content=library_3mf(sliced=True))
    run_routes()
    _both_sides_high_flow()

    check = client.post("/api/v1/print/library/89/check", json=_library_high_flow())
    manual = client.post("/api/v1/print/library/89/check", json=_library_high_flow(rack_position=3))

    assert check.status_code == 200, check.text
    assert check.json()["rack"]["position"] in (2, 4, 6)
    assert _high_flow_sides(check.json()["warnings"]) == {"left"}
    assert manual.json()["errors"] == [
        "Rack position 3 holds a 0.4 mm High Flow nozzle, and this prints with a 0.4 mm "
        "Standard nozzle. Choose another position, or Automatic."
    ]


@respx.mock
def test_a_sliced_library_run_with_high_flow_chosen_warns_of_the_high_flow_left(
    client: TestClient,
) -> None:
    configure(client)
    one_color(89)
    library_file(89, content=library_3mf(sliced=True))
    run_routes()
    _both_sides_high_flow()
    grouped_requirements_route()
    slice_routes()
    queue_route()

    response = run_library(client, 89, json=_library_high_flow())

    assert response.status_code == 200, response.text
    assert response.json()["rack_picks"]
    assert _high_flow_sides(response.json()["warnings"]) == {"left"}


SETTLED = datetime(2026, 10, 2, 12, 0, tzinfo=UTC)


@respx.mock
def test_the_rack_usage_lists_each_hotend_with_its_serial_filament_and_spools(
    client: TestClient,
) -> None:
    """#1298, #2170: the Printers page's Hotend usage table, by position, with each hotend's serial,
    wear, current filament and the spools that ran through it."""
    configure(client)
    invented_rack_route()
    store = rack_usage(client)
    asyncio.run(store.seen(linked_printer(client, 1), [serial(17)]))
    blue = PickedSpool(
        slot_id=1,
        spool_id=7,
        label="Bambu PLA Silk Blue",
        material="PLA",
        colour="#00629B",
        grams=12.5,
    )
    asyncio.run(
        store.record_picks(
            51, None, [PickedHotend(group_id=0, position=2, serial=serial(17), spools=[blue])]
        )
    )
    asyncio.run(
        store.record_prints(
            archive_id=101, queue_item_id=51, settled_at=SETTLED, print_seconds=600, grams=12.5
        )
    )

    response = client.get("/api/v1/print/printers/1/rack-usage")

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["printer_id"] == 1
    hotends = {hotend["position"]: hotend for hotend in body["hotends"]}
    assert hotends[2]["prints"] == 1
    assert hotends[2]["print_seconds"] == 600
    assert hotends[2]["grams"] == 12.5
    assert hotends[2]["pending"] == 0
    assert hotends[2]["last_used_at"] == "2026-10-02T12:00:00Z"
    assert hotends[2]["first_seen_at"] is not None
    assert hotends[2]["serial"] == serial(17)
    assert hotends[2]["wear"] == 128
    assert (
        hotends[2]["filament_id"],
        hotends[2]["filament_name"],
        hotends[2]["filament_material"],
        hotends[2]["filament_colour"],
    ) == ("GFA05", "Bambu PLA Silk", "PLA", "#00629B")
    assert hotends[2]["spools"] == [
        {
            "spool_id": 7,
            "label": "Bambu PLA Silk Blue",
            "material": "PLA",
            "colour": "#00629B",
            "prints": 1,
            "grams": 12.5,
            "last_used_at": "2026-10-02T12:00:00Z",
        }
    ]
    # Position 3's hotend has no filament loaded: 00000000 is no colour, not black.
    assert hotends[3]["filament_id"] is None
    assert hotends[3]["filament_colour"] is None
    assert {hotends[position]["prints"] for position in hotends if position != 2} == {0}
    assert all(hotend["spools"] == [] for p, hotend in hotends.items() if p != 2)
    assert list(hotends) == sorted(hotends)


@respx.mock
def test_a_printer_with_no_rack_lists_no_hotends(client: TestClient) -> None:
    """#2102: a printer whose status has an empty rack answers 200 and no hotends."""
    configure(client)
    rackless = invented_status()
    rackless["nozzle_rack"] = []
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=rackless))

    response = client.get("/api/v1/print/printers/1/rack-usage")

    assert response.status_code == 200, response.text
    assert response.json() == {"printer_id": 1, "hotends": []}


class UnreadableUsage(BrokenUsage):
    async def usage(self, serials: Iterable[str]) -> dict[str, Usage]:
        raise psycopg.OperationalError("the database went away")


@respx.mock
def test_the_rack_usage_is_503_when_the_database_cannot_be_read(client: TestClient) -> None:
    client.app.dependency_overrides[getter_for(RACK_USAGE)] = UnreadableUsage  # type: ignore[attr-defined]
    configure(client)
    invented_rack_route()

    response = client.get("/api/v1/print/printers/1/rack-usage")

    assert response.status_code == 503, response.text
    assert response.json()["type"] == DATABASE_UNAVAILABLE_PROBLEM
    for invented in INVENTED_SERIALS:
        assert invented not in response.text
