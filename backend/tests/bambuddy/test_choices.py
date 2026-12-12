import asyncio
import dataclasses
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import cast

import psycopg
import pytest

from scadbuddy.bambuddy.catalogue import Catalogue, PresetChoice
from scadbuddy.bambuddy.choices import (
    ChoicesView,
    DroppedOwnProcess,
    OwnProcessOption,
    _view,
    filament_presets_by_size,
    installed_nozzles,
    last_bed_type,
    nozzle_warning,
    offering_lan_printers,
    plate_warning,
)
from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.filaments import FilamentOptions, FilamentPlan
from scadbuddy.bambuddy.hardware import plate_unlisted_warning
from scadbuddy.bambuddy.models import Archive, NozzleChoice, PresetRef, PrinterStatus
from scadbuddy.bambuddy.print_run import PreparedPlates, PrintRunRequest, _hardware_warnings
from scadbuddy.bambuddy.print_source import PrintSource
from scadbuddy.bambuddy.resolver import PrintChoices
from scadbuddy.core.problems import ApiError
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.printers.component import Printers
from tests.bambuddy.conftest import recording


def test_the_rack_is_counted_by_size_and_flow() -> None:
    status = PrinterStatus.model_validate(recording("printer-status-rack.json"))
    found = {(n.size, n.flow): n.count for n in installed_nozzles(status)}
    assert found[("0.2", "standard")] >= 1
    assert found[("0.4", "high_flow")] >= 1


def test_an_unreadable_status_installs_nothing() -> None:
    """Review focus 4."""
    assert installed_nozzles(None) == []


def test_the_newest_print_that_ran_names_the_plate_and_uploads_do_not_count() -> None:
    def at(hour: int) -> datetime:
        return datetime(2026, 9, 27, hour, tzinfo=UTC)

    rows = [
        Archive(id=1, printer_id=1, status="completed", bed_type="Cool Plate", started_at=at(1)),
        Archive(
            id=2, printer_id=1, status="cancelled", bed_type="Textured PEI Plate", started_at=at(5)
        ),
        Archive(
            id=3, printer_id=None, status="archived", bed_type="Engineering Plate", created_at=at(9)
        ),
    ]
    assert last_bed_type(rows, printer_id=1) == "Textured PEI Plate"


def test_another_printers_newer_print_does_not_name_this_printers_plate() -> None:
    """Final review 8: the archive read is filtered by printer, but the plate must not
    depend on that — a row from another printer is ignored explicitly."""
    rows = [
        Archive(
            id=1,
            printer_id=1,
            status="completed",
            bed_type="Cool Plate",
            started_at=datetime(2026, 9, 27, 1, tzinfo=UTC),
        ),
        Archive(
            id=2,
            printer_id=2,
            status="completed",
            bed_type="Engineering Plate",
            started_at=datetime(2026, 9, 27, 9, tzinfo=UTC),
        ),
    ]
    assert last_bed_type(rows, printer_id=1) == "Cool Plate"
    assert last_bed_type(rows, printer_id=3) is None


def test_no_archives_names_no_plate() -> None:
    """Review focus 5."""
    assert last_bed_type([], printer_id=1) is None


def test_a_different_plate_is_a_swap_reminder_and_the_same_one_is_not() -> None:
    warning = plate_warning("Cool Plate", "Textured PEI Plate", "3DP-31B-598")
    assert warning is not None and warning.kind == "plate-differs"
    assert "Swap to Cool Plate" in warning.message
    assert plate_warning("Textured PEI Plate", "Textured PEI Plate", "x") is None
    assert plate_warning("Cool Plate", None, "x") is None


def test_a_plate_the_printers_model_does_not_take_warns() -> None:
    """#2366: the H2C takes no Cool, High Temp or Smooth PEI plate."""
    # Named as the plate menu names it, like the plates listed beside it (#2857).
    for chosen, label in (
        ("Cool Plate", "Cool Plate"),
        ("High Temp Plate", "Smooth PEI Plate / High Temp Plate"),
        ("Smooth PEI Plate", "Smooth PEI Plate / High Temp Plate"),
    ):
        warning = plate_unlisted_warning(chosen, "H2C", "3DP-31B-598")
        assert warning is not None and warning.kind == "plate-not-listed", chosen
        assert warning.message.startswith(f"The 3DP-31B-598 does not list {label} among")
    # Either spelling of the SuperTack is the plate it takes.
    for chosen in ("Supertack Plate", "Cool Plate (SuperTack)", "Textured PEI Plate"):
        assert plate_unlisted_warning(chosen, "H2C", "x") is None, chosen
    # A model the profiles do not know is offered every plate, so nothing is claimed.
    assert plate_unlisted_warning("Cool Plate", "Elegoo Neptune", "x") is None


