"""`GET /print/outputs/{id}/printer.3mf` (#10164): an output as the Bambu Studio project
a print of it would slice, with its presets packaged."""

from __future__ import annotations

import io
import json
import zipfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from scadbuddy.bambuddy import send
from scadbuddy.core.settings import Settings
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.render import repair as repair_module
from scadbuddy.render.bambu3mf import PROJECT_SETTINGS_NAME
from scadbuddy.render.repair import RepairReport, repaired_3mf
from tests.api.test_print_filaments import prepared
from tests.api.test_print_run_choices import run_routes
from tests.api.test_send import API, upload_route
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
    profiles = dialog_profiles(tmp_path / "profiles")
    with TestClient(create_app(native_settings(settings, s3, kek_file, profiles))) as opened:
        yield opened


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
