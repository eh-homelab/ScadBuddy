"""Spool-first printing (spec 2026-09-27 §4) — ``POST /print/outputs/{id}/run``.

The run takes the dialog's choices (spools, nozzles, quality, plate), resolves every
slicer preset from them, and always slices then queues. There is no pipeline on this
path. The GET bodies are recordings; the slice job and the queue item are built from
Bambuddy's own ``openapi.json`` (see ``tests/bambuddy/recordings/README.md``).

The helpers here are what every other run test imports, so they live in the module
that owns the route's behaviour.
"""

from __future__ import annotations

import asyncio
import io
import json
import threading
import time
import zipfile
from collections import Counter
from datetime import UTC, datetime, timedelta
from typing import Any
from xml.etree import ElementTree as ET

import httpx
import pytest
import respx
import trimesh
from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.api.operations import STILL_ACCEPTING_PROBLEM
from scadbuddy.bambuddy import filaments, print_run, tower_check
from scadbuddy.bambuddy.extruders import LEFT, RIGHT, high_flow_warning
from scadbuddy.bambuddy.filaments import MAX_PLATES
from scadbuddy.bambuddy.models import FlowType
from scadbuddy.core.paths import DataPaths
from scadbuddy.dialog_reads.component import DIALOG_READS
from scadbuddy.dialog_reads.reads import DIALOG_TTL, DialogReads
from scadbuddy.render import repair
from scadbuddy.render.bambu3mf import PlateParts, write_plates_3mf
from scadbuddy.render.split import ColourPart
from tests.api.conftest import wait_for_job
from tests.api.test_print import printers_route
from tests.api.test_print_choices import MIXED_ARCHIVES, h2c_presets
from tests.api.test_print_filaments import (
    inventory_routes,
    prepared,
    queue_route,
    requirements_as_sliced,
    slice_routes,
    slots_from_bambuddy,
)
from tests.api.test_send import (
    BASE,
    _uploaded_3mf,
    _uploaded_nozzle,
    configure,
    make_output,
    upload_route,
)
from tests.bambuddy.conftest import recording
from tests.support.operations import press
from tests.support.printers import linked_printer
from tests.support.saved_outputs import rewrite_model
from tests.support.sb_rows import drop_app_sb_presets
from tests.test_bambu3mf import add_plate

# A run and the dialog both read or record the output's upload copies (#316), which
# live in Postgres.
pytestmark = [pytest.mark.requires_postgres, pytest.mark.usefixtures("recorded_sb_spools")]

API = f"{BASE}/api/v1"


class StoppedClock:
    """A clock only the test moves."""

    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


def dialog_clock(client: TestClient) -> StoppedClock:
    """The dialog's kept reads (#4196) on a clock only the test moves, so whether the
    check finds what ``choices`` read never depends on how fast the runner is."""
    clock = StoppedClock()
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    state.components.override(DIALOG_READS, DialogReads(clock=clock))
    return clock


def bambuddy_reads() -> Counter[str]:
    """How often each Bambuddy path was asked."""
    return Counter(call.request.url.path for call in respx.calls)


#: What the check reads again after ``choices`` however soon it follows: the printer's
#: state, its trays and the spools in them (#4196).
LIVE_READS = (
    "/api/v1/printers/1/status",
    "/api/v1/printers/1/inventory-remain",
    "/api/v1/inventory/assignments",
)


def spool_preset_routes() -> None:
    respx.route(method="GET", path__regex=r"/api/v1/inventory/spools/\d+/filament-presets").mock(
        return_value=httpx.Response(200, json=[])
    )


def hardware_routes(printer_id: int = 1) -> None:
    """The rack (a 0.2 and six 0.4s) and the archives, whose last plate is Textured PEI."""
    respx.get(f"{API}/printers/{printer_id}/status").mock(
        return_value=httpx.Response(200, json=recording("printer-status-rack.json"))
    )
    respx.get(f"{API}/archives/").mock(
        return_value=httpx.Response(200, json=recording("archives.json"))
    )


def run_routes(*, printer_id: int = 1) -> None:
    """Everything a run reads before it slices, except the upload. ``printer_id`` is
    listed as an H2C alongside the recorded printer, since the run refuses any other."""
    rows = recording("printers.json")
    if all(row["id"] != printer_id for row in rows):
        rows.append({**rows[0], "id": printer_id, "name": f"H2C {printer_id}"})
    respx.get(f"{API}/printers/").mock(return_value=httpx.Response(200, json=rows))
    inventory_routes(printer_id=printer_id)
    h2c_presets()
    spool_preset_routes()
    hardware_routes(printer_id)


def body(**choices: Any) -> dict[str, Any]:
    return {
        "printer_id": 1,
        "copies": 1,
        "filament_plan": {"slots": [{"slot_id": 1, "spool_id": 9}, {"slot_id": 2, "spool_id": 5}]},
        "choices": {"nozzles": [{"size": "0.2"}], "tier": "fine", **choices},
    }


def _slot_1(spool_id: int) -> dict[str, Any]:
    """Slot 1 from ``spool_id``. The recorded requirements list a slot 2 as well, which
    the one-colour test model has no filament for, so its shelf spool is never pinned."""
    return {"slots": [{"slot_id": 1, "spool_id": spool_id}, {"slot_id": 2, "spool_id": 5}]}


def on_spool(spool_id: int, **choices: Any) -> dict[str, Any]:
    """:func:`body` printing slot 1 from ``spool_id`` (#469). Spool 9 rests on the
    right (the 0.2), spool 10 on the left (the 0.4) and spool 5 is on the shelf."""
    return {**body(**choices), "filament_plan": _slot_1(spool_id)}


def run_request(**extra: Any) -> dict[str, Any]:
    """:func:`body` with request fields (not choices) replaced or added; ``None`` drops."""
    request = {**body(), **extra}
    return {key: value for key, value in request.items() if value is not None}


def allow_reprints(client: TestClient) -> None:
    """Let the same request print again at once, as it may once ``REPEAT_WINDOW`` has
    passed (#470): for tests that print one output twice on purpose."""
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    state.print_runs.store.repeat_window = timedelta(0)


def follow_run(client: TestClient, run_id: str, *, timeout: float = 60.0) -> dict[str, Any]:
    """Read ``GET /print/runs/{id}`` until the run has ended; its last answer (#470).
    ``timeout`` only catches a run that never ends: a loaded machine takes far longer
    than an idle one, and the test asserts the end, not how soon it came."""
    deadline = time.monotonic() + timeout
    while True:
        response = client.get(f"/api/v1/print/runs/{run_id}")
        assert response.status_code == 200, response.text
        run: dict[str, Any] = response.json()
        if run["status"] != "running":
            return run
        assert time.monotonic() < deadline, f"run {run_id} still running after {timeout}s"
        time.sleep(0.02)


#: How many times `run_print` sends a run again that the route answers still-accepting:
#: counted, not timed, as this host's clocks step.
STILL_ACCEPTING_RESENDS = 30


def run_print(client: TestClient, output_id: str, *, json: dict[str, Any]) -> httpx.Response:
    """``POST .../run``, followed to its end, answered as the route did before #470.

    A refusal made before the 202 comes back as it is. A run that succeeds is its
    ``result`` with a 200, and one that failed is its ``error``, with the status that
    error carries, so a test reads the outcome the same way whichever side of the 202
    decided it. A ``command-still-accepting`` 503 is sent again, as the clients do:
    on a loaded host the last run's execution may outlive the route's wait for it to
    close (``CLOSING_WAIT``), and the request that follows starts the new run.
    """
    for resends in range(STILL_ACCEPTING_RESENDS + 1):
        started: httpx.Response = client.post(f"/api/v1/print/outputs/{output_id}/run", json=json)
        still_accepting = (
            started.status_code == 503 and started.json().get("type") == STILL_ACCEPTING_PROBLEM
        )
        if not still_accepting or resends == STILL_ACCEPTING_RESENDS:
            break
        time.sleep(float(started.headers.get("retry-after", "1")))
    if started.status_code not in (200, 202):
        return started
    run = follow_run(client, started.json()["id"])
    if run["status"] == "succeeded":
        return httpx.Response(200, json=run["result"])
    return httpx.Response(run["error"]["status"], json=run["error"])


