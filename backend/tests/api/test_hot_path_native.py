"""AC1 and AC2 of the hot path without Bambuddy (#3818 tier A, plan 2026-10-18 Tasks 9
and 10): with Bambuddy configured, a native run makes no Bambuddy call from render to
follow; with no ``bambuddy_url`` at all, the same run and the dialog's reads still
answer, and only the routes that are Bambuddy's by nature say Settings has none.

The app runs on the hot path's backends (D2: the S3 store, the native library and the
native slicer, the fake slicer in the Rust worker's place); its one printer is a
registry row linked over the LAN to the fake printer (`tests/support/fake_lan.py`),
whose watch keeps its report fresh, and set to print natively. The SB spool in its
tagged tray is written once before the window opens (outside AC1, #6262).
Inside `forbid_bambuddy`, the dialog's reads, the background slice, the run and the
follow each answer; a call to Bambuddy fails the test, naming it."""

from __future__ import annotations

import time
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import psycopg
import pytest
import trimesh
from fastapi.testclient import TestClient
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from scadbuddy.api import printing
from scadbuddy.api.operations import run_operation
from scadbuddy.bambuddy import preview, print_run
from scadbuddy.bambuddy.catalogue import stop_refreshes
from scadbuddy.bambuddy.filaments import gather_plate_options
from scadbuddy.bambuddy.print_run import run_route
from scadbuddy.bambuddy.print_source import OutputSource
from scadbuddy.bambuddy.trays import tray_spool_id
from scadbuddy.core.settings import Settings
from scadbuddy.filament.component import FILAMENT, Filament
from scadbuddy.filament.inventory import PoolSbSpoolReads, read_sb_spools
from scadbuddy.filament.models import (
    EffectivePreset,
    HeldSpool,
    HeldTray,
    SbSpools,
    Spool,
    SpoolCreate,
    SpoolEventAdd,
    SpoolPresetCreate,
)
from scadbuddy.filament.unknown_tray_rows import PoolUnknownTrays, UnknownSpoolRef
from scadbuddy.print_library.ids import is_native_id
from scadbuddy.printers.models import LanLink, PrinterCreate
from scadbuddy.render.bambu3mf import PlateParts, write_plates_3mf
from scadbuddy.render.split import ColourPart
from scadbuddy.workflows import print_activities
from tests.api.conftest import follow_operation
from tests.api.test_customers import create as create_customer
from tests.api.test_library_native import _one_colour, _upload
from tests.api.test_order_quote import price_book, sliced_plate
from tests.api.test_orders import create_order
from tests.api.test_orders_lifecycle import add_item
from tests.api.test_print_run_choices import follow_run
from tests.api.test_send import BASE, configure, make_output
from tests.support.fake_lan import FakeLan, needs_fake_lan
from tests.support.fake_slicer import FakeSlicer, fake_slicer_worker
from tests.support.h3c import h3c_3mf, h3c_state
from tests.support.native_app import (
    TAGGED,
    TAGGED_UUID,
    UNTAGGED,
    app_state,
    call_in_loop,
    held_spool,
    lan_row,
    printers_of,
    run_body,
)
from tests.support.native_app import fake_lan as fake_lan  # the fixtures, shared
from tests.support.native_app import kek_file as kek_file
from tests.support.native_app import native_app as native_app
from tests.support.native_app import two_colours as two_colours
from tests.support.no_bambuddy import BambuddyCalledError, forbid_bambuddy
from tests.support.operations import press
from tests.support.printers import MERGED_BY
from tests.support.saved_outputs import rewrite_model

pytestmark = [pytest.mark.requires_postgres, pytest.mark.requires_temporal, *needs_fake_lan]


@pytest.fixture
def slicer(native_app: TestClient, settings: Settings) -> Iterator[FakeSlicer]:
    with fake_slicer_worker(native_app, settings.temporal_task_queue_slicer) as fake:
        yield fake


def wait_preview(client: TestClient, output: str, job_id: int) -> dict[str, Any]:
    deadline = time.monotonic() + 60
    while True:
        response = client.get(
            f"/api/v1/print/outputs/{output}/preview-slices/{job_id}",
            params={"slicer": "native"},
        )
        assert response.status_code == 200, response.text
        answer: dict[str, Any] = response.json()
        if answer["status"] != "running":
            return answer
        assert time.monotonic() < deadline, answer
        time.sleep(0.2)


def accept_and_wait(client: TestClient, output: str, body: dict[str, Any]) -> dict[str, Any]:
    started = client.post(f"/api/v1/print/outputs/{output}/run", json=body, headers=press())
    assert started.status_code == 202, started.text
    return follow_run(client, started.json()["id"], timeout=120)


def follow_until_settled(client: TestClient, output: str) -> dict[str, Any]:
    """The output's progress, read as the dialog's send bar reads it, until it settles:
    the LAN print's (``route: "lan"``), from the fake printer's reports."""
    deadline = time.monotonic() + 60
    while True:
        response = client.get(f"/api/v1/print/outputs/{output}/progress")
        assert response.status_code == 200, response.text
        progress: dict[str, Any] = response.json()
        if progress is not None and progress["settled"]:
            return progress
        assert time.monotonic() < deadline, progress
        time.sleep(0.3)


def _dialog_and_run(
    client: TestClient,
    model: str,
    row: str,
    *,
    copies: int = 1,
    options: dict[str, Any] | None = None,
) -> tuple[str, dict[str, Any], dict[str, Any], dict[str, Any]]:
    output = make_output(client, model)
    choices = client.get(f"/api/v1/print/outputs/{output}/choices", params={"printer": row})
    assert choices.status_code == 200, choices.text
    filaments = client.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})
    assert filaments.status_code == 200, filaments.text
    body = {**run_body(row, filaments.json()), "copies": copies}
    if options is not None:
        body["options"] = options
    checked = client.post(f"/api/v1/print/outputs/{output}/check", json=body)
    assert checked.status_code == 200, checked.text
    assert checked.json()["errors"] == [], checked.json()
    started = client.post(
        f"/api/v1/print/outputs/{output}/preview-slice", json=body, headers=press()
    )
    assert started.status_code == 202, started.text
    op = follow_operation(client, started.json(), timeout=60, poll=0.1)
    assert op["status"] == "succeeded", op
    assert op["result"]["slicer"] == "native"
    preview = wait_preview(client, output, op["result"]["job_id"])
    assert preview["status"] == "completed", preview
    run = accept_and_wait(client, output, body)
    return output, choices.json(), filaments.json(), run


