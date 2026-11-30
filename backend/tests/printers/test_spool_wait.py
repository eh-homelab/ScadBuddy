"""#8683 — `spool_wait.spools_now`: a native plan mapped to the trays that hold its
spools now, or the spools it waits for, each said with where it is."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Any, cast
from uuid import UUID, uuid4

import pytest
from temporalio.exceptions import ActivityError, RetryState, TimeoutType
from temporalio.exceptions import TimeoutError as TemporalTimeoutError
from temporalio.testing import ActivityEnvironment

from scadbuddy.bambuddy.filaments import FilamentPlan, SpoolOption
from scadbuddy.bambuddy.models import SlotChoice, SpoolAssignment
from scadbuddy.bambuddy.trays import tray_spool_id
from scadbuddy.core.problems import ApiError
from scadbuddy.filament.models import (
    FilamentInventorySpool,
    SbSpools,
    Spool,
    TrayHolder,
    TrayView,
)
from scadbuddy.printers import spool_wait
from scadbuddy.printers.models import PrinterRow
from scadbuddy.printers.print_activities import LanActivities, LanDeps
from scadbuddy.printers.spool_wait import spools_now
from scadbuddy.printers.store import PrinterStore
from scadbuddy.spools.models import SeenTray
from scadbuddy.workflows.print_activities import PrintActivities
from scadbuddy.workflows.print_models import LanSpoolsInput
from scadbuddy.workflows.printing import _lan_failed
from tests.bambuddy.test_extruders import fts_status

PRINTER = str(uuid4())


class _Reads:
    def __init__(self, view: TrayView, rows: list[FilamentInventorySpool]) -> None:
        self.view = view
        self.listed = rows
        self.rows_read = 0

    async def trays(self, printer_id: UUID, seen: Sequence[SeenTray]) -> TrayView:
        return self.view

    async def rows(self, bb_assignments: Sequence[SpoolAssignment]) -> list[FilamentInventorySpool]:
        self.rows_read += 1
        return self.listed


def _row() -> PrinterRow:
    now = datetime.now(UTC)
    return PrinterRow(
        id=PRINTER, name="H2C", serial="S", model="H2C", created_at=now, updated_at=now
    )


def _input() -> LanSpoolsInput:
    return LanSpoolsInput(
        printer=PRINTER,
        plan=FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=12)]),
        spools={1: SpoolOption(spool_id=12, material="PLA", sb_number=12)},
    )


def inventory_spool(number: int, location: str | None) -> FilamentInventorySpool:
    """An unarchived SB spool ``number`` stored at ``location``, with no type."""
    now = datetime.now(UTC)
    unset = {name: None for name, field in Spool.model_fields.items() if field.is_required()}
    spool = Spool.model_validate(
        {
            **unset,
            "id": uuid4(),
            "created_at": now,
            "updated_at": now,
            "number": number,
            "extra_colours": [],
            "weight_locked": False,
            "names": {"location": location, "material": "PLA"},
        }
    )
    return FilamentInventorySpool(spool=spool)


async def test_a_spool_no_tray_holds_is_awaited_with_its_place() -> None:
    reads = _Reads(TrayView(trays=[], shelf=[]), [inventory_spool(12, "Shelf A")])
    checked = await spools_now(reads, _row(), fts_status(), _input())
    [awaited] = checked.awaiting
    assert (awaited.slot_id, awaited.sb_number, awaited.storage_location) == (1, 12, "Shelf A")
    assert checked.plan == _input().plan


async def test_a_wait_poll_does_not_describe_the_spools() -> None:
    reads = _Reads(TrayView(trays=[], shelf=[]), [inventory_spool(12, "Shelf A")])
    checked = await spools_now(reads, _row(), fts_status(), _input(), describe=False)
    assert [awaited.slot_id for awaited in checked.awaiting] == [1] and reads.rows_read == 0


async def test_a_loaded_spool_maps_to_its_tray() -> None:
    held = inventory_spool(12, None).spool
    view = TrayView(trays=[TrayHolder(ams_id=1, tray_id=2, spool=held, found_by=None)], shelf=[])
    checked = await spools_now(_Reads(view, []), _row(), fts_status(), _input())
    assert checked.awaiting == []
    assert checked.plan.slots[0].spool_id == tray_spool_id(1, 2)


class _Broken(_Reads):
    def __init__(self, fails: int) -> None:
        super().__init__(TrayView(trays=[], shelf=[]), [])
        self.fails = fails
        self.tries = 0

    async def trays(self, printer_id: UUID, seen: Sequence[SeenTray]) -> TrayView:
        self.tries += 1
        if self.tries <= self.fails:
            raise ConnectionError("the API is away")
        return self.view


async def test_a_failed_trays_read_is_tried_again(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(spool_wait, "TRAY_READ_RETRIES", (0.0, 0.0))
    reads = _Broken(fails=2)
    checked = await spools_now(reads, _row(), fts_status(), _input(), describe=False)
    assert reads.tries == 3
    # The third try read the trays: none holds S-12, so it is awaited, and known.
    assert [(awaited.slot_id, awaited.unread) for awaited in checked.awaiting] == [(1, False)]


async def test_a_lasting_failed_read_waits_for_an_sb_spool_and_never_raises(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A plan that names an SB spool keeps waiting, to be read again on the next poll. It is
    not known to be missing (``unread``), so no one is asked to load it, and where it is
    stored is not read."""
    monkeypatch.setattr(spool_wait, "TRAY_READ_RETRIES", (0.0, 0.0))
    reads = _Broken(fails=99)
    checked = await spools_now(reads, _row(), fts_status(), _input())
    assert reads.tries == 3 and reads.rows_read == 0
    assert [(awaited.slot_id, awaited.unread) for awaited in checked.awaiting] == [(1, True)]


