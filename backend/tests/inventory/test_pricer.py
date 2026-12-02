"""`Pricer.newest` (#9301): offers' newest price points through `InventoryCore.newest_prices`,
asked from a read's thread, sharing the request's down flag and the read's deadline."""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from datetime import date, timedelta
from decimal import Decimal
from uuid import UUID, uuid4

import pytest

from scadbuddy.core.problems import ApiError
from scadbuddy.inventory.core_client import (
    COST_READ_SCHEDULE_TO_CLOSE,
    CostAnswer,
    CostBadQuantityError,
    CostQuery,
    CostRefusedError,
    LineCost,
    Moved,
    NewestPrice,
    PartsAnswer,
    PartsQuery,
    PartUse,
    unavailable,
)
from scadbuddy.inventory.pricer import forget_go_down, spool_pricer


def _point(offer: UUID) -> NewestPrice:
    return NewestPrice(
        offer_id=offer,
        id=uuid4(),
        price=Decimal("20"),
        currency="USD",
        on_date=date(2026, 11, 2),
        source="manual",
        price_per_unit=Decimal("20.0000"),
        price_per_kg=Decimal("20.0000"),
    )


class Offers:
    """Go's newest points of ``priced``; ``None`` for any other offer."""

    def __init__(
        self,
        priced: Sequence[UUID],
        *,
        down: bool = False,
        refuses: bool = False,
        timed_out: bool = False,
    ) -> None:
        self.priced = set(priced)
        self.down = down
        self.refuses = refuses
        self.timed_out = timed_out
        self.calls: list[list[UUID]] = []
        self.deadlines: list[timedelta | None] = []

    async def costs(
        self, queries: Sequence[CostQuery], *, schedule_to_close: timedelta | None = None
    ) -> list[CostAnswer]:
        if self.down:
            raise unavailable(
                "ScadBuddy's costing service did not answer. Try again.", unreachable=True
            )
        return []

    async def newest_prices(
        self, offer_ids: Sequence[UUID], *, schedule_to_close: timedelta | None = None
    ) -> list[NewestPrice | None]:
        self.calls.append(list(offer_ids))
        self.deadlines.append(schedule_to_close)
        if self.refuses:
            raise CostRefusedError(500, "the inventory activity failed: no queries")
        if self.timed_out:
            raise unavailable("ScadBuddy's costing service did not answer. Try again.")
        if self.down:
            raise unavailable(
                "ScadBuddy's costing service did not answer. Try again.", unreachable=True
            )
        return [_point(i) if i in self.priced else None for i in offer_ids]

    async def line_costs(
        self, line_ids: Sequence[UUID], *, schedule_to_close: timedelta | None = None
    ) -> list[LineCost | None]:
        self.deadlines.append(schedule_to_close)
        if self.down:
            raise unavailable("down", unreachable=True)
        return [
            LineCost(line_id=i, unit_cost=Decimal(1), unit_cost_minor=Decimal(100), currency="USD")
            for i in line_ids
        ]

    async def moved(
        self, order_item_ids: Sequence[str], *, schedule_to_close: timedelta | None = None
    ) -> list[Moved]:
        self.deadlines.append(schedule_to_close)
        return [
            Moved(
                order_item_id=i,
                cost_minor=Decimal(0),
                whole=0,
                unknown=False,
                open=False,
                currency="USD",
            )
            for i in order_item_ids
        ]

    async def parts_unit_costs(
        self, queries: Sequence[PartsQuery], *, schedule_to_close: timedelta | None = None
    ) -> list[PartsAnswer]:
        self.deadlines.append(schedule_to_close)
        if self.refuses:
            raise CostBadQuantityError(500, "the inventory activity failed: bad_quantity")
        return [PartsAnswer(unit_cost_minor=Decimal(3), unknown=False) for _ in queries]


async def test_newest_answers_in_order_at_the_reads_deadline() -> None:
    a, b = uuid4(), uuid4()
    go = Offers([a])

    got = await asyncio.to_thread(spool_pricer(go).newest, [b, a])

    assert got[0] is None
    assert got[1] is not None and got[1].offer_id == a
    assert go.deadlines == [COST_READ_SCHEDULE_TO_CLOSE]


async def test_newest_asks_once_for_each_offer_and_not_for_none() -> None:
    a, b = uuid4(), uuid4()
    go = Offers([a, b])
    prices = spool_pricer(go)

    await asyncio.to_thread(prices.newest, [a, a])
    await asyncio.to_thread(prices.newest, [a, b])
    assert await asyncio.to_thread(prices.newest, []) == []

    assert go.calls == [[a], [b]]


