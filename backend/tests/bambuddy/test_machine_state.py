"""#10229: a printer's real nozzles and AMS units as Bambu Studio's project keys.

``printer-status-rack.json`` is the recorded H2C: a 0.2 Standard on the right carriage,
a 0.4 High Flow on the left, rack positions 2 to 6 holding 0.4 hotends (Standard and
High Flow in turn), the Filament Track Switch, AMS 0 and 1 on inlet B (the right), AMS 2
and the AMS HT on inlet A (the left).
"""

from __future__ import annotations

from typing import Any

from scadbuddy.bambuddy.machine_state import machine_state
from scadbuddy.bambuddy.models import PrinterStatus
from tests.bambuddy.conftest import recording

#: What the H2C's printer preset states of its extruders (BBL's
#: ``Bambu Lab H2C 0.4 nozzle``): the slicer's first extruder is the left.
H2C: dict[str, Any] = {
    "nozzle_diameter": ["0.4", "0.4"],
    "extruder_max_nozzle_count": ["1", "6"],
    "physical_extruder_map": ["1", "0"],
}
#: A printer preset with one nozzle, which states neither of the other keys.
ONE_NOZZLE: dict[str, Any] = {"nozzle_diameter": ["0.4"]}
BARE: dict[str, Any] = {"id": 7, "name": "One nozzle", "connected": True}


def rack_status(**changes: Any) -> PrinterStatus:
    return PrinterStatus.model_validate({**recording("printer-status-rack.json"), **changes})


def test_each_installed_nozzle_is_listed_by_its_slot() -> None:
    state = machine_state(rack_status(), H2C)

    assert state["extruder_nozzle_count"] == ["1", "6"]
    # The left's one slot, then the rack side's: the carriage hotend takes the position
    # the rack reports nothing for.
    assert state["extruder_nozzle_slot"] == ["0", "1", "2", "3", "4", "5", "6"]
    assert state["extruder_nozzle_diameter"] == ["0.4", "0.2", "0.4", "0.4", "0.4", "0.4", "0.4"]
    assert state["extruder_nozzle_volume_type"] == [
        "High Flow",
        "Standard",
        "Standard",
        "High Flow",
        "Standard",
        "High Flow",
        "Standard",
    ]


def test_the_stats_count_the_nozzles_of_the_projects_size_by_flow() -> None:
    state = machine_state(rack_status(), H2C)

    assert state["extruder_nozzle_stats"] == ["High Flow#1", "Standard#3|High Flow#2"]
    assert state["extruder_nozzle_stats_new"] == state["extruder_nozzle_stats"]
    assert state["multi_nozzle_diameter_mode"] == "0"


def test_a_side_with_no_nozzle_of_the_size_counts_what_it_has() -> None:
    state = machine_state(rack_status(), {**H2C, "nozzle_diameter": ["0.6", "0.6"]})

    assert state["extruder_nozzle_stats"] == ["High Flow#1", "Standard#4|High Flow#2"]


def test_an_empty_rack_position_keeps_its_slot_number() -> None:
    status = rack_status()
    status.nozzle_rack = [slot for slot in status.nozzle_rack if slot.id != 19]

    state = machine_state(status, H2C)

    # Positions 1 and 4 are empty; the carriage hotend takes the first of them.
    assert state["extruder_nozzle_count"] == ["1", "5"]
    assert state["extruder_nozzle_slot"] == ["0", "1", "2", "3", "5", "6"]


def test_the_ams_units_count_for_the_side_their_inlet_rests_on() -> None:
    state = machine_state(rack_status(), H2C)

    # One-slot units (the AMS HT), then four-slot ones, per extruder in the slicer's order.
    assert state["extruder_ams_count"] == ["1#1|4#1", "1#0|4#2"]
    assert state["has_filament_switcher"] == "1"


def test_without_the_switch_the_units_count_where_they_are_wired() -> None:
    status = rack_status(
        fila_switch=None, ams_switch_inlet={}, ams_extruder_map={"0": 0, "1": 1, "128": 0, "2": 1}
    )

    state = machine_state(status, H2C)

    assert state["extruder_ams_count"] == ["1#0|4#2", "1#1|4#1"]
    assert state["has_filament_switcher"] == "0"


