"""#5571: a print's settings per filament slot reach the copy the run uploads, and a
slot the file lacks is refused before anything goes (any key and value is taken, #2998). #5628:
a library file takes them as an output does."""

from __future__ import annotations

import io
import zipfile
from pathlib import Path
from typing import Any

import psycopg
import pytest
import respx
import trimesh
from fastapi.testclient import TestClient
from psycopg.rows import dict_row

from scadbuddy.bambuddy import print_run
from scadbuddy.bambuddy.print_run import PART_SETTINGS_SLICED, PrintRunRequest
from scadbuddy.bambuddy.process_overrides import MAX_PROCESS_VALUE_LENGTH
from scadbuddy.bambuddy.send import PART_SETTINGS_AS_IS, PART_SETTINGS_UNWRITABLE
from scadbuddy.core.paths import DataPaths
from scadbuddy.filament.component import FILAMENT, Filament
from scadbuddy.filament.models import SpoolPresetCreate
from scadbuddy.filament.sb_presets import create_on, document_bytes, keep_document
from scadbuddy.orders.quote import SliceQuoteRequest
from scadbuddy.render.bambu3mf import (
    MODEL_SETTINGS_NAME,
    PlateParts,
    layout_of,
    rezipped,
    write_bambu_3mf,
    write_plates_3mf,
)
from scadbuddy.render.split import ColourPart, Paint
from scadbuddy.slicing import process_values
from scadbuddy.slicing.component import SLICING, Slicing
from scadbuddy.slicing.profiles import ProfileError, ProfileImageError, Profiles
from tests.api.test_filament_profiles import preset_values
from tests.api.test_print_filaments import prepared, queue_route, slice_routes
from tests.api.test_print_library import (
    SLICED_RUN,
    flow_copy_routes,
    library_3mf,
    library_file,
    run_library,
    sliced_file,
)
from tests.api.test_print_run_choices import body, run_print, run_routes
from tests.api.test_print_supports import routes
from tests.api.test_send import _uploaded_3mf, configure, make_output, upload_route
from tests.api.test_template_part_settings import declare
from tests.bambuddy.test_part_settings import (
    UNINFLATABLE,
    author_two_colours,
    uninflatable,
    without_project_settings,
)
from tests.slicing.conftest import PROFILES
from tests.support.fake_lan import FakeLan, needs_fake_lan
from tests.support.native_app import app_state, held_spool, lan_row, run_body
from tests.support.native_app import fake_lan as fake_lan  # the fixtures the native check runs on
from tests.support.native_app import kek_file as kek_file
from tests.support.native_app import native_app as native_app
from tests.support.native_app import two_colours as two_colours
from tests.support.saved_outputs import rewrite_model

pytestmark = [pytest.mark.requires_postgres, pytest.mark.usefixtures("recorded_sb_spools")]

#: The dialog's check, asking for the process's part settings too (#5627).
WITH_VALUES = "?process_values=true"


@respx.mock
def test_the_slots_settings_go_into_the_uploaded_copy(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)
    upload = upload_route()
    routes()
    preset_values({})
    request = {**body(), "part_settings": {"1": {"top_shell_layers": 8, "ironing_type": "top"}}}

    response = run_print(client, output_id, json=request)

    assert response.status_code == 200, response.text
    with zipfile.ZipFile(io.BytesIO(_uploaded_3mf(upload))) as archive:
        settings = archive.read(MODEL_SETTINGS_NAME).decode()
    assert '<metadata key="ironing_type" value="top"/>' in settings
    assert '<metadata key="top_shell_layers" value="8"/>' in settings
    # #5627: the result keeps them, for the print record: only what is set.
    assert response.json()["part_settings"] == {"1": {"top_shell_layers": 8, "ironing_type": "top"}}


@respx.mock
def test_a_run_without_settings_records_none(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)
    upload_route()
    routes()
    preset_values({})
    request = {**body(), "part_settings": {"1": {}}}

    response = run_print(client, output_id, json=request)

    assert response.status_code == 200, response.text
    assert response.json()["part_settings"] is None


@respx.mock
def test_the_check_gives_the_process_values_the_controls_open_on(
    client: TestClient, model: str
) -> None:
    """#5627: each control opens on the process's own value, read with the check."""
    output_id = prepared(client, model)
    routes()
    preset_values(
        {
            "top_shell_layers": "5",
            "bottom_shell_layers": "3",
            "wall_loops": ["2"],
            "sparse_infill_density": "15%",
            "sparse_infill_pattern": "grid",
            "ironing_type": "sideways",
        }
    )

    check = client.post(f"/api/v1/print/outputs/{output_id}/check{WITH_VALUES}", json=body())

    assert check.status_code == 200, check.text
    # #2998: a value Bambu Studio may not take (`ironing_type` here) is read as it is.
    assert check.json()["process_part_settings"] == {
        "top_shell_layers": 5,
        "bottom_shell_layers": 3,
        "wall_loops": 2,
        "sparse_infill_density": 15,
        "sparse_infill_pattern": "grid",
        "ironing_type": "sideways",
    }


