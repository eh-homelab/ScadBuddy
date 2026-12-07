"""`scadbuddy.slicing.part_keys`: the keys Bambu Studio takes per part, read from
`PrintRegionConfig` at the pinned tag by `scripts/generate_part_keys.py`."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType

import pytest

from scadbuddy.bambuddy.process_overrides import FEATURE_FILAMENT_KEYS
from scadbuddy.slicing import part_keys
from scadbuddy.slicing.profiles import Profiles
from tests.conftest import SLICER_PROFILES_DIR

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "generate_part_keys.py"


def _script() -> ModuleType:
    spec = importlib.util.spec_from_file_location("generate_part_keys", SCRIPT)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


HEADER = """\
PRINT_CONFIG_CLASS_DEFINE(
    PrintObjectConfig,

    ((ConfigOptionFloat,               brim_width))
    ((ConfigOptionFloat,               elefant_foot_compensation))
)

PRINT_CONFIG_CLASS_DEFINE(
    PrintRegionConfig,

    //BBS
    ((ConfigOptionInt,                 wall_loops))
    //((ConfigOptionBool,              commented_out))
    ((ConfigOptionEnum<InfillPattern>, sparse_infill_pattern))
    ((ConfigOptionFloatsNullable,      outer_wall_speed)) // trailing note
    ((ConfigOptionFloat, bridge_flow))
)

PRINT_CONFIG_CLASS_DEFINE(
    PrintConfig,

    ((ConfigOptionFloat,               layer_height))
)
"""


def test_region_keys_reads_the_region_class_only() -> None:
    assert _script().region_keys(HEADER) == [
        "wall_loops",
        "sparse_infill_pattern",
        "outer_wall_speed",
        "bridge_flow",
    ]


def test_region_keys_skips_the_feature_filament_keys() -> None:
    header = HEADER.replace(
        "((ConfigOptionFloat, bridge_flow))",
        "((ConfigOptionInt, wall_filament))\n"
        "    ((ConfigOptionInt, sparse_infill_filament))\n"
        "    ((ConfigOptionInt, solid_infill_filament))",
    )
    keys = _script().region_keys(header)
    assert not {"wall_filament", "sparse_infill_filament", "solid_infill_filament"} & set(keys)
    assert "outer_wall_speed" in keys


def test_region_keys_names_the_missing_class() -> None:
    with pytest.raises(ValueError, match="PrintRegionConfig"):
        _script().region_keys(HEADER.replace("PrintRegionConfig,", "OtherConfig,"))


def test_part_keys_hold_region_keys_only() -> None:
    assert {"outer_wall_speed", "bridge_flow", "wall_loops", "sparse_infill_density"} <= (
        part_keys.PART_KEYS
    )
    for key in (
        "layer_height",
        "elefant_foot_compensation",
        "initial_layer_speed",
        "wall_filament",
    ):
        assert key not in part_keys.PART_KEYS
    assert part_keys.SOURCE.endswith(
        f"/v{part_keys.BAMBU_STUDIO_VERSION}/src/libslic3r/PrintConfig.hpp"
    )


@pytest.mark.requires_slicer_profiles
def test_part_keys_match_the_image() -> None:
    profiles = Profiles.installed(SLICER_PROFILES_DIR)
    assert profiles is not None
    assert profiles.version == part_keys.BAMBU_STUDIO_VERSION


def test_the_generator_keeps_the_same_feature_filament_keys() -> None:
    assert frozenset(FEATURE_FILAMENT_KEYS) == _script().FEATURE_FILAMENT_KEYS
