"""#11654 — the slicer settings a library 3MF's author changed, and what a print takes."""

from __future__ import annotations

import io
import json
import xml.etree.ElementTree as ET
import zipfile
from collections.abc import AsyncGenerator
from types import SimpleNamespace
from typing import Any, cast

import pytest

from scadbuddy.bambuddy.filaments3mf import AUTHOR_VERSION, LocalFilaments, read_filaments
from scadbuddy.bambuddy.file_settings import (
    CHANGES,
    AuthorChanges,
    FilamentChanges,
    author_changes,
    fit,
    opening_process,
    part_changes,
)
from scadbuddy.bambuddy.print_run import PrintRunRequest
from scadbuddy.bambuddy.print_source import LibrarySource
from scadbuddy.bambuddy.runs import run_key
from scadbuddy.orders.models import Quote
from scadbuddy.orders.printing import quoted_setup
from scadbuddy.print_library.reads import LibraryReads
from tests.support.fixtures import makerworld_path

#: As Bambu Studio 2.x writes an H2C project of two filaments: one value per filament and
#: extruder variant, and empty entries between the last filament's keys and the printer's.
H2C = {
    "printer_model": "Bambu Lab H2C",
    "nozzle_diameter": ["0.4", "0.4"],
    "print_settings_id": "Peacock 0.12mm",
    "inherits_group": ["0.12mm High Quality @BBL H2C", "", "", ""],
    "filament_type": ["PLA", "PETG"],
    "filament_self_index": ["1", "1", "2", "2"],
    "different_settings_to_system": [
        "enable_support;wall_loops;outer_wall_speed;layer_height;line_width;post_process;"
        "top_one_wall_type;not_in_the_project;curr_bed_type;change_filament_gcode",
        "nozzle_temperature;filament_colour;filament_vendor;filament_start_gcode",
        "nozzle_temperature;filament_flow_ratio",
        "",
        "",
        "machine_start_gcode;machine_max_speed_x",
    ],
    "enable_support": "1",
    "wall_loops": "4",
    "outer_wall_speed": ["60", "60"],
    "layer_height": "0.12",
    "line_width": "110%",
    "post_process": ["/bin/sh evil"],
    "top_one_wall_type": "not apply",
    "curr_bed_type": "Textured PEI Plate",
    "change_filament_gcode": ";swap",
    "nozzle_temperature": ["225", "230", "250", "250"],
    "filament_flow_ratio": ["0.98", "0.98", "0.95", "0.95"],
    "filament_colour": ["#FF0000", "#00FF00"],
    "filament_vendor": ["Bambu Lab", "Bambu Lab"],
    "filament_start_gcode": ["; one", "; two"],
    "machine_start_gcode": "G28",
    "machine_max_speed_x": ["500", "200"],
}


def _changes(settings: dict[str, Any] | None = None) -> AuthorChanges:
    read = author_changes(settings if settings is not None else H2C)
    assert read is not None
    return read


def _left(taken: Any, scope: str) -> dict[str, str]:
    return {entry.key: entry.reason for entry in taken.left_out if entry.scope == scope}


# ── reading the file ────────────────────────────────────────────────────────────────


def test_the_changed_settings_are_read_with_their_values() -> None:
    read = _changes()

    assert (read.printer_model, read.nozzle) == ("Bambu Lab H2C", "0.4")
    assert (read.process, read.process_parent) == (
        "Peacock 0.12mm",
        "0.12mm High Quality @BBL H2C",
    )
    # The plate type is the dialog's own step, and a key with no value says nothing.
    assert read.settings == {
        "enable_support": "1",
        "wall_loops": "4",
        "outer_wall_speed": "60",
        "layer_height": "0.12",
        "line_width": "110%",
        "post_process": "/bin/sh evil",
        "top_one_wall_type": "not apply",
        "change_filament_gcode": ";swap",
    }


def test_each_filaments_changes_are_its_own_values() -> None:
    """A list per filament and extruder variant is split by ``filament_self_index``; one
    value for each variant is one value."""
    assert _changes().filaments == {
        1: FilamentChanges(
            material="PLA",
            settings={"nozzle_temperature": ["225", "230"], "filament_start_gcode": "; one"},
        ),
        2: FilamentChanges(
            material="PETG",
            settings={"nozzle_temperature": "250", "filament_flow_ratio": "0.95"},
        ),
    }


