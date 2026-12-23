"""#2166 — ScadBuddy plans which nozzle each filament prints from, by material. A loaded
spool prints on the side it feeds or, with the Filament Track Switch, the side its inlet
rests on, so no inlet feeds both extruders (#4272)."""

from __future__ import annotations

import io
import json
import zipfile
from collections.abc import Sequence
from dataclasses import replace
from typing import Any, cast

import pytest

from scadbuddy.bambuddy import print_run
from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.extruders import LEFT, RIGHT
from scadbuddy.bambuddy.filaments import FilamentPlan, family
from scadbuddy.bambuddy.models import NozzleChoice, PrinterStatus, Spool, SpoolAssignment
from scadbuddy.bambuddy.nozzle_plan import (
    NozzlePlan,
    PlanInput,
    plan_for,
    plan_inputs,
    plan_nozzles,
    resting_side,
    spool_name,
    stock_plan,
    stock_sides,
)
from scadbuddy.bambuddy.print_run import PreparedPlates, PrintRunRequest
from scadbuddy.bambuddy.print_source import PrintSource
from scadbuddy.bambuddy.resolver import PrintChoices
from scadbuddy.filament.models import EffectivePreset
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.render.bambu3mf import FilamentMap, state_nozzles
from tests.bambuddy.test_extruders import fts_status, mapped_status
from tests.support.sb_rows import rows_of, sb_spool

HIGH_FLOW_04 = {"nozzle_type": "HH01", "nozzle_diameter": "0.4"}
HF = [NozzleChoice(size="0.4", flow="high_flow")]


def h2c(*, switch: bool = True, **changes: Any) -> PrinterStatus:
    """The maintainer's H2C on 2026-10-10: a 0.4 High Flow on each side."""
    status = fts_status() if switch else mapped_status()
    return status.model_copy(
        update={
            "nozzles": [
                status.nozzles[0].model_copy(update=HIGH_FLOW_04),
                status.nozzles[1].model_copy(update=HIGH_FLOW_04),
            ],
            **changes,
        }
    )


GREEN = PlanInput(1, "PLA", "#3F8E43", "Mistletoe Green", rests=RIGHT)
BLACK = PlanInput(2, "PLA", "#27272C", "Inland Black", rests=RIGHT)


def test_two_colours_of_one_material_go_one_to_each_nozzle() -> None:
    """Queue item 268's file, green resting on inlet B (right) and black on inlet A
    (left): each gets a nozzle of its own, the one its inlet feeds."""
    plan = plan_nozzles(h2c(), HF, [GREEN, replace(BLACK, rests=LEFT)])

    assert plan is not None
    assert [(slot.slot_id, slot.side) for slot in plan.slots] == [(1, "R"), (2, "L")]
    assert plan.summary == "Mistletoe Green → right · Inland Black → left · 0.4 High Flow"
    assert plan.track_switch
    assert plan.nozzle_stats(HF) == ["High Flow#1", "High Flow#1"]
    assert plan.filament_map(2) == ["2", "1"]
    assert plan.volume_map(2) == ["1", "1"]


@pytest.mark.parametrize("inlet_side", [LEFT, RIGHT])
def test_with_the_switch_two_spools_on_one_inlet_share_its_side(inlet_side: int) -> None:
    """#4272: print #355's glow and black both rested on inlet A and were split across
    the extruders, so the switch moved inlet A between them at every colour change and
    stalled. Two spools on one inlet now print on the side it rests on."""
    on_one_inlet = [replace(GREEN, rests=inlet_side), replace(BLACK, rests=inlet_side)]
    plan = plan_nozzles(h2c(), HF, on_one_inlet)

    assert plan is not None
    side = "L" if inlet_side == LEFT else "R"
    assert [slot.side for slot in plan.slots] == [side, side]


