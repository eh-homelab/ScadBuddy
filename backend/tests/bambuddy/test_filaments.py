"""Issue #87 — joining Bambuddy's spool inventory into a picker.

The join is the part with the traps in it, so most of this drives
:func:`build_options` directly against the recorded bodies rather than through HTTP.
The traps under test are the ones that cost real time to find: ``used_grams: 0`` and
``remain: -1`` both mean *unknown*, and ``/inventory/assignments`` covers every printer
while ``inventory-remain`` covers one.

There are no compatibility rules under test because there are none to test: whether two
filaments can share a plate, and which tray a chosen spool is drawn from, are Bambuddy's
answers. What is tested here is that ScadBuddy sends it what it needs to answer them.
"""

from __future__ import annotations

import asyncio
import contextvars
from collections.abc import Callable, Sequence
from typing import ClassVar, Self, cast

import httpx
import psycopg
import pytest
import respx

from scadbuddy.bambuddy import filaments
from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.filaments import (
    COLOUR_MATCH_DISTANCE,
    FilamentOptions,
    FilamentPlan,
    SlotNeed,
    SpoolOption,
    across_plates,
    build_options,
    check,
    colour_distance,
    colours_match,
    gather_options,
    gather_plate_options,
    name_held_presets,
    name_presets,
    normalise_colour,
    queue_filaments,
    sb_plan,
    seed_plan,
)
from scadbuddy.bambuddy.models import (
    FilamentRequirement,
    FilamentRequirements,
    Printer,
    PrinterStatus,
    SlotChoice,
    SlotMaterial,
    Spool,
    SpoolAssignment,
)
from scadbuddy.bambuddy.print_run import filament_options
from scadbuddy.bambuddy.print_source import PrintSource, ReadFile
from scadbuddy.core.problems import ApiError
from scadbuddy.filament.models import EffectivePreset, FilamentInventorySpool, TrayPlace
from scadbuddy.print_library.reads import LibraryReads
from tests.bambuddy.conftest import BASE_URL, recording
from tests.support.sb_rows import FakeSbRows, rows_of, sb_spool

API = f"{BASE_URL}/api/v1"
NATIVE_ID = 1_000_000_007


def spools() -> list[Spool]:
    return [Spool.model_validate(row) for row in recording("inventory-spools.json")]


def assignments() -> list[SpoolAssignment]:
    return [SpoolAssignment.model_validate(row) for row in recording("inventory-assignments.json")]


def slot_materials() -> list[SlotMaterial]:
    return [
        SlotMaterial.model_validate(row)
        for row in recording("inventory-remain.json")["slot_materials"]
    ]


def printer() -> Printer:
    return Printer.model_validate(recording("printer.json"))


def keychain_slots() -> list[SlotNeed]:
    """The two-colour keychain of #87's acceptance case, as Bambuddy reads the plate.

    ``type`` is empty and ``used_grams`` zero because ScadBuddy uploads an *unsliced*
    plate — which is why both become ``None`` rather than ``""`` and ``0.0``.
    """
    return [
        SlotNeed(slot_id=1, colour="#0047BB"),
        SlotNeed(slot_id=2, colour="#FF1493"),
    ]


def _built(
    *, spools: list[Spool], assignments: list[SpoolAssignment], **extra: object
) -> FilamentOptions:
    """`build_options` over Bambuddy's recorded spools as SB spools numbered by their
    Bambuddy ids (#6262 Task 7, `tests/support/sb_rows.py`)."""
    return build_options(rows=rows_of(spools, assignments), **extra)  # type: ignore[arg-type]


def options(**extra: object) -> FilamentOptions:
    kwargs: dict[str, object] = {
        "library_file_id": 62,
        "spools": spools(),
        "assignments": assignments(),
        "requirements": keychain_slots(),
        "printer": printer(),
        "slot_materials": slot_materials(),
    }
    kwargs.update(extra)
    return _built(**kwargs)  # type: ignore[arg-type]


# --- the small pure pieces ---------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("688197FF", "#688197"),
        ("#688197FF", "#688197"),
        ("#688197", "#688197"),
        ("688197", "#688197"),
        ("", None),
        (None, None),
        ("nope", None),
        ("ZZZZZZ", None),
        # int(..., 16) takes these; a colour does not (#3962).
        ("-12345", None),
        ("12_456", None),
        ("0x1234", None),
    ],
)
def test_colours_normalise_to_six_hex_digits(raw: str | None, expected: str | None) -> None:
    assert normalise_colour(raw) == expected


def test_an_unknown_colour_has_no_distance_rather_than_a_distance_of_zero() -> None:
    """Zero would make every unpainted slot claim a perfect match with every spool."""
    assert colour_distance(None, "#FFFFFF") is None
    assert colour_distance("#000000", "#000000") == 0.0


# --- the join ----------------------------------------------------------------


def test_a_loaded_spool_carries_where_it_is_and_what_is_left() -> None:
    built = options()
    misty = next(row for row in built.spools if row.spool_id == 9)
    assert misty.loaded is not None
    assert (misty.loaded.ams_id, misty.loaded.tray_id) == (0, 1)
    # inventory-remain's own figure, not label_weight - weight_used.
    assert misty.remaining_g == 1000.0
    assert misty.colour == "#688197"


def test_bambuddys_reconciled_weight_wins_over_the_inventory_rows_arithmetic() -> None:
    """``inventory-remain`` is Bambuddy's reconciliation of the AMS against the
    inventory, so it is the authority wherever it has an answer."""
    odd = [SlotMaterial(ams_id=0, tray_id=1, global_tray_id=99, remaining_g=12.0, extruder=0)]
    built = options(slot_materials=odd)
    misty = next(row for row in built.spools if row.spool_id == 9)
    assert misty.remaining_g == 12.0


def test_an_unassigned_spool_falls_back_to_the_label_minus_what_is_used() -> None:
    built = options()
    white = next(row for row in built.spools if row.spool_id == 8)
    assert white.loaded is None
    assert white.remaining_g == pytest.approx(1000 - 34.34312826933372)


def test_loaded_spools_sort_ahead_of_the_shelf() -> None:
    built = options()
    bands = [row.loaded is not None for row in built.spools]
    assert bands == sorted(bands, reverse=True)


def test_an_archived_spool_is_not_offered() -> None:
    rows = spools()
    rows[0] = rows[0].model_copy(update={"archived_at": "2026-01-01T00:00:00"})
    built = options(spools=rows)
    assert all(row.spool_id != 9 for row in built.spools)


def test_a_spool_in_another_printers_tray_takes_none_of_this_printers_state() -> None:
    """The reconciled weights are ONE printer's and the assignments are every printer's.

    `inventory-remain` was read for the chosen printer; joining it on `(ams_id, tray_id)`
    alone would hand a spool sitting in another machine's AMS 0 slot 1 this printer's
    remaining weight — a different filament's.
    """
    rows = assignments()
    # The recorded `inventory-remain` happens to report 1000 g for (0, 1), which is also
    # spool 9's `label_weight - weight_used` — so asserting on the recording would pass
    # whether or not the guard exists. The figure is made distinguishable on purpose.
    distinct = [SlotMaterial(ams_id=0, tray_id=1, global_tray_id=1, remaining_g=42.0, extruder=0)]
    here = options(slot_materials=distinct)
    assert next(row for row in here.spools if row.spool_id == 9).remaining_g == 42.0

    # Move spool 9 to another printer and none of that printer's state may follow it.
    moved = rows[0].model_copy(update={"printer_id": 7, "printer_name": "Other"})
    built = options(assignments=[moved, *rows[1:]], slot_materials=distinct)
    misty = next(row for row in built.spools if row.spool_id == 9)

    assert misty.loaded is not None
    assert misty.loaded.printer_id == 7
    # label_weight - weight_used, not inventory-remain's figure for the other spool.
    assert misty.remaining_g == 1000.0


