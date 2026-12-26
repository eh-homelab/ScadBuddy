"""#11654 — a library file's own changed settings, from the dialog's choices and check to
the presets its slice loads, over the routes on ScadBuddy's own library and slicer."""

from __future__ import annotations

import io
import json
import zipfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
import respx
from fastapi.testclient import TestClient

from scadbuddy.core.settings import Settings
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.print_library.store import NativeFile
from scadbuddy.render.bambu3mf import MODEL_SETTINGS_NAME, PROJECT_SETTINGS_NAME
from tests.api.test_filament_profiles import preset_values
from tests.api.test_library_native import _three_mf, _upload
from tests.api.test_print_run_choices import body, follow_run
from tests.api.test_print_run_native import FakeLibrary, _app, _uploaded_bytes
from tests.api.test_print_run_native import library as library  # the fixture, shared
from tests.api.test_send import configure
from tests.support.fake_slicer import FakeSlicer, fake_slicer_worker
from tests.support.native_app import kek_file as kek_file  # the fixture, shared
from tests.support.sb_rows import seed_app_sb_spools

pytestmark = [
    pytest.mark.requires_postgres,
    pytest.mark.requires_temporal,
    pytest.mark.usefixtures("recorded_sb_spools"),
]

#: What the file's author changed, for the printer, nozzle and materials `body()` prints
#: on: an H2C with a 0.2 nozzle, PETG in slot 1 and PLA in slot 2.
CHANGED: dict[str, Any] = {
    "printer_model": "Bambu Lab H2C",
    "nozzle_diameter": ["0.2", "0.2"],
    "print_settings_id": "fish",
    "filament_type": ["PETG", "PLA"],
    "different_settings_to_system": [
        "wall_loops;outer_wall_speed;sparse_infill_density",
        "nozzle_temperature",
        "",
        "machine_start_gcode",
    ],
    "wall_loops": "7",
    "outer_wall_speed": ["33", "33"],
    "sparse_infill_density": "42%",
    "nozzle_temperature": ["251", "221"],
    "machine_start_gcode": "G28 ; theirs",
}


@pytest.fixture
def client(
    settings: Settings, s3: S3Settings, kek_file: Path, tmp_path: Path, library: FakeLibrary
) -> Iterator[TestClient]:
    for made in _app(settings, s3, kek_file, tmp_path, library_backend="native"):
        seed_app_sb_spools(made)
        configure(made)
        yield made


@pytest.fixture
def slicer(client: TestClient, settings: Settings) -> Iterator[FakeSlicer]:
    with fake_slicer_worker(client, settings.temporal_task_queue_slicer) as fake:
        yield fake


def _file(client: TestClient, tmp_path: Path, **project: Any) -> NativeFile:
    """A two-colour project in the library, saved with :data:`CHANGED` and ``project``,
    whose object states its own ``top_shell_layers``."""
    source = _three_mf(tmp_path / "source.3mf")
    path = tmp_path / "fish.3mf"
    with zipfile.ZipFile(source) as old, zipfile.ZipFile(path, "w") as new:
        for name in old.namelist():
            content = old.read(name)
            if name == PROJECT_SETTINGS_NAME:
                content = json.dumps({**json.loads(content), **CHANGED, **project}).encode()
            if name == MODEL_SETTINGS_NAME:
                content = content.replace(
                    b'<metadata key="extruder"',
                    b'<metadata key="top_shell_layers" value="9"/><metadata key="extruder"',
                    1,
                )
            new.writestr(name, content)
    return _upload(client, path)


def _check(client: TestClient, file: NativeFile, **extra: Any) -> dict[str, Any]:
    answer = client.post(f"/api/v1/print/library/{file.id}/check", json={**body(), **extra})
    assert answer.status_code == 200, answer.text
    checked: dict[str, Any] = answer.json()
    return checked


def _sliced(
    client: TestClient, slicer: FakeSlicer, file: NativeFile, **extra: Any
) -> tuple[bytes, dict[str, Any], list[dict[str, Any]]]:
    """The laid-out copy, the process preset and the filament presets a print slices with."""
    started = client.post(f"/api/v1/print/library/{file.id}/run", json={**body(), **extra})
    assert started.status_code in (200, 202), started.text
    run = follow_run(client, started.json()["id"], timeout=120)
    assert run["status"] == "succeeded", json.dumps(run)
    _input, _machine, process, *filaments = slicer.downloads[-1]
    # The copy ScadBuddy laid out of the file, as it went to Bambuddy's library, which
    # the slicer reads it from.
    copy = next(
        _uploaded_bytes(call.request.content)
        for call in respx.calls
        if call.request.method == "POST" and b'(ScadBuddy).3mf"' in call.request.content
    )
    return copy, json.loads(process), [json.loads(filament) for filament in filaments]


def _reasons(checked: dict[str, Any]) -> dict[str, str]:
    return {entry["key"]: entry["reason"] for entry in checked["file_settings"]["left_out"]}