def test_a_run_accepted_before_the_model_was_carried_says_nothing_of_its_plate() -> None:
    """#3024 review: a PreparedPlates from an older workflow history has no
    printer_model, and plan_run's plate check then claims nothing."""
    old = PreparedPlates.model_validate({"plate_ids": [1], "printer_id": 1})
    assert old.printer_model is None
    assert plate_unlisted_warning("Cool Plate", old.printer_model, "x") is None


class _NoArchives:
    async def archives(self, *, printer_id: int) -> list[Archive]:
        return []


async def test_plan_runs_plate_check_takes_the_runs_printer_model() -> None:
    """#3783 review: ``_hardware_warnings``, the path plan_run takes, forwards the run's
    printer model: none claims nothing of the plate, and the H2C's warns. (That an older
    run carries none is the test above's.)"""
    choices = PrintChoices(nozzles=[NozzleChoice(size="0.4")], bed_type="Cool Plate")

    async def kinds(model: str | None) -> list[str]:
        found = await _hardware_warnings(
            cast(BambuddyClient, _NoArchives()),
            1,
            choices,
            None,
            printer_name="x",
            printer_model=model,
            plate_type=choices.bed_type,
        )
        return [warning.kind for warning in found]

    assert await kinds(None) == []
    assert await kinds("H2C") == ["plate-not-listed"]


def test_a_bed_type_override_is_the_plate_the_check_names() -> None:
    # #6291 review: a `curr_bed_type` override wins at the slice, so the check's plate
    # warnings name it, not the chosen bed type.
    choices = PrintChoices(nozzles=[NozzleChoice(size="0.4")], bed_type="Cool Plate")
    plan = FilamentPlan(slots=[])
    plain = PrintRunRequest(filament_plan=plan, choices=choices)
    asked = plain.model_copy(update={"process_overrides": {"curr_bed_type": "Textured PEI Plate"}})

    template = {"curr_bed_type": "Engineering Plate"}

    assert plain.plate_type({}) == "Cool Plate"
    # A template's `curr_bed_type` reaches the plan's overrides and wins at the slice.
    assert plain.plate_type(template) == "Engineering Plate"
    # The request's own override wins over the template's, as `plan_run` merges them.
    assert asked.plate_type(template) == "Textured PEI Plate"


def test_a_size_not_in_the_rack_warns() -> None:
    status = PrinterStatus.model_validate(recording("printer-status-rack.json"))
    installed = installed_nozzles(status)
    assert nozzle_warning("0.8", installed) is not None
    assert nozzle_warning("0.4", installed) is None
    assert nozzle_warning("0.8", []) is None  # nothing known, nothing claimed


def test_a_row_with_no_timestamp_is_the_oldest_and_never_crashes_the_ordering() -> None:
    """PR #335 review 3: ``datetime.min`` is naive and Bambuddy's rows are aware, so a
    timestampless row next to a stamped one raised ``TypeError`` from ``max``."""
    rows = [
        Archive(id=1, printer_id=1, status="completed", bed_type="Cool Plate"),
        Archive(
            id=2,
            printer_id=1,
            status="completed",
            bed_type="Engineering Plate",
            started_at=datetime(2026, 9, 27, 4, tzinfo=UTC),
        ),
    ]
    assert last_bed_type(rows, printer_id=1) == "Engineering Plate"
    assert last_bed_type(list(reversed(rows)), printer_id=1) == "Engineering Plate"


def test_naive_and_aware_timestamps_compare_with_the_naive_one_read_as_utc() -> None:
    """The recorded archives are naive; a row that carries an offset is still ordered."""
    rows = [
        Archive(
            id=1,
            printer_id=1,
            status="completed",
            bed_type="Engineering Plate",
            started_at=datetime(2026, 9, 27, 4, tzinfo=UTC),
        ),
        Archive(
            id=2,
            printer_id=1,
            status="completed",
            bed_type="Supertack Plate",
            started_at=datetime(2026, 9, 27, 9),
        ),
        Archive(id=3, printer_id=1, status="failed", bed_type="Cool Plate"),
    ]
    assert last_bed_type(rows, printer_id=1) == "Supertack Plate"


def test_only_timestampless_rows_still_name_a_plate() -> None:
    rows = [Archive(id=1, printer_id=1, status="completed", bed_type="Cool Plate")]
    assert last_bed_type(rows, printer_id=1) == "Cool Plate"


