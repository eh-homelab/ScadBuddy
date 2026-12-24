"""The check's rack preview finds the spool each rack-side slot names, for Glow (#6872).

The owner's dialog (2026-11-21, printer 3DP-31B-598, library file 1000000763) said "A
spool is not in the inventory, so Glow could not be checked." Its check ran the native
path with the plan ``{"slots": [{"slot_id": 2, "spool_id": -2049}], "ids": "sb"}``
(HT-A chosen for itself, read from its Temporal history), and the preview looked the
id up among SB numbers only."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any, cast
from uuid import UUID, uuid4

import pytest

from scadbuddy.bambuddy import print_run
from scadbuddy.bambuddy.filaments import FilamentPlan
from scadbuddy.bambuddy.models import (
    AmsTray,
    AmsUnit,
    NozzleChoice,
    PrinterStatus,
    SlotChoice,
)
from scadbuddy.bambuddy.nozzle_plan import NozzlePlan, PlannedSlot
from scadbuddy.bambuddy.print_run import (
    PrintRunRequest,
    RackPickView,
    RackUncheckedSlot,
    rack_preview,
)
from scadbuddy.bambuddy.resolver import PrintChoices
from scadbuddy.bambuddy.trays import tray_spool_id
from scadbuddy.filament.models import (
    FilamentInventorySpool,
    HeldSpool,
    OtherSpool,
    Spool,
    TrayHolder,
    TrayPlace,
    TrayView,
)
from scadbuddy.library.settings_store import StoredSettings
from tests.rack.helpers import mounted, slot
from tests.support.sb_rows import sb_spool

HT_A = tray_spool_id(128, 0)


def _status(*, filled: bool = True) -> PrinterStatus:
    tray = AmsTray(id=0, tray_type="PETG" if filled else "", tray_color="A7AEB2FF")
    return PrinterStatus(
        id=1,
        name="H2C",
        connected=True,
        nozzle_rack=[mounted(diameter="0.4"), slot(1), slot(2)],
        ams=[AmsUnit(id=128, is_ams_ht=True, tray=[tray])],
    )


def _request(*slots: SlotChoice) -> PrintRunRequest:
    return PrintRunRequest(
        filament_plan=FilamentPlan(slots=list(slots), ids="sb"),
        choices=PrintChoices(nozzles=[NozzleChoice(size="0.4", flow="standard")]),
        rack_algorithm="least_used",
    )


async def _preview(
    request: PrintRunRequest,
    *,
    status: PrinterStatus | None = None,
    inventory: list[FilamentInventorySpool] | None = None,
    held: TrayView | None = None,
    nozzle_plan: NozzlePlan | None = None,
) -> RackPickView:
    view, _ = await rack_preview(
        None,
        request,
        StoredSettings(),
        printer_id=1,
        status=status or _status(),
        rack=None,
        laid_out=False,
        nozzle_plan=nozzle_plan,
        inventory=inventory,
        held=held,
    )
    assert view is not None
    return view


def _held(spool_number: int | None, subtype: str | None = None) -> TrayView:
    spool = (
        sb_spool(spool_number, material="PETG", subtype=subtype)
        if spool_number is not None
        else None
    )
    return TrayView(
        trays=[TrayHolder(ams_id=128, tray_id=0, spool=spool, found_by="link")],
        shelf=[],
    )


async def test_the_native_check_finds_the_sb_spool_in_the_tray_the_plan_names() -> None:
    """The reproduced case: the native check reads no inventory, and the slot names HT-A
    by its tray id. The SB spool in that tray is the one Glow is checked on."""
    view = await _preview(
        _request(SlotChoice(slot_id=2, spool_id=HT_A)), inventory=[], held=_held(7)
    )

    assert view.glow_unchecked is False
    assert view.unchecked == []


async def test_a_glow_spool_in_the_named_tray_is_judged_abrasive() -> None:
    view = await _preview(
        _request(SlotChoice(slot_id=2, spool_id=HT_A)), inventory=[], held=_held(7, "Glow")
    )

    assert view.unsafe_material is True
    assert view.glow_unchecked is False


@pytest.mark.parametrize("material", [None, "", "  "])
async def test_a_spool_with_no_type_in_the_named_tray_leaves_glow_unchecked(
    material: str | None,
) -> None:
    """R-6876-6: the SB spool in the tray has no material, so Glow rests on nothing. A blank
    material name is no type, as a missing one is."""
    spool = sb_spool(7, material=material)
    held = TrayView(
        trays=[TrayHolder(ams_id=128, tray_id=0, spool=spool, found_by="link")], shelf=[]
    )

    view = await _preview(_request(SlotChoice(slot_id=2, spool_id=HT_A)), inventory=[], held=held)

    assert view.glow_unchecked is True
    assert [(item.slot_id, item.reason, item.tray) for item in view.unchecked] == [
        (2, "no_type", "HT-A")
    ]


@pytest.mark.parametrize("material", [None, "", "  "])
async def test_an_untyped_glow_spool_names_no_blank_material(material: str | None) -> None:
    """R-6876-6: a spool with no type adds no material to the group, so its warning says
    "this filament", never a blank or a bare "-Glow"; its Glow subtype still makes it
    abrasive."""
    spool = sb_spool(7, material=material, subtype="Glow")
    held = TrayView(
        trays=[TrayHolder(ams_id=128, tray_id=0, spool=spool, found_by="link")], shelf=[]
    )

    _, warnings = await rack_preview(
        None,
        _request(SlotChoice(slot_id=2, spool_id=HT_A)),
        StoredSettings(),
        printer_id=1,
        status=_status(),
        rack=None,
        laid_out=False,
        inventory=[],
        held=held,
    )

    assert [warning.message for warning in warnings] == [
        "No free hardened 0.4 nozzle in the rack for this filament; "
        "position 1 is not known to be hardened."
    ]


async def test_the_bambuddy_check_finds_the_inventory_spool_in_the_named_tray() -> None:
    row = FilamentInventorySpool(
        spool=sb_spool(7, material="PETG", subtype="Glow"),
        loaded=TrayPlace(
            printer_id=None, bambuddy_printer_id=1, printer_name="H2C", ams_id=128, tray_id=0
        ),
    )

    view = await _preview(_request(SlotChoice(slot_id=2, spool_id=HT_A)), inventory=[row])

    assert view.glow_unchecked is False
    assert view.unsafe_material is True


async def test_an_sb_number_the_inventory_lacks_is_named() -> None:
    view = await _preview(_request(SlotChoice(slot_id=2, spool_id=45)), inventory=[])

    assert view.glow_unchecked is True
    assert view.unchecked == [
        RackUncheckedSlot(slot_id=2, reason="not_in_inventory", spool_number=45)
    ]


async def test_a_filled_tray_with_no_inventory_spool_is_named_by_tray_and_colour() -> None:
    view = await _preview(
        _request(SlotChoice(slot_id=2, spool_id=HT_A)), inventory=[], held=_held(None)
    )

    assert view.unchecked == [
        RackUncheckedSlot(
            slot_id=2,
            reason="not_in_inventory",
            tray="HT-A",
            material="PETG",
            colour="#A7AEB2",
            colour_word="light grey",
        )
    ]


async def test_an_empty_tray_says_it_holds_no_spool() -> None:
    view = await _preview(
        _request(SlotChoice(slot_id=2, spool_id=HT_A)),
        status=_status(filled=False),
        inventory=[],
        held=_held(None),
    )

    assert view.unchecked == [RackUncheckedSlot(slot_id=2, reason="empty_tray", tray="HT-A")]


async def test_a_rack_side_slot_with_no_spool_chosen_says_so() -> None:
    plan = NozzlePlan(
        slots=[PlannedSlot(slot_id=3, side="R", name="Slot 3", colour="#FFFFFF", material="PLA")],
        size="0.4",
        left_flow="standard",
        right_flow="standard",
        summary="",
    )

    view = await _preview(_request(), inventory=[], nozzle_plan=plan)

    assert view.unchecked == [
        RackUncheckedSlot(
            slot_id=3, reason="no_spool", material="PLA", colour="#FFFFFF", colour_word="white"
        )
    ]


class _StopError(Exception):
    """Ends the native check once its rack preview ran: the rest needs the image."""


async def test_the_native_check_passes_the_trays_sb_spools_to_the_preview(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The owner's case through `_native_check` (#6872): HT-A holds an SB Glow spool,
    the plan names HT-A by its tray id, and the preview finds and tests that spool."""
    status = _status()
    previews: list[RackPickView | None] = []
    real_preview = print_run.rack_preview

    async def prepared(*_: object, **__: object) -> SimpleNamespace:
        return SimpleNamespace(
            printer_status=status, printer_id=1, printer="p", printer_name="p", warnings=[]
        )

    async def preview(*args: Any, **kwargs: Any) -> Any:
        found = await real_preview(*args, **kwargs)
        previews.append(found[0])
        raise _StopError

    class Trays:
        def trays(self, printer_id: UUID, seen: object) -> TrayView:
            return _held(7, "Glow")

        def rows(self) -> list[object]:
            # #8683: the SB spools no tray holds, offered after the trays; none here.
            return []

    class Source:
        native = None
        is_sliced = False

        async def states_nozzles(self, _client: object) -> bool:
            return False

    monkeypatch.setattr(print_run, "prepare_run", prepared)
    monkeypatch.setattr(print_run, "rack_preview", preview)
    route = SimpleNamespace(row=SimpleNamespace(id=str(uuid4())), status=status)

    with pytest.raises(_StopError):
        await print_run._native_check(
            cast(Any, Source()),
            StoredSettings(),
            _request(SlotChoice(slot_id=2, spool_id=HT_A)),
            cast(Any, route),
            print_run.StartOnly(),
            rack=None,
            profiles=cast(Any, object()),
            sb_trays=cast(Any, Trays()),
        )

    [view] = previews
    assert view is not None
    assert view.unchecked == []
    assert view.unsafe_material is True