# --- the picker's opening selection ------------------------------------------


def test_the_keychain_pre_selects_the_closest_blue_and_pink() -> None:
    """#87's acceptance case: two colours, no clicks. The blue is an exact match and
    the pink is the nearer of Magenta and Hot Pink."""
    built = options()
    chosen = {choice.slot_id: choice.spool_id for choice in built.suggested}
    assert chosen == {1: 5, 2: 3}


def test_one_spool_is_not_pre_selected_for_two_slots_with_a_free_one() -> None:
    """A two-colour plate opening with the same spool in both slots reads as a bug. An
    undeclared slot may still share a loaded spool rather than take another material:
    test_a_second_black_shares_the_loaded_pla_rather_than_an_unloaded_tpu (#2461)."""
    built = options(
        requirements=[SlotNeed(slot_id=1, colour="#0047BB"), SlotNeed(slot_id=2, colour="#0047BB")]
    )
    picked = [choice.spool_id for choice in built.suggested]
    assert len(picked) == len(set(picked))


def test_a_slot_that_declares_a_material_takes_another_only_from_the_loaded_trays() -> None:
    """A PETG in a PLA slot comes only from the fallback (#6885): loaded in this
    printer, after no PLA matched. The dialog says why."""
    built = options(requirements=[SlotNeed(slot_id=1, material="PLA", colour="#688197")])
    chosen = [row for row in built.spools if row.spool_id in {c.spool_id for c in built.suggested}]
    assert all(
        row.material == "PLA" or (row.loaded is not None and row.loaded.printer_id == 1)
        for row in chosen
    )


def test_a_colour_further_away_than_the_threshold_falls_back_to_a_loaded_spool() -> None:
    """#6885: no spool is within the threshold, so the slot takes a loaded one rather than
    opening empty. Without a printer nothing is loaded here, and it opens empty."""
    assert COLOUR_MATCH_DISTANCE < 441
    built = options(requirements=[SlotNeed(slot_id=1, colour="#00FF00")])
    chosen = next(row for row in built.spools if row.spool_id == built.suggested[0].spool_id)
    assert chosen.loaded is not None and chosen.loaded.printer_id == 1
    unscoped = options(requirements=[SlotNeed(slot_id=1, colour="#00FF00")], printer=None)
    assert unscoped.suggested == []


# --- the two warnings that fall out of the data ------------------------------


def test_an_unloaded_spool_says_how_to_load_it_rather_than_failing() -> None:
    built = options()
    warnings = check(built, FilamentPlan(slots=list(built.suggested)))
    not_loaded = [warning for warning in warnings if warning.kind == "not-loaded"]
    assert not_loaded
    assert "Load" in not_loaded[0].message


def test_a_spool_loaded_in_another_printer_says_which_one() -> None:
    rows = assignments()
    moved = rows[0].model_copy(update={"printer_id": 7, "printer_name": "Other"})
    built = options(assignments=[moved, *rows[1:]])
    warnings = check(built, FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=9)]))
    assert any("Other" in warning.message for warning in warnings)


def test_unknown_grams_never_produce_a_low_filament_warning() -> None:
    """``used_grams: 0`` is what an unsliced plate reports for every slot. Reading it as
    a real weight would make this warning never fire; reading it as "needs nothing"
    would make every spool look sufficient."""
    built = options()
    assert all(slot.used_grams is None for slot in built.slots)
    warnings = check(built, FilamentPlan(slots=list(built.suggested)), copies=1000)
    assert not any(warning.kind == "low-filament" for warning in warnings)


def test_a_spool_two_slots_share_must_cover_both() -> None:
    """#2851: two 20 g slots on one spool with 30 g left need 40 g between them; each
    slot fits on its own, so a per-slot check said nothing."""
    built = options(
        requirements=[
            SlotNeed(slot_id=1, colour="#0047BB", used_grams=20.0),
            SlotNeed(slot_id=2, colour="#0047BB", used_grams=20.0),
        ]
    )
    spool = built.spools[0]
    built = built.model_copy(update={"spools": [spool.model_copy(update={"remaining_g": 30.0})]})
    plan = FilamentPlan(
        slots=[
            SlotChoice(slot_id=1, spool_id=spool.spool_id),
            SlotChoice(slot_id=2, spool_id=spool.spool_id),
        ]
    )

    low = [warning for warning in check(built, plan) if warning.kind == "low-filament"]

    assert [warning.slot_id for warning in low] == [1, 2]
    assert all("slots 1 and 2 need 40 g of it between them" in w.message for w in low)
    # Enough for both: no warning.
    plenty = built.model_copy(update={"spools": [spool.model_copy(update={"remaining_g": 45.0})]})
    assert not [w for w in check(plenty, plan) if w.kind == "low-filament"]


def test_three_slots_on_one_spool_are_named_and_an_unknown_one_is_left_out() -> None:
    built = options(
        requirements=[
            SlotNeed(slot_id=1, colour="#0047BB", used_grams=10.0),
            SlotNeed(slot_id=2, colour="#0047BB", used_grams=10.0),
            SlotNeed(slot_id=3, colour="#0047BB", used_grams=10.0),
            SlotNeed(slot_id=4, colour="#0047BB", used_grams=None),
        ]
    )
    spool = built.spools[0]
    built = built.model_copy(update={"spools": [spool.model_copy(update={"remaining_g": 25.0})]})
    plan = FilamentPlan(
        slots=[SlotChoice(slot_id=i, spool_id=spool.spool_id) for i in (1, 2, 3, 4)]
    )

    low = [warning for warning in check(built, plan) if warning.kind == "low-filament"]

    assert [warning.slot_id for warning in low] == [1, 2, 3]
    assert all("slots 1, 2 and 3 need 30 g of it between them" in w.message for w in low)


def test_known_grams_are_multiplied_by_the_copies() -> None:
    built = options(requirements=[SlotNeed(slot_id=1, colour="#0047BB", used_grams=60.0)])
    plan = FilamentPlan(slots=list(built.suggested))
    assert not any(warning.kind == "low-filament" for warning in check(built, plan, copies=1))
    assert any(warning.kind == "low-filament" for warning in check(built, plan, copies=100))


def _plate(*slots: SlotNeed) -> FilamentOptions:
    return FilamentOptions(library_file_id=1, slots=list(slots))


def test_a_slot_only_some_plates_use_sums_only_their_grams() -> None:
    merged = across_plates(
        [
            _plate(SlotNeed(slot_id=1, used_grams=10.0), SlotNeed(slot_id=2, used_grams=5.0)),
            _plate(SlotNeed(slot_id=1, used_grams=20.0)),
            _plate(SlotNeed(slot_id=2, used_grams=7.0)),
        ]
    )

    assert {slot.slot_id: slot.used_grams for slot in merged.slots} == {1: 30.0, 2: 12.0}


