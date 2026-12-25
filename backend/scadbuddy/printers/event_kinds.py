"""The event kinds that a printer's upkeep, costs and setup publish (#11617;
`migrations/*_print_events.sql`)."""

from __future__ import annotations

from datetime import datetime
from typing import Literal
from uuid import UUID

from scadbuddy.core.event_kinds import Area, EventKindSpec, RowFacts, row_event

_AREA: Area = "Printers"
_PRINTER = {"printer": "printer_id"}


class PrinterMaintenanceFacts(RowFacts):
    printer_maintenance_id: UUID
    printer_id: UUID
    task: str
    #: When the work was done. An imported entry can be old.
    performed_at: datetime
    origin: Literal["bambuddy", "scadbuddy"]


class PartReplacementFacts(RowFacts):
    part_replacement_id: UUID
    printer_id: UUID
    part: str
    replaced_at: datetime


class PrinterFacts(RowFacts):
    printer_id: UUID


EVENT_KINDS: list[EventKindSpec] = [
    row_event(
        "printer_maintenance.changed",
        "When maintenance is recorded",
        PrinterMaintenanceFacts,
        area=_AREA,
        about="A maintenance task was recorded for a printer, by a person or from Bambuddy's log,"
        " renamed or deleted. An imported entry can be old: `performed_at` says when it was done.",
        subjects=_PRINTER,
        matchable={"origin": frozenset({"bambuddy", "scadbuddy"})},
    ),
    row_event(
        "part_replacement.changed",
        "When a printer's part is replaced",
        PartReplacementFacts,
        area=_AREA,
        about="A wear part of a printer, such as a nozzle or a belt, was replaced, or the record"
        " of it was renamed or deleted.",
        subjects=_PRINTER,
    ),
    row_event(
        "printer.costs",
        "When a printer's costs change",
        PrinterFacts,
        area=_AREA,
        about="A printer's machine rate, its maintenance tasks or its wear parts changed.",
        subjects=_PRINTER,
        actions=("updated",),
    ),
    row_event(
        "printer.setup",
        "When a printer's setup changes",
        PrinterFacts,
        area=_AREA,
        about="The preset kept for a filament slot, or a note on a K profile, changed.",
        subjects=_PRINTER,
        actions=("updated",),
    ),
]
