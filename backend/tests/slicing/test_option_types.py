"""`scadbuddy.slicing.option_types`: the type of each Bambu Studio option, read from
`PrintConfig.cpp` at the pinned tag by `scripts/generate_option_types.py`."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType

import pytest

from scadbuddy.slicing import option_types
from scadbuddy.slicing.profiles import Profiles
from tests.conftest import SLICER_PROFILES_DIR

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "generate_option_types.py"


def _script() -> ModuleType:
    spec = importlib.util.spec_from_file_location("generate_option_types", SCRIPT)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


SOURCE = """\
    def = this->add("layer_height", coFloat);
    def->label = L("Layer height");

    def           = this->add( "best_object_pos" ,coPoint );
    //def = this->add("commented_out", coBool);
    def = this->add("top_surface_density", coPercent); // def = this->add("trailing", coInt);
    def = this->add_nullable("retract_before_wipe", coPercents);
"""


def test_option_types_reads_each_definition() -> None:
    assert _script().option_types(SOURCE) == {
        "layer_height": "coFloat",
        "best_object_pos": "coPoint",
        "top_surface_density": "coPercent",
        "retract_before_wipe": "coPercents",
    }


def test_the_table_holds_the_types_the_project_writer_reads() -> None:
    types = option_types.OPTION_TYPES
    assert types["best_object_pos"] == types["default_wipe_tower_pos"] == "coPoint"
    assert types["printable_area"] == "coPoints"
    assert types["top_surface_density"] == types["monotonic_travel_into_wall"] == "coPercent"
    assert types["enable_long_retraction_when_cut"] == "coInt"
    assert option_types.SOURCE.endswith(
        f"/v{option_types.BAMBU_STUDIO_VERSION}/src/libslic3r/PrintConfig.cpp"
    )


def test_the_generator_writes_the_module_it_is_read_from() -> None:
    rendered = _script().render(
        dict(option_types.OPTION_TYPES), option_types.BAMBU_STUDIO_VERSION, option_types.SOURCE
    )

    assert rendered == Path(option_types.__file__).read_text(encoding="utf-8")


@pytest.mark.requires_slicer_profiles
def test_option_types_match_the_image() -> None:
    profiles = Profiles.installed(SLICER_PROFILES_DIR)
    assert profiles is not None
    assert profiles.version == option_types.BAMBU_STUDIO_VERSION