def test_a_plate_with_unknown_grams_adds_nothing_to_a_known_total() -> None:
    known_first = across_plates(
        [_plate(SlotNeed(slot_id=1, used_grams=10.0)), _plate(SlotNeed(slot_id=1))]
    )
    unknown_first = across_plates(
        [_plate(SlotNeed(slot_id=1)), _plate(SlotNeed(slot_id=1, used_grams=10.0))]
    )
    all_unknown = across_plates([_plate(SlotNeed(slot_id=1)), _plate(SlotNeed(slot_id=1))])

    assert [slot.used_grams for slot in known_first.slots] == [10.0]
    assert [slot.used_grams for slot in unknown_first.slots] == [10.0]
    assert [slot.used_grams for slot in all_unknown.slots] == [None]


def test_a_slot_with_nothing_chosen_says_so() -> None:
    built = options()
    assert any(w.kind == "no-choice" for w in check(built, FilamentPlan()))


def test_nothing_is_warned_about_that_bambuddy_answers_itself() -> None:
    """The guard on the scope cut: compatibility, routing and reachability are
    Bambuddy's eligibility report, not warnings invented here."""
    built = options()
    kinds = {warning.kind for warning in check(built, FilamentPlan(slots=list(built.suggested)))}
    assert kinds <= {"not-loaded", "low-filament", "no-choice"}


# --- what the plan becomes on the wire ---------------------------------------


def test_no_ams_mapping_is_sent_because_bambuddy_computes_it() -> None:
    """Its scheduler's ``_compute_ams_mapping_for_printer`` runs whenever a queue item
    carries none, against the printer it is actually dispatching to and the filament
    switcher that printer actually has. A second copy here would be a worse one."""
    fields = queue_filaments(options(), FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=9)]))
    assert not hasattr(fields, "ams_mapping")
    assert set(fields.model_dump()) == {"filament_overrides", "required_filament_types"}


def test_the_overrides_carry_the_shape_bambuddys_scheduler_reads() -> None:
    built = options(requirements=[SlotNeed(slot_id=1, colour="#0047BB", used_grams=12.5)])
    fields = queue_filaments(built, FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=5)]))
    assert fields.filament_overrides == [
        {
            "slot_id": 1,
            "type": "PLA",
            "color": "#0047BB",
            "used_grams": 12.5,
            "force_color_match": True,
        }
    ]
    assert fields.required_filament_types == ["PLA"]


def test_force_colour_match_is_on_by_default() -> None:
    """With it off, Bambuddy's scheduler may print a part in the wrong colour when the
    right one is not loaded; with it on, it holds the item until it is (#6218)."""
    built = options()
    plan = FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=5)])
    assert plan.force_colour_match is True
    assert queue_filaments(built, plan).filament_overrides[0]["force_color_match"] is True


def test_force_colour_match_can_be_turned_off() -> None:
    built = options()
    plan = FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=5)], force_colour_match=False)
    assert "force_color_match" not in queue_filaments(built, plan).filament_overrides[0]


def test_required_types_are_deduplicated_in_slot_order() -> None:
    built = options()
    plan = FilamentPlan(
        slots=[SlotChoice(slot_id=1, spool_id=5), SlotChoice(slot_id=2, spool_id=3)]
    )
    assert queue_filaments(built, plan).required_filament_types == ["PLA"]


# --- reading it all off a live-shaped Bambuddy --------------------------------


@respx.mock
async def test_gather_options_reads_every_source_once(bambuddy: BambuddyClient) -> None:
    respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(200, json=recording("inventory-assignments.json"))
    )
    respx.get(f"{API}/library/files/62/filament-requirements").mock(
        return_value=httpx.Response(200, json=recording("filament-requirements.json"))
    )
    respx.get(f"{API}/printers/1").mock(
        return_value=httpx.Response(200, json=recording("printer.json"))
    )
    respx.get(f"{API}/printers/1/inventory-remain").mock(
        return_value=httpx.Response(200, json=recording("inventory-remain.json"))
    )

    reads = FakeSbRows(rows_of(spools(), assignments()))
    built = await gather_options(bambuddy, library_file_id=62, printer_id=1, reads=reads)
    assert [slot.slot_id for slot in built.slots] == [1, 2]
    assert built.printer_name is not None
    assert {choice.slot_id for choice in built.suggested} == {1, 2}
    # The SB spools are read once, with Bambuddy's assignments (#6262 Task 7).
    assert [len(sent) for sent in reads.assignments] == [len(assignments())]


@respx.mock
async def test_several_plates_read_the_spools_and_printer_once(bambuddy: BambuddyClient) -> None:
    """An all-plates read asks Bambuddy for each plate's slots, and for the assignments
    and printer once, not once per plate (#480); the SB spools are read once too."""
    reads = FakeSbRows(rows_of(spools(), assignments()))
    assigned = respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(200, json=recording("inventory-assignments.json"))
    )
    requirements = respx.get(f"{API}/library/files/62/filament-requirements").mock(
        return_value=httpx.Response(200, json=recording("filament-requirements.json"))
    )
    printer = respx.get(f"{API}/printers/1").mock(
        return_value=httpx.Response(200, json=recording("printer.json"))
    )
    remain = respx.get(f"{API}/printers/1/inventory-remain").mock(
        return_value=httpx.Response(200, json=recording("inventory-remain.json"))
    )

    built = await gather_plate_options(
        bambuddy, library_file_id=62, printer_id=1, plate_ids=[1, 2, 3], reads=reads
    )
    assert len(built) == 3
    # The reads run concurrently, so only which plates were read is pinned, not the order.
    assert sorted(call.request.url.params.get("plate_id") for call in requirements.calls) == [
        "1",
        "2",
        "3",
    ]
    assert (len(reads.assignments), assigned.call_count) == (1, 1)
    assert (printer.call_count, remain.call_count) == (1, 1)


class _NativeReads:
    """A native library's reads (#3827): a native file's requirement is the empty one."""

    def __init__(self) -> None:
        self.asked: list[tuple[int, int | None]] = []

    async def filament_requirements(
        self, file_id: int, *, plate_id: int | None = None
    ) -> FilamentRequirements:
        self.asked.append((file_id, plate_id))
        return FilamentRequirements(file_id=file_id, filename="plug.3mf", plate_id=plate_id)


@respx.mock
async def test_filament_slots_of_a_native_file_never_ask_bambuddy(
    bambuddy: BambuddyClient,
) -> None:
    """A native file's slots are its own (empty) requirement, so they fall back to the
    colours given and read as unknown; Bambuddy is asked for the spools only."""
    respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(200, json=recording("inventory-assignments.json"))
    )
    native = _NativeReads()

    [built] = await gather_plate_options(
        bambuddy,
        library_file_id=NATIVE_ID,
        plate_ids=[1],
        fallback_colours=["#FF0000"],
        native=cast(LibraryReads, native),
    )

    assert native.asked == [(NATIVE_ID, 1)]
    assert [(slot.slot_id, slot.used_grams) for slot in built.slots] == [(1, None)]
    assert [
        call.request.url.path for call in respx.calls if "/library/" in call.request.url.path
    ] == []