@respx.mock
def test_an_unreadable_process_leaves_the_controls_without_values(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    routes()
    preset_values(resolved=False, values={}, reason="sidecar_unavailable")

    check = client.post(f"/api/v1/print/outputs/{output_id}/check{WITH_VALUES}", json=body())

    assert check.status_code == 200, check.text
    assert check.json()["process_part_settings"] is None


@respx.mock
def test_a_check_that_does_not_ask_reads_no_process_values(client: TestClient, model: str) -> None:
    """#5627: the read can be one more Bambuddy call, so only a check that asks makes it."""
    output_id = prepared(client, model)
    routes()
    values = preset_values({"top_shell_layers": "5"})

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())

    assert check.status_code == 200, check.text
    assert check.json()["process_part_settings"] is None
    assert not values.called


@respx.mock
def test_a_library_files_check_gives_the_process_values(client: TestClient) -> None:
    """#5628 lets a library file take part settings, so its controls open on them too."""
    configure(client)
    routes()
    library_file(89)
    preset_values({"top_shell_layers": "5"})
    plan = {"slots": [{"slot_id": 1, "spool_id": 9}]}

    check = client.post(
        f"/api/v1/print/library/89/check{WITH_VALUES}", json={**body(), "filament_plan": plan}
    )

    assert check.status_code == 200, check.text
    assert check.json()["process_part_settings"] == {"top_shell_layers": 5}


def test_a_models_choices_remember_its_part_settings(client: TestClient, model: str) -> None:
    """#5627: kept with the model's other choices; a slot that sets nothing is dropped."""
    choices = {"part_settings": {"2": {"top_shell_layers": 8}, "1": {}}}

    saved = client.put(f"/api/v1/print/models/{model}/choices", json=choices)

    assert saved.status_code == 200, saved.text
    assert saved.json()["part_settings"] == {"2": {"top_shell_layers": 8}}
    forgot = client.put(f"/api/v1/print/models/{model}/choices", json={"part_settings": {"1": {}}})
    # None remembered reads as an entry from before the field existed.
    assert "part_settings" not in forgot.json()


@respx.mock
def test_a_slot_the_output_lacks_is_refused(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)
    routes()
    preset_values({})
    request = {**body(), "part_settings": {"2": {"top_shell_layers": 8}}}

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=request)
    response = run_print(client, output_id, json=request)

    assert response.status_code == 422, response.text
    assert "part_settings names slot 2" in response.json()["detail"]
    assert any("part_settings names slot 2" in error for error in check.json()["errors"])


@respx.mock
def test_a_key_bambu_studio_does_not_take_per_part_is_refused(
    client: TestClient, model: str
) -> None:
    """#10024: a part takes only `PART_KEYS` (Bambu Studio's `PrintRegionConfig`); any
    other key would change nothing for the part, so the check and the run refuse it,
    naming the slot and the key."""
    output_id = prepared(client, model)
    upload = upload_route()
    routes()
    preset_values({})
    request = {
        **body(),
        "part_settings": {"1": {"top_shell_layers": 8, "initial_layer_speed": "20"}},
    }

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=request)
    response = run_print(client, output_id, json=request)

    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert detail.startswith("part_settings slot 1 sets initial_layer_speed,"), detail
    assert detail in check.json()["errors"]
    assert not upload.called