def test_the_printers_changes_are_the_last_entry() -> None:
    assert _changes().printer_settings == {
        "machine_start_gcode": "G28",
        "machine_max_speed_x": ["500", "200"],
    }


@pytest.mark.parametrize(
    "listed",
    [None, "wall_loops", [], ["wall_loops"], ["wall_loops", 3, "", ""]],
    ids=["absent", "text", "empty", "too-short", "not-text"],
)
def test_a_file_with_no_usable_list_states_no_change(listed: Any) -> None:
    settings = {key: value for key, value in H2C.items() if key != CHANGES}
    if listed is not None:
        settings[CHANGES] = listed
    assert author_changes(settings) is None


def test_a_file_with_nothing_changed_reads_as_that() -> None:
    read = _changes({**H2C, CHANGES: ["", "", "", ""]})
    assert (read.settings, read.printer_settings) == ({}, {})
    assert all(not filament.settings for filament in read.filaments.values())


def test_changes_past_any_real_project_are_not_used() -> None:
    keys = [f"key_{n}" for n in range(4000)]
    huge = {**H2C, CHANGES: [";".join(keys), "", "", ""], **dict.fromkeys(keys, "x" * 200)}
    assert author_changes(huge) is None


MODEL_SETTINGS = """<config>
  <object id="1">
    <metadata key="name" value="fish"/>
    <metadata key="extruder" value="1"/>
    <metadata key="wall_loops" value="5"/>
    <part id="1" subtype="normal_part"><metadata key="sparse_infill_density" value="30%"/></part>
    <part id="2" subtype="normal_part"><metadata key="extruder" value="2"/></part>
    <part id="3" subtype="modifier_part"><metadata key="wall_loops" value="9"/></part>
  </object>
  <object id="2">
    <metadata key="extruder" value="1"/>
    <metadata key="wall_loops" value="5"/>
    <part id="4" subtype="normal_part"/>
  </object>
</config>"""


def test_the_settings_on_parts_are_read_per_slot() -> None:
    """A part's own value, else its object's: the same on every part of the slot, or only
    on some (`mixed`)."""
    read = part_changes(ET.fromstring(MODEL_SETTINGS))

    assert read[1].settings == {"wall_loops": "5"}
    assert read[1].mixed == ["sparse_infill_density"]
    assert (read[2].settings, read[2].mixed) == ({"wall_loops": "5"}, [])


def test_a_file_with_settings_on_parts_alone_is_read() -> None:
    settings = {key: value for key, value in H2C.items() if key != CHANGES}
    read = author_changes(settings, ET.fromstring(MODEL_SETTINGS))
    assert read is not None
    assert read.settings == {}
    assert read.parts[1].settings == {"wall_loops": "5"}


# ── what a print takes ──────────────────────────────────────────────────────────────


def test_a_print_like_the_files_takes_everything_but_the_printers_gcode() -> None:
    taken = fit(_changes(), same_printer=True, nozzle="0.4", materials={1: "PLA", 2: "PETG"})

    assert taken.applied
    assert taken.process == {
        "enable_support": "1",
        "wall_loops": "4",
        "outer_wall_speed": "60",
        "layer_height": "0.12",
        "line_width": "110%",
        "top_one_wall_type": "not apply",
    }
    assert taken.per_part == ["outer_wall_speed", "wall_loops"]
    assert taken.filaments == {
        1: {"nozzle_temperature": ["225", "230"]},
        2: {"nozzle_temperature": "250", "filament_flow_ratio": "0.95"},
    }
    # A script on ScadBuddy's own computer is never run (`is_host_side`).
    assert _left(taken, "process") == {"post_process": "host", "change_filament_gcode": "gcode"}
    assert _left(taken, "filament") == {"filament_start_gcode": "gcode"}
    assert _left(taken, "printer") == {
        "machine_start_gcode": "gcode",
        "machine_max_speed_x": "printer",
    }


