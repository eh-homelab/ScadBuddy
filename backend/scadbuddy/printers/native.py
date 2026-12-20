"""The LAN-link gate, the stored-report status and the command dependency of the printer
routes that talk to a printer over its LAN link (#7276, plan 2026-11-25 Task 6, R-7276-4,
P14, P27, P30). Nothing here reaches Bambuddy."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Protocol

from fastapi import Response, status
from pydantic import BaseModel
from temporalio.client import Client
from temporalio.service import RPCError

from scadbuddy.bambuddy.models import KProfile, PrinterStatus
from scadbuddy.core.problems import ApiError
from scadbuddy.printers.ams_slots import slot_view
from scadbuddy.printers.kprofiles import kprofile_table_view, kprofile_write_view, table_rows
from scadbuddy.printers.lan_command_models import (
    LanCommandInput,
    LanCommandOutcome,
    LanCommandPending,
    LanCommandRun,
    run_timeout,
)
from scadbuddy.printers.lan_commands import extrusion_cali_get
from scadbuddy.printers.models import PrinterRow
from scadbuddy.printers.reports import PrinterReportStore, report_status
from scadbuddy.printers.store import PrinterStore, printer_uuid
from scadbuddy.workflows.lan_command import (
    NOT_LAN_LINKED,
    LanCommandAnswer,
    LanCommandKind,
    await_lan_commands,
    execute_lan_commands,
    lan_command_exists,
    lan_command_keyed,
    start_lan_commands,
)
from scadbuddy.workflows.print_models import LAN_REPLY_WAIT_READ


def is_lan_linked(row: PrinterRow) -> bool:
    """A physical printer with its host, pinned certificate and access code (P14: the
    printer view's ``lan_linked`` is this)."""
    return row.lan_linked


async def lan_row(printers: PrinterStore | None, printer_id: str, *, feature: str) -> PrinterRow:
    """``printer_id``'s row when ScadBuddy can reach it over the LAN: 404 for none, 409
    ``not_lan_linked`` for a row that is not LAN-linked."""
    row = None
    if printers is not None and printer_uuid(printer_id) is not None:
        row = await asyncio.to_thread(printers.get, printer_id)
    if row is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no printer {printer_id}")
    if not is_lan_linked(row):
        raise ApiError(
            status.HTTP_409_CONFLICT,
            f"{row.name} is not linked over the LAN, so ScadBuddy cannot reach its {feature}."
            " Link it in Settings > Printers.",
            code=NOT_LAN_LINKED,
        )
    return row


async def live_status(
    reports: PrinterReportStore, row: PrinterRow, *, now: datetime
) -> PrinterStatus:
    """``row``'s status from its stored report; with none, offline with no trays."""
    report = await asyncio.to_thread(reports.get, row.id)
    if report is None:
        return PrinterStatus(id=row.bambuddy_printer_id or 0, name=row.name, connected=False)
    return report_status(row, report, now=now)


#: What a K table read names in its refusals, as the K-profile routes do.
K_FEATURE = "K-profiles"

CommandView = Callable[[LanCommandRun, LanCommandOutcome], BaseModel]
"""A route's 200 body from the run it sent and the run's outcome."""

#: Each command's view, by the name of the first command a route sends (P37): the route
#: and the command read route answer the same body. The AMS slot commands (#7276 Task 8)
#: answer from the run's own ``answer``, so a configure's three commands are one view. A
#: run whose first command has no view answers its `LanCommandOutcome`.
COMMAND_VIEWS: dict[str, CommandView] = {
    "extrusion_cali_get": kprofile_table_view,
    "extrusion_cali_set": kprofile_write_view,
    "extrusion_cali_del": kprofile_write_view,
    "ams_filament_setting": slot_view,
    "ams_get_rfid": slot_view,
    "ams_change_filament": slot_view,
}


def command_view(run: LanCommandRun | None, outcome: LanCommandOutcome) -> BaseModel:
    """``outcome`` as the route that sent ``run`` answers it: the view of its first
    command (`COMMAND_VIEWS`)."""
    if run is None:
        return outcome
    view = COMMAND_VIEWS.get(run.commands[0].name)
    return outcome if view is None else view(run, outcome)


def command_response(answer: LanCommandAnswer, run: LanCommandRun | None = None) -> Response:
    """The one HTTP answer of a LAN command run: 200 with its outcome as ``run``'s route
    answers it (`command_view`), or 202 with the run's workflow id while it is open (P27). A
    write that may have been sent is ``confirmed: false`` in a 200 (P30); the failures are
    `ApiError`s raised before this."""
    if isinstance(answer, LanCommandPending):
        body: BaseModel = answer
        code = status.HTTP_202_ACCEPTED
    else:
        body = command_view(run, answer)
        code = status.HTTP_200_OK
    return Response(content=body.model_dump_json(), status_code=code, media_type="application/json")


class LanCommandSender(Protocol):
    """What runs a printer's LAN commands (`LanCommands` meets it): the outcome, or
    `LanCommandPending` while the run is still open (P36). A failed run raises the
    `ApiError` its route would answer (``printer_refused``, ``printer_no_answer``,
    ``printer_unreachable`` and the rest)."""

    async def run(
        self,
        printer_id: str,
        run: LanCommandRun,
        *,
        kind: LanCommandKind,
        key: str | None = None,
    ) -> LanCommandAnswer: ...


@dataclass(frozen=True)
class LanCommands:
    """Runs a request's commands on the ``bambuddy`` queue (`execute_lan_commands`)."""

    client_getter: Callable[[], Client]
    task_queue: str

    async def run(
        self,
        printer_id: str,
        run: LanCommandRun,
        *,
        kind: LanCommandKind,
        key: str | None = None,
    ) -> LanCommandAnswer:
        return await execute_lan_commands(
            self.client_getter(), self.task_queue, printer_id, run, kind=kind, key=key
        )

    async def run_started(
        self,
        printer_id: str,
        run: LanCommandRun,
        *,
        kind: LanCommandKind,
        key: str | None = None,
    ) -> tuple[LanCommandAnswer, LanCommandRun]:
        """`run`'s answer with the run it belongs to: under ``key``, the run the first
        request on the route ``kind`` started, which two first sends at once share
        (`start_lan_commands`, P63)."""
        return await start_lan_commands(
            self.client_getter(), self.task_queue, printer_id, run, kind=kind, key=key
        )

    async def exists(self, printer_id: str, kind: LanCommandKind, key: str | None) -> bool:
        """Whether ``key`` already started the route ``kind``'s commands (P38)."""
        return await lan_command_exists(self.client_getter(), printer_id, kind, key)

    async def keyed(
        self, printer_id: str, kind: LanCommandKind, key: str | None
    ) -> LanCommandRun | None:
        """The run ``key`` already started on the route ``kind``, as started (P41)."""
        return await lan_command_keyed(self.client_getter(), printer_id, kind, key)

    async def run_to_end(
        self, printer_id: str, run: LanCommandRun, *, kind: LanCommandKind
    ) -> LanCommandAnswer:
        """`run` with no key, waited for past its own bound (`run_timeout`), for a caller
        that has no route to answer 202 from. `LanCommandPending` only when the run's
        result did not come back within `RUN_END_MARGIN_S` of that bound."""
        wait = run_timeout(run).total_seconds() + RUN_END_MARGIN_S
        return await execute_lan_commands(
            self.client_getter(), self.task_queue, printer_id, run, kind=kind, key=None, wait=wait
        )

    async def run_end(self, command_id: str, run: LanCommandRun) -> LanCommandAnswer:
        """The answer of the open run ``command_id``, started with ``run``, waited for past
        its own bound as `run_to_end` waits. `LanCommandPending` only when the result did not
        come back within `RUN_END_MARGIN_S` of that bound."""
        wait = run_timeout(run).total_seconds() + RUN_END_MARGIN_S
        return await await_lan_commands(self.client_getter(), command_id, run, wait=wait)


#: How much longer than its own bound a caller with no route waits for a run: the run's
#: start and its result's way back (`LanCommands.run_to_end`).
RUN_END_MARGIN_S = 5.0


@dataclass(frozen=True)
class KTableRead:
    """A printer's K table at one nozzle diameter, and how many entries of it were dropped
    as not well formed (`kprofiles.table_rows`)."""

    rows: list[KProfile]
    skipped: int


class PrinterKTables(Protocol):
    """Reads a registry printer's K table (#7604). A printer that cannot give it raises the
    `ApiError` the K-profile route would answer: 404, 409 ``not_lan_linked`` or
    ``printer_offline``, 502 ``printer_no_answer`` and the rest, and 503
    ``temporal_unavailable`` when Temporal refuses the run (#10720)."""

    async def read(self, printer_id: str, nozzle_diameter: str) -> KTableRead: ...


@dataclass(frozen=True)
class LanKTables:
    """`PrinterKTables` over ScadBuddy's own LAN link: ``extrusion_cali_get`` (tried three
    times), as ``GET /printers/{id}/kprofiles`` sends it, waited for to its end."""

    printers: PrinterStore
    reports: PrinterReportStore
    commands: LanCommands

    async def read(self, printer_id: str, nozzle_diameter: str) -> KTableRead:
        row = await lan_row(self.printers, printer_id, feature=K_FEATURE)
        seen = await live_status(self.reports, row, now=datetime.now(UTC))
        if not seen.connected:
            raise ApiError(
                status.HTTP_409_CONFLICT,
                f"{row.name} has not been heard from lately, so its {K_FEATURE} cannot be read.",
                code="printer_offline",
            )
        run = LanCommandRun(
            commands=[
                LanCommandInput(
                    printer_id=row.id,
                    name="extrusion_cali_get",
                    payload=extrusion_cali_get(nozzle_diameter, "0"),
                    wait_s=LAN_REPLY_WAIT_READ,
                    kind="read",
                )
            ]
        )
        try:
            answer = await self.commands.run_to_end(row.id, run, kind="kprofile-read")
        except RPCError as error:
            # A caller notes a printer it could not read and goes on to the next (#10720).
            raise ApiError(
                status.HTTP_503_SERVICE_UNAVAILABLE,
                f"Temporal did not run the read of {row.name}'s {K_FEATURE}: {error.message}",
                code="temporal_unavailable",
            ) from error
        if isinstance(answer, LanCommandPending):
            raise ApiError(
                status.HTTP_502_BAD_GATEWAY,
                f"{row.name} did not give its {K_FEATURE} in time.",
                code="printer_no_answer",
            )
        rows, skipped = table_rows(answer.replies[0].reply or {}, nozzle_diameter)
        return KTableRead(rows=rows, skipped=skipped)
