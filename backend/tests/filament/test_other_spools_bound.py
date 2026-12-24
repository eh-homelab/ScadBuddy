"""#8842 — a native plan carries at most `OTHER_SPOOLS_MAX` of the SB spools no tray holds,
and every spool the plan names besides, so a large inventory does not grow its reads
toward Temporal's payload limit."""

from __future__ import annotations

import logging
from collections.abc import Sequence
from datetime import UTC, datetime
from uuid import UUID, uuid4

import pytest

from scadbuddy.bambuddy.filaments import FilamentPlan
from scadbuddy.bambuddy.models import SlotChoice, SpoolAssignment
from scadbuddy.bambuddy.resolver import PRINTER_MODEL
from scadbuddy.filament.inventory import read_sb_spools
from scadbuddy.filament.models import (
    OTHER_SPOOLS_MAX,
    EffectivePreset,
    FilamentInventorySpool,
    TrayPlace,
    TrayView,
    other_spools,
)
from scadbuddy.printers.models import PrinterRow
from scadbuddy.spools.models import SeenTray
from tests.bambuddy.test_extruders import fts_status
from tests.printers.test_spool_wait import inventory_spool

PRINTER = str(uuid4())
#: The inventory: far more spools than a plan carries.
SPOOLS = 2000
#: What the plan's reads may weigh as JSON with that inventory: half of the 512 KB from
#: which Temporal warns of a large payload (it refuses one of 2 MB:
#: https://docs.temporal.io/self-hosted-guide/defaults).
PAYLOAD_MAX = 256 * 1024


def _presets(number: int) -> list[EffectivePreset]:
    return [
        EffectivePreset(
            printer_model=model,
            nozzle_diameter=nozzle,
            slicer_filament=f"GFL{number:05d}",
            slicer_filament_name=f"Spool {number} PLA @BBL {model} {nozzle} nozzle",
            overridden=False,
        )
        for model in (PRINTER_MODEL, "X1C")
        for nozzle in ("0.2", "0.4", "0.6", "0.8")
    ]


def _rows() -> list[FilamentInventorySpool]:
    rows = []
    for number in range(1, SPOOLS + 1):
        row = inventory_spool(number, f"Shelf {number % 40}")
        spool = row.spool.model_copy(update={"grams_left": float(SPOOLS - number)})
        loaded = None
        if number == SPOOLS - 1:
            # The least filament left, but in another printer: the dialog lists it first.
            loaded = TrayPlace(
                printer_id=str(uuid4()),
                bambuddy_printer_id=None,
                printer_name="X1C",
                ams_id=0,
                tray_id=1,
            )
        update = {"spool": spool, "loaded": loaded, "presets": _presets(number)}
        rows.append(row.model_copy(update=update))
    return rows


class _Reads:
    def __init__(
        self, rows: list[FilamentInventorySpool], links: dict[int, int] | None = None
    ) -> None:
        self.listed = rows
        self.links = links or {}

    async def trays(self, printer_id: UUID, seen: Sequence[SeenTray]) -> TrayView:
        return TrayView(trays=[], shelf=[])

    async def presets(self, numbers: Sequence[int]) -> dict[int, list[EffectivePreset]]:
        return {}

    async def rows(self, bb_assignments: Sequence[SpoolAssignment]) -> list[FilamentInventorySpool]:
        return self.listed

    async def bb_to_sb(self, ids: Sequence[int]) -> dict[int, int]:
        return {bb: self.links[bb] for bb in ids if bb in self.links}


def _row() -> PrinterRow:
    now = datetime.now(UTC)
    return PrinterRow(
        id=PRINTER, name="H2C", serial="S", model="H2C", created_at=now, updated_at=now
    )