@respx.mock
def test_an_output_that_prints_as_it_is_refuses_part_settings(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#5571 review: an output whose 3MF nothing can be written into (``as_is``: here
    without its ``project_settings.config``) is refused before anything is uploaded,
    never printed under a key that names settings its copy lacks."""
    output_id = prepared(client, model)
    upload = upload_route()
    routes()
    preset_values({})
    rewrite_model(
        client,
        output_id,
        lambda model_3mf: model_3mf.write_bytes(without_project_settings(model_3mf.read_bytes())),
    )
    request = {**body(), "part_settings": {"1": {"top_shell_layers": 8}}}

    check = client.post(f"/api/v1/print/outputs/{output_id}/check", json=request)
    response = run_print(client, output_id, json=request)

    assert response.status_code == 422, response.text
    assert response.json()["detail"] == PART_SETTINGS_AS_IS
    assert PART_SETTINGS_AS_IS in check.json()["errors"]
    assert not upload.called


def test_a_value_that_is_no_setting_at_all_is_refused(client: TestClient, model: str) -> None:
    """#2998: no key, value or range is refused (a density of 150 goes to the slicer);
    only a value no Bambu config can hold, an object, fails the request."""
    output_id = prepared(client, model)
    request = {**body(), "part_settings": {"1": {"sparse_infill_density": {"a": 1}}}}

    response = client.post(f"/api/v1/print/outputs/{output_id}/run", json=request)

    assert response.status_code == 422, response.text


@respx.mock
def test_a_sliced_library_file_takes_no_part_settings(client: TestClient) -> None:
    """#5571 review: a sliced file prints as it was sliced, so it is refused before
    anything is queued."""
    configure(client)
    routes()
    sliced_file(104)
    request = {**SLICED_RUN, "part_settings": {"1": {"wall_loops": 3}}}

    response = run_library(client, 104, json=request)

    assert response.status_code == 422, response.text
    assert response.json()["detail"] == PART_SETTINGS_SLICED


@respx.mock
def test_a_library_files_parts_take_the_slots_settings(client: TestClient, tmp_path: Path) -> None:
    """#5628: an author's file in Bambuddy's library is copied with the settings on its
    parts of the slot, its layout kept, and the copy is what is sliced."""
    configure(client)
    upload = flow_copy_routes()
    library_file(89, content=author_two_colours(tmp_path))
    run_routes()
    sliced = slice_routes()
    queue_route()
    plan = {"slots": [{"slot_id": 1, "spool_id": 9}]}
    request = {**body(), "filament_plan": plan, "part_settings": {"2": {"top_shell_layers": 8}}}

    check = client.post("/api/v1/print/library/89/check", json=request)
    response = run_library(client, 89, json=request)

    assert check.status_code == 200, check.text
    assert not any("part" in error for error in check.json()["errors"]), check.json()
    assert response.status_code == 200, response.text
    copy = _uploaded_3mf(upload)
    assert layout_of(copy) == "author"
    with zipfile.ZipFile(io.BytesIO(copy)) as archive:
        settings = archive.read(MODEL_SETTINGS_NAME).decode()
    assert settings.count('<metadata key="top_shell_layers" value="8"/>') == 1
    assert "/library/files/141/slice" in str(sliced.calls.last.request.url)


@respx.mock
def test_a_slot_the_library_file_lacks_is_refused(client: TestClient, tmp_path: Path) -> None:
    """#5628: a slot no printed part of the file is made in is refused before anything
    is uploaded, naming the slots its parts are."""
    configure(client)
    upload = flow_copy_routes()
    library_file(89, content=author_two_colours(tmp_path))
    run_routes()
    plan = {"slots": [{"slot_id": 1, "spool_id": 9}]}
    request = {**body(), "filament_plan": plan, "part_settings": {"3": {"wall_loops": 3}}}

    response = run_library(client, 89, json=request)

    assert response.status_code == 422, response.text
    assert response.json()["detail"] == (
        "part_settings names slot 3, but no printed part of this file is made in it"
        " (its parts' slots: 1, 2)."
    )
    assert not upload.called


@respx.mock
def test_a_library_file_that_prints_as_it_is_refuses_part_settings(client: TestClient) -> None:
    """#5628: a file with no ``project_settings.config`` (another slicer's) is ``as_is``:
    its copy could not carry the settings, so it is refused before any upload."""
    configure(client)
    upload = flow_copy_routes()
    library_file(89, content=without_project_settings(library_3mf()))
    run_routes()
    plan = {"slots": [{"slot_id": 1, "spool_id": 9}]}
    request = {**body(), "filament_plan": plan, "part_settings": {"1": {"wall_loops": 3}}}

    response = run_library(client, 89, json=request)

    assert response.status_code == 422, response.text
    assert response.json()["detail"] == PART_SETTINGS_AS_IS
    assert not upload.called


@respx.mock
def test_a_library_file_whose_parts_settings_cannot_be_read_says_so(
    client: TestClient, tmp_path: Path
) -> None:
    """#5646: an author's file whose ``model_settings.config`` is not XML is laid out,
    but its parts cannot take settings: the refusal names that file, not ``as_is``."""
    configure(client)
    upload = flow_copy_routes()
    library_file(89, content=author_two_colours(tmp_path, "<config><object>"))
    run_routes()
    plan = {"slots": [{"slot_id": 1, "spool_id": 9}]}
    request = {**body(), "filament_plan": plan, "part_settings": {"1": {"wall_loops": 3}}}

    check = client.post("/api/v1/print/library/89/check", json=request)
    response = run_library(client, 89, json=request)

    assert response.status_code == 422, response.text
    assert response.json()["detail"] == PART_SETTINGS_UNWRITABLE
    assert PART_SETTINGS_UNWRITABLE in check.json()["errors"]
    assert not upload.called


def test_a_quote_takes_the_same_settings_as_the_print() -> None:
    quote = SliceQuoteRequest.model_validate(
        {
            "filament_plan": body()["filament_plan"],
            "choices": body()["choices"],
            "part_settings": {"1": {"top_shell_layers": 8}},
        }
    )
    settings = {"1": {"top_shell_layers": 8}}
    run = PrintRunRequest.model_validate({**body(), "part_settings": settings})
    assert quote.part_settings == run.part_settings


#: A ScadBuddy filament preset's process values: `wall_loops` is a part setting
#: (`PART_KEYS`), `initial_layer_speed` a print-wide one.
FILAMENT_VALUES = {"wall_loops": "4", "initial_layer_speed": "20"}


def native_marks(test: Any) -> Any:
    """What a test on the native app (`native_app`, `fake_lan`) needs."""
    for mark in (pytest.mark.requires_temporal, *needs_fake_lan):
        test = mark(test)
    return test


def sb_preset(
    client: TestClient,
    conninfo: str,
    name: str,
    values: dict[str, str],
    *,
    inherits: str = "Generic PLA @BBL H2C",
) -> str:
    """A ScadBuddy filament preset for the H2C's 0.4 nozzle over ``inherits``, with
    ``values`` as its process values; its ref."""
    state = app_state(client)
    doc: dict[str, Any] = {
        "name": name,
        "inherits": inherits,
        "compatible_printers": ["Bambu Lab H2C 0.4 nozzle"],
        "process_overrides": values,
    }
    assert client.portal is not None

    async def keep() -> tuple[str, str]:
        return await keep_document(state.store.blobs, document_bytes(doc))

    key, sha256 = client.portal.call(keep)
    with psycopg.connect(conninfo, row_factory=dict_row, autocommit=True) as conn:
        preset_id = create_on(
            conn, name=name, source="manual", key=key, sha256=sha256, doc=doc, made_by="test"
        )
    return f"sb-{preset_id}"


def on_the_spool(client: TestClient, ref: str) -> None:
    """``ref`` as the tagged tray's spool's preset for the H2C's 0.4 nozzle."""
    filament: Filament = app_state(client).components.get(FILAMENT)
    own = SpoolPresetCreate(printer_model="H2C", nozzle_diameter="0.4", slicer_filament=ref)
    assert filament.spools.set_presets(held_spool(client).id, [own], actor="test") is not None