async def test_a_lasting_failed_read_still_maps_a_plan_of_trays(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A plan that names trays only goes on with the trays."""
    monkeypatch.setattr(spool_wait, "TRAY_READ_RETRIES", (0.0, 0.0))
    tray = tray_spool_id(0, 0)
    plan_input = LanSpoolsInput(
        printer=PRINTER,
        plan=FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=tray)]),
        spools={},
    )
    checked = await spools_now(_Broken(fails=99), _row(), fts_status(), plan_input)
    assert checked.awaiting == []
    assert checked.plan.slots[0].spool_id == tray


class _Away:
    """A LAN printer that cannot be reached."""

    async def probe(self, timeout: float = 10.0) -> object:
        raise OSError("no route to the printer")


class _NoReport(LanActivities):
    """``lan_spools`` with a printer that does not answer and no stored report."""

    async def _printer(self, printer_id: str, *, then: str = ", then print again") -> Any:
        return _row(), _Away()


async def test_no_report_at_all_waits_for_each_sb_spool_unread() -> None:
    """#8842: with no fresh report and no stored one, the first check does not hand the
    start an unmapped plan, which ``_tray_mapped`` refuses with a 422 on a run with
    ``force_colour_match`` on. Each SB slot waits ``unread``, as after a failed tray read,
    so the run queues and reads again."""
    tray = tray_spool_id(0, 0)
    plan_input = LanSpoolsInput(
        printer=PRINTER,
        plan=FilamentPlan(
            slots=[SlotChoice(slot_id=1, spool_id=12), SlotChoice(slot_id=2, spool_id=tray)]
        ),
        spools={1: SpoolOption(spool_id=12, material="PLA", sb_number=12)},
    )
    activities = _NoReport(
        LanDeps(printers=cast(PrinterStore, None), settings_store=cast(Any, None))
    )
    checked = await ActivityEnvironment().run(activities.lan_spools, plan_input)
    assert [(a.slot_id, a.sb_number, a.unread) for a in checked.awaiting] == [(1, 12, True)]
    assert checked.plan == plan_input.plan


async def test_no_report_at_all_keeps_a_tray_slot_and_waits_only_for_the_sb_slot() -> None:
    """#8932: a first check with no report, on a plan of a tray slot and an SB slot. The
    tray slot keeps its tray and waits for nothing; only the SB slot waits ``unread``.
    Unlike the test above, the tray slot comes first and its tray is not at ``(0, 0)``: the
    slot order and the tray's place do not change which slot waits."""
    tray = tray_spool_id(1, 3)
    plan_input = LanSpoolsInput(
        printer=PRINTER,
        plan=FilamentPlan(
            slots=[SlotChoice(slot_id=1, spool_id=tray), SlotChoice(slot_id=2, spool_id=12)]
        ),
        spools={2: SpoolOption(spool_id=12, material="PLA", sb_number=12)},
    )
    activities = _NoReport(
        LanDeps(printers=cast(PrinterStore, None), settings_store=cast(Any, None))
    )
    checked = await ActivityEnvironment().run(activities.lan_spools, plan_input)
    [tray_slot, sb_slot] = checked.plan.slots
    assert (tray_slot.slot_id, tray_slot.spool_id) == (1, tray)
    assert (sb_slot.slot_id, sb_slot.spool_id) == (2, 12)
    assert [(a.slot_id, a.sb_number, a.unread) for a in checked.awaiting] == [(2, 12, True)]


async def test_no_report_at_all_with_a_plan_of_trays_waits_for_nothing() -> None:
    tray = tray_spool_id(0, 0)
    plan_input = LanSpoolsInput(
        printer=PRINTER, plan=FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=tray)])
    )
    activities = _NoReport(
        LanDeps(printers=cast(PrinterStore, None), settings_store=cast(Any, None))
    )
    checked = await ActivityEnvironment().run(activities.lan_spools, plan_input)
    assert checked.awaiting == [] and checked.plan == plan_input.plan