# --- the failure path (#525): shared reads first, then the plates and the printer ---


@respx.mock
async def test_an_early_spools_failure_raises_and_never_reaches_the_plates(
    bambuddy: BambuddyClient,
) -> None:
    """The shared reads run before the plates: a failing assignments read (where the SB
    spools are, #6262 Task 7) raises, and no SB spool, plate's requirements nor the
    printer are ever asked for."""
    reads = FakeSbRows(rows_of(spools()))
    assignments = respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(500, json={"detail": "spools-boom"})
    )
    requirements = respx.get(f"{API}/library/files/62/filament-requirements").mock(
        return_value=httpx.Response(200, json=recording("filament-requirements.json"))
    )
    printer = respx.get(f"{API}/printers/1").mock(
        return_value=httpx.Response(200, json=recording("printer.json"))
    )
    remain = respx.get(f"{API}/printers/1/inventory-remain").mock(
        return_value=httpx.Response(200, json=recording("inventory-remain.json"))
    )

    with pytest.raises(ApiError) as excinfo:
        await gather_plate_options(
            bambuddy, library_file_id=62, printer_id=1, plate_ids=[1, 2, 3], reads=reads
        )
    assert "spools-boom" in excinfo.value.detail

    assert assignments.called
    assert reads.assignments == []
    assert not requirements.called
    assert not printer.called
    assert not remain.called


@respx.mock
async def test_a_printer_failure_is_raised_after_the_plates_are_read(
    bambuddy: BambuddyClient,
) -> None:
    """The printer's failure is raised after the plates', as the single-plate path
    always has, though both are read together now (#2354)."""
    respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(200, json=recording("inventory-assignments.json"))
    )
    requirements = respx.get(f"{API}/library/files/62/filament-requirements").mock(
        return_value=httpx.Response(200, json=recording("filament-requirements.json"))
    )
    respx.get(f"{API}/printers/1").mock(
        return_value=httpx.Response(500, json={"detail": "printer-boom"})
    )
    remain = respx.get(f"{API}/printers/1/inventory-remain").mock(
        return_value=httpx.Response(200, json=recording("inventory-remain.json"))
    )

    with pytest.raises(ApiError) as excinfo:
        await gather_plate_options(bambuddy, library_file_id=62, printer_id=1, plate_ids=[1, 2, 3])
    assert "printer-boom" in excinfo.value.detail

    assert requirements.call_count == 3
    assert remain.called


@respx.mock
async def test_a_plate_failure_beats_a_printer_failure(
    bambuddy: BambuddyClient,
) -> None:
    """With both failing, the plate's error surfaces, as it does on the single-plate
    path, which reads the plate before the printer (#525 review)."""
    respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(200, json=recording("inventory-assignments.json"))
    )
    requirements = respx.get(f"{API}/library/files/62/filament-requirements").mock(
        return_value=httpx.Response(500, json={"detail": "plate-boom"})
    )
    printer = respx.get(f"{API}/printers/1").mock(
        return_value=httpx.Response(500, json={"detail": "printer-boom"})
    )

    with pytest.raises(ApiError) as excinfo:
        await gather_plate_options(bambuddy, library_file_id=62, printer_id=1, plate_ids=[1])
    assert "plate-boom" in excinfo.value.detail

    assert requirements.called
    assert printer.called


@respx.mock
async def test_a_plate_failure_raises_the_lowest_indexed_failing_plates_error(
    bambuddy: BambuddyClient,
) -> None:
    """Two plates fail; the one earliest in ``plate_ids`` (not the lowest plate number)
    is the error that surfaces."""
    respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(200, json=recording("inventory-assignments.json"))
    )

    def answer(request: httpx.Request) -> httpx.Response:
        plate = request.url.params.get("plate_id")
        if plate == "3":
            return httpx.Response(500, json={"detail": "plate-3-boom"})
        if plate == "1":
            return httpx.Response(500, json={"detail": "plate-1-boom"})
        return httpx.Response(200, json=recording("filament-requirements.json"))

    respx.get(f"{API}/library/files/62/filament-requirements").mock(side_effect=answer)

    # plate_ids lists plate 3 before plate 1, so plate 3's failure — the earlier one in
    # this order, not the lower plate number — must be the one raised.
    with pytest.raises(ApiError) as excinfo:
        await gather_plate_options(bambuddy, library_file_id=62, plate_ids=[3, 2, 1])
    assert "plate-3-boom" in excinfo.value.detail
    assert "plate-1-boom" not in excinfo.value.detail


@respx.mock
async def test_the_picker_does_not_read_the_printers_live_ams_state(
    bambuddy: BambuddyClient,
) -> None:
    """Nothing here decodes ``ams_switch_inlet``, nozzle diameters or tray temperatures,
    so nothing here asks for them."""
    respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(200, json=recording("inventory-assignments.json"))
    )
    respx.get(f"{API}/library/files/62/filament-requirements").mock(
        return_value=httpx.Response(200, json=recording("filament-requirements.json"))
    )
    respx.get(f"{API}/printers/1").mock(
        return_value=httpx.Response(200, json=recording("printer.json"))
    )
    respx.get(f"{API}/printers/1/inventory-remain").mock(
        return_value=httpx.Response(200, json=recording("inventory-remain.json"))
    )
    status = respx.get(f"{API}/printers/1/status")
    presets = respx.route(
        method="GET", path__regex=r"/api/v1/inventory/spools/\d+/filament-presets"
    )

    await gather_options(bambuddy, library_file_id=62, printer_id=1)
    assert not status.called
    assert not presets.called


@respx.mock
async def test_a_3mf_bambuddy_cannot_read_falls_back_to_the_outputs_colours(
    bambuddy: BambuddyClient,
) -> None:
    """A plate whose slice info is unreadable must still open the picker; the output's
    own colour list is the same information in the same order."""
    respx.get(f"{API}/inventory/assignments").mock(return_value=httpx.Response(200, json=[]))
    respx.get(f"{API}/library/files/62/filament-requirements").mock(
        return_value=httpx.Response(200, json={"file_id": 62, "filaments": []})
    )

    built = await gather_options(
        bambuddy, library_file_id=62, fallback_colours=["#0047BB", "#FF1493"]
    )
    assert [(slot.slot_id, slot.colour) for slot in built.slots] == [
        (1, "#0047BB"),
        (2, "#FF1493"),
    ]


def test_zero_grams_becomes_unknown_on_the_real_recording() -> None:
    """The conversion itself, not a hand-built ``SlotNeed``: ``filament-requirements``
    really does answer ``used_g: 0`` for an unsliced plate, and deleting the ``or None``
    must fail something."""
    raw = recording("filament-requirements.json")
    assert [row["used_grams"] for row in raw["filaments"]] == [0.0, 0.0]


@respx.mock
async def test_the_requirements_read_turns_that_zero_into_none(bambuddy: BambuddyClient) -> None:
    respx.get(f"{API}/inventory/spools").mock(return_value=httpx.Response(200, json=[]))
    respx.get(f"{API}/inventory/assignments").mock(return_value=httpx.Response(200, json=[]))
    respx.get(f"{API}/library/files/62/filament-requirements").mock(
        return_value=httpx.Response(200, json=recording("filament-requirements.json"))
    )
    built = await gather_options(bambuddy, library_file_id=62)
    assert [slot.used_grams for slot in built.slots] == [None, None]