async def test_a_large_inventory_is_bounded_and_keeps_the_spools_the_plan_names() -> None:
    rows = _rows()
    # The plan names the spool with the least filament left on the shelf: past the bound.
    plan = FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=SPOOLS)], ids="sb")
    sb = await read_sb_spools(_Reads(rows), _row(), fts_status(), plan)
    assert sb is not None
    numbers = [other.spool.number for other in sb.others]
    assert len(numbers) == OTHER_SPOOLS_MAX + 1
    assert SPOOLS in numbers and SPOOLS in sb.spool_presets
    # The spool in another printer is kept, then the most filament left.
    assert SPOOLS - 1 in numbers
    assert set(numbers) == {*range(1, OTHER_SPOOLS_MAX), SPOOLS - 1, SPOOLS}
    assert set(sb.spool_presets) == set(numbers)
    assert len(sb.model_dump_json()) <= PAYLOAD_MAX
    # Unbounded, the same inventory is far past it.
    every = other_spools(rows, PRINTER)
    assert len(every) == SPOOLS
    assert len(sb.model_copy(update={"others": every}).model_dump_json()) > PAYLOAD_MAX


async def test_a_plan_carries_the_presets_of_its_printers_model_only() -> None:
    models = ("H2C", "H3C", "X1C")
    rows = [
        row.model_copy(
            update={
                "presets": [
                    _presets(row.spool.number)[0].model_copy(update={"printer_model": model})
                    for model in models
                ]
            }
        )
        for row in _rows()[:3]
    ]
    for model in ("H2C", "H3C"):
        printer = _row().model_copy(update={"model": model})
        sb = await read_sb_spools(_Reads(rows), printer, fts_status())
        assert sb is not None
        found = [preset.printer_model for kept in sb.spool_presets.values() for preset in kept]
        assert found == [model] * 3


def test_an_inventory_within_the_bound_is_kept_whole_in_its_order() -> None:
    rows = _rows()[:10]
    assert [o.spool.number for o in other_spools(rows, PRINTER, limit=OTHER_SPOOLS_MAX)] == list(
        range(1, 11)
    )


async def test_a_bb_plan_keeps_the_sb_spools_its_ids_link_to() -> None:
    """#8933: a ``"bb"`` plan names Bambuddy spool ids. The bound keeps the SB spool each
    links to, never the SB spool whose number equals the Bambuddy id."""
    rows = _rows()
    # Bambuddy spool 1500 links to SB spool SPOOLS, past the bound.
    plan = FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=1500)])
    sb = await read_sb_spools(_Reads(rows, {1500: SPOOLS}), _row(), fts_status(), plan)
    assert sb is not None
    numbers = {other.spool.number for other in sb.others}
    assert SPOOLS in numbers and 1500 not in numbers
    assert len(numbers) == OTHER_SPOOLS_MAX + 1


async def test_a_bb_plan_with_no_link_keeps_nothing_past_the_bound() -> None:
    rows = _rows()
    plan = FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=1500)])
    sb = await read_sb_spools(_Reads(rows), _row(), fts_status(), plan)
    assert sb is not None
    numbers = {other.spool.number for other in sb.others}
    assert 1500 not in numbers and len(numbers) == OTHER_SPOOLS_MAX


class _BrokenLinks(_Reads):
    async def bb_to_sb(self, ids: Sequence[int]) -> dict[int, int]:
        raise OSError("the links could not be read")


async def test_a_bb_plan_whose_links_cannot_be_read_is_still_bounded(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """#8959: a failed mapping keeps none of the plan's ids, and the plan is still read,
    bounded; the failure is logged by its type."""
    rows = _rows()
    plan = FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=1500)])
    with caplog.at_level(logging.WARNING):
        sb = await read_sb_spools(_BrokenLinks(rows), _row(), fts_status(), plan)
    assert sb is not None
    numbers = {other.spool.number for other in sb.others}
    assert 1500 not in numbers and SPOOLS not in numbers
    assert len(numbers) == OTHER_SPOOLS_MAX
    [record] = [
        r for r in caplog.records if "could not map its Bambuddy spool ids" in r.getMessage()
    ]
    assert record.__dict__["error"] == "OSError"