def _shelf_and_others(*others: OtherSpool, shelf: list[Spool] | None = None) -> TrayView:
    """This printer's HT-A empty of SB spools, and the SB spools no tray of it holds."""
    return TrayView(
        trays=[TrayHolder(ams_id=128, tray_id=0, spool=None, found_by=None)],
        shelf=shelf or [],
        others=list(others),
    )


async def test_the_native_check_finds_a_shelf_spool_the_plan_names_by_number() -> None:
    """#9443: the plan names shelf spools by SB number (the dialog's "Load S-166 …"). The
    native check reads no inventory, so the preview found them nowhere and said "spool #166
    is not in the inventory". Neither is Glow: the check passes silently."""
    silk, basic = sb_spool(166, subtype="Silk"), sb_spool(42, subtype="Basic")

    view = await _preview(
        _request(SlotChoice(slot_id=2, spool_id=166), SlotChoice(slot_id=3, spool_id=42)),
        inventory=[],
        held=_shelf_and_others(shelf=[silk, basic]),
    )

    assert view.glow_unchecked is False
    assert view.unchecked == []
    assert view.unsafe_material is False


async def test_the_native_check_finds_a_spool_another_printer_holds() -> None:
    """#9443: a spool in another printer's tray is on no shelf; the dialog offers it among
    the other spools (#8683), and the preview tests it from there."""
    other = OtherSpool(
        spool=HeldSpool.of(sb_spool(51, material="PLA", subtype="Glow")),
        loaded=TrayPlace(
            printer_id=str(uuid4()),
            bambuddy_printer_id=None,
            printer_name="X1C",
            ams_id=0,
            tray_id=1,
        ),
    )

    view = await _preview(
        _request(SlotChoice(slot_id=2, spool_id=51)), inventory=[], held=_shelf_and_others(other)
    )

    assert view.glow_unchecked is False
    assert view.unsafe_material is True