def test_the_colour_threshold_is_the_boundary_it_says_it_is() -> None:
    """``COLOUR_MATCH_DISTANCE`` is a real cut-off, not a number nothing reads: a
    colour just inside it is pre-selected and one just outside is not."""
    near, far = "#230000", "#240000"
    near_distance = colour_distance(near, "#000000")
    far_distance = colour_distance(far, "#000000")
    assert near_distance is not None and far_distance is not None
    assert near_distance < COLOUR_MATCH_DISTANCE < far_distance
    black = [_spool(1, "000000FF")]
    inside = _built(
        library_file_id=1,
        spools=black,
        assignments=[],
        requirements=[SlotNeed(slot_id=1, colour=near)],
    )
    outside = _built(
        library_file_id=1,
        spools=black,
        assignments=[],
        requirements=[SlotNeed(slot_id=1, colour=far)],
    )
    assert [choice.spool_id for choice in inside.suggested] == [1]
    assert outside.suggested == []


def _spool(spool_id: int, rgba: str | None, material: str = "PLA") -> Spool:
    return Spool.model_validate(
        {
            "id": spool_id,
            "material": material,
            "rgba": rgba,
            "label_weight": 1000,
            "weight_used": 0.0,
        }
    )


# CIEDE2000 test pairs from Sharma, Wu and Dalal (2005), Table 1.
@pytest.mark.parametrize(
    ("first", "second", "expected"),
    [
        ((50.0, 2.6772, -79.7751), (50.0, 0.0, -82.7485), 2.0425),
        ((50.0, -1.3802, -84.2814), (50.0, 0.0, -82.7485), 1.0000),
        ((50.0, 2.5, 0.0), (73.0, 25.0, -18.0), 27.1492),
        ((60.2574, -34.0099, 36.2677), (60.4626, -34.1751, 39.4387), 1.2644),
        ((2.0776, 0.0795, -1.1350), (0.9033, -0.0636, -0.5514), 0.9082),
    ],
)
def test_colour_distance_is_ciede2000(
    first: tuple[float, float, float], second: tuple[float, float, float], expected: float
) -> None:
    assert filaments.ciede2000(first, second) == pytest.approx(expected, abs=1e-4)


def test_a_pure_css_red_pre_selects_the_nearest_real_red_not_a_colourless_spool() -> None:
    """#943: `#FF0000` is about 50 RGB units from every real red filament, so all of
    them were excluded and a spool with no colour won the slot."""
    shelf = [
        _spool(30, None),  # Inland PLA Glow, Fluorescent Rainbow: no colour
        _spool(4, "C12E1FFF"),  # PLA Basic Red
        _spool(6, "D6001CFF", "PETG"),  # PETG Basic Red
        _spool(11, "B50011FF"),  # PLA Translucent Red, 16 away
    ]

    def pick(material: str | None) -> list[int]:
        built = _built(
            library_file_id=1,
            spools=shelf,
            assignments=[],
            requirements=[SlotNeed(slot_id=1, colour="#FF0000", material=material)],
        )
        return [choice.spool_id for choice in built.suggested]

    assert pick(None) == [6]
    assert pick("PLA") == [4]


def test_a_coloured_slot_with_only_a_colourless_spool_is_left_unchosen() -> None:
    built = _built(
        library_file_id=1,
        spools=[_spool(30, None)],
        assignments=[],
        requirements=[SlotNeed(slot_id=1, colour="#FF0000")],
    )
    assert built.suggested == []


def test_a_loaded_cobalt_beats_a_closer_cyan_on_the_shelf() -> None:
    """#943's second case: the loaded `#0056B8` was over the RGB cut-off, so the shelf
    cyan was suggested and the dialog asked for a reload."""
    loaded = SpoolAssignment.model_validate(
        {**recording("inventory-assignments.json")[0], "spool_id": 40, "spool": None}
    )
    built = _built(
        library_file_id=1,
        spools=[_spool(24, "0086D6FF"), _spool(40, "0056B8FF")],
        assignments=[loaded],
        requirements=[SlotNeed(slot_id=1, colour="#0D71E3")],
        printer=printer(),
    )
    assert [choice.spool_id for choice in built.suggested] == [40]


def _loaded(spool_id: int, tray_id: int) -> SpoolAssignment:
    return SpoolAssignment.model_validate(
        {
            **recording("inventory-assignments.json")[0],
            "id": 100 + spool_id,
            "spool_id": spool_id,
            "tray_id": tray_id,
            "spool": None,
        }
    )


def _mosaic(shelf: list[Spool], loaded: list[SpoolAssignment]) -> list[SlotChoice]:
    """#2461: pixel-art-mosaic's opening plan, two near-blacks and a green, with no
    declared material (a generated template's slots declare none)."""
    built = _built(
        library_file_id=1,
        spools=shelf,
        assignments=loaded,
        requirements=[
            SlotNeed(slot_id=1, colour="#263238"),
            SlotNeed(slot_id=2, colour="#1A1A1A"),
            SlotNeed(slot_id=3, colour="#3F8E43"),
        ],
        printer=printer(),
    )
    return built.suggested


def _undeclared(shelf: list[Spool], loaded: list[SpoolAssignment], *colours: str) -> dict[int, int]:
    built = _built(
        library_file_id=1,
        spools=shelf,
        assignments=loaded,
        requirements=[SlotNeed(slot_id=n, colour=c) for n, c in enumerate(colours, start=1)],
        printer=printer(),
    )
    return {choice.slot_id: choice.spool_id for choice in built.suggested}


def test_a_second_black_shares_the_loaded_pla_rather_than_an_unloaded_tpu() -> None:
    """#2461: slot 2 fell through to an unloaded TPU 95A in an all-PLA print, because the
    loaded PLA Black was taken by slot 1 and an undeclared slot took any material."""
    shelf = [
        _spool(1, "1A1A1AFF"),  # Inland PLA Basic Black, loaded
        _spool(2, "101010FF", "TPU 95A"),  # Insignia TPU 95A Black, on the shelf
        _spool(3, "3F8E43FF"),  # PLA Basic Mistletoe Green, loaded
    ]
    chosen = {
        choice.slot_id: choice.spool_id for choice in _mosaic(shelf, [_loaded(1, 0), _loaded(3, 1)])
    }
    assert chosen == {1: 1, 2: 1, 3: 3}


def test_a_free_spool_of_the_plates_material_is_still_preferred_to_sharing() -> None:
    shelf = [
        _spool(1, "1A1A1AFF"),
        _spool(2, "101010FF", "TPU 95A"),
        _spool(3, "3F8E43FF"),
        _spool(4, "111111FF"),  # a second PLA black, on the shelf
    ]
    chosen = {
        choice.slot_id: choice.spool_id for choice in _mosaic(shelf, [_loaded(1, 0), _loaded(3, 1)])
    }
    assert chosen == {1: 1, 2: 4, 3: 3}


