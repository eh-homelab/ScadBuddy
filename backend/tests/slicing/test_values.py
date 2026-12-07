"""Process preset values from the image's BBL profiles (#3818 tier A Task 3): what the
dialog's override checks read on a native run, with no Bambuddy."""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest

from scadbuddy.bambuddy.filament_profiles import profile_overrides
from scadbuddy.bambuddy.models import PresetRef, PresetValues
from scadbuddy.bambuddy.prime_tower import PrimeTowerChoice, prime_tower_warnings
from scadbuddy.bambuddy.supports import support_overrides
from scadbuddy.slicing.own_presets import OwnRow
from scadbuddy.slicing.profiles import ProfileImageError, Profiles
from scadbuddy.slicing.values import NOT_IN_PROFILES, native_values, values_for
from tests.slicing.conftest import PROFILES
from tests.slicing.test_own_presets import PROCESS, SILK, MemoryOwn

LEAF = PresetRef(source="standard", id="leaf")


async def test_a_standard_ref_reads_the_flattened_process(profiles: Profiles) -> None:
    values = await native_values(profiles)(LEAF)
    assert values.resolved and values.reason is None
    assert values.values == profiles.process("leaf")
    assert values.values["wall_loops"] == "3" and values.values["layer_height"] == "0.16"


async def test_a_cloud_ref_reads_the_process_its_setting_id_names(profiles: Profiles) -> None:
    values = await native_values(profiles)(PresetRef(source="cloud", id="GP_LEAF"))
    assert values.resolved and values.values == profiles.process("leaf")


@pytest.mark.parametrize(
    "ref",
    [
        PresetRef(source="local", id="7"),
        PresetRef(source="orca_cloud", id="leaf"),
        PresetRef(source="cloud", id="PPUS1234"),
        # A base preset: never offered, so never read.
        PresetRef(source="standard", id="mid"),
        # A filament's setting_id: not a process.
        PresetRef(source="cloud", id="GF_PLA"),
    ],
)
async def test_a_ref_outside_the_trees_processes_is_unresolved(
    profiles: Profiles, ref: PresetRef
) -> None:
    values = await native_values(profiles)(ref)
    assert values == PresetValues(resolved=False, reason=NOT_IN_PROFILES)


async def test_a_scadbuddy_process_presets_values_are_its_flattened_document() -> None:
    """ScadBuddy's own process preset (#9991): its document over its system parent."""
    profiles = Profiles(PROFILES, own=MemoryOwn({7: PROCESS}, kinds={7: "process"}))
    values = await native_values(profiles)(PresetRef(source="local", id="sb-7"))
    assert values.resolved and values.reason is None
    assert values.values == profiles.process("0.20mm Standard @BBL H2C") | {
        "name": "Mine",
        "wall_loops": "3",
    }


async def test_a_reader_lists_scadbuddys_presets_once() -> None:
    """On the print worker each listing is a CRUD read: one per reader, not per ref."""
    own = MemoryOwn(
        {7: PROCESS, 8: {**PROCESS, "name": "Mine too"}}, kinds={7: "process", 8: "process"}
    )
    listed: list[int] = []
    rows = own.rows

    async def counted() -> list[OwnRow]:
        listed.append(1)
        return await rows()

    own.rows = counted  # type: ignore[method-assign]
    read = native_values(Profiles(PROFILES, own=own))
    for ref in ("sb-7", "sb-8", "sb-99"):
        await read(PresetRef(source="local", id=ref))
    assert len(listed) == 1


@pytest.mark.parametrize("ref", ["sb-99", "sb-12"], ids=["no-such-preset", "a-filament-preset"])
async def test_an_unknown_local_process_ref_is_unresolved(ref: str) -> None:
    profiles = Profiles(PROFILES, own=MemoryOwn({7: PROCESS, 12: SILK}, kinds={7: "process"}))
    values = await native_values(profiles)(PresetRef(source="local", id=ref))
    assert values == PresetValues(resolved=False, reason=NOT_IN_PROFILES)


async def test_a_preset_is_flattened_once_per_reader(
    profiles: Profiles, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[str] = []
    real = profiles.process

    def counting(name: str) -> dict[str, str | list[str]]:
        calls.append(name)
        return real(name)

    monkeypatch.setattr(profiles, "process", counting)
    read = native_values(profiles)
    first, second = await read(LEAF), await read(PresetRef(source="cloud", id="GP_LEAF"))
    assert first == second and calls == ["leaf"]


async def test_profile_overrides_match_bambuddys_for_the_same_values(profiles: Profiles) -> None:
    flat = profiles.process("leaf")

    async def bambuddy(ref: PresetRef) -> PresetValues:
        return PresetValues(resolved=True, values=flat)

    native = await profile_overrides(
        None, LEAF, ["silk-pla"], read=native_values(profiles), native_slicer=True
    )
    assert native == await profile_overrides(
        None, LEAF, ["silk-pla"], read=bambuddy, native_slicer=True
    )
    assert native == ({"outer_wall_speed": ["50", "50"]}, [], ["silk-pla"])


async def test_a_local_process_skips_a_profile_with_a_warning(profiles: Profiles) -> None:
    merged, warnings, _ = await profile_overrides(
        None, PresetRef(source="local", id="7"), ["silk-pla"], read=native_values(profiles)
    )
    assert merged == {}
    assert len(warnings) == 1 and "not one of Bambu Studio's own" in warnings[0].message


async def test_supports_and_the_prime_tower_read_the_native_values(profiles: Profiles) -> None:
    read = native_values(profiles)
    supports, said = await support_overrides(None, LEAF, {"outer_wall_speed": "80"}, read=read)
    assert supports == {"outer_wall_speed": ["80", "80"]} and said == []
    # The fixture's process has no enable_prime_tower: a read preset says so.
    (tower,) = await prime_tower_warnings(None, LEAF, PrimeTowerChoice(enabled=True), read=read)
    assert tower.kind == "prime-tower-unconfirmed"


async def test_a_local_process_withholds_shaped_supports_naming_why(profiles: Profiles) -> None:
    read = native_values(profiles)
    _, said = await support_overrides(
        None, PresetRef(source="local", id="7"), {"outer_wall_speed": "80"}, read=read
    )
    assert said and "not one of Bambu Studio's own" in said[0].message
    assert "Bambuddy" not in said[0].message


async def test_values_for_native_needs_no_client(profiles: Profiles) -> None:
    assert (await values_for(None, native=profiles)(LEAF)).resolved


def test_values_for_without_either_is_refused() -> None:
    with pytest.raises(ValueError, match="Bambuddy client"):
        values_for(None, native=None)


async def test_an_unreadable_tree_is_the_images_error_not_an_unknown_preset(
    tmp_path: Path,
) -> None:
    """A tree cut short or edited by hand is the image's defect (``ProfileImageError``),
    never reported as "not one of Bambu Studio's own presets"."""
    root = tmp_path / "profiles"
    shutil.copytree(PROFILES, root)
    profiles = Profiles(root)
    read = native_values(profiles)
    assert (await read(PresetRef(source="standard", id="0.20mm Standard @BBL H2C"))).resolved
    (root / "BBL" / "process" / "leaf.json").write_text("{not json")
    with pytest.raises(ProfileImageError):
        await read(LEAF)