@pytest.mark.parametrize(
    ("switch", "rests", "one_plate", "pinned"),
    [
        # One spool on each inlet: both sides used, so the sides are kept.
        (True, (RIGHT, LEFT), True, True),
        # A file of more plates cannot be pinned (#3955 review).
        (True, (RIGHT, LEFT), False, False),
        # One inlet, one side: the nozzle stats offer only it.
        (True, (RIGHT, RIGHT), True, False),
        # No switch: each AMS is wired to its side, nothing to keep.
        (False, (RIGHT, LEFT), True, False),
    ],
)
def test_a_switch_plan_on_both_sides_keeps_them(
    switch: bool, rests: tuple[int, int], one_plate: bool, pinned: bool
) -> None:
    """#4381 review of #4272: the slicer regroups an unpinned map, and could put two of
    one inlet's spools on different extruders, so a plan using both sides with the
    switch is pinned like one chosen by hand."""
    filaments = [replace(GREEN, rests=rests[0]), replace(BLACK, rests=rests[1])]
    plan = plan_nozzles(h2c(switch=switch), HF, filaments)

    assert plan is not None
    stated = plan.stated_map(2, one_plate=one_plate)
    assert stated is not None and stated.pinned is pinned


def test_with_the_switch_a_spool_of_unknown_rest_is_still_spread() -> None:
    """A spool whose side cannot be told (not loaded) is planned by material, as before."""
    plan = plan_nozzles(h2c(), HF, [replace(GREEN, rests=None), replace(BLACK, rests=None)])

    assert plan is not None
    assert {slot.side for slot in plan.slots} == {"L", "R"}


def test_without_the_switch_a_spool_prints_on_the_side_it_feeds() -> None:
    plan = plan_nozzles(h2c(switch=False), HF, [GREEN, BLACK])

    assert plan is not None
    assert {slot.side for slot in plan.slots} == {"R"}
    assert plan.nozzle_stats(HF) == ["High Flow#0", "High Flow#1"]
    assert plan.summary.endswith("· 0.4 High Flow")


def test_materials_that_cannot_share_a_hotend_are_kept_apart() -> None:
    """Three PLA and one PETG: the PLA share a side, and the PETG has the other."""
    filaments = [
        PlanInput(1, "PLA Basic"),
        PlanInput(2, "PETG HF"),
        PlanInput(3, "PLA-Matte"),
        PlanInput(4, "PLA"),
    ]
    plan = plan_nozzles(h2c(), HF, filaments)

    assert plan is not None
    sides = {slot.slot_id: slot.side for slot in plan.slots}
    assert sides[1] == sides[3] == sides[4] != sides[2]


def test_a_side_chosen_by_hand_wins() -> None:
    plan = plan_nozzles(h2c(), HF, [GREEN, BLACK], {1: "R", 2: "R"})

    assert plan is not None
    assert [slot.side for slot in plan.slots] == ["R", "R"]
    assert all(slot.by_hand for slot in plan.slots)
    assert plan.nozzle_stats(HF) == ["High Flow#0", "High Flow#1"]


def test_a_plan_with_a_side_chosen_by_hand_states_a_pinned_map() -> None:
    """#3955: the owner's H2C, black chosen left and green right. The slice must keep
    that, so the map is pinned; a plan nobody touched is left to the slicer's grouping."""
    chosen = plan_nozzles(h2c(), HF, [GREEN, BLACK], {1: "R", 2: "L"})
    planned = plan_nozzles(h2c(), HF, [GREEN, BLACK])

    assert chosen is not None and planned is not None
    assert chosen.by_hand
    assert chosen.stated_map(2, one_plate=True) == FilamentMap(("2", "1"), ("1", "1"), pinned=True)
    assert not planned.by_hand
    stated = planned.stated_map(2, one_plate=True)
    assert stated is not None and not stated.pinned
    # A file of more plates is sliced by plate, which cannot read a pinned map.
    assert chosen.stated_map(2, one_plate=False) == FilamentMap(("2", "1"), ("1", "1"))