def test_a_printer_with_one_nozzle() -> None:
    status = PrinterStatus.model_validate(
        {
            **BARE,
            "nozzles": [{"nozzle_type": "HS01", "nozzle_diameter": "0.4"}, {}],
            "ams": [{"id": 0, "tray": []}, {"id": 1, "tray": []}],
            "ams_extruder_map": {},
        }
    )

    assert machine_state(status, ONE_NOZZLE) == {
        "extruder_nozzle_count": ["1"],
        "extruder_nozzle_slot": ["0"],
        "extruder_nozzle_diameter": ["0.4"],
        "extruder_nozzle_volume_type": ["Standard"],
        "extruder_nozzle_stats": ["Standard#1"],
        "extruder_nozzle_stats_new": ["Standard#1"],
        "multi_nozzle_diameter_mode": "0",
        "extruder_ams_count": ["1#0|4#2"],
        "has_filament_switcher": "0",
    }


def test_no_known_nozzle_states_no_nozzle_key() -> None:
    status = PrinterStatus.model_validate({**BARE, "ams": [{"id": 0, "tray": []}]})

    state = machine_state(status, ONE_NOZZLE)

    assert state == {"extruder_ams_count": ["1#0|4#1"], "has_filament_switcher": "0"}


def test_a_slot_count_of_any_size_sizes_nothing() -> None:
    """A preset's count is a number someone wrote. The slots are kept by position, so a
    huge one lists the same nozzles and allocates nothing for the empty slots."""
    huge = {**H2C, "extruder_max_nozzle_count": ["1", str(10**18)]}

    assert machine_state(rack_status(), huge) == machine_state(rack_status(), H2C)


def test_a_slot_count_that_is_no_count_is_one_slot() -> None:
    for count in ("0", "-4", "six", None):
        state = machine_state(rack_status(), {**H2C, "extruder_max_nozzle_count": ["1", count]})
        assert state["extruder_nozzle_count"] == ["1", "1"], count
        assert state["extruder_nozzle_slot"] == ["0", "1"], count


def test_an_extruder_map_the_printer_cannot_hold_is_the_extruders_own_order() -> None:
    """The recorded printer reports two mounts, so a map names 0 and 1, each once. The
    first extruder has the rack's slots here, so the own order keeps the rack."""
    rack_first = {**H2C, "extruder_max_nozzle_count": ["6", "1"]}
    plain = machine_state(rack_status(), {**rack_first, "physical_extruder_map": ["0", "1"]})
    assert plain["extruder_nozzle_count"] == ["6", "1"]
    assert plain["extruder_nozzle_slot"] == ["0", "1", "2", "3", "4", "5", "6"]
    assert plain != machine_state(rack_status(), rack_first)
    for wrong in (["1", "2"], ["-1", "0"], ["1", "1"], ["1"], ["1", "0", "2"], ["x", "0"], "10"):
        state = machine_state(rack_status(), {**rack_first, "physical_extruder_map": wrong})
        assert state == plain, wrong


def test_the_rack_is_the_main_extruders() -> None:
    """Bambu Studio gives the rack's hotends to the extruder the printer numbers 0
    (`DevNozzle::AtRightExtruder`), whatever slot count the other side states."""
    both = {**H2C, "extruder_max_nozzle_count": ["6", "6"]}

    state = machine_state(rack_status(), both)

    # The left's hotend in the first of its slots; the right's slots follow them.
    assert state["extruder_nozzle_count"] == ["1", "6"]
    assert state["extruder_nozzle_slot"] == ["0", "6", "7", "8", "9", "10", "11"]
    assert state["extruder_nozzle_diameter"] == ["0.4", "0.2", "0.4", "0.4", "0.4", "0.4", "0.4"]
    assert state["extruder_nozzle_volume_type"] == [
        "High Flow",
        "Standard",
        "Standard",
        "High Flow",
        "Standard",
        "High Flow",
        "Standard",
    ]
    assert state["extruder_nozzle_stats"] == ["High Flow#1", "Standard#3|High Flow#2"]
