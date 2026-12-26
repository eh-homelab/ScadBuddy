"""The H3C's direct rack (`rack/direct.py`, #10333): the AMS-3H's slot decides the hotend."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from scadbuddy.bambuddy.filaments import FilamentPlan
from scadbuddy.bambuddy.filaments3mf import (
    SLOT_NOZZLES_VERSION,
    LocalFilaments,
    SlicedNozzle,
    SlicedPlate,
    SlicedProfile,
)
from scadbuddy.bambuddy.models import PrinterStatus
from scadbuddy.bambuddy.print_run import PreparedRun, sliced_hotend_refusal
from scadbuddy.bambuddy.print_source import LibrarySource
from scadbuddy.bambuddy.trays import EXTERNAL, tray_spool_id
from scadbuddy.printers.status import status_from_report
from scadbuddy.rack.direct import (
    SlicedFor,
    direct_unit,
    file_refusals,
    fitting_hotends,
    flow_name,
    hotend_refusals,
    slot_hotend,
)
from tests.printers.test_status import _lan, row
from tests.support.h3c import h3c_state

PROD = (
    Path(__file__).resolve().parents[3]
    / "tools/go/core/internal/rackusage/testdata/h3c-nozzle.json"
)


def _status(nozzle: dict[str, Any] | None = None, **types: str) -> PrinterStatus:
    state: dict[str, Any] = {}
    h3c_state(state, **types)
    if nozzle is not None:
        state["device"]["nozzle"] = nozzle
    report = _lan(state)
    return status_from_report(row(), report, now=report.received_at)


def _want(slot_id: int, slot: int, size: str = "0.4", flow: str = "Standard") -> SlicedFor:
    return SlicedFor(slot_id, tray_spool_id(32, slot), size, flow)


@pytest.mark.skipif(not PROD.is_file(), reason="tools/go is not in this tree")
def test_prods_report_puts_each_slots_filament_in_the_hotend_of_its_number() -> None:
    """The measurement the mapping rests on: a hotend that holds filament says which slot it
    came from (``snow``, ``ams_id << 8 | slot``), and it is the slot of its own place, the
    carriage's hotend (id 0) too."""
    nozzle = json.loads(PROD.read_text(encoding="utf-8"))
    status = _status(nozzle)
    fed = {}
    for entry in nozzle["info"]:
        if entry["snow"] >> 8 == 32:
            hotend = slot_hotend(status, entry["snow"] & 0xFF)
            assert hotend is not None
            fed[entry["snow"] & 0xFF] = hotend.serial_number == entry["sn"]
    assert fed == {slot: True for slot in (0, 1, 3, 4, 5, 8)}


FLOWS = {
    1: SlicedNozzle(diameter="0.40", volume_type="Standard"),
    2: SlicedNozzle(diameter="0.40", volume_type="High Flow"),
}


def _trays(*slots: int) -> dict[int, int]:
    return {number: tray_spool_id(32, slot) for number, slot in enumerate(slots, start=1)}


def test_a_sliced_file_is_judged_by_the_nozzle_each_filament_names() -> None:
    """The rule the print check and the start share (#11791)."""
    status = _status(p5="HH01 0.4")
    assert file_refusals(status, "Garage", _trays(0, 4), FLOWS) == []
    assert file_refusals(status, "Garage", _trays(0, 1), FLOWS) == [
        "AMS-3H slot 2 feeds a 0.4 mm Standard hotend, and filament 2 is sliced for"
        " 0.4 mm High Flow."
    ]
    assert file_refusals(status, "Garage", _trays(0), FLOWS) == [
        "Filament 2 has no AMS slot chosen."
    ]
    [unsaid] = file_refusals(status, "Garage", _trays(0, 4), None)
    assert "does not say which of Garage's nozzles" in unsaid
    [unknown] = file_refusals(status.model_copy(update={"ams": []}), "Garage", _trays(0), FLOWS)
    assert "Garage reports no AMS-3H" in unknown


@pytest.mark.parametrize(
    ("model", "version", "judged"),
    [
        ("H3C", SLOT_NOZZLES_VERSION, True),
        # Read by an older API, which names no nozzle: the start judges the file.
        ("H3C", SLOT_NOZZLES_VERSION - 1, False),
        ("H2C", SLOT_NOZZLES_VERSION, False),
    ],
)
def test_the_check_judges_a_sliced_file_it_can_read_the_nozzles_of(
    model: str, version: int, judged: bool
) -> None:
    """#11791: each plate the run prints, by the nozzles its own table names."""
    status = _status(p5="HH01 0.4")
    if model != "H3C":
        status = status.model_copy(update={"ams": []})
    source = LibrarySource(
        file_id=1_000_000_042,
        colours=["#FF6AC1", "#1F6FEB"],
        plates=[1],
        file_type="gcode.3mf",
        local=LocalFilaments(
            version=version,
            profile=SlicedProfile(plates=[SlicedPlate(index=1, slot_nozzles=FLOWS)]),
        ),
    )
    prepared = PreparedRun(
        plate_ids=[1],
        printer_id=1,
        catalogue=None,
        printer_status=status,
        printer_name="Garage",
        printer_model=model,
    )
    wrong = FilamentPlan.model_validate(
        {"slots": [{"slot_id": slot, "spool_id": tray} for slot, tray in _trays(0, 1).items()]}
    )

    said = sliced_hotend_refusal(source, prepared, wrong)

    assert (said is not None and "AMS-3H slot 2 feeds" in said) is judged