@pytest.mark.parametrize("bambuddy_printer_id", [None, 1], ids=["lan-only", "both-links"])
def test_a_native_run_makes_no_bambuddy_call(
    native_app: TestClient,
    model: str,
    spans: InMemorySpanExporter,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
    bambuddy_printer_id: int | None,
) -> None:
    """A row Bambuddy does not reach prints natively too: it was refused before Task 9
    (`_not_on_bambuddy`)."""
    row = lan_row(native_app, fake_lan, bambuddy_printer_id=bambuddy_printer_id)
    spool = held_spool(native_app)

    with forbid_bambuddy(spans, BASE):
        output, choices, filaments, run = _dialog_and_run(native_app, model, row)
        assert run["status"] == "succeeded", run
        progress = follow_until_settled(native_app, output)
        # The printers read (AC6): every printer is native, so it asks Bambuddy nothing.
        now = native_app.get("/api/v1/print/printers/now")
        assert now.status_code == 200, now.text

    assert (progress["route"], progress["stage"]) == ("lan", "done"), progress
    card = next(card for card in now.json()["printers"] if card["id"] == row)
    assert card["path"] == "native"
    assert row in choices["lan_printers"]
    assert choices["printer_id"] == bambuddy_printer_id
    assert filaments["source"] == "trays"
    tagged = next(spool for spool in filaments["spools"] if spool["spool_id"] == TAGGED)
    # The tagged tray names the SB spool it holds, read from ScadBuddy alone (#6262).
    assert (tagged["sb_spool_id"], tagged["sb_number"]) == (str(spool.id), spool.number)
    assert (tagged["remaining_g"], tagged["color_name"]) == (640.0, "Hot Pink")
    assert is_native_id(run["result"]["library_file_id"])
    assert run["result"]["path"] == "native"
    # The chosen trays reach the printer (AC4). No ``ams_mapping2``: the measured start
    # sends none (`printers/lan.py` `project_file_command`, Task 7).
    sent = fake_lan.project_files()[-1]
    assert sent["ams_mapping"] == [0, 1]
    assert sent["use_ams"] is True
    # #8725: nothing set, so Bambuddy's defaults: bed levelling and flow dynamics auto
    # (the int 2, the bool false), vibration on (`printers/lan.py` `calibration_fields`).
    assert {key: sent[key] for key in CALIBRATION_KEYS} == {
        "bed_leveling": False,
        "auto_bed_leveling": 2,
        "flow_cali": False,
        "extrude_cali_flag": 2,
        "vibration_cali": True,
    }


#: The ``project_file`` keys of bed levelling, flow dynamics and vibration (#8725);
#: nozzle offset's value depends on the fake printer's nozzle count, so it is left out.
CALIBRATION_KEYS = (
    "bed_leveling",
    "auto_bed_leveling",
    "flow_cali",
    "extrude_cali_flag",
    "vibration_cali",
)


def test_a_native_run_sends_the_remembered_and_the_asked_calibrations(
    native_app: TestClient,
    model: str,
    spans: InMemorySpanExporter,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
) -> None:
    """#8725: the LAN start takes each calibration from the request, else the remembered
    choice (#6219), else Bambuddy's default. The 422 of #5602 is gone."""
    row = lan_row(native_app, fake_lan, bambuddy_printer_id=1)
    held_spool(native_app)
    remembered = native_app.put(
        "/api/v1/settings/print-options",
        json={
            "scope": "printer",
            "key": row,
            "options": {"flow_cali": "on", "vibration_cali": False, "bed_levelling": "off"},
        },
    )
    assert remembered.status_code == 200, remembered.text
    with forbid_bambuddy(spans, BASE):
        _, _, _, run = _dialog_and_run(native_app, model, row, options={"bed_levelling": "on"})
    assert run["status"] == "succeeded", run
    sent = fake_lan.project_files()[-1]
    assert {key: sent[key] for key in CALIBRATION_KEYS} == {
        "bed_leveling": True,
        "auto_bed_leveling": 1,
        "flow_cali": True,
        "extrude_cali_flag": 1,
        "vibration_cali": False,
    }


def test_a_native_run_of_two_copies_prints_both_and_asks_bambuddy_nothing(
    native_app: TestClient,
    model: str,
    spans: InMemorySpanExporter,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
) -> None:
    """#4541: refused before; the run starts the second copy once the printer reports
    the first finished, and the print settles once both have."""
    row = lan_row(native_app, fake_lan, bambuddy_printer_id=1)
    held_spool(native_app)
    with forbid_bambuddy(spans, BASE):
        output, _, _, run = _dialog_and_run(native_app, model, row, copies=2)
        assert run["status"] == "succeeded", run
        progress = follow_until_settled(native_app, output)
    assert (progress["route"], progress["stage"]) == ("lan", "done"), progress
    assert (progress["copies"], progress["copies_completed"]) == (2, 2), progress
    names = [sent["subtask_name"] for sent in fake_lan.project_files()]
    assert len(names) == 2 and names[1] == f"{names[0]}-c2"


def _a_colour_a_plate(client: TestClient, output: str) -> None:
    """The output's 3MF laid out as an arranged one is (#4710): plate 1 prints only slot
    1 and plate 2 only slot 2, both of the file's two filaments."""
    colours = ["#F5547C", "#FFFFFF"]
    parts = [
        ColourPart(index, f"Color {index + 1}", colour, trimesh.creation.box(extents=(10, 10, 5)))
        for index, colour in enumerate(colours)
    ]
    plates = [PlateParts((parts[0],), (1,)), PlateParts((parts[1],), (2,))]
    rewrite_model(
        client, output, lambda path: write_plates_3mf(plates, colours, path, thumbnails=None)
    )


def _preview_plans(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    """Each plan the background slice makes, as `preview.planned_slice` gets it back."""
    planned: list[Any] = []
    plan = print_run.plan_run

    async def plan_spy(*args: Any, **kwargs: Any) -> Any:
        result = await plan(*args, **kwargs)
        planned.append(result)
        return result

    monkeypatch.setattr(preview, "plan_run", plan_spy)
    return planned


def _own_preset(client: TestClient, spool: Spool) -> None:
    """The spool's own H2C 0.4 preset, over its tray's ``tray_info_idx``."""
    filament: Filament = app_state(client).components.get(FILAMENT)
    own = SpoolPresetCreate(
        printer_model="H2C", nozzle_diameter="0.4", slicer_filament="Generic PLA @BBL H2C"
    )
    assert filament.spools.set_presets(spool.id, [own], actor="test") is not None


def _preview(client: TestClient, output: str, body: dict[str, Any]) -> dict[str, Any]:
    url = f"/api/v1/print/outputs/{output}/preview-slice"
    started = client.post(url, json=body, headers=press())
    assert started.status_code == 202, started.text
    op = follow_operation(client, started.json(), timeout=60, poll=0.1)
    assert op["status"] == "succeeded", op
    return op


def _preview_with(
    client: TestClient, model: str, row: str, monkeypatch: pytest.MonkeyPatch, **extra: Any
) -> Any:
    """The one plan a preview slice of a fresh output makes, with ``extra`` on its request."""
    planned = _preview_plans(monkeypatch)
    output = make_output(client, model)
    filaments = client.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})
    assert filaments.status_code == 200, filaments.text
    _preview(client, output, {**run_body(row, filaments.json()), **extra})
    (run,) = planned
    return run.plates[0].plan


@pytest.mark.parametrize("extra", [{}, {"filament_process_values": None}])
def test_a_native_plan_applies_filament_values_by_default(
    native_app: TestClient,
    model: str,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
    monkeypatch: pytest.MonkeyPatch,
    extra: dict[str, Any],
) -> None:
    """#9992: a native slice applies each slot's filament preset's process values unless
    the request turns them off; no choice is on."""
    row = lan_row(native_app, fake_lan)

    plan = _preview_with(native_app, model, row, monkeypatch, **extra)

    assert plan.filament_process_values is True


def test_off_leaves_them_out_of_the_plan(
    native_app: TestClient,
    model: str,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    row = lan_row(native_app, fake_lan)

    plan = _preview_with(native_app, model, row, monkeypatch, filament_process_values=False)

    assert plan.filament_process_values is False


def test_the_preview_slices_with_the_held_spools_own_preset(
    native_app: TestClient,
    model: str,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#6262: the background slice resolves as `/check` judges, with the SB spool in each
    tray and its presets, read where it runs (`filament/inventory.py` `read_sb_spools`).
    The tagged tray's spool names its own H2C 0.4 preset, over the tray's
    ``tray_info_idx``; the preview's plan slices with that one."""
    row = lan_row(native_app, fake_lan)
    _own_preset(native_app, held_spool(native_app))
    planned = _preview_plans(monkeypatch)
    output = make_output(native_app, model)
    filaments = native_app.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})
    assert filaments.status_code == 200, filaments.text

    _preview(native_app, output, run_body(row, filaments.json()))

    (run,) = planned
    presets = [ref.id for ref in run.plates[0].plan.filament_presets]
    assert presets[0] == "Generic PLA @BBL H2C", presets


