"""`INVENTORY`: the inventory's client of scadbuddy-core (#6949 K1: the kinds, the items and
the stock; K3, #9006: the suppliers, offers, price points and invoices) over the shared rows
pool (`rows/component.py`), opened on first use as the entities' stores are. Python writes no
stock and no purchasing table (`tests/test_no_python_stock_writes.py`): the orders' stock
moves are Go's activities in `workflows/order_stock.py`. Only the API process builds it
(#5295)."""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import TYPE_CHECKING, Annotated, cast

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool

from scadbuddy.api.components import component_dep
from scadbuddy.auth.component import AUTH
from scadbuddy.auth.service_credentials import InProcessProvider, ServiceAuth
from scadbuddy.core.components import Component, Components, Core, Key
from scadbuddy.core.events import Event, InventoryOperationEvent
from scadbuddy.flows.builtin import BuiltinFlow, ensure_builtin
from scadbuddy.flows.component import FLOWS
from scadbuddy.flows.definitions import FlowDefinitions
from scadbuddy.inventory.core_client import InventoryCore
from scadbuddy.inventory.invoice_backfill_flow import INVOICE_BACKFILL_FLOW
from scadbuddy.inventory.invoice_import_flow import INVOICE_IMPORT_FLOW
from scadbuddy.rows.component import ROWS

if TYPE_CHECKING:
    from scadbuddy.api.deps import AppState


class InventoryComponent:
    def __init__(
        self,
        pool: ConnectionPool[Connection[DictRow]],
        core: InventoryCore,
        app: Core | None = None,
        flows: FlowDefinitions | None = None,
        builtins: tuple[BuiltinFlow, ...] = (),
    ) -> None:
        self.pool = pool
        #: Go's inventory and purchasing: reads over its CRUD routes, writes as its
        #: activities (`core_client.py`).
        self.core = core
        #: The app it was built for: `_run` hears its bus and starts a confirm's profile
        #: fetches on it (`confirm_fetches.py`).
        self.app = app
        #: Where `_run` registers ``builtins``; None registers none.
        self.flows = flows
        #: The built-in flows `_run` registers: `invoice-import` (#8774) and
        #: `invoice-backfill` (#9868), each while its setting is on.
        self.builtins = builtins

    def opened(self) -> ConnectionPool[Connection[DictRow]]:
        """The shared pool, opened on first use (an open pool ignores it)."""
        self.pool.open(wait=False)
        return self.pool


INVENTORY: Key[InventoryComponent] = Key("inventory")


def _build(core: Core, components: Components) -> InventoryComponent:
    auth = components.get(AUTH)
    settings = core.settings
    inventory = InventoryCore(
        url=settings.core_crud_url,
        # The API's lazy client (`api/deps.py`): built here, it connects on its first call.
        temporal=core.render.client,
        queue=settings.temporal_task_queue_inventory,
        # R-K1-3: minted in this process, with `proof = inprocess`.
        auth=ServiceAuth(InProcessProvider("inventory", lambda: auth.credentials)),
    )
    # Flows is built first, so it runs first: its repository is ready when this one starts.
    flows = components.get(FLOWS).definitions
    builtins = tuple(
        flow
        for flow, on in (
            (INVOICE_IMPORT_FLOW, settings.invoice_import_flow),
            (INVOICE_BACKFILL_FLOW, settings.invoice_backfill_flow),
        )
        if on
    )
    return InventoryComponent(
        components.get(ROWS).pool,
        inventory,
        core,
        flows if builtins else None,
        builtins,
    )


@asynccontextmanager
async def _run(component: InventoryComponent) -> AsyncIterator[None]:
    """Hear each ``inventory_operation.changed`` while the app runs, for the profile fetches
    of a confirm that ended after its route answered 202 (`confirm_fetches.py`). The bus
    calls listeners on its own thread, so hop onto the loop, as `activity/component.py`
    does. With ``flows``, register each of ``builtins`` beside the start, one after the
    other, as `orders/component.py` registers its own, so a slow flows repository delays
    nothing."""
    from scadbuddy.inventory.confirm_fetches import after_operation

    loop = asyncio.get_running_loop()
    registering: asyncio.Task[bool] | None = None
    definitions = component.flows
    if definitions is not None:

        async def register() -> bool:
            for flow in component.builtins:
                await ensure_builtin(definitions, flow)
            return True

        registering = asyncio.create_task(register(), name="register built-in inventory flows")
    pending: set[asyncio.Task[None]] = set()
    app = component.app

    def follow(operation_id: str) -> None:
        state = cast("AppState", app)
        task = loop.create_task(after_operation(state, component, operation_id))
        pending.add(task)
        task.add_done_callback(pending.discard)

    def on_event(event: Event) -> None:
        if isinstance(event, InventoryOperationEvent):
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(follow, event.operation_id)

    remove = app.events.add_listener(on_event) if app is not None else None
    try:
        yield
    finally:
        if registering is not None:
            registering.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await registering
        if remove is not None:
            remove()
        for task in pending:
            task.cancel()
        await component.core.aclose()


COMPONENT = Component(INVENTORY, build=_build, run=_run)

InventoryDep = Annotated[InventoryComponent, component_dep(INVENTORY)]
