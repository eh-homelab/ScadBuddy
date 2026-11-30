"""`INVENTORY`: the inventory's client of scadbuddy-core (#6949 K1: the kinds, the items and
the stock; K3, #9006: the suppliers, offers, price points and invoices) over the shared rows
pool (`rows/component.py`), opened on first use as the entities' stores are. Python writes no
stock and no purchasing table (`tests/test_no_python_stock_writes.py`): the orders' stock
moves are Go's activities in `workflows/order_stock.py`. Only the API process builds it
(#5295)."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool

from scadbuddy.api.components import component_dep
from scadbuddy.auth.component import AUTH
from scadbuddy.auth.service_credentials import InProcessProvider, ServiceAuth
from scadbuddy.core.components import Component, Components, Core, Key
from scadbuddy.inventory.core_client import InventoryCore
from scadbuddy.rows.component import ROWS


class InventoryComponent:
    def __init__(self, pool: ConnectionPool[Connection[DictRow]], core: InventoryCore) -> None:
        self.pool = pool
        #: Go's inventory and purchasing: reads over its CRUD routes, writes as its
        #: activities (`core_client.py`).
        self.core = core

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
    return InventoryComponent(components.get(ROWS).pool, inventory)


@asynccontextmanager
async def _run(component: InventoryComponent) -> AsyncIterator[None]:
    try:
        yield
    finally:
        await component.core.aclose()


COMPONENT = Component(INVENTORY, build=_build, run=_run)

InventoryDep = Annotated[InventoryComponent, component_dep(INVENTORY)]