def own_filament_preset(client: TestClient, conninfo: str) -> str:
    """A ScadBuddy preset with `FILAMENT_VALUES` on the tagged tray's spool; its ref."""
    ref = sb_preset(client, conninfo, "Fast PLA @H2C", FILAMENT_VALUES)
    on_the_spool(client, ref)
    return ref


def native_check(client: TestClient, output: str, row: str, **extra: Any) -> dict[str, Any]:
    """The native dialog's check of ``output``, asking for the baselines."""
    filaments = client.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})
    assert filaments.status_code == 200, filaments.text
    request = {**run_body(row, filaments.json()), **extra}
    checked = client.post(f"/api/v1/print/outputs/{output}/check{WITH_VALUES}", json=request)
    assert checked.status_code == 200, checked.text
    answer: dict[str, Any] = checked.json()
    return answer


@native_marks
def test_the_check_baselines_carry_the_filament_values(
    native_app: TestClient, model: str, fake_lan: FakeLan, pg_conninfo: str
) -> None:
    """#9992: the check names each slot's filament values and the plate's print-wide ones,
    and the slot's part settings open on the filament's per-part value."""
    row = lan_row(native_app, fake_lan)
    ref = own_filament_preset(native_app, pg_conninfo)

    check = native_check(native_app, make_output(native_app, model), row)

    # Both slots of the two-colour output slice with this preset here, so both are listed
    # and the print-wide value is the one they share.
    slot_one, slot_two = check["filament_process_values"]
    for slot, listed in ((1, slot_one), (2, slot_two)):
        assert listed == {
            "slot": slot,
            "ref": ref,
            "name": "Fast PLA @H2C",
            "per_part": {"wall_loops": "4"},
            "print_wide": {"initial_layer_speed": "20"},
        }
    assert check["filament_print_wide"] == {"initial_layer_speed": "20"}
    assert check["slot_part_settings"]["1"]["wall_loops"] == 4
    assert check["slot_inexact"] == {}


