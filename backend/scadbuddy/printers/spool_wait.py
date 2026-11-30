"""A native run's wait for its spools (#8683): with the plan's ``force_colour_match`` on
(the default, #6218), a run whose chosen SB spool is in no tray of the printer, or whose
planned tray no longer holds the planned material and colour, does not refuse. It
succeeds queued, and its ``PrintLanSequence`` waits (``lan_spools`` with ``wait``) until
a tray of the printer holds each chosen spool. Then it maps those trays and starts, so
``ams_mapping`` still gets tray ids only. Only a tray that feeds the nozzle the slice
prints the slot from counts (``LanSpoolsInput.sides``; any tray with the Filament Track
Switch), and the run never slices again for the other side (the owner's decision of
2026-11-29 on #8683).

``lan_spools`` reads the printer's fresh report once (the first check), then polls the
report its `PrinterWatch` keeps in Postgres, as ``lan_wait`` does, so a wait of days
holds no connection to the printer. The SB spool in each tray is read as the dialog reads
it (`filament/inventory.py` `SbSpoolReads.trays`); where each awaited spool is now comes
from `SbSpoolReads.rows`.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Sequence
from typing import Protocol
from uuid import UUID

from scadbuddy.bambuddy.models import PrinterStatus, SpoolAssignment
from scadbuddy.bambuddy.trays import awaited_spool, seen_trays, sides_of, spools_in_trays
from scadbuddy.filament.models import FilamentInventorySpool, TrayView
from scadbuddy.printers.models import PrinterRow
from scadbuddy.spools.models import SeenTray
from scadbuddy.workflows.print_models import LanSpools, LanSpoolsInput

logger = logging.getLogger(__name__)


class TrayReads(Protocol):
    """The SB spool in each tray a printer reports, and every unarchived SB spool with
    the tray it is in (`filament/inventory.py` `SbSpoolReads`)."""

    async def trays(self, printer_id: UUID, seen: Sequence[SeenTray]) -> TrayView: ...

    async def rows(
        self, bb_assignments: Sequence[SpoolAssignment]
    ) -> list[FilamentInventorySpool]: ...


#: How often a failed read of the SB spool in each tray is tried again, and the pause
#: before each try: a CRUD call that blinked (a deploy, a dropped connection) answers on
#: a later one.
TRAY_READ_RETRIES = (0.5, 2.0)


async def _held(
    reads: TrayReads | None, row: PrinterRow, status: PrinterStatus
) -> tuple[TrayView | None, bool]:
    """The SB spool in each tray ``status`` shows, tried again after `TRAY_READ_RETRIES`,
    and whether the read failed. ``None`` with no reads, or when every try failed, which
    is logged by its type: the plan is then mapped on the trays alone
    (`trays.spools_in_trays`), so a plan of trays still prints. A slot that names an SB
    spool is then not known to be loaded or not: it waits ``unread``, to be read again on
    the next poll, and no one is asked to load it. The run never fails on it."""
    if reads is None:
        return None, False
    for pause in (*TRAY_READ_RETRIES, None):
        try:
            return await reads.trays(UUID(row.id), seen_trays(status)), False
        except Exception as error:
            if pause is None:
                logger.warning(
                    "the SB spools in the trays could not be read; mapping on the trays alone",
                    extra={"printer": row.id, "error": type(error).__name__},
                )
                return None, True
            await asyncio.sleep(pause)
    return None, True


async def spools_now(
    reads: TrayReads | None,
    row: PrinterRow,
    status: PrinterStatus,
    input: LanSpoolsInput,
    *,
    describe: bool = True,
) -> LanSpools:
    """``input.plan`` mapped to the trays ``status`` shows (`trays.spools_in_trays`), or
    the plan as it is with the spools no tray holds yet. With ``describe`` each of those
    says where it is now; a failed read of that is logged by its type, and they are then
    named by the plan alone. A wait's poll does not describe them: it reads only whether
    a tray holds each."""
    held, failed = await _held(reads, row, status)
    plan, waiting = spools_in_trays(input.plan, input.spools, status, held, input.sides)
    if not waiting:
        return LanSpools(plan=plan)
    chosen = {slot.slot_id: slot.spool_id for slot in input.plan.slots}
    unread = {slot_id for slot_id in waiting if failed and chosen[slot_id] > 0}
    rows: dict[int, FilamentInventorySpool] = {}
    if reads is not None and describe and len(unread) < len(waiting):
        try:
            rows = {spool.spool.number: spool for spool in await reads.rows(())}
        except Exception as error:
            logger.warning(
                "where the awaited spools are could not be read",
                extra={"printer": row.id, "error": type(error).__name__},
            )
    awaiting = []
    for slot_id in waiting:
        option = input.spools.get(slot_id)
        spool_id = chosen[slot_id]
        number = spool_id if spool_id > 0 else (option.sb_number if option else None)
        found = rows.get(number) if number is not None else None
        side = sides_of(slot_id, input.sides, status)
        awaited = awaited_spool(slot_id, number, option, found, row.id, side)
        awaiting.append(awaited.model_copy(update={"unread": slot_id in unread}))
    return LanSpools(plan=input.plan, awaiting=awaiting)


def unread_spools(row: PrinterRow, input: LanSpoolsInput) -> LanSpools:
    """``input.plan`` as it is when no report of the printer could be read (#8842): each
    slot that names an SB spool waits ``unread``, to be read again on the next poll, as
    after a failed read of the trays' SB spools (:func:`spools_now`). No one is asked to
    load it. A plan of trays only waits for nothing."""
    awaiting = []
    for slot in input.plan.slots:
        if slot.spool_id <= 0:
            continue
        option = input.spools.get(slot.slot_id)
        side = sides_of(slot.slot_id, input.sides, None)
        awaited = awaited_spool(slot.slot_id, slot.spool_id, option, None, row.id, side)
        awaiting.append(awaited.model_copy(update={"unread": True}))
    return LanSpools(plan=input.plan, awaiting=awaiting)
