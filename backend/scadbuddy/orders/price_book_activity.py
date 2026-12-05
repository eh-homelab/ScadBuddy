"""The price book's import from ScadBuddy's spools, as one function and as the Temporal
activity ``price_book_import`` (#9301, costing design §4 and §5).

`run_price_book_import` reads the spool groups, asks Go for every group's cost in one
`InventoryCore.costs` call and every priced spool type identity's cost in a second, each
with its record's cost as ``keep`` (`spool_import.book_costs`), then runs
`spool_import.import_spools` in a thread. A core without type queries (during a rolling
deploy) refuses the type call with `OLD_CORE_REFUSAL`, and then there are no type answers:
the groups are still priced, and the types are linked and not priced. Any other refusal of
the type call is raised. The route
``POST /orders/price-book/import-spools`` and the activity both call it. Core's
``price_book`` subscriber starts the activity on the ``library`` queue through its
workflow ``LibraryRun`` when spools or spool types change, or settings of section
``connection`` or the price settings are written; the API process serves it,
because only the API holds a database secret (#5295). The activity runs as
``system:price-book``. It takes an empty JSON object, checked in its body, so a bad input
is a non-retryable ``invalid_input``, never a decode failure that Temporal retries.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any, Final

from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.core.authorship import AgentAuthor, authored_as
from scadbuddy.core.problems import DATABASE_ERRORS
from scadbuddy.inventory.core_client import (
    CostAnswer,
    CostQuery,
    CostRefusedError,
    InventoryCore,
)
from scadbuddy.orders.density import DensityTable
from scadbuddy.orders.models import SpoolImport
from scadbuddy.orders.spool_import import TypeKey, book_costs, import_spools, inventory_groups
from scadbuddy.slicing.profiles import ProfileError

if TYPE_CHECKING:
    from scadbuddy.orders.component import OrdersComponent

PRICE_BOOK_IMPORT: Final = "price_book_import"
#: Who the activity's import runs as.
PRICE_BOOK_ACTOR: Final = "system:price-book"
INVALID_INPUT: Final = "invalid_input"
#: The end of the refusal a core without type queries gives a type query: such a core's
#: `costing.ErrNoSpools` text (``query <n>: costing: a query names no spool``). A core with
#: type queries words it ``... no spool or type``, which is raised. Both texts are
#: ``tests/fixtures/cost-refusal-vectors.json``, which Go's ``costing`` tests read too.
OLD_CORE_REFUSAL: Final = "costing: a query names no spool"

logger = logging.getLogger(__name__)

Run = Callable[["OrdersComponent", InventoryCore], Awaitable[SpoolImport]]


class SpoolsUnreadableError(Exception):
    """ScadBuddy's spools could not be read, so nothing was imported."""


async def vendor_densities(orders: OrdersComponent) -> DensityTable | None:
    """The image's vendor densities; ``None``, logged, when the image's tree cannot be
    read (a :class:`ProfileError`, or an ``OSError`` such as a tree with no ``VERSION``
    file), so the add, the import and the fill go on with the spools' other sources."""
    try:
        return await asyncio.to_thread(orders.densities)
    except (ProfileError, OSError) as error:
        logger.warning("no densities from the image's vendor presets: %s", error)
        return None


async def run_price_book_import(orders: OrdersComponent, inventory: InventoryCore) -> SpoolImport:
    """The import with every group's and priced type identity's cost from Go (the
    module's docstring). :class:`SpoolsUnreadableError` when the spools cannot be read; Go
    out of reach is `InventoryCore.costs`'s 503, and then nothing is written."""
    try:
        groups = await inventory_groups(orders.inventory, orders.integrations, orders.own_presets)
    except DATABASE_ERRORS as error:
        raise SpoolsUnreadableError(type(error).__name__) from error
    book = await asyncio.to_thread(book_costs, orders.store, groups)
    queries = [
        CostQuery(spool_ids=g.spool_uuids, keep=k) for g, k in zip(groups, book.groups, strict=True)
    ]
    # Go refuses an empty list of queries.
    costs: list[CostAnswer] = await inventory.costs(queries) if queries else []
    type_costs: dict[TypeKey, CostAnswer] = {}
    if book.types:
        try:
            answers = await inventory.costs(
                [CostQuery(type_ids=t.type_ids, keep=t.keep) for t in book.types]
            )
        except CostRefusedError as refused:
            if not refused.detail.endswith(OLD_CORE_REFUSAL):
                raise
            logger.warning("Go refused the type queries; types are linked, not priced: %s", refused)
        else:
            type_costs = {t.key: a for t, a in zip(book.types, answers, strict=True)}
    densities = await vendor_densities(orders)
    return await asyncio.to_thread(
        import_spools, orders.store, groups, costs, densities, type_costs
    )


def price_book_activities(
    orders: Callable[[], OrdersComponent],
    inventory: Callable[[], InventoryCore],
    *,
    run: Run = run_price_book_import,
) -> list[Callable[..., Any]]:
    """The ``price_book_import`` activity over the components ``orders`` and ``inventory``
    give when it runs."""

    @activity.defn(name=PRICE_BOOK_IMPORT)
    async def price_book_import(raw: Any) -> dict[str, Any]:
        if not isinstance(raw, dict) or raw:
            raise ApplicationError(
                "the input is not an empty JSON object", type=INVALID_INPUT, non_retryable=True
            )
        with authored_as(AgentAuthor(principal=PRICE_BOOK_ACTOR, session=None)):
            done = await run(orders(), inventory())
        return done.model_dump(mode="json")

    return [price_book_import]