def test_an_undeclared_slot_with_only_another_material_is_left_for_the_user() -> None:
    """Nothing loaded to share, and only a TPU of the colour: the slot opens empty
    rather than mixing a material in."""
    shelf = [_spool(1, "1A1A1AFF"), _spool(2, "101010FF", "TPU 95A"), _spool(3, "3F8E43FF")]
    chosen = {choice.slot_id: choice.spool_id for choice in _mosaic(shelf, [])}
    assert chosen == {1: 1, 3: 3}


def _seed(slot: SlotNeed, shelf: list[Spool], remembered: int) -> list[SlotChoice]:
    built = _built(library_file_id=1, spools=shelf, assignments=[], requirements=[slot])
    return seed_plan(built, [SlotChoice(slot_id=slot.slot_id, spool_id=remembered)]).slots


def test_a_remembered_spool_that_no_longer_fits_the_slot_gives_way_to_the_suggestion() -> None:
    """#1653: the model was recoloured from black to red since the choice was remembered."""
    shelf = [_spool(1, "000000FF"), _spool(4, "C12E1FFF")]
    assert _seed(SlotNeed(slot_id=1, colour="#FF0000"), shelf, remembered=1) == [
        SlotChoice(slot_id=1, spool_id=4)
    ]


def test_a_remembered_spool_is_kept_for_a_slot_with_no_colour() -> None:
    """#1653: with nothing to compare against, the remembered spool beats the suggestion."""
    shelf = [_spool(1, "000000FF"), _spool(4, "C12E1FFF")]
    built = _built(
        library_file_id=1, spools=shelf, assignments=[], requirements=[SlotNeed(slot_id=1)]
    )
    remembered = next(s.id for s in shelf if s.id != built.suggested[0].spool_id)
    assert _seed(SlotNeed(slot_id=1), shelf, remembered=remembered) == [
        SlotChoice(slot_id=1, spool_id=remembered)
    ]


def test_a_remembered_spool_that_has_left_the_inventory_gives_way_to_the_suggestion() -> None:
    shelf = [_spool(4, "C12E1FFF")]
    assert _seed(SlotNeed(slot_id=1, colour="#FF0000"), shelf, remembered=99) == [
        SlotChoice(slot_id=1, spool_id=4)
    ]


def test_a_colourless_spool_fits_every_coloured_slot() -> None:
    """#1654: a spool with no ``rgba`` cannot be told apart from any colour, so a
    remembered colourless spool survives every recolour. Deliberate (#933): the
    auto-match never picks one for a coloured slot, but a person who chose it did."""
    assert colours_match("#FF0000", None)
    assert colours_match(None, "#FF0000")
    assert colours_match(None, None)
    shelf = [_spool(30, None), _spool(4, "C12E1FFF")]
    assert _seed(SlotNeed(slot_id=1, colour="#FF0000"), shelf, remembered=30) == [
        SlotChoice(slot_id=1, spool_id=30)
    ]


class _ReadSource:
    """Just what `filament_options` reads of a source: library file 62, one plate."""

    colours: ClassVar[list[str]] = ["#FF0000"]

    async def file_to_read(self, client: BambuddyClient) -> ReadFile:
        return ReadFile(62)

    async def plate_ids(self, client: BambuddyClient) -> list[int]:
        return [1]


class _WatchedRead(asyncio.Future[PrinterStatus | None]):
    """A status read that says when someone starts waiting on it."""

    def __init__(self) -> None:
        super().__init__()
        self.waited_on = asyncio.Event()
        self.callbacks = 0

    def add_done_callback(
        self,
        fn: Callable[[Self], object],
        *,
        context: contextvars.Context | None = None,
    ) -> None:
        # The premise (#2813): the `finally`'s `asyncio.wait` is the only caller that
        # attaches a callback to the read, so the first one is the step waiting on it.
        # Another caller would set this early and the test would pass for the wrong
        # reason, so the count is checked too.
        self.callbacks += 1
        self.waited_on.set()
        super().add_done_callback(fn, context=context)


@respx.mock
async def test_a_cancelled_filament_step_leaves_the_callers_status_read_running(
    bambuddy: BambuddyClient,
) -> None:
    """#2509 review: ``choices_for`` shares one status read with the rack, so the
    filament step waiting on it must not cancel it when the step itself is cancelled."""
    respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(200, json=recording("inventory-assignments.json"))
    )
    respx.get(f"{API}/library/files/62/filament-requirements").mock(
        return_value=httpx.Response(200, json=recording("filament-requirements.json"))
    )
    respx.get(f"{API}/printers/1").mock(
        return_value=httpx.Response(200, json=recording("printer.json"))
    )
    respx.get(f"{API}/printers/1/inventory-remain").mock(
        return_value=httpx.Response(200, json=recording("inventory-remain.json"))
    )
    reading = _WatchedRead()
    step = asyncio.ensure_future(
        filament_options(bambuddy, cast(PrintSource, _ReadSource()), printer_id=1, status=reading)
    )
    # The step waits on the read only once every other read is done (#2630): no sleep
    # can say when that is under load, so the read itself says.
    async with asyncio.timeout(5):
        await reading.waited_on.wait()
    step.cancel()
    with pytest.raises(asyncio.CancelledError):
        await step

    assert reading.callbacks == 1  # only the step's own wait attached one
    assert not reading.done()
    reading.set_result(None)
    assert await reading is None


def test_one_loaded_petg_closest_to_one_slot_does_not_make_the_plate_petg() -> None:
    """#2850: the family came from the single best match, so a PETG loaded beside the
    PLA and closest to one slot left every other undeclared slot empty. The PETG slot
    then takes the PETG from the fallback (#6885), after the PLA slots are filled."""
    shelf = [
        _spool(1, "1A1A1AFF"),  # PLA black, loaded
        _spool(3, "C02E20FF"),  # PLA red, loaded
        _spool(5, "3F8E43FF", "PETG"),  # PETG green, loaded, an exact match
    ]
    built = _built(
        library_file_id=1,
        spools=shelf,
        assignments=[_loaded(1, 0), _loaded(3, 1), _loaded(5, 2)],
        requirements=[
            SlotNeed(slot_id=1, colour="#3F8E43"),
            SlotNeed(slot_id=2, colour="#263238"),
            SlotNeed(slot_id=3, colour="#C12E1F"),
        ],
        printer=printer(),
    )
    assert {choice.slot_id: choice.spool_id for choice in built.suggested} == {1: 5, 2: 1, 3: 3}


def test_a_fallback_never_takes_a_later_slots_match() -> None:
    """#8264: the real-stack hot path's trays (`e2e-stack/fake-printer/report.json`). Slot
    1 (#0047BB) matches none and slot 2 (#FF1493) matches the pink. The fallback ran in
    slot order, so slot 1 took the pink, the loaded spool nearest its blue, and slot 2 then
    shared it: both slots printed pink. Slot 2 keeps its match, and slot 1 takes a free
    loaded tray, the white PLA (the PETG black is nearer but in another family)."""
    shelf = [
        _spool(1, "F5547CFF"),  # PLA pink, loaded, AMS-A slot 1
        _spool(2, "FFFFFFFF"),  # PLA white, loaded, AMS-A slot 2
        _spool(4, "000000FF", "PETG"),  # PETG black, loaded, AMS-A slot 4
    ]
    built = _built(
        library_file_id=1,
        spools=shelf,
        assignments=[_loaded(1, 0), _loaded(2, 1), _loaded(4, 3)],
        requirements=keychain_slots(),
        printer=printer(),
    )
    assert {choice.slot_id: choice.spool_id for choice in built.suggested} == {1: 2, 2: 1}