def test_the_ams_3h_is_the_direct_unit_and_an_ams_is_not() -> None:
    status = _status()
    unit = direct_unit(status)
    assert unit is not None and unit.id == 32
    assert direct_unit(None) is None
    plain = status.model_copy(update={"ams": [unit.model_copy(update={"id": 0, "ams_type": 1})]})
    assert direct_unit(plain) is None
    assert hotend_refusals(plain, [_want(1, 0)]) == []
    assert fitting_hotends(plain, "0.4", "Standard") == 0


def test_the_flow_is_the_codes_second_letter() -> None:
    status = _status(p1="HH01 0.4", p2="HU01 0.4", p3="N/A 0.4")
    flows = {hotend.addr_id: flow_name(hotend) for hotend in status.nozzle_rack}
    assert flows == {
        0: "High Flow",
        1: "TPU High Flow",
        2: None,
        **{place: "Standard" for place in (3, 4, 5, 6, 8)},
        7: "TPU285",
    }
    assert fitting_hotends(status, "0.4", "Standard") == 5
    assert fitting_hotends(status, "0.4", "High Flow") == 1
    assert fitting_hotends(status, "0.2", "Standard") == 0


def test_a_slot_that_feeds_the_nozzle_sliced_for_is_no_refusal() -> None:
    status = _status(p2="HS01 0.2", p5="HH01 0.4")
    fits = [_want(1, 0), _want(2, 1, "0.20"), _want(3, 4, flow="High Flow"), _want(4, 3)]
    assert hotend_refusals(status, fits) == []


@pytest.mark.parametrize(
    ("wanted", "said"),
    [
        (
            _want(1, 1),
            "AMS-3H slot 2 feeds a 0.2 mm Standard hotend, and filament 1 is sliced"
            " for 0.4 mm Standard.",
        ),
        (
            _want(2, 4),
            "AMS-3H slot 5 feeds a 0.4 mm High Flow hotend, and filament 2 is sliced"
            " for 0.4 mm Standard.",
        ),
        (
            _want(1, 7),
            "AMS-3H slot 8 feeds a 0.4 mm TPU285 hotend, and filament 1 is sliced"
            " for 0.4 mm Standard.",
        ),
        (
            _want(1, 0, flow="High Flow"),
            "AMS-3H slot 1 feeds a 0.4 mm Standard hotend, and"
            " filament 1 is sliced for 0.4 mm High Flow.",
        ),
        (
            SlicedFor(3, tray_spool_id(EXTERNAL, 0), "0.4", "Standard"),
            "Filament 3 is not in the AMS-3H, the only unit ScadBuddy can start a print on this"
            " printer from.",
        ),
    ],
    ids=["size", "flow", "the TPU hotend", "High Flow asked", "an external spool"],
)
def test_a_slot_that_feeds_another_nozzle_is_refused(wanted: SlicedFor, said: str) -> None:
    status = _status(p2="HS01 0.2", p5="HH01 0.4")
    assert hotend_refusals(status, [wanted]) == [said]


def test_a_place_no_hotend_or_two_claim_is_refused() -> None:
    status = _status()
    rack = status.nozzle_rack
    gone = status.model_copy(update={"nozzle_rack": [h for h in rack if h.addr_id != 0]})
    twice = status.model_copy(update={"nozzle_rack": [*rack, rack[0].model_copy(update={"id": 1})]})
    for each in (gone, twice):
        assert hotend_refusals(each, [_want(1, 0)]) == [
            "The printer reports no hotend for AMS-3H slot 1."
        ]


def test_a_carriage_hotend_with_no_place_is_not_guessed() -> None:
    nozzle = {
        "info": [{"id": 0, "type": "HS01", "diameter": 0.4}]
        + [{"id": 16 + n, "type": "HS01", "diameter": 0.4} for n in range(9) if n != 3]
    }
    status = _status(nozzle)
    assert slot_hotend(status, 3) is None
    # A hotend on the rack is at its id's place when the report gives no ``addr_id``.
    found = slot_hotend(status, 4)
    assert found is not None and found.id == 20


def test_an_sb_spool_no_tray_is_named_for_yet_is_left_to_the_start() -> None:
    assert hotend_refusals(_status(), [SlicedFor(1, 12, "0.2", "Standard")]) == []