async def test_the_inventory_row_wins_over_helds_copy_of_the_same_spool() -> None:
    """An SB number in both the inventory and ``held``'s shelf: the slot takes the
    inventory row, the check's own read of the spools the plan names by number."""
    row = FilamentInventorySpool(spool=sb_spool(51, subtype="Basic"), loaded=None)

    view = await _preview(
        _request(SlotChoice(slot_id=2, spool_id=51)),
        inventory=[row],
        held=_shelf_and_others(shelf=[sb_spool(51, subtype="Glow")]),
    )

    assert view.glow_unchecked is False
    assert view.unsafe_material is False


async def test_an_untyped_shelf_spool_is_named_as_having_no_type() -> None:
    """A shelf spool found with no material names no type (R-6876-6), never "not in the
    inventory"."""
    view = await _preview(
        _request(SlotChoice(slot_id=2, spool_id=12)),
        inventory=[],
        held=_shelf_and_others(shelf=[sb_spool(12, material=None)]),
    )

    assert view.unchecked == [RackUncheckedSlot(slot_id=2, reason="no_type", spool_number=12)]


async def test_the_native_check_passes_the_shelf_to_the_preview(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9443 through `_native_check`: the plan names two shelf spools by SB number, as the
    owner's dialog did, and the preview finds both in the read of the trays."""
    status = _status()
    previews: list[RackPickView | None] = []
    real_preview = print_run.rack_preview
    silk, basic = sb_spool(166, subtype="Silk"), sb_spool(42, subtype="Basic")

    async def prepared(*_: object, **__: object) -> SimpleNamespace:
        return SimpleNamespace(
            printer_status=status, printer_id=1, printer="p", printer_name="p", warnings=[]
        )

    async def preview(*args: Any, **kwargs: Any) -> Any:
        found = await real_preview(*args, **kwargs)
        previews.append(found[0])
        raise _StopError

    class Trays:
        def trays(self, printer_id: UUID, seen: object) -> TrayView:
            return _shelf_and_others(shelf=[silk, basic])

        def rows(self) -> list[FilamentInventorySpool]:
            return [
                FilamentInventorySpool(spool=silk, loaded=None),
                FilamentInventorySpool(spool=basic, loaded=None),
            ]

    class Source:
        native = None
        is_sliced = False

        async def states_nozzles(self, _client: object) -> bool:
            return False

    monkeypatch.setattr(print_run, "prepare_run", prepared)
    monkeypatch.setattr(print_run, "rack_preview", preview)
    route = SimpleNamespace(row=SimpleNamespace(id=str(uuid4())), status=status)

    with pytest.raises(_StopError):
        await print_run._native_check(
            cast(Any, Source()),
            StoredSettings(),
            _request(SlotChoice(slot_id=2, spool_id=166), SlotChoice(slot_id=3, spool_id=42)),
            cast(Any, route),
            print_run.StartOnly(),
            rack=None,
            profiles=cast(Any, object()),
            sb_trays=cast(Any, Trays()),
        )

    [view] = previews
    assert view is not None
    assert view.unchecked == []
    assert view.glow_unchecked is False