def test_fallbacks_around_a_matched_slot_go_in_slot_order() -> None:
    """#8264 review: slot 2 matches the pink; slots 1 and 3 match nothing and want almost
    the same blue. Slot 2 keeps its match, and the fallbacks run in slot order: slot 1
    takes the free tray nearest its blue, and slot 3 the one left."""
    shelf = [
        _spool(1, "F5547CFF"),  # PLA pink, loaded, AMS-A slot 1
        _spool(2, "FFFFFFFF"),  # PLA white, loaded, AMS-A slot 2
        _spool(3, "A7AEB2FF"),  # PLA grey, loaded, AMS-A slot 3
    ]
    built = _built(
        library_file_id=1,
        spools=shelf,
        assignments=[_loaded(1, 0), _loaded(2, 1), _loaded(3, 2)],
        requirements=[
            SlotNeed(slot_id=1, material="PLA", colour="#0047BB"),
            SlotNeed(slot_id=2, material="PLA", colour="#FF1493"),
            SlotNeed(slot_id=3, material="PLA", colour="#0048BC"),
        ],
        printer=printer(),
    )
    assert {choice.slot_id: choice.spool_id for choice in built.suggested} == {1: 3, 2: 1, 3: 2}


def test_an_undeclared_slot_follows_the_declared_material_not_its_best_match() -> None:
    """Regression cover for the declared path beside #2850's fix: with a slot declaring
    PLA, an undeclared one is suggested a PLA, not the PETG that matches its colour
    exactly. The anchor never runs here, so this passed before the fix too."""
    shelf = [
        _spool(1, "1A1A1AFF"),  # PLA black, loaded
        _spool(3, "3F8E43FF"),  # PLA green, on the shelf
        _spool(5, "3F8E43FF", "PETG"),  # PETG green, loaded
    ]
    built = _built(
        library_file_id=1,
        spools=shelf,
        assignments=[_loaded(1, 0), _loaded(5, 1)],
        requirements=[
            SlotNeed(slot_id=1, material="PLA", colour="#1A1A1A"),
            SlotNeed(slot_id=2, colour="#3F8E43"),
        ],
        printer=printer(),
    )
    assert {choice.slot_id: choice.spool_id for choice in built.suggested} == {1: 1, 2: 3}


@respx.mock
async def test_a_shared_status_read_without_its_printer_is_refused(
    bambuddy: BambuddyClient,
) -> None:
    """#2814: a contract, not an assert, so `python -O` keeps it. Refused before
    anything is read: no request reaches Bambuddy (review #3007)."""
    anything = respx.route(url__startswith=API).mock(return_value=httpx.Response(200, json=[]))
    reading: asyncio.Future[PrinterStatus | None] = asyncio.get_running_loop().create_future()
    with pytest.raises(ValueError, match="printer_id"):
        await filament_options(bambuddy, cast(PrintSource, _ReadSource()), status=reading)
    reading.cancel()
    assert not anything.called


def test_the_anchor_family_is_first_the_one_matching_most_slots_with_a_loaded_spool() -> None:
    """#3028 review: one loaded PLA fitting one slot outweighs shelf PETGs fitting all
    three."""
    shelf = [
        _spool(1, "1A1A1AFF"),  # PLA black, loaded
        _spool(2, "1A1A1AFF", "PETG"),
        _spool(3, "C02E20FF", "PETG"),
        _spool(4, "3F8E43FF", "PETG"),
    ]
    assert _undeclared(shelf, [_loaded(1, 0)], "#1A1A1A", "#C12E1F", "#3F8E43") == {1: 1}


def test_with_no_loaded_spools_the_anchor_family_matches_the_most_slots() -> None:
    """#3028 review: on a loaded-count tie, two PLAs fitting two slots beat a PETG that
    is the closest match for the third."""
    shelf = [
        _spool(1, "C02E20FF"),  # PLA red
        _spool(2, "3F8E43FF"),  # PLA green
        _spool(3, "1A1A1AFF", "PETG"),  # PETG black, an exact match
    ]
    assert _undeclared(shelf, [], "#1A1A1A", "#C12E1F", "#3F8E43") == {2: 1, 3: 2}


def test_a_material_less_anchor_suggests_only_material_less_spools() -> None:
    """#3776: spools with no material are the family ``""``. When it wins the anchor,
    an undeclared slot takes a material-less spool even beside a closer PLA one."""
    shelf = [
        _spool(1, "1A1A1AFF", ""),
        _spool(2, "F0F0F0FF", ""),
        _spool(3, "909090FF", ""),  # near the third slot's grey
        _spool(4, "808080FF"),  # PLA, the third slot's exact grey
    ]
    assert _undeclared(shelf, [], "#1A1A1A", "#F0F0F0", "#808080") == {1: 1, 2: 2, 3: 3}
    assert _undeclared(shelf[::-1], [], "#1A1A1A", "#F0F0F0", "#808080") == {1: 1, 2: 2, 3: 3}


def test_on_a_slot_count_tie_the_anchor_family_has_the_best_single_match() -> None:
    """#3028 review: equal loaded and matched slots, so the exact PETG black beats the
    near PLA black. Both shelf orders (#3497 review): `min` keeps the first family it
    met on a full tie, so one order alone passes without the best-match level."""
    shelf = [
        _spool(1, "101010FF"),  # PLA near-black
        _spool(2, "1A1A1AFF", "PETG"),  # PETG black, an exact match
    ]
    assert _undeclared(shelf, [], "#1A1A1A") == {1: 2}
    assert _undeclared(shelf[::-1], [], "#1A1A1A") == {1: 2}


# --- #6262 Task 7: the Bambuddy path's rows are SB spools ---------------------


def test_bambuddy_options_are_sb_numbers() -> None:
    """SB #3 linked to Bambuddy spool 41: its option is #3, filled as a native tray's
    spool is (`trays._from_spool`), never Bambuddy's id."""
    spool = sb_spool(3, rgba="#0047BBFF", colour_name="Cobalt", brand="Bambu Lab", grams=812.0)
    row = FilamentInventorySpool(
        spool=spool,
        loaded=TrayPlace(
            printer_id=None, bambuddy_printer_id=1, printer_name="H2C", ams_id=0, tray_id=1
        ),
        bb_spool_id=41,
    )

    built = build_options(
        library_file_id=62,
        rows=[row],
        requirements=[SlotNeed(slot_id=1, colour="#0047BB")],
        printer=printer(),
    )

    [option] = built.spools
    assert option.spool_id == 3
    assert (option.sb_number, option.sb_spool_id) == (3, spool.id)
    assert (option.rgba, option.colour, option.color_name) == ("#0047BBFF", "#0047BB", "Cobalt")
    assert option.remaining_g == 812.0
    assert option.loaded is not None and option.loaded.printer_id == 1
    assert [choice.spool_id for choice in built.suggested] == [3]