@native_marks
def test_two_presets_merge_their_print_wide_values_as_the_slice_does(
    native_app: TestClient, model: str, fake_lan: FakeLan, pg_conninfo: str
) -> None:
    """Each slot is listed with its own preset's values, and the print-wide value is the
    careful one over the slots (`initial_layer_speed` the lowest), not the first slot's."""
    row = lan_row(native_app, fake_lan)
    fast = sb_preset(
        native_app, pg_conninfo, "Fast PLA @H2C", {"wall_loops": "4", "initial_layer_speed": "30"}
    )
    careful = sb_preset(native_app, pg_conninfo, "Careful PLA @H2C", {"initial_layer_speed": "20"})
    on_the_spool(native_app, fast)
    override = {"2": {"source": "local", "id": careful}}

    check = native_check(
        native_app,
        make_output(native_app, model),
        row,
        choices={"nozzles": [{"size": "0.4"}], "tier": "standard", "filament_overrides": override},
    )

    assert check["filament_process_values"] == [
        {
            "slot": 1,
            "ref": fast,
            "name": "Fast PLA @H2C",
            "per_part": {"wall_loops": "4"},
            "print_wide": {"initial_layer_speed": "30"},
        },
        {
            "slot": 2,
            "ref": careful,
            "name": "Careful PLA @H2C",
            "per_part": {},
            "print_wide": {"initial_layer_speed": "20"},
        },
    ]
    assert check["filament_print_wide"] == {"initial_layer_speed": "20"}
    assert check["slot_part_settings"]["1"]["wall_loops"] == 4
    assert "2" not in check["slot_part_settings"]


@native_marks
def test_the_templates_value_beats_the_filaments(
    native_app: TestClient, model: str, fake_lan: FakeLan, pg_conninfo: str, paths: DataPaths
) -> None:
    """The template's `part_print_settings` lie over the filament's per-part values: slot
    1's `wall_loops` is the template's 3, slot 2's the filament's 4."""
    row = lan_row(native_app, fake_lan)
    own_filament_preset(native_app, pg_conninfo)
    output = make_output(native_app, model)
    declare(native_app, paths, model, output)

    check = native_check(native_app, output, row)

    parts = check["slot_part_settings"]
    assert parts["1"]["wall_loops"] == 3
    assert parts["1"]["top_shell_layers"] == 8
    assert parts["2"]["wall_loops"] == 4
    # The slice skips a key the part states, so slot 1's filament value is not listed.
    per_part = {slot["slot"]: slot["per_part"] for slot in check["filament_process_values"]}
    assert per_part == {1: {}, 2: {"wall_loops": "4"}}


@native_marks
def test_a_rounded_filament_density_is_named_inexact(
    native_app: TestClient, model: str, fake_lan: FakeLan, pg_conninfo: str
) -> None:
    """A fractional filament density opens the control on the whole percent, and the
    check names it, so that number typed is still a change (as `process_inexact`)."""
    row = lan_row(native_app, fake_lan)
    ref = sb_preset(native_app, pg_conninfo, "Sparse PLA @H2C", {"sparse_infill_density": "15.5%"})
    on_the_spool(native_app, ref)

    check = native_check(native_app, make_output(native_app, model), row)

    assert check["slot_part_settings"]["1"]["sparse_infill_density"] == 16
    assert check["slot_inexact"] == {"1": ["sparse_infill_density"], "2": ["sparse_infill_density"]}


@native_marks
def test_a_painted_copy_lays_no_per_part_filament_value(
    native_app: TestClient, model: str, fake_lan: FakeLan, pg_conninfo: str
) -> None:
    """The slice writes no per-part filament value on a copy with a painted part on the
    plate (`FILAMENT_PARTS_SKIPPED`), so the check lays none; print-wide ones still show."""
    row = lan_row(native_app, fake_lan)
    own_filament_preset(native_app, pg_conninfo)
    output = make_output(native_app, model)
    box = trimesh.creation.box((10, 10, 10))
    codes = ("8",) + ("",) * (len(box.faces) - 1)
    parts = [
        ColourPart(1, "Color 1", "#F5547C", box, Paint(codes, ("#F5547C", "#FFFFFF"))),
        ColourPart(2, "Color 2", "#FFFFFF", trimesh.creation.box((5, 5, 5))),
    ]
    rewrite_model(native_app, output, lambda path: write_bambu_3mf(parts, path, thumbnails=None))

    check = native_check(native_app, output, row)

    assert [slot["per_part"] for slot in check["filament_process_values"]] == [{}, {}]
    assert check["filament_print_wide"] == {"initial_layer_speed": "20"}
    assert not check["slot_part_settings"]


