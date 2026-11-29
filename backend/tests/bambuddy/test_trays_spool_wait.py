"""#8683 — a native run's SB spools that no tray of the printer holds: offered after the
trays, mapped to the tray that holds each at the start, and waited for while none does.

The recorded printer (``printer-status-fts.json``) has AMS 0 slot 1 (``tray_id`` 0)
loaded with PLA ``#9D432C`` and slot 2 with PLA ``#00B1B7``, among others."""

from __future__ import annotations

from uuid import uuid4

from scadbuddy.bambuddy.filaments import FilamentPlan, SpoolOption
from scadbuddy.bambuddy.models import SlotChoice
from scadbuddy.bambuddy.trays import (
    awaited_spool,
    held_tray_plan,
    not_loaded_refusal,
    other_options,
    sides_of,
    spools_in_trays,
    tray_spool_id,
    unheld_numbers,
)
from scadbuddy.filament.models import HeldSpool, HeldTray, OtherSpool, SbSpools, TrayPlace
from scadbuddy.printers.progress import awaited_text
from tests.bambuddy.test_extruders import fts_status, mapped_status


def _held(number: int, **extra: object) -> HeldSpool:
    return HeldSpool.model_validate(
        {"id": uuid4(), "number": number, "needs_type": False, "material": "PLA", **extra}
    )


def _in_tray(number: int, ams_id: int, tray_id: int) -> SbSpools:
    return SbSpools(trays=[HeldTray(ams_id=ams_id, tray_id=tray_id, spool=_held(number))])


def _plan(*spool_ids: int) -> FilamentPlan:
    return FilamentPlan(
        slots=[
            SlotChoice(slot_id=slot, spool_id=spool_id)
            for slot, spool_id in enumerate(spool_ids, start=1)
        ]
    )


def test_other_spools_follow_the_trays_another_printers_first() -> None:
    elsewhere = TrayPlace(
        printer_id="p2", bambuddy_printer_id=None, printer_name="X1C", ams_id=0, tray_id=1
    )
    options = other_options(
        [
            OtherSpool(spool=_held(3, grams_left=900.0), storage_location="Shelf A"),
            OtherSpool(spool=_held(4, grams_left=100.0), loaded=elsewhere),
            OtherSpool(spool=_held(5, grams_left=500.0)),
        ],
        printer_id=0,
    )
    assert [option.spool_id for option in options] == [4, 3, 5]
    away = options[0].loaded
    # A LAN-only printer's label is negative, so it never reads as this printer (0).
    assert away is not None and away.printer_id < 0 and away.printer_name == "X1C"
    assert options[1].storage_location == "Shelf A" and options[1].loaded is None
    assert options[1].sb_number == 3


def test_a_held_spool_is_planned_as_its_tray_and_an_unheld_one_stays() -> None:
    plan = held_tray_plan(_plan(7, 8, tray_spool_id(0, 1)), _in_tray(7, 0, 0))
    assert [slot.spool_id for slot in plan.slots] == [tray_spool_id(0, 0), 8, tray_spool_id(0, 1)]
    assert unheld_numbers(plan) == [8]
    assert "S-8" in not_loaded_refusal(8, "H2C") and "H2C" in not_loaded_refusal(8, "H2C")


def test_a_spool_no_tray_holds_waits_and_maps_once_loaded() -> None:
    status = fts_status()
    plan = _plan(9)
    _, waiting = spools_in_trays(plan, {}, status, SbSpools())
    assert waiting == [1]
    mapped, waiting = spools_in_trays(plan, {}, status, _in_tray(9, 0, 1))
    assert waiting == [] and mapped.slots[0].spool_id == tray_spool_id(0, 1)


def test_a_tray_choice_keeps_its_tray_while_it_holds_the_planned_colour() -> None:
    status = fts_status()
    chosen = SpoolOption(spool_id=tray_spool_id(0, 0), material="PLA", colour="#9D432C")
    plan = _plan(tray_spool_id(0, 0))
    mapped, waiting = spools_in_trays(plan, {1: chosen}, status, None)
    assert waiting == [] and mapped.slots[0].spool_id == tray_spool_id(0, 0)


def test_a_tray_choice_whose_colour_moved_takes_the_tray_that_holds_it() -> None:
    status = fts_status()
    # Planned on AMS 0 slot 1, now reported in AMS 0 slot 2.
    chosen = SpoolOption(spool_id=tray_spool_id(0, 0), material="PLA", colour="#00B1B7")
    mapped, waiting = spools_in_trays(_plan(tray_spool_id(0, 0)), {1: chosen}, status, None)
    assert waiting == [] and mapped.slots[0].spool_id == tray_spool_id(0, 1)