def test_one_side_chosen_by_hand_pins_the_planned_rest_too() -> None:
    """Only black chosen (left); green is planned (right). Both are pinned: the slice
    prints what the dialog shows."""
    plan = plan_nozzles(h2c(), HF, [GREEN, BLACK], {2: "L"})

    assert plan is not None
    assert [(slot.side, slot.by_hand) for slot in plan.slots] == [("R", False), ("L", True)]
    assert plan.stated_map(2, one_plate=True) == FilamentMap(("2", "1"), ("1", "1"), pinned=True)


def test_only_the_side_with_the_size_is_planned() -> None:
    """Queue item 159's printer: the right 0.2, the left 0.4. A 0.2 print goes right."""
    plan = plan_nozzles(fts_status(), [NozzleChoice(size="0.2")], [GREEN, BLACK])

    assert plan is not None
    assert {slot.side for slot in plan.slots} == {"R"}


@pytest.mark.parametrize(
    "status", [None, mapped_status(nozzles=[HIGH_FLOW_04], ams_extruder_map={})]
)
def test_nothing_is_planned_without_two_known_sides(status: PrinterStatus | None) -> None:
    assert plan_nozzles(status, HF, [GREEN, BLACK]) is None


async def test_nothing_is_planned_for_one_extruder_whatever_its_status_lists() -> None:
    """An H3C's report can list more nozzles than its one extruder; none is a side."""
    assert plan_nozzles(h2c(), HF, [GREEN, BLACK], {1: "L"}, one_extruder=True) is None
    assert stock_sides(h2c(), HF, [GREEN, BLACK], one_extruder=True) == {}
    assert stock_plan(h2c(), HF, {1: "L", 2: "R"}, one_extruder=True) is None
    slots = FilamentPlan.model_validate({"ids": "sb", "slots": [{"slot_id": 1, "spool_id": 1}]})
    assert await plan_for(None, h2c(), 1, slots, HF, {1: "L"}, [], one_extruder=True) is None


def test_a_family_is_the_materials_first_word() -> None:
    assert family("PLA-CF") == family("pla basic") == "PLA"
    assert family(None) == ""


def test_a_spool_is_named_as_a_person_names_it() -> None:
    assert spool_name(
        sb_spool(1, material="PLA", brand="Bambu Lab", colour_name="Mistletoe Green")
    ) == ("Mistletoe Green")
    assert (
        spool_name(sb_spool(2, material="PLA", brand="Inland", colour_name="Black"))
        == "Inland Black"
    )
    assert spool_name(sb_spool(3, material="PETG", brand="Generic")) == "Generic PETG"


def test_inputs_come_from_the_inventory_and_where_spools_rest() -> None:
    spools = [Spool(id=1, material="PLA", color_name="Mistletoe Green", rgba="3F8E43FF")]
    assignments = [SpoolAssignment(id=1, spool_id=1, printer_id=1, ams_id=2, tray_id=0)]
    plan = FilamentPlan.model_validate({"slots": [{"slot_id": 1, "spool_id": 1}]})

    [found] = plan_inputs(plan, rows_of(spools, assignments), fts_status(), printer_id=1)

    assert found == PlanInput(1, "PLA", "#3F8E43", "Mistletoe Green", rests=LEFT)


def _two_filaments() -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("3D/3dmodel.model", "<model/>")
        settings = {"filament_colour": ["#3F8E43", "#27272C"]}
        archive.writestr("Metadata/project_settings.config", json.dumps(settings))
    return buffer.getvalue()


def test_the_map_is_written_in_manual_mode() -> None:
    """What the 3MF carries for the slicer (module docstring of ``nozzle_plan``)."""
    payload = state_nozzles(
        _two_filaments(),
        nozzle_stats=["High Flow#1", "High Flow#1"],
        filament_map=FilamentMap(("1", "2"), ("1", "1")),
    )
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = json.loads(archive.read("Metadata/project_settings.config"))
    assert settings["filament_map"] == ["1", "2"]
    assert settings["filament_map_mode"] == "Manual"
    assert settings["filament_volume_map"] == ["1", "1"]