@native_marks
def test_a_slicer_setting_keeps_the_filaments_part_value_as_the_baseline(
    native_app: TestClient, model: str, fake_lan: FakeLan, pg_conninfo: str
) -> None:
    """#10069: a baseline is what the slice takes when the dialog does not send the key,
    so a per-part key the request's own `process_overrides` set still lists the
    filament's value and lays it on the slot's part settings (the dialog lays the
    process's value over it while the key is sent, `partSettings.ts` `slotBaselines`)."""
    row = lan_row(native_app, fake_lan)
    own_filament_preset(native_app, pg_conninfo)

    check = native_check(
        native_app,
        make_output(native_app, model),
        row,
        process_overrides={"wall_loops": "2"},
    )

    assert [slot["per_part"] for slot in check["filament_process_values"]] == [
        {"wall_loops": "4"},
        {"wall_loops": "4"},
    ]
    assert check["filament_print_wide"] == {"initial_layer_speed": "20"}
    assert check["slot_part_settings"]["1"]["wall_loops"] == 4


@native_marks
def test_a_slicer_setting_keeps_the_filaments_print_wide_value_as_the_baseline(
    native_app: TestClient, model: str, fake_lan: FakeLan, pg_conninfo: str
) -> None:
    """#10069: the slot's filament sets `initial_layer_speed` 20. A check read with the
    request's own 35 still answers 20, the value the slice takes without the key, so a
    value the person types that equals the process's still differs from the baseline
    and is sent."""
    row = lan_row(native_app, fake_lan)
    own_filament_preset(native_app, pg_conninfo)

    check = native_check(
        native_app,
        make_output(native_app, model),
        row,
        process_overrides={"initial_layer_speed": "35"},
    )

    assert [slot["print_wide"] for slot in check["filament_process_values"]] == [
        {"initial_layer_speed": "20"},
        {"initial_layer_speed": "20"},
    ]
    assert check["filament_print_wide"] == {"initial_layer_speed": "20"}


@native_marks
def test_the_check_lists_no_host_side_or_credential_print_wide_value(
    native_app: TestClient, model: str, fake_lan: FakeLan, pg_conninfo: str
) -> None:
    """#10082: the slice writes no host-side setting or credential of a filament preset
    (`presets.py` `with_print_wide`), so the check lists none as a print-wide value: both
    read the values through `own_presets.split_process_values`, which drops them."""
    row = lan_row(native_app, fake_lan)
    values = {
        **FILAMENT_VALUES,
        "post_process": "/bin/true",
        "print_host": "192.0.2.1",
        "printhost_apikey": "secret",
        "upload_token": "secret",
    }
    on_the_spool(native_app, sb_preset(native_app, pg_conninfo, "Host PLA @H2C", values))

    check = native_check(native_app, make_output(native_app, model), row)

    assert [slot["print_wide"] for slot in check["filament_process_values"]] == [
        {"initial_layer_speed": "20"},
        {"initial_layer_speed": "20"},
    ]
    assert check["filament_print_wide"] == {"initial_layer_speed": "20"}


def _written(native_app: TestClient, output: str, change: Any) -> None:
    """``output``'s model rewritten as the two-colour box and block, then ``change``d."""
    parts = [
        ColourPart(1, "Color 1", "#F5547C", trimesh.creation.box((10, 10, 10))),
        ColourPart(2, "Color 2", "#FFFFFF", trimesh.creation.box((5, 5, 5))),
    ]

    def write(path: Path) -> None:
        write_bambu_3mf(parts, path, thumbnails=None)
        path.write_bytes(change(path.read_bytes()))

    rewrite_model(native_app, output, write)


def _nested(payload: bytes) -> bytes:
    """``payload`` with a nested object in its `model_settings.config`, which the slice's
    part write refuses (`_check_written`)."""
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        text = archive.read(MODEL_SETTINGS_NAME).decode()
    nested = text.replace(
        '  <part id="1"', '  <object id="9">\n   <part id="7"/>\n  </object>\n  <part id="1"', 1
    )
    assert nested != text
    return rezipped(payload, {MODEL_SETTINGS_NAME: nested.encode()})


@native_marks
def test_a_copy_whose_parts_cannot_be_written_lays_no_part_value(
    native_app: TestClient, model: str, fake_lan: FakeLan, pg_conninfo: str
) -> None:
    """#9992 review M9: the slice writes no per-part filament value into a copy whose
    parts it cannot write (`takes_part_defaults`, which also answers no for a copy with
    no `model_settings.config`), so the check lays none; the print-wide ones still show."""
    row = lan_row(native_app, fake_lan)
    own_filament_preset(native_app, pg_conninfo)
    output = make_output(native_app, model)
    _written(native_app, output, _nested)

    check = native_check(native_app, output, row)

    assert [slot["per_part"] for slot in check["filament_process_values"]] == [{}, {}]
    assert check["filament_print_wide"] == {"initial_layer_speed": "20"}
    assert not check["slot_part_settings"]


