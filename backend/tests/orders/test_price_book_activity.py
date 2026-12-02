"""The `price_book_import` activity (#9301, costing design §4 and §5): core's `price_book`
subscriber starts it on the `library` queue through `LibraryRun`. It runs the one import
the route runs (`run_price_book_import`), as ``system:price-book``."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import timedelta
from decimal import Decimal
from types import SimpleNamespace
from typing import Any

import pytest
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from scadbuddy.core.authorship import current_author
from scadbuddy.filament.models import FilamentInventorySpool
from scadbuddy.inventory.core_client import CostAnswer, CostQuery
from scadbuddy.orders.models import SpoolImport, SpoolImportRow
from scadbuddy.orders.price_book_activity import (
    PRICE_BOOK_ACTOR,
    PRICE_BOOK_IMPORT,
    price_book_activities,
    run_price_book_import,
)
from scadbuddy.orders.store import OrderStore
from tests.conftest import PgPool
from tests.orders.test_spool_import import spool_type
from tests.orders.test_spools import priced

ORDERS = object()
INVENTORY = object()
DONE = SpoolImport(
    rows=[SpoolImportRow(action="unchanged", material="PLA", spool_ids=[41])], method="average"
)


def _activity(seen: list[tuple[Any, Any, str | None]]) -> Any:
    async def run(orders: Any, inventory: Any) -> SpoolImport:
        author = current_author()
        seen.append((orders, inventory, None if author is None else author.principal))
        return DONE

    [activity] = price_book_activities(lambda: ORDERS, lambda: INVENTORY, run=run)  # type: ignore[arg-type,return-value]
    return activity


async def test_the_activity_runs_the_import_as_system_price_book() -> None:
    seen: list[tuple[Any, Any, str | None]] = []
    activity = _activity(seen)

    answer = await ActivityEnvironment().run(activity, {})

    assert PRICE_BOOK_IMPORT == "price_book_import"
    assert PRICE_BOOK_ACTOR == "system:price-book"
    assert seen == [(ORDERS, INVENTORY, "system:price-book")]
    assert answer == DONE.model_dump(mode="json")
    assert current_author() is None


@pytest.mark.parametrize("raw", [[], "x", {"extra": 1}])
async def test_an_input_that_is_not_an_empty_object_is_refused(raw: Any) -> None:
    seen: list[tuple[Any, Any, str | None]] = []

    with pytest.raises(ApplicationError) as refused:
        await ActivityEnvironment().run(_activity(seen), raw)

    assert (refused.value.type, refused.value.non_retryable) == ("invalid_input", True)
    assert seen == []


class _Spools:
    def __init__(self, *rows: FilamentInventorySpool) -> None:
        self._rows = list(rows)

    def rows(self, *, include_archived: bool = False) -> list[FilamentInventorySpool]:
        return self._rows

    def tray_presets(self) -> dict[Any, str]:
        return {}


class _Go:
    """`InventoryCore.costs`, answering 21 per kg for every query."""

    def __init__(self) -> None:
        self.calls: list[list[CostQuery]] = []

    async def costs(
        self, queries: Sequence[CostQuery], *, schedule_to_close: timedelta | None = None
    ) -> list[CostAnswer]:
        self.calls.append(list(queries))
        return [
            CostAnswer(
                cost_per_kg=Decimal(21), currency="USD", method="average", source="x", priced=1
            )
            for _ in queries
        ]


@pytest.mark.requires_postgres
async def test_the_import_asks_go_once_for_its_groups_and_types(
    rows: OrderStore, pool: PgPool
) -> None:
    """#9301: each priced type's identity is one type query in the groups' one call."""
    green = spool_type(pool, "PLA-GRN", rgba="#00FF00")
    orders = SimpleNamespace(
        inventory=_Spools(priced(41, "#FFFFFFFF", "20")),
        integrations=None,
        own_presets=None,
        store=rows,
        densities=lambda: None,
    )
    go = _Go()

    done = await run_price_book_import(orders, go)  # type: ignore[arg-type]

    [call] = go.calls
    assert [(len(q.spool_ids), q.type_ids) for q in call] == [(1, []), (0, [green.id])]
    assert [(r.action, r.cost_per_kg, r.type_ids) for r in done.rows] == [
        ("created", "21", []),
        ("created", "21", [green.id]),
    ]