def test_an_h3c_slices_with_its_own_presets(
    native_app: TestClient,
    model: str,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The dialog of an H3C offers the H3C's presets, and the background slice takes them,
    a spool's own H3C preset included."""
    row = lan_row(native_app, fake_lan, model="H3C")
    spool = held_spool(native_app)
    filament: Filament = app_state(native_app).components.get(FILAMENT)
    own = [
        SpoolPresetCreate(printer_model=name, nozzle_diameter="0.4", slicer_filament=preset)
        for name, preset in (("H2C", "GFA00"), ("H3C", "Generic PLA @BBL H3C"))
    ]
    assert filament.spools.set_presets(spool.id, own, actor="test") is not None
    planned = _preview_plans(monkeypatch)
    stated: list[dict[str, Any]] = []
    file_to_print = OutputSource.file_to_print

    async def stated_spy(self: OutputSource, *args: Any, **kwargs: Any) -> Any:
        stated.append(kwargs)
        return await file_to_print(self, *args, **kwargs)

    monkeypatch.setattr(OutputSource, "file_to_print", stated_spy)
    output = make_output(native_app, model)

    choices = native_app.get(f"/api/v1/print/outputs/{output}/choices", params={"printer": row})
    assert choices.status_code == 200, choices.text
    view = choices.json()
    assert (view["printer_model"], view["one_extruder"]) == ("H3C", True)
    assert view["processes"]["0.4"] == ["0.20mm Standard @BBL H3C"]
    assert view["tiers"]["0.4"][1]["process_name"] == "0.20mm Standard @BBL H3C"
    named = [preset["name"] for preset in view["filament_presets"]["0.4"]]
    assert named and all(name.endswith("@BBL H3C") for name in named)

    body = run_body(row, view["filaments"])
    checked = native_app.post(f"/api/v1/print/outputs/{output}/check", json=body)
    assert checked.status_code == 200, checked.text
    assert (checked.json()["errors"], checked.json()["start_refusal"]) == ([], None)

    _preview(native_app, output, body)
    (run,) = planned
    plan = run.plates[0].plan
    assert plan.printer_preset.id == "Bambu Lab H3C 0.4 nozzle"
    assert plan.process_preset.id == "0.20mm Standard @BBL H3C"
    assert plan.filament_presets[0].id == "Generic PLA @BBL H3C"
    assert all(ref.id.endswith("@BBL H3C") for ref in plan.filament_presets)
    # One entry each for the H3C's one extruder, though the report lists two nozzles.
    keys = ("nozzle_volume_type", "nozzle_stats", "filament_map")
    assert [stated[0][key] for key in keys] == [["Standard"], ["Standard#1"], None]
    assert checked.json()["nozzle_plan"] is None


def test_a_check_that_refuses_only_the_start_leaves_the_slice(
    native_app: TestClient,
    model: str,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#11630: an unknown spool in a tray and a chosen spool no tray holds stop a print, not
    its slice. The check lists both in ``start_errors``, judges the rest of the choices, and
    the background slice of the same request runs. A refusal of the choices is no start
    error."""
    row = lan_row(native_app, fake_lan, model="H3C")
    unknown = UnknownSpoolRef(id=uuid.UUID(int=7143), slot="A2")

    async def one_tray(self: PoolUnknownTrays, printer_id: str) -> list[UnknownSpoolRef]:
        return [unknown]

    monkeypatch.setattr(PoolUnknownTrays, "blocking", one_tray)
    filament: Filament = app_state(native_app).components.get(FILAMENT)
    held = held_spool(native_app)
    shelf = filament.spools.create(
        SpoolCreate(material_id=held.material_id, rgba="#101010FF", colour_name="Black"),
        actor="test",
    )
    output = make_output(native_app, model)
    filaments = native_app.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})
    body = run_body(row, filaments.json())
    slots = [{**slot, "spool_id": shelf.number} for slot in body["filament_plan"]["slots"]]
    body["filament_plan"] = {"slots": slots, "force_colour_match": False, "ids": "sb"}
    url = f"/api/v1/print/outputs/{output}/check"

    checked = native_app.post(url, json=body)

    assert checked.status_code == 200, checked.text
    said = checked.json()
    assert len(said["errors"]) == 2, said["errors"]
    assert "A2" in said["errors"][0] and f"S-{shelf.number}" in said["errors"][1]
    assert said["start_errors"] == said["errors"]
    assert [tray["id"] for tray in said["unknown_trays"]] == [str(unknown.id)]
    _preview(native_app, output, body)

    choices = {**body["choices"], "process_name": "No Such Process @BBL H3C"}
    refused = native_app.post(url, json={**body, "choices": choices}).json()
    assert refused["start_errors"] == [said["errors"][0]]
    assert len(refused["errors"]) == 2 and "No Such Process" in refused["errors"][1]


def test_an_h3cs_check_judges_the_hotend_each_slot_feeds(
    native_app: TestClient,
    model: str,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#10333: the AMS-3H's slot decides the hotend, so a slot that feeds another size than
    the one chosen holds Print, and the run is refused before it is recorded. The slice
    states how many of the printer's hotends fit, so every filament is sliced for the flow
    chosen."""
    h3c_state(fake_lan.printer.state, p2="HS01 0.2")
    fake_lan.printer.state["ams"]["ams"][0]["tray"][1]["tray_uuid"] = TAGGED_UUID
    fake_lan.printer.state["vir_slot"] = [
        {"id": "254", "tray_type": "PLA", "tray_color": "F5547CFF", "tray_info_idx": "GFA20"}
    ]
    row = lan_row(native_app, fake_lan, model="H3C")
    spool = held_spool(native_app)
    output = make_output(native_app, model)
    view = native_app.get(f"/api/v1/print/outputs/{output}/choices", params={"printer": row}).json()
    stated: list[dict[str, Any]] = []
    file_to_print = OutputSource.file_to_print

    async def stated_spy(self: OutputSource, *args: Any, **kwargs: Any) -> Any:
        stated.append(kwargs)
        return await file_to_print(self, *args, **kwargs)

    monkeypatch.setattr(OutputSource, "file_to_print", stated_spy)
    body = run_body(row, view["filaments"])

    def chosen(*slots: int) -> dict[str, Any]:
        plan = [
            {"slot_id": number, "spool_id": tray_spool_id(32, slot)}
            for number, slot in enumerate(slots, start=1)
        ]
        return {**body, "filament_plan": {**body["filament_plan"], "slots": plan}}

    def refusal(asked: dict[str, Any]) -> str | None:
        checked = native_app.post(f"/api/v1/print/outputs/{output}/check", json=asked)
        assert checked.status_code == 200, checked.text
        assert checked.json()["errors"] == [], checked.text
        assert checked.json()["rack"] is None
        said: str | None = checked.json()["start_refusal"]
        return said

    wrong = (
        "AMS-3H slot 2 feeds a 0.2 mm Standard hotend, and filament 2 is sliced for"
        " 0.4 mm Standard."
    )
    assert refusal(chosen(0, 2)) is None
    assert refusal(chosen(0, 1)) == wrong
    started = native_app.post(
        f"/api/v1/print/outputs/{output}/run", json=chosen(0, 1), headers=press()
    )
    assert started.status_code == 422, started.text
    assert started.json()["detail"] == wrong

    # #11972: the SB spool that tray holds, named by its number, is judged as the tray.
    by_number = chosen(0, 1)
    by_number["filament_plan"]["slots"][1]["spool_id"] = spool.number
    by_number["filament_plan"]["ids"] = "sb"
    assert refusal(by_number) == wrong
    started = native_app.post(
        f"/api/v1/print/outputs/{output}/run", json=by_number, headers=press()
    )
    assert started.status_code == 422, started.text
    assert started.json()["detail"] == wrong

    plan = chosen(0, 2)["filament_plan"]
    plan["slots"][1]["spool_id"] = tray_spool_id(255, 0)
    external = {**body, "filament_plan": plan}
    not_ams = (
        "Filament 2 is not in the AMS-3H, the only unit ScadBuddy can start a print on this"
        " printer from."
    )
    assert refusal(external) == not_ams
    started = native_app.post(f"/api/v1/print/outputs/{output}/run", json=external, headers=press())
    assert started.status_code == 422, started.text
    assert started.json()["detail"] == not_ams
    assert fake_lan.project_files() == []

    _preview(native_app, output, chosen(0, 2))
    # Nine hotends, less the 0.2 mm one and the TPU one.
    assert stated[-1]["nozzle_stats"] == ["Standard#7"]


def test_the_dialogs_tray_names_the_held_spools_preset(
    native_app: TestClient, model: str, fake_lan: FakeLan
) -> None:
    """#9094: the tray's row names the preset its SB spool slices with on the mounted
    nozzle, and that the spool's own row gives it, in the choices and the filament step."""
    row = lan_row(native_app, fake_lan)
    spool = held_spool(native_app)
    filament: Filament = app_state(native_app).components.get(FILAMENT)
    own = SpoolPresetCreate(
        printer_model="H2C",
        nozzle_diameter="0.4",
        slicer_filament="Generic PLA @BBL H2C",
        slicer_filament_name="Generic PLA",
    )
    assert filament.spools.set_presets(spool.id, [own], actor="test") is not None
    output = make_output(native_app, model)

    choices = native_app.get(f"/api/v1/print/outputs/{output}/choices", params={"printer": row})
    filaments = native_app.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})

    assert choices.status_code == 200, choices.text
    assert filaments.status_code == 200, filaments.text
    # The native slicer applies ScadBuddy's own process presets (none are saved here).
    assert choices.json()["own_process_presets"] == {}
    assert choices.json()["own_process_presets_applied"] is True
    for read in (choices.json()["filaments"], filaments.json()):
        (held,) = [option for option in read["spools"] if option["sb_number"] == spool.number]
        # The size the name was read for, so the dialog states it only for that size.
        assert (
            held["slicer_filament_name"],
            held["slicer_filament_from"],
            held["slicer_filament_size"],
        ) == ("Generic PLA", "spool", "0.4")