def test_another_printer_leaves_out_the_speeds_and_the_filaments_settings() -> None:
    taken = fit(_changes(), same_printer=False, nozzle="0.4", materials={1: "PLA", 2: "PETG"})

    assert "outer_wall_speed" not in taken.process
    assert taken.process["wall_loops"] == "4"
    assert taken.process["layer_height"] == "0.12"
    assert _left(taken, "process")["outer_wall_speed"] == "printer"
    assert taken.filaments == {}
    assert _left(taken, "filament")["nozzle_temperature"] == "printer"


@pytest.mark.parametrize(("values", "taken"), [(["0", "5"], ["0", "5"]), (["5", "5"], "5")])
def test_another_printer_leaves_out_any_option_with_a_value_per_extruder_variant(
    values: list[str], taken: Any
) -> None:
    """By its shape, not its name: it does not end as a speed, an acceleration or a jerk.
    Also when its values are all the same, which is then one value."""
    listed = {
        "small_perimeter_threshold": values,
        "different_settings_to_system": ["small_perimeter_threshold", "", "", ""],
    }
    changes = _changes({**H2C, **listed})

    theirs = fit(changes, same_printer=True, nozzle="0.4", materials={})
    assert theirs.process == {"small_perimeter_threshold": taken}
    another = fit(changes, same_printer=False, nozzle="0.4", materials={})
    assert another.process == {}
    assert _left(another, "process") == {"small_perimeter_threshold": "printer"}


class _Bytes:
    """A library whose file is ``payload``, counting its downloads."""

    def __init__(self, payload: bytes) -> None:
        self.payload = payload
        self.downloads = 0

    async def download_library_file(self, file_id: int) -> AsyncGenerator[bytes]:
        self.downloads += 1
        yield self.payload


@pytest.mark.parametrize("older", [True, False], ids=["older", "same"])
async def test_a_slots_read_of_an_older_version_gives_no_author(older: bool) -> None:
    """#11734: a read made before `AUTHOR_VERSION` may lack what `AuthorChanges` holds now
    (here the keys kept per extruder variant), so the changes come from the file's bytes."""
    listed = {
        "small_perimeter_threshold": ["5", "5"],
        CHANGES: ["small_perimeter_threshold", "", "", ""],
    }
    settings = {**H2C, **listed}
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("Metadata/project_settings.config", json.dumps(settings))
    held = _changes(settings).model_copy(update={"per_variant": []})
    files = _Bytes(buffer.getvalue())
    source = LibrarySource(
        file_id=1_000_000_042,
        colours=["#FF0000"],
        plates=[1],
        file_type="3mf",
        local=LocalFilaments(version=AUTHOR_VERSION - older, author=held),
        files=cast(LibraryReads, files),
    )

    changes = await source.author(None)

    if not older:
        assert changes is held and files.downloads == 0
        return
    assert changes is not None and files.downloads == 1
    assert changes.per_variant == ["small_perimeter_threshold"]
    another = fit(changes, same_printer=False, nozzle="0.4", materials={})
    assert another.process == {}


def test_another_nozzle_size_leaves_out_what_the_nozzle_bounds() -> None:
    """A line width in percent follows the nozzle; the layer height does not."""
    taken = fit(_changes(), same_printer=True, nozzle="0.2", materials={1: "PLA", 2: "PETG"})

    assert _left(taken, "process")["layer_height"] == "nozzle"
    assert _left(taken, "process")["outer_wall_speed"] == "nozzle"
    assert taken.process["line_width"] == "110%"
    in_mm = {**H2C, "line_width": "0.42"}
    narrower = fit(_changes(in_mm), same_printer=True, nozzle="0.2", materials={})
    assert _left(narrower, "process")["line_width"] == "nozzle"


def test_a_spool_of_another_material_takes_none_of_the_slots_settings() -> None:
    taken = fit(_changes(), same_printer=True, nozzle="0.4", materials={1: "PLA Basic", 2: "PLA"})

    assert taken.filaments == {1: {"nozzle_temperature": ["225", "230"]}}
    left = [entry for entry in taken.left_out if entry.scope == "filament" and entry.slot == 2]
    assert {entry.reason for entry in left} == {"material"}


