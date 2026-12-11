"""`GET /print/outputs/{id}/printer.3mf` (#10164): an output as the Bambu Studio project
a print of it would slice, with its presets packaged; and the same file as an operation
to follow, `POST /print/outputs/{id}/printer-export` (#10194)."""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import os
import threading
import time
import zipfile
from collections.abc import Iterator
from datetime import timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from scadbuddy.api import printing
from scadbuddy.bambuddy import printer_export as export_module
from scadbuddy.bambuddy import send
from scadbuddy.core.settings import Settings
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.printer_export.files import LOCAL_MAX_AGE, ExportFiles
from scadbuddy.render import repair as repair_module
from scadbuddy.render.bambu3mf import PROJECT_SETTINGS_NAME
from scadbuddy.render.repair import RepairReport, repaired_3mf
from scadbuddy.workflows.commands import start_command
from tests.api.conftest import follow_operation
from tests.api.test_print_filaments import prepared
from tests.api.test_print_run_choices import run_routes
from tests.api.test_send import API, upload_route
from tests.conftest import TEST_ANSWER_DEADLINE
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