def _timed_out(kind: TimeoutType) -> ActivityError:
    error = ActivityError(
        "activity timed out",
        scheduled_event_id=1,
        started_event_id=2,
        identity="w",
        activity_type="lan_spools",
        activity_id="1",
        retry_state=RetryState.TIMEOUT,
    )
    error.__cause__ = TemporalTimeoutError("timed out", type=kind, last_heartbeat_details=[])
    return error


def test_only_the_spool_waits_bound_says_no_tray_held_them() -> None:
    """The wait's ``schedule_to_close`` is the run's days-long bound; the one read before
    it timing out on its ``start_to_close`` is not, and keeps its own words."""
    bound = _lan_failed(_timed_out(TimeoutType.SCHEDULE_TO_CLOSE), "spools", 1, 1)
    assert bound.message.startswith("No tray of the printer held the spools")
    read = _lan_failed(_timed_out(TimeoutType.START_TO_CLOSE), "spools", 1, 1)
    assert "No tray of the printer held" not in read.message


class _Plans(PrintActivities):
    """Only `_sb_spools_again` runs: the reads it makes are counted, the first ``fails``
    answering ``None`` (a failed read)."""

    def __init__(self, fails: int) -> None:
        self.fails = fails
        self.reads = 0

    async def _sb_spools(self, prepared: object, plan: object = None) -> SbSpools | None:
        self.reads += 1
        return None if self.reads <= self.fails else SbSpools()


async def test_colour_match_off_reads_the_trays_again_then_maps(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(spool_wait, "TRAY_READ_RETRIES", (0.0, 0.0))
    plans = _Plans(fails=1)
    got = await plans._sb_spools_again(cast(Any, None), _input().plan, None, "H2C")
    assert got == SbSpools() and plans.reads == 2


async def test_colour_match_off_with_trays_that_cannot_be_read_is_no_not_loaded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A read that keeps failing is a 503 that says so, never "S-12 is not loaded"."""
    monkeypatch.setattr(spool_wait, "TRAY_READ_RETRIES", (0.0, 0.0))
    with pytest.raises(ApiError) as refused:
        await _Plans(fails=99)._sb_spools_again(cast(Any, None), _input().plan, None, "H2C")
    assert refused.value.status == 503
    assert "could not read" in str(refused.value.detail)
    assert "not loaded" not in str(refused.value.detail)


async def test_a_plan_of_trays_reads_nothing_again() -> None:
    plans = _Plans(fails=99)
    trays = FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=tray_spool_id(0, 0))])
    assert await plans._sb_spools_again(cast(Any, None), trays, None, "H2C") is None
    assert plans.reads == 0
