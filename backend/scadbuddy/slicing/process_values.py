"""A filament preset's process values, sorted by where a slice uses them.

A key in `PART_KEYS` is written on the printed parts of its slot. Every other key
is print-wide, so one value is taken over the plate's slots: the most careful one
(`CAREFUL`; a fan key has none; a 0 that means the default is skipped, `ZERO_IS_DEFAULT`)
when every slot's value is a number, else the slot
with the largest printed volume.
"""

from __future__ import annotations

import logging
import math
from collections.abc import Mapping, Sequence
from typing import Final, Literal

from scadbuddy.bambuddy.dispatch import SlicePlan
from scadbuddy.bambuddy.models import PresetRef, ProcessValue
from scadbuddy.bambuddy.process_overrides import joined_text
from scadbuddy.render.bambu3mf import PartSettingsUnwritableError, plate_volumes, with_part_defaults
from scadbuddy.slicing.own_presets import sb_id
from scadbuddy.slicing.part_keys import PART_KEYS
from scadbuddy.slicing.presets import PresetFiles, own_flat, with_print_wide
from scadbuddy.slicing.profiles import ProfileError, Profiles

logger = logging.getLogger(__name__)

Order = Literal["lowest", "largest"]

CAREFUL: Final[tuple[tuple[str, Order], ...]] = (
    ("_speed", "lowest"),
    ("_acceleration", "lowest"),
    ("_jerk", "lowest"),
    ("_flow_ratio", "lowest"),
    ("_flow", "lowest"),
    ("_compensation", "largest"),
)

#: The suffixes whose 0 is no value: for each `_acceleration` and `_jerk` key, Bambu Studio
#: (v02.09.02.62, read 2026-12-07) writes no command for a 0. `GCodeWriter::set_acceleration_impl`
#: returns nothing for an acceleration of 0 and `set_jerk_xy` nothing for a jerk under 0.01
#: (https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/GCodeWriter.cpp).
#: `GCode::_extrude` takes `default_acceleration` and `default_jerk` for a role whose own
#: key is 0, and a 0 `default_acceleration` or `default_jerk` turns that control off; a 0
#: `travel_short_distance_acceleration` uses the travel acceleration (`GCode::travel_to`)
#: (https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/GCode.cpp).
#: `PrintConfig.cpp` says the same for `inner_wall_acceleration` and
#: `prime_tower_acceleration`: "0 means using" the default
#: (https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/PrintConfig.cpp).
#: So the most careful value is the lowest non-zero one, and 0 only when every slot's is 0.
ZERO_IS_DEFAULT: Final[tuple[str, ...]] = ("_acceleration", "_jerk")


#: The revision of the filament-values merge rule. Raise it whenever the merge rule changes.
MERGE_REVISION: Final = 2


def careful_order(key: str) -> Order | None:
    if "fan" in key.split("_"):
        return None
    for suffix, order in CAREFUL:
        if key.endswith(suffix):
            return order
    return None


async def slot_process_values(
    refs: Sequence[PresetRef], profiles: Profiles
) -> dict[int, dict[str, ProcessValue]]:
    """The process values of each ScadBuddy filament preset among ``refs``, by slot (the
    position from 1, as a plan's slots are); a slot whose preset is not ScadBuddy's own,
    or has none, is not a key. An advisory read for the print check: a preset that cannot
    be read (`own_flat`'s `ProfileError`, the image's `ProfileImageError` among them) is
    logged and its slot left out, and the run's own slice refuses with the reason."""
    found: dict[int, dict[str, ProcessValue]] = {}
    for slot, ref in enumerate(refs, start=1):
        own_id = sb_id(ref.id) if ref.source == "local" else None
        if own_id is None:
            continue
        try:
            _, values = await own_flat("filament", ref, own_id, profiles)
        except ProfileError as error:
            logger.info(
                "a filament preset's process values could not be read",
                extra={"slot": slot, "ref": ref.id, "error": str(error)},
            )
            continue
        if values:
            found[slot] = values
    return found


def per_part(
    values: Mapping[int, Mapping[str, ProcessValue]],
) -> dict[int, dict[str, ProcessValue]]:
    return {slot: {k: v for k, v in own.items() if k in PART_KEYS} for slot, own in values.items()}