def test_a_map_of_another_length_is_not_written() -> None:
    payload = state_nozzles(_two_filaments(), filament_map=FilamentMap(("1",), ("1",)))
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = json.loads(archive.read("Metadata/project_settings.config"))
    assert "filament_map_mode" not in settings


def test_the_choices_carry_sides_chosen_by_hand() -> None:
    choices = PrintChoices.model_validate({"nozzles": [{"size": "0.4"}], "sides": {"2": "L"}})
    assert choices.sides == {2: "L"}


def test_a_slot_with_no_spool_rests_where_a_loaded_tray_of_it_rests() -> None:
    """#8100: a storefront price's slot has no spool. It rests where a loaded tray of its
    material's family and colour rests, as the spool the back office picks from the
    loaded trays would."""
    status = h2c()

    assert resting_side(status, "PLA", "#EC008C") == LEFT  # AMS 2, inlet A
    assert resting_side(status, "PLA Basic", "#27272C") == RIGHT  # AMS 0, inlet B
    assert resting_side(status, "PETG", "#27272C") is None  # no PETG is loaded
    assert resting_side(status, "PLA", "#3F8E43") is None  # no green is loaded
    assert resting_side(None, "PLA", "#EC008C") is None


MAGENTA = PlanInput(1, "PLA", "#EC008C", rests=LEFT)
PLUM = PlanInput(3, "PLA", "#720062", rests=LEFT)


def test_a_storefront_slice_names_the_sides_the_back_office_keeps() -> None:
    """#8100: with the switch, a plan on both sides keeps them, so the slice names them;
    without it the back office lets the slicer group the filaments, and so does the slice."""
    black = replace(BLACK, rests=RIGHT)

    assert stock_sides(h2c(), HF, [MAGENTA, black, PLUM]) == {1: "L", 2: "R", 3: "L"}
    assert stock_sides(h2c(switch=False), HF, [MAGENTA, black, PLUM]) == {}
    # One side used: the back office offers the slicer only that side.
    assert stock_sides(h2c(switch=False), HF, [MAGENTA, PLUM]) == {1: "L", 3: "L"}
    # A side chosen by hand (a remembered choice) wins, as in the back office.
    assert stock_sides(h2c(), HF, [MAGENTA, black, PLUM], {3: "R"}) == {1: "L", 2: "R", 3: "R"}
    assert stock_sides(None, HF, [MAGENTA, black]) == {}


def test_a_storefront_plan_with_no_spool_plans_the_sides_chosen() -> None:
    """#8100: a storefront price's slots have no spool; the sides its choices name are
    planned by hand, so a one-plate slice keeps them."""
    plan = stock_plan(h2c(), HF, {1: "L", 2: "R"})

    assert plan is not None
    assert [(s.slot_id, s.side, s.by_hand) for s in plan.slots] == [(1, "L", True), (2, "R", True)]
    stated = plan.stated_map(2, one_plate=True)
    assert stated is not None and stated.pinned
    assert stock_plan(h2c(), HF, {}) is None
    assert stock_plan(None, HF, {1: "L"}) is None


async def test_a_print_with_no_plan_slots_leaves_the_sides_to_the_slicer() -> None:
    """#11053: a back-office print whose filament plan has no slots plans nothing, even
    with sides remembered, so no map is pinned and the slicer groups the filaments."""
    assert await plan_for(None, h2c(), 1, FilamentPlan(ids="sb"), HF, {2: "R"}) is None
    assert await plan_for(None, h2c(), 1, FilamentPlan(ids="sb"), HF) is None


class _PlannedError(Exception):
    """Stops :func:`print_run.plan_run` once it has its nozzle plan."""

    def __init__(self, plan: NozzlePlan | None) -> None:
        self.plan = plan


