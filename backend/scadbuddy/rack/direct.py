"""A nozzle rack whose hotends each have their own AMS slot: the H3C's, fed by an AMS-3H
(#10333). Pure: no I/O.

On the H2C the printer, or ``nozzle_mapping``, picks a rack hotend for a filament. On the
H3C the tray decides it: the AMS-3H's slot ``k`` feeds the hotend at rack position ``k + 1``
and no other. Two sources agree:

- Bambu Studio v02.09.02.65 calls it a direct connected rack and maps a filament's nozzle by
  the position of its tray (``DevNozzleRack::IsDirectConnectedRack``;
  ``src/slic3r/GUI/SelectMachine.cpp``, ``get_mapped_nozzles``). It asks the printer for no
  nozzle mapping there, so its print carries none.
- Prod's H3C report of 2026-12-13
  (``tools/go/core/internal/rackusage/testdata/h3c-nozzle.json``): the hotends with
  ``addr_id`` 0, 1, 3, 4, 5 and 8 report ``snow`` ``32 << 8 | addr_id``, the slot of the
  same number in unit 32.

So the slice must fit the hotend each chosen slot feeds. Nothing swaps in another one, and a
0.2 mm hotend given a file sliced for 0.4 mm prints with the wrong nozzle.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import NamedTuple

from scadbuddy.bambuddy.filaments3mf import SlicedNozzle
from scadbuddy.bambuddy.models import AmsUnit, NozzleInfo, NozzleRackSlot, PrinterStatus
from scadbuddy.bambuddy.trays import tray_label, tray_of_spool_id, unit_label
from scadbuddy.printers.ams_types import AmsType

#: The AMS types whose slots each feed one hotend. The AMS-3P (``ZMULTI_B``) is a rack AMS
#: too, but no report has shown which hotend its slots feed, so a print from one is refused.
DIRECT_TYPES = frozenset({AmsType.ZMULTI_A})
#: The first rack hotend's id (Bambu Studio's ``addr_id + 0x10``, ``DevNozzle::GetNozzlePosId``).
_FIRST_RACK_ID = 16
#: Each flow letter of a nozzle's type code (its second: ``HS01``, ``HH01``, ``HT01``) as the
#: slicer names the flow (``DevNozzleSystem.cpp`` L37-L96 at v02.09.02.65).
_FLOWS = {"S": "Standard", "H": "High Flow", "U": "TPU High Flow", "T": "TPU285"}


class SlicedFor(NamedTuple):
    """A filament slot of the print: the tray chosen for it, and the nozzle it is sliced for."""

    slot_id: int
    spool_id: int
    nozzle_diameter: str
    volume_type: str


def direct_unit(status: PrinterStatus | None) -> AmsUnit | None:
    """The AMS whose slots each feed one hotend, or ``None`` on a printer with none."""
    if status is None:
        return None
    return next((unit for unit in status.ams if unit.ams_type in DIRECT_TYPES), None)


def slot_hotend(status: PrinterStatus, slot: int) -> NozzleRackSlot | None:
    """The hotend the direct AMS's ``slot`` (from 0) feeds: the one whose ``addr_id`` it is,
    the one on the carriage too, which the report lists as id 0. ``None`` when no hotend, or
    more than one, claims that place."""
    found = [hotend for hotend in status.nozzle_rack if _place(hotend) == slot]
    return found[0] if len(found) == 1 else None


def _place(hotend: NozzleRackSlot) -> int | None:
    if hotend.addr_id is not None:
        return hotend.addr_id
    return hotend.id - _FIRST_RACK_ID if hotend.id >= _FIRST_RACK_ID else None


def flow_name(nozzle: NozzleInfo) -> str | None:
    """The nozzle's flow as the slicer names it, or ``None`` for a code this does not know."""
    code = nozzle.nozzle_type or ""
    return _FLOWS.get(code[1]) if len(code) > 1 and code[0] == "H" else None


