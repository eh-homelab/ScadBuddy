"""The `price_book_import` activity (#9301, costing design §4 and §5): core's `price_book`
subscriber starts it on the `library` queue through `LibraryRun`. It runs the one import
the route runs (`run_price_book_import`), as ``system:price-book``."""

from __future__ import annotations

import json
from collections.abc import Sequence
from datetime import timedelta
from decimal import Decimal
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import pytest
from temporalio.client import ActivityFailureError
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from scadbuddy.core.authorship import current_author
from scadbuddy.filament.models import FilamentInventorySpool
from scadbuddy.filament.types import SpoolTypeStore
from scadbuddy.inventory.core_client import CostAnswer, CostQuery, CostRefusedError
from scadbuddy.orders.models import SpoolImport, SpoolImportRow
from scadbuddy.orders.price_book_activity import (
    OLD_CORE_REFUSAL,
    PRICE_BOOK_ACTOR,
    PRICE_BOOK_IMPORT,
    price_book_activities,
    run_price_book_import,
)
from scadbuddy.orders.store import OrderStore
from tests.conftest import FIXTURES, PgPool
from tests.orders.test_spool_import import spool_type
from tests.orders.test_spools import priced
from tests.support.inventory_core import FakeTemporal, core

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


#: #9734: Go's `ErrNoSpools` as a core with type queries words it (`no_spools`) and as a core
#: before them did (`old_core_no_spools`); Go's `refusal_vectors_test.go` reads the same file.
REFUSALS = json.loads((FIXTURES / "cost-refusal-vectors.json").read_text(encoding="utf-8"))
#: What a core before type queries answers a type query.
OLD_REFUSAL: str = REFUSALS["old_core_no_spools"]


async def _refused(refusal: str) -> CostRefusedError:
    """The error `InventoryCore.costs` raises when Go refuses the queries with ``refusal``."""
    failed = ActivityFailureError(
        cause=ApplicationError(refusal, type="invalid_input", non_retryable=True)
    )
    try:
        await core(FakeTemporal(answers=[failed])).costs([CostQuery(type_ids=[uuid4()])])
    except CostRefusedError as refused:
        return refused
    raise AssertionError("no refusal")


async def test_only_the_old_cores_refusal_is_told_by_old_core_refusal() -> None:
    """#9734: the detail `core_client` builds from the old core's refusal ends with
    `OLD_CORE_REFUSAL`, and from the current core's does not."""
    assert (await _refused(OLD_REFUSAL)).detail.endswith(OLD_CORE_REFUSAL)
    assert not (await _refused(REFUSALS["no_spools"])).detail.endswith(OLD_CORE_REFUSAL)


class _Go:
    """`InventoryCore.costs`, answering 21 per kg for every query; with ``refusal``, Go's
    refusal of a call that has a type query (a core with no type queries gives
    `OLD_REFUSAL`)."""

    def __init__(self, *, refusal: str | None = None) -> None:
        self.calls: list[list[CostQuery]] = []
        self._refusal = refusal

    async def costs(
        self, queries: Sequence[CostQuery], *, schedule_to_close: timedelta | None = None
    ) -> list[CostAnswer]:
        self.calls.append(list(queries))
        if self._refusal is not None and any(q.type_ids for q in queries):
            raise await _refused(self._refusal)
        return [
            CostAnswer(
                cost_per_kg=Decimal(21), currency="USD", method="average", source="x", priced=1
            )
            for _ in queries
        ]


def _orders(rows: OrderStore) -> Any:
    return SimpleNamespace(
        inventory=_Spools(priced(41, "#FFFFFFFF", "20")),
        integrations=None,
        own_presets=None,
        store=rows,
        densities=lambda: None,
    )


@pytest.mark.requires_postgres
async def test_the_import_asks_go_for_its_groups_then_its_types(
    rows: OrderStore, pool: PgPool
) -> None:
    """#9301: the groups are one call, and each priced type's identity is one type query in
    a second call."""
    green = spool_type(pool, "PLA-GRN", rgba="#00FF00")
    go = _Go()

    done = await run_price_book_import(_orders(rows), go)  # type: ignore[arg-type]

    groups, types = go.calls
    assert [(len(q.spool_ids), q.type_ids) for q in groups] == [(1, [])]
    assert [(len(q.spool_ids), q.type_ids) for q in types] == [(0, [green.id])]
    assert [(r.action, r.cost_per_kg, r.type_ids) for r in done.rows] == [
        ("created", "21", []),
        ("created", "21", [green.id]),
    ]


@pytest.mark.requires_postgres
async def test_a_core_that_refuses_type_queries_still_prices_the_groups(
    rows: OrderStore, pool: PgPool
) -> None:
    """During a rolling deploy an old core refuses the type call: the groups are priced,
    and each type is linked to its identity's row and not priced."""
    green = spool_type(pool, "PLA-GRN", rgba="#00FF00")
    white = spool_type(pool, "PLA-WHT", cost="30")
    go = _Go(refusal=OLD_REFUSAL)

    done = await run_price_book_import(_orders(rows), go)  # type: ignore[arg-type]

    assert len(go.calls) == 2
    [row] = done.rows
    assert (row.action, row.cost_per_kg, row.type_ids) == ("created", "21", [])
    assert [f.id for f in rows.filaments()] == [row.filament_id]
    types = SpoolTypeStore(pool)
    linked = [found.filament_id for t in (green, white) if (found := types.get(t.id))]
    assert linked == [None, row.filament_id]


@pytest.mark.requires_postgres
@pytest.mark.parametrize(
    "refusal",
    [
        REFUSALS["no_spools"],
        'query 0: costing: a type id is no UUID: "x"',
    ],
)
async def test_any_other_refusal_of_the_type_queries_is_raised(
    rows: OrderStore, pool: PgPool, refusal: str
) -> None:
    """#9588: only a core without type queries leaves the types unpriced; any other
    refusal is a fault, and the import writes nothing."""
    spool_type(pool, "PLA-GRN", rgba="#00FF00")

    with pytest.raises(CostRefusedError):
        await run_price_book_import(_orders(rows), _Go(refusal=refusal))  # type: ignore[arg-type]

    assert rows.filaments() == []
