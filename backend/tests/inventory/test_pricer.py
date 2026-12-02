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
    CostQuery,
    CostRefusedError,
    NewestPrice,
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