def test_an_option_names_its_spools_preset_for_the_chosen_nozzle() -> None:
    """#6262 Task 7 review R2: an option carries the preset its SB spool names for the H2C
    and the chosen nozzle (0.4 by default), so the analyzers and profile matching read the
    preset by name; another nozzle's preset, or another printer's, is never taken."""

    def preset(model: str, size: str, name: str) -> EffectivePreset:
        return EffectivePreset(
            printer_model=model,
            nozzle_diameter=size,
            slicer_filament=name.replace(" ", ""),
            slicer_filament_name=name,
            overridden=False,
        )

    row = FilamentInventorySpool(
        spool=sb_spool(3),
        presets=[
            preset("H2C", "0.4", "Bambu PLA Silk"),
            preset("H2C", "0.6", "Bambu PLA Silk 0.6"),
            preset("X1C", "0.2", "Elsewhere"),
        ],
    )

    def named(nozzle: str | None = None) -> tuple[str | None, str | None]:
        built = (
            build_options(library_file_id=62, rows=[row], requirements=[])
            if nozzle is None
            else build_options(library_file_id=62, rows=[row], requirements=[], nozzle=nozzle)
        )
        [option] = built.spools
        return option.slicer_filament, option.slicer_filament_name

    assert named() == ("BambuPLASilk", "Bambu PLA Silk")
    assert named("0.6") == ("BambuPLASilk0.6", "Bambu PLA Silk 0.6")
    assert named("0.2") == (None, None)


def test_an_option_names_its_spools_scadbuddy_preset_by_its_ref() -> None:
    """#10093: two ScadBuddy presets may share a name, so an option carries the ``sb-``
    ref of its SB spool's preset for the nozzle (`slicer_filament_ref`) beside the name:
    a native tray's too, whose ``slicer_filament`` stays its ``tray_info_idx``. A preset
    that is not ScadBuddy's has no such ref."""
    shared = "Inland PLA+/Pro Blue (3DFP tSyCloTJg) @H2C"

    def preset(ref: str, name: str) -> EffectivePreset:
        return EffectivePreset(
            printer_model="H2C",
            nozzle_diameter="0.4",
            slicer_filament=ref,
            slicer_filament_name=name,
            overridden=False,
        )

    own = FilamentInventorySpool(spool=sb_spool(89), presets=[preset("sb-147", shared)])
    bambu = FilamentInventorySpool(
        spool=sb_spool(3), presets=[preset("GFSA00", "Bambu PLA Basic @BBL H2C")]
    )
    built = build_options(library_file_id=62, rows=[own, bambu], requirements=[])
    refs = {option.spool_id: option.slicer_filament_ref for option in built.spools}
    assert refs == {89: "sb-147", 3: None}

    named = name_presets(built, [own, bambu], "0.4")
    assert {option.spool_id: option.slicer_filament_ref for option in named.spools} == refs

    tray = SpoolOption(
        spool_id=-1, material="PLA", slicer_filament="GFL99", sb_number=89, tray_only=True
    )
    held = name_held_presets(
        FilamentOptions(library_file_id=None, spools=[tray]), {89: own.presets}, "0.4"
    )
    [option] = held.spools
    assert (option.slicer_filament, option.slicer_filament_name) == ("GFL99", shared)
    assert option.slicer_filament_ref == "sb-147"


def test_a_translucent_sb_spool_is_no_match_for_an_opaque_slot_on_bambuddys_path() -> None:
    """``same_opacity`` holds on this path too now that its rows carry ``rgba``."""
    clear = FilamentInventorySpool(spool=sb_spool(4, rgba="#0047BB80"))
    built = build_options(
        library_file_id=62, rows=[clear], requirements=[SlotNeed(slot_id=1, colour="#0047BB")]
    )
    assert built.suggested == []
    assert built.slots[0].colour_matches == []


async def test_a_bb_plan_is_mapped_at_read() -> None:
    """F14: a plan of Bambuddy ids (``ids="bb"``, the default an in-flight input reads
    as) names SB numbers once read: 41 is SB #3, 99 links no spool and is dropped
    (never SB #99), a tray chosen for itself stays."""
    reads = FakeSbRows(
        [
            FilamentInventorySpool(spool=sb_spool(3), bb_spool_id=41),
            FilamentInventorySpool(spool=sb_spool(99)),
        ]
    )
    old = FilamentPlan.model_validate(
        {
            "slots": [
                {"slot_id": 1, "spool_id": 41},
                {"slot_id": 2, "spool_id": 99},
                {"slot_id": 3, "spool_id": -2},
            ],
            "force_colour_match": False,
        }
    )
    assert old.ids == "bb"

    mapped = await sb_plan(old, reads)

    assert mapped.ids == "sb"
    assert [(slot.slot_id, slot.spool_id) for slot in mapped.slots] == [(1, 3), (3, -2)]
    assert mapped.force_colour_match is False
    # A plan of SB numbers is read as it is.
    assert await sb_plan(mapped, reads) is mapped


async def test_a_plans_mapping_that_cannot_be_read_is_a_503() -> None:
    """#6262 Task 7 re-review M-e: a failed read of the links answers 503, as a failed
    read of the spools does (`read_inventory`), never a 500."""

    class Down(FakeSbRows):
        async def bb_to_sb(self, ids: Sequence[int]) -> dict[int, int]:
            raise psycopg.OperationalError("the database is gone")

    plan = FilamentPlan.model_validate({"slots": [{"slot_id": 1, "spool_id": 41}]})

    with pytest.raises(ApiError) as raised:
        await sb_plan(plan, Down([]))

    assert raised.value.status == 503


def test_queue_filaments_still_sends_type_and_colour() -> None:
    """Bambuddy's queue item names no spool: an SB spool chosen by its number still
    sends its material and colour, the pair Bambuddy's scheduler matches on."""
    built = build_options(
        library_file_id=62,
        rows=[FilamentInventorySpool(spool=sb_spool(3, material="PETG", rgba="#0047BBFF"))],
        requirements=[SlotNeed(slot_id=1, colour="#0047BB", used_grams=12.5)],
    )
    plan = FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=3)], ids="sb")

    queued = queue_filaments(built, plan)

    assert queued.filament_overrides == [
        {
            "slot_id": 1,
            "type": "PETG",
            "color": "#0047BB",
            "used_grams": 12.5,
            "force_color_match": True,
        }
    ]
    assert queued.required_filament_types == ["PETG"]


def test_each_slot_says_its_colour_as_a_word() -> None:
    """#9876: the Library's sidebar names a slot's colour, as a tray's is named."""
    built = build_options(
        library_file_id=62,
        rows=[],
        requirements=[SlotNeed(slot_id=1, colour="#000080"), SlotNeed(slot_id=2)],
    )
    assert [(slot.slot_id, slot.colour_word) for slot in built.slots] == [(1, "navy"), (2, None)]


async def test_a_slot_carries_the_preset_its_file_names() -> None:
    """#9876: the preset the file names for a slot reaches the dialog's slot."""
    answer = FilamentRequirements(
        filaments=[
            FilamentRequirement(slot_id=1, type="PLA", color="#000080", preset="Navy PLA"),
            FilamentRequirement(slot_id=2, type="PLA", color="#FFFFFF"),
        ]
    )
    slots = await filaments._requirements(None, None, None, None, known=lambda _plate: answer)
    assert [(slot.slot_id, slot.preset) for slot in slots] == [(1, "Navy PLA"), (2, None)]
