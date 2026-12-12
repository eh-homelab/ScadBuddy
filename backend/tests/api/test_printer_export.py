"""`GET /print/outputs/{id}/printer.3mf` (#10164): an output as the Bambu Studio project
a print of it would slice, with its presets packaged; and the same file as an operation
to follow, `POST /print/outputs/{id}/printer-export` (#10194)."""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import os
import re
import subprocess
import threading
import time
import zipfile
from collections.abc import AsyncGenerator, Iterator, Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, cast
from xml.etree import ElementTree as ET

import httpx
import pytest
import respx
import trimesh
from fastapi.testclient import TestClient

from scadbuddy.api import printing
from scadbuddy.bambuddy import printer_export as export_module
from scadbuddy.bambuddy import send
from scadbuddy.bambuddy.dispatch import SlicePlan
from scadbuddy.bambuddy.models import PresetRef
from scadbuddy.bambuddy.print_run import PlatePlan
from scadbuddy.bambuddy.printer_export import _own_colours, listed_filaments, project_plan
from scadbuddy.core.settings import Settings
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.printer_export.files import LOCAL_MAX_AGE, OUTPUT_META, ExportFiles
from scadbuddy.render import repair as repair_module
from scadbuddy.render.bambu3mf import (
    MAX_SETTINGS_BYTES,
    MODEL_SETTINGS_NAME,
    PLATE_GAP,
    PROJECT_SETTINGS_NAME,
    ArchiveTooLargeError,
    PlateParts,
    plate_columns,
    plates_of,
    write_plates_3mf,
)
from scadbuddy.render.repair import RepairReport, repaired_3mf
from scadbuddy.render.split import ColourPart
from scadbuddy.slicing.project import MAX_PROJECT_FILAMENTS
from scadbuddy.store.content import ContentStore
from scadbuddy.store.content_models import BlobRef, BlobStat
from scadbuddy.workflows.commands import start_command
from tests.api.conftest import follow_operation
from tests.api.test_print_filaments import prepared
from tests.api.test_print_run_choices import run_routes
from tests.api.test_send import API, upload_route
from tests.conftest import SLICER_PROFILES_DIR, TEST_ANSWER_DEADLINE
from tests.support.fake_lan import FakeLan, needs_fake_lan
from tests.support.native_app import dialog_profiles, held_spool, lan_row, native_settings
from tests.support.native_app import fake_lan as fake_lan  # the fixtures, shared
from tests.support.native_app import kek_file as kek_file
from tests.support.native_app import native_app as native_app
from tests.support.native_app import two_colours as two_colours
from tests.support.saved_outputs import rewrite_model

pytestmark = [
    pytest.mark.requires_postgres,
    pytest.mark.requires_temporal,
    pytest.mark.usefixtures("recorded_sb_spools"),
]


def _fake_lan(test: Any) -> Any:
    for mark in needs_fake_lan:
        test = mark(test)
    return test


#: The copy a run would upload: the export must never ask for it.
COPY = 41


@pytest.fixture
def bambuddy() -> Iterator[respx.MockRouter]:
    """Bambuddy as the dialog and the run read it. Loopback (moto's S3) passes through."""
    with respx.mock as router:
        router.route(host="127.0.0.1").pass_through()
        run_routes()
        yield router


@pytest.fixture
def client(
    model: str,
    settings: Settings,
    s3: S3Settings,
    kek_file: Path,
    tmp_path: Path,
    bambuddy: respx.MockRouter,
) -> Iterator[TestClient]:
    profiles = _with_h2c_extruders(_with_petg(dialog_profiles(tmp_path / "profiles")))
    with TestClient(create_app(native_settings(settings, s3, kek_file, profiles))) as opened:
        yield opened


#: The preset the recorded inventory's PETG spools name for the H2C.
PETG = "Bambu PETG Basic @BBL H2C 0.4 nozzle"


def _with_petg(root: Path) -> Path:
    """``root`` with :data:`PETG`, as the image's tree has it."""
    doc = {
        "type": "filament",
        "name": PETG,
        "inherits": "fdm_filament_root",
        "from": "system",
        "instantiation": "true",
        "setting_id": "GFSG00_99",
        "filament_id": "GFG00",
        "filament_type": ["PETG"],
        "compatible_printers": ["Bambu Lab H2C 0.4 nozzle"],
    }
    (root / "BBL" / "filament" / f"{PETG}.json").write_text(json.dumps(doc))
    vendor_file = root / "BBL.json"
    vendor = json.loads(vendor_file.read_text())
    vendor["filament_list"].append({"name": PETG, "sub_path": f"filament/{PETG}.json"})
    vendor_file.write_text(json.dumps(vendor))
    return root


#: What BBL's ``Bambu Lab H2C 0.4 nozzle`` states of its extruders: the slicer's first is
#: the left, and the right has the rack's six positions.
H2C_EXTRUDERS = {
    "nozzle_diameter": ["0.4", "0.4"],
    "extruder_max_nozzle_count": ["1", "6"],
    "physical_extruder_map": ["1", "0"],
}


def _with_h2c_extruders(root: Path) -> Path:
    """``root`` with the H2C's printer preset stating :data:`H2C_EXTRUDERS`."""
    machine = root / "BBL" / "machine" / "Bambu Lab H2C 0.4 nozzle.json"
    machine.write_text(json.dumps({**json.loads(machine.read_text()), **H2C_EXTRUDERS}))
    return root