def test_a_failed_preset_read_leaves_the_dialogs_tray_unnamed(
    native_app: TestClient, model: str, fake_lan: FakeLan, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9698: the preset's name is a label only, so a database error reading the spools'
    presets still answers the choices and the filament step, with no name."""
    row = lan_row(native_app, fake_lan)
    spool = held_spool(native_app)
    filament: Filament = app_state(native_app).components.get(FILAMENT)

    async def fails(numbers: object) -> object:
        raise psycopg.OperationalError("the server closed the connection")

    monkeypatch.setattr(filament.presets, "presets", fails)
    output = make_output(native_app, model)

    choices = native_app.get(f"/api/v1/print/outputs/{output}/choices", params={"printer": row})
    filaments = native_app.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})

    assert choices.status_code == 200, choices.text
    assert filaments.status_code == 200, filaments.text
    for read in (choices.json()["filaments"], filaments.json()):
        (held,) = [option for option in read["spools"] if option["sb_number"] == spool.number]
        assert held["slicer_filament_name"] is None


def test_the_preview_request_carries_no_spool_hint(
    native_app: TestClient, model: str, fake_lan: FakeLan, slicer: FakeSlicer
) -> None:
    """The background slice reads the SB spools where it runs, as the run does, so the
    operation's request carries nothing volatile: no ``sb``, however the spools change."""
    row = lan_row(native_app, fake_lan)
    _own_preset(native_app, held_spool(native_app))
    output = make_output(native_app, model)
    filaments = native_app.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})

    op = _preview(native_app, output, run_body(row, filaments.json()))

    with app_state(native_app).settings_store.pool.connection() as conn:
        found = conn.execute("SELECT request FROM operations WHERE id = %s", (op["id"],))
        request = found.fetchone()["request"]
    assert "sb" not in request, request
    assert "output_id" in request


