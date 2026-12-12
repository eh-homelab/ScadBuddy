"""A slice plan's presets as one Bambu Studio project config (#10164)."""

from __future__ import annotations

import json
from typing import Any

import pytest

from scadbuddy.slicing.presets import PresetFiles, apply_overrides
from scadbuddy.slicing.profiles import Profiles
from scadbuddy.slicing.project import (
    MAX_PROJECT_FILAMENTS,
    ProjectFilamentsError,
    TooManyFilamentsError,
    machine_options,
    project_config,
    settings_file,
)
from tests.conftest import SLICER_PROFILES_DIR

MACHINE = "Test Printer 0.4 nozzle"

#: What a laid-out 3MF states of its own (`send._laid_out_for`).
OWN: dict[str, Any] = {
    "filament_colour": ["#FF0000", "#00FF00"],
    "filament_map": ["1", "1"],
    "wipe_tower_x": ["165"],
    "nozzle_diameter": ["0.2"],
    "print_settings_id": "ScadBuddy",
    "printer_settings_id": "ScadBuddy",
    "filament_settings_id": ["ScadBuddy", "ScadBuddy"],
}


def _doc(flat: dict[str, Any]) -> bytes:
    return json.dumps(flat).encode()


def _files(profiles: Profiles, process: dict[str, Any] | None = None) -> PresetFiles:
    return PresetFiles(
        machine=_doc(profiles.machine(MACHINE)),
        process=_doc(process or profiles.process("leaf")),
        filaments=[_doc(profiles.filament("Test PLA")), _doc(profiles.filament("Test PETG"))],
    )


def test_the_presets_are_named_and_their_options_packaged(profiles: Profiles) -> None:
    config = project_config(OWN, _files(profiles), profiles)

    assert config["print_settings_id"] == "leaf"
    assert config["printer_settings_id"] == MACHINE
    assert config["filament_settings_id"] == ["Test PLA", "Test PETG"]
    # The process preset's own options, flattened over its parents.
    assert config["layer_height"] == "0.16" and config["sparse_infill_density"] == "15%"
    # Each machine option, in place of what the file said of its own.
    machine = profiles.machine(MACHINE)
    assert config["nozzle_diameter"] == machine["nozzle_diameter"] != OWN["nozzle_diameter"]
    assert (config["name"], config["from"]) == ("project_settings", "project")
    assert config["version"] == profiles.version


def test_what_only_the_file_states_is_kept(profiles: Profiles) -> None:
    config = project_config(OWN, _files(profiles), profiles)

    for key in ("filament_colour", "filament_map", "wipe_tower_x"):
        assert config[key] == OWN[key]


def test_each_filament_option_is_one_list_in_slot_order(profiles: Profiles) -> None:
    config = project_config(OWN, _files(profiles), profiles)

    assert config["filament_type"] == ["PLA", "PETG"]
    assert config["nozzle_temperature"] == ["210", "220"]
    assert config["filament_self_index"] == ["1", "2"]


def test_a_preset_file_says_nothing_of_itself_in_the_project(profiles: Profiles) -> None:
    config = project_config(OWN, _files(profiles), profiles)

    for key in ("type", "setting_id", "instantiation", "inherits", "filament_id"):
        assert key not in config


def test_a_filament_with_variants_owns_one_index_per_variant(profiles: Profiles) -> None:
    two = {
        **profiles.filament("Test PLA"),
        "filament_extruder_variant": ["Direct Drive Standard", "Direct Drive High Flow"],
        "nozzle_temperature": ["220", "230"],
        "filament_dev_drying_time": ["8", "8"],
    }
    one = {
        **profiles.filament("Test PETG"),
        "filament_extruder_variant": ["Direct Drive Standard"],
        "filament_dev_drying_time": "12",
    }
    files = _files(profiles).model_copy(update={"filaments": [_doc(two), _doc(one)]})

    config = project_config(OWN, files, profiles)

    assert config["filament_self_index"] == ["1", "1", "2"]
    assert config["nozzle_temperature"] == ["220", "230", "220"]
    # A scalar is one value of its filament.
    assert config["filament_dev_drying_time"] == ["8", "8", "12"]
    assert config["filament_dev_value_count"] == ["filament_dev_drying_time:2,1"]