def print_wide(
    values: Mapping[int, Mapping[str, ProcessValue]],
    volumes: Mapping[int, float] | None,
) -> dict[str, ProcessValue]:
    keys = sorted({k for own in values.values() for k in own if k not in PART_KEYS})
    wide: dict[str, ProcessValue] = {}
    for key in keys:
        setters = {slot: own[key] for slot, own in sorted(values.items()) if key in own}
        wide[key] = _merge(key, setters, volumes)
    return wide


def _number(text: str) -> tuple[float, bool] | None:
    percent = text.endswith("%")
    digits = text[:-1] if percent else text
    if "_" in digits:
        return None
    try:
        number = float(digits)
    except ValueError:
        return None
    return (number, percent) if math.isfinite(number) else None


def _merge(
    key: str,
    setters: Mapping[int, ProcessValue],
    volumes: Mapping[int, float] | None,
) -> ProcessValue:
    order = careful_order(key)
    if order is not None and len(setters) > 1:
        merged = _by_order(order, list(setters.values()), key.endswith(ZERO_IS_DEFAULT))
        if merged is not None:
            return merged
    if len(setters) == 1 or not volumes:
        return next(iter(setters.values()))
    return setters[max(setters, key=lambda slot: (volumes.get(slot, 0.0), -slot))]


def _by_order(
    order: Order, candidates: list[ProcessValue], zero_is_default: bool
) -> ProcessValue | None:
    if all(isinstance(c, str) for c in candidates):
        columns = [[c] for c in candidates if isinstance(c, str)]
        picked = _pick_columns(order, columns, zero_is_default)
        return None if picked is None else picked[0]
    lists = [c for c in candidates if isinstance(c, list)]
    if len(lists) != len(candidates) or len({len(c) for c in lists}) != 1:
        return None
    return _pick_columns(order, lists, zero_is_default)


def _pick_columns(order: Order, rows: list[list[str]], zero_is_default: bool) -> list[str] | None:
    """Each position's pick over the slots; with ``zero_is_default`` (`ZERO_IS_DEFAULT`)
    a 0 is left out of the pick while any slot's value there is not 0."""
    picked: list[str] = []
    for column in zip(*rows, strict=True):
        parsed = [_number(text) for text in column]
        numbers = [p for p in parsed if p is not None]
        if len(numbers) != len(parsed) or len({percent for _, percent in numbers}) != 1:
            return None
        pairs = list(zip(column, numbers, strict=True))
        if zero_is_default:
            pairs = [pair for pair in pairs if pair[1][0] != 0] or pairs
        pick = min if order == "lowest" else max
        picked.append(pick(pairs, key=lambda t: t[1][0])[0])
    return picked


def applied_to_copy(
    copy: bytes, files: PresetFiles, plan: SlicePlan, plate_id: int | None
) -> tuple[bytes, bytes, bool]:
    """``copy`` (a laid-out 3MF), ``files``' process file and whether the per-part values
    were skipped, with the filament presets' process values applied (#9992): each slot's
    per-part ones as defaults on its printed parts, and the print-wide ones in the
    process file, merged by the slots' volumes on ``plate_id`` (``None``: the whole
    file). A plan's process override beats both. Per-part values need no slot volumes.
    They are skipped for a copy with a painted part there (`plate_volumes`), which prints
    in several slots' filaments, for a copy with no ``model_settings.config``, and for
    one whose ``model_settings.config`` cannot take them (`with_part_defaults`); the
    print-wide values still apply. Blocking: it parses the plate's meshes."""
    values = files.filament_process_values
    read = plate_volumes(copy, plate_id)
    process = with_print_wide(files.process, print_wide(values, read.volumes), plan)
    defaults = tuple(
        (slot, tuple((k, joined_text(v)) for k, v in sorted(own.items())))
        for slot, own in sorted(per_part(values).items())
        if own
    )
    if not defaults:
        return copy, process, False
    if read.painted or not read.settings:
        return copy, process, True
    try:
        written = with_part_defaults(copy, defaults, skip=frozenset(plan.process_overrides))
    except PartSettingsUnwritableError:
        return copy, process, True
    return written, process, False