def test_a_slot_that_does_not_print_is_not_named() -> None:
    taken = fit(_changes(), same_printer=True, nozzle="0.4", materials={1: "PLA"})
    assert {entry.slot for entry in taken.left_out if entry.scope == "filament"} == {1}


def test_bambuddys_slicer_takes_no_filament_setting() -> None:
    taken = fit(
        _changes(),
        same_printer=True,
        nozzle="0.4",
        materials={1: "PLA", 2: "PETG"},
        native_slicer=False,
    )
    assert taken.filaments == {}
    assert _left(taken, "filament")["nozzle_temperature"] == "slicer"
    assert taken.process["wall_loops"] == "4"


@pytest.mark.parametrize(
    ("offered", "opens"),
    [
        (["Peacock 0.12mm", "0.12mm High Quality @BBL H2C"], "Peacock 0.12mm"),
        (
            ["0.20mm Standard @BBL H2C", "0.12mm High Quality @BBL H2C"],
            "0.12mm High Quality @BBL H2C",
        ),
        (
            ["0.20mm Standard @BBL P1P", "0.12mm High Quality @BBL P1P"],
            "0.12mm High Quality @BBL P1P",
        ),
        (["0.20mm Standard @BBL P1P"], None),
        ([], None),
    ],
    ids=["its-own", "its-parent", "another-printers", "not-offered", "none"],
)
def test_the_dialog_opens_on_the_files_process(offered: list[str], opens: str | None) -> None:
    assert opening_process(_changes(), offered) == opens


def test_no_changes_open_no_process() -> None:
    assert opening_process(None, ["0.20mm Standard @BBL H2C"]) is None


# ── real files ──────────────────────────────────────────────────────────────────────


#: MakerWorld files as downloaded (`test-fixtures/makerworld/`), with how many settings
#: their author changed in the process preset; ``None`` for a file that states none.
REAL = {
    "1943-mini-articulated-ankylosaurs-keychain-version": True,
    "448-articulated-pumpkin": True,
    "2464-ghost-campfire-light": True,
    "381-olive-oil-bottle-passthrough": False,
    "411-broccoli": False,
}


@pytest.mark.requires_fixtures
@pytest.mark.parametrize(("name", "states"), REAL.items(), ids=list(REAL))
def test_a_real_file_answers_the_values_in_its_own_project(name: str, states: bool) -> None:
    path = makerworld_path(f"{name}.3mf")
    with path.open("rb") as payload:
        author = read_filaments(payload).author
    if not states:
        assert author is None or not author.settings
        return
    with zipfile.ZipFile(path) as archive:
        project = json.loads(archive.read("Metadata/project_settings.config"))
    assert author is not None
    named = set(project[CHANGES][0].split(";"))
    assert author.settings
    assert set(author.settings) <= named
    for key, value in author.settings.items():
        stated = project[key]
        assert value == stated or (isinstance(stated, list) and set(stated) == {value})


# ── the print's own field ───────────────────────────────────────────────────────────


def _request(**fields: Any) -> PrintRunRequest:
    plan = {"slots": [{"slot_id": 1, "spool_id": 9}]}
    choices = {"nozzles": [{"size": "0.4"}]}
    return PrintRunRequest.model_validate({"filament_plan": plan, "choices": choices, **fields})


def test_the_switch_is_part_of_the_run_key_only_when_sent() -> None:
    unset, off = _request(), _request(file_settings=False)
    assert run_key("library:89", unset) == run_key("library:89", _request(file_settings=None))
    assert run_key("library:89", unset) != run_key("library:89", off)


def test_a_file_items_quote_from_before_prints_without_the_files_settings() -> None:
    """It was sliced and priced without them. A model's item has none to leave out."""
    recorded = {"choices": {"nozzles": [{"size": "0.4"}]}}
    quote = cast(Quote, SimpleNamespace(choices=recorded, filament_plan=None))
    since = cast(
        Quote, SimpleNamespace(choices={**recorded, "file_settings": None}, filament_plan=None)
    )

    def switch(of: Quote, *, library_file: bool) -> Any:
        setup = quoted_setup(of, library_file=library_file)
        assert setup is not None
        return setup["file_settings"]

    assert switch(quote, library_file=True) is False
    assert switch(quote, library_file=False) is None
    assert switch(since, library_file=True) is None