def test_a_print_slices_with_the_settings_the_files_author_changed(
    client: TestClient, slicer: FakeSlicer, tmp_path: Path
) -> None:
    file = _file(client, tmp_path)

    checked = _check(client, file)
    copy, process, filaments = _sliced(client, slicer, file)

    taken = checked["file_settings"]
    assert taken["applied"] is True
    assert taken["process"] == {
        "wall_loops": "7",
        "outer_wall_speed": "33",
        "sparse_infill_density": "42%",
    }
    assert taken["filaments"] == {"1": {"nozzle_temperature": "251"}}
    assert _reasons(checked) == {"machine_start_gcode": "gcode"}
    assert taken["parts"]["1"]["settings"] == {"top_shell_layers": "9"}

    assert process["wall_loops"] == "7"
    assert set(process["outer_wall_speed"]) == {"33"}
    assert process["sparse_infill_density"] == "42%"
    assert set(filaments[0]["nozzle_temperature"]) == {"251"}
    assert "221" not in filaments[1].get("nozzle_temperature", [])
    # What the file sets on its own object is still in the copy the slicer reads.
    with zipfile.ZipFile(io.BytesIO(copy)) as archive:
        assert b'key="top_shell_layers" value="9"' in archive.read(MODEL_SETTINGS_NAME)


def test_the_prints_own_settings_win_over_the_files(
    client: TestClient, slicer: FakeSlicer, tmp_path: Path
) -> None:
    preset_values({"wall_loops": "3"})
    _copy, process, filaments = _sliced(
        client,
        slicer,
        _file(client, tmp_path),
        process_overrides={"wall_loops": "2"},
        filament_settings={"1": {"nozzle_temperature": "245"}},
    )

    assert process["wall_loops"] == "2"
    assert process["sparse_infill_density"] == "42%"
    assert set(filaments[0]["nozzle_temperature"]) == {"245"}


def test_switched_off_the_print_takes_none_of_them(
    client: TestClient, slicer: FakeSlicer, tmp_path: Path
) -> None:
    file = _file(client, tmp_path)

    taken = _check(client, file, file_settings=False)["file_settings"]
    _copy, process, filaments = _sliced(client, slicer, file, file_settings=False)

    # What it would take is still said, for the switch to name.
    assert taken["applied"] is False
    assert taken["process"]["wall_loops"] == "7"
    assert process.get("wall_loops") != "7"
    assert process.get("sparse_infill_density") != "42%"
    assert "251" not in filaments[0].get("nozzle_temperature", [])


def test_a_file_made_for_another_printer_keeps_its_speeds_out(
    client: TestClient, slicer: FakeSlicer, tmp_path: Path
) -> None:
    file = _file(client, tmp_path, printer_model="Bambu Lab A1 mini", nozzle_diameter=["0.4"])

    checked = _check(client, file)
    _copy, process, _filaments = _sliced(client, slicer, file)

    assert checked["file_settings"]["printer_model"] == "Bambu Lab A1 mini"
    assert _reasons(checked) == {
        "outer_wall_speed": "printer",
        "nozzle_temperature": "printer",
        "machine_start_gcode": "gcode",
    }
    assert process["wall_loops"] == "7"
    assert "33" not in process.get("outer_wall_speed", [])


def test_the_check_judges_the_prime_tower_the_author_set(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11724: plate fit judges no library file, so the print check is what judges its
    tower before a slice: with the author's settings, as the send lays the file out, and
    without them when the print takes none."""
    judged: list[dict[str, Any]] = []

    async def recorded(*args: Any, template: dict[str, Any], **kwargs: Any) -> None:
        judged.append(dict(template))

    monkeypatch.setattr("scadbuddy.bambuddy.print_run.tower_checked", recorded)
    tower = {"wipe_tower_no_sparse_layers": "1", "prime_tower_width": "60"}
    changed = {"different_settings_to_system": [";".join(tower), "", "", ""]}
    file = _file(client, tmp_path, **tower, **changed)

    assert _check(client, file)["file_settings"]["process"] == tower
    _check(client, file, file_settings=False)

    assert judged == [tower, {}]


def test_the_dialog_opens_on_the_files_own_process(client: TestClient, tmp_path: Path) -> None:
    named = client.get(f"/api/v1/print/library/{_file(client, tmp_path).id}/choices").json()
    size = named["opening_choices"]["nozzles"][0]["size"]
    offered = named["processes"][size]
    assert named["opening_choices"]["process_name"] is None

    file = _file(client, tmp_path, print_settings_id=offered[-1])
    opened = client.get(f"/api/v1/print/library/{file.id}/choices").json()

    assert opened["opening_choices"]["process_name"] == offered[-1]
    assert opened["opening_choices"]["tier"] is None


def test_a_file_that_states_no_change_has_none_to_show(client: TestClient, tmp_path: Path) -> None:
    plain = _upload(client, _three_mf(tmp_path / "plain.3mf"))
    assert _check(client, plain)["file_settings"] is None


def test_the_switch_is_remembered_with_the_files_choices(
    client: TestClient, tmp_path: Path
) -> None:
    file = _file(client, tmp_path)
    saved = client.put(
        f"/api/v1/print/library/{file.id}/choices", json={"tier": "fine", "file_settings": False}
    )
    assert saved.status_code == 200, saved.text
    choices = client.get(f"/api/v1/print/library/{file.id}/choices").json()
    assert choices["model_choices"]["file_settings"] is False
