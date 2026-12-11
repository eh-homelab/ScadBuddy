"""A printer's nozzles and AMS units as Bambu Studio's project keys (#10229), for the
project a person downloads (``printer_export``). Never for a slice: a print's file keeps
the nozzle stats that steer its grouping (``nozzle_plan.NozzlePlan.nozzle_stats``).

Bambu Studio fills these keys when it syncs a project with a printer, and reads them
back when it opens the project. Read at v02.09.02.62
(https://github.com/bambulab/BambuStudio/tree/v02.09.02.62, 2026-12-10):

- ``src/slic3r/GUI/ExtruderHelpers.cpp`` ``placed_nozzles``: each extruder has as many
  slots as the printer preset's ``extruder_max_nozzle_count``. A rack hotend takes the
  slot of its position, and the hotend on the extruder the first slot that holds none.
- ``src/libslic3r/PresetBundle.cpp`` ``sync_per_slot_nozzle_options_from_full_stat``:
  ``extruder_nozzle_count`` is each extruder's installed nozzles, and
  ``extruder_nozzle_volume_type``, ``extruder_nozzle_diameter`` and
  ``extruder_nozzle_slot`` have one entry per installed nozzle. The slot number counts
  across the extruders, empty slots included.
- ``src/libslic3r/NozzleInventory.cpp`` ``NozzleInventory::export_to`` and
  ``printing_slots``: ``extruder_nozzle_stats`` and ``extruder_nozzle_stats_new`` count,
  per extruder and flow, the nozzles of the project's nozzle size; an extruder with none
  of that size counts every nozzle it has. That holds while
  ``multi_nozzle_diameter_mode`` is off, which this module states.
  ``src/libslic3r/PrintConfig.cpp`` ``save_extruder_nozzle_stats_to_string`` writes each
  extruder as ``<flow>#<count>`` joined by ``|``, in the order of ``NozzleVolumeType``
  (``PrintConfig.hpp``).
- ``NozzleInventory::open_project`` reads the per-slot keys when
  ``per_slot_nozzle_options_consistent`` (``PresetBundle.cpp``) holds: the counts add up
  to the length of each per-nozzle list, and are not all zero.
- ``src/slic3r/GUI/ExtruderHelpers.cpp`` ``collect_ams_ids``: an AMS counts for the
  extruder it feeds, and with the Filament Track Switch for the extruder its inlet rests
  on, as a one-slot unit (the AMS HT) or a four-slot one.
  ``save_extruder_ams_count_to_string`` (``PrintConfig.cpp``) writes each extruder as
  ``<slots>#<count>`` joined by ``|``.
- ``src/slic3r/GUI/Plater.cpp`` ``Sidebar::priv::is_fila_switch_ready`` sets
  ``has_filament_switcher``.

The extruders are in the slicer's order, which the printer preset's
``physical_extruder_map`` maps to the printer's own numbers
(:mod:`scadbuddy.bambuddy.extruders`).
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from scadbuddy.bambuddy.extruders import VOLUME_TYPE, extruder_of, track_switch
from scadbuddy.bambuddy.models import AmsUnit, NozzleInfo, PrinterStatus
from scadbuddy.rack.rank import FIRST_RACK_ID

#: The AMS HT's ids, as ``printers/status.py`` reads them.
_AMS_HT_IDS = range(128, 136)
#: The unit sizes ``collect_ams_ids`` counts.
_UNIT_SLOTS = (1, 4)
#: ``NozzleVolumeType``'s order of the flows a printer reports.
_FLOWS = (VOLUME_TYPE["standard"], VOLUME_TYPE["high_flow"])


@dataclass(frozen=True)
class _Nozzle:
    diameter: float
    flow: str


def _nozzle(info: NozzleInfo | None) -> _Nozzle | None:
    """``info`` as an installed nozzle; ``None`` for a mount the printer reports no size
    for."""
    if info is None:
        return None
    try:
        diameter = float(info.nozzle_diameter)
    except ValueError:
        return None
    if not diameter > 0:
        return None
    return _Nozzle(diameter, VOLUME_TYPE["high_flow" if info.high_flow else "standard"])


def _numbers(value: Any, count: int, default: list[int]) -> list[int]:
    """A printer preset's list of whole numbers, one per extruder; ``default`` where the
    preset states none or one that is not a number."""
    listed = value if isinstance(value, list) else []
    found = list(default)
    for index in range(min(count, len(listed))):
        try:
            found[index] = int(str(listed[index]))
        except ValueError:
            continue
    return found


def _slots(status: PrinterStatus, physical: int, count: int) -> list[_Nozzle | None]:
    """The ``count`` slots of the extruder the printer numbers ``physical``."""
    mounted = _nozzle(status.nozzles[physical] if physical < len(status.nozzles) else None)
    if count <= 1:
        return [mounted]
    slots: list[_Nozzle | None] = [None] * count
    for entry in status.nozzle_rack:
        position = entry.id - FIRST_RACK_ID
        if 0 <= position < count:
            slots[position] = _nozzle(entry)
    if mounted is not None and None in slots:
        slots[slots.index(None)] = mounted
    return slots


def _stats(slots: Sequence[_Nozzle | None], diameter: float | None) -> str:
    installed = [slot for slot in slots if slot is not None]
    printing = [slot for slot in installed if slot.diameter == diameter] or installed
    return "|".join(
        f"{flow}#{sum(slot.flow == flow for slot in printing)}"
        for flow in _FLOWS
        if any(slot.flow == flow for slot in printing)
    )


def _unit_slots(unit: AmsUnit) -> int:
    return 1 if unit.is_ams_ht or unit.id in _AMS_HT_IDS else 4


def _diameter(value: Any) -> float | None:
    try:
        return float(str(value))
    except ValueError:
        return None


def machine_state(status: PrinterStatus, config: Mapping[str, Any]) -> dict[str, Any]:
    """The project keys that state ``status``'s nozzles and AMS units, for a project
    whose config (the printer preset's options among it) is ``config``.

    The nozzle keys are left out when the printer reports no nozzle at all, so the
    project keeps what it stated."""
    sizes = config.get("nozzle_diameter")
    diameters = [_diameter(size) for size in sizes] if isinstance(sizes, list) and sizes else [None]
    extruders = len(diameters)
    identity = list(range(extruders))
    physical = _numbers(config.get("physical_extruder_map"), extruders, identity)
    counts = _numbers(config.get("extruder_max_nozzle_count"), extruders, [1] * extruders)
    slots = [_slots(status, physical[index], counts[index]) for index in range(extruders)]

    state: dict[str, Any] = {}
    if any(slot is not None for extruder in slots for slot in extruder):
        installed = [
            (number, slot)
            for number, slot in enumerate(slot for extruder in slots for slot in extruder)
            if slot is not None
        ]
        stats = [_stats(slots[index], diameters[index]) for index in range(extruders)]
        state.update(
            {
                "extruder_nozzle_count": [
                    str(sum(slot is not None for slot in extruder)) for extruder in slots
                ],
                "extruder_nozzle_slot": [str(number) for number, _ in installed],
                "extruder_nozzle_diameter": [f"{slot.diameter:g}" for _, slot in installed],
                "extruder_nozzle_volume_type": [slot.flow for _, slot in installed],
                "extruder_nozzle_stats": stats,
                "extruder_nozzle_stats_new": list(stats),
                "multi_nozzle_diameter_mode": "0",
            }
        )

    units = {index: dict.fromkeys(_UNIT_SLOTS, 0) for index in range(extruders)}
    for unit in status.ams:
        # A printer with one extruder feeds it from every unit.
        fed = physical[0] if extruders == 1 else extruder_of(unit.id, 0, status)
        if fed in physical:
            units[physical.index(fed)][_unit_slots(unit)] += 1
    state["extruder_ams_count"] = [
        "|".join(f"{size}#{units[index][size]}" for size in _UNIT_SLOTS)
        for index in range(extruders)
    ]
    state["has_filament_switcher"] = "1" if track_switch(status) else "0"
    return state