@respx.mock
def test_choices_slice_with_derived_presets_and_queue_without_a_pipeline(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = slice_routes()
    queued = queue_route()

    response = run_print(client, output_id, json=body())

    assert response.status_code == 200, response.text
    assert response.json()["route"] == "slice_queue"
    slice_body = json.loads(sliced.calls.last.request.content)
    assert slice_body["printer_preset"] == {"source": "cloud", "id": "GM042"}
    assert slice_body["process_preset"] == {"source": "cloud", "id": "GP243"}
    assert slice_body["bed_type"] == "Textured PEI Plate"
    sent = json.loads(queued.calls.last.request.content)
    assert sent["printer_id"] == 1
    assert sent.get("ams_mapping") is None
    # The recorded requirements carry no group, so nothing prints from the rack (#836).
    assert sent.get("nozzle_rack_choice") is None
    assert all("/slicer-pipelines" not in str(call.request.url) for call in respx.calls)


def declare_print_settings(paths: DataPaths, model: str, settings: dict[str, Any]) -> None:
    """Give ``model``'s model.json the ``print_settings`` (#770)."""
    meta = json.loads(paths.model_meta(model).read_text(encoding="utf-8"))
    meta["print_settings"] = settings
    paths.model_meta(model).write_text(json.dumps(meta), encoding="utf-8")


@respx.mock
def test_a_templates_print_settings_reach_the_slice(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#770: the template's defaults are the slice's process overrides."""
    output_id = prepared(client, model)
    declare_print_settings(paths, model, {"enable_support": "0", "enable_prime_tower": "1"})
    upload_route()
    run_routes()
    # A support setting is written in the preset's shape, so the preset is read (#1899).
    respx.get(f"{API}/slicer/preset-values").mock(
        return_value=httpx.Response(200, json={"resolved": True, "values": {"enable_support": "0"}})
    )
    sliced = slice_routes()
    queue_route()

    response = run_print(client, output_id, json=body())

    assert response.status_code == 200, response.text
    slice_body = json.loads(sliced.calls.last.request.content)
    assert slice_body["process_overrides"] == {"enable_prime_tower": "1", "enable_support": "0"}
    # The same presets as a template without them: only the overrides differ.
    assert slice_body["process_preset"] == {"source": "cloud", "id": "GP243"}


@respx.mock
def test_the_dialogs_print_sequence_goes_over_the_templates(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#907: the print's own sequence is a process override, and wins over the
    template's default for the same key; the template's other settings stay."""
    output_id = prepared(client, model)
    declare_print_settings(paths, model, {"enable_prime_tower": "1", "print_sequence": "by layer"})
    upload_route()
    run_routes()
    sliced = slice_routes()
    queue_route()

    response = run_print(client, output_id, json={**body(), "print_sequence": "by object"})

    assert response.status_code == 200, response.text
    slice_body = json.loads(sliced.calls.last.request.content)
    assert slice_body["process_overrides"] == {
        "enable_prime_tower": "1",
        "print_sequence": "by object",
    }


@respx.mock
def test_process_overrides_go_over_the_template_and_the_shorthands(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#2998: any key, as JSON gives it, sent in Bambu's string shape, over the
    template's defaults and over the print's own ``print_sequence``."""
    output_id = prepared(client, model)
    declare_print_settings(paths, model, {"enable_prime_tower": "1", "print_sequence": "by layer"})
    upload_route()
    run_routes()
    sliced = slice_routes()
    queue_route()
    # The overrides are checked against the process preset's values, for warnings only.
    respx.get(f"{API}/slicer/preset-values").mock(
        return_value=httpx.Response(200, json={"resolved": True, "values": {}})
    )

    response = run_print(
        client,
        output_id,
        json={
            **body(),
            "print_sequence": "by object",
            "process_overrides": {
                "print_sequence": "by layer",
                "enable_prime_tower": False,
                "skirt_loops": 0,
                "a_key_scadbuddy_never_heard_of": 0.25,
            },
        },
    )

    assert response.status_code == 200, response.text
    assert json.loads(sliced.calls.last.request.content)["process_overrides"] == {
        "a_key_scadbuddy_never_heard_of": "0.25",
        "enable_prime_tower": "0",
        "print_sequence": "by layer",
        "skirt_loops": "0",
    }


@respx.mock
def test_a_templates_by_object_default_is_checked_as_by_object(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#2976: a template that prints by object, with nothing chosen in the dialog, is
    checked by object: its objects are counted, as a by-layer print's are not."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    by_layer = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())
    declare_print_settings(paths, model, {"print_sequence": "by object"})

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())

    assert by_layer.status_code == 200, by_layer.text
    assert by_layer.json()["objects"] is None
    assert check.status_code == 200, check.text
    assert check.json()["objects"] == 1
    assert "print_sequence" not in body()


@respx.mock
def test_a_print_sequence_without_template_settings_is_the_only_override(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = slice_routes()
    queue_route()

    response = run_print(client, output_id, json={**body(), "print_sequence": "by object"})

    assert response.status_code == 200, response.text
    assert json.loads(sliced.calls.last.request.content)["process_overrides"] == {
        "print_sequence": "by object"
    }


def test_an_unknown_print_sequence_is_refused(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)

    response = client.post(
        f"/api/v1/print/outputs/{output_id}/run", json={**body(), "print_sequence": "by plate"}
    )

    assert response.status_code == 422


@respx.mock
def test_a_template_without_print_settings_sends_no_overrides(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = slice_routes()
    queue_route()

    assert run_print(client, output_id, json=body()).status_code == 200
    assert "process_overrides" not in json.loads(sliced.calls.last.request.content)


@respx.mock
def test_a_print_setting_no_slicer_takes_is_refused_before_anything_is_sliced(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#2998: any key and any string, number or list is taken; an object is no
    setting's value, so the model.json is refused."""
    output_id = prepared(client, model)
    declare_print_settings(paths, model, {"infill": {"density": "15%"}})
    upload_route()
    run_routes()
    sliced = slice_routes()

    response = run_print(client, output_id, json=body())

    assert response.status_code == 409
    assert "print_settings.infill" in response.json()["detail"]
    assert not sliced.called


@respx.mock
def test_a_resolver_error_is_a_422_before_anything_is_sliced(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = slice_routes()

    response = run_print(
        client,
        output_id,
        json=body(nozzles=[{"size": "0.2"}, {"size": "0.4"}]),
    )

    assert response.status_code == 422
    assert "different sizes" in response.json()["detail"]
    assert not sliced.called


@respx.mock
def test_the_check_reads_every_spools_presets_together(client: TestClient, model: str) -> None:
    """#4196: spool 5's presets answer only once spool 9's read has started, so a check
    that read them one after the other would time out here."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    drop_app_sb_presets(client, [5, 9])  # the plan reads their Bambuddy spools' presets
    asked = asyncio.Event()

    async def presets(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/spools/9/filament-presets"):
            asked.set()
        else:
            await asyncio.wait_for(asked.wait(), timeout=1)
        return httpx.Response(200, json=[])

    respx.route(method="GET", path__regex=r"/api/v1/inventory/spools/\d+/filament-presets").mock(
        side_effect=presets
    )

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())

    assert check.status_code == 200, check.text


@respx.mock
def test_the_spools_read_together_are_capped(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#4198 review: a body's plan is not capped, so no more than
    ``SPOOL_PRESET_READS`` spools' presets are read at once."""
    monkeypatch.setattr(print_run, "SPOOL_PRESET_READS", 1)
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    drop_app_sb_presets(client, [5, 9])  # the plan reads their Bambuddy spools' presets
    open_reads = 0
    most = 0

    async def presets(request: httpx.Request) -> httpx.Response:
        nonlocal open_reads, most
        open_reads += 1
        most = max(most, open_reads)
        await asyncio.sleep(0.05)
        open_reads -= 1
        return httpx.Response(200, json=[])

    route = respx.route(
        method="GET", path__regex=r"/api/v1/inventory/spools/\d+/filament-presets"
    ).mock(side_effect=presets)

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())

    assert check.status_code == 200, check.text
    assert route.call_count == 2  # spools 5 and 9, once each
    assert most == 1


@respx.mock
def test_the_check_reads_the_dialogs_kept_catalogue_and_the_run_reads_it_fresh(
    client: TestClient, model: str
) -> None:
    """#4196: the check judges the choices against the catalogue the dialog keeps, so
    only the first check of an open reads ``/slicer/presets``; the run, which slices
    with what it resolves, still reads it fresh."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    slice_routes()
    queue_route()
    presets = respx.get(f"{API}/slicer/presets").mock(
        return_value=httpx.Response(200, json=recording("slicer-presets-h2c.json"))
    )

    checks = [client.post(f"/api/v1/print/outputs/{output_id}/check", json=body()) for _ in "ab"]
    read_by_checks = presets.call_count
    ran = run_print(client, output_id, json=body())

    assert [check.status_code for check in checks] == [200, 200], checks[-1].text
    assert read_by_checks == 1
    assert ran.status_code == 200, ran.text
    assert presets.call_count == read_by_checks + 2  # the run's prepare and its plan


@respx.mock
def test_a_preset_gone_since_it_was_kept_passes_the_check_and_the_run_refuses_it(
    client: TestClient, model: str
) -> None:
    """#4196 review: the check reads the kept catalogue however old it is, so a preset
    Bambuddy has lost since passes it; the run's fresh read is the one that decides."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = slice_routes()
    queue_route()
    kept = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())
    no_presets: dict[str, dict[str, list[Any]]] = {
        tier: {"printer": [], "process": [], "filament": []}
        for tier in ("cloud", "standard", "local", "orca_cloud")
    }
    respx.get(f"{API}/slicer/presets").mock(return_value=httpx.Response(200, json=no_presets))

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())
    ran = run_print(client, output_id, json=body())

    assert (kept.status_code, kept.json()["errors"]) == (200, []), kept.text
    assert (check.status_code, check.json()["errors"]) == (200, []), check.text
    assert ran.status_code == 422, ran.text
    assert not sliced.called


@respx.mock
@pytest.mark.parametrize(("first", "second"), [(404, 403), (403, 404)])
def test_the_spools_read_together_fail_as_the_serial_reads_did(
    client: TestClient, model: str, first: int, second: int
) -> None:
    """#4196 review: with both spools' presets failing, the check answers with spool 5's
    failure, the first the serial reads made, whichever way round the two fail."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    drop_app_sb_presets(client, [5, 9])  # the plan reads their Bambuddy spools' presets
    failing = {5: first, 9: second}

    def presets(request: httpx.Request) -> httpx.Response:
        spool_id = int(request.url.path.split("/")[-2])
        return httpx.Response(failing.get(spool_id, 200), json=[])

    respx.route(method="GET", path__regex=r"/api/v1/inventory/spools/\d+/filament-presets").mock(
        side_effect=presets
    )

    both = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())
    failing.pop(9)
    spool_5_alone = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())

    assert spool_5_alone.status_code >= 400, spool_5_alone.text
    assert (both.status_code, both.json()) == (spool_5_alone.status_code, spool_5_alone.json())


@respx.mock
@pytest.mark.parametrize(
    ("choices", "detail"),
    [
        ({"nozzles": [{"size": "0.2"}, {"size": "0.4"}]}, "different sizes"),
        (
            {"nozzles": [{"size": "0.4", "flow": "high_flow"}, {"size": "0.4"}]},
            "choose one flow for both",
        ),
        ({"process_name": "No Such Process @BBL H2C"}, "is not a process"),
    ],
    ids=["mixed-sizes", "mixed-flows", "unknown-process"],
)
def test_a_choice_the_resolver_refuses_uploads_nothing(
    client: TestClient, model: str, choices: dict[str, Any], detail: str
) -> None:
    """A refusal that the choices alone decide is made before the 3MF reaches Bambuddy's
    library, so iterating through invalid nozzle combinations leaves no uploads behind."""
    output_id = prepared(client, model)
    uploaded = upload_route()
    run_routes()
    sliced = slice_routes()

    response = run_print(client, output_id, json=body(**choices))

    assert response.status_code == 422
    assert detail in response.json()["detail"]
    assert not uploaded.called
    assert not sliced.called


@respx.mock
@pytest.mark.usefixtures("slots_from_bambuddy")
def test_every_slot_refused_is_a_422_with_nothing_sliced(client: TestClient, model: str) -> None:
    """No slot resolves, so ``filament_presets`` is empty: the run refuses rather than
    ever handing Bambuddy an empty (or ``null``-padded) preset array."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = slice_routes()

    response = run_print(
        client,
        output_id,
        json={**body(), "filament_plan": {"slots": []}},
    )

    assert response.status_code == 422
    detail = response.json()["detail"]
    assert "Slot 1 has no spool chosen." in detail
    assert "Slot 2 has no spool chosen." in detail
    assert not sliced.called


@respx.mock
def test_high_flow_slices_as_high_flow_with_bambus_own_preset(
    client: TestClient, model: str
) -> None:
    """#484: Bambuddy refuses a ScadBuddy-made printer preset (spec §4.1), so High Flow
    still names Bambu's own 0.4 preset; the flow goes in the uploaded 3MF, per extruder
    in the slicer's order, as Bambu Studio writes it. Nothing says it slices as Standard
    any more."""
    output_id = prepared(client, model)
    upload = upload_route()
    run_routes()
    sliced = slice_routes()
    queue_route()

    response = run_print(
        client,
        output_id,
        json=on_spool(10, nozzles=[{"size": "0.4", "flow": "high_flow"}]),
    )

    assert response.status_code == 200, response.text
    assert json.loads(sliced.calls.last.request.content)["printer_preset"] == {
        "source": "cloud",
        "id": "GM041",
    }
    assert _uploaded_settings(upload)["nozzle_volume_type"] == ["High Flow", "High Flow"]
    assert not NOZZLE_KINDS & {warning["kind"] for warning in response.json()["warnings"]}


@respx.mock
def test_a_plate_other_than_the_last_prints_is_warned_about(client: TestClient, model: str) -> None:
    """archives.json's last print on printer 1 used Textured PEI."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = slice_routes()
    queue_route()

    response = run_print(client, output_id, json=body(bed_type="Supertack Plate"))

    assert response.status_code == 200, response.text
    assert json.loads(sliced.calls.last.request.content)["bed_type"] == "Supertack Plate"
    [warning] = [w for w in response.json()["warnings"] if w["kind"] == "plate-differs"]
    assert "Textured PEI Plate" in warning["message"]
    assert "Supertack Plate" in warning["message"]


@respx.mock
def test_the_last_prints_plate_says_nothing_about_the_plate(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    slice_routes()
    queue_route()

    warnings = run_print(client, output_id, json=body()).json()["warnings"]

    assert not [w for w in warnings if w["kind"] in {"plate-differs", "not-installed"}]


@respx.mock
def test_a_nozzle_size_the_rack_lacks_is_warned_about(client: TestClient, model: str) -> None:
    """The recorded rack holds a 0.2 and 0.4s, but no 0.6: the run warns, never refuses."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    status = recording("printer-status-rack.json")
    status["nozzles"] = []
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=status))
    slice_routes()
    queue_route()

    response = run_print(
        client,
        output_id,
        json=on_spool(5, nozzles=[{"size": "0.6"}], tier="standard"),
    )

    assert response.status_code == 200, response.text
    [warning] = [w for w in response.json()["warnings"] if w["kind"] == "not-installed"]
    assert "0.6 mm" in warning["message"]


@respx.mock
def test_an_unreadable_printer_still_prints_without_hardware_warnings(
    client: TestClient, model: str
) -> None:
    """An offline printer's status and archives are unknown, not a failure (spec §3)."""
    output_id = prepared(client, model)
    upload_route()
    printers_route()
    inventory_routes()
    h2c_presets()
    spool_preset_routes()
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(503))
    respx.get(f"{API}/archives/").mock(return_value=httpx.Response(503))
    slice_routes()
    queue_route()

    response = run_print(
        client,
        output_id,
        json=body(nozzles=[{"size": "0.6"}], tier="standard", bed_type="Supertack Plate"),
    )

    assert response.status_code == 200, response.text
    assert not [
        w for w in response.json()["warnings"] if w["kind"] in {"plate-differs", "not-installed"}
    ]


@respx.mock
def test_archives_with_null_and_mixed_timestamps_still_run_and_compare_the_plate(
    client: TestClient, model: str
) -> None:
    """PR #335 review 3: the plate warning is advisory, so odd archive timestamps must
    neither 500 the run nor lose the comparison."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    respx.get(f"{API}/archives/").mock(return_value=httpx.Response(200, json=MIXED_ARCHIVES))
    slice_routes()
    queue_route()

    response = run_print(client, output_id, json=body())

    assert response.status_code == 200, response.text
    [warning] = [w for w in response.json()["warnings"] if w["kind"] == "plate-differs"]
    assert "Supertack Plate" in warning["message"]


@respx.mock
@pytest.mark.usefixtures("slots_from_bambuddy")
def test_an_unknown_advanced_override_is_a_422_naming_the_slot_before_slicing(
    client: TestClient, model: str
) -> None:
    """PR #335 review 2: an override is checked against the catalogue like every other
    preset, rather than failing later inside Bambuddy's slice."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = slice_routes()

    response = run_print(
        client,
        output_id,
        json=body(filament_overrides={"2": {"source": "cloud", "id": "GONE404"}}),
    )

    assert response.status_code == 422
    assert "slot 2" in response.json()["detail"]
    assert not sliced.called


# --- the queue side: moved here from test_print_filaments.py (#87) --------------------


@respx.mock
@pytest.mark.usefixtures("slots_from_bambuddy")
def test_a_plan_is_sliced_and_queued_with_the_mapping_on_the_wire(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = slice_routes()
    queued = queue_route()

    # Spool 9 is loaded in AMS 0 tray 1 (flat tray 1); spool 5 is on the shelf.
    response = run_print(client, output_id, json=run_request(copies=3))
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["route"] == "slice_queue"
    assert result["queue_item_ids"] == [51]
    assert result["slice_job_id"] == 9
    assert result["printer_id"] == 1

    sent: dict[str, Any] = json.loads(queued.calls.last.request.content)
    assert sent["printer_id"] == 1
    assert sent["library_file_id"] == 77
    assert sent["quantity"] == 3
    # No ams_mapping: Bambuddy computes it from the overrides, against the printer it
    # is actually dispatching to and the filament switcher that printer actually has.
    assert sent.get("ams_mapping") is None
    assert sent["required_filament_types"] == ["PETG", "PLA"]
    assert [override["slot_id"] for override in sent["filament_overrides"]] == [1, 2]

    # The sliced file records the colours that will actually print (Bambuddy #2977).
    slice_body: dict[str, Any] = json.loads(sliced.calls.last.request.content)
    assert slice_body["filament_colours"] == ["#688197", "#0047BB"]
    # Both slots are used, so this is a dense (unpadded) array — slot 1's preset at
    # index 0, slot 2's at index 1 (the next test covers the padded case).
    assert slice_body["filament_presets"] == [
        {"source": "cloud", "id": "GFSG00_24"},
        {"source": "cloud", "id": "GFSA05_21"},
    ]


@respx.mock
@pytest.mark.sb_offset(100)
@pytest.mark.usefixtures("slots_from_bambuddy")
def test_a_plan_of_sb_numbers_no_bambuddy_id_shares_prints_those_spools(
    client: TestClient, model: str
) -> None:
    """#6262 Task 7 review I5: SB spools #109 and #105 (Bambuddy's 9 and 5) print with
    their own colours and presets, read by number, never as Bambuddy ids; and a "bb"
    plan of Bambuddy's ids is mapped to them."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = slice_routes()
    queue_route()
    plan = {
        "ids": "sb",
        "slots": [{"slot_id": 1, "spool_id": 109}, {"slot_id": 2, "spool_id": 105}],
    }

    response = run_print(client, output_id, json=run_request(filament_plan=plan))

    assert response.status_code == 200, response.text
    slice_body: dict[str, Any] = json.loads(sliced.calls.last.request.content)
    assert slice_body["filament_colours"] == ["#688197", "#0047BB"]
    assert slice_body["filament_presets"] == [
        {"source": "cloud", "id": "GFSG00_24"},
        {"source": "cloud", "id": "GFSA05_21"},
    ]
    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())
    assert check.status_code == 200, check.text
    assert check.json()["errors"] == []


@respx.mock
@pytest.mark.usefixtures("slots_from_bambuddy")
def test_all_plates_pads_a_plate_that_uses_only_slot_2(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """Plate 2 of an all_plates run using only slot 2 must still slice a
    length-2 ``filament_presets`` array with slot 2's spool at index 1 — not a length-1
    array that slices the wrong preset onto the wrong filament."""
    configure(client)
    output_id = make_output(client, model)
    rewrite_model(client, output_id, lambda output_3mf: add_plate(output_3mf, 2))
    upload_route()
    printers_route()
    h2c_presets()
    spool_preset_routes()
    hardware_routes()
    respx.get(f"{API}/inventory/spools").mock(
        return_value=httpx.Response(200, json=recording("inventory-spools.json"))
    )
    respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(200, json=recording("inventory-assignments.json"))
    )
    respx.get(f"{API}/printers/1").mock(
        return_value=httpx.Response(200, json=recording("printer.json"))
    )
    respx.get(f"{API}/printers/1/inventory-remain").mock(
        return_value=httpx.Response(200, json=recording("inventory-remain.json"))
    )
    # Plate 1 uses both slots (the recording); plate 2 uses only slot 2, the padding
    # case this fix covers. `execute_run` reads plate 1 then plate 2, in order.
    plate_reads = [
        httpx.Response(200, json=recording("filament-requirements.json")),
        httpx.Response(
            200,
            json={
                "file_id": 41,
                "filename": "plate.3mf",
                "plate_id": 2,
                "filaments": [
                    {
                        "slot_id": 1,
                        "type": "",
                        "color": "#0047BB",
                        "used_grams": 0,
                        "used_meters": 0,
                        "used_in_plate": False,
                    },
                    {
                        "slot_id": 2,
                        "type": "",
                        "color": "#FF1493",
                        "used_grams": 0,
                        "used_meters": 0,
                        "used_in_plate": True,
                    },
                ],
            },
        ),
    ]

    def requirements(request: httpx.Request) -> httpx.Response:
        # Then each sliced file's own read, for the slice check (#4013) and its rack
        # groups (#836): in the colours that plate was sliced with.
        return plate_reads.pop(0) if plate_reads else requirements_as_sliced(request)

    respx.route(method="GET", path__regex=r"/api/v1/library/files/\d+/filament-requirements").mock(
        side_effect=requirements
    )
    sliced = slice_routes()
    queue_route()

    response = run_print(client, output_id, json=run_request(all_plates=True))

    assert response.status_code == 200, response.text
    assert all(w["kind"] != "rack-left-to-bambuddy" for w in response.json()["warnings"])
    bodies = [json.loads(call.request.content) for call in sliced.calls]
    assert [slice_body["plate"] for slice_body in bodies] == [1, 2]
    # Plate 1 is dense (both slots used).
    assert bodies[0]["filament_presets"] == [
        {"source": "cloud", "id": "GFSG00_24"},
        {"source": "cloud", "id": "GFSA05_21"},
    ]
    # Plate 2 uses only slot 2: still a length-2 array, spool 5's preset at index 1,
    # and the unused slot 1 padded with it rather than compacted away.
    assert bodies[1]["filament_presets"] == [
        {"source": "cloud", "id": "GFSA05_21"},
        {"source": "cloud", "id": "GFSA05_21"},
    ]
    assert bodies[1]["filament_colours"] == ["#FFFFFF", "#0047BB"]


@respx.mock
def test_the_plan_carries_scadbuddys_own_warnings_back(client: TestClient, model: str) -> None:
    """A spool on the shelf is a legitimate choice; the answer says to load it rather
    than refusing."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    slice_routes()
    queue_route()

    result = run_print(
        client,
        output_id,
        json=run_request(
            filament_plan={"slots": [{"slot_id": 1, "spool_id": 5}, {"slot_id": 2, "spool_id": 9}]}
        ),
    ).json()
    assert any(warning["kind"] == "not-loaded" for warning in result["warnings"])


@respx.mock
def test_a_failed_slice_reports_bambuddys_own_words(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    respx.route(method="POST", path__regex=r"/api/v1/library/files/\d+/slice").mock(
        return_value=httpx.Response(200, json={"job_id": 9, "status": "pending"})
    )
    respx.get(f"{API}/slice-jobs/9").mock(
        return_value=httpx.Response(
            200, json={"id": 9, "status": "failed", "error": "object outside the build plate"}
        )
    )
    queued = queue_route()

    response = run_print(client, output_id, json=body())
    assert response.status_code == 502
    assert "object outside the build plate" in response.json()["detail"]
    assert not queued.called


@pytest.mark.parametrize("plate_id", [0, -1])
def test_a_plate_below_one_is_rejected(client: TestClient, model: str, plate_id: int) -> None:
    """Bambuddy's plates are 1-based; a 0 would slice the wrong plate silently."""
    configure(client)
    response = client.post(
        "/api/v1/print/outputs/0123456789abcdef0123456789abcdef/run",
        json=run_request(plate_id=plate_id),
    )
    assert response.status_code == 422


# --- the printer and the upload: moved here from test_print.py (#86, #126) ----------


@respx.mock
def test_run_with_no_printer_anywhere_says_so_rather_than_guessing(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload = upload_route()

    response = run_print(client, output_id, json=run_request(printer_id=None))

    assert response.status_code == 409
    assert response.headers["content-type"] == "application/problem+json"
    assert "printer" in response.json()["detail"]
    assert not upload.called


@respx.mock
def test_the_run_route_uploads_the_3mf_when_the_output_was_never_sent(
    client: TestClient, model: str
) -> None:
    """Printing straight from the picker, without pressing Send first."""
    configure(client)
    run_routes()
    job_id = client.post(f"/api/v1/models/{model}/render", json={"params": {"width": 12}}).json()[
        "job_id"
    ]
    wait_for_job(client, job_id)
    output_id = client.post(
        f"/api/v1/models/{model}/outputs", json={"job_id": job_id}, headers=press()
    ).json()["id"]
    upload = upload_route()
    slice_routes()
    queue_route()

    result = run_print(client, output_id, json=body()).json()

    assert upload.called
    assert result["library_file_id"] == 41


@respx.mock
def test_the_chosen_nozzle_is_stated_in_the_upload_and_a_change_re_uploads(
    client: TestClient, model: str
) -> None:
    """#126: the 3MF states the nozzle it is printed with — now the dialog's choice —
    and since the plate is the same, it is the nozzle alone that forces the re-upload."""
    output_id = prepared(client, model)
    upload = upload_route()
    respx.delete(f"{API}/library/files/41").mock(return_value=httpx.Response(200, json={}))
    run_routes()
    slice_routes()
    queue_route()

    # The shelf spool has no side, so neither run is refused or pinned and the nozzle
    # really is the only thing that differs (#469).
    run_print(client, output_id, json=on_spool(5))
    assert upload.call_count == 1
    assert _uploaded_nozzle(upload) == ["0.2"]

    run_print(
        client,
        output_id,
        json=on_spool(5, nozzles=[{"size": "0.4"}], tier="standard"),
    )

    assert upload.call_count == 2, "the 0.4 run reused a file stating the 0.2 nozzle"
    assert _uploaded_nozzle(upload) == ["0.4"]


def _uploaded_colours(route: respx.Route) -> list[str]:
    with zipfile.ZipFile(io.BytesIO(_uploaded_3mf(route))) as archive:
        settings = json.loads(archive.read("Metadata/project_settings.config"))
    colours: list[str] = settings["filament_colour"]
    return colours


@respx.mock
def test_the_upload_is_in_the_chosen_spools_colours_and_a_swap_re_uploads(
    client: TestClient, model: str
) -> None:
    """#476: the slicer keeps the file's cover image, so the file has to be in the spools'
    colours, not the model's, or the queue shows a print that will not come out."""
    output_id = prepared(client, model)
    upload = upload_route()
    respx.delete(f"{API}/library/files/41").mock(return_value=httpx.Response(200, json={}))
    run_routes()
    slice_routes()
    queue_route()

    run_print(client, output_id, json=body())
    # The test model has one filament, printed from slot 1's spool: spool 9 is 688197FF
    # (inventory-spools.json), where the model's own colour is #FF0000.
    assert _uploaded_colours(upload) == ["#688197"]

    swapped = run_request(
        filament_plan={"slots": [{"slot_id": 1, "spool_id": 5}, {"slot_id": 2, "spool_id": 9}]}
    )
    run_print(client, output_id, json=swapped)

    assert upload.call_count == 2, "the swapped run reused a file in the other colours"
    assert _uploaded_colours(upload) == ["#0047BB"]


# --- final review 1: a slot only a later plate uses ------------------------------------


def split_plates_routes() -> None:
    """Plate 1 uses only slot 1 and plate 2 only slot 2, answered by the ``plate_id``
    each read asks for rather than by call order."""

    def answer(request: httpx.Request) -> httpx.Response:
        plate = int(request.url.params.get("plate_id", "1"))
        base = recording("filament-requirements.json")
        for filament in base["filaments"]:
            filament["used_in_plate"] = filament["slot_id"] == plate
        return httpx.Response(200, json={**base, "plate_id": plate})

    respx.route(method="GET", path__regex=r"/api/v1/library/files/\d+/filament-requirements").mock(
        side_effect=answer
    )
    respx.get(f"{API}/inventory/spools").mock(
        return_value=httpx.Response(200, json=recording("inventory-spools.json"))
    )
    respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(200, json=recording("inventory-assignments.json"))
    )
    respx.get(f"{API}/printers/1").mock(
        return_value=httpx.Response(200, json=recording("printer.json"))
    )
    respx.get(f"{API}/printers/1/inventory-remain").mock(
        return_value=httpx.Response(200, json=recording("inventory-remain.json"))
    )


def two_plate_output(client: TestClient, model: str, paths: DataPaths) -> str:
    configure(client)
    output_id = make_output(client, model)
    rewrite_model(client, output_id, lambda output_3mf: add_plate(output_3mf, 2))
    return output_id


@respx.mock
def test_the_all_plates_filament_read_offers_every_plates_slots(
    client: TestClient, model: str, paths: DataPaths, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Spec §2 step 1: one row per colour in the model. Plate 1 alone would never show
    slot 2, which only plate 2 uses."""
    slots_from_bambuddy(monkeypatch)
    output_id = two_plate_output(client, model, paths)
    upload_route()
    split_plates_routes()
    hardware_routes()

    one = client.get(f"/api/v1/print/outputs/{output_id}/filaments?printer_id=1").json()
    every = client.get(
        f"/api/v1/print/outputs/{output_id}/filaments?printer_id=1&all_plates=true"
    ).json()

    assert [slot["slot_id"] for slot in one["slots"]] == [1]
    assert [slot["slot_id"] for slot in every["slots"]] == [1, 2]
    assert {choice["slot_id"] for choice in every["suggested"]} == {1, 2}


@respx.mock
def test_the_all_plates_filament_read_offers_every_plates_slots_from_the_outputs_own_3mf(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#2720: an output's slots are read per plate from its own 3MF, with nothing
    uploaded to Bambuddy and none of its per-plate reads asked. The demo model is one
    colour and ``add_plate``'s second plate is empty, so the file says slot 1 for every
    plate; ``split_plates_routes`` would have answered slot 2 for plate 2 had it been asked."""
    output_id = two_plate_output(client, model, paths)
    uploaded = upload_route()
    split_plates_routes()
    hardware_routes()

    one = client.get(f"/api/v1/print/outputs/{output_id}/filaments?printer_id=1").json()
    every = client.get(
        f"/api/v1/print/outputs/{output_id}/filaments?printer_id=1&all_plates=true"
    ).json()

    assert [slot["slot_id"] for slot in one["slots"]] == [1]
    assert [slot["slot_id"] for slot in every["slots"]] == [1]
    assert not uploaded.called
    assert not [c for c in respx.calls if c.request.url.path.endswith("/filament-requirements")]


@respx.mock
def test_the_all_plates_local_read_combines_every_plates_slots(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#2720, the #2780 review: plate 1 uses slot 1 and plate 2 slot 2, so the whole
    file's read from the output's own 3MF must offer both, and each plate its own."""
    configure(client)
    output_id = make_output(client, model)
    body = ColourPart(1, "Body", "#FF0000", trimesh.creation.box(extents=(10, 10, 4)))
    lid = ColourPart(2, "Lid", "#0047BB", trimesh.creation.box(extents=(12, 12, 2)))
    rewrite_model(
        client,
        output_id,
        lambda output_3mf: write_plates_3mf(
            [PlateParts((body,), (1,)), PlateParts((lid,), (2,))],
            ["#FF0000", "#0047BB"],
            output_3mf,
            thumbnails=None,
        ),
    )
    uploaded = upload_route()
    split_plates_routes()
    hardware_routes()

    def slots(query: str) -> list[int]:
        answer = client.get(f"/api/v1/print/outputs/{output_id}/filaments?printer_id=1{query}")
        assert answer.status_code == 200, answer.text
        return [slot["slot_id"] for slot in answer.json()["slots"]]

    assert slots("&plate_id=1") == [1]
    assert slots("&plate_id=2") == [2]
    assert slots("&all_plates=true") == [1, 2]
    assert not uploaded.called


@respx.mock
def test_the_chosen_plates_filament_read_offers_just_those_plates_slots(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#3652: a repeated ``plate_ids`` answers for those plates only, in any order: the
    rows are plates 1 and 3's slots, never slot 2, which only plate 2 uses. Past
    ``MAX_PLATES`` entries the read is refused."""
    configure(client)
    output_id = make_output(client, model)
    colours = ["#FF0000", "#0047BB", "#FFFFFF"]
    box = trimesh.creation.box(extents=(10, 10, 2))
    rewrite_model(
        client,
        output_id,
        lambda output_3mf: write_plates_3mf(
            [
                PlateParts((ColourPart(slot, f"Part {slot}", colours[slot - 1], box),), (slot,))
                for slot in (1, 2, 3)
            ],
            colours,
            output_3mf,
            thumbnails=None,
        ),
    )
    upload_route()
    split_plates_routes()
    hardware_routes()
    url = f"/api/v1/print/outputs/{output_id}/filaments"

    chosen = client.get(url, params=[("printer_id", 1), ("plate_ids", 3), ("plate_ids", 1)])
    too_many = client.get(url, params=[("plate_ids", 1)] * (MAX_PLATES + 1))

    assert chosen.status_code == 200, chosen.text
    assert [slot["slot_id"] for slot in chosen.json()["slots"]] == [1, 3]
    assert too_many.status_code == 422, too_many.text


@respx.mock
def test_the_all_plates_filament_read_reads_the_spools_once(
    client: TestClient, model: str, paths: DataPaths, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Two plates, one spool inventory: the spools are the same for every plate, so an
    all-plates read asks for them once (#480): Bambuddy's assignments, which place the SB
    spools (#6262 Task 7)."""
    slots_from_bambuddy(monkeypatch)
    output_id = two_plate_output(client, model, paths)
    upload_route()
    split_plates_routes()
    hardware_routes()
    placed = "/inventory/assignments"
    before = sum(1 for call in respx.calls if call.request.url.path.endswith(placed))
    response = client.get(
        f"/api/v1/print/outputs/{output_id}/filaments?printer_id=1&all_plates=true"
    )
    assert response.status_code == 200, response.text
    assert [slot["slot_id"] for slot in response.json()["slots"]] == [1, 2]
    reads = sum(1 for call in respx.calls if call.request.url.path.endswith(placed))
    assert reads - before == 1


@respx.mock
@pytest.mark.usefixtures("slots_from_bambuddy")
def test_all_plates_with_no_spool_for_a_later_plates_slot_is_a_422_naming_it(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    output_id = two_plate_output(client, model, paths)
    upload_route()
    printers_route()
    h2c_presets()
    spool_preset_routes()
    hardware_routes()
    split_plates_routes()
    sliced = slice_routes()

    response = run_print(
        client,
        output_id,
        json=run_request(
            all_plates=True,
            filament_plan={"slots": [{"slot_id": 1, "spool_id": 9}]},
        ),
    )

    assert response.status_code == 422, response.text
    assert response.json()["detail"] == "Plate 2: Slot 2 has no spool chosen."
    assert not sliced.called


@respx.mock
def test_all_plates_with_every_slot_chosen_slices_each_plate(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    output_id = two_plate_output(client, model, paths)
    upload_route()
    printers_route()
    h2c_presets()
    spool_preset_routes()
    hardware_routes()
    split_plates_routes()
    sliced = slice_routes()
    queue_route()

    response = run_print(client, output_id, json=run_request(all_plates=True))

    assert response.status_code == 200, response.text
    bodies = [json.loads(call.request.content) for call in sliced.calls]
    assert [slice_body["plate"] for slice_body in bodies] == [1, 2]


@respx.mock
@pytest.mark.usefixtures("slots_from_bambuddy")
def test_an_all_plates_run_reads_the_assignments_and_printer_once(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """The run's filament read shares what every plate has in common, as the dialog's
    does: only each plate's slots are read per plate (#480)."""
    output_id = two_plate_output(client, model, paths)
    upload_route()
    printers_route()
    h2c_presets()
    spool_preset_routes()
    hardware_routes()
    split_plates_routes()
    slice_routes()
    queue_route()

    def reads(suffix: str) -> int:
        return sum(1 for call in respx.calls if call.request.url.path.endswith(suffix))

    response = run_print(client, output_id, json=run_request(all_plates=True))

    assert response.status_code == 200, response.text
    assert reads("/inventory/assignments") == 1
    assert reads("/printers/1/inventory-remain") == 1
    # Each plate's slots once, then each sliced file once more, for the slice check
    # (#4013) and its rack groups (``choose_rack``, #836) both: that read is of the
    # slice, which only exists per plate.
    assert reads("/filament-requirements") == 4


# --- final review 2: the run refuses a printer it cannot resolve presets for ----------


@respx.mock
def test_a_printer_bambuddy_does_not_know_is_a_422_before_anything_is_uploaded(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload = upload_route()
    run_routes()
    sliced = slice_routes()

    response = run_print(client, output_id, json=run_request(printer_id=7))

    assert response.status_code == 422, response.text
    assert "printer 7" in response.json()["detail"]
    assert not upload.called
    assert not sliced.called


@respx.mock
def test_a_deactivated_printer_is_a_422_before_anything_is_uploaded(
    client: TestClient, model: str
) -> None:
    """#479: Bambuddy still lists a deactivated printer, and the dialog never offers
    one, so a run naming it is refused before the upload rather than failing after."""
    output_id = prepared(client, model)
    upload = upload_route()
    run_routes()
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(
            200, json=[{"id": 1, "name": "Workshop", "model": "H2C", "is_active": False}]
        )
    )
    sliced = slice_routes()

    response = client.post(f"/api/v1/print/outputs/{output_id}/run", json=body())

    assert response.status_code == 422, response.text
    assert response.json()["detail"] == (
        "Workshop is deactivated in Bambuddy. Activate it there, or pick another printer."
    )
    assert not upload.called
    assert not sliced.called


@respx.mock
def test_a_printer_of_another_model_is_a_422_before_anything_is_sliced(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(
            200, json=[{"id": 1, "name": "Workshop", "model": "X1C", "is_active": True}]
        )
    )
    sliced = slice_routes()

    response = run_print(client, output_id, json=body())

    assert response.status_code == 422, response.text
    assert response.json()["detail"] == (
        "ScadBuddy can only choose slicer presets for a Bambu Lab H2C or H3C so far, "
        "and Workshop's model is X1C."
    )
    assert not sliced.called


def h3c_routes() -> None:
    """Bambuddy printer 1 as an H3C, with the recorded H2C presets as the H3C's."""
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(
            200, json=[{"id": 1, "name": "Workshop", "model": "H3C", "is_active": True}]
        )
    )
    presets = json.dumps(recording("slicer-presets-h2c.json")).replace("H2C", "H3C")
    respx.get(f"{API}/slicer/presets").mock(
        return_value=httpx.Response(200, json=json.loads(presets))
    )


@respx.mock
def test_the_check_reads_an_h3cs_spool_presets_once(client: TestClient, model: str) -> None:
    """The read started before the plan's options are built (#4196) is for the named
    printer's model, so the slot refusals take it and Bambuddy is not asked again."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    h3c_routes()
    drop_app_sb_presets(client, [5, 9])  # the plan reads their Bambuddy spools' presets
    asked = respx.route(
        method="GET", path__regex=r"/api/v1/inventory/spools/\d+/filament-presets"
    ).mock(return_value=httpx.Response(200, json=[]))
    printer = linked_printer(client, 1, model="H3C")

    check = client.post(
        f"/api/v1/print/outputs/{output_id}/check", json=run_request(printer=printer)
    )

    assert check.status_code == 200, check.text
    assert asked.call_count == 2  # spools 5 and 9, once each


@respx.mock
def test_an_h3c_starts_no_print_through_bambuddy(client: TestClient, model: str) -> None:
    """Over the LAN one starts (`test_hot_path_native.py`). Through Bambuddy the check holds
    Print apart from ``errors``, and the run is refused before anything is uploaded."""
    output_id = prepared(client, model)
    upload = upload_route()
    run_routes()
    h3c_routes()
    sliced = slice_routes()
    refusal = (
        "ScadBuddy can't start a print on Workshop through Bambuddy. Link the printer over the "
        "LAN in Settings, Printers, and print it that way. Slicing for it works."
    )

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())
    assert check.status_code == 200, check.text
    assert check.json()["start_refusal"] == refusal

    response = run_print(client, output_id, json=body())

    assert response.status_code == 422, response.text
    assert response.json()["detail"] == refusal
    assert not upload.called
    assert not sliced.called


# --- #768: the run does not check the mounted nozzles ------------------------------------
#
# Measured by the maintainer's test print, 2026-09-29: a two-colour print sliced for
# 0.2 mm printed through the one 0.2 mm nozzle while the other extruder had a different
# size fitted. #538's refusals (#469) are gone.
#
# printer-status-rack.json is printer 1 with the Filament Track Switch: the right 0.2
# HS00, the left 0.4 HH01, AMS 0/1 resting on inlet B (right) and AMS 2 and the HT on
# inlet A (left). Spools 9 and 14 are in AMS 0 (right), spool 10 in AMS 2 (left), and
# spool 5 is on the shelf (inventory-assignments.json).


def _uploaded_settings(route: respx.Route) -> dict[str, Any]:
    with zipfile.ZipFile(io.BytesIO(_uploaded_3mf(route))) as archive:
        settings: dict[str, Any] = json.loads(archive.read("Metadata/project_settings.config"))
    return settings


def _status(**changes: Any) -> None:
    body = recording("printer-status-rack.json")
    body.update(changes)
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(200, json=body))


def two_colour_output(
    client: TestClient, model: str, paths: DataPaths, *plates: tuple[int, ...]
) -> str:
    """The test model rewritten in two colours, one plate per entry of ``plates`` naming
    the filaments its parts print with (by default one plate using both)."""
    output_id = prepared(client, model)
    colours = ["#FF0000", "#0000FF"]
    # The row is the record a read answers from (#7255, #7257).
    store = getattr(client.app.state, STATE_ATTR).outputs  # type: ignore[attr-defined]
    meta = store.get(output_id).model_copy(update={"colors": colours})
    store.rows.update_meta(output_id, meta)
    box = trimesh.creation.box(extents=(10, 10, 5))
    rewrite_model(
        client,
        output_id,
        lambda path: write_plates_3mf(
            [
                PlateParts(
                    tuple(ColourPart(n, f"Color {n}", colours[n - 1], box) for n in extruders),
                    extruders,
                )
                for extruders in plates or [(1, 2)]
            ],
            colours,
            path,
            thumbnails=None,
            model_name=model,
        ),
    )
    return output_id


#: Both slots on spools in AMS 0, which feeds (or rests on) the right, the 0.2.
BOTH_ON_RIGHT = {"slots": [{"slot_id": 1, "spool_id": 9}, {"slot_id": 2, "spool_id": 14}]}
#: Slot 2 on spool 10, in AMS 2, which feeds (or rests on) the left, the 0.4.
ONE_ON_LEFT = {"slots": [{"slot_id": 1, "spool_id": 9}, {"slot_id": 2, "spool_id": 10}]}
#: Printer 1 as if it had no switch: each AMS wired to one side.
WIRED = {
    "ams_extruder_map": {"0": 0, "1": 0, "2": 1, "128": 1},
    "ams_switch_inlet": {},
    "fila_switch": {"installed": False},
}
#: Printer 1 as a single-nozzle printer (X1C, P1S, A1): no left nozzle, no switch, and
#: every AMS wired to the one (right) extruder.
NO_LEFT = {
    "nozzles": [{"nozzle_type": "HS00", "nozzle_diameter": "0.4"}],
    "ams_extruder_map": {"0": 0, "1": 0, "2": 0, "128": 0},
    "ams_switch_inlet": {},
    "fila_switch": {"installed": False},
}
#: Printer 1 with a 0.4 on each side, the left High Flow (queue item 149's printer).
BOTH_04_LEFT_HF = {
    "nozzles": [
        {"nozzle_type": "HS01", "nozzle_diameter": "0.4"},
        {"nozzle_type": "HH01", "nozzle_diameter": "0.4"},
    ]
}
#: The kinds the removed nozzle checks warned with; none may come back.
NOZZLE_KINDS = {"side-unknown", "hf-unsupported", "hf-mounted"}


def _two_colour_run(
    client: TestClient,
    model: str,
    paths: DataPaths,
    plan: dict[str, Any],
    **choices: Any,
) -> tuple[httpx.Response, respx.Route]:
    output_id = two_colour_output(client, model, paths)
    upload = upload_route()
    run_routes()
    slice_routes()
    queue_route()
    return run_print(client, output_id, json={**body(**choices), "filament_plan": plan}), upload


def _kinds(response: httpx.Response) -> set[str]:
    return {warning["kind"] for warning in response.json()["warnings"]}


@respx.mock
def test_one_matching_nozzle_prints_two_colours_whose_spools_are_on_its_side(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """The maintainer's test print: two colours at 0.2, only the right nozzle 0.2, both
    spools on the right. It prints, with no nozzle warning."""
    _status(**WIRED)
    response, upload = _two_colour_run(client, model, paths, BOTH_ON_RIGHT)

    assert response.status_code == 200, response.text
    assert upload.called
    # Every filament on the one nozzle of the size (#768), stated in Manual mode (#2166):
    # the slicer numbers its extruders left (1) then right (2).
    settings = _uploaded_settings(upload)
    assert settings["filament_map"] == ["2", "2"]
    assert settings["filament_map_mode"] == "Manual"
    assert not NOZZLE_KINDS & _kinds(response)


@respx.mock
def test_the_file_offers_the_slicer_only_the_side_with_the_nozzle(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#834, queue item 159: the right 0.2 and the left 0.4 High Flow (the recorded
    status). Without this the slicer put a filament on the left as if it were a 0.2,
    and the printer paused."""
    response, upload = _two_colour_run(client, model, paths, ONE_ON_LEFT)

    assert response.status_code == 200, response.text
    settings = _uploaded_settings(upload)
    # The slicer's order: its first extruder is the left, its second the right.
    assert settings["extruder_nozzle_stats"] == ["Standard#0", "Standard#1"]
    assert settings["extruder_nozzle_stats_new"] == ["Standard#0", "Standard#1"]


@respx.mock
def test_an_unreadable_status_leaves_the_slicer_to_choose(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    output_id = two_colour_output(client, model, paths)
    upload = upload_route()
    run_routes()
    # After run_routes, whose recorded status it replaces.
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(503))
    slice_routes()
    queue_route()

    response = run_print(client, output_id, json={**body(), "filament_plan": BOTH_ON_RIGHT})

    assert response.status_code == 200, response.text
    assert "extruder_nozzle_stats" not in _uploaded_settings(upload)


@respx.mock
def test_without_the_switch_a_spool_on_the_other_nozzle_is_not_refused(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """Refused before #768 ("Slot 2's spool (AMS 2, left) is on the 0.4 mm nozzle"). The
    run no longer judges a spool by the nozzle mounted on its side."""
    _status(**WIRED)
    response, upload = _two_colour_run(client, model, paths, ONE_ON_LEFT)

    assert response.status_code == 200, response.text
    assert upload.called
    assert not NOZZLE_KINDS & _kinds(response)


@respx.mock
def test_with_the_switch_a_spool_on_the_other_nozzle_is_not_refused(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """Queue item 108's plan, which #538 refused as a multi-colour print on differing
    nozzles; with the switch any AMS reaches either nozzle."""
    response, upload = _two_colour_run(client, model, paths, ONE_ON_LEFT)

    assert response.status_code == 200, response.text
    assert upload.called
    assert not NOZZLE_KINDS & _kinds(response)


@respx.mock
def test_a_size_neither_mounted_nozzle_has_is_not_refused(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """Refused before #768 ("Neither nozzle is 0.6 mm"). The printer swaps what it needs
    from its rack; the rack-wide ``not-installed`` warning still says when it has none."""
    _status()
    response, _ = _two_colour_run(
        client, model, paths, BOTH_ON_RIGHT, nozzles=[{"size": "0.6"}], tier="standard"
    )

    assert response.status_code == 200, response.text
    assert not NOZZLE_KINDS & _kinds(response)


@respx.mock
def test_a_single_nozzle_printers_other_size_is_not_refused(client: TestClient, model: str) -> None:
    """Refused before #768 ("The nozzle is 0.4 mm, not 0.2 mm")."""
    output_id = prepared(client, model)
    upload = upload_route()
    run_routes()
    _status(**NO_LEFT)
    slice_routes()
    queue_route()

    response = run_print(client, output_id, json=on_spool(9))

    assert response.status_code == 200, response.text
    assert upload.called


def _run_on(
    client: TestClient, model: str, paths: DataPaths, status: dict[str, Any], **choices: Any
) -> tuple[httpx.Response, respx.Route]:
    """:func:`_two_colour_run` on printer 1 reporting ``status``, set after the routes
    that record its own."""
    output_id = two_colour_output(client, model, paths)
    upload = upload_route()
    run_routes()
    _status(**status)
    slice_routes()
    queue_route()
    response = run_print(
        client, output_id, json={**body(tier="standard", **choices), "filament_plan": BOTH_ON_RIGHT}
    )
    return response, upload


@respx.mock
def test_a_mounted_high_flow_nozzle_the_slice_is_not_offered_is_not_warned_about(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#484: queue item 149 paused on a High Flow left sliced as Standard (#723, #797).
    The file now states the flow, and with Standard chosen it offers the slicer only the
    standard right (#834), so the left is never printed with and nothing is warned of."""
    response, upload = _run_on(client, model, paths, BOTH_04_LEFT_HF, nozzles=[{"size": "0.4"}])

    assert response.status_code == 200, response.text
    assert not NOZZLE_KINDS & _kinds(response)
    settings = _uploaded_settings(upload)
    assert settings["nozzle_volume_type"] == ["Standard", "Standard"]
    assert settings["extruder_nozzle_stats"] == ["Standard#0", "Standard#1"]


@respx.mock
def test_high_flow_chosen_for_a_high_flow_left_is_sliced_as_high_flow(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#484 on queue item 149's printer, High Flow chosen: one flow for both sides
    (#4272). The left's HH01 0.4 is High Flow and the right can swap on a High Flow 0.4
    from the rack, so both sides are offered and the file says both are High Flow. Both
    spools rest on the right (inlet B), so the plan prints them there, and the right's
    mounted Standard HS01 is warned of (#723): fit a High Flow nozzle before it starts."""
    response, upload = _run_on(
        client, model, paths, BOTH_04_LEFT_HF, nozzles=[{"size": "0.4", "flow": "high_flow"}]
    )

    assert response.status_code == 200, response.text
    assert _high_flow(response.json()["warnings"]) == [
        high_flow_warning(RIGHT, "high_flow").message
    ]
    assert NOZZLE_KINDS & _kinds(response) == {"hf-mounted"}
    settings = _uploaded_settings(upload)
    assert settings["nozzle_volume_type"] == ["High Flow", "High Flow"]
    assert settings["extruder_nozzle_stats"] == ["High Flow#0", "High Flow#1"]
    with zipfile.ZipFile(io.BytesIO(_uploaded_3mf(upload))) as archive:
        assert "Metadata/slice_info.config" not in archive.namelist()


def _sides_run(
    client: TestClient,
    model: str,
    paths: DataPaths,
    *plates: tuple[int, ...],
    plate_id: int = 1,
    **choices: Any,
) -> tuple[httpx.Response, respx.Route, respx.Route]:
    """A two-colour run on an H2C with a Standard 0.4 on each side, so both are offered
    and the plan puts one colour on each; the upload and the slice it posted. ``plates``
    as for :func:`two_colour_output`, printing ``plate_id``."""
    output_id = two_colour_output(client, model, paths, *plates)
    upload = upload_route()
    run_routes()
    _status(**_mounted(("HS01", "0.4"), ("HS01", "0.4")))
    sliced = slice_routes()
    queue_route()
    response = run_print(
        client,
        output_id,
        json={
            **body(tier="standard", nozzles=[{"size": "0.4"}], **choices),
            "filament_plan": BOTH_ON_RIGHT,
            "plate_id": plate_id,
        },
    )
    return response, upload, sliced


def _plate_metadata(route: respx.Route) -> list[dict[str, str]]:
    """Each ``<plate>``'s metadata in the uploaded 3MF, as key → value."""
    with zipfile.ZipFile(io.BytesIO(_uploaded_3mf(route))) as archive:
        root = ET.fromstring(archive.read("Metadata/model_settings.config"))
    return [
        {entry.get("key", ""): entry.get("value", "") for entry in plate.findall("metadata")}
        for plate in root.findall("plate")
    ]


@respx.mock
def test_sides_chosen_by_hand_are_pinned_on_every_plate_and_sliced_whole(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#3955: a side chosen by hand was regrouped by the slicer (preview-slice 140 put
    black on the right, chosen left). The deployed slicer keeps a map only when the
    plate states it in "Nozzle Manual" mode with the project's nozzle map, and reads that
    only in a slice of the whole file: a slice naming a plate segfaults."""
    response, upload, sliced = _sides_run(client, model, paths, sides={"1": "R", "2": "L"})

    assert response.status_code == 200, response.text
    settings = _uploaded_settings(upload)
    # The slicer numbers its extruders left (1) then right (2).
    assert settings["filament_map"] == ["2", "1"]
    assert settings["filament_nozzle_map"] == ["1", "0"]
    [plate] = _plate_metadata(upload)
    assert plate["filament_map_mode"] == "Nozzle Manual"
    assert plate["filament_maps"] == "2 1"
    assert plate["filament_volume_maps"] == "0 0"
    assert [json.loads(call.request.content)["plate"] for call in sliced.calls] == [0]


@respx.mock
def test_sides_chosen_by_hand_in_a_file_of_more_plates_slice_only_the_plate_printed(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#3955 review: a whole-file slice (``plate: 0``) slices every plate, so in a file
    of two it would be reported and queued as plate 2's. Its map is left unpinned, as a
    plate named in the slice cannot read a pinned one, and plate 2 is sliced alone."""
    response, upload, sliced = _sides_run(
        client, model, paths, (1, 2), (1, 2), plate_id=2, sides={"1": "R", "2": "L"}
    )

    assert response.status_code == 200, response.text
    assert "filament_nozzle_map" not in _uploaded_settings(upload)
    assert all("filament_map_mode" not in plate for plate in _plate_metadata(upload))
    assert [json.loads(call.request.content)["plate"] for call in sliced.calls] == [2]


@respx.mock
def test_with_the_switch_a_plan_on_both_inlets_is_pinned_and_sliced_whole(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#4381 review of #4272: nothing chosen by hand, one spool on each Track Switch
    inlet (AMS 0 on B, the right; AMS 2 on A, the left). The plan puts each on its
    inlet's side, and the map is pinned so the slicer cannot regroup them: left to
    group, it could feed one inlet to both extruders, which stalled print #355."""
    output_id = two_colour_output(client, model, paths)
    upload = upload_route()
    run_routes()
    _status(**_mounted(("HS01", "0.4"), ("HS01", "0.4")))
    sliced = slice_routes()
    queue_route()
    response = run_print(
        client,
        output_id,
        json={
            **body(tier="standard", nozzles=[{"size": "0.4"}]),
            "filament_plan": ONE_ON_LEFT,
            "plate_id": 1,
        },
    )

    assert response.status_code == 200, response.text
    settings = _uploaded_settings(upload)
    assert settings["filament_map"] == ["2", "1"]
    assert settings["filament_nozzle_map"] == ["1", "0"]
    [plate] = _plate_metadata(upload)
    assert plate["filament_map_mode"] == "Nozzle Manual"
    assert [json.loads(call.request.content)["plate"] for call in sliced.calls] == [0]


@respx.mock
def test_a_plan_nobody_touched_is_left_to_the_slicers_grouping(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#3955: with every side on Automatic the slicer still groups the filaments itself
    (Auto For Flush), as the owner's inkjet-easy default, and the plate is named. Both
    spools rest on inlet B, so the plan uses one side and the stats offer only it: there
    is nothing to pin (#4272)."""
    response, upload, sliced = _sides_run(client, model, paths)

    assert response.status_code == 200, response.text
    assert "filament_nozzle_map" not in _uploaded_settings(upload)
    assert all("filament_map_mode" not in plate for plate in _plate_metadata(upload))
    assert [json.loads(call.request.content)["plate"] for call in sliced.calls] == [1]


def _mounted(right: tuple[str, str], left: tuple[str, str]) -> dict[str, Any]:
    """Status changes that mount ``right`` and ``left`` (a nozzle type and size each), the
    rack saying the same of its two mounted hotends (ids 0 and 1). Its spares stay the
    recorded 0.4s."""
    nozzles = [{"nozzle_type": kind, "nozzle_diameter": size} for kind, size in (right, left)]
    rack: list[dict[str, Any]] = recording("printer-status-rack.json")["nozzle_rack"]
    for entry in rack:
        if entry["id"] in (RIGHT, LEFT):
            entry.update(nozzles[entry["id"]])
    return {"nozzles": nozzles, "nozzle_rack": rack}


#: The review of #1582: (a) Standard chosen, and the one side with a 0.2 has it High
#: Flow, so that side is offered (#834); (b) Standard chosen for both sides (one flow,
#: #4272) with a High Flow 0.2 mounted on each, so neither side has its flow and the
#: slicer may use either. Each: the status, the nozzles chosen, the sides
#: warned of with the flow sliced there, and the file's nozzle stats and flows.
FLOW_MISMATCHES = [
    pytest.param(
        _mounted(("HS01", "0.6"), ("HH01", "0.2")),
        [{"size": "0.2"}],
        [(LEFT, "standard")],
        ["Standard#1", "Standard#0"],
        ["Standard", "Standard"],
        id="the-one-side-of-the-size",
    ),
    pytest.param(
        _mounted(("HH01", "0.2"), ("HH01", "0.2")),
        [{"size": "0.2"}],
        [(RIGHT, "standard"), (LEFT, "standard")],
        None,
        ["Standard", "Standard"],
        id="neither-side-of-its-flow",
    ),
]


def _high_flow(warnings: list[dict[str, Any]]) -> list[str]:
    return [warning["message"] for warning in warnings if warning["kind"] == "hf-mounted"]


@respx.mock
@pytest.mark.parametrize(("status", "nozzles", "warned", "stats", "flows"), FLOW_MISMATCHES)
def test_the_run_warns_of_a_side_it_may_print_on_whose_nozzle_is_the_other_flow(
    client: TestClient,
    model: str,
    paths: DataPaths,
    status: dict[str, Any],
    nozzles: list[dict[str, str]],
    warned: list[tuple[int, FlowType]],
    stats: list[str] | None,
    flows: list[str],
) -> None:
    """#723, #797 after #484: the file states each side's flow as chosen, and a side the
    slicer may still use has the size mounted in the other flow, so the printer would
    pause there at the first layer. A warning, and the file is the one sent anyway."""
    response, upload = _run_on(client, model, paths, status, nozzles=nozzles)

    assert response.status_code == 200, response.text
    assert _high_flow(response.json()["warnings"]) == [
        high_flow_warning(side, flow).message for side, flow in warned
    ]
    settings = _uploaded_settings(upload)
    assert settings.get("extruder_nozzle_stats") == stats
    assert settings["nozzle_volume_type"] == flows


@respx.mock
def test_a_mounted_high_flow_nozzle_of_another_size_says_nothing(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """The recorded left is a 0.4 High Flow; a 0.2 print raises no type warning."""
    _status()
    response, _ = _two_colour_run(client, model, paths, BOTH_ON_RIGHT)

    assert response.status_code == 200, response.text
    assert not NOZZLE_KINDS & _kinds(response)


@respx.mock
def test_the_run_reads_the_printer_status_once(client: TestClient, model: str) -> None:
    """Review #8: the hardware warnings come from one snapshot."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    status = respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=recording("printer-status-rack.json"))
    )
    slice_routes()
    queue_route()

    response = run_print(client, output_id, json=on_spool(9))

    assert response.status_code == 200, response.text
    assert status.call_count == 1


@respx.mock
def test_the_spool_assignments_are_read_only_for_the_plates_filaments(
    client: TestClient, model: str
) -> None:
    """Nothing reads a spool's side before the upload any more (#768)."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    assignments = respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(200, json=recording("inventory-assignments.json"))
    )
    slice_routes()
    queue_route()

    response = run_print(client, output_id, json=on_spool(10))

    assert response.status_code == 200, response.text
    assert assignments.call_count == 1


@respx.mock
@pytest.mark.parametrize(
    "status", [WIRED, NO_LEFT, BOTH_04_LEFT_HF], ids=["wired", "single", "high-flow"]
)
def test_the_check_refuses_and_warns_about_no_mounted_nozzle(
    client: TestClient, model: str, paths: DataPaths, status: dict[str, Any]
) -> None:
    """#755's check repeated the nozzle verdict; with no verdict it says nothing, and
    uploads nothing."""
    output_id = two_colour_output(client, model, paths)
    upload = upload_route()
    run_routes()
    _status(**status)

    check = client.post(
        f"/api/v1/print/outputs/{output_id}/check",
        json={**body(), "filament_plan": ONE_ON_LEFT},
    )

    assert check.status_code == 200, check.text
    assert (check.json()["errors"], check.json()["warnings"]) == ([], [])
    assert not upload.called


@respx.mock
def test_a_check_of_a_plan_with_no_slots_makes_no_read_of_its_own_for_spool_warnings(
    client: TestClient, model: str, paths: DataPaths, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2733 review: the spool warnings need the inventory only for a plan with slots, so
    the check reads it for them only then. (An output's slot refusals read the spools
    themselves since #2720; that read is theirs, not this one.)"""
    output_id = two_colour_output(client, model, paths)
    upload_route()
    run_routes()
    _status(**WIRED)
    reads: list[object] = []
    real = filaments.read_inventory

    async def counted(bambuddy: object, sb: object) -> object:
        reads.append(bambuddy)
        return await real(bambuddy, sb)  # type: ignore[arg-type]

    monkeypatch.setattr(print_run, "read_inventory", counted)

    empty = client.post(
        f"/api/v1/print/outputs/{output_id}/check",
        json={**body(), "filament_plan": {"slots": []}},
    )
    assert empty.status_code == 200, empty.text
    assert reads == []

    planned = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())
    assert planned.status_code == 200, planned.text
    assert len(reads) == 1


@respx.mock
def test_a_check_of_a_plan_with_slots_fails_when_the_inventory_cannot_be_read(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#2733 review: deliberately, a plan with slots needs the inventory for its spool
    warnings, so a failed assignments read fails the check, as it would fail the run,
    rather than passing it with the warnings silently missing."""
    output_id = two_colour_output(client, model, paths)
    upload_route()
    run_routes()
    _status(**WIRED)
    respx.get(f"{API}/inventory/assignments").mock(return_value=httpx.Response(500))

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())

    assert check.status_code == 502, check.text
    assert check.headers["content-type"].startswith("application/problem+json")


def _check(client: TestClient, output_id: str, **choices: Any) -> httpx.Response:
    response: httpx.Response = client.post(
        f"/api/v1/print/outputs/{output_id}/check",
        json={**body(tier="standard", **choices), "filament_plan": ONE_ON_LEFT},
    )
    return response


@respx.mock
@pytest.mark.parametrize("flow", ["standard", "high_flow"])
@pytest.mark.parametrize(
    "status",
    [BOTH_04_LEFT_HF, {"nozzles": [BOTH_04_LEFT_HF["nozzles"][0]] * 2}],
    ids=["left-high-flow", "both-standard"],
)
def test_the_check_says_nothing_of_the_mounted_nozzles_flow(
    client: TestClient, model: str, paths: DataPaths, status: dict[str, Any], flow: str
) -> None:
    """#484: the slice states the flow chosen and is offered a side with it (#834), or the
    rack picks the right a hotend of it (#1238), so neither the mounted High Flow nozzle
    (#723, #797) nor a High Flow choice (#862) is warned about before Print."""
    output_id = two_colour_output(client, model, paths)
    upload = upload_route()
    run_routes()
    _status(**status)

    check = _check(client, output_id, nozzles=[{"size": "0.4", "flow": flow}])

    assert check.status_code == 200, check.text
    assert (check.json()["errors"], check.json()["warnings"]) == ([], [])
    assert not upload.called


@respx.mock
@pytest.mark.parametrize(("status", "nozzles", "warned", "stats", "flows"), FLOW_MISMATCHES)
def test_the_check_warns_of_a_side_the_slice_may_use_whose_nozzle_is_the_other_flow(
    client: TestClient,
    model: str,
    paths: DataPaths,
    status: dict[str, Any],
    nozzles: list[dict[str, str]],
    warned: list[tuple[int, FlowType]],
    stats: list[str] | None,
    flows: list[str],
) -> None:
    """The run's warning above, said before Print, and nothing refused (#797)."""
    output_id = two_colour_output(client, model, paths)
    upload = upload_route()
    run_routes()
    _status(**status)

    check = _check(client, output_id, nozzles=nozzles)

    assert check.status_code == 200, check.text
    assert check.json()["errors"] == []
    assert _high_flow(check.json()["warnings"]) == [
        high_flow_warning(side, flow).message for side, flow in warned
    ]
    assert not upload.called


@respx.mock
def test_the_check_gives_no_high_flow_warning_when_the_status_is_unreadable(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """No side is assumed: an unreadable status is no nozzle known, so no warning."""
    output_id = two_colour_output(client, model, paths)
    run_routes()
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(503))

    check = _check(client, output_id, nozzles=[{"size": "0.4"}])

    assert check.status_code == 200, check.text
    assert check.json()["warnings"] == []


@respx.mock
def test_the_check_says_what_the_mesh_repair_changes_only_when_asked(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#10166: the report of `render/repair.py` for the file, with "Repair the mesh" on."""
    output_id = two_colour_output(client, model, paths)
    run_routes()
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(503))
    asked = {**body(tier="standard", nozzles=[{"size": "0.4"}]), "filament_plan": ONE_ON_LEFT}

    plain = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked)
    off = client.post(
        f"/api/v1/print/outputs/{output_id}/check", json={**asked, "repair_mesh": False}
    )
    on = client.post(
        f"/api/v1/print/outputs/{output_id}/check", json={**asked, "repair_mesh": True}
    )

    assert (plain.status_code, off.status_code, on.status_code) == (200, 200, 200), on.text
    assert plain.json()["mesh_repair"] is None
    assert off.json()["mesh_repair"] is None
    report = on.json()["mesh_repair"]
    assert (report["changed"], report["skipped"]) == (False, None)
    assert [len(each["parts"]) for each in report["objects"]] == [2]
    assert all(part["skipped"] is None for part in report["objects"][0]["parts"])
    assert on.json()["mesh_repair_pending"] is False


@respx.mock
def test_a_check_does_not_wait_for_a_long_mesh_repair(
    client: TestClient, model: str, paths: DataPaths, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10166: a large file's repair outlasts the check. The check then says the repair
    is pending and judges no prime tower (the tower is judged on the repaired file).
    The repair runs on, once, and a later check reads it and lays the tower check out
    with it."""
    repair.forget_repairs()
    output_id = two_colour_output(client, model, paths)
    run_routes()
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(503))
    asked = {
        **body(tier="standard", nozzles=[{"size": "0.4"}]),
        "filament_plan": ONE_ON_LEFT,
        "repair_mesh": True,
    }
    release = threading.Event()
    runs: list[int] = []

    sources: list[bytes] = []

    def slow(payload: bytes) -> tuple[bytes, repair.RepairReport]:
        runs.append(len(payload))
        sources.append(payload)
        assert release.wait(timeout=60)
        return repair.repaired_3mf(payload)

    towers: list[bytes] = []
    real_tower = tower_check.tower_checked

    async def tower(payload: bytes, *args: Any, **named: Any) -> Any:
        towers.append(payload)
        return await real_tower(payload, *args, **named)

    monkeypatch.setattr(print_run, "repaired_3mf", slow)
    monkeypatch.setattr(print_run, "tower_checked", tower)
    monkeypatch.setattr(print_run, "CHECK_REPAIR_WAIT_S", 0.05)

    first = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked)
    second = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked)

    for early in (first, second):
        assert early.status_code == 200, early.text
        assert early.json()["mesh_repair_pending"] is True
        assert (early.json()["mesh_repair"], early.json()["prime_tower"]) == (None, None)
    assert towers == []

    monkeypatch.setattr(print_run, "CHECK_REPAIR_WAIT_S", 60.0)
    release.set()
    ready = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked)

    assert ready.status_code == 200, ready.text
    assert ready.json()["mesh_repair_pending"] is False
    assert ready.json()["mesh_repair"]["skipped"] is None
    assert len(runs) == 1
    # The tower check is handed the repaired file, and runs no repair of its own.
    [laid_out] = towers
    source_bytes = sources[0]
    assert repair.kept_repair(repair.repair_key(source_bytes)) == (
        laid_out,
        repair.RepairReport.model_validate(ready.json()["mesh_repair"]),
    )

    # A kept repair dropped for newer ones (the table is bounded) is not run inside a
    # check either: the check starts it again and answers pending.
    repair.forget_repairs()
    release.clear()
    monkeypatch.setattr(print_run, "CHECK_REPAIR_WAIT_S", 0.05)
    dropped = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked)
    assert dropped.json()["mesh_repair_pending"] is True
    assert dropped.json()["prime_tower"] is None
    assert (len(runs), len(towers)) == (2, 1)
    monkeypatch.setattr(print_run, "CHECK_REPAIR_WAIT_S", 60.0)
    release.set()
    again = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked)
    assert again.json()["mesh_repair_pending"] is False
    assert (len(runs), len(towers)) == (2, 2)

    # A repaired file too large to keep keeps its report: the check after the one that
    # ran the repair answers it and starts no repair, and both judge the tower on the
    # file as found.
    repair.forget_repairs()
    monkeypatch.setattr(repair, "REPAIRED_LARGEST", 1)
    ran = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked)
    later = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked)
    assert len(runs) == 3
    assert repair.kept_repair(repair.repair_key(source_bytes)) is None
    for answer in (ran, later):
        assert answer.json()["mesh_repair_pending"] is False
        assert answer.json()["mesh_repair"] == ran.json()["mesh_repair"]
        assert answer.json()["prime_tower"] == ran.json()["prime_tower"]
    assert towers[-2:] == [source_bytes, source_bytes]
    repair.forget_repairs()


@respx.mock
def test_a_pending_repair_says_when_its_run_started(
    client: TestClient, model: str, paths: DataPaths, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10194: a check that answers `mesh_repair_pending` carries the start of the
    repair's run and how long it has run. A later check of the same run answers the
    same start, so the dialog's time does not go back to zero."""
    repair.forget_repairs()
    output_id = two_colour_output(client, model, paths)
    run_routes()
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(503))
    asked = {
        **body(tier="standard", nozzles=[{"size": "0.4"}]),
        "filament_plan": ONE_ON_LEFT,
        "repair_mesh": True,
    }
    release = threading.Event()

    def slow(payload: bytes) -> tuple[bytes, repair.RepairReport]:
        assert release.wait(timeout=60)
        return repair.repaired_3mf(payload)

    monkeypatch.setattr(print_run, "repaired_3mf", slow)
    monkeypatch.setattr(print_run, "CHECK_REPAIR_WAIT_S", 0.05)
    before = datetime.now(UTC)

    first = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked).json()
    time.sleep(0.2)
    second = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked).json()

    assert first["mesh_repair_pending"] is True and second["mesh_repair_pending"] is True
    started = datetime.fromisoformat(first["mesh_repair_started_at"])
    assert before <= started <= datetime.now(UTC)
    assert second["mesh_repair_started_at"] == first["mesh_repair_started_at"]
    assert 0 <= first["mesh_repair_running_s"] < second["mesh_repair_running_s"]
    assert second["mesh_repair_running_s"] >= 0.2

    monkeypatch.setattr(print_run, "CHECK_REPAIR_WAIT_S", 60.0)
    release.set()
    ready = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked).json()
    assert ready["mesh_repair_pending"] is False
    assert (ready["mesh_repair_started_at"], ready["mesh_repair_running_s"]) == (None, None)
    repair.forget_repairs()


@respx.mock
def test_a_pending_repair_takes_the_start_its_repairer_read(
    client: TestClient, model: str, paths: DataPaths, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10194: where the repair runs for every replica (`slicing/mesh_repair.py`
    `MeshRepairs`), the run started when its Standalone Activity did, which may be
    before this process asked. The check answers that start."""
    repair.forget_repairs()
    output_id = two_colour_output(client, model, paths)
    run_routes()
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(503))
    asked = {
        **body(tier="standard", nozzles=[{"size": "0.4"}]),
        "filament_plan": ONE_ON_LEFT,
        "repair_mesh": True,
    }
    earlier = datetime.now(UTC) - timedelta(minutes=3)
    release = asyncio.Event()

    async def joined(payload: bytes) -> tuple[bytes, repair.RepairReport]:
        # As `MeshRepairs._run` does when it joins a run another replica started.
        repair.note_started(repair.repair_key(payload), earlier)
        await release.wait()
        return repair.repaired_3mf(payload)

    monkeypatch.setattr(print_run, "repairer", lambda: joined)
    monkeypatch.setattr(print_run, "mesh_repaired", joined)
    monkeypatch.setattr(print_run, "CHECK_REPAIR_WAIT_S", 0.05)

    pending = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked).json()

    assert pending["mesh_repair_pending"] is True
    assert datetime.fromisoformat(pending["mesh_repair_started_at"]) == earlier
    assert 180 <= pending["mesh_repair_running_s"] < 240
    assert client.portal is not None
    client.portal.call(release.set)
    monkeypatch.setattr(print_run, "CHECK_REPAIR_WAIT_S", 60.0)
    assert (
        client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked).json()[
            "mesh_repair_pending"
        ]
        is False
    )
    repair.forget_repairs()


@respx.mock
def test_a_check_does_not_wait_for_a_long_tower_judgement(
    client: TestClient, model: str, paths: DataPaths, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10194: a large file's layout outlasts the check (repair off). The check then
    answers everything else with `prime_tower_pending`. The judgement runs on, once,
    and the next check reads it."""
    output_id = two_colour_output(client, model, paths)
    run_routes()
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(503))
    respx.get(f"{API}/slicer/preset-values").mock(
        return_value=httpx.Response(200, json={"resolved": True, "values": {}})
    )
    asked = {**body(tier="standard", nozzles=[{"size": "0.4"}]), "filament_plan": ONE_ON_LEFT}
    release = threading.Event()
    towers: list[int] = []
    real_tower = tower_check.tower_checked

    async def slow(payload: bytes, *args: Any, **named: Any) -> Any:
        towers.append(len(payload))
        # In a thread, as the judgement's own work is: the loop stays free.
        assert await asyncio.to_thread(release.wait, 60)
        return await real_tower(payload, *args, **named)

    monkeypatch.setattr(print_run, "tower_checked", slow)
    monkeypatch.setattr(print_run, "CHECK_TOWER_WAIT_S", 0.05)

    first = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked)
    second = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked)

    for early in (first, second):
        assert early.status_code == 200, early.text
        assert early.json()["prime_tower_pending"] is True
        assert early.json()["prime_tower"] is None
        # The rest of the check is whole.
        assert early.json()["errors"] == []
    assert len(towers) == 1

    # The cap is reached by a judgement that no check waits for any more, and even one
    # that the checks have forgotten still counts while its thread runs: another tower
    # choice starts no thread, and its check answers pending. The slot frees only when
    # the thread ends (below, where the same choice is judged).
    other = {**asked, "prime_tower": {"enabled": True, "no_sparse_layers": True}}
    monkeypatch.setattr(print_run, "TOWERS_RUNNING", 1)
    assert not print_run._TOWER_WAITERS
    kept = dict(print_run._CHECK_TOWERS)
    print_run._CHECK_TOWERS.clear()
    crowded = client.post(f"/api/v1/print/outputs/{output_id}/check", json=other)
    print_run._CHECK_TOWERS.update(kept)
    assert crowded.status_code == 200, crowded.text
    assert crowded.json()["prime_tower_pending"] is True
    assert crowded.json()["prime_tower"] is None
    assert len(towers) == 1

    # It ends with no check waiting: the next check reads it and judges nothing again.
    release.set()
    deadline = time.monotonic() + 30
    while any(not task.done() for task in print_run._CHECK_TOWERS.values()):
        assert time.monotonic() < deadline
        time.sleep(0.02)
    ready = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked)

    assert ready.status_code == 200, ready.text
    assert ready.json()["prime_tower_pending"] is False
    assert ready.json()["prime_tower"] is not None
    assert len(towers) == 1
    assert print_run._CHECK_TOWERS == {}

    # Another tower choice is another judgement.
    monkeypatch.setattr(print_run, "CHECK_TOWER_WAIT_S", 60.0)
    changed = client.post(f"/api/v1/print/outputs/{output_id}/check", json=other)
    assert changed.json()["prime_tower_pending"] is False
    assert len(towers) == 2

    # A judgement that fails after its check stopped waiting is kept: the next check
    # answers the failure and judges nothing again.
    async def failing(payload: bytes, *args: Any, **named: Any) -> Any:
        towers.append(len(payload))
        assert await asyncio.to_thread(release.wait, 60)
        raise RuntimeError("the layout failed")

    release.clear()
    monkeypatch.setattr(print_run, "tower_checked", failing)
    monkeypatch.setattr(print_run, "CHECK_TOWER_WAIT_S", 0.05)
    third = {**asked, "prime_tower": {"enabled": True, "width": 40}}
    early = client.post(f"/api/v1/print/outputs/{output_id}/check", json=third)
    assert early.json()["prime_tower_pending"] is True
    release.set()
    deadline = time.monotonic() + 30
    while any(not task.done() for task in print_run._CHECK_TOWERS.values()):
        assert time.monotonic() < deadline
        time.sleep(0.02)
    with pytest.raises(RuntimeError, match="the layout failed"):
        client.post(f"/api/v1/print/outputs/{output_id}/check", json=third)
    assert len(towers) == 3
    assert print_run._CHECK_TOWERS == {}


@respx.mock
def test_a_check_judges_the_tower_on_a_repair_dropped_before_it_reads_it(
    client: TestClient, model: str, paths: DataPaths, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10166: a repair that was kept and then dropped for newer ones before the check
    reads it is not a file too large to keep: the check that ran it still judges the
    tower on the repaired bytes, as the send lays them out."""
    repair.forget_repairs()
    output_id = two_colour_output(client, model, paths)
    run_routes()
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(503))
    asked = {
        **body(tier="standard", nozzles=[{"size": "0.4"}]),
        "filament_plan": ONE_ON_LEFT,
        "repair_mesh": True,
    }
    ran: list[tuple[bytes, bytes]] = []

    def dropped(payload: bytes) -> tuple[bytes, repair.RepairReport]:
        kept, report = repair.repaired_3mf(payload)
        # This file's repair changes no byte, so the repaired file gets a mark.
        marked = io.BytesIO(kept)
        with zipfile.ZipFile(marked, "a") as archive:
            archive.comment = b"repaired"
        repaired = marked.getvalue()
        ran.append((payload, repaired))
        repair.forget_repairs()
        return repaired, report

    towers: list[bytes] = []
    real_tower = tower_check.tower_checked

    async def tower(payload: bytes, *args: Any, **named: Any) -> Any:
        towers.append(payload)
        return await real_tower(payload, *args, **named)

    monkeypatch.setattr(print_run, "repaired_3mf", dropped)
    monkeypatch.setattr(print_run, "tower_checked", tower)
    monkeypatch.setattr(print_run, "CHECK_REPAIR_WAIT_S", 60.0)

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=asked)

    assert check.status_code == 200, check.text
    assert check.json()["mesh_repair_pending"] is False
    assert check.json()["mesh_repair"]["skipped"] is None
    [(source_bytes, repaired)] = ran
    assert repaired != source_bytes
    assert repair.kept_repair(repair.repair_key(source_bytes)) is None
    assert towers == [repaired]
    assert check.json()["prime_tower"] is not None
    repair.forget_repairs()


@respx.mock
@pytest.mark.parametrize(
    "choices",
    [
        {"nozzles": [{"size": "0.2"}, {"size": "0.4"}]},
        {"process_name": "No Such Process @BBL H2C"},
    ],
    ids=["mixed-sizes", "unknown-process"],
)
def test_the_check_gives_the_runs_choice_refusal_word_for_word(
    client: TestClient, model: str, choices: dict[str, Any]
) -> None:
    """#760: what the catalogue refuses for the choices is said before Print too, as the
    run's own 422 detail, with nothing uploaded or sliced."""
    output_id = prepared(client, model)
    uploaded = upload_route()
    run_routes()
    sliced = slice_routes()

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body(**choices))
    run = run_print(client, output_id, json=body(**choices))

    assert check.status_code == 200, check.text
    assert run.status_code == 422, run.text
    assert check.json() == {
        "errors": [run.json()["detail"]],
        "start_refusal": None,
        "start_errors": [],
        "unknown_trays": [],
        "warnings": [],
        "rack": None,
        "nozzle_plan": None,
        "objects": None,
        "process_part_settings": None,
        "slot_part_settings": None,
        "process_inexact": [],
        "slot_inexact": {},
        "prime_tower": None,
        "mesh_repair": None,
        "mesh_repair_pending": False,
        "mesh_repair_started_at": None,
        "mesh_repair_running_s": None,
        "prime_tower_pending": False,
        "filament_process_values": None,
        "file_settings": None,
        "filament_print_wide": None,
        "filament_values_unknown": False,
    }
    assert not uploaded.called
    assert not sliced.called


@respx.mock
def test_the_check_gives_the_runs_printer_refusal_word_for_word(
    client: TestClient, model: str
) -> None:
    """#760: a printer the resolver cannot serve is said before Print, as the run says it."""
    output_id = prepared(client, model)
    uploaded = upload_route()
    run_routes()
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(
            200, json=[{"id": 1, "name": "Workshop", "model": "H2C", "is_active": False}]
        )
    )

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())

    assert check.status_code == 200, check.text
    assert check.json()["errors"] == [
        "Workshop is deactivated in Bambuddy. Activate it there, or pick another printer."
    ]
    assert not uploaded.called


@pytest.mark.parametrize("plate", ["Cool Plate", "Smooth PEI Plate", "High Temp Plate"])
@respx.mock
def test_the_check_warns_of_a_plate_the_printer_does_not_take(
    client: TestClient, model: str, plate: str
) -> None:
    """#2366: the check answered nothing for a plate the H2C does not take."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body(bed_type=plate))

    assert check.status_code == 200, check.text
    assert [w["kind"] for w in check.json()["warnings"]].count("plate-not-listed") == 1
    fine = client.post(
        f"/api/v1/print/outputs/{output_id}/check", json=body(bed_type="Supertack Plate")
    )
    assert "plate-not-listed" not in [w["kind"] for w in fine.json()["warnings"]]


@respx.mock
def test_the_check_says_a_spool_is_not_loaded_and_the_plan_mixes_materials(
    client: TestClient, model: str
) -> None:
    """#2722: Checks said nothing of either; the picker said only the first, under the slot."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()

    # Spool 9 is PETG, loaded in printer 1; spool 5 is PLA on the shelf; spool 10 is
    # PETG, loaded too. Read off the recordings, so a re-recording cannot change what
    # this test means without failing here.
    materials = {s["id"]: s["material"] for s in recording("inventory-spools.json")}
    loaded = {a["spool_id"] for a in recording("inventory-assignments.json")}
    assert (materials[9], materials[5], materials[10]) == ("PETG", "PLA", "PETG")
    assert {9, 10} <= loaded and 5 not in loaded
    mixed = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())
    assert mixed.status_code == 200, mixed.text
    found = [(w["kind"], w["slot_id"]) for w in mixed.json()["warnings"]]
    assert ("not-loaded", 2) in found
    assert ("mixed-materials", None) in found

    # Both PETG and both loaded (spools 9 and 10).
    request = body()
    request["filament_plan"] = {
        "slots": [{"slot_id": 1, "spool_id": 9}, {"slot_id": 2, "spool_id": 10}]
    }
    plain = client.post(f"/api/v1/print/outputs/{output_id}/check", json=request)
    assert plain.status_code == 200, plain.text
    kinds = {w["kind"] for w in plain.json()["warnings"]}
    assert not kinds & {"not-loaded", "mixed-materials"}


@respx.mock
def test_a_run_records_a_plate_the_printer_does_not_take(client: TestClient, model: str) -> None:
    """#2858: the run's warnings, not only the check's, name a plate the H2C does not
    take, judged against the printer's model as the run resolved it."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    slice_routes()
    queue_route()

    response = run_print(client, output_id, json=body(bed_type="Cool Plate"))

    assert response.status_code == 200, response.text
    [warning] = [w for w in response.json()["warnings"] if w["kind"] == "plate-not-listed"]
    assert "does not list Cool Plate among its plates" in warning["message"]


@respx.mock
def test_a_422_bambuddy_answers_on_a_read_fails_the_check_rather_than_refusing(
    client: TestClient, model: str
) -> None:
    """#765 review: only the run's own refusals become the check's ``errors``. A 422 that
    Bambuddy answers on a plain read is a failed check, not a verdict to show the user."""
    output_id = prepared(client, model)
    run_routes()
    respx.get(f"{API}/printers/").mock(
        return_value=httpx.Response(422, json={"detail": "model is required"})
    )

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())

    # Bambuddy's own 422, passed through by errors.py, not a 200 carrying a verdict.
    assert check.status_code == 422, check.text
    assert "errors" not in check.json()


# --- #836: the rack pick, ranked per plate after the slice ------------------------------


def grouped_requirements_route(
    *,
    sliced_id: int = 77,
    filament_type: str = "PLA",
    color: str = "#FF6A13",
    diameter: str = "0.40",
) -> None:
    """The sliced file's requirements grouped as on library file 228 (spec §8 unknown 2);
    every other file answers the recording. Registered with ``inventory_routes``' pattern,
    so respx re-uses that route and this answer replaces its own."""
    base = recording("filament-requirements.json")

    def answer(request: httpx.Request) -> httpx.Response:
        if f"/library/files/{sliced_id}/" not in request.url.path:
            return httpx.Response(200, json=base)
        filament = {
            "slot_id": 1,
            "type": filament_type,
            "color": color,
            "used_grams": 3.2,
            "used_meters": 1.1,
            "used_in_plate": True,
            "group_id": 0,
            "group": {
                "on_rack": True,
                "nozzle_diameter": diameter,
                "volume_type": "Standard",
                "filament_color": color,
            },
        }
        return httpx.Response(200, json={"file_id": sliced_id, "filaments": [filament]})

    respx.route(method="GET", path__regex=r"/api/v1/library/files/\d+/filament-requirements").mock(
        side_effect=answer
    )


@respx.mock
def test_the_ranked_rack_choice_is_sent(client: TestClient, model: str) -> None:
    """Spec §1: with a readable rack and a sliced group, the ranked pick is sent. The
    recorded rack's 0.4 Standard positions are 2, 4 and 6; position 4 holds FF6A13."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    grouped_requirements_route()
    slice_routes()
    queued = queue_route()

    response = run_print(client, output_id, json=body(nozzles=[{"size": "0.4"}], tier="standard"))

    assert response.status_code == 200, response.text
    assert json.loads(queued.calls.last.request.content)["nozzle_rack_choice"] == {"0": 4}


@respx.mock
def test_a_rack_position_chosen_by_hand_is_sent(client: TestClient, model: str) -> None:
    """Spec §5: the dialog's manual position wins over the ranking where it fits."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    grouped_requirements_route()
    slice_routes()
    queued = queue_route()

    response = run_print(
        client,
        output_id,
        json={**body(nozzles=[{"size": "0.4"}], tier="standard"), "rack_position": 6},
    )

    assert response.status_code == 200, response.text
    assert json.loads(queued.calls.last.request.content)["nozzle_rack_choice"] == {"0": 6}


@respx.mock
def test_let_bambuddy_pick_sends_no_choice(client: TestClient, model: str) -> None:
    """The request's algorithm wins over the printer's remembered one (Least used)."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    grouped_requirements_route()
    slice_routes()
    queued = queue_route()

    response = run_print(
        client,
        output_id,
        json={**body(nozzles=[{"size": "0.4"}], tier="standard"), "rack_algorithm": "bambuddy"},
    )

    assert response.status_code == 200, response.text
    assert json.loads(queued.calls.last.request.content).get("nozzle_rack_choice") is None
    assert all(w["kind"] != "rack-left-to-bambuddy" for w in response.json()["warnings"])


@respx.mock
def test_an_unreadable_rack_sends_no_choice_and_says_so(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    grouped_requirements_route()
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(503))
    slice_routes()
    queued = queue_route()

    response = run_print(client, output_id, json=body(nozzles=[{"size": "0.4"}], tier="standard"))

    assert response.status_code == 200, response.text
    assert json.loads(queued.calls.last.request.content).get("nozzle_rack_choice") is None
    assert {(w["kind"], w["message"]) for w in response.json()["warnings"]} >= {
        ("rack-left-to-bambuddy", "Rack pick left to Bambuddy: status unreadable.")
    }


@respx.mock
def test_a_rack_warning_repeated_on_every_plate_is_shown_once(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """Spec §6: rack warnings join the plate loop's de-duplication."""
    output_id = two_plate_output(client, model, paths)
    upload_route()
    printers_route()
    h2c_presets()
    spool_preset_routes()
    hardware_routes()
    split_plates_routes()
    grouped_requirements_route(filament_type="PLA-CF")
    slice_routes()
    queue_route()

    response = run_print(
        client,
        output_id,
        json=run_request(
            all_plates=True, choices={"nozzles": [{"size": "0.4"}], "tier": "standard"}
        ),
    )

    assert response.status_code == 200, response.text
    kinds = [w["kind"] for w in response.json()["warnings"]]
    assert kinds.count("rack-unsafe-material") == 1
    assert "rack-left-to-bambuddy" not in kinds


@respx.mock
@pytest.mark.parametrize(
    ("plan", "overrides", "detail"),
    [
        ([], {}, "Slot 1 has no spool chosen."),
        ([{"slot_id": 1, "spool_id": 9}], {}, "Slot 2 has no spool chosen."),
        (
            [{"slot_id": 1, "spool_id": 9}, {"slot_id": 2, "spool_id": 99999}],
            {},
            "Slot 2 has no spool chosen.",
        ),
        (None, {"1": {"source": "cloud", "id": "NOPE"}}, "slot 1"),
    ],
    ids=["no-slot-picked", "slot-2-unpicked", "unknown-spool", "unknown-override"],
)
def test_a_slot_error_is_the_checks_error_too(
    client: TestClient,
    model: str,
    plan: list[dict[str, int]] | None,
    overrides: dict[str, Any],
    detail: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#1050: ``/check`` judged only what the choices decide, so a plan the run refuses
    by its slots (no spool, a spool Bambuddy lacks, an override it lacks) passed the
    check, and the run then uploaded the file and failed after its 202. The check now
    makes the run's own slot refusal, in the run's words."""
    slots_from_bambuddy(monkeypatch)
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = slice_routes()
    request = body(filament_overrides=overrides)
    if plan is not None:
        request["filament_plan"] = {"slots": plan}
    # The dialog reads the choices first, which gives Bambuddy the copy the check reads.
    read = client.get(f"/api/v1/print/outputs/{output_id}/filaments", params={"printer_id": 1})
    assert read.status_code == 200, read.text

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=request)
    run = run_print(client, output_id, json=request)

    assert run.status_code == 422, run.text
    assert detail in run.json()["detail"]
    assert check.status_code == 200, check.text
    assert check.json()["errors"] == [run.json()["detail"]]
    assert not sliced.called


@respx.mock
def test_the_check_judges_an_outputs_slots_with_nothing_uploaded(
    client: TestClient, model: str
) -> None:
    """#2720: the check read slots only from a copy the dialog's choices had uploaded,
    and passed a plan it could not judge. An output's slots are its own 3MF's now, so
    it judges them with no copy in Bambuddy and uploads nothing."""
    output_id = prepared(client, model)
    upload = upload_route()
    run_routes()

    check = client.post(
        f"/api/v1/print/outputs/{output_id}/check", json={**body(), "filament_plan": {"slots": []}}
    )

    assert check.status_code == 200, check.text
    assert check.json()["errors"] == ["Slot 1 has no spool chosen."]
    assert not upload.called


@respx.mock
def test_a_plan_the_run_accepts_has_no_check_error(client: TestClient, model: str) -> None:
    """#1050: the slot judgement adds no error to a plan every slot of which resolves."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    read = client.get(f"/api/v1/print/outputs/{output_id}/filaments", params={"printer_id": 1})
    assert read.status_code == 200, read.text

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())

    assert check.status_code == 200, check.text
    assert check.json()["errors"] == []


@respx.mock
def test_the_check_reads_again_only_what_can_change_since_choices(
    client: TestClient, model: str
) -> None:
    """#4196 lever 4: the check that follows ``choices`` uses the printer list and the
    printer that ``choices`` read, and reads the printer's state, trays and spools again.
    Once the kept reads are older than ``DIALOG_TTL``, the check reads them again."""
    clock = dialog_clock(client)
    output_id = prepared(client, model)
    upload_route()
    run_routes()

    choices = client.get(f"/api/v1/print/outputs/{output_id}/choices?printer_id=1")
    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())

    assert choices.status_code == 200, choices.text
    assert check.status_code == 200, check.text
    asked = bambuddy_reads()
    assert (asked["/api/v1/printers/"], asked["/api/v1/printers/1"]) == (1, 1)
    assert [asked[path] for path in LIVE_READS] == [2, 2, 2]

    clock.now = DIALOG_TTL
    again = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())

    assert again.status_code == 200, again.text
    asked = bambuddy_reads()
    assert (asked["/api/v1/printers/"], asked["/api/v1/printers/1"]) == (2, 2)