@native_marks
@pytest.mark.parametrize("how", UNINFLATABLE)
def test_a_native_output_whose_settings_cannot_be_inflated_is_refused(
    native_app: TestClient, model: str, fake_lan: FakeLan, how: str
) -> None:
    """#10065: an output whose `model_settings.config` cannot be inflated answers the
    dialog's filament read and its check with a refusal that names the file, never a 500,
    and the native run reaches no Bambuddy read."""
    row = lan_row(native_app, fake_lan)
    output = make_output(native_app, model)
    filaments = native_app.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})
    assert filaments.status_code == 200, filaments.text
    _written(native_app, output, lambda payload: uninflatable(payload, MODEL_SETTINGS_NAME, how))

    read = native_app.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})
    checked = native_app.post(
        f"/api/v1/print/outputs/{output}/check", json=run_body(row, filaments.json())
    )

    for refused in (read, checked):
        assert refused.status_code == 422, refused.text
        assert "cannot be read" in refused.json()["detail"]


def _without(payload: bytes, name: str) -> bytes:
    """``payload``'s zip without its entry ``name``."""
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(payload)) as source, zipfile.ZipFile(out, "w") as target:
        for info in source.infolist():
            if info.filename != name:
                target.writestr(info, source.read(info))
    return out.getvalue()


#: An output 3MF whose plates `plates_of` cannot read (#10078): not a zip, no
#: `model_settings.config`, and one that is not XML.
UNREADABLE_PLATES = {
    "not-a-zip": lambda payload: b"not a zip",
    "no-model-settings": lambda payload: _without(payload, MODEL_SETTINGS_NAME),
    "not-xml": lambda payload: rezipped(payload, {MODEL_SETTINGS_NAME: b"<config"}),
}


@native_marks
@pytest.mark.parametrize("how", UNREADABLE_PLATES)
def test_a_native_output_whose_plates_cannot_be_read_is_refused(
    native_app: TestClient, model: str, fake_lan: FakeLan, how: str
) -> None:
    """#10078: an output whose plates cannot be read (`plates_of` raises `BadZipFile`,
    `KeyError` or `ParseError`) answers the dialog's check with the #10065 refusal that
    names the file, never a 500."""
    row = lan_row(native_app, fake_lan)
    output = make_output(native_app, model)
    filaments = native_app.get(f"/api/v1/print/outputs/{output}/filaments", params={"printer": row})
    assert filaments.status_code == 200, filaments.text
    _written(native_app, output, UNREADABLE_PLATES[how])

    checked = native_app.post(
        f"/api/v1/print/outputs/{output}/check", json=run_body(row, filaments.json())
    )

    assert checked.status_code == 422, checked.text
    assert "cannot be read" in checked.json()["detail"]


@native_marks
def test_a_filament_profiles_setting_beats_the_filaments_part_value(
    native_app: TestClient, model: str, fake_lan: FakeLan, pg_conninfo: str
) -> None:
    """#9992 review N2: the plan's process overrides hold each applied filament profile's
    settings too (Silk PLA sets `outer_wall_speed`), so the slice writes no per-part
    filament value for that key, and the check lays none."""
    row = lan_row(native_app, fake_lan)
    values = {"outer_wall_speed": "40", "wall_loops": "4"}
    on_the_spool(native_app, sb_preset(native_app, pg_conninfo, "Slow PLA @H2C", values))
    output = make_output(native_app, model)

    plain = native_check(native_app, output, row)
    silk = native_check(native_app, output, row, filament_profiles=["silk-pla"])

    assert [slot["per_part"] for slot in plain["filament_process_values"]] == [values, values]
    assert [slot["per_part"] for slot in silk["filament_process_values"]] == [
        {"wall_loops": "4"},
        {"wall_loops": "4"},
    ]
    assert not [w for w in silk["warnings"] if w["kind"].startswith("profile")]

    # The request's own setting of the same key leaves the profile's in the plan.
    both = native_check(
        native_app,
        output,
        row,
        filament_profiles=["silk-pla"],
        process_overrides={"outer_wall_speed": "45"},
    )
    assert [slot["per_part"] for slot in both["filament_process_values"]] == [
        {"wall_loops": "4"},
        {"wall_loops": "4"},
    ]


