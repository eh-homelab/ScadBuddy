"""`NativeSliceKeys`: a run's reuse lookup builds each plan's presets once (plan
2026-10-16 Task 13 review M4), however many plates share them."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

import pytest

from scadbuddy.bambuddy.dispatch import SlicePlan
from scadbuddy.slicing import start
from scadbuddy.slicing.presets import PresetFiles, native_preset_key
from scadbuddy.slicing.profiles import Profiles


async def test_plates_that_share_a_plan_build_its_presets_once(
    plan: SlicePlan, profiles: Profiles, monkeypatch: pytest.MonkeyPatch
) -> None:
    built: list[SlicePlan] = []

    async def build(plan: SlicePlan, profiles: Profiles, client: Any) -> PresetFiles:
        built.append(plan)
        await asyncio.sleep(0.01)
        return PresetFiles(machine=b"", process=b"", filaments=[], from_bambuddy={"process": "p"})

    monkeypatch.setattr(start, "build_presets", build)
    keys = start.NativeSliceKeys(SimpleNamespace(profiles=profiles), None)  # type: ignore[arg-type]
    other = plan.model_copy(update={"bed_type": "Cool Plate"})

    found = await asyncio.gather(keys.key(plan, 1), keys.key(plan, 2), keys.key(other, 3))

    assert built == [plan, other]
    assert list(found) == [
        native_preset_key(plan, 1, profiles.version, {"process": "p"}),
        native_preset_key(plan, 2, profiles.version, {"process": "p"}),
        native_preset_key(other, 3, profiles.version, {"process": "p"}),
    ]


async def test_the_start_key_matches_the_prepare_key(
    plan: SlicePlan, profiles: Profiles, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The start keys a slice from the files `slice_prepare` builds, filament process
    values included, so the two keys agree (#9992 Ruling 9)."""
    on = plan.model_copy(update={"filament_process_values": True})
    files = PresetFiles(
        machine=b"",
        process=b"",
        filaments=[],
        from_bambuddy={"process": "p"},
        filament_process_values={2: {"wall_loops": "4"}},
    )

    async def build(plan: SlicePlan, profiles: Profiles, client: Any) -> PresetFiles:
        return files

    monkeypatch.setattr(start, "build_presets", build)
    starter = SimpleNamespace(profiles=profiles)
    prepared = native_preset_key(
        on, 1, profiles.version, files.from_bambuddy, files.filament_process_values
    )
    assert await start.native_slice_key(starter, on, 1, None) == prepared  # type: ignore[arg-type]
    assert await start.NativeSliceKeys(starter, None).key(on, 1) == prepared  # type: ignore[arg-type]
    assert "/filament_values_2=" in prepared