def test_a_preview_request_with_a_spool_hint_slices_with_it(
    native_app: TestClient,
    model: str,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A request recorded with the ``sb`` hint (in flight across the deploy, Task 5's
    shape) slices with the hint, not a read of its own."""
    row = lan_row(native_app, fake_lan)
    spool = held_spool(native_app)
    planned = _preview_plans(monkeypatch)
    hint = SbSpools(
        trays=[HeldTray(ams_id=0, tray_id=0, spool=HeldSpool.of(spool))],
        spool_presets={
            spool.number: [
                EffectivePreset(
                    printer_model="H2C",
                    nozzle_diameter="0.4",
                    slicer_filament="Generic PLA @BBL H2C",
                    slicer_filament_name=None,
                    overridden=True,
                )
            ]
        },
    )
    sent = run_operation

    async def with_hint(*args: Any, **kwargs: Any) -> Any:
        kwargs["request"] = {**kwargs["request"], "sb": hint.model_dump(mode="json")}
        return await sent(*args, **kwargs)

    monkeypatch.setattr(printing, "run_operation", with_hint)
    output = make_output(native_app, model)
    filaments = native_app.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})

    _preview(native_app, output, run_body(row, filaments.json()))

    (run,) = planned
    presets = [ref.id for ref in run.plates[0].plan.filament_presets]
    assert presets[0] == "Generic PLA @BBL H2C", presets


def test_a_repeat_under_one_key_is_the_first_answer_after_a_spool_changes(
    native_app: TestClient, model: str, fake_lan: FakeLan, slicer: FakeSlicer
) -> None:
    """§4.2: a repeat is its first answer whatever has changed since. The request names
    no SB spool (they are read where the slice runs), so a held spool weighed between
    two sends of one ``Idempotency-Key`` starts nothing new."""
    row = lan_row(native_app, fake_lan)
    spool = held_spool(native_app)
    filament: Filament = app_state(native_app).components.get(FILAMENT)
    output = make_output(native_app, model)
    filaments = native_app.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})
    body = run_body(row, filaments.json())
    key = press()
    url = f"/api/v1/print/outputs/{output}/preview-slice"

    first = native_app.post(url, json=body, headers=key)
    assert first.status_code == 202, first.text
    filament.spools.add_event(spool.id, SpoolEventAdd(kind="weighed", grams=120), actor="test")
    again = native_app.post(url, json=body, headers=key)

    # 202 while the first slice runs, 200 once it has finished: either is the first answer.
    assert again.status_code in (200, 202), again.text
    assert again.json()["id"] == first.json()["id"]
    follow_operation(native_app, first.json(), timeout=60, poll=0.1)


def _run_plans(monkeypatch: pytest.MonkeyPatch) -> list[tuple[Any, Any]]:
    """Each plan the run makes (the ``print_plan`` activity), with the held view it got."""
    planned: list[tuple[Any, Any]] = []
    plan = print_run.plan_run

    async def plan_spy(*args: Any, **kwargs: Any) -> Any:
        result = await plan(*args, **kwargs)
        planned.append((kwargs.get("held"), result))
        return result

    monkeypatch.setattr(print_activities, "plan_run", plan_spy)
    return planned


def test_the_worker_reads_tags_from_the_stored_report(
    native_app: TestClient,
    model: str,
    spans: InMemorySpanExporter,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The run's plan finds the tagged tray's SB spool by its tag, read from the
    printer's stored report: the check's status crosses the history without the tray's
    ``tray_uuid`` (`AmsTray`), so a plan read from it would find the tray empty."""
    row = lan_row(native_app, fake_lan)
    spool = held_spool(native_app)
    planned = _run_plans(monkeypatch)

    with forbid_bambuddy(spans, BASE):
        _, _, _, run = _dialog_and_run(native_app, model, row)

    assert run["status"] == "succeeded", run
    ((held, _),) = planned
    assert held is not None
    assert [(t.ams_id, t.tray_id, t.spool.id) for t in held.trays] == [(0, 0, spool.id)]


def test_a_failed_trays_read_still_prints(
    native_app: TestClient,
    model: str,
    spans: InMemorySpanExporter,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A read of the SB spools that fails plans on the trays alone: never the run's
    failure. The run's own read is counted, not the background slice's."""
    row = lan_row(native_app, fake_lan)
    held_spool(native_app)
    planned = _run_plans(monkeypatch)
    in_run = False
    reads = 0

    async def run_read(*args: Any) -> Any:
        nonlocal in_run
        in_run = True
        try:
            return await read_sb_spools(*args)
        finally:
            in_run = False

    async def broken(*_: Any) -> Any:
        nonlocal reads
        reads += in_run
        raise ConnectionError("the API is away")

    monkeypatch.setattr(print_activities, "read_sb_spools", run_read)
    monkeypatch.setattr(PoolSbSpoolReads, "trays", broken)

    with forbid_bambuddy(spans, BASE):
        _, _, _, run = _dialog_and_run(native_app, model, row)

    assert run["status"] == "succeeded", run
    ((held, _),) = planned
    assert held is None
    assert reads == 1


def test_a_native_plan_warns_on_the_held_spools_grams(
    native_app: TestClient,
    model: str,
    spans: InMemorySpanExporter,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#4551: the run's low-filament warnings judge the held SB spool's grams, as the
    dialog's do. The fake model's slots weigh nothing, so the spy gives each 10 g."""
    row = lan_row(native_app, fake_lan)
    held_spool(native_app, remaining_g=4)
    planned: list[Any] = []
    gather = gather_plate_options
    planning = False
    plan = print_run.plan_run

    async def planning_spy(*args: Any, **kwargs: Any) -> Any:
        nonlocal planning
        planning = True
        try:
            result = await plan(*args, **kwargs)
        finally:
            planning = False
        planned.append(result)
        return result

    async def weighed(*args: Any, **kwargs: Any) -> Any:
        plates = await gather(*args, **kwargs)
        if not planning:
            return plates
        return [
            options.model_copy(
                update={"slots": [s.model_copy(update={"used_grams": 10.0}) for s in options.slots]}
            )
            for options in plates
        ]

    monkeypatch.setattr(print_activities, "plan_run", planning_spy)
    monkeypatch.setattr(print_run, "gather_plate_options", weighed)

    with forbid_bambuddy(spans, BASE):
        _, _, _, run = _dialog_and_run(native_app, model, row)

    assert run["status"] == "succeeded", run
    (result,) = planned
    low = [w for w in result.warnings if w.kind == "low-filament"]
    assert [w.slot_id for w in low] == [1], result.warnings
    assert "about 4 g left" in low[0].message


def test_the_preview_and_the_run_resolve_one_slice(
    native_app: TestClient,
    model: str,
    spans: InMemorySpanExporter,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
) -> None:
    """The preview and the run read the SB spools alike, so a run of the preview's
    choices resolves the held spool's own preset too and queues the preview's slice:
    the slicer runs once."""
    row = lan_row(native_app, fake_lan)
    _own_preset(native_app, held_spool(native_app))

    with forbid_bambuddy(spans, BASE):
        _, _, _, run = _dialog_and_run(native_app, model, row)

    assert run["status"] == "succeeded", run
    assert slicer.calls == 1


def test_one_plate_of_several_slices_with_only_its_own_slots(
    native_app: TestClient,
    model: str,
    spans: InMemorySpanExporter,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
) -> None:
    """#4710: for one plate the dialog sends a spool for that plate's slots only, and
    `/check` judges the request so (#1050). The background slice and the run judged every
    slot of the file instead: nothing read the output's own slots in their process, and
    the native library's copy answers none, so every colour of the file counted as used."""
    row = lan_row(native_app, fake_lan)
    held_spool(native_app)
    output = make_output(native_app, model)
    _a_colour_a_plate(native_app, output)
    body = {
        "printer": row,
        "copies": 1,
        "plate_id": 2,
        "filament_plan": {"slots": [{"slot_id": 2, "spool_id": UNTAGGED}]},
        "choices": {"nozzles": [{"size": "0.4"}], "tier": "standard"},
    }

    with forbid_bambuddy(spans, BASE):
        filaments = native_app.get(
            f"/api/v1/print/outputs/{output}/filaments",
            params={"printer": row, "plate_id": 2},
        )
        assert filaments.status_code == 200, filaments.text
        assert [slot["slot_id"] for slot in filaments.json()["slots"]] == [2]
        checked = native_app.post(f"/api/v1/print/outputs/{output}/check", json=body)
        assert checked.status_code == 200, checked.text
        assert checked.json()["errors"] == [], checked.json()
        started = native_app.post(
            f"/api/v1/print/outputs/{output}/preview-slice", json=body, headers=press()
        )
        assert started.status_code == 202, started.text
        op = follow_operation(native_app, started.json(), timeout=60, poll=0.1)
        assert op["status"] == "succeeded", op.get("error")
        assert op["result"]["plate_id"] == 2
        preview = wait_preview(native_app, output, op["result"]["job_id"])
        assert preview["status"] == "completed", preview
        run = accept_and_wait(native_app, output, body)

    assert run["status"] == "succeeded", run


def test_a_stale_report_runs_the_bambuddy_path(
    native_app: TestClient, model: str, spans: InMemorySpanExporter
) -> None:
    """Review Focus 5: a printer linked both ways, set to ``auto``, whose LAN report is
    two minutes old, prints through Bambuddy (plan 2026-10-16 Task 8's `run_path`): the
    run is not native, and the dialog's reads go to Bambuddy as they always have."""
    printers = printers_of(native_app)
    row = printers.store.create(PrinterCreate(serial="01P00FAKE000002", name="Old H2C"))
    printers.store.link_lan(
        row.id, LanLink(host="10.0.0.9", access_code="12345678"), cert_sha256="ab" * 32
    )
    printers.store.link_bambuddy(row.id, 1, by=MERGED_BY)
    printers.reports.put(row.id, {"gcode_state": "IDLE"}, datetime.now(UTC) - timedelta(minutes=2))
    settings = app_state(native_app).settings_store.load()

    route = call_in_loop(
        native_app,
        run_route,
        settings,
        printers.store,
        printers.reports,
        printer=row.id,
        printer_id=None,
    )

    assert (route.path, route.native, route.printer_id) == ("bambuddy", False, 1)
    output = make_output(native_app, model)
    with pytest.raises(BambuddyCalledError) as called, forbid_bambuddy(spans, BASE):
        native_app.get(f"/api/v1/print/outputs/{output}/choices", params={"printer": row.id})
    assert "GET /api/v1/printers/" in str(called.value)


def test_the_first_reads_open_on_the_native_row_with_bambuddy_configured(
    native_app: TestClient, model: str, spans: InMemorySpanExporter, fake_lan: FakeLan
) -> None:
    """AC1 in the browser (#4601): the dialog's first reads name no printer, and with
    ``bambuddy_url`` set (Bambuddy answering nothing) and no Settings printer they open
    on the registry row a run reaches natively, as they do with no URL, and ask
    Bambuddy nothing. A Settings printer, the configured default, still wins; when
    Bambuddy then fails, its problem names the native row to offer instead."""
    row = lan_row(native_app, fake_lan)
    output = make_output(native_app, model)
    assert app_state(native_app).settings_store.load().printer_id is None

    with forbid_bambuddy(spans, BASE):
        choices = native_app.get(f"/api/v1/print/outputs/{output}/choices")
        assert choices.status_code == 200, choices.text
        filaments = native_app.get(f"/api/v1/print/outputs/{output}/filaments")
        assert filaments.status_code == 200, filaments.text

    assert (choices.json()["printer_id"], choices.json()["lan_printers"]) == (None, [row])
    assert filaments.json()["source"] == "trays"

    # Settings' printer, a registry row linked to Bambuddy only (`configure` makes it,
    # #5167), is Bambuddy's: its reads go there. Bambuddy failing, the problem names the
    # row a run reaches natively, which the dialog then offers; asked for, it opens with
    # no Bambuddy call.
    configure(native_app, printer_id=7)
    with pytest.raises(BambuddyCalledError), forbid_bambuddy(spans, BASE):
        failed = native_app.get(f"/api/v1/print/outputs/{output}/choices")
        # The open answers when the printer read fails, but its first catalogue read is
        # shielded and goes on in the app's loop (`cached_catalogue`, #2906). Stop it
        # here, so its preset reads cannot land in the next window (#6035).
        call_in_loop(native_app, stop_refreshes)
    assert failed.status_code == 502, failed.text
    assert failed.json()["lan_printers"] == [row]
    with forbid_bambuddy(spans, BASE):
        picked = native_app.get(f"/api/v1/print/outputs/{output}/choices", params={"printer": row})
    assert picked.status_code == 200, picked.text
    assert picked.json()["lan_printers"] == [row]


def test_the_dialogs_analysis_on_the_native_row_asks_bambuddy_nothing(
    native_app: TestClient, model: str, spans: InMemorySpanExporter, fake_lan: FakeLan
) -> None:
    """The dialog's analyzers are on AC1's path (#4629): with ``bambuddy_url`` set and
    Bambuddy answering nothing, a run for the native row reads its printer from the
    registry, its trays from the LAN report and its spools from ScadBuddy's own (#6262)."""
    row = lan_row(native_app, fake_lan)
    held_spool(native_app)
    output = make_output(native_app, model)
    filaments = native_app.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})
    assert filaments.status_code == 200, filaments.text
    body = run_body(row, filaments.json())

    with forbid_bambuddy(spans, BASE):
        report = native_app.post(
            "/api/v1/analyzers/run",
            json={"target": {"output_id": output}, "request": body, "detail": "advanced"},
        )
    assert report.status_code == 200, report.text
    inputs = {row["name"]: row for row in report.json()["inputs"]}
    for name in ("printer", "filaments", "inventory"):
        assert inputs[name]["available"], inputs[name]