def test_an_option_one_filament_lacks_is_left_to_bambu_studio(profiles: Profiles) -> None:
    extra = {**profiles.filament("Test PLA"), "filament_notes": "dry it"}
    files = _files(profiles).model_copy(
        update={"filaments": [_doc(extra), _doc(profiles.filament("Test PETG"))]}
    )

    assert "filament_notes" not in project_config(OWN, files, profiles)


def test_an_override_is_listed_as_a_change_to_the_system_preset(profiles: Profiles) -> None:
    process = apply_overrides(profiles.process("leaf"), {"sparse_infill_density": "20%"})
    process["curr_bed_type"] = "Textured PEI Plate"

    config = project_config(OWN, _files(profiles, process), profiles)

    assert config["sparse_infill_density"] == "20%"
    assert config["curr_bed_type"] == "Textured PEI Plate"
    # The process first, then each filament, then the printer. The plate type is the
    # project's choice, not a change to the preset.
    assert config["different_settings_to_system"] == [
        "sparse_infill_density",
        "",
        "",
        "",
    ]


def test_a_preset_the_tree_lacks_lists_no_change(profiles: Profiles) -> None:
    own = {**profiles.process("leaf"), "name": "My process", "layer_height": "0.12"}

    config = project_config(OWN, _files(profiles, own), profiles)

    assert config["print_settings_id"] == "My process"
    assert config["layer_height"] == "0.12"
    assert config["different_settings_to_system"][0] == ""


def test_the_file_is_the_writers_json(profiles: Profiles) -> None:
    written = settings_file(project_config(OWN, _files(profiles), profiles))

    assert written.endswith(b"\n")
    assert json.loads(written) == project_config(OWN, _files(profiles), profiles)


@pytest.mark.requires_slicer_profiles
def test_an_h2c_project_has_what_bambu_studio_saves() -> None:
    """With the image's own presets: the ids, indexes and counts Bambu Studio 02.09.02.62
    wrote into a project it saved for an H2C with these presets (measured 2026-12-09,
    `slicing/project.py`)."""
    profiles = Profiles(SLICER_PROFILES_DIR)
    files = PresetFiles(
        machine=_doc(profiles.machine("Bambu Lab H2C 0.4 nozzle")),
        process=_doc(profiles.process("0.20mm Standard @BBL H2C")),
        filaments=[
            _doc(profiles.filament("Generic PLA @BBL H2C 0.4 nozzle")),
            _doc(profiles.filament("Bambu PLA Basic @BBL H2C")),
        ],
    )

    config = project_config(OWN, files, profiles)

    assert config["filament_ids"] == ["GFL99", "GFA00"]
    variants = len(config["filament_extruder_variant"])
    assert len(config["filament_self_index"]) == variants
    assert len(config["nozzle_temperature"]) == variants
    assert config["different_settings_to_system"] == ["", "", "", ""]
    assert config["printable_height"] and config["printable_area"]


def test_presets_that_are_not_one_per_filament_are_refused(profiles: Profiles) -> None:
    """#10171: Bambu Studio refuses such a config and loads the geometry only."""
    ten = {**OWN, "filament_colour": ["#FF0000"] * 10}

    with pytest.raises(ProjectFilamentsError) as raised:
        project_config(ten, _files(profiles), profiles)

    assert (raised.value.filaments, raised.value.presets) == (10, 2)


@pytest.mark.requires_slicer_profiles
def test_ten_h2c_filaments_pass_bambu_studios_length_check() -> None:
    """`filament_variant_lengths_valid` (PrintConfig.cpp, v02.09.02.62): one
    `filament_self_index` per `filament_extruder_variant`, at least one per
    `filament_colour`; and every filament has its own index."""
    profiles = Profiles(SLICER_PROFILES_DIR)
    names = ["Bambu PETG Basic @BBL H2C 0.4 nozzle", "Bambu PLA Basic @BBL H2C"] * 5
    files = PresetFiles(
        machine=_doc(profiles.machine("Bambu Lab H2C 0.4 nozzle")),
        process=_doc(profiles.process("0.20mm Standard @BBL H2C")),
        filaments=[_doc(profiles.filament(name)) for name in names],
    )
    own = {**OWN, "filament_colour": [f"#0000{slot:02X}" for slot in range(10)]}

    config = project_config(own, files, profiles)

    variants = config["filament_extruder_variant"]
    index = config["filament_self_index"]
    assert len(variants) == len(index) >= len(config["filament_colour"]) == 10
    assert sorted({int(value) for value in index}) == list(range(1, 11))
    assert config["filament_settings_id"] == names
    assert len(config["filament_ids"]) == 10
    # The process, each filament, the printer (`PresetBundle::full_fff_config`).
    assert len(config["different_settings_to_system"]) == 12