def test_an_unreadable_registry_leaves_bambuddys_problem_as_it_was() -> None:
    """#4601 review: the LAN printers' offer is advisory; a registry read that fails while
    Bambuddy's read is failing re-raises Bambuddy's problem, not the registry's."""

    class Unreadable:
        def list(self) -> list[object]:
            raise psycopg.OperationalError("the registry is down")

    settings = StoredSettings(slicer_backend="native", library_backend="native", store_backend="s3")
    printers = cast(Printers, SimpleNamespace(store=Unreadable(), reports=None))
    problem = ApiError(502, "Bambuddy answered 599")

    async def read() -> None:
        async with offering_lan_printers(settings, printers):
            raise problem

    with pytest.raises(ApiError) as raised:
        asyncio.run(read())
    assert raised.value is problem
    assert "lan_printers" not in problem.extensions


def _catalogue_with_own_process() -> Catalogue:
    def process(source: str, id_: str, name: str) -> PresetChoice:
        return PresetChoice(
            ref=PresetRef(source=source, id=id_),  # type: ignore[arg-type]
            name=name,
            compatible_printers=["Bambu Lab H2C 0.4 nozzle"],
        )

    return Catalogue(
        printer=[],
        process=[
            process("standard", "GP1", "0.20mm Standard @BBL H2C"),
            process("local", "sb-7", "Mine"),
        ],
        filament=[],
    )


def _view_of(catalogue: Catalogue, *, own_applied: bool) -> ChoicesView:
    return _view(
        StoredSettings(),
        catalogue,
        cast("PrintSource", SimpleNamespace(is_sliced=False, sliced_profile=None)),
        FilamentOptions(library_file_id=None),
        printers=[],
        printer_id=None,
        status=None,
        last=None,
        model=None,
        remembered=None,
        own_applied=own_applied,
    )


def test_the_native_view_lists_scadbuddy_processes_apart() -> None:
    view = _view_of(_catalogue_with_own_process(), own_applied=True)
    assert view.own_process_presets["0.4"] == [OwnProcessOption(ref="sb-7", name="Mine")]
    assert view.processes["0.4"] == ["0.20mm Standard @BBL H2C"]
    assert view.own_process_presets_applied is True


def test_the_native_view_says_why_a_process_preset_is_dropped() -> None:
    """#10020: each of ScadBuddy's process presets the catalogue drops, with why."""
    catalogue = dataclasses.replace(
        _catalogue_with_own_process(), own_dropped={"sb-8": "preset Orphan inherits X"}
    )
    assert _view_of(catalogue, own_applied=True).own_process_presets_dropped == [
        DroppedOwnProcess(ref="sb-8", reason="preset Orphan inherits X")
    ]
    assert _view_of(catalogue, own_applied=False).own_process_presets_dropped == []


def test_bambuddys_view_says_scadbuddy_processes_are_not_applied() -> None:
    view = _view_of(_catalogue_with_own_process(), own_applied=False)
    assert view.own_process_presets == {}
    assert view.processes["0.4"] == ["0.20mm Standard @BBL H2C"]
    assert view.own_process_presets_applied is False


def test_two_own_presets_of_one_name_are_both_offered_by_their_refs() -> None:
    """#10093: two ScadBuddy presets share a name (prod's sb-2, adopted from Bambuddy, and
    sb-147, a 3DFP fetch). The list keys them by ``sb-`` ref, so both are offered, while
    one name in several of Bambu's tiers is still offered once."""
    printer = "Bambu Lab H2C 0.4 nozzle"
    shared = "Inland PLA+/Pro Blue (3DFP tSyCloTJg) @H2C"
    bambu = "Bambu PLA Basic @BBL H2C"

    def row(ref: PresetRef, name: str, material: str) -> PresetChoice:
        return PresetChoice(
            ref=ref,
            name=name,
            filament_type=material,
            compatible_printers=[printer],
        )

    catalogue = Catalogue(
        printer=[],
        process=[],
        filament=[
            row(PresetRef(source="standard", id=bambu), bambu, "PLA"),
            row(PresetRef(source="cloud", id="GFSA00"), bambu, "PLA"),
            row(PresetRef(source="local", id="sb-2"), shared, "PLA+"),
            row(PresetRef(source="local", id="sb-147"), shared, "PLA"),
        ],
        native_setting_ids={},
    )
    offered = [
        (row.ref.source, row.ref.id, row.name) for row in filament_presets_by_size(catalogue)["0.4"]
    ]
    assert offered == [
        ("cloud", "GFSA00", bambu),
        ("local", "sb-147", shared),
        ("local", "sb-2", shared),
    ]