async def test_go_out_of_reach_for_newest_stops_the_requests_other_calls() -> None:
    go = Offers([], down=True)
    prices = spool_pricer(go)

    with pytest.raises(ApiError):
        await asyncio.to_thread(prices.newest, [uuid4()])
    with pytest.raises(ApiError) as again:
        await asyncio.to_thread(prices, [CostQuery(spool_ids=[uuid4()], grams=Decimal(1))])

    assert again.value.status == 503
    assert len(go.calls) == 1


async def test_go_refusing_offers_is_not_asked_again_in_the_request() -> None:
    """Go that reads no ``offers`` (an older core during a rolling deploy) refuses with
    "no queries"; the request's later `newest` calls fail at once, and its use queries
    are still asked."""
    go = Offers([], refuses=True)
    prices = spool_pricer(go)

    with pytest.raises(CostRefusedError):
        await asyncio.to_thread(prices.newest, [uuid4()])
    with pytest.raises(CostRefusedError):
        await asyncio.to_thread(prices.newest, [uuid4()])
    await asyncio.to_thread(prices, [CostQuery(spool_ids=[uuid4()], grams=Decimal(1))])

    assert len(go.calls) == 1


async def test_a_started_run_that_timed_out_is_not_remembered_by_other_pricers() -> None:
    """One slow run is a 503 for its request, but the process's memo is for Go out of
    reach: another pricer still asks Go."""
    forget_go_down()
    slow = Offers([], timed_out=True)
    with pytest.raises(ApiError) as raised:
        await asyncio.to_thread(spool_pricer(slow).newest, [uuid4()])
    assert raised.value.status == 503
    go = Offers([])

    await asyncio.to_thread(spool_pricer(go).newest, [uuid4()])

    assert len(go.calls) == 1


async def test_go_unreachable_is_remembered_by_other_pricers() -> None:
    forget_go_down()
    with pytest.raises(ApiError):
        await asyncio.to_thread(spool_pricer(Offers([], down=True)).newest, [uuid4()])
    go = Offers([])

    with pytest.raises(ApiError) as raised:
        await asyncio.to_thread(spool_pricer(go).newest, [uuid4()])

    assert raised.value.status == 503
    assert go.calls == []


async def test_stock_calls_answer_in_order_and_ask_nothing_for_none() -> None:
    line = uuid4()
    go = Offers([])
    prices = spool_pricer(go)
    query = PartsQuery(parts=[PartUse(item_id=uuid4(), per_unit=1)], quantity=1, currency="USD")

    [cost] = await asyncio.to_thread(prices.line_costs, [line])
    [moved] = await asyncio.to_thread(prices.moved, ["oi-1"])
    [parts] = await asyncio.to_thread(prices.parts_unit_costs, [query])
    nothing = [
        await asyncio.to_thread(prices.line_costs, []),
        await asyncio.to_thread(prices.moved, []),
        await asyncio.to_thread(prices.parts_unit_costs, []),
    ]

    assert cost is not None and cost.line_id == line
    assert moved.order_item_id == "oi-1"
    assert parts.unit_cost_minor == 3
    assert nothing == [[], [], []]
    assert go.deadlines == [COST_READ_SCHEDULE_TO_CLOSE] * 3


async def test_a_parts_bad_quantity_does_not_stop_the_requests_other_calls() -> None:
    go = Offers([], refuses=True)
    prices = spool_pricer(go)
    query = PartsQuery(parts=[PartUse(item_id=uuid4(), per_unit=1)], quantity=1, currency="USD")

    with pytest.raises(CostBadQuantityError):
        await asyncio.to_thread(prices.parts_unit_costs, [query])

    assert len(await asyncio.to_thread(prices.moved, ["oi-1"])) == 1


async def test_go_out_of_reach_for_a_line_stops_the_requests_other_calls() -> None:
    forget_go_down()
    go = Offers([], down=True)
    prices = spool_pricer(go)

    with pytest.raises(ApiError):
        await asyncio.to_thread(prices.line_costs, [uuid4()])
    with pytest.raises(ApiError) as again:
        await asyncio.to_thread(prices.moved, ["oi-1"])

    assert again.value.status == 503
    assert len(go.deadlines) == 1
    forget_go_down()
