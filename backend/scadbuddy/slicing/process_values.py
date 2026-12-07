"""A filament preset's process values, sorted by where a slice uses them.

A key in `PART_KEYS` is written on the printed parts of its slot. Every other key
is print-wide, so one value is taken over the plate's slots: the most careful one
(`CAREFUL`; a fan key has none) when every slot's value is a number, else the slot
with the largest printed volume.
"""

from __future__ import annotations

import logging
import math
from collections.abc import Mapping, Sequence
from typing import Final, Literal

from scadbuddy.bambuddy.models import PresetRef, ProcessValue
from scadbuddy.slicing.own_presets import sb_id
from scadbuddy.slicing.part_keys import PART_KEYS
from scadbuddy.slicing.presets import own_flat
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
        merged = _by_order(order, list(setters.values()))
        if merged is not None:
            return merged
    if len(setters) == 1 or not volumes:
        return next(iter(setters.values()))
    return setters[max(setters, key=lambda slot: (volumes.get(slot, 0.0), -slot))]


def _by_order(order: Order, candidates: list[ProcessValue]) -> ProcessValue | None:
    if all(isinstance(c, str) for c in candidates):
        columns = [[c] for c in candidates if isinstance(c, str)]
        picked = _pick_columns(order, columns)
        return None if picked is None else picked[0]
    lists = [c for c in candidates if isinstance(c, list)]
    if len(lists) != len(candidates) or len({len(c) for c in lists}) != 1:
        return None
    return _pick_columns(order, lists)


def _pick_columns(order: Order, rows: list[list[str]]) -> list[str] | None:
    picked: list[str] = []
    for column in zip(*rows, strict=True):
        parsed = [_number(text) for text in column]
        numbers = [p for p in parsed if p is not None]
        if len(numbers) != len(parsed) or len({percent for _, percent in numbers}) != 1:
            return None
        pick = min if order == "lowest" else max
        picked.append(pick(zip(column, numbers, strict=True), key=lambda t: t[1][0])[0])
    return picked
