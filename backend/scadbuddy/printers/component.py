"""`PRINTERS`: the printer registry (#3823, plan 2026-10-16-printer-identity-native-path,
Task 3).

Building it does no I/O: the shared rows pool (`rows/component.py`, #5226) opens on first use, as
`print_library/component.py`'s is. The KEK is the settings' own (`settings_kek`, read
once per process), so a key file that is set but unreadable has already failed the
start. ``probe`` is replaced by tests on the built component."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Annotated

from fastapi import Depends
from psycopg import Connection
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool

from scadbuddy.api.components import component_dep
from scadbuddy.camera.builtin_flows import ensure_camera_flows
from scadbuddy.core.components import Component, Components, Core, Key
from scadbuddy.core.events import PrinterEvent, emit
from scadbuddy.core.secrets import Kek
from scadbuddy.flow_triggers.store import TriggerStore
from scadbuddy.flows.builtin import ensure_builtin, move_builtin_triggers
from scadbuddy.flows.component import FLOWS
from scadbuddy.flows.definitions import FlowDefinitions
from scadbuddy.library.settings_store import settings_kek
from scadbuddy.orders import stock_start
from scadbuddy.printers.address import lan_address
from scadbuddy.printers.command_data import PrinterCommandData
from scadbuddy.printers.lan import LanPrinter, fetch_cert_sha256
from scadbuddy.printers.lan_models import LanReport
from scadbuddy.printers.native import LanCommands, LanKTables
from scadbuddy.printers.plate_clear_flow import plate_clear_flow
from scadbuddy.printers.reports import PrinterReportStore
from scadbuddy.printers.store import PrinterStore
from scadbuddy.rows.component import ROWS
from scadbuddy.workflows.follow import RPC_TIMEOUT
from scadbuddy.workflows.printer_watch import ensure_watch, restart_watch, stop_watch

logger = logging.getLogger(__name__)

#: The LAN link's whole probe: the certificate read, the MQTT connect and the first
#: report (plan Task 3: "within 10 s").
PROBE_TIMEOUT = 10.0

#: A watch call's whole bound: the API's Temporal client is lazy, and its first connect
#: retries for minutes when Temporal is down (`follow.follow` bounds it the same way).
WATCH_RPC_BOUND = RPC_TIMEOUT.total_seconds() + 2

#: ``(host, serial, access_code)`` -> the first report and the certificate's SHA-256.
Probe = Callable[[str, str, str], Awaitable[tuple[LanReport, str]]]


async def lan_probe(host: str, serial: str, access_code: str) -> tuple[LanReport, str]:
    """Pin the certificate the printer presents now, then ask it for its state over
    that pin: the moment the user types the access code is the trust-on-first-use."""
    sha256 = await asyncio.to_thread(fetch_cert_sha256, await lan_address(host))
    report = await LanPrinter(host, serial, access_code, sha256).probe(timeout=PROBE_TIMEOUT)
    return report, sha256


class Watches:
    """Each LAN printer's `PrinterWatch`, started, restarted and stopped on the print
    queue through the API's (lazy) Temporal client. Best effort, and bounded by
    `WATCH_RPC_BOUND`: a failure is logged and the housekeeping prune Schedule
    (`ensure_watches`) starts what is missing."""

    def __init__(self, core: Core) -> None:
        self.core = core

    async def ensure(self, printer_id: str) -> None:
        def call() -> Awaitable[None]:
            commands = self.core.print_runs
            return ensure_watch(commands.client, commands.task_queue, printer_id)

        await self._bounded("start", printer_id, call)

    async def restart(self, printer_id: str) -> None:
        def call() -> Awaitable[None]:
            commands = self.core.print_runs
            return restart_watch(commands.client, commands.task_queue, printer_id)

        await self._bounded("restart", printer_id, call)

    async def stop(self, printer_id: str) -> None:
        await self._bounded(
            "stop", printer_id, lambda: stop_watch(self.core.print_runs.client, printer_id)
        )

    async def _bounded(
        self, what: str, printer_id: str, call: Callable[[], Awaitable[None]]
    ) -> None:
        try:
            async with asyncio.timeout(WATCH_RPC_BOUND):
                await call()
        except Exception:
            logger.warning("could not %s a printer watch", what, extra={"printer_id": printer_id})


class Printers:
    def __init__(self, core: Core, pool: ConnectionPool[Connection[DictRow]]) -> None:
        self.core = core
        #: The rows' shared pool (`rows/component.py`), which `ROWS` closes.
        self._pool = pool
        self._store = PrinterStore(
            self._pool,
            settings_kek(core.settings.secret_key_file),
            events=core.events,
            previous_kek=settings_kek(core.settings.secret_key_previous_file),
        )
        self._reports = PrinterReportStore(self._pool)
        self._command_data = PrinterCommandData(self._pool)
        self._opened = False
        self.probe: Probe = lan_probe
        self.watches = Watches(core)
        #: Where `_run` registers the built-in `plate-clear` flow; None leaves it
        #: unregistered.
        self.flows: FlowDefinitions | None = None

    @property
    def store(self) -> PrinterStore:
        self._open()
        return self._store

    def _open(self) -> None:
        if not self._opened:
            self._pool.open(wait=False)
            self._opened = True

    @property
    def reports(self) -> PrinterReportStore:
        self._open()
        return self._reports

    @property
    def command_data(self) -> PrinterCommandData:
        self._open()
        return self._command_data

    @property
    def lan_commands(self) -> LanCommands:
        """The LAN command runner, on the ``bambuddy`` queue (#7276)."""
        return LanCommands(
            client_getter=lambda: self.core.print_runs.client,
            task_queue=self.core.settings.temporal_task_queue_bambuddy,
        )

    @property
    def k_tables(self) -> LanKTables:
        """A printer's K table read over the LAN link, for the type profile fill and the
        3DFP fetch's import (#7604)."""
        return LanKTables(self.store, self.reports, self.lan_commands)

    def changed(self, printer_id: str) -> None:
        """Announce a write to ``printer_id``'s row (``printer.changed``)."""
        emit(self.core.events, PrinterEvent(kind="printer.changed", printer_id=printer_id))

    @property
    def kek(self) -> Kek | None:
        return self._store.kek


PRINTERS: Key[Printers] = Key("printers")


def _build(core: Core, components: Components) -> Printers:
    printers = Printers(core, components.get(ROWS).pool)
    # #6949 K1 Task 16: a merge whose gone printer stock rows name is `MergePrinter`.
    printers._store.merges = stock_start.make_starter(core, components)
    printers.flows = components.get(FLOWS).definitions
    return printers


@asynccontextmanager
async def _run(printers: Printers) -> AsyncIterator[None]:
    merges = printers._store.merges
    if merges is not None:
        # The merges start on this loop, from the routes' threads.
        merges.bind(asyncio.get_running_loop())
    # #10308: the rows made before a printer's model came from its serial. Beside the
    # start, so a slow database delays nothing.
    filling = asyncio.create_task(_fill_models(printers), name="fill printer models")
    # Beside the start, so a slow flows repository delays nothing.
    registering: asyncio.Task[bool] | None = None
    if printers.flows is not None and printers.core.settings.plate_clear_flow:
        definitions = printers.flows
        flow = plate_clear_flow()
        # A trigger pins its version, so the shop's triggers follow an upgrade, on the pool
        # `FLOW_TRIGGERS` uses (#9928).
        triggers = TriggerStore(printers.core.projection.pool)

        async def move() -> int:
            return await move_builtin_triggers(definitions, triggers, flow)

        registering = asyncio.create_task(
            ensure_builtin(definitions, flow, move),
            name="register built-in plate-clear flow",
        )
    # #10489: the camera flows and the trigger of each, on the pool `FLOW_TRIGGERS` uses.
    camera: asyncio.Task[None] | None = None
    if printers.flows is not None and printers.core.settings.camera_builtin_flows:
        camera = asyncio.create_task(
            ensure_camera_flows(printers.flows, TriggerStore(printers.core.projection.pool)),
            name="register built-in camera flows",
        )
    try:
        yield
    finally:
        filling.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await filling
        for task in (registering, camera):
            if task is not None:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task


#: How many times the start's model fill is tried, and the wait between tries, seconds.
FILL_MODEL_TRIES = 5
FILL_MODEL_RETRY_S = 10.0


async def _fill_models(
    printers: Printers, *, sleep: Callable[[float], Awaitable[None]] = asyncio.sleep
) -> None:
    for attempt in range(1, FILL_MODEL_TRIES + 1):
        try:
            filled = await asyncio.to_thread(printers.store.fill_models)
        except Exception:
            logger.warning(
                "could not fill the printers' models from their serials",
                extra={"attempt": attempt},
                exc_info=True,
            )
            if attempt < FILL_MODEL_TRIES:
                await sleep(FILL_MODEL_RETRY_S)
            continue
        if filled:
            logger.info("filled printer models from their serials", extra={"printers": filled})
        return
    logger.error(
        "gave up filling the printers' models from their serials",
        extra={"attempts": FILL_MODEL_TRIES},
    )


COMPONENT = Component(PRINTERS, build=_build, run=_run)

PrintersDep = Annotated[Printers, component_dep(PRINTERS)]


def _lan_commands(printers: PrintersDep) -> LanCommands:
    return printers.lan_commands


LanCommandsDep = Annotated[LanCommands, Depends(_lan_commands)]