def test_a_quote_for_the_native_row_asks_bambuddy_nothing(
    native_app: TestClient,
    model: str,
    spans: InMemorySpanExporter,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
) -> None:
    """#4551: a slice quote names the registry `printer`, as the dialog's run does, and
    for a printer a run reaches over the LAN its background slices build no Bambuddy
    client, with ``bambuddy_url`` set."""
    row = lan_row(native_app, fake_lan)
    held_spool(native_app)
    output = make_output(native_app, model)
    filaments = native_app.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})
    assert filaments.status_code == 200, filaments.text
    dialog = {k: v for k, v in run_body(row, filaments.json()).items() if k != "copies"}
    pla, petg = price_book(native_app)
    order = create_order(native_app, create_customer(native_app)["id"])
    item = add_item(native_app, order["id"], output_id=output, quantity=1)
    slicer.sliced = sliced_plate(1, 3600, [12.5, 3.0])

    with forbid_bambuddy(spans, BASE):
        started = native_app.post(
            f"/api/v1/orders/{order['id']}/items/{item['id']}/quote",
            json={**dialog, "filaments": {"0": pla, "1": petg}},
            headers=press(),
        )
        assert started.status_code == 202, started.text
        op = follow_operation(native_app, started.json(), timeout=120, poll=0.2)

    assert op["status"] == "succeeded", op
    assert slicer.calls == 1


def _quote_body(client: TestClient, model: str, row: str) -> tuple[str, dict[str, Any]]:
    """An order item of a fresh output, and the dialog's quote request for ``row``."""
    output = make_output(client, model)
    filaments = client.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})
    assert filaments.status_code == 200, filaments.text
    dialog = {k: v for k, v in run_body(row, filaments.json()).items() if k != "copies"}
    pla, petg = price_book(client)
    order = create_order(client, create_customer(client)["id"])
    item = add_item(client, order["id"], output_id=output, quantity=1)
    path = f"/api/v1/orders/{order['id']}/items/{item['id']}/quote"
    return path, {**dialog, "filaments": {"0": pla, "1": petg}}


def test_a_native_quote_slices_with_the_held_spools_preset(
    native_app: TestClient,
    model: str,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#6262 Task 9: a quote's background slice on a native printer resolves with the SB
    spool in each tray and its presets, as the dialog's preview does, so its grams, time
    and price come from the preset the print will use: the tagged tray's spool names its
    own H2C 0.4 preset, over the tray's ``tray_info_idx``."""
    row = lan_row(native_app, fake_lan)
    _own_preset(native_app, held_spool(native_app))
    planned = _preview_plans(monkeypatch)
    path, body = _quote_body(native_app, model, row)
    slicer.sliced = sliced_plate(1, 3600, [12.5, 3.0])

    started = native_app.post(path, json=body, headers=press())
    assert started.status_code == 202, started.text
    op = follow_operation(native_app, started.json(), timeout=120, poll=0.2)

    assert op["status"] == "succeeded", op
    (run,) = planned
    presets = [ref.id for ref in run.plates[0].plan.filament_presets]
    assert presets[0] == "Generic PLA @BBL H2C", presets


def test_a_quote_naming_a_disagreeing_printer_is_refused_before_it_starts(
    native_app: TestClient, model: str, fake_lan: FakeLan
) -> None:
    """#4551 review: a registry `printer` the run would refuse beside `printer_id` is the
    quote's check's 422, as Arrange's, never a failed operation after the 202."""
    row = lan_row(native_app, fake_lan)
    path, body = _quote_body(native_app, model, row)

    refused = native_app.post(path, json={**body, "printer_id": 1}, headers=press())

    assert refused.status_code == 422, refused.text
    assert "disagreeing printer" in refused.json()["detail"]


def test_a_quote_naming_a_virtual_printer_with_no_target_is_refused_before_it_starts(
    native_app: TestClient, model: str, fake_lan: FakeLan
) -> None:
    """#4551 review, #9494: a Bambuddy virtual printer is planned on its target, so a
    quote naming one with no target is the check's 422 too."""
    row = lan_row(native_app, fake_lan)
    path, body = _quote_body(native_app, model, row)
    virtual = printers_of(native_app).store.create(
        PrinterCreate(serial="09400A391800001", name="H2C virtual", model="H2C")
    )
    with printers_of(native_app).store.pool.connection() as conn:
        conn.execute(
            "UPDATE printers SET kind = 'bambuddy_virtual', bambuddy_vp_id = 1 WHERE id = %s",
            (virtual.id,),
        )

    refused = native_app.post(path, json={**body, "printer": virtual.id}, headers=press())

    assert refused.status_code == 422, refused.text
    assert "virtual printer" in refused.json()["detail"]


def test_the_native_analysis_names_a_plan_spool_the_trays_do_not_hold(
    native_app: TestClient, model: str, spans: InMemorySpanExporter, fake_lan: FakeLan
) -> None:
    """#4634 review: a plan slot whose spool is in no tray is named, not dropped."""
    row = lan_row(native_app, fake_lan)
    held_spool(native_app)
    output = make_output(native_app, model)
    filaments = native_app.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})
    assert filaments.status_code == 200, filaments.text
    body = run_body(row, filaments.json())
    gone = tray_spool_id(3, 3)
    body["filament_plan"]["slots"][0]["spool_id"] = gone
    slot = body["filament_plan"]["slots"][0]["slot_id"]

    with forbid_bambuddy(spans, BASE):
        report = native_app.post(
            "/api/v1/analyzers/run",
            json={"target": {"output_id": output}, "request": body, "detail": "advanced"},
        )
    assert report.status_code == 200, report.text
    inputs = {row["name"]: row for row in report.json()["inputs"]}
    assert not inputs["filaments"]["available"]
    assert inputs["filaments"]["reason"] == (
        f"slot {slot}'s spool {gone} is not in the printer's trays"
    )


