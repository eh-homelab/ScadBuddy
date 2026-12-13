"""Bambu Studio's AMS types and their slot numbering (`printers/ams_types.py`, #10306)."""

from __future__ import annotations

import pytest

from scadbuddy.printers.ams_types import AmsType, is_rack, rack_name, rack_tray, type_of_info


@pytest.mark.parametrize(
    ("info", "kind"),
    [
        ("240002006", AmsType.ZMULTI_A),  # prod's H3C's unit 32 on 2026-12-13
        ("10001", AmsType.AMS),
        ("7", AmsType.ZMULTI_B),
        (0x1004, AmsType.N3S),
        ("8", None),  # no type Studio knows
        ("", None),
        ("xyz", None),
        (None, None),
        (True, None),
    ],
)
def test_the_type_is_bits_0_to_3_of_info(info: object, kind: AmsType | None) -> None:
    assert type_of_info(info) == kind


def test_a_rack_ams_numbers_its_slots_from_its_types_base() -> None:
    assert [rack_tray(AmsType.ZMULTI_A, k) for k in (0, 8)] == [28, 36]
    assert [rack_tray(AmsType.ZMULTI_B, k) for k in (0, 6)] == [37, 43]
    assert rack_tray(AmsType.AMS, 0) is None
    assert rack_tray(None, 0) is None


def test_only_the_rack_types_are_racks_and_have_a_name() -> None:
    assert [kind for kind in AmsType if is_rack(kind)] == [AmsType.ZMULTI_A, AmsType.ZMULTI_B]
    assert (rack_name(AmsType.ZMULTI_A), rack_name(AmsType.ZMULTI_B)) == ("AMS-3H", "AMS-3P")
    assert rack_name(AmsType.N3S) is None
    assert rack_name(None) is None