def _size(value: str) -> float | None:
    try:
        return round(float(value), 2)
    except ValueError:
        return None


def fits(nozzle: NozzleInfo, diameter: str, volume_type: str) -> bool:
    """Whether ``nozzle`` is of the size and flow a slice names. One the printer does not
    say the size or flow of does not fit."""
    size, flow = _size(nozzle.nozzle_diameter), flow_name(nozzle)
    return (
        size is not None
        and size == _size(diameter)
        and flow is not None
        and flow.casefold() == volume_type.strip().casefold()
    )


def fitting_hotends(status: PrinterStatus | None, diameter: str, volume_type: str) -> int:
    """How many of a direct rack's hotends fit; 0 on a printer with no direct rack."""
    if status is None or direct_unit(status) is None:
        return 0
    return sum(fits(hotend, diameter, volume_type) for hotend in status.nozzle_rack)


def _described(nozzle: NozzleInfo) -> str:
    size, flow = _size(nozzle.nozzle_diameter), flow_name(nozzle)
    return f"a {size:g} mm {flow or 'unknown'} hotend" if size else "a hotend of unknown size"


def hotend_refusals(status: PrinterStatus, wanted: Iterable[SlicedFor]) -> list[str]:
    """Why a print from these slots cannot start on ``status``'s direct rack, one sentence
    per filament slot whose tray is no slot of the direct AMS, or feeds a hotend other than
    the one it is sliced for. A slot with an SB spool's number (no tray yet) is left out: the
    start judges it once a tray holds it. Empty on a printer with no direct rack."""
    unit = direct_unit(status)
    if unit is None:
        return []
    refused: list[str] = []
    for item in wanted:
        tray = tray_of_spool_id(item.spool_id)
        if tray is None:
            continue
        if tray[0] != unit.id:
            refused.append(
                f"Filament {item.slot_id} is not in the {unit_label(unit.id, unit.ams_type)}, the"
                " only unit ScadBuddy can start a print on this printer from."
            )
            continue
        place = tray_label(unit.id, tray[1], unit.ams_type)
        hotend = slot_hotend(status, tray[1])
        if hotend is None:
            refused.append(f"The printer reports no hotend for {place}.")
        elif not fits(hotend, item.nozzle_diameter, item.volume_type):
            size = _size(item.nozzle_diameter)
            refused.append(
                f"{place} feeds {_described(hotend)}, and filament {item.slot_id} is sliced"
                f" for {f'{size:g}' if size else 'an unknown'} mm {item.volume_type}."
            )
    return refused


def file_refusals(
    status: PrinterStatus,
    printer: str,
    trays: Mapping[int, int],
    sliced: Mapping[int, SlicedNozzle] | None,
) -> list[str]:
    """Why a sliced plate cannot start on ``printer``, a printer whose AMS slots pick its
    hotends: every filament it prints must be in an AMS-3H slot whose hotend is the one it
    was sliced for. ``sliced`` is what the file itself says of each slot
    (`filaments3mf.SlicedPlate.slot_nozzles`): the slicer can give two filaments of one
    print different flows. ``trays`` are the trays chosen, by slot. Nothing is guessed: a
    file that does not say, one for another kind of printer, or a printer that reports no
    AMS-3H is refused too (#10333)."""
    if direct_unit(status) is None:
        return [f"{printer} reports no AMS-3H, so its hotends' slots are not known."]
    if sliced is None:
        return [
            f"The sliced file does not say which of {printer}'s nozzles each filament"
            " is for. Slice it for this printer, then print again."
        ]
    return [
        f"Filament {slot} has no AMS slot chosen." for slot in sliced if slot not in trays
    ] + hotend_refusals(
        status,
        [
            SlicedFor(slot, trays[slot], nozzle.diameter, nozzle.volume_type)
            for slot, nozzle in sliced.items()
            if slot in trays
        ],
    )