def _config(payload: bytes) -> dict[str, Any]:
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        config: dict[str, Any] = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    return config


def test_the_export_packages_the_presets_a_print_would_slice_with(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload = upload_route(COPY)

    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "model/3mf"
    assert response.headers["content-disposition"].endswith('-printer.3mf"')
    config = _config(response.content)
    # The presets the test tree resolves the dialog's opening choices to.
    assert config["printer_settings_id"] == "Bambu Lab H2C 0.4 nozzle"
    assert config["print_settings_id"] == "0.20mm Standard @BBL H2C"
    assert config["filament_settings_id"] == ["Bambu PLA Basic @BBL H2C"]
    assert len(config["filament_settings_id"]) == len(config["filament_colour"])
    assert (config["name"], config["from"]) == ("project_settings", "project")
    # Nothing went into a library for it.
    assert not upload.called


def test_the_export_repairs_the_mesh_when_the_model_remembers_it(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10166: the export is the file a print would slice, so it takes the model's
    remembered "Repair the mesh" choice, and no repair runs without it."""
    repaired: list[int] = []

    def spy(payload: bytes) -> tuple[bytes, RepairReport]:
        repaired.append(len(payload))
        return repaired_3mf(payload)

    elsewhere = repair_module.repaired

    async def spy_elsewhere(payload: bytes) -> tuple[bytes, RepairReport]:
        repaired.append(len(payload))
        return await elsewhere(payload)

    # The repair runs in the layout's thread, or where the process's repairs run
    # (`render/repair.py` `repairer`, #10190): the export asks for it once either way.
    monkeypatch.setattr(send, "repaired_3mf", spy)
    monkeypatch.setattr(send, "mesh_repaired", spy_elsewhere)
    output_id = prepared(client, model)
    upload_route(COPY)

    assert client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf").status_code == 200
    assert repaired == []

    remembered = client.put(f"/api/v1/print/models/{model}/choices", json={"repair_mesh": True})
    assert remembered.status_code == 200, remembered.text
    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 200, response.text
    assert len(repaired) == 1
    assert _config(response.content)["from"] == "project"


def test_the_plain_download_stays_the_saved_file(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)
    before = client.get(f"/api/v1/outputs/{output_id}/model.3mf").content

    assert client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf").status_code == 200

    assert client.get(f"/api/v1/outputs/{output_id}/model.3mf").content == before
    assert _config(before).get("from") != "project"


def test_the_models_remembered_overrides_are_changes_to_the_system_process(
    client: TestClient, model: str, bambuddy: respx.MockRouter
) -> None:
    output_id = prepared(client, model)
    # On Bambuddy's path the overrides are checked against the process preset's values,
    # for warnings only (`test_print_run_choices.py`).
    bambuddy.get(f"{API}/slicer/preset-values").mock(
        return_value=httpx.Response(200, json={"resolved": True, "values": {}})
    )
    remembered = client.put(
        f"/api/v1/print/models/{model}/choices",
        json={"process_overrides": {"sparse_infill_density": "20%"}},
    )
    assert remembered.status_code == 200, remembered.text

    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 200, response.text
    config = _config(response.content)
    assert config["sparse_infill_density"] == "20%"
    # The process's changes come first in the list.
    assert "sparse_infill_density" in config["different_settings_to_system"][0].split(";")


def test_a_3mf_that_cannot_be_read_is_refused_before_bambuddy_is_asked(
    client: TestClient, model: str, bambuddy: respx.MockRouter
) -> None:
    output_id = prepared(client, model)
    rewrite_model(client, output_id, lambda path: path.write_bytes(b"not a zip"))
    bambuddy.calls.reset()

    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 422, response.text
    assert "cannot be read" in response.json()["detail"]
    assert not [call for call in bambuddy.calls if call.request.url.host != "127.0.0.1"]


def test_an_unknown_output_is_a_404(client: TestClient) -> None:
    assert client.get("/api/v1/print/outputs/" + "0" * 32 + "/printer.3mf").status_code == 404


@pytest.mark.parametrize("native_app", [False], indirect=True, ids=["no-url"])
@_fake_lan
def test_the_export_needs_no_bambuddy(
    native_app: TestClient, model: str, fake_lan: FakeLan
) -> None:
    """With no Bambuddy configured: the printer's own trays fill the slots."""
    row = lan_row(native_app, fake_lan)
    held_spool(native_app)
    output_id = prepared(native_app, model)

    response = native_app.get(
        f"/api/v1/print/outputs/{output_id}/printer.3mf", params={"printer": row}
    )

    assert response.status_code == 200, response.text
    config = _config(response.content)
    assert config["printer_settings_id"] == "Bambu Lab H2C 0.4 nozzle"
    assert len(config["filament_settings_id"]) == len(config["filament_colour"]) == 2
    assert "ScadBuddy" not in config["filament_settings_id"]


#: The keys that state the printer's own nozzles and AMS units (#10229).
PRINTER_KEYS = (
    "extruder_nozzle_stats",
    "extruder_nozzle_stats_new",
    "extruder_nozzle_count",
    "extruder_nozzle_slot",
    "extruder_nozzle_diameter",
    "extruder_nozzle_volume_type",
    "multi_nozzle_diameter_mode",
    "extruder_ams_count",
    "has_filament_switcher",
)


def test_the_export_states_the_printers_nozzles_and_ams_units(
    client: TestClient, model: str
) -> None:
    """#10229: the recorded H2C (`tests/bambuddy/test_machine_state.py`), as Bambu
    Studio states a printer it synced with, so its Nozzle panel shows both sides."""
    output_id = prepared(client, model)
    upload_route(COPY)

    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 200, response.text
    config = _config(response.content)
    assert config["extruder_nozzle_count"] == ["1", "6"]
    assert config["extruder_nozzle_slot"] == ["0", "1", "2", "3", "4", "5", "6"]
    assert config["extruder_nozzle_diameter"] == ["0.4", "0.2", "0.4", "0.4", "0.4", "0.4", "0.4"]
    assert config["extruder_nozzle_volume_type"][:2] == ["High Flow", "Standard"]
    assert config["extruder_nozzle_stats"] == ["High Flow#1", "Standard#3|High Flow#2"]
    assert config["extruder_nozzle_stats_new"] == config["extruder_nozzle_stats"]
    assert config["extruder_ams_count"] == ["1#1|4#1", "1#0|4#2"]
    assert config["has_filament_switcher"] == "1"


def _plate_metadata(payload: bytes) -> list[dict[str, str]]:
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        root = ET.fromstring(archive.read(MODEL_SETTINGS_NAME))
    return [
        {entry.get("key", ""): entry.get("value", "") for entry in plate.findall("metadata")}
        for plate in root.iter("plate")
    ]


def test_each_plate_of_the_export_states_the_projects_filament_map(
    client: TestClient, model: str
) -> None:
    """#10229: as each plate of a project that Bambu Studio saved does."""
    output_id = _plated(client, model, [[1], [2]], [9, 10])

    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 200, response.text
    config = _config(response.content)
    plates = _plate_metadata(response.content)
    assert len(plates) == 2
    for plate in plates:
        assert plate["filament_map_mode"] == config["filament_map_mode"]
        assert plate["filament_maps"].split() == config["filament_map"]
        assert plate.get("filament_volume_maps", "").split() == config.get(
            "filament_volume_map", []
        )


def test_the_file_a_print_slices_keeps_its_own_nozzle_stats(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10229: the printer's state is written into the download only. The laid-out copy
    is the file a print slices (`send.laid_out_for`), and it states the stats that steer
    the slicer's grouping and none of the other keys."""
    laid: list[tuple[send.Target, bytes]] = []
    lay_out = send.laid_out_for

    async def spy(payload: bytes, target: send.Target) -> bytes:
        copy = await lay_out(payload, target)
        laid.append((target, copy))
        return copy

    monkeypatch.setattr(export_module, "laid_out_for", spy)
    output_id = prepared(client, model)
    upload_route(COPY)

    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 200, response.text
    [(target, copy)] = laid
    sliced = _config(copy)
    assert target.nozzle_stats is not None
    assert sliced["extruder_nozzle_stats"] == list(target.nozzle_stats)
    assert sliced["extruder_nozzle_stats_new"] == list(target.nozzle_stats)
    assert [key for key in PRINTER_KEYS if key in sliced] == [
        "extruder_nozzle_stats",
        "extruder_nozzle_stats_new",
    ]
    assert _config(response.content)["extruder_nozzle_stats"] != sliced["extruder_nozzle_stats"]


def test_a_printer_whose_status_cannot_be_read_keeps_what_the_file_states(
    client: TestClient, model: str, bambuddy: respx.MockRouter
) -> None:
    output_id = prepared(client, model)
    upload_route(COPY)
    bambuddy.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(503))

    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 200, response.text
    config = _config(response.content)
    assert "extruder_nozzle_count" not in config and "extruder_ams_count" not in config


def _plain(response: httpx.Response) -> str:
    """The whole answer's text, checked for pydantic's own wording."""
    text = response.text
    for internal in ("ValidationError", "PrintRunRequest", "pydantic", "type=", "input_value"):
        assert internal not in text, text
    return text


@pytest.mark.parametrize("printer", ["H2C", "no-such-printer-e2e", "1234"])
def test_a_printer_that_is_not_a_uuid_is_a_422_that_names_the_parameter(
    client: TestClient, model: str, printer: str
) -> None:
    """#10193: it was a 500 with the text of `PrintRunRequest`'s validation error."""
    output_id = prepared(client, model)

    response = client.get(
        f"/api/v1/print/outputs/{output_id}/printer.3mf", params={"printer": printer}
    )

    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert "`printer`" in detail and printer in detail
    _plain(response)


def test_the_uuid_of_no_printer_is_a_404_that_says_so(
    client: TestClient, model: str, bambuddy: respx.MockRouter
) -> None:
    """#10193: it was planned on Bambuddy's configured printer, whose refusal (a
    filament preset) said nothing of the printer asked for."""
    output_id = prepared(client, model)
    bambuddy.calls.reset()
    unknown = "00000000-0000-4000-8000-000000000000"

    response = client.get(
        f"/api/v1/print/outputs/{output_id}/printer.3mf", params={"printer": unknown}
    )

    assert response.status_code == 404, response.text
    assert response.json()["detail"].startswith(f"There is no printer {unknown}")
    _plain(response)
    # Refused before anything is read of Bambuddy.
    assert not [call for call in bambuddy.calls if call.request.url.host != "127.0.0.1"]


def test_an_unknown_printer_is_named_in_the_registrys_spelling_of_its_id(
    client: TestClient, model: str
) -> None:
    """The registry keys a row by one spelling of its id, and the route reads the
    query's value as that spelling, so upper case names the same printer."""
    output_id = prepared(client, model)

    response = client.get(
        f"/api/v1/print/outputs/{output_id}/printer.3mf",
        params={"printer": "ABCDEF00-0000-4000-8000-000000000000"},
    )

    assert response.status_code == 404, response.text
    assert "abcdef00-0000-4000-8000-000000000000" in response.json()["detail"]


def test_a_bambuddy_printer_id_that_is_not_a_number_is_a_422_that_names_the_parameter(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)

    response = client.get(
        f"/api/v1/print/outputs/{output_id}/printer.3mf", params={"printer_id": "abc"}
    )

    assert response.status_code == 422, response.text
    assert ["query", "printer_id"] in [error["loc"] for error in response.json()["errors"]]
    _plain(response)


def test_a_malformed_printer_is_refused_whatever_the_output(client: TestClient) -> None:
    response = client.get(
        "/api/v1/print/outputs/" + "0" * 32 + "/printer.3mf", params={"printer": "H2C"}
    )

    assert response.status_code == 422, response.text


def test_a_bambuddy_printer_bambuddy_does_not_have_is_a_404_that_names_it(
    client: TestClient, model: str, bambuddy: respx.MockRouter
) -> None:
    output_id = prepared(client, model)
    bambuddy.get(url__regex=rf"{API}/printers/99999(/.*)?$").mock(
        return_value=httpx.Response(404, json={"detail": "Printer not found"})
    )

    response = client.get(
        f"/api/v1/print/outputs/{output_id}/printer.3mf", params={"printer_id": 99999}
    )

    assert response.status_code == 404, response.text
    assert "printer 99999" in response.json()["detail"]
    _plain(response)


# ── #10171: an output of several plates ───────────────────────────────────────

#: The recorded inventory's spools whose presets the test tree holds
#: (`inventory-spools.json`), by number, with their colours: two PETG, then four PLA.
SPOOL_COLOURS = {
    9: "#688197",
    10: "#0086D6",
    2: "#F5547C",
    3: "#EC008C",
    1: "#3F8E43",
    4: "#C12E1F",
}
PLA = "Bambu PLA Basic @BBL H2C"
#: Ten slots' spools. The colour match alone gives a slot a loaded spool once, which is
#: too few for ten slots, so the model remembers these.
TEN_SPOOLS = [9, 10, 2, 3, 1, 4, 9, 10, 2, 3]


def _slot_colour(slot: int, spool: int) -> str:
    """A colour for the 3MF's ``slot``: its spool's, moved a little by the slot's number
    so no two slots state the same one. The dialog keeps a remembered spool whose colour
    is near the slot's."""
    base = SPOOL_COLOURS[spool]
    return f"{base[:5]}{min(int(base[5:], 16) + slot, 255):02X}"


def _write_plates(path: Path, slots: Sequence[Sequence[int]], colours: Sequence[str]) -> None:
    """A ScadBuddy 3MF with one plate per entry of ``slots``, one piece per slot the
    plate names, written by the render's own writer."""
    plates = []
    for used in slots:
        parts = []
        for at, slot in enumerate(used):
            piece = trimesh.creation.box(extents=(20, 20, 5))
            piece.apply_translation((at * 30, 0, 2.5))
            parts.append(ColourPart(slot - 1, f"Piece {slot}", colours[slot - 1], piece))
        plates.append(PlateParts(tuple(parts), tuple(used), objects=tuple(range(1, len(used) + 1))))
    write_plates_3mf(plates, colours, path, thumbnails=None)


def _plated(
    client: TestClient,
    model: str,
    slots: Sequence[Sequence[int]],
    spools: Sequence[int],
    *,
    remembered: bool = True,
) -> str:
    """An output of those plates, each slot near the colour of its spool of ``spools``.
    ``remembered``: the model remembers that spool for each slot, as after a print."""
    colours = [_slot_colour(slot, spool) for slot, spool in enumerate(spools, start=1)]
    output_id = prepared(client, model)
    rewrite_model(client, output_id, lambda path: _write_plates(path, slots, colours))
    upload_route(COPY)
    if remembered:
        plan = [{"slot_id": slot, "spool_id": spool} for slot, spool in enumerate(spools, start=1)]
        kept = client.put(f"/api/v1/print/models/{model}/choices", json={"filament_plan": plan})
        assert kept.status_code == 200, kept.text
    return output_id


def _per_filament(config: dict[str, Any], profiles: Path) -> dict[str, list[str]]:
    """Each option of ``config`` that the filament presets' root states: the options
    Bambu Studio joins per filament (`PresetBundle::full_fff_config` walks the
    filament preset's own keys)."""
    root = json.loads((profiles / "BBL" / "filament" / "fdm_filament_root.json").read_text())
    return {key: config[key] for key in root if isinstance(config.get(key), list)}


def _colours(config: dict[str, Any]) -> list[str]:
    return [colour.upper()[:7] for colour in config["filament_colour"]]


def test_every_filament_of_a_ten_plate_output_has_its_presets(
    client: TestClient, model: str, tmp_path: Path
) -> None:
    """#10171: ten plates, one colour each. The export was planned as a print of plate 1,
    so the project held one filament's presets under ten colours, which Bambu Studio
    refuses (`filament_variant_lengths_valid`, PrintConfig.cpp, v02.09.02.62) and then
    loads as geometry only: one plate, the pieces at their plate-grid places."""
    output_id = _plated(client, model, [[slot] for slot in range(1, 11)], TEN_SPOOLS)

    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 200, response.text
    config = _config(response.content)
    # Each slot's own spool's colour and preset, never a padded slot's.
    assert _colours(config) == [SPOOL_COLOURS[spool] for spool in TEN_SPOOLS]
    filaments = len(TEN_SPOOLS)
    assert config["filament_settings_id"] == [
        PETG if spool in (9, 10) else PLA for spool in TEN_SPOOLS
    ]
    assert len(config["filament_ids"]) == filaments
    # One group of values per filament, of every option a filament preset states.
    assert [int(value) for value in config["filament_self_index"]] == list(range(1, 11))
    for key, values in _per_filament(config, tmp_path / "profiles").items():
        assert len(values) == filaments, key
    # The process, each filament, the printer (`PresetBundle::full_fff_config`).
    assert len(config["different_settings_to_system"]) == filaments + 2
    assert len(config["filament_map"]) == filaments


def test_a_ten_plate_export_keeps_every_plate(client: TestClient, model: str) -> None:
    """What Bambu Studio rebuilds the plates from (`_BBS_3MF_Importer`, bbs_3mf.cpp:
    each `<plate>` of `model_settings.config` with its `plater_id` and the
    `model_instance` entries that name an object of the model by `object_id`)."""
    output_id = _plated(client, model, [[slot] for slot in range(1, 11)], TEN_SPOOLS)

    payload = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf").content

    entries = plates_of(io.BytesIO(payload))
    assert [entry.index for entry in entries] == list(range(1, 11))
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = archive.read(MODEL_SETTINGS_NAME).decode()
        model_xml = archive.read("3D/3dmodel.model").decode()
    assert settings.count("<model_instance>") == 10
    assert 'name="Application">BambuStudio-' in model_xml


def test_a_slot_only_a_later_plate_prints_takes_its_own_spool(
    client: TestClient, model: str
) -> None:
    """Plate 1 prints slot 1 (a PLA spool) and plate 2 slot 2 (a PETG spool): slot 2
    has its own colour and preset, not the padding of plate 1's plan."""
    output_id = _plated(client, model, [[1], [2]], [2, 10])

    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 200, response.text
    config = _config(response.content)
    assert _colours(config) == [SPOOL_COLOURS[2], SPOOL_COLOURS[10]]
    assert config["filament_settings_id"] == [PLA, PETG]
    assert len(config["different_settings_to_system"]) == 4


def test_a_slot_takes_the_plan_of_the_plate_that_prints_it(client: TestClient, model: str) -> None:
    """Plate 1 prints slots 1 and 3 (PLA spools) and plate 2 slot 2 (a PETG spool).
    Plate 1's plan reaches slot 2 as padding; slot 2 takes plate 2's plan, which
    prints it."""
    output_id = _plated(client, model, [[1, 3], [2]], [2, 10, 3])

    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 200, response.text
    config = _config(response.content)
    assert config["filament_settings_id"] == [PLA, PETG, PLA]
    assert _colours(config) == [SPOOL_COLOURS[spool] for spool in (2, 10, 3)]


def test_a_slot_only_a_later_plate_prints_with_no_spool_is_the_prints_refusal(
    client: TestClient, model: str
) -> None:
    """Nothing remembered: the colour match runs out of loaded spools, so some slot that
    only a later plate prints has none. The export refuses as a print of every plate
    does, and writes no project with a padded slot."""
    output_id = _plated(
        client, model, [[slot] for slot in range(1, 11)], TEN_SPOOLS, remembered=False
    )

    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 422, response.text
    refused = re.findall(
        r"Plate (\d+): Slot (\d+) has no spool chosen\.", response.json()["detail"]
    )
    assert refused, response.text
    assert all(plate == slot and int(plate) > 1 for plate, slot in refused)


def test_one_plate_of_several_colours_has_one_preset_per_filament(
    client: TestClient, model: str
) -> None:
    """One plate, three colours (a PLA spool between two PETG spools)."""
    output_id = _plated(client, model, [[1, 2, 3]], [9, 2, 10])

    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 200, response.text
    config = _config(response.content)
    assert config["filament_settings_id"] == [PETG, PLA, PETG]
    assert _colours(config) == [SPOOL_COLOURS[spool] for spool in (9, 2, 10)]


def test_a_file_that_lists_too_many_filaments_is_refused_before_any_plan(
    client: TestClient, model: str
) -> None:
    """A 3MF is uploaded content: the filaments it lists size every per-filament list of
    the project, so a count past Bambu Studio's own limit is a 422 that says why."""
    count = MAX_PROJECT_FILAMENTS + 1
    colours = [f"#{slot:06X}" for slot in range(1, count + 1)]
    output_id = prepared(client, model)
    rewrite_model(client, output_id, lambda path: _write_plates(path, [[1]], colours))
    upload_route(COPY)

    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert f"lists {count} filaments" in detail
    assert f"at most {MAX_PROJECT_FILAMENTS}" in detail


def _with_settings(member: bytes) -> bytes:
    payload = io.BytesIO()
    with zipfile.ZipFile(payload, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(PROJECT_SETTINGS_NAME, member)
    return payload.getvalue()


def test_settings_past_the_read_cap_are_refused_and_not_inflated(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A 3MF chooses how large its settings inflate: the filament count is read through
    the capped reader, which stops just past the cap, never with `archive.read`."""
    bomb = _with_settings(b'{"filament_colour": ["' + b" " * (64 * MAX_SETTINGS_BYTES) + b'"]}')
    assert len(bomb) < MAX_SETTINGS_BYTES
    inflated: list[int] = []
    read = zipfile.ZipExtFile.read

    def counted(self: zipfile.ZipExtFile, n: int | None = -1) -> bytes:
        data = read(self, n)
        inflated.append(len(data))
        return data

    monkeypatch.setattr(zipfile.ZipExtFile, "read", counted)

    with pytest.raises(ArchiveTooLargeError):
        listed_filaments(bomb)

    assert sum(inflated) <= 2 * MAX_SETTINGS_BYTES
    monkeypatch.undo()
    assert listed_filaments(_with_settings(b'{"filament_colour": ["#FF0000", 7]}')) == [
        "#FF0000",
        7,
    ]
    assert listed_filaments(_with_settings(b"not json")) == []


def test_a_colour_that_is_not_text_keeps_the_later_colours_on_their_slots() -> None:
    """#10240: the file's own colours are one per listed filament."""
    payload = _with_settings(b'{"filament_colour": ["#FF0000", 7, "#0000FF"]}')

    assert _own_colours(payload) == ["#FF0000", "", "#0000FF"]


def _slice_plan(colours: list[str], presets: int) -> SlicePlan:
    ref = PresetRef(source="cloud", id="GFG00")
    return SlicePlan(
        printer_preset=ref,
        process_preset=ref,
        filament_presets=[ref] * presets,
        filament_colours=colours,
        bed_type="Textured PEI Plate",
    )


def test_a_slot_whose_plan_states_no_colour_keeps_the_files_own() -> None:
    """#10240: slot 2's plan has a preset and no colour, and slot 3 is past every plan.
    Each takes the file's own colour; a slot whose own colour is unknown is white."""
    plates = [PlatePlan(plate_id=1, plan=_slice_plan(["#111111"], 2))]

    plan = project_plan(
        plates, {1: {1, 2}}, filaments=4, own_colours=["#AAAAAA", "#BBBBBB", "#CCCCCC", ""]
    )

    assert plan is not None
    assert plan.filament_colours == ["#111111", "#BBBBBB", "#CCCCCC", "#FFFFFF"]
    assert len(plan.filament_presets) == 4


def test_copy_settings_past_the_read_cap_are_a_422(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10240: the laid-out copy's settings are read within the same cap as the file's,
    after the filament presets' process values are applied to it."""
    output_id = _plated(client, model, [[1]], [9])

    bomb = _with_settings(b'{"filament_colour": ["' + b" " * (2 * MAX_SETTINGS_BYTES) + b'"]}')

    def grown(payload: bytes, files: Any, *args: Any) -> tuple[bytes, Any, None]:
        return bomb, files.process, None

    monkeypatch.setattr(export_module, "applied_to_copy", grown)

    response = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 422, response.text
    assert "cannot be exported" in response.json()["detail"]


# ── #10171: the export, read by Bambu Studio itself ───────────────────────────

#: The pinned Bambu Studio's CLI (the Dockerfile's `BAMBU_STUDIO_VERSION`): a program
#: that takes its arguments, as the slicer image's `/opt/bambu-studio/AppRun`. Read at
#: import, since the API tests scrub every SCADBUDDY_* variable.
BAMBU_STUDIO = os.environ.get("SCADBUDDY_TEST_BAMBU_STUDIO")
#: Where the CLI test keeps each export it slices, read at import for the same reason.
KEEP_EXPORT = os.environ.get("SCADBUDDY_TEST_KEEP_EXPORT")
needs_bambu_studio = pytest.mark.skipif(
    not BAMBU_STUDIO, reason="SCADBUDDY_TEST_BAMBU_STUDIO names no Bambu Studio CLI"
)


@pytest.fixture
def studio_client(
    model: str,
    settings: Settings,
    s3: S3Settings,
    kek_file: Path,
    bambuddy: respx.MockRouter,
) -> Iterator[TestClient]:
    """The app on Bambu Studio's own profile tree, as the image runs it."""
    app_settings = native_settings(settings, s3, kek_file, SLICER_PROFILES_DIR)
    with TestClient(create_app(app_settings)) as opened:
        yield opened


def _sliced(payload: bytes, work: Path, plate: int) -> dict[str, Any]:
    """Bambu Studio's own answer to a slice of ``plate`` of the project ``payload``
    (0: every plate), with no preset given to it: its `result.json`."""
    assert BAMBU_STUDIO is not None
    work.mkdir(parents=True)
    project = work / "project.3mf"
    project.write_bytes(payload)
    ran = subprocess.run(
        [
            BAMBU_STUDIO,
            "--debug",
            "2",
            "--slice",
            str(plate),
            "--outputdir",
            str(work),
            "--export-3mf",
            "sliced.3mf",
            str(project),
        ],
        cwd=work,
        env={**os.environ, "HOME": str(work)},
        capture_output=True,
        timeout=900,
        check=False,
    )
    log = (ran.stdout + ran.stderr).decode(errors="replace")
    result = work / "result.json"
    assert result.is_file(), log[-4000:]
    answer: dict[str, Any] = json.loads(result.read_text())
    answer["log"] = log
    return answer


def _on_its_plate(plate: dict[str, Any], count: int, bed: tuple[float, float]) -> bool:
    """Whether each object Bambu Studio sliced on ``plate`` lies on that plate's bed, at
    its place in the plate grid (`PartPlateList::compute_shape_position`, PartPlate.cpp:
    `bambu3mf.plate_origin`'s rule)."""
    row, column = divmod(int(plate["id"]) - 1, plate_columns(count))
    left = column * int(bed[0]) * (1.0 + PLATE_GAP)
    front = -row * int(bed[1]) * (1.0 + PLATE_GAP)
    for item in plate["objects"]:
        box = item["bbox"]
        if not (left <= box["x"] and box["x"] + box["width"] <= left + bed[0]):
            return False
        if not (front <= box["y"] and box["y"] + box["depth"] <= front + bed[1]):
            return False
    return bool(plate["objects"])


@pytest.mark.requires_slicer_profiles
@needs_bambu_studio
@pytest.mark.parametrize(
    ("slots", "spools"),
    [
        pytest.param([[slot] for slot in range(1, 11)], TEN_SPOOLS, id="ten-plates"),
        pytest.param([[1, 2]], [9, 10], id="one-plate-two-colours"),
        pytest.param([[1]], [9], id="one-plate-one-colour"),
    ],
)
def test_bambu_studio_slices_every_plate_of_an_export(
    studio_client: TestClient,
    model: str,
    tmp_path: Path,
    slots: list[list[int]],
    spools: list[int],
) -> None:
    """The owner's rule (2026-12-02): a slicer fix is confirmed with a real slice. The
    pinned Bambu Studio's CLI loads the export with no preset given to it, builds one
    plate per plate of the file and slices each with no error; each plate's objects are
    on its own bed, and each plate prints with its own filament. The app's window is not
    run here: the CLI reads the project with the same `_BBS_3MF_Importer` and the same
    `filament_variant_lengths_valid` check that makes the app load geometry only."""
    output_id = _plated(studio_client, model, slots, spools)

    response = studio_client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")

    assert response.status_code == 200, response.text
    if KEEP_EXPORT:
        Path(KEEP_EXPORT).mkdir(parents=True, exist_ok=True)
        kept = Path(KEEP_EXPORT) / f"export-{len(slots)}-{len(spools)}.3mf"
        kept.write_bytes(response.content)
    answer = _sliced(response.content, tmp_path / "studio", 0)
    assert answer["return_code"] == 0, (answer["error_string"], answer["log"][-3000:])
    assert "invalid config file" not in answer["log"]
    plates = answer["sliced_plates"]
    assert [plate["id"] for plate in plates] == list(range(1, len(slots) + 1))
    config = _config(response.content)
    width, depth = (float(value) for value in config["printable_area"][2].split("x"))
    for plate, used in zip(plates, slots, strict=True):
        assert _on_its_plate(plate, len(slots), (width, depth)), plate
        assert sorted(filament["id"] for filament in plate["filaments"]) == sorted(used), plate
        assert not plate["warning_message"], plate


# --- #10194: the export as an operation to follow --------------------------------------


def _start(client: TestClient, output_id: str, key: str = "e" * 32, **body: Any) -> httpx.Response:
    response: httpx.Response = client.post(
        f"/api/v1/print/outputs/{output_id}/printer-export",
        json=body,
        headers={"Idempotency-Key": key},
    )
    return response


def test_the_export_as_an_operation_answers_before_the_file_is_made(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The start answers 202 while the export still runs; the operation's result names
    the file, and the file is the one the held request makes."""
    output_id = prepared(client, model)
    upload = upload_route(COPY)
    whole = client.get(f"/api/v1/print/outputs/{output_id}/printer.3mf")
    assert whole.status_code == 200, whole.text
    release = threading.Event()
    real = export_module.printer_export

    async def held(*args: Any, **kwargs: Any) -> bytes:
        while not release.is_set():
            await asyncio.sleep(0.02)
        made: bytes = await real(*args, **kwargs)
        return made

    monkeypatch.setattr(printing, "printer_export", held)
    # A start that waited for the file would answer only at the command deadline. So
    # the deadline is out of reach, and the watchdog ends such a wait as a 200, which
    # fails below. It is far past the tests' own answer deadline, so a slow runner
    # does not reach it first.
    defaults = start_command.__kwdefaults__
    assert defaults is not None
    monkeypatch.setitem(defaults, "deadline", timedelta(hours=1))
    watchdog = threading.Timer(2 * TEST_ANSWER_DEADLINE.total_seconds(), release.set)
    watchdog.start()

    try:
        started = _start(client, output_id)
        still_held = not release.is_set()
    finally:
        watchdog.cancel()

    assert started.status_code == 202, started.text
    assert still_held
    operation = started.json()
    assert (operation["kind"], operation["status"]) == ("printer_export", "running")
    assert operation["subject"] == f"printer_export:{output_id}"
    read = client.get(f"/api/v1/operations/{operation['id']}")
    assert read.json()["status"] == "running"
    release.set()
    done = follow_operation(client, operation)
    assert done["status"] == "succeeded", done
    result = done["result"]
    assert result["name"] == whole.headers["content-disposition"].split('"')[1]
    assert result["url"] == (
        f"/api/v1/print/outputs/{output_id}/printer-exports/{result['sha256']}/printer.3mf"
    )
    file = client.get(result["url"])
    assert file.status_code == 200, file.text
    assert file.headers["content-type"] == "model/3mf"
    assert file.headers["content-disposition"] == whole.headers["content-disposition"]
    assert (len(file.content), hashlib.sha256(file.content).hexdigest()) == (
        result["size"],
        result["sha256"],
    )
    assert _config(file.content) == _config(whole.content)
    # The same key and body answer the finished file and make nothing.
    again = _start(client, output_id)
    assert again.status_code == 200, again.text
    assert again.json() == result
    assert not upload.called


def test_an_export_that_fails_is_the_operations_error(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)
    rewrite_model(client, output_id, lambda path: path.write_bytes(b"not a zip"))

    started = _start(client, output_id)

    assert started.status_code == 202, started.text
    done = follow_operation(client, started.json())
    assert done["status"] == "failed", done
    assert done["error"]["status"] == 422
    assert "cannot be read" in done["error"]["detail"]


def test_a_started_export_is_refused_at_once_for_what_needs_no_file(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)

    assert _start(client, "0" * 32).status_code == 404
    not_a_uuid = _start(client, output_id, printer="H2C")
    assert not_a_uuid.status_code == 422, not_a_uuid.text
    assert "`printer` must be a printer's id" in not_a_uuid.json()["detail"]
    unknown = _start(client, output_id, printer="6f1d2c3b-0000-4000-8000-000000000000")
    assert unknown.status_code == 404, unknown.text
    no_key = client.post(f"/api/v1/print/outputs/{output_id}/printer-export", json={})
    assert no_key.status_code == 428, no_key.text


def test_a_finished_export_is_read_only_for_its_output(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)
    other = prepared(client, model)
    upload_route(COPY)
    done = follow_operation(client, _start(client, output_id).json())
    assert done["status"] == "succeeded", done
    sha256 = done["result"]["sha256"]

    wrong_output = client.get(f"/api/v1/print/outputs/{other}/printer-exports/{sha256}/printer.3mf")
    never_made = client.get(
        f"/api/v1/print/outputs/{output_id}/printer-exports/{'0' * 64}/printer.3mf"
    )

    assert other != output_id
    assert wrong_output.status_code == 404, wrong_output.text
    assert "Start it again" in wrong_output.json()["detail"]
    assert never_made.status_code == 404
    gone = client.get(f"/api/v1/print/outputs/{'0' * 32}/printer-exports/{sha256}/printer.3mf")
    assert gone.status_code == 404


def test_the_local_store_keeps_an_export_for_its_output_and_drops_old_ones(
    tmp_path: Path,
) -> None:
    files = ExportFiles(None, tmp_path / "printer-exports")
    old = asyncio.run(files.keep("a" * 32, b"old export"))
    stale = time.time() - LOCAL_MAX_AGE.total_seconds() - 60
    os.utime(tmp_path / "printer-exports" / f"{'a' * 32}-{old}.3mf", (stale, stale))

    kept = asyncio.run(files.keep("b" * 32, b"new export"))

    assert kept == hashlib.sha256(b"new export").hexdigest()
    assert asyncio.run(files.read("b" * 32, kept)) == b"new export"
    assert asyncio.run(files.read("c" * 32, kept)) is None
    assert asyncio.run(files.read("a" * 32, old)) is None


def test_the_store_answers_an_export_only_for_the_output_it_names() -> None:
    """A blob whose ``printer_export_of`` names another output is not this output's
    export, whatever its key."""
    ref = BlobRef(sha256="e" * 64, kind="slice", backend="s3", backend_id="work/x", size=3)

    class _Content:
        async def stat(self, key: str) -> BlobStat | None:
            return BlobStat(
                key=key,
                ref=ref,
                slug=None,
                meta={OUTPUT_META: "a" * 32},
                touched_at=datetime.now(UTC),
            )

        async def get(self, asked: BlobRef) -> AsyncGenerator[bytes]:
            yield b"3mf"

    files = ExportFiles(cast(ContentStore, _Content()), Path("/nonexistent"))

    assert asyncio.run(files.read("b" * 32, "e" * 64)) is None
    assert asyncio.run(files.read("a" * 32, "e" * 64)) == b"3mf"