def test_a_tray_choice_whose_colour_is_in_no_tray_waits() -> None:
    status = fts_status()
    chosen = SpoolOption(spool_id=tray_spool_id(0, 0), material="PLA", colour="#123456")
    plan = _plan(tray_spool_id(0, 0))
    mapped, waiting = spools_in_trays(plan, {1: chosen}, status, None)
    assert waiting == [1] and mapped == plan


def test_a_tray_that_held_an_sb_spool_follows_the_spool() -> None:
    status = fts_status()
    chosen = SpoolOption(spool_id=tray_spool_id(0, 0), material="PLA", sb_number=11)
    plan = _plan(tray_spool_id(0, 0))
    mapped, waiting = spools_in_trays(plan, {1: chosen}, status, _in_tray(11, 1, 2))
    assert waiting == [] and mapped.slots[0].spool_id == tray_spool_id(1, 2)
    _, waiting = spools_in_trays(plan, {1: chosen}, status, SbSpools())
    assert waiting == [1]


def test_an_awaited_spool_says_where_it_is() -> None:
    option = SpoolOption(
        spool_id=12, material="PLA", brand="Bambu", color_name="Red", storage_location="Shelf B"
    )
    awaited = awaited_spool(1, 12, option, None, "p1")
    assert awaited.sb_number == 12 and awaited.label.startswith("S-12")
    assert awaited.storage_location == "Shelf B" and awaited.loaded_in is None
    tray = SpoolOption(spool_id=-1, material="PLA", colour="#9D432C", colour_word="red")
    assert awaited_spool(2, None, tray, None, "p1").label == "PLA red"


# The owner's decision of 2026-11-29 (#8683): a start maps a slot only to a tray that feeds
# the nozzle the slice prints it from. `mapped_status` wires AMS 0 to the right nozzle and
# AMS 1 to the left, with no Filament Track Switch; `fts_status` has the switch.


def test_a_spool_on_the_slices_side_maps() -> None:
    status = mapped_status()
    mapped, waiting = spools_in_trays(_plan(9), {}, status, _in_tray(9, 0, 1), {1: "R"})
    assert waiting == [] and mapped.slots[0].spool_id == tray_spool_id(0, 1)


def test_a_spool_on_the_other_side_waits() -> None:
    status = mapped_status()
    plan = _plan(9)
    mapped, waiting = spools_in_trays(plan, {}, status, _in_tray(9, 0, 1), {1: "L"})
    assert waiting == [1] and mapped == plan
    awaited = awaited_spool(1, 9, None, None, "p1", sides_of(1, {1: "L"}, status))
    assert awaited.side == "L"
    assert awaited_text(awaited) == "S-9 into the left AMS"


def test_a_colour_on_the_other_side_waits() -> None:
    status = mapped_status()
    # Planned on AMS 0 slot 1 for the left nozzle; the colour is only in AMS 0 (right).
    chosen = SpoolOption(spool_id=tray_spool_id(0, 0), material="PLA", colour="#00B1B7")
    plan = _plan(tray_spool_id(0, 0))
    mapped, waiting = spools_in_trays(plan, {1: chosen}, status, None, {1: "L"})
    assert waiting == [1] and mapped == plan


def test_the_track_switch_counts_every_tray() -> None:
    status = fts_status()
    assert sides_of(1, {1: "L"}, status) is None
    mapped, waiting = spools_in_trays(_plan(9), {}, status, _in_tray(9, 0, 1), {1: "L"})
    assert waiting == [] and mapped.slots[0].spool_id == tray_spool_id(0, 1)


def test_with_colour_match_off_a_spool_on_the_other_side_is_refused_by_side() -> None:
    status = mapped_status()
    plan = held_tray_plan(_plan(9), _in_tray(9, 0, 1), status, {1: "L"})
    assert unheld_numbers(plan) == [9]
    refusal = not_loaded_refusal(9, "H2C", sides_of(1, {1: "L"}, status))
    assert "S-9" in refusal and "H2C's left AMS" in refusal
    same = held_tray_plan(_plan(9), _in_tray(9, 0, 1), status, {1: "R"})
    assert same.slots[0].spool_id == tray_spool_id(0, 1)