class _UnslicedSource:
    """As much of a :class:`PrintSource` as ``plan_run`` reads before its filament map."""

    def __init__(self) -> None:
        self.is_sliced = False
        self.print_settings: dict[str, Any] = {}
        self.colours = ["#FF0000", "#00FF00"]

    async def fetched_3mf(self, client: object) -> None:
        return None

    async def plate_ids(self, client: object) -> list[int]:
        return [1]


async def _nozzle_plan_of_run(
    monkeypatch: pytest.MonkeyPatch,
    slot_presets: dict[int, Sequence[EffectivePreset]] | None,
    printer_model: str | None = None,
) -> NozzlePlan | None:
    """The nozzle plan ``plan_run`` makes for a request with no plan slots and the sides
    {1: L, 2: R} chosen, read where it is turned into the file's filament map. Every
    read of Bambuddy before that is stubbed."""

    async def nothing(*_args: object, **_kwargs: object) -> Any:
        return None

    async def no_warnings(*_args: object, **_kwargs: object) -> list[Any]:
        return []

    async def no_profiles(*_args: object, **_kwargs: object) -> tuple[Any, ...]:
        return {}, [], []

    async def no_supports(*_args: object, **_kwargs: object) -> tuple[Any, ...]:
        return {}, []

    def stop(plan: NozzlePlan | None, filaments: int, *, one_plate: bool) -> None:
        raise _PlannedError(plan)

    monkeypatch.setattr(print_run, "catalogue_for", nothing)
    monkeypatch.setattr(print_run, "process_preset_for", lambda *_args: None)
    monkeypatch.setattr(print_run, "values_for", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(print_run, "profile_overrides", no_profiles)
    monkeypatch.setattr(print_run, "planned_project", nothing)
    monkeypatch.setattr(print_run, "read_inventory", no_warnings)
    monkeypatch.setattr(print_run, "support_overrides", no_supports)
    monkeypatch.setattr(print_run, "prime_tower_warnings", no_warnings)
    monkeypatch.setattr(print_run, "_override_warnings", no_warnings)
    monkeypatch.setattr(print_run, "_filament_map", stop)
    request = PrintRunRequest(
        filament_plan=FilamentPlan(ids="sb"),
        choices=PrintChoices(nozzles=HF, sides={1: "L", 2: "R"}),
    )
    prepared = PreparedPlates(
        plate_ids=[1], printer_id=1, printer_status=h2c(), printer_model=printer_model
    )
    with pytest.raises(_PlannedError) as planned:
        await print_run.plan_run(
            cast(BambuddyClient, object()),
            cast(PrintSource, _UnslicedSource()),
            StoredSettings(),
            request,
            prepared,
            slot_presets=slot_presets,
        )
    return planned.value.plan


async def test_a_storefront_run_plans_its_spoolless_slots_on_the_sides_chosen(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#11100: a storefront price's run (``slot_presets``, no plan slots) plans with
    :func:`stock_plan`, so the sides its choices name are pinned in the file."""
    plan = await _nozzle_plan_of_run(monkeypatch, {1: [], 2: []})

    assert plan is not None
    assert [(s.slot_id, s.side, s.by_hand) for s in plan.slots] == [(1, "L", True), (2, "R", True)]
    stated = plan.stated_map(2, one_plate=True)
    assert stated is not None and stated.pinned


async def test_a_storefront_run_on_an_h3c_plans_no_sides(monkeypatch: pytest.MonkeyPatch) -> None:
    """The sides its choices name are another printer's: an H3C has one extruder."""
    assert await _nozzle_plan_of_run(monkeypatch, {1: [], 2: []}, "H3C") is None


async def test_a_back_office_run_with_no_plan_slots_pins_no_sides(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#11100: without ``slot_presets`` the run plans with :func:`plan_for`, which plans
    nothing for no plan slots, whatever sides the choices name (#11053)."""
    assert await _nozzle_plan_of_run(monkeypatch, None) is None