@pytest.mark.parametrize("native_app", [False], indirect=True, ids=["no-url"])
def test_an_analysis_naming_a_printer_the_registry_refuses_goes_on_without_it(
    native_app: TestClient, model: str, fake_lan: FakeLan
) -> None:
    """#4634 review: a named row that is gone is the printer's reason, and the analysis
    still answers on the rest."""
    lan_row(native_app, fake_lan)
    output = make_output(native_app, model)
    report = native_app.post(
        "/api/v1/analyzers/run",
        json={
            "target": {"output_id": output},
            "request": {"printer": "no-such-row"},
            "detail": "advanced",
        },
    )
    assert report.status_code == 200, report.text
    inputs = {row["name"]: row for row in report.json()["inputs"]}
    assert not inputs["printer"]["available"]
    assert "There is no printer no-such-row in the registry" in inputs["printer"]["reason"]
    assert inputs["geometry"]["available"], inputs["geometry"]


#: The app with no ``bambuddy_url`` (AC2), for `native_app`'s indirect parametrisation.
NO_BAMBUDDY = pytest.mark.parametrize("native_app", [False], indirect=True, ids=["no-url"])


def _library_dialog_and_run(client: TestClient, row: str, file_id: int) -> dict[str, Any]:
    """The library-file dialog's reads and run on ``file_id``, a native library file,
    for the registry row ``row``; the run's end."""
    base = f"/api/v1/print/library/{file_id}"
    choices = client.get(f"{base}/choices", params={"printer": row})
    assert choices.status_code == 200, choices.text
    assert row in choices.json()["lan_printers"]
    filaments = client.get(f"{base}/filaments", params={"printer": row})
    assert filaments.status_code == 200, filaments.text
    assert filaments.json()["source"] == "trays"
    body = run_body(row, filaments.json())
    checked = client.post(f"{base}/check", json=body)
    assert checked.status_code == 200, checked.text
    assert checked.json()["errors"] == [], checked.json()
    started = client.post(f"{base}/run", json=body, headers=press())
    assert started.status_code == 202, started.text
    run = follow_run(client, started.json()["id"], timeout=120)
    progress = client.get(f"{base}/progress")
    assert progress.status_code == 200, progress.text
    return run


@NO_BAMBUDDY
@pytest.mark.parametrize("bambuddy_printer_id", [None, 1], ids=["lan-only", "both-links"])
def test_a_native_run_without_bambuddy(
    native_app: TestClient,
    model: str,
    spans: InMemorySpanExporter,
    fake_lan: FakeLan,
    slicer: FakeSlicer,
    bambuddy_printer_id: int | None,
) -> None:
    """AC2: no ``bambuddy_url``, and the output's dialog, its background slice, the run,
    the follow, the printers read and the native destinations all answer; then the
    run's copy, a native library file, is opened and printed from the library dialog.
    A client built anywhere on the way is `client_for`'s 409, which fails the read or
    the run. A row that also links a Bambuddy printer is native all the same."""
    row = lan_row(native_app, fake_lan, bambuddy_printer_id=bambuddy_printer_id)
    held_spool(native_app)

    with forbid_bambuddy(spans, BASE):
        output, choices, filaments, run = _dialog_and_run(native_app, model, row)
        assert run["status"] == "succeeded", run
        progress = follow_until_settled(native_app, output)
        now = native_app.get("/api/v1/print/printers/now")
        assert now.status_code == 200, now.text
        projects = native_app.get("/api/v1/print/projects", params={"native": "true"})
        assert projects.status_code == 200, projects.text
        library_run = _library_dialog_and_run(native_app, row, run["result"]["library_file_id"])

    assert (progress["route"], progress["stage"]) == ("lan", "done"), progress
    assert row in choices["lan_printers"]
    assert filaments["source"] == "trays"
    assert run["result"]["path"] == "native"
    assert library_run["status"] == "succeeded", library_run
    assert library_run["result"]["path"] == "native"


@NO_BAMBUDDY
def test_a_sliced_library_file_prints_natively_without_bambuddy(
    native_app: TestClient, fake_lan: FakeLan, spans: InMemorySpanExporter, tmp_path: Path
) -> None:
    """A native library file sliced already (#2671), printed over the LAN: the plan
    starts the file as it is from the native library, with the trays as its choices,
    and builds no Bambuddy client (`print_run._plan_sliced`)."""
    row = lan_row(native_app, fake_lan)
    held_spool(native_app)
    path = tmp_path / "plug.gcode.3mf"
    path.write_bytes(sliced_plate(1, 3600, [12.5]))
    sliced = _upload(native_app, path)
    assert is_native_id(sliced.id)

    with forbid_bambuddy(spans, BASE):
        run = _library_dialog_and_run(native_app, row, sliced.id)

    assert run["status"] == "succeeded", run
    assert run["result"]["path"] == "native"
    assert run["result"]["library_file_id"] == sliced.id


@NO_BAMBUDDY
def test_an_h3cs_sliced_file_prints_from_its_slots(
    native_app: TestClient, fake_lan: FakeLan, tmp_path: Path
) -> None:
    """#10333: the printer gets each filament's AMS-3H slot. A slot whose hotend is not the
    one the file was sliced for holds Print in the check, and the run is refused before it
    is recorded (#11791)."""
    h3c_state(fake_lan.printer.state, p5="HH01 0.4")
    row = lan_row(native_app, fake_lan, model="H3C")
    path = tmp_path / "two.gcode.3mf"
    path.write_bytes(h3c_3mf())
    base = f"/api/v1/print/library/{_upload(native_app, path).id}"

    def body(*slots: int) -> dict[str, Any]:
        plan = [
            {"slot_id": number, "spool_id": tray_spool_id(32, slot)}
            for number, slot in enumerate(slots, start=1)
        ]
        return {
            "printer": row,
            "copies": 1,
            "filament_plan": {"slots": plan},
            "choices": {"nozzles": [{"size": "0.4"}], "tier": "standard"},
        }

    def refusal(*slots: int) -> str | None:
        checked = native_app.post(f"{base}/check", json=body(*slots))
        assert checked.status_code == 200, checked.text
        assert checked.json()["errors"] == [], checked.text
        said: str | None = checked.json()["start_refusal"]
        return said

    wrong = (
        "AMS-3H slot 2 feeds a 0.4 mm Standard hotend, and filament 2 is sliced for"
        " 0.4 mm High Flow."
    )
    assert refusal(0, 4) is None
    assert refusal(0, 1) == wrong
    assert refusal(0) == "Filament 2 has no AMS slot chosen."

    refused = native_app.post(f"{base}/run", json=body(0, 1), headers=press())
    assert refused.status_code == 422, refused.text
    assert refused.json()["detail"] == wrong
    assert fake_lan.project_files() == []

    right = native_app.post(f"{base}/run", json=body(0, 4), headers=press())
    assert right.status_code == 202, right.text
    assert follow_run(native_app, right.json()["id"])["status"] == "succeeded"
    [sent] = fake_lan.project_files()
    assert sent["ams_mapping"] == [28, 32]
    assert sent["ams_mapping2"] == [{"ams_id": 32, "slot_id": 0}, {"ams_id": 32, "slot_id": 4}]