@native_marks
def test_a_filament_value_past_the_part_settings_bounds_keeps_the_check(
    native_app: TestClient, model: str, fake_lan: FakeLan, pg_conninfo: str
) -> None:
    """#9992 review M5: the baseline read is advisory, so a filament per-part value that
    no part setting may hold lays that slot without the filament's values, never a 500."""
    row = lan_row(native_app, fake_lan)
    long = "9" * (MAX_PROCESS_VALUE_LENGTH + 1)
    ref = sb_preset(native_app, pg_conninfo, "Long PLA @H2C", {"outer_wall_speed": long})
    on_the_spool(native_app, ref)

    check = native_check(native_app, make_output(native_app, model), row)

    assert check["filament_process_values"][0]["per_part"] == {"outer_wall_speed": long}
    assert not check["slot_part_settings"]
    assert check["slot_inexact"] == {}


@native_marks
def test_a_check_of_two_plates_says_the_filament_values_are_unknown(
    native_app: TestClient, model: str, fake_lan: FakeLan, pg_conninfo: str
) -> None:
    """#9992 review I2: each plate has its own slots, so a check of two plates lays no
    filament value, and says the slice may apply some it did not read."""
    row = lan_row(native_app, fake_lan)
    own_filament_preset(native_app, pg_conninfo)
    output = make_output(native_app, model)
    box, block = trimesh.creation.box((10, 10, 10)), trimesh.creation.box((5, 5, 5))
    plates = [
        PlateParts((ColourPart(1, "Color 1", "#F5547C", box),), (1,)),
        PlateParts((ColourPart(2, "Color 2", "#FFFFFF", block),), (2,)),
    ]
    rewrite_model(
        native_app,
        output,
        lambda path: write_plates_3mf(plates, ["#F5547C", "#FFFFFF"], path, thumbnails=None),
    )

    check = native_check(native_app, output, row, plate_ids=[1, 2])

    assert check["filament_values_unknown"] is True
    assert check["filament_process_values"] is None
    assert check["filament_print_wide"] is None
    one = native_check(native_app, output, row, plate_ids=[1])
    assert one["filament_values_unknown"] is False
    assert one["filament_print_wide"] == {"initial_layer_speed": "20"}


@native_marks
@pytest.mark.parametrize("error", [ProfileError, ProfileImageError])
def test_an_unreadable_filament_preset_keeps_the_check(
    native_app: TestClient,
    model: str,
    fake_lan: FakeLan,
    pg_conninfo: str,
    monkeypatch: pytest.MonkeyPatch,
    error: type[ProfileError],
) -> None:
    """The baseline read is advisory: a preset whose file cannot be read (deleted, not
    flattening over the image's tree, no image) leaves its slot out and the check still
    answers, as a failed read of the process's values does."""
    row = lan_row(native_app, fake_lan)
    own_filament_preset(native_app, pg_conninfo)

    async def unreadable(*_: object) -> None:
        raise error("the native slicer cannot read it")

    monkeypatch.setattr(process_values, "own_flat", unreadable)

    check = native_check(native_app, make_output(native_app, model), row)

    assert check["filament_process_values"] is None
    assert check["filament_print_wide"] is None
    assert "1" not in (check["slot_part_settings"] or {})


@native_marks
def test_the_check_names_no_values_when_off(
    native_app: TestClient, model: str, fake_lan: FakeLan, pg_conninfo: str
) -> None:
    row = lan_row(native_app, fake_lan)
    own_filament_preset(native_app, pg_conninfo)

    check = native_check(
        native_app, make_output(native_app, model), row, filament_process_values=False
    )

    assert check["filament_process_values"] is None
    assert check["filament_print_wide"] is None
    assert "1" not in (check["slot_part_settings"] or {})


@respx.mock
def test_the_check_names_none_on_bambuddys_slicer(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Bambuddy's slicer applies no filament process values, even where the image's tree
    and ScadBuddy's presets are there (as in the image) and a slot's preset has some (a
    stand-in read answers them here)."""
    slicing: Slicing = app_state(client).components.get(SLICING)
    slicing.__dict__["profiles"] = Profiles(PROFILES, own=slicing.own)

    async def values(refs: Any, profiles: Any) -> dict[int, dict[str, str]]:
        return {1: dict(FILAMENT_VALUES)}

    monkeypatch.setattr(print_run, "slot_process_values", values)
    output_id = prepared(client, model)
    routes()
    preset_values({"top_shell_layers": "5"})

    check = client.post(f"/api/v1/print/outputs/{output_id}/check{WITH_VALUES}", json=body())

    assert check.status_code == 200, check.text
    assert check.json()["filament_process_values"] is None
    assert check.json()["filament_print_wide"] is None
