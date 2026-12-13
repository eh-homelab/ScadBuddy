"""Bambu Studio's AMS types and how it numbers their slots, at the slicer's pinned tag
(the Dockerfile's ``BAMBU_STUDIO_VERSION``, v02.09.02.62). Pure: no I/O.

A unit's type is not told by its id: the printer reports it in bits 0-3 of the unit's hex
``info`` (`type_of_info`), and the unit's slots are the trays it reports. Only the rules
Studio applies per type live here, each citing its source:
https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/slic3r/GUI/DeviceCore/DevFilaSystem.cpp
"""

from __future__ import annotations

from enum import IntEnum


class AmsType(IntEnum):
    """Studio's ``DevAmsType`` (``DevDefs.h`` L79-L89 at v02.09.02.62)."""

    EXT_SPOOL = 0
    AMS = 1
    AMS_LITE = 2
    N3F = 3  # AMS 2 Pro
    N3S = 4  # AMS HT
    AMS_LITE_MIXED = 5
    ZMULTI_A = 6  # AMS-3H (the H3C's)
    ZMULTI_B = 7  # AMS-3P


#: The rack AMS types, one slot per hotend of a nozzle rack (``devAmsTypeUtil::IsRackAms``,
#: ``DevDefs.h`` L111-L114).
RACK_TYPES = frozenset({AmsType.ZMULTI_A, AmsType.ZMULTI_B})

#: The global tray of a rack AMS's slot 0 (``DevFilaSystem::GetTrayIndexMap``,
#: ``DevFilaSystem.cpp`` L945-L948); slot ``k`` is this plus ``k``. The same numbers are its
#: slots' bits in ``tray_exist_bits`` (``DevAmsTray::get_tray_flag_bit``, L368-L371).
_RACK_TRAY_BASE = {AmsType.ZMULTI_A: 28, AmsType.ZMULTI_B: 37}

#: Studio's name for a unit of one type that shows no unit letter (``s_ams_display_formats``,
#: ``DevFilaSystem.cpp`` L533-L540).
_RACK_NAMES = {AmsType.ZMULTI_A: "AMS-3H", AmsType.ZMULTI_B: "AMS-3P"}


def type_of_info(info: object) -> AmsType | None:
    """The type in a unit's hex ``info``: bits 0-3, as ``DevFilaSystemParser::ParseAmsInfo``
    reads it (``DevUtil::get_flag_bits(info, 0, 4)``, L1442-L1444). ``None`` for no
    ``info``, one that is not hex, or a type Studio does not know."""
    if isinstance(info, bool) or not isinstance(info, str | int):
        return None
    try:
        raw = info if isinstance(info, int) else int(info.strip(), 16)
    except ValueError:
        return None
    try:
        return AmsType(raw & 0xF)
    except ValueError:
        return None


def is_rack(ams_type: int | None) -> bool:
    return ams_type in RACK_TYPES


def rack_tray(ams_type: int | None, slot: int) -> int | None:
    """The global tray, and the presence bit, of a rack AMS's ``slot``; ``None`` for a unit
    of another type."""
    if ams_type is None or not is_rack(ams_type):
        return None
    return _RACK_TRAY_BASE[AmsType(ams_type)] + slot


def rack_name(ams_type: int | None) -> str | None:
    """Studio's name for a rack AMS ("AMS-3H"); ``None`` for a unit of another type."""
    if ams_type is None or not is_rack(ams_type):
        return None
    return _RACK_NAMES[AmsType(ams_type)]