@NO_BAMBUDDY
def test_an_sb_spool_in_a_wrong_h3c_slot_refuses_a_sliced_files_run(
    native_app: TestClient, fake_lan: FakeLan, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11972: the run judges an SB spool by the tray that holds it, as the dialog's check
    does, before it is recorded. A check that cannot read the trays judges the trays chosen
    alone, and does not fail: the start judges the spool's."""
    h3c_state(fake_lan.printer.state, p5="HH01 0.4")
    fake_lan.printer.state["ams"]["ams"][0]["tray"][1]["tray_uuid"] = TAGGED_UUID
    row = lan_row(native_app, fake_lan, model="H3C")
    spool = held_spool(native_app)
    path = tmp_path / "two.gcode.3mf"
    path.write_bytes(h3c_3mf())
    base = f"/api/v1/print/library/{_upload(native_app, path).id}"
    slots = [
        {"slot_id": 1, "spool_id": tray_spool_id(32, 0)},
        {"slot_id": 2, "spool_id": spool.number},
    ]
    body = {
        "printer": row,
        "copies": 1,
        "filament_plan": {"slots": slots, "ids": "sb"},
        "choices": {"nozzles": [{"size": "0.4"}], "tier": "standard"},
    }
    wrong = (
        "AMS-3H slot 2 feeds a 0.4 mm Standard hotend, and filament 2 is sliced for"
        " 0.4 mm High Flow."
    )

    checked = native_app.post(f"{base}/check", json=body)
    assert checked.status_code == 200, checked.text
    assert checked.json()["start_refusal"] == wrong
    refused = native_app.post(f"{base}/run", json=body, headers=press())
    assert refused.status_code == 422, refused.text
    assert refused.json()["detail"] == wrong
    assert fake_lan.project_files() == []

    async def broken(*_: Any) -> Any:
        raise ConnectionError("Postgres is away")

    monkeypatch.setattr("scadbuddy.filament.inventory.route_trays", broken)
    checked = native_app.post(f"{base}/check", json=body)
    assert checked.status_code == 200, checked.text
    assert (checked.json()["errors"], checked.json()["start_refusal"]) == ([], None)
    slots[1]["spool_id"] = tray_spool_id(32, 1)
    checked = native_app.post(f"{base}/check", json=body)
    assert checked.json()["start_refusal"] == wrong


@NO_BAMBUDDY
def test_the_dialog_reads_answer_without_bambuddy(
    native_app: TestClient, model: str, fake_lan: FakeLan
) -> None:
    """AC2: with no ``bambuddy_url``, an output never printed has no progress (not a
    409); the dialog's first reads, which name no printer, open on the registry row a
    run reaches natively (`opening_route`); and a check naming no printer has nothing
    to judge."""
    row = lan_row(native_app, fake_lan)
    output = make_output(native_app, model)
    progress = native_app.get(f"/api/v1/print/outputs/{output}/progress")
    assert progress.status_code == 200, progress.text
    assert progress.json() is None
    choices = native_app.get(f"/api/v1/print/outputs/{output}/choices")
    assert choices.status_code == 200, choices.text
    assert (choices.json()["printer_id"], choices.json()["lan_printers"]) == (None, [row])
    filaments = native_app.get(f"/api/v1/print/outputs/{output}/filaments")
    assert filaments.status_code == 200, filaments.text
    assert filaments.json()["source"] == "trays"
    # The check judges the body alone; one naming no printer has nothing to judge.
    checked = native_app.post(
        f"/api/v1/print/outputs/{output}/check",
        json={
            "copies": 1,
            "filament_plan": {"slots": []},
            "choices": {"nozzles": [{"size": "0.4"}], "tier": "standard"},
        },
    )
    assert checked.status_code == 200, checked.text


@NO_BAMBUDDY
def test_a_lan_only_printer_opens_on_its_remembered_plate(
    native_app: TestClient, model: str, fake_lan: FakeLan, spans: InMemorySpanExporter
) -> None:
    """#4971: the plate is remembered by the registry printer, so a LAN-only printer's
    dialog opens on the plate it last printed on, and asks Bambuddy nothing."""
    row = lan_row(native_app, fake_lan)
    output = make_output(native_app, model)
    with forbid_bambuddy(spans, BASE):
        put = native_app.put(
            f"/api/v1/print/printers/{row}/bed-type", json={"bed_type": "Textured PEI Plate"}
        )
        assert put.status_code == 200, put.text
        choices = native_app.get(f"/api/v1/print/outputs/{output}/choices")
    assert put.json() == {"printer_id": None, "printer": row, "bed_type": "Textured PEI Plate"}
    assert choices.status_code == 200, choices.text
    assert choices.json()["bed_type"] == "Textured PEI Plate"


@NO_BAMBUDDY
def test_a_lan_only_printers_remembered_choices_open_its_dialog(
    native_app: TestClient, model: str, fake_lan: FakeLan, spans: InMemorySpanExporter
) -> None:
    """#4971 part 2: the subject's remembered printer, the default printer and the rack
    algorithm reach a LAN-only printer by its registry id, asking Bambuddy nothing."""
    row = lan_row(native_app, fake_lan)
    other = native_app.post("/api/v1/printers", json={"serial": "0938AB000000041", "name": "B"})
    assert other.status_code == 201, other.text
    output = make_output(native_app, model)
    with forbid_bambuddy(spans, BASE):
        assert (
            native_app.put(
                f"/api/v1/print/printers/{row}/rack-algorithm", json={"algorithm": "newest_first"}
            ).status_code
            == 200
        )
        assert (
            native_app.put(
                "/api/v1/settings", json={"default_printer": other.json()["id"]}
            ).status_code
            == 200
        )
        assert (
            native_app.put(
                f"/api/v1/print/models/{model}/choices", json={"printer": row}
            ).status_code
            == 200
        )
        choices = native_app.get(f"/api/v1/print/outputs/{output}/choices")
    assert choices.status_code == 200, choices.text
    assert choices.json()["model_choices"]["printer"] == row
    assert choices.json()["rack_algorithm"] == "newest_first"


@NO_BAMBUDDY
def test_a_library_check_naming_no_printer_answers_without_bambuddy(
    native_app: TestClient, tmp_path: Path
) -> None:
    """AC2: a native library file's check that names no printer judges nothing, and
    reads the file from the native library with no client (`post_library_check`)."""
    plug = _upload(native_app, _one_colour(tmp_path / "plug.3mf"))
    checked = native_app.post(
        f"/api/v1/print/library/{plug.id}/check",
        json={
            "copies": 1,
            "filament_plan": {"slots": []},
            "choices": {"nozzles": [{"size": "0.4"}], "tier": "standard"},
        },
    )
    assert checked.status_code == 200, checked.text
    assert checked.json()["errors"] == [], checked.json()


@NO_BAMBUDDY
@pytest.mark.parametrize(
    "path",
    ["/api/v1/print/printers/1/camera", "/api/v1/farm/stats", "/api/v1/print/projects"],
    ids=["camera", "stats", "projects"],
)
def test_bambuddy_only_routes_still_say_why(native_app: TestClient, path: str) -> None:
    """A route that is Bambuddy's by nature keeps `client_for`'s 409 naming Settings."""
    response = native_app.get(path)
    assert response.status_code == 409, response.text
    assert "set one in Settings" in response.json()["detail"]