def _many(profiles: Profiles, count: int) -> tuple[dict[str, Any], PresetFiles]:
    own = {**OWN, "filament_colour": ["#FF0000"] * count}
    files = _files(profiles).model_copy(
        update={"filaments": [_doc(profiles.filament("Test PLA"))] * count}
    )
    return own, files


def test_a_project_holds_bambu_studios_most_filaments(profiles: Profiles) -> None:
    own, files = _many(profiles, MAX_PROJECT_FILAMENTS)

    config = project_config(own, files, profiles)

    assert len(config["filament_settings_id"]) == MAX_PROJECT_FILAMENTS
    assert len(config["filament_self_index"]) == MAX_PROJECT_FILAMENTS


def test_more_filaments_than_bambu_studio_holds_are_refused(profiles: Profiles) -> None:
    own, files = _many(profiles, MAX_PROJECT_FILAMENTS + 1)

    with pytest.raises(TooManyFilamentsError):
        project_config(own, files, profiles)


def test_each_value_is_written_as_bambu_studio_writes_its_type(profiles: Profiles) -> None:
    """#10229: BBL's own preset files state a few values in a form Bambu Studio reads
    and never writes, and it rewrote each when it saved the project."""
    process = {
        **profiles.process("leaf"),
        "top_surface_density": "100",
        "monotonic_travel_into_wall": "45.0",
        "enable_long_retraction_when_cut": ["2"],
    }
    own = {**OWN, "best_object_pos": "0.3x0.5", "printable_area": ["0x0", "330x0"]}

    config = project_config(own, _files(profiles, process), profiles)

    # coPercent: the sign is written.
    assert config["top_surface_density"] == "100%"
    assert config["monotonic_travel_into_wall"] == "45%"
    assert config["sparse_infill_density"] == "15%"
    # coPoint: a comma. coPoints keeps the x.
    assert config["best_object_pos"] == "0.3,0.5"
    assert config["printable_area"] == ["0x0", "330x0"]
    # coInt: one value, not a list of one.
    assert config["enable_long_retraction_when_cut"] == "2"


def test_a_value_of_no_known_form_is_kept(profiles: Profiles) -> None:
    process = {
        **profiles.process("leaf"),
        "top_surface_density": "dense",
        "enable_long_retraction_when_cut": ["1", "2"],
        "not_a_bambu_studio_option": ["1"],
    }
    own = {**OWN, "best_object_pos": "left"}

    config = project_config(own, _files(profiles, process), profiles)

    assert config["top_surface_density"] == "dense"
    assert config["enable_long_retraction_when_cut"] == ["1", "2"]
    assert config["not_a_bambu_studio_option"] == ["1"]
    assert config["best_object_pos"] == "left"


def test_a_list_of_percents_keeps_its_unset_entries(profiles: Profiles) -> None:
    own = {**OWN, "filament_shrink": ["100", "nil", "99.5%"]}

    config = project_config(own, _files(profiles), profiles)

    assert config["filament_shrink"] == ["100%", "nil", "99.5%"]


def test_the_printer_presets_options_hold_nothing_the_file_states(profiles: Profiles) -> None:
    """#10229: the export reads a printer's extruders from these, so a count an
    uploaded 3MF states never sizes them."""
    files = _files(profiles)
    stated = {**OWN, "extruder_max_nozzle_count": [str(10**18)]}

    assert project_config(stated, files, profiles)["extruder_max_nozzle_count"] == [str(10**18)]
    machine = machine_options(files)
    assert "extruder_max_nozzle_count" not in machine
    assert machine["nozzle_diameter"] == json.loads(files.machine)["nozzle_diameter"]
    assert machine["nozzle_diameter"] != OWN["nozzle_diameter"]
