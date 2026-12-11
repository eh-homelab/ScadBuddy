"""A printer's nozzles and AMS units as Bambu Studio's project keys (#10229), for the
project a person downloads (``printer_export``). Never for a slice: a print's file keeps
the nozzle stats that steer its grouping (``nozzle_plan.NozzlePlan.nozzle_stats``).

Bambu Studio fills these keys when it syncs a project with a printer, and reads them
back when it opens the project. Read at v02.09.02.62
(https://github.com/bambulab/BambuStudio/tree/v02.09.02.62, 2026-12-10):

- ``src/slic3r/GUI/ExtruderHelpers.cpp`` ``placed_nozzles``: each extruder has as many
  slots as the printer preset's ``extruder_max_nozzle_count``. A rack hotend takes the
  slot of its position, and the hotend on the extruder the first slot that holds none.
  The rack's hotends are the main extruder's, the one the printer numbers 0
  (``DevNozzle::AtRightExtruder`` and ``GetLogicExtruderId``,
  ``src/slic3r/GUI/DeviceCore/DevNozzleSystem.cpp``; ``MAIN_EXTRUDER_ID``,
  ``DevDefs.h``).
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

The extruders, their slot counts and that map are read from the printer preset alone
(``tests/slicing/test_project.py``
``test_the_printer_presets_options_hold_nothing_the_file_states``), not from the
project's own config, which an uploaded 3MF can state. A slot count
sizes nothing here: an extruder's slots are kept by position (:class:`_Slots`), so a
count of any size costs no memory.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from scadbuddy.bambuddy.extruders import VOLUME_TYPE, extruder_of, track_switch
from scadbuddy.bambuddy.models import AmsUnit, NozzleInfo, PrinterStatus
from scadbuddy.rack.rank import FIRST_RACK_ID

#: The AMS HT's ids, as ``printers/status.py`` reads them.
_AMS_HT_IDS = range(128, 136)
#: The extruder that owns the rack's hotends, by the printer's number
#: (``MAIN_EXTRUDER_ID``, ``src/slic3r/GUI/DeviceCore/DevDefs.h``, v02.09.02.62).
_MAIN_EXTRUDER = 0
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


def _whole(value: Any) -> int | None:
    try:
        return int(str(value))
    except ValueError:
        return None


def _slot_counts(value: Any, extruders: int) -> list[int]:
    """The printer preset's ``extruder_max_nozzle_count``, one per extruder: 1 where the
    preset states none, or one that is no number or below 1 (``slot_count`` in
    ``PrintConfig.cpp`` reads it so)."""
    listed = value if isinstance(value, list) else []
    counts = [1] * extruders
    for index in range(min(extruders, len(listed))):
        count = _whole(listed[index])
        if count is not None and count >= 1:
            counts[index] = count
    return counts


def _physical(value: Any, extruders: int, mounts: int) -> list[int]:
    """The printer preset's ``physical_extruder_map``: each extruder's number on the
    printer. The extruders' own order unless the preset states one number per extruder,
    each a mount the printer reports (below ``mounts``) and no number twice."""
    identity = list(range(extruders))
    if not isinstance(value, list) or len(value) != extruders:
        return identity
    found = [_whole(item) for item in value]
    if any(number is None or not 0 <= number < mounts for number in found):
        return identity
    if len(set(found)) != extruders:
        return identity
    return [number for number in found if number is not None]


#: An extruder's installed nozzles by slot position. Never a list of every slot: the
#: slot count is a preset's number.
_Slots = dict[int, _Nozzle]


def _slots(status: PrinterStatus, physical: int, count: int) -> _Slots:
    """The installed nozzles of the extruder the printer numbers ``physical``, which has
    ``count`` slots."""
    mounted = _nozzle(status.nozzles[physical] if physical < len(status.nozzles) else None)
    slots: _Slots = {}
    if count > 1 and physical == _MAIN_EXTRUDER:
        for entry in status.nozzle_rack:
            position = entry.id - FIRST_RACK_ID
            nozzle = _nozzle(entry)
            if 0 <= position < count and nozzle is not None:
                slots[position] = nozzle
    if mounted is not None:
        # The first slot that holds none: at most one step per installed nozzle.
        free = next(position for position in range(len(slots) + 1) if position not in slots)
        if free < count:
            slots[free] = mounted
    return slots


def _stats(slots: _Slots, diameter: float | None) -> str:
    installed = [slots[position] for position in sorted(slots)]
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


def machine_state(status: PrinterStatus, machine: Mapping[str, Any]) -> dict[str, Any]:
    """The project keys that state ``status``'s nozzles and AMS units. ``machine`` is the
    printer preset's own options (``slicing.project.machine_options``), never the
    project's config.

    The nozzle keys are left out when the printer reports no nozzle at all, so the
    project keeps what it stated."""
    sizes = machine.get("nozzle_diameter")
    diameters = [_diameter(size) for size in sizes] if isinstance(sizes, list) and sizes else [None]
    extruders = len(diameters)
    physical = _physical(machine.get("physical_extruder_map"), extruders, len(status.nozzles))
    counts = _slot_counts(machine.get("extruder_max_nozzle_count"), extruders)
    slots = [_slots(status, physical[index], counts[index]) for index in range(extruders)]

    state: dict[str, Any] = {}
    if any(slots):
        installed = []
        first = 0
        for index in range(extruders):
            installed += [
                (first + position, slots[index][position]) for position in sorted(slots[index])
            ]
            first += counts[index]
        stats = [_stats(slots[index], diameters[index]) for index in range(extruders)]
        state.update(
            {
                "extruder_nozzle_count": [str(len(extruder)) for extruder in slots],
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
